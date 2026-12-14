import { ToolError } from '../mcp/tools';
import type { TenantScope } from '../tenancy';
import type { CatalogMap } from './policy';
import { contextSql } from './bulk';
export const CONTEXT_BYTES = 4096;
export const SNAPSHOT_BYTES = 10 * 1024 * 1024;
export const REFERENCE_BYTES = 16 * 1024 * 1024;
function checked(
  row: {
    largest: number | null;
    total: number | null;
    idLength: number | null;
    allTotal: number | null;
  } | null,
): number {
  if (
    !row ||
    (row.largest ?? 0) > CONTEXT_BYTES ||
    (row.total ?? 0) > SNAPSHOT_BYTES ||
    (row.idLength ?? 0) > 160 ||
    (row.allTotal ?? 0) > REFERENCE_BYTES
  )
    throw new ToolError(
      'Zmrazené podklady překračují 4 KiB na kontext, 10 MiB kontextu celkem, 160 znaků ID nebo 16 MiB ID a kontextu dohromady. Rozdělte věcné mapování; žádná podmnožina ani návrh nebyly uloženy.',
    );
  return row.total ?? 0;
}
export async function forwardBudget(scope: TenantScope, mapping: CatalogMap[]): Promise<number> {
  const parts = ['transactions', 'cash_entries'].map(
    (entity) =>
      `SELECT length(CAST(${contextSql(entity, 't')} AS BLOB)) AS bytes,length(t.id) AS idLength,length(CAST(t.id AS BLOB))+coalesce(length(CAST(t.category_id AS BLOB)),0)+coalesce(length(CAST(json_extract(m.value,'$.targetId') AS BLOB)),0) AS idBytes FROM ${entity} t JOIN json_each(?2) m ON json_extract(m.value,'$.sourceId')=t.category_id WHERE t.tenant_id=?1 AND t.category_id IS NOT json_extract(m.value,'$.targetId')`,
  );
  return checked(
    await scope
      .prepare(
        `SELECT max(bytes) AS largest,sum(bytes) AS total,max(idLength) AS idLength,sum(bytes+idBytes) AS allTotal FROM(${parts.join(' UNION ALL ')})`,
        JSON.stringify(mapping),
      )
      .first(),
  );
}
export async function auditBudget(scope: TenantScope, id: string): Promise<number> {
  return checked(
    await scope
      .prepare(
        `SELECT max(bytes) AS largest,sum(bytes) AS total,max(idLength) AS idLength,sum(bytes+idBytes) AS allTotal FROM(SELECT length(CAST(json_extract(before,'$.catalog_context') AS BLOB)) AS bytes,length(entity_id) AS idLength,length(CAST(entity_id AS BLOB))+coalesce(length(CAST(json_extract(before,'$.category_id') AS BLOB)),0)+coalesce(length(CAST(json_extract(after,'$.category_id') AS BLOB)),0) AS idBytes FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 AND entity IN ('transactions','cash_entries'))`,
        id,
      )
      .first(),
  );
}
export function stagedBudgetGuard(
  scope: TenantScope,
  id: string,
  bytes: number,
): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?4,NULL WHERE EXISTS(SELECT 1 FROM(SELECT max(length(CAST(context AS BLOB))) AS largest,coalesce(sum(length(CAST(context AS BLOB))),0) AS total,max(length(entity_id)) AS idLength,coalesce(sum(length(CAST(context AS BLOB))+length(CAST(entity_id AS BLOB))+coalesce(length(CAST(before_id AS BLOB)),0)+coalesce(length(CAST(after_id AS BLOB)),0)),0) AS allTotal FROM category_catalog_rows WHERE tenant_id=?1 AND change_set_id=?2) WHERE largest>?5 OR total>?6 OR total IS NOT ?3 OR allTotal>?7 OR idLength>?8)`,
    id,
    bytes,
    crypto.randomUUID(),
    CONTEXT_BYTES,
    SNAPSHOT_BYTES,
    REFERENCE_BYTES,
    160,
  );
}
