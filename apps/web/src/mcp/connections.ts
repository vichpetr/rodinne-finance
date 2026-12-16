import { MODULES, parseModules, TenantScope, type Membership, type Module } from '../tenancy';
import { SCOPE_WRITE } from './config';

/**
 * Obsah tokenu (šifrovaný v KV): uživatel a připojení. Domácnosti a úrovně se čtou z D1.
 * `tenantId` nesou jen tokeny vydané před RFIN-69; ignoruje se.
 */
export type McpProps = { userId: string; connectionId: string; tenantId?: string };

/** read = čtení, propose = i návrhy sad změn, apply = i jejich schválení, odmítnutí a vrácení přes MCP. */
export const LEVELS = ['read', 'propose', 'apply'] as const;
export type Level = (typeof LEVELS)[number];

export const LEVEL_LABELS: Record<Level | 'none', string> = {
  none: 'Bez přístupu',
  read: 'Čtení',
  propose: 'Návrhy ke schválení',
  apply: 'Návrhy i schvalování',
};

export type HouseholdAccess = {
  membership: Membership;
  /** Úroveň omezená aktuální rolí a scope připojení. */
  level: Level;
  /** Uložená úroveň, jak ji uživatel zvolil. */
  storedLevel: Level;
  /** Uložené zúžení modulů (null = vše, co dovolí role). */
  grantModules: Module[] | null;
  /** Moduly, které připojení u domácnosti skutečně smí číst. */
  modules: Module[];
};

export type Connection = { scopes: string[]; households: HouseholdAccess[] };

export const CONNECTION_DAYS = 30;

/** Připojení vytvořená dřív už neplatí, ani když klient token dál obnovuje. */
export const connectionCutoff = () =>
  new Date(Date.now() - CONNECTION_DAYS * 86_400_000).toISOString();

/** Moduly, které role dovoluje číst. */
export const roleModules = (membership: Membership): Module[] =>
  membership.role === 'guest' ? (membership.modules ?? []) : [...MODULES];

/** Host bez jediného vybraného modulu nemá co číst. */
export const mayConnect = (membership: Membership) => roleModules(membership).length > 0;

export const isLevel = (value: unknown): value is Level =>
  (LEVELS as readonly unknown[]).includes(value);

/** Nejvyšší úroveň, kterou role a scope dovolí. */
export const maxLevel = (membership: Membership, scopes: string[]): Level =>
  membership.role === 'owner' && scopes.includes(SCOPE_WRITE) ? 'apply' : 'read';

const capLevel = (level: Level, max: Level): Level =>
  LEVELS.indexOf(level) > LEVELS.indexOf(max) ? max : level;

export function householdAccess(
  membership: Membership,
  scopes: string[],
  storedLevel: Level,
  grantModules: Module[] | null,
): HouseholdAccess {
  const allowed = roleModules(membership);
  return {
    membership,
    storedLevel,
    level: capLevel(storedLevel, maxLevel(membership, scopes)),
    grantModules,
    modules: grantModules ? allowed.filter((m) => grantModules.includes(m)) : allowed,
  };
}

/**
 * Aktuální stav z D1; null = zrušené nebo prošlé připojení, zakázaný uživatel. Domácnosti jen
 * s platným členstvím, nearchivované a s aspoň jedním čitelným modulem.
 */
export async function loadConnection(db: D1Database, props: McpProps): Promise<Connection | null> {
  const rows = await db
    .prepare(
      `SELECT c.scopes, h.tenant_id, h.level, h.modules AS grant_modules, m.role, m.modules, t.name
       FROM mcp_connections c
       JOIN users u ON u.id = c.user_id
       LEFT JOIN mcp_connection_households h ON h.connection_id = c.id
       LEFT JOIN memberships m ON m.tenant_id = h.tenant_id AND m.user_id = c.user_id
       LEFT JOIN tenants t ON t.id = h.tenant_id AND t.archived_at IS NULL
       WHERE c.id = ?1 AND c.user_id = ?2 AND c.revoked_at IS NULL AND c.created_at > ?3
         AND u.disabled = 0
       ORDER BY t.name`,
    )
    .bind(props.connectionId, props.userId, connectionCutoff())
    .all<{
      scopes: string;
      tenant_id: string | null;
      level: Level | null;
      grant_modules: string | null;
      role: Membership['role'] | null;
      modules: string | null;
      name: string | null;
    }>();
  const first = rows.results[0];
  if (!first) return null;
  const scopes = first.scopes.split(' ');
  const households = rows.results.flatMap((r) => {
    if (!r.tenant_id || !r.role || r.name === null || !isLevel(r.level)) return [];
    const membership: Membership = {
      tenantId: r.tenant_id,
      tenantName: r.name,
      role: r.role,
      modules: parseModules(r.modules),
    };
    const access = householdAccess(membership, scopes, r.level, parseModules(r.grant_modules));
    return access.modules.length ? [access] : [];
  });
  return { scopes, households };
}

