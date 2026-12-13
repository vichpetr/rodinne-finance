import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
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
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member')",
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jan'), ('p2', 't2', 'Cizí')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('a1', 't1', 'Běžný', '000000-1111111111', '9901')",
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

async function post(path: string, form: Record<string, string>, user = 'owner') {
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

const valid = {
  name: 'Spořicí',
  number: '000000-2222222222',
  bank_code: '9902',
  iban: '',
  kind: 'savings',
  currency: 'czk',
  owner_person_id: 'p1',
  tracked: 'on',
  opened_at: '2020-01-31',
  closed_at: '',
};

describe('správa účtů', () => {
  it('ukáže seznam členovi, upravovat smí jen vlastník', async () => {
    const list = await app.request(
      `${BASE}/t/t1/ucty`,
      { headers: { cookie: await cookie('member') } },
      env,
    );
    expect(list.status).toBe(200);
    const html = await list.text();
    expect(html).toContain('Běžný');
    expect(html).not.toContain('Přidat účet');
    expect((await post('/t/t1/ucty/novy', valid, 'member')).status).toBe(403);
    expect((await post('/t/t1/ucty/a1', valid, 'member')).status).toBe(403);
  });

  it('přidá účet přes sadu změn s auditem', async () => {
    const res = await post('/t/t1/ucty/novy', valid);
    expect(res.status).toBe(303);
    const row = await env.DB.prepare("SELECT * FROM accounts WHERE name = 'Spořicí'").first();
    expect(row).toMatchObject({
      tenant_id: 't1',
      number: '000000-2222222222',
      bank_code: '9902',
      kind: 'savings',
      currency: 'CZK',
      owner_person_id: 'p1',
      tracked: 1,
      opened_at: '2020-01-31',
      closed_at: null,
    });
    const audit = await env.DB.prepare(
      "SELECT a.action, c.source FROM audit_log a JOIN change_sets c ON c.id = a.change_set_id WHERE a.entity = 'accounts'",
    ).all();
    expect(audit.results).toEqual([{ action: 'insert', source: 'ui' }]);
  });

  it('odmítne neplatné hodnoty, duplicitní číslo a osobu z jiné rodiny', async () => {
    const bad = await post('/t/t1/ucty/novy', {
      ...valid,
      name: '',
      kind: 'x',
      opened_at: '31.1.2020',
    });
    expect(bad.status).toBe(400);
    const text = await bad.text();
    expect(text).toContain('Chybí název účtu');
    expect(text).toContain('Neznámý druh účtu');
    expect(text).toContain('Datum založení není platné');
    const dup = await post('/t/t1/ucty/novy', {
      ...valid,
      number: '000000-1111111111',
      bank_code: '9901',
    });
    expect(dup.status).toBe(400);
    expect(await dup.text()).toContain('už je evidovaný');
    const foreign = await post('/t/t1/ucty/novy', { ...valid, owner_person_id: 'p2' });
    expect(foreign.status).toBe(400);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM accounts').first()).toEqual({ n: 1 });
  });

  it('uloží jen změněné hodnoty a zaznamená je v auditu', async () => {
    const res = await post('/t/t1/ucty/a1', {
      ...valid,
      name: 'Běžný Jan',
      number: '000000-1111111111',
      bank_code: '9901',
      kind: 'current',
      closed_at: '2026-06-30',
      tracked: '',
    });
    expect(res.status).toBe(303);
    const audit = await env.DB.prepare(
      "SELECT before, after FROM audit_log WHERE entity = 'accounts'",
    ).first<{
      before: string;
      after: string;
    }>();
    const after = JSON.parse(audit!.after);
    expect(Object.keys(after).sort()).toEqual(
      ['closed_at', 'name', 'opened_at', 'owner_person_id', 'tracked'].sort(),
    );
    expect(after).toMatchObject({ name: 'Běžný Jan', tracked: 0, closed_at: '2026-06-30' });
    expect(JSON.parse(audit!.before)).toMatchObject({ name: 'Běžný', tracked: 1 });
    const page = await app.request(
      `${BASE}/t/t1/ucty`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(await page.text()).toContain('zrušen 30. 06. 2026');
  });

  it('nenajde účet jiné rodiny', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name) VALUES ('b1', 't2', 'Cizí účet')",
    ).run();
    const res = await app.request(
      `${BASE}/t/t1/ucty/b1`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(res.status).toBe(404);
  });
});
