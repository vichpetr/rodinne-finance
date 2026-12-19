import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { applyChanges } from '../src/changes';
import {
  addDays,
  LINK_DAYS_AFTER,
  LINK_DAYS_BEFORE,
  editCash,
  entryState,
  loadEntry,
  saveCash,
} from '../src/cash/domain';
import { sha256Hex } from '../src/crypto';
import { czk, monthTotals } from '../src/reports';
import { TenantScope } from '../src/tenancy';
import { formatAmount } from '../src/transactions';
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
      `INSERT INTO persons (id, tenant_id, name, user_id) VALUES ('p-petr', 't1', 'Petr', NULL), ('p-jana', 't1', 'Jana', 'owner'),
        ('p-anicka', 't1', 'Anička', NULL), ('p-cizi', 't2', 'Zdeněk', 'other')`,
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

const CASH = '/t/t1/pohyby/hotovost';
const json = { origin: BASE, accept: 'application/json' };

async function newForm(smer = 'vydaj', user = 'owner') {
  const res = await get(`${CASH}/novy?smer=${smer}`, user);
  const html = await res.text();
  return { res, html, pozadavek: /name="pozadavek" value="([^"]+)"/.exec(html)?.[1] ?? '' };
}

async function addCash(fields: Record<string, string>, user = 'owner') {
  const { pozadavek } = await newForm(fields.smer ?? 'vydaj');
  const form = {
    smer: 'vydaj',
    castka: '250',
    mena: 'CZK',
    datum: TODAY,
    kategorie: 'c-jidlo',
    popis: 'Trh',
    osoba: 'p-jana',
    pozadavek,
    ...fields,
  };
  return { res: await post(CASH, form, user), form };
}

const lastEntry = async () =>
  (await env.DB.prepare('SELECT id FROM cash_entries ORDER BY created_at DESC, id').first<{
    id: string;
  }>())!.id;
const rowIds = (html: string) => [...html.matchAll(/<tr id="([^"]+)"/g)].map((m) => m[1]!);
const cashRows = (html: string) =>
  [...html.matchAll(/<tr id="([^"]+)" data-cash>/g)].map((m) => m[1]!);

