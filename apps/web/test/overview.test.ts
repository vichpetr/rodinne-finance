import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { plural } from '../src/overview';
import { addMonths, czk, pragueMonth } from '../src/reports';

const BASE = 'https://finance.example';
const MONTH = pragueMonth();

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'email_senders',
    'email_inboxes',
    'inbound_emails',
    'rule_suggestions',
    'change_sets',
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
  const missing = 'Účet 000000-1111111111/0000 není v této rodině evidovaný';
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina Alfa'), ('t2', 'Rodina Beta')",
    ),
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('txguest', 'tg@example.com'), ('docguest', 'dg@example.com'), ('subguest', 'sg@example.com'),
        ('noguest', 'ng@example.com'), ('owner2', 'o2@example.com')`,
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES
        ('t1', 'owner', 'owner', NULL), ('t1', 'member', 'member', NULL),
        ('t1', 'txguest', 'guest', '["transactions"]'), ('t1', 'docguest', 'guest', '["documents"]'),
        ('t1', 'subguest', 'guest', '["subscriptions"]'), ('t1', 'noguest', 'guest', '[]'),
        ('t2', 'owner2', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number) VALUES
        ('a1', 't1', 'Běžný Alfa', '0000', '000000-1234567890'),
        ('a2', 't2', 'Běžný Beta', '0000', '000000-2234567890')`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, type) VALUES
        ('x1', 't1', 'a1', 'k1', ?1, 1234500, 'income'),
        ('x2', 't1', 'a1', 'k2', ?1, -300050, 'expense'),
        ('x3', 't1', 'a1', 'k3', ?2, -99900, 'expense'),
        ('y1', 't2', 'a2', 'k1', ?1, 777700, 'income'),
        ('y2', 't2', 'a2', 'k2', ?1, -100, NULL)`,
    ).bind(`${MONTH}-01`, `${addMonths(MONTH, -1)}-15`),
    env.DB.prepare(
      `INSERT INTO statements (id, tenant_id, r2_key, sha256, source, status, error, bank, account_id, received_at) VALUES
        ('s1', 't1', 'k1', 'h1', 'upload', 'failed', 'Nepodařilo se poznat banku výpisu', NULL, NULL, '2026-12-01T08:00:00.000Z'),
        ('s2', 't1', 'k2', 'h2', 'email', 'needs_review', ?1, 'kb', NULL, '2026-12-02T08:00:00.000Z'),
        ('s3', 't1', 'k3', 'h3', 'email', 'imported', NULL, 'fio', 'a1', '2026-12-03T08:00:00.000Z'),
        ('s4', 't1', 'k4', 'h4', 'upload', 'needs_review', 'Zůstatek nesedí', 'kb', 'a1', '2026-12-04T08:00:00.000Z'),
        ('z1', 't2', 'k1', 'h1', 'upload', 'failed', 'x', NULL, NULL, '2026-12-01T08:00:00.000Z'),
        ('z2', 't2', 'k2', 'h2', 'upload', 'failed', 'x', NULL, NULL, '2026-12-01T08:00:00.000Z'),
        ('z3', 't2', 'k3', 'h3', 'upload', 'needs_review', ?1, NULL, NULL, '2026-12-01T08:00:00.000Z'),
        ('z4', 't2', 'k4', 'h4', 'upload', 'imported', NULL, 'csob', 'a2', '2026-12-09T08:00:00.000Z')`,
    ).bind(missing),
    env.DB.prepare(
      `INSERT INTO change_sets (id, tenant_id, source, status, review) VALUES
        ('c1', 't1', 'mcp', 'proposed', '{"policy":"mcp_classification_v1"}'),
        ('c2', 't1', 'mcp', 'applied', '{"policy":"mcp_classification_v1"}'),
        ('c3', 't2', 'mcp', 'proposed', '{"policy":"mcp_classification_v1"}'),
        ('c4', 't2', 'mcp', 'proposed', '{"policy":"mcp_classification_v1"}')`,
    ),
    env.DB.prepare(
      `INSERT INTO rule_suggestions (id, tenant_id, conditions, actions) VALUES
        ('r1', 't1', '{}', '{}'), ('r2', 't1', '{}', '{}'), ('r3', 't2', '{}', '{}')`,
    ),
    env.DB.prepare(
      `INSERT INTO inbound_emails (id, tenant_id, envelope_from, status) VALUES
        ('e1', 't1', 'neznamy@example.com', 'sender_not_allowed'),
        ('e2', 't1', 'banka@example.com', 'processed'),
        ('e3', 't2', 'neznamy@example.com', 'sender_not_allowed'),
        ('e4', 't2', 'neznamy@example.com', 'sender_not_allowed')`,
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

async function request(path: string, user: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('cookie', await cookie(user));
  return app.request(`${BASE}${path}`, { ...init, headers, redirect: 'manual' }, env);
}

async function overview(user: string, tenant = 't1') {
  const res = await request(`/t/${tenant}/`, user);
  expect(res.status).toBe(200);
  return res.text();
}

const attention = (html: string) =>
  /<section class="card ov-attention" aria-labelledby="pozornost">([^]*?)<\/section>/.exec(
    html,
  )![1]!;

const items = (html: string) =>
  [...attention(html).matchAll(/href="([^"]+)"[^>]*>[^]*?attention-text"><strong>([^<]+)</g)].map(
    (m) => [m[1]!.replace(/&#38;/g, '&'), m[2]!],
  );

describe('přehled domácnosti', () => {
  it('ukáže dlaždice jen s daty vlastní domácnosti a bez kategorie odkáže na filtr pohybů', async () => {
    const html = await overview('owner');
    expect(html).toContain('<h1>Přehled domácnosti</h1>');
    expect(items(html)[0]).toEqual(['/t/t1/pohyby?kategorie=bez', '3 pohyby bez kategorie']);
    expect((await request('/t/t1/pohyby?kategorie=bez', 'owner')).status).toBe(200);
    expect(html).not.toContain('Běžný Beta');
  });

  it('počítá položky pozornosti jen v aktuální domácnosti (vlastník)', async () => {
    expect(items(await overview('owner'))).toEqual([
      ['/t/t1/pohyby?kategorie=bez', '3 pohyby bez kategorie'],
      ['/t/t1/ke-schvaleni', '3 položky ke schválení'],
      ['/t/t1/vypisy?stav=failed', '1 výpis se nepodařilo zpracovat'],
      ['/t/t1/vypisy?stav=needs_review', '1 výpis čeká na schválení účtu'],
      ['/t/t1/emaily?stav=sender_not_allowed', '1 e-mail od nepovoleného odesílatele'],
    ]);
    expect(items(await overview('owner2', 't2'))).toEqual([
      ['/t/t2/pohyby?kategorie=bez', '2 pohyby bez kategorie'],
      ['/t/t2/ke-schvaleni', '3 položky ke schválení'],
      ['/t/t2/vypisy?stav=failed', '2 výpisy se nepodařilo zpracovat'],
      ['/t/t2/vypisy?stav=needs_review', '1 výpis čeká na schválení účtu'],
      ['/t/t2/emaily?stav=sender_not_allowed', '2 e-maily od nepovoleného odesílatele'],
    ]);
    for (const [href] of items(await overview('owner')))
      expect((await request(href!, 'owner')).status, href).toBe(200);
  });

  it('počet ke schválení odpovídá odznaku v horní liště', async () => {
    const html = await overview('owner');
    expect(html).toMatch(/aria-label="Úkoly: [^"]*\b3 čeká na schválení/);
  });

  it('členovi a hostovi s pohyby ukáže jen výpisy, ne schvalování ani e-maily', async () => {
    for (const user of ['member', 'txguest']) {
      const html = await overview(user);
      expect(items(html), user).toEqual([
        ['/t/t1/pohyby?kategorie=bez', '3 pohyby bez kategorie'],
        ['/t/t1/vypisy?stav=failed', '1 výpis se nepodařilo zpracovat'],
        ['/t/t1/vypisy?stav=needs_review', '1 výpis čeká na schválení účtu'],
      ]);
      expect(html).not.toContain('/t/t1/emaily');
      for (const [href] of items(html)) expect((await request(href!, user)).status, href).toBe(200);
    }
  });

  it('prázdný blok pozornosti napíše, že nic nečeká', async () => {
    await env.DB.prepare("DELETE FROM statements WHERE status <> 'imported'").run();
    await env.DB.prepare('DELETE FROM rule_suggestions').run();
    await env.DB.prepare('DELETE FROM change_sets').run();
    await env.DB.prepare('DELETE FROM inbound_emails').run();
    await env.DB.prepare('DELETE FROM transactions').run();
    expect(attention(await overview('owner'))).toContain('Nic nečeká na vaši pozornost.');
  });

  it('host bez pohybů nedostane bankovní data', async () => {
    const docs = await request('/t/t1/', 'docguest');
    expect(docs.status).toBe(302);
    expect(docs.headers.get('location')).toBe('/t/t1/doklady');
    for (const user of ['subguest', 'noguest']) {
      const html = await overview(user);
      expect(html).toContain('nezahrnuje žádnou stránku s přehledem');
      for (const leak of ['Sledované účty', 'Vyžaduje pozornost', 'Poslední importy', 'Příjmy'])
        expect(html, `${user}: ${leak}`).not.toContain(leak);
    }
  });

  it('blok měsíce počítá stejně jako Finanční přehled', async () => {
    const html = await overview('owner');
    const month = /<div class="kpi-row">([^]*?)<section/.exec(html)![1]!;
    expect(month).toContain('href="/t/t1/prehledy"');
    const value = (label: string) =>
      new RegExp(`${label}</div><div class="kpi-value[^"]*">\\+?([^<]+)<`).exec(month)![1]!;
    expect(value('Příjmy')).toBe(czk(1234500));
    expect(value('Výdaje')).toBe(czk(300050));
    expect(value('Bilance')).toBe(czk(934450));
    const report = await (await request(`/t/t1/prehledy?od=${MONTH}&do=${MONTH}`, 'owner')).text();
    for (const label of ['Příjmy', 'Výdaje', 'Bilance'])
      expect(report).toContain(`${label}</div><div class="hero">${value(label)}<`);
    const imports = /<p class="muted ov-imports">([^]*?)<\/p>/.exec(html)![1]!;
    expect(imports).toContain('href="/t/t1/vypisy?id=s3"');
    expect(imports).toContain('Fio');
    expect(imports).not.toContain('ČSOB');
  });

  it('karty čistého jmění, investic a termínů ukáže jen s modulem (RFIN-90)', async () => {
    const owner = await overview('owner');
    expect(owner).toContain('<div class="kpi-title">Čisté jmění</div>');
    expect(owner).toContain('id="ov-investice"');
    expect(owner).toContain('Posledních 3 pohybů');
    expect(owner).not.toContain('Běžný Beta');
    const guest = await overview('txguest');
    expect(guest).not.toContain('Čisté jmění');
    expect(guest).not.toContain('id="ov-investice"');
    expect(guest).not.toContain('href="/t/t1/smlouvy"');
    expect(guest).toContain('<div class="kpi-title">Příjmy</div>');
  });

  it('skloňuje počty', () => {
    expect(plural(1, 'výpis', 'výpisy', 'výpisů')).toBe('1 výpis');
    expect(plural(3, 'výpis', 'výpisy', 'výpisů')).toBe('3 výpisy');
    expect(plural(5, 'výpis', 'výpisy', 'výpisů')).toBe('5 výpisů');
    expect(plural(0, 'výpis', 'výpisy', 'výpisů')).toBe('0 výpisů');
  });
});

