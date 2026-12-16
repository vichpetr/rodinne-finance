/**
 * Sdílené SQL části rozdělení pohybu (RFIN-62, docs/splits.md). ?1 = tenant, `t` je alias tabulky transactions.
 * Výpis Pohybů, Přehledy, MCP i Ke kontrole používají tytéž podmínky, aby počet, součty a stránky seděly.
 */

/** Pohyb má aspoň jednu uloženou část (platnou i neplatnou). */
export const splitPresentSql = (t: string) =>
  `EXISTS (SELECT 1 FROM transaction_splits sx WHERE sx.tenant_id = ?1 AND sx.transaction_id = ${t}.id)`;

/**
 * Platný rozpad: aspoň 2 části, součet přesně rovný částce pohybu, znaménko jako pohyb a bez starší vazby
 * hotovostní útraty na výběr. Jinak se pohyb počítá celý ve své kategorii a čeká Ke kontrole.
 */
export const splitValidSql = (t: string) =>
  `(EXISTS (SELECT 1 FROM transaction_splits sv WHERE sv.tenant_id = ?1 AND sv.transaction_id = ${t}.id
    GROUP BY sv.transaction_id HAVING count(*) >= 2 AND sum(sv.amount) = ${t}.amount
      AND min(CASE WHEN (sv.amount > 0) = (${t}.amount > 0) THEN 1 ELSE 0 END) = 1)
  AND NOT EXISTS (SELECT 1 FROM cash_entries sc WHERE sc.tenant_id = ?1 AND sc.withdrawal_transaction_id = ${t}.id))`;

/** Uložený rozpad nesedí na pohyb (např. po opravě částky); stejná podmínka pro počet i seznam Ke kontrole. */
export const splitInvalidSql = (t: string) => `(${splitPresentSql(t)} AND NOT ${splitValidSql(t)})`;

/** Stav rozpadu pohybu pro výpis: 'valid', 'invalid' nebo NULL. */
export const splitStateSql = (t: string) =>
  `CASE WHEN NOT ${splitPresentSql(t)} THEN NULL WHEN ${splitValidSql(t)} THEN 'valid' ELSE 'invalid' END`;

/**
 * Podmínka kategorie pohybu: s platným rozpadem rozhodují jeho části (pohyb vyhovuje, má-li aspoň jednu
 * vyhovující část), jinak kategorie pohybu. `cond` dostane sloupec kategorie.
 */
export const categoryMatchSql = (t: string, cond: (column: string) => string) =>
  `(CASE WHEN ${splitValidSql(t)} THEN EXISTS (SELECT 1 FROM transaction_splits sm
    WHERE sm.tenant_id = ?1 AND sm.transaction_id = ${t}.id AND ${cond('sm.category_id')})
  ELSE coalesce(${cond(`${t}.category_id`)}, 0) END)`;

/**
 * Připojení částí platného rozpadu k pohybu `t` jako alias `s` (LEFT JOIN, bez rozpadu jeden řádek s NULL).
 * `cond` volitelně omezí části (filtr kategorie), aby součty seděly s filtrem výpisu.
 */
export const splitJoinSql = (t: string, cond?: (column: string) => string) =>
  `LEFT JOIN transaction_splits s ON s.tenant_id = ?1 AND s.transaction_id = ${t}.id
    AND ${splitValidSql(t)}${cond ? ` AND ${cond('s.category_id')}` : ''}`;

/** Kumulativní součet částí do pozice `s` včetně. */
const cumulative = (t: string, upTo: string) =>
  `(SELECT sum(q.amount) FROM transaction_splits q WHERE q.tenant_id = ?1 AND q.transaction_id = ${t}.id AND q.position ${upTo} s.position)`;

const czkAt = (t: string, cum: string) =>
  `CASE WHEN coalesce(${cum}, 0) = 0 THEN 0 WHEN ${cum} = ${t}.amount THEN ${t}.amount_czk
    ELSE CAST(round(${t}.amount_czk * 1.0 * ${cum} / ${t}.amount) AS INTEGER) END`;

/**
 * Uložený přepočet pohybu do Kč rozdělený na část `s` stejným kurzem: rozdíl zaokrouhlených kumulativních
 * podílů, takže součet Kč částí je přesně `amount_czk` pohybu. Bez přepočtu NULL (neznámé, ne nula).
 */
export const partCzkSql = (t: string) =>
  `CASE WHEN ${t}.amount_czk IS NULL THEN NULL ELSE (${czkAt(t, cumulative(t, '<='))}) - (${czkAt(t, cumulative(t, '<'))}) END`;

/** Druh kategorie `kind` zachová typ pohybu `type` (stejně jako `typeForCategory`). */
export const kindFitsTypeSql = (kind: string, type: string) =>
  `(CASE ${kind} WHEN 'income' THEN ${type} = 'income'
    WHEN 'expense' THEN ${type} IN ('expense', 'extraordinary')
    WHEN 'investment' THEN ${type} = 'investment'
    WHEN 'transfer' THEN ${type} IN ('internal_transfer', 'tenant_transfer') ELSE 0 END)`;
