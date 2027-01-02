import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { buildMonthlySummary, statementReadiness } from '../src/summary/data';
import { summaryHtml, summaryText } from '../src/summary/render';
import { runMonthlySummaries, type SummaryConfig, type SummaryEmail } from '../src/summary/send';
import { TenantScope } from '../src/tenancy';
import { flashOf } from './helpers/flash';

const BASE = 'https://finance.example';
const PAGE = '/t/t1/souhrn';
// 2. 12. 2026 v Praze: poslední ukončený měsíc je listopad 2026.
const NOW = new Date('2026-12-02T01:30:00Z');
const LATE = new Date('2026-12-20T01:30:00Z');

const scope = (
  tenantId = 't1',
  role: 'owner' | 'member' | 'guest' = 'owner',
  modules: null | string[] = null,
) => new TenantScope(env.DB, { tenantId, tenantName: 'Alfa', role, modules: modules as never });

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

class MockMailer {
  sent: SummaryEmail[] = [];
  fail: Error | null = null;
  async send(m: SummaryEmail) {
    if (this.fail) throw this.fail;
    this.sent.push(m);
    return { messageId: `msg-${this.sent.length}` };
  }
}

const active = (mailer: MockMailer): SummaryConfig => ({
  active: true,
  mailer,
  origin: 'https://app.test',
});

/** Prostředí požadavku se zapnutým odesíláním přes náhradní binding. */
function sendingEnv(mailer: MockMailer) {
  return {
    ...env,
    MONTHLY_SUMMARY_SENDING: 'on',
    MONTHLY_SUMMARY_FROM: 'souhrn@example.test',
    APP_URL: 'https://app.test',
    SUMMARY_EMAIL: {
      send: async (m: { to: string; subject: string; text: string; html: string }) =>
        mailer.send({ to: m.to, subject: m.subject, text: m.text, html: m.html }),
    },
  };
}

const get = async (path: string, user = 'owner') =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (
  path: string,
  form: Record<string, string>,
  user = 'owner',
  opts: { origin?: string | null; env?: object } = {},
) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: {
        cookie: await cookie(user),
        ...(opts.origin === null ? {} : { origin: opts.origin ?? BASE }),
      },
      body: new URLSearchParams(form),
    },
    opts.env ?? env,
  );
const txt = (s: Parameters<typeof summaryText>[0]) =>
  summaryText(s, 'https://app.test').replace(/[\u00a0\u202f]/g, ' ');
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>())!.n;

