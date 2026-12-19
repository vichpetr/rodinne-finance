import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { avatarColor, tenantInitials } from '../src/layout';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'rule_suggestions',
    'statements',
    'transactions',
    'accounts',
    'memberships',
    'sessions',
    'users',
    'tenants',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina Alfa'), ('t2', 'Rodina Beta'), ('t3', 'Rodina Gama')",
    ),
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('single', 's@example.com'),
        ('none', 'n@example.com'), ('guest', 'g@example.com'), ('member', 'm@example.com')`,
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES
        ('t1', 'owner', 'owner', NULL), ('t2', 'owner', 'member', NULL),
        ('t1', 'single', 'member', NULL),
        ('t1', 'guest', 'guest', '["documents"]'),
        ('t1', 'member', 'member', NULL), ('t3', 'member', 'owner', NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, bank_code, number) VALUES ('a1', 't1', 'Běžný', '0000', '000000-1234567890')",
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount) VALUES
        ('x1', 't1', 'a1', 'k1', '2026-01-01', -100), ('x2', 't1', 'a1', 'k2', '2026-01-02', -200)`,
    ),
    env.DB.prepare(
      `INSERT INTO statements (id, tenant_id, r2_key, sha256, source, status) VALUES
        ('s1', 't1', 'k', 'h1', 'upload', 'failed')`,
    ),
    env.DB.prepare(
      `INSERT INTO rule_suggestions (id, tenant_id, conditions, actions) VALUES ('r1', 't1', '{}', '{}')`,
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

async function get(path: string, user: string, extra = '') {
  const c = await cookie(user);
  return app.request(`${BASE}${path}`, { headers: { cookie: extra ? `${c}; ${extra}` : c } }, env);
}

async function post(path: string, form: [string, string][], user: string, origin = BASE) {
  return app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin },
      body: new URLSearchParams(form),
    },
    env,
  );
}

const defaultOf = async (user: string) =>
  (
    await env.DB.prepare('SELECT default_tenant_id AS d FROM users WHERE id = ?1')
      .bind(user)
      .first<{ d: string | null }>()
  )?.d;

const sidebar = (html: string) =>
  /<nav class="sidebar"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '';
