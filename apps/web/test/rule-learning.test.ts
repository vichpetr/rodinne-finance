import { formError } from './helpers/flash';
import { archiveLegacyCategory } from './helpers/legacy-categories';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import {
  applyChanges,
  applyProposed,
  proposeChanges,
  revertChangeSet,
  type Operation,
} from '../src/changes';
import { sha256Hex } from '../src/crypto';
import {
  decideSuggestion,
  planLearning,
  rejectOneOffSuggestions,
  snapshotGuard,
  suggestionForCorrection,
  type Suggestion,
} from '../src/rule-learning';
import { classify, classifyUnclassified, loadRules } from '../src/rules';
import { listMemberships, TenantScope } from '../src/tenancy';

const BASE = 'https://finance.example';
const meta = { source: 'ui' as const, userId: 'owner' };
const before = {
  id: 'x1',
  account_id: 'a1',
  amount: -100,
  category_id: null,
  type: null,
  person_id: null,
  recurrence: null,
  counterparty_name: 'Obchod Test',
  counterparty_account: '000000-1234567890/0000',
};
const correction = (id: string, category = 'food'): Operation => ({
  action: 'update',
  entity: 'transactions',
  id,
  values: { category_id: category },
});

async function scopeFor(user = 'owner', tenant = 't1') {
  return new TenantScope(
    env.DB,
    (await listMemberships(env.DB, user)).find((m) => m.tenantId === tenant)!,
  );
}
async function suggestions() {
  return (
    await env.DB.prepare(
      'SELECT id, conditions, actions, origin_transaction_id, confirmations, status, rule_id, evidence FROM rule_suggestions ORDER BY created_at, id',
    ).all<Suggestion>()
  ).results;
}
async function count(table: string) {
  return (await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
}
async function cookie(user = 'owner') {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), user)
    .run();
  return `__Host-session=${token}`;
}

beforeEach(async () => {
  for (const table of [
    'audit_log',
    'rule_suggestions',
    'change_sets',
    'transactions',
    'rules',
    'categories',
    'accounts',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'owner@example.com'), ('member', 'member@example.com'), ('guest', 'guest@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL), ('t2', 'owner', 'owner', NULL), ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '[\"investments\"]')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name) VALUES ('a1', 't1', 'Běžný'), ('a2', 't1', 'Jiný'), ('b1', 't2', 'Cizí')",
    ),
    env.DB.prepare(
      "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('food', 't1', 'Potraviny', 'expense'), ('fun', 't1', 'Zábava', 'expense'), ('bfood', 't2', 'Cizí', 'expense')",
    ),
    env.DB.prepare("INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jana Testová')"),
    ...['x1', 'x2', 'x3', 'x4', 'x5'].map((id, i) =>
      env.DB.prepare(
        "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name) VALUES (?1, 't1', 'a1', ?1, '2026-01-01', ?2, 'Obchod Test')",
      ).bind(id, -(i + 1) * 100),
    ),
    env.DB.prepare(
      "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name) VALUES ('different', 't1', 'a2', 'different', '2026-01-01', -100, 'Obchod Test'), ('foreign', 't2', 'b1', 'foreign', '2026-01-01', -100, 'Obchod Test')",
    ),
  ]);
});

describe('learning definition', () => {
  it('uses exact counterparty, account and direction rather than a substring', () => {
    const result = suggestionForCorrection({
      before,
      values: { category_id: 'food', type: 'expense' },
    })!;
    expect(result).toEqual({
      conditions: {
        accountId: 'a1',
        direction: 'out',
        vs: '0',
        counterpartyAccount: '000000-1234567890/0000'.slice(7),
        counterpartyExact: 'obchod test',
      },
      actions: { categoryId: 'food', type: 'expense' },
    });
    const rule = { ...result, id: 'r', priority: 1 };
    const tx = { ...before, message: null, vs: null };
    expect(classify([rule], tx)?.id).toBe('r');
    expect(classify([rule], { ...tx, counterparty_name: 'Obchod Test navíc' })).toBeNull();
    expect(
      classify([rule], { ...tx, counterparty_name: 'Jiný', message: 'Obchod Test' }),
    ).toBeNull();
    expect(classify([rule], { ...tx, account_id: 'a2' })).toBeNull();
    expect(classify([rule], { ...tx, amount: 100 })).toBeNull();
  });
  it('skips no-op, empty, zero and unidentified corrections', () => {
    expect(
      suggestionForCorrection({
        before: { ...before, category_id: 'food' },
        values: { category_id: 'food' },
      }),
    ).toBeNull();
    expect(suggestionForCorrection({ before, values: { category_id: null } })).toBeNull();
    expect(
      suggestionForCorrection({
        before: { ...before, amount: 0 },
        values: { category_id: 'food' },
      }),
    ).toBeNull();
    expect(
      suggestionForCorrection({
        before: { ...before, counterparty_name: 'Neznámý', counterparty_account: '****1234' },
        values: { category_id: 'food' },
      }),
    ).toBeNull();
  });
});

