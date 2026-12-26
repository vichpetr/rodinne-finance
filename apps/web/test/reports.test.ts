import { archiveLegacyCategory } from './helpers/legacy-categories';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import {
  axisLabel,
  addMonths,
  monthChart,
  monthsBetween,
  czk,
  lastDay,
  pragueMonth,
  safeMinor,
  sumMinor,
} from '../src/reports';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'transactions',
    'statements',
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
    expect(tile(html, 'Výdaje')).toBe('15 000 Kč (známý mezisoučet)');
    expect(tile(html, 'Bilance')).toBe('45 000 Kč (známý mezisoučet)');
    expect(tile(html, 'Mimořádné pohyby')).toBe('-5 000 Kč');
    expect(tile(html, 'Vloženo do investic')).toBe('10 000 Kč');
    expect(html).toContain('míra úspor – (neúplné vstupy nebo nekladné příjmy)');
    expect(html).toContain('Pohyby bez určeného typu za období: 1.');
    expect(html).not.toContain('999 000');
    expect(html).toContain('Příjmy, výdaje a investice po měsících');
    expect(html).toMatch(
      /class="s-investment"><title>[^<]+ · Odloženo do investic \(mimo výdaje\): 10 000 Kč<\/title>/,
    );
    expect(html).toContain('<title>říj 26 · Příjmy: 60 000 Kč</title>');
    expect(html).toContain('/t/t1/pohyby?od=2026-10-01&#38;do=2026-11-30&#38;kategorie=food');
  });

  it('filtruje podle účtu a vlastníka účtu', async () => {
    const byAccount = await report('?od=2026-10&do=2026-11&ucet=a2');
    expect(tile(byAccount, 'Příjmy')).toBe('0 Kč');
    expect(tile(byAccount, 'Výdaje')).toBe('0 Kč');
    expect(tile(byAccount, 'Mimořádné pohyby')).toBe('-5 000 Kč');
    const byPerson = await report('?od=2026-10&do=2026-11&osoba=p1');
    expect(tile(byPerson, 'Výdaje')).toBe('15 000 Kč (známý mezisoučet)');
  });

  it('rozdělí příjmy a výdaje podle aktuálního vlastníka účtu, starší osobu pohybu ignoruje', async () => {
    await env.DB.prepare("UPDATE transactions SET person_id = 'p2' WHERE id = 'e1'").run();
    const html = await report('?od=2026-10&do=2026-11');
    expect(html).toMatch(/Jana Testová<\/a><\/td><td class="num">60 000 Kč<\/td>/);
    expect(html).toMatch(/Karel Testový<\/a><\/td><td class="num">0 Kč<\/td><td class="num">0 Kč/);
    expect(tile(await report('?od=2026-10&do=2026-11&osoba=p2'), 'Výdaje')).toBe('0 Kč');
    await env.DB.batch([
      env.DB.prepare("UPDATE accounts SET owner_person_id = 'p2' WHERE id = 'a1'"),
      env.DB.prepare("UPDATE accounts SET owner_person_id = NULL WHERE id = 'a2'"),
    ]);
    const karel = await report('?od=2026-10&do=2026-11&osoba=p2');
    expect(tile(karel, 'Příjmy')).toBe('60 000 Kč');
    expect(tile(karel, 'Výdaje')).toBe('15 000 Kč (známý mezisoučet)');
    expect(tile(await report('?od=2026-10&do=2026-11&osoba=p1'), 'Příjmy')).toBe('0 Kč');
    const unknown = await report('?od=2026-10&do=2026-11&osoba=bez');
    expect(tile(unknown, 'Mimořádné pohyby')).toBe('-5 000 Kč');
    expect(tile(unknown, 'Příjmy')).toBe('0 Kč');
    expect(await report('?od=2026-10&do=2026-11')).toContain('Vlastník účtu neznámý');
  });

  it('roky v číslech pokryjí celou historii', async () => {
    const html = await report('?od=2026-11&do=2026-11');
    expect(tile(html, 'Příjmy')).toBe('0 Kč');
    expect(html).toMatch(/<td[^>]*>2025<\/td><td class="num">10 000 Kč<\/td><td class="num">0 Kč/);
    expect(html).toMatch(/<td[^>]*>2026<\/td><td class="num">60 000 Kč/);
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

  it('skládá investice nad výdaje, čistý výběr kreslí pod osu a osa pokryje celý sloupec', () => {
    const svg = monthChart(
      ['2026-01', '2026-02'],
      [
        { name: 'Výdaje', cls: 'e', values: [80000, 80000] },
        { name: 'Investice', cls: 'i', negName: 'Vybráno', stacked: true, values: [70000, -30000] },
      ],
      'T',
    );
    const paths = [
      ...svg.matchAll(/<path d="M([\d.]+),([\d.]+)V([\d.]+)[^"]*" class="(\w)">/g),
    ].map((m) => ({ x: m[1], y: Number(m[2]), end: Number(m[3]), cls: m[4] }));
    const zero = Number(svg.match(/y1="([\d.]+)"[^>]*class="grid zero"/)![1]);
    const [expense, invested, expense2, withdrawn] = paths;
    expect(paths.map((p) => p.cls)).toEqual(['e', 'i', 'e', 'i']);
    expect(invested!.x).toBe(expense!.x);
    expect(expense!.y).toBe(zero);
    expect(invested!.y).toBeLessThan(expense!.end);
    expect(invested!.end).toBeGreaterThanOrEqual(12);
    expect(withdrawn!.x).toBe(expense2!.x);
    expect(withdrawn!.y).toBe(zero);
    expect(withdrawn!.end).toBeGreaterThan(zero);
    expect(svg).toContain('Vybráno: 300 Kč');
  });
});

