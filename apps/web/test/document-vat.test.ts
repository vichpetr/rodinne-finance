import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { proposeDocuments } from '../src/documents/domain';
import { objectKey } from '../src/documents/upload';
import { crc32, vatCsv, vatDocuments, vatReport } from '../src/documents/vat';
import { decideApproved } from '../src/mcp/approved-changes';
import { maskAccounts } from '../src/mcp/mask';
import { TenantScope, type Module, type Role } from '../src/tenancy';

const BASE = 'https://finance.example';
const ORIGINAL = 'synteticky';
const scopeAs = (role: Role = 'owner', modules: Module[] | null = null) =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'Test', role, modules });
const owner = () => scopeAs();
const actor = { userId: 'owner' };
const TAX = {
  kind: 'set_document_tax',
  documentId: 'd1',
  direction: 'received',
  regime: 'domestic',
  counterpartyName: 'Syntetický dodavatel s.r.o.',
  counterpartyVatId: 'CZ00000000',
  documentNumber: 'FV-0001',
  taxableOn: '2026-02-10',
  businessShare: 50,
  lines: [
    { rate: '21', baseMinor: 1000000, vatMinor: 210000 },
    { rate: '12', baseMinor: 10000, vatMinor: 1200 },
  ],
};
const apply = async (op: Record<string, unknown>) =>
  decideApproved(
    owner(),
    await proposeDocuments(owner(), actor, { reason: 'DPH', operations: [op] }),
    'owner',
    'apply',
  );
const Q1 = { from: '2026-01-01', to: '2026-03-31' };

let cookie = '';

