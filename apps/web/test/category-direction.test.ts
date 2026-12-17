import { formError } from './helpers/flash';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { TenantScope } from '../src/tenancy';
import { applyChanges, revertChangeSet } from '../src/changes';
import { categoryFitsAmount, ruleCategoryFits } from '../src/category-direction';
import { typeForCategory } from '../src/transactions';
import { classifyUnclassified } from '../src/rules';
import { decideSuggestion, LEARNING_DIRECTION_ERROR } from '../src/rule-learning';
import { readSaveSnapshot } from '../src/transaction-save';
import { decideApproved, proposeApproved } from '../src/mcp/approved-changes';
import { ToolError } from '../src/mcp/tools';
import { catalogInventory } from '../src/catalog/read';
import { pairInternalTransfers } from '../src/pairing';

const BASE = 'https://finance.example';
let cookie: string;
const scope = (tenantId = 't1') =>
  new TenantScope(env.DB, { tenantId, tenantName: 'Test', role: 'owner', modules: null });

function key(time = Date.now()) {
  const h = Math.floor(time).toString(16).padStart(12, '0');
  return `${h.slice(0, 8)}-${h.slice(8)}-7${crypto.randomUUID().slice(1, 4)}-8${crypto.randomUUID().slice(1, 4)}-${crypto.randomUUID().slice(-12)}`;
}
const request = (path: string, init: RequestInit = {}) =>
  app.request(
    `${BASE}${path}`,
    { ...init, headers: { cookie, origin: BASE, ...(init.headers ?? {}) } },
    env,
  );
const form = (path: string, body: Record<string, string>) =>
  request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
async function autosave(id: string, categoryId: string | null) {
  return request(`/t/t1/pohyby/${id}/ulozit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: key(),
      userId: 'owner',
      base: await readSaveSnapshot(scope(), id),
      patch: { category_id: categoryId },
    }),
  });
}
const tx = (id: string) =>
  env.DB.prepare('SELECT category_id, type, classified_by, rule_id FROM transactions WHERE id = ?1')
    .bind(id)
    .first();
const direction = (id: string) =>
  env.DB.prepare('SELECT direction FROM categories WHERE id = ?1').bind(id).first('direction');
const setDirection = (id: string, value: string) =>
  applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
    { action: 'update', entity: 'categories', id, values: { direction: value } },
  ]);
async function rejects(promise: Promise<unknown>, pattern: RegExp) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ToolError);
  expect((error as Error).message).toMatch(pattern);
}

beforeEach(async () => {
  await env.DB.batch(
    [
      'cash_entries',
      'transaction_save_receipts',
      'audit_log',
      'change_sets',
      'rule_suggestions',
      'transactions',
      'statements',
      'rules',
      'category_roles',
      'categories',
      'accounts',
      'persons',
      'memberships',
      'tenants',
      'sessions',
      'users',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test'),('t2','Other')"),
    env.DB.prepare(
      "INSERT INTO memberships(tenant_id,user_id,role) VALUES('t1','owner','owner'),('t2','owner','owner')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts(id,tenant_id,name,number,bank_code,tracked) VALUES('a1','t1','Běžný','000000-1111111111','0100',1),('a2','t1','Spořicí','000000-2222222222','0100',1)",
    ),
    env.DB.prepare(
      `INSERT INTO categories(id,tenant_id,name,kind,direction) VALUES
       ('salary','t1','Mzda','income','income'),
       ('food','t1','Jídlo','expense','expense'),
       ('misc','t1','Různé','expense','both'),
       ('transfer','t1','Interní převod','transfer','both'),
       ('foreign','t2','Cizí','expense','both')`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,counterparty_name,counterparty_account,vs) VALUES
       ('in1','t1','a1','in1','2026-01-01',150000,'Zaměstnavatel Test','000000-9999999999/0300','1'),
       ('in2','t1','a1','in2','2026-01-05',150000,'Zaměstnavatel Test','000000-9999999999/0300','1'),
       ('out1','t1','a1','out1','2026-01-02',-10000,'Obchod Test','000000-8888888888/0300','2'),
       ('out2','t1','a1','out2','2026-01-06',-10000,'Obchod Test','000000-8888888888/0300','2'),
       ('zero','t1','a1','zero','2026-01-03',0,'Nula Test',NULL,NULL)`,
    ),
  ]);
  const token = crypto.randomUUID();
  cookie = `__Host-session=${token}`;
  await env.DB.prepare(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
  )
    .bind(await sha256Hex(token))
    .run();
});

