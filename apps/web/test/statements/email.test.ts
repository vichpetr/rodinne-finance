import { RB_CSV } from './csv-fixtures';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { flashOf, toastFrom, formError } from '../helpers/flash';
import { app } from '../../src/app';
import { sha256Hex } from '../../src/crypto';
import { importStatement } from '../../src/statements/import';
import { listMemberships, TenantScope } from '../../src/tenancy';
import {
  bodyText,
  normalizePattern,
  quarantinePrefix,
  rawKey,
  receiveEmail,
  senderAllowed,
} from '../../src/email';
import {
  airbank,
  airbankCardAlert,
  airbankIncomingAlert,
  airbankTransferAlert,
  csasBalanceInfo,
  csasCardAlert,
  csasIncoming,
  csob,
  csobOrderAlert,
} from './fixtures';
import { L, LOCKED_PDF_PASSWORD, lockedPdf, minimalPdf } from './helpers';

const BASE = 'https://finance.example';
const DOMAIN = env.EMAIL_DOMAIN!;
const PDF = minimalPdf([{ x: 10, y: 10, text: 'synthetic' }]);
const extract = async () => airbank;

beforeEach(async () => {
  for (const t of [
    'pdf_passwords',
    'inbound_emails',
    'email_senders',
    'email_inboxes',
    'audit_log',
    'transactions',
    'statements',
    'change_sets',
    'accounts',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'Jan.Novak@example.com'), ('member', 'm@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('a1', 't1', 'Běžný', '000000-1111111111', '9901')",
    ),
    env.DB.prepare("INSERT INTO email_inboxes (tenant_id, local_part) VALUES ('t1', 'vsecret')"),
    env.DB.prepare(
      "INSERT INTO email_senders (tenant_id, pattern) VALUES ('t1', 'jan@example.com')",
    ),
  ]);
});

function mime(opts: {
  from: string;
  subject: string;
  pdf?: Uint8Array;
  text?: string;
  filename?: string;
}): string {
  const boundary = 'b1';
  const parts = [
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${opts.text ?? 'Výpis v příloze'}\r\n`,
  ];
  if (opts.pdf) {
    const b64 = btoa(String.fromCharCode(...opts.pdf));
    parts.push(
      `--${boundary}\r\nContent-Type: application/octet-stream; name="${opts.filename ?? 'vypis.pdf'}"\r\n` +
        `Content-Disposition: attachment; filename="${opts.filename ?? 'vypis.pdf'}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64}\r\n`,
    );
  }
  return (
    `From: ${opts.from}\r\nTo: x@${DOMAIN}\r\nSubject: ${opts.subject}\r\nMIME-Version: 1.0\r\n` +
    `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts.join('')}--${boundary}--\r\n`
  );
}

function message(to: string, from: string, raw: string) {
  const bytes = new TextEncoder().encode(raw);
  const rejected: string[] = [];
  return {
    rejected,
    msg: {
      from,
      to,
      raw: new Response(bytes).body!,
      rawSize: bytes.byteLength,
      setReject: (reason: string) => void rejected.push(reason),
    },
  };
}

