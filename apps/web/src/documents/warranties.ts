import { paged, pagination, type PageInput } from '../mcp/read-common';
import type { TenantScope } from '../tenancy';

export type WarrantyBasis = 'statutory' | 'extended' | 'document';
/** Výchozí návrh konce u spotřebitelské koupě: vadu lze vytknout do dvou let od převzetí (§ 2165 odst. 1 OZ). */
export const STATUTORY_MONTHS = 24;
/** Ke kontrole ukazuje záruky končící nejvýš za tolik dní. */
export const ENDING_DAYS = 30;
export const BASIS_LABELS: Record<WarrantyBasis, string> = {
  statutory: 'zákonná doba pro vytknutí vady',
  extended: 'prodloužená záruka',
  document: 'podle dokladu',
};

export const today = () => new Date().toISOString().slice(0, 10);
export const endingBy = (from: string) =>
  new Date(Date.parse(`${from}T00:00:00Z`) + ENDING_DAYS * 86400000).toISOString().slice(0, 10);

/** Záruka jen u dokladu s aktivní vazbou (stejně jako seznam dokladů). */
export const VISIBLE_WARRANTY_SQL = `EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=w.tenant_id AND l.document_id=w.document_id AND l.active=1)`;

export type Warranty = {
  id: string;
  documentId: string;
  documentName: string;
  itemPosition: number | null;
  itemName: string | null;
  name: string;
  startsOn: string;
  endsOn: string;
  basis: WarrantyBasis;
  note: string | null;
  state: 'active' | 'ending' | 'expired';
};

/**
 * Záruky k dokladům. `state` ending = končí do ENDING_DAYS dnů včetně, expired = konec už minul (poslední den
 * záruky je ends_on). Výchozí výpis jsou platné záruky seřazené podle konce.
 */
export async function listWarranties(
  scope: TenantScope,
  args: PageInput & { filter?: 'active' | 'ending' | 'all'; documentId?: string } = {},
  on = today(),
) {
  scope.require('documents', 'read');
  const { limit, offset } = pagination(args);
  const filter = args.filter ?? 'active';
  const rows = await scope
    .prepare(
      `SELECT w.id,w.document_id AS documentId,d.name AS documentName,w.item_position AS itemPosition,i.name AS itemName,
        w.name,w.starts_on AS startsOn,w.ends_on AS endsOn,w.basis,w.note
       FROM document_warranties w JOIN documents d ON d.tenant_id=w.tenant_id AND d.id=w.document_id
       LEFT JOIN document_items i ON i.tenant_id=w.tenant_id AND i.document_id=w.document_id AND i.position=w.item_position
       WHERE w.tenant_id=?1 AND ${VISIBLE_WARRANTY_SQL}
        AND (?4='all' OR w.ends_on>=?5) AND (?4<>'ending' OR w.ends_on<=?6) AND (?7 IS NULL OR w.document_id=?7)
       ORDER BY w.ends_on,w.id LIMIT ?2 OFFSET ?3`,
      limit + 1,
      offset,
      filter,
      on,
      endingBy(on),
      args.documentId ?? null,
    )
    .all<Omit<Warranty, 'state'>>();
  const items: Warranty[] = rows.results.map((r) => ({
    ...r,
    state: r.endsOn < on ? 'expired' : r.endsOn <= endingBy(on) ? 'ending' : 'active',
  }));
  return paged(items, args);
}

export const ENDING_SQL = `w.ends_on>=?2 AND w.ends_on<=?3 AND ${VISIBLE_WARRANTY_SQL}`;
