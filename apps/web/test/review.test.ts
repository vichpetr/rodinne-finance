import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { pragueDate } from '../src/recurrence/run';
import { editExpectation, expectationState, loadExpectation } from '../src/review/expectations';
import { TenantScope } from '../src/tenancy';
import { flashOf } from './helpers/flash';

const BASE = 'https://finance.example';
const PAGE = '/t/t1/ke-kontrole';
const SETTINGS = `${PAGE}/ocekavane-vypisy`;

const scope = (tenantId = 't1') =>
  new TenantScope(env.DB, { tenantId, tenantName: tenantId, role: 'owner', modules: null });

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}
const get = async (path: string, user = 'owner') =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (
  path: string,
  form: Record<string, string>,
  user = 'owner',
  headers: Record<string, string> = { origin: BASE },
) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), ...headers },
      body: new URLSearchParams(form),
    },
    env,
  );
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>())!.n;
const text = (html: string) =>
  html.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
/** Počet u skupiny v přepínači skupin. */
const tile = (html: string, label: string) => {
  const m = new RegExp(
    `<span class="rv-label">${label}</span> <span class="chip-count rv-count">(\\d+\\+?)</span>`,
  ).exec(html);
  return m ? m[1] : null;
};
const section = (html: string) => html.slice(html.indexOf('id="skupina"'));

async function tx(
  id: string,
  date: string,
  amount: number,
  opts: {
    tenant?: string;
    account?: string;
    category?: string | null;
    type?: string | null;
    dedup?: string;
    statement?: string | null;
    counterparty?: string | null;
    currency?: string;
    czk?: number | null;
    pair?: string | null;
  } = {},
) {
  const tenant = opts.tenant ?? 't1';
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, statement_id, dedup_key, booked_at, amount, currency,
      amount_czk, category_id, type, counterparty_name, counterparty_account, pair_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
  )
    .bind(
      id,
      tenant,
      opts.account ?? `${tenant}-a`,
      opts.statement ?? null,
      opts.dedup ?? id,
      date,
      amount,
      opts.currency ?? 'CZK',
      opts.czk ?? null,
      opts.category === undefined ? 'c-jidlo' : opts.category,
      opts.type === undefined ? 'expense' : opts.type,
      `Protistrana ${id}`,
      opts.counterparty ?? null,
      opts.pair ?? null,
    )
    .run();
}

async function statement(
  id: string,
  opts: {
    tenant?: string;
    account?: string | null;
    from?: string | null;
    to?: string | null;
    opening?: number | null;
    closing?: number | null;
    status?: string;
    error?: string | null;
    difference?: number | null;
    sha?: string;
  },
) {
  await env.DB.prepare(
    `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, format, period_from, period_to,
      opening_balance, closing_balance, status, error, filename, balance_difference, processed_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'upload', 'pdf', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, '2025-06-01T00:00:00Z')`,
  )
    .bind(
      id,
      opts.tenant ?? 't1',
      opts.account === undefined ? 't1-a' : opts.account,
      `statements/t1/R2KLIC-${id}.pdf`,
      opts.sha ?? `sha-${id}`,
      opts.from ?? null,
      opts.to ?? null,
      opts.opening === undefined ? 100000 : opts.opening,
      opts.closing === undefined ? 100000 : opts.closing,
      opts.status ?? 'imported',
      opts.error ?? null,
      `vypis-${id}.pdf`,
      opts.difference ?? 0,
    )
    .run();
}

async function email(
  id: string,
  status: string,
  result: unknown[] | null,
  receivedAt = new Date().toISOString(),
) {
  await env.DB.prepare(
    `INSERT INTO inbound_emails (id, tenant_id, received_at, envelope_from, header_from, subject, status, attachments, result, snippet)
     VALUES (?1, 't1', ?2, 'banka@example.com', 'banka@example.com', 'Výpis', ?3, 1, ?4, 'TAJNE-TELO-ZPRAVY')`,
  )
    .bind(id, receivedAt, status, result ? JSON.stringify(result) : null)
    .run();
}