beforeEach(async () => {
  await env.DB.batch(
    [
      'document_tax_lines',
      'document_tax',
      'document_warranties',
      'transaction_splits',
      'document_items',
      'document_links',
      'documents',
      'document_uploads',
      'audit_log',
      'change_sets',
      'rule_suggestions',
      'transactions',
      'categories',
      'accounts',
      'memberships',
      'sessions',
      'tenants',
      'users',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  const sha = await sha256Hex(ORIGINAL);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test')"),
    env.DB.prepare(
      "INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL)",
    ),
    env.DB.prepare("INSERT INTO accounts(id,tenant_id,name) VALUES('a1','t1','Běžný test')"),
    env.DB.prepare(
      `INSERT INTO categories(id,tenant_id,name,kind,direction,archived) VALUES
       ('misc','t1','Různé','expense','both',0),('food','t1','Potraviny','expense','expense',0),
       ('drug','t1','Drogerie','expense','expense',0),('ship','t1','Doprava','expense','expense',0),
       ('tipc','t1','Spropitné','expense','expense',0)`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,category_id,type,counterparty_name)
       VALUES('x1','t1','a1','x1','2026-01-05',-100000,'misc','expense','Test obchod')`,
    ),
    env.DB.prepare(
      `INSERT INTO document_uploads(tenant_id,id,user_id,client_id,name,expected_hash,size,next_part,state,mime,document_id,expires_at)
       VALUES('t1','u1','owner','c1','Účtenka.pdf',?1,10,1,'verified','application/pdf','d1','2999-01-01')`,
    ).bind(sha),
    env.DB.prepare(
      "INSERT INTO documents(tenant_id,id,upload_id,name,sha256,size,mime) VALUES('t1','d1','u1','Účtenka.pdf',?1,10,'application/pdf')",
    ).bind(sha),
    env.DB.prepare(
      "INSERT INTO document_links(tenant_id,id,document_id,transaction_id,active) VALUES('t1','l1','d1','x1',1)",
    ),
    env.DB.prepare(
      `INSERT INTO document_items(tenant_id,id,document_id,position,name,total,currency,kind,source) VALUES
       ('t1','i1','d1',1,'Syntetické mléko',60000,'CZK','item','mcp'),
       ('t1','i2','d1',2,'Syntetické mýdlo',30000,'CZK','item','mcp'),
       ('t1','i3','d1',3,'Sleva',-10000,'CZK','discount','mcp'),
       ('t1','i4','d1',4,'Doprava',15000,'CZK','delivery','mcp'),
       ('t1','i5','d1',5,'Spropitné',5000,'CZK','tip','mcp')`,
    ),
  ]);
  const token = crypto.randomUUID();
  cookie = `__Host-session=${token}`;
  await env.DB.prepare(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
  )
    .bind(await sha256Hex(token))
    .run();
});

describe('VAT report', () => {
  it('stores approved tax data and sums deductible VAT by the business share', async () => {
    await apply(TAX);
    const [doc] = await vatDocuments(owner(), Q1);
    expect(doc).toMatchObject({ section: 'B.2', base: 1010000, vat: 211200, issues: [] });
    expect(doc!.lines.map((l) => l.deductible)).toEqual([105000, 600]);
    const report = await vatReport(owner(), Q1);
    expect(report.summary).toEqual([
      expect.objectContaining({
        rate: '21',
        baseMinor: 1000000,
        vatMinor: 210000,
        deductibleMinor: 105000,
      }),
      expect.objectContaining({
        rate: '12',
        baseMinor: 10000,
        vatMinor: 1200,
        deductibleMinor: 600,
      }),
    ]);
    expect(JSON.stringify(report)).not.toContain('CZ00000000');
    expect(report.documents[0]).toMatchObject({ vatIdPresent: true, section: 'B.2' });
    expect((await vatDocuments(owner(), { from: '2026-04-01', to: '2026-06-30' })).length).toBe(0);
  });

  it('flags missing data and a VAT amount that does not fit the rate, and replaces lines on update', async () => {
    await apply(TAX);
    await apply({
      ...TAX,
      counterpartyVatId: null,
      documentNumber: null,
      businessShare: 100,
      lines: [{ rate: '21', baseMinor: 50000, vatMinor: 20000 }],
    });
    const [doc] = await vatDocuments(owner(), Q1);
    expect(doc!.section).toBe('B.3');
    expect(doc!.lines).toHaveLength(1);
    expect(doc!.issues).toEqual([
      'chybí evidenční číslo dokladu',
      'daň 21 % nesedí na základ (rozdíl nad 1 Kč)',
    ]);
    await apply({ kind: 'remove_document_tax', documentId: 'd1' });
    expect(await vatDocuments(owner(), Q1)).toEqual([]);
    expect(
      (await env.DB.prepare('SELECT count(*) AS n FROM document_tax_lines').first<{ n: number }>())!
        .n,
    ).toBe(0);
  });

  it('rejects invalid input and hides the report from non-owners', async () => {
    await expect(
      proposeDocuments(owner(), actor, {
        reason: 'DPH',
        operations: [{ ...TAX, lines: [{ rate: '0', baseMinor: 100, vatMinor: 5 }] }],
      }),
    ).rejects.toThrow(/sazba 0/);
    await expect(
      proposeDocuments(owner(), actor, {
        reason: 'DPH',
        operations: [{ ...TAX, counterpartyVatId: 'cz 1' }],
      }),
    ).rejects.toThrow();
    await expect(vatReport(scopeAs('member'), Q1)).rejects.toThrow(/jen vlastník/);
    await expect(vatReport(owner(), { from: '2026-01-01', to: '2027-06-01' })).rejects.toThrow(
      /nejvýš rok/,
    );
  });

  it('exports CSV for the accountant without formula injection', async () => {
    await apply({ ...TAX, counterpartyName: '=HYPERLINK("x")' });
    const csv = vatCsv(await vatDocuments(owner(), Q1));
    expect(csv.startsWith('\ufeffDUZP;')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain('10000,00;2100,00;50;1050,00;2026-02-10_FV-0001.pdf');
  });

  it('downloads the originals as a ZIP and the CSV over HTTP', async () => {
    await apply(TAX);
    const sha = await sha256Hex(ORIGINAL);
    await env.FILES.put(objectKey(owner(), sha), ORIGINAL);
    const res = await app.request(
      `${BASE}/t/t1/doklady/dph.zip?od=2026-01-01&do=2026-03-31`,
      { headers: { cookie } },
      env,
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('attachment');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 3, 4]);
    expect(new TextDecoder().decode(bytes)).toContain('2026-02-10_FV-0001.pdf');
    expect(new TextDecoder().decode(bytes)).toContain(ORIGINAL);
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    const csv = await app.request(
      `${BASE}/t/t1/doklady/dph.csv?od=2026-01-01&do=2026-03-31`,
      { headers: { cookie } },
      env,
    );
    expect(csv.headers.get('content-type')).toContain('text/csv');
    const page = await (
      await app.request(
        `${BASE}/t/t1/doklady/dph?od=2026-01-01&do=2026-03-31`,
        { headers: { cookie } },
        env,
      )
    ).text();
    expect(page).toContain('Syntetický dodavatel s.r.o.');
    expect(page).toContain('B.2');
  });

  it('finds a document without tax data by name in the selector', async () => {
    const page = async (q: string) =>
      (
        await app.request(
          `${BASE}/t/t1/doklady/dph?od=2026-01-01&do=2026-03-31&hledat=${encodeURIComponent(q)}`,
          { headers: { cookie } },
          env,
        )
      ).text();
    expect(await page('tenka')).toContain('<option value="d1">Účtenka.pdf</option>');
    const none = await page('100%_x');
    expect(none).not.toContain('<option value="d1">');
    expect(none).toContain('neodpovídá hledání');
  });

  it('proposes tax data from the owner form with prefilled items', async () => {
    await env.DB.prepare('DELETE FROM document_items').run();
    await env.DB.prepare(
      `INSERT INTO document_items(tenant_id,id,document_id,position,name,total,currency,vat_rate,vat_amount,kind,source)
       VALUES('t1','i1','d1',1,'Syntetická služba',6050,'CZK','21',1050,'item','mcp'),
             ('t1','i2','d1',2,'Syntetická služba 2',6050,'CZK','21.0',1050,'item','mcp')`,
    ).run();
    const form = await (
      await app.request(`${BASE}/t/t1/doklady/dph/doklad/d1`, { headers: { cookie } }, env)
    ).text();
    expect(form).toContain('name="base_21" inputmode="decimal" value="100,00"');
    const res = await app.request(
      `${BASE}/t/t1/doklady/dph/navrh`,
      {
        method: 'POST',
        headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          documentId: 'd1',
          direction: 'received',
          regime: 'domestic',
          counterpartyName: 'Syntetický dodavatel',
          counterpartyVatId: 'cz 00000000',
          documentNumber: '42',
          taxableOn: '2026-03-01',
          businessShare: '100',
          base_21: '100,00',
          vat_21: '21,00',
          base_12: '',
          vat_12: '',
          base_0: '',
          note: '',
        }).toString(),
      },
      env,
    );
    expect(res.status).toBe(303);
    const preview = await (
      await app.request(`${BASE}${res.headers.get('location')}`, { headers: { cookie } }, env)
    ).text();
    expect(preview).toContain('Daňové údaje dokladu');
    expect(preview).toContain('CZ00000000');
  });

  it('keeps credit note amounts numeric in CSV and hides VAT IDs from MCP output', async () => {
    await apply({ ...TAX, lines: [{ rate: '21', baseMinor: -10000, vatMinor: -2100 }] });
    const csv = vatCsv(await vatDocuments(owner(), Q1));
    expect(csv).toContain(';-100,00;-21,00;50;-10,50;');
    expect(
      maskAccounts({ before: { counterparty_vat_id: 'CZ123456789' }, counterpartyVatId: 'CZ1' }),
    ).toEqual({
      before: { counterparty_vat_id: 'skryto' },
      counterpartyVatId: 'skryto',
    });
  });
});
