import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { proposeDocuments } from '../src/documents/domain';
import {
  decimalToMinor,
  normalizeVs,
  parseIsdoc,
  parseIsdocItems,
  parseSpd,
} from '../src/documents/facts';
import { documentItems } from '../src/documents/read';
import { hash, PART_SIZE } from '../src/documents/files';
import {
  decide,
  evaluateIntake,
  intakeDetail,
  listIntakes,
  registerFacts,
  revertAutoLink,
  type Candidate,
} from '../src/documents/matching';
import { finalizeUpload, putPart, startUpload } from '../src/documents/upload';
import { isDocumentEmail, receiveEmail } from '../src/email';
import { runDocumentMatching } from '../src/maintenance';
import { decideApproved } from '../src/mcp/approved-changes';
import { applyChanges } from '../src/changes';
import { reevaluateIntakes } from '../src/documents/matching';
import { DOCUMENT_TOOLS } from '../src/documents/tools';
import { TenantScope, type Module } from '../src/tenancy';
import { minimalPdf } from './statements/helpers';

const BASE = 'https://finance.example';
const DOMAIN = env.EMAIL_DOMAIN!;
const scope = (
  role: 'owner' | 'member' | 'guest' = 'owner',
  tenant = 't1',
  modules: Module[] | null = null,
) => new TenantScope(env.DB, { tenantId: tenant, tenantName: 'Syntetická rodina', role, modules });
const sql = (text: string, ...values: unknown[]) =>
  env.DB.prepare(text)
    .bind(...values)
    .run();
const one = <T>(text: string, ...values: unknown[]) =>
  env.DB.prepare(text)
    .bind(...values)
    .first<T>();
const count = async (table: string, where = '1=1') =>
  (await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).first<number>('n'))!;

let serial = 0;
const day = (n = 0) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const pdf = (text = `Syntetický doklad ${++serial}`) =>
  minimalPdf([{ x: 10, y: 10, text: text.normalize('NFD').replace(/[^\x20-\x7e]/g, '') }]);

function isdoc(o: {
  amount?: string;
  currency?: string;
  date?: string;
  vs?: string;
  type?: string;
  deposits?: string;
  foreign?: string;
  payments?: number;
  lines?: string;
}): Uint8Array {
  const payment = `<Payment partialPayment="false"><PaidAmount>${o.amount ?? '1210.00'}</PaidAmount><PaymentMeansCode>42</PaymentMeansCode><Details><PaymentDueDate>2026-03-15</PaymentDueDate><ID>000000-4444444444</ID><BankCode>0000</BankCode>${o.vs !== undefined ? `<VariableSymbol>${o.vs}</VariableSymbol>` : ''}</Details></Payment>`;
  return new TextEncoder().encode(
    `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="http://isdoc.cz/namespace/2013" version="6.0.2">
  <DocumentType>${o.type ?? '1'}</DocumentType>
  <ID>SYN-${++serial}</ID>
  <IssueDate>${o.date ?? '2026-03-01'}</IssueDate>
  <LocalCurrencyCode>${o.currency ?? 'CZK'}</LocalCurrencyCode>
  ${o.foreign ? `<ForeignCurrencyCode>${o.foreign}</ForeignCurrencyCode>` : ''}
  ${o.lines !== undefined ? `<InvoiceLines>${o.lines}</InvoiceLines>` : ''}
  <LegalMonetaryTotal>
    <TaxInclusiveAmount>${o.amount ?? '1210.00'}</TaxInclusiveAmount>
    <AlreadyClaimedTaxInclusiveAmount>0</AlreadyClaimedTaxInclusiveAmount>
    <PaidDepositsAmount>${o.deposits ?? '0'}</PaidDepositsAmount>
    <PayableAmount>${o.amount ?? '1210.00'}</PayableAmount>
  </LegalMonetaryTotal>
  <PaymentMeans>${payment.repeat(o.payments ?? 1)}</PaymentMeans>
</Invoice>`,
  );
}

const line = (
  name: string | null,
  total: string | null,
  o: { qty?: string; unit?: string; rate?: string; tax?: string } = {},
) =>
  `<InvoiceLine><ID>${++serial}</ID>${o.qty ? `<InvoicedQuantity unitCode="${o.unit ?? 'ks'}">${o.qty}</InvoicedQuantity>` : ''}${total !== null ? `<LineExtensionAmountTaxInclusive>${total}</LineExtensionAmountTaxInclusive>` : ''}${o.tax ? `<LineExtensionTaxAmount>${o.tax}</LineExtensionTaxAmount>` : ''}${o.rate ? `<ClassifiedTaxCategory><Percent>${o.rate}</Percent><VATCalculationMethod>0</VATCalculationMethod></ClassifiedTaxCategory>` : ''}${name !== null ? `<Item><Description>${name}</Description></Item>` : ''}</InvoiceLine>`;
const LINES =
  line('Syntetické zboží', '1000.00', { qty: '2.000', rate: '21', tax: '173.55' }) +
  line('Doprava', '300.00') +
  line('Sleva', '-90.00', { rate: '21' });

type Part = { name: string; type: string; data: Uint8Array; inline?: boolean };
function mime(from: string, subject: string, parts: Part[]): string {
  const b = 'b1';
  const body = [
    `--${b}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSyntetická zpráva\r\n`,
    ...parts.map((p) => {
      let bin = '';
      for (const x of p.data) bin += String.fromCharCode(x);
      return (
        `--${b}\r\nContent-Type: ${p.type}; name="${p.name}"\r\n` +
        `Content-Disposition: ${p.inline ? 'inline' : 'attachment'}; filename="${p.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${btoa(bin)}\r\n`
      );
    }),
  ];
  return (
    `From: ${from}\r\nTo: x@${DOMAIN}\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n${body.join('')}--${b}--\r\n`
  );
}
async function mail(
  parts: Part[],
  o: {
    subject?: string;
    from?: string;
    to?: string;
    files?: R2Bucket;
    text?: (data: Uint8Array) => Promise<string>;
  } = {},
) {
  const from = o.from ?? 'faktury@example.com';
  const bytes = new TextEncoder().encode(mime(from, o.subject ?? 'Faktura SYN', parts));
  const rejected: string[] = [];
  await receiveEmail(
    {
      from,
      to: o.to ?? `vypisy+vsecret@${DOMAIN}`,
      raw: new Response(bytes).body!,
      rawSize: bytes.byteLength,
      setReject: (r: string) => void rejected.push(r),
    },
    { ...env, FILES: o.files ?? env.FILES },
    undefined,
    o.text,
  );
  return rejected;
}
const invoice = (o: Parameters<typeof isdoc>[0] = {}, original = pdf()): Part[] => [
  { name: 'faktura.pdf', type: 'application/pdf', data: original },
  { name: 'faktura.isdoc', type: 'application/xml', data: isdoc(o) },
];
const tx = (
  id: string,
  amount: number,
  o: {
    date?: string;
    vs?: string | null;
    currency?: string;
    tenant?: string;
    account?: string;
  } = {},
) =>
  sql(
    `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,vs) VALUES(?1,?2,?3,?1,?4,?5,?6,?7)`,
    id,
    o.tenant ?? 't1',
    o.account ?? 'a1',
    o.date ?? '2026-03-05',
    amount,
    o.currency ?? 'CZK',
    o.vs ?? null,
  );