beforeEach(async () => {
  for (const t of [
    'review_form_requests',
    'statement_expectations',
    'inbound_emails',
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
    'statements',
    'rules',
    'category_catalog_state',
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
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('guest', 'g@example.com'), ('guestdoc', 'd@example.com'), ('other', 'x@example.com')`,
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["transactions"]'),
        ('t1', 'guestdoc', 'guest', '["documents"]'), ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Alois'), ('p2', 't1', 'Běla'), ('p9', 't2', 'Zbyněk')",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, owner_person_id, tracked, closed_at) VALUES
        ('t1-a', 't1', 'Běžný', '0000', '000000-1111111111', 'p1', 1, NULL),
        ('t1-b', 't1', 'Spořicí', '0000', '000000-1111111112', 'p2', 1, NULL),
        ('t1-c', 't1', 'Nesledovaný', '0000', '000000-1111111113', 'p1', 0, NULL),
        ('t1-z', 't1', 'Zrušený', '0000', '000000-1111111114', 'p1', 1, '2024-12-31'),
        ('t2-a', 't2', 'Cizí', '0000', '000000-2222222222', 'p9', 1, NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind, direction) VALUES
        ('c-jidlo', 't1', 'Jídlo', 'expense', 'expense'), ('c-cizi', 't2', 'Cizí', 'expense', 'expense')`,
    ),
  ]);
});

async function seed() {
  // Výpisy účtu t1-a: leden ověřený, únor jen 1.–15. (dvakrát, překryv), duben CSV bez zůstatků,
  // květen nahraný s nesedícím zůstatkem (ke kontrole), červen ověřený.
  await statement('s-jan', { from: '2025-01-01', to: '2025-01-31' });
  await statement('s-feb1', { from: '2025-02-01', to: '2025-02-15' });
  await statement('s-feb2', { from: '2025-02-01', to: '2025-02-15' });
  await statement('s-apr', { from: '2025-04-01', to: '2025-04-30', opening: null, closing: null });
  await statement('s-may', {
    from: '2025-05-01',
    to: '2025-05-31',
    status: 'needs_review',
    error: 'Pohyby nesedí se zůstatky (rozdíl 12.34 CZK)',
    difference: 1234,
  });
  await statement('s-jun', { from: '2025-06-01', to: '2025-06-30' });
  await statement('s-fail', {
    account: null,
    status: 'failed',
    error: 'Výpis se nepodařilo přečíst',
    opening: null,
    closing: null,
  });
  await statement('s-heslo', {
    account: null,
    status: 'failed',
    error: 'PDF je chráněné heslem',
    opening: null,
    closing: null,
  });
  await statement('s-ucet', {
    account: null,
    status: 'needs_review',
    error: 'Účet 000000-9999999999/0000 není v této rodině evidovaný',
    from: '2025-03-01',
    to: '2025-03-31',
  });
  await statement('s-cizi', { tenant: 't2', account: 't2-a', status: 'failed', error: 'x' });

  await tx('tx-bez-typu', '2025-01-05', -100, { type: null });
  await tx('tx-bez-kat', '2025-01-06', -200, { category: null });
  await tx('tx-bez-obou', '2025-01-07', -300, { category: null, type: null });
  await tx('tx-ok', '2025-01-08', -400, { statement: 's-jan' });
  // Oznámení: v lednu už souvisle ověřeno výpisy (nespárováno), v březnu výpis chybí (čeká).
  await tx('tx-alert-jan', '2025-01-15', -500, { dedup: 'alert:jan' });
  await tx('tx-alert-mar', '2025-03-15', -600, { dedup: 'alert:mar' });
  // Převod na vlastní sledovaný účet bez protějšku a převod na nesledovaný vlastní účet.
  await tx('tx-prevod', '2025-03-20', -70000, {
    type: 'internal_transfer',
    counterparty: '000000-1111111112/0000',
  });
  await tx('tx-nesledovany', '2025-03-21', -80000, {
    type: 'internal_transfer',
    counterparty: '000000-1111111113/0000',
  });
  await tx('tx-sparovany', '2025-03-22', -90000, {
    type: 'internal_transfer',
    counterparty: '000000-1111111112/0000',
    pair: 'par-1',
  });
  await tx('tx-eur', '2025-01-10', -1000, { currency: 'EUR', czk: null });
  await tx('tx-eur-ok', '2025-01-11', -1000, { currency: 'EUR', czk: -25000 });
  await tx('tx-cizi', '2025-01-05', -100, { tenant: 't2', category: null, type: null });

  await env.DB.prepare(
    `INSERT INTO rule_suggestions (id, tenant_id, conditions, actions, status) VALUES
      ('rs1', 't1', '{}', '{}', 'pending'), ('rs2', 't1', '{}', '{}', 'rejected'), ('rs3', 't2', '{}', '{}', 'pending')`,
  ).run();

  // E-maily: chyba vyřešená pozdějším nahráním, aktuální chyba, starší výsledek bez otisku, karanténa.
  await statement('s-reimport', { from: '2024-12-01', to: '2024-12-31', sha: 'sha-vyreseno' });
  await email('e-vyreseno', 'processed', [
    {
      sha256: 'sha-vyreseno',
      filename: 'a.pdf',
      status: 'failed',
      imported: 0,
      skipped: 0,
      message: 'Výpis se nepodařilo přečíst',
    },
  ]);
  await email('e-chyba', 'processed', [
    {
      sha256: 'sha-s-fail',
      filename: 'b.pdf',
      status: 'failed',
      imported: 0,
      skipped: 0,
      message: 'x',
    },
  ]);
  await email('e-historie', 'processed', [
    { filename: 'c.pdf', status: 'failed', imported: 0, skipped: 0, message: 'stará chyba' },
  ]);
  await email('e-karantena', 'sender_not_allowed', null);
  await email('e-karantena-stara', 'sender_not_allowed', null, '2020-01-01T00:00:00.000Z');
}