/** Rozsah jedné domácnosti omezený úrovní a moduly připojení. */
export const householdScope = (db: D1Database, access: HouseholdAccess) =>
  new TenantScope(db, access.membership, {
    modules: access.modules,
    write: access.level !== 'read',
  });

export type Grant = { level: Level; modules: Module[] | null };

/**
 * Nastaví nebo odebere (null) přístup připojení k domácnosti a zapíše změnu do auditu domácnosti.
 * Volající ověřuje, že změnu smí udělat (vlastní připojení, role, vlastník jen odebírá).
 */
export function grantStatements(
  tenant: TenantScope,
  actorId: string,
  connectionId: string,
  connectionUserId: string,
  before: Grant | null,
  after: Grant | null,
  source: 'ui' | 'system' = 'ui',
): D1PreparedStatement[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  const write = after
    ? tenant.prepare(
        `INSERT INTO mcp_connection_households (tenant_id, connection_id, user_id, level, modules)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (connection_id, tenant_id) DO UPDATE SET level = excluded.level,
           modules = excluded.modules, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        connectionId,
        connectionUserId,
        after.level,
        after.modules ? JSON.stringify(after.modules) : null,
      )
    : tenant.prepare(
        'DELETE FROM mcp_connection_households WHERE tenant_id = ?1 AND connection_id = ?2',
        connectionId,
      );
  return [
    write,
    tenant.prepare(
      `INSERT INTO audit_log (tenant_id, user_id, source, entity, entity_id, action, before, after)
       VALUES (?1, ?2, ?3, 'mcp_connection_households', ?4, ?5, ?6, ?7)`,
      actorId,
      source,
      connectionId,
      before ? (after ? 'update' : 'delete') : 'insert',
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null,
    ),
  ];
}

/**
 * Zruší uživatelova aktivní připojení vybraná podle `column`; zrušení se zapíše do auditu každé
 * domácnosti, ke které připojení mělo přístup.
 */
export function revokeConnections(
  db: D1Database,
  userId: string,
  column: 'id' | 'client_id',
  value: string,
  source: 'ui' | 'system',
): D1PreparedStatement[] {
  const active = `c.user_id = ?1 AND c.${column} = ?2 AND c.revoked_at IS NULL`;
  return [
    db
      .prepare(
        `INSERT INTO audit_log (tenant_id, user_id, source, entity, entity_id, action, after)
         SELECT h.tenant_id, c.user_id, ?3, 'mcp_connections', c.id, 'update', '{"revoked":true}'
         FROM mcp_connections c JOIN mcp_connection_households h ON h.connection_id = c.id
         WHERE ${active}`,
      )
      .bind(userId, value, source),
    db
      .prepare(
        `UPDATE mcp_connections SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id IN (SELECT c.id FROM mcp_connections c WHERE ${active})`,
      )
      .bind(userId, value),
  ];
}

/**
 * Autorizační kód se smí vyměnit jen jednou, i když KV ještě vrací starý grant. Druhý pokus
 * (se správným PKCE) připojení zruší.
 */
export async function redeemCode(db: D1Database, props: McpProps): Promise<boolean> {
  if (!(await loadConnection(db, props))) return false;
  const claimed = await db
    .prepare(
      `UPDATE mcp_connections SET code_redeemed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?1 AND user_id = ?2 AND code_redeemed_at IS NULL`,
    )
    .bind(props.connectionId, props.userId)
    .run();
  if (claimed.meta.changes === 1) return true;
  await db.batch(revokeConnections(db, props.userId, 'id', props.connectionId, 'system'));
  return false;
}
