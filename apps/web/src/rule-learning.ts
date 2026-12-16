import { applyChanges, MAX_OPERATIONS, type Operation } from './changes';
import {
  classify,
  loadRules,
  matches,
  normAccount,
  normalizeRuleText,
  validateRule,
  type Actions,
  type Conditions,
  type Rule,
  type TxForRules,
} from './rules';
import type { TenantScope } from './tenancy';
import { ruleCategoryFits } from './category-direction';

type Row = Record<string, unknown>;
export type Correction = { before: Row; values: Row };
export type Snapshot =
  | {
      entity: 'transactions' | 'rule_suggestions' | 'change_sets' | 'categories';
      id: string;
      values: Row;
    }
  | { entity: 'rule_priority'; minimum: number | null };
export type Suggestion = {
  id: string;
  conditions: string;
  actions: string;
  origin_transaction_id: string | null;
  confirmations: number;
  status: 'pending' | 'accepted' | 'rejected';
  rule_id: string | null;
  evidence: string;
};

const FIELDS = {
  category_id: 'categoryId',
  type: 'type',
  recurrence: 'recurrence',
} as const;
const SNAPSHOT_FIELDS = [
  ...Object.keys(FIELDS),
  'account_id',
  'amount',
  'vs',
  'counterparty_name',
  'counterparty_account',
];

export class LearningError extends Error {}
export const LEARNING_DIRECTION_ERROR =
  'Kategorie návrhu nesedí ke směru pohybů, ze kterých vznikl. Návrh odmítněte nebo nejdřív upravte použitelnost kategorie.';

export function suggestionForCorrection(
  correction: Correction,
): { conditions: Conditions; actions: Actions } | null {
  const { before, values } = correction;
  if (!Object.keys(FIELDS).some((key) => key in values && (before[key] ?? null) !== values[key]))
    return null;
  const amount = before.amount;
  if (typeof before.account_id !== 'string' || typeof amount !== 'number' || amount === 0)
    return null;
  const account =
    typeof before.counterparty_account === 'string' ? normAccount(before.counterparty_account) : '';
  const name =
    typeof before.counterparty_name === 'string' ? normalizeRuleText(before.counterparty_name) : '';
  const validAccount = /^(?:\d{1,6}-)?\d{2,10}\/\d{4}$|^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(
    account,
  );
  const validName =
    name.length >= 3 &&
    /\p{L}/u.test(name) &&
    !['neznámý', 'neznamy', 'unknown', 'platba kartou', 'banka', 'poplatek'].includes(name);
  if (!validAccount && !validName) return null;
  const conditions: Conditions = {
    accountId: before.account_id,
    direction: amount > 0 ? 'in' : 'out',
    vs: (typeof before.vs === 'string' ? before.vs : '').replace(/^0+/, '') || '0',
  };
  if (validAccount) conditions.counterpartyAccount = account;
  if (validName) conditions.counterpartyExact = name;
  const actions: Actions = {};
  for (const [column, key] of Object.entries(FIELDS)) {
    const value = values[column];
    if (typeof value === 'string' && value !== '') actions[key as keyof Actions] = value;
  }
  if (Object.keys(actions).length === 0) return null;
  return validateRule(conditions, actions);
}