const intakes = () =>
  env.DB.prepare('SELECT * FROM document_intakes ORDER BY rowid')
    .all<Record<string, unknown>>()
    .then((r) => r.results);
const activeLinks = (transaction: string) =>
  count('document_links', `active=1 AND transaction_id='${transaction}'`);

async function verifiedUpload(
  bytes: Uint8Array,
  tenant = scope(),
  actor: { userId: string; connectionId?: string } = { userId: 'owner' },
) {
  const u = await startUpload(tenant, actor, {
    clientUploadId: crypto.randomUUID(),
    name: 'Ruční doklad.pdf',
    size: bytes.length,
    sha256: await hash(bytes),
  });
  for (let i = 0; i < Math.ceil(bytes.length / PART_SIZE); i++) {
    const b = bytes.slice(i * PART_SIZE, (i + 1) * PART_SIZE);
    await putPart(
      tenant,
      env.FILES,
      actor,
      { uploadId: u.uploadId, part: i, sha256: await hash(b) },
      b,
    );
  }
  await finalizeUpload(tenant, env.FILES, actor, u.uploadId);
  return u.uploadId;
}

beforeEach(async () => {
  for (const t of [
    'document_grants',
    'document_items',
    'document_links',
    'document_expectations',
    'document_intakes',
    'documents',
    'document_parts',
    'document_uploads',
    'inbound_emails',
    'email_senders',
    'email_inboxes',
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
    'statements',
    'accounts',
    'memberships',
    'sessions',
    'mcp_connections',
    'tenants',
    'users',
  ])
    await sql(`DELETE FROM ${t}`);
  for (const prefix of ['document-', 'inbound']) {
    const objects = await env.FILES.list({ prefix });
    if (objects.objects.length) await env.FILES.delete(objects.objects.map((o) => o.key));
  }
  await sql(
    "INSERT INTO users(id,email) VALUES('owner','owner@example.com'),('guest','guest@example.com'),('owner2','owner2@example.com')",
  );
  await sql("INSERT INTO tenants(id,name) VALUES('t1','Rodina A'),('t2','Rodina B')");
  await sql(
    `INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL),('t1','guest','guest','["documents"]'),('t2','owner2','owner',NULL)`,
  );
  await sql(
    "INSERT INTO accounts(id,tenant_id,name,number,bank_code) VALUES('a1','t1','Syntetický účet','000000-1111111111','0000'),('a2','t2','Jiná rodina','000000-2222222222','0000')",
  );
  await sql(
    "INSERT INTO email_inboxes(tenant_id,local_part) VALUES('t1','vsecret'),('t2','vjiny')",
  );
  await sql(
    "INSERT INTO email_senders(tenant_id,pattern) VALUES('t1','@example.com'),('t2','@example.com')",
  );
});

describe('document facts', () => {
  it('normalizes VS explicitly without substring matching', () => {
    expect(normalizeVs('0012345')).toBe('12345');
    expect(normalizeVs(' 12 345 ')).toBe('12345');
    expect(normalizeVs('0000')).toBeNull();
    expect(normalizeVs('')).toBeNull();
    expect(normalizeVs(null)).toBeNull();
    expect(normalizeVs('12a')).toBeUndefined();
    expect(normalizeVs('12345678901')).toBeUndefined();
  });
  it('converts decimals to minor units exactly', () => {
    expect(decimalToMinor('1210.00')).toBe(121000);
    expect(decimalToMinor('1210.5')).toBe(121050);
    expect(decimalToMinor('1 234,50', true)).toBe(123450);
    expect(decimalToMinor('1.2345')).toBeNull();
    expect(decimalToMinor('1.2300')).toBe(123);
    expect(decimalToMinor('abc')).toBeNull();
  });
  it('reads ISDOC payable amount, currency, date and VS with provenance', () => {
    const f = parseIsdoc(new TextDecoder().decode(isdoc({ vs: '00777' })), 'isdoc:x');
    expect(f).toMatchObject({
      source: 'isdoc',
      ref: 'isdoc:x',
      amount: 121000,
      currency: 'CZK',
      date: '2026-03-01',
      vs: '777',
      kind: 'full',
      issue: null,
    });
    const text = (o: Parameters<typeof isdoc>[0]) =>
      parseIsdoc(new TextDecoder().decode(isdoc(o)), 'r');
    expect(text({ type: '2' }).kind).toBe('refund');
    expect(text({ deposits: '100.00' }).kind).toBe('summary');
    expect(text({ payments: 2 }).kind).toBe('partial');
    expect(text({ foreign: 'EUR' }).issue).toMatch(/cizí měně/);
    expect(text({ date: '2026-02-30' }).issue).toMatch(/datum/);
    expect(text({ vs: '12x' }).issue).toMatch(/variabilní/);
    expect(text({ type: '9' }).issue).toMatch(/Nepodporovaný typ/);
    expect(parseIsdoc('<!DOCTYPE x><Invoice/>', 'r').issue).toMatch(/DTD/);
    expect(parseIsdoc('<Invoice xmlns="urn:other"/>', 'r').issue).toMatch(/není ISDOC/);
  });

  it('recognizes ISDOC attributes in either quote style', () => {
    const base = new TextDecoder().decode(isdoc({}));
    for (const attr of [
      "partialPayment='true'",
      "partialPayment = '1'",
      'partialPayment="1"',
      'partialPayment = "TRUE"',
    ])
      expect(parseIsdoc(base.replace('partialPayment="false"', attr), 'r').kind).toBe('partial');
    expect(parseIsdoc(base, 'r').kind).toBe('full');
    const single = base.replace(
      'xmlns="http://isdoc.cz/namespace/2013"',
      "xmlns = 'http://isdoc.cz/namespace/2013'",
    );
    expect(parseIsdoc(single, 'r')).toMatchObject({ source: 'isdoc', amount: 121000 });
    expect(parseIsdoc(base.replace('isdoc.cz', 'isdocXcz'), 'r').issue).toMatch(/není ISDOC/);
  });

  it('reads a printed SPD payment string and refuses incomplete or ambiguous ones', () => {
    expect(parseSpd('Platba SPD*1.0*AM:450.00*CC:CZK*X-VS:0042*DT:20260310')).toMatchObject({
      source: 'spd',
      amount: 45000,
      currency: 'CZK',
      date: '2026-03-10',
      vs: '42',
    });
    expect(parseSpd('bez platby')).toBeNull();
    expect(parseSpd('SPD*1.0*AM:450.00*CC:CZK')!.issue).toMatch(/splatnosti/);
    expect(
      parseSpd('SPD*1.0*AM:1*CC:CZK*DT:20260101 SPD*1.0*AM:2*CC:CZK*DT:20260101')!.issue,
    ).toMatch(/více/);
  });
  it('recognizes document emails by ISDOC or subject, not bank statements', () => {
    const x = { mimeType: 'application/xml', filename: 'f.isdoc', content: isdoc({}) };
    expect(isDocumentEmail('Výpis z účtu', [x])).toBe(true);
    expect(isDocumentEmail('Fwd: Faktura 2026', [])).toBe(true);
    expect(isDocumentEmail('RE: Doklad k platbě', [])).toBe(true);
    expect(isDocumentEmail('Výpis z účtu', [])).toBe(false);
    expect(isDocumentEmail('Fakturační adresa', [])).toBe(false);
  });
});

