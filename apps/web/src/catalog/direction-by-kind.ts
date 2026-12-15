import {
  categoryFitsAmount,
  directionForKind,
  type CategoryDirection,
} from '../category-direction';
import { categoryPath } from '../transactions';
import type { TenantScope } from '../tenancy';
import { catalogOwner } from './domain';

export interface KindDirectionChange {
  id: string;
  path: string;
  kind: string;
  direction: CategoryDirection;
  /** Bankovní a hotovostní pohyby, kterým po změně kategorie přestane sedět (přiřazení zůstane). */
  mismatched: number;
}

/** Aktivní kategorie s `both`, kterým druh určuje užší směr; výslovně nastavené se nemění. */
export async function kindDirectionPlan(scope: TenantScope): Promise<KindDirectionChange[]> {
  catalogOwner(scope);
  const [categories, signs] = await Promise.all([
    scope
      .prepare(
        'SELECT id, name, parent_id, kind, direction, archived FROM categories WHERE tenant_id = ?1 ORDER BY kind, sort, name, id',
      )
      .all<{
        id: string;
        name: string;
        parent_id: string | null;
        kind: string;
        direction: string;
        archived: number;
      }>(),
    scope
      .prepare(
        `SELECT category_id AS id, sum(amount > 0) AS positive, sum(amount < 0) AS negative, sum(amount = 0) AS zero
         FROM (SELECT category_id, amount FROM transactions WHERE tenant_id = ?1 AND category_id IS NOT NULL
               UNION ALL
               SELECT category_id, amount FROM cash_entries WHERE tenant_id = ?1 AND category_id IS NOT NULL)
         GROUP BY category_id`,
      )
      .all<{ id: string; positive: number; negative: number; zero: number }>(),
  ]);
  const tree = new Map(categories.results.map((c) => [c.id, c]));
  const counts = new Map(signs.results.map((r) => [r.id, r]));
  return categories.results.flatMap((c) => {
    const direction = directionForKind(c.kind);
    if (c.archived || c.direction !== 'both' || direction === 'both') return [];
    const n = counts.get(c.id);
    const mismatched = n
      ? (categoryFitsAmount(direction, 1) ? 0 : n.positive) +
        (categoryFitsAmount(direction, -1) ? 0 : n.negative) +
        (categoryFitsAmount(direction, 0) ? 0 : n.zero)
      : 0;
    return [{ id: c.id, path: categoryPath(c.id, tree), kind: c.kind, direction, mismatched }];
  });
}