describe('direction compatibility', () => {
  it('matches sign × direction including zero and missing values', () => {
    const matrix = (['income', 'expense', 'both', null] as const).map((d) =>
      [1, 0, -1].map((amount) => categoryFitsAmount(d, amount)),
    );
    expect(matrix).toEqual([
      [true, false, false],
      [false, false, true],
      [true, true, true],
      [true, true, true],
    ]);
    expect(categoryFitsAmount('unknown', 1)).toBe(false);
  });
  it('accepts a rule when its conditions allow at least one fitting amount', () => {
    expect(ruleCategoryFits({ direction: 'in' }, 'expense')).toBe(false);
    expect(ruleCategoryFits({ direction: 'out' }, 'expense')).toBe(true);
    expect(ruleCategoryFits({ amountMin: 1 }, 'expense')).toBe(false);
    expect(ruleCategoryFits({ amountMax: -1 }, 'income')).toBe(false);
    expect(ruleCategoryFits({ amountMin: 0, amountMax: 0 }, 'income')).toBe(false);
    expect(ruleCategoryFits({ amountMin: 0, amountMax: 0 }, 'both')).toBe(true);
    expect(ruleCategoryFits({ keyword: 'x' }, 'income')).toBe(true);
  });
  it('keeps the transaction type independent of sign and direction', () => {
    // A refund (positive amount) in an expense category stays an expense.
    expect(typeForCategory('expense', null)).toBe('expense');
    expect(typeForCategory('expense', 'income')).toBe('expense');
    expect(typeForCategory('expense', 'extraordinary')).toBe('extraordinary');
    expect(typeForCategory('transfer', 'expense')).toBe('internal_transfer');
    expect(typeForCategory('transfer', 'tenant_transfer')).toBe('tenant_transfer');
    expect(typeForCategory('investment', 'income')).toBe('investment');
  });
});

describe('transaction list and manual categorisation', () => {
  it('offers only fitting categories per row and marks a historical mismatch', async () => {
    await env.DB.prepare("UPDATE transactions SET category_id='food' WHERE id='in2'").run();
    const html = await (await request('/t/t1/pohyby')).text();
    const options = (id: string) => {
      const row = html.slice(html.indexOf(`<tr id="${id}"`));
      return [...row.slice(0, row.indexOf('</tr>')).matchAll(/<option value="([^"]*)"/g)].map(
        (m) => m[1],
      );
    };
    expect(options('in1').sort()).toEqual(['', 'misc', 'salary', 'transfer']);
    expect(options('out1').sort()).toEqual(['', 'food', 'misc', 'transfer']);
    expect(options('zero').sort()).toEqual(['', 'misc', 'transfer']);
    expect(options('in2').sort()).toEqual(['', 'food', 'misc', 'salary', 'transfer']);
    expect(html).toContain('Jídlo (nesedí ke směru)</option>');
    const filtered = await (await request('/t/t1/pohyby?kategorie=nesedi')).text();
    expect(filtered).toContain('id="in2"');
    expect(filtered).not.toContain('id="out1"');
  });
  it('rejects a new mismatching category in the form and in autosave', async () => {
    const formResponse = await form('/t/t1/pohyby/in1/kategorie', { category_id: 'food' });
    expect(formError(formResponse)).toMatch(/nesedí ke směru/);
    const save = await autosave('in1', 'food');
    expect(save.status).toBe(400);
    expect((await save.json<{ error: string }>()).error).toMatch(/nesedí ke směru/);
    expect(await tx('in1')).toMatchObject({ category_id: null });
    expect((await form('/t/t1/pohyby/in1/kategorie', { category_id: 'salary' })).status).toBe(303);
    expect((await autosave('out1', 'food')).status).toBe(200);
    // A refund in a both-direction expense category keeps the expense type.
    expect((await autosave('in2', 'misc')).status).toBe(200);
    expect(await tx('in2')).toMatchObject({ category_id: 'misc', type: 'expense' });
  });
  it('blocks a direct change set but lets undo restore the historical category', async () => {
    const id = await applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
      { action: 'update', entity: 'transactions', id: 'in1', values: { category_id: 'misc' } },
    ]);
    await expect(
      applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
        { action: 'update', entity: 'transactions', id: 'in1', values: { category_id: 'food' } },
      ]),
    ).rejects.toThrow(/nesedí ke směru/);
    await setDirection('misc', 'expense');
    await revertChangeSet(scope(), id, 'owner');
    await env.DB.prepare("UPDATE transactions SET category_id='misc' WHERE id='in1'").run();
    // Unrelated edits keep a historical mismatching category.
    await applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
      { action: 'update', entity: 'transactions', id: 'in1', values: { recurrence: 'monthly' } },
    ]);
    expect(await tx('in1')).toMatchObject({ category_id: 'misc' });
  });
});

