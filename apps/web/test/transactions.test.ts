import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { toastFrom, formError } from './helpers/flash';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
    'statements',
    'rules',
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
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member')",
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jana Testová'), ('p2', 't1', 'Karel Testový'), ('q1', 't2', 'Cizí osoba')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, owner_person_id) VALUES ('a1', 't1', 'Běžný', 'p1'), ('a2', 't1', 'Spořicí', NULL), ('b1', 't2', 'Cizí', NULL)",
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, parent_id, name, kind) VALUES
        ('food', 't1', NULL, 'Jídlo', 'expense'), ('shop', 't1', 'food', 'Nákupy', 'expense'),
        ('salary', 't1', NULL, 'Mzda', 'income'), ('foreign', 't2', NULL, 'Cizí', 'expense')`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name, message, category_id, classified_by)
       VALUES ('x1', 't1', 'a1', 'k1', '2026-11-02', -25050, 'Obchod Test', 'nákup', NULL, NULL),
              ('x2', 't1', 'a1', 'k2', '2026-11-10', 5000000, 'Zaměstnavatel', 'mzda', 'salary', 'rule'),
              ('x3', 't1', 'a2', 'k3', '2026-10-01', -1000, 'Banka', '100% poplatek', NULL, NULL),
              ('y1', 't2', 'b1', 'k1', '2026-11-05', -999, 'Cizí pohyb', NULL, NULL, NULL)`,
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

async function list(query = '', user = 'owner') {
  const res = await app.request(
    `${BASE}/t/t1/pohyby${query}`,
    { headers: { cookie: await cookie(user) } },
    env,
  );
  expect(res.status).toBe(200);
  const html = await res.text();
  return { html, ids: [...html.matchAll(/<tr id="([^"]+)"/g)].map((m) => m[1]) };
}

async function setCategory(id: string, category: string, user = 'owner') {
  return app.request(
    `${BASE}/t/t1/pohyby/${id}/kategorie`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams({ category_id: category, zpet: 'kategorie=bez' }),
    },
    env,
  );
}

