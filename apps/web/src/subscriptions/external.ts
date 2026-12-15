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
 * Guardy ve zdrojové rodině pro vazby sdíleného předplatného. Každá operace na předplatném nebo úhradě, která
 * před změnou nebo po ní míří do jiné rodiny, vyžaduje jejího aktuálního vlastníka při návrhu, schválení
 * i vrácení (stejná D1 dávka). Nová vazba navíc ověří účet či pohyb přes TenantScope dané rodiny.
 */
export async function externalGuards(
  scope: TenantScope,
  meta: ChangeMeta,
  ops: Operation[],
  current: Map<string, Row | undefined>,
): Promise<D1PreparedStatement[]> {
  const owners = new Set<string>();
  const needs: { tenantId: string; sql: string; params: unknown[] }[] = [];
  const foreign = (value: unknown, own: boolean): string | null =>
    typeof value === 'string' && (!own || value !== scope.tenantId) ? value : null;
  for (const op of ops) {
    if (op.entity !== 'subscriptions' && op.entity !== 'subscription_payments') continue;
    const before = op.action === 'insert' ? undefined : current.get(`${op.entity}:${op.id}`);
    const values = op.action === 'delete' ? {} : op.values;
    const next = op.action === 'delete' ? undefined : { ...before, ...values };
    if (op.entity === 'subscription_payments') {
      for (const row of [before, next]) {
        const tenantId = foreign(row?.transaction_tenant_id, true);
        if (tenantId) owners.add(tenantId);
      }
      const tenantId = foreign(next?.transaction_tenant_id, true);
      if (op.action === 'insert' && tenantId)
        needs.push({
          tenantId,
          sql: `SELECT 1 FROM transactions WHERE tenant_id = ?1 AND id = ?3 AND account_id = ?4 AND amount = ?5
          AND currency = ?6 AND booked_at = ?7 AND coalesce(type, '') NOT IN ('internal_transfer', 'tenant_transfer')`,
          params: [
            next!.transaction_id,
            next!.account_id,
            next!.amount,
            next!.currency,
            next!.booked_at,
          ],
        });
      continue;
    }
    for (const row of [before, next]) {
      const tenantId = foreign(row?.source_tenant_id, false);
      if (tenantId) owners.add(tenantId);
    }
    const tenantId = foreign(next?.source_tenant_id, false);
    if (
      tenantId &&
      (op.action === 'insert' ||
        Object.hasOwn(values, 'source_tenant_id') ||
        Object.hasOwn(values, 'source_account_id'))
    )
      needs.push({
        tenantId,
        sql: 'SELECT 1 FROM accounts WHERE tenant_id = ?1 AND id = ?3',
        params: [next!.source_account_id],
      });
  }
  if (!owners.size) return [];
  if (!meta.userId || meta.source === 'mcp')
    throw new ChangeError('other household requires its owner in the app');
  const scopes = new Map<string, TenantScope>();
  const statements: D1PreparedStatement[] = [];
  for (const tenantId of owners) {
    if (tenantId === scope.tenantId) throw new ChangeError('invalid source household');
    const other = await scope.forMembership(meta.userId, tenantId);
    if (!other || other.membership.role !== 'owner')
      throw new ChangeError('owner of the source household required');
    scopes.set(tenantId, other);
    statements.push(currentOwnerGuard(other, meta.userId));
  }
  for (const need of needs)
    // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
    statements.push(
      scopes
        .get(need.tenantId)!
        .prepare(
          `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE NOT EXISTS (${need.sql})`,
          crypto.randomUUID(),
          ...need.params,
        ),
    );
  return statements;
}