describe('hotovost v Pohybech místo samostatné stránky', () => {
  it('stará stránka Hotovost přesměruje na Pohyby a menu ji nenabízí', async () => {
    for (const path of ['/t/t1/hotovost', '/t/t1/hotovost/', '/t/t1/hotovost/abc?veta=x']) {
      const res = await get(path);
      expect(res.status, path).toBe(302);
      expect(res.headers.get('location'), path).toBe('/t/t1/pohyby');
    }
    const old = await post('/t/t1/hotovost/abc/propojit', { vyber: 'w1' });
    expect(old.status).toBe(303);
    expect(old.headers.get('location')).toBe('/t/t1/pohyby');
    expect((await get('/t/t1/hotovost', 'other')).status).toBe(404);

    const html = await (await get('/t/t1/pohyby')).text();
    expect(html).not.toContain('href="/t/t1/hotovost"');
    expect(html).not.toMatch(/nav-label">Hotovost</);
    expect(html).toContain('Přidat hotovostní pohyb');
    expect(html).toContain(`href="${CASH}/novy"`);
    const member = await (await get('/t/t1/pohyby', 'member')).text();
    expect(member).not.toContain('Přidat hotovostní pohyb');
    expect(html).toContain('href="/t/t1/pohyby/sablony-rozdeleni"');
    expect(member).not.toContain('sablony-rozdeleni');
    expect(member).not.toContain('href="/t/t1/hotovost"');
  });

  it('formulář: výchozí osoba přihlášeného, kategorie podle směru', async () => {
    const expense = (await newForm('vydaj')).html;
    expect(expense).toContain('<option value="p-jana" selected>Jana</option>');
    expect(expense).toContain('value="c-jidlo"');
    expect(expense).not.toContain('value="c-prijem"');
    expect(expense).not.toContain('value="c-cizi"');
    expect(expense).toContain('<option selected>CZK</option>');
    expect(expense).toContain(`name="datum" value="${TODAY}"`);
    const income = (await newForm('prijem')).html;
    expect(income).toContain('value="c-prijem"');
    expect(income).not.toContain('value="c-jidlo"');
    await env.DB.prepare("UPDATE persons SET user_id = NULL WHERE id = 'p-jana'").run();
    expect((await newForm()).html).toContain('<option value="" selected>– neuvedena –</option>');
  });

  it('vlastník přidá výdaj a příjem, řádky mají štítek Hotovost a počítají se v součtech', async () => {
    await insertTx('w1', -100000, { date: TODAY });
    const { res: first, form } = await addCash({});
    expect(first.status).toBe(303);
    expect(flashOf(first)?.k).toBe('cash_saved');
    const spend = await lastEntry();
    expect(first.headers.get('location')).toBe(`/t/t1/pohyby#${spend}`);
    expect(await env.DB.prepare('SELECT * FROM cash_entries').first()).toMatchObject({
      tenant_id: 't1',
      occurred_at: TODAY,
      amount: -25000,
      currency: 'CZK',
      person_id: 'p-jana',
      category_id: 'c-jidlo',
      note: 'Trh',
      withdrawal_transaction_id: null,
      recipient_person_id: null,
    });
    const set = await env.DB.prepare('SELECT id, source, description FROM change_sets').first<{
      id: string;
    }>();
    expect(set).toMatchObject({ source: 'ui', description: 'Hotovost: nový záznam' });
    expect(
      await count(
        "SELECT count(*) AS n FROM audit_log WHERE entity = 'cash_entries' AND action = 'insert'",
      ),
    ).toBe(1);
    expect(flashOf(await post(CASH, form))?.k).toBe('cash_duplicate');
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(1);

    const { res: second } = await addCash({
      smer: 'prijem',
      castka: '1 000,50',
      kategorie: 'c-prijem',
      popis: 'Dárek',
      osoba: '',
      datum: day(-1),
    });
    expect(flashOf(second)?.k).toBe('cash_saved');
    const gift = await lastEntry();
    expect(
      await env.DB.prepare('SELECT amount, person_id FROM cash_entries WHERE id = ?1')
        .bind(gift)
        .first(),
    ).toEqual({ amount: 100050, person_id: null });

    const page = await app.request(
      `${BASE}/t/t1/pohyby`,
      { headers: { cookie: `${await cookie('owner')}; ${flashCookie(first)}` } },
      env,
    );
    const html = await page.text();
    expect(html).toContain(`${CASH}/sady/${set!.id}/vratit`);
    expect(rowIds(html)).toEqual(['w1', spend, gift]);
    expect(cashRows(html)).toEqual([spend, gift]);
    expect(html).toContain('<span class="chip chip-app">Hotovost</span>');
    expect(html).toContain(`href="${CASH}/${spend}">Upravit</a>`);
    expect(html).toContain(
      `Příjmy ${formatAmount(100050)}, výdaje ${formatAmount(-125000)}, rozdíl ${formatAmount(100050 - 125000)}`,
    );
    expect(html).toContain('1–3 z 3');
    const dayRows = [...html.matchAll(/<tr class="tx-day">([^]*?)<\/tr>/g)].map((m) => m[1]!);
    expect(dayRows.length).toBeGreaterThan(0);
    expect(dayRows.join('')).toMatch(/· \d pohyb/);
    expect(html).toMatch(
      /<nav class="chip-filter tx-views"[^]*?<a href="\/t\/t1\/pohyby" aria-current="page">Vše<\/a>/,
    );
    const onlyCash = await (
      await app.request(
        `${BASE}/t/t1/pohyby?ucet=hotovost`,
        { headers: { cookie: await cookie('owner') } },
        env,
      )
    ).text();
    expect(onlyCash).toContain(
      '<a href="/t/t1/pohyby?ucet=hotovost" aria-current="page">Hotovost</a>',
    );
    expect(cashRows(onlyCash)).toEqual([spend, gift]);
    const withDetail = await (
      await app.request(
        `${BASE}/t/t1/pohyby?ucet=hotovost&detail=${gift}`,
        { headers: { cookie: await cookie('owner') } },
        env,
      )
    ).text();
    const drawer =
      /<aside class="tx-drawer card" id="detail"[^]*?<\/aside>/.exec(withDetail)?.[0] ?? '';
    expect(drawer).toContain('Dárek');
    expect(drawer).toContain(`href="${CASH}/${gift}"`);
    expect(drawer).toContain('href="/t/t1/pohyby?ucet=hotovost#');
    expect(withDetail).toContain(`id="${gift}" data-cash class="tx-selected"`);
    const foreign = await (
      await app.request(
        `${BASE}/t/t1/pohyby?ucet=hotovost&detail=w1`,
        { headers: { cookie: await cookie('owner') } },
        env,
      )
    ).text();
    expect(foreign).not.toContain('tx-drawer');
    expect(await monthTotals(scope(), MONTH)).toMatchObject({
      expense: czk(125000),
      ...(day(-1).slice(0, 7) === MONTH ? { income: czk(100050) } : {}),
    });

    const filtered = async (query: string) =>
      rowIds(await (await get(`/t/t1/pohyby?${query}`)).text());
    expect(await filtered('ucet=hotovost')).toEqual([spend, gift]);
    expect(await filtered('ucet=t1-a')).toEqual(['w1']);
    expect(await filtered('smer=prijem')).toEqual([gift]);
    expect(await filtered('typ=expense')).toEqual(['w1', spend]);
    expect(await filtered('typ=bez')).toEqual([]);
    expect(await filtered('kategorie=c-jidlo')).toEqual([spend]);
    expect(await filtered('kategorie=bez')).toEqual(['w1']);
    expect(await filtered('osoba=p-jana')).toEqual([spend]);
    expect(await filtered('osoba=bez')).toEqual([gift]);
    expect(await filtered('hledat=d%C3%A1rek')).toEqual([gift]);
    expect(await filtered(`od=${TODAY}`)).toEqual(['w1', spend]);
    expect(await filtered(`id=${gift}`)).toEqual([gift]);
    expect(await filtered('kontrola=confirmed')).toEqual([]);
    const member = await (await get('/t/t1/pohyby', 'member')).text();
    expect(cashRows(member)).toEqual([spend, gift]);
    expect(member).not.toContain('>Upravit</a>');
  });

  it('stránkování smíšeného seznamu je deterministické a nic nevynechá', async () => {
    for (let i = 0; i < 30; i++)
      await insertTx(`b${String(i).padStart(2, '0')}`, -100, { date: TODAY });
    await env.DB.prepare(
      `WITH RECURSIVE s(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n < 29)
       INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, category_id, note)
       SELECT printf('h%02d', n), 't1', ?1, -100, 'CZK', 'c-jidlo', 'x' FROM s`,
    )
      .bind(TODAY)
      .run();
    const one = await (await get('/t/t1/pohyby')).text();
    const two = await (await get('/t/t1/pohyby?strana=2')).text();
    const ids = [...rowIds(one), ...rowIds(two)];
    expect(rowIds(one)).toHaveLength(50);
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(60);
    expect(rowIds(await (await get('/t/t1/pohyby?strana=2')).text())).toEqual(rowIds(two));
    expect(two).toContain('51–60 z 60');
  });

  it('oprava, smazání a jejich vrácení jdou přes auditované sady', async () => {
    await addCash({});
    const id = await lastEntry();
    const edit = await (await get(`${CASH}/${id}`)).text();
    expect(edit).toContain('data-state-key="hotovost:' + id + '"');
    const autosave = /<form[^>]*data-autosave-form>([\s\S]*?)<\/form>/.exec(edit)![1]!;
    expect(autosave).toContain('data-autosave-submit');
    expect(autosave).toMatch(/<span class="save-state" data-save-status[^>]*><\/span>/);
    const saved = await post(`${CASH}/${id}`, {
      datum: day(-1),
      castka: '45,5',
      popis: 'Trh s sebou',
      kategorie: 'c-hotovost',
      osoba: 'p-petr',
      stav: await stav(id),
    });
    expect(flashOf(saved)?.k).toBe('cash_updated');
    expect(saved.headers.get('location')).toBe(`/t/t1/pohyby#${id}`);
    expect(
      await env.DB.prepare(
        'SELECT occurred_at, amount, note, person_id, category_id FROM cash_entries',
      ).first(),
    ).toEqual({
      occurred_at: day(-1),
      amount: -4550,
      note: 'Trh s sebou',
      person_id: 'p-petr',
      category_id: 'c-hotovost',
    });
    const auto = await post(
      `${CASH}/${id}`,
      {
        datum: day(-1),
        castka: '46',
        popis: 'Trh s sebou',
        kategorie: 'c-hotovost',
        osoba: 'p-petr',
        stav: await stav(id),
      },
      'owner',
      json,
    );
    const body = (await auto.json()) as { ok: boolean; fields: { stav: string } };
    expect(body.ok).toBe(true);
    expect(body.fields.stav).toBe(await stav(id));
    const bad = await post(
      `${CASH}/${id}`,
      {
        datum: day(-1),
        castka: '1.500',
        popis: 'x',
        kategorie: 'c-hotovost',
        osoba: 'p-petr',
        stav: await stav(id),
      },
      'owner',
      json,
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: expect.stringMatching(/nejednoznačná/) });
    const setId = flashOf(saved)!.id!;
    expect(flashOf(await post(`${CASH}/sady/${setId}/vratit`, {}))?.k).toBe('cash_failed');
    const autoSet = (await env.DB.prepare(
      "SELECT id FROM change_sets WHERE description = 'Hotovost: oprava záznamu' ORDER BY applied_at DESC, rowid DESC",
    ).first<{ id: string }>())!.id;
    expect(flashOf(await post(`${CASH}/sady/${autoSet}/vratit`, {}))?.k).toBe('cash_reverted');
    expect(flashOf(await post(`${CASH}/sady/${setId}/vratit`, {}))?.k).toBe('cash_reverted');
    expect(
      await env.DB.prepare('SELECT amount, note, person_id FROM cash_entries').first(),
    ).toEqual({ amount: -25000, note: 'Trh', person_id: 'p-jana' });

    expect(flashOf(await post(`${CASH}/${id}/smazat`, { stav: await stav(id) }))?.k).toBe(
      'confirm_required',
    );
    const del = await post(`${CASH}/${id}/smazat`, { potvrzeno: '1', stav: await stav(id) });
    expect(flashOf(del)?.k).toBe('cash_deleted');
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
    expect(rowIds(await (await get('/t/t1/pohyby')).text())).toEqual([]);
    await post(`${CASH}/sady/${flashOf(del)!.id}/vratit`, {});
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(1);

    await applyChanges(scope(), { source: 'ui', userId: 'owner', description: 'Jiná sada' }, [
      { action: 'update', entity: 'persons', id: 'p-jana', values: { name: 'Jana B' } },
    ]);
    const other = await env.DB.prepare(
      "SELECT id FROM change_sets WHERE description = 'Jiná sada'",
    ).first<{ id: string }>();
    expect((await post(`${CASH}/sady/${other!.id}/vratit`, {})).status).toBe(404);
  });

  it('jiný než vlastník dostane 403 a nic se nezapíše', async () => {
    await addCash({});
    const id = await lastEntry();
    const sets = await count('SELECT count(*) AS n FROM change_sets');
    const setId = (await env.DB.prepare('SELECT id FROM change_sets').first<{ id: string }>())!.id;
    const edit = {
      datum: TODAY,
      castka: '1',
      popis: 'x',
      kategorie: 'c-jidlo',
      stav: await stav(id),
    };
    for (const user of ['member', 'guest']) {
      expect((await get(`${CASH}/novy`, user)).status, user).toBe(403);
      expect((await get(`${CASH}/${id}`, user)).status, user).toBe(403);
      expect((await addCash({}, user)).res.status, user).toBe(403);
      expect((await post(`${CASH}/${id}`, edit, user)).status, user).toBe(403);
      expect((await post(`${CASH}/${id}/smazat`, { ...edit, potvrzeno: '1' }, user)).status).toBe(
        403,
      );
      expect((await post(`${CASH}/sady/${setId}/vratit`, {}, user)).status, user).toBe(403);
    }
    expect((await get('/t/t1/pohyby', 'guest')).status).toBe(403);
    const { form } = await addCash({});
    expect(
      (await post(CASH, { ...form, pozadavek: crypto.randomUUID() }, 'owner', {})).status,
    ).toBe(403);
    expect((await post(CASH, form, 'owner', { origin: 'https://evil.example' })).status).toBe(403);
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(2);
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(sets + 1);
  });

  it('rodiny jsou oddělené', async () => {
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, note) VALUES ('cizi', 't2', ?1, -5000, 'CZK', 'p-cizi', 'c-cizi', 'Cizí útrata')",
    )
      .bind(TODAY)
      .run();
    expect((await post('/t/t2/pohyby/hotovost', { pozadavek: crypto.randomUUID() })).status).toBe(
      404,
    );
    expect((await get('/t/t2/pohyby/hotovost/novy')).status).toBe(404);
    expect((await get(`${CASH}/cizi`)).status).toBe(404);
    const foreignState = entryState((await loadEntry(scope('t2'), 'cizi'))!);
    expect(
      (
        await post(`${CASH}/cizi`, {
          datum: TODAY,
          castka: '1',
          popis: 'x',
          kategorie: 'c-jidlo',
          stav: foreignState,
        })
      ).status,
    ).toBe(404);
    expect((await post(`${CASH}/cizi/smazat`, { potvrzeno: '1', stav: foreignState })).status).toBe(
      404,
    );
    const html = await (await get('/t/t1/pohyby?ucet=hotovost')).text();
    expect(html).not.toContain('Cizí útrata');
    expect(toastFrom((await addCash({ kategorie: 'c-cizi' })).res)?.text).toMatch(
      /kategorie v rodině není/,
    );
    expect(toastFrom((await addCash({ osoba: 'p-cizi' })).res)?.text).toMatch(
      /osoba v rodině není/,
    );
    await addCash({ popis: 'Naše útrata' });
    const other = await (await get('/t/t2/pohyby', 'other')).text();
    expect(other).toContain('Cizí útrata');
    expect(other).not.toContain('Naše útrata');
    expect(await count("SELECT count(*) AS n FROM cash_entries WHERE tenant_id = 't2'")).toBe(1);
    expect(
      await env.DB.prepare("SELECT amount FROM cash_entries WHERE id = 'cizi'").first(),
    ).toEqual({ amount: -5000 });
  });

  it('kategorie se směrem, který nesedí, se odmítne a formulář zůstane vyplněný', async () => {
    const expense = await addCash({ kategorie: 'c-prijem', castka: '99,90' });
    expect(toastFrom(expense.res)?.text).toMatch(/není určená pro výdaje/);
    const back = expense.res.headers.get('location')!;
    expect(back).toMatch(/^\/t\/t1\/pohyby\/hotovost\/novy\?/);
    expect(new URL(back, BASE).searchParams.get('castka')).toBe('99,90');
    const income = await addCash({ smer: 'prijem', kategorie: 'c-jidlo' });
    expect(toastFrom(income.res)?.text).toMatch(/není určená pro příjmy/);
    expect(toastFrom((await addCash({ kategorie: '' })).res)?.text).toMatch(/Zvolte kategorii/);
    expect(toastFrom((await addCash({ castka: '0' })).res)?.text).toMatch(/větší než nula/);
    expect(toastFrom((await addCash({ popis: ' ' })).res)?.text).toMatch(/Popis je povinný/);
    expect(toastFrom((await addCash({ datum: day(1) })).res)?.text).toMatch(/ne v budoucnu/);
    expect(toastFrom((await addCash({ mena: 'PLN' })).res)?.text).toMatch(/Neznámá měna/);
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
    const eur = await addCash({ mena: 'EUR', castka: '12,50' });
    expect(flashOf(eur.res)?.k).toBe('cash_saved');
    expect(await env.DB.prepare('SELECT amount, currency FROM cash_entries').first()).toEqual({
      amount: -1250,
      currency: 'EUR',
    });
  });

  it('výběr z bankomatu je běžný bankovní pohyb bez vyúčtování', async () => {
    await insertTx('w1', -100000, { date: TODAY });
    const html = await (await get('/t/t1/pohyby')).text();
    expect(rowIds(html)).toEqual(['w1']);
    expect(cashRows(html)).toEqual([]);
    expect(html).toContain('Výběr z bankomatu');
    expect(html).toContain('data-save-row');
    for (const text of ['nevyúčtováno', 'Vyúčtováno', 'Zbývá', 'propojit', 'Propojit'])
      expect(html, text).not.toContain(text);
    expect(html).toContain(`výdaje ${formatAmount(-100000)}`);
  });
});