describe('receiveEmail', () => {
  it('imports allowed CSV and preserves quarantined CSV until the sender is approved', async () => {
    const data = new TextEncoder().encode(RB_CSV);
    const allowed = message(
      `vypisy+vsecret@${DOMAIN}`,
      'jan@example.com',
      mime({ from: 'jan@example.com', subject: 'CSV', pdf: data, filename: 'rb.csv' }),
    );
    await receiveEmail(allowed.msg, env);
    expect(await env.DB.prepare('SELECT amount, account_id FROM transactions').first()).toEqual({
      amount: -123456,
      account_id: 'a1',
    });
    const unknown = message(
      `vypisy+vsecret@${DOMAIN}`,
      'other@example.com',
      mime({ from: 'other@example.com', subject: 'CSV', pdf: data, filename: 'rb.csv' }),
    );
    await receiveEmail(unknown.msg, env);
    const row = await env.DB.prepare(
      "SELECT id, attachments FROM inbound_emails WHERE status = 'sender_not_allowed'",
    ).first<{ id: string; attachments: number }>();
    expect(row!.attachments).toBe(1);
    const quarantined = await env.FILES.get(`inbound/t1/${row!.id}/0.csv`);
    expect(new Uint8Array(await quarantined!.arrayBuffer())).toEqual(data);
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    const sessionCookie = `__Host-session=${token}`;
    const response = await app.request(
      `${BASE}/t/t1/emaily/prijate/${row!.id}/povolit`,
      {
        method: 'POST',
        headers: {
          cookie: sessionCookie,
          origin: BASE,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ email_id: row!.id }),
      },
      env,
    );
    expect(response.status).toBe(303);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM transactions').first()).toEqual({
      n: 1,
    });
    expect(
      await env.DB.prepare('SELECT status FROM inbound_emails WHERE id = ?1').bind(row!.id).first(),
    ).toEqual({ status: 'processed' });
  });

  it('imports a PDF statement forwarded by an allowed sender', async () => {
    const { msg, rejected } = message(
      `vypisy+vsecret@${DOMAIN}`,
      'jan+caf_=vsecret=x@example.com',
      mime({ from: 'Banka <vypisy@banka.example>', subject: 'Výpis', pdf: PDF }),
    );
    await receiveEmail(msg, env, extract);
    expect(rejected).toEqual([]);
    const row = await env.DB.prepare('SELECT * FROM inbound_emails').first<
      Record<string, string>
    >();
    expect(row).toMatchObject({
      tenant_id: 't1',
      status: 'processed',
      attachments: 1,
      snippet: null,
    });
    expect(JSON.parse(row!.result!)).toEqual([
      expect.objectContaining({ filename: 'vypis.pdf', status: 'imported', imported: 3 }),
    ]);
    const st = await env.DB.prepare('SELECT source, tenant_id FROM statements').first();
    expect(st).toEqual({ source: 'email', tenant_id: 't1' });
  });

  it('records but does not import mail from a sender that is not allowed', async () => {
    const { msg } = message(
      `VYPISY+VSECRET@${DOMAIN.toUpperCase()}`,
      'forwarding-noreply@google.example',
      mime({
        from: 'forwarding-noreply@google.example',
        subject: 'Potvrzení',
        text: 'Kód 123456',
        pdf: PDF,
      }),
    );
    await receiveEmail(msg, env, extract);
    const row = await env.DB.prepare('SELECT status, snippet FROM inbound_emails').first();
    expect(row).toEqual({ status: 'sender_not_allowed', snippet: 'Kód 123456' });
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM statements').first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it('rejects unknown addresses and other domains', async () => {
    for (const to of [
      `vypisy+nope@${DOMAIN}`,
      `vsecret@${DOMAIN}`,
      `vypisy@${DOMAIN}`,
      'vypisy+vsecret@other.example',
    ]) {
      const { msg, rejected } = message(
        to,
        'jan@example.com',
        mime({ from: 'jan@example.com', subject: 'x' }),
      );
      await receiveEmail(msg, env, extract);
      expect(rejected, to).toHaveLength(1);
    }
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM inbound_emails').first<{
      n: number;
    }>();
    expect(n!.n).toBe(0);
  });

  it('rejects mail for an archived family', async () => {
    await env.DB.prepare(
      "UPDATE tenants SET archived_at = '2026-12-01T00:00:00.000Z' WHERE id = 't1'",
    ).run();
    const { msg, rejected } = message(
      `vypisy+vsecret@${DOMAIN}`,
      'jan@example.com',
      mime({ from: 'Banka <vypisy@banka.example>', subject: 'Výpis', pdf: PDF }),
    );
    await receiveEmail(msg, env, extract);
    expect(rejected).toHaveLength(1);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM inbound_emails').first<{
      n: number;
    }>();
    expect(n!.n).toBe(0);
  });

  it('accepts the shorter address without a plus sign', async () => {
    await env.DB.prepare(
      "UPDATE email_inboxes SET short_local_part = 'rfkratky' WHERE tenant_id = 't1'",
    ).run();
    const { msg, rejected } = message(
      `RFkratky@${DOMAIN}`,
      'jan@example.com',
      mime({ from: 'Banka <vypisy@banka.example>', subject: 'Výpis', pdf: PDF }),
    );
    await receiveEmail(msg, env, extract);
    expect(rejected).toEqual([]);
    const row = await env.DB.prepare('SELECT tenant_id, status FROM inbound_emails').first();
    expect(row).toEqual({ tenant_id: 't1', status: 'processed' });
  });

  it('notes mail without a PDF', async () => {
    const { msg } = message(
      `vypisy+vsecret@${DOMAIN}`,
      'jan@example.com',
      mime({ from: 'jan@example.com', subject: 'x' }),
    );
    await receiveEmail(msg, env, extract);
    const row = await env.DB.prepare('SELECT id, status FROM inbound_emails').first<{
      id: string;
      status: string;
    }>();
    expect(row!.status).toBe('no_pdf');
    const raw = await env.FILES.get(rawKey('t1', row!.id));
    expect(await raw!.text()).toContain('Subject: x');
  });
});

describe('approving a sender afterwards', () => {
  it('keeps the PDF and imports it once the sender is allowed', async () => {
    const { msg } = message(
      `vypisy+vsecret@${DOMAIN}`,
      'bounce-1@mail.banka.example',
      mime({ from: 'Banka <Vypisy@Banka.example>', subject: 'Výpis', pdf: PDF }),
    );
    await receiveEmail(msg, env, extract);
    const row = await env.DB.prepare('SELECT id, status FROM inbound_emails').first<{
      id: string;
      status: string;
    }>();
    expect(row!.status).toBe('sender_not_allowed');
    const prefix = quarantinePrefix('t1', row!.id);
    expect((await env.FILES.list({ prefix })).objects).toHaveLength(1);

    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    const cookie = `__Host-session=${token}`;
    const page = await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie } }, env);
    expect(await page.text()).toContain('Povolit vypisy@banka.example a nahrát');

    const res = await app.request(
      `${BASE}/t/t1/emaily/prijate/${row!.id}/povolit`,
      { method: 'POST', headers: { cookie, origin: BASE } },
      env,
    );
    expect(res.status).toBe(303);
    const after = await env.DB.prepare('SELECT status, result FROM inbound_emails').first<{
      status: string;
      result: string;
    }>();
    expect(after!.status).toBe('processed');
    expect(JSON.parse(after!.result)).toEqual([expect.objectContaining({ filename: 'vypis.pdf' })]);
    const senders = await env.DB.prepare(
      'SELECT pattern FROM email_senders ORDER BY pattern',
    ).all();
    expect(senders.results).toEqual([
      { pattern: 'jan@example.com' },
      { pattern: 'vypisy@banka.example' },
    ]);
    const st = await env.DB.prepare('SELECT source FROM statements').first();
    expect(st).toEqual({ source: 'email' });
    expect((await env.FILES.list({ prefix })).objects).toHaveLength(0);

    const again = await app.request(
      `${BASE}/t/t1/emaily/prijate/${row!.id}/povolit`,
      { method: 'POST', headers: { cookie, origin: BASE } },
      env,
    );
    expect(again.status).toBe(404);
  });
});

