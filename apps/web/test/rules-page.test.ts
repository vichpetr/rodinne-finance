import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { RULE_DIRECTION_MISMATCH } from '../src/category-direction';
import { flashOf, toastFrom } from './helpers/flash';

const BASE = 'https://finance.example';

async function session(user: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), user)
    .run();
  return `__Host-session=${token}`;
}

const get = async (path: string, user = 'owner') =>
  app.request(`${BASE}${path}`, { headers: { cookie: await session(user) } }, env);

const post = async (path: string, form: Record<string, string>, user = 'owner', origin = BASE) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await session(user), origin },
      body: new URLSearchParams(form),
    },
    env,
  );

const rule = (id: string) =>
  env.DB.prepare('SELECT * FROM rules WHERE id = ?1')
    .bind(id)
    .first<{ name: string; conditions: string; actions: string; enabled: number }>();
const ruleCount = async (tenant: string) =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM rules WHERE tenant_id = ?1')
    .bind(tenant)
    .first<{ n: number }>())!.n;
const auditFor = (changeSetId: string) =>
  env.DB.prepare('SELECT entity, entity_id, action, source FROM audit_log WHERE change_set_id = ?1')
    .bind(changeSetId)
    .all<{ entity: string; entity_id: string; action: string; source: string }>();

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'rule_suggestions',
    'transactions',
    'rules',
    'change_sets',
    'categories',
    'accounts',
    'memberships',
    'sessions',
    'users',
    'tenants',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina Alfa'), ('t2', 'Rodina Beta')",
    ),
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('txguest', 'tg@example.com'), ('docguest', 'dg@example.com'), ('owner2', 'o2@example.com')`,
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES
        ('t1', 'owner', 'owner', NULL), ('t1', 'member', 'member', NULL),
        ('t1', 'txguest', 'guest', '["transactions"]'), ('t1', 'docguest', 'guest', '["documents"]'),
        ('t2', 'owner2', 'owner', NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name) VALUES ('a1', 't1', 'Běžný Alfa'), ('b1', 't2', 'Účet Beta')",
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind, direction) VALUES
        ('food', 't1', 'Potraviny', 'expense', 'expense'),
        ('salary', 't1', 'Výplata', 'income', 'income'),
        ('bfood', 't2', 'Jídlo Beta', 'expense', 'both')`,
    ),
    env.DB.prepare(
      `INSERT INTO rules (id, tenant_id, name, priority, conditions, actions, learned) VALUES
        ('r1', 't1', 'Obchod', 10, '{"counterparty":"obchod alfa"}', '{"categoryId":"food","type":"expense"}', 0),
        ('rl', 't1', 'Naučené pravidlo', -5, '{"counterpartyAccount":"000000-1234567890/0100","direction":"out"}', '{"categoryId":"food"}', 1),
        ('rp', 't1', 'Vzor', 20, '{"pattern":"^kava","direction":"out"}', '{"categoryId":"food"}', 0),
        ('rb', 't2', 'Cizí', 10, '{"counterparty":"cizi beta"}', '{"categoryId":"bfood"}', 0)`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name, category_id, rule_id, classified_by) VALUES
        ('x1', 't1', 'a1', 'x1', '2026-01-01', -100, 'Obchod Alfa', 'food', 'r1', 'rule'),
        ('x2', 't1', 'a1', 'x2', '2026-01-02', -200, 'Obchod Alfa', 'food', 'r1', 'rule'),
        ('x3', 't1', 'a1', 'x3', '2026-01-03', -300, 'Obchod Alfa', 'food', NULL, 'user')`,
    ),
    env.DB.prepare(
      `INSERT INTO rule_suggestions (id, tenant_id, conditions, actions, confirmations, evidence) VALUES
        ('s1', 't1', '{"counterpartyExact":"kavarna test"}', '{"categoryId":"food"}', 1, '["x3"]')`,
    ),
  ]);
});

describe('stránka Pravidla – čtení', () => {
  it('vlastník vidí aktivní pravidla své rodiny podle priority s původem a počtem použití', async () => {
    const res = await get('/t/t1/pravidla');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Protistrana obsahuje „obchod alfa“');
    expect(html).toContain('Protiúčet je 000000-1234567890/0100 a směr výdaj');
    expect(html).toContain('Odpovídá vzoru /^kava/');
    expect(html).not.toContain('cizi beta');
    expect(html.indexOf('000000-1234567890')).toBeLessThan(html.indexOf('obchod alfa'));
    expect(html).toContain('Naučené');
    expect(html).toContain('Ruční');
    expect(html).toMatch(/<td class="num">2×<\/td>/);
    expect(html).toContain('1 návrh pravidla z vašich oprav čeká ve Ke schválení');
    expect(html).toContain('href="/t/t1/ke-schvaleni?typ=pravidla"');
    expect(html).toContain('href="/t/t1/pravidla/nove"');
    expect(html).toContain('href="/t/t1/pravidla/r1/upravit"');
    expect(html).not.toContain('href="/t/t1/pravidla/rl/upravit"');
    expect(html).toContain('action="/t/t1/pravidla/rl/smazat"');
    expect(html).toMatch(/class="nav-item active" href="\/t\/t1\/pravidla" aria-current="page"/);
  });

  it('hledání filtruje na serveru a bez návrhů pruh chybí', async () => {
    await env.DB.prepare("UPDATE rule_suggestions SET status = 'rejected'").run();
    const html = await (await get('/t/t1/pravidla?hledat=OBCHOD')).text();
    expect(html).toContain('obchod alfa');
    expect(html).not.toContain('^kava');
    expect(html).not.toContain('pending-bar');
    const none = await (await get('/t/t1/pravidla?hledat=nic-takoveho')).text();
    expect(none).toContain('Hledání nic nenašlo.');
  });

  it('člen a host s pohyby čtou bez akcí, host bez pohybů dostane 403 a položku v menu nevidí', async () => {
    for (const user of ['member', 'txguest']) {
      const res = await get('/t/t1/pravidla', user);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('obchod alfa');
      expect(html).toContain('pending-bar');
      expect(html).not.toContain('/pravidla/nove');
      expect(html).not.toContain('/smazat');
      expect(html).not.toContain('/upravit');
    }
    expect((await get('/t/t1/pravidla', 'docguest')).status).toBe(403);
    const docs = await (await get('/t/t1/doklady', 'docguest')).text();
    expect(docs).not.toContain('/t/t1/pravidla');
  });

  it('jen vlastník smí otevřít formulář a zapisovat', async () => {
    for (const user of ['member', 'txguest', 'docguest']) {
      expect((await get('/t/t1/pravidla/nove', user)).status).toBe(403);
      expect((await get('/t/t1/pravidla/r1/upravit', user)).status).toBe(403);
      expect(
        (await post('/t/t1/pravidla', { counterparty: 'x', categoryId: 'food' }, user)).status,
      ).toBe(403);
      expect((await post('/t/t1/pravidla/r1', { name: 'X', priority: '10' }, user)).status).toBe(
        403,
      );
      expect((await post('/t/t1/pravidla/r1/smazat', { potvrzeno: '1' }, user)).status).toBe(403);
    }
    expect(await ruleCount('t1')).toBe(3);
    expect((await rule('r1'))!.name).toBe('Obchod');
  });
});

describe('stránka Pravidla – zápisy přes sadu změn', () => {
  it('nové pravidlo vznikne auditovanou sadou z UI a undo ho vrátí', async () => {
    const res = await post('/t/t1/pravidla', {
      name: '',
      priority: '50',
      direction: 'out',
      counterparty: 'Kavárna Test',
      amountMin: '-1 500,50',
      categoryId: 'food',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/pravidla');
    const flash = flashOf(res)!;
    expect(flash.k).toBe('rule_created');
    const set = await env.DB.prepare('SELECT source, status, review FROM change_sets WHERE id = ?1')
      .bind(flash.id)
      .first<{ source: string; status: string; review: string }>();
    expect(set).toMatchObject({ source: 'ui', status: 'applied' });
    expect(JSON.parse(set!.review).policy).toBe('mcp_classification_v1');
    const audit = (await auditFor(flash.id!)).results;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ entity: 'rules', action: 'insert', source: 'ui' });
    const created = (await rule(audit[0]!.entity_id))!;
    expect(created.name).toBe('Ruční pravidlo');
    expect(JSON.parse(created.conditions)).toEqual({
      counterparty: 'Kavárna Test',
      amountMin: -150050,
      direction: 'out',
    });
    expect(JSON.parse(created.actions)).toEqual({ categoryId: 'food', type: 'expense' });

    const page = await app.request(
      `${BASE}/t/t1/pravidla`,
      {
        headers: {
          cookie: `${await session('owner')}; ${res.headers.getSetCookie()[0]!.split(';')[0]}`,
        },
      },
      env,
    );
    const html = await page.text();
    expect(html).toContain('Pravidlo je uložené.');
    expect(html).toContain(`action="/t/t1/zmeny/${flash.id}/vratit"`);
    expect(html).toContain('name="zpet" value="pravidla"');

    const undo = await post(`/t/t1/zmeny/${flash.id}/vratit`, { zpet: 'pravidla' });
    expect(undo.status).toBe(303);
    expect(undo.headers.get('location')).toBe('/t/t1/pravidla');
    expect(await rule(audit[0]!.entity_id)).toBeNull();
  });

  it('úprava zachová neuvedené podmínky (stávající vzor) a undo vrátí původní stav', async () => {
    const before = (await rule('rp'))!;
    const res = await post('/t/t1/pravidla/rp', {
      name: 'Kavárny',
      priority: '20',
      direction: 'out',
      keyword: 'kava',
      categoryId: 'food',
      type: '',
    });
    expect(res.status).toBe(303);
    const flash = flashOf(res)!;
    expect(flash.k).toBe('rule_updated');
    const after = (await rule('rp'))!;
    expect(after.name).toBe('Kavárny');
    expect(JSON.parse(after.conditions)).toEqual({
      pattern: '^kava',
      direction: 'out',
      keyword: 'kava',
    });
    expect((await auditFor(flash.id!)).results).toMatchObject([
      { entity: 'rules', entity_id: 'rp', action: 'update', source: 'ui' },
    ]);
    expect((await post(`/t/t1/zmeny/${flash.id}/vratit`, { zpet: 'pravidla' })).status).toBe(303);
    expect(await rule('rp')).toMatchObject({
      name: before.name,
      conditions: before.conditions,
      actions: before.actions,
    });
  });

  it('stávající vzor lze odebrat, beze změny se nic neuloží', async () => {
    const same = await post('/t/t1/pravidla/rp', {
      name: 'Vzor',
      priority: '20',
      direction: 'out',
      categoryId: 'food',
    });
    expect(flashOf(same)!.k).toBe('rule_unchanged');
    const removed = await post('/t/t1/pravidla/rp', {
      name: 'Vzor',
      priority: '20',
      direction: 'out',
      keyword: 'kava',
      categoryId: 'food',
      odebrat_vzor: '1',
    });
    expect(flashOf(removed)!.k).toBe('rule_updated');
    expect(JSON.parse((await rule('rp'))!.conditions)).toEqual({
      direction: 'out',
      keyword: 'kava',
    });
  });

  it('smazání bez potvrzení nic neudělá, s potvrzením smaže a undo vrátí', async () => {
    const no = await post('/t/t1/pravidla/rp/smazat', {});
    expect(flashOf(no)!.k).toBe('confirm_required');
    expect(await rule('rp')).not.toBeNull();
    const res = await post('/t/t1/pravidla/rp/smazat', { potvrzeno: '1' });
    const flash = flashOf(res)!;
    expect(flash.k).toBe('rule_deleted');
    expect(await rule('rp')).toBeNull();
    expect((await get(`/t/t1/zmeny/${flash.id}`)).status).toBe(200);
    expect((await auditFor(flash.id!)).results).toMatchObject([
      { entity: 'rules', entity_id: 'rp', action: 'delete', source: 'ui' },
    ]);
    expect((await post(`/t/t1/zmeny/${flash.id}/vratit`, { zpet: 'pravidla' })).status).toBe(303);
    expect(await rule('rp')).toMatchObject({ name: 'Vzor', enabled: 1 });
  });

  it('pravidlo s odkazy z pohybů se při smazání jen vypne a zmizí ze seznamu', async () => {
    const res = await post('/t/t1/pravidla/r1/smazat', { potvrzeno: '1' });
    const flash = flashOf(res)!;
    expect(flash.k).toBe('rule_disabled');
    expect((await rule('r1'))!.enabled).toBe(0);
    expect(
      await env.DB.prepare("SELECT rule_id FROM transactions WHERE id = 'x1'").first('rule_id'),
    ).toBe('r1');
    expect(await (await get('/t/t1/pravidla')).text()).not.toContain('obchod alfa');
    await post(`/t/t1/zmeny/${flash.id}/vratit`, { zpet: 'pravidla' });
    expect((await rule('r1'))!.enabled).toBe(1);
  });

  it('uzavřený účet zůstane ve formuláři vybraný a uložení podmínku tiše neodebere', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO accounts (id, tenant_id, name, closed_at) VALUES ('a0', 't1', 'Starý Alfa', '2025-12-31')",
      ),
      env.DB.prepare(
        `INSERT INTO rules (id, tenant_id, name, priority, conditions, actions, learned) VALUES
          ('ro', 't1', 'Starý účet', 30, '{"accountId":"a0","counterparty":"stary"}', '{"categoryId":"food","type":"expense"}', 0)`,
      ),
    ]);
    const html = await (await get('/t/t1/pravidla/ro/upravit')).text();
    expect(html).toContain('<option value="a0" selected>Starý Alfa (uzavřený)</option>');
    const fresh = await (await get('/t/t1/pravidla/nove')).text();
    expect(fresh).not.toContain('value="a0"');
    const res = await post('/t/t1/pravidla/ro', {
      name: 'Jiný název',
      priority: '30',
      accountId: 'a0',
      counterparty: 'stary',
      categoryId: 'food',
      type: 'expense',
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Vybraný účet je uzavřený');
    const saved = (await rule('ro'))!;
    expect(saved.name).toBe('Starý účet');
    expect(JSON.parse(saved.conditions)).toEqual({ accountId: 'a0', counterparty: 'stary' });
    expect(JSON.parse(saved.actions)).toEqual({ categoryId: 'food', type: 'expense' });
  });

  it('volba „podle kategorie“ u stejné kategorie nahradí výslovný typ výchozím', async () => {
    await env.DB.prepare(
      `INSERT INTO rules (id, tenant_id, name, priority, conditions, actions, learned) VALUES
        ('rx', 't1', 'Mimořádné', 40, '{"counterparty":"opravna"}', '{"categoryId":"food","type":"extraordinary"}', 0)`,
    ).run();
    const res = await post('/t/t1/pravidla/rx', {
      name: 'Mimořádné',
      priority: '40',
      counterparty: 'opravna',
      categoryId: 'food',
      type: '',
    });
    expect(res.status).toBe(303);
    expect(JSON.parse((await rule('rx'))!.actions)).toEqual({
      categoryId: 'food',
      type: 'expense',
    });
  });

  it('naučené pravidlo nejde upravit', async () => {
    expect((await get('/t/t1/pravidla/rl/upravit')).status).toBe(409);
    const res = await post('/t/t1/pravidla/rl', { name: 'X', priority: '1', direction: 'in' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Naučené pravidlo nejde upravit');
    expect((await rule('rl'))!.name).toBe('Naučené pravidlo');
  });
});

describe('stránka Pravidla – použít pravidla znovu', () => {
  it('přeřadí nezařazené a pravidlem zařazené pohyby, ruční a spárované nechá, undo vrátí', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO categories (id, tenant_id, name, kind, direction) VALUES ('shop', 't1', 'Nákupy', 'expense', 'both')",
      ),
      env.DB.prepare(
        `INSERT INTO rules (id, tenant_id, name, priority, conditions, actions, learned) VALUES
          ('r0', 't1', 'Velký nákup', 1, '{"keyword":"obchod alfa","amountMax":-150}', '{"categoryId":"shop","type":"expense"}', 0)`,
      ),
      env.DB.prepare(
        `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name, category_id, rule_id, classified_by, pair_id) VALUES
          ('x4', 't1', 'a1', 'x4', '2026-01-04', -50, 'Obchod Alfa', NULL, NULL, NULL, NULL),
          ('x5', 't1', 'a1', 'x5', '2026-01-05', -500, 'Obchod Alfa', 'food', 'r1', 'rule', 'x1')`,
      ),
      env.DB.prepare("UPDATE transactions SET type = 'expense' WHERE id = 'x1'"),
    ]);
    expect((await post('/t/t1/pravidla/pouzit', {}, 'member')).status).toBe(403);

    const res = await post('/t/t1/pravidla/pouzit', {});
    expect(res.status).toBe(303);
    const flash = flashOf(res)!;
    expect(flash).toMatchObject({ k: 'rules_reapplied', n: { zmeneno: 2, sad: 1 } });
    const rows = (
      await env.DB.prepare(
        "SELECT id, category_id, rule_id, classified_by FROM transactions WHERE tenant_id = 't1' ORDER BY id",
      ).all<{ id: string; category_id: string; rule_id: string; classified_by: string }>()
    ).results;
    expect(rows).toEqual([
      { id: 'x1', category_id: 'food', rule_id: 'r1', classified_by: 'rule' },
      { id: 'x2', category_id: 'shop', rule_id: 'r0', classified_by: 'rule' },
      { id: 'x3', category_id: 'food', rule_id: null, classified_by: 'user' },
      { id: 'x4', category_id: 'food', rule_id: 'r1', classified_by: 'rule' },
      { id: 'x5', category_id: 'food', rule_id: 'r1', classified_by: 'rule' },
    ]);
    const audit = (await auditFor(flash.id!)).results;
    expect(audit.map((a) => a.entity_id).sort()).toEqual(['x2', 'x4']);

    const again = flashOf(await post('/t/t1/pravidla/pouzit', {}))!;
    expect(again.n).toMatchObject({ zmeneno: 0, sad: 0 });

    const undo = await post(`/t/t1/pravidla/pouzito/${flash.id}/vratit`, {});
    expect(undo.status).toBe(303);
    expect(flashOf(undo)!.k).toBe('change_reverted');
    expect((await post(`/t/t1/pravidla/pouzito/${flash.id}/vratit`, {}, 'member')).status).toBe(
      403,
    );
    expect((await post('/t/t1/pravidla/pouzito/neznama/vratit', {})).status).toBe(404);
    const x2 = await env.DB.prepare(
      "SELECT category_id, rule_id FROM transactions WHERE id = 'x2'",
    ).first();
    expect(x2).toEqual({ category_id: 'food', rule_id: 'r1' });
    expect(
      await env.DB.prepare(
        "SELECT category_id, classified_by FROM transactions WHERE id = 'x4'",
      ).first(),
    ).toEqual({ category_id: null, classified_by: null });
  });
});

describe('stránka Pravidla – validace', () => {
  const invalid: [string, Record<string, string>, string][] = [
    [
      'nový regex',
      { pattern: '^x', direction: 'out', categoryId: 'food' },
      'Vzor (regulární výraz) nejde',
    ],
    [
      'osoba',
      { counterparty: 'a', categoryId: 'food', personId: 'p1' },
      'Pravidlo nemůže nastavovat osobu',
    ],
    ['kategorie proti směru', { direction: 'out', categoryId: 'salary' }, RULE_DIRECTION_MISMATCH],
    ['bez podmínek', { categoryId: 'food' }, 'aspoň jednu podmínku'],
    ['bez akce', { counterparty: 'a' }, 'Vyberte, kam'],
    ['neplatná částka', { amountMin: 'abc', categoryId: 'food' }, 'Částka od'],
    [
      'obrácený rozsah',
      { amountMin: '10', amountMax: '-10', categoryId: 'food' },
      'Neplatné pravidlo',
    ],
    ['neznámý směr', { direction: 'sideways', categoryId: 'food' }, 'Neznámý směr'],
    ['cizí kategorie', { counterparty: 'a', categoryId: 'bfood' }, 'neplatný, cizí'],
  ];
  for (const [label, form, message] of invalid)
    it(`nové pravidlo odmítne: ${label}`, async () => {
      const res = await post('/t/t1/pravidla', form);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(message.replace(/"/g, '&#34;').slice(0, 40));
      expect(await ruleCount('t1')).toBe(3);
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log').first('n')).toBe(0);
    });

  it('úprava odmítne změněný vzor a kategorii proti směru', async () => {
    const changed = await post('/t/t1/pravidla/rp', {
      name: 'Vzor',
      priority: '20',
      direction: 'out',
      categoryId: 'food',
      pattern: '^jine',
    });
    expect(changed.status).toBe(400);
    const wrong = await post('/t/t1/pravidla/rp', {
      name: 'Vzor',
      priority: '20',
      direction: 'out',
      categoryId: 'salary',
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain(RULE_DIRECTION_MISMATCH.slice(0, 40));
    expect(JSON.parse((await rule('rp'))!.conditions)).toEqual({
      pattern: '^kava',
      direction: 'out',
    });
    expect(JSON.parse((await rule('rp'))!.actions)).toEqual({ categoryId: 'food' });
  });
});

describe('stránka Pravidla – izolace a CSRF', () => {
  it('pravidla jiné rodiny nejde přes id zobrazit, upravit ani smazat', async () => {
    expect((await get('/t/t1/pravidla/rb/upravit')).status).toBe(404);
    expect(
      (await post('/t/t1/pravidla/rb', { name: 'X', priority: '1', counterparty: 'y' })).status,
    ).toBe(404);
    expect((await post('/t/t1/pravidla/rb/smazat', { potvrzeno: '1' })).status).toBe(404);
    expect((await get('/t/t2/pravidla')).status).toBe(404);
    expect(await rule('rb')).toMatchObject({ name: 'Cizí', enabled: 1 });
    const other = await (await get('/t/t2/pravidla', 'owner2')).text();
    expect(other).toContain('cizi beta');
    expect(other).not.toContain('obchod alfa');
  });

  it('formulář z cizího původu se odmítne', async () => {
    const res = await post(
      '/t/t1/pravidla',
      { counterparty: 'a', categoryId: 'food' },
      'owner',
      'https://evil.example',
    );
    expect(res.status).toBe(403);
    const del = await post(
      '/t/t1/pravidla/rp/smazat',
      { potvrzeno: '1' },
      'owner',
      'https://evil.example',
    );
    expect(del.status).toBe(403);
    expect(await ruleCount('t1')).toBe(3);
    expect(toastFrom(res)).toBeNull();
  });
});
