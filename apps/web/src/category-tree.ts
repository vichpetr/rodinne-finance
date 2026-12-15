/**
 * Strom kategorií pro součty (RFIN-61). Katalog drží nejvýš 5 úrovní; mez rekurze je jen pojistka proti
 * cyklu nebo poškozeným datům, aby dotaz vždy skončil.
 */
export const CATEGORY_TREE_LIMIT = 10;

/**
 * CTE pro `WITH RECURSIVE` (?1 = tenant_id): `category_closure(category_id, ancestor_id)` má pro každou
 * kategorii jeden řádek na ni samotnou a na každého existujícího předka, `category_root(category_id, root_id)`
 * kořen její větve. Kategorie v cyklu kořen nemá.
 */
export const CATEGORY_CLOSURE_CTE = `category_walk(category_id, ancestor_id, depth) AS (
    SELECT id, id, 0 FROM categories WHERE tenant_id = ?1
    UNION ALL
    SELECT w.category_id, p.id, w.depth + 1 FROM category_walk w
      JOIN categories c ON c.tenant_id = ?1 AND c.id = w.ancestor_id
      JOIN categories p ON p.tenant_id = ?1 AND p.id = c.parent_id
    WHERE w.depth < ${CATEGORY_TREE_LIMIT}
  ),
  category_closure AS (SELECT DISTINCT category_id, ancestor_id FROM category_walk),
  category_root AS (
    SELECT cc.category_id, cc.ancestor_id AS root_id FROM category_closure cc
      JOIN categories r ON r.tenant_id = ?1 AND r.id = cc.ancestor_id
    WHERE NOT EXISTS (SELECT 1 FROM categories p WHERE p.tenant_id = ?1 AND p.id = r.parent_id)
  )`;

/**
 * Poddotaz pro `IN`: kategorie `param` a všechny její podkategorie. Stejná podmínka jako `category_closure`,
 * takže výpis Pohybů i součty Přehledů vybírají tytéž pohyby.
 */
export function subtreeSql(param: string): string {
  return `(WITH RECURSIVE category_subtree(id, depth) AS (
    SELECT ${param}, 0
    UNION ALL
    SELECT c.id, s.depth + 1 FROM category_subtree s
      JOIN categories sp ON sp.tenant_id = ?1 AND sp.id = s.id
      JOIN categories c ON c.tenant_id = ?1 AND c.parent_id = sp.id
    WHERE s.depth < ${CATEGORY_TREE_LIMIT}
  ) SELECT id FROM category_subtree)`;
}
