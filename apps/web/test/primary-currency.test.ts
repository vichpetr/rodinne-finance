import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { convertMinor, primaryCurrencies, type FxRate } from '../src/currency';
import {
  composition,
  primaryTimeline,
  primaryValued,
  newestPointDate,
  toPrimary,
  valueSummary,
  type ProductMeta,
  type ProductResult,
} from '../src/investments/dashboard';
import { netWorthAt, toCzk, type NetWorthInput } from '../src/networth/compute';
import { netWorthOn, netWorthSeries } from '../src/networth/read';
import { TenantScope } from '../src/tenancy';

// Syntetické kurzy (Kč za 1 jednotku), ne skutečné kurzy ČNB.
const RATES: FxRate[] = [
  { currency: 'EUR', rate_date: '2025-06-30', czk_per_unit: 25 },
  { currency: 'USD', rate_date: '2025-06-30', czk_per_unit: 22.5 },
  { currency: 'JPY', rate_date: '2025-06-30', czk_per_unit: 0.15 },
  { currency: 'EUR', rate_date: '2025-12-31', czk_per_unit: 24 },
  { currency: 'USD', rate_date: '2025-12-31', czk_per_unit: 20 },
];

describe('přepočet měn kurzem ČNB k datu', () => {
  it('stejná měna beze změny, do Kč přesně jako dosavadní toCzk', () => {
    expect(convertMinor(12345n, 'EUR', 'EUR', '2025-06-30', [])).toEqual({
      amount: 12345n,
      rates: [],
    });
    expect(convertMinor(1001n, 'EUR', 'CZK', '2025-06-30', RATES)!.amount).toBe(
      toCzk(1001n, 'EUR', 25),
    );
  });

  it('křížově přes Kč do primární měny, s nejmenšími jednotkami měn', () => {
    // 100 USD × 22,5 / 25 = 90 EUR
    expect(convertMinor(100_00n, 'USD', 'EUR', '2025-06-30', RATES)).toEqual({
      amount: 90_00n,
      rates: [
        { currency: 'USD', rateDate: '2025-06-30', czkPerUnit: 22.5 },
        { currency: 'EUR', rateDate: '2025-06-30', czkPerUnit: 25 },
      ],
    });
    // 100 Kč / 25 = 4 EUR
    expect(convertMinor(100_00n, 'CZK', 'EUR', '2025-06-30', RATES)!.amount).toBe(4_00n);
    // JPY nemá desetinná místa: 10 000 JPY × 0,15 / 25 = 60 EUR; zpět 100 EUR = 16 666,67 → 16 667 JPY.
    expect(convertMinor(10_000n, 'JPY', 'EUR', '2025-06-30', RATES)!.amount).toBe(60_00n);
    expect(convertMinor(100_00n, 'EUR', 'JPY', '2025-06-30', RATES)!.amount).toBe(16_667n);
    // Kurz k datu snímku: na konci roku jiný kurz, jiný výsledek.
    expect(convertMinor(100_00n, 'USD', 'EUR', '2025-12-31', RATES)!.amount).toBe(83_33n);
  });

  it('zaokrouhlí jednou na konci, polovina nahoru', () => {
    const half: FxRate[] = [{ currency: 'EUR', rate_date: '2025-06-30', czk_per_unit: 2 }];
    expect(convertMinor(1n, 'CZK', 'EUR', '2025-06-30', half)!.amount).toBe(1n);
    expect(convertMinor(3n, 'CZK', 'EUR', '2025-06-30', half)!.amount).toBe(2n);
  });

  it('chybějící kurz kterékoli nohy nebo kurz starší deseti dnů je neznámý, ne nula', () => {
    expect(convertMinor(100n, 'GBP', 'EUR', '2025-06-30', RATES)).toBeNull();
    expect(convertMinor(100n, 'USD', 'CHF', '2025-06-30', RATES)).toBeNull();
    expect(convertMinor(100n, 'CZK', 'EUR', '2025-06-29', RATES)).toBeNull();
    expect(convertMinor(100n, 'USD', 'EUR', '2025-07-11', RATES)).toBeNull();
    expect(convertMinor(100_00n, 'USD', 'EUR', '2025-07-10', RATES)!.amount).toBe(90_00n);
  });

  it('nabízí jen CZK a měny s kurzem ČNB', () => {
    const list = primaryCurrencies();
    expect(list[0]).toBe('CZK');
    expect(list).toContain('EUR');
    expect(list).toContain('USD');
    expect(list).not.toContain('HRK');
  });
});