describe('payment alerts', () => {
  it('records a movement from an alert and lets the monthly statement complete it', async () => {
    const plain = (text: string) =>
      `From: info@csas.example\r\nTo: x@${DOMAIN}\r\nSubject: Platba\r\nMIME-Version: 1.0\r\n` +
      `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${text}\r\n`;
    const alert = csasIncoming
      .replace('13. 12. 2026', '5. 11. 2026')
      .replace(/1 250,50/g, '500,00');
    const send = () => {
      const { msg } = message(`vypisy+vsecret@${DOMAIN}`, 'jan@example.com', plain(alert));
      return receiveEmail(msg, env, extract);
    };
    await send();
    await send();
    const rows = await env.DB.prepare('SELECT status, result FROM inbound_emails').all<{
      status: string;
      result: string;
    }>();
    expect(rows.results.map((r) => [r.status, JSON.parse(r.result)[0].status])).toEqual([
      ['processed', 'imported'],
      ['processed', 'duplicate'],
    ]);
    const tx = await env.DB.prepare(
      'SELECT booked_at, amount, message, statement_id FROM transactions',
    ).all();
    expect(tx.results).toEqual([
      { booked_at: '2026-11-05', amount: 50000, message: 'Test platby', statement_id: null },
    ]);

    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const result = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: null, source: 'upload', userId: 'owner' },
      extract,
    );
    expect(result).toMatchObject({ status: 'imported', imported: 2, skipped: 1 });
    const completed = await env.DB.prepare(
      'SELECT dedup_key, statement_id FROM transactions WHERE amount = 50000',
    ).first<{ dedup_key: string; statement_id: string | null }>();
    expect(completed!.dedup_key).toMatch(/^alert:/);
    expect(completed!.statement_id).toBe(result.statementId);
  });
});

describe('bodyText', () => {
  it('keeps line breaks and falls back to HTML', () => {
    expect(bodyText('  Pohyb:  +100 Kč \n\n\n Účet 1 ', undefined)).toBe(
      'Pohyb: +100 Kč\n\nÚčet 1',
    );
    expect(
      bodyText(undefined, '<style>p{}</style><p>Částka:&nbsp;<b>-50,00</b></p><p>VS 12</p>'),
    ).toBe('Částka: -50,00\nVS 12');
  });
});

describe('sender patterns', () => {
  it('normalizes and matches addresses and domains', () => {
    expect(normalizePattern(' Jan+x@Example.com ')).toBe('jan@example.com');
    expect(normalizePattern('@Banka.cz')).toBe('@banka.cz');
    expect(normalizePattern('banka')).toBeNull();
    expect(senderAllowed(['@banka.cz'], ['info@banka.cz'])).toBe(true);
    expect(senderAllowed(['jan@example.com'], [null, 'jan+caf_=a=b@example.com'])).toBe(true);
    expect(senderAllowed(['jan@example.com'], ['eva@example.com'])).toBe(false);
  });
});

describe('email settings page', () => {
  async function cookie(userId: string) {
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token), userId)
      .run();
    return `__Host-session=${token}`;
  }

  it('shows the address to owners only and lets them regenerate it and manage senders', async () => {
    const owner = await cookie('owner');
    const page = await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie: owner } }, env);
    expect(await page.text()).toContain(`vypisy+vsecret@${DOMAIN}`);
    await env.DB.prepare(
      "UPDATE email_inboxes SET short_local_part = 'rfkratky' WHERE tenant_id = 't1'",
    ).run();
    const withShort = await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie: owner } }, env);
    expect(await withShort.text()).toContain(`rfkratky@${DOMAIN}`);
    const member = await app.request(
      `${BASE}/t/t1/emaily`,
      { headers: { cookie: await cookie('member') } },
      env,
    );
    expect(member.status).toBe(403);

    const post = (path: string, body?: Record<string, string>) =>
      app.request(
        `${BASE}/t/t1/emaily${path}`,
        {
          method: 'POST',
          body: new URLSearchParams(body ?? {}),
          headers: {
            cookie: owner,
            origin: BASE,
            'content-type': 'application/x-www-form-urlencoded',
          },
        },
        env,
      );
    expect(toastFrom(await post('/adresa'))?.kind).toBe('error');
    expect(
      await env.DB.prepare("SELECT local_part FROM email_inboxes WHERE tenant_id = 't1'").first(
        'local_part',
      ),
    ).toBe('vsecret');
    expect((await post('/adresa', { potvrzeno: '1' })).status).toBe(303);
    const inbox = await env.DB.prepare(
      "SELECT local_part, short_local_part FROM email_inboxes WHERE tenant_id = 't1'",
    ).first<{
      local_part: string;
      short_local_part: string | null;
    }>();
    expect(inbox!.local_part).toMatch(/^v[0-9a-f]{20}$/);
    expect(inbox!.short_local_part).toBeNull();

    expect((await post('/odesilatele', { pattern: '@Banka.cz' })).status).toBe(303);
    expect(formError(await post('/odesilatele', { pattern: 'nonsense' }))).toContain('@banka.cz');
    expect((await post('/odesilatele/smazat', { pattern: 'jan@example.com' })).status).toBe(303);
    const senders = await env.DB.prepare('SELECT pattern FROM email_senders').all();
    expect(senders.results).toEqual([{ pattern: '@banka.cz' }]);
    const audit = await env.DB.prepare('SELECT entity, action FROM audit_log ORDER BY id').all();
    expect(audit.results).toEqual([
      { entity: 'email_inboxes', action: 'update' },
      { entity: 'email_senders', action: 'insert' },
      { entity: 'email_senders', action: 'delete' },
    ]);
  });

  it('stores PDF passwords encrypted and reopens locked statements', async () => {
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const first = await importStatement(scope, env.FILES, {
      data: lockedPdf(),
      filename: 'zamceny.pdf',
      source: 'email',
      userId: null,
      passwordKey: env.PDF_PASSWORD_KEY,
    });
    expect(first.message).toBe('PDF je chráněné heslem');

    const owner = await cookie('owner');
    const post = (path: string, body: Record<string, string>, who = owner) =>
      app.request(
        `${BASE}/t/t1/emaily${path}`,
        {
          method: 'POST',
          body: new URLSearchParams(body),
          headers: {
            cookie: who,
            origin: BASE,
            'content-type': 'application/x-www-form-urlencoded',
          },
        },
        env,
      );
    expect(formError(await post('/hesla', { label: 'Banka', password: '' }))).toBe(
      'Vyplň popis a heslo',
    );
    const member = await post('/hesla', { label: 'X', password: 'y' }, await cookie('member'));
    expect(member.status).toBe(403);

    const saved = await post('/hesla', { label: 'Banka výpisy', password: LOCKED_PDF_PASSWORD });
    expect(saved.status).toBe(303);
    expect(saved.headers.get('location')).toBe('/t/t1/emaily');
    expect(flashOf(saved)).toMatchObject({ k: 'password_saved', n: { zamcenych: 1, otevreno: 1 } });
    const row = await env.DB.prepare('SELECT id, ciphertext FROM pdf_passwords').first<{
      id: string;
      ciphertext: string;
    }>();
    expect(row!.ciphertext).not.toContain(LOCKED_PDF_PASSWORD);
    const statement = await env.DB.prepare('SELECT status, error FROM statements').first();
    expect(statement).toEqual({ status: 'failed', error: 'Nepodařilo se poznat banku výpisu' });

    const page = await (
      await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie: owner } }, env)
    ).text();
    expect(page).toContain('Banka výpisy');
    expect(page).not.toContain(LOCKED_PDF_PASSWORD);

    const unconfirmed = await post('/hesla/smazat', { id: row!.id });
    expect(unconfirmed.status).toBe(303);
    expect(toastFrom(unconfirmed)?.kind).toBe('error');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM pdf_passwords').first()).toEqual({
      n: 1,
    });
    expect((await post('/hesla/smazat', { id: row!.id, potvrzeno: '1' })).status).toBe(303);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM pdf_passwords').first()).toEqual({
      n: 0,
    });
    const audit = await env.DB.prepare(
      "SELECT action, before, after FROM audit_log WHERE entity = 'pdf_passwords' ORDER BY id",
    ).all();
    expect(audit.results.map((a) => a.action)).toEqual(['insert', 'delete']);
    expect(JSON.stringify(audit.results)).not.toContain(LOCKED_PDF_PASSWORD);
  });

  it('creates the first address with the owner as an allowed sender', async () => {
    await env.DB.prepare('DELETE FROM email_inboxes').run();
    await env.DB.prepare('DELETE FROM email_senders').run();
    const owner = await cookie('owner');
    await app.request(
      `${BASE}/t/t1/emaily/adresa`,
      { method: 'POST', headers: { cookie: owner, origin: BASE } },
      env,
    );
    const senders = await env.DB.prepare('SELECT pattern FROM email_senders').all();
    expect(senders.results).toEqual([{ pattern: 'jan.novak@example.com' }]);
  });
});

