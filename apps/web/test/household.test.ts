import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { toastFrom } from './helpers/flash';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'accounts',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('other', 'x@example.com')`,
    ),
    env.DB.prepare("INSERT INTO users (id, email, disabled) VALUES ('off', 'off@example.com', 1)"),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member'), ('t2', 'other', 'owner')",
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jan'), ('p2', 't2', 'Cizí')",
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

async function get(path: string, user = 'owner') {
  return app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
}

async function post(path: string, form: [string, string][], user = 'owner') {
  return app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );
}

const message = (res: Response) => toastFrom(res)?.text ?? '';

const memberships = async () =>
  (
    await env.DB.prepare(
      "SELECT user_id, role, modules FROM memberships WHERE tenant_id = 't1' ORDER BY user_id",
    ).all()
  ).results;

describe('domácnost', () => {
  it('člen vidí osoby a přístupy, ale nic nezmění', async () => {
    const res = await get('/t/t1/domacnost', 'member');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Jan');
    expect(html).toContain('o@example.com');
    expect(html).not.toContain('Cizí');
    expect(html).not.toContain('<form class="inline" method="post" action="/t/t1/domacnost/nazev"');
    expect((await post('/t/t1/domacnost/nazev', [['name', 'X']], 'member')).status).toBe(403);
    expect((await post('/t/t1/domacnost/osoby', [['name', 'X']], 'member')).status).toBe(403);
    expect((await post('/t/t1/domacnost/uzivatele/member/odebrat', [], 'member')).status).toBe(403);
  });

  it('přejmenuje domácnost a přidá a upraví osobu s auditem', async () => {
    expect((await post('/t/t1/domacnost/nazev', [['name', 'Rodina Nová']])).status).toBe(303);
    expect(await env.DB.prepare("SELECT name FROM tenants WHERE id = 't1'").first()).toEqual({
      name: 'Rodina Nová',
    });
    expect(await env.DB.prepare("SELECT name FROM tenants WHERE id = 't2'").first()).toEqual({
      name: 'Rodina B',
    });

    await post('/t/t1/domacnost/osoby', [['name', 'Eva']]);
    const eva = await env.DB.prepare(
      "SELECT id, tenant_id, active FROM persons WHERE name = 'Eva'",
    ).first<{ id: string }>();
    expect(eva).toMatchObject({ tenant_id: 't1', active: 1 });

    await post('/t/t1/domacnost/osoby/p1', [
      ['name', 'Jan Novák'],
      ['user_id', 'member'],
    ]);
    expect(
      await env.DB.prepare("SELECT name, user_id, active FROM persons WHERE id = 'p1'").first(),
    ).toEqual({
      name: 'Jan Novák',
      user_id: 'member',
      active: 0,
    });
    const audit = await env.DB.prepare('SELECT entity, action FROM audit_log ORDER BY id').all();
    expect(audit.results).toEqual([
      { entity: 'tenants', action: 'update' },
      { entity: 'persons', action: 'insert' },
      { entity: 'persons', action: 'update' },
    ]);
  });

  it('nepropojí osobu s uživatelem mimo domácnost ani neupraví osobu jiné rodiny', async () => {
    const res = await post('/t/t1/domacnost/osoby/p1', [
      ['name', 'Jan'],
      ['user_id', 'other'],
      ['active', 'on'],
    ]);
    expect(message(res)).toContain('Přihlášení musí patřit');
    expect((await post('/t/t1/domacnost/osoby/p2', [['name', 'X']])).status).toBe(404);
  });

  it('přidá přístup jen povolené adrese a nastaví hostovi moduly', async () => {
    const unknown = await post('/t/t1/domacnost/uzivatele', [
      ['email', 'nikdo@example.com'],
      ['role', 'member'],
    ]);
    expect(message(unknown)).toContain('nemá povolené přihlášení');
    const disabled = await post('/t/t1/domacnost/uzivatele', [
      ['email', 'off@example.com'],
      ['role', 'member'],
    ]);
    expect(message(disabled)).toContain('nemá povolené přihlášení');

    await post('/t/t1/domacnost/uzivatele', [
      ['email', 'X@example.com'],
      ['role', 'guest'],
    ]);
    await post('/t/t1/domacnost/uzivatele/other', [
      ['role', 'guest'],
      ['modules', 'subscriptions'],
      ['modules', 'neexistuje'],
    ]);
    expect(await memberships()).toContainEqual({
      user_id: 'other',
      role: 'guest',
      modules: '["subscriptions"]',
    });
    const guestView = await get('/t/t1/', 'other');
    expect(guestView.status).toBe(200);
    expect(await guestView.text()).not.toContain('Sledované účty');
    expect((await get('/t/t1/pohyby', 'other')).status).toBe(403);
  });

  it('nedovolí odebrat ani snížit posledního vlastníka', async () => {
    const demote = await post('/t/t1/domacnost/uzivatele/owner', [['role', 'member']]);
    expect(message(demote)).toContain('aspoň jednoho vlastníka');
    await post('/t/t1/domacnost/uzivatele/owner/odebrat', []);
    expect(await memberships()).toContainEqual({ user_id: 'owner', role: 'owner', modules: null });

    await post('/t/t1/domacnost/uzivatele/member/odebrat', []);
    expect((await memberships()).map((m) => m.user_id)).toEqual(['owner']);
    const audit = await env.DB.prepare(
      "SELECT entity_id, action FROM audit_log WHERE entity = 'memberships'",
    ).all();
    expect(audit.results).toEqual([{ entity_id: 'member', action: 'delete' }]);
  });
});