const links = (html: string) =>
  [...sidebar(html).matchAll(/<a class="nav-item[^"]*" href="([^"]+)"/g)].map((m) => m[1]!);
const tabBar = (html: string) =>
  /<nav class="cat-tabs page-tabs"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '';
const tabLinks = (html: string) =>
  [...tabBar(html).matchAll(/<a class="cat-tab[^"]*" href="([^"]+)"/g)].map((m) => m[1]!);

describe('úvodní stránka a výchozí domácnost', () => {
  it('bez domácnosti ukáže stávající hlášku', async () => {
    const res = await get('/', 'none');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Zatím nemáte přístup do žádné rodiny.');
  });

  it('s jedinou domácností přesměruje rovnou do ní', async () => {
    const res = await get('/', 'single');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/t/t1/');
  });

  it('s více domácnostmi a bez volby ukáže výběr jen vlastních domácností', async () => {
    const res = await get('/', 'owner');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Vyberte domácnost');
    expect(html).toContain('value="t1"');
    expect(html).toContain('value="t2"');
    expect(html).not.toContain('Rodina Gama');
    expect(html).toContain('name="remember" value="1"');
    expect(html).not.toContain('class="sidebar"');
  });

  it('uloženou výchozí domácnost otevře, dokud je uživatel členem', async () => {
    await env.DB.prepare("UPDATE users SET default_tenant_id = 't2' WHERE id = 'owner'").run();
    const res = await get('/', 'owner');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/t/t2/');
    const forced = await get('/?vyber=1', 'owner');
    expect(forced.status).toBe(200);
    expect(await forced.text()).toContain('otevírá se po přihlášení');

    await env.DB.prepare(
      "DELETE FROM memberships WHERE tenant_id = 't2' AND user_id = 'owner'",
    ).run();
    await env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t3', 'owner', 'guest')",
    ).run();
    const ignored = await get('/', 'owner');
    expect(ignored.status).toBe(200);
    const html = await ignored.text();
    expect(html).toContain('Vyberte domácnost');
    expect(html).not.toContain('value="t2"');
  });

  it('zapamatuje domácnost jen členovi a jen přes POST ze stejného původu', async () => {
    const saved = await post(
      '/vychozi-domacnost',
      [
        ['tenant', 't2'],
        ['remember', '1'],
      ],
      'owner',
    );
    expect(saved.status).toBe(303);
    expect(saved.headers.get('location')).toBe('/t/t2/');
    expect(await defaultOf('owner')).toBe('t2');

    const foreign = await post(
      '/vychozi-domacnost',
      [
        ['tenant', 't3'],
        ['remember', '1'],
      ],
      'owner',
    );
    expect(foreign.status).toBe(404);
    expect(await defaultOf('owner')).toBe('t2');

    const crossSite = await post(
      '/vychozi-domacnost',
      [
        ['tenant', 't1'],
        ['remember', '1'],
      ],
      'owner',
      'https://evil.example',
    );
    expect(crossSite.status).toBe(403);
    expect(await defaultOf('owner')).toBe('t2');

    expect((await get('/vychozi-domacnost', 'owner')).status).toBe(404);

    const cleared = await post(
      '/vychozi-domacnost',
      [
        ['tenant', 't2'],
        ['remember', '0'],
        ['back', '/t/t2/pohyby?strana=2'],
      ],
      'owner',
    );
    expect(cleared.headers.get('location')).toBe('/t/t2/pohyby?strana=2');
    expect(await defaultOf('owner')).toBeNull();
    expect(await defaultOf('single')).toBeNull();
  });

  it('po uložení vrací jen na cestu uvnitř zvolené domácnosti', async () => {
    for (const back of ['https://evil.example/', '//evil.example/', '/t/t1/', '/t/t2x/']) {
      const res = await post(
        '/vychozi-domacnost',
        [
          ['tenant', 't2'],
          ['remember', '1'],
          ['back', back],
        ],
        'owner',
      );
      expect(res.headers.get('location')).toBe('/t/t2/');
    }
  });

  it('přepínač ukáže ostatní domácnosti a formulář pro výchozí domácnost', async () => {
    const html = await (await get('/t/t1/pohyby', 'owner')).text();
    const panel = /<details class="switcher">([\s\S]*?)<\/details>/.exec(html)?.[1] ?? '';
    expect(panel).toContain('href="/t/t2/"');
    expect(panel).not.toContain('/t/t3/');
    expect(panel).toContain('action="/vychozi-domacnost"');
    expect(panel).toContain('Otevírat po přihlášení tuto domácnost');
    expect(panel).toContain('name="back" value="/t/t1/pohyby"');
    expect(panel).toContain(`avatar av-${avatarColor('t1')}`);

    await env.DB.prepare("UPDATE users SET default_tenant_id = 't1' WHERE id = 'owner'").run();
    const again = await (await get('/t/t1/pohyby', 'owner')).text();
    expect(again).toContain('Tato domácnost se otevírá po přihlášení.');
    expect(again).toContain('name="remember" value="0"');
  });
});

describe('levé menu', () => {
  it('vlastníkovi ukáže všechny moduly a odznaky a žádný odkaz nevrátí 403', async () => {
    const html = await (await get('/t/t1/', 'owner')).text();
    const hrefs = links(html);
    expect(hrefs).toEqual([
      '/t/t1/',
      '/t/t1/ke-kontrole',
      '/t/t1/pohyby',
      '/t/t1/ucty',
      '/t/t1/doklady',
      '/t/t1/rozpocet',
      '/t/t1/obalky',
      '/t/t1/smlouvy',
      '/t/t1/investice/prehled',
      '/t/t1/jmeni',
      '/t/t1/prehledy',
      '/t/t1/souhrn',
      '/t/t1/doklady/dph',
      '/t/t1/opatrovnictvi',
      '/t/t1/kategorie',
    ]);
    for (const group of ['Přehled', 'Peníze', 'Plán', 'Majetek', 'Výstupy'])
      expect(sidebar(html)).toContain(`<summary>${group}`);
    expect(sidebar(html)).toMatch(/<ul class="nav-footer">[^]*?Nastavení/);
    expect(sidebar(html)).not.toContain('Předplatná');
    expect(sidebar(html)).toMatch(
      /Pohyby<\/span><span class="nav-badge">[^]*?2<span class="sr-only"> bez kategorie/,
    );
    expect(sidebar(html)).toMatch(
      /Účty a výpisy<\/span><span class="nav-badge">[^]*?1<span class="sr-only"> k vyřešení/,
    );
    expect(sidebar(html)).toMatch(/Úkoly<\/span><span class="nav-badge">[^]*?1<span/);
    expect(html).toMatch(
      /<a class="tasks-btn" href="\/t\/t1\/ke-schvaleni" aria-label="Úkoly: [^"]*1 čeká na schválení[^"]*"[^]*?<span class="nav-badge" aria-hidden="true">\d+<\/span>/,
    );
    const settings = tabLinks(await (await get('/t/t1/kategorie', 'owner')).text());
    expect(settings).toEqual([
      '/t/t1/domacnost',
      '/t/t1/kategorie',
      '/t/t1/pravidla',
      '/t/t1/tagy',
      '/t/t1/pohyby/sablony-rozdeleni',
      '/t/t1/pripojeni',
      '/t/t1/zaloha',
    ]);
    const accounts = await (await get('/t/t1/ucty', 'owner')).text();
    expect(tabLinks(accounts)).toEqual(['/t/t1/ucty', '/t/t1/vypisy', '/t/t1/emaily']);
    expect(tabBar(accounts)).toMatch(/Výpisy<span class="nav-badge tab-badge">[^]*?1<span/);
    for (const href of [...hrefs, ...settings, ...tabLinks(accounts)])
      expect((await get(href, 'owner')).status, href).toBe(200);
  });

  it('záložky drží položku menu aktivní a drobečky ukazují cestu', async () => {
    for (const [path, item, tab] of [
      ['/t/t1/vypisy', '/t/t1/ucty', 'Výpisy'],
      ['/t/t1/emaily', '/t/t1/ucty', 'E-maily'],
      ['/t/t1/tagy', '/t/t1/kategorie', 'Tagy'],
      ['/t/t1/pohyby/sablony-rozdeleni', '/t/t1/kategorie', 'Šablony rozdělení'],
      ['/t/t1/zaloha', '/t/t1/kategorie', 'Záloha na Google Disk'],
    ] as const) {
      const html = await (await get(path, 'owner')).text();
      expect([...sidebar(html).matchAll(/aria-current="page"/g)], path).toHaveLength(1);
      expect(sidebar(html)).toContain(`class="nav-item active" href="${item}" aria-current="page"`);
      expect(tabBar(html)).toContain(
        `<a class="cat-tab active" href="${path}" aria-current="page">${tab}`,
      );
    }
    const emails = await (await get('/t/t1/emaily', 'owner')).text();
    // Hlavní stránka záložky nemá drobečky, jen nadpis (RFIN-89).
    expect(emails).not.toContain('class="crumbs"');
    const account = await (await get('/t/t1/ucty/a1', 'owner')).text();
    expect(account).toMatch(
      /Rodina Alfa<\/a> <span class="sep" aria-hidden="true">\/<\/span> Peníze <span class="sep" aria-hidden="true">\/<\/span> <a href="\/t\/t1\/ucty">Účty a výpisy<\/a> <span class="sep" aria-hidden="true">\/<\/span> <a href="\/t\/t1\/ucty">Účty<\/a>/,
    );
    const dph = await (await get('/t/t1/doklady/dph', 'owner')).text();
    expect(sidebar(dph)).toContain('class="nav-item active" href="/t/t1/doklady/dph"');
  });

  it('Rozpočet, Pravidelné platby a Předplatná jsou jedna položka menu se záložkami', async () => {
    for (const [path, tab] of [
      ['/t/t1/rozpocet', 'Rozpočet'],
      ['/t/t1/pravidelne-platby', 'Pravidelné platby'],
      ['/t/t1/predplatna', 'Předplatná'],
    ] as const) {
      const html = await (await get(path, 'owner')).text();
      expect(sidebar(html)).toMatch(
        /<a class="nav-item active" href="\/t\/t1\/rozpocet" aria-current="page"/,
      );
      expect(html).toContain('<nav class="cat-tabs page-tabs" aria-label="Rozpočet">');
      expect(sidebar(html)).not.toContain('Pravidelné platby');
      expect(html).toContain(
        `<a class="cat-tab active" href="${path}" aria-current="page">${tab}</a>`,
      );
    }
  });

  it('členovi skryje vlastnické položky a odznak ke schválení', async () => {
    const html = await (await get('/t/t1/', 'member')).text();
    const hrefs = links(html);
    expect(hrefs).toContain('/t/t1/pohyby');
    for (const path of [
      '/t/t1/kategorie',
      '/t/t1/zmeny',
      '/t/t1/doklady/dph',
      '/t/t1/opatrovnictvi',
    ])
      expect(hrefs).not.toContain(path);
    expect(hrefs).toContain('/t/t1/pravidla');
    const settings = tabLinks(await (await get('/t/t1/pravidla', 'member')).text());
    expect(settings).toEqual(['/t/t1/domacnost', '/t/t1/pravidla', '/t/t1/pripojeni']);
    expect(tabLinks(await (await get('/t/t1/ucty', 'member')).text())).toEqual([
      '/t/t1/ucty',
      '/t/t1/vypisy',
    ]);
    for (const href of settings) expect((await get(href, 'member')).status, href).toBe(200);
    expect(sidebar(html)).toContain('nav-badge');
    expect(sidebar(html)).not.toContain('čeká na schválení');
    expect(hrefs).toContain('/t/t1/ke-kontrole');
    expect(html).toMatch(
      /<a class="tasks-btn" href="\/t\/t1\/ke-kontrole" aria-label="Úkoly[^"]*"/,
    );
    expect(html).not.toMatch(/aria-label="Úkoly[^"]*čeká na schválení/);
    for (const href of hrefs) expect((await get(href, 'member')).status, href).toBe(200);
  });

  it('host vidí jen své moduly a žádné bankovní odznaky', async () => {
    const res = await get('/t/t1/doklady', 'guest');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(links(html).sort()).toEqual(['/t/t1/doklady', '/t/t1/pripojeni']);
    expect(tabBar(html)).toBe('');
    expect(sidebar(html)).not.toContain('nav-badge');
    expect(sidebar(html)).not.toContain('Předplatná');
    expect(sidebar(html)).not.toContain('Pohyby');
    expect(html).not.toContain('href="/t/t1/"');
    expect(html).not.toContain('tasks-btn');
    for (const href of links(html)) expect((await get(href, 'guest')).status, href).toBe(200);
  });

  it('zvýrazní aktivní položku podle nejdelší shody cesty a doplní drobečky', async () => {
    const inbox = await (await get('/t/t1/ke-schvaleni', 'owner')).text();
    expect(inbox).toMatch(/class="nav-item active" href="\/t\/t1\/ke-kontrole"/);
    expect(tabBar(inbox)).toMatch(/class="cat-tab active" href="\/t\/t1\/ke-schvaleni"/);
    expect(inbox).not.toContain('class="crumbs"');
    expect(tabLinks(inbox)).toEqual(['/t/t1/ke-kontrole', '/t/t1/ke-schvaleni']);

    const home = await (await get('/t/t1/', 'owner')).text();
    expect(home).toMatch(/class="nav-item active" href="\/t\/t1\/"/);
    expect(home).not.toContain('<h2>Moduly</h2>');
  });

  it('sbalený stav čte z cookie, bez ní je menu rozbalené', async () => {
    const open = await (await get('/t/t1/pohyby', 'owner')).text();
    expect(open).toContain('<body class="app">');
    expect(open).toContain('aria-pressed="false"');
    const collapsed = await (await get('/t/t1/pohyby', 'owner', 'rf_menu=collapsed')).text();
    expect(collapsed).toContain('<body class="app rail-collapsed">');
    expect(collapsed).toContain('aria-pressed="true"');
  });

  it('nepoužívá inline skripty ani styly a skript menu je statický asset', async () => {
    const html = await (await get('/t/t1/pohyby', 'owner')).text();
    const nav = sidebar(html) + (/<header[\s\S]*?<\/header>/.exec(html)?.[0] ?? '');
    expect(nav).not.toMatch(/\sstyle=|<script(?![^>]*\ssrc=)/);
    const src = /<script src="(\/assets\/nav\.js\?v=[^"]+)"/.exec(html)?.[1];
    expect(src).toBeDefined();
    const js = await app.request(`${BASE}${src}`, {}, env);
    expect(js.headers.get('content-type')).toContain('javascript');
  });
});

describe('avatar domácnosti', () => {
  it('odvodí iniciály a barvu deterministicky', () => {
    expect(tenantInitials('Rodina Alfa')).toBe('RA');
    expect(tenantInitials('beta')).toBe('BE');
    expect(avatarColor('t1')).toBe(avatarColor('t1'));
    expect(avatarColor('t1')).toBeGreaterThanOrEqual(0);
    expect(avatarColor('t1')).toBeLessThan(8);
  });
});