describe('Air Bank payment alerts', () => {
  beforeEach(async () => {
    await env.DB.prepare("UPDATE accounts SET bank_code = '3030' WHERE id = 'a1'").run();
  });

  async function send(text = airbankCardAlert) {
    const { msg } = message(
      `vypisy+vsecret@${DOMAIN}`,
      'jan@example.com',
      mime({
        from: 'jan@example.com',
        subject: 'Snížení zůstatku',
        text,
      }),
    );
    await receiveEmail(msg, env, extract);
  }

  async function oldEmail(id: string, snippet = airbankCardAlert) {
    await env.DB.prepare(
      `INSERT INTO inbound_emails
      (tenant_id, id, envelope_from, header_from, status, attachments, snippet)
      VALUES ('t1', ?1, 'jan@example.com', 'jan@example.com', 'no_pdf', 0, ?2)`,
    )
      .bind(id, snippet)
      .run();
  }

  async function cookieFor(userId = 'owner') {
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token), userId)
      .run();
    return `__Host-session=${token}`;
  }

  async function monthlyStatement() {
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    return importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: null, source: 'upload', userId: 'owner' },
      async () =>
        airbank.map((line) =>
          L(
            line.page,
            line.y,
            ...line.cells.map(
              (cell) => [cell.x, cell.text.replace('9901', '3030')] as [number, string],
            ),
          ),
        ),
    );
  }

  it('imports pending card payments, skips repeats and keeps distinct bank references', async () => {
    await send();
    await send();
    await send(airbankCardAlert.replace('900000000001', '900000000002'));
    const rows = await env.DB.prepare(
      'SELECT amount, bank_tx_id, kind FROM transactions ORDER BY bank_tx_id',
    ).all();
    expect(rows.results).toEqual([
      { amount: -12345, bank_tx_id: '900000000001', kind: 'Platba kartou (nezaúčtováno)' },
      { amount: -12345, bank_tx_id: '900000000002', kind: 'Platba kartou (nezaúčtováno)' },
    ]);
    const emails = await env.DB.prepare(
      'SELECT status, result FROM inbound_emails ORDER BY rowid',
    ).all<{ status: string; result: string }>();
    expect(emails.results.map((r) => [r.status, JSON.parse(r.result)[0].status])).toEqual([
      ['processed', 'imported'],
      ['processed', 'duplicate'],
      ['processed', 'imported'],
    ]);
  });

  it('completes a card alert from a monthly statement without a duplicate', async () => {
    await send(
      airbankCardAlert
        .replaceAll('123,45', '1 300,00')
        .replaceAll('7.11.2026', '6.11.2026')
        .replace('900000000001', '100000000002'),
    );
    const before = await env.DB.prepare('SELECT id FROM transactions').first<{ id: string }>();
    const result = await monthlyStatement();
    expect(result).toMatchObject({ status: 'imported', imported: 2, skipped: 1 });
    const after = await env.DB.prepare(
      'SELECT id, statement_id, kind FROM transactions WHERE amount = -130000',
    ).first();
    expect(after).toMatchObject({
      id: before!.id,
      statement_id: result.statementId,
      kind: 'Trvalý příkaz',
    });
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(3);
    await send(
      airbankCardAlert
        .replaceAll('123,45', '1 300,00')
        .replaceAll('7.11.2026', '6.11.2026')
        .replace('900000000001', '100000000002'),
    );
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(3);
  });

  it('doplní oznámenou platbu kartou z výpisu, i když má zaúčtování jiné číslo', async () => {
    await send();
    const before = await env.DB.prepare('SELECT id FROM transactions').first<{ id: string }>();
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const card = (l: (typeof airbank)[number]) =>
      L(
        l.page,
        l.y,
        ...l.cells.map((cell): [number, string] => [
          cell.x,
          cell.text
            .replace('9901', '3030')
            .replace('Trvalý příkaz', 'Platba kartou')
            .replace('-1 300,00', '-123,45')
            .replace('1 301,00', '124,45')
            .replace('199,00', '1 375,55')
            .replace('Zálohy', 'TESTOVACI OBCHOD Dlouhá 1,')
            .replace('VS123 / KS0558', 'Brno 1, 60200, CZE'),
        ]),
      );
    const secondDate = airbank.findIndex((l) => l.text.includes('100000000002'));
    const lines = airbank
      .map(card)
      .map((l, i) =>
        i === secondDate
          ? L(
              l.page,
              l.y,
              [61, '07.11.2026'],
              ...l.cells.slice(1).map((c): [number, string] => [c.x, c.text]),
            )
          : i === secondDate - 1
            ? L(
                l.page,
                l.y,
                [61, '12.11.2026'],
                ...l.cells.slice(1).map((c): [number, string] => [c.x, c.text]),
              )
            : l,
      );
    const result = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: null, source: 'upload', userId: 'owner' },
      async () => lines,
    );
    expect(result).toMatchObject({ status: 'imported', imported: 2, skipped: 1 });
    expect(
      await env.DB.prepare(
        'SELECT id, bank_tx_id, booked_at, kind FROM transactions WHERE amount = -12345',
      ).all(),
    ).toMatchObject({
      results: [
        {
          id: before!.id,
          bank_tx_id: '100000000002',
          booked_at: '2026-11-12',
          kind: 'Platba kartou',
        },
      ],
    });
  });

  it('does not suppress a different payment when its amount and date match a statement', async () => {
    expect(await monthlyStatement()).toMatchObject({ status: 'imported', imported: 3 });
    const alert = airbankCardAlert
      .replaceAll('123,45', '1 300,00')
      .replaceAll('7.11.2026', '6.11.2026');
    await send(alert.replace('900000000001', '100000000002'));
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(3);
    await send(alert);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(4);
    const emails = await env.DB.prepare('SELECT result FROM inbound_emails ORDER BY rowid').all<{
      result: string;
    }>();
    expect(emails.results.map((r) => JSON.parse(r.result)[0].status)).toEqual([
      'duplicate',
      'imported',
    ]);
  });

  it('keeps an unmatched alert separate when a statement contains a different bank reference', async () => {
    await send(
      airbankCardAlert.replaceAll('123,45', '1 300,00').replaceAll('7.11.2026', '6.11.2026'),
    );
    expect(await monthlyStatement()).toMatchObject({ status: 'imported', imported: 3, skipped: 0 });
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(4);
    expect(
      (await env.DB.prepare(
        'SELECT count(*) AS n FROM transactions WHERE statement_id IS NULL',
      ).first())!.n,
    ).toBe(1);
  });

  it('reprocesses saved text with an audit trail and is safe to repeat', async () => {
    await oldEmail('old');
    const cookie = await cookieFor();
    const page = await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie } }, env);
    expect(await page.text()).toContain('/prijate/old/zpracovat');
    for (let i = 0; i < 2; i++) {
      const response = await app.request(
        `${BASE}/t/t1/emaily/prijate/old/zpracovat`,
        { method: 'POST', headers: { cookie, origin: BASE } },
        env,
      );
      expect(response.status).toBe(303);
    }
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(1);
    const row = await env.DB.prepare(
      "SELECT status, result FROM inbound_emails WHERE id = 'old'",
    ).first<{ status: string; result: string }>();
    expect(row!.status).toBe('processed');
    expect(JSON.parse(row!.result)[0].status).toBe('duplicate');
    const audit = await env.DB.prepare(
      "SELECT entity, user_id FROM audit_log WHERE entity = 'inbound_emails'",
    ).all();
    expect(audit.results).toHaveLength(2);
    expect(audit.results[0]).toEqual({ entity: 'inbound_emails', user_id: 'owner' });
  });

  it('rejects members, another tenant and a removed sender without importing', async () => {
    await oldEmail('old');
    const member = await cookieFor('member');
    const owner = await cookieFor();
    await env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t2', 'owner', 'owner')",
    ).run();
    for (const [tenant, cookie, status] of [
      ['t1', member, 403],
      ['t2', owner, 404],
    ] as const) {
      const response = await app.request(
        `${BASE}/t/${tenant}/emaily/prijate/old/zpracovat`,
        { method: 'POST', headers: { cookie, origin: BASE } },
        env,
      );
      expect(response.status).toBe(status);
    }
    await env.DB.prepare('DELETE FROM email_senders').run();
    const removed = await app.request(
      `${BASE}/t/t1/emaily/prijate/old/zpracovat`,
      { method: 'POST', headers: { cookie: owner, origin: BASE } },
      env,
    );
    expect(formError(removed)).toBe('Odesílatel není povolený');
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(0);
  });

  it('leaves unsupported balance messages unchanged', async () => {
    await oldEmail('balance', 'Váš aktuální zůstatek v Air Bank.');
    const cookie = await cookieFor();
    const response = await app.request(
      `${BASE}/t/t1/emaily/prijate/balance/zpracovat`,
      { method: 'POST', headers: { cookie, origin: BASE } },
      env,
    );
    expect(formError(response)).toBeTruthy();
    expect(
      (await env.DB.prepare("SELECT status FROM inbound_emails WHERE id = 'balance'").first())!
        .status,
    ).toBe('no_pdf');
  });
  it('re-reads all e-mails without a statement at once and closes informational ones', async () => {
    await oldEmail('incoming', airbankIncomingAlert);
    await oldEmail('balance-cs', csasBalanceInfo);
    await oldEmail('unknown', 'Novinky z banky.');
    const cookie = await cookieFor();
    const page = await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie } }, env);
    expect(await page.text()).toContain('Znovu přečíst e-maily bez výpisu (3)');
    const response = await app.request(
      `${BASE}/t/t1/emaily/prijate/zpracovat-bez-vypisu`,
      { method: 'POST', headers: { cookie, origin: BASE } },
      env,
    );
    expect(response.status).toBe(303);
    expect(toastFrom(response)?.text).toBe(
      'Znovu přečteno e-mailů bez výpisu: 3, z toho rozpoznáno: 2.',
    );
    const rows = await env.DB.prepare(
      'SELECT id, status, result FROM inbound_emails ORDER BY id',
    ).all<{ id: string; status: string; result: string | null }>();
    expect(
      rows.results.map((r) => [r.id, r.status, r.result && JSON.parse(r.result)[0].status]),
    ).toEqual([
      ['balance-cs', 'processed', 'info'],
      ['incoming', 'processed', 'imported'],
      ['unknown', 'no_pdf', null],
    ]);
    expect(
      (await env.DB.prepare('SELECT amount FROM transactions').first<{ amount: number }>())!.amount,
    ).toBe(12345);
  });

  it('keeps two same-day ČS card payments of the same amount at different merchants', async () => {
    await env.DB.prepare("UPDATE accounts SET bank_code = '0800' WHERE id = 'a1'").run();
    await oldEmail('card-1', csasCardAlert);
    await oldEmail('card-2', csasCardAlert.replace('TESTOVACI.SLUZBA.COM', 'JINY OBCHOD'));
    await oldEmail('card-3', csasCardAlert);
    const cookie = await cookieFor();
    await app.request(
      `${BASE}/t/t1/emaily/prijate/zpracovat-bez-vypisu`,
      { method: 'POST', headers: { cookie, origin: BASE } },
      env,
    );
    const rows = await env.DB.prepare(
      'SELECT counterparty_name FROM transactions ORDER BY counterparty_name',
    ).all();
    expect(rows.results).toEqual([
      { counterparty_name: 'JINY OBCHOD' },
      { counterparty_name: 'TESTOVACI.SLUZBA.COM' },
    ]);
  });

  it('stops bulk re-reading on a database error and keeps what was already done', async () => {
    await oldEmail('balance-cs', csasBalanceInfo);
    await oldEmail('incoming', airbankIncomingAlert);
    await env.DB.prepare(
      "CREATE TRIGGER fail_tx BEFORE INSERT ON transactions BEGIN SELECT RAISE(ABORT, 'overloaded'); END",
    ).run();
    const cookie = await cookieFor();
    const response = await app.request(
      `${BASE}/t/t1/emaily/prijate/zpracovat-bez-vypisu`,
      { method: 'POST', headers: { cookie, origin: BASE } },
      env,
    );
    expect(response.status).toBe(303);
    expect(toastFrom(response)?.text).toContain('Zpracováno: 1.');
    const rows = await env.DB.prepare('SELECT id, status FROM inbound_emails ORDER BY id').all();
    expect(rows.results).toEqual([
      { id: 'balance-cs', status: 'processed' },
      { id: 'incoming', status: 'no_pdf' },
    ]);
    await env.DB.prepare('DROP TRIGGER fail_tx').run();
  });

  it('lets only the owner re-read e-mails in bulk', async () => {
    await oldEmail('incoming', airbankIncomingAlert);
    const member = await cookieFor('member');
    const response = await app.request(
      `${BASE}/t/t1/emaily/prijate/zpracovat-bez-vypisu`,
      { method: 'POST', headers: { cookie: member, origin: BASE } },
      env,
    );
    expect(response.status).toBe(403);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(0);
  });
});