async function tx(
  id: string,
  date: string,
  amount: number,
  opts: {
    tenant?: string;
    account?: string;
    type?: string | null;
    currency?: string;
    czk?: number | null;
    counterparty?: string;
    vs?: string;
    message?: string;
  } = {},
) {
  const tenant = opts.tenant ?? 't1';
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk,
       category_id, type, counterparty_name, counterparty_account, vs, message)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, '000000-5555555555/0100', ?11, ?12)`,
  )
    .bind(
      id,
      tenant,
      opts.account ?? `${tenant}-a`,
      date,
      amount,
      opts.currency ?? 'CZK',
      opts.czk ?? null,
      tenant === 't1' ? (amount < 0 ? 'c-jidlo' : 'c-plat') : 'c-cizi',
      opts.type === undefined ? (amount < 0 ? 'expense' : 'income') : opts.type,
      opts.counterparty ?? `Obchod ${id}`,
      opts.vs ?? '7777777',
      opts.message ?? 'TAJNA-ZPRAVA-BANKY',
    )
    .run();
}

async function statement(id: string, from: string, to: string, account = 't1-a') {
  await env.DB.prepare(
    `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, format, period_from, period_to,
       opening_balance, closing_balance, status)
     VALUES (?1, 't1', ?2, ?3, ?4, 'upload', 'pdf', ?5, ?6, 0, 0, 'imported')`,
  )
    .bind(id, account, `statements/t1/R2KLIC-${id}.pdf`, `sha-${id}`, from, to)
    .run();
}

async function expectMonthly(account = 't1-a') {
  await env.DB.prepare(
    `INSERT INTO statement_expectations (tenant_id, id, account_id, frequency, tracking_from, grace_days)
     VALUES ('t1', ?1, ?2, 'monthly', '2026-01-01', 5)`,
  )
    .bind(`e-${account}`, account)
    .run();
}

async function enable(waitDays = 10, recipients = ['owner', 'member']) {
  await env.DB.prepare(
    "INSERT INTO monthly_summary_settings (tenant_id, id, enabled, wait_days) VALUES ('t1', 's1', 1, ?1)",
  )
    .bind(waitDays)
    .run();
  for (const u of recipients)
    await env.DB.prepare(
      "INSERT INTO monthly_summary_recipients (tenant_id, id, user_id) VALUES ('t1', ?1, ?2)",
    )
      .bind(`r-${u}`, u)
      .run();
}

beforeEach(async () => {
  for (const t of [
    'monthly_summary_sends',
    'monthly_summary_optouts',
    'monthly_summary_recipients',
    'monthly_summary_settings',
    'statement_expectations',
    'audit_log',
    'change_sets',
    'recurring_series',
    'transactions',
    'statements',
    'categories',
    'accounts',
    'persons',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email, disabled) VALUES ('owner', 'o@example.test', 0), ('member', 'm@example.test', 0),
        ('guest', 'g@example.test', 0), ('guestdoc', 'd@example.test', 0), ('off', 'off@example.test', 1),
        ('other', 'x@example.test', 0)`,
    ),
    env.DB.prepare(
      "INSERT INTO tenants (id, name, archived_at) VALUES ('t1', 'Alfa', NULL), ('t2', 'Beta', NULL), ('t3', 'Archiv', '2026-01-01')",
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["transactions"]'),
        ('t1', 'guestdoc', 'guest', '["documents"]'), ('t1', 'off', 'member', NULL),
        ('t2', 'other', 'owner', NULL), ('t3', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, tracked) VALUES
        ('t1-a', 't1', 'Běžný 000000-1111111111/0000', '0000', '000000-1111111111', 1),
        ('t2-a', 't2', 'Cizí', '0000', '000000-2222222222', 1),
        ('t3-a', 't3', 'Archivní', '0000', '000000-3333333333', 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind, direction) VALUES
        ('c-jidlo', 't1', 'Jídlo', 'expense', 'expense'), ('c-plat', 't1', 'Mzda', 'income', 'income'),
        ('c-cizi', 't2', 'Cizí', 'expense', 'expense')`,
    ),
  ]);
});

async function seedMonth() {
  await tx('t-in', '2026-11-05', 5_000_000);
  await tx('t-big', '2026-11-10', -1_234_500, { counterparty: 'Prodejna 000000-9876543210/0300' });
  await tx('t-small', '2026-11-30', -10_000);
  await tx('t-dec', '2026-12-01', -9_999_900, { counterparty: 'Prosincový nákup' });
  await tx('t-oct', '2026-10-31', -8_888_800, { counterparty: 'Říjnový nákup' });
  await tx('t-prev', '2025-11-12', -300_000);
  await tx('t-foreign', '2026-11-20', -12_00, {
    tenant: 't2',
    account: 't2-a',
    counterparty: 'Cizí obchod',
  });
}

describe('summary data', () => {
  it('covers exactly the Prague calendar month and compares the same month a year earlier', async () => {
    await seedMonth();
    const s = await buildMonthlySummary(scope(), '2026-11', { today: '2026-12-02', waitDays: 10 });
    const text = txt(s);
    expect(text).toContain('Příjmy 50 000 Kč, výdaje 12 445 Kč, bilance 37 555 Kč');
    expect(text).toContain('výdaje 3 000 Kč');
    expect(text).toContain('Výdaje: rozdíl známých dostupných částek 9 445 Kč.');
    expect(text).toContain('12 345 Kč');
    expect(text).not.toContain('Prosincový');
    expect(text).not.toContain('Říjnový');
    expect(text).not.toContain('Cizí obchod');
    expect(text).not.toContain('9876543210');
    expect(text).not.toContain('1111111111');
    expect(text).not.toContain('5555555555');
    expect(text).not.toContain('7777777');
    expect(text).not.toContain('TAJNA-ZPRAVA');
    expect(text).not.toContain('R2KLIC');
    expect(text).toContain('Žádná obálka není založená.');
    expect(text).toContain('Žádná smlouva ani pojistka není evidovaná.');
    expect(text).toContain('Vyúčtování (nedostupné)');
    // Bez nastavených očekávaných výpisů souhrn nikdy není úplný.
    expect(s.complete).toBe(false);
    expect(s.subject).toContain('(neúplný)');
    expect(text).toContain('žádný účet nemá nastavené očekávané výpisy');
  });

  it('admits missing FX instead of treating it as zero', async () => {
    await tx('t-eur', '2026-11-11', -5000, { currency: 'EUR', czk: null });
    await tx('t-usd', '2026-11-12', -2000, { currency: 'USD', czk: -46_000 });
    const s = await buildMonthlySummary(scope(), '2026-11', { today: '2026-12-02', waitDays: 10 });
    const text = txt(s);
    expect(text).toContain('(známý mezisoučet)');
    expect(text).toContain('Chybí přepočet do Kč u 1 pohybů');
    expect(text).toContain('1 výdajů v cizí měně zatím nemá přepočet do Kč');
    expect(text).toContain('460 Kč (původně 20,00 USD)');
    expect(text).toContain('Pohyby bez přepočtu do Kč: 1');
  });

  it('is complete only when every expected statement is in and nothing is missing', async () => {
    await expectMonthly();
    await tx('t-in', '2026-11-05', 100_000);
    await tx('t-out', '2026-11-06', -50_000);
    expect((await statementReadiness(scope(), '2026-11', '2026-12-02', 10)).state).toBe('waiting');
    expect((await statementReadiness(scope(), '2026-11', '2026-12-10', 10)).state).toBe('waiting');
    expect((await statementReadiness(scope(), '2026-11', '2026-12-11', 10)).state).toBe('overdue');
    const late = await buildMonthlySummary(scope(), '2026-11', {
      today: '2026-12-11',
      waitDays: 10,
    });
    expect(late.complete).toBe(false);
    expect(txt(late)).toContain('Chybí očekávané výpisy (1 z 1)');
    expect(txt(late)).not.toContain('1111111111');
    await statement('s1', '2026-11-01', '2026-11-15');
    await statement('s2', '2026-11-16', '2026-11-30');
    const ready = await statementReadiness(scope(), '2026-11', '2026-12-02', 10);
    expect(ready).toMatchObject({ state: 'ready', expected: 1 });
    const done = await buildMonthlySummary(scope(), '2026-11', {
      today: '2026-12-02',
      waitDays: 10,
    });
    expect(done.complete).toBe(true);
    expect(done.subject).not.toContain('neúplný');
  });

  it('judges new series and amount changes as of the summary month, not by the current series state', async () => {
    // Stav po detekci v prosinci: řada „Nová služba“ má už 4 platby (poslední v prosinci) a „Zdražená služba“
    // změnila částku v listopadu i znovu v prosinci. Listopadový souhrn přesto musí obojí za listopad uvést.
    const pay = [
      ['n1', '2026-09-10', -29900],
      ['n2', '2026-10-10', -29900],
      ['n3', '2026-11-10', -29900],
      ['n4', '2026-12-10', -29900],
      ['z0', '2026-08-01', -19900],
      ['z1', '2026-09-01', -19900],
      ['z2', '2026-10-01', -19900],
      ['z3', '2026-11-01', -24900],
      ['z4', '2026-12-01', -34900],
    ] as const;
    for (const [id, date, amount] of pay) await tx(id, date, amount);
    await env.DB.prepare(
      `INSERT INTO recurring_series (tenant_id, id, account_id, direction, currency, counterparty_key, counterparty_name,
         counterparty_account, vs, recurrence, payments, first_booked_at, last_booked_at, next_expected_at,
         typical_amount, last_amount, previous_amount, amount_changed_at, amount_changed, status, transaction_ids)
       VALUES ('t1', 'rs1', 't1-a', 'out', 'CZK', 'k1', 'Nová služba', '000000-4444444444/0100', '123456', 'monthly', 4,
         '2026-09-10', '2026-12-10', '2027-01-10', -29900, -29900, NULL, NULL, 0, 'active', '["n1","n2","n3","n4"]'),
       ('t1', 'rs2', 't1-a', 'out', 'CZK', 'k2', 'Zdražená služba', NULL, NULL, 'monthly', 5,
         '2026-08-01', '2026-12-01', '2027-01-01', -34900, -34900, -24900, '2026-12-01', 1, 'active',
         '["z0","z1","z2","z3","z4"]')`,
    ).run();
    const of = async (month: string) =>
      txt(await buildMonthlySummary(scope(), month, { today: '2027-01-05', waitDays: 10 }));
    const november = await of('2026-11');
    expect(november).toContain(
      'Nově rozpoznaná řada: Nová služba – měsíčně platba, v měsíci 299,00 CZK',
    );
    expect(november).toContain(
      'Změna částky: Zdražená služba – 199,00 CZK → 249,00 CZK od 01. 11. 2026',
    );
    expect(november).not.toContain('349,00');
    expect(november).not.toContain('4444444444');
    expect(november).not.toContain('123456');
    const december = await of('2026-12');
    expect(december).not.toContain('Nově rozpoznaná řada: Nová služba');
    expect(december).toContain(
      'Změna částky: Zdražená služba – 249,00 CZK → 349,00 CZK od 01. 12. 2026',
    );
    const october = await of('2026-10');
    expect(october).not.toContain('Nová služba');
    expect(october).not.toContain('Změna částky');
  });

  it('refuses a reader without access to transactions', async () => {
    await expect(
      buildMonthlySummary(scope('t1', 'guest', ['documents']), '2026-11', {
        today: '2026-12-02',
        waitDays: 10,
      }),
    ).rejects.toThrow();
  });
});

describe('automatic sending', () => {
  it('does nothing while sending is not configured', async () => {
    await seedMonth();
    await enable();
    expect(await runMonthlySummaries(env, { now: NOW })).toEqual({
      disabled: 'Odesílání e-mailů je v konfiguraci aplikace vypnuté.',
    });
    expect(await count('SELECT count(*) AS n FROM monthly_summary_sends')).toBe(0);
  });

  it('does nothing for a family that has not switched the summary on', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    expect(
      (await runMonthlySummaries(env, { now: NOW, config: active(mailer) })) as object,
    ).toMatchObject({
      t1: { state: 'disabled' },
      t2: { state: 'disabled' },
    });
    expect(mailer.sent).toHaveLength(0);
  });

  it('sends the last finished month once to current eligible recipients only', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    await enable(10, ['owner', 'member', 'guestdoc', 'off', 'guest']);
    await env.DB.prepare(
      "INSERT INTO monthly_summary_optouts (tenant_id, user_id) VALUES ('t1', 'guest')",
    ).run();
    const result = await runMonthlySummaries(env, { now: NOW, config: active(mailer) });
    expect(result).toMatchObject({ t1: { state: 'done', sent: 2 } });
    expect(result).not.toHaveProperty('t3');
    expect(mailer.sent.map((m) => m.to).sort()).toEqual(['m@example.test', 'o@example.test']);
    const mail = mailer.sent[0]!;
    expect(mail.subject).toContain('listopad 2026');
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain('Největší výdaje');
      expect(body).not.toContain('1111111111');
      expect(body).not.toContain('7777777');
      expect(body).not.toContain('TAJNA-ZPRAVA');
      expect(body).not.toContain('Cizí obchod');
      expect(body).toContain('https://app.test/t/t1/');
    }
    const rows = await env.DB.prepare(
      'SELECT month, user_id, generation, state, trigger, version, complete, tries FROM monthly_summary_sends ORDER BY user_id',
    ).all();
    expect(rows.results).toEqual([
      {
        month: '2026-11',
        user_id: 'member',
        generation: 0,
        state: 'sent',
        trigger: 'cron',
        version: 1,
        complete: 0,
        tries: 1,
      },
      {
        month: '2026-11',
        user_id: 'owner',
        generation: 0,
        state: 'sent',
        trigger: 'cron',
        version: 1,
        complete: 0,
        tries: 1,
      },
    ]);
    // Další noc ani souběžné běhy už nic nepošlou.
    await Promise.all([
      runMonthlySummaries(env, { now: LATE, config: active(mailer) }),
      runMonthlySummaries(env, { now: LATE, config: active(mailer) }),
    ]);
    expect(mailer.sent).toHaveLength(2);
    // Nový měsíc pošle jen ten nový, nikdy nedoposílá starší.
    await runMonthlySummaries(env, {
      now: new Date('2027-01-02T01:30:00Z'),
      config: active(mailer),
    });
    expect(
      (
        await env.DB.prepare(
          'SELECT DISTINCT month FROM monthly_summary_sends ORDER BY month',
        ).all()
      ).results,
    ).toEqual([{ month: '2026-11' }, { month: '2026-12' }]);
  });

  it('claims each recipient once even when two runs start together', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    await enable();
    await Promise.all([
      runMonthlySummaries(env, { now: NOW, config: active(mailer) }),
      runMonthlySummaries(env, { now: NOW, config: active(mailer) }),
      runMonthlySummaries(env, { now: NOW, config: active(mailer) }),
    ]);
    expect(mailer.sent.map((m) => m.to).sort()).toEqual(['m@example.test', 'o@example.test']);
    expect(await count('SELECT count(*) AS n FROM monthly_summary_sends')).toBe(2);
  });

  it('waits for expected statements, then sends an incomplete summary after the deadline', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    await expectMonthly();
    await enable(5, ['owner']);
    expect(await runMonthlySummaries(env, { now: NOW, config: active(mailer) })).toMatchObject({
      t1: { state: 'waiting' },
    });
    expect(mailer.sent).toHaveLength(0);
    await runMonthlySummaries(env, {
      now: new Date('2026-12-06T01:30:00Z'),
      config: active(mailer),
    });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]!.subject).toContain('(neúplný)');
    expect(mailer.sent[0]!.text).toContain('Chybí očekávané výpisy');
  });

  it('retries a refused send a bounded number of times', async () => {
    const mailer = new MockMailer();
    mailer.fail = new Error('E_DESTINATION_NOT_VERIFIED: o@example.test');
    await seedMonth();
    await enable(10, ['owner']);
    for (let night = 0; night < 5; night++)
      await runMonthlySummaries(env, {
        now: new Date(NOW.getTime() + night * 86_400_000),
        config: active(mailer),
      });
    const row = await env.DB.prepare(
      'SELECT state, tries, error FROM monthly_summary_sends',
    ).first();
    expect(row).toEqual({ state: 'failed', tries: 3, error: 'E_DESTINATION_NOT_VERIFIED' });
    mailer.fail = null;
    await runMonthlySummaries(env, { now: LATE, config: active(mailer) });
    expect(mailer.sent).toHaveLength(0);
  });

  it('marks an interrupted send as uncertain and never resends it automatically', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    await enable(10, ['owner']);
    await env.DB.prepare(
      `INSERT INTO monthly_summary_sends (tenant_id, id, month, user_id, generation, recipient, version, trigger, state,
         complete, updated_at) VALUES ('t1', 'x1', '2026-11', 'owner', 0, 'o@example.test', 1, 'cron', 'sending', 0,
         '2026-12-02T00:00:00.000Z')`,
    ).run();
    await runMonthlySummaries(env, { now: NOW, config: active(mailer) });
    expect(
      await env.DB.prepare("SELECT state FROM monthly_summary_sends WHERE id = 'x1'").first(
        'state',
      ),
    ).toBe('uncertain');
    await runMonthlySummaries(env, { now: LATE, config: active(mailer) });
    expect(mailer.sent).toHaveLength(0);
  });
});

describe('owner page and actions', () => {
  // Stránka ukazuje poslední ukončený měsíc podle skutečného data.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the preview to members, settings and history only to the owner, nothing to guests without transactions', async () => {
    await seedMonth();
    const owner = await (await get(PAGE)).text();
    expect(owner).toContain('Měsíční souhrn za listopad 2026');
    expect(owner).toContain('Historie odeslání');
    expect(owner).toContain('Odesílání e-mailů je v konfiguraci aplikace vypnuté.');
    expect(owner).toContain(`href="/t/t1/souhrn"`);
    const member = await (await get(PAGE, 'member')).text();
    expect(member).toContain('Měsíční souhrn za listopad 2026');
    expect(member).not.toContain('Historie odeslání');
    expect(member).not.toContain('o@example.test');
    expect((await get(PAGE, 'guestdoc')).status).toBe(403);
    expect((await get(PAGE, 'other')).status).toBe(404);
    expect((await get(`${PAGE}?mesic=2026-13`)).status).toBe(400);
    expect(owner).not.toContain('1111111111');
  });

  it('saves settings and recipients as audited change sets, owner only', async () => {
    let res = await post(`${PAGE}/nastaveni`, { stav: 'new', zapnuto: '1', cekani: '7' });
    expect(res.status).toBe(303);
    expect(
      await env.DB.prepare(
        "SELECT enabled, wait_days FROM monthly_summary_settings WHERE tenant_id = 't1'",
      ).first(),
    ).toEqual({ enabled: 1, wait_days: 7 });
    expect(
      await count("SELECT count(*) AS n FROM audit_log WHERE entity = 'monthly_summary_settings'"),
    ).toBe(1);
    // Zastaralý formulář nic neuloží.
    res = await post(`${PAGE}/nastaveni`, { stav: 'new', zapnuto: '0', cekani: '7' });
    expect(flashOf(res)?.k).toBe('summary_failed');
    res = await post(`${PAGE}/nastaveni`, { stav: 'new', zapnuto: '1', cekani: '99' });
    expect(flashOf(res)?.k).toBe('summary_failed');
    expect(
      (await post(`${PAGE}/nastaveni`, { stav: 'new', zapnuto: '1', cekani: '7' }, 'member'))
        .status,
    ).toBe(403);
    expect(
      (
        await post(`${PAGE}/nastaveni`, { stav: 'new', zapnuto: '1', cekani: '7' }, 'owner', {
          origin: null,
        })
      ).status,
    ).toBe(403);

    res = await post(`${PAGE}/prijemci`, { uzivatel: 'member' });
    const added = flashOf(res);
    expect(added?.k).toBe('summary_recipient_added');
    for (const u of ['other', 'guestdoc', 'off']) {
      res = await post(`${PAGE}/prijemci`, { uzivatel: u });
      expect(flashOf(res)?.k, u).toBe('summary_failed');
    }
    expect(await count('SELECT count(*) AS n FROM monthly_summary_recipients')).toBe(1);
    res = await post(`${PAGE}/sady/${added!.id}/vratit`, {});
    expect(flashOf(res)?.k).toBe('summary_reverted');
    expect(await count('SELECT count(*) AS n FROM monthly_summary_recipients')).toBe(0);
  });

  it('lets any member opt out and back in, audited, and respects it when sending', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    await enable(10, ['owner', 'member']);
    expect(flashOf(await post(`${PAGE}/odhlasit`, {}, 'member'))?.k).toBe('summary_opted_out');
    expect(
      await count(
        "SELECT count(*) AS n FROM audit_log WHERE entity = 'monthly_summary_optouts' AND user_id = 'member'",
      ),
    ).toBe(1);
    await runMonthlySummaries(env, { now: NOW, config: active(mailer) });
    expect(mailer.sent.map((m) => m.to)).toEqual(['o@example.test']);
    expect(flashOf(await post(`${PAGE}/prihlasit`, {}, 'member'))?.k).toBe('summary_opted_in');
    expect(await count('SELECT count(*) AS n FROM monthly_summary_optouts')).toBe(0);
  });

  it('resends only by an owner action with an explanation, once per form, keeping history', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    await enable(10, ['owner', 'member']);
    await runMonthlySummaries(env, { now: NOW, config: active(mailer) });
    expect(mailer.sent).toHaveLength(2);
    const senv = sendingEnv(mailer);
    const form = {
      mesic: '2026-11',
      uzivatel: 'member',
      dalsi: '1',
      duvod: 'Příjemce e-mail nenašel',
    };
    expect((await post(`${PAGE}/odeslat-znovu`, form, 'member', { env: senv })).status).toBe(403);
    expect(
      (
        await post(`${PAGE}/odeslat-znovu`, form, 'owner', {
          env: senv,
          origin: 'https://evil.test',
        })
      ).status,
    ).toBe(403);
    expect(
      flashOf(await post(`${PAGE}/odeslat-znovu`, { ...form, duvod: '' }, 'owner', { env: senv }))
        ?.k,
    ).toBe('summary_failed');
    // Bez zapnutého odesílání nic neodejde.
    expect(flashOf(await post(`${PAGE}/odeslat-znovu`, form))?.k).toBe('summary_failed');
    expect(flashOf(await post(`${PAGE}/odeslat-znovu`, form, 'owner', { env: senv }))?.k).toBe(
      'summary_sent',
    );
    expect(flashOf(await post(`${PAGE}/odeslat-znovu`, form, 'owner', { env: senv }))?.k).toBe(
      'summary_duplicate',
    );
    expect(mailer.sent).toHaveLength(3);
    expect(mailer.sent[2]!.to).toBe('m@example.test');
    const rows = await env.DB.prepare(
      "SELECT generation, trigger, state, reason, requested_by FROM monthly_summary_sends WHERE user_id = 'member' ORDER BY generation",
    ).all();
    expect(rows.results).toEqual([
      { generation: 0, trigger: 'cron', state: 'sent', reason: null, requested_by: null },
      {
        generation: 1,
        trigger: 'manual',
        state: 'sent',
        reason: 'Příjemce e-mail nenašel',
        requested_by: 'owner',
      },
    ]);
    // Odhlášený příjemce nedostane ani ruční odeslání.
    await post(`${PAGE}/odhlasit`, {}, 'member');
    expect(
      flashOf(await post(`${PAGE}/odeslat-znovu`, { ...form, dalsi: '2' }, 'owner', { env: senv }))
        ?.k,
    ).toBe('summary_failed');
    expect(mailer.sent).toHaveLength(3);
    const page = await (await get(PAGE)).text();
    expect(page).toContain('ručně: Příjemce e-mail nenašel');
  });

  it('records a provider failure on a manual resend', async () => {
    const mailer = new MockMailer();
    await seedMonth();
    await enable(10, ['owner']);
    await runMonthlySummaries(env, { now: NOW, config: active(mailer) });
    mailer.fail = new Error('E_LIMIT boom');
    const res = await post(
      `${PAGE}/odeslat-znovu`,
      { mesic: '2026-11', uzivatel: 'owner', dalsi: '1', duvod: 'Zkouším znovu' },
      'owner',
      { env: sendingEnv(mailer) },
    );
    expect(flashOf(res)?.k).toBe('summary_send_failed');
    expect(
      await env.DB.prepare(
        'SELECT state, error FROM monthly_summary_sends WHERE generation = 1',
      ).first(),
    ).toEqual({ state: 'failed', error: 'E_LIMIT' });
  });
});

describe('html email', () => {
  it('is a full document with the same sections as the text', async () => {
    await seedMonth();
    const s = await buildMonthlySummary(scope(), '2026-11', { today: '2026-12-02', waitDays: 10 });
    const html = summaryHtml(s, 'https://app.test');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    for (const sec of s.sections) expect(html).toContain(sec.title);
  });
});
