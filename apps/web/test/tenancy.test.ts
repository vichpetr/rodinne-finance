import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { listMemberships, TenantAccessError, TenantScope } from '../src/tenancy';

const BASE = 'https://app.test';
const app = createApp();

async function sessionFor(userId: string): Promise<string> {
  const token = `token-${userId}`;
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

function get(path: string, cookie: string) {
  return app.request(`${BASE}${path}`, { headers: { cookie } }, env);
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare('DELETE FROM memberships'),
    env.DB.prepare('DELETE FROM tenants'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'owner@example.com'), ('guest', 'guest@example.com'), ('other', 'other@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES
        ('t1', 'owner', 'owner', NULL),
        ('t1', 'guest', 'guest', '["subscriptions"]'),
        ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name) VALUES
        ('a1', 't1', 'Účet A1'), ('a2', 't1', 'Účet A2'), ('b1', 't2', 'Účet B1')`,
    ),
  ]);
});

describe('tenant scope', () => {
  it('refuses queries that do not filter by tenant', async () => {
    const [m] = await listMemberships(env.DB, 'owner');
    const scope = new TenantScope(env.DB, m!);
    expect(() => scope.prepare('SELECT * FROM accounts')).toThrow(TenantAccessError);
    expect(() => scope.prepare('SELECT * FROM accounts WHERE id = ?1')).toThrow(TenantAccessError);
  });

  it('returns only rows of its own tenant', async () => {
    const [m] = await listMemberships(env.DB, 'owner');
    const scope = new TenantScope(env.DB, m!);
    const rows = await scope
      .prepare('SELECT id FROM accounts WHERE tenant_id = ?1 ORDER BY id')
      .all<{ id: string }>();
    expect(rows.results.map((r) => r.id)).toEqual(['a1', 'a2']);
    const foreign = await scope
      .prepare('SELECT id FROM accounts WHERE tenant_id = ?1 AND id = ?2', 'b1')
      .first();
    expect(foreign).toBeNull();
  });

  it('applies roles and modules', async () => {
    const owner = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const guest = new TenantScope(env.DB, (await listMemberships(env.DB, 'guest'))[0]!);
    const member = new TenantScope(env.DB, { ...guest.membership, role: 'member' });
    expect(owner.can('investments', 'write')).toBe(true);
    expect(member.can('investments', 'read')).toBe(true);
    expect(member.can('investments', 'write')).toBe(false);
    expect(guest.can('subscriptions', 'read')).toBe(true);
    expect(guest.can('transactions', 'read')).toBe(false);
    expect(guest.can('subscriptions', 'write')).toBe(false);
  });
});

describe('tenant routes', () => {
  it('lists only the families of the user', async () => {
    const cookie = await sessionFor('owner');
    const res = await get('/', cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/t/t1/');
    const body = await (await get('/t/t1/', cookie)).text();
    expect(body).toContain('Rodina A');
    expect(body).not.toContain('Rodina B');
    expect(body).not.toContain('/t/t2/');
  });

  it('shows own family data', async () => {
    const res = await get('/t/t1/', await sessionFor('owner'));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>Přehled domácnosti</h1>');
    expect(html).toContain('<div class="kpi-title">Příjmy</div>');
  });

  it('hides foreign and unknown families as 404', async () => {
    const cookie = await sessionFor('owner');
    expect((await get('/t/t2/', cookie)).status).toBe(404);
    expect((await get('/t/nope/', cookie)).status).toBe(404);
  });

  it('forbids modules a guest cannot see', async () => {
    const cookie = await sessionFor('guest');
    const res = await get('/t/t1/', cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('nezahrnuje žádnou stránku s přehledem');
    expect(html).not.toContain('Sledované účty');
    expect((await get('/t/t1/pohyby', cookie)).status).toBe(403);
  });
});
