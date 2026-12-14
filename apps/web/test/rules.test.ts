import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { revertChangeSet } from '../src/changes';
import {
  classify,
  classifyUnclassified,
  RuleError,
  validateRule,
  type Rule,
  type TxForRules,
} from '../src/rules';
import { listMemberships, TenantScope } from '../src/tenancy';

const tx = (over: Partial<TxForRules> = {}): TxForRules => ({
  id: 'x',
  account_id: 'a1',
  amount: -45000,
  counterparty_name: 'Potraviny Testovací s.r.o.',
  counterparty_account: '000000-1234567890/0000',
  vs: '0012345',
  message: 'Nákup kartou',
  ...over,
});

const rule = (
  id: string,
  priority: number,
  conditions: Rule['conditions'],
  actions: Rule['actions'] = { categoryId: 'c' },
): Rule => ({
  id,
  priority,
  conditions,
  actions,
});

describe('rule matching', () => {
  it('matches text without case and diacritics', () => {
    expect(classify([rule('r', 1, { counterparty: 'POTRAVINY testovaci' })], tx())?.id).toBe('r');
    expect(classify([rule('r', 1, { keyword: 'nakup' })], tx())?.id).toBe('r');
    expect(classify([rule('r', 1, { keyword: 'lékárna' })], tx())).toBeNull();
  });

  it('combines conditions with AND', () => {
    const r = rule('r', 1, { counterparty: 'potraviny', direction: 'in' });
    expect(classify([r], tx())).toBeNull();
    expect(classify([r], tx({ amount: 100 }))?.id).toBe('r');
  });

  it('compares VS without leading zeros, amount ranges and accounts', () => {
    expect(classify([rule('r', 1, { vs: '12345' })], tx())?.id).toBe('r');
    expect(classify([rule('r', 1, { amountMin: -50000, amountMax: -40000 })], tx())?.id).toBe('r');
    expect(classify([rule('r', 1, { amountMax: -50000 })], tx())).toBeNull();
    expect(
      classify([rule('r', 1, { counterpartyAccount: '000000-1234567890/0000' })], tx())?.id,
    ).toBe('r');
    expect(classify([rule('r', 1, { accountId: 'a2' })], tx())).toBeNull();
  });

  it('matches regex patterns, transaction kind and bank category', () => {
    const t = tx({
      kind: 'Platba kartou',
      bank_category: 'Restaurants & cafés',
      message: 'KAVÁRNA U ROHU',
    });
    expect(classify([rule('r', 1, { pattern: 'kav[aá]rn|bistro' })], t)?.id).toBe('r');
    expect(classify([rule('r', 1, { pattern: '\\bpotraviny\\b' })], t)?.id).toBe('r');
    expect(classify([rule('r', 1, { pattern: '^lidl' })], t)).toBeNull();
    expect(classify([rule('r', 1, { kind: 'platba kartou' })], t)?.id).toBe('r');
    expect(classify([rule('r', 1, { bankCategory: 'Restaurants & cafés' })], t)?.id).toBe('r');
    expect(() => validateRule({ pattern: '(' }, { categoryId: 'c' })).toThrow(/invalid pattern/);
  });

  it('takes the first rule by priority', () => {
    const rules = [
      rule('specific', 10, { vs: '12345' }),
      rule('generic', 100, { direction: 'out' }),
    ];
    expect(classify(rules, tx())?.id).toBe('specific');
    expect(classify(rules, tx({ vs: null }))?.id).toBe('generic');
  });

  it('validates rule definitions', () => {
    expect(() => validateRule({}, { categoryId: 'c' })).toThrow(RuleError);
    expect(() => validateRule({ foo: 'x' }, { categoryId: 'c' })).toThrow(/unknown condition/);
    expect(() => validateRule({ amountMin: '5' }, { categoryId: 'c' })).toThrow(/invalid value/);
    expect(() => validateRule({ vs: '1' }, {})).toThrow(/action/);
    expect(() => validateRule({ direction: 'up' }, { type: 'expense' })).toThrow(/direction/);
    expect(() => validateRule({ vs: '1' }, { categoryId: 'c', personId: 'p' })).toThrow(
      /vlastník účtu/,
    );
    expect(validateRule({ vs: '1' }, { categoryId: 'c' })).toEqual({
      conditions: { vs: '1' },
      actions: { categoryId: 'c' },
    });
  });
});