describe('audited rule learning', () => {
  it('records a pending suggestion with the first correction in the same change set', async () => {
    const id = await applyChanges(await scopeFor(), meta, [correction('x1')]);
    const [row] = await suggestions();
    expect(row).toMatchObject({
      status: 'pending',
      confirmations: 1,
      origin_transaction_id: 'x1',
      rule_id: null,
      evidence: '["x1"]',
    });
    const audit = await env.DB.prepare(
      'SELECT entity FROM audit_log WHERE change_set_id = ?1 ORDER BY id',
    )
      .bind(id)
      .all();
    expect(audit.results).toEqual([{ entity: 'transactions' }, { entity: 'rule_suggestions' }]);
  });
  it('automatically accepts two independent corrections and undo restores both evidence and rule', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    const second = await applyChanges(scope, meta, [correction('x2')]);
    expect((await suggestions())[0]).toMatchObject({
      status: 'accepted',
      confirmations: 2,
      evidence: '["x1","x2"]',
    });
    expect(await count('rules')).toBe(1);
    await revertChangeSet(scope, second, 'owner');
    expect((await suggestions())[0]).toMatchObject({
      status: 'pending',
      confirmations: 1,
      rule_id: null,
      evidence: '["x1"]',
    });
    expect(await count('rules')).toBe(0);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id = 'x2'").first(),
    ).toEqual({ category_id: null });
  });
  it('does not count the same transaction twice and removes withdrawn evidence', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    await applyChanges(scope, meta, [correction('x1')]);
    expect((await suggestions())[0]!.confirmations).toBe(1);
    await applyChanges(scope, meta, [correction('x1', 'fun')]);
    const rows = await suggestions();
    expect(rows.find((r) => JSON.parse(r.actions).categoryId === 'food')).toMatchObject({
      confirmations: 0,
      evidence: '[]',
      status: 'pending',
    });
    expect(rows.find((r) => JSON.parse(r.actions).categoryId === 'fun')).toMatchObject({
      confirmations: 1,
      evidence: '["x1"]',
      status: 'pending',
    });
    expect(await count('rules')).toBe(0);
  });
  it('groups multiple different transactions in one change set', async () => {
    const scope = await scopeFor();
    const id = await applyChanges(scope, meta, [correction('x1'), correction('x2')]);
    expect((await suggestions())[0]).toMatchObject({ confirmations: 2, status: 'accepted' });
    await revertChangeSet(scope, id, 'owner');
    expect(await count('rule_suggestions')).toBe(0);
    expect(await count('rules')).toBe(0);
    expect(
      (
        await env.DB.prepare(
          'SELECT count(*) AS n FROM transactions WHERE category_id IS NOT NULL',
        ).first()
      )?.n,
    ).toBe(0);
  });
  it('keeps contradictory outcomes pending rather than accepting two conflicting rules', async () => {
    await applyChanges(await scopeFor(), meta, [
      correction('x1'),
      correction('x2'),
      correction('x3', 'fun'),
      correction('x4', 'fun'),
    ]);
    expect((await suggestions()).map((r) => r.status)).toEqual(['pending', 'pending']);
    expect(await count('rules')).toBe(0);
  });
  it('does not learn from unconfirmed proposals, import, system changes or undo', async () => {
    const scope = await scopeFor();
    const proposal = await proposeChanges(scope, { ...meta, source: 'mcp' }, [correction('x1')]);
    expect(await count('rule_suggestions')).toBe(0);
    await applyProposed(scope, proposal, 'owner');
    expect(await count('rule_suggestions')).toBe(1);
    await revertChangeSet(scope, proposal, 'owner');
    expect(await count('rule_suggestions')).toBe(0);
    for (const source of ['import', 'system'] as const)
      await applyChanges(scope, { ...meta, source }, [
        correction(source === 'import' ? 'x2' : 'x3'),
      ]);
    expect(await count('rule_suggestions')).toBe(0);
  });
  it('rolls back corrections, suggestions and audit when a foreign key fails', async () => {
    await expect(
      applyChanges(await scopeFor(), meta, [correction('x1'), correction('x2', 'bfood')]),
    ).rejects.toThrow(/FOREIGN KEY/);
    expect(await count('rule_suggestions')).toBe(0);
    expect(await count('audit_log')).toBe(0);
    expect(await count('change_sets')).toBe(0);
    expect(
      (
        await env.DB.prepare(
          'SELECT count(*) AS n FROM transactions WHERE category_id IS NOT NULL',
        ).first()
      )?.n,
    ).toBe(0);
  });
  it('keeps tenants, accounts and outcomes separate and denies members', async () => {
    await env.DB.prepare(
      "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name) VALUES ('different2', 't1', 'a2', 'different2', '2026-02-01', -200, 'Obchod Test'), ('foreign2', 't2', 'b1', 'foreign2', '2026-02-01', -200, 'Obchod Test')",
    ).run();
    await applyChanges(await scopeFor(), meta, [correction('x1')]);
    await applyChanges(await scopeFor(), meta, [correction('different')]);
    await applyChanges(await scopeFor('owner', 't2'), meta, [correction('foreign', 'bfood')]);
    expect(await count('rule_suggestions')).toBe(3);
    expect(await count('rules')).toBe(0);
    await expect(
      applyChanges(await scopeFor('member'), meta, [correction('x2')]),
    ).rejects.toThrow();
  });
  it('uses newer consistent corrections ahead of an older accepted learned rule', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1'), correction('x2')]);
    const newSet = await applyChanges(scope, meta, [
      correction('x3', 'fun'),
      correction('x4', 'fun'),
    ]);
    const rules = await loadRules(scope);
    expect(rules).toHaveLength(2);
    expect(rules[0]!.actions.categoryId).toBe('fun');
    const classified = await classifyUnclassified(scope, 'owner');
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id = 'x5'").first(),
    ).toEqual({ category_id: 'fun' });
    for (const id of classified.changeSetIds.reverse()) await revertChangeSet(scope, id, 'owner');
    await revertChangeSet(scope, newSet, 'owner');
    expect((await loadRules(scope))[0]!.actions.categoryId).toBe('food');
  });
  it('treats a legacy origin as one confirmation, never trusting a larger historical counter', async () => {
    await env.DB.prepare("UPDATE transactions SET category_id = 'food' WHERE id = 'x1'").run();
    const definition = suggestionForCorrection({
      before: { ...before, counterparty_account: null },
      values: { category_id: 'food' },
    })!;
    await env.DB.prepare(
      "INSERT INTO rule_suggestions (id, tenant_id, conditions, actions, origin_transaction_id, confirmations) VALUES ('legacy', 't1', ?1, ?2, 'x1', 9)",
    )
      .bind(JSON.stringify(definition.conditions), JSON.stringify(definition.actions))
      .run();
    const scope = await scopeFor();
    const id = await applyChanges(scope, meta, [correction('x2')]);
    expect((await suggestions())[0]).toMatchObject({
      id: 'legacy',
      status: 'accepted',
      confirmations: 2,
      evidence: '["x1","x2"]',
    });
    await revertChangeSet(scope, id, 'owner');
    expect((await suggestions())[0]).toMatchObject({
      status: 'pending',
      confirmations: 9,
      evidence: '[]',
      origin_transaction_id: 'x1',
    });
  });
});

