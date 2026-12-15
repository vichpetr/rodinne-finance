import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { applyChanges } from '../src/changes';
import {
  addDays,
  ATM_SQL,
  LINK_DAYS_AFTER,
  LINK_DAYS_BEFORE,
  atmText,
  editCash,
  entryState,
  linkCash,
  loadEntry,
  saveCash,
} from '../src/cash/domain';
import { parseCashSentence } from '../src/cash/parse';
import { sha256Hex } from '../src/crypto';
import { czk, monthTotals } from '../src/reports';
import { TenantScope } from '../src/tenancy';
import { flashCookie, flashOf, toastFrom } from './helpers/flash';

const BASE = 'https://finance.example';
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(new Date());
const MONTH = TODAY.slice(0, 7);
const day = (offset: number) => {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
const ATM_DAY = TODAY.slice(8) >= '05' ? `${MONTH}-02` : TODAY;

const scope = (tenantId = 't1', role: 'owner' | 'member' = 'owner') =>
  new TenantScope(env.DB, { tenantId, tenantName: tenantId, role, modules: null });

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}
const get = async (path: string, user = 'owner') =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (
  path: string,
  form: Record<string, string>,
  user = 'owner',
  headers: Record<string, string> = { origin: BASE },
) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), ...headers },
      body: new URLSearchParams(form),
    },
    env,
  );

const stav = async (id: string) => entryState((await loadEntry(scope(), id))!);

const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>())!.n;

async function insertTx(
  id: string,
  amount: number,
  opts: {
    tenant?: string;
    date?: string;
    type?: string | null;
    kind?: string | null;
    currency?: string;
    czk?: number | null;
  } = {},
) {
  const tenant = opts.tenant ?? 't1';
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk, type, kind)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(
      id,
      tenant,
      `${tenant}-a`,
      opts.date ?? ATM_DAY,
      amount,
      opts.currency ?? 'CZK',
      opts.czk ?? null,
      opts.type === undefined ? 'expense' : opts.type,
      opts.kind === undefined ? 'Výběr z bankomatu' : opts.kind,
    )
    .run();
}

beforeEach(async () => {
  for (const t of [
    'cash_entry_requests',
    'cash_entries',
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
    'rules',
    'category_catalog_state',
    'categories',
    'accounts',
    'persons',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'), ('guest', 'g@example.com'), ('other', 'x@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["documents"]'), ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO persons (id, tenant_id, name) VALUES ('p-petr', 't1', 'Petr'), ('p-jana', 't1', 'Jana'),
        ('p-anicka', 't1', 'Anička'), ('p-cizi', 't2', 'Zdeněk')`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, owner_person_id) VALUES
        ('t1-a', 't1', 'Běžný', '0000', '000000-1111111111', 'p-petr'), ('t2-a', 't2', 'Běžný', '0000', '000000-2222222222', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind, direction) VALUES ('c-jidlo', 't1', 'Jídlo', 'expense', 'expense'),
        ('c-hotovost', 't1', 'Hotovost', 'expense', 'expense'), ('c-prijem', 't1', 'Prodej', 'income', 'income'),
        ('c-cizi', 't2', 'Cizí', 'expense', 'expense')`,
    ),
  ]);
});

async function preview(sentence: string, date = '') {
  const res = await get(`/t/t1/hotovost?${new URLSearchParams({ veta: sentence, datum: date })}`);
  const html = await res.text();
  const field = (name: string) =>
    new RegExp(`name="${name}" value="([^"]*)"`)
      .exec(html)?.[1]
      ?.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))) ?? '';
  return {
    res,
    html,
    form: {
      veta: sentence,
      datum: date,
      ocekavano: field('ocekavano'),
      pozadavek: field('pozadavek'),
    },
  };
}