async function insert(
  id: string,
  date: string,
  amount: number,
  type: string | null,
  options: {
    category?: string | null;
    account?: string;
    currency?: string;
    converted?: number | null;
    dedup?: string;
  } = {},
) {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk, type, category_id) VALUES (?1, 't1', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(
      id,
      options.account ?? 'a1',
      options.dedup ?? id,
      date,
      amount,
      options.currency ?? 'CZK',
      options.converted ?? null,
      type,
      options.category ?? null,
    )
    .run();
}
async function txPage(href: string) {
  const res = await app.request(
    `${BASE}${href}`,
    { headers: { cookie: await cookie('owner') } },
    env,
  );
  expect(res.status).toBe(200);
  return res.text();
}
function linkTo(html: string, text: string) {
  const found = [...html.matchAll(/<a (?:class="[^"]+" )?href="([^"]+)">([^<]+)<\/a>/g)].find(
    (m) => m[2] === text,
  );
  expect(found, text).toBeDefined();
  return found![1]!.replaceAll('&#38;', '&');
}

describe('správnost finančního přehledu', () => {
  it('ponechá čisté vratky a storna se znaménkem v dlaždicích, kategoriích, měsících i osobách', async () => {
    await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    await insert('refund', '2026-02-28', 12345, 'expense', { category: 'food' });
    await insert('reversal', '2026-02-01', -20000, 'income', { category: 'salary' });
    await insert('investment', '2026-02-01', -3000, 'investment');
    await insert('extra', '2026-02-01', 7000, 'extraordinary');
    await insert('tenant-transfer', '2026-02-01', 999999, 'tenant_transfer');
    const html = await report('?od=2026-02&do=2026-02');
    expect(tile(html, 'Výdaje')).toBe('-123,45 Kč');
    expect(tile(html, 'Příjmy')).toBe('-200 Kč');
    expect(tile(html, 'Bilance')).toBe('-76,55 Kč');
    expect(tile(html, 'Vloženo do investic')).toBe('30 Kč');
    expect(tile(html, 'Mimořádné pohyby')).toBe('70 Kč');
    expect(html).toContain('<title>úno 26 · Výdaje: -123,45 Kč</title>');
    const ticks = [...html.matchAll(/class="tick">([^<]+)<\/text>/g)].map((m) => m[1]);
    expect(ticks).toContain('-100 Kč');
    expect(ticks).not.toContain('-0 tis.');
    expect(html).not.toContain('Bez typu: null');
    expect(html).toContain('bez typu: 0');

    expect(html).toMatch(/Jídlo<\/a><\/span><span class="num">-123,45 Kč/);
    expect(html).toMatch(/Mzda<\/a><\/span><span class="num">-200 Kč/);
    expect(html).toMatch(
      /Jana Testová<\/a><\/td><td class="num">-200 Kč<\/td><td class="num">-123,45 Kč<\/td><td class="num">-76,55 Kč/,
    );
    const detail = await txPage(linkTo(html, 'Jídlo'));
    expect(detail).toContain('id="refund"');
    expect(detail).not.toContain('id="extra"');
  });

  it('oddělí chybějící typ od kategorie a následované drilldowny zachovají přesnou množinu a filtry', async () => {
    await env.DB.prepare("UPDATE accounts SET owner_person_id = 'p2' WHERE id = 'a1'").run();
    await insert('uncat', '2026-11-30T23:59:59', -101, 'expense');
    await insert('typed-category', '2026-11-30', -202, null, { category: 'food' });
    const html = await report('?od=2026-10&do=2026-11&ucet=a1&osoba=p2');
    const category = linkTo(html, 'Jídlo');
    const url = new URL(category, BASE);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      od: '2026-10-01',
      do: '2026-11-30',
      ucet: 'a1',
      osoba: 'p2',
      kategorie: 'food',
      typ: 'expense',
    });
    const page = await txPage(category);
    expect(page).toContain('id="e1"');
    expect(page).toContain('id="fx"');
    expect(page).not.toContain('id="typed-category"');
    expect(page).not.toContain('id="e2"');
    const untyped = await txPage(linkTo(html, 'Zobrazit pohyby bez typu'));
    expect(untyped).toContain('id="typed-category"');
    expect(untyped).toContain('id="n1"');
    expect(untyped).not.toContain('id="uncat"');
    const uncategorized = await txPage(linkTo(html, 'Zobrazit pohyby bez kategorie'));
    expect(uncategorized).toContain('id="uncat"');
    expect(uncategorized).toContain('id="n1"');
    expect(uncategorized).not.toContain('id="typed-category"');
    const person = new URL(linkTo(html, 'Karel Testový'), BASE);
    expect(Object.fromEntries(person.searchParams)).toMatchObject({
      od: '2026-10',
      do: '2026-11',
      ucet: 'a1',
      osoba: 'p2',
    });
  });

  it('srovná stejné kalendářní měsíce předchozího roku se shodným účtem a osobou, nikoli celý rok', async () => {
    await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    await insert('now-i', '2026-10-01', 100001, 'income');
    await insert('now-e', '2026-11-30', -20000, 'expense');
    await insert('prev-i', '2025-10-01', 80000, 'income');
    await insert('prev-e', '2025-11-30', -30000, 'expense');
    await insert('outside', '2025-09-30', 700000, 'income');
    await insert('other-account', '2025-10-01', 900000, 'income', { account: 'a2' });
    const html = await report('?od=2026-10&do=2026-11&ucet=a1&osoba=p1');
    expect(tile(html, 'Bilance')).toBe('800,01 Kč');
    expect(html).toContain('10/2025 až 11/2025 (stejné měsíce předchozího roku)');
    expect(html).toMatch(
      /stejné měsíce předchozího roku\)<\/td><td class="num">800 Kč<\/td><td class="num">300 Kč<\/td><td class="num">500 Kč/,
    );
    expect(html).toContain('Příjmy: rozdíl známých dostupných částek 200,01 Kč.');
    expect(html).toContain('Výdaje: rozdíl známých dostupných částek -100 Kč.');
    expect(html).toContain('míra úspor 80 %');
    expect(html).toContain('celé dostupné roky');
    await insert('prev-fx', '2025-10-02', -100, 'expense', { currency: 'EUR' });
    const incomplete = await report('?od=2026-10&do=2026-11&ucet=a1&osoba=p1');
    expect(incomplete).toContain('Výdaje: rozdíl nelze úplně vyčíslit.');
    expect(incomplete).toContain('300 Kč (známý mezisoučet)');
  });

  it('rozliší zdroje, zahrne předběžné alerty a neprohlásí legacy či výpis za úplnou historii', async () => {
    await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    await env.DB.prepare(
      `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, status, period_from, period_to, opening_balance, closing_balance, balance_difference)
      VALUES ('s1', 't1', 'a1', 'synthetic', 'synthetic', 'upload', 'imported', '2026-10-01', '2026-10-31', 0, 0, 0)`,
    ).run();
    await insert('linked', '2026-10-04', 1000, 'income');
    await env.DB.prepare("UPDATE transactions SET statement_id = 's1' WHERE id = 'linked'").run();
    await insert('waiting', '2026-11-10', -200, 'expense', { dedup: 'alert:waiting' });
    await insert('missing', '2026-10-15', -300, 'expense', { dedup: 'alert:missing' });
    await insert('legacy', '2026-10-15', -400, 'expense');
    await insert('transfer', '2026-10-15', 5000, 'internal_transfer');
    const html = await report('?od=2026-10&do=2026-11');
    expect(tile(html, 'Výdaje')).toBe('9 Kč');
    expect(html).toContain(
      'Pohyby: 5. Navázané na výpis: 1; čekající alerty: 1; nespárované alerty po výpisu: 1; starší bez prokázaného zdroje: 2. Zahrnuje předběžné alerty.',
    );
    expect(html).toContain('Vazba na výpis nepotvrzuje kontrolu všech zůstatků');
    expect(html).toContain('Počty zdrojů zahrnují všechny filtrované pohyby včetně převodů');
    expect(html).toContain('míra úspor 10 %');
  });

  it('zachová historické neaktivní osoby a archivované kategorie, nuly i prázdné období', async () => {
    await env.DB.prepare("UPDATE persons SET active = 0 WHERE id = 'p1'").run();
    await archiveLegacyCategory(env.DB, 't1', 'food');
    const historical = await report('?od=2026-10&do=2026-10&osoba=p1');
    expect(historical).toContain('Jana Testová (neaktivní)');
    expect(historical).toContain('>Jídlo</a>');
    expect(tile(historical, 'Bilance')).toBe('45 000 Kč');
    const empty = await report('?od=2024-01&do=2024-01');
    expect(empty).toContain('Žádné dostupné pohyby za zvolené období.');
    expect(empty).toContain('Nulový součet není důkazem nulové aktivity rodiny.');
    await insert('zero', '2024-01-01', 0, 'income');
    const zero = await report('?od=2024-01&do=2024-01');
    expect(zero).not.toContain('Žádné dostupné pohyby za zvolené období.');
    expect(zero).toContain('míra úspor –');
    expect(zero).toMatch(/Jana Testová<\/a><\/td><td class="num">0 Kč/);
  });

  it('validuje rozsah bez tichého ořezání a zachová krajní dny let 0002 i 9999', async () => {
    for (const query of [
      '?od=0001-01&do=0001-02',
      '?od=2026-13',
      '?od=0000-01',
      '?od=2026-02&do=2026-01',
      '?od=2000-01&do=2020-01',
      '?do=10000-01',
    ]) {
      const res = await app.request(
        `${BASE}/t/t1/prehledy${query}`,
        { headers: { cookie: await cookie('owner') } },
        env,
      );
      expect(res.status, query).toBe(400);
    }
    await insert('early', '0002-01-31', 123, 'income');
    await insert('last', '9999-12-31T23:59:59', 456, 'income', { category: 'salary' });
    expect(tile(await report('?od=0002-01&do=0002-01'), 'Příjmy')).toBe('1,23 Kč');
    const last = await report('?od=9999-12&do=9999-12');
    expect(tile(last, 'Příjmy')).toBe('4,56 Kč');
    const detail = await txPage(linkTo(last, 'Mzda'));
    expect(detail).toContain('id="last"');
    expect(tile(await report('?od=2000-01&do=2019-12'), 'Příjmy')).toBe('0 Kč');
  });

  it('odmítne unsafe vstup i když se vyruší a unsafe součet; bezpečné velké rušení zachová haléř', async () => {
    await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    await insert('big', '2026-01-01', 9007199254740991, 'income');
    await insert('small', '2026-02-01', 2, 'income');
    await insert('reverse', '2026-03-01', -9007199254740990, 'income');
    const safe = await report('?od=2026-01&do=2026-03');
    expect(tile(safe, 'Příjmy')).toBe('0,03 Kč');
    await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    for (const amount of [9007199254740991, 9007199254740992]) {
      await insert('a', '2026-01-01', amount, 'income');
      await insert('b', '2026-01-02', amount === 9007199254740991 ? 1 : -amount, 'income');
      const res = await app.request(
        `${BASE}/t/t1/prehledy?od=2026-01&do=2026-01`,
        { headers: { cookie: await cookie('owner') } },
        env,
      );
      expect(res.status).toBe(422);
      expect(await res.text()).toContain('nelze bezpečně');
      await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    }
  });

  it('stránkuje celé roky odděleně a zachová filtry i poslední dostupný rok', async () => {
    await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    for (let year = 2000; year <= 2020; year++)
      await insert(`year-${year}`, `${year}-01-01`, 100, 'income');
    const html = await report('?od=2020-01&do=2020-01&ucet=a1&osoba=p1');
    const next = new URL(linkTo(html, 'Starší roky'), BASE);
    expect(Object.fromEntries(next.searchParams)).toMatchObject({
      od: '2020-01',
      do: '2020-01',
      ucet: 'a1',
      osoba: 'p1',
      rokyOffset: '20',
    });
    const last = await report(next.search);
    expect(last).toMatch(/<td[^>]*>2000<\/td><td class="num">1 Kč/);
    expect(last).not.toContain('>Starší roky</a>');
    expect(tile(last, 'Příjmy')).toBe('1 Kč');
  });

  it('cizí měnu bez přepočtu nezobrazí jako úplnou nulu, skutečný nulový přepočet zachová', async () => {
    await env.DB.prepare("DELETE FROM transactions WHERE tenant_id = 't1'").run();
    await insert('unknown', '2026-01-01', -100, 'expense', { currency: 'EUR' });
    const unknown = await report('?od=2026-01&do=2026-01');
    expect(tile(unknown, 'Výdaje')).toBe('0 Kč (známý mezisoučet)');
    expect(tile(unknown, 'Bilance')).toBe('0 Kč (známý mezisoučet)');
    await env.DB.prepare("UPDATE transactions SET amount_czk = 0 WHERE id = 'unknown'").run();
    const zero = await report('?od=2026-01&do=2026-01');
    expect(tile(zero, 'Výdaje')).toBe('0 Kč');
    expect(zero).not.toContain('Chybí přepočet cizích měn.');
  });

  it('escapuje dlouhé historické názvy a neopakuje společné vysvětlení v každém řádku', async () => {
    const name = '<script>alert(1)</script>' + 'X'.repeat(1000);
    await env.DB.prepare("UPDATE persons SET name = ?1 WHERE id = 'p1'").bind(name).run();
    await env.DB.prepare("UPDATE accounts SET name = ?1 WHERE id = 'a1'").bind(name).run();
    await env.DB.prepare("UPDATE categories SET name = ?1 WHERE id = 'food'").bind(name).run();
    const html = await report('?od=2026-10&do=2026-11');
    expect(html).not.toContain(name);
    expect(html).toContain('&#60;script&#62;');
    expect(html).toContain('X'.repeat(1000));
    expect(html.match(/Počty zdrojů zahrnují/g)).toHaveLength(1);
  });

  it('vynucuje rodinu a modulová oprávnění bez zápisu', async () => {
    const auth = { cookie: await cookie('owner') };
    const foreign = await app.request(`${BASE}/t/t2/prehledy`, { headers: auth }, env);
    expect(foreign.status).toBe(404);
    await env.DB.prepare(
      "UPDATE memberships SET role = 'guest', modules = '[]' WHERE tenant_id = 't1'",
    ).run();
    expect((await app.request(`${BASE}/t/t1/prehledy`, { headers: auth }, env)).status).toBe(403);
    await env.DB.prepare(
      `UPDATE memberships SET modules = '["transactions"]' WHERE tenant_id = 't1'`,
    ).run();
    expect((await app.request(`${BASE}/t/t1/prehledy`, { headers: auth }, env)).status).toBe(200);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM change_sets').first('n')).toBe(0);
  });
});