describe('document items', () => {
  it('reads ISDOC lines with unknown VAT as null and refuses an incomplete breakdown', () => {
    const xml = (lines: string) => new TextDecoder().decode(isdoc({ lines }));
    expect(parseIsdocItems(xml(LINES))).toEqual([
      {
        name: 'Syntetické zboží',
        quantity: '2',
        unit: 'ks',
        total: 100000,
        vatRate: '21',
        vatAmount: 17355,
        kind: 'item',
      },
      {
        name: 'Doprava',
        quantity: null,
        unit: null,
        total: 30000,
        vatRate: null,
        vatAmount: null,
        kind: 'item',
      },
      {
        name: 'Sleva',
        quantity: null,
        unit: null,
        total: -9000,
        vatRate: '21',
        vatAmount: null,
        kind: 'discount',
      },
    ]);
    expect(parseIsdocItems(xml(LINES + line('Bez částky', null)))).toBeNull();
    expect(parseIsdocItems(xml(LINES + line(null, '1.00')))).toBeNull();
    expect(parseIsdocItems(xml(''))).toBeNull();
    expect(parseIsdocItems(new TextDecoder().decode(isdoc({})))).toBeNull();
    expect(
      parseIsdocItems(xml(line('Divná sazba', '1.00', { rate: '150' })))![0]!.vatRate,
    ).toBeNull();
    expect(parseIsdoc(xml(LINES), 'r').items).toHaveLength(3);
    expect(
      parseIsdocItems(
        xml(line('A &amp; B &#x2013; &lt;1&gt;', '1.00') + line('<![CDATA[C & <D>]]>', '2.00')),
      )!.map((x) => x.name),
    ).toEqual(['A & B – <1>', 'C & <D>']);
    expect(parseIsdocItems(xml(line('A &nbsp; B', '1.00')))).toBeNull();
    expect(parseIsdocItems(xml(line('A <b>B</b>', '1.00')))).toBeNull();
  });

  it('copies ISDOC items with the automatic link and removes them on undo', async () => {
    await tx('tx1', -121000);
    await mail(invoice({ lines: LINES }));
    const [i] = await intakes();
    expect(i!.status).toBe('linked');
    expect(JSON.parse(String(i!.items))).toHaveLength(3);
    await expect(sql("UPDATE document_intakes SET items='[]'")).rejects.toThrow();
    const items = await documentItems(scope('guest', 't1', ['documents']), String(i!.document_id));
    expect(items.items.map((x) => [x.position, x.totalMinor, x.source, x.currency])).toEqual([
      [1, 100000, 'isdoc', 'CZK'],
      [2, 30000, 'isdoc', 'CZK'],
      [3, -9000, 'isdoc', 'CZK'],
    ]);
    expect(items.totals).toEqual([{ currency: 'CZK', totalMinor: 121000 }]);
    expect(await count('audit_log', "entity='document_items'")).toBe(3);
    await revertAutoLink(scope(), 'owner', String(i!.id));
    expect(await count('document_items')).toBe(0);
    await expect(documentItems(scope(), String(i!.document_id))).rejects.toThrow();
  });

  it('copies items on a confirmed match and lets the owner replace them through an approved set', async () => {
    await tx('tx1', -121000);
    await tx('tx2', -121000);
    await mail(invoice({ lines: LINES }));
    const [i] = await intakes();
    expect(i!.status).toBe('review');
    expect(await intakeDetail(scope(), String(i!.id))).toMatchObject({
      items: [{ total: 100000 }, {}, {}],
    });
    const owner = { userId: 'owner' };
    const confirm = await proposeDocuments(scope(), owner, {
      reason: 'Potvrzení',
      operations: [
        { kind: 'confirm_document_match', intakeId: String(i!.id), transactionId: 'tx2' },
      ],
    });
    await decideApproved(scope(), confirm, 'owner', 'apply');
    const doc = String(i!.document_id);
    expect(await count('document_items', "source='isdoc'")).toBe(3);
    const replace = await proposeDocuments(scope(), owner, {
      reason: 'Rozpis účtenky',
      operations: [
        {
          kind: 'set_document_items',
          documentId: doc,
          currency: 'CZK',
          items: [
            { name: 'Potraviny', totalMinor: 80000, vatRate: '12' },
            { name: 'Drogerie', totalMinor: 41000, kind: 'item' },
          ],
        },
      ],
    });
    expect(await count('document_items', "source='isdoc'")).toBe(3);
    await decideApproved(scope(), replace, 'owner', 'apply');
    const after = await documentItems(scope(), doc);
    expect(
      after.items.map((x) => [x.name, x.totalMinor, x.vatRate, x.vatAmountMinor, x.source]),
    ).toEqual([
      ['Potraviny', 80000, '12', null, 'mcp'],
      ['Drogerie', 41000, null, null, 'mcp'],
    ]);
    // Souběžný návrh nad starým stavem položek po schválení neprojde.
    const stale = await proposeDocuments(scope(), owner, {
      reason: 'Druhý rozpis',
      operations: [
        {
          kind: 'set_document_items',
          documentId: doc,
          currency: 'CZK',
          items: [{ name: 'X', totalMinor: 1 }],
        },
      ],
    });
    const third = await proposeDocuments(scope(), owner, {
      reason: 'Třetí rozpis',
      operations: [{ kind: 'set_document_items', documentId: doc, currency: 'CZK', items: [] }],
    });
    await decideApproved(scope(), third, 'owner', 'apply');
    expect(await count('document_items')).toBe(0);
    await expect(decideApproved(scope(), stale, 'owner', 'apply')).rejects.toThrow();
    await decideApproved(scope(), third, 'owner', 'revert');
    await decideApproved(scope(), replace, 'owner', 'revert');
    expect(await count('document_items', "source='isdoc'")).toBe(3);
    await expect(
      proposeDocuments(scope(), owner, {
        reason: 'Cizí doklad',
        operations: [
          {
            kind: 'set_document_items',
            documentId: 'doc-neni',
            currency: 'CZK',
            items: [{ name: 'X', totalMinor: 1 }],
          },
        ],
      }),
    ).rejects.toThrow();
    await expect(
      proposeDocuments(scope(), owner, {
        reason: 'Nulové DPH',
        operations: [
          {
            kind: 'set_document_items',
            documentId: doc,
            currency: 'CZK',
            items: [{ name: 'X', totalMinor: 1, vatRate: '150' }],
          },
        ],
      }),
    ).rejects.toThrow();
    await expect(
      proposeDocuments(
        scope('guest', 't1', ['documents']),
        { userId: 'guest' },
        {
          reason: 'Host',
          operations: [{ kind: 'set_document_items', documentId: doc, currency: 'CZK', items: [] }],
        },
      ),
    ).rejects.toThrow();
  });

  it('shows items to a documents reader and on the intake page', async () => {
    await tx('tx1', -121000);
    await mail(invoice({ lines: LINES }));
    const [i] = await intakes();
    const tool = DOCUMENT_TOOLS.find((t) => t.name === 'get_document_items')!;
    expect(tool).toBeDefined();
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'guest','2999-01-01')",
      await sha256Hex(token),
    );
    const target = { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } };
    const get = (path: string) =>
      app.request(
        `${BASE}/t/t1/doklady${path}`,
        { headers: { cookie: `__Host-session=${token}` } },
        target,
      );
    const list = await (await get('')).text();
    expect(list).toContain('3 položek');
    const page = await (await get(`/polozky/${i!.document_id}`)).text();
    expect(page).toContain('Syntetické zboží');
    expect(page).toContain('neuvedeno');
    expect(page).toContain('Součet položek');
    const set = await proposeDocuments(
      scope(),
      { userId: 'owner' },
      {
        reason: 'Rozpis',
        operations: [
          {
            kind: 'set_document_items',
            documentId: String(i!.document_id),
            currency: 'CZK',
            items: [{ name: 'Potraviny', totalMinor: 121000, kind: 'tip' }],
          },
        ],
      },
    );
    const ownerToken = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
      await sha256Hex(ownerToken),
    );
    const preview = await (
      await app.request(
        `${BASE}/t/t1/zmeny/${set}`,
        { headers: { cookie: `__Host-session=${ownerToken}` } },
        target,
      )
    ).text();
    expect(preview).toContain('Položka dokladu');
    expect(preview).toContain('Částka s DPH');
    expect(preview).toMatch(/1\s?210,00 CZK/);
    expect(preview).toContain('Spropitné');
    expect(preview).not.toContain('>121000<');
  });
});