describe('rules and learning', () => {
  it('skips a mismatching rule category without dropping the transaction', async () => {
    await env.DB.prepare(
      `INSERT INTO rules(id,tenant_id,name,priority,conditions,actions) VALUES
       ('r1','t1','Test',1,'{"counterparty":"zaměstnavatel"}','{"categoryId":"food","recurrence":"monthly"}'),
       ('r2','t1','Test',2,'{"counterparty":"obchod"}','{"categoryId":"food"}')`,
    ).run();
    const result = await classifyUnclassified(scope(), null);
    expect(result.examined).toBe(5);
    expect(await tx('in1')).toMatchObject({
      category_id: null,
      classified_by: 'rule',
      rule_id: 'r1',
    });
    expect(await tx('out1')).toMatchObject({ category_id: 'food', classified_by: 'rule' });
    expect(
      await env.DB.prepare('SELECT count(*) n FROM transactions WHERE tenant_id=?1')
        .bind('t1')
        .first('n'),
    ).toBe(5);
  });
  it('does not confirm a learned suggestion whose category stopped fitting', async () => {
    await autosave('out1', 'misc');
    const suggestion = await env.DB.prepare(
      "SELECT id FROM rule_suggestions WHERE status='pending'",
    ).first<string>('id');
    await setDirection('misc', 'income');
    await expect(decideSuggestion(scope(), suggestion!, 'owner', true)).rejects.toThrow(
      LEARNING_DIRECTION_ERROR,
    );
    expect(await env.DB.prepare('SELECT count(*) n FROM rules').first('n')).toBe(0);
  });
  it('does not assign a mismatching transfer category when pairing', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO category_roles(tenant_id,id,category_id) VALUES('t1','tracked','transfer'),('t1','untracked','transfer')",
      ),
      env.DB.prepare(
        `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,counterparty_account) VALUES
         ('p1','t1','a1','p1','2026-02-01',-5000,'000000-2222222222/0100'),
         ('p2','t1','a2','p2','2026-02-01',5000,'000000-1111111111/0100')`,
      ),
    ]);
    await setDirection('transfer', 'expense');
    await pairInternalTransfers(scope(), null);
    expect(await tx('p1')).toMatchObject({ category_id: 'transfer', type: 'internal_transfer' });
    expect(await tx('p2')).toMatchObject({ category_id: null, type: 'internal_transfer' });
  });
});