async function createExpectation(
  account: string,
  frekvence: string,
  od: string,
  lhuta: string,
  pozadavek = crypto.randomUUID(),
  user = 'owner',
) {
  return post(SETTINGS, { ucet: account, frekvence, od, lhuta, pozadavek }, user);
}

describe('seznam ke kontrole', () => {
  it('počítá skupiny odděleně, jen data rodiny a bez zápisu při otevření', async () => {
    await seed();
    const sets = await count('SELECT count(*) AS n FROM change_sets');
    const res = await get(PAGE);
    expect(res.status).toBe(200);
    const html = text(await res.text());
    expect(tile(html, 'Pohyby bez typu')).toBe('2');
    expect(tile(html, 'Pohyby bez kategorie')).toBe('2');
    expect(tile(html, 'Nespárované vlastní převody')).toBe('1');
    expect(tile(html, 'Oznámení nespárovaná s výpisem')).toBe('1');
    expect(tile(html, 'Oznámení čekající na výpis')).toBe('1');
    expect(tile(html, 'Výpisy s nesedícím zůstatkem')).toBe('1');
    expect(tile(html, 'Výpisy čekající na účet')).toBe('1');
    expect(tile(html, 'Nepřečtené výpisy')).toBe('2');
    expect(tile(html, 'Neověřitelné výpisy')).toBe('1');
    expect(tile(html, 'Pohyby bez přepočtu do Kč')).toBe('1');
    expect(tile(html, 'Návrhy pravidel z oprav')).toBe('1');
    expect(tile(html, 'Chyby a karanténa příjmu e-mailem')).toBe('2');
    // Bez výslovného nastavení se chybějící výpis nikdy nehlásí.
    expect(tile(html, 'Chybějící výpisy')).toBe('0');
    expect(html).toContain('nemají nastavené očekávané výpisy');
    // Seznam nic nepotvrzuje ani nepáruje.
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(sets);
    expect(await count("SELECT count(*) AS n FROM rule_suggestions WHERE status = 'pending'")).toBe(
      2,
    );
    expect(html).not.toContain('R2KLIC');
    expect(html).not.toContain('TAJNE-TELO-ZPRAVY');
  });

  it('rozliší chybějící typ a kategorii a odkáže na detail pohybu', async () => {
    await seed();
    const typ = section(text(await (await get(`${PAGE}?skupina=bez-typu`)).text()));
    expect(typ).toContain('Kategorie je zadaná, chybí jen typ.');
    expect(typ).toContain('Chybí typ i kategorie.');
    expect(typ).toContain('href="/t/t1/pohyby?id=tx-bez-typu"');
    expect(typ).toContain('href="/t/t1/pohyby?typ=bez"');
    const kat = section(text(await (await get(`${PAGE}?skupina=bez-kategorie`)).text()));
    expect(kat).toContain('Typ je určen (Výdaj), chybí kategorie.');
    expect(kat).not.toContain('tx-cizi');
  });

  it('převod bez protějšku, oznámení a FX ukáže s důvodem a stavem', async () => {
    await seed();
    const prevody = section(text(await (await get(`${PAGE}?skupina=prevody`)).text()));
    expect(prevody).toContain('Běžný → Spořicí');
    expect(prevody).toContain('Výpis cílového účtu pro okolí data chybí');
    expect(prevody).not.toContain('Nesledovaný');
    const nesparovana = section(
      text(await (await get(`${PAGE}?skupina=oznameni-nesparovana`)).text()),
    );
    expect(nesparovana).toContain('tx-alert-jan');
    expect(nesparovana).toContain('není důkazem zaúčtování');
    const ceka = section(text(await (await get(`${PAGE}?skupina=oznameni-ceka`)).text()));
    expect(ceka).toContain('tx-alert-mar');
    const kurz = section(text(await (await get(`${PAGE}?skupina=kurz`)).text()));
    expect(kurz).toContain('tx-eur');
    expect(kurz).not.toContain('tx-eur-ok');
  });

  it('odliší bilanční odchylku, chybějící podklad, chybu čtení a neověřitelný CSV', async () => {
    await seed();
    const zustatek = section(text(await (await get(`${PAGE}?skupina=zustatek`)).text()));
    expect(zustatek).toContain('Bilanční odchylka 12,34 CZK');
    expect(zustatek).toContain('vypisy?id=s-may');
    const necitelne = section(text(await (await get(`${PAGE}?skupina=necitelne`)).text()));
    expect(necitelne).toContain('Chybějící podklad: PDF je zamčené');
    expect(necitelne).toContain('Chyba čtení: Výpis se nepodařilo přečíst');
    expect(necitelne).not.toContain('s-cizi');
    const neoverene = section(text(await (await get(`${PAGE}?skupina=neoveritelne`)).text()));
    expect(neoverene).toContain('vypisy?id=s-apr');
    expect(neoverene).not.toContain('s-jan');
    const ucet = section(text(await (await get(`${PAGE}?skupina=chybi-ucet`)).text()));
    expect(ucet).toContain('není v této rodině evidovaný');
  });

  it('chybu příjmu vyřešenou pozdějším nahráním nehlásí a starou karanténu také ne', async () => {
    await seed();
    const prijem = section(text(await (await get(`${PAGE}?skupina=prijem`)).text()));
    expect(prijem).toContain('Karanténa: odesílatel není mezi povolenými');
    expect(prijem).toContain('b.pdf: Výpis se nepodařilo přečíst');
    expect(prijem).not.toContain('a.pdf');
    expect(prijem).not.toContain('c.pdf');
    expect(prijem).not.toContain('TAJNE-TELO-ZPRAVY');
    // Když se chybný výpis později nahraje, e-mail z příjmu zmizí.
    await env.DB.prepare(
      "UPDATE statements SET status = 'imported', error = NULL, account_id = 't1-a', period_from = '2024-11-01', period_to = '2024-11-30' WHERE id = 's-fail'",
    ).run();
    const after = text(await (await get(PAGE)).text());
    expect(tile(after, 'Chyby a karanténa příjmu e-mailem')).toBe('1');
  });

  it('role: host s pohyby vidí seznam bez příjmu e-mailem a bez formulářů, ostatní nic', async () => {
    await seed();
    for (const user of ['guest', 'member']) {
      const res = await get(PAGE, user);
      expect(res.status).toBe(200);
      const html = text(await res.text());
      expect(tile(html, 'Pohyby bez typu')).toBe('2');
      expect(html).not.toContain('Chyby a karanténa příjmu e-mailem');
      expect(html).not.toContain('TAJNE-TELO-ZPRAVY');
      expect((await get(`${PAGE}?skupina=prijem`, user)).status).toBe(200);
      const settings = text(await (await get(SETTINGS, user)).text());
      expect(settings).toContain('nenastaveno');
      expect(settings).not.toContain('name="pozadavek"');
    }
    expect((await get(PAGE, 'guestdoc')).status).toBe(403);
    expect((await get(PAGE, 'other')).status).toBe(404);
    expect(
      (await createExpectation('t1-a', 'monthly', '2025-01-01', '10', undefined, 'member')).status,
    ).toBe(403);
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(0);
    // Cizí účet nejde nastavit.
    const foreign = await createExpectation('t2-a', 'monthly', '2025-01-01', '10');
    expect(flashOf(foreign)?.k).toBe('review_failed');
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(0);
  });

  it('filtry účtu, osoby a období a omezené stránkování', async () => {
    await seed();
    for (let i = 0; i < 55; i++)
      await tx(`tx-strana-${String(i).padStart(2, '0')}`, '2025-08-01', -1, {
        account: 't1-b',
        category: null,
      });
    const all = text(await (await get(PAGE)).text());
    expect(tile(all, 'Pohyby bez kategorie')).toBe('57');
    const byAccount = text(await (await get(`${PAGE}?ucet=t1-a`)).text());
    expect(tile(byAccount, 'Pohyby bez kategorie')).toBe('2');
    const byPerson = text(await (await get(`${PAGE}?osoba=p2`)).text());
    expect(tile(byPerson, 'Pohyby bez kategorie')).toBe('55');
    expect(tile(byPerson, 'Výpisy s nesedícím zůstatkem')).toBe('0');
    const byPeriod = text(await (await get(`${PAGE}?od=2025-08&do=2025-08`)).text());
    expect(tile(byPeriod, 'Pohyby bez kategorie')).toBe('55');
    expect(tile(byPeriod, 'Návrhy pravidel z oprav')).toBe('1');
    const second = text(await (await get(`${PAGE}?skupina=bez-kategorie&strana=2`)).text());
    expect(second).toContain('51–57 z 57');
    const clamped = text(await (await get(`${PAGE}?skupina=bez-kategorie&strana=999`)).text());
    expect(clamped).toContain('51–57 z 57');
    const ignored = text(await (await get(`${PAGE}?skupina=navrhy-pravidel&ucet=t1-a`)).text());
    expect(ignored).toContain('se na tuto skupinu nevztahuje');
    expect((await get(`${PAGE}?od=2025-13`)).status).toBe(400);
    expect((await get(`${PAGE}?od=2025-05&do=2025-01`)).status).toBe(400);
    const escaped = await (await get(`${PAGE}?ucet=%22%3E%3Cscript%3E`)).text();
    expect(escaped).not.toContain('"><script>');
  });
});