describe('stránky Výpisy a E-maily', () => {
  it('E-maily jsou samostatná stránka v záložkách Účty a výpisy', async () => {
    const html = await overview('owner');
    expect(html).toContain('href="/t/t1/ucty"');
    expect(html).not.toContain('/vypisy/email');
    expect(html).not.toMatch(/<h2[^>]*>Moduly/);
    const emails = await (await request('/t/t1/emaily', 'owner')).text();
    expect(emails).toContain('<h1>E-maily</h1>');
    expect(emails).toMatch(/class="nav-item active" href="\/t\/t1\/ucty"/);
    expect(emails).toMatch(/class="cat-tab active" href="\/t\/t1\/emaily"/);
    const statements = await (await request('/t/t1/vypisy', 'owner')).text();
    expect(statements).toMatch(/class="cat-tab active" href="\/t\/t1\/vypisy"/);
    expect(statements).not.toContain('Povolení odesílatelé');
    expect(statements).toContain('href="/t/t1/emaily"');
  });

  it('staré adresy přesměruje: GET 303 s dotazem, POST 307 se zachováním metody', async () => {
    const page = await request('/t/t1/vypisy/email?stav=nezpracovane&strana=2', 'owner');
    expect(page.status).toBe(303);
    expect(page.headers.get('location')).toBe('/t/t1/emaily?stav=nezpracovane&strana=2');
    const bare = await request('/t/t1/vypisy/email', 'member');
    expect(bare.status).toBe(303);
    expect(bare.headers.get('location')).toBe('/t/t1/emaily');
    expect((await request('/t/t1/emaily', 'member')).status).toBe(403);

    const form = await request('/t/t1/vypisy/email/odesilatele', 'owner', {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'pattern=%40banka.example',
    });
    expect(form.status).toBe(307);
    expect(form.headers.get('location')).toBe('/t/t1/emaily/odesilatele');
    const moved = await request('/t/t1/emaily/odesilatele', 'owner', {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'pattern=%40banka.example',
    });
    expect(moved.status).toBe(303);
    expect(moved.headers.get('location')).toBe('/t/t1/emaily');

    expect((await request('/t/t2/vypisy/email', 'owner')).status).toBe(404);
  });

  it('adresa domácnosti má tlačítko Kopírovat, které odkryje až skript', async () => {
    await env.DB.prepare(
      "INSERT INTO email_inboxes (tenant_id, local_part, short_local_part) VALUES ('t1', 'vtest', 'rftest') ON CONFLICT (tenant_id) DO UPDATE SET local_part = 'vtest', short_local_part = 'rftest'",
    ).run();
    const html = await (await request('/t/t1/emaily', 'owner')).text();
    expect(env.EMAIL_DOMAIN).toBeTruthy();
    expect(html).toContain(`data-copy="vypisy+vtest@${env.EMAIL_DOMAIN}"`);
    expect(html).toContain(`data-copy="rftest@${env.EMAIL_DOMAIN}"`);
    expect(html).toMatch(/data-copy="[^"]+" aria-label="Kopírovat adresu domácnosti" hidden/);
    expect(html.indexOf('id="prijate"')).toBeLessThan(html.indexOf('id="odesilatele"'));
  });
});