describe('pohyby', () => {
  it('ukáže pohyby rodiny od nejnovějších se součty', async () => {
    const { html, ids } = await list();
    expect(ids).toEqual(['x2', 'x1', 'x3']);
    expect(html).toContain('Jídlo › Nákupy');
    expect(html).not.toContain('Cizí pohyb');
    expect(html).toContain('Příjmy 50');
  });

  it('přepínač období, rychlé pohledy s počtem a export CSV (RFIN-91)', async () => {
    const month = (await list('?od=2026-11-01&do=2026-11-30')).html;
    expect(month).toContain('<span>Listopad 2026</span>');
    expect(month).toContain('href="/t/t1/pohyby?od=2026-10-01&#38;do=2026-10-31"');
    expect(month).toContain('href="/t/t1/pohyby?od=2026-12-01&#38;do=2026-12-31"');
    expect(month).toMatch(
      /<a href="\/t\/t1\/pohyby\?od=2026-11-01&#38;do=2026-11-30" aria-current="true">Měsíc<\/a>/,
    );
    expect(month).toContain('<a href="/t/t1/pohyby?od=2026-10-01&#38;do=2026-12-31">Čtvrtletí</a>');
    expect(month).toContain('Bez kategorie <span class="chip-count">1</span>');
    expect((await list()).html).toContain('Bez kategorie <span class="chip-count">2</span>');
    expect((await list('?od=2026-01-01&do=2026-12-31')).html).toContain('<span>2026</span>');

    const detail = (await list('?detail=x1')).html;
    const rule = /href="(\/t\/t1\/pravidla\/nove\?[^"]+)"/.exec(detail)?.[1];
    expect(rule).toBeDefined();
    expect((await list('?detail=x1', 'member')).html).not.toContain('pravidla/nove');
    const form = await (
      await app.request(
        `${BASE}${rule!.replaceAll('&#38;', '&')}`,
        { headers: { cookie: await cookie('owner') } },
        env,
      )
    ).text();
    expect(form).toContain('name="counterpartyExact" value="Obchod Test"');
    expect(form).toContain('<option value="out" selected>');

    const csv = async (query = '', user = 'owner') =>
      app.request(
        `${BASE}/t/t1/pohyby/export.csv${query}`,
        { headers: { cookie: await cookie(user) } },
        env,
      );
    const res = await csv();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    const lines = (await res.text())
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe(
      'Datum;Účet;Protistrana;Protiúčet;VS;Zpráva;Částka;Měna;Částka v Kč;Kategorie;Tagy;Osoba',
    );
    expect(lines.slice(1).map((l) => l.split(';')[2])).toEqual([
      'Zaměstnavatel',
      'Obchod Test',
      'Banka',
    ]);
    expect(lines[2]).toContain(';-250,50;CZK;-250,50;');
    const expenses = (await (await csv('?smer=vydaj')).text()).trim().split('\r\n');
    expect(expenses).toHaveLength(3);
    expect((await csv('', 'member')).status).toBe(200);
    expect(await (await csv('?od=2026-11-01&do=2026-11-30')).text()).not.toContain('Banka');
  });

  it('filtruje podle účtu, kategorie, směru, období a textu', async () => {
    expect((await list('?ucet=a2')).ids).toEqual(['x3']);
    expect((await list('?kategorie=bez')).ids).toEqual(['x1', 'x3']);
    expect((await list('?kategorie=salary')).ids).toEqual(['x2']);
    expect((await list('?smer=vydaj')).ids).toEqual(['x1', 'x3']);
    expect((await list('?od=2026-11-01&do=2026-11-05')).ids).toEqual(['x1']);
    expect((await list('?hledat=obchod')).ids).toEqual(['x1']);
    expect((await list('?hledat=100%25')).ids).toEqual(['x3']);
  });

  it('panel filtrů zachová všechna pole a shrne aktivní filtry (RFIN-67)', async () => {
    const empty = (await list()).html;
    expect(empty).toContain('<details class="filter-panel">');
    expect(empty).toContain('<span class="fp-summary" data-filter-summary>Bez filtru</span>');
    expect(empty).toContain('<span data-period-label>Celá doba</span>');
    expect(empty).not.toContain('Zrušit filtry');
    for (const name of ['kontrola', 'ucet', 'kategorie', 'podkategorie', 'osoba', 'smer', 'typ'])
      expect(empty).toContain(`name="${name}"`);
    for (const name of ['od', 'do', 'hledat']) expect(empty).toContain(`name="${name}" value=""`);

    const { html, ids } = await list(
      '?od=2026-11-02&do=2026-11-30&kategorie=food&podkategorie=1&ucet=a1&smer=vydaj&hledat=%3Cb%3E',
    );
    expect(ids).toEqual([]);
    expect(html).toContain(
      'data-filter-summary>02. 11. 2026 – 30. 11. 2026 · Účet: Běžný · Kategorie: Jídlo (včetně podkategorií) · Směr: výdaje · Hledat: „&#60;b&#62;“</span>',
    );
    expect(html).not.toContain('„<b>');
    expect(html).toContain('name="od" value="2026-11-02"');
    expect((await list('?od=2026-11-01&do=2026-11-05')).ids).toEqual(['x1']);
    expect(html).toContain('name="podkategorie" value="1" checked');
    expect(html).toContain('Zrušit filtry');
  });

  it('osoba pohybu je vždy vlastník účtu a filtr bez osoby jsou účty bez vlastníka', async () => {
    expect((await list('?osoba=p1')).ids).toEqual(['x2', 'x1']);
    expect((await list('?osoba=bez')).ids).toEqual(['x3']);
    // Starší ručně uložená osoba se ignoruje.
    await env.DB.prepare("UPDATE transactions SET person_id = 'p2' WHERE id IN ('x1', 'x3')").run();
    expect((await list('?osoba=p2')).ids).toEqual([]);
    expect((await list('?osoba=p1')).ids).toEqual(['x2', 'x1']);
    expect((await list('?osoba=bez')).ids).toEqual(['x3']);
    const { html } = await list('?id=x3');
    expect(html).toContain('data-owner>vlastník účtu neznámý</td>');
    expect(html).not.toContain('name="person_id"');
    expect(html).not.toContain('Karel Testový</div>');
    await env.DB.prepare("UPDATE accounts SET owner_person_id = 'p2' WHERE id = 'a1'").run();
    expect((await list('?osoba=p2')).ids).toEqual(['x2', 'x1']);
    expect((await list('?osoba=p1')).ids).toEqual([]);
    expect((await list('?id=x1')).html).toContain('data-owner>Karel Testový</td>');
    expect((await list('?id=x1', 'member')).html).toContain('data-owner>Karel Testový</td>');
    expect((await list('?osoba=q1')).ids).toEqual([]);
  });

  it('osobu pohybu nejde ručně přenastavit', async () => {
    const res = await app.request(
      `${BASE}/t/t1/pohyby/x1/kategorie`,
      {
        method: 'POST',
        headers: { cookie: await cookie('owner'), origin: BASE },
        body: new URLSearchParams({ category_id: 'shop', person_id: 'p2' }),
      },
      env,
    );
    expect(formError(res)).toContain('určuje ji vlastník účtu');
    expect(
      await env.DB.prepare(
        "SELECT category_id, person_id FROM transactions WHERE id = 'x1'",
      ).first(),
    ).toEqual({ category_id: null, person_id: null });
    expect(await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first('n')).toBe(0);
  });

  it('vlastník změní kategorii přes sadu změn, ostatní údaje zůstanou', async () => {
    const res = await setCategory('x1', 'shop');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/pohyby?kategorie=bez#x1');
    expect(toastFrom(res)).toEqual({ kind: 'success', text: 'Kategorie uložena.' });
    const tx = await env.DB.prepare("SELECT * FROM transactions WHERE id = 'x1'").first();
    expect(tx).toMatchObject({
      category_id: 'shop',
      classified_by: 'user',
      type: 'expense',
      amount: -25050,
      counterparty_name: 'Obchod Test',
    });
    const audit = await env.DB.prepare(
      "SELECT before, after FROM audit_log WHERE entity = 'transactions'",
    ).first<{
      before: string;
      after: string;
    }>();
    expect(JSON.parse(audit!.before)).toMatchObject({ category_id: null });
    expect(JSON.parse(audit!.after)).toMatchObject({ category_id: 'shop', classified_by: 'user' });

    await setCategory('x2', '');
    expect(
      await env.DB.prepare(
        "SELECT category_id, classified_by FROM transactions WHERE id = 'x2'",
      ).first(),
    ).toEqual({
      category_id: null,
      classified_by: null,
    });
  });

  it('odmítne cizí kategorii, cizí pohyb a změnu od člena', async () => {
    expect(formError(await setCategory('x1', 'foreign'))).toBeTruthy();
    expect((await setCategory('y1', 'food')).status).toBe(404);
    expect((await setCategory('x1', 'food', 'member')).status).toBe(403);
    const { html } = await list('', 'member');
    expect(html).not.toContain('/kategorie"');
    expect(await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first()).toEqual({ n: 0 });
  });
});