describe('MCP proposals', () => {
  const classify = (transactionId: string, changes: Record<string, unknown>) =>
    proposeApproved(scope(), 'owner', {
      reason: 'Test',
      operations: [{ kind: 'classify_transaction', transactionId, changes }],
    });
  it('rejects mismatching classifications and rules', async () => {
    await rejects(classify('in1', { categoryId: 'food' }), /nesedí ke směru/);
    await rejects(
      proposeApproved(scope(), 'owner', {
        reason: 'Test',
        operations: [
          {
            kind: 'create_rule',
            name: 'Test',
            conditions: { direction: 'in', keyword: 'x' },
            actions: { categoryId: 'food' },
          },
        ],
      }),
      /podmínky pravidla/,
    );
    expect(await env.DB.prepare('SELECT count(*) n FROM change_sets').first('n')).toBe(0);
  });
  it('rechecks direction when applying an older pending set and allows undo', async () => {
    const pending = await classify('in1', { categoryId: 'misc' });
    const applied = await classify('in2', { categoryId: 'misc' });
    await decideApproved(scope(), applied, 'owner', 'apply');
    await setDirection('misc', 'expense');
    await rejects(decideApproved(scope(), pending, 'owner', 'apply'), /nesedí ke směru/);
    expect(await tx('in1')).toMatchObject({ category_id: null });
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(pending)
        .first('status'),
    ).toBe('proposed');
    // Type-only edits keep the historical category.
    const typeOnly = await classify('in2', { type: 'extraordinary' });
    await decideApproved(scope(), typeOnly, 'owner', 'apply');
    expect(await tx('in2')).toMatchObject({ category_id: 'misc', type: 'extraordinary' });
    await decideApproved(scope(), typeOnly, 'owner', 'revert');
    await decideApproved(scope(), applied, 'owner', 'revert');
    expect(await tx('in2')).toMatchObject({ category_id: null });
  });
  it('rechecks direction for a pending rule proposal', async () => {
    const pending = await proposeApproved(scope(), 'owner', {
      reason: 'Test',
      operations: [
        {
          kind: 'create_rule',
          name: 'Test',
          conditions: { direction: 'in', keyword: 'x' },
          actions: { categoryId: 'misc' },
        },
      ],
    });
    await setDirection('misc', 'expense');
    await rejects(decideApproved(scope(), pending, 'owner', 'apply'), /podmínky pravidla/);
    expect(await env.DB.prepare('SELECT count(*) n FROM rules').first('n')).toBe(0);
  });
  it('guards rule direction inside the apply batch against a concurrent change', async () => {
    const rule = (name: string) =>
      proposeApproved(scope(), 'owner', {
        reason: 'Test',
        operations: [
          {
            kind: 'create_rule',
            name,
            conditions: { direction: 'in', keyword: 'x' },
            actions: { categoryId: 'misc' },
          },
        ],
      });
    const racing = await rule('Souběh');
    const racedScope = scope();
    const batch = racedScope.batch.bind(racedScope);
    let raced = false;
    racedScope.batch = async (statements) => {
      if (!raced) {
        raced = true;
        await env.DB.prepare("UPDATE categories SET direction='expense' WHERE id='misc'").run();
      }
      return batch(statements);
    };
    await expect(decideApproved(racedScope, racing, 'owner', 'apply')).rejects.toThrow();
    expect(raced).toBe(true);
    expect(await env.DB.prepare('SELECT count(*) n FROM rules').first('n')).toBe(0);
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(racing)
        .first('status'),
    ).toBe('proposed');
    expect(
      await env.DB.prepare('SELECT count(*) n FROM audit_log WHERE change_set_id=?1')
        .bind(racing)
        .first('n'),
    ).toBe(0);
    // Undo of an earlier applied rule still works after the direction changed.
    await env.DB.prepare("UPDATE categories SET direction='both' WHERE id='misc'").run();
    const applied = await rule('Dřívější');
    await decideApproved(scope(), applied, 'owner', 'apply');
    await setDirection('misc', 'expense');
    await decideApproved(scope(), applied, 'owner', 'revert');
    expect(await env.DB.prepare('SELECT count(*) n FROM rules').first('n')).toBe(0);
  });
});

