import { parseModules, TenantScope, type Role } from '../tenancy';

/** Obsah tokenu (šifrovaný v KV). Rodina je pevná pro celé připojení. */
export type McpProps = { userId: string; tenantId: string; connectionId: string };

export const CONNECTION_DAYS = 30;

/** Připojení vytvořená dřív už neplatí, ani když klient token dál obnovuje. */
export const connectionCutoff = () =>
  new Date(Date.now() - CONNECTION_DAYS * 86_400_000).toISOString();

/** Host bez jediného vybraného modulu nemá co číst. */
export const mayConnect = ({ role, modules }: { role: Role; modules: unknown[] | null }) =>
  role !== 'guest' || Boolean(modules?.length);

/** Aktuální stav z D1; null = zrušené nebo prošlé připojení, zakázaný uživatel, host bez modulů, archivovaná rodina. */
export async function loadConnection(db: D1Database, props: McpProps): Promise<TenantScope | null> {
  const row = await db
    .prepare(
      `SELECT m.role, m.modules, t.name FROM mcp_connections c
       JOIN users u ON u.id = c.user_id
       JOIN memberships m ON m.tenant_id = c.tenant_id AND m.user_id = c.user_id
       JOIN tenants t ON t.id = c.tenant_id
       WHERE c.tenant_id = ?1 AND c.id = ?2 AND c.user_id = ?3 AND c.revoked_at IS NULL
         AND c.created_at > ?4 AND u.disabled = 0 AND t.archived_at IS NULL`,
    )
    .bind(props.tenantId, props.connectionId, props.userId, connectionCutoff())
    .first<{ role: Role; modules: string | null; name: string }>();
  if (!row) return null;
  const membership = {
    tenantId: props.tenantId,
    tenantName: row.name,
    role: row.role,
    modules: parseModules(row.modules),
  };
  return mayConnect(membership) ? new TenantScope(db, membership) : null;
}

export function connectionAudit(
  tenant: TenantScope,
  userId: string,
  connectionId: string,
  after: Record<string, unknown>,
): D1PreparedStatement {
  return tenant.prepare(
    `INSERT INTO audit_log (tenant_id, user_id, source, entity, entity_id, action, after)
     VALUES (?1, ?2, 'ui', 'mcp_connections', ?3, 'insert', ?4)`,
    userId,
    connectionId,
    JSON.stringify(after),
  );
}

/** Zruší uživatelova aktivní připojení vybraná podle `column` a zapíše to do auditu. */
export function revokeConnections(
  tenant: TenantScope,
  userId: string,
  column: 'id' | 'client_id',
  value: string,
  source: 'ui' | 'system',
): D1PreparedStatement[] {
  const active = `tenant_id = ?1 AND user_id = ?2 AND ${column} = ?3 AND revoked_at IS NULL`;
  return [
    tenant.prepare(
      `INSERT INTO audit_log (tenant_id, user_id, source, entity, entity_id, action, after)
       SELECT tenant_id, user_id, ?4, 'mcp_connections', id, 'update', '{"revoked":true}'
       FROM mcp_connections WHERE ${active}`,
      userId,
      value,
      source,
    ),
    tenant.prepare(
      `UPDATE mcp_connections SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE ${active}`,
      userId,
      value,
    ),
  ];
}

/**
 * Autorizační kód se smí vyměnit jen jednou, i když KV ještě vrací starý grant. Druhý pokus
 * (se správným PKCE) připojení zruší.
 */
export async function redeemCode(db: D1Database, props: McpProps): Promise<boolean> {
  const tenant = await loadConnection(db, props);
  if (!tenant) return false;
  const claimed = await tenant
    .prepare(
      `UPDATE mcp_connections SET code_redeemed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tenant_id = ?1 AND id = ?2 AND code_redeemed_at IS NULL`,
      props.connectionId,
    )
    .run();
  if (claimed.meta.changes === 1) return true;
  await tenant.batch(revokeConnections(tenant, props.userId, 'id', props.connectionId, 'system'));
  return false;
}
