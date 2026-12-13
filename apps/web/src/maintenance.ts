import { pairInternalTransfers } from './pairing';
import { TenantScope } from './tenancy';
import type { Bindings } from './types';

/** Noční údržba dat každé rodiny pod systémovým oprávněním (zapisuje přes sady změn). */
export async function runMaintenance(env: Pick<Bindings, 'DB'>): Promise<Record<string, number>> {
  const tenants = await env.DB.prepare('SELECT id, name FROM tenants ORDER BY id').all<{
    id: string;
    name: string;
  }>();
  const result: Record<string, number> = {};
  for (const t of tenants.results) {
    const scope = new TenantScope(env.DB, {
      tenantId: t.id,
      tenantName: t.name,
      role: 'owner',
      modules: null,
    });
    const r = await pairInternalTransfers(scope, null);
    result[t.id] = r.changeSetIds.length;
  }
  return result;
}