describe('stránka Hotovost a oprávnění', () => {
  it('vlastník vidí náhled s českými chybami, člen jen čte, host bez pohybů ani cizí rodina nic', async () => {
    const page = await get('/t/t1/hotovost');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Zapsat hotovost');
    expect(html).toContain('enterkeyhint="go"');
    expect(html).toContain('href="/t/t1/hotovost"');
    const bad = await preview('Jana 1.500 zmrzlina');
    expect(bad.html).toContain('Větu se nepodařilo bezpečně rozložit');
    expect(bad.html).toContain('nejednoznačná');
    expect(bad.html).not.toContain('name="pozadavek"');
    const good = await preview('Jana 250 Kč zmrzlina');
    expect(good.html).toContain('Náhled před uložením');
    expect(good.html).toMatch(/<dt>Osoba<\/dt><dd>Jana<\/dd>/);
    expect(good.html).toMatch(/<dt>Částka<\/dt><dd>250 Kč<\/dd>/);
    const member = await (
      await get('/t/t1/hotovost?veta=Jana%2050%20K%C4%8D%20k%C3%A1va', 'member')
    ).text();
    expect(member).toContain('Záznamy hotovosti');
    expect(member).not.toContain('Zapsat hotovost');
    expect(member).not.toContain('Náhled před uložením');
    expect((await get('/t/t1/hotovost', 'guest')).status).toBe(403);
    expect((await get('/t/t1/hotovost', 'other')).status).toBe(404);
  });

  it('zápis jen vlastník se stejným původem; nic se nezapíše jinak', async () => {
    const { form } = await preview('Jana 250 Kč zmrzlina');
    const data = { ...form, kategorie: 'c-jidlo' };
    expect((await post('/t/t1/hotovost', data, 'member')).status).toBe(403);
    expect((await post('/t/t1/hotovost', data, 'owner', {})).status).toBe(403);
    expect(
      (await post('/t/t1/hotovost', data, 'owner', { origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect((await post('/t/t2/hotovost', data, 'owner')).status).toBe(404);
    expect((await post('/t/t1/hotovost', data, 'guest')).status).toBe(403);
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
  });
});

describe('uložení, opakované odeslání a vrácení', () => {
  it('uloží auditovanou sadu, opakované odeslání ani odeslání po vrácení nic nezdvojí', async () => {
    const { form } = await preview('Jana 99,90 Kč zmrzlina');
    const data = { ...form, kategorie: 'c-jidlo' };
    const first = await post('/t/t1/hotovost', data);
    expect(first.status).toBe(303);
    expect(toastFrom(first)?.kind).toBe('success');
    const entry = await env.DB.prepare('SELECT * FROM cash_entries').first<
      Record<string, unknown>
    >();
    expect(entry).toMatchObject({
      tenant_id: 't1',
      occurred_at: TODAY,
      amount: -9990,
      currency: 'CZK',
      person_id: 'p-jana',
      category_id: 'c-jidlo',
      note: 'zmrzlina',
      withdrawal_transaction_id: null,
      recipient_person_id: null,
    });
    const set = await env.DB.prepare(
      'SELECT id, source, status, description FROM change_sets',
    ).first<{ id: string }>();
    expect(set).toMatchObject({
      source: 'ui',
      status: 'applied',
      description: 'Hotovost: nový záznam',
    });
    expect(
      await count(
        "SELECT count(*) AS n FROM audit_log WHERE entity = 'cash_entries' AND action = 'insert'",
      ),
    ).toBe(1);

    const again = await post('/t/t1/hotovost', data);
    expect(again.status).toBe(303);
    expect(flashOf(again)?.k).toBe('cash_duplicate');
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(1);

    const page = await app.request(
      `${BASE}/t/t1/hotovost`,
      { headers: { cookie: `${await cookie('owner')}; ${flashCookie(first)}` } },
      env,
    );
    expect(await page.text()).toContain(`/t/t1/hotovost/sady/${set!.id}/vratit`);
    const undo = await post(`/t/t1/hotovost/sady/${set!.id}/vratit`, {});
    expect(flashOf(undo)?.k).toBe('cash_reverted');
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
    expect(await count("SELECT count(*) AS n FROM change_sets WHERE status = 'reverted'")).toBe(1);

    const replay = await post('/t/t1/hotovost', data);
    expect(flashOf(replay)?.k).toBe('cash_duplicate');
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
    expect((await post(`/t/t1/hotovost/sady/${set!.id}/vratit`, {})).status).toBe(303);
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
  });

  it('odmítne změněný výsledek, cizí kategorii, nevhodný směr i cizí sadu k vrácení', async () => {
    const { form } = await preview('Jana 50 Kč káva');
    const changed = await post('/t/t1/hotovost', {
      ...form,
      veta: 'Petr 50 Kč káva',
      kategorie: 'c-jidlo',
    });
    expect(toastFrom(changed)?.text).toMatch(/liší/);
    const foreign = await post('/t/t1/hotovost', { ...form, kategorie: 'c-cizi' });
    expect(toastFrom(foreign)?.text).toMatch(/kategorie v rodině není/);
    const direction = await post('/t/t1/hotovost', { ...form, kategorie: 'c-prijem' });
    expect(toastFrom(direction)?.text).toMatch(/není určená pro výdaje/);
    const none = await post('/t/t1/hotovost', { ...form });
    expect(toastFrom(none)?.text).toMatch(/Zvolte kategorii/);
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
    await applyChanges(scope(), { source: 'ui', userId: 'owner', description: 'Jiná sada' }, [
      { action: 'update', entity: 'persons', id: 'p-jana', values: { name: 'Jana B' } },
    ]);
    const other = await env.DB.prepare(
      "SELECT id FROM change_sets WHERE description = 'Jiná sada'",
    ).first<{ id: string }>();
    expect((await post(`/t/t1/hotovost/sady/${other!.id}/vratit`, {})).status).toBe(404);
  });

  it('kapesné je předání bez kategorie a osoba cizí rodiny se nerozpozná', async () => {
    const { form, html } = await preview('kapesné pro Aničku od Petra 200 Kč');
    expect(html).toMatch(/<dt>Předal\(a\)<\/dt><dd>Petr<\/dd>/);
    expect(html).toMatch(/<dt>Dostal\(a\)<\/dt><dd>Anička<\/dd>/);
    await post('/t/t1/hotovost', form);
    expect(
      await env.DB.prepare(
        'SELECT person_id, recipient_person_id, amount, category_id FROM cash_entries',
      ).first(),
    ).toEqual({
      person_id: 'p-petr',
      recipient_person_id: 'p-anicka',
      amount: -20000,
      category_id: null,
    });
    const foreign = await preview('Zdeněk 50 Kč káva');
    expect(foreign.html).toContain('Chybí osoba');
  });

  it('oprava přes autosave JSON a vrácení opravy', async () => {
    const { form } = await preview('Jana 50 Kč káva');
    await post('/t/t1/hotovost', { ...form, kategorie: 'c-jidlo' });
    const id = (await env.DB.prepare('SELECT id FROM cash_entries').first<{ id: string }>())!.id;
    const res = await post(
      `/t/t1/hotovost/${id}`,
      {
        datum: day(-1),
        castka: '45,5',
        ucel: 'káva s sebou',
        kategorie: 'c-jidlo',
        osoba: 'p-petr',
        stav: await stav(id),
      },
      'owner',
      { origin: BASE, accept: 'application/json' },
    );
    expect(await res.json()).toMatchObject({ ok: true, kind: 'success' });
    expect(
      await env.DB.prepare('SELECT occurred_at, amount, note, person_id FROM cash_entries').first(),
    ).toEqual({
      occurred_at: day(-1),
      amount: -4550,
      note: 'káva s sebou',
      person_id: 'p-petr',
    });
    const bad = await post(
      `/t/t1/hotovost/${id}`,
      {
        datum: day(-1),
        castka: '1.500',
        ucel: 'káva',
        kategorie: 'c-jidlo',
        osoba: 'p-petr',
        stav: await stav(id),
      },
      'owner',
      { origin: BASE, accept: 'application/json' },
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/nejednoznačná/),
    });
    const edit = await env.DB.prepare(
      "SELECT id FROM change_sets WHERE description = 'Hotovost: oprava záznamu'",
    ).first<{ id: string }>();
    await post(`/t/t1/hotovost/sady/${edit!.id}/vratit`, {});
    expect(
      await env.DB.prepare('SELECT amount, note, person_id FROM cash_entries').first(),
    ).toEqual({
      amount: -5000,
      note: 'káva',
      person_id: 'p-jana',
    });
    const del = await post(`/t/t1/hotovost/${id}/smazat`, { stav: await stav(id) });
    expect(flashOf(del)?.k).toBe('confirm_required');
    await post(`/t/t1/hotovost/${id}/smazat`, { potvrzeno: '1', stav: await stav(id) });
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
  });
});

describe('oprava zachová historickou osobu a kategorii', () => {
  it('neaktivní osoba a kategorie se změněným směrem zůstanou při opravě jiného pole', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO persons (id, tenant_id, name, active) VALUES ('p-byvala', 't1', 'Bývalá', 0)",
      ),
      env.DB.prepare(
        "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, note) VALUES ('h1', 't1', ?1, -5000, 'CZK', 'p-byvala', 'c-jidlo', 'káva'), ('h2', 't1', ?1, -7000, 'CZK', NULL, 'c-jidlo', 'čaj')",
      ).bind(TODAY),
      env.DB.prepare("UPDATE categories SET direction = 'income' WHERE id = 'c-jidlo'"),
    ]);
    const html = await (await get('/t/t1/hotovost')).text();
    const form = (id: string) =>
      new RegExp(`action="/t/t1/hotovost/${id}" data-autosave-form>([\\s\\S]*?)</form>`).exec(
        html,
      )![1]!;
    expect(form('h1')).toMatch(/<option value="p-byvala" selected>Bývalá \(neaktivní\)<\/option>/);
    expect(form('h1')).toMatch(
      /<option value="c-jidlo" selected>Jídlo \(nesedí ke směru\)<\/option>/,
    );
    expect(form('h2')).toContain('<option value="" selected>neuvedena</option>');
    expect(form('h2')).not.toContain('value="p-byvala"');
    // Nová volba se dál nabízí jen aktivní a se správným směrem.
    expect(form('h2')).toMatch(/<option value="c-jidlo" selected>/);
    expect(form('h2')).not.toMatch(/value="c-prijem"/);

    const json = { origin: BASE, accept: 'application/json' };
    const edit = async (id: string, osoba: string, extra: Record<string, string> = {}) =>
      post(
        `/t/t1/hotovost/${id}`,
        {
          datum: TODAY,
          castka: '50',
          ucel: 'káva s mlékem',
          kategorie: 'c-jidlo',
          osoba,
          stav: await stav(id),
          ...extra,
        },
        'owner',
        json,
      );
    expect(await (await edit('h1', 'p-byvala')).json()).toMatchObject({ ok: true });
    expect(await (await edit('h2', '', { castka: '70' })).json()).toMatchObject({ ok: true });
    expect(
      (
        await env.DB.prepare(
          'SELECT id, person_id, category_id, note FROM cash_entries ORDER BY id',
        ).all()
      ).results,
    ).toEqual([
      { id: 'h1', person_id: 'p-byvala', category_id: 'c-jidlo', note: 'káva s mlékem' },
      { id: 'h2', person_id: null, category_id: 'c-jidlo', note: 'káva s mlékem' },
    ]);
    const audit = await env.DB.prepare(
      "SELECT after FROM audit_log WHERE entity = 'cash_entries' AND entity_id = 'h1'",
    ).first<{ after: string }>();
    expect(Object.keys(JSON.parse(audit!.after))).toEqual(['note']);

    // Nově zvolená neaktivní osoba ani nově zvolená kategorie s nevhodným směrem neprojdou.
    const inactive = await edit('h2', 'p-byvala');
    expect(inactive.status).toBe(400);
    await env.DB.prepare("UPDATE categories SET direction = 'expense' WHERE id = 'c-jidlo'").run();
    await env.DB.prepare(
      "UPDATE cash_entries SET category_id = 'c-hotovost' WHERE id = 'h2'",
    ).run();
    await env.DB.prepare("UPDATE categories SET direction = 'income' WHERE id = 'c-jidlo'").run();
    const wrong = await edit('h2', '');
    expect(await wrong.json()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/není určená pro výdaje/),
    });
    expect(
      await env.DB.prepare(
        "SELECT person_id, category_id FROM cash_entries WHERE id = 'h2'",
      ).first(),
    ).toEqual({
      person_id: null,
      category_id: 'c-hotovost',
    });
  });

  it('náhled nepředvybere kategorii, jejíž směr už k záznamu nesedí', async () => {
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, note) VALUES ('h1', 't1', ?1, -5000, 'CZK', 'p-jana', 'c-jidlo', 'káva')",
    )
      .bind(TODAY)
      .run();
    expect((await preview('Jana 50 Kč káva')).html).toMatch(/<option value="c-jidlo" selected>/);
    await env.DB.prepare("UPDATE categories SET direction = 'income' WHERE id = 'c-jidlo'").run();
    const html = (await preview('Jana 50 Kč káva')).html;
    const section = html.slice(
      html.indexOf('Náhled před uložením'),
      html.indexOf('</section>', html.indexOf('Náhled před uložením')),
    );
    expect(section).toContain('name="kategorie"');
    expect(section).not.toContain('value="c-jidlo"');
  });
});

