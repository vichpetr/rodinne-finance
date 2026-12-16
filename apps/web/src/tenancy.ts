import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './types';

export const MODULES = [
  'transactions',
  'investments',
  'subscriptions',
  'documents',
  'contracts',
  'networth',
] as const;
export type Module = (typeof MODULES)[number];
export type Role = 'owner' | 'member' | 'guest';
export type Access = 'read' | 'write';

export type Membership = {
  tenantId: string;
  tenantName: string;
  role: Role;
  modules: Module[] | null;
};

export class TenantAccessError extends Error {}

/** Zúžení přístupu MCP připojením (RFIN-69): moduly (null = vše, co dovolí role) a zda smí zapisovat. */
export type ScopeLimits = { modules: Module[] | null; write: boolean };

const TENANT_PARAM = /\btenant_id\b[\s\S]*\?1\b|\?1\b[\s\S]*\btenant_id\b/;

/**
 * Jediný vstup k datům rodiny. Parametr ?1 je vždy tenant_id a dotaz ho musí použít,
 * jinak se ani nespustí.
 */
export class TenantScope {
  constructor(
    private readonly db: D1Database,
    readonly membership: Membership,
    readonly limits: ScopeLimits | null = null,
  ) {}

  get tenantId(): string {
    return this.membership.tenantId;
  }

  can(module: Module, access: Access): boolean {
    const limits = this.limits;
    if (
      limits &&
      (!(limits.modules?.includes(module) ?? true) || (access === 'write' && !limits.write))
    )
      return false;
    const { role, modules } = this.membership;
    if (role === 'owner') return true;
    if (access === 'write') return false;
    if (role === 'member') return true;
    return modules?.includes(module) ?? false;
  }

  require(module: Module, access: Access): void {
    if (!this.can(module, access)) throw new TenantAccessError(`${access} ${module}`);
  }

  batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    return this.db.batch(statements);
  }

  /** Rozsah jiné rodiny téhož uživatele, jen podle jeho aktuálního členství (null bez přístupu). */
  async forMembership(userId: string, tenantId: string): Promise<TenantScope | null> {
    // Připojení MCP pracuje vždy jen s jednou domácností.
    if (this.limits) return null;
    const membership = (await listMemberships(this.db, userId)).find(
      (m) => m.tenantId === tenantId,
    );
    return membership ? new TenantScope(this.db, membership) : null;
  }

  prepare(sql: string, ...params: unknown[]): D1PreparedStatement {
    if (!TENANT_PARAM.test(sql)) {
      throw new TenantAccessError('query must filter by tenant_id = ?1');
    }
    return this.db.prepare(sql).bind(this.tenantId, ...params);
  }
}

/** Členství v nearchivovaných domácnostech; archivovaná se nikde nenabízí ani neotevře (RFIN-60). */
export async function listMemberships(db: D1Database, userId: string): Promise<Membership[]> {
  const rows = await db
    .prepare(
      `SELECT m.tenant_id, t.name, m.role, m.modules FROM memberships m
       JOIN tenants t ON t.id = m.tenant_id WHERE m.user_id = ?1 AND t.archived_at IS NULL
       ORDER BY t.name`,
    )
    .bind(userId)
    .all<{ tenant_id: string; name: string; role: Role; modules: string | null }>();
  return rows.results.map((r) => ({
    tenantId: r.tenant_id,
    tenantName: r.name,
    role: r.role,
    modules: parseModules(r.modules),
  }));
}

export function parseModules(value: string | null): Module[] | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((m): m is Module => (MODULES as readonly string[]).includes(m));
}

/** Pro cesty /t/:tenantId/*. Cizí, archivovaná nebo neexistující rodina vrací 404, aby neprozradila, že existuje. */
export const requireTenant: MiddlewareHandler<AppEnv> = async (c, next) => {
  const tenantId = c.req.param('tenantId');
  const memberships = await listMemberships(c.env.DB, c.get('user').id);
  const membership = memberships.find((m) => m.tenantId === tenantId);
  if (!membership) return c.notFound();
  c.set('memberships', memberships);
  c.set('tenant', new TenantScope(c.env.DB, membership));
  await next();
};