const emptyInput = (): NetWorthInput => ({
  accounts: [],
  statements: [],
  products: [],
  productValuations: [],
  accountValuations: [],
  assets: [],
  assetValues: [],
  loans: [],
  balances: [],
  payments: [],
  rates: [...RATES],
});
const account = (id: string, currency: string) => ({
  id,
  name: `Účet ${id}`,
  kind: 'current',
  currency,
  tracked: 1,
  opened_at: null,
  closed_at: null,
});

describe('čisté jmění v primární měně', () => {
  const input = () => {
    const i = emptyInput();
    i.accounts.push(account('c', 'CZK'), account('u', 'USD'), account('e', 'EUR'));
    i.statements.push(
      { account_id: 'c', as_of: '2025-06-30', balance: 2_500_00, verification: 'verified' },
      { account_id: 'u', as_of: '2025-06-30', balance: 100_00, verification: 'verified' },
      { account_id: 'e', as_of: '2025-06-30', balance: 10_00, verification: 'verified' },
    );
    return i;
  };

  it('CZK domácnost: primární souhrn je shodný s dosavadním v Kč', () => {
    const nw = netWorthAt(input(), '2025-06-30');
    expect(nw.primary).toEqual({ currency: 'CZK', ...nw.czk });
    expect(nw.czk.net).toBe(2_500_00n + 2_250_00n + 250_00n);
  });

  it('EUR domácnost: měny zvlášť zůstávají, součet křížově kurzem k datu', () => {
    const nw = netWorthAt({ ...input(), primaryCurrency: 'EUR' }, '2025-06-30');
    expect(nw.currencies.map((c) => [c.currency, c.net])).toEqual([
      ['CZK', 2_500_00n],
      ['EUR', 10_00n],
      ['USD', 100_00n],
    ]);
    // 2500 Kč / 25 = 100 EUR, 10 EUR, 100 USD → 90 EUR
    expect(nw.primary).toMatchObject({ currency: 'EUR', net: 200_00n, complete: true });
    expect(nw.primary.missingRates).toEqual([]);
  });

  it('bez kurzu je výsledek známý mezisoučet s výčtem měn, ne nula', () => {
    const i = input();
    i.accounts.push(account('g', 'GBP'));
    i.statements.push({
      account_id: 'g',
      as_of: '2025-06-30',
      balance: 50_00,
      verification: 'verified',
    });
    const nw = netWorthAt({ ...i, primaryCurrency: 'EUR' }, '2025-06-30');
    expect(nw.primary).toMatchObject({ net: 200_00n, complete: false, missingRates: ['GBP'] });
    // Bez kurzu primární měny k datu nejde přepočítat nic kromě EUR samotného.
    const late = netWorthAt({ ...input(), primaryCurrency: 'EUR' }, '2025-07-20');
    expect(late.primary).toMatchObject({
      net: 10_00n,
      complete: false,
      missingRates: ['CZK', 'USD'],
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Přehled investic: čisté funkce nad syntetickým výstupem RFIN-31

const fake = (id: string, currency: string, points: { date: string; valueMinor: number }[]) =>
  ({
    productId: id,
    name: `Produkt ${id}`,
    currency,
    closedAt: null,
    status: 'known',
    reasons: [],
    beforeFees: { reconstruction: 'full' },
    series: {
      points: points.map((p) => ({ ...p, gap: false })),
      flowsComplete: true,
      flows: [],
      costs: { window: null, actual: [], estimates: [], coverage: null, countedActual: [] },
    },
  }) as unknown as ProductResult;
const meta = (id: string, currency: string): ProductMeta => ({
  id,
  name: `Produkt ${id}`,
  platform: `Platforma ${id}`,
  assetType: 'fund',
  personId: 'p1',
  personName: 'Osoba',
  currency,
  closedAt: null,
});

describe('investice v primární měně', () => {
  const products = [
    fake('C', 'CZK', [
      { date: '2025-06-30', valueMinor: 2_500_00 },
      { date: '2025-12-31', valueMinor: 4_800_00 },
    ]),
    fake('U', 'USD', [
      { date: '2025-06-30', valueMinor: 100_00 },
      { date: '2025-12-31', valueMinor: 120_00 },
    ]),
    fake('E', 'EUR', [
      { date: '2025-06-30', valueMinor: 50_00 },
      { date: '2025-12-31', valueMinor: 60_00 },
    ]),
  ];

  it('každý snímek kurzem ke svému dni; souhrn a podíly v EUR, původní měna zůstává', () => {
    const view = toPrimary(products, 'EUR', RATES);
    expect(view.missing).toEqual([]);
    const points = (id: string) =>
      view.products.find((p) => p.productId === id)!.series!.points.map((p) => p.valueMinor);
    // 2500 Kč / 25 = 100 EUR; 4800 Kč / 24 = 200 EUR
    expect(points('C')).toEqual([100_00, 200_00]);
    // 100 USD × 22,5 / 25 = 90 EUR; 120 USD × 20 / 24 = 100 EUR
    expect(points('U')).toEqual([90_00, 100_00]);
    expect(points('E')).toEqual([50_00, 60_00]);
    expect(products[1]!.currency).toBe('USD');
    expect(products[1]!.series!.points[0]!.valueMinor).toBe(100_00);

    const [summary] = valueSummary(primaryValued(view));
    expect(summary).toMatchObject({ currency: 'EUR', valueMinor: 360_00, valuedProducts: 3 });
    const metas = new Map(products.map((p) => [p.productId, meta(p.productId, p.currency)]));
    const byCurrency = composition(primaryValued(view), metas, 'currency');
    expect(byCurrency.map((g) => [g.label, g.currency, g.valueMinor, g.share])).toEqual([
      ['CZK', 'EUR', 200_00, 200 / 360],
      ['USD', 'EUR', 100_00, 100 / 360],
      ['EUR', 'EUR', 60_00, 60 / 360],
    ]);

    const timeline = primaryTimeline(view);
    expect(timeline.currency).toBe('EUR');
    expect(timeline.rows.map((r) => [r.date, r.valueMinor])).toEqual([
      ['2025-06-30', 240_00],
      ['2025-12-31', 360_00],
    ]);
    // Bez agregátu výnosu jen hodnota; náklady se nepřepočítávají.
    expect(timeline.flowsKnown).toBe(false);
    expect(timeline.costsUnavailable).toBe('converted');
  });

  it('toky se přepočtou kurzem ke dni toku; tok bez kurzu udělá toky produktu neúplnými', () => {
    const withFlow = {
      ...products[1]!,
      series: {
        ...products[1]!.series!,
        flows: [
          {
            date: '2025-12-31',
            amountMinor: -10_00,
            kind: 'contribution',
            productId: 'U',
            counterProductId: null,
          },
        ],
      },
    } as ProductResult;
    const view = toPrimary([withFlow], 'EUR', RATES);
    const u = view.products[0]!.series!;
    // −10 USD × 20 / 24 = −8,33 EUR
    expect(u.flows.map((f) => f.amountMinor)).toEqual([-8_33]);
    expect(u.flowsComplete).toBe(true);
    const noRate = toPrimary(
      [withFlow],
      'EUR',
      RATES.filter((r) => !(r.currency === 'USD' && r.rate_date === '2025-12-31')),
    );
    // Datum a protistrana zůstanou kvůli interním převodům, částka je neznámá.
    expect(noRate.products[0]!.series!.flows).toMatchObject([
      { date: '2025-12-31', amountMinor: 0, kind: 'contribution' },
    ]);
    expect(noRate.products[0]!.series!.flowsComplete).toBe(false);
    const timeline = primaryTimeline(
      noRate,
      { currency: 'EUR', status: 'known', seriesFlows: [] } as never,
      { state: 'known' },
    );
    expect(timeline.flowsKnown).toBe(false);
  });

  it('chybějící kurz: bod je mezera a souhrn je známý mezisoučet s výčtem, ne nula', () => {
    const rates = RATES.filter((r) => !(r.currency === 'USD' && r.rate_date === '2025-12-31'));
    const view = toPrimary(products, 'EUR', rates);
    expect(view.missing).toEqual([{ productId: 'U', currency: 'USD', date: '2025-12-31' }]);
    const u = view.products.find((p) => p.productId === 'U')!.series!.points;
    expect(u[1]).toMatchObject({ gap: true, valueMinor: null, reason: 'missing_fx_rate' });
    // Starší přepočtený snímek nenahradí ten bez kurzu: produkt v součtu chybí.
    const [summary] = valueSummary(primaryValued(view));
    expect(summary).toMatchObject({ valueMinor: 260_00, valuedProducts: 2 });
    const timeline = primaryTimeline(view);
    expect(timeline.rows.at(-1)).toMatchObject({ valueMinor: null, gap: 'missing_fx_rate' });
  });

  it('skončený produkt posuzuje ke dni i nepřepočitatelného snímku', () => {
    const closed = {
      ...fake('C', 'CZK', [{ date: '2025-06-30', valueMinor: 2_500_00 }]),
      closedAt: '2025-07-15',
    } as ProductResult;
    const rates = RATES.filter((r) => !(r.currency === 'USD' && r.rate_date === '2025-12-31'));
    const view = toPrimary([closed, products[1]!], 'EUR', rates);
    const [summary] = valueSummary(primaryValued(view), newestPointDate(view.products));
    expect(summary).toMatchObject({ valueMinor: 0, valuedProducts: 0 });
    expect(summary!.ended.map((e) => e.productId)).toEqual(['C']);
  });

  it('snímek bez kurzu nemění obvyklý odstup produktu', () => {
    const quarterly = fake('Q', 'EUR', [
      { date: '2025-01-01', valueMinor: 10_00 },
      { date: '2025-04-01', valueMinor: 11_00 },
      { date: '2025-07-01', valueMinor: 12_00 },
    ]);
    const later = fake('K', 'CZK', [{ date: '2025-11-01', valueMinor: 500_00 }]);
    const rates: FxRate[] = [
      { currency: 'EUR', rate_date: '2025-01-01', czk_per_unit: 25 },
      { currency: 'EUR', rate_date: '2025-07-01', czk_per_unit: 25 },
    ];
    const view = toPrimary([quarterly, later], 'CZK', rates);
    const [summary] = valueSummary(primaryValued(view), newestPointDate(view.products));
    expect(summary).toMatchObject({ valueMinor: 500_00, valuedProducts: 1 });
    expect(summary!.ended.map((e) => e.productId)).toEqual(['Q']);
  });
});

// ---------------------------------------------------------------------------------------------
// D1: migrace, nastavení domácnosti, čisté jmění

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
const post = async (path: string, form: [string, string][], user = 'owner') =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );
const primaryOf = async (tenant: string) =>
  (
    await env.DB.prepare('SELECT primary_currency FROM tenants WHERE id = ?1')
      .bind(tenant)
      .first<{ primary_currency: string }>()
  )?.primary_currency;

describe('primární měna domácnosti v D1', () => {
  beforeEach(async () => {
    for (const t of [
      'audit_log',
      'statements',
      'accounts',
      'persons',
      'memberships',
      'tenants',
      'sessions',
      'users',
      'fx_rates',
    ])
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com')",
      ),
      env.DB.prepare(
        "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B')",
      ),
      env.DB.prepare(
        "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member'), ('t2', 'owner', 'owner')",
      ),
    ]);
  });

  it('migrace: výchozí CZK a jen třípísmenný kód velkými písmeny', async () => {
    expect(await primaryOf('t1')).toBe('CZK');
    for (const bad of ['eur', 'EU', 'EURO', 'E1R'])
      await expect(
        env.DB.prepare('UPDATE tenants SET primary_currency = ?1 WHERE id = ?2')
          .bind(bad, 't1')
          .run(),
      ).rejects.toThrow();
  });

  it('mění jen vlastník, změna je v auditu; neznámá měna se odmítne', async () => {
    const page = await (await get('/t/t1/domacnost')).text();
    expect(page).toContain('name="primary_currency"');
    expect(page).toContain('<option value="CZK" selected>CZK</option>');
    expect(page).not.toContain('value="HRK"');

    expect(
      (await post('/t/t1/domacnost/mena', [['primary_currency', 'EUR']], 'member')).status,
    ).toBe(403);
    expect(await primaryOf('t1')).toBe('CZK');
    const memberPage = await (await get('/t/t1/domacnost', 'member')).text();
    expect(memberPage).toContain('Primární měna: CZK');
    expect(memberPage).not.toContain('name="primary_currency"');

    expect((await post('/t/t1/domacnost/mena', [['primary_currency', 'XYZ']])).status).toBe(303);
    expect(await primaryOf('t1')).toBe('CZK');

    expect((await post('/t/t1/domacnost/mena', [['primary_currency', 'EUR']])).status).toBe(303);
    expect(await primaryOf('t1')).toBe('EUR');
    expect(await primaryOf('t2')).toBe('CZK');
    const audit = await env.DB.prepare(
      "SELECT tenant_id, user_id, entity, entity_id, action, before, after FROM audit_log WHERE entity = 'tenants'",
    ).all();
    expect(audit.results).toEqual([
      {
        tenant_id: 't1',
        user_id: 'owner',
        entity: 'tenants',
        entity_id: 't1',
        action: 'update',
        before: JSON.stringify({ primary_currency: 'CZK' }),
        after: JSON.stringify({ primary_currency: 'EUR' }),
      },
    ]);
    // Stejná měna znovu nic nezapíše.
    await post('/t/t1/domacnost/mena', [['primary_currency', 'EUR']]);
    expect(
      (await env.DB.prepare("SELECT count(*) AS n FROM audit_log WHERE entity = 'tenants'").first<{
        n: number;
      }>())!.n,
    ).toBe(1);
  });

  it('čisté jmění a jeho historie v primární měně, Kč zůstávají', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind, currency) VALUES
          ('c', 't1', 'Účet Kč', '0000', '000000-1111111112', 'current', 'CZK'),
          ('u', 't1', 'Účet USD', '0000', '000000-1111111113', 'current', 'USD')`,
      ),
      env.DB.prepare(
        `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, period_from, period_to,
          opening_balance, closing_balance, status, balance_difference, processed_at) VALUES
          ('s1', 't1', 'c', 's1', 's1', 'upload', '2025-06-01', '2025-06-30', 100, 2500_00, 'imported', 0, '2025-07-01'),
          ('s2', 't1', 'u', 's2', 's2', 'upload', '2025-06-01', '2025-06-30', 100, 100_00, 'imported', 0, '2025-07-01')`,
      ),
      env.DB.prepare(
        "INSERT INTO fx_rates (currency, rate_date, czk_per_unit) VALUES ('EUR', '2025-06-30', 25), ('USD', '2025-06-30', 22.5)",
      ),
      env.DB.prepare("UPDATE tenants SET primary_currency = 'EUR' WHERE id = 't1'"),
    ]);
    const scope = new TenantScope(env.DB, {
      tenantId: 't1',
      tenantName: 't1',
      role: 'owner',
      modules: null,
    });
    const { view } = await netWorthOn(scope, '2025-06-30');
    expect(view.primaryCurrency).toBe('EUR');
    expect(view.primary).toMatchObject({ currency: 'EUR', netMinor: 190_00, complete: true });
    expect(view.czk).toMatchObject({ netMinor: 4750_00, complete: true });
    const series = await netWorthSeries(scope, '2025-07-05', 1);
    expect(series.at(-1)).toMatchObject({
      primaryCurrency: 'EUR',
      primaryNetMinor: 190_00,
      primaryComplete: true,
    });
    const html = (await (await get('/t/t1/jmeni?k=2025-06-30')).text()).replace(/\u00a0/g, ' ');
    expect(html).toContain('V EUR kurzem ČNB k 30. 06. 2025');
    expect(html).toContain('190,00 EUR');
  });
});