describe('zastaralý formulář', () => {
  const decode = (v: string) =>
    v.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
  const shownState = async (id: string) => {
    const html = await (await get('/t/t1/hotovost')).text();
    return decode(
      new RegExp(
        `action="/t/t1/hotovost/${id}" data-autosave-form><input type="hidden" name="stav" value="([^"]*)"`,
      ).exec(html)![1]!,
    );
  };
  const json = { origin: BASE, accept: 'application/json' };
  const edit = (stav: string, castka: string, ucel: string) =>
    post(
      '/t/t1/hotovost/k1',
      { datum: TODAY, castka, ucel, kategorie: 'c-jidlo', osoba: 'p-jana', stav },
      'owner',
      json,
    );

  beforeEach(async () => {
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, note) VALUES ('k1', 't1', ?1, -5000, 'CZK', 'p-jana', 'c-jidlo', 'káva')",
    )
      .bind(TODAY)
      .run();
  });

  it('druhá karta s původním stavem nepřepíše částku změněnou v první kartě', async () => {
    const tabA = await shownState('k1');
    const tabB = await shownState('k1');
    const first = await edit(tabA, '80', 'káva');
    const body = (await first.json()) as { ok: boolean; fields: { stav: string } };
    expect(body.ok).toBe(true);
    // Autosave v první kartě pokračuje se stavem z odpovědi.
    expect(await (await edit(body.fields.stav, '80', 'káva a dort')).json()).toMatchObject({
      ok: true,
    });
    const stale = await edit(tabB, '50', 'jen poznámka');
    expect(stale.status).toBe(400);
    expect(await stale.json()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/jiné kartě/),
    });
    expect(
      await env.DB.prepare("SELECT amount, note FROM cash_entries WHERE id = 'k1'").first(),
    ).toEqual({
      amount: -8000,
      note: 'káva a dort',
    });
    for (const path of ['smazat', 'propojit', 'odpojit']) {
      const res = await post(`/t/t1/hotovost/k1/${path}`, {
        potvrzeno: '1',
        vyber: 'w1',
        stav: tabB,
      });
      expect(toastFrom(res)?.text, path).toMatch(/jiné kartě/);
    }
    const missing = await edit('', '80', 'x');
    expect(await missing.json()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/zastaralý/),
    });
    expect(await count("SELECT count(*) AS n FROM cash_entries WHERE id = 'k1'")).toBe(1);
  });

  it('všechny formuláře záznamu sdílí klíč stavu, který autosave obnoví', async () => {
    await insertTx('w1', -100000);
    const html = await (await get('/t/t1/hotovost')).text();
    const inputs = [
      ...html.matchAll(
        /<input type="hidden" name="stav" value="([^"]*)" data-state-key="([^"]*)">/g,
      ),
    ];
    const forK1 = inputs.filter((m) => m[2] === 'hotovost:k1');
    // oprava, propojení a smazání téhož záznamu
    expect(forK1).toHaveLength(3);
    expect(new Set(forK1.map((m) => m[1])).size).toBe(1);
    const tab = forK1[0]![1]!.replace(/&#(\d+);/g, (_, n: string) =>
      String.fromCharCode(Number(n)),
    );
    const res = await edit(tab, '60', 'káva');
    const body = (await res.json()) as { fields: { stav: string } };
    expect(body.fields.stav).toBe(await stav('k1'));
    const linked = await post('/t/t1/hotovost/k1/propojit', {
      vyber: 'w1',
      stav: body.fields.stav,
    });
    expect(flashOf(linked)?.k).toBe('cash_linked');
  });

  it('změnu mezi kontrolou a zápisem zachytí guard ve stejné D1 dávce', async () => {
    const shown = (await loadEntry(scope(), 'k1'))!;
    await env.DB.prepare("UPDATE cash_entries SET amount = -9000 WHERE id = 'k1'").run();
    await expect(
      editCash(scope(), 'owner', shown, {
        date: TODAY,
        amount: 5000,
        note: 'jen poznámka',
        categoryId: 'c-jidlo',
        personId: 'p-jana',
      }),
    ).rejects.toThrow();
    expect(
      await env.DB.prepare("SELECT amount, note FROM cash_entries WHERE id = 'k1'").first(),
    ).toEqual({
      amount: -9000,
      note: 'káva',
    });
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
  });
});

