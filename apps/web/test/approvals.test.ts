import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { applyProposed } from '../src/changes';
import { sha256Hex } from '../src/crypto';
import { proposeApproved } from '../src/mcp/approved-changes';
import { listMemberships, TenantScope } from '../src/tenancy';

const BASE = 'https://finance.example';

async function scopeFor(tenant: string) {
  return new TenantScope(
    env.DB,
    (await listMemberships(env.DB, 'owner')).find((m) => m.tenantId === tenant)!,
  );
}

async function cookie(user: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), user)
    .run();
  return `__Host-session=${token}`;
}

const get = async (path: string, user: string, extra = '') => {
  const c = await cookie(user);
  return app.request(`${BASE}${path}`, { headers: { cookie: extra ? `${c}; ${extra}` : c } }, env);
};

const post = async (path: string, form: Record<string, string>, session: string) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: session, origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );

const flashOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .find((c) => c.startsWith('__Host-rf_flash='))
    ?.split(';')[0];

const propose = async (tenant: string, reason: string, transactionId: string, categoryId: string) =>
  proposeApproved(await scopeFor(tenant), 'owner', {
    reason,
    operations: [{ kind: 'classify_transaction', transactionId, changes: { categoryId } }],
  });

let pending: string;
let applied: string;
let foreign: string;

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'rule_suggestions',
    'rules',
    'change_sets',
    'transactions',
    'categories',
    'accounts',
    'memberships',
    'sessions',
    'users',
    'tenants',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina Alfa'), ('t2', 'Rodina Beta')",
    ),
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('txguest', 'tg@example.com'), ('docguest', 'dg@example.com')`,
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES
        ('t1', 'owner', 'owner', NULL), ('t2', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL),
        ('t1', 'txguest', 'guest', '["transactions"]'),
        ('t1', 'docguest', 'guest', '["documents"]')`,
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name) VALUES ('a1', 't1', 'Běžný'), ('b1', 't2', 'Cizí účet')",
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind) VALUES ('food', 't1', 'Potraviny', 'expense'),
        ('fun', 't1', 'Zábava', 'expense'), ('bfood', 't2', 'Cizí kategorie', 'expense')`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name) VALUES
        ('x1', 't1', 'a1', 'x1', '2026-01-01', -100, 'Obchod Test'),
        ('x2', 't1', 'a1', 'x2', '2026-01-02', -200, 'Kavárna Test'),
        ('x3', 't1', 'a1', 'x3', '2026-01-05', -250, 'Kavárna Test'),
        ('y1', 't2', 'b1', 'y1', '2026-01-01', -100, 'Cizí obchod')`,
    ),
    env.DB.prepare(
      `INSERT INTO rule_suggestions (id, tenant_id, conditions, actions, confirmations, evidence, created_at) VALUES
        ('s1', 't1', '{"counterpartyExact":"obchod alfa"}', '{"categoryId":"food"}', 1, '["x1"]', '2026-01-03T00:00:00.000Z'),
        ('s0', 't1', '{"counterpartyExact":"stary navrh"}', '{"categoryId":"fun"}', 1, '["x2"]', '2026-01-01T00:00:00.000Z'),
        ('z1', 't2', '{"counterpartyExact":"cizi beta"}', '{"categoryId":"bfood"}', 1, '["y1"]', '2026-01-03T00:00:00.000Z')`,
    ),
  ]);
  await env.DB.prepare("UPDATE rule_suggestions SET status = 'rejected' WHERE id = 's0'").run();
  pending = await propose('t1', 'Návrh zařazení Alfa', 'x1', 'food');
  applied = await propose('t1', 'Provedený návrh Alfa', 'x2', 'fun');
  await applyProposed(await scopeFor('t1'), applied, 'owner');
  foreign = await propose('t2', 'Cizí návrh Beta', 'y1', 'bfood');
});

