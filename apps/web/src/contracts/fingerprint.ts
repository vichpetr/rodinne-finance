/**
 * Otisk kontextu hromadného párování úhrad smluv: odchozí pohyby rodiny v okně `[from, to)` a vše, co určuje
 * shodu (klíče, rozvrh, částky, už spárované úhrady). Parametry: ?1 tenant, `from` a `to` podle volajícího.
 */
export function contractMovesFingerprint(from: string, to: string): string {
  return `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (SELECT x FROM (
  SELECT json_array('t', id, account_id, booked_at, amount, currency, counterparty_name, counterparty_account, vs) AS x
    FROM transactions WHERE tenant_id = ?1 AND amount < 0 AND booked_at >= ${from} AND booked_at < ${to}
  UNION ALL SELECT json_array('c', id, currency, payment_frequency, payment_anchor_on, payment_counterparty_account,
    payment_counterparty_name, payment_vs, valid_from, valid_to) FROM contracts WHERE tenant_id = ?1
  UNION ALL SELECT json_array('a', id, contract_id, valid_from, amount) FROM contract_amounts WHERE tenant_id = ?1
  UNION ALL SELECT json_array('p', id, contract_id, due_on, transaction_id) FROM contract_payments WHERE tenant_id = ?1
  ) ORDER BY x)`;
}
