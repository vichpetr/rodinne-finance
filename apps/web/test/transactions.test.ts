import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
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

  it('filtruje podle účtu, kategorie, směru, období a textu', async () => {
    expect((await list('?ucet=a2')).ids).toEqual(['x3']);
    expect((await list('?kategorie=bez')).ids).toEqual(['x1', 'x3']);
    expect((await list('?kategorie=salary')).ids).toEqual(['x2']);
    expect((await list('?smer=vydaj')).ids).toEqual(['x1', 'x3']);
    expect((await list('?od=2026-11-01&do=2026-11-05')).ids).toEqual(['x1']);
    expect((await list('?hledat=obchod')).ids).toEqual(['x1']);
    expect((await list('?hledat=100%25')).ids).toEqual(['x3']);
  });

  it('osoba pohybu je vlastník účtu, jde přenastavit a filtrovat', async () => {
    expect((await list('?osoba=p1')).ids).toEqual(['x2', 'x1']);
    expect((await list('?osoba=bez')).ids).toEqual(['x3']);
    const post = async (person: string) =>
      app.request(
        `${BASE}/t/t1/pohyby/x1/kategorie`,
        {
          method: 'POST',
          headers: { cookie: await cookie('owner'), origin: BASE },
          body: new URLSearchParams({ category_id: '', person_id: person }),
        },
        env,
      );
    expect((await post('p2')).status).toBe(303);
    expect((await list('?osoba=p2')).ids).toEqual(['x1']);
    expect((await list('?osoba=p1')).ids).toEqual(['x2']);
    const audit = await env.DB.prepare(
      "SELECT after FROM audit_log WHERE entity = 'transactions'",
    ).first<{ after: string }>();
    expect(JSON.parse(audit!.after)).toEqual({ person_id: 'p2' });
    expect((await post('q1')).status).toBe(400);
    await post('');
    expect((await list('?osoba=p1')).ids).toEqual(['x2', 'x1']);
  });

  it('vlastník změní kategorii přes sadu změn, ostatní údaje zůstanou', async () => {
    const res = await setCategory('x1', 'shop');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/pohyby?kategorie=bez&ulozeno=#x1');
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
    expect((await setCategory('x1', 'foreign')).status).toBe(400);
    expect((await setCategory('y1', 'food')).status).toBe(404);
    expect((await setCategory('x1', 'food', 'member')).status).toBe(403);
    const { html } = await list('', 'member');
    expect(html).not.toContain('/kategorie"');
    expect(await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first()).toEqual({ n: 0 });
  });
});