describe('stránka Ke schválení', () => {
  it('spojí čekající sady a návrhy pravidel jen dané rodiny a odznak sedí se seznamem', async () => {
    const res = await get('/t/t1/ke-schvaleni', 'owner');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Návrh zařazení Alfa');
    expect(html).toContain('obchod alfa');
    expect(html).toContain('Návrh přes MCP');
    expect(html).toContain('Pravidlo z oprav');
    expect(html).toContain(`action="/t/t1/zmeny/${pending}/potvrdit"`);
    expect(html).toContain(`action="/t/t1/zmeny/${pending}/odmitnout"`);
    expect(html).toContain(`href="/t/t1/zmeny/${pending}"`);
    expect(html).toContain('action="/t/t1/pravidla/navrhy/s1/potvrdit"');
    // Rozhodnuté položky patří do historie.
    expect(html).not.toContain('Provedený návrh Alfa');
    expect(html).not.toContain('stary navrh');
    // Nic z jiné rodiny.
    for (const text of ['Cizí návrh Beta', 'cizi beta', foreign, 'z1'])
      expect(html).not.toContain(text);
    // Provedená sada se naučila další návrh pravidla: 1 sada + 2 návrhy.
    expect(html).toContain('Čeká na vás (3)');
    expect(html).toMatch(/Ke schválení<\/span><span class="nav-badge">[^]*?3<span/);
    expect(html).toContain('aria-label="Ke schválení: 3 čeká na schválení"');
  });

  it('filtruje typy položek', async () => {
    const claude = await (await get('/t/t1/ke-schvaleni?typ=claude', 'owner')).text();
    expect(claude).toContain('Návrh zařazení Alfa');
    expect(claude).not.toContain('obchod alfa');
    expect(claude).toMatch(/href="\/t\/t1\/ke-schvaleni\?typ=claude" aria-current="true"/);
    const rules = await (await get('/t/t1/ke-schvaleni?typ=pravidla', 'owner')).text();
    expect(rules).toContain('obchod alfa');
    expect(rules).not.toContain('Návrh zařazení Alfa');
    const unknown = await (await get('/t/t1/ke-schvaleni?typ=%3Cx%3E', 'owner')).text();
    expect(unknown).toContain('Návrh zařazení Alfa');
    expect(unknown).toContain('obchod alfa');
  });

  it('historie ukáže rozhodnuté sady s akcí Vrátit a rozhodnuté návrhy', async () => {
    const html = await (await get('/t/t1/ke-schvaleni?zalozka=historie', 'owner')).text();
    expect(html).toContain('Provedený návrh Alfa');
    expect(html).toContain(`action="/t/t1/zmeny/${applied}/vratit"`);
    expect(html).toContain('stary navrh');
    expect(html).toContain('Odmítnuto');
    expect(html).not.toContain('Návrh zařazení Alfa');
    expect(html).not.toContain('obchod alfa');
    expect(html).not.toContain('Cizí návrh Beta');
    expect(html).toMatch(/href="\/t\/t1\/ke-schvaleni\?zalozka=historie" aria-current="page"/);
  });

  it('člen a host s transakcemi vidí jen návrhy pravidel bez akcí', async () => {
    for (const user of ['member', 'txguest']) {
      for (const path of [
        '/t/t1/ke-schvaleni',
        '/t/t1/ke-schvaleni?typ=claude',
        '/t/t1/ke-schvaleni?zalozka=historie',
      ]) {
        const res = await get(path, user);
        expect(res.status, `${user} ${path}`).toBe(200);
        const html = await res.text();
        expect(html).not.toContain('Návrh zařazení Alfa');
        expect(html).not.toContain('Provedený návrh Alfa');
        expect(html).not.toContain('/zmeny/');
        expect(html).not.toContain('method="post" action="/t/t1/pravidla');
        expect(html).not.toContain('cizi beta');
      }
      const html = await (await get('/t/t1/ke-schvaleni', user)).text();
      expect(html).toContain('obchod alfa');
      expect(html).toContain('Čeká na schválení (2)');
      expect(html).not.toContain('class="chip-filter"');
      // Odznak počítá jen položky, o kterých uživatel rozhoduje.
      expect(html).not.toContain('čeká na schválení');
      expect((await get('/t/t1/zmeny', user)).status).toBe(403);
      expect((await get(`/t/t1/zmeny/${pending}`, user)).status).toBe(403);
    }
  });

  it('host bez transactions:read nevidí nic', async () => {
    for (const path of [
      '/t/t1/ke-schvaleni',
      '/t/t1/ke-schvaleni?zalozka=historie',
      '/t/t1/ke-schvaleni?typ=pravidla',
      '/t/t1/pravidla/navrhy',
      '/t/t1/zmeny',
    ]) {
      const res = await get(path, 'docguest');
      expect(res.status, path).toBe(403);
      const body = await res.text();
      expect(body).not.toContain('obchod alfa');
      expect(body).not.toContain('Návrh zařazení Alfa');
    }
    const docs = await (await get('/t/t1/doklady', 'docguest')).text();
    expect(docs).not.toContain('ke-schvaleni');
  });

  it('cizí rodinu stránka neotevře', async () => {
    const res = await get('/t/t2/ke-schvaleni', 'member');
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain('cizi beta');
  });
});