describe('rozpoznání výběru z bankomatu', () => {
  it('SQL podmínka a JS predikát se shodují', async () => {
    const samples = [
      'Výběr z bankomatu',
      'VÝBĚR Z BANKOMATU',
      'Bankomatů',
      'ATM Praha',
      'atm-1',
      'ŽATM',
      'satm',
      'platma',
      'Bezhotovostní převod',
      'Výběr hotovosti',
      'HOTOVOST',
      'cash withdrawal',
      'Cash Withdrawal 12',
      'cash withdrawals',
      'Platba kartou',
      '',
    ];
    await env.DB.batch(
      samples.map((kind, i) =>
        env.DB.prepare(
          "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, kind) VALUES (?1, 't1', 't1-a', ?1, ?2, -100, ?3)",
        ).bind(`s${i}`, TODAY, kind),
      ),
    );
    const sql = await scope()
      .prepare(`SELECT id FROM transactions t WHERE tenant_id = ?1 AND ${ATM_SQL}`)
      .all<{ id: string }>();
    const fromSql = new Set(sql.results.map((r) => r.id));
    const fromJs = new Set(samples.flatMap((kind, i) => (atmText(kind) ? [`s${i}`] : [])));
    expect(fromSql).toEqual(fromJs);
    expect([...fromJs].map((id) => samples[Number(id.slice(1))])).toEqual([
      'Výběr z bankomatu',
      'VÝBĚR Z BANKOMATU',
      'Bankomatů',
      'ATM Praha',
      'atm-1',
      'ŽATM',
      'Výběr hotovosti',
      'HOTOVOST',
      'cash withdrawal',
      'Cash Withdrawal 12',
    ]);
  });

  it('starší výběr nezmizí za stovkami novějších plateb kartou; zkrácený seznam to řekne', async () => {
    await insertTx('w-old', -100000, { date: day(-30) });
    for (let i = 0; i < 600; i += 100)
      await env.DB.batch(
        Array.from({ length: 100 }, (_, k) =>
          env.DB.prepare(
            "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, type, kind) VALUES (?1, 't1', 't1-a', ?1, ?2, -100, 'expense', 'Platba kartou')",
          ).bind(`card${i + k}`, day(-(k % 20))),
        ),
      );
    const one = await preview('Jana 300 Kč trh');
    expect(one.html).toMatch(/value="w-old" required checked/);
    expect(one.html).not.toContain('víc než 50');
    await env.DB.batch(
      Array.from({ length: 51 }, (_, k) =>
        env.DB.prepare(
          "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, type, kind) VALUES (?1, 't1', 't1-a', ?1, ?2, -100000, 'expense', 'Výběr z bankomatu')",
        ).bind(`atm${k}`, day(-(k % 10))),
      ),
    );
    const many = await preview('Jana 300 Kč trh');
    expect(many.html).toContain('Odpovídajících výběrů je víc než 50');
    expect(many.html).not.toContain('value="w-old"');
  });
});

