import { ToolError } from '../mcp/tools';
import type { TenantScope } from '../tenancy';
import type { CatalogMap, CatalogTotal } from './policy';
export const TOTAL_SQL = `SELECT 'transactions' AS entity,currency,type,category_id AS categoryId,count(*) AS count,CAST(sum(amount) AS TEXT) AS amountMinorText FROM transactions WHERE tenant_id=?1 GROUP BY currency,type,category_id UNION ALL SELECT 'cash_entries',currency,NULL,category_id,count(*),CAST(sum(amount) AS TEXT) FROM cash_entries WHERE tenant_id=?1 GROUP BY currency,category_id`;
export async function totals(scope: TenantScope): Promise<CatalogTotal[]> {
  const counts = await scope
    .prepare(
      `SELECT (SELECT count(*) FROM transactions WHERE tenant_id=?1)+(SELECT count(*) FROM cash_entries WHERE tenant_id=?1) AS n,(SELECT count(*) FROM transactions WHERE tenant_id=?1 AND (typeof(amount)<>'integer' OR amount>9007199254740991 OR amount< -9007199254740991 OR length(currency)>12))+(SELECT count(*) FROM cash_entries WHERE tenant_id=?1 AND (typeof(amount)<>'integer' OR amount>9007199254740991 OR amount< -9007199254740991 OR length(currency)>12)) AS bad`,
    )
    .first<{ n: number; bad: number }>();
  if (!counts || counts.n > 200000 || counts.bad)
    throw new ToolError(
      'Finanční rozsah překračuje 200 000 řádků nebo obsahuje nepodporované částky/měny.',
    );
  try {
    const rows = await scope.prepare(TOTAL_SQL + ' LIMIT 2001').all<CatalogTotal>();
    if (rows.results.length > 2000) throw new Error('groups');
    return rows.results;
  } catch {
    throw new ToolError(
      'Přesné kontrolní součty překračují podporovaný rozsah. Změny nebyly provedeny.',
    );
  }
}
export function mappedTotals(rows: CatalogTotal[], mapping: CatalogMap[]): CatalogTotal[] {
  const targets = new Map(mapping.map((m) => [m.sourceId, m.targetId]));
  const grouped = new Map<string, CatalogTotal>();
  for (const row of rows) {
    const categoryId =
      row.categoryId && targets.has(row.categoryId) ? targets.get(row.categoryId)! : row.categoryId;
    const key = JSON.stringify([row.entity, row.currency, row.type, categoryId]);
    const old = grouped.get(key);
    grouped.set(key, {
      ...row,
      categoryId,
      count: (old?.count ?? 0) + row.count,
      amountMinorText: (
        BigInt(old?.amountMinorText ?? '0') + BigInt(row.amountMinorText)
      ).toString(),
    });
  }
  const result = [...grouped.values()];
  if (
    result.some(
      (r) =>
        BigInt(r.amountMinorText) > 9223372036854775807n ||
        BigInt(r.amountMinorText) < -9223372036854775808n,
    )
  )
    throw new ToolError(
      'Sloučený přesný součet překračuje celočíselný rozsah databáze; žádný přesun nebyl uložen.',
    );
  return result;
}
export function totalsGuard(scope: TenantScope, expected: CatalogTotal[]): D1PreparedStatement {
  return scope.prepare(
    `WITH actual AS (${TOTAL_SQL}),expected AS (SELECT json_extract(value,'$.entity') AS entity,json_extract(value,'$.currency') AS currency,json_extract(value,'$.type') AS type,json_extract(value,'$.categoryId') AS categoryId,json_extract(value,'$.count') AS count,json_extract(value,'$.amountMinorText') AS amountMinorText FROM json_each(?2)) INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?3,NULL WHERE EXISTS(SELECT * FROM actual EXCEPT SELECT * FROM expected) OR EXISTS(SELECT * FROM expected EXCEPT SELECT * FROM actual)`,
    JSON.stringify(expected),
    crypto.randomUUID(),
  );
}
