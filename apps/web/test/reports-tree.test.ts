import { archiveLegacyCategory } from './helpers/legacy-categories';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { formatAmount } from '../src/transactions';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'cash_entries',
    'transactions',
    'categories',
    'accounts',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES ('owner', 'o@example.com')"),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner')",
    ),
    env.DB.prepare("INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jana Testová')"),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, owner_person_id) VALUES
        ('a1', 't1', 'Běžný', 'p1'), ('b1', 't2', 'Cizí účet', NULL)`,
    ),
  ]);
});

async function cookie() {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token))
    .run();
  return `__Host-session=${token}`;
}

async function get(path: string) {
  const res = await app.request(`${BASE}${path}`, { headers: { cookie: await cookie() } }, env);
  expect(res.status, path).toBe(200);
  return (await res.text()).replace(/\u00a0/g, ' ');
}

const categories = (rows: [string, string | null, string, string?][], tenant = 't1') =>
  env.DB.batch(
    rows.map(([id, parent, name, kind]) =>
      env.DB.prepare(
        'INSERT INTO categories (id, tenant_id, parent_id, name, kind) VALUES (?1, ?2, ?3, ?4, ?5)',
      ).bind(id, tenant, parent, name, kind ?? 'expense'),
    ),
  );

async function tx(
  id: string,
  date: string,
  amount: number,
  category: string | null,
  options: { tenant?: string; currency?: string; type?: string } = {},
) {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, type, category_id)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8)`,
  )
    .bind(
      id,
      options.tenant ?? 't1',
      options.tenant === 't2' ? 'b1' : 'a1',
      date,
      amount,
      options.currency ?? 'CZK',
      options.type ?? 'expense',
      category,
    )
    .run();
}

/** Buňky řádku stromu podle přesného textu odkazu. */
function row(html: string, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(
    new RegExp(
      `<div class="rt-row (d\\d)"><span class="rt-label"><span class="cat-(chevron|spacer)"[^>]*></span><a class="report-name" href="([^"]+)">${escaped}</a>(<span class="muted"> \\(archivovaná\\)</span>)?</span><span class="num">([^<]*)</span><span class="num">([^<]*)</span><span class="num">([^<]*)</span><span class="num">([^<]*)</span><span class="num">([^<]*)</span>`,
    ),
  );
  expect(match, name).not.toBeNull();
  const [, depth, toggle, href, archived, total, , , previous, count] = match!;
  return {
    depth,
    expandable: toggle === 'chevron',
    href: href!.replaceAll('&#38;', '&'),
    archived: !!archived,
    total,
    previous,
    count: Number(count),
  };
}

const ids = (html: string) =>
  [...html.matchAll(/<tr id="([^"]+)"/g)].map((m) => m[1]).sort((a, b) => a!.localeCompare(b!));

