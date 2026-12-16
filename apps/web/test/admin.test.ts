import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { flashOf, toastFrom } from './helpers/flash';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { runMaintenance } from '../src/maintenance';
import { loadConnection } from '../src/mcp/connections';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'mcp_connections',
    'accounts',
    'persons',
    'memberships',
    'sessions',
    'users',
    'tenants',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email, is_app_admin) VALUES ('admin', 'admin@example.com', 1),
        ('owner', 'o@example.com', 0), ('member', 'm@example.com', 0), ('new', 'n@example.com', 0)`,
    ),
    env.DB.prepare(
      `INSERT INTO users (id, email, disabled, is_app_admin) VALUES ('off', 'off@example.com', 1, 0),
        ('offadmin', 'offadmin@example.com', 1, 1)`,
    ),
    env.DB.prepare(
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B'), ('t3', 'Rodina C')",
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t2', 'owner', 'owner', NULL), ('t3', 'owner', 'guest', '[]')`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name) VALUES ('a1', 't1', 'Běžný'), ('a2', 't1', 'Spořicí'),
        ('a3', 't2', 'Běžný')`,
    ),
  ]);
});

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

async function get(path: string, user = 'admin') {
  return app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
}

async function post(path: string, form: [string, string][], user = 'admin', origin = BASE) {
  const headers: Record<string, string> = { cookie: await cookie(user) };
  if (origin) headers.origin = origin;
  return app.request(
    `${BASE}${path}`,
    { method: 'POST', headers, body: new URLSearchParams(form) },
    env,
  );
}

const count = async (sql: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).first<{ n: number }>())!.n;

const archivedAt = async (id: string) =>
  (
    await env.DB.prepare('SELECT archived_at FROM tenants WHERE id = ?1')
      .bind(id)
      .first<{ archived_at: string | null }>()
  )?.archived_at;

describe('správa domácností – přístup', () => {
  it('nesprávce dostane 404 na stránky i zápisy a nic se nezmění', async () => {
    for (const path of [
      '/sprava',
      '/sprava/domacnosti',
      '/sprava/domacnosti/nova',
      '/sprava/domacnosti/t1',
    ]) {
      expect((await get(path, 'owner')).status).toBe(404);
    }
    expect(
      (
        await post(
          '/sprava/domacnosti',
          [
            ['name', 'Cizí'],
            ['owner', 'owner'],
          ],
          'owner',
        )
      ).status,
    ).toBe(404);
    expect(
      (await post('/sprava/domacnosti/t1/archivovat', [['potvrzeno', '1']], 'owner')).status,
    ).toBe(404);
    expect((await post('/sprava/domacnosti/t1/nazev', [['name', 'X']], 'owner')).status).toBe(404);
    expect(
      (await post('/sprava/domacnosti/t1/vlastnik', [['owner', 'owner']], 'member')).status,
    ).toBe(404);
    expect(await count('tenants')).toBe(3);
    expect(await archivedAt('t1')).toBeNull();
    expect(await count('audit_log')).toBe(0);
  });

  it('zakázaný správce se nepřihlásí a nic nezmění', async () => {
    const res = await get('/sprava/domacnosti', 'offadmin');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login');
    expect(
      (
        await post(
          '/sprava/domacnosti',
          [
            ['name', 'X'],
            ['owner', 'owner'],
          ],
          'offadmin',
        )
      ).status,
    ).toBe(401);
    expect(await count('tenants')).toBe(3);
  });

  it('příznak se čte při každém požadavku', async () => {
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'admin', '2999-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    const req = () =>
      app.request(
        `${BASE}/sprava/domacnosti`,
        { headers: { cookie: `__Host-session=${token}` } },
        env,
      );
    expect((await req()).status).toBe(200);
    await env.DB.prepare("UPDATE users SET is_app_admin = 0 WHERE id = 'admin'").run();
    expect((await req()).status).toBe(404);
  });

  it('zápis bez stejného původu odmítne', async () => {
    for (const origin of ['', 'https://evil.example']) {
      const res = await post(
        '/sprava/domacnosti',
        [
          ['name', 'X'],
          ['owner', 'owner'],
        ],
        'admin',
        origin,
      );
      expect(res.status).toBe(403);
    }
    expect(await count('tenants')).toBe(3);
  });

  it('odkaz Správa domácností v přepínači vidí jen správce', async () => {
    await env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'admin', 'member')",
    ).run();
    expect(await (await get('/t/t1/', 'admin')).text()).toContain('href="/sprava/domacnosti"');
    expect(await (await get('/t/t1/', 'owner')).text()).not.toContain('/sprava/domacnosti');
  });
});

describe('správa domácností – seznam a změny', () => {
  it('seznam ukazuje název, vlastníka a počty, ne data rodiny', async () => {
    const res = await get('/sprava/domacnosti');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Rodina A');
    expect(html).toMatch(/Rodina A<\/strong><\/td><td>o@example.com<\/td><td>2<\/td><td>2<\/td>/);
    expect(html).toMatch(/Rodina C<\/strong><\/td><td><span class="error-text">bez vlastníka/);
    expect(html).not.toContain('Spořicí');
  });

  it('založení vytvoří rodinu, vlastnické členství a audit', async () => {
    const res = await post('/sprava/domacnosti', [
      ['name', ' Nová rodina '],
      ['owner', 'new'],
    ]);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/sprava/domacnosti');
    expect(toastFrom(res)?.text).toBe('Domácnost je založená.');
    const tenant = await env.DB.prepare(
      "SELECT id, kind, archived_at FROM tenants WHERE name = 'Nová rodina'",
    ).first<{ id: string; kind: string; archived_at: string | null }>();
    expect(tenant).toMatchObject({ kind: 'household', archived_at: null });
    const members = await env.DB.prepare(
      'SELECT user_id, role, modules FROM memberships WHERE tenant_id = ?1',
    )
      .bind(tenant!.id)
      .all();
    expect(members.results).toEqual([{ user_id: 'new', role: 'owner', modules: null }]);
    const audit = await env.DB.prepare(
      'SELECT user_id, source, entity, entity_id, action, after FROM audit_log WHERE tenant_id = ?1 ORDER BY id',
    )
      .bind(tenant!.id)
      .all();
    expect(audit.results).toEqual([
      {
        user_id: 'admin',
        source: 'ui',
        entity: 'tenants',
        entity_id: tenant!.id,
        action: 'insert',
        after: JSON.stringify({ name: 'Nová rodina' }),
      },
      {
        user_id: 'admin',
        source: 'ui',
        entity: 'memberships',
        entity_id: 'new',
        action: 'insert',
        after: JSON.stringify({ role: 'owner', modules: null }),
      },
    ]);
    const home = await get('/', 'new');
    expect(home.headers.get('location')).toBe(`/t/${tenant!.id}/`);
  });

  it('založení odmítne vlastníka mimo allowlist a prázdný název', async () => {
    for (const form of [
      [
        ['name', 'X'],
        ['owner', 'off'],
      ],
      [
        ['name', 'X'],
        ['owner', 'nikdo'],
      ],
      [
        ['name', '  '],
        ['owner', 'new'],
      ],
      [
        ['name', 'x'.repeat(101)],
        ['owner', 'new'],
      ],
    ] as [string, string][][]) {
      const res = await post('/sprava/domacnosti', form);
      expect(res.headers.get('location')).toBe('/sprava/domacnosti/nova');
      expect(toastFrom(res)?.kind).toBe('error');
    }
    expect(await count('tenants')).toBe(3);
    expect(await count('audit_log')).toBe(0);
  });

  it('formulář nové domácnosti nabízí jen povolené uživatele', async () => {
    const html = await (await get('/sprava/domacnosti/nova')).text();
    expect(html).toContain('n@example.com');
    expect(html).not.toContain('off@example.com');
  });

  it('přejmenování se audituje', async () => {
    const res = await post('/sprava/domacnosti/t1/nazev', [['name', 'Rodina Nová']]);
    expect(res.headers.get('location')).toBe('/sprava/domacnosti/t1');
    expect(flashOf(res)?.k).toBe('saved');
    expect(await env.DB.prepare("SELECT name FROM tenants WHERE id = 't1'").first('name')).toBe(
      'Rodina Nová',
    );
    const audit = await env.DB.prepare(
      "SELECT user_id, entity, before, after FROM audit_log WHERE tenant_id = 't1'",
    ).first();
    expect(audit).toEqual({
      user_id: 'admin',
      entity: 'tenants',
      before: JSON.stringify({ name: 'Rodina A' }),
      after: JSON.stringify({ name: 'Rodina Nová' }),
    });
    expect((await post('/sprava/domacnosti/nic/nazev', [['name', 'X']])).status).toBe(404);
  });

  it('archivace vyžaduje potvrzení a audituje se, obnovení ji vrátí', async () => {
    const denied = await post('/sprava/domacnosti/t2/archivovat', []);
    expect(flashOf(denied)?.k).toBe('confirm_required');
    expect(await archivedAt('t2')).toBeNull();

    const res = await post('/sprava/domacnosti/t2/archivovat', [['potvrzeno', '1']]);
    expect(flashOf(res)?.k).toBe('household_archived');
    const at = await archivedAt('t2');
    expect(at).toBeTruthy();
    expect(await count("accounts WHERE tenant_id = 't2'")).toBe(1);
    expect(await count("memberships WHERE tenant_id = 't2'")).toBe(1);
    const list = await (await get('/sprava/domacnosti')).text();
    expect(list).toContain('Archivováno');
    expect(list).toContain('/sprava/domacnosti/t2/obnovit');

    const restored = await post('/sprava/domacnosti/t2/obnovit', []);
    expect(flashOf(restored)?.k).toBe('household_restored');
    expect(await archivedAt('t2')).toBeNull();
    const audit = await env.DB.prepare(
      "SELECT before, after FROM audit_log WHERE tenant_id = 't2' AND entity = 'tenants' ORDER BY id",
    ).all<{ before: string; after: string }>();
    expect(audit.results).toEqual([
      { before: JSON.stringify({ archived_at: null }), after: JSON.stringify({ archived_at: at }) },
      { before: JSON.stringify({ archived_at: at }), after: JSON.stringify({ archived_at: null }) },
    ]);
  });

  it('změna vlastníka povýší vybraného a dosavadního vlastníka ponechá jako člena', async () => {
    const res = await post('/sprava/domacnosti/t1/vlastnik', [['owner', 'member']]);
    expect(flashOf(res)?.k).toBe('owner_changed');
    const rows = await env.DB.prepare(
      "SELECT user_id, role FROM memberships WHERE tenant_id = 't1' ORDER BY user_id",
    ).all();
    expect(rows.results).toEqual([
      { user_id: 'member', role: 'owner' },
      { user_id: 'owner', role: 'member' },
    ]);
    expect(
      await count(
        "audit_log WHERE tenant_id = 't1' AND entity = 'memberships' AND user_id = 'admin'",
      ),
    ).toBe(2);

    // Host bez modulů v t3 se stane vlastníkem s plným přístupem, nový uživatel se přidá.
    await post('/sprava/domacnosti/t3/vlastnik', [['owner', 'owner']]);
    expect(
      await env.DB.prepare(
        "SELECT role, modules FROM memberships WHERE tenant_id = 't3' AND user_id = 'owner'",
      ).first(),
    ).toEqual({ role: 'owner', modules: null });
    await post('/sprava/domacnosti/t3/vlastnik', [['owner', 'new']]);
    const t3 = await env.DB.prepare(
      "SELECT user_id, role FROM memberships WHERE tenant_id = 't3' ORDER BY user_id",
    ).all();
    expect(t3.results).toEqual([
      { user_id: 'new', role: 'owner' },
      { user_id: 'owner', role: 'member' },
    ]);
  });

  it('změna vlastníka odmítne zakázaného uživatele a beze změny nic nezapíše', async () => {
    const res = await post('/sprava/domacnosti/t1/vlastnik', [['owner', 'off']]);
    expect(flashOf(res)?.k).toBe('owner_invalid');
    await post('/sprava/domacnosti/t1/vlastnik', [['owner', 'owner']]);
    expect(await count('audit_log')).toBe(0);
  });
});

describe('archivovaná domácnost', () => {
  beforeEach(async () => {
    await env.DB.prepare(
      "UPDATE tenants SET archived_at = '2026-12-01T00:00:00.000Z' WHERE id = 't2'",
    ).run();
  });

  it('se nenabízí v přepínači ani ve výběru a neotevře se', async () => {
    const page = await (await get('/t/t1/', 'owner')).text();
    expect(page).not.toContain('Rodina B');
    const pick = await (await get('/?vyber=1', 'owner')).text();
    expect(pick).toContain('Rodina A');
    expect(pick).not.toContain('Rodina B');
    expect((await get('/t/t2/', 'owner')).status).toBe(404);
    expect((await get('/t/t2/ucty', 'owner')).status).toBe(404);
  });

  it('uložená výchozí domácnost se ignoruje', async () => {
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member', modules = NULL WHERE tenant_id = 't3'",
    ).run();
    await env.DB.prepare("UPDATE users SET default_tenant_id = 't2' WHERE id = 'owner'").run();
    const res = await get('/', 'owner');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Vyberte domácnost');
    const saved = await post(
      '/vychozi-domacnost',
      [
        ['tenant', 't2'],
        ['remember', '1'],
      ],
      'owner',
    );
    expect(saved.status).toBe(404);
  });

  it('MCP připojení a noční údržba ji vynechají', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO mcp_connections (id, user_id, client_id, client_name, redirect_host, scopes)
         VALUES ('c2', 'owner', 'cl', 'Klient', 'client.example', 'mcp:read')`,
      ),
      env.DB.prepare(
        `INSERT INTO mcp_connection_households (connection_id, tenant_id, user_id, level)
         VALUES ('c2', 't2', 'owner', 'read')`,
      ),
    ]);
    const props = { userId: 'owner', connectionId: 'c2' };
    const households = async () =>
      (await loadConnection(env.DB, props))?.households.map((h) => h.membership.tenantId);
    expect(await households()).toEqual([]);
    await env.DB.prepare("UPDATE tenants SET archived_at = NULL WHERE id = 't2'").run();
    expect(await households()).toEqual(['t2']);
    await env.DB.prepare("UPDATE tenants SET archived_at = 'x' WHERE id = 't2'").run();
    expect(Object.keys(await runMaintenance(env)).sort()).toEqual(['t1', 't3']);
  });
});
