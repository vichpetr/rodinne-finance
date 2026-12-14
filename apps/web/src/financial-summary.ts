export const CZK = "coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END)";
export const KINDS = ['income', 'expense', 'investment', 'extraordinary'] as const;

export function aggregateColumns() {
  return [
    'count(*) AS count',
    'sum(CASE WHEN t.type IS NULL THEN 1 ELSE 0 END) AS untyped',
    "sum(CASE WHEN t.type IN ('internal_transfer', 'tenant_transfer') THEN 1 ELSE 0 END) AS transfers",
    ...['confirmed', 'waiting', 'missing', ''].map(
      (state) =>
        `coalesce(sum(CASE WHEN t.reconciliation_state = '${state}' THEN 1 ELSE 0 END), 0) AS source_${state || 'legacy_unlinked'}`,
    ),
    ...KINDS.flatMap((kind) => [
      `coalesce(sum(CASE WHEN t.type = '${kind}' THEN ${CZK} END), 0) AS ${kind}_known`,
      `sum(CASE WHEN t.type = '${kind}' THEN 1 ELSE 0 END) AS ${kind}_count`,
      `sum(CASE WHEN t.type = '${kind}' AND ${CZK} IS NULL THEN 1 ELSE 0 END) AS ${kind}_missing`,
    ]),
  ].join(', ');
}