describe('owner direction settings', () => {
  it('shows sign counts and changes direction with audit and undo', async () => {
    await env.DB.prepare(
      "UPDATE transactions SET category_id='misc' WHERE id IN ('in1','out1')",
    ).run();
    const inventory = await catalogInventory(scope());
    expect(inventory.categories.find((c) => c.id === 'misc')).toMatchObject({
      direction: 'both',
      positiveCount: 1,
      negativeCount: 1,
    });
    const page = await (await request('/t/t1/kategorie/hromadne')).text();
    expect(page).toContain('Použitelnost podle směru');
    expect(page).toContain('Obě znaménka');
    const body = { count: '1', id_0: 'salary', was_0: 'income', direction_0: 'both' };
    expect((await form('/t/t1/kategorie/smer', body)).status).toBe(303);
    expect(await direction('salary')).toBe('both');
    const set = await env.DB.prepare(
      "SELECT id FROM change_sets WHERE source='ui' AND description LIKE 'Změna použitelnosti%'",
    ).first<string>('id');
    expect(
      await env.DB.prepare(
        "SELECT before, after FROM audit_log WHERE change_set_id=?1 AND entity='categories'",
      )
        .bind(set)
        .first(),
    ).toEqual({ before: '{"direction":"income"}', after: '{"direction":"both"}' });
    // A stale form (expected direction no longer current) changes nothing.
    expect((await form('/t/t1/kategorie/smer', body)).status).toBe(409);
    expect(await tx('in1')).toMatchObject({ category_id: 'misc' });
    expect((await form(`/t/t1/kategorie/smer/${set}/vratit`, {})).status).toBe(303);
    expect(await direction('salary')).toBe('income');
  });
  it('keeps tenants isolated', async () => {
    const response = await form('/t/t1/kategorie/smer', {
      count: '1',
      id_0: 'foreign',
      was_0: 'both',
      direction_0: 'income',
    });
    expect(response.status).toBe(409);
    expect(await direction('foreign')).toBe('both');
    expect(
      (await catalogInventory(scope('t2'))).categories.map((c) => [c.id, c.direction]),
    ).toEqual([['foreign', 'both']]);
  });
});

