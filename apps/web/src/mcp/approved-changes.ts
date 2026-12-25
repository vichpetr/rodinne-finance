import { documentParts } from '../splits/document';
import { CATALOG_POLICY } from '../catalog/policy';
import { proposeCatalogUndo } from '../catalog/undo';
import { DOCUMENT_POLICY } from '../document-policy';
import { NETWORTH_POLICY } from '../networth/policy';
import { CONTRACTS_POLICY } from '../contracts/policy';
import { GUARDIANSHIP_POLICY } from '../guardianship/policy';
import { CHANGE_POLICIES } from '../investment-policy';
import { flowSourceConflict, isFlowSourceViolation } from '../investments/flow-source';
import { SUBSCRIPTION_POLICY } from '../subscriptions/policy';
import { touchesOtherTenant } from '../subscriptions/external';
import {
  applyProposed,
  CategoryDirectionError,
  ChangeError,
  DerivedPersonError,
  proposeChanges,
  rejectProposed,
  revertChangeSet,
  type ChangeReview,
  type ChangeSnapshot,
  type Operation,
  type Row,
} from '../changes';
import type { TenantScope } from '../tenancy';
import { TenantAccessError } from '../tenancy';
import { LearningError } from '../rule-learning';
import { typeForCategory } from '../transactions';
import {
  cleanNote,
  loadSplitTx,
  partsOf,
  planSplit,
  SPLIT_LOCKED,
  SplitError,
  templateParts,
} from '../splits/domain';
import {
  categoryFitsAmount,
  DIRECTION_MISMATCH,
  RULE_DIRECTION_MISMATCH,
  ruleCategoryFits,
} from '../category-direction';
import { minor, paged, pagination, type PageInput } from './read-common';
import { ToolError } from './tools';
import {
  checkedRule,
  opaqueId,
  patchJson,
  validateProposal,
  type ProposalInput,
} from './write-validation';

