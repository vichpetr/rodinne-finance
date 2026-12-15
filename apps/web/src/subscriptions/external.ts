import {
  ChangeError,
  currentOwnerGuard,
  type ChangeMeta,
  type Operation,
  type Row,
} from '../changes';
import type { TenantScope } from '../tenancy';

/** Řádky sady (před i po) sahají na účet nebo pohyb jiné rodiny; taková sada se rozhoduje jen v aplikaci. */
export function touchesOtherTenant(tenantId: string, rows: (Row | null)[]): boolean {
  return rows.some(
    (row) =>
      !!row &&
      ((typeof row.transaction_tenant_id === 'string' && row.transaction_tenant_id !== tenantId) ||
        typeof row.source_tenant_id === 'string'),
  );
}

/**
 * Guardy ve zdrojové rodině pro vazby sdíleného předplatného. Každý dotaz jde přes TenantScope dané
 * rodiny; uživatel musí být jejím aktuálním vlastníkem při návrhu, schválení i vrácení (stejná D1 dávka).
 */
export async function externalGuards(
  scope: TenantScope,
  meta: ChangeMeta,
  ops: Operation[],
  current: Map<string, Row | undefined>,
): Promise<D1PreparedStatement[]> {
  const needs: { tenantId: string; sql: string; params: unknown[] }[] = [];
  for (const op of ops) {
    if (op.action === 'delete') continue;
    if (op.entity === 'subscription_payments') {
      const v = op.values;
      if (v.transaction_tenant_id === scope.tenantId) continue;
      needs.push({
        tenantId: String(v.transaction_tenant_id),
        sql: `SELECT 1 FROM transactions WHERE tenant_id = ?1 AND id = ?3 AND account_id = ?4 AND amount = ?5
          AND currency = ?6 AND booked_at = ?7 AND coalesce(type, '') NOT IN ('internal_transfer', 'tenant_transfer')`,
        params: [v.transaction_id, v.account_id, v.amount, v.currency, v.booked_at],
      });
    }
    if (op.entity === 'subscriptions') {
      const next = {
        ...current.get(`subscriptions:${op.action === 'update' ? op.id : ''}`),
        ...op.values,
      };
      const changed =
        op.action === 'insert' ||
        Object.hasOwn(op.values, 'source_tenant_id') ||
        Object.hasOwn(op.values, 'source_account_id');
      if (!changed || next.source_tenant_id === null || next.source_tenant_id === undefined)
        continue;
      needs.push({
        tenantId: String(next.source_tenant_id),
        sql: 'SELECT 1 FROM accounts WHERE tenant_id = ?1 AND id = ?3',
        params: [next.source_account_id],
      });
    }
  }
  if (!needs.length) return [];
  if (!meta.userId || meta.source === 'mcp')
    throw new ChangeError('other household requires its owner in the app');
  const scopes = new Map<string, TenantScope>();
  const statements: D1PreparedStatement[] = [];
  for (const need of needs) {
    if (need.tenantId === scope.tenantId) throw new ChangeError('invalid source household');
    let other = scopes.get(need.tenantId);
    if (!other) {
      const found = await scope.forMembership(meta.userId, need.tenantId);
      if (!found || found.membership.role !== 'owner')
        throw new ChangeError('owner of the source household required');
      other = found;
      scopes.set(need.tenantId, other);
      statements.push(currentOwnerGuard(other, meta.userId));
    }
    // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
    statements.push(
      other.prepare(
        `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE NOT EXISTS (${need.sql})`,
        crypto.randomUUID(),
        ...need.params,
      ),
    );
  }
  return statements;
}
