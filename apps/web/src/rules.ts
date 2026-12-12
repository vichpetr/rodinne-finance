import { applyChanges, MAX_OPERATIONS, type Operation } from './changes';
import type { TenantScope } from './tenancy';

export type Conditions = {
  counterparty?: string;
  counterpartyAccount?: string;
  vs?: string;
  keyword?: string;
  pattern?: string;
  kind?: string;
  bankCategory?: string;
  amountMin?: number;
  amountMax?: number;
  accountId?: string;
  direction?: 'in' | 'out';
};

export type Actions = {
  categoryId?: string;
  type?: string;
  personId?: string;
  recurrence?: string;
};

export type Rule = { id: string; priority: number; conditions: Conditions; actions: Actions };

export type TxForRules = {
  id: string;
  account_id: string;
  amount: number;
  counterparty_name: string | null;
  counterparty_account: string | null;
  vs: string | null;
  message: string | null;
  kind?: string | null;
  bank_category?: string | null;
};

const CONDITION_KEYS = new Set<keyof Conditions>([
  'counterparty',
  'counterpartyAccount',
  'vs',
  'keyword',
  'pattern',
  'kind',
  'bankCategory',
  'amountMin',
  'amountMax',
  'accountId',
  'direction',
]);
const ACTION_COLUMNS: Record<keyof Actions, string> = {
  categoryId: 'category_id',
  type: 'type',
  personId: 'person_id',
  recurrence: 'recurrence',
};

export class RuleError extends Error {}

export function validateRule(
  conditions: unknown,
  actions: unknown,
): { conditions: Conditions; actions: Actions } {
  if (!isObject(conditions) || Object.keys(conditions).length === 0) {
    throw new RuleError('rule needs at least one condition');
  }
  for (const [k, v] of Object.entries(conditions)) {
    if (!CONDITION_KEYS.has(k as keyof Conditions)) throw new RuleError(`unknown condition ${k}`);
    const numeric = k === 'amountMin' || k === 'amountMax';
    if (numeric ? !Number.isInteger(v) : typeof v !== 'string' || v.trim() === '') {
      throw new RuleError(`invalid value of ${k}`);
    }
  }
  if (typeof conditions.pattern === 'string') {
    try {
      new RegExp(conditions.pattern, 'iu');
    } catch {
      throw new RuleError('invalid pattern');
    }
  }
  if (
    conditions.direction !== undefined &&
    !['in', 'out'].includes(conditions.direction as string)
  ) {
    throw new RuleError('direction must be in or out');
  }
  if (!isObject(actions) || Object.keys(actions).length === 0) {
    throw new RuleError('rule needs at least one action');
  }
  for (const [k, v] of Object.entries(actions)) {
    if (!(k in ACTION_COLUMNS)) throw new RuleError(`unknown action ${k}`);
    if (typeof v !== 'string' || v === '') throw new RuleError(`invalid value of ${k}`);
  }
  return { conditions: conditions as Conditions, actions: actions as Actions };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function norm(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();
}

export function normAccount(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/\s/g, '')
    .replace(/^0+-/, '')
    .replace(/^(\d+)-0*/, '$1-');
}

const regexCache = new Map<string, RegExp>();
function regex(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, 'iu');
    regexCache.set(pattern, re);
  }
  return re;
}