export const APPROVAL_POLICY = 'mcp_classification_v1';
const TX_COLUMNS = [
  'category_id',
  'type',
  'recurrence',
  'pair_id',
  'rule_id',
  'classified_by',
  'account_id',
  'booked_at',
  'currency',
  'amount',
  'counterparty_name',
  'counterparty_account',
  'vs',
];
const RULE_COLUMNS = ['name', 'priority', 'enabled', 'conditions', 'actions', 'learned'];
const bad = () => new ToolError('Návrh odkazuje na neplatný, cizí nebo neaktivní záznam.');
export function requireOwner(scope: TenantScope): void {
  if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
}
function snapshot(entity: string, id: string, row: Row): ChangeSnapshot {
  return {
    entity,
    id,
    values: Object.fromEntries(
      Object.entries(row).filter(([key]) => key !== 'id' && key !== 'oversized'),
    ),
  };
}
function projection(columns: string[]) {
  const numeric = new Set(['amount', 'priority', 'enabled', 'learned', 'active', 'archived']);
  const texts = columns.filter((col) => !numeric.has(col));
  const limit = (col: string) => (col === 'conditions' || col === 'actions' ? 8192 : 1000);
  return `id, ${columns.map((col) => (numeric.has(col) ? col : `CASE WHEN length(${col}) > ${limit(col)} THEN NULL ELSE ${col} END AS ${col}`)).join(', ')},
    max(${texts.map((col) => `coalesce(length(${col}) > ${limit(col)},0)`).join(', ')},0) AS oversized`;
}
async function readTargets(scope: TenantScope, input: ProposalInput) {
  const requests = new Map<string, { entity: string; id: string; columns: string[] }>();
  for (const op of input.operations) {
    if (op.kind === 'classify_transaction' || op.kind === 'split_transaction')
      requests.set(`transactions:${op.transactionId}`, {
        entity: 'transactions',
        id: op.transactionId,
        columns: TX_COLUMNS,
      });
    if (op.kind === 'edit_rule')
      requests.set(`rules:${op.ruleId}`, { entity: 'rules', id: op.ruleId, columns: RULE_COLUMNS });
  }
  const entries = [...requests.entries()];
  const read = entries.length
    ? await scope.batch(
        entries.map(([, r]) =>
          scope.prepare(
            `SELECT ${projection(r.columns)} FROM ${r.entity} WHERE tenant_id = ?1 AND id = ?2`,
            r.id,
          ),
        ),
      )
    : [];
  return new Map(
    entries.map(([key], i) => {
      const row = read[i]!.results[0] as Row | undefined;
      if (!row) throw bad();
      if (row.oversized) throw new ToolError('Kontext záznamu přesahuje bezpečný limit náhledu.');
      return [key, row];
    }),
  );
}
export async function proposeApproved(
  scope: TenantScope,
  userId: string | null,
  input: unknown,
  source: 'mcp' | 'ui' = 'mcp',
): Promise<string> {
  requireOwner(scope);
  scope.require('transactions', 'write');
  const parsed = await validateProposal(input);
  const original = await readTargets(scope, parsed);
  const virtual = new Map([...original].map(([key, row]) => [key, { ...row }]));
  const refs = new Map<
    string,
    { entity: string; id: string; columns: string[]; active: boolean }
  >();
  const reference = (entity: string, id: unknown, active = true) => {
    if (typeof id !== 'string' || !id) return;
    opaqueId(id);
    refs.set(`${entity}:${id}`, {
      entity,
      id,
      active: active || (refs.get(`${entity}:${id}`)?.active ?? false),
      columns:
        entity === 'categories'
          ? ['name', 'kind', 'archived', 'direction']
          : entity === 'persons'
            ? ['name', 'active']
            : ['name', 'closed_at', 'owner_person_id'],
    });
  };
  for (const [key, row] of original) {
    if (key.startsWith('transactions:')) {
      reference('accounts', row.account_id, false);
      reference('categories', row.category_id, false);
    } else {
      const conditions = patchJson(String(row.conditions), undefined);
      const actions = patchJson(String(row.actions), undefined);
      reference('accounts', conditions.accountId, false);
      reference('categories', actions.categoryId, false);
    }
  }
  const referenceCategories = new Map([...original].map(([key, row]) => [key, row.category_id]));
  const splitTargets = parsed.operations.flatMap((op) =>
    op.kind === 'split_transaction' ? [op.transactionId] : [],
  );
  const classified = parsed.operations.flatMap((op) =>
    op.kind === 'classify_transaction' ? [op.transactionId] : [],
  );
  if (
    new Set(splitTargets).size !== splitTargets.length ||
    splitTargets.some((id) => classified.includes(id))
  )
    throw new ToolError(
      'Rozdělovaný pohyb smí být v jednom návrhu jen jednou a bez další klasifikace.',
    );
  for (const op of parsed.operations) {
    if (op.kind === 'split_transaction') continue;
    if (op.kind === 'classify_transaction') {
      reference('categories', op.changes.categoryId);
      const key = `transactions:${op.transactionId}`;
      if (Object.hasOwn(op.changes, 'categoryId'))
        referenceCategories.set(key, op.changes.categoryId);
      if (op.changes.type !== undefined) reference('categories', referenceCategories.get(key));
    } else {
      const previous = op.kind === 'edit_rule' ? virtual.get(`rules:${op.ruleId}`)! : undefined;
      if (previous?.learned)
        throw new ToolError('Tento nástroj upravuje pouze ručně spravovaná pravidla.');
      const definition =
        op.kind === 'create_rule'
          ? checkedRule(op.conditions, op.actions)
          : checkedRule(
              patchJson(String(previous!.conditions), op.changes.conditionsPatch),
              patchJson(String(previous!.actions), op.changes.actionsPatch),
            );
      reference('accounts', definition.conditions.accountId);
      reference('categories', definition.actions.categoryId);
      if (previous) {
        previous.conditions = JSON.stringify(definition.conditions);
        previous.actions = JSON.stringify(definition.actions);
      }
    }
  }
  const referenceRows = refs.size
    ? await scope.batch(
        [...refs.values()].map((r) =>
          scope.prepare(
            `SELECT ${projection(r.columns)} FROM ${r.entity} WHERE tenant_id = ?1 AND id = ?2`,
            r.id,
          ),
        ),
      )
    : [];
  const known = new Map(
    [...refs].map(([key, r], index) => {
      const row = referenceRows[index]!.results[0] as Row | undefined;
      if (!row) {
        if (r.active) throw bad();
        return [key, undefined];
      }
      if (
        row.oversized ||
        (r.active &&
          (row.archived === 1 ||
            row.active === 0 ||
            (r.entity === 'accounts' && row.closed_at !== null)))
      )
        throw bad();
      return [key, row];
    }),
  );
  const expected = [...original].map(([key, row]) =>
    snapshot(key.slice(0, key.indexOf(':')), String(row.id), row),
  );
  for (const [key, r] of refs) {
    const row = known.get(key);
    // Direction is rechecked at apply; undo of a set must still restore a historical category.
    if (row) {
      const guarded = snapshot(r.entity, r.id, row);
      if (r.entity === 'categories') delete guarded.values!.direction;
      expected.push(guarded);
    }
  }
  const ops: Operation[] = [];
  const txState = new Map([...original].map(([key, row]) => [key, { ...row }]));
  const split = await partsOf(
    scope,
    parsed.operations.flatMap((op) =>
      op.kind === 'classify_transaction' ? [op.transactionId] : [],
    ),
  );
  for (const op of parsed.operations) {
    if (op.kind === 'split_transaction') {
      const { ops: splitOps, expected: splitExpected } = await proposedSplit(scope, op);
      ops.push(...splitOps);
      expected.push(...splitExpected);
    } else if (op.kind === 'classify_transaction') {
      const current = txState.get(`transactions:${op.transactionId}`)!;
      minor(current.amount as number);
      const values: Row = {};
      const columns = {
        categoryId: 'category_id',
        type: 'type',
        recurrence: 'recurrence',
      };
      for (const [key, column] of Object.entries(columns))
        if (Object.hasOwn(op.changes, key))
          values[column] = op.changes[key as keyof typeof columns];
      const categoryId = Object.hasOwn(values, 'category_id')
        ? values.category_id
        : current.category_id;
      const category = categoryId ? known.get(`categories:${categoryId}`) : undefined;
      if (
        values.category_id &&
        values.category_id !== current.category_id &&
        !categoryFitsAmount(category?.direction, current.amount as number)
      )
        throw new ToolError(`${DIRECTION_MISMATCH} Pohyb ${op.transactionId}.`);
      if (values.category_id && values.category_id !== current.category_id)
        values.type = typeForCategory(
          String(category!.kind),
          Object.hasOwn(values, 'type')
            ? (values.type as string | null)
            : (current.type as string | null),
        );
      if (
        Object.hasOwn(op.changes, 'type') &&
        category &&
        typeForCategory(String(category.kind), op.changes.type ?? null) !== op.changes.type
      )
        throw new ToolError(
          'Zvolený typ neodpovídá kategorii. Zvolte odpovídající typ nebo kategorii vymažte.',
        );
      const changed = Object.fromEntries(
        Object.entries(values).filter(([key, v]) => (current[key] ?? null) !== v),
      );
      if (
        split.has(op.transactionId) &&
        (Object.hasOwn(changed, 'category_id') || Object.hasOwn(changed, 'type'))
      )
        throw new ToolError(`${SPLIT_LOCKED} Pohyb ${op.transactionId}.`);
      if (Object.keys(changed).length) {
        changed.rule_id = null;
        changed.classified_by = changed.category_id === null ? null : 'mcp';
        Object.assign(current, changed);
        ops.push({
          action: 'update',
          entity: 'transactions',
          id: op.transactionId,
          values: changed,
        });
      } else {
        // A no-op remains one reviewed user operation without resetting provenance or learning.
        ops.push({
          action: 'update',
          entity: 'transactions',
          id: op.transactionId,
          values: { ...values },
        });
      }
    } else {
      const previous = op.kind === 'edit_rule' ? txState.get(`rules:${op.ruleId}`)! : undefined;
      const definition =
        op.kind === 'create_rule'
          ? checkedRule(op.conditions, op.actions)
          : checkedRule(
              patchJson(String(previous!.conditions), op.changes.conditionsPatch),
              patchJson(String(previous!.actions), op.changes.actionsPatch),
            );
      if (definition.actions.categoryId) {
        const category = known.get(`categories:${definition.actions.categoryId}`)!;
        const categoryChanged =
          op.kind === 'create_rule' || Object.hasOwn(op.changes.actionsPatch ?? {}, 'categoryId');
        const explicitType =
          op.kind === 'create_rule'
            ? op.actions.type !== undefined
            : Object.hasOwn(op.changes.actionsPatch ?? {}, 'type');
        const inferred = typeForCategory(String(category.kind), definition.actions.type ?? null);
        if (explicitType && inferred !== definition.actions.type)
          throw new ToolError('Typ pravidla neodpovídá zvolené kategorii.');
        if (categoryChanged && !explicitType && inferred) definition.actions.type = inferred;
        if (
          (categoryChanged || (op.kind === 'edit_rule' && op.changes.conditionsPatch)) &&
          !ruleCategoryFits(definition.conditions, category.direction)
        )
          throw new ToolError(RULE_DIRECTION_MISMATCH);
      }
      if (op.kind === 'create_rule')
        ops.push({
          action: 'insert',
          entity: 'rules',
          values: {
            id: crypto.randomUUID(),
            name: op.name,
            priority: op.priority ?? 100,
            enabled: Number(op.enabled ?? true),
            conditions: JSON.stringify(definition.conditions),
            actions: JSON.stringify(definition.actions),
            learned: 0,
          },
        });
      else {
        const values: Row = {};
        for (const key of ['name', 'priority', 'enabled'] as const)
          if (op.changes[key] !== undefined)
            values[key] = key === 'enabled' ? Number(op.changes[key]) : op.changes[key];
        if (op.changes.conditionsPatch) values.conditions = JSON.stringify(definition.conditions);
        if (op.changes.actionsPatch) values.actions = JSON.stringify(definition.actions);
        Object.assign(previous!, values);
        ops.push({ action: 'update', entity: 'rules', id: op.ruleId, values });
      }
    }
  }
  try {
    return await proposeChanges(
      scope,
      { source, userId, description: parsed.reason },
      ops,
      expected,
      APPROVAL_POLICY,
    );
  } catch (error) {
    if (error instanceof CategoryDirectionError) throw new ToolError(error.message);
    if (
      error instanceof ChangeError ||
      (error instanceof Error && /constraint/i.test(error.message))
    )
      throw new ToolError(
        'Návrh nelze bezpečně uložit: kontext se změnil nebo je náhled příliš velký. Zmenšete sadu a vytvořte nový návrh. Obchodní data se nezměnila.',
      );
    throw error;
  }
}