describe('oprava zachová historickou osobu a kategorii', () => {
  it('výslovná volba „neuvedena“ osobu záznamu odebere auditovanou sadou, chybějící pole ji nemění', async () => {
    await addCash({});
    const id = await lastEntry();
    const edit = (extra: Record<string, string>, headers?: Record<string, string>) =>
      stav(id).then((current) =>
        post(
          `${CASH}/${id}`,
          {
            datum: TODAY,
            castka: '250',
            popis: 'Trh',
            kategorie: 'c-jidlo',
            stav: current,
            ...extra,
          },
          'owner',
          headers,
        ),
      );
    expect(await (await edit({}, json)).json()).toMatchObject({ ok: true, kind: 'info' });
    expect(
      await env.DB.prepare('SELECT person_id FROM cash_entries WHERE id = ?1').bind(id).first(),
    ).toEqual({ person_id: 'p-jana' });
    const cleared = await edit({ osoba: '' });
    expect(flashOf(cleared)?.k).toBe('cash_updated');
    expect(
      await env.DB.prepare('SELECT person_id FROM cash_entries WHERE id = ?1').bind(id).first(),
    ).toEqual({ person_id: null });
    const audit = await env.DB.prepare(
      "SELECT before, after FROM audit_log WHERE entity = 'cash_entries' AND action = 'update'",
    ).first<{ before: string; after: string }>();
    expect(JSON.parse(audit!.after)).toEqual({ person_id: null });
    expect(JSON.parse(audit!.before)).toMatchObject({ person_id: 'p-jana' });
    await post(`${CASH}/sady/${flashOf(cleared)!.id}/vratit`, {});
    expect(
      await env.DB.prepare('SELECT person_id FROM cash_entries WHERE id = ?1').bind(id).first(),
    ).toEqual({ person_id: 'p-jana' });
    const stale = (await loadEntry(scope(), id))!;
    await env.DB.prepare('UPDATE cash_entries SET note = ?2 WHERE id = ?1').bind(id, 'jinde').run();
    await expect(
      editCash(scope(), 'owner', stale, {
        date: TODAY,
        amount: 25000,
        note: 'Trh',
        categoryId: 'c-jidlo',
        personId: null,
      }),
    ).rejects.toThrow();
    expect(
      await env.DB.prepare('SELECT person_id FROM cash_entries WHERE id = ?1').bind(id).first(),
    ).toEqual({ person_id: 'p-jana' });
  });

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
    const form = async (id: string) =>
      new RegExp(`action="${CASH}/${id}" data-autosave-form>([\\s\\S]*?)</form>`).exec(
        await (await get(`${CASH}/${id}`)).text(),
      )![1]!;
    const h1 = await form('h1');
    const h2 = await form('h2');
    expect(h1).toMatch(/<option value="p-byvala" selected>Bývalá \(neaktivní\)<\/option>/);
    expect(h1).toMatch(/<option value="c-jidlo" selected>Jídlo \(nesedí ke směru\)<\/option>/);
    expect(h2).toContain('<option value="" selected>– neuvedena –</option>');
    expect(h2).not.toContain('value="p-byvala"');
    expect(h2).not.toMatch(/value="c-prijem"/);
    const pohyby = await (await get('/t/t1/pohyby')).text();
    expect(pohyby).toContain('data-direction-mismatch');

    const edit = async (id: string, osoba: string, extra: Record<string, string> = {}) =>
      post(
        `${CASH}/${id}`,
        {
          datum: TODAY,
          castka: '50',
          popis: 'káva s mlékem',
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

    expect((await edit('h2', 'p-byvala')).status).toBe(400);
    await env.DB.prepare("UPDATE categories SET direction = 'expense' WHERE id = 'c-jidlo'").run();
    await env.DB.prepare(
      "UPDATE cash_entries SET category_id = 'c-hotovost' WHERE id = 'h2'",
    ).run();
    await env.DB.prepare("UPDATE categories SET direction = 'income' WHERE id = 'c-jidlo'").run();
    expect(await (await edit('h2', '')).json()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/není určená pro výdaje/),
    });
    expect(
      await env.DB.prepare(
        "SELECT person_id, category_id FROM cash_entries WHERE id = 'h2'",
      ).first(),
    ).toEqual({ person_id: null, category_id: 'c-hotovost' });
  });

  it('starší předání hotovosti (kapesné) se zobrazí jako převod a oprava kategorii nepřidá', async () => {
    await env.DB.prepare(
      "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, recipient_person_id, note) VALUES ('k1', 't1', ?1, -20000, 'CZK', 'p-petr', 'p-anicka', 'Kapesné')",
    )
      .bind(TODAY)
      .run();
    const html = await (await get('/t/t1/pohyby')).text();
    expect(html).toContain('Petr → Anička');
    expect(rowIds(await (await get('/t/t1/pohyby?typ=internal_transfer')).text())).toEqual(['k1']);
    expect(html).toContain(`výdaje ${formatAmount(0)}`);
    const res = await post(
      `${CASH}/k1`,
      { datum: TODAY, castka: '150', popis: 'Kapesné', stav: await stav('k1') },
      'owner',
      json,
    );
    expect(await res.json()).toMatchObject({ ok: true });
    expect(
      await env.DB.prepare(
        "SELECT amount, category_id, recipient_person_id FROM cash_entries WHERE id = 'k1'",
      ).first(),
    ).toEqual({ amount: -15000, category_id: null, recipient_person_id: 'p-anicka' });
  });
});

