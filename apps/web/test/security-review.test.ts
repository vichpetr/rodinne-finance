import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { importAttachments, MAX_EMAIL_ATTACHMENTS, receiveEmail } from '../src/email';
import { errorSummary, isDatabaseBusy } from '../src/log';
import { importStatement } from '../src/statements/import';
import { parseTabularStatement, verifyXlsxArchive } from '../src/statements/tabular';
import { TenantScope } from '../src/tenancy';
import { george } from './statements/xlsx-fixtures';

const BASE = 'https://app.test';
const DOMAIN = env.EMAIL_DOMAIN!;
// Syntetická „citlivá“ data, která se nesmějí objevit v logu.
const SECRET = 'Jan Testovací 000000-1111111111/9901 částka 4321,00';

const owner = () =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'A', role: 'owner', modules: null });

function logged(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls
    .flat()
    .map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a)))
    .join('\n');
}

beforeEach(async () => {
  for (const t of [
    'inbound_emails',
    'email_senders',
    'email_inboxes',
    'statements',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES ('owner', 'owner@example.com')"),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner')",
    ),
    env.DB.prepare("INSERT INTO email_inboxes (tenant_id, local_part) VALUES ('t1', 'vtest')"),
    env.DB.prepare(
      "INSERT INTO email_senders (tenant_id, pattern) VALUES ('t1', 'banka@example.com')",
    ),
  ]);
});

afterEach(() => vi.restoreAllMocks());

describe('logy bez dat rodiny', () => {
  it('errorSummary nechá jméno chyby a místo v kódu, text zprávy ne', () => {
    const summary = errorSummary(
      new SyntaxError(`Unexpected token, "${SECRET}" is not valid JSON`),
    );
    expect(summary).toMatch(/^SyntaxError/);
    expect(summary).not.toContain('000000');
    expect(summary).not.toContain('Testovací');
    expect(
      errorSummary(new Error("D1_TYPE_ERROR: Type 'bigint' not supported for value '42'")),
    ).toContain('D1_TYPE_ERROR: Type … not supported for value …');
  });

  it('neočekávaná chyba požadavku se nezaloguje s textem zprávy', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    app.get('/zkouska-chyby', () => {
      throw new TypeError(SECRET);
    });
    const token = 'token-owner';
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    const res = await app.request(
      `${BASE}/zkouska-chyby`,
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('Něco se pokazilo');
    expect(text).toContain('href="/zkouska-chyby"');
    expect(text).not.toContain('000000');
    expect(res.headers.get('retry-after')).toBeNull();
    expect(spy).toHaveBeenCalled();
    expect(logged(spy)).toContain('TypeError');
    expect(logged(spy)).not.toContain('000000');
  });

  it('přetížená databáze vrátí 503 s možností zkusit znovu, HTML i JSON', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const busy = () => {
      throw new Error(
        'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.',
      );
    };
    app.get('/zkouska-vytizeni', busy);
    app.post('/zkouska-vytizeni', busy);
    const token = 'token-busy';
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    const cookie = `__Host-session=${token}`;
    const get = await app.request(`${BASE}/zkouska-vytizeni?x=1`, { headers: { cookie } }, env);
    expect(get.status).toBe(503);
    expect(get.headers.get('retry-after')).toBe('10');
    const html = await get.text();
    expect(html).toContain('vytížená');
    expect(html).toContain('href="/zkouska-vytizeni?x=1"');
    const json = await app.request(
      `${BASE}/zkouska-vytizeni`,
      { headers: { cookie, accept: 'application/json' } },
      env,
    );
    expect(json.status).toBe(503);
    expect(await json.json()).toMatchObject({ retryable: true });
    expect(
      isDatabaseBusy(new Error('D1_ERROR: D1 DB exceeded its CPU time limit and was reset.')),
    ).toBe(true);
    expect(isDatabaseBusy(new Error('D1_ERROR: UNIQUE constraint failed'))).toBe(false);
  });

  it('selhání importu přílohy e-mailu se nezaloguje s textem zprávy', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = {
      put: async () => {
        throw new Error(SECRET);
      },
    } as unknown as R2Bucket;
    const [result] = await importAttachments(
      owner(),
      failing,
      [{ filename: 'vypis.csv', data: new TextEncoder().encode('a;b\n1;2\n') }],
      null,
    );
    expect(result!.status).toBe('error');
    expect(logged(spy)).toContain('email import failed');
    expect(logged(spy)).not.toContain('000000');
  });
});