describe('direction by category kind (RFIN-66)', () => {
  const KIND = '/t/t1/kategorie/smer/podle-druhu';
  const previewForm = async () => {
    const html = await (await request(KIND)).text();
    const fields = Object.fromEntries(
      [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [
        m[1]!,
        m[2]!,
      ]),
    );
    return { html, fields };
  };
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO categories(id,tenant_id,name,kind,direction,archived) VALUES
         ('gift','t1','Dar','income','both',0),
         ('invest','t1','Fond','investment','both',0),
         ('old','t1','Stará','expense','both',1)`,
      ),
      env.DB.prepare(
        "UPDATE transactions SET category_id='misc' WHERE id IN ('in1','out1','zero')",
      ),
      env.DB.prepare(
        "INSERT INTO cash_entries(id,tenant_id,occurred_at,amount,currency,category_id,note) VALUES('h1','t1','2026-01-04',2000,'CZK','misc','Vratka')",
      ),
    ]);
  });

  it('offers kind-matching categories in the cash form, both-direction ones in both', async () => {
    const options = async (smer: string) =>
      [
        ...(await (await request(`/t/t1/pohyby/hotovost/novy?smer=${smer}`)).text()).matchAll(
          /<option value="([^"]+)"/g,
        ),
      ]
        .map((m) => m[1]!)
        .filter((id) => ['salary', 'food', 'misc', 'gift', 'transfer', 'old'].includes(id))
        .sort();
    expect(await options('prijem')).toEqual(['gift', 'misc', 'salary', 'transfer']);
    expect(await options('vydaj')).toEqual(['food', 'gift', 'misc', 'transfer']);
  });

  it('previews only both-direction income/expense categories with mismatch counts', async () => {
    const { html, fields } = await previewForm();
    expect(fields).toMatchObject({ count: '2', mismatched: '3', id_0: 'misc', id_1: 'gift' });
    expect(html).not.toContain('value="salary"');
    expect(html).not.toContain('value="invest"');
    expect(html).not.toContain('value="old"');
    expect(html).not.toContain('value="foreign"');
    expect(html).toContain('U 1 kategorií je 3 pohybů');
    expect(html).toContain('kategorie=nesedi');
    expect(await (await request('/t/t1/kategorie/hromadne')).text()).toContain(KIND);
  });

  it('applies one audited set without touching assignments and can be undone', async () => {
    const { fields } = await previewForm();
    const response = await form(KIND, fields);
    expect(response.status).toBe(303);
    expect(
      Object.fromEntries(
        (
          await env.DB.prepare(
            "SELECT id, direction FROM categories WHERE tenant_id='t1' ORDER BY id",
          ).all<{ id: string; direction: string }>()
        ).results.map((r) => [r.id, r.direction]),
      ),
    ).toEqual({
      food: 'expense',
      gift: 'income',
      invest: 'both',
      misc: 'expense',
      old: 'both',
      salary: 'income',
      transfer: 'both',
    });
    expect(await tx('in1')).toMatchObject({ category_id: 'misc' });
    expect(await tx('zero')).toMatchObject({ category_id: 'misc' });
    const sets = await env.DB.prepare(
      "SELECT id, source FROM change_sets WHERE description LIKE 'Změna použitelnosti%'",
    ).all<{ id: string; source: string }>();
    expect(sets.results).toHaveLength(1);
    expect(sets.results[0]!.source).toBe('ui');
    const set = sets.results[0]!.id;
    expect(
      (
        await env.DB.prepare(
          'SELECT entity_id, before, after FROM audit_log WHERE change_set_id=?1 ORDER BY entity_id',
        )
          .bind(set)
          .all()
      ).results,
    ).toEqual([
      { entity_id: 'gift', before: '{"direction":"both"}', after: '{"direction":"income"}' },
      { entity_id: 'misc', before: '{"direction":"both"}', after: '{"direction":"expense"}' },
    ]);
    // Nothing left to change.
    expect((await previewForm()).html).toContain('Žádná kategorie ke změně');
    expect((await form(`/t/t1/kategorie/smer/${set}/vratit`, {})).status).toBe(303);
    expect(await direction('misc')).toBe('both');
    expect(await direction('gift')).toBe('both');
  });

  it('refuses a stale preview and never touches explicitly set categories', async () => {
    const { fields } = await previewForm();
    await setDirection('gift', 'expense');
    expect((await form(KIND, fields)).status).toBe(409);
    expect(await direction('misc')).toBe('both');
    expect(await direction('gift')).toBe('expense');
    const fresh = (await previewForm()).fields;
    expect(fresh).toMatchObject({ count: '1', id_0: 'misc' });
    await env.DB.prepare("UPDATE transactions SET category_id='misc' WHERE id='in2'").run();
    expect((await form(KIND, fresh)).status).toBe(409);
    expect(await direction('misc')).toBe('both');
  });

  it('is owner-only and keeps the current-owner guard in the batch', async () => {
    const { fields } = await previewForm();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,email) VALUES('member','member@example.com')"),
      env.DB.prepare(
        "INSERT INTO memberships(tenant_id,user_id,role) VALUES('t1','member','member')",
      ),
    ]);
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'member','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const asMember = (path: string, init: RequestInit = {}) =>
      app.request(
        `${BASE}${path}`,
        {
          ...init,
          headers: {
            cookie: `__Host-session=${token}`,
            origin: BASE,
            'content-type': 'application/x-www-form-urlencoded',
          },
        },
        env,
      );
    expect((await asMember(KIND)).status).not.toBe(200);
    const denied = await asMember(KIND, {
      method: 'POST',
      body: new URLSearchParams(fields).toString(),
    });
    expect([403, 404, 409]).toContain(denied.status);
    expect((await request('/t/t2/kategorie/smer/podle-druhu')).status).toBe(200);
    expect(await direction('foreign')).toBe('both');

    // Owner demoted after the request was authorised: the in-batch guard rejects the set.
    let batches = 0;
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'batch')
          return async (statements: D1PreparedStatement[]) => {
            // The change set batch carries guards, snapshots, the set and its writes.
            if (statements.length >= 4) {
              batches++;
              await target
                .prepare(
                  "UPDATE memberships SET role='member' WHERE tenant_id='t1' AND user_id='owner'",
                )
                .run();
            }
            return target.batch(statements);
          };
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const raced = await app.request(
      `${BASE}${KIND}`,
      {
        method: 'POST',
        headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      },
      { ...env, DB: db },
    );
    expect(raced.status).toBe(409);
    expect(batches).toBe(1);
    expect(await direction('misc')).toBe('both');
    expect(
      await env.DB.prepare(
        "SELECT count(*) n FROM change_sets WHERE description LIKE 'Změna použitelnosti%'",
      ).first('n'),
    ).toBe(0);
  });
});
