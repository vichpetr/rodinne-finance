import { auditBudget } from './budget';
import { proposeChanges, type ChangeReview, type Operation, type Row } from '../changes';
import { ToolError } from '../mcp/tools';
import { revision } from './bulk';
import { catalogOwner, catalogRows } from './domain';
import { totals } from './money';
import { CATALOG_POLICY, type CatalogTotal } from './policy';
function restore(before: Row, entity: string): Row {
  const columns: Record<string, string[]> = {
    categories: ['id', 'parent_id', 'name', 'kind', 'sort', 'archived'],
    category_roles: ['id', 'category_id'],
    rules: ['id', 'name', 'priority', 'enabled', 'learned', 'conditions', 'actions'],
    rule_suggestions: [
      'id',
      'conditions',
      'actions',
      'origin_transaction_id',
      'confirmations',
      'status',
      'rule_id',
      'evidence',
      'created_at',
    ],
  };
  return Object.fromEntries(Object.entries(before).filter(([k]) => columns[entity]!.includes(k)));
}
const conflict = () =>
  new ToolError(
    'Katalog nelze vrátit: původní reference nebo jejich definice se změnily, případně má nový cíl další závislost. Přehodnoťte aktuální katalog; nic nebylo vráceno.',
  );
export async function proposeCatalogUndo(
  scope: import('../tenancy').TenantScope,
  userId: string,
  id: string,
  source: 'ui' | 'mcp' = 'mcp',
): Promise<string> {
  catalogOwner(scope);
  const epoch = await revision(scope);
  const set = await scope
    .prepare(
      "SELECT status,review,operations FROM change_sets WHERE tenant_id=?1 AND id=?2 AND json_extract(review,'$.policy')=?3",
      id,
      CATALOG_POLICY,
    )
    .first<{ status: string; review: string; operations: string }>();
  if (!set || set.status !== 'applied') throw conflict();
  const review = JSON.parse(set.review) as ChangeReview;
  if (!review.catalog) throw conflict();
  const all = await Promise.all(
    ['categories', 'category_roles', 'rules', 'rule_suggestions'].map((entity) =>
      catalogRows(scope, entity as 'categories', {
        ids: [
          ...new Set(review.operations.filter((op) => op.entity === entity).map((op) => op.id)),
        ],
      }),
    ),
  );
  const original = new Map(review.snapshots.map((s) => [s.entity + ':' + s.id, s.values]));
  for (const op of JSON.parse(set.operations) as Operation[]) {
    const key = op.entity + ':' + (op.action === 'insert' ? op.values.id : op.id),
      old = original.get(key);
    original.set(
      key,
      op.action === 'delete' ? null : op.action === 'insert' ? op.values : { ...old, ...op.values },
    );
  }
  const current = new Map(
    all.flatMap((rows, i) =>
      rows.map(
        (row) =>
          [
            ['categories', 'category_roles', 'rules', 'rule_suggestions'][i] + ':' + row.id,
            row,
          ] as const,
      ),
    ),
  );
  for (const op of review.operations) {
    const key = op.entity + ':' + op.id,
      expected = original.get(key),
      row = current.get(key);
    if (
      expected === null
        ? row !== undefined
        : !row ||
          Object.entries(expected ?? {}).some(
            // Direction, the recurrence exemption and the optional-cost flag are owner-set outside the catalog and are
            // neither changed nor restored here.
            ([k, v]) =>
              k !== 'id' &&
              k !== 'direction' &&
              k !== 'recurrence_exempt' &&
              k !== 'optional_cost' &&
              (row[k] ?? null) !== (v ?? null),
          )
    )
      throw conflict();
  }
  const audit = await scope
    .prepare(
      "SELECT entity,entity_id,action,before,after FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 AND entity NOT IN ('transactions','cash_entries') ORDER BY id DESC LIMIT 1001",
      id,
    )
    .all<{
      entity: string;
      entity_id: string;
      action: string;
      before: string | null;
      after: string | null;
    }>();
  if (audit.results.length > 500) throw conflict();
  const ops: Operation[] = audit.results.map((a) =>
    a.action === 'insert'
      ? { action: 'delete', entity: a.entity, id: a.entity_id }
      : a.action === 'delete'
        ? { action: 'insert', entity: a.entity, values: restore(JSON.parse(a.before!), a.entity) }
        : { action: 'update', entity: a.entity, id: a.entity_id, values: JSON.parse(a.before!) },
  );
  const created = (JSON.parse(set.operations) as Operation[])
    .filter((op) => op.action === 'insert' && op.entity === 'categories')
    .flatMap((op) => (op.action === 'insert' ? [op.values.id] : []));
  const mutated = review.operations.map((op) => op.entity + ':' + op.id);
  if (created.length) {
    const deps = await scope
      .prepare(
        `WITH known AS MATERIALIZED(SELECT entity,entity_id,json_extract(after,'$.category_id') AS after_id FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 AND entity IN ('transactions','cash_entries')),targets AS(SELECT value AS id FROM json_each(?3)),mutated AS(SELECT value AS key FROM json_each(?4)) SELECT
   (SELECT count(*) FROM transactions t JOIN targets n ON n.id=t.category_id WHERE t.tenant_id=?1 AND NOT EXISTS(SELECT 1 FROM known b WHERE b.entity='transactions' AND b.entity_id=t.id AND b.after_id=t.category_id))+
   (SELECT count(*) FROM cash_entries t JOIN targets n ON n.id=t.category_id WHERE t.tenant_id=?1 AND NOT EXISTS(SELECT 1 FROM known b WHERE b.entity='cash_entries' AND b.entity_id=t.id AND b.after_id=t.category_id))+
   (SELECT count(*) FROM rules r JOIN targets n ON n.id=json_extract(r.actions,'$.categoryId') WHERE r.tenant_id=?1 AND 'rules:'||r.id NOT IN(SELECT key FROM mutated))+
   (SELECT count(*) FROM rule_suggestions r JOIN targets n ON n.id=json_extract(r.actions,'$.categoryId') WHERE r.tenant_id=?1 AND 'rule_suggestions:'||r.id NOT IN(SELECT key FROM mutated))+
   (SELECT count(*) FROM categories c JOIN targets n ON n.id=c.parent_id WHERE c.tenant_id=?1 AND 'categories:'||c.id NOT IN(SELECT key FROM mutated))+
   (SELECT count(*) FROM category_roles c JOIN targets n ON n.id=c.category_id WHERE c.tenant_id=?1 AND 'category_roles:'||c.id NOT IN(SELECT key FROM mutated)) AS n`,
        id,
        JSON.stringify(created),
        JSON.stringify(mutated),
      )
      .first<number>('n');
    if (deps) throw conflict();
  }
  const contextBytes = await auditBudget(scope, id);
  const baseline = await totals(scope),
    groups = await scope
      .prepare(
        `SELECT entity,json_extract(before,'$.catalog_context.currency') AS currency,CASE WHEN entity='transactions' THEN json_extract(before,'$.catalog_context.type') ELSE NULL END AS type,json_extract(before,'$.category_id') AS oldId,json_extract(after,'$.category_id') AS currentId,count(*) AS count,CAST(sum(json_extract(before,'$.catalog_context.amount')) AS TEXT) AS amountMinorText FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 AND entity IN ('transactions','cash_entries') GROUP BY entity,currency,type,oldId,currentId LIMIT 2001`,
        id,
      )
      .all<CatalogTotal & { oldId: string | null; currentId: string | null }>();
  if (groups.results.length > 2000) throw conflict();
  const key = (r: Pick<CatalogTotal, 'entity' | 'currency' | 'type' | 'categoryId'>) =>
    JSON.stringify([r.entity, r.currency, r.type, r.categoryId]);
  const expected = new Map(baseline.map((r) => [key(r), { ...r }]));
  for (const g of groups.results)
    for (const [categoryId, sign] of [
      [g.currentId, -1],
      [g.oldId, 1],
    ] as const) {
      const row = { ...g, categoryId },
        k = key(row),
        old = expected.get(k);
      expected.set(k, {
        entity: g.entity,
        currency: g.currency,
        type: g.type,
        categoryId,
        count: (old?.count ?? 0) + sign * g.count,
        amountMinorText: (
          BigInt(old?.amountMinorText ?? '0') +
          BigInt(sign) * BigInt(g.amountMinorText)
        ).toString(),
      });
    }
  const next = [...expected.values()].filter((r) => r.count !== 0);
  if (
    next.some((r) => r.count < 0) ||
    [...expected.values()].some((r) => r.count === 0 && r.amountMinorText !== '0')
  )
    throw conflict();
  let preCount = 0;
  for (const op of ops) {
    if (op.entity !== 'categories' || op.action === 'delete') break;
    preCount++;
  }
  return proposeChanges(
    scope,
    { source, userId, description: `Vrácení katalogu ${id}` },
    ops,
    [],
    CATALOG_POLICY,
    {
      revision: epoch,
      mapping: [],
      preCount,
      bulkCount: review.catalog.bulkCount,
      contextBytes,
      baseline,
      expected: next,
      undoOf: id,
    },
  );
}
