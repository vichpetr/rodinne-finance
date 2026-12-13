import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyChanges, ChangeError } from '../src/changes';
import { fillAmountCzk, parseCnbYear, syncCnbRates } from '../src/fx';
import { TenantScope } from '../src/tenancy';

const YEAR_2025 = [
  'Datum|1 AUD|1 EUR|100 JPY|1 USD',
  '02.01.2025|15,000|25,000|16,000|24,000',
  '03.01.2025|15,100|25,100|16,100|24,100',
  'Datum|1 EUR|1 USD',
  '06.01.2025|25,500|24,500',
].join('\n');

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
  it('rozebere roční soubor včetně změny hlavičky a množství', () => {
    const rates = parseCnbYear(YEAR_2025);
    expect(rates).toContainEqual({ currency: 'JPY', date: '2025-01-02', rate: 0.16 });
    expect(rates).toContainEqual({ currency: 'EUR', date: '2025-01-06', rate: 25.5 });
    expect(rates.filter((r) => r.date === '2025-01-06').map((r) => r.currency)).toEqual([
      'EUR',
      'USD',
    ]);
  });

  it('stáhne chybějící roky, uzavřený rok už znovu nestahuje', async () => {
    const urls: string[] = [];
    const fetcher = async (url: string) => {
      urls.push(url);
      return new Response(url.endsWith('rok=2025') ? YEAR_2025 : '', { status: 200 });
    };
    const now = new Date('2026-01-10T12:00:00Z');
    expect(await syncCnbRates(env.DB, fetcher, now)).toEqual([2025]);
    expect(urls.map((u) => u.slice(-4))).toEqual(['2026', '2025', '2024', '2023']);
    urls.length = 0;
    await syncCnbRates(env.DB, fetcher, now);
    expect(urls.map((u) => u.slice(-4))).toEqual(['2026', '2024', '2023', '2022']);
    const n = await env.DB.prepare('SELECT count(*) AS n FROM fx_rates').first<{ n: number }>();
    expect(n!.n).toBe(10);
  });

  it('doplní částku v Kč přes sadu změn podle kurzu k datu nebo posledního dřívějšího', async () => {
    await syncCnbRates(
      env.DB,
      async () => new Response(YEAR_2025),
      new Date('2025-02-01T00:00:00Z'),
    );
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
