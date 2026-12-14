import { fillAmountCzk, syncCnbRates } from './fx';
import { pairInternalTransfers } from './pairing';
import { TenantScope } from './tenancy';
import type { Bindings } from './types';

/** Systémový přístup ke každé nearchivované rodině; zápisy jdou dál přes sady změn se zdrojem `system`. */
async function systemScopes(db: D1Database): Promise<TenantScope[]> {
  const tenants = await db
    .prepare('SELECT id, name FROM tenants WHERE archived_at IS NULL ORDER BY id')
    .all<{ id: string; name: string }>();
  return tenants.results.map(
    (t) =>
      new TenantScope(db, { tenantId: t.id, tenantName: t.name, role: 'owner', modules: null }),
  );
}

/** Noční údržba: označí vlastní převody v každé rodině. Vrací počet sad změn na rodinu. */
export async function runMaintenance(env: Pick<Bindings, 'DB'>): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const scope of await systemScopes(env.DB)) {
    result[scope.tenantId] = (await pairInternalTransfers(scope, null)).changeSetIds.length;
  }
  return result;
}

/** Stáhne kurzy ČNB a doplní pohybům v cizí měně částku v Kč. */
export async function runRates(
  env: Pick<Bindings, 'DB'>,
  fetcher?: (url: string) => Promise<Response>,
): Promise<{ years: number[]; filled: Record<string, number> }> {
  const years = await syncCnbRates(env.DB, fetcher);
  const filled: Record<string, number> = {};
  for (const scope of await systemScopes(env.DB)) {
    filled[scope.tenantId] = await fillAmountCzk(scope);
  }
  return { years, filled };
}