describe('párování s výběry z bankomatu', () => {
  it('jediný výběr nabídne, více výběrů nehádá, cizí rodinu ani jinou měnu nenabídne', async () => {
    await insertTx('w1', -100000);
    await insertTx('w-eur', -10000, { currency: 'EUR' });
    await insertTx('w-cizi', -100000, { tenant: 't2' });
    await insertTx('shop', -100000, { kind: 'Platba kartou' });
    await insertTx('bezhot', -100000, { kind: 'Bezhotovostní převod' });
    const one = await preview('Jana 300 Kč trh');
    expect(one.html).toContain('Odpovídá jediný výběr');
    expect(one.html).toMatch(/value="w1" required checked/);
    expect(one.html).not.toContain('w-eur');
    expect(one.html).not.toContain('w-cizi');
    expect(one.html).not.toContain('value="shop"');
    expect(one.html).not.toContain('value="bezhot"');
    await insertTx('w2', -50000);
    const two = await preview('Jana 300 Kč trh');
    expect(two.html).toContain('Odpovídá 2 výběrů');
    expect(two.html).not.toContain('checked');
    const missing = await post('/t/t1/hotovost', { ...two.form, kategorie: 'c-jidlo' });
    expect(toastFrom(missing)?.text).toMatch(/Zvolte výběr z bankomatu/);
    const foreign = await post('/t/t1/hotovost', {
      ...two.form,
      kategorie: 'c-jidlo',
      vyber: 'w-cizi',
    });
    expect(toastFrom(foreign)?.text).toMatch(/nesedí/);
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
    const saved = await post('/t/t1/hotovost', { ...two.form, kategorie: 'c-jidlo', vyber: 'w2' });
    expect(flashOf(saved)?.k).toBe('cash_saved');
    expect(
      await env.DB.prepare('SELECT withdrawal_transaction_id AS w FROM cash_entries').first(),
    ).toEqual({ w: 'w2' });
  });

  it('výběr nejde spotřebovat nad jeho objem ani jinou měnou či datem, ani přímo v D1', async () => {
    await insertTx('w1', -100000);
    const parsed = (text: string) => {
      const r = parseCashSentence(text, [{ id: 'p-jana', name: 'Jana' }], { today: TODAY });
      if (!r.ok) throw new Error(r.errors.join());
      return r.value;
    };
    await saveCash(scope(), {
      parsed: parsed('Jana 700 Kč trh'),
      categoryId: 'c-jidlo',
      withdrawalId: 'w1',
      requestId: crypto.randomUUID(),
      userId: 'owner',
    });
    await expect(
      saveCash(scope(), {
        parsed: parsed('Jana 301 Kč trh'),
        categoryId: 'c-jidlo',
        withdrawalId: 'w1',
        requestId: crypto.randomUUID(),
        userId: 'owner',
      }),
    ).rejects.toThrow(/nemá dost hotovosti/);
    await saveCash(scope(), {
      parsed: parsed('Jana 300 Kč trh'),
      categoryId: 'c-jidlo',
      withdrawalId: 'w1',
      requestId: crypto.randomUUID(),
      userId: 'owner',
    });
    const insert = (id: string, amount: number, currency = 'CZK', date = TODAY) =>
      env.DB.prepare(
        "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, withdrawal_transaction_id) VALUES (?1, 't1', ?4, ?2, ?3, 'p-jana', 'w1')",
      )
        .bind(id, amount, currency, date)
        .run();
    await expect(insert('x1', -1)).rejects.toThrow(/capacity/);
    await env.DB.prepare('DELETE FROM cash_entries WHERE amount = -30000').run();
    await expect(insert('x2', -100, 'EUR')).rejects.toThrow(/capacity/);
    await expect(insert('x3', 100)).rejects.toThrow(/capacity/);
    await expect(insert('x4', -100, 'CZK', '2000-01-01')).rejects.toThrow(/capacity/);
    await insert('x5', -30000);
    await expect(
      env.DB.prepare("UPDATE cash_entries SET amount = amount - 1 WHERE id = 'x5'").run(),
    ).rejects.toThrow(/capacity/);
  });

  it('trigger hlídá stejné okno dat jako nabídka kandidátů', async () => {
    const booked = day(-80);
    await insertTx('w1', -100000, { date: booked });
    const insert = (id: string, date: string) =>
      env.DB.prepare(
        "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, withdrawal_transaction_id) VALUES (?1, 't1', ?2, -100, 'CZK', 'p-jana', 'w1')",
      )
        .bind(id, date)
        .run();
    await insert('d1', addDays(booked, -LINK_DAYS_BEFORE));
    await insert('d2', addDays(booked, LINK_DAYS_AFTER));
    await expect(insert('d3', addDays(booked, -LINK_DAYS_BEFORE - 1))).rejects.toThrow(/capacity/);
    await expect(insert('d4', addDays(booked, LINK_DAYS_AFTER + 1))).rejects.toThrow(/capacity/);
    await expect(
      env.DB.prepare("UPDATE cash_entries SET occurred_at = ?1 WHERE id = 'd2'")
        .bind(addDays(booked, LINK_DAYS_AFTER + 1))
        .run(),
    ).rejects.toThrow(/capacity/);
  });

  it('oprava data propojené útraty mimo okno výběru skončí českou chybou a nic nezmění', async () => {
    const booked = day(-80);
    await insertTx('w1', -100000, { date: booked });
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, note, withdrawal_transaction_id) VALUES ('a', 't1', ?1, -5000, 'CZK', 'p-jana', 'c-jidlo', 'trh', 'w1')",
    )
      .bind(addDays(booked, 1))
      .run();
    const edit = async (datum: string) =>
      post(
        '/t/t1/hotovost/a',
        {
          datum,
          castka: '50',
          ucel: 'trh',
          kategorie: 'c-jidlo',
          osoba: 'p-jana',
          stav: await stav('a'),
        },
        'owner',
        { origin: BASE, accept: 'application/json' },
      );
    const late = await edit(addDays(booked, LINK_DAYS_AFTER + 1));
    expect(late.status).toBe(400);
    expect(await late.json()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/nejpozději 60 dní po něm.*zrušte propojení/),
    });
    expect(
      await env.DB.prepare(
        "SELECT occurred_at, withdrawal_transaction_id AS w FROM cash_entries WHERE id = 'a'",
      ).first(),
    ).toEqual({
      occurred_at: addDays(booked, 1),
      w: 'w1',
    });
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
    expect(await (await edit(addDays(booked, LINK_DAYS_AFTER))).json()).toMatchObject({ ok: true });
    expect(
      await env.DB.prepare("SELECT occurred_at FROM cash_entries WHERE id = 'a'").first(),
    ).toEqual({
      occurred_at: addDays(booked, LINK_DAYS_AFTER),
    });
  });

  it('souběžné vyčerpání téhož výběru: projde jen jedno propojení, guard je ve stejné dávce', async () => {
    await insertTx('w1', -100000);
    await env.DB.batch(
      ['a', 'b'].map((id) =>
        env.DB.prepare(
          "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, note) VALUES (?1, 't1', ?2, -60000, 'CZK', 'p-jana', 'c-jidlo', 'trh')",
        ).bind(id, TODAY),
      ),
    );
    const [a, b] = [(await loadEntry(scope(), 'a'))!, (await loadEntry(scope(), 'b'))!];
    const results = await Promise.allSettled([
      linkCash(scope(), 'owner', a, 'w1'),
      linkCash(scope(), 'owner', b, 'w1'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      await count("SELECT count(*) AS n FROM cash_entries WHERE withdrawal_transaction_id = 'w1'"),
    ).toBe(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM change_sets WHERE description LIKE 'Hotovost: propojení%'",
      ),
    ).toBe(1);
    expect(await count("SELECT count(*) AS n FROM audit_log WHERE entity = 'cash_entries'")).toBe(
      1,
    );

    // Kontrola kandidátů proběhla pro obě útraty před zápisem; zápis druhé odmítne až D1 ve stejné dávce.
    const linked = results[0]!.status === 'fulfilled' ? 'a' : 'b';
    const other = linked === 'a' ? 'b' : 'a';
    await env.DB.prepare('UPDATE cash_entries SET withdrawal_transaction_id = NULL WHERE id = ?1')
      .bind(linked)
      .run();
    await applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
      {
        action: 'update',
        entity: 'cash_entries',
        id: linked,
        values: { withdrawal_transaction_id: 'w1' },
      },
    ]);
    await expect(
      applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
        {
          action: 'update',
          entity: 'cash_entries',
          id: other,
          values: { withdrawal_transaction_id: 'w1' },
        },
      ]),
    ).rejects.toThrow(/capacity/);
    expect(await count(`SELECT count(*) AS n FROM audit_log WHERE entity_id = '${other}'`)).toBe(0);
  });

  it('propojení přes stránku: opakované odeslání neprojde, zrušení a vrácení respektují objem', async () => {
    await insertTx('w1', -100000);
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, note) VALUES ('a', 't1', ?1, -60000, 'CZK', 'p-jana', 'c-jidlo', 'trh')",
    )
      .bind(TODAY)
      .run();
    const shown = await stav('a');
    const linked = await post('/t/t1/hotovost/a/propojit', { vyber: 'w1', stav: shown });
    expect(flashOf(linked)?.k).toBe('cash_linked');
    const twice = await post('/t/t1/hotovost/a/propojit', { vyber: 'w1', stav: shown });
    expect(toastFrom(twice)?.text).toMatch(/mezitím změnily/);
    const fresh = await post('/t/t1/hotovost/a/propojit', { vyber: 'w1', stav: await stav('a') });
    expect(toastFrom(fresh)?.text).toMatch(/už je s výběrem propojený/);
    expect(
      await count(
        "SELECT count(*) AS n FROM change_sets WHERE description LIKE 'Hotovost: propojení%'",
      ),
    ).toBe(1);
    const unlinked = await post('/t/t1/hotovost/a/odpojit', { vyber: 'w1', stav: await stav('a') });
    expect(flashOf(unlinked)?.k).toBe('cash_unlinked');
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, withdrawal_transaction_id) VALUES ('b', 't1', ?1, -50000, 'CZK', 'p-jana', 'w1')",
    )
      .bind(TODAY)
      .run();
    const undo = await post(`/t/t1/hotovost/sady/${flashOf(unlinked)!.id}/vratit`, {});
    expect(toastFrom(undo)?.kind).toBe('error');
    expect(
      await env.DB.prepare(
        "SELECT withdrawal_transaction_id AS w FROM cash_entries WHERE id = 'a'",
      ).first(),
    ).toEqual({ w: null });
  });
});