describe('Přehledy podle stromu kategorií (RFIN-61)', () => {
  beforeEach(async () => {
    await categories([
      ['h1', null, 'Bydlení'],
      ['h2', 'h1', 'Energie'],
      ['h3', 'h2', 'Elektřina'],
      ['h4', 'h3', 'Tarif'],
      ['h5', 'h4', 'Poplatky'],
      ['h3x', 'h2', 'Starý nájem'],
      ['food', null, 'Jídlo'],
    ]);
    await categories(
      [
        ['z0', null, 'Cizí kořen'],
        ['z1', 'z0', 'Cizí podkategorie'],
      ],
      't2',
    );
    await tx('d1', '2026-05-02', -100000, 'h1');
    await tx('d2', '2026-05-03', -200000, 'h2');
    await tx('d5', '2026-05-04', -400000, 'h5');
    await tx('dx', '2026-05-05', -800000, 'h3x');
    await tx('de', '2026-05-06', -1000, 'h4', { currency: 'EUR' });
    await tx('f1', '2026-05-07', -5000, 'food');
    await tx('p5', '2025-05-04', -1600000, 'h5');
    await tx('foreign', '2026-05-04', -77700000, 'z1', { tenant: 't2' });
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id) VALUES ('cash1', 't1', '2026-05-08', -30000, 'CZK', 'p1', 'h2')",
    ).run();
    await archiveLegacyCategory(env.DB, 't1', 'h3x');
  });

  it('sečte celou větev do hloubky 5, každý pohyb jednou na úroveň, s archivovanou podkategorií', async () => {
    const html = await get('/t/t1/prehledy?od=2026-05&do=2026-05');
    expect(html).toContain('Výdaje</div><div class="hero">15 350 Kč (známý mezisoučet)<');
    expect(row(html, 'Bydlení')).toMatchObject({
      depth: 'd0',
      expandable: true,
      total: '15 300 Kč (známý mezisoučet)',
      previous: '16 000 Kč',
      count: 6,
    });
    expect(row(html, 'Přímo v kategorii Bydlení')).toMatchObject({
      depth: 'd1',
      total: '1 000 Kč',
      count: 1,
    });
    expect(row(html, 'Energie')).toMatchObject({
      depth: 'd1',
      total: '14 300 Kč (známý mezisoučet)',
      count: 5,
    });
    expect(row(html, 'Přímo v kategorii Energie')).toMatchObject({ total: '2 300 Kč', count: 2 });
    expect(row(html, 'Starý nájem')).toMatchObject({
      depth: 'd2',
      archived: true,
      total: '8 000 Kč',
      previous: '0 Kč',
      count: 1,
    });
    expect(row(html, 'Elektřina')).toMatchObject({
      depth: 'd2',
      total: '4 000 Kč (známý mezisoučet)',
      count: 2,
    });
    expect(row(html, 'Tarif')).toMatchObject({ depth: 'd3', total: '4 000 Kč (známý mezisoučet)' });
    expect(row(html, 'Poplatky')).toMatchObject({
      depth: 'd4',
      expandable: false,
      total: '4 000 Kč',
      previous: '16 000 Kč',
      count: 1,
    });
    expect(row(html, 'Jídlo')).toMatchObject({ depth: 'd0', total: '50 Kč', previous: '0 Kč' });
    expect(html.match(/<details class="rt-node">/g)).toHaveLength(4);
    expect(html).not.toContain('Cizí');
    expect(html).not.toContain('777 000');
  });

  it('drilldown rodiče vede na celou větev a výpis i součty Pohybů sedí s Přehledy', async () => {
    const html = await get('/t/t1/prehledy?od=2026-05&do=2026-05');
    const parent = row(html, 'Bydlení');
    expect(new URL(parent.href, BASE).searchParams.get('podkategorie')).toBe('1');
    const subtree = await get(parent.href);
    expect(ids(subtree)).toEqual(['cash1', 'd1', 'd2', 'd5', 'de', 'dx']);
    expect(subtree).toContain(`výdaje ${formatAmount(-1530000).replace(/\u00a0/g, ' ')}`);
    expect(subtree).toContain('name="podkategorie" value="1" checked');

    const middle = await get(row(html, 'Energie').href);
    expect(ids(middle)).toEqual(['cash1', 'd2', 'd5', 'de', 'dx']);

    const own = row(html, 'Přímo v kategorii Bydlení').href;
    expect(new URL(own, BASE).searchParams.has('podkategorie')).toBe(false);
    expect(ids(await get(own))).toEqual(['d1']);

    const leaf = row(html, 'Poplatky').href;
    expect(new URL(leaf, BASE).searchParams.has('podkategorie')).toBe(false);
    expect(ids(await get(leaf))).toEqual(['d5']);

    expect(ids(await get('/t/t1/pohyby?kategorie=h1'))).toEqual(['d1']);
    const previous = await get('/t/t1/pohyby?kategorie=h4&podkategorie=1');
    expect(ids(previous)).toEqual(['d5', 'de', 'p5']);
  });

  it('neprozradí cizí rodinu ani přes filtr podkategorií', async () => {
    const foreign = await get('/t/t1/pohyby?kategorie=z0&podkategorie=1');
    expect(ids(foreign)).toEqual([]);
    expect(foreign).not.toContain('777 000');
  });
});

describe('poškozený strom kategorií', () => {
  it('cyklus nezacyklí dotazy a pohyb se nezapočte dvakrát', async () => {
    await categories([
      ['c1', null, 'Kruh A'],
      ['c2', 'c1', 'Kruh B'],
    ]);
    await env.DB.prepare("UPDATE categories SET parent_id = 'c2' WHERE id = 'c1'").run();
    await tx('k1', '2026-05-02', -1000, 'c1');
    await tx('k2', '2026-05-03', -2000, 'c2');
    const html = await get('/t/t1/prehledy?od=2026-05&do=2026-05');
    expect(row(html, 'Kruh A')).toMatchObject({ depth: 'd0', total: '10 Kč', count: 1 });
    expect(row(html, 'Kruh B')).toMatchObject({ depth: 'd0', total: '20 Kč', count: 1 });
    expect(html).toContain('Výdaje</div><div class="hero">30 Kč<');
    expect(ids(await get('/t/t1/pohyby?kategorie=c1&podkategorie=1'))).toEqual(['k1', 'k2']);
  });
});