describe('zastaralý formulář', () => {
  const decode = (v: string) =>
    v.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
  const shownState = async (id: string) => {
    const html = await (await get(`${CASH}/${id}`)).text();
    return decode(
      new RegExp(
        `action="${CASH}/${id}" data-autosave-form><input type="hidden" name="stav" value="([^"]*)"`,
      ).exec(html)![1]!,
    );
  };
  const edit = (stav: string, castka: string, popis: string) =>
    post(
      `${CASH}/k1`,
      { datum: TODAY, castka, popis, kategorie: 'c-jidlo', osoba: 'p-jana', stav },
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
    expect(await (await edit(body.fields.stav, '80', 'káva a dort')).json()).toMatchObject({
      ok: true,
    });
    const stale = await edit(tabB, '50', 'jen poznámka');
    expect(stale.status).toBe(400);
    expect(await stale.json()).toMatchObject({ error: expect.stringMatching(/jiné kartě/) });
    expect(
      await env.DB.prepare("SELECT amount, note FROM cash_entries WHERE id = 'k1'").first(),
    ).toEqual({ amount: -8000, note: 'káva a dort' });
    const del = await post(`${CASH}/k1/smazat`, { potvrzeno: '1', stav: tabB });
    expect(toastFrom(del)?.text).toMatch(/jiné kartě/);
    const missing = await edit('', '80', 'x');
    expect(await missing.json()).toMatchObject({ error: expect.stringMatching(/zastaralý/) });
    expect(await count("SELECT count(*) AS n FROM cash_entries WHERE id = 'k1'")).toBe(1);
  });

  it('formuláře opravy a smazání sdílí klíč stavu, který autosave obnoví', async () => {
    const html = await (await get(`${CASH}/k1`)).text();
    const inputs = [
      ...html.matchAll(
        /<input type="hidden" name="stav" value="([^"]*)" data-state-key="([^"]*)">/g,
      ),
    ].filter((m) => m[2] === 'hotovost:k1');
    expect(inputs).toHaveLength(2);
    expect(new Set(inputs.map((m) => m[1])).size).toBe(1);
    const body = (await (await edit(decode(inputs[0]![1]!), '60', 'káva')).json()) as {
      fields: { stav: string };
    };
    expect(body.fields.stav).toBe(await stav('k1'));
    expect(
      flashOf(await post(`${CASH}/k1/smazat`, { potvrzeno: '1', stav: body.fields.stav }))?.k,
    ).toBe('cash_deleted');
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
    ).toEqual({ amount: -9000, note: 'káva' });
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
  });

  it('uložení hlídá aktuálního vlastníka a aktivní osobu ve stejné dávce', async () => {
    await env.DB.prepare("UPDATE persons SET active = 0 WHERE id = 'p-jana'").run();
    await expect(
      saveCash(scope(), {
        entry: {
          kind: 'expense',
          amount: 100,
          currency: 'CZK',
          personId: 'p-jana',
          purpose: 'x',
          date: TODAY,
        },
        categoryId: 'c-jidlo',
        requestId: crypto.randomUUID(),
        userId: 'owner',
      }),
    ).rejects.toThrow();
    await expect(
      saveCash(scope('t1', 'member'), {
        entry: {
          kind: 'expense',
          amount: 100,
          currency: 'CZK',
          personId: null,
          purpose: 'x',
          date: TODAY,
        },
        categoryId: 'c-jidlo',
        requestId: crypto.randomUUID(),
        userId: 'member',
      }),
    ).rejects.toThrow();
    expect(await count('SELECT count(*) AS n FROM cash_entries')).toBe(1);
  });
});

