import type { Row } from '../changes';
import { loadApprovedSet } from '../mcp/approved-changes';
import { ToolError } from '../mcp/tools';
import { catalogOwner, catalogRows } from './domain';
import { CATALOG_POLICY } from './policy';
import { revision } from './bulk';
import { totals } from './money';
import type { TenantScope } from '../tenancy';
export const catalogPath = (scope: TenantScope, id: string) =>
  `/t/${encodeURIComponent(scope.tenantId)}/kategorie/zmeny/${encodeURIComponent(id)}`;
export async function catalogInventory(scope: TenantScope) {
  catalogOwner(scope);
  const epoch = await revision(scope),
    categories = await catalogRows(scope, 'categories'),
    baseline = await totals(scope),
    signs = new Map(
      (
        await scope
          .prepare(
            `SELECT c.id, c.direction, coalesce(sum(t.amount > 0), 0) AS positive, coalesce(sum(t.amount < 0), 0) AS negative
            FROM categories c LEFT JOIN transactions t ON t.tenant_id = c.tenant_id AND t.category_id = c.id
            WHERE c.tenant_id = ?1 GROUP BY c.id`,
          )
          .all<{ id: string; direction: string; positive: number; negative: number }>()
      ).results.map((r) => [r.id, r]),
    );
  return {
    revision: epoch,
    categories: categories.map(
      (
        c,
      ): Row & {
        bankCount: number;
        cashCount: number;
        direction: string;
        positiveCount: number;
        negativeCount: number;
      } => ({
        ...c,
        direction: signs.get(String(c.id))?.direction ?? 'both',
        positiveCount: signs.get(String(c.id))?.positive ?? 0,
        negativeCount: signs.get(String(c.id))?.negative ?? 0,
        bankCount: baseline
          .filter((r) => r.entity === 'transactions' && r.categoryId === c.id)
          .reduce((n, r) => n + r.count, 0),
        cashCount: baseline
          .filter((r) => r.entity === 'cash_entries' && r.categoryId === c.id)
          .reduce((n, r) => n + r.count, 0),
      }),
    ),
    baseline,
    units: 'native_minor_units_text',
    displayOnly: true,
    directionPolicy: 'owner_set_preserved_by_catalog',
  };
}
export async function catalogPreview(scope: TenantScope, id: string) {
  const { set, review } = await loadApprovedSet(scope, id);
  if (review.policy !== CATALOG_POLICY || !review.catalog)
    throw new ToolError('Katalogový plán nebyl nalezen.');
  const before = new Map(
    review.snapshots
      .filter((s) => s.entity === 'categories' && s.values)
      .map((s) => [s.id, s.values!]),
  );
  const after = new Map([...before].map(([key, v]) => [key, { ...v }]));
  for (const op of review.operations)
    if (op.entity === 'categories') {
      if (op.after === null) after.delete(op.id);
      else after.set(op.id, { ...after.get(op.id), ...op.after });
    }
  const snapshot = await scope
    .prepare(
      'SELECT (SELECT count(*) FROM category_catalog_seals WHERE tenant_id=?1 AND change_set_id=?2) AS sealed,(SELECT count(*) FROM category_catalog_rows WHERE tenant_id=?1 AND change_set_id=?2) AS n',
      id,
    )
    .first<{ sealed: number; n: number }>();
  const pendingSnapshotAvailable =
    set.status !== 'proposed' ||
    Boolean(snapshot?.sealed && snapshot.n === review.catalog.bulkCount);
  return {
    set,
    review,
    before,
    after,
    pendingSnapshotAvailable,
    previewUrl: catalogPath(scope, id),
  };
}
export async function catalogReferences(
  scope: TenantScope,
  id: string,
  args: { afterRow?: number; limit?: number } = {},
) {
  const { set } = await catalogPreview(scope, id);
  const limit = args.limit ?? 25,
    afterRow = args.afterRow ?? 0;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(afterRow) ||
    afterRow < 0
  )
    throw new ToolError('Neplatné stránkování zmrazených referencí.');
  const staged = set.status === 'proposed';
  const query = staged
    ? `SELECT rowid AS row,entity,entity_id AS id,before_id AS beforeId,after_id AS afterId,context FROM category_catalog_rows WHERE tenant_id=?1 AND change_set_id=?2 AND rowid>?3 ORDER BY rowid`
    : `SELECT id AS row,entity,entity_id AS id,json_extract(before,'$.category_id') AS beforeId,json_extract(after,'$.category_id') AS afterId,json_extract(before,'$.catalog_context') AS context FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 AND entity IN ('transactions','cash_entries') AND id>?3 ORDER BY id`;
  const r = await scope.prepare(`${query} LIMIT ?4`, id, afterRow, limit + 1).all<{
    row: number;
    entity: string;
    id: string;
    beforeId: string | null;
    afterId: string | null;
    context: string;
  }>();
  const page = r.results.slice(0, limit),
    items = page.map((r) => ({
      entity: r.entity,
      id: r.id,
      beforeId: r.beforeId,
      afterId: r.afterId,
      context: JSON.parse(r.context),
    }));
  return {
    items,
    hasMore: r.results.length > limit,
    nextCursor: r.results.length > limit ? { afterRow: page.at(-1)!.row } : null,
    source: staged
      ? 'ephemeral_sealed_preview'
      : set.status === 'rejected'
        ? 'rejected_preview_rows_removed'
        : 'append_only_audit',
    displayOnly: true,
  };
}
