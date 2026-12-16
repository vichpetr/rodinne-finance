import { CURRENCIES } from './fx';
import { addDays, MAX_RATE_AGE_DAYS, type FxRate } from './networth/compute';
import type { TenantScope } from './tenancy';

export { convertMinor, rateAt, type FxRate, type UsedRate } from './networth/compute';

/**
 * Primární měna domácnosti (RFIN-71): CZK a měny, jejichž kurz ČNB cron ukládá do `fx_rates`.
 * HRK ČNB od roku 2023 nevyhlašuje, nový kurz by nikdy nepřibyl.
 */
export const primaryCurrencies = () => [
  'CZK',
  ...[...CURRENCIES].filter((c) => c !== 'HRK').sort(),
];

export async function readPrimaryCurrency(scope: TenantScope): Promise<string> {
  // Řádek rodiny samotné: jeho id je tenant_id.
  const row = await scope
    .prepare('SELECT primary_currency FROM tenants WHERE id = (SELECT ?1 AS tenant_id)')
    .first<{ primary_currency: string }>();
  return row?.primary_currency ?? 'CZK';
}

/** Kurzy ČNB pro měny (bez CZK) v rozsahu dat včetně rezervy MAX_RATE_AGE_DAYS před nejstarším. */
export async function loadFxRates(
  scope: TenantScope,
  currencies: Iterable<string>,
  dates: string[],
): Promise<FxRate[]> {
  const wanted = [...new Set(currencies)].filter((c) => c !== 'CZK');
  const sorted = [...dates].sort();
  if (!wanted.length || !sorted.length) return [];
  return (
    await scope
      .prepare(
        // Kurzy ČNB jsou veřejná data bez tenant_id; podmínka na rodinu jen splní kontrakt TenantScope.
        `SELECT currency, rate_date, czk_per_unit FROM fx_rates
         WHERE currency IN (SELECT value FROM json_each(?2)) AND rate_date >= ?3 AND rate_date <= ?4
           AND EXISTS (SELECT 1 FROM memberships WHERE tenant_id = ?1)`,
        JSON.stringify(wanted),
        addDays(sorted[0]!, -MAX_RATE_AGE_DAYS),
        sorted.at(-1)!,
      )
      .all<FxRate>()
  ).results;
}
