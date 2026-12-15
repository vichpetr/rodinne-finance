/**
 * Sdílené SQL části účetního pohledu na hotovost (RFIN-22, docs/cash.md): používá je `LEDGER_SQL` v Přehledech
 * i součty Pohybů, aby výběr z bankomatu s propojenými útratami nebyl dvakrát výdajem. ?1 = tenant.
 */

/** Kč hodnota hotovostní položky `c`: koruny přímo, cizí měna kurzem propojeného výběru `w`, jinak neznámá. */
export const cashCzkSql = (
  c: string,
  w: string,
) => `CASE WHEN ${c}.currency = 'CZK' THEN ${c}.amount
  WHEN ${w}.amount_czk IS NOT NULL AND ${w}.currency = ${c}.currency AND ${w}.amount < 0
  THEN CAST(round(${w}.amount_czk * 1.0 * ${c}.amount / ${w}.amount) AS INTEGER) END`;

/**
 * Odečet útrat propojených s výběrem pro bankovní pohyb `t` (jen typy, které se sčítají): `l.native` v měně,
 * `l.czk` v Kč (NULL, když některá útrata Kč hodnotu nemá); bez propojení je `l.native` NULL.
 */
export const LINKED_CASH_JOIN = `LEFT JOIN (
    SELECT c.withdrawal_transaction_id AS id, sum(-c.amount) AS native,
      CASE WHEN count(${cashCzkSql('c', 'w')}) = count(*) THEN sum(-(${cashCzkSql('c', 'w')})) END AS czk
    FROM cash_entries c JOIN transactions w ON w.tenant_id = ?1 AND w.id = c.withdrawal_transaction_id
    WHERE c.tenant_id = ?1 AND c.recipient_person_id IS NULL GROUP BY c.withdrawal_transaction_id
  ) l ON l.id = t.id AND t.type IN ('expense', 'investment', 'extraordinary')`;