/** Konkrétní části rozdělení z MCP návrhu; ověření stejné jako v UI (docs/splits.md). */
async function proposedSplit(
  scope: TenantScope,
  op: Extract<ProposalInput['operations'][number], { kind: 'split_transaction' }>,
) {
  try {
    const tx = await loadSplitTx(scope, op.transactionId);
    if (!tx) throw bad();
    const current = (await partsOf(scope, [tx.id])).get(tx.id) ?? [];
    const from = op.fromDocument;
    const input = from
      ? await documentParts(scope, tx, {
          documentId: from.documentId,
          itemCategories: new Map(from.items.map((i) => [i.position, i.categoryId])),
          kindCategories: {
            ...(from.tipCategoryId ? { tip: from.tipCategoryId } : {}),
            ...(from.deliveryCategoryId ? { delivery: from.deliveryCategoryId } : {}),
            ...(from.feeCategoryId ? { fee: from.feeCategoryId } : {}),
            ...(from.depositCategoryId ? { deposit: from.depositCategoryId } : {}),
          },
        })
      : op.templateId
        ? await templateParts(scope, tx, op.templateId)
        : (op.parts ?? []).map((p) => ({
            categoryId: p.categoryId,
            amount: minor(p.amountMinor)!,
            note: cleanNote(p.note),
          }));
    const planned = await planSplit(scope, tx, current, input);
    if (!planned)
      throw new ToolError(`Rozdělení pohybu ${op.transactionId} je beze změny; návrh nic nemění.`);
    // Náhled musí platbu identifikovat (datum, účet, protistrana); snapshot to zároveň hlídá při schválení.
    const parent = planned.expected.find((s) => s.entity === 'transactions' && s.id === tx.id)!;
    parent.values = {
      ...parent.values,
      account_id: tx.account_id,
      booked_at: tx.booked_at,
      counterparty_name: tx.counterparty_name,
    };
    const account = await scope
      .prepare('SELECT name FROM accounts WHERE tenant_id = ?1 AND id = ?2', tx.account_id)
      .first<{ name: string }>();
    if (account)
      planned.expected.push({
        entity: 'accounts',
        id: tx.account_id,
        values: { name: account.name },
      });
    return planned;
  } catch (error) {
    if (error instanceof SplitError)
      throw new ToolError(`${error.message} Pohyb ${op.transactionId}.`);
    throw error;
  }
}