describe('decide', () => {
  const c = (id: string, amount: number, o: Partial<Candidate> = {}): Candidate => ({
    id,
    amount,
    currency: 'CZK',
    bookedAt: '2026-03-05',
    vs: null,
    linked: 0,
    ...o,
  });
  const f = { amount: 1000, currency: 'CZK', vs: null, kind: 'full' as const };
  it('links only a single sufficient match', () => {
    expect(decide(f, [c('a', -1000)])).toEqual({ kind: 'match', transactionId: 'a' });
    expect(decide(f, [c('a', -1000), c('b', -1000)])).toMatchObject({
      kind: 'review',
      reason: 'ambiguous',
      candidates: ['a', 'b'],
    });
    expect(decide(f, [c('a', 1000)])).toEqual({ kind: 'waiting' });
    expect(decide(f, [])).toEqual({ kind: 'waiting' });
    expect(decide(f, [c('a', -1000)], true)).toMatchObject({ reason: 'ambiguous' });
  });
  it('uses VS as an exact extra fact', () => {
    const v = { ...f, vs: '77' };
    expect(decide(v, [c('a', -1000, { vs: '0077' }), c('b', -1000)])).toEqual({
      kind: 'match',
      transactionId: 'a',
    });
    expect(decide(v, [c('a', -1000, { vs: '177' })])).toMatchObject({ reason: 'vs_mismatch' });
    expect(decide(v, [c('a', -1000, { vs: '770' })])).toMatchObject({ reason: 'vs_mismatch' });
    expect(decide(v, [c('a', -1000)])).toEqual({ kind: 'match', transactionId: 'a' });
    expect(decide(v, [c('a', -1000), c('b', -1000)])).toMatchObject({ reason: 'ambiguous' });
    expect(decide(v, [c('a', -500, { vs: '77' })])).toMatchObject({ reason: 'partial' });
    expect(decide(v, [c('a', -1000, { vs: '77', currency: 'EUR' })])).toMatchObject({
      reason: 'currency_mismatch',
    });
    expect(decide(v, [c('a', -1000, { vs: '77' }), c('b', -1000, { vs: '77' })])).toMatchObject({
      reason: 'ambiguous',
    });
  });
  it('never links partial, summary, refund or an already documented payment', () => {
    expect(decide({ ...f, kind: 'partial' }, [c('a', -1000)])).toMatchObject({
      reason: 'partial',
      candidates: ['a'],
    });
    expect(decide({ ...f, kind: 'summary' }, [c('a', -1000)])).toMatchObject({ reason: 'partial' });
    expect(decide({ ...f, kind: 'refund' }, [c('a', 1000)])).toMatchObject({
      reason: 'refund',
      candidates: ['a'],
    });
    expect(decide(f, [c('a', -1000, { linked: 1 })])).toMatchObject({ reason: 'candidate_linked' });
  });
  it('keeps a document without VS for review when the only payment carries a VS', () => {
    expect(decide(f, [c('a', -1000, { vs: '777' })])).toMatchObject({
      kind: 'review',
      reason: 'vs_mismatch',
      candidates: ['a'],
    });
    expect(decide(f, [c('a', -1000, { vs: '000' })])).toEqual({
      kind: 'match',
      transactionId: 'a',
    });
  });
});

