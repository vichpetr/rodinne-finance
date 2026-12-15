import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { loanBudgetData } from '../src/budget/read';
import { sha256Hex } from '../src/crypto';
import { TenantAccessError, TenantScope } from '../src/tenancy';

const BASE = 'https://finance.example';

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
const html = async (res: Response) =>
  (await res.text())
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/[\u00a0\u202f]/g, ' ');
/** Text sekce Splátky úvěrů bez značek (prázdný řetězec = sekce chybí). */
const section = (page: string) => {
  const m = /<section aria-labelledby="sekce-uvery">([\s\S]*?)<\/section>/.exec(page);
  return m
    ? m[1]!
        .replace(/<span class="tip-body"[\s\S]*?<\/span><\/span>/, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-02-10T10:00:00Z'));
  for (const t of [
    'loan_payments',
    'loans',
    'fx_rates',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('guest', 'g@example.com'), ('guestnw', 'n@example.com'), ('guestdoc', 'd@example.com'),
        ('other', 'x@example.com')`,
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["transactions"]'),
        ('t1', 'guestnw', 'guest', '["transactions","networth"]'), ('t1', 'guestdoc', 'guest', '["networth"]'),
        ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO loans (tenant_id, id, name, direction, counterparty, currency, opened_on, maturity_on,
        original_principal, installment_amount, installment_day, installment_source, closed_on) VALUES
        ('t1', 'hypo', 'Hypotéka', 'liability', 'Testovací banka', 'CZK', '2020-01-01', NULL, NULL, 1200000, 31, 'smlouva', NULL),
        ('t1', 'auto', 'Auto na splátky', 'liability', 'Testovací leasing', 'CZK', '2024-01-01', NULL, NULL, 450000, 5, 'smlouva', NULL),
        ('t1', 'eur', 'Úvěr v eurech', 'liability', 'Zahraniční věřitel', 'EUR', '2025-01-01', NULL, NULL, NULL, NULL, NULL, NULL),
        ('t1', 'novy', 'Nový úvěr', 'liability', 'Další banka', 'CZK', '2027-03-01', NULL, NULL, NULL, NULL, NULL, NULL),
        ('t1', 'stary', 'Splacený úvěr', 'liability', 'Stará banka', 'CZK', '2015-01-01', NULL, 1000000, NULL, NULL, NULL, '2026-06-30'),
        ('t1', 'pujcka', 'Půjčka známému', 'receivable', 'Dlužník Testový', 'CZK', '2025-01-01', NULL, NULL, 100000, 1, 'dohoda', NULL),
        ('t2', 'cizi', 'Cizí úvěr', 'liability', 'Cizí banka', 'CZK', '2020-01-01', NULL, NULL, 999900, 10, 'smlouva', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO loan_payments (tenant_id, id, loan_id, kind, paid_on, amount, source_ref) VALUES
        ('t1', 'p1', 'hypo', 'regular', '2027-02-01', 1200000, 'výpis'),
        ('t1', 'p2', 'hypo', 'extra', '2027-02-03', 5000000, 'výpis'),
        ('t1', 'p3', 'eur', 'regular', '2027-01-20', 45000, 'výpis'),
        ('t1', 'p4', 'stary', 'regular', '2026-05-01', 600000, 'výpis'),
        ('t1', 'p5', 'stary', 'regular', '2026-06-01', 600000, 'výpis'),
        ('t1', 'p6', 'pujcka', 'regular', '2027-02-01', 100000, 'výpis')`,
    ),
    env.DB.prepare(
      "INSERT INTO fx_rates (currency, rate_date, czk_per_unit) VALUES ('EUR', '2027-02-09', 25)",
    ),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('splátky úvěrů v rozpočtu', () => {
  it('vlastník vidí tento a příští měsíc s přesnými stavy a součty, bez pohledávek', async () => {
    const res = await get('/t/t1/rozpocet');
    expect(res.status).toBe(200);
    const text = section(await html(res));
    expect(text).toBe(
      [
        'Splátky úvěrů',
        'Tento měsíc (únor 2027)',
        'Úvěr Splatnost Očekávaná splátka Stav Mimořádné úhrady (jen informace)',
        'Auto na splátky (Testovací leasing) 05. 02. 2027 4 500 Kč po splatnosti –',
        'Hypotéka (Testovací banka) 28. 02. 2027 12 000 Kč zaplaceno 12 000 Kč 50 000 Kč (1×)',
        'Úvěr v eurech (Zahraniční věřitel) neurčeno 450 EUR (odhad z poslední platby 20. 01. 2027) čeká –',
        'Měna Očekáváno celkem Zaplaceno Zbývá zaplatit',
        'CZK 16 500 Kč 12 000 Kč 4 500 Kč',
        'EUR 450 EUR (z toho odhad: 1) 0 EUR 450 EUR',
        'Očekáváno celkem v Kč 27 750 Kč (kurz ČNB: EUR 25 k 09. 02. 2027)',
        'Zbývá zaplatit v Kč 15 750 Kč (kurz ČNB: EUR 25 k 09. 02. 2027)',
        'Příští měsíc (březen 2027)',
        'Úvěr Splatnost Očekávaná splátka Stav Mimořádné úhrady (jen informace)',
        'Auto na splátky (Testovací leasing) 05. 03. 2027 4 500 Kč čeká –',
        'Hypotéka (Testovací banka) 31. 03. 2027 12 000 Kč čeká –',
        'Nový úvěr (Další banka) neurčeno neznámá čeká –',
        'Úvěr v eurech (Zahraniční věřitel) neurčeno 450 EUR (odhad z poslední platby 20. 01. 2027) čeká –',
        'Měna Očekáváno celkem Zaplaceno Zbývá zaplatit',
        'CZK 16 500 Kč + neznámá splátka: 1 0 Kč 16 500 Kč + neznámá splátka: 1',
        'EUR 450 EUR (z toho odhad: 1) 0 EUR 450 EUR',
        'Očekáváno celkem v Kč 27 750 Kč (kurz ČNB: EUR 25 k 09. 02. 2027)',
        'Zbývá zaplatit v Kč 27 750 Kč (kurz ČNB: EUR 25 k 09. 02. 2027)',
        'Neznámá splátka u 1 úvěrů: chybí evidovaná splátka i pravidelná platba. V součtech není (není to nula); doplňte splátku v detailu úvěru.',
      ].join(' '),
    );
  });

  it('bez kurzu ČNB je Kč známý mezisoučet se seznamem měn', async () => {
    await env.DB.prepare('DELETE FROM fx_rates').run();
    const text = section(await html(await get('/t/t1/rozpocet')));
    expect(text).toContain(
      'Očekáváno celkem v Kč 16 500 Kč (známý mezisoučet, bez kurzu: EUR) Zbývá zaplatit v Kč 4 500 Kč (známý mezisoučet, bez kurzu: EUR)',
    );
  });

  it('host bez modulu čisté jmění sekci ani protistrany nevidí; s modulem a člen ano', async () => {
    const guest = await html(await get('/t/t1/rozpocet', 'guest'));
    expect(section(guest)).toBe('');
    for (const secret of ['Splátky úvěrů', 'Testovací banka', 'Hypotéka', 'Zahraniční věřitel'])
      expect(guest).not.toContain(secret);
    for (const user of ['guestnw', 'member']) {
      const text = section(await html(await get('/t/t1/rozpocet', user)));
      expect(text).toContain('Hypotéka (Testovací banka) 28. 02. 2027 12 000 Kč zaplaceno');
    }
    // Jen s modulem čisté jmění (bez pohybů) se na rozpočet nedostane vůbec.
    expect((await get('/t/t1/rozpocet', 'guestdoc')).status).toBe(403);
    // Datová vrstva bez modulu odmítne.
    const scope = new TenantScope(env.DB, {
      tenantId: 't1',
      tenantName: 'Alfa',
      role: 'guest',
      modules: ['transactions'],
    });
    await expect(loanBudgetData(scope, '2027-02-10')).rejects.toBeInstanceOf(TenantAccessError);
  });

  it('odděluje rodiny', async () => {
    const t1 = await html(await get('/t/t1/rozpocet'));
    expect(t1).not.toContain('Cizí banka');
    const t2 = section(await html(await get('/t/t2/rozpocet', 'other')));
    expect(t2).toContain('Cizí úvěr (Cizí banka) 10. 02. 2027 9 999 Kč čeká');
    expect(t2).not.toContain('Testovací');
    expect((await get('/t/t2/rozpocet')).status).toBe(404);
  });

  it('detail uzavřeného úvěru ukáže odhad úroků, otevřeného ne', async () => {
    const closed = await html(await get('/t/t1/jmeni/uvery/stary'));
    expect(closed).toContain(
      '<dt>Zaplacené úroky celkem</dt><dd>2 000,00 CZK <span class="muted">(odhad: součet splátek − původní jistina, včetně poplatků; 2 evidovaných plateb)</span></dd>',
    );
    expect(await html(await get('/t/t1/jmeni/uvery/hypo'))).not.toContain('úroky celkem');
  });
});