describe('starší vazba na výběr z bankomatu (RFIN-22) zůstává hlídaná v D1', () => {
  it('trigger hlídá objem a měnu výběru i bez formuláře', async () => {
    await insertTx('w1', -100000);
    const insert = (id: string, amount: number, currency = 'CZK', date = ATM_DAY) =>
      env.DB.prepare(
        "INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, withdrawal_transaction_id) VALUES (?1, 't1', ?4, ?2, ?3, 'p-jana', 'w1')",
      )
        .bind(id, amount, currency, date)
        .run();
    await insert('x1', -70000);
    await expect(insert('x2', -30001)).rejects.toThrow(/capacity/);
    await expect(insert('x3', -100, 'EUR')).rejects.toThrow(/capacity/);
    await expect(insert('x4', 100)).rejects.toThrow(/capacity/);
    await insert('x5', -30000);
    await expect(
      env.DB.prepare("UPDATE cash_entries SET amount = amount - 1 WHERE id = 'x5'").run(),
    ).rejects.toThrow(/capacity/);
  });

  it('trigger hlídá okno dat vazby na výběr', async () => {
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
    expect(await (await get(`${CASH}/a`)).text()).toContain('propojený s výběrem z bankomatu');
    const edit = async (datum: string) =>
      post(
        `${CASH}/a`,
        {
          datum,
          castka: '50',
          popis: 'trh',
          kategorie: 'c-jidlo',
          osoba: 'p-jana',
          stav: await stav('a'),
        },
        'owner',
        json,
      );
    const late = await edit(addDays(booked, LINK_DAYS_AFTER + 1));
    expect(late.status).toBe(400);
    expect(await late.json()).toMatchObject({
      error: expect.stringMatching(/nejpozději 60 dní po něm.*smažte a zapište znovu/),
    });
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
    expect(await (await edit(addDays(booked, LINK_DAYS_AFTER))).json()).toMatchObject({ ok: true });
    expect(
      await env.DB.prepare(
        "SELECT occurred_at, withdrawal_transaction_id AS w FROM cash_entries WHERE id = 'a'",
      ).first(),
    ).toEqual({ occurred_at: addDays(booked, LINK_DAYS_AFTER), w: 'w1' });
  });
});