describe('statement reconciliation controls', () => {
  it.each([
    ['2026-11-30', '2026-11-01', '2026-11-30', '2026-12-01', '2026-12-31'],
    ['2026-12-31', '2026-12-01', '2026-12-31', '2027-01-01', '2027-01-31'],
  ])(
    'combines adjacent checked statements across a boundary: %s',
    async (day, firstFrom, firstTo, nextFrom, nextTo) => {
      await env.DB.prepare(
        "UPDATE transactions SET dedup_key = 'alert:x1', booked_at = ?1 WHERE id = 'x1'",
      )
        .bind(day)
        .run();
      const insert = (id: string, from: string, to: string) =>
        env.DB.prepare(
          `INSERT INTO statements
      (id, tenant_id, account_id, r2_key, sha256, source, status, period_from, period_to, opening_balance, closing_balance, balance_difference)
      VALUES (?1, 't1', 'a1', ?1, ?1, 'upload', 'imported', ?2, ?3, 0, 0, 0)`,
        )
          .bind(id, from, to)
          .run();
      await insert('first', firstFrom, firstTo);
      expect((await list('?kontrola=waiting')).ids).toEqual(['x1']);
      await insert('next', nextFrom, nextTo);
      expect((await list('?kontrola=missing')).ids).toEqual(['x1']);
      await env.DB.prepare(
        "UPDATE statements SET period_from = date(period_from, '+1 day') WHERE id = 'next'",
      ).run();
      expect((await list('?kontrola=missing')).ids).toEqual([]);
      expect((await list('?kontrola=waiting')).ids).toEqual(['x1']);
    },
  );

  it('shows waiting, missing and confirmed movements with scoped filters and statement links', async () => {
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, status, filename,
        period_from, period_to, opening_balance, closing_balance, balance_difference)
        VALUES ('s1', 't1', 'a1', 'test', 'hash', 'upload', 'imported', 'kontrola.pdf', '2026-11-01', '2026-11-30', 0, 0, 0),
               ('foreign-s', 't2', 'b1', 'other', 'hash', 'upload', 'imported', 'cizi.pdf', '2026-10-01', '2026-12-31', 0, 0, 0)`),
      env.DB.prepare(
        "UPDATE transactions SET dedup_key = 'alert:x1', booked_at = '2026-11-15' WHERE id = 'x1'",
      ),
      env.DB.prepare("UPDATE transactions SET dedup_key = 'alert:x3' WHERE id = 'x3'"),
      env.DB.prepare("UPDATE transactions SET statement_id = 's1' WHERE id = 'x2'"),
    ]);
    const waiting = await list('?kontrola=waiting');
    expect(waiting.ids).toEqual(['x3']);
    expect(waiting.html).toContain('Čeká na výpis');
    const missing = await list('?kontrola=missing');
    expect(missing.ids).toEqual(['x1']);
    expect(missing.html).toContain('Nespárováno s výpisem');
    expect(missing.html).toContain('/t/t1/vypisy?id=s1');
    expect((await list('?kontrola=confirmed', 'member')).ids).toEqual(['x2']);
    expect((await list('?id=x1')).ids).toEqual(['x1']);
    expect((await list('?id=y1')).ids).toEqual([]);
    const page = await app.request(
      `${BASE}/t/t1/vypisy?id=s1`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    const html = await page.text();
    expect(html).toContain('kontrola.pdf');
    expect(html).not.toContain('cizi.pdf');
    await env.DB.prepare("UPDATE statements SET status = 'needs_review' WHERE id = 's1'").run();
    expect((await list('?kontrola=missing')).ids).toEqual([]);
    expect((await list('?kontrola=waiting')).ids).toEqual(['x1', 'x3']);
  });
});