describe('email document intake', () => {
  it('stores an ISDOC invoice separately from statements and links the single match with audit', async () => {
    await tx('tx1', -121000, { vs: '0000777' });
    await tx('tx2', -121000, { vs: '888' });
    await tx('foreign', -121000, { tenant: 't2', account: 'a2', vs: '777' });
    const original = pdf();
    expect(await mail(invoice({ vs: '777' }, original))).toEqual([]);
    expect(await count('statements')).toBe(0);
    const [i] = await intakes();
    expect(i).toMatchObject({
      status: 'linked',
      origin: 'email',
      facts_source: 'isdoc',
      vs: '777',
      amount: 121000,
    });
    expect(i!.sha256).toBe(await hash(original));
    expect(await activeLinks('tx1')).toBe(1);
    expect(await activeLinks('foreign')).toBe(0);
    const set = await one<{ source: string; status: string; id: string }>(
      "SELECT id,source,status FROM change_sets WHERE source='import'",
    );
    expect(set).toMatchObject({ source: 'import', status: 'applied' });
    expect(await count('audit_log', `change_set_id='${set!.id}'`)).toBe(3);
    const upload = await one<{ origin: string; state: string; user_id: string }>(
      'SELECT origin,state,user_id FROM document_uploads',
    );
    expect(upload).toEqual({ origin: 'email', state: 'verified', user_id: 'owner' });
    expect(await env.FILES.head(`document-originals/t1/${i!.sha256}`)).not.toBeNull();
    const email = await one<{ status: string; result: string }>(
      'SELECT status,result FROM inbound_emails',
    );
    expect(email!.status).toBe('processed');
    expect(JSON.parse(email!.result)).toMatchObject([
      { status: 'document', documentIntakeId: i!.id },
    ]);
  });

  it('does not create a second original, intake or link for a repeated email or upload', async () => {
    await tx('tx1', -121000);
    const original = pdf();
    await mail(invoice({}, original));
    await mail(invoice({}, original));
    expect(await count('document_intakes')).toBe(1);
    expect(await count('document_uploads')).toBe(1);
    expect(await count('documents')).toBe(1);
    expect(await count('document_links')).toBe(1);
    expect((await intakes())[0]!.received_count).toBe(2);
    const last = await one<{ result: string }>(
      'SELECT result FROM inbound_emails ORDER BY received_at DESC, rowid DESC',
    );
    expect(JSON.parse(last!.result)[0].message).toMatch(/už byl přijat/);
    const uploadId = await verifiedUpload(original);
    await expect(
      registerFacts(
        scope(),
        { userId: 'owner' },
        { uploadId, amountMinor: 121000, currency: 'CZK', date: '2026-03-01' },
        'ui',
      ),
    ).rejects.toThrow(/už je evidován/);
    expect(await count('document_links')).toBe(1);
  });

  it('keeps ambiguous amount-only matches for review with candidates', async () => {
    await tx('tx1', -121000);
    await tx('tx2', -121000, { date: '2026-03-07' });
    await mail(invoice());
    const [i] = await intakes();
    expect(i).toMatchObject({ status: 'review', reason: 'ambiguous', candidate_count: 2 });
    expect(JSON.parse(String(i!.candidates))).toEqual(['tx1', 'tx2']);
    expect(await count('document_links')).toBe(0);
    expect(await count('documents')).toBe(0);
  });

  it('respects the date window and links later via the nightly run', async () => {
    await tx('early', -121000, { date: day(-40) });
    await mail(invoice({ date: day() }));
    expect((await intakes())[0]!.status).toBe('waiting');
    await tx('late', -121000, { date: day(40) });
    const run = await runDocumentMatching(env, day(41));
    expect(run.t1).toMatchObject({ examined: 1, linked: 1 });
    expect(await activeLinks('late')).toBe(1);
    expect(await activeLinks('early')).toBe(0);
  });

  it('rotates the nightly batch so later waiting documents are not starved', async () => {
    const n = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201)`;
    await sql(
      `${n} INSERT INTO document_uploads(tenant_id,id,user_id,client_id,name,expected_hash,size,next_part,state,mime,document_id,expires_at,created_at)
       SELECT 't1','u'||i,'owner','c'||i,'x.pdf',printf('%064d',i),1,1,'verified','application/pdf','d'||i,'2020-01-01','2020-01-01T00:00:00.000Z' FROM n`,
    );
    await sql(
      `${n} INSERT INTO document_intakes(tenant_id,id,sha256,upload_id,document_id,origin,facts_source,facts_ref,amount,currency,document_date,vs,status,evaluated_at,created_at)
       SELECT 't1','i'||i,printf('%064d',i),'u'||i,'d'||i,'email','isdoc','test',1000+i,'CZK',?1,CAST(i AS TEXT),'waiting',
         CASE WHEN i < 201 THEN '2026-01-01T00:00:00.000Z' END,printf('2020-01-01T00:%02d:%02d.000Z',i/60,i%60) FROM n`,
      day(),
    );
    const run = await reevaluateIntakes(scope(), day());
    expect(run.examined).toBe(200);
    const last = await one<{ evaluated_at: string | null }>(
      "SELECT evaluated_at FROM document_intakes WHERE id='i201'",
    );
    expect(last!.evaluated_at).not.toBeNull();
  });

  it('gives up waiting after the window with a concrete reason', async () => {
    await mail(invoice({ date: day() }));
    await runDocumentMatching(env, day(45));
    expect((await intakes())[0]!.status).toBe('waiting');
    await runDocumentMatching(env, day(46));
    expect((await intakes())[0]).toMatchObject({ status: 'review', reason: 'no_match' });
  });

  it('flags a different currency, partial payments and missing facts', async () => {
    await tx('eur', -121000, { currency: 'EUR', vs: '55' });
    await mail(invoice({ vs: '55' }));
    await tx('part', -60000, { vs: '66' });
    await mail(invoice({ vs: '66' }));
    await mail([{ name: 'uctenka.pdf', type: 'application/pdf', data: pdf() }], {
      subject: 'Doklad z obchodu',
    });
    await mail(invoice({ deposits: '500.00', vs: '99' }));
    const rows = await intakes();
    expect(rows.map((r) => r.reason)).toEqual([
      'currency_mismatch',
      'partial',
      'missing_facts',
      'partial',
    ]);
    expect(rows[2]!.facts_issue).toMatch(/strukturované údaje/);
    expect(await count('document_links')).toBe(0);
  });

  it('uses a printed SPD string as provenance and ignores inline images', async () => {
    await tx('tx1', -45000, { vs: '42', date: '2026-03-09' });
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    await mail(
      [
        { name: 'logo.png', type: 'image/png', data: png, inline: true },
        {
          name: 'uctenka.pdf',
          type: 'application/pdf',
          data: pdf('SPD*1.0*AM:450.00*CC:CZK*X-VS:0042*DT:20260310'),
        },
      ],
      { subject: 'Uctenka' },
    );
    const [i] = await intakes();
    expect(i).toMatchObject({ status: 'linked', facts_source: 'spd', vs: '42' });
    expect(await count('document_intakes')).toBe(1);
  });

  it('flags a different document with the same facts as a possible repeated import', async () => {
    await mail(invoice({ vs: '31', date: day() }));
    await mail(invoice({ vs: '31', date: day() }));
    const rows = await intakes();
    expect(rows.map((r) => r.status)).toEqual(['waiting', 'review']);
    expect(rows[1]!.reason).toBe('duplicate_facts');
  });

  it('quarantines documents from unknown senders and imports them after approval', async () => {
    await sql("DELETE FROM email_senders WHERE tenant_id='t1'");
    await sql("INSERT INTO email_senders(tenant_id,pattern) VALUES('t1','owner@example.com')");
    await tx('tx1', -121000);
    await mail(invoice());
    expect(await count('document_intakes')).toBe(0);
    const row = await one<{ id: string }>(
      "SELECT id FROM inbound_emails WHERE status='sender_not_allowed'",
    );
    const held = await env.FILES.list({
      prefix: `inbound/t1/${row!.id}/`,
      include: ['customMetadata'],
    });
    expect(held.objects.map((o) => o.customMetadata?.kind).sort()).toEqual(['isdoc', 'original']);
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
      await sha256Hex(token),
    );
    const res = await app.request(
      `${BASE}/t/t1/emaily/prijate/${row!.id}/povolit`,
      {
        method: 'POST',
        headers: {
          cookie: `__Host-session=${token}`,
          origin: BASE,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: '',
      },
      { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } },
    );
    expect(res.status).toBe(303);
    expect((await intakes())[0]).toMatchObject({ status: 'linked', inbound_email_id: row!.id });
  });

  it('validates a document before any PDF text extraction', async () => {
    const seen: number[] = [];
    const text = async (data: Uint8Array) => {
      seen.push(data.length);
      return '';
    };
    const active = new TextEncoder().encode(
      new TextDecoder()
        .decode(minimalPdf([{ x: 10, y: 10, text: 'Synthetic text' }]))
        .replace('/Type /Catalog', '/Type /Catalog /OpenAction << /S /JavaScript /JS (x) >>'),
    );
    await mail([{ name: 'doklad.pdf', type: 'application/pdf', data: active }], {
      subject: 'Doklad',
      text,
    });
    expect(seen).toEqual([]);
    expect(await count('document_intakes')).toBe(0);
    const r = await one<{ result: string }>('SELECT result FROM inbound_emails');
    expect(JSON.parse(r!.result)[0]).toMatchObject({ status: 'error' });
    await mail([{ name: 'doklad.pdf', type: 'application/pdf', data: pdf() }], {
      subject: 'Doklad',
      text,
    });
    expect(seen).toHaveLength(1);
  });

  it('isolates families: the inbox decides the tenant and candidates stay in it', async () => {
    await tx('tx1', -121000);
    await tx('foreign', -121000, { tenant: 't2', account: 'a2' });
    const original = pdf();
    await mail(invoice({}, original));
    await mail(invoice({}, original), { to: `vypisy+vjiny@${DOMAIN}` });
    const rows = await env.DB.prepare(
      'SELECT tenant_id,status,id FROM document_intakes ORDER BY tenant_id',
    ).all<{ tenant_id: string; status: string; id: string }>();
    expect(rows.results.map((r) => [r.tenant_id, r.status])).toEqual([
      ['t1', 'linked'],
      ['t2', 'linked'],
    ]);
    expect(rows.results[0]!.id).not.toBe(rows.results[1]!.id);
    expect(await activeLinks('tx1')).toBe(1);
    expect(await activeLinks('foreign')).toBe(1);
    expect(await count('document_links', "tenant_id='t1' AND transaction_id='foreign'")).toBe(0);
    await expect(intakeDetail(scope('owner', 't2'), rows.results[0]!.id)).rejects.toThrow(
      /nalezen/,
    );
  });

  it('reports R2 failures without leaving catalog rows and accepts a later retry', async () => {
    await tx('tx1', -121000);
    const broken = new Proxy(env.FILES, {
      get(target, key) {
        if (key === 'put') return () => Promise.reject(new Error('R2 down'));
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const original = pdf();
    await mail(invoice({}, original), { files: broken });
    expect(await count('document_intakes')).toBe(0);
    expect(await count('document_uploads')).toBe(0);
    const failed = await one<{ result: string }>('SELECT result FROM inbound_emails');
    expect(JSON.parse(failed!.result)[0]).toMatchObject({ status: 'error' });
    await mail(invoice({}, original));
    expect((await intakes())[0]!.status).toBe('linked');
  });

  it('rejects an email document for a family without an active owner', async () => {
    await sql("UPDATE users SET disabled=1 WHERE id='owner'");
    await mail(invoice());
    expect(await count('document_intakes')).toBe(0);
    const r = await one<{ result: string }>('SELECT result FROM inbound_emails');
    expect(JSON.parse(r!.result)[0].message).toMatch(/vlastníka/);
  });
});

describe('concurrency, decisions and undo', () => {
  async function pendingIntake(vs: string | null) {
    const bytes = pdf();
    const uploadId = await verifiedUpload(bytes);
    const sha = await hash(bytes);
    const docId = 'doc-' + (await sha256Hex('t1:' + sha));
    const id = 'intake-' + (await sha256Hex('t1:' + sha));
    await sql(
      `INSERT INTO document_intakes(tenant_id,id,sha256,upload_id,document_id,origin,facts_source,facts_ref,amount,currency,document_date,vs)
       VALUES('t1',?1,?2,?3,?4,'email','isdoc','test',121000,'CZK','2026-03-01',?5)`,
      id,
      sha,
      uploadId,
      docId,
      vs,
    );
    return id;
  }

  it('lets only one of two concurrent documents claim the same payment', async () => {
    await tx('tx1', -121000);
    const a = await pendingIntake('11');
    const b = await pendingIntake('22');
    const results = await Promise.all([evaluateIntake(scope(), a), evaluateIntake(scope(), b)]);
    expect(results.map((r) => r.intake.status).sort()).toEqual(['linked', 'review']);
    expect(results.find((r) => r.intake.status === 'review')!.intake.reason).toBe(
      'candidate_linked',
    );
    expect(await activeLinks('tx1')).toBe(1);
  });

  it('reverts an automatic link without deleting the original or the payment and never relinks', async () => {
    await tx('tx1', -121000);
    await mail(invoice());
    const [i] = await intakes();
    await revertAutoLink(scope(), 'owner', String(i!.id));
    expect(await activeLinks('tx1')).toBe(0);
    expect(await count('documents')).toBe(0);
    expect(await count('transactions', "id='tx1'")).toBe(1);
    expect(await env.FILES.head(`document-originals/t1/${i!.sha256}`)).not.toBeNull();
    expect((await intakes())[0]).toMatchObject({ status: 'review', reason: 'decided' });
    await runDocumentMatching(env, '2026-03-10');
    expect(await activeLinks('tx1')).toBe(0);
  });

  it('lets the owner confirm a candidate and dismiss another only through approved sets', async () => {
    await tx('tx1', -121000);
    await tx('tx2', -121000);
    await mail(invoice());
    const [i] = await intakes();
    const owner = { userId: 'owner' };
    const confirm = await proposeDocuments(scope(), owner, {
      reason: 'Potvrzení',
      operations: [
        { kind: 'confirm_document_match', intakeId: String(i!.id), transactionId: 'tx2' },
      ],
    });
    expect(await activeLinks('tx2')).toBe(0);
    await decideApproved(scope(), confirm, 'owner', 'apply');
    expect(await activeLinks('tx2')).toBe(1);
    expect((await intakes())[0]!.status).toBe('linked');
    await expect(
      proposeDocuments(scope(), owner, {
        reason: 'Odmítnutí',
        operations: [{ kind: 'dismiss_document_match', intakeId: String(i!.id), note: '' }],
      }),
    ).rejects.toThrow();
    await decideApproved(scope(), confirm, 'owner', 'revert');
    expect(await activeLinks('tx2')).toBe(0);
    expect((await intakes())[0]!.status).toBe('review');
    const dismiss = await proposeDocuments(scope(), owner, {
      reason: 'Odmítnutí',
      operations: [{ kind: 'dismiss_document_match', intakeId: String(i!.id), note: 'Není náš' }],
    });
    await decideApproved(scope(), dismiss, 'owner', 'apply');
    expect((await intakes())[0]).toMatchObject({ status: 'dismissed', decision_note: 'Není náš' });
    expect(await count('audit_log', "entity='document_intakes'")).toBe(3);
  });

  it('never auto-links facts from UI or MCP and proposes the unique match instead', async () => {
    await tx('tx1', -121000, { vs: '5' });
    const uploadId = await verifiedUpload(pdf());
    const intake = await registerFacts(
      scope(),
      { userId: 'owner' },
      { uploadId, amountMinor: 121000, currency: 'CZK', date: '2026-03-01', vs: '005' },
      'mcp',
    );
    expect(intake).toMatchObject({
      status: 'review',
      reason: 'unique_match',
      facts_source: 'mcp',
      vs: '5',
    });
    expect(await count('document_links')).toBe(0);
    await expect(
      registerFacts(
        scope(),
        { userId: 'owner' },
        { uploadId, amountMinor: 0, currency: 'CZK', date: '2026-03-01' },
        'mcp',
      ),
    ).rejects.toThrow(/Neplatné údaje/);
  });

  it('returns an explicit proposal from the MCP facts tool and keeps email facts immutable in D1', async () => {
    await tx('tx1', -121000, { vs: '9' });
    await sql(
      `INSERT INTO mcp_connections(id,user_id,client_id,client_name,redirect_host,scopes) VALUES('conn','owner','client','Klient','client.test','mcp:read mcp:write')`,
    );
    await sql(
      `INSERT INTO mcp_connection_households(connection_id,tenant_id,user_id,level) VALUES('conn','t1','owner','apply')`,
    );
    const uploadId = await verifiedUpload(pdf(), scope(), {
      userId: 'owner',
      connectionId: 'conn',
    });
    const tool = DOCUMENT_TOOLS.find((t) => t.name === 'register_document_facts')!;
    const out = (await tool.run(
      { uploadId, amountMinor: 121000, currency: 'CZK', date: '2026-03-01', vs: '0009' },
      { tenant: scope(), userId: 'owner', connectionId: 'conn', files: env.FILES },
    )) as { proposal: { requiresExplicitConfirmation: boolean; status: string } };
    expect(out.proposal).toMatchObject({ requiresExplicitConfirmation: true, status: 'proposed' });
    expect(await count('document_links')).toBe(0);
    await mail(invoice());
    const email = (await intakes()).find((r) => r.origin === 'email')!;
    await expect(sql('UPDATE document_intakes SET amount=1 WHERE id=?1', email.id)).rejects.toThrow(
      /immutable/,
    );
    await expect(
      sql("UPDATE document_intakes SET inbound_email_id='x' WHERE id=?1", email.id),
    ).rejects.toThrow(/immutable/);
  });

  it('hides match staging from guests and documents-only access', async () => {
    await mail(invoice());
    await expect(listIntakes(scope('guest', 't1', ['documents']))).rejects.toThrow();
    await expect(listIntakes(scope('member'))).rejects.toThrow();
    expect((await listIntakes(scope(), { filter: 'vse' })).items).toHaveLength(1);
  });
});

describe('matching UI', () => {
  async function cookie(user: string) {
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      user,
    );
    return `__Host-session=${token}`;
  }
  const target = { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } };

  it('lets the owner pick any free family payment for a document without candidates', async () => {
    await tx('tx1', -45000, { date: day(-3) });
    await tx('taken', -121000, { date: day(-2) });
    await tx('foreign', -45000, { tenant: 't2', account: 'a2', date: day(-3) });
    await mail(invoice({ date: day() }));
    expect(await activeLinks('taken')).toBe(1);
    await mail([{ name: 'uctenka.pdf', type: 'application/pdf', data: pdf() }], {
      subject: 'Doklad',
    });
    const i = (await intakes()).find((r) => r.reason === 'missing_facts')!;
    expect(JSON.parse(String(i.candidates))).toEqual([]);
    const owner = await cookie('owner');
    const html = await (
      await app.request(
        `${BASE}/t/t1/doklady/parovani/${i.id}`,
        { headers: { cookie: owner } },
        target,
      )
    ).text();
    expect(html).toContain('Vybrat jiný pohyb');
    expect(html).toContain('<option value="tx1"');
    expect(html).not.toContain('value="taken"');
    expect(html).not.toContain('value="foreign"');
    const res = await app.request(
      `${BASE}/t/t1/doklady/parovani/${i.id}/navrh`,
      {
        method: 'POST',
        headers: {
          cookie: owner,
          origin: BASE,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'kind=confirm_document_match&transactionId=tx1',
      },
      target,
    );
    expect(res.status).toBe(303);
    const setId = res.headers.get('location')!.split('/').pop()!;
    await decideApproved(scope(), setId, 'owner', 'apply');
    expect(await activeLinks('tx1')).toBe(1);
    expect((await intakes()).find((r) => r.id === i.id)!.status).toBe('linked');
    const foreign = await app.request(
      `${BASE}/t/t1/doklady/parovani/${i.id}/navrh`,
      {
        method: 'POST',
        headers: {
          cookie: owner,
          origin: BASE,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'kind=confirm_document_match&transactionId=foreign',
      },
      target,
    );
    expect(foreign.status).toBe(409);
  });

  it('rejects two matched documents for one payment within a single set, at proposal and at apply', async () => {
    await tx('tx1', -121000, { date: day() });
    await mail([{ name: 'a.pdf', type: 'application/pdf', data: pdf() }], { subject: 'Doklad' });
    await mail([{ name: 'b.pdf', type: 'application/pdf', data: pdf() }], { subject: 'Doklad' });
    const [a, b] = await intakes();
    const ops = [
      { kind: 'confirm_document_match', intakeId: String(a!.id), transactionId: 'tx1' },
      { kind: 'confirm_document_match', intakeId: String(b!.id), transactionId: 'tx1' },
    ];
    await expect(
      proposeDocuments(scope(), { userId: 'owner' }, { reason: 'Dvojí výběr', operations: ops }),
    ).rejects.toThrow(/jiný doklad/);
    const doc = async (row: Record<string, unknown>) => {
      const up = await one<Record<string, unknown>>(
        'SELECT id,name,expected_hash,size,mime FROM document_uploads WHERE id=?1',
        row.upload_id,
      );
      return [
        {
          action: 'insert' as const,
          entity: 'documents',
          values: {
            id: row.document_id,
            upload_id: up!.id,
            name: up!.name,
            sha256: up!.expected_hash,
            size: up!.size,
            mime: up!.mime,
          },
        },
        {
          action: 'insert' as const,
          entity: 'document_links',
          values: {
            id: 'l-' + String(row.id),
            document_id: row.document_id,
            transaction_id: 'tx1',
            active: 1,
          },
        },
        {
          action: 'update' as const,
          entity: 'document_intakes',
          id: String(row.id),
          values: { status: 'linked' },
        },
      ];
    };
    await expect(
      applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
        ...(await doc(a!)),
        ...(await doc(b!)),
      ]),
    ).rejects.toThrow(/two matched documents/);
    expect(await activeLinks('tx1')).toBe(0);
    const single = await proposeDocuments(
      scope(),
      { userId: 'owner' },
      {
        reason: 'Jeden',
        operations: [ops[0]!],
      },
    );
    await decideApproved(scope(), single, 'owner', 'apply');
    expect(await activeLinks('tx1')).toBe(1);
  });

  it('refuses to confirm a payment that already has another document, also at approval time', async () => {
    await tx('tx1', -121000, { date: day() });
    await mail([{ name: 'a.pdf', type: 'application/pdf', data: pdf() }], { subject: 'Doklad' });
    const [first] = await intakes();
    const owner = { userId: 'owner' };
    const pending = await proposeDocuments(scope(), owner, {
      reason: 'Ruční výběr',
      operations: [
        { kind: 'confirm_document_match', intakeId: String(first!.id), transactionId: 'tx1' },
      ],
    });
    await mail(invoice({ date: day() }));
    expect(await activeLinks('tx1')).toBe(1);
    await expect(decideApproved(scope(), pending, 'owner', 'apply')).rejects.toThrow();
    expect(await activeLinks('tx1')).toBe(1);
    expect((await intakes())[0]!.status).toBe('review');
    await expect(
      proposeDocuments(scope(), owner, {
        reason: 'Ruční výběr',
        operations: [
          { kind: 'confirm_document_match', intakeId: String(first!.id), transactionId: 'tx1' },
        ],
      }),
    ).rejects.toThrow(/jiný doklad/);
  });
  it('shows the owner review list, detail and review group; guests and cross-site posts are refused', async () => {
    await tx('tx1', -121000);
    await tx('tx2', -121000);
    await mail(invoice());
    const [i] = await intakes();
    const owner = await cookie('owner');
    const list = await app.request(
      `${BASE}/t/t1/doklady/parovani`,
      { headers: { cookie: owner } },
      target,
    );
    expect(list.status).toBe(200);
    expect(await list.text()).toContain('Více kandidátů');
    const detail = await app.request(
      `${BASE}/t/t1/doklady/parovani/${i!.id}`,
      { headers: { cookie: owner } },
      target,
    );
    const html = await detail.text();
    expect(html).toContain('příloha ISDOC');
    expect(html).toContain('confirm_document_match');
    const review = await app.request(
      `${BASE}/t/t1/ke-kontrole`,
      { headers: { cookie: owner } },
      target,
    );
    expect(await review.text()).toContain('Doklady k párování');
    const guest = await app.request(
      `${BASE}/t/t1/doklady/parovani/${i!.id}`,
      { headers: { cookie: await cookie('guest') } },
      target,
    );
    expect(guest.status).toBe(403);
    const forged = await app.request(
      `${BASE}/t/t1/doklady/parovani/${i!.id}/navrh`,
      {
        method: 'POST',
        headers: {
          cookie: owner,
          origin: 'https://evil.example',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'kind=confirm_document_match&transactionId=tx1',
      },
      target,
    );
    expect(forged.status).toBe(403);
    const proposed = await app.request(
      `${BASE}/t/t1/doklady/parovani/${i!.id}/navrh`,
      {
        method: 'POST',
        headers: {
          cookie: owner,
          origin: BASE,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'kind=confirm_document_match&transactionId=tx1',
      },
      target,
    );
    expect(proposed.status).toBe(303);
    expect(proposed.headers.get('location')).toMatch(/\/zmeny\//);
    const original = await app.request(
      `${BASE}/t/t1/doklady/stahnout/prijem/${i!.id}`,
      { method: 'POST', headers: { cookie: owner, origin: BASE } },
      target,
    );
    expect(original.status).toBe(200);
    expect(original.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(original.headers.get('content-security-policy')).toContain('sandbox');
    expect(original.headers.get('cache-control')).toContain('no-store');
    const guestOriginal = await app.request(
      `${BASE}/t/t1/doklady/stahnout/prijem/${i!.id}`,
      { method: 'POST', headers: { cookie: await cookie('guest'), origin: BASE } },
      target,
    );
    expect(guestOriginal.status).toBe(403);
  });
});