export type ApprovedSet = {
  id: string;
  status: string;
  source: string;
  author_user_id: string | null;
  description: string | null;
  created_at: string;
  applied_at: string | null;
  reverted_at: string | null;
  decided_by: string | null;
  decided_at: string | null;
  review: string;
  operations: string;
};
/** MCP nečte ani neuvidí v seznamu sady s účtem či pohybem jiné rodiny; úplný náhled je jen v aplikaci. */
export type PreviewChannel = 'mcp' | 'ui';
const FOREIGN_SQL = `EXISTS (SELECT 1 FROM json_each(review, '$.operations') o, json_each(o.value) r
  WHERE r.key IN ('before', 'after') AND r.type = 'object' AND (json_extract(r.value, '$.source_tenant_id') IS NOT NULL
    OR coalesce(json_extract(r.value, '$.transaction_tenant_id'), ?1) <> ?1))
  OR EXISTS (SELECT 1 FROM json_each(review, '$.snapshots') s WHERE json_extract(s.value, '$.entity') = 'subscriptions'
    AND json_extract(s.value, '$.values.source_tenant_id') IS NOT NULL)`;
export async function loadApprovedSet(
  scope: TenantScope,
  id: string,
  channel: PreviewChannel = 'mcp',
): Promise<{ set: ApprovedSet; review: ChangeReview }> {
  requireOwner(scope);
  opaqueId(id);
  const set = await scope
    .prepare(
      `SELECT id,status,source,author_user_id,description,created_at,applied_at,reverted_at,decided_by,decided_at,review,operations
    FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source IN ('mcp','ui') AND json_extract(review,'$.policy') IN (?3,?4,?5,?6,?7,?8,?9,?10)`,
      id,
      APPROVAL_POLICY,
      DOCUMENT_POLICY,
      'mcp_investments_v1',
      CATALOG_POLICY,
      SUBSCRIPTION_POLICY,
      NETWORTH_POLICY,
      CONTRACTS_POLICY,
      GUARDIANSHIP_POLICY,
    )
    .first<ApprovedSet>();
  if (!set)
    throw new ToolError('Schvalovaná sada nebyla nalezena nebo nemá podporovaný bezpečný náhled.');
  const review = JSON.parse(set.review) as ChangeReview;
  if (review.version !== 1 || !Array.isArray(review.operations))
    throw new ToolError('Sada nemá podporovaný bezpečný náhled.');
  if (
    channel === 'mcp' &&
    touchesOtherTenant(scope.tenantId, [
      ...review.operations.flatMap((op) => [op.before, op.after]),
      ...review.snapshots.filter((s) => s.entity === 'subscriptions').map((s) => s.values),
    ])
  )
    throw new ToolError('Schvalovaná sada nebyla nalezena nebo nemá podporovaný bezpečný náhled.');
  const policy = review.policy && CHANGE_POLICIES[review.policy];
  if (!policy) throw new ToolError('Nepodporovaná politika sady.');
  scope.require(policy.module, 'read');
  return { set, review };
}
export const previewPath = (scope: TenantScope, id: string) =>
  `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}`;