describe('ČSOB order notifications', () => {
  beforeEach(async () => {
    await env.DB.prepare("UPDATE accounts SET bank_code = '0300' WHERE id = 'a1'").run();
  });

  async function send() {
    const { msg } = message(
      `vypisy+vsecret@${DOMAIN}`,
      'jan@example.com',
      mime({
        from: 'jan@example.com',
        subject: 'Fwd: Moje info',
        text: csobOrderAlert,
      }),
    );
    await receiveEmail(msg, env);
  }

  async function statement() {
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    return importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'csob.pdf', source: 'upload', userId: 'owner' },
      async () =>
        csob.map((line) =>
          L(
            line.page,
            line.y,
            ...line.cells.map(
              (cell) =>
                [
                  cell.x,
                  cell.text
                    .replace('000000-1111111111/9901', '000000-1111111111/0300')
                    .replace('1066120953', '4321'),
                ] as [number, string],
            ),
          ),
        ),
    );
  }

  it.each(['notification-first', 'statement-first'])(
    'matches and remains idempotent: %s',
    async (order) => {
      let statementId: string;
      let initialId: string | null = null;
      if (order === 'notification-first') {
        await send();
        const tx = await env.DB.prepare('SELECT id, kind FROM transactions').first<{
          id: string;
          kind: string;
        }>();
        initialId = tx!.id;
        expect(tx!.kind).toContain('čeká na výpis');
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('manual', 't1', 'Test', 'expense')",
          ),
          env.DB.prepare(
            "INSERT INTO persons (id, tenant_id, name) VALUES ('chosen', 't1', 'Osoba Test')",
          ),
          env.DB.prepare(
            "UPDATE transactions SET category_id = 'manual', person_id = 'chosen', classified_by = 'user'",
          ),
        ]);
        const result = await statement();
        statementId = result.statementId;
        expect(result).toMatchObject({ status: 'imported', imported: 3, skipped: 1 });
      } else {
        const result = await statement();
        statementId = result.statementId;
        expect(result).toMatchObject({ status: 'imported', imported: 4, skipped: 0 });
      }
      await send();
      await send();
      const tx = await env.DB.prepare(
        'SELECT id, statement_id, bank_tx_id, kind, category_id, person_id FROM transactions WHERE amount = -25000',
      ).first();
      expect(tx).toMatchObject({
        statement_id: statementId,
        bank_tx_id: '103',
        kind: 'Odchozí úhrada okamžitá',
      });
      if (initialId)
        expect(tx).toMatchObject({ id: initialId, category_id: 'manual', person_id: 'chosen' });
      expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(4);
      const email = await env.DB.prepare(
        'SELECT result FROM inbound_emails ORDER BY rowid DESC LIMIT 1',
      ).first<{ result: string }>();
      expect(JSON.parse(email!.result)[0]).toMatchObject({
        status: 'duplicate',
        transactionId: tx!.id,
      });
    },
  );

  it('finds an already booked movement using its value date despite a longer booking delay', async () => {
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    expect(
      await importStatement(
        scope,
        env.FILES,
        { data: PDF, filename: 'csob.pdf', source: 'upload', userId: 'owner' },
        async () =>
          csob.map((line) =>
            L(
              line.page,
              line.y,
              ...line.cells.map(
                (cell) =>
                  [
                    cell.x,
                    cell.text
                      .replace('000000-1111111111/9901', '000000-1111111111/0300')
                      .replace('1066120953', '4321')
                      .replace(line.page === 2 && line.y === 666 ? '16.11.' : '\u0000', '25.11.')
                      .replace(line.page === 2 && line.y === 657 ? '17.11.' : '\u0000', '16.11.'),
                  ] as [number, string],
              ),
            ),
          ),
      ),
    ).toMatchObject({ status: 'imported', imported: 4 });
    await send();
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(4);
    const email = await env.DB.prepare('SELECT result FROM inbound_emails').first<{
      result: string;
    }>();
    expect(JSON.parse(email!.result)[0].status).toBe('duplicate');
  });

  it('keeps the original association when replaying after another matching candidate appears', async () => {
    await statement();
    await send();
    const original = await env.DB.prepare(
      'SELECT id FROM transactions WHERE amount = -25000',
    ).first<{ id: string }>();
    await env.DB.prepare(
      `INSERT INTO transactions
      (id, tenant_id, account_id, statement_id, bank_tx_id, dedup_key, booked_at, amount, currency, counterparty_account, vs, ks, ss)
      SELECT 'another', tenant_id, account_id, statement_id, 'another-bank-id', 'another-key', booked_at, amount, currency, counterparty_account, vs, ks, ss
      FROM transactions WHERE id = ?1`,
    )
      .bind(original!.id)
      .run();
    await send();
    const emails = await env.DB.prepare('SELECT result FROM inbound_emails ORDER BY rowid').all<{
      result: string;
    }>();
    expect(emails.results.map((r) => JSON.parse(r.result)[0])).toEqual([
      expect.objectContaining({ status: 'duplicate', transactionId: original!.id }),
      expect.objectContaining({ status: 'duplicate', transactionId: original!.id }),
    ]);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(5);
  });

  it('returns the canonical movement and one insertion audit for concurrent duplicate deliveries', async () => {
    await Promise.all([send(), send()]);
    const tx = await env.DB.prepare('SELECT id FROM transactions').first<{ id: string }>();
    const emails = await env.DB.prepare('SELECT result FROM inbound_emails').all<{
      result: string;
    }>();
    const results = emails.results.map((r) => JSON.parse(r.result)[0]);
    expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'imported']);
    expect(results.map((r) => r.transactionId)).toEqual([tx!.id, tx!.id]);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM transactions').first())!.n).toBe(1);
    const audit = await env.DB.prepare(
      "SELECT entity_id FROM audit_log WHERE entity = 'transactions' AND action = 'insert'",
    ).all();
    expect(audit.results).toEqual([{ entity_id: tx!.id }]);
  });

  it('reprocesses an old forwarded order and exposes a link to its movement', async () => {
    await env.DB.prepare(
      `INSERT INTO inbound_emails (tenant_id, id, envelope_from, header_from, status, attachments, snippet)
      VALUES ('t1', 'old-csob', 'jan@example.com', 'jan@example.com', 'no_pdf', 0, ?1)`,
    )
      .bind(csobOrderAlert)
      .run();
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    const cookie = `__Host-session=${token}`;
    const response = await app.request(
      `${BASE}/t/t1/emaily/prijate/old-csob/zpracovat`,
      { method: 'POST', headers: { cookie, origin: BASE } },
      env,
    );
    expect(response.status).toBe(303);
    const tx = await env.DB.prepare('SELECT id FROM transactions').first<{ id: string }>();
    const page = await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie } }, env);
    expect(await page.text()).toContain(`/t/t1/pohyby?id=${tx!.id}`);
    const movement = await app.request(
      `${BASE}/t/t1/pohyby?id=${tx!.id}`,
      { headers: { cookie } },
      env,
    );
    const html = await movement.text();
    expect(html).toContain('Čeká na výpis');
    expect(html).toContain('Přijatý příkaz ČSOB');
  });
});

