import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { classifyUnclassified, loadRules } from '../src/rules';
import { pairInternalTransfers, transferCategories } from '../src/pairing';
import { getApprovedPreview, proposeApproved } from '../src/mcp/approved-changes';
import { catalogReferences } from '../src/catalog/read';
import { catalogSchema } from '../src/catalog/domain';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { TenantScope } from '../src/tenancy';
import { proposeCatalog, normalizeCategoryName, type CatalogInput } from '../src/catalog/domain';
import { proposeCatalogUndo } from '../src/catalog/undo';
import { applyProposed, rejectProposed, revertChangeSet, applyChanges } from '../src/changes';
import { learningIdentity } from '../src/rule-learning';
import { runBackup } from '../src/backup';
import { categoryOptions } from '../src/transactions';
let tenant: string, user: string, scope: TenantScope;
const id = (s: string) => tenant + '-' + s;
const sql = (s: string, ...v: unknown[]) =>
  env.DB.prepare(s)
    .bind(...v)
    .run();
const n = async (table: string, clause = '') =>
  scope
    .prepare(`SELECT count(*) AS n FROM ${table} WHERE tenant_id=?1 ${clause}`)
    .first<number>('n');
async function tx(key: string, category: string | null = id('a'), amount = -100, currency = 'CZK') {
  await sql(
    "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,type,category_id,classified_by,counterparty_name,vs) VALUES(?1,?2,?3,?1,'2026-03-01',?4,?5,'expense',?6,'user','Syntetický obchod','00012')",
    id(key),
    tenant,
    id('account'),
    amount,
    currency,
    category,
  );
}
function plan(): CatalogInput {
  return {
    reason: 'Syntetické zjednodušení',
    categories: [{ id: id('b'), name: 'Běžné výdaje', kind: 'expense', sort: 0 }],
    mapping: [
      { sourceId: id('a'), targetId: id('b') },
      { sourceId: id('b'), targetId: id('b') },
    ],
  };
}
beforeEach(async () => {
  tenant = crypto.randomUUID();
  user = crypto.randomUUID();
  await sql('INSERT INTO users(id,email) VALUES(?1,?2)', user, user + '@example.com');
  await sql("INSERT INTO tenants(id,name) VALUES(?1,'Syntetická rodina')", tenant);
  await sql("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?1,?2,'owner')", tenant, user);
  scope = new TenantScope(env.DB, {
    tenantId: tenant,
    tenantName: 'Test',
    role: 'owner',
    modules: null,
  });
  await sql(
    "INSERT INTO accounts(id,tenant_id,name,number,bank_code) VALUES(?1,?2,'Syntetický účet','000000-1111111111','0000')",
    id('account'),
    tenant,
  );
  await sql(
    "INSERT INTO categories(id,tenant_id,name,kind) VALUES(?1,?3,'Původní A','expense'),(?2,?3,'Původní B','expense')",
    id('a'),
    id('b'),
    tenant,
  );
});
describe('category catalog safe normalization', () => {
  it('preserves pre-migration archived history in UI and skips archived rules during later classification', async () => {
    // Recreate the pre-expand schema before seeding legacy archived assignments.
    const triggers = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'catalog_*'",
    ).all<{ name: string }>();
    for (const t of triggers.results) await sql(`DROP TRIGGER "${t.name}"`);
    for (const table of [
      'category_catalog_restore',
      'category_catalog_execution',
      'category_catalog_rows',
      'category_catalog_seals',
      'category_roles',
      'category_catalog_state',
    ])
      await sql(`DROP TABLE ${table}`);
    await tx('historic');
    await scope
      .prepare('UPDATE categories SET archived=1 WHERE tenant_id=?1 AND id=?2', id('a'))
      .run();
    const conditions = JSON.stringify({ counterpartyExact: 'synteticky obchod' });
    await sql(
      "INSERT INTO rules(id,tenant_id,name,priority,conditions,actions) VALUES(?1,?3,'Staré archivované',1,?4,?5),(?2,?3,'Platné',2,?4,?6)",
      id('arch-rule'),
      id('valid-rule'),
      tenant,
      conditions,
      JSON.stringify({ categoryId: id('a'), type: 'expense' }),
      JSON.stringify({ categoryId: id('b'), type: 'expense' }),
    );
    for (const query of env.TEST_MIGRATIONS.find((m) => m.name === '0020_category_catalog.sql')!
      .queries)
      await sql(query);
    await tx('new', null);
    await scope
      .prepare('UPDATE transactions SET classified_by=NULL WHERE tenant_id=?1 AND id=?2', id('new'))
      .run();
    expect((await loadRules(scope)).map((r) => r.id)).toEqual([id('valid-rule')]);
    await classifyUnclassified(scope, null);
    expect(
      await scope
        .prepare('SELECT category_id FROM transactions WHERE tenant_id=?1 AND id=?2', id('new'))
        .first('category_id'),
    ).toBe(id('b'));
    await sql(
      "INSERT INTO persons(id,tenant_id,name) VALUES(?1,?2,'Syntetická osoba')",
      id('person'),
      tenant,
    );
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      user,
    );
    const cookie = '__Host-session=' + token,
      bindings = { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } };
    const html = await (
      await app.request(
        `https://app.test/t/${tenant}/pohyby?kategorie=${id('a')}`,
        { headers: { cookie } },
        bindings,
      )
    ).text();
    expect(html).toContain('Původní A (archivovaná)');
    const select = /<select[^>]*name="category_id"[^>]*>(.*?)<\/select>/s.exec(html)?.[1];
    expect(select).toContain(`value="${id('a')}" selected`);
    expect(select?.match(new RegExp(`value="${id('b')}"`, 'g'))).toHaveLength(1);
    const update = await app.request(
      `https://app.test/t/${tenant}/pohyby/${id('historic')}/kategorie`,
      {
        method: 'POST',
        headers: {
          cookie,
          origin: 'https://app.test',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ zpet: '' }),
      },
      bindings,
    );
    expect(update.status).toBe(303);
    expect(
      await scope
        .prepare(
          'SELECT category_id FROM transactions WHERE tenant_id=?1 AND id=?2',
          id('historic'),
        )
        .first('category_id'),
    ).toBe(id('a'));
    await expect(tx('bad-new', id('a'))).rejects.toThrow();
    const historic = await scope
      .prepare('SELECT * FROM transactions WHERE tenant_id=?1 AND id=?2', id('historic'))
      .first();
    const catalogHtml = await (
      await app.request(
        `https://app.test/t/${tenant}/kategorie/hromadne`,
        { headers: { cookie } },
        bindings,
      )
    ).text();
    expect(catalogHtml).toContain('Historické archivované kategorie');
    expect(catalogHtml).not.toContain('Směr použitelnosti');
    const rename = await app.request(
      `https://app.test/t/${tenant}/kategorie/navrh`,
      {
        method: 'POST',
        headers: {
          cookie,
          origin: 'https://app.test',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          count: '2',
          reason: 'Jiný aktivní název',
          source_0: id('b'),
          target_0: id('b'),
          name_0: 'Aktivní kratší',
          source_1: id('a'),
          target_1: id('a'),
        }),
      },
      bindings,
    );
    expect(rename.status).toBe(303);
    expect(
      (
        await app.request(
          'https://app.test' + rename.headers.get('location') + '/potvrdit',
          {
            method: 'POST',
            headers: {
              cookie,
              origin: 'https://app.test',
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: '',
          },
          bindings,
        )
      ).status,
    ).toBe(303);
    expect(
      await scope
        .prepare('SELECT * FROM transactions WHERE tenant_id=?1 AND id=?2', id('historic'))
        .first(),
    ).toEqual(historic);
    expect(
      await scope
        .prepare('SELECT archived FROM categories WHERE tenant_id=?1 AND id=?2', id('a'))
        .first('archived'),
    ).toBe(1);
  });
  it('refuses a catalog whose current and new categories would exceed the readable limit', async () => {
    await sql(
      "WITH RECURSIVE s(n) AS(SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<190) INSERT INTO categories(id,tenant_id,name,kind,archived) SELECT ?1||'-old-'||n,?1,'Stará '||n,'expense',1 FROM s",
      tenant,
    );
    const categories = Array.from({ length: 9 }, (_, i) => ({
      id: id('new-' + i),
      name: 'Nová ' + i,
      kind: 'expense',
      sort: i,
    }));
    const mapping = [
      { sourceId: id('a'), targetId: id('new-0') },
      { sourceId: id('b'), targetId: id('new-0') },
      ...Array.from({ length: 190 }, (_, i) => ({
        sourceId: id('old-' + (i + 1)),
        targetId: id('old-' + (i + 1)),
      })),
    ];
    await expect(
      proposeCatalog(scope, user, { reason: 'Příliš mnoho', categories, mapping }),
    ).rejects.toThrow('limit 200');
    expect(await n('change_sets')).toBe(0);
    const p = await proposeCatalog(scope, user, {
      reason: 'Na hraně',
      categories: categories.slice(0, 8),
      mapping,
    });
    await applyProposed(scope, p, user);
    expect(await n('categories')).toBe(200);
    await applyProposed(scope, await proposeCatalogUndo(scope, user, p), user);
  });
  it('keeps a historical child at the root when its new parent already has a same-named child', async () => {
    await sql(
      "INSERT INTO categories(id,tenant_id,parent_id,name,kind,archived) VALUES(?1,?3,?4,'Drobné','expense',1),(?2,?3,?5,'Drobné','expense',1)",
      id('a-child'),
      id('b-child'),
      tenant,
      id('a'),
      id('b'),
    );
    const p = await proposeCatalog(scope, user, {
      ...plan(),
      mapping: [
        ...plan().mapping,
        { sourceId: id('a-child'), targetId: id('a-child') },
        { sourceId: id('b-child'), targetId: id('b-child') },
      ],
    });
    await applyProposed(scope, p, user);
    expect(
      (
        await scope
          .prepare(
            'SELECT id,parent_id FROM categories WHERE tenant_id=?1 AND name=?2 ORDER BY id',
            'Drobné',
          )
          .all()
      ).results,
    ).toEqual([
      { id: id('a-child'), parent_id: null },
      { id: id('b-child'), parent_id: id('b') },
    ]);
    await applyProposed(scope, await proposeCatalogUndo(scope, user, p), user);
    expect(
      await scope
        .prepare('SELECT parent_id FROM categories WHERE tenant_id=?1 AND id=?2', id('a-child'))
        .first('parent_id'),
    ).toBe(id('a'));
  });
  it('builds a multi-level tree with one parent per category and undoes it', async () => {
    await sql(
      "INSERT INTO categories(id,tenant_id,parent_id,name,kind,archived) VALUES(?1,?2,?3,'Energie','expense',1)",
      id('old-energy'),
      tenant,
      id('b'),
    );
    const tree: CatalogInput = {
      reason: 'Syntetický strom',
      categories: [
        { id: id('b'), name: 'Domácnost', kind: 'expense', sort: 0 },
        { id: id('energy'), name: 'Energie', kind: 'expense', sort: 1, parentId: id('b') },
        { id: id('power'), name: 'Elektřina', kind: 'expense', sort: 2, parentId: id('energy') },
        { id: id('car'), name: 'Auto', kind: 'expense', sort: 3, parentId: id('b') },
        { id: id('car-power'), name: 'Elektřina', kind: 'expense', sort: 4, parentId: id('car') },
      ],
      mapping: [...plan().mapping, { sourceId: id('old-energy'), targetId: id('old-energy') }],
    };
    const p = await proposeCatalog(scope, user, tree);
    await applyProposed(scope, p, user);
    const parent = (key: string) =>
      scope
        .prepare('SELECT parent_id FROM categories WHERE tenant_id=?1 AND id=?2', id(key))
        .first('parent_id');
    expect(await parent('energy')).toBe(id('b'));
    expect(await parent('power')).toBe(id('energy'));
    expect(await parent('old-energy')).toBeNull();
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      user,
    );
    const preview = await (
      await app.request(
        `https://app.test/t/${tenant}/kategorie/zmeny/${p}`,
        { headers: { cookie: '__Host-session=' + token } },
        { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } },
      )
    ).text();
    expect(preview).toContain('Domácnost › Auto › Elektřina');
    expect(preview).toContain('Domácnost › Energie › Elektřina');
    const labels = (await categoryOptions(scope)).map((o) => o.label);
    expect(labels).toContain('Domácnost › Energie › Elektřina');
    expect(labels).toContain('Domácnost › Auto › Elektřina');
    await applyProposed(scope, await proposeCatalogUndo(scope, user, p), user);
    expect(await parent('old-energy')).toBe(id('b'));
    expect(await n('categories', 'AND archived=0')).toBe(2);
  });
  it('reverses the inverse of a plan that creates a parent and moves a category under it', async () => {
    const p = await proposeCatalog(scope, user, {
      reason: 'Nový rodič',
      categories: [
        { id: id('home'), name: 'Domácnost', kind: 'expense', sort: 0 },
        { id: id('b'), name: 'Původní B', kind: 'expense', sort: 1, parentId: id('home') },
      ],
      mapping: plan().mapping,
    });
    await applyProposed(scope, p, user);
    const parentOfB = () =>
      scope
        .prepare('SELECT parent_id FROM categories WHERE tenant_id=?1 AND id=?2', id('b'))
        .first('parent_id');
    expect(await parentOfB()).toBe(id('home'));
    const inverse = await proposeCatalogUndo(scope, user, p);
    await applyProposed(scope, inverse, user);
    expect(await parentOfB()).toBeNull();
    expect(await n('categories', `AND id='${id('home')}'`)).toBe(0);
    await applyProposed(scope, await proposeCatalogUndo(scope, user, inverse), user);
    expect(await parentOfB()).toBe(id('home'));
  });
  it('refuses cycles, depth over five, kind mismatch, non-target parents and sibling name clashes', async () => {
    const chain = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: id('l' + i),
        name: 'Úroveň ' + i,
        kind: 'expense',
        sort: i,
        parentId: i ? id('l' + (i - 1)) : null,
      }));
    const base = (categories: CatalogInput['categories']): CatalogInput => ({
      reason: 'Syntetický strom',
      categories: [{ id: id('b'), name: 'Původní B', kind: 'expense', sort: 0 }, ...categories],
      mapping: plan().mapping,
    });
    await expect(proposeCatalog(scope, user, base(chain(6)))).rejects.toThrow('5 úrovní');
    await expect(
      proposeCatalog(
        scope,
        user,
        base([
          { id: id('x'), name: 'X', kind: 'expense', sort: 1, parentId: id('y') },
          { id: id('y'), name: 'Y', kind: 'expense', sort: 2, parentId: id('x') },
        ]),
      ),
    ).rejects.toThrow('cyklus');
    await expect(
      proposeCatalog(
        scope,
        user,
        base([{ id: id('i'), name: 'Příjem', kind: 'income', sort: 1, parentId: id('b') }]),
      ),
    ).rejects.toThrow('stejný účetní druh');
    await expect(
      proposeCatalog(
        scope,
        user,
        base([{ id: id('x'), name: 'X', kind: 'expense', sort: 1, parentId: id('a') }]),
      ),
    ).rejects.toThrow('aktivní cílová');
    await expect(
      proposeCatalog(
        scope,
        user,
        base([
          { id: id('x'), name: 'Stejné', kind: 'expense', sort: 1, parentId: id('b') },
          { id: id('y'), name: 'stejné', kind: 'expense', sort: 2, parentId: id('b') },
        ]),
      ),
    ).rejects.toThrow('duplicitní');
    const p = await proposeCatalog(
      scope,
      user,
      base(
        chain(5)
          .map((c, i) => (i ? c : { ...c, parentId: id('b') }))
          .slice(0, 4),
      ),
    );
    expect(p).toBeTruthy();
    expect(await n('change_sets')).toBe(1);
  });
  it('lets the web form choose a parent and maps a merged parent to its target', async () => {
    await sql(
      "INSERT INTO categories(id,tenant_id,name,kind) VALUES(?1,?2,'Původní C','expense')",
      id('c'),
      tenant,
    );
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      user,
    );
    const headers = { cookie: '__Host-session=' + token, origin: 'https://app.test' },
      bindings = { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } };
    const form = await (
      await app.request(`https://app.test/t/${tenant}/kategorie/hromadne`, { headers }, bindings)
    ).text();
    expect(form).toContain('name="parent_0"');
    const ids = [id('a'), id('b'), id('c')];
    const body = new URLSearchParams({ reason: 'Strom z webu', count: '3' });
    ids.forEach((sourceId, i) => {
      body.set('source_' + i, sourceId);
      body.set('target_' + i, sourceId === id('a') ? id('b') : sourceId);
      body.set('name_' + i, sourceId === id('c') ? 'Dílčí' : 'Hlavní');
      body.set('parent_' + i, sourceId === id('c') ? id('a') : '');
    });
    const res = await app.request(
      `https://app.test/t/${tenant}/kategorie/navrh`,
      { method: 'POST', headers, body },
      bindings,
    );
    expect(res.status).toBe(303);
    const proposed = String(res.headers.get('location')).split('/').at(-1)!;
    await applyProposed(scope, proposed, user);
    expect(
      await scope
        .prepare('SELECT parent_id FROM categories WHERE tenant_id=?1 AND id=?2', id('c'))
        .first('parent_id'),
    ).toBe(id('b'));
  });
  it('shows preview amounts in the fixed hundredths scale for every currency', async () => {
    await tx('yen', id('a'), -12345, 'JPY');
    const p = await proposeCatalog(scope, user, plan());
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      user,
    );
    const html = await (
      await app.request(
        `https://app.test/t/${tenant}/kategorie/zmeny/${p}`,
        { headers: { cookie: '__Host-session=' + token } },
        { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } },
      )
    ).text();
    expect(html).toContain('−123,45 JPY');
    expect(html).not.toContain('12 345 JPY');
  });
  it('normalizes names and refuses collisions, kind changes and missing complete mapping', async () => {
    expect(normalizeCategoryName('  Běžné\u00a0  výdaje ')).toBe('Běžné výdaje');
    const p = plan();
    await expect(
      proposeCatalog(scope, user, {
        ...p,
        categories: [
          ...p.categories,
          { id: id('c'), name: ' BĚŽNÉ   VÝDAJE ', kind: 'expense', sort: 1 },
        ],
      }),
    ).rejects.toThrow();
    await expect(
      proposeCatalog(scope, user, { ...p, categories: [{ ...p.categories[0]!, kind: 'income' }] }),
    ).rejects.toThrow();
    await expect(
      proposeCatalog(scope, user, { ...p, mapping: p.mapping.slice(0, 1) }),
    ).rejects.toThrow();
  });
  it('moves only categories across tx/cash/rules, keeps immutable history and source, then undoes from audit after staging cleanup', async () => {
    await tx('t1');
    await tx('refund', id('a'), 40, 'EUR');
    await sql(
      "INSERT INTO cash_entries(id,tenant_id,occurred_at,amount,currency,category_id,note) VALUES(?1,?2,'2026-03-01',-55,'CZK',?3,'Původní poznámka')",
      id('cash'),
      tenant,
      id('a'),
    );
    const actions = JSON.stringify({
      categoryId: id('a'),
      type: 'extraordinary',
      personId: 'synthetic-person',
    });
    await sql(
      'INSERT INTO rules(id,tenant_id,name,conditions,actions,enabled) VALUES(?1,?2,\'Původní pravidlo\',\'{"keyword":"syntetické"}\',?3,0)',
      id('rule'),
      tenant,
      actions,
    );
    const before = await scope
      .prepare('SELECT * FROM transactions WHERE tenant_id=?1 ORDER BY id')
      .all();
    const p = await proposeCatalog(scope, user, plan(), 'ui');
    expect(await n('category_catalog_rows')).toBe(3);
    await applyProposed(scope, p, user);
    expect(await n('category_catalog_rows')).toBe(0);
    expect(await n('rule_suggestions')).toBe(0);
    const after = await scope
      .prepare('SELECT * FROM transactions WHERE tenant_id=?1 ORDER BY id')
      .all();
    expect(after.results).toEqual(before.results.map((r) => ({ ...r, category_id: id('b') })));
    expect(
      await scope
        .prepare('SELECT actions FROM rules WHERE tenant_id=?1 AND id=?2', id('rule'))
        .first('actions'),
    ).toBe(JSON.stringify({ ...JSON.parse(actions), categoryId: id('b') }));
    const audit = await scope
      .prepare(
        'SELECT source,entity,before,after FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2',
        p,
      )
      .all();
    expect(audit.results.every((r) => r.source === 'ui')).toBe(true);
    expect(audit.results.filter((r) => r.entity === 'transactions')).toHaveLength(2);
    await expect(revertChangeSet(scope, p, user)).rejects.toThrow('inverse');
    const inverse = await proposeCatalogUndo(scope, user, p);
    await applyProposed(scope, inverse, user);
    expect(
      (await scope.prepare('SELECT * FROM transactions WHERE tenant_id=?1 ORDER BY id').all())
        .results,
    ).toEqual(before.results);
    expect(
      await scope
        .prepare('SELECT actions FROM rules WHERE tenant_id=?1 AND id=?2', id('rule'))
        .first('actions'),
    ).toBe(actions);
    expect(await n('category_catalog_execution')).toBe(0);
  });
  it('fences phantoms, current-owner loss, sealed append and rejected cleanup without partial writes', async () => {
    await tx('original');
    let p = await proposeCatalog(scope, user, plan());
    await expect(
      scope
        .prepare(
          "INSERT INTO category_catalog_rows(tenant_id,change_set_id,entity,entity_id,context) VALUES(?1,?2,'transactions','fake','{}')",
          p,
        )
        .run(),
    ).rejects.toThrow('closed');
    await tx('phantom');
    await expect(applyProposed(scope, p, user)).rejects.toThrow();
    expect(await n('audit_log')).toBe(0);
    expect(await n('category_catalog_rows')).toBe(1);
    await rejectProposed(scope, p, user);
    expect(await n('category_catalog_rows')).toBe(0);
    p = await proposeCatalog(scope, user, plan());
    await sql(
      "UPDATE memberships SET role='member' WHERE tenant_id=?1 AND user_id=?2",
      tenant,
      user,
    );
    await expect(applyProposed(scope, p, user)).rejects.toThrow();
    expect(await n('audit_log')).toBe(0);
    expect(await n('category_catalog_execution')).toBe(0);
  });
  it('has a single pending plan and refuses restored missing staging/seal even for rename-only', async () => {
    const p = await proposeCatalog(scope, user, {
      ...plan(),
      categories: [
        { id: id('a'), name: 'A', kind: 'expense', sort: 0 },
        { id: id('b'), name: 'B', kind: 'expense', sort: 1 },
      ],
      mapping: [
        { sourceId: id('a'), targetId: id('a') },
        { sourceId: id('b'), targetId: id('b') },
      ],
    });
    await expect(proposeCatalog(scope, user, plan())).rejects.toThrow();
    // The backup omits ephemeral seals. A restored preview must be recreated.
    await sql('DROP TRIGGER catalog_seal_immutable_delete');
    await scope
      .prepare('DELETE FROM category_catalog_seals WHERE tenant_id=?1 AND change_set_id=?2', p)
      .run();
    await sql(
      "CREATE TRIGGER catalog_seal_immutable_delete BEFORE DELETE ON category_catalog_seals WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN SELECT RAISE(ABORT,'immutable catalog seal'); END",
    );
    await expect(applyProposed(scope, p, user)).rejects.toThrow();
    expect(await n('audit_log')).toBe(0);
    await rejectProposed(scope, p, user);
    const next = await proposeCatalog(scope, user, plan());
    await applyProposed(scope, next, user);
  });
  it('rejects new target dependencies and changed rows while allowing an unrelated later import in fresh undo', async () => {
    await tx('old');
    const p = plan();
    p.categories = [{ id: id('new'), name: 'Nový cíl', kind: 'expense', sort: 0 }];
    p.mapping = p.mapping.map((m) => ({ ...m, targetId: id('new') }));
    const set = await proposeCatalog(scope, user, p);
    await applyProposed(scope, set, user);
    await tx('unrelated', null, 100);
    await scope
      .prepare(
        'UPDATE transactions SET category_id=NULL WHERE tenant_id=?1 AND id=?2',
        id('unrelated'),
      )
      .run();
    const inverse = await proposeCatalogUndo(scope, user, set);
    await tx('new-dependency', id('new'));
    await expect(applyProposed(scope, inverse, user)).rejects.toThrow();
    await rejectProposed(scope, inverse, user);
    await expect(proposeCatalogUndo(scope, user, set)).rejects.toThrow();
    expect(
      await scope
        .prepare('SELECT archived FROM categories WHERE tenant_id=?1 AND id=?2', id('a'))
        .first('archived'),
    ).toBe(1);
  });
  it('rekeys accepted learned suggestions, consolidates pending canonical evidence and learns after merge and undo', async () => {
    const conditions = {
      accountId: id('account'),
      counterpartyExact: 'synteticky obchod',
      direction: 'out',
      vs: '12',
    };
    await tx('x');
    await tx('y', id('b'));
    const a = { categoryId: id('a'), type: 'expense' },
      b = { categoryId: id('b'), type: 'expense' };
    const aid = await learningIdentity(tenant, conditions, a),
      bid = await learningIdentity(tenant, conditions, b);
    for (const [sid, actions, origin] of [
      [aid, a, id('x')],
      [bid, b, id('y')],
    ] as const)
      await sql(
        "INSERT INTO rule_suggestions(id,tenant_id,conditions,actions,origin_transaction_id,confirmations,status,evidence) VALUES(?1,?2,?3,?4,?5,1,'pending',?6)",
        sid,
        tenant,
        JSON.stringify(conditions),
        JSON.stringify(actions),
        origin,
        JSON.stringify([origin]),
      );
    const p = await proposeCatalog(scope, user, plan());
    await applyProposed(scope, p, user);
    const rows = await scope
      .prepare('SELECT id,evidence,confirmations FROM rule_suggestions WHERE tenant_id=?1')
      .all();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.id).toBe(bid);
    expect(JSON.parse(String(rows.results[0]!.evidence)).sort()).toEqual([id('x'), id('y')].sort());
    const inverse = await proposeCatalogUndo(scope, user, p);
    await applyProposed(scope, inverse, user);
    expect(await n('rule_suggestions')).toBe(2);
    await scope.prepare('DELETE FROM rule_suggestions WHERE tenant_id=?1').run();
    await sql(
      "INSERT INTO rules(id,tenant_id,name,conditions,actions,learned) VALUES(?1,?2,'Naučené',?3,?4,1)",
      id('learned-rule'),
      tenant,
      JSON.stringify(conditions),
      JSON.stringify(a),
    );
    await sql(
      "INSERT INTO rule_suggestions(id,tenant_id,conditions,actions,origin_transaction_id,confirmations,status,rule_id,evidence) VALUES(?1,?2,?3,?4,?5,1,'accepted',?6,?7)",
      aid,
      tenant,
      JSON.stringify(conditions),
      JSON.stringify(a),
      id('x'),
      id('learned-rule'),
      JSON.stringify([id('x')]),
    );
    const again = await proposeCatalog(scope, user, plan());
    await applyProposed(scope, again, user);
    expect(
      await scope.prepare('SELECT id FROM rule_suggestions WHERE tenant_id=?1').first('id'),
    ).toBe(bid);
    await tx('next', null);
    await applyChanges(scope, { source: 'ui', userId: user }, [
      {
        action: 'update',
        entity: 'transactions',
        id: id('next'),
        values: { category_id: id('b'), type: 'expense' },
      },
    ]);
    expect(await n('rule_suggestions')).toBe(1);
  });
  it('rejects conflicting decisions and category removal leaving no action', async () => {
    const conditions = JSON.stringify({ keyword: 'synthetic' });
    for (const [key, category, status] of [
      ['a', id('a'), 'accepted'],
      ['b', id('b'), 'rejected'],
    ])
      await sql(
        'INSERT INTO rule_suggestions(id,tenant_id,conditions,actions,status) VALUES(?1,?2,?3,?4,?5)',
        id('s-' + key),
        tenant,
        conditions,
        JSON.stringify({ categoryId: category }),
        status,
      );
    await expect(proposeCatalog(scope, user, plan())).rejects.toThrow('Kolize');
    await scope.prepare('DELETE FROM rule_suggestions WHERE tenant_id=?1').run();
    await sql(
      "INSERT INTO rules(id,tenant_id,name,conditions,actions) VALUES(?1,?2,'Bez jiné akce',?3,?4)",
      id('rule'),
      tenant,
      conditions,
      JSON.stringify({ categoryId: id('a') }),
    );
    await expect(
      proposeCatalog(scope, user, {
        ...plan(),
        mapping: plan().mapping.map((m) => (m.sourceId === id('a') ? { ...m, targetId: null } : m)),
      }),
    ).rejects.toThrow('jediné akce');
  });
  it('does not fetch unrelated suggestion history and does not freeze null transfer fallback', async () => {
    await sql(
      'WITH RECURSIVE s(n) AS(SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<101) INSERT INTO rule_suggestions(id,tenant_id,conditions,actions) SELECT ?1||\'-s-\'||n,?1,\'{"keyword":"synthetic"}\',\'{"personId":"opaque"}\' FROM s',
      tenant,
    );
    const p = await proposeCatalog(scope, user, {
      ...plan(),
      categories: [
        { id: id('a'), name: 'A', kind: 'expense', sort: 0 },
        { id: id('b'), name: 'B', kind: 'expense', sort: 1 },
      ],
      mapping: [
        { sourceId: id('a'), targetId: id('a') },
        { sourceId: id('b'), targetId: id('b') },
      ],
    });
    await applyProposed(scope, p, user);
    expect(await n('category_roles')).toBe(0);
  });
  it('keeps totals beyond JS safe integer exact and rejects unsafe cancelling inputs', async () => {
    await tx('large', id('a'), Number.MAX_SAFE_INTEGER);
    await tx('small', id('b'), 2);
    const p = await proposeCatalog(scope, user, plan());
    const preview = await getApprovedPreview(scope, p);
    expect(preview.catalog!.expected.items[0]!.amountMinorText).toBe('9007199254740993');
    await applyProposed(scope, p, user);
    await sql(
      "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency) VALUES(?1,?2,?3,'unsafe-a','2026-03-02',9007199254740992,'CZK'),(?4,?2,?3,'unsafe-b','2026-03-02',-9007199254740992,'CZK')",
      id('unsafe-a'),
      tenant,
      id('account'),
      id('unsafe-b'),
    );
    await expect(proposeCatalogUndo(scope, user, p)).rejects.toThrow('částky');
  });
  it('keeps old proposal/review/audit bytes and safely refuses stale classification', async () => {
    await tx('unclassified', null);
    const old = await proposeApproved(scope, user, {
      reason: 'Původní návrh',
      operations: [
        {
          kind: 'classify_transaction',
          transactionId: id('unclassified'),
          changes: { categoryId: id('a') },
        },
      ],
    });
    const saved = await scope
      .prepare('SELECT review,operations FROM change_sets WHERE tenant_id=?1 AND id=?2', old)
      .first();
    const merge = await proposeCatalog(scope, user, plan());
    await applyProposed(scope, merge, user);
    expect(
      await scope
        .prepare('SELECT review,operations FROM change_sets WHERE tenant_id=?1 AND id=?2', old)
        .first(),
    ).toEqual(saved);
    await expect(applyProposed(scope, old, user)).rejects.toThrow();
    const cursor = await catalogReferences(scope, merge, { limit: 1 });
    expect(cursor.source).toBe('append_only_audit');
  });
  it('rolls back audit, marker, status and cleanup on a late D1 failure', async () => {
    await tx('old');
    const p = await proposeCatalog(scope, user, plan());
    await sql(
      `CREATE TRIGGER test_catalog_abort BEFORE UPDATE OF archived ON categories WHEN NEW.tenant_id='${tenant}' AND NEW.archived=1 BEGIN SELECT RAISE(ABORT,'synthetic late failure'); END`,
    );
    try {
      await expect(applyProposed(scope, p, user)).rejects.toThrow();
      expect(await n('audit_log')).toBe(0);
      expect(await n('category_catalog_execution')).toBe(0);
      expect(await n('category_catalog_rows')).toBe(1);
      expect(
        await scope
          .prepare('SELECT status FROM change_sets WHERE tenant_id=?1 AND id=?2', p)
          .first('status'),
      ).toBe('proposed');
    } finally {
      await sql('DROP TRIGGER test_catalog_abort');
    }
    await applyProposed(scope, p, user);
  });
  it('permits a fresh inverse after an unrelated import and refuses all six new target dependency kinds', async () => {
    for (const entity of [
      'transactions',
      'cash_entries',
      'rules',
      'rule_suggestions',
      'category_roles',
      'categories',
    ]) {
      const p = plan();
      p.categories = [
        { id: id('new-' + entity), name: 'Nový cíl ' + entity, kind: 'expense', sort: 0 },
      ];
      p.mapping = p.mapping.map((m) => ({ ...m, targetId: id('new-' + entity) }));
      await tx('old-' + entity, id('a'));
      const set = await proposeCatalog(scope, user, p);
      await applyProposed(scope, set, user);
      if (entity === 'transactions') await tx('dep-' + entity, id('new-' + entity));
      if (entity === 'cash_entries')
        await sql(
          "INSERT INTO cash_entries(id,tenant_id,occurred_at,amount,currency,category_id) VALUES(?1,?2,'2026-03-01',-1,'CZK',?3)",
          id('dep-' + entity),
          tenant,
          id('new-' + entity),
        );
      if (entity === 'rules')
        await sql(
          'INSERT INTO rules(id,tenant_id,name,conditions,actions) VALUES(?1,?2,\'Nová závislost\',\'{"keyword":"x"}\',?3)',
          id('dep-' + entity),
          tenant,
          JSON.stringify({ categoryId: id('new-' + entity) }),
        );
      if (entity === 'rule_suggestions')
        await sql(
          'INSERT INTO rule_suggestions(id,tenant_id,conditions,actions) VALUES(?1,?2,\'{"keyword":"x"}\',?3)',
          id('dep-' + entity),
          tenant,
          JSON.stringify({ categoryId: id('new-' + entity) }),
        );
      if (entity === 'category_roles')
        await sql(
          "INSERT INTO category_roles(tenant_id,id,category_id) VALUES(?1,'tracked',?2)",
          tenant,
          id('new-' + entity),
        );
      if (entity === 'categories')
        await sql(
          "INSERT INTO categories(id,tenant_id,name,kind,parent_id) VALUES(?1,?2,'Nová podkategorie','expense',?3)",
          id('dep-' + entity),
          tenant,
          id('new-' + entity),
        );
      await expect(proposeCatalogUndo(scope, user, set)).rejects.toThrow();
      // Each dependency case has its own tenant; the next iteration resets the fixture identity.
      if (entity !== 'categories') {
        tenant = crypto.randomUUID();
        user = crypto.randomUUID();
        await sql('INSERT INTO users(id,email) VALUES(?1,?2)', user, user + '@example.com');
        await sql("INSERT INTO tenants(id,name) VALUES(?1,'Test')", tenant);
        await sql(
          "INSERT INTO memberships(tenant_id,user_id,role) VALUES(?1,?2,'owner')",
          tenant,
          user,
        );
        scope = new TenantScope(env.DB, {
          tenantId: tenant,
          tenantName: 'Test',
          role: 'owner',
          modules: null,
        });
        await sql(
          "INSERT INTO accounts(id,tenant_id,name) VALUES(?1,?2,'Účet')",
          id('account'),
          tenant,
        );
        await sql(
          "INSERT INTO categories(id,tenant_id,name,kind) VALUES(?1,?3,'A','expense'),(?2,?3,'B','expense')",
          id('a'),
          id('b'),
          tenant,
        );
      }
    }
  });
  it('preserves explicit tracked/untracked pairing under arbitrary renames and keeps tenant transfers', async () => {
    await sql(
      "INSERT INTO accounts(id,tenant_id,name,number,bank_code,tracked) VALUES(?1,?3,'Sledovaný','000000-2222222222','0000',1),(?2,?3,'Nesledovaný','000000-3333333333','0000',0)",
      id('a2'),
      id('a3'),
      tenant,
    );
    await sql(
      "INSERT INTO categories(id,tenant_id,name,kind,sort) VALUES(?1,?3,'Interní převod','transfer',0),(?2,?3,'Nesledovaný účet','transfer',1)",
      id('tracked'),
      id('untracked'),
      tenant,
    );
    const p = plan();
    for (const [key, name] of [
      ['tracked', 'Vlastní pohyby'],
      ['untracked', 'Vedlejší evidence'],
    ]) {
      p.categories.push({ id: id(key!), name: name!, kind: 'transfer', sort: 100 });
      p.mapping.push({ sourceId: id(key!), targetId: id(key!) });
    }
    const merge = await proposeCatalog(scope, user, p);
    await applyProposed(scope, merge, user);
    expect(await transferCategories(scope)).toEqual({
      tracked: id('tracked'),
      untracked: id('untracked'),
    });
    await sql(
      "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,counterparty_account,type) VALUES(?1,?5,?6,'pair-a','2026-03-01',-100,'CZK','000000-2222222222/0000',NULL),(?2,?5,?7,'pair-b','2026-03-01',100,'CZK','000000-1111111111/0000',NULL),(?3,?5,?6,'untracked','2026-03-02',-20,'CZK','000000-3333333333/0000',NULL),(?4,?5,?6,'tenant-transfer','2026-03-03',-30,'CZK','000000-2222222222/0000','tenant_transfer')",
      id('pa'),
      id('pb'),
      id('pu'),
      id('pt'),
      tenant,
      id('account'),
      id('a2'),
    );
    await pairInternalTransfers(scope, null);
    expect(
      await scope
        .prepare('SELECT category_id FROM transactions WHERE tenant_id=?1 AND id=?2', id('pa'))
        .first('category_id'),
    ).toBe(id('tracked'));
    expect(
      await scope
        .prepare('SELECT category_id FROM transactions WHERE tenant_id=?1 AND id=?2', id('pu'))
        .first('category_id'),
    ).toBe(id('untracked'));
    expect(
      await scope
        .prepare('SELECT type FROM transactions WHERE tenant_id=?1 AND id=?2', id('pt'))
        .first('type'),
    ).toBe('tenant_transfer');
  });
  it('shows new targets in the preview, archived categories in the filter and honours restore mode', async () => {
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      user,
    );
    const cookie = '__Host-session=' + token,
      bindings = { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } };
    const page = async (path: string) =>
      (
        await app.request(`https://app.test/t/${tenant}${path}`, { headers: { cookie } }, bindings)
      ).text();
    await scope
      .prepare('UPDATE categories SET archived=1 WHERE tenant_id=?1 AND id=?2', id('a'))
      .run();
    const filter = /<select[^>]*name="kategorie"[^>]*>(.*?)<\/select>/s.exec(
      await page('/pohyby'),
    )?.[1];
    expect(filter).toContain(`value="${id('a')}"`);
    await expect(tx('fresh', id('a'))).rejects.toThrow();
    await sql('INSERT INTO category_catalog_restore(tenant_id) VALUES(?1)', tenant);
    await tx('restored', id('a'));
    await sql('DELETE FROM category_catalog_restore WHERE tenant_id=?1', tenant);
    await expect(tx('after-restore', id('a'))).rejects.toThrow();
    await sql('DELETE FROM transactions WHERE tenant_id=?1 AND id=?2', tenant, id('restored'));
    const proposed = await proposeCatalog(scope, user, {
      reason: 'Nový cíl bez pohybů',
      categories: [
        { id: id('b'), name: 'Původní B', kind: 'expense', sort: 0 },
        { id: id('unused'), name: 'Zcela nová kategorie', kind: 'expense', sort: 1 },
      ],
      mapping: [
        { sourceId: id('a'), targetId: id('a') },
        { sourceId: id('b'), targetId: id('b') },
      ],
    });
    const preview = await page(`/kategorie/zmeny/${proposed}`);
    expect(preview).toContain('Zcela nová kategorie');
    expect(preview).toContain('Nová');
    const generic = await page(`/zmeny/${proposed}`);
    expect(generic).not.toContain('Výslovně potvrdit');
    expect(generic).toContain(`/kategorie/zmeny/${proposed}`);
    const post = await app.request(
      `https://app.test/t/${tenant}/zmeny/${proposed}/potvrdit`,
      { method: 'POST', headers: { cookie, origin: 'https://app.test' } },
      bindings,
    );
    expect(post.status).toBe(303);
    expect(post.headers.get('location')).toBe(`/t/${tenant}/kategorie/zmeny/${proposed}`);
    expect(
      await scope
        .prepare('SELECT status FROM change_sets WHERE tenant_id=?1 AND id=?2', proposed)
        .first('status'),
    ).toBe('proposed');
  });
  it('renders an archived child of a remapped parent from its full snapshot', async () => {
    await sql(
      "INSERT INTO categories(id,tenant_id,name,kind,parent_id,archived) VALUES(?1,?2,'Archivní podkategorie','expense',?3,1)",
      id('child'),
      tenant,
      id('a'),
    );
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      user,
    );
    const p = await proposeCatalog(scope, user, {
      ...plan(),
      mapping: [...plan().mapping, { sourceId: id('child'), targetId: id('child') }],
    });
    const preview = await (
      await app.request(
        `https://app.test/t/${tenant}/kategorie/zmeny/${p}`,
        { headers: { cookie: '__Host-session=' + token } },
        { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } },
      )
    ).text();
    expect(preview).not.toContain('undefined');
  });
  it('pages frozen references with a numeric cursor that survives masking', async () => {
    for (const key of ['4111111111111111', '000000-1234567890', 'plain']) await tx(key);
    const p = await proposeCatalog(scope, user, plan());
    const seen: string[] = [];
    let page = await catalogReferences(scope, p, { limit: 1 });
    seen.push(...page.items.map((r) => r.id));
    while (page.nextCursor) {
      expect(typeof page.nextCursor.afterRow).toBe('number');
      page = await catalogReferences(scope, p, { limit: 1, afterRow: page.nextCursor.afterRow });
      seen.push(...page.items.map((r) => r.id));
    }
    expect(seen.sort()).toEqual(
      [id('4111111111111111'), id('000000-1234567890'), id('plain')].sort(),
    );
  });
  it('refuses merging suggestion evidence beyond the length undo can read', async () => {
    const conditions = {
      accountId: id('account'),
      counterpartyExact: 'synteticky obchod',
      direction: 'out',
      vs: '12',
    };
    const a = { categoryId: id('a'), type: 'expense' },
      b = { categoryId: id('b'), type: 'expense' };
    for (const [sid, actions, prefix] of [
      [await learningIdentity(tenant, conditions, a), a, 'x'],
      [await learningIdentity(tenant, conditions, b), b, 'y'],
    ] as const) {
      const ids = Array.from(
        { length: 1500 },
        (_, i) => `${prefix}-${String(i).padStart(30, '0')}`,
      );
      await sql(
        "INSERT INTO rule_suggestions(id,tenant_id,conditions,actions,origin_transaction_id,confirmations,status,evidence) VALUES(?1,?2,?3,?4,?5,1500,'pending',?6)",
        sid,
        tenant,
        JSON.stringify(conditions),
        JSON.stringify(actions),
        null,
        JSON.stringify(ids),
      );
    }
    await expect(proposeCatalog(scope, user, plan())).rejects.toThrow('65 536');
    expect(await n('change_sets')).toBe(0);
  });
  it('supports an explicit empty-household catalog and keeps external schemas closed', async () => {
    const other = crypto.randomUUID();
    await sql("INSERT INTO tenants(id,name) VALUES(?1,'Prázdná')", other);
    await sql("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?1,?2,'owner')", other, user);
    const empty = new TenantScope(env.DB, {
      tenantId: other,
      tenantName: 'Prázdná',
      role: 'owner',
      modules: null,
    });
    const proposed = await proposeCatalog(empty, user, {
      reason: 'Vlastní rozhodnutí',
      categories: [{ id: other + '-a', name: 'Nová kategorie', kind: 'expense', sort: 0 }],
      mapping: [],
    });
    await applyProposed(empty, proposed, user);
    expect(
      await empty.prepare('SELECT count(*) AS n FROM categories WHERE tenant_id=?1').first('n'),
    ).toBe(1);
    const schema = catalogSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties as object)).not.toContain('source');
  });
  it('refuses per-row and total UTF-8 snapshot byte overflow before a set or staging exists', async () => {
    await tx('oversized');
    await scope
      .prepare(
        'UPDATE transactions SET vs=?3 WHERE tenant_id=?1 AND id=?2',
        id('oversized'),
        'Ž'.repeat(3000),
      )
      .run();
    await expect(proposeCatalog(scope, user, plan())).rejects.toThrow('4 KiB');
    expect(await n('change_sets')).toBe(0);
    expect(await n('category_catalog_rows')).toBe(0);
    await scope.prepare('DELETE FROM transactions WHERE tenant_id=?1').run();
    await sql(
      "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,category_id) VALUES(?1,?2,?3,'long-id','2026-03-01',-1,'CZK',?4)",
      'x'.repeat(161),
      tenant,
      id('account'),
      id('a'),
    );
    await expect(proposeCatalog(scope, user, plan())).rejects.toThrow('160 znaků');
    await scope.prepare('DELETE FROM transactions WHERE tenant_id=?1').run();
    await sql(
      "WITH RECURSIVE s(n) AS(SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<6000) INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,type,category_id,vs) SELECT ?1||'-bytes-'||n,?1,?2,'bytes-'||n,'2026-03-01',-1,'CZK','expense',?3,?4 FROM s",
      tenant,
      id('account'),
      id('a'),
      '0'.repeat(1800),
    );
    await expect(proposeCatalog(scope, user, plan())).rejects.toThrow('10 MiB');
    expect(await n('change_sets')).toBe(0);
    expect(await n('category_catalog_rows')).toBe(0);
    await sql('DELETE FROM tenants WHERE id=?1', tenant);
    expect(await n('category_catalog_state')).toBe(0);
  });
  it('handles exactly 50000 combined references, rejects 50001 before staging, and backs up the permanent audit', async () => {
    await sql(
      "WITH RECURSIVE s(n) AS(SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<25000) INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,type,category_id) SELECT ?1||'-bank-'||n,?1,?2,'b-'||n,'2026-03-01',CASE WHEN n%10=0 THEN 20 ELSE -100 END,'CZK','expense',?3 FROM s",
      tenant,
      id('account'),
      id('a'),
    );
    await sql(
      "WITH RECURSIVE s(n) AS(SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<25001) INSERT INTO cash_entries(id,tenant_id,occurred_at,amount,currency,category_id) SELECT ?1||'-cash-'||n,?1,'2026-03-01',-50,'EUR',?2 FROM s",
      tenant,
      id('a'),
    );
    await expect(proposeCatalog(scope, user, plan())).rejects.toThrow('50 000');
    expect(await n('change_sets')).toBe(0);
    expect(await n('category_catalog_rows')).toBe(0);
    await scope
      .prepare('DELETE FROM cash_entries WHERE tenant_id=?1 AND id=?2', id('cash-25001'))
      .run();
    const p = await proposeCatalog(scope, user, plan());
    await applyProposed(scope, p, user);
    expect(await n('audit_log', "AND entity IN ('transactions','cash_entries')")).toBe(50000);
    expect(await n('category_catalog_rows')).toBe(0);
    const inverse = await proposeCatalogUndo(scope, user, p);
    await applyProposed(scope, inverse, user);
    expect(await n('transactions', `AND category_id='${id('a')}'`)).toBe(25000);
    const backup = await runBackup(env, new Date('2030-01-01T00:00:00Z'));
    expect(backup.tables.audit_log).toBeGreaterThanOrEqual(100000);
    expect(backup.tables).not.toHaveProperty('category_catalog_rows');
    expect(backup.tables).not.toHaveProperty('category_catalog_seals');
  }, 120000);
});
describe('catalog preview page (RFIN-63)', () => {
  const bindings = () => ({ ...env, APP_LIMITER: { limit: async () => ({ success: true }) } });
  async function session(userId: string) {
    const token = crypto.randomUUID();
    await sql(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
      await sha256Hex(token),
      userId,
    );
    return '__Host-session=' + token;
  }
  const between = (html: string, from: string, to: string) => {
    const start = html.indexOf(from);
    expect(start).toBeGreaterThan(-1);
    return html.slice(start, html.indexOf(to, start));
  };
  const tile = (html: string, label: string) =>
    Number(
      new RegExp(`${label}</div><div class="hero">([\\d\\s\\u00a0]+)<`)
        .exec(html)?.[1]
        ?.replace(/\D/g, ''),
    );
  async function setup() {
    await sql(
      `INSERT INTO categories(id,tenant_id,parent_id,name,kind) VALUES
        (?1,?8,NULL,'Bydlení','expense'),(?2,?8,?1,'Nájem','expense'),(?3,?8,NULL,'Strava','expense'),
        (?4,?8,NULL,'Jídlo venku','expense'),(?5,?8,NULL,'<b>Zrádná</b>','expense'),(?6,?8,NULL,'Mzda','income'),
        (?7,?8,?6,'Prémie','income')`,
      id('c'),
      id('d'),
      id('e'),
      id('f'),
      id('g'),
      id('i'),
      id('j'),
      tenant,
    );
    await tx('t1');
    await tx('t2', id('a'), -250);
    await tx('t3', id('c'), -900);
    await sql(
      'INSERT INTO rules(id,tenant_id,name,conditions,actions) VALUES(?1,?2,\'Syntetické pravidlo\',\'{"keyword":"syntetické"}\',?3)',
      id('rule'),
      tenant,
      JSON.stringify({ categoryId: id('a') }),
    );
    const keep = ['c', 'd', 'e', 'f', 'g', 'i', 'j'];
    return proposeCatalog(scope, user, {
      reason: 'Syntetická přestavba',
      categories: [
        { id: id('b'), name: 'Běžné výdaje', kind: 'expense', sort: 0 },
        { id: id('c'), name: 'Bydlení', kind: 'expense', sort: 1 },
        { id: id('d'), name: 'Nájem', kind: 'expense', sort: 2, parentId: id('c') },
        { id: id('e'), name: 'Strava', kind: 'expense', sort: 3 },
        { id: id('f'), name: 'Jídlo venku', kind: 'expense', sort: 4, parentId: id('e') },
        { id: id('g'), name: '<i>Nové</i> & jméno', kind: 'expense', sort: 5 },
        { id: id('n'), name: 'Zcela nová', kind: 'expense', sort: 6, parentId: id('e') },
        { id: id('i'), name: 'Mzda', kind: 'income', sort: 7 },
        { id: id('j'), name: 'Prémie', kind: 'income', sort: 8, parentId: id('i') },
      ],
      mapping: [
        { sourceId: id('a'), targetId: id('b') },
        { sourceId: id('b'), targetId: id('b') },
        ...keep.map((k) => ({ sourceId: id(k), targetId: id(k) })),
      ],
    });
  }

  it('explains the change with counts, a highlighted tree, changed mappings and a collapsed detail', async () => {
    const proposed = await setup();
    const cookie = await session(user);
    const res = await app.request(
      `https://app.test/t/${tenant}/kategorie/zmeny/${proposed}`,
      { headers: { cookie } },
      bindings(),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    const top = between(html, '<h1>', '<h2>Souhrn</h2>');
    expect(top).toContain('Po potvrzení se změní katalog kategorií');
    expect(top).toContain('u 2 pohybů a 1 pravidla se změní kategorie');
    expect(top).toContain('Pohyby se nemažou');
    expect(top).toContain(`action="/t/${tenant}/kategorie/zmeny/${proposed}/potvrdit"`);
    expect(top).toContain(`action="/t/${tenant}/kategorie/zmeny/${proposed}/odmitnout"`);
    expect(html).not.toContain('/inverse"');

    expect(tile(html, 'Nové kategorie')).toBe(1);
    expect(tile(html, 'Přejmenované')).toBe(2);
    expect(tile(html, 'Přesunuté')).toBe(1);
    expect(tile(html, 'Smazané \\(archivované\\)')).toBe(1);
    expect(tile(html, 'Pohyby se změnou kategorie')).toBe(2);
    expect(tile(html, 'Pravidla se změnou kategorie')).toBe(1);

    const tree = between(html, '<h2>Katalog po změně</h2>', '<h2>Kam se přesunou pohyby</h2>');
    expect(tree).toMatch(/Zcela nová<\/span>.*?diff-new">Nová/s);
    expect(tree).toContain('Běžné výdaje');
    expect(tree).toContain('dříve „Původní B“');
    expect(tree).toMatch(/Jídlo venku<\/span>.*?Přesunutá.*?dříve hlavní kategorie/s);
    expect(tree).toMatch(/Původní A<\/span>.*?Smazaná.*?přejdou do „Běžné výdaje“/s);
    expect(tree).toContain('přibude 2 pohyby');
    expect(tree).toMatch(/<details class="cat-node" open><summary>(?:(?!<\/summary>).)*Strava/s);
    expect(tree).toMatch(/<details class="cat-node"><summary>(?:(?!<\/summary>).)*Bydlení/s);
    expect(tree).toMatch(
      /<details class="cat-archived diff-same"><summary>Příjmy – beze změny \(kategorií: 2\)/,
    );

    const mapping = between(html, '<h2>Kam se přesunou pohyby</h2>', 'id="pohyby"');
    expect(mapping).toMatch(/Původní A<\/span><span>→ Běžné výdaje<\/span><span class="num">2</);
    for (const same of ['Bydlení', 'Nájem', 'Strava', 'Mzda', 'Jídlo venku'])
      expect(mapping).not.toContain(same);

    expect(html).toMatch(/<details class="cat-archived diff-detail" id="detail"><summary>/);
    const detail = between(html, 'id="detail"', '</details>');
    for (const text of ['Revize katalogu', 'Řídicí operace', 'Kontrolní součty', 'Úplné mapování'])
      expect(detail).toContain(text);
    expect(detail).toContain('Bydlení');
    expect(between(html, '<h1>', 'id="detail"')).not.toContain('Revize katalogu');

    expect(html).toContain('&#60;i&#62;Nové&#60;/i&#62; &#38; jméno');
    expect(html).toContain('dříve „&#60;b&#62;Zrádná&#60;/b&#62;“');
    expect(html).not.toContain('<i>Nové</i>');
    expect(html).not.toContain('<b>Zrádná</b>');
  });

  it('offers decisions only to the current owner of a pending plan and shows the outcome state', async () => {
    const proposed = await setup();
    const owner = await session(user);
    const member = crypto.randomUUID();
    await sql('INSERT INTO users(id,email) VALUES(?1,?2)', member, member + '@example.com');
    await sql(
      "INSERT INTO memberships(tenant_id,user_id,role) VALUES(?1,?2,'member')",
      tenant,
      member,
    );
    const view = async (cookie: string, setId = proposed) =>
      app.request(
        `https://app.test/t/${tenant}/kategorie/zmeny/${setId}`,
        { headers: { cookie } },
        bindings(),
      );
    const memberRes = await view(await session(member));
    expect(memberRes.status).not.toBe(200);
    const memberView = await memberRes.text();
    expect(memberView).not.toContain('/potvrdit"');
    expect(memberView).not.toContain('/odmitnout"');

    const reject = await app.request(
      `https://app.test/t/${tenant}/kategorie/zmeny/${proposed}/odmitnout`,
      { method: 'POST', headers: { cookie: owner, origin: 'https://app.test' } },
      bindings(),
    );
    expect(reject.status).toBe(303);
    const rejected = await (await view(owner)).text();
    expect(rejected).toContain('Návrh byl odmítnut');
    expect(rejected).toContain('diff-state">Odmítnuto<');
    for (const action of ['/potvrdit"', '/odmitnout"', '/inverse"'])
      expect(rejected).not.toContain(action);

    const second = await setup2();
    await applyProposed(scope, second, user);
    const applied = await (await view(owner, second)).text();
    expect(applied).toContain('diff-state">Provedeno<');
    expect(applied).toContain('Změna byla provedena');
    expect(applied).toContain('/inverse"');
    expect(applied).not.toContain('/potvrdit"');
    expect(applied).not.toContain('/odmitnout"');
    expect(tile(applied, 'Pohyby se změnou kategorie')).toBe(2);

    const inverse = await app.request(
      `https://app.test/t/${tenant}/kategorie/zmeny/${second}/inverse`,
      { method: 'POST', headers: { cookie: owner, origin: 'https://app.test' } },
      bindings(),
    );
    expect(inverse.status).toBe(303);
    const undoId = String(inverse.headers.get('location')).split('/').at(-1)!;
    const undo = await (await view(owner, undoId)).text();
    expect(undo).toContain('Vrácení změny kategorií');
    expect(undo).toContain('Po potvrzení se vrátí dřívější podoba katalogu kategorií');
    expect(undo).toMatch(/Původní A<\/span>.*?Obnovená/s);
    expect(undo).toContain('/potvrdit"');
    expect(undo).not.toContain('undefined');
  });

  it('shows categories removed by undoing a creation-only change', async () => {
    const created = await proposeCatalog(scope, user, {
      reason: 'Jen nová kategorie',
      categories: [
        { id: id('a'), name: 'Původní A', kind: 'expense', sort: 0 },
        { id: id('b'), name: 'Původní B', kind: 'expense', sort: 1 },
        { id: id('n'), name: 'Syntetická novinka', kind: 'expense', sort: 2 },
      ],
      mapping: [
        { sourceId: id('a'), targetId: id('a') },
        { sourceId: id('b'), targetId: id('b') },
      ],
    });
    await applyProposed(scope, created, user);
    const undoId = await proposeCatalogUndo(scope, user, created);
    const html = await (
      await app.request(
        `https://app.test/t/${tenant}/kategorie/zmeny/${undoId}`,
        { headers: { cookie: await session(user) } },
        bindings(),
      )
    ).text();
    expect(tile(html, 'Odstraněné')).toBe(1);
    expect(tile(html, 'Nové kategorie')).toBe(0);
    const tree = between(html, '<h2>Katalog po změně</h2>', '<h2>Kam se přesunou pohyby</h2>');
    expect(tree).toMatch(/Syntetická novinka<\/span>.*?diff-removed">Odstraní se/s);
    expect(between(html, '<h1>', '<h2>Souhrn</h2>')).toContain(
      'Z katalogu se úplně odstraní 1 kategorie.',
    );
  });

  async function setup2() {
    return proposeCatalog(scope, user, {
      ...plan(),
      categories: [
        ...plan().categories,
        ...['c', 'd', 'e', 'f', 'g', 'i', 'j'].map((k, sort) => ({
          id: id(k),
          name:
            {
              c: 'Bydlení',
              d: 'Nájem',
              e: 'Strava',
              f: 'Jídlo venku',
              g: 'Zrádná',
              i: 'Mzda',
              j: 'Prémie',
            }[k] ?? k,
          kind: k === 'i' || k === 'j' ? 'income' : 'expense',
          sort: sort + 1,
          ...(k === 'd' ? { parentId: id('c') } : k === 'j' ? { parentId: id('i') } : {}),
        })),
      ],
      mapping: [
        ...plan().mapping,
        ...['c', 'd', 'e', 'f', 'g', 'i', 'j'].map((k) => ({ sourceId: id(k), targetId: id(k) })),
      ],
    });
  }
});
