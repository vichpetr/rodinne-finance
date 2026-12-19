import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'cash_entries',
    'transactions',
    'categories',
    'accounts',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('guest', 'g@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES
        ('t1', 'owner', 'owner', NULL), ('t1', 'guest', 'guest', '["documents"]')`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number) VALUES
        ('a1', 't1', 'Běžný Zelenina', '0000', '000000-1234567890'),
        ('a2', 't2', 'Cizí Zelenina', '0000', '000000-1234567891')`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, counterparty_name) VALUES
        ('x1', 't1', 'a1', 'x1', '2026-03-02', -12345, 'CZK', 'Obchod Zelenina'),
        ('x2', 't1', 'a1', 'x2', '2026-03-03', -500, 'CZK', 'Pekárna'),
        ('x3', 't2', 'a2', 'x3', '2026-03-04', -700, 'CZK', 'Cizí zelenina')`,
    ),
    env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, note) VALUES ('h1', 't1', '2026-03-05', -9900, 'CZK', 'Trh zelenina')",
    ),
    env.DB.prepare(
      "INSERT INTO categories (id, tenant_id, name, kind, direction) VALUES ('c1', 't1', 'Zelenina a ovoce', 'expense', 'expense')",
    ),
  ]);
});

async function get(path: string, user = 'owner') {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), user)
    .run();
  return app.request(`${BASE}${path}`, { headers: { cookie: `__Host-session=${token}` } }, env);
}

describe('globální hledání (RFIN-88)', () => {
  it('horní lišta má hledání s klávesovou zkratkou', async () => {
    const html = await (await get('/t/t1/pohyby')).text();
    expect(html).toContain(
      '<form class="topbar-search" role="search" method="get" action="/t/t1/hledat">',
    );
    expect(html).toContain('aria-keyshortcuts="Control+K Meta+K"');
  });

  it('najde pohyby, hotovost, účty, kategorie a stránky jen vlastní rodiny', async () => {
    const res = await get('/t/t1/hledat?q=zelen');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Hledání: zelen');
    expect(html).toContain('href="/t/t1/pohyby?id=x1&#38;detail=x1#detail"');
    expect(html).toContain('Obchod Zelenina');
    expect(html).toContain('href="/t/t1/pohyby?id=h1&#38;detail=h1#detail"');
    expect(html).toContain('href="/t/t1/ucty/a1"');
    expect(html).toContain('href="/t/t1/pohyby?kategorie=c1&#38;podkategorie=1"');
    expect(html).not.toContain('Pekárna');
    expect(html).not.toContain('Cizí');
    expect(html).toContain('name="q" value="zelen"');

    const pages = await (await get('/t/t1/hledat?q=vypis')).text();
    expect(pages).toContain('href="/t/t1/vypisy"');
  });

  it('host bez pohybů vidí jen to, co smí', async () => {
    const html = await (await get('/t/t1/hledat?q=zelen', 'guest')).text();
    expect(html).not.toContain('Obchod Zelenina');
    expect(html).not.toContain('/ucty/');
    expect(html).toContain('nic nenašli');
    const pages = await (await get('/t/t1/hledat?q=dokl', 'guest')).text();
    expect(pages).toContain('href="/t/t1/doklady"');
    expect(pages).not.toContain('href="/t/t1/pohyby"');
  });

  it('bez dotazu poradí a příliš dlouhý dotaz odmítne srozumitelně', async () => {
    expect(await (await get('/t/t1/hledat')).text()).toContain('Ctrl+K');
    const long = await (await get(`/t/t1/hledat?q=${'a'.repeat(101)}`)).text();
    expect(long).toContain('může mít nejvýš 100 znaků');
  });
});