function displayValues(row: Row | null): Row | null {
  if (row === null) return null;
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      [
        'conditions',
        'actions',
        'allocations',
        'aliases',
        'fx_evidence',
        'insurance_evidence',
        'evidence',
        'pauses',
        'positions',
      ].includes(key) && typeof value === 'string'
        ? JSON.parse(value)
        : value,
    ]),
  );
}
export async function getApprovedPreview(
  scope: TenantScope,
  id: string,
  args: PageInput = {},
  channel: PreviewChannel = 'mcp',
) {
  const { set, review } = await loadApprovedSet(scope, id, channel);
  const pageArgs = { ...args, limit: args.limit ?? 25 };
  const { limit, offset } = pagination(pageArgs);
  const auditCount = await scope
    .prepare('SELECT count(*) AS n FROM audit_log WHERE tenant_id = ?1 AND change_set_id = ?2', id)
    .first<number>('n');
  const selected = review.operations.slice(offset, offset + limit + 1);
  const items = selected.map((op) => ({
    ...op,
    before: displayValues(op.before),
    after: displayValues(op.after),
    context: displayValues(op.context)!,
  }));

  const wanted = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      wanted.add(value);
    } else if (value && typeof value === 'object')
      for (const nested of Object.values(value)) collect(nested);
  };
  collect(items.slice(0, limit));
  if (review.catalog) collect(review.catalog.mapping.slice(offset, offset + limit));
  const references = review.snapshots
    .filter(
      (s) =>
        [
          'persons',
          'categories',
          'accounts',
          'documents',
          'investment_products',
          'investment_plans',
          'investment_candidates',
          'subscriptions',
          'subscription_participants',
          'networth_assets',
          'loans',
          'rental_properties',
          'contracts',
          'guardianship_lines',
          'guardianship_costs',
        ].includes(s.entity) &&
        s.values !== null &&
        (wanted.has(s.id) || (review.policy === DOCUMENT_POLICY && s.entity === 'accounts')),
    )
    .map((s) => ({
      entity: s.entity,
      id: s.id,
      name: s.values!.name,
      kind: s.values!.kind,
      ...(typeof s.values!.currency === 'string' ? { currency: s.values!.currency } : {}),
    }));
  if (review.policy === DOCUMENT_POLICY)
    for (const op of review.operations) {
      const row = op.after ?? op.before;
      if (
        op.entity === 'documents' &&
        row &&
        wanted.has(op.id) &&
        !references.some((r) => r.entity === 'documents' && r.id === op.id)
      )
        references.push({ entity: 'documents', id: op.id, name: row.name, kind: null });
    }
  const bankReferences =
    (review.policy === 'mcp_investments_v1' ||
      review.policy === SUBSCRIPTION_POLICY ||
      review.policy === NETWORTH_POLICY ||
      review.policy === CONTRACTS_POLICY ||
      review.policy === GUARDIANSHIP_POLICY) &&
    scope.can('transactions', 'read')
      ? review.snapshots
          .filter((s) => s.entity === 'transactions' && s.values !== null && wanted.has(s.id))
          .map((s) => {
            const row = s.values!,
              account = review.snapshots.find(
                (a) => a.entity === 'accounts' && a.id === row.account_id,
              );
            return {
              transactionId: s.id,
              accountName: account?.values?.name ?? row.account_id,
              bookedAt: row.booked_at,
              amountMinor: row.amount,
              currency: row.currency,
              counterpartyName: row.counterparty_name,
              counterpartyAccount: row.counterparty_account,
              vs: row.vs,
              bankReference: row.bank_tx_id,
            };
          })
      : [];
  const splitIds = new Set(
    items.flatMap((op) =>
      op.entity === 'transaction_splits'
        ? [String(op.after?.transaction_id ?? op.before?.transaction_id)]
        : [],
    ),
  );
  const splitPayments = review.snapshots
    .filter(
      (s, i, all) =>
        s.entity === 'transactions' &&
        s.values !== null &&
        splitIds.has(s.id) &&
        all.findIndex((o) => o.entity === s.entity && o.id === s.id) === i,
    )
    .map((s) => {
      const row = s.values!;
      return {
        transactionId: s.id,
        accountName:
          review.snapshots.find((a) => a.entity === 'accounts' && a.id === row.account_id)?.values
            ?.name ?? row.account_id,
        bookedAt: row.booked_at,
        amountMinor: row.amount,
        currency: row.currency,
        counterpartyName: row.counterparty_name,
      };
    });
  const resolvedIds = new Set(
    review.policy === 'mcp_investments_v1'
      ? review.operations.flatMap((op) =>
          op.entity === 'valuations' && typeof op.after?.resolved_sources === 'string'
            ? (JSON.parse(op.after.resolved_sources) as string[])
            : [],
        )
      : [],
  );
  const valuationCandidates = review.snapshots
    .filter(
      (s, i, all) =>
        s.entity === 'valuations' &&
        s.values !== null &&
        resolvedIds.has(s.id) &&
        all.findIndex((o) => o.entity === s.entity && o.id === s.id) === i,
    )
    .map((s) => ({
      valuationId: s.id,
      productId: s.values!.product_id,
      asOf: s.values!.as_of,
      currency: s.values!.currency,
      state: s.values!.state,
      valueMinor: s.values!.value,
      sourceRef: s.values!.source_ref,
      sourceDate: s.values!.source_date,
      origin: s.values!.origin,
      verification: s.values!.verification,
    }));
  return {
    id,
    policy: review.policy,
    module: CHANGE_POLICIES[review.policy!].module,
    status: set.status,
    source: set.source,
    authorUserId: set.author_user_id,
    reason: set.description,
    createdAt: set.created_at,
    appliedAt: set.applied_at,
    revertedAt: set.reverted_at,
    decisionUserId: set.decided_by,
    decidedAt: set.decided_at,
    catalog: review.catalog
      ? {
          ...review.catalog,
          baseline: paged(review.catalog.baseline, pageArgs),
          expected: paged(review.catalog.expected, pageArgs),
          mapping: paged(review.catalog.mapping, pageArgs),
        }
      : null,
    operationCount: review.operations.length,
    units:
      review.policy === 'mcp_investments_v1'
        ? 'native_bank_budget_and_product_minor_units'
        : 'signed_minor_units',
    ruleAmountBoundsCurrency: 'native_transaction_currency',
    previewUrl:
      review.policy === CATALOG_POLICY
        ? `/t/${encodeURIComponent(scope.tenantId)}/kategorie/zmeny/${encodeURIComponent(id)}`
        : previewPath(scope, id),
    auditCount: auditCount ?? 0,
    operations: paged(items, pageArgs),
    transactionReferences:
      review.policy === DOCUMENT_POLICY
        ? review.snapshots
            .filter((s) => s.entity === 'transactions' && s.values !== null && wanted.has(s.id))
            .map((s): Row & { id: string } => ({ ...s.values, id: s.id }))
        : [],
    references,
    bankReferences,
    splitPayments,
    valuationCandidates,
    referencesTruncated: false,
    displayOnly: true,
    requiresExplicitConfirmation: true,
  };
}
export async function listApprovedSets(
  scope: TenantScope,
  args: PageInput & { status?: string } = {},
) {
  requireOwner(scope);
  const { limit, offset } = pagination(args);
  const policies = Object.entries(CHANGE_POLICIES)
    .filter(([, p]) => scope.can(p.module, 'read'))
    .map(([name]) => name);
  const rows = await scope
    .prepare(
      `SELECT id,status,source,author_user_id,description,created_at,json_array_length(operations) AS operation_count,json_extract(review,'$.policy') AS policy
    FROM change_sets WHERE tenant_id = ?1 AND source IN ('mcp','ui') AND json_extract(review,'$.policy') IN (SELECT value FROM json_each(?2))
    AND NOT (${FOREIGN_SQL})
    ${args.status ? 'AND status = ?5' : ''} ORDER BY created_at DESC,id LIMIT ?3 OFFSET ?4`,
      JSON.stringify(policies),
      limit + 1,
      offset,
      ...(args.status ? [args.status] : []),
    )
    .all<{
      id: string;
      status: string;
      source: string;
      author_user_id: string | null;
      description: string | null;
      created_at: string;
      operation_count: number;
      policy: string;
    }>();
  return paged(
    rows.results.map((r) => ({
      ...r,
      previewUrl:
        r.policy === CATALOG_POLICY
          ? `/t/${encodeURIComponent(scope.tenantId)}/kategorie/zmeny/${encodeURIComponent(r.id)}`
          : previewPath(scope, String(r.id)),
    })),
    args,
  );
}
// Vrácená evidence čistého jmění dědí měnu (a směr úvěru) rodiče; přejmenování vrácení neblokuje.
function revertReference(s: ChangeSnapshot): ChangeSnapshot {
  if (s.values === null) return s;
  if (s.entity === 'networth_assets') return { ...s, values: { currency: s.values.currency } };
  if (s.entity === 'loans')
    return { ...s, values: { currency: s.values.currency, direction: s.values.direction } };
  if (s.entity === 'contracts') return { ...s, values: { currency: s.values.currency } };
  if (s.entity === 'guardianship_costs') return { ...s, values: { currency: s.values.currency } };
  if (s.entity === 'guardianship_lines') return { ...s, values: { kind: s.values.kind } };
  if (s.entity === 'guardianship_settlements')
    return { ...s, values: { currency: s.values.currency, amount: s.values.amount } };
  return s;
}