describe('chybějící výpisy', () => {
  it('hlásí jen po nastavení, s mezerami i přes překryv a nezpracovaným výpisem', async () => {
    await seed();
    const res = await createExpectation('t1-a', 'monthly', '2025-01-01', '10');
    expect(res.status).toBe(303);
    expect(flashOf(res)?.k).toBe('review_saved');
    const html = text(
      await (await get(`${PAGE}?skupina=chybejici-vypisy&od=2025-01&do=2025-06`)).text(),
    );
    const list = section(html);
    expect(tile(html, 'Chybějící výpisy')).toBe('3');
    expect(list).toContain('02/2025');
    expect(list).toContain('chybí 16. 02. 2025 – 28. 02. 2025');
    expect(list).toContain('03/2025');
    expect(list).toContain('05/2025');
    expect(list).toContain('nahraný, ale není zpracovaný');
    expect(list).toContain('vypisy?id=s-may');
    // Leden je ověřený, duben pokrývá CSV (neověřitelný, ale nahraný).
    expect(list).not.toContain('01/2025');
    expect(list).not.toContain('04/2025');
  });

  it('neukončené období a začátek sledování nejsou nové chyby; čtvrtletí přes konec roku', async () => {
    const today = pragueDate();
    await createExpectation('t1-b', 'monthly', `${today.slice(0, 7)}-01`, '0');
    let html = text(await (await get(PAGE)).text());
    expect(tile(html, 'Chybějící výpisy')).toBe('0');
    await statement('s-q4', { account: 't1-a', from: '2024-10-01', to: '2024-12-31' });
    await statement('s-q1', { account: 't1-a', from: '2025-01-01', to: '2025-02-28' });
    await createExpectation('t1-a', 'quarterly', '2024-10-01', '20');
    html = text(await (await get(`${PAGE}?skupina=chybejici-vypisy&od=2024-01&do=2025-03`)).text());
    expect(tile(html, 'Chybějící výpisy')).toBe('1');
    expect(section(html)).toContain('1. čtvrtletí 2025');
    expect(section(html)).toContain('chybí 01. 03. 2025 – 31. 03. 2025');
  });
});