function canonical(value: unknown): string {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return JSON.stringify(
      Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))),
    );
  }
  return JSON.stringify(value);
}
function signature(conditions: unknown, actions: unknown): string {
  return `${canonical(conditions)}:${canonical(actions)}`;
}
export async function learningIdentity(
  tenantId: string,
  conditions: unknown,
  actions: unknown,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${tenantId}:${signature(conditions, actions)}`),
    ),
  );
  return 'learned-' + [...digest].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function evidence(row: Suggestion): string[] {
  const parsed: unknown = JSON.parse(row.evidence);
  if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== 'string'))
    throw new LearningError('Neplatná evidence návrhu');
  return [
    ...new Set(
      parsed.length
        ? (parsed as string[])
        : row.origin_transaction_id
          ? [row.origin_transaction_id]
          : [],
    ),
  ];
}
function snapshot(row: Suggestion): Snapshot {
  const { id, ...values } = row;
  return { entity: 'rule_suggestions', id, values };
}

export function snapshotGuard(scope: TenantScope, expected: Snapshot): D1PreparedStatement {
  // The NOT NULL constraint rolls back the batch when the snapshot has changed.
  if (expected.entity === 'rule_priority')
    return scope.prepare(
      `INSERT INTO rule_suggestions (tenant_id, id, conditions, actions, confirmations)
     SELECT ?1, ?2, '{}', '{}', NULL WHERE (SELECT min(priority) FROM rules WHERE tenant_id = ?1) IS NOT ?3`,
      crypto.randomUUID(),
      expected.minimum,
    );
  const entries = Object.entries(expected.values);
  return scope.prepare(
    `INSERT INTO rule_suggestions (tenant_id, id, conditions, actions, confirmations)
     SELECT ?1, ?2, '{}', '{}', NULL WHERE NOT EXISTS (
       SELECT 1 FROM ${expected.entity} WHERE tenant_id = ?1 AND id = ?3
       ${entries.map(([key], i) => `AND ${key} IS ?${i + 4}`).join(' ')}
     )`,
    crypto.randomUUID(),
    expected.id,
    ...entries.map(([, value]) => value),
  );
}

async function validateReferences(
  scope: TenantScope,
  conditions: Conditions,
  actions: Actions,
): Promise<void> {
  for (const [id, table, active] of [
    [conditions.accountId, 'accounts', ''],
    [actions.categoryId, 'categories', ' AND archived = 0'],
  ] as const) {
    if (
      id &&
      !(await scope
        .prepare(`SELECT 1 FROM ${table} WHERE tenant_id = ?1 AND id = ?2${active}`, id)
        .first())
    )
      throw new LearningError('Návrh odkazuje na neplatný účet nebo kategorii');
  }
  if (actions.categoryId) {
    const category = await scope
      .prepare(
        'SELECT direction FROM categories WHERE tenant_id = ?1 AND id = ?2',
        actions.categoryId,
      )
      .first<{ direction: string }>();
    if (!ruleCategoryFits(conditions, category?.direction))
      throw new LearningError(LEARNING_DIRECTION_ERROR);
  }
  if (
    actions.type &&
    ![
      'income',
      'expense',
      'internal_transfer',
      'investment',
      'extraordinary',
      'tenant_transfer',
    ].includes(actions.type)
  )
    throw new LearningError('Neplatný typ pohybu');
  if (
    actions.recurrence &&
    !['one_off', 'monthly', 'quarterly', 'yearly', 'irregular'].includes(actions.recurrence)
  )
    throw new LearningError('Neplatná pravidelnost');
}

async function nextRulePriority(
  scope: TenantScope,
): Promise<{ priority: number; snapshot: Snapshot }> {
  const row = await scope
    .prepare('SELECT min(priority) AS priority FROM rules WHERE tenant_id = ?1')
    .first<{ priority: number | null }>();
  const minimum = row?.priority ?? null;
  const priority = minimum === null ? 100 : minimum - 1;
  if (!Number.isSafeInteger(priority))
    throw new LearningError('Prioritu pravidla nelze bezpečně určit');
  return { priority, snapshot: { entity: 'rule_priority', minimum } };
}

function conflicts(a: Actions, b: Actions): boolean {
  return Object.keys(a).some(
    (key) => key in b && a[key as keyof Actions] !== b[key as keyof Actions],
  );
}

export async function planLearning(
  scope: TenantScope,
  corrections: Correction[],
): Promise<{ operations: Operation[]; snapshots: Snapshot[] }> {
  const active = corrections.filter(({ before, values }) =>
    Object.keys(FIELDS).some((key) => key in values && (before[key] ?? null) !== values[key]),
  );
  if (active.length === 0) return { operations: [], snapshots: [] };
  const candidates = new Map<
    string,
    { definition: { conditions: Conditions; actions: Actions }; transactions: string[]; id: string }
  >();
  for (const correction of active) {
    const definition = suggestionForCorrection(correction);
    if (!definition) continue;
    const key = signature(definition.conditions, definition.actions);
    let candidate = candidates.get(key);
    if (!candidate) {
      candidate = {
        definition,
        transactions: [],
        id: await learningIdentity(scope.tenantId, definition.conditions, definition.actions),
      };
      candidates.set(key, candidate);
    }
    candidate.transactions.push(correction.before.id as string);
  }
  const stored = await scope
    .prepare(
      `SELECT id, conditions, actions, origin_transaction_id, confirmations, status, rule_id, evidence FROM rule_suggestions
     WHERE tenant_id = ?1 AND (id IN (SELECT value FROM json_each(?2)) OR id NOT LIKE 'learned-%'
       OR (status = 'pending' AND (conditions IN (SELECT value FROM json_each(?3))
         OR origin_transaction_id IN (SELECT value FROM json_each(?4))
         OR EXISTS (SELECT 1 FROM json_each(evidence) WHERE value IN (SELECT value FROM json_each(?4))))))`,
      JSON.stringify([...candidates.values()].map((c) => c.id)),
      JSON.stringify([...candidates.values()].map((c) => canonical(c.definition.conditions))),
      JSON.stringify(active.map((c) => c.before.id)),
    )
    .all<Suggestion>();
  const original = new Map(stored.results.map((row) => [row.id, row]));
  const working = new Map(stored.results.map((row) => [row.id, { ...row }]));
  const touched = new Set<string>();
  const changedTransactions = new Map(active.map((c) => [c.before.id as string, c]));
  let matchingRules: Rule[] | undefined;
  let priorityPlan: Awaited<ReturnType<typeof nextRulePriority>> | undefined;
  let acceptedCount = 0;
  let history: TxForRules[] | undefined;
  const operations: Operation[] = [];
  const snapshots: Snapshot[] = active.map(({ before }) => ({
    entity: 'transactions',
    id: before.id as string,
    values: Object.fromEntries(SNAPSHOT_FIELDS.map((key) => [key, before[key] ?? null])),
  }));
  for (const row of working.values()) {
    if (row.status !== 'pending') continue;
    const known = evidence(row);
    const previousActions = JSON.parse(row.actions) as Actions;
    const remaining = known.filter((id) => {
      const correction = changedTransactions.get(id);
      if (!correction) return true;
      return !Object.entries(FIELDS).some(
        ([column, key]) =>
          column in correction.values &&
          (correction.before[column] ?? null) !== correction.values[column] &&
          key in previousActions &&
          previousActions[key] !== correction.values[column],
      );
    });
    if (known.length !== remaining.length) {
      row.evidence = JSON.stringify(remaining);
      row.confirmations = remaining.length;
      row.origin_transaction_id = remaining[0] ?? null;
      touched.add(row.id);
    }
  }
  for (const [key, candidate] of candidates) {
    const matches = [...working.values()].filter(
      (row) => signature(JSON.parse(row.conditions), JSON.parse(row.actions)) === key,
    );
    if (matches.some((row) => row.status === 'rejected') || matches.length > 1) continue;
    let row = matches[0];
    if (row?.status === 'accepted') {
      matchingRules ??= await loadRules(scope);
      const source = active.find((correction) =>
        candidate.transactions.includes(correction.before.id as string),
      )!.before;
      const effective = classify(matchingRules, source as unknown as TxForRules)?.actions ?? {};
      if (
        !Object.entries(candidate.definition.actions).some(
          ([key, value]) => effective[key as keyof Actions] !== value,
        )
      )
        continue;
      row.status = 'pending';
      row.confirmations = 0;
      row.evidence = '[]';
      row.origin_transaction_id = null;
    }
    if (!row) {
      history ??= await learningHistory(
        scope,
        [...candidates.values()].map((c) => c.definition.conditions.accountId!),
      );
      if (!repeats(history, candidate.definition.conditions)) continue;
      row = {
        id: candidate.id,
        conditions: canonical(candidate.definition.conditions),
        actions: canonical(candidate.definition.actions),
        origin_transaction_id: null,
        confirmations: 0,
        status: 'pending',
        rule_id: null,
        evidence: '[]',
      };
      working.set(row.id, row);
    }
    const ids = [...new Set([...evidence(row), ...candidate.transactions])];
    row.evidence = JSON.stringify(ids);
    row.origin_transaction_id = ids[0] ?? null;
    row.confirmations = ids.length;
    const conflicting =
      [...working.values()].some(
        (other) =>
          other.id !== row.id &&
          other.status === 'pending' &&
          evidence(other).length > 0 &&
          canonical(JSON.parse(other.conditions)) === canonical(candidate.definition.conditions) &&
          conflicts(JSON.parse(other.actions) as Actions, candidate.definition.actions),
      ) ||
      [...candidates.values()].some(
        (other) =>
          other !== candidate &&
          canonical(other.definition.conditions) === canonical(candidate.definition.conditions) &&
          conflicts(other.definition.actions, candidate.definition.actions),
      );
    if (ids.length >= 2 && !conflicting) {
      const ruleId = row.rule_id ? `rule-${crypto.randomUUID()}` : `rule-${row.id}`;
      priorityPlan ??= await nextRulePriority(scope);
      if (acceptedCount === 0) snapshots.push(priorityPlan.snapshot);
      const priority = priorityPlan.priority - acceptedCount++;
      if (!Number.isSafeInteger(priority))
        throw new LearningError('Prioritu pravidla nelze bezpečně určit');
      operations.push({
        action: 'insert',
        entity: 'rules',
        values: {
          id: ruleId,
          name: 'Naučené pravidlo',
          conditions: row.conditions,
          actions: row.actions,
          priority,
          enabled: 1,
          learned: 1,
        },
      });
      row.status = 'accepted';
      row.rule_id = ruleId;
    }
    touched.add(row.id);
  }
  for (const id of touched) {
    const row = working.get(id)!;
    const values = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'id'));
    const before = original.get(id);
    if (before) {
      snapshots.push(snapshot(before));
      operations.push({ action: 'update', entity: 'rule_suggestions', id, values });
    } else operations.push({ action: 'insert', entity: 'rule_suggestions', values: row });
  }
  return { operations, snapshots };
}

/** Nejmenší počet pohybů, které musí podmínky návrhu pokrýt, aby šlo o opakovanou platbu. */
export const LEARNING_MIN_MATCHES = 2;

/** Pohyby účtů, ze kterých se učí, pro ověření, že se protistrana opakuje. */
export async function learningHistory(
  scope: TenantScope,
  accountIds: string[],
): Promise<TxForRules[]> {
  return (
    await scope
      .prepare(
        `SELECT t.id, t.account_id, t.amount, t.counterparty_name, t.counterparty_account, t.vs, t.message,
           t.kind, t.bank_category
         FROM json_each(?2) j CROSS JOIN transactions t
         WHERE t.tenant_id = ?1 AND t.account_id = j.value`,
        JSON.stringify([...new Set(accountIds)]),
      )
      .all<TxForRules>()
  ).results;
}

/** Návrh pravidla vzniká jen z opakované platby: podmínky musí sedět aspoň na dva pohyby v historii účtu. */
export function repeats(history: TxForRules[], conditions: Conditions): boolean {
  const rule: Rule = { id: 'learning', priority: 0, conditions, actions: {} };
  let n = 0;
  for (const tx of history) if (matches(rule, tx) && ++n >= LEARNING_MIN_MATCHES) return true;
  return false;
}

/**
 * Odmítne čekající návrhy, jejichž podmínky sedí na méně než dva pohyby (jednorázová platba, karta či VS jednoho
 * pohybu). Vrací ID sad změn; každá jde vrátit jako celek.
 */
export async function rejectOneOffSuggestions(
  scope: TenantScope,
  userId: string,
): Promise<{ rejected: number; changeSetIds: string[] }> {
  scope.require('transactions', 'write');
  const pending = (
    await scope
      .prepare(
        `SELECT id, conditions, actions, origin_transaction_id, confirmations, status, rule_id, evidence FROM rule_suggestions
         WHERE tenant_id = ?1 AND status = 'pending' ORDER BY id`,
      )
      .all<Suggestion>()
  ).results;
  const parsed = pending.map((row) => {
    try {
      return { row, conditions: JSON.parse(row.conditions) as Conditions };
    } catch {
      return { row, conditions: null };
    }
  });
  const history = await learningHistory(
    scope,
    parsed.flatMap((p) =>
      typeof p.conditions?.accountId === 'string' ? [p.conditions.accountId] : [],
    ),
  );
  const oneOff = parsed.filter(
    (p) =>
      p.conditions && typeof p.conditions.accountId === 'string' && !repeats(history, p.conditions),
  );
  const changeSetIds: string[] = [];
  for (let i = 0; i < oneOff.length; i += MAX_OPERATIONS) {
    const chunk = oneOff.slice(i, i + MAX_OPERATIONS);
    changeSetIds.push(
      await applyChanges(
        scope,
        { source: 'ui', userId, description: 'Odmítnutí návrhů pravidel z jednorázových plateb' },
        chunk.map(({ row }) => ({
          action: 'update',
          entity: 'rule_suggestions',
          id: row.id,
          values: { status: 'rejected', rule_id: null },
        })),
        chunk.map(({ row }) => snapshot(row)),
      ),
    );
  }
  return { rejected: oneOff.length, changeSetIds };
}

export function isLearningRace(error: unknown): boolean {
  return (
    error instanceof Error &&
    /(?:NOT NULL constraint failed: rule_suggestions\.confirmations|UNIQUE constraint failed: (?:rule_suggestions|rules)\.(?:tenant_id, (?:rule_suggestions|rules)\.)?id)/.test(
      error.message,
    )
  );
}

export async function decideSuggestion(
  scope: TenantScope,
  id: string,
  userId: string,
  accept: boolean,
): Promise<string> {
  scope.require('transactions', 'write');
  const row = await scope
    .prepare(
      'SELECT id, conditions, actions, origin_transaction_id, confirmations, status, rule_id, evidence FROM rule_suggestions WHERE tenant_id = ?1 AND id = ?2',
      id,
    )
    .first<Suggestion>();
  if (!row || row.status !== 'pending' || (accept && evidence(row).length === 0))
    throw new LearningError('Návrh už není k potvrzení');
  const operations: Operation[] = [];
  const expected: Snapshot[] = [snapshot(row)];
  let ruleId: string | null = null;
  if (accept) {
    const definition = validateRule(JSON.parse(row.conditions), JSON.parse(row.actions));
    await validateReferences(scope, definition.conditions, definition.actions);
    ruleId = row.rule_id ? `rule-${crypto.randomUUID()}` : `rule-${row.id}`;
    const priority = await nextRulePriority(scope);
    expected.push(priority.snapshot);
    operations.push({
      action: 'insert',
      entity: 'rules',
      values: {
        id: ruleId,
        name: 'Potvrzené naučené pravidlo',
        conditions: row.conditions,
        actions: row.actions,
        priority: priority.priority,
        enabled: 1,
        learned: 1,
      },
    });
  }
  operations.push({
    action: 'update',
    entity: 'rule_suggestions',
    id,
    values: { status: accept ? 'accepted' : 'rejected', rule_id: ruleId },
  });
  return applyChanges(
    scope,
    {
      source: 'ui',
      userId,
      description: accept ? 'Potvrzení návrhu pravidla' : 'Odmítnutí návrhu pravidla',
    },
    operations,
    expected,
  );
}
