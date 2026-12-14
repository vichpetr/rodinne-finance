import {
  isLearningRace,
  planLearning,
  snapshotGuard,
  type Correction,
  type Snapshot,
} from './rule-learning';
import type { Module, TenantScope } from './tenancy';

export type Source = 'ui' | 'mcp' | 'import' | 'system';
type Row = Record<string, unknown>;

export type Operation =
  | { action: 'insert'; entity: string; values: Row }
  | { action: 'update'; entity: string; id: string; values: Row }
  | { action: 'delete'; entity: string; id: string };

export type ChangeMeta = { source: Source; userId: string | null; description?: string };

export const MAX_OPERATIONS = 500;

type Action = Operation['action'];
const ALL: readonly Action[] = ['insert', 'update', 'delete'];

const ENTITIES: Record<
  string,
  {
    module: Module;
    columns: readonly string[];
    actions?: readonly Action[];
    /** Odvozené sloupce, které smí měnit jen systém (např. přepočet na Kč). */
    systemColumns?: readonly string[];
  }
> = {
  persons: { module: 'transactions', columns: ['name', 'user_id', 'active'] },
  accounts: {
    module: 'transactions',
    columns: [
      'name',
      'bank_code',
      'number',
      'iban',
      'kind',
      'currency',
      'owner_person_id',
      'tracked',
      'opened_at',
      'closed_at',
    ],
  },
  categories: {
    module: 'transactions',
    columns: ['parent_id', 'name', 'kind', 'sort', 'archived'],
  },
  rules: {
    module: 'transactions',
    columns: ['name', 'priority', 'conditions', 'actions', 'enabled', 'learned'],
  },
  rule_suggestions: {
    module: 'transactions',
    columns: [
      'conditions',
      'actions',
      'origin_transaction_id',
      'confirmations',
      'status',
      'rule_id',
      'evidence',
    ],
  },
  transactions: {
    module: 'transactions',
    actions: ['update'],
    columns: [
      'category_id',
      'type',
      'person_id',
      'recurrence',
      'pair_id',
      'rule_id',
      'classified_by',
    ],
    systemColumns: ['amount_czk'],
  },
  cash_entries: {
    module: 'transactions',
    columns: [
      'occurred_at',
      'amount',
      'currency',
      'person_id',
      'category_id',
      'note',
      'withdrawal_transaction_id',
    ],
  },
};

export class ChangeError extends Error {}

type AuditRow = {
  id: number;
  entity: string;
  entity_id: string;
  action: Operation['action'];
  before: string | null;
  after: string | null;
};