describe('přehledy: výběr a útrata jen jednou', () => {
  it('součty v Pohybech odečtou propojenou útratu od výběru stejně jako Přehledy', async () => {
    await insertTx('w1', -100000, { date: ATM_DAY });
    await insertTx('w-eur', -10000, { date: ATM_DAY, currency: 'EUR', czk: -250000 });
    await env.DB.prepare(
      `INSERT INTO cash_entries (id, tenant_id, occurred_at, amount, currency, person_id, category_id, withdrawal_transaction_id)
       VALUES ('l1', 't1', ?1, -25000, 'CZK', 'p-jana', 'c-jidlo', 'w1'), ('l2', 't1', ?1, -4000, 'EUR', 'p-jana', 'c-jidlo', 'w-eur')`,
    )
      .bind(ATM_DAY)
      .run();
    expect(await monthTotals(scope(), MONTH)).toMatchObject({ expense: czk(350000) });
    const all = await (await get('/t/t1/pohyby')).text();
    expect(all).toContain(`výdaje ${formatAmount(-350000)}`);
    expect(await (await get('/t/t1/pohyby?ucet=t1-a')).text()).toContain(
      `výdaje ${formatAmount(-100000 + 25000 - 250000 + 100000)}`,
    );
    expect(await (await get('/t/t1/pohyby?ucet=hotovost')).text()).toContain(
      `výdaje ${formatAmount(-25000 - 100000)}`,
    );
  });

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