describe('current email attachment results', () => {
  async function cookieFor() {
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    return `__Host-session=${token}`;
  }
  async function page(query = '') {
    const response = await app.request(
      `${BASE}/t/t1/emaily${query}`,
      { headers: { cookie: await cookieFor() } },
      env,
    );
    expect(response.status).toBe(200);
    return response.text();
  }
  async function failedAttachment(pdf = PDF) {
    const { msg } = message(
      `vypisy+vsecret@${DOMAIN}`,
      'jan@example.com',
      mime({ from: 'jan@example.com', subject: 'Test attachment', pdf }),
    );
    await receiveEmail(msg, env, async () => [L(1, 700, [40, 'Neznámý dokument'])]);
  }

  it('shows the current imported statement after retry while retaining the original receipt result', async () => {
    await failedAttachment();
    const initial = await env.DB.prepare('SELECT result FROM inbound_emails').first<{
      result: string;
    }>();
    expect(JSON.parse(initial!.result)[0]).toMatchObject({
      status: 'failed',
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      statementId: expect.any(String),
    });
    expect(await page('?stav=nezpracovane')).toContain('Nepodařilo se poznat banku výpisu');
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const result = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'vypis.pdf', source: 'upload', userId: 'owner' },
      extract,
    );
    expect(result.status).toBe('imported');
    const html = await page();
    expect(html).toContain(`/vypisy?id=${result.statementId}`);
    expect(html).not.toContain('Nepodařilo se poznat banku výpisu');
    expect(await page('?stav=nezpracovane')).toContain('Žádné e-maily');
    expect(
      (await env.DB.prepare('SELECT result FROM inbound_emails').first<{ result: string }>())!
        .result,
    ).toBe(initial!.result);
  });

  it('keeps new input errors active rather than labeling them historical', async () => {
    await failedAttachment(new TextEncoder().encode('not a PDF'));
    const html = await page('?stav=nezpracovane');
    expect(html).toContain('class="error-text"');
    expect(html).toContain('ke kontrole');
    expect(html).not.toContain('Starší záznam');
  });

  it('does not join legacy failures by filename or use another tenant statement', async () => {
    const legacy = JSON.stringify([
      {
        filename: 'vypis.pdf',
        status: 'failed',
        imported: 0,
        skipped: 0,
        message: 'Původní nečitelné PDF',
      },
    ]);
    await env.DB.prepare(
      "INSERT INTO inbound_emails (id, tenant_id, envelope_from, status, attachments, result) VALUES ('old', 't1', 'jan@example.com', 'processed', 1, ?1)",
    )
      .bind(legacy)
      .run();
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'vypis.pdf', source: 'upload', userId: 'owner' },
      extract,
    );
    const html = await page('?stav=nezpracovane');
    expect(html).toContain('původní chyba při příjmu');
    expect(html).toContain('Ověřit aktuální výpisy');
    expect(html).not.toContain('Zobrazit výpis');
    expect(html).not.toContain('class="error-text"');
    expect(
      (await env.DB.prepare('SELECT result FROM inbound_emails').first<{ result: string }>())!
        .result,
    ).toBe(legacy);
  });

  it('keeps results separate for identical names and identical hashes in another family', async () => {
    await failedAttachment();
    const email = await env.DB.prepare('SELECT result FROM inbound_emails').first<{
      result: string;
    }>();
    const hash = JSON.parse(email!.result)[0].sha256;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO statements (id, tenant_id, r2_key, sha256, source, status, filename) VALUES ('foreign', 't2', 'foreign', ?1, 'upload', 'imported', 'vypis.pdf')",
      ).bind(hash),
      env.DB.prepare(
        "INSERT INTO statements (id, tenant_id, r2_key, sha256, source, status, filename) VALUES ('different', 't1', 'different', 'different-hash', 'upload', 'imported', 'vypis.pdf')",
      ),
    ]);
    const html = await page('?stav=nezpracovane');
    expect(html).toContain('Nepodařilo se poznat banku výpisu');
    expect(html).not.toContain('/vypisy?id=foreign');
    expect(html).not.toContain('/vypisy?id=different');
  });

  it('renders duplicate messages without error styling', async () => {
    const duplicate = JSON.stringify([
      {
        filename: null,
        status: 'duplicate',
        imported: 0,
        skipped: 1,
        message: 'Pohyb už je evidovaný',
      },
    ]);
    await env.DB.prepare(
      "INSERT INTO inbound_emails (id, tenant_id, envelope_from, status, result) VALUES ('duplicate', 't1', 'jan@example.com', 'processed', ?1)",
    )
      .bind(duplicate)
      .run();
    const html = await page();
    expect(html).toContain('Pohyb už je evidovaný');
    expect(html).not.toContain('class="error-text"');
  });
});