describe('person is derived from the account owner', () => {
  it('rejects a manual person correction and never learns or confirms a person rule', async () => {
    const scope = await scopeFor();
    await expect(
      applyChanges(scope, meta, [
        { action: 'update', entity: 'transactions', id: 'x1', values: { person_id: 'p1' } },
      ]),
    ).rejects.toThrow('derived from the account owner');
    expect(suggestionForCorrection({ before, values: { person_id: 'p1' } })).toBeNull();
    expect(
      suggestionForCorrection({ before, values: { person_id: 'p1', category_id: 'food' } })
        ?.actions,
    ).toEqual({ categoryId: 'food' });
    expect(await count('audit_log')).toBe(0);
    const definition = suggestionForCorrection({ before, values: { category_id: 'food' } })!;
    await env.DB.prepare(
      "INSERT INTO rule_suggestions (id, tenant_id, conditions, actions, origin_transaction_id, confirmations, evidence) VALUES ('legacy-person', 't1', ?1, ?2, 'x1', 1, '[\"x1\"]')",
    )
      .bind(JSON.stringify(definition.conditions), JSON.stringify({ personId: 'p1' }))
      .run();
    await expect(decideSuggestion(scope, 'legacy-person', 'owner', true)).rejects.toThrow(
      'vlastník účtu',
    );
    const res = await app.request(
      `${BASE}/t/t1/pravidla/navrhy/legacy-person/potvrdit`,
      { method: 'POST', headers: { cookie: await cookie(), origin: BASE } },
      env,
    );
    expect(formError(res)).toContain('vlastník účtu');
    expect(await count('rules')).toBe(0);
    await decideSuggestion(scope, 'legacy-person', 'owner', false);
    expect((await suggestions())[0]).toMatchObject({ status: 'rejected' });
  });
});

