import { applyChanges, MAX_OPERATIONS, type Operation } from './changes';
import type { TenantScope } from './tenancy';
import { categoryFitsAmount } from './category-direction';

export type Conditions = {
  counterparty?: string;
  counterpartyExact?: string;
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
  /** Jen u starších pravidel; nová ho nepřijmou a při aplikaci se ignoruje. */
  personId?: string;
  recurrence?: string;
};

export type Rule = {
  id: string;
  priority: number;
  conditions: Conditions;
  actions: Actions;
  learned?: boolean;
};

export type TxForRules = {
  id: string;
  account_id: string;
  amount: number;
  counterparty_name: string | null;
  counterparty_account: string | null;
  vs: string | null;
  message: string | null;
  type?: string | null;
  recurrence?: string | null;
  recurrence_source?: string | null;
  kind?: string | null;
  bank_category?: string | null;
};

const CONDITION_KEYS = new Set<keyof Conditions>([
  'counterparty',
  'counterpartyExact',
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
const ACTION_COLUMNS: Record<Exclude<keyof Actions, 'personId'>, string> = {
  categoryId: 'category_id',
  type: 'type',
  recurrence: 'recurrence',
};

export class RuleError extends Error {}

export const RULE_PERSON_ERROR =
  'Pravidlo nemůže nastavovat osobu: osobu bankovního pohybu určuje vlastník účtu.';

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
    if (k === 'personId') throw new RuleError(RULE_PERSON_ERROR);
    if (!(k in ACTION_COLUMNS)) throw new RuleError(`unknown action ${k}`);
    if (typeof v !== 'string' || v === '') throw new RuleError(`invalid value of ${k}`);
  }
  return { conditions: conditions as Conditions, actions: actions as Actions };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function normalizeRuleText(value: string | null | undefined): string {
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
  if (
    c.counterpartyExact !== undefined &&
    normalizeRuleText(tx.counterparty_name) !== normalizeRuleText(c.counterpartyExact)
  )
    return false;
  if (
    c.counterparty !== undefined &&
    !normalizeRuleText(tx.counterparty_name).includes(normalizeRuleText(c.counterparty))
  )
    return false;
  if (c.kind !== undefined && normalizeRuleText(tx.kind) !== normalizeRuleText(c.kind))
    return false;
  if (
    c.bankCategory !== undefined &&
    normalizeRuleText(tx.bank_category) !== normalizeRuleText(c.bankCategory)
  )
    return false;
  if (
    c.pattern !== undefined &&
    !regex(c.pattern).test(`${tx.counterparty_name ?? ''} ${tx.message ?? ''} ${tx.kind ?? ''}`)
  ) {
    return false;
  }
  if (c.keyword !== undefined) {
    const haystack = `${normalizeRuleText(tx.counterparty_name)} ${normalizeRuleText(tx.message)}`;
    if (!haystack.includes(normalizeRuleText(c.keyword))) return false;
  }
  return true;
}

/** První ruční shodu doplňují jen naučená pravidla s vyšší předností. */
export function classify(rules: Rule[], tx: TxForRules): Rule | null {
  const overrides: Rule[] = [];
  let base: Rule | null = null;
  for (const rule of rules) {
    if (!matches(rule, tx)) continue;
    if (rule.learned) overrides.push(rule);
    else {
      base = rule;
      break;
    }
  }
  if (overrides.length === 0) return base;
  const actions: Actions = { ...base?.actions };
  for (let i = overrides.length - 1; i >= 0; i--) Object.assign(actions, overrides[i]!.actions);
  return { ...overrides[0]!, actions };
}

export async function loadRules(scope: TenantScope): Promise<Rule[]> {
  const rows = await scope
    .prepare(
      `SELECT r.id, r.priority, r.conditions, r.actions, (r.learned = 1 OR EXISTS (SELECT 1 FROM rule_suggestions s WHERE s.tenant_id = r.tenant_id AND s.rule_id = r.id)) AS learned FROM rules r WHERE r.tenant_id = ?1 AND r.enabled = 1 AND (json_extract(r.actions,'$.categoryId') IS NULL OR EXISTS(SELECT 1 FROM categories c WHERE c.tenant_id=r.tenant_id AND c.id=json_extract(r.actions,'$.categoryId') AND c.archived=0)) ORDER BY r.priority, r.created_at, r.id`,
    )
    .all<{ id: string; priority: number; conditions: string; actions: string; learned: number }>();
  return rows.results.map((r) => ({
    id: r.id,
    priority: r.priority,
    conditions: JSON.parse(r.conditions) as Conditions,
    actions: JSON.parse(r.actions) as Actions,
    learned: r.learned === 1,
  }));
}

export const REAPPLY_DESCRIPTION = 'Pravidla použitá znovu';

export type ClassifyResult = { examined: number; classified: number; changeSetIds: string[] };

/**
 * Zařadí transakce bez kategorie, které nezařadil člověk. Změny jdou jako sady změn
 * (auditní log, dají se vrátit); u pravidel se počítá počet použití.
 */
export async function classifyUnclassified(
  scope: TenantScope,
  userId: string | null,
): Promise<ClassifyResult> {
  return runRules(scope, userId, false);
}

/**
 * Pustí pravidla znovu na nezařazené pohyby i na pohyby, které dřív zařadilo pravidlo, takže
 * nové nebo přeřazené pravidlo opraví starší zařazení. Ruční, MCP, importní a spárované
 * zařazení nemění; zapisuje jen skutečné změny.
 */
export async function reapplyRules(
  scope: TenantScope,
  userId: string | null,
): Promise<ClassifyResult> {
  return runRules(scope, userId, true);
}

type TxRow = TxForRules & { category_id?: string | null; rule_id?: string | null };

async function runRules(
  scope: TenantScope,
  userId: string | null,
  reapply: boolean,
): Promise<ClassifyResult> {
  const rules = await loadRules(scope);
  const where = reapply
    ? "pair_id IS NULL AND (classified_by = 'rule' OR (classified_by IS NULL AND category_id IS NULL))"
    : "category_id IS NULL AND (classified_by IS NULL OR classified_by = 'rule')";
  const txs = await scope
    .prepare(
      `SELECT id, account_id, amount, counterparty_name, counterparty_account, vs, message, kind, bank_category, type, recurrence, recurrence_source, category_id, rule_id FROM transactions
       WHERE tenant_id = ?1 AND ${where}
         AND NOT EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.tenant_id = ?1 AND sp.transaction_id = transactions.id)
       ORDER BY booked_at, id`,
    )
    .all<TxRow>();

  const directions = new Map(
    (
      await scope
        .prepare('SELECT id, direction FROM categories WHERE tenant_id = ?1')
        .all<{ id: string; direction: string }>()
    ).results.map((c) => [c.id, c.direction]),
  );
  const ops: Operation[] = [];
  const hits = new Map<string, number>();
  for (const tx of txs.results) {
    const rule = classify(rules, tx);
    if (!rule) continue;
    const values: Record<string, unknown> = {};
    let misfit = false;
    for (const [key, column] of Object.entries(ACTION_COLUMNS)) {
      const v = rule.actions[key as keyof Actions];
      if (v === undefined) continue;
      // A learned rule fills gaps only; a detected recurrence is a weaker estimate and yields to it.
      if (
        rule.learned &&
        column !== 'category_id' &&
        tx[column as 'type' | 'recurrence'] != null &&
        !(column === 'recurrence' && tx.recurrence_source === 'detected')
      )
        continue;
      // A category that does not fit the sign is skipped; the transaction stays unclassified.
      if (column === 'category_id' && !categoryFitsAmount(directions.get(v), tx.amount)) {
        misfit = true;
        continue;
      }
      values[column] = v;
    }
    if (Object.keys(values).length === 0 || (reapply && misfit)) continue;
    if (
      reapply &&
      tx.rule_id === rule.id &&
      Object.entries(values).every(([k, v]) => tx[k as keyof TxRow] === v)
    )
      continue;
    Object.assign(values, { rule_id: rule.id, classified_by: 'rule' });
    ops.push({ action: 'update', entity: 'transactions', id: tx.id, values });
    hits.set(rule.id, (hits.get(rule.id) ?? 0) + 1);
  }

  const changeSetIds: string[] = [];
  for (let i = 0; i < ops.length; i += MAX_OPERATIONS) {
    changeSetIds.push(
      await applyChanges(
        scope,
        {
          source: 'system',
          userId,
          description: reapply ? REAPPLY_DESCRIPTION : 'Zařazení podle pravidel',
        },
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
