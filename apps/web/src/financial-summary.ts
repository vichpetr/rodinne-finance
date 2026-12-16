export const CZK = "coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END)";
export const KINDS = ['income', 'expense', 'investment', 'extraordinary'] as const;

/** Počet odlišných pohybů splňujících podmínku: části rozděleného pohybu (RFIN-62) mají stejné `t.id`. */
const countIds = (condition?: string) =>
  condition ? `count(DISTINCT CASE WHEN ${condition} THEN t.id END)` : 'count(DISTINCT t.id)';

export function aggregateColumns() {
  return [
    `${countIds()} AS count`,
    `${countIds('t.type IS NULL')} AS untyped`,
    `${countIds("t.type IN ('internal_transfer', 'tenant_transfer')")} AS transfers`,
    ...['confirmed', 'waiting', 'missing', ''].map(
      (state) =>
        `${countIds(`t.reconciliation_state = '${state}'`)} AS source_${state || 'legacy_unlinked'}`,
    ),
    ...KINDS.flatMap((kind) => [
      `coalesce(sum(CASE WHEN t.type = '${kind}' THEN ${CZK} END), 0) AS ${kind}_known`,
      `${countIds(`t.type = '${kind}'`)} AS ${kind}_count`,
      `${countIds(`t.type = '${kind}' AND ${CZK} IS NULL`)} AS ${kind}_missing`,
    ]),
  ].join(', ');
}