describe('concurrent learning and decisions', () => {
  it('retries a first-proposal race without losing either correction or duplicating audit', async () => {
    const scope = await scopeFor();
    await Promise.all([
      applyChanges(scope, meta, [correction('x1')]),
      applyChanges(scope, meta, [correction('x2')]),
    ]);
    expect((await suggestions())[0]).toMatchObject({ confirmations: 2, status: 'accepted' });
    expect(await count('rules')).toBe(1);
    expect(await count('change_sets')).toBe(2);
    expect(await count('audit_log')).toBe(5);
  });
  it('does not auto-accept simultaneous corrections of the same transaction', async () => {
    const scope = await scopeFor();
    await Promise.all([
      applyChanges(scope, meta, [correction('x1')]),
      applyChanges(scope, meta, [correction('x1')]),
    ]);
    expect((await suggestions())[0]).toMatchObject({ confirmations: 1, status: 'pending' });
    expect(await count('rules')).toBe(0);
  });
  it('permits only one of concurrent accept/reject and leaves no orphan rule or audit', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    const id = (await suggestions())[0]!.id;
    const results = await Promise.allSettled([
      decideSuggestion(scope, id, 'owner', true),
      decideSuggestion(scope, id, 'owner', false),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const row = (await suggestions())[0]!;
    expect(await count('rules')).toBe(row.status === 'accepted' ? 1 : 0);
    expect(await count('change_sets')).toBe(2);
  });
  it('rolls back writes and audit preceding a stale snapshot in the batch', async () => {
    const scope = await scopeFor();
    const set = await applyChanges(scope, meta, [correction('x1')]);
    const id = (await suggestions())[0]!.id;
    await decideSuggestion(scope, id, 'owner', false);
    const auditCount = await count('audit_log');
    await expect(
      scope.batch([
        scope.prepare(
          "UPDATE transactions SET category_id = 'food' WHERE tenant_id = ?1 AND id = 'x2'",
        ),
        scope.prepare(
          "INSERT INTO audit_log (tenant_id, change_set_id, source, entity, entity_id, action) VALUES (?1, ?2, 'ui', 'transactions', 'x2', 'update')",
          set,
        ),
        snapshotGuard(scope, { entity: 'rule_suggestions', id, values: { status: 'pending' } }),
      ]),
    ).rejects.toThrow(/NOT NULL/);
    expect(await count('audit_log')).toBe(auditCount);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id = 'x2'").first(),
    ).toEqual({ category_id: null });
  });
});

describe('suggestion decisions and UI', () => {
  it('manually accepts a first suggestion and returns it to pending on undo', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    const row = (await suggestions())[0]!;
    const decision = await decideSuggestion(scope, row.id, 'owner', true);
    expect((await suggestions())[0]!.status).toBe('accepted');
    await expect(decideSuggestion(scope, row.id, 'owner', true)).rejects.toThrow();
    await revertChangeSet(scope, decision, 'owner');
    expect((await suggestions())[0]!.status).toBe('pending');
    expect(await count('rules')).toBe(0);
  });
  it('respects rejection when further matching corrections arrive', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    await decideSuggestion(scope, (await suggestions())[0]!.id, 'owner', false);
    await applyChanges(scope, meta, [correction('x2')]);
    expect((await suggestions())[0]).toMatchObject({ status: 'rejected', confirmations: 1 });
    expect(await count('rule_suggestions')).toBe(1);
    expect(await count('rules')).toBe(0);
  });
  it('shows Czech definitions and protects owner actions, tenants and CSRF', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    const row = (await suggestions())[0]!;
    const owner = await cookie();
    const old = await app.request(
      `${BASE}/t/t1/pravidla/navrhy`,
      { headers: { cookie: owner } },
      env,
    );
    expect(old.status).toBe(303);
    expect(old.headers.get('location')).toBe('/t/t1/ke-schvaleni?typ=pravidla');
    const page = await app.request(
      `${BASE}/t/t1/ke-schvaleni?typ=pravidla`,
      { headers: { cookie: owner } },
      env,
    );
    const html = await page.text();
    const confirmAction = `action="/t/t1/pravidla/navrhy/${row.id}/potvrdit"`;
    expect(html).toContain('Přesná protistrana');
    expect(html).toContain('Potraviny');
    expect(html).toContain(confirmAction);
    const member = await cookie('member');
    const memberPage = await app.request(
      `${BASE}/t/t1/ke-schvaleni`,
      { headers: { cookie: member } },
      env,
    );
    const memberHtml = await memberPage.text();
    expect(memberHtml).toContain('Přesná protistrana');
    expect(memberHtml).not.toContain(confirmAction);
    expect(memberHtml).not.toContain('/odmitnout');
    const post = (who: string, tenant = 't1', origin = BASE) =>
      app.request(
        `${BASE}/t/${tenant}/pravidla/navrhy/${row.id}/potvrdit`,
        { method: 'POST', headers: { cookie: who, origin } },
        env,
      );
    expect((await post(member)).status).toBe(403);
    expect(formError(await post(owner, 't2'))).toBeTruthy();
    expect((await post(owner, 't1', 'https://attacker.example')).status).toBe(403);
    expect((await post(owner)).status).toBe(303);
    expect(formError(await post(owner))).toBeTruthy();
    const guest = await cookie('guest');
    for (const path of ['/pravidla/navrhy', '/ke-schvaleni', '/ke-schvaleni?zalozka=historie'])
      expect(
        (await app.request(`${BASE}/t/t1${path}`, { headers: { cookie: guest } }, env)).status,
        path,
      ).toBe(403);
  });
  it('rejects a pending suggestion whose category was archived', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    await archiveLegacyCategory(env.DB, 't1', 'food');
    await expect(
      decideSuggestion(scope, (await suggestions())[0]!.id, 'owner', true),
    ).rejects.toThrow(/neplatný/);
    expect(await count('rules')).toBe(0);
  });
});