describe('přesměrování starých adres', () => {
  it('zachová filtr a záložku', async () => {
    const cases: [string, string][] = [
      ['/t/t1/zmeny', '/t/t1/ke-schvaleni?typ=claude'],
      ['/t/t1/zmeny?offset=25', '/t/t1/ke-schvaleni?typ=claude'],
      ['/t/t1/zmeny?stav=proposed', '/t/t1/ke-schvaleni?typ=claude'],
      ['/t/t1/zmeny?stav=applied', '/t/t1/ke-schvaleni?zalozka=historie&typ=claude'],
      ['/t/t1/zmeny?stav=reverted', '/t/t1/ke-schvaleni?zalozka=historie&typ=claude'],
      ['/t/t1/zmeny?stav=nesmysl', '/t/t1/ke-schvaleni?typ=claude'],
      ['/t/t1/pravidla/navrhy', '/t/t1/ke-schvaleni?typ=pravidla'],
      ['/t/t1/pravidla/navrhy?strana=2', '/t/t1/ke-schvaleni?typ=pravidla'],
    ];
    for (const [from, to] of cases) {
      const res = await get(from, 'owner');
      expect(res.status, from).toBe(303);
      expect(res.headers.get('location'), from).toBe(to);
    }
    const member = await get('/t/t1/pravidla/navrhy', 'member');
    expect(member.status).toBe(303);
  });

  it('detail sady zůstává na své cestě a vede zpět na Ke schválení', async () => {
    const res = await get(`/t/t1/zmeny/${pending}`, 'owner');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/t/t1/ke-schvaleni">← Ke schválení</a>');
    expect(html).toMatch(/class="nav-item active" href="\/t\/t1\/ke-schvaleni"/);
  });
});