export async function decideApproved(
  scope: TenantScope,
  id: string,
  userId: string,
  action: 'apply' | 'reject' | 'revert',
  source: 'ui' | 'mcp' = 'mcp',
): Promise<{ id: string; revertId?: string; proposedRevertId?: string }> {
  requireOwner(scope);
  const { review } = await loadApprovedSet(scope, id, source);
  scope.require(CHANGE_POLICIES[review.policy!].module, 'write');
  try {
    if (action === 'apply') await applyProposed(scope, id, userId, source);
    else if (action === 'reject') await rejectProposed(scope, id, userId);
    else if (review.policy === CATALOG_POLICY)
      return { id, proposedRevertId: await proposeCatalogUndo(scope, userId, id, source) };
    else
      return {
        id,
        revertId: await revertChangeSet(
          scope,
          id,
          userId,
          review.snapshots
            .filter(
              (s) =>
                [
                  'accounts',
                  'persons',
                  'categories',
                  'documents',
                  'investment_products',
                  'investment_plans',
                  'investment_candidates',
                  'transactions',
                  'networth_assets',
                  'loans',
                  'contracts',
                  'guardianship_lines',
                  'guardianship_costs',
                  'guardianship_settlements',
                ].includes(s.entity) &&
                !review.operations.some((op) => op.entity === s.entity && op.id === s.id),
            )
            .map((s) => revertReference(s)),
          [],
          source,
        ),
      };
    return { id };
  } catch (error) {
    if (error instanceof CategoryDirectionError)
      throw new ToolError(
        `Sadu nelze provést: ${error.message} Použitelnost kategorie se od návrhu změnila; nic se nezměnilo. Sadu odmítněte a případně vytvořte nový návrh.`,
      );
    if (error instanceof DerivedPersonError)
      throw new ToolError(
        'Sada mění osobu bankovního pohybu, kterou dnes určuje jen vlastník účtu, a proto ji nelze provést. Nic se nezměnilo; sadu odmítněte a případně vytvořte nový návrh bez osoby.',
      );
    if (error instanceof Error && /loan rates overlap/.test(error.message))
      throw new ToolError(
        'Sadu nelze provést: platnost sazby by se překrývala s jinou sazbou téhož úvěru (mezitím se sazby změnily). Nic se nezměnilo; sadu odmítněte a případně vytvořte nový návrh.',
      );
    if (error instanceof Error && /guardianship cost over-reimbursed/.test(error.message))
      throw new ToolError(
        'Sadu nelze provést: proplaceno u nákladu opatrovníka by bylo záporné nebo vyšší než jeho částka (mezitím se přiřazení změnila). Nic se nezměnilo.',
      );
    if (error instanceof Error && /transaction has guardianship settlement/.test(error.message))
      throw new ToolError(
        'Sadu nelze provést: pohyb je dorovnáním opatrovnictví, takže ho nelze označit jako vlastní převod ani změnit účet, den, částku či měnu. Nejdřív dorovnání odpojte. Nic se nezměnilo.',
      );
    if (error instanceof Error && /transaction already claimed/.test(error.message))
      throw new ToolError(
        'Sadu nelze provést: pohyb je mezitím započtený jinde (úhrada, splátka nebo investiční tok); jeden pohyb se celý nezapočte dvakrát. Nic se nezměnilo.',
      );
    if (error instanceof Error && /investment product currency has history/.test(error.message))
      throw new ToolError(
        'Sadu nelze provést: měnu investičního produktu nejde změnit, protože už má snímky, toky nebo plány v původní měně. Nic se nezměnilo; sadu odmítněte, založte nový produkt v nové měně a starý uzavřete.',
      );
    if (action !== 'reject' && isFlowSourceViolation(error))
      throw await flowSourceConflict(scope, id, action);
    if (
      error instanceof ChangeError ||
      error instanceof LearningError ||
      (error instanceof Error && /constraint|changed since/i.test(error.message))
    )
      throw new ToolError(
        'Sada už není v očekávaném stavu nebo se změnil schválený kontext. Obnovte náhled; při konfliktu vytvořte nový návrh.',
      );
    throw error;
  }
}
