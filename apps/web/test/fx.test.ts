import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyChanges, ChangeError } from '../src/changes';
import { fillAmountCzk, parseCnbRates, syncCnbRates } from '../src/fx';
import { TenantScope } from '../src/tenancy';

const r = (validFor: string, currencyCode: string, rate: number, amount = 1) => ({
  validFor,
  currencyCode,
  amount,
  rate,
});

const YEAR_2025 = {
  rates: [
    r('2025-01-02', 'AUD', 15),
    r('2025-01-02', 'EUR', 25),
    r('2025-01-02', 'JPY', 16, 100),
    r('2025-01-02', 'USD', 24),
    r('2025-01-03', 'AUD', 15.1),
    r('2025-01-03', 'EUR', 25.1),
    r('2025-01-03', 'JPY', 16.1, 100),
    r('2025-01-03', 'USD', 24.1),
    r('2025-01-06', 'EUR', 25.5),
    r('2025-01-06', 'USD', 24.5),
  ],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const scope = () =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'A', role: 'owner', modules: null });

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'transactions',
    'accounts',
    'tenants',
    'fx_rates',
    'fx_years',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A')"),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, currency) VALUES ('e', 't1', 'Eurový', 'EUR')",
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency) VALUES
        ('sat', 't1', 'e', 'k1', '2025-01-04', -1000, 'EUR'),
        ('mon', 't1', 'e', 'k2', '2025-01-06', 2000, 'EUR'),
        ('old', 't1', 'e', 'k3', '2024-06-01', -500, 'EUR'),
        ('czk', 't1', 'e', 'k4', '2025-01-06', -700, 'CZK')`,
    ),
  ]);
});

describe('kurzy ČNB', () => {
  it('rozebere odpověď API, kurz přepočte na 1 jednotku a přeskočí neplatné položky', () => {
    const rates = parseCnbRates({
      rates: [
        ...YEAR_2025.rates,
        r('2025-01-06', 'XDR', 30),
        r('2025-01-06', 'GBP', 0),
        r('6.1.2025', 'CHF', 27),
        { validFor: '2025-01-06', currencyCode: 'PLN', rate: 6 },
        null,
      ],
    });
    expect(rates).toContainEqual({ currency: 'JPY', date: '2025-01-02', rate: 0.16 });
    expect(rates).toContainEqual({ currency: 'EUR', date: '2025-01-06', rate: 25.5 });
    expect(rates.filter((x) => x.date === '2025-01-06').map((x) => x.currency)).toEqual([
      'EUR',
      'USD',
    ]);
    expect(parseCnbRates({ rates: [] })).toEqual([]);
    expect(parseCnbRates({ description: 'chyba' })).toEqual([]);
    expect(parseCnbRates(null)).toEqual([]);
  });

  it('stáhne chybějící roky, uzavřený rok už znovu nestahuje', async () => {
    const urls: string[] = [];
    const fetcher = async (url: string) => {
      urls.push(url);
      return json(url.endsWith('year=2025') ? YEAR_2025 : { rates: [] });
    };
    const now = new Date('2026-01-10T12:00:00Z');
    expect(await syncCnbRates(env.DB, fetcher, now)).toEqual([2025]);
    expect(urls.every((u) => u.startsWith('https://api.cnb.cz/cnbapi/exrates/'))).toBe(true);
    expect(urls.filter((u) => u.includes('year=')).map((u) => u.slice(-4))).toEqual([
      '2026',
      '2025',
      '2024',
      '2023',
    ]);
    urls.length = 0;
    await syncCnbRates(env.DB, fetcher, now);
    expect(urls.filter((u) => u.includes('year=')).map((u) => u.slice(-4))).toEqual([
      '2026',
      '2024',
      '2023',
      '2022',
    ]);
    const n = await env.DB.prepare('SELECT count(*) AS n FROM fx_rates').first<{ n: number }>();
    expect(n!.n).toBe(10);
  });

  it('doplní částku v Kč přes sadu změn podle kurzu k datu nebo posledního dřívějšího', async () => {
    await syncCnbRates(env.DB, async () => json(YEAR_2025), new Date('2025-02-01T00:00:00Z'));
    expect(await fillAmountCzk(scope())).toBe(2);
    const rows = await env.DB.prepare('SELECT id, amount_czk FROM transactions ORDER BY id').all();
    expect(Object.fromEntries(rows.results.map((r) => [r.id, r.amount_czk]))).toEqual({
      czk: null,
      mon: 51000,
      old: null,
      sat: -25100,
    });
    const audit = await env.DB.prepare(
      "SELECT source, after FROM audit_log WHERE entity_id = 'mon'",
    ).first<{ source: string; after: string }>();
    expect(audit).toMatchObject({ source: 'system' });
    expect(JSON.parse(audit!.after)).toEqual({ amount_czk: 51000 });
    expect(await fillAmountCzk(scope())).toBe(0);
  });

  it('částku v Kč nesmí změnit uživatel ani Claude', async () => {
    for (const source of ['ui', 'mcp'] as const) {
      await expect(
        applyChanges(scope(), { source, userId: null }, [
          { action: 'update', entity: 'transactions', id: 'mon', values: { amount_czk: 1 } },
        ]),
      ).rejects.toThrow(ChangeError);
    }
  });
});

describe('denní kurzy ČNB', () => {
  it('když roční data neodpoví, doplní letošek po dnech bez víkendů', async () => {
    const urls: string[] = [];
    const fetcher = async (url: string) => {
      urls.push(url);
      if (url.includes('daily-year')) return json({ errorCode: 'X' }, 522);
      const date = /date=(\d{4}-\d\d-\d\d)$/.exec(url)![1]!;
      // 1. 1. je svátek: ČNB vrátí poslední platný den předchozího roku.
      const validFor = date === '2026-01-01' ? '2025-12-31' : date;
      return json({ rates: [r(validFor, 'EUR', 25), r(validFor, 'JPY', 15, 100)] });
    };
    await syncCnbRates(env.DB, fetcher, new Date('2026-01-06T12:00:00Z'));
    expect(urls.filter((u) => u.includes('daily?')).map((u) => u.slice(-10))).toEqual([
      '2026-01-01',
      '2026-01-02',
      '2026-01-05',
      '2026-01-06',
    ]);
    const jpy = await env.DB.prepare(
      "SELECT czk_per_unit FROM fx_rates WHERE currency = 'JPY' AND rate_date = '2026-01-05'",
    ).first<{ czk_per_unit: number }>();
    expect(jpy!.czk_per_unit).toBe(0.15);
    const dates = await env.DB.prepare(
      "SELECT rate_date FROM fx_rates WHERE currency = 'EUR' ORDER BY rate_date",
    ).all<{ rate_date: string }>();
    expect(dates.results.map((x) => x.rate_date)).toEqual([
      '2025-12-31',
      '2026-01-02',
      '2026-01-05',
      '2026-01-06',
    ]);
  });

  it('nečitelnou odpověď nepovažuje za stažený rok', async () => {
    const fetcher = async (url: string) =>
      url.includes('daily-year') ? new Response('<html>údržba</html>') : json({ rates: [] });
    expect(await syncCnbRates(env.DB, fetcher, new Date('2026-01-06T12:00:00Z'))).toEqual([]);
    const n = await env.DB.prepare('SELECT count(*) AS n FROM fx_years').first<{ n: number }>();
    expect(n!.n).toBe(0);
  });
});