describe('rozhodnutí ze stránky Ke schválení', () => {
  it('potvrdí sadu, vrátí se zpět s hláškou a nabídne Vrátit, které skončí v historii', async () => {
    const session = await cookie('owner');
    const res = await post(
      `/t/t1/zmeny/${pending}/potvrdit`,
      { zpet: 'ceka', typ: 'claude' },
      session,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/ke-schvaleni?typ=claude');
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id = ?1')
        .bind(pending)
        .first('status'),
    ).toBe('applied');
    const page = await app.request(
      `${BASE}${res.headers.get('location')}`,
      { headers: { cookie: `${session}; ${flashOf(res)}` } },
      env,
    );
    const html = await page.text();
    expect(html).toContain('Sada změn je potvrzená a provedená.');
    expect(html).toMatch(
      new RegExp(
        `<span class="toast-action"><form method="post" action="/t/t1/zmeny/${pending}/vratit"><input type="hidden" name="zpet" value="historie">`,
      ),
    );

    const undo = await post(
      `/t/t1/zmeny/${pending}/vratit`,
      { zpet: 'historie', typ: 'claude' },
      session,
    );
    expect(undo.status).toBe(303);
    expect(undo.headers.get('location')).toBe('/t/t1/ke-schvaleni?zalozka=historie&typ=claude');
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id = ?1')
        .bind(pending)
        .first('status'),
    ).toBe('reverted');
    const history = await (
      await app.request(
        `${BASE}${undo.headers.get('location')}`,
        { headers: { cookie: `${session}; ${flashOf(undo)}` } },
        env,
      )
    ).text();
    expect(history).toContain('Sada změn je vrácená.');
    expect(history).toContain('Vráceno');
  });

  it('odmítne sadu i návrh pravidla a vrátí se na stejný filtr', async () => {
    const session = await cookie('owner');
    const set = await post(`/t/t1/zmeny/${pending}/odmitnout`, { zpet: 'ceka', typ: '' }, session);
    expect(set.headers.get('location')).toBe('/t/t1/ke-schvaleni');
    const shown = await (
      await app.request(
        `${BASE}/t/t1/ke-schvaleni`,
        { headers: { cookie: `${session}; ${flashOf(set)}` } },
        env,
      )
    ).text();
    expect(shown).toContain('Sada změn je odmítnutá.');

    const rule = await post(
      '/t/t1/pravidla/navrhy/s1/odmitnout',
      { zpet: 'ceka', typ: 'pravidla' },
      session,
    );
    expect(rule.status).toBe(303);
    expect(rule.headers.get('location')).toBe('/t/t1/ke-schvaleni?typ=pravidla');
    expect(
      await env.DB.prepare("SELECT status FROM rule_suggestions WHERE id = 's1'").first('status'),
    ).toBe('rejected');
    const page = await (
      await app.request(
        `${BASE}/t/t1/ke-schvaleni?typ=pravidla`,
        { headers: { cookie: `${session}; ${flashOf(rule)}` } },
        env,
      )
    ).text();
    expect(page).toContain('Návrh je odmítnutý. Rozhodnutí uloženo.');
    expect(page).not.toContain('obchod alfa');
  });

  it('potvrdí návrh pravidla a bez pole zpet zachová původní návraty', async () => {
    const session = await cookie('owner');
    const rule = await post('/t/t1/pravidla/navrhy/s1/potvrdit', {}, session);
    expect(rule.status).toBe(303);
    expect(rule.headers.get('location')).toBe('/t/t1/ke-schvaleni?typ=pravidla');
    expect(
      await env.DB.prepare("SELECT status FROM rule_suggestions WHERE id = 's1'").first('status'),
    ).toBe('accepted');
    const set = await post(`/t/t1/zmeny/${pending}/odmitnout`, {}, session);
    expect(set.headers.get('location')).toBe(`/t/t1/zmeny/${pending}`);
  });

  it('návrat nejde podstrčit a cizí rodina ani člen nic nerozhodnou', async () => {
    const session = await cookie('owner');
    const evil = await post(
      `/t/t1/zmeny/${pending}/odmitnout`,
      { zpet: 'https://attacker.example/', typ: '//attacker.example' },
      session,
    );
    expect(evil.headers.get('location')).toBe(`/t/t1/zmeny/${pending}`);
    const typed = await post(
      '/t/t1/pravidla/navrhy/s1/odmitnout',
      { zpet: 'historie', typ: '//attacker.example' },
      session,
    );
    expect(typed.headers.get('location')).toBe('/t/t1/ke-schvaleni?zalozka=historie');

    expect(
      (await post(`/t/t2/zmeny/${applied}/vratit`, { zpet: 'historie' }, session)).status,
    ).not.toBe(303);
    const member = await cookie('member');
    expect((await post(`/t/t1/zmeny/${applied}/vratit`, { zpet: 'historie' }, member)).status).toBe(
      403,
    );
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id = ?1')
        .bind(applied)
        .first('status'),
    ).toBe('applied');
  });
});