describe('hranice a přesnost', () => {
  it('počítá malé roky bez Date.UTC a nepovolí rok 10000 ani tichých 240 měsíců', () => {
    expect(addMonths('0099-12', 1)).toBe('0100-01');
    expect(addMonths('0002-01', -12)).toBe('0001-01');
    expect(lastDay('0004-02')).toBe('0004-02-29');
    expect(lastDay('0100-02')).toBe('0100-02-28');
    expect(lastDay('2000-02')).toBe('2000-02-29');
    expect(lastDay('9999-12')).toBe('9999-12-31');
    expect(() => addMonths('9999-12', 1)).toThrow();
    expect(() => monthsBetween('2000-01', '2020-01')).toThrow();
    expect(pragueMonth(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01');
    expect(pragueMonth(new Date('2026-06-30T22:30:00Z'))).toBe('2026-07');
  });
  it('rozliší malé kladné i záporné osy v korunách a haléřích bez falešné nuly', () => {
    expect(axisLabel(-20000)).toBe('-200 Kč');
    expect(axisLabel(12345)).toBe('123,45 Kč');
    expect(axisLabel(-1)).toBe('-1 hal.');
    expect(axisLabel(0.25)).toBe('0,25 hal.');
    expect(axisLabel(-0)).toBe('0');
    expect(axisLabel(125000)).toBe('1,3 tis.');
    expect(axisLabel(-100000000)).toBe('-1 mil.');
    for (const values of [
      [12345, -20000],
      [1, -1],
      [0, 0],
    ]) {
      const graph = monthChart(
        ['2026-01', '2026-02'],
        [{ name: 'Bilance', cls: 'a', values }],
        'Malé hodnoty',
      );
      const numbers = [...graph.matchAll(/text-anchor="end" class="tick">([^<]+)<\/text>/g)].map(
        (m) => m[1],
      );
      expect(numbers.length).toBeGreaterThan(1);
      expect(new Set(numbers).size).toBe(numbers.length);
      expect(numbers.filter((value) => value === '0')).toHaveLength(1);
      expect(numbers).not.toContain('-0 tis.');
    }
  });
  it('formátuje haléře a sčítá přesně i přes velké mezivýsledky', () => {
    expect(czk(-1)).toBe('-0,01 Kč');
    expect(czk(0)).toBe('0 Kč');
    expect(sumMinor([9007199254740991, 2, -9007199254740990])).toBe(3);
    expect(() => safeMinor(9007199254740992)).toThrow();
    expect(() => sumMinor([9007199254740991, 1])).toThrow();
    expect(() => czk(1.5)).toThrow();
  });
});