export function matches(rule: Rule, tx: TxForRules): boolean {
  const c = rule.conditions;
  if (c.accountId !== undefined && tx.account_id !== c.accountId) return false;
  if (c.direction === 'in' && tx.amount <= 0) return false;
  if (c.direction === 'out' && tx.amount >= 0) return false;
  if (c.amountMin !== undefined && tx.amount < c.amountMin) return false;
  if (c.amountMax !== undefined && tx.amount > c.amountMax) return false;
  if (c.vs !== undefined && (tx.vs ?? '').replace(/^0+/, '') !== c.vs.replace(/^0+/, ''))
    return false;
  if (
    c.counterpartyAccount !== undefined &&
    normAccount(tx.counterparty_account) !== normAccount(c.counterpartyAccount)
  ) {
    return false;
  }
  if (c.counterparty !== undefined && !norm(tx.counterparty_name).includes(norm(c.counterparty)))
    return false;
  if (c.kind !== undefined && norm(tx.kind) !== norm(c.kind)) return false;
  if (c.bankCategory !== undefined && norm(tx.bank_category) !== norm(c.bankCategory)) return false;
  if (
    c.pattern !== undefined &&
    !regex(c.pattern).test(`${tx.counterparty_name ?? ''} ${tx.message ?? ''} ${tx.kind ?? ''}`)
  ) {
    return false;
  }
  if (c.keyword !== undefined) {
    const haystack = `${norm(tx.counterparty_name)} ${norm(tx.message)}`;
    if (!haystack.includes(norm(c.keyword))) return false;
  }
  return true;
}

/** Pravidla seřazená podle priority (nižší číslo dřív); vyhrává první shoda. */
export function classify(rules: Rule[], tx: TxForRules): Rule | null {
  return rules.find((r) => matches(r, tx)) ?? null;
}

export async function loadRules(scope: TenantScope): Promise<Rule[]> {
  const rows = await scope
    .prepare(
      'SELECT id, priority, conditions, actions FROM rules WHERE tenant_id = ?1 AND enabled = 1 ORDER BY priority, created_at, id',
    )
    .all<{ id: string; priority: number; conditions: string; actions: string }>();
  return rows.results.map((r) => ({
    id: r.id,
    priority: r.priority,
    conditions: JSON.parse(r.conditions) as Conditions,
    actions: JSON.parse(r.actions) as Actions,
  }));
}

export type ClassifyResult = { examined: number; classified: number; changeSetIds: string[] };

/**
 * Zařadí transakce bez kategorie, které nezařadil člověk. Změny jdou jako sady změn
 * (auditní log, dají se vrátit); u pravidel se počítá počet použití.
 */
export async function classifyUnclassified(
  scope: TenantScope,
  userId: string | null,
): Promise<ClassifyResult> {
  const rules = await loadRules(scope);
  const txs = await scope
    .prepare(
      `SELECT id, account_id, amount, counterparty_name, counterparty_account, vs, message, kind, bank_category FROM transactions
       WHERE tenant_id = ?1 AND category_id IS NULL AND (classified_by IS NULL OR classified_by = 'rule')
       ORDER BY booked_at, id`,
    )
    .all<TxForRules>();

  const ops: Operation[] = [];
  const hits = new Map<string, number>();
  for (const tx of txs.results) {
    const rule = classify(rules, tx);
    if (!rule) continue;
    const values: Record<string, unknown> = { rule_id: rule.id, classified_by: 'rule' };
    for (const [key, column] of Object.entries(ACTION_COLUMNS)) {
      const v = rule.actions[key as keyof Actions];
      if (v !== undefined) values[column] = v;
    }
    ops.push({ action: 'update', entity: 'transactions', id: tx.id, values });
    hits.set(rule.id, (hits.get(rule.id) ?? 0) + 1);
  }

  const changeSetIds: string[] = [];
  for (let i = 0; i < ops.length; i += MAX_OPERATIONS) {
    changeSetIds.push(
      await applyChanges(
        scope,
        { source: 'system', userId, description: 'Zařazení podle pravidel' },
        ops.slice(i, i + MAX_OPERATIONS),
      ),
    );
  }
  if (hits.size) {
    await scope.batch(
      [...hits].map(([id, n]) =>
        scope.prepare(
          "UPDATE rules SET hits = hits + ?3, last_matched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE tenant_id = ?1 AND id = ?2",
          id,
          n,
        ),
      ),
    );
  }
  return { examined: txs.results.length, classified: ops.length, changeSetIds };
}