describe('classifying stored transactions', () => {
  beforeEach(async () => {
    for (const t of [
      'audit_log',
      'change_sets',
      'transactions',
      'rules',
      'categories',
      'accounts',
      'memberships',
      'tenants',
      'sessions',
      'users',
    ]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email) VALUES ('owner', 'o@example.com')"),
      env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A')"),
      env.DB.prepare(
        "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner')",
      ),
      env.DB.prepare("INSERT INTO accounts (id, tenant_id, name) VALUES ('a1', 't1', 'Běžný')"),
      env.DB.prepare(
        "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('food', 't1', 'Potraviny', 'expense'), ('salary', 't1', 'Mzda', 'income')",
      ),
      env.DB.prepare(
        `INSERT INTO rules (id, tenant_id, name, priority, conditions, actions) VALUES
          ('r-food', 't1', 'Potraviny', 10, '{"counterparty":"potraviny"}', '{"categoryId":"food","type":"expense"}'),
          ('r-salary', 't1', 'Mzda', 20, '{"keyword":"mzda","direction":"in"}', '{"categoryId":"salary","type":"income","recurrence":"monthly"}')`,
      ),
      env.DB.prepare(
        `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name, message, category_id, classified_by) VALUES
          ('t-food', 't1', 'a1', 'k1', '2026-11-01', -45000, 'Potraviny Testovací', NULL, NULL, NULL),
          ('t-salary', 't1', 'a1', 'k2', '2026-11-10', 5000000, 'Zaměstnavatel', 'Mzda 11/2026', NULL, NULL),
          ('t-other', 't1', 'a1', 'k3', '2026-11-11', -999, 'Neznámý', NULL, NULL, NULL),
          ('t-user', 't1', 'a1', 'k4', '2026-11-12', -100, 'Potraviny Testovací', NULL, NULL, 'user')`,
      ),
    ]);
  });

  async function scope() {
    return new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
  }

  it('classifies, counts hits and can be reverted', async () => {
    const s = await scope();
    const result = await classifyUnclassified(s, 'owner');
    expect(result).toMatchObject({ examined: 3, classified: 2 });

    const rows = await env.DB.prepare(
      'SELECT id, category_id, type, recurrence, rule_id, classified_by FROM transactions ORDER BY id',
    ).all();
    expect(rows.results).toEqual([
      {
        id: 't-food',
        category_id: 'food',
        type: 'expense',
        recurrence: null,
        rule_id: 'r-food',
        classified_by: 'rule',
      },
      {
        id: 't-other',
        category_id: null,
        type: null,
        recurrence: null,
        rule_id: null,
        classified_by: null,
      },
      {
        id: 't-salary',
        category_id: 'salary',
        type: 'income',
        recurrence: 'monthly',
        rule_id: 'r-salary',
        classified_by: 'rule',
      },
      {
        id: 't-user',
        category_id: null,
        type: null,
        recurrence: null,
        rule_id: null,
        classified_by: 'user',
      },
    ]);
    const hits = await env.DB.prepare('SELECT id, hits FROM rules ORDER BY id').all();
    expect(hits.results).toEqual([
      { id: 'r-food', hits: 1 },
      { id: 'r-salary', hits: 1 },
    ]);

    await revertChangeSet(s, result.changeSetIds[0]!, 'owner');
    const after = await env.DB.prepare(
      "SELECT category_id FROM transactions WHERE id = 't-food'",
    ).first();
    expect(after).toEqual({ category_id: null });
  });

  it('does nothing when no rule matches', async () => {
    await env.DB.prepare('UPDATE rules SET enabled = 0').run();
    const result = await classifyUnclassified(await scope(), 'owner');
    expect(result).toEqual({ examined: 3, classified: 0, changeSetIds: [] });
  });
});