/** Ověří operace a vrátí příkazy zápisu včetně auditu; nic nespouští. */
async function plan(
  scope: TenantScope,
  changeSetId: string,
  meta: ChangeMeta,
  ops: Operation[],
  reason: string | null,
  context: { generated: boolean } = { generated: false },
  learn = true,
): Promise<D1PreparedStatement[]> {
  if (ops.length === 0) throw new ChangeError('empty change set');
  // The limit bounds user input; derived learning and undo remain in the same atomic batch.
  if (learn && ops.length > MAX_OPERATIONS)
    throw new ChangeError(`max ${MAX_OPERATIONS} operations`);
  const statements: D1PreparedStatement[] = [];
  const corrections = new Map<string, Correction>();
  for (const op of ops) {
    const spec = ENTITIES[op.entity];
    if (!spec) throw new ChangeError(`unknown entity ${op.entity}`);
    if (!(spec.actions ?? ALL).includes(op.action)) {
      throw new ChangeError(`${op.action} ${op.entity} is not allowed`);
    }
    scope.require(spec.module, 'write');
  }
  const requested = new Map(
    ops.filter((op) => op.action !== 'insert').map((op) => [`${op.entity}:${op.id}`, op]),
  );
  const reads = requested.size
    ? await scope.batch(
        [...requested.values()].map((op) =>
          scope.prepare(`SELECT * FROM ${op.entity} WHERE tenant_id = ?1 AND id = ?2`, op.id),
        ),
      )
    : [];
  const currentRows = new Map(
    [...requested.keys()].map((key, index) => [key, reads[index]!.results[0] as Row | undefined]),
  );
  for (const op of ops) {
    const spec = ENTITIES[op.entity]!;
    let id: string;
    let before: Row | null = null;
    let after: Row | null = null;
    if (op.action === 'insert') {
      checkColumns(op.values, spec.columns, true);
      id = typeof op.values.id === 'string' ? op.values.id : crypto.randomUUID();
      after = { ...op.values, id };
      const cols = Object.keys(after);
      statements.push(
        scope.prepare(
          `INSERT INTO ${op.entity} (tenant_id, ${cols.join(', ')}) VALUES (?1, ${cols.map((_, i) => `?${i + 2}`).join(', ')})`,
          ...cols.map((c) => after![c]),
        ),
      );
    } else {
      id = op.id;
      const current = currentRows.get(`${op.entity}:${id}`);
      if (!current) throw new ChangeError(`${op.entity} ${id} not found`);
      if (op.action === 'update') {
        checkColumns(
          op.values,
          meta.source === 'system'
            ? [...spec.columns, ...(spec.systemColumns ?? [])]
            : spec.columns,
          false,
        );
        if (
          learn &&
          op.entity === 'transactions' &&
          meta.userId !== null &&
          (meta.source === 'ui' || meta.source === 'mcp')
        ) {
          const previous = corrections.get(id);
          corrections.set(id, {
            before: previous?.before ?? current,
            values: { ...previous?.values, ...op.values },
          });
        }
        const cols = Object.keys(op.values);
        before = Object.fromEntries(cols.map((c) => [c, current[c] ?? null]));
        after = { ...op.values };
        const touch =
          op.entity === 'transactions'
            ? ", updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
            : '';
        statements.push(
          scope.prepare(
            `UPDATE ${op.entity} SET ${cols.map((c, i) => `${c} = ?${i + 3}`).join(', ')}${touch} WHERE tenant_id = ?1 AND id = ?2`,
            id,
            ...cols.map((c) => op.values[c]),
          ),
        );
      } else {
        before = current;
        statements.push(
          scope.prepare(`DELETE FROM ${op.entity} WHERE tenant_id = ?1 AND id = ?2`, id),
        );
      }
    }
    if (op.action === 'delete') currentRows.delete(`${op.entity}:${id}`);
    else
      currentRows.set(`${op.entity}:${id}`, {
        ...(currentRows.get(`${op.entity}:${id}`) ?? {}),
        ...after,
        id,
      });
    statements.push(
      scope.prepare(
        `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, before, after, reason)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        changeSetId,
        meta.userId,
        meta.source,
        op.entity,
        id,
        op.action,
        before && JSON.stringify(before),
        after && JSON.stringify(after),
        reason,
      ),
    );
  }
  if (corrections.size) {
    const learning = await planLearning(scope, [...corrections.values()]);
    if (learning.operations.length) {
      context.generated = true;
      statements.unshift(...learning.snapshots.map((expected) => snapshotGuard(scope, expected)));
      statements.push(
        ...(await plan(scope, changeSetId, meta, learning.operations, reason, context, false)),
      );
    }
  }
  return statements;
}

function checkColumns(values: Row, allowed: readonly string[], insert: boolean): void {
  const keys = Object.keys(values).filter((k) => !(insert && k === 'id'));
  if (keys.length === 0) throw new ChangeError('no values');
  for (const k of keys) {
    if (!allowed.includes(k)) throw new ChangeError(`column ${k} cannot be changed`);
  }
}

/** Provede změny hned jako jednu sadu (jedna transakce D1). */
export async function applyChanges(
  scope: TenantScope,
  meta: ChangeMeta,
  ops: Operation[],
  expected: Snapshot[] = [],
): Promise<string> {
  const id = crypto.randomUUID();
  for (let attempt = 0; ; attempt++) {
    const context = { generated: false };
    const writes = await plan(scope, id, meta, ops, meta.description ?? null, context);
    try {
      await scope.batch([
        ...expected.map((snapshot) => snapshotGuard(scope, snapshot)),
        scope.prepare(
          `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at, operations)
           VALUES (?2, ?1, ?3, ?4, ?5, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?6)`,
          id,
          meta.userId,
          meta.source,
          meta.description ?? null,
          JSON.stringify(ops),
        ),
        ...writes,
      ]);
      return id;
    } catch (error) {
      if (
        attempt > 0 ||
        !context.generated ||
        expected.length ||
        !ops.every((op) => op.entity === 'transactions') ||
        !isLearningRace(error)
      )
        throw error;
    }
  }
}

/** Uloží návrh sady (např. od Clauda přes MCP); data se nemění, dokud ji vlastník nepotvrdí. */
export async function proposeChanges(
  scope: TenantScope,
  meta: ChangeMeta,
  ops: Operation[],
): Promise<string> {
  if (ops.length === 0 || ops.length > MAX_OPERATIONS) {
    throw new ChangeError(`1–${MAX_OPERATIONS} operations required`);
  }
  for (const op of ops) {
    if (!ENTITIES[op.entity]) throw new ChangeError(`unknown entity ${op.entity}`);
  }
  const id = crypto.randomUUID();
  await scope
    .prepare(
      `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, operations)
       VALUES (?2, ?1, ?3, ?4, ?5, 'proposed', ?6)`,
      id,
      meta.userId,
      meta.source,
      meta.description ?? null,
      JSON.stringify(ops),
    )
    .run();
  return id;
}

export async function applyProposed(
  scope: TenantScope,
  changeSetId: string,
  userId: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const set = await scope
      .prepare(
        'SELECT status, source, operations, description FROM change_sets WHERE tenant_id = ?1 AND id = ?2',
        changeSetId,
      )
      .first<{ status: string; source: Source; operations: string; description: string | null }>();
    if (!set) throw new ChangeError('change set not found');
    if (set.status !== 'proposed') throw new ChangeError(`change set is ${set.status}`);
    const ops = JSON.parse(set.operations) as Operation[];
    const context = { generated: false };
    const writes = await plan(
      scope,
      changeSetId,
      { source: set.source, userId },
      ops,
      set.description,
      context,
    );
    try {
      await scope.batch([
        ...(context.generated
          ? [
              snapshotGuard(scope, {
                entity: 'change_sets',
                id: changeSetId,
                values: { status: 'proposed' },
              }),
            ]
          : []),
        scope.prepare(
          `UPDATE change_sets SET status = 'applied', applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE tenant_id = ?1 AND id = ?2 AND status = 'proposed'`,
          changeSetId,
        ),
        ...writes,
      ]);
      return;
    } catch (error) {
      if (
        attempt > 0 ||
        !context.generated ||
        !ops.every((op) => op.entity === 'transactions') ||
        !isLearningRace(error)
      )
        throw error;
    }
  }
}

export async function rejectProposed(scope: TenantScope, changeSetId: string): Promise<void> {
  scope.require('transactions', 'write');
  const res = await scope
    .prepare(
      "UPDATE change_sets SET status = 'rejected' WHERE tenant_id = ?1 AND id = ?2 AND status = 'proposed'",
      changeSetId,
    )
    .run();
  if (res.meta.changes !== 1) throw new ChangeError('change set is not proposed');
}

/**
 * Vrátí provedenou sadu jako novou sadu opačných operací. Odmítne, pokud se dotčená
 * data mezitím změnila jinak.
 */
export async function revertChangeSet(
  scope: TenantScope,
  changeSetId: string,
  userId: string,
): Promise<string> {
  const set = await scope
    .prepare('SELECT status FROM change_sets WHERE tenant_id = ?1 AND id = ?2', changeSetId)
    .first<{ status: string }>();
  if (!set) throw new ChangeError('change set not found');
  if (set.status !== 'applied') throw new ChangeError(`change set is ${set.status}`);
  const audit = await scope
    .prepare(
      'SELECT id, entity, entity_id, action, before, after FROM audit_log WHERE tenant_id = ?1 AND change_set_id = ?2 ORDER BY id DESC',
      changeSetId,
    )
    .all<AuditRow>();

  const ops: Operation[] = [];
  for (const a of audit.results)
    if (!ENTITIES[a.entity]) throw new ChangeError(`unknown entity ${a.entity}`);
  const currentRows = audit.results.length
    ? await scope.batch(
        audit.results.map((a) =>
          scope.prepare(`SELECT * FROM ${a.entity} WHERE tenant_id = ?1 AND id = ?2`, a.entity_id),
        ),
      )
    : [];
  const virtualRows = new Map(
    audit.results.map((a, index) => [
      `${a.entity}:${a.entity_id}`,
      currentRows[index]?.results[0] as Row | undefined,
    ]),
  );
  for (const a of audit.results) {
    const before = a.before ? (JSON.parse(a.before) as Row) : null;
    const after = a.after ? (JSON.parse(a.after) as Row) : null;
    const current = virtualRows.get(`${a.entity}:${a.entity_id}`);
    const conflict = () => new ChangeError(`${a.entity} ${a.entity_id} changed since`);
    if (a.action === 'insert') {
      if (!current || !matches(current, after!)) throw conflict();
      ops.push({ action: 'delete', entity: a.entity, id: a.entity_id });
      virtualRows.delete(`${a.entity}:${a.entity_id}`);
    } else if (a.action === 'update') {
      if (!current || !matches(current, after!)) throw conflict();
      ops.push({ action: 'update', entity: a.entity, id: a.entity_id, values: before! });
      virtualRows.set(`${a.entity}:${a.entity_id}`, { ...current, ...before });
    } else {
      if (current) throw conflict();
      ops.push({ action: 'insert', entity: a.entity, values: pick(before!, a.entity) });
      virtualRows.set(`${a.entity}:${a.entity_id}`, before!);
    }
  }

  const revertId = crypto.randomUUID();
  const meta: ChangeMeta = { source: 'system', userId };
  const writes = await plan(
    scope,
    revertId,
    meta,
    ops,
    `Vrácení sady ${changeSetId}`,
    { generated: false },
    false,
  );
  await scope.batch([
    scope.prepare(
      `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at, operations)
       VALUES (?2, ?1, ?3, 'system', ?4, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?5)`,
      revertId,
      userId,
      `Vrácení sady ${changeSetId}`,
      JSON.stringify(ops),
    ),
    scope.prepare(
      `UPDATE change_sets SET status = 'reverted', reverted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tenant_id = ?1 AND id = ?2`,
      changeSetId,
    ),
    ...writes,
  ]);
  return revertId;
}

function matches(current: Row, expected: Row): boolean {
  return Object.entries(expected).every(([k, v]) => (current[k] ?? null) === (v ?? null));
}

function pick(values: Row, entity: string): Row {
  const allowed = ENTITIES[entity]!.columns;
  return Object.fromEntries(
    Object.entries(values).filter(([k]) => k === 'id' || allowed.includes(k)),
  );
}
