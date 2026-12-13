import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { addMonths, monthChart, monthsBetween } from '../src/reports';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'transactions',
    'categories',
    'accounts',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES ('owner', 'o@example.com')"),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner')",
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jana Testová'), ('p2', 't1', 'Karel Testový')",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, owner_person_id) VALUES
        ('a1', 't1', 'Běžný', 'p1'), ('a2', 't1', 'Spořicí', 'p2'), ('b1', 't2', 'Cizí', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind) VALUES
        ('food', 't1', 'Jídlo', 'expense'), ('salary', 't1', 'Mzda', 'income'),
        ('fund', 't1', 'Fond', 'investment')`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk, type, category_id) VALUES
        ('i1', 't1', 'a1', 'k1', '2026-10-15', 6000000, 'CZK', NULL, 'income', 'salary'),
        ('e1', 't1', 'a1', 'k2', '2026-10-20', -1500000, 'CZK', NULL, 'expense', 'food'),
        ('e2', 't1', 'a2', 'k3', '2026-11-03', -500000, 'CZK', NULL, 'extraordinary', 'food'),
        ('v1', 't1', 'a1', 'k4', '2026-11-04', -1000000, 'CZK', NULL, 'investment', 'fund'),
        ('tr', 't1', 'a1', 'k5', '2026-11-05', -2000000, 'CZK', NULL, 'internal_transfer', NULL),
        ('fx', 't1', 'a1', 'k6', '2026-11-06', -10000, 'EUR', NULL, 'expense', 'food'),
        ('n1', 't1', 'a1', 'k7', '2026-11-07', -30000, 'CZK', NULL, NULL, NULL),
        ('old', 't1', 'a1', 'k8', '2025-03-01', 1000000, 'CZK', NULL, 'income', 'salary'),
        ('y1', 't2', 'b1', 'k1', '2026-11-05', -99900000, 'CZK', NULL, 'expense', NULL)`,
    ),
  ]);
});

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

async function report(query: string) {
  const res = await app.request(
    `${BASE}/t/t1/prehledy${query}`,
    { headers: { cookie: await cookie('owner') } },
    env,
  );
  expect(res.status).toBe(200);
  return (await res.text()).replace(/\u00a0/g, ' ');
}

const tile = (html: string, label: string) =>
  html.match(new RegExp(`${label}</div><div class="hero">([^<]+)<`))?.[1];

describe('přehledy', () => {
  it('sečte příjmy, výdaje a investice za období bez převodů a cizí měny', async () => {
    const html = await report('?od=2026-10&do=2026-11');
    expect(tile(html, 'Příjmy')).toBe('60 000 Kč');
    expect(tile(html, 'Výdaje')).toBe('15 000 Kč');
    expect(tile(html, 'Bilance')).toBe('45 000 Kč');
    expect(tile(html, 'Mimořádné pohyby')).toBe('-5 000 Kč');
    expect(tile(html, 'Vloženo do investic')).toBe('10 000 Kč');
    expect(html).toContain('míra úspor 75 %');
    expect(html).toContain('Pohyby bez určeného typu za období: 1.');
    expect(html).not.toContain('999 000');
    expect(html).toContain('Příjmy a výdaje po měsících');
    expect(html).toContain('<title>říj 26 · Příjmy: 60 000 Kč</title>');
    expect(html).toContain('/t/t1/pohyby?od=2026-10-01&#38;do=2026-11-30&#38;kategorie=food');
  });

  it('filtruje podle účtu a vlastníka účtu', async () => {
    const byAccount = await report('?od=2026-10&do=2026-11&ucet=a2');
    expect(tile(byAccount, 'Příjmy')).toBe('0 Kč');
    expect(tile(byAccount, 'Výdaje')).toBe('0 Kč');
    expect(tile(byAccount, 'Mimořádné pohyby')).toBe('-5 000 Kč');
    const byPerson = await report('?od=2026-10&do=2026-11&osoba=p1');
    expect(tile(byPerson, 'Výdaje')).toBe('15 000 Kč');
  });

  it('rozdělí příjmy a výdaje podle osoby pohybu', async () => {
    await env.DB.prepare("UPDATE transactions SET person_id = 'p2' WHERE id = 'e1'").run();
    const html = await report('?od=2026-10&do=2026-11');
    expect(html).toMatch(
      /Jana Testová<\/a><\/td><td class="num">60 000 Kč<\/td><td class="num">0 Kč/,
    );
    expect(html).toMatch(
      /Karel Testový<\/a><\/td><td class="num">0 Kč<\/td><td class="num">15 000 Kč/,
    );
    const karel = await report('?od=2026-10&do=2026-11&osoba=p2');
    expect(tile(karel, 'Výdaje')).toBe('15 000 Kč');
  });

  it('roky v číslech pokryjí celou historii', async () => {
    const html = await report('?od=2026-11&do=2026-11');
    expect(tile(html, 'Příjmy')).toBe('0 Kč');
    expect(html).toMatch(/<td>2025<\/td><td class="num">10 000 Kč<\/td><td class="num">0 Kč/);
    expect(html).toMatch(/<td>2026<\/td><td class="num">60 000 Kč/);
  });

  it('počítá měsíce a kreslí sloupce s popisky', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(monthsBetween('2026-11', '2027-02')).toEqual([
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
    const svg = monthChart(
      ['2026-01', '2026-02'],
      [{ name: 'Bilance', cls: 'a', negCls: 'b', values: [100000, -50000] }],
      'T',
    );
    expect(svg).toContain('class="a"');
    expect(svg).toContain('class="b"');
  });
});
