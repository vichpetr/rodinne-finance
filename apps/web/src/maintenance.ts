import { reevaluateIntakes } from './documents/matching';
import { fillAmountCzk, syncCnbRates } from './fx';
import { errorSummary } from './log';
import { pairInternalTransfers } from './pairing';
import { proposeTemplateSplits, type AutoRun } from './splits/auto';
import { detectRecurrence, type RecurrenceRun } from './recurrence/run';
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

/** Noční detekce pravidelných plateb (RFIN-21). Chyba jedné rodiny nezastaví ostatní. */
export async function runRecurrenceDetection(
  env: Pick<Bindings, 'DB'>,
  today?: string,
): Promise<Record<string, Omit<RecurrenceRun, 'changeSetIds'> | { error: string }>> {
  const result: Record<string, Omit<RecurrenceRun, 'changeSetIds'> | { error: string }> = {};
  for (const scope of await systemScopes(env.DB)) {
    try {
      const run = await detectRecurrence(scope, today ? { today } : {});
      result[scope.tenantId] = {
        examined: run.examined,
        changed: run.changed,
        pending: run.pending,
        conflicts: run.conflicts,
        series: run.series,
      };
    } catch (error) {
      result[scope.tenantId] = { error: errorSummary(error) };
    }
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

/** Noční párování dokladů čekajících na platbu (RFIN-36). Chyba jedné rodiny nezastaví ostatní. */
export async function runDocumentMatching(
  env: Pick<Bindings, 'DB'>,
  today?: string,
): Promise<Record<string, Awaited<ReturnType<typeof reevaluateIntakes>> | { error: string }>> {
  const result: Record<string, Awaited<ReturnType<typeof reevaluateIntakes>> | { error: string }> =
    {};
  for (const scope of await systemScopes(env.DB)) {
    try {
      result[scope.tenantId] = await reevaluateIntakes(scope, today);
    } catch (error) {
      result[scope.tenantId] = { error: errorSummary(error) };
    }
  }
  return result;
}

/** Noční návrhy rozpadu podle pravidel šablon (RFIN-81). Chyba jedné rodiny nezastaví ostatní. */
export async function runTemplateSplits(
  env: Pick<Bindings, 'DB'>,
  today = new Date().toISOString().slice(0, 10),
): Promise<Record<string, { proposed: number; skipped: number } | { error: string }>> {
  const result: Record<string, { proposed: number; skipped: number } | { error: string }> = {};
  for (const scope of await systemScopes(env.DB)) {
    try {
      const run: AutoRun = await proposeTemplateSplits(scope, today);
      result[scope.tenantId] = { proposed: run.proposed.length, skipped: run.skipped };
    } catch (error) {
      result[scope.tenantId] = { error: errorSummary(error) };
    }
  }
  return result;
}