describe('Air Bank outgoing transfer email', () => {
  it('imports the transfer once and lets the statement complete it', async () => {
    await env.DB.prepare("UPDATE accounts SET bank_code = '3030' WHERE id = 'a1'").run();
    const text = airbankTransferAlert
      .replaceAll('123,45', '1 300,00')
      .replaceAll('7.11.2026', '6.11.2026');
    const send = async () => {
      const { msg } = message(
        `vypisy+vsecret@${DOMAIN}`,
        'jan@example.com',
        mime({ from: 'jan@example.com', subject: 'Pohyb', text }),
      );
      await receiveEmail(msg, env);
    };
    await send();
    await send();
    const before = await env.DB.prepare(
      'SELECT id, amount, vs, bank_tx_id FROM transactions',
    ).first<{ id: string }>();
    expect(before).toMatchObject({ amount: -130000, vs: '123', bank_tx_id: '100000000002' });
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const result = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: null, source: 'upload', userId: 'owner' },
      async () =>
        airbank.map((line) =>
          L(
            line.page,
            line.y,
            ...line.cells.map(
              (cell) => [cell.x, cell.text.replace('9901', '3030')] as [number, string],
            ),
          ),
        ),
    );
    expect(result).toMatchObject({ status: 'imported', imported: 2, skipped: 1 });
    expect(
      await env.DB.prepare(
        'SELECT id, statement_id FROM transactions WHERE amount = -130000',
      ).first(),
    ).toEqual({ id: before!.id, statement_id: result.statementId });
  });
});