describe('příjem e-mailu', () => {
  function raw(attachments: number): string {
    const parts = ['--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nVýpisy\r\n'];
    for (let i = 0; i < attachments; i++)
      parts.push(
        `--b1\r\nContent-Type: text/csv; name="v${i}.csv"\r\nContent-Disposition: attachment; filename="v${i}.csv"\r\n` +
          `Content-Transfer-Encoding: base64\r\n\r\n${btoa('a;b\n1;2\n')}\r\n`,
      );
    return (
      `From: banka@example.com\r\nTo: x@${DOMAIN}\r\nSubject: Vypisy\r\nMIME-Version: 1.0\r\n` +
      `Content-Type: multipart/mixed; boundary="b1"\r\n\r\n${parts.join('')}--b1--\r\n`
    );
  }

  it('zprávu s příliš mnoha přílohami zaeviduje jako chybu a nic z ní neuloží', async () => {
    const bytes = new TextEncoder().encode(raw(MAX_EMAIL_ATTACHMENTS + 1));
    await receiveEmail(
      {
        from: 'banka@example.com',
        to: `vypisy+vtest@${DOMAIN}`,
        raw: new Response(bytes).body!,
        rawSize: bytes.byteLength,
        setReject: () => {},
      },
      env,
    );
    const row = await env.DB.prepare(
      'SELECT status, attachments, snippet FROM inbound_emails',
    ).first<{ status: string; attachments: number; snippet: string }>();
    expect(row).toMatchObject({ status: 'error', attachments: MAX_EMAIL_ATTACHMENTS + 1 });
    expect(row!.snippet).toContain(`nejvýš ${MAX_EMAIL_ATTACHMENTS}`);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM statements').first('n')) ?? 0).toBe(0);
    expect((await env.FILES.list({ prefix: 'inbound/t1/' })).objects).toHaveLength(0);
    expect((await env.FILES.list({ prefix: 'statements/t1/' })).objects).toHaveLength(0);
  });
});

/** Minimální ZIP s jednou položkou; deklarované velikosti jde podvrhnout. */
async function zipWith(name: string, content: Uint8Array, declaredSize?: number) {
  const compressed = new Uint8Array(
    await new Response(
      new Blob([content]).stream().pipeThrough(new CompressionStream('deflate-raw')),
    ).arrayBuffer(),
  );
  const nameBytes = new TextEncoder().encode(name);
  const size = declaredSize ?? content.length;
  const local = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(local.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(8, 8, true);
  lv.setUint32(18, compressed.length, true);
  lv.setUint32(22, size, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(10, 8, true);
  cv.setUint32(20, compressed.length, true);
  cv.setUint32(24, size, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, 0, true);
  central.set(nameBytes, 46);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  const cdOffset = local.length + compressed.length;
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, cdOffset, true);
  const out = new Uint8Array(cdOffset + central.length + end.length);
  out.set(local, 0);
  out.set(compressed, local.length);
  out.set(central, cdOffset);
  out.set(end, cdOffset + central.length);
  return out;
}

const endOfDirectory = (data: Uint8Array) => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = data.length - 22; i >= 0; i--) if (view.getUint32(i, true) === 0x06054b50) return i;
  throw new Error('no EOCD');
};

describe('XLSX bomby', () => {
  const row = [
    'Test účet',
    '000000-1111111111/9901',
    new Date('2026-12-01T00:00:00Z'),
    'Obchod Test',
    null,
    null,
    null,
    -1,
    'CZK',
    null,
    null,
    'cs-test-1',
  ];

  it('pustí skutečný XLSX export', async () => {
    await expect(verifyXlsxArchive(george([row]))).resolves.toBeUndefined();
  });

  it('odmítne položku, která se rozbalí na víc, než tvrdí hlavičky', async () => {
    const bomb = await zipWith('xl/workbook.xml', new Uint8Array(20 * 1024 * 1024), 1000);
    expect(bomb.length).toBeLessThan(100 * 1024);
    await expect(verifyXlsxArchive(bomb)).rejects.toThrow(/rozbalení/);
    const genuine = await zipWith('xl/workbook.xml', new TextEncoder().encode('<x/>'));
    await expect(verifyXlsxArchive(genuine)).resolves.toBeUndefined();
  });

  it('výpis s bombou skončí jako nepřečtený bez rozbalení v SheetJS', async () => {
    const bomb = await zipWith('xl/workbook.xml', new Uint8Array(20 * 1024 * 1024), 1000);
    const result = await importStatement(owner(), env.FILES, {
      data: bomb,
      filename: 'export.xlsx',
      source: 'upload',
      userId: 'owner',
    });
    expect(result).toMatchObject({ status: 'failed', message: expect.stringMatching(/rozbalení/) });
  });

  it('odmítne druhý konec adresáře v komentáři, který by SheetJS četl místo ověřeného', () => {
    const data = george([row]);
    const fake = new Uint8Array(26);
    new DataView(fake.buffer).setUint32(0, 0x06054b50, true);
    const withComment = new Uint8Array(data.length + fake.length);
    withComment.set(data);
    withComment.set(fake, data.length);
    const end = endOfDirectory(data);
    new DataView(withComment.buffer).setUint16(end + 20, fake.length, true);
    expect(() => parseTabularStatement(withComment, 'g.xlsx')).toThrow(/rozbalení/);
  });

  it('odmítne rozdílný počet záznamů na disku a celkem', () => {
    const data = george([row]);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const end = endOfDirectory(data);
    view.setUint16(end + 8, view.getUint16(end + 10, true) + 1, true);
    expect(() => parseTabularStatement(data, 'g.xlsx')).toThrow(/rozbalení/);
  });
});
