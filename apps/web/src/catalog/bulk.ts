import type { TenantScope } from '../tenancy';
import type { CatalogDraft } from './policy';
export const CONTEXT: Record<string, string[]> = {
  transactions: [
    'account_id',
    'booked_at',
    'amount',
    'currency',
    'type',
    'person_id',
    'recurrence',
    'pair_id',
    'rule_id',
    'classified_by',
    'vs',
    'updated_at',
  ],
  cash_entries: ['occurred_at', 'amount', 'currency', 'person_id', 'withdrawal_transaction_id'],
};
export function contextSql(entity: string, alias: string): string {
  return `json_object(${CONTEXT[entity]!.flatMap((c) => [`'${c}'`, `${alias}.${c}`]).join(',')})`;
}
export function epochGuard(scope: TenantScope, revision: number): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?3,NULL WHERE coalesce((SELECT revision FROM category_catalog_state WHERE tenant_id=?1),0) IS NOT ?2`,
    revision,
    crypto.randomUUID(),
  );
}
export async function revision(scope: TenantScope): Promise<number> {
  const r = await scope
    .prepare('SELECT revision FROM category_catalog_state WHERE tenant_id=?1')
    .first<number>('revision');
  if (r !== null && !Number.isSafeInteger(r)) throw new Error('catalog revision unsafe');
  return r ?? 0;
}
export function stageCatalog(
  scope: TenantScope,
  id: string,
  draft: CatalogDraft,
): D1PreparedStatement[] {
  return ['transactions', 'cash_entries'].map((entity) =>
    draft.undoOf
      ? scope.prepare(
          `INSERT INTO category_catalog_rows(tenant_id,change_set_id,entity,entity_id,before_id,after_id,context) SELECT ?1,?2,entity,entity_id,json_extract(after,'$.category_id'),json_extract(before,'$.category_id'),json_extract(before,'$.catalog_context') FROM audit_log WHERE tenant_id=?1 AND change_set_id=?3 AND entity=?4`,
          id,
          draft.undoOf,
          entity,
        )
      : scope.prepare(
          `INSERT INTO category_catalog_rows(tenant_id,change_set_id,entity,entity_id,before_id,after_id,context) SELECT ?1,?2,?3,t.id,t.category_id,json_extract(m.value,'$.targetId'),${contextSql(entity, 't')} FROM ${entity} t JOIN json_each(?4) m ON json_extract(m.value,'$.sourceId')=t.category_id WHERE t.tenant_id=?1 AND t.category_id IS NOT json_extract(m.value,'$.targetId')`,
          id,
          entity,
          JSON.stringify(draft.mapping),
        ),
  );
}
export function bulkGuards(scope: TenantScope, id: string): D1PreparedStatement[] {
  return ['transactions', 'cash_entries'].map((entity) =>
    scope.prepare(
      `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?4,NULL WHERE EXISTS(SELECT 1 FROM category_catalog_rows b LEFT JOIN ${entity} t ON t.tenant_id=b.tenant_id AND t.id=b.entity_id WHERE b.tenant_id=?1 AND b.change_set_id=?2 AND b.entity=?3 AND (t.id IS NULL OR t.category_id IS NOT b.before_id OR ${contextSql(entity, 't')} IS NOT b.context))`,
      id,
      entity,
      crypto.randomUUID(),
    ),
  );
}
export function applyBulk(
  scope: TenantScope,
  id: string,
  userId: string,
  source: string,
): D1PreparedStatement[] {
  return ['transactions', 'cash_entries'].flatMap((entity) => [
    scope.prepare(
      `INSERT INTO audit_log(tenant_id,change_set_id,user_id,source,entity,entity_id,action,before,after) SELECT ?1,?2,?3,?4,b.entity,b.entity_id,'update',json_object('category_id',b.before_id,'catalog_context',json(b.context)),json_object('category_id',b.after_id) FROM category_catalog_rows b WHERE b.tenant_id=?1 AND b.change_set_id=?2 AND b.entity=?5 ORDER BY b.entity_id`,
      id,
      userId,
      source,
      entity,
    ),
    scope.prepare(
      `UPDATE ${entity} AS t SET category_id=(SELECT b.after_id FROM category_catalog_rows b WHERE b.tenant_id=?1 AND b.change_set_id=?2 AND b.entity=?3 AND b.entity_id=t.id) WHERE t.tenant_id=?1 AND EXISTS(SELECT 1 FROM category_catalog_rows b WHERE b.tenant_id=?1 AND b.change_set_id=?2 AND b.entity=?3 AND b.entity_id=t.id)`,
      id,
      entity,
    ),
  ]);
}

export function stagedCountGuard(
  scope: TenantScope,
  id: string,
  count: number,
  sealed = true,
): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?4,NULL WHERE (SELECT count(*) FROM category_catalog_rows WHERE tenant_id=?1 AND change_set_id=?2) IS NOT ?3 ${sealed ? 'OR NOT EXISTS(SELECT 1 FROM category_catalog_seals WHERE tenant_id=?1 AND change_set_id=?2)' : ''}`,
    id,
    count,
    crypto.randomUUID(),
  );
}

export function referencePostcondition(scope: TenantScope, id: string): D1PreparedStatement {
  return scope.prepare(
    `WITH retired AS(SELECT entity_id AS id FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 AND entity='categories' AND (action='delete' OR (json_extract(after,'$.archived')=1 AND json_extract(before,'$.archived') IS NOT 1))) INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?3,NULL WHERE
 EXISTS(SELECT 1 FROM transactions t JOIN retired c ON c.id=t.category_id WHERE t.tenant_id=?1) OR EXISTS(SELECT 1 FROM cash_entries t JOIN retired c ON c.id=t.category_id WHERE t.tenant_id=?1) OR EXISTS(SELECT 1 FROM rules r JOIN retired c ON c.id=json_extract(r.actions,'$.categoryId') WHERE r.tenant_id=?1) OR EXISTS(SELECT 1 FROM rule_suggestions r JOIN retired c ON c.id=json_extract(r.actions,'$.categoryId') WHERE r.tenant_id=?1) OR EXISTS(SELECT 1 FROM category_roles r JOIN retired c ON c.id=r.category_id WHERE r.tenant_id=?1) OR EXISTS(SELECT 1 FROM categories r JOIN retired c ON c.id=r.parent_id WHERE r.tenant_id=?1) OR EXISTS(SELECT 1 FROM transaction_splits r JOIN retired c ON c.id=r.category_id WHERE r.tenant_id=?1) OR EXISTS(SELECT 1 FROM split_template_lines r JOIN retired c ON c.id=r.category_id WHERE r.tenant_id=?1)`,
    id,
    crypto.randomUUID(),
  );
}
export function cleanCatalog(scope: TenantScope, id: string): D1PreparedStatement {
  return scope.prepare(
    'DELETE FROM category_catalog_rows WHERE tenant_id=?1 AND change_set_id=?2',
    id,
  );
}