describe('nastavení očekávaných výpisů', () => {
  it('auditovaná sada s undo a ochranou proti opakovanému odeslání', async () => {
    const pozadavek = crypto.randomUUID();
    const first = await createExpectation('t1-a', 'monthly', '2025-01-01', '10', pozadavek);
    expect(flashOf(first)?.k).toBe('review_saved');
    const setId = flashOf(first)!.id!;
    const again = await createExpectation('t1-a', 'monthly', '2025-01-01', '10', pozadavek);
    expect(flashOf(again)?.k).toBe('review_duplicate');
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM audit_log WHERE entity = 'statement_expectations' AND action = 'insert'",
      ),
    ).toBe(1);
    // Druhé nastavení téhož účtu jiným formulářem neprojde.
    const other = await createExpectation('t1-a', 'yearly', '2025-01-01', '5');
    expect(flashOf(other)?.k).toBe('review_failed');
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(1);
    // Vrácení smaže; opakované odeslání téhož formuláře nic nevytvoří.
    const undo = await post(`${PAGE}/sady/${setId}/vratit`, {});
    expect(flashOf(undo)?.k).toBe('review_reverted');
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(0);
    const replay = await createExpectation('t1-a', 'monthly', '2025-01-01', '10', pozadavek);
    expect(flashOf(replay)?.k).toBe('review_duplicate');
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(0);
    // Bez Origin hlavičky (CSRF) nic.
    const csrf = await post(
      SETTINGS,
      {
        ucet: 't1-a',
        frekvence: 'monthly',
        od: '2025-01-01',
        lhuta: '1',
        pozadavek: crypto.randomUUID(),
      },
      'owner',
      {},
    );
    expect(csrf.status).toBe(403);
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(0);
  });

  it('ověří vstup a nepovolí zrušený účet', async () => {
    for (const [ucet, frekvence, od, lhuta] of [
      ['t1-a', 'weekly', '2025-01-01', '10'],
      ['t1-a', 'monthly', '2025-02-30', '10'],
      ['t1-a', 'monthly', '1999-12-01', '10'],
      ['t1-a', 'monthly', '2025-01-01', '91'],
      ['t1-a', 'monthly', '2025-01-01', '-1'],
      ['t1-z', 'monthly', '2025-01-01', '10'],
    ]) {
      const res = await createExpectation(ucet!, frekvence!, od!, lhuta!);
      expect(flashOf(res)?.k, `${ucet} ${frekvence} ${od} ${lhuta}`).toBe('review_failed');
    }
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(0);
  });

  it('úprava a zrušení se snímkem stav, zastaralý formulář nic nepřepíše', async () => {
    await createExpectation('t1-a', 'monthly', '2025-01-01', '10');
    const id = (await env.DB.prepare('SELECT id FROM statement_expectations').first<{
      id: string;
    }>())!.id;
    const shown = (await loadExpectation(scope(), id))!;
    const stav = expectationState(shown);
    const edit = await post(`${SETTINGS}/${id}`, {
      stav,
      frekvence: 'quarterly',
      od: '2025-01-01',
      lhuta: '15',
    });
    expect(flashOf(edit)?.k).toBe('review_saved');
    const stale = await post(`${SETTINGS}/${id}`, {
      stav,
      frekvence: 'yearly',
      od: '2025-01-01',
      lhuta: '1',
    });
    expect(flashOf(stale)?.k).toBe('review_failed');
    expect((await loadExpectation(scope(), id))!.frequency).toBe('quarterly');
    const same = await post(`${SETTINGS}/${id}`, {
      stav: expectationState((await loadExpectation(scope(), id))!),
      frekvence: 'quarterly',
      od: '2025-01-01',
      lhuta: '15',
    });
    expect(flashOf(same)?.k).toBe('review_unchanged');

    const current = expectationState((await loadExpectation(scope(), id))!);
    const unconfirmed = await post(`${SETTINGS}/${id}/zrusit`, { stav: current });
    expect(flashOf(unconfirmed)?.k).toBe('confirm_required');
    const del = await post(`${SETTINGS}/${id}/zrusit`, { stav: current, potvrzeno: '1' });
    expect(flashOf(del)?.k).toBe('review_deleted');
    expect(await count('SELECT count(*) AS n FROM statement_expectations')).toBe(0);
    await post(`${PAGE}/sady/${flashOf(del)!.id}/vratit`, {});
    expect((await loadExpectation(scope(), id))!.grace_days).toBe(15);
    // Cizí sadu (jiný popis) tudy vrátit nejde.
    await env.DB.prepare(
      "INSERT INTO change_sets (id, tenant_id, source, description, status) VALUES ('cizi-sada', 't1', 'ui', 'Jiná změna', 'applied')",
    ).run();
    expect((await post(`${PAGE}/sady/cizi-sada/vratit`, {})).status).toBe(404);
  });

  it('guardy ve stejné dávce: snímek i aktuální vlastník', async () => {
    await createExpectation('t1-a', 'monthly', '2025-01-01', '10');
    const id = (await env.DB.prepare('SELECT id FROM statement_expectations').first<{
      id: string;
    }>())!.id;
    const shown = (await loadExpectation(scope(), id))!;
    const input = { frequency: 'yearly', trackingFrom: '2025-01-01', graceDays: '3' };
    await env.DB.prepare('UPDATE statement_expectations SET grace_days = 11').run();
    await expect(editExpectation(scope(), 'owner', shown, input)).rejects.toThrow();
    await env.DB.prepare('UPDATE statement_expectations SET grace_days = 10').run();
    await expect(editExpectation(scope(), 'member', shown, input)).rejects.toThrow();
    expect((await loadExpectation(scope(), id))!.frequency).toBe('monthly');
    expect(await count("SELECT count(*) AS n FROM audit_log WHERE action = 'update'")).toBe(0);
  });
});