describe('review regressions', () => {
  it('keeps category and type from the first manual rule when learning only a recurrence', async () => {
    await env.DB.prepare(
      'INSERT INTO rules (id, tenant_id, name, priority, conditions, actions) VALUES (\'manual\', \'t1\', \'Ruční pravidlo\', 10, \'{"counterparty":"obchod"}\', \'{"categoryId":"food","type":"expense","recurrence":"monthly"}\')',
    ).run();
    const scope = await scopeFor();
    const yearly = (id: string): Operation => ({
      action: 'update',
      entity: 'transactions',
      id,
      values: { recurrence: 'yearly' },
    });
    await applyChanges(scope, meta, [yearly('x1'), yearly('x2')]);
    const tx = { ...before, counterparty_account: null, message: null, vs: null };
    expect(classify(await loadRules(scope), tx)?.actions).toEqual({
      categoryId: 'food',
      type: 'expense',
      recurrence: 'yearly',
    });
    expect(
      await env.DB.prepare(
        "SELECT priority, learned, actions FROM rules WHERE id = 'manual'",
      ).first(),
    ).toEqual({
      priority: 10,
      learned: 0,
      actions: '{"categoryId":"food","type":"expense","recurrence":"monthly"}',
    });
    await env.DB.prepare("UPDATE rules SET priority = 0 WHERE id = 'manual'").run();
    expect(classify(await loadRules(scope), tx)).toMatchObject({
      id: 'manual',
      actions: { categoryId: 'food', type: 'expense', recurrence: 'monthly' },
    });
  });

  it('keeps the first manual short-circuit without evaluating lower-priority patterns', () => {
    const tx = { ...before, counterparty_account: null, message: null, vs: null };
    expect(
      classify(
        [
          {
            id: 'manual',
            priority: 1,
            conditions: { accountId: 'a1' },
            actions: { categoryId: 'food' },
          },
          {
            id: 'ignored',
            priority: 2,
            learned: true,
            conditions: { pattern: '(' },
            actions: { personId: 'p1' },
          },
        ],
        tx,
      )?.id,
    ).toBe('manual');
  });

  it('does not withdraw category evidence after a recurrence-only edit', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    await applyChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'x1', values: { recurrence: 'yearly' } },
    ]);
    await applyChanges(scope, meta, [correction('x2')]);
    expect((await suggestions()).find((r) => JSON.parse(r.actions).categoryId)).toMatchObject({
      confirmations: 2,
      status: 'accepted',
    });
    await applyChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'x2', values: { recurrence: 'yearly' } },
    ]);
    const tx = { ...before, counterparty_account: null, message: null, vs: null };
    expect(classify(await loadRules(scope), tx)?.actions).toEqual({
      categoryId: 'food',
      recurrence: 'yearly',
    });
  });

  it('can learn A to B to A using two fresh corrections each time', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1'), correction('x2')]);
    await applyChanges(scope, meta, [correction('x1', 'fun'), correction('x2', 'fun')]);
    const tx = { ...before, counterparty_account: null, message: null, vs: null };
    expect(classify(await loadRules(scope), tx)?.actions.categoryId).toBe('fun');
    await applyChanges(scope, meta, [correction('x1')]);
    expect(
      (await suggestions()).find((r) => JSON.parse(r.actions).categoryId === 'food'),
    ).toMatchObject({ status: 'pending', confirmations: 1 });
    expect(classify(await loadRules(scope), tx)?.actions.categoryId).toBe('fun');
    const second = await applyChanges(scope, meta, [correction('x2')]);
    expect(classify(await loadRules(scope), tx)?.actions.categoryId).toBe('food');
    expect(await count('rules')).toBe(3);
    expect((await loadRules(scope)).every((r) => r.learned)).toBe(true);
    await revertChangeSet(scope, second, 'owner');
    expect(classify(await loadRules(scope), tx)?.actions.categoryId).toBe('fun');
  });

  it('keeps one proof and correct audit order for two operations on the same row', async () => {
    const scope = await scopeFor();
    const id = await applyChanges(scope, meta, [correction('x1'), correction('x1', 'fun')]);
    expect(await count('rule_suggestions')).toBe(1);
    expect((await suggestions())[0]).toMatchObject({ confirmations: 1, evidence: '["x1"]' });
    const audit = await env.DB.prepare(
      "SELECT before, after FROM audit_log WHERE change_set_id = ?1 AND entity = 'transactions' ORDER BY id",
    )
      .bind(id)
      .all();
    expect(audit.results).toEqual([
      { before: '{"category_id":null}', after: '{"category_id":"food"}' },
      { before: '{"category_id":"food"}', after: '{"category_id":"fun"}' },
    ]);
    await revertChangeSet(scope, id, 'owner');
    expect(await count('rule_suggestions')).toBe(0);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id = 'x1'").first(),
    ).toEqual({ category_id: null });
  });

  it('serializes competing parallel generations without equal priorities', async () => {
    const scope = await scopeFor();
    await Promise.all([
      applyChanges(scope, meta, [correction('x1'), correction('x2')]),
      applyChanges(scope, meta, [correction('x3', 'fun'), correction('x4', 'fun')]),
    ]);
    const rules = await loadRules(scope);
    expect(rules).toHaveLength(2);
    expect(new Set(rules.map((r) => r.priority)).size).toBe(2);
    expect(await count('change_sets')).toBe(2);
  });

  it('does not offer or accept a retracted suggestion with no remaining evidence', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    const old = (await suggestions())[0]!;
    await applyChanges(scope, meta, [correction('x1', 'fun')]);
    await expect(decideSuggestion(scope, old.id, 'owner', true)).rejects.toThrow();
  });

  it('normalizes learned identities exactly like matching, including diacritics', async () => {
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name = CASE id WHEN 'x1' THEN 'Kavárna Test' ELSE 'KAVARNA TEST' END WHERE id IN ('x1', 'x2')",
    ).run();
    await applyChanges(await scopeFor(), meta, [correction('x1'), correction('x2')]);
    expect(await count('rule_suggestions')).toBe(1);
    expect((await suggestions())[0]).toMatchObject({ confirmations: 2, status: 'accepted' });
  });

  it('escapes counterparty markup and does not treat prototype names as translation keys', async () => {
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name = '<script>alert(1)</script>' WHERE id IN ('x1', 'x3')",
    ).run();
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name = 'constructor' WHERE id IN ('x2', 'x4')",
    ).run();
    await applyChanges(await scopeFor(), meta, [correction('x1'), correction('x2')]);
    const response = await app.request(
      `${BASE}/t/t1/ke-schvaleni`,
      { headers: { cookie: await cookie() } },
      env,
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('&#60;script&#62;');
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('constructor');
  });

  it('applies and reverts 500 user corrections together with their internal learning', async () => {
    const scope = await scopeFor();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 500)
      INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name)
      SELECT p || i, 't1', 'a1', p || i, '2026-01-01', -100, 'Obchod ' || i FROM n
      CROSS JOIN (SELECT 'bulk-' AS p UNION ALL SELECT 'history-')`,
    ).run();
    const operations = Array.from({ length: 500 }, (_, i) => correction(`bulk-${i + 1}`));
    const id = await proposeChanges(scope, { ...meta, source: 'mcp' }, operations);
    await applyProposed(scope, id, 'owner');
    expect(await count('rule_suggestions')).toBe(500);
    expect(await count('audit_log')).toBe(1000);
    await revertChangeSet(scope, id, 'owner');
    expect(await count('rule_suggestions')).toBe(0);
    expect(
      (
        await env.DB.prepare(
          "SELECT count(*) AS n FROM transactions WHERE id LIKE 'bulk-%' AND category_id IS NOT NULL",
        ).first()
      )?.n,
    ).toBe(0);
    await expect(applyChanges(scope, meta, [...operations, correction('x1')])).rejects.toThrow(
      /max 500/,
    );
  }, 15_000);
});

describe('additive learning migration', () => {
  it('preserves a legacy proposal and manual rule while adding conservative defaults', async () => {
    await env.DB.prepare(
      'CREATE TABLE legacy_suggestions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, conditions TEXT NOT NULL, actions TEXT NOT NULL, origin_transaction_id TEXT, confirmations INTEGER NOT NULL, status TEXT NOT NULL, rule_id TEXT, created_at TEXT)',
    ).run();
    await env.DB.prepare(
      'CREATE TABLE legacy_rules (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT, priority INTEGER)',
    ).run();
    try {
      await env.DB.prepare(
        "INSERT INTO legacy_suggestions (id, tenant_id, conditions, actions, confirmations, status) VALUES ('old', 't1', '{}', '{}', 9, 'pending')",
      ).run();
      await env.DB.prepare("INSERT INTO legacy_rules VALUES ('manual', 't1', 'Ruční', 10)").run();
      const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith('0013_'))!;
      for (const query of migration.queries) {
        await env.DB.prepare(
          query
            .replaceAll('rule_suggestions', 'legacy_suggestions')
            .replaceAll('ALTER TABLE rules', 'ALTER TABLE legacy_rules'),
        ).run();
      }
      expect(
        await env.DB.prepare('SELECT confirmations, evidence FROM legacy_suggestions').first(),
      ).toEqual({ confirmations: 9, evidence: '[]' });
      expect(
        await env.DB.prepare('SELECT name, priority, learned FROM legacy_rules').first(),
      ).toEqual({ name: 'Ruční', priority: 10, learned: 0 });
      await expect(
        env.DB.prepare("UPDATE legacy_suggestions SET evidence = '{}' WHERE id = 'old'").run(),
      ).rejects.toThrow();
    } finally {
      await env.DB.prepare('DROP TABLE legacy_suggestions').run();
      await env.DB.prepare('DROP TABLE legacy_rules').run();
    }
  });
});

describe('learned fill-only classification', () => {
  it('keeps a later manual type and recurrence while filling missing category', async () => {
    await env.DB.prepare(
      'INSERT INTO rules (id, tenant_id, name, priority, conditions, actions) VALUES (\'manual\', \'t1\', \'Kategorie\', 10, \'{"counterparty":"obchod"}\', \'{"categoryId":"food","type":"expense","recurrence":"monthly"}\')',
    ).run();
    const scope = await scopeFor();
    await applyChanges(
      scope,
      meta,
      ['x1', 'x2'].map((id) => ({
        action: 'update',
        entity: 'transactions',
        id,
        values: { recurrence: 'quarterly' },
      })),
    );
    await applyChanges(scope, meta, [
      {
        action: 'update',
        entity: 'transactions',
        id: 'x3',
        values: { type: 'extraordinary', recurrence: 'yearly' },
      },
    ]);
    await classifyUnclassified(scope, 'owner');
    expect(
      await env.DB.prepare(
        "SELECT person_id, category_id, type, recurrence FROM transactions WHERE id = 'x3'",
      ).first(),
    ).toEqual({
      person_id: null,
      category_id: 'food',
      type: 'extraordinary',
      recurrence: 'yearly',
    });
    expect(
      await env.DB.prepare(
        "SELECT person_id, category_id, type, recurrence FROM transactions WHERE id = 'x4'",
      ).first(),
    ).toEqual({ person_id: null, category_id: 'food', type: 'expense', recurrence: 'quarterly' });
  });

  it('does not rewrite a learned recurrence-only match or count hits without new values', async () => {
    const scope = await scopeFor();
    await applyChanges(
      scope,
      meta,
      ['x1', 'x2'].map((id) => ({
        action: 'update',
        entity: 'transactions',
        id,
        values: { recurrence: 'quarterly' },
      })),
    );
    expect(await classifyUnclassified(scope, 'owner')).toMatchObject({ classified: 3 });
    const audit = await count('audit_log');
    const changeSets = await count('change_sets');
    const stats = await env.DB.prepare('SELECT hits, last_matched_at FROM rules').first();
    expect(await classifyUnclassified(scope, 'owner')).toMatchObject({
      classified: 0,
      changeSetIds: [],
    });
    expect(await count('audit_log')).toBe(audit);
    expect(await count('change_sets')).toBe(changeSets);
    expect(await env.DB.prepare('SELECT hits, last_matched_at FROM rules').first()).toEqual(stats);
  });

  it('retains the overwrite behavior of a winning manual rule but ignores its legacy person', async () => {
    await env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p2', 't1', 'Karel Testový')",
    ).run();
    await env.DB.prepare(
      "UPDATE transactions SET person_id = 'p2', type = 'extraordinary', recurrence = 'yearly' WHERE id = 'x3'",
    ).run();
    await env.DB.prepare(
      'INSERT INTO rules (id, tenant_id, name, priority, conditions, actions) VALUES (\'manual\', \'t1\', \'Ruční pravidlo\', 10, \'{"counterparty":"obchod"}\', \'{"categoryId":"food","personId":"p1","type":"expense","recurrence":"monthly"}\')',
    ).run();
    await classifyUnclassified(await scopeFor(), 'owner');
    expect(
      await env.DB.prepare(
        "SELECT person_id, category_id, type, recurrence FROM transactions WHERE id = 'x3'",
      ).first(),
    ).toEqual({ person_id: 'p2', category_id: 'food', type: 'expense', recurrence: 'monthly' });
  });

  it('skips a legacy person-only rule without marking the movement as classified', async () => {
    await env.DB.prepare(
      "INSERT INTO rules (id, tenant_id, name, priority, conditions, actions) VALUES ('legacy', 't1', 'Starší', 10, '{\"counterparty\":\"obchod\"}', '{\"personId\":\"p1\"}')",
    ).run();
    expect(await classifyUnclassified(await scopeFor(), 'owner')).toMatchObject({
      classified: 0,
    });
    expect(
      await env.DB.prepare(
        'SELECT count(*) AS n FROM transactions WHERE person_id IS NOT NULL OR classified_by IS NOT NULL',
      ).first('n'),
    ).toBe(0);
    expect(await env.DB.prepare('SELECT hits FROM rules').first('hits')).toBe(0);
  });
});

describe('learned variable-symbol specificity', () => {
  it('does not shadow a manual rule for another variable symbol', async () => {
    await env.DB.prepare(
      "UPDATE transactions SET vs = CASE WHEN id IN ('x1', 'x2') THEN '00202' WHEN id = 'x3' THEN '00101' ELSE '202' END WHERE id IN ('x1', 'x2', 'x3', 'x4')",
    ).run();
    await env.DB.prepare(
      'INSERT INTO rules (id, tenant_id, name, priority, conditions, actions) VALUES (\'manual-vs-a\', \'t1\', \'Platby A\', 10, \'{"accountId":"a1","direction":"out","counterpartyExact":"obchod test","vs":"101"}\', \'{"recurrence":"monthly"}\')',
    ).run();
    const scope = await scopeFor();
    await applyChanges(
      scope,
      meta,
      ['x1', 'x2'].map((id) => ({
        action: 'update',
        entity: 'transactions',
        id,
        values: { recurrence: 'yearly' },
      })),
    );
    await classifyUnclassified(scope, 'owner');
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id = 'x3'").first(),
    ).toEqual({ recurrence: 'monthly' });
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id = 'x4'").first(),
    ).toEqual({ recurrence: 'yearly' });
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id = 'x5'").first(),
    ).toEqual({ recurrence: null });
  });

  it('groups the same nonzero symbol with leading zeros into one proof set', async () => {
    await env.DB.prepare(
      "UPDATE transactions SET vs = CASE WHEN id = 'x1' THEN '000123' WHEN id = 'x2' THEN '123' WHEN id = 'x3' THEN '00123' ELSE '124' END WHERE id IN ('x1', 'x2', 'x3', 'x4')",
    ).run();
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1'), correction('x2')]);
    const rows = await suggestions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ confirmations: 2, status: 'accepted' });
    expect(JSON.parse(rows[0]!.conditions).vs).toBe('123');
    await classifyUnclassified(scope, 'owner');
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id = 'x3'").first(),
    ).toEqual({ category_id: 'food' });
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id = 'x4'").first(),
    ).toEqual({ category_id: null });
  });

  it('limits missing or zero symbols to missing or zero symbols', async () => {
    await env.DB.prepare(
      "UPDATE transactions SET vs = CASE WHEN id = 'x2' THEN '000' WHEN id = 'x3' THEN '101' WHEN id = 'x4' THEN '0' ELSE NULL END WHERE id IN ('x1', 'x2', 'x3', 'x4', 'x5')",
    ).run();
    const scope = await scopeFor();
    await applyChanges(
      scope,
      meta,
      ['x1', 'x2'].map((id) => ({
        action: 'update',
        entity: 'transactions',
        id,
        values: { recurrence: 'yearly' },
      })),
    );
    await classifyUnclassified(scope, 'owner');
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id = 'x3'").first(),
    ).toEqual({ recurrence: null });
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id = 'x4'").first(),
    ).toEqual({ recurrence: 'yearly' });
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id = 'x5'").first(),
    ).toEqual({ recurrence: 'yearly' });
    expect(JSON.parse((await suggestions())[0]!.conditions).vs).toBe('0');
  });

  it('guards the original symbol when the import source changes concurrently', async () => {
    const scope = await scopeFor();
    const source = await scope
      .prepare("SELECT * FROM transactions WHERE tenant_id = ?1 AND id = 'x1'")
      .first<Record<string, unknown>>();
    const plan = await planLearning(scope, [{ before: source!, values: { category_id: 'food' } }]);
    await env.DB.prepare("UPDATE transactions SET vs = '101' WHERE id = 'x1'").run();
    await expect(
      scope.batch(plan.snapshots.map((snapshot) => snapshotGuard(scope, snapshot))),
    ).rejects.toThrow(/NOT NULL/);
    expect(await count('rule_suggestions')).toBe(0);
  });
});

describe('learning only from repeated payments', () => {
  it('does not propose a rule for a counterparty or symbol seen only once on the account', async () => {
    await env.DB.prepare(
      "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name, vs) VALUES ('card1', 't1', 'a1', 'card1', '2026-03-01', -300, 'Karta**1234*', NULL), ('vs1', 't1', 'a1', 'vs1', '2026-03-02', -300, 'Obchod Test', '777')",
    ).run();
    const scope = await scopeFor();
    await applyChanges(scope, meta, [
      correction('card1'),
      correction('different'),
      correction('vs1'),
    ]);
    expect(await count('rule_suggestions')).toBe(0);
    await applyChanges(scope, meta, [correction('x1')]);
    expect((await suggestions()).map((r) => r.status)).toEqual(['pending']);
  });
  it('rejects pending one-off suggestions in one undoable change set and keeps repeated ones', async () => {
    const scope = await scopeFor();
    await applyChanges(scope, meta, [correction('x1')]);
    await env.DB.prepare(
      'INSERT INTO rule_suggestions (tenant_id, id, conditions, actions, confirmations, evidence, origin_transaction_id) VALUES (\'t1\', \'learned-old\', \'{"accountId":"a2","counterpartyExact":"obchod test","direction":"out","vs":"0"}\', \'{"categoryId":"food"}\', 1, \'["different"]\', \'different\')',
    ).run();
    const result = await rejectOneOffSuggestions(scope, 'owner');
    expect(result.rejected).toBe(1);
    const rows = await suggestions();
    expect(rows.find((r) => r.id === 'learned-old')!.status).toBe('rejected');
    expect(rows.find((r) => r.id !== 'learned-old')!.status).toBe('pending');
    await revertChangeSet(scope, result.changeSetIds[0]!, 'owner');
    expect((await suggestions()).find((r) => r.id === 'learned-old')!.status).toBe('pending');
    await expect(rejectOneOffSuggestions(await scopeFor('member'), 'member')).rejects.toThrow();
  });
  it('offers the bulk rejection to the owner on the approvals page', async () => {
    await applyChanges(await scopeFor(), meta, [correction('x1')]);
    const page = await app.request(
      `${BASE}/t/t1/ke-schvaleni`,
      { headers: { cookie: await cookie() } },
      env,
    );
    expect(await page.text()).toContain('/t/t1/pravidla/navrhy-jednorazove/odmitnout');
    const member = await app.request(
      `${BASE}/t/t1/ke-schvaleni`,
      { headers: { cookie: await cookie('member') } },
      env,
    );
    expect(await member.text()).not.toContain('navrhy-jednorazove');
  });
});