describe('přehledy: výběr a útrata jen jednou', () => {
  it('nezávisle spočtený souhrn bankovních i hotovostních pohybů sedí s přehledem a filtrem osob', async () => {
    await insertTx('w1', -100000);
    await insertTx('shop', -50000, { kind: 'Platba kartou' });
    await insertTx('salary', 500000, { type: 'income', kind: 'Příchozí platba' });
    await insertTx('w-transfer', -40000, { type: 'internal_transfer' });
    const cash = [
      { id: 'c1', amount: -30000, person: 'p-jana', w: 'w1', category: 'c-jidlo', recipient: null },
      { id: 'c2', amount: -5000, person: 'p-jana', w: null, category: 'c-jidlo', recipient: null },
      {
        id: 'c3',
        amount: -20000,
        person: 'p-petr',
        w: null,
        category: null,
        recipient: 'p-anicka',
      },
      {
        id: 'c4',
        amount: -8000,
        person: 'p-anicka',
        w: 'w1',
        category: 'c-jidlo',
        recipient: null,
      },
      {
        id: 'c5',
        amount: -15000,
        person: 'p-petr',
        w: 'w-transfer',
        category: 'c-jidlo',
        recipient: null,
      },
      { id: 'c6', amount: 2000, person: 'p-jana', w: null, category: 'c-prijem', recipient: null },
    ];
    for (const c of cash)
      await env.DB.prepare(
        `INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, withdrawal_transaction_id, recipient_person_id)
         VALUES (?1, 't1', ?2, ?3, 'CZK', ?4, ?5, ?6, ?7)`,
      )
        .bind(c.id, ATM_DAY, c.amount, c.person, c.category, c.w, c.recipient)
        .run();

    const bank = [
      { id: 'w1', amount: -100000, type: 'expense' },
      { id: 'shop', amount: -50000, type: 'expense' },
      { id: 'salary', amount: 500000, type: 'income' },
      { id: 'w-transfer', amount: -40000, type: 'internal_transfer' },
    ];
    const ownerOf = () => 'p-petr';
    const expected = (person?: string) => {
      let expense = 0;
      let income = 0;
      for (const b of bank) {
        if (person && ownerOf() !== person) continue;
        if (b.type === 'expense') expense += b.amount;
        if (b.type === 'income') income += b.amount;
      }
      for (const c of cash) {
        if (c.recipient) continue;
        const source = bank.find((b) => b.id === c.w);
        if (source?.type === 'expense' && (!person || ownerOf() === person)) expense -= c.amount;
        if (person && c.person !== person) continue;
        if (c.amount < 0) expense += c.amount;
        else income += c.amount;
      }
      return { expense, income };
    };
    // Rodina celkem: výběr 1000 (z toho 380 vyúčtováno útratami) + obchod 500 + útrata 50 bez propojení
    // + útrata 150 z výběru vedeného jako vlastní převod; kapesné 200 není výdaj.
    expect(expected().expense).toBe(-(100000 + 50000 + 5000 + 15000));
    const totals = await monthTotals(scope(), MONTH);
    expect(totals).toMatchObject({
      expense: czk(-expected().expense),
      income: czk(expected().income),
    });

    for (const person of ['p-jana', 'p-petr', 'p-anicka']) {
      const html = await (
        await get(`/t/t1/prehledy?od=${MONTH}&do=${MONTH}&osoba=${person}`)
      ).text();
      expect(html, person).toContain(`<div class="hero">${czk(-expected(person).expense)}</div>`);
    }
    const sum = ['p-jana', 'p-petr', 'p-anicka'].reduce((s, p) => s + expected(p).expense, 0);
    expect(sum).toBe(expected().expense);
    const all = await (await get(`/t/t1/prehledy?od=${MONTH}&do=${MONTH}`)).text();
    expect(all).toContain('Hotovostní záznamy: 6');
    const filtered = await (await get(`/t/t1/prehledy?od=${MONTH}&do=${MONTH}&ucet=t1-a`)).text();
    expect(filtered).toContain(`<div class="hero">${czk(100000 + 50000 + 15000)}</div>`);
  });

  it('cizí měna propojená s výběrem dostane kurz výběru a součet v Kč zůstane přesný', async () => {
    await insertTx('w-eur', -10000, { currency: 'EUR', czk: -250000 });
    await env.DB.prepare(
      `INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, withdrawal_transaction_id)
       VALUES ('e1', 't1', ?1, -3333, 'EUR', 'p-jana', 'c-jidlo', 'w-eur'), ('e2', 't1', ?1, -100, 'EUR', 'p-jana', 'c-jidlo', NULL)`,
    )
      .bind(ATM_DAY)
      .run();
    const totals = await monthTotals(scope(), MONTH);
    expect(totals?.expense).toBe(`${czk(250000)} (známý mezisoučet)`);
  });
});
