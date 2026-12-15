import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { mappingState } from '../src/budget/domain';
import { loadMapping } from '../src/budget/read';
import { sha256Hex } from '../src/crypto';
import { money } from '../src/recurrence/routes';
import { TenantScope } from '../src/tenancy';
import { flashOf } from './helpers/flash';

const BASE = 'https://finance.example';
const YEAR = '?od=2025-01&do=2025-12';

const scope = (tenantId = 't1') =>
  new TenantScope(env.DB, { tenantId, tenantName: tenantId, role: 'owner', modules: null });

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
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>())!.n;
const text = (html: string) =>
  html.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));

async function tx(
  id: string,
  date: string,
  amount: number,
  opts: {
    tenant?: string;
    account?: string;
    category?: string | null;
    type?: string | null;
    recurrence?: string | null;
    source?: string | null;
    currency?: string;
    czk?: number | null;
  } = {},
) {
  const tenant = opts.tenant ?? 't1';
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk,
      category_id, type, recurrence, recurrence_source, counterparty_name)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
  )
    .bind(
      id,
      tenant,
      opts.account ?? `${tenant}-a`,
      date,
      amount,
      opts.currency ?? 'CZK',
      opts.czk ?? null,
      opts.category ?? null,
      opts.type === undefined ? 'expense' : opts.type,
      opts.recurrence ?? null,
      opts.source ?? null,
      `Protistrana ${id}`,
    )
    .run();
}

beforeEach(async () => {
  for (const t of [
    'budget_form_requests',
    'rental_property_mappings',
    'rental_properties',
    'subscription_payments',
    'subscription_prices',
    'subscriptions',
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
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('guest', 'g@example.com'), ('guestdoc', 'd@example.com'), ('other', 'x@example.com')`,
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["transactions"]'),
        ('t1', 'guestdoc', 'guest', '["documents"]'), ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Alois'), ('p2', 't2', 'Zbyněk')",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, owner_person_id) VALUES
        ('t1-a', 't1', 'Běžný', '0000', '000000-1111111111', 'p1'),
        ('t1-b', 't1', 'Spořicí', '0000', '000000-1111111112', 'p1'),
        ('t2-a', 't2', 'Cizí', '0000', '000000-2222222222', 'p2')`,
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind, direction) VALUES
        ('c-sluzby', 't1', 'Služby', 'expense', 'expense'), ('c-energie', 't1', 'Energie', 'expense', 'both'),
        ('c-najem', 't1', 'Nájemné', 'income', 'income'), ('c-uver', 't1', 'Hypotéka', 'expense', 'expense'),
        ('c-ruzne', 't1', 'Různé', 'expense', 'expense'), ('c-cizi', 't2', 'Cizí', 'expense', 'expense')`,
    ),
    env.DB.prepare(
      `INSERT INTO subscriptions (tenant_id, id, name, frequency, valid_from, account_id, payer_person_id) VALUES
        ('t1', 's-mesic', 'Streamovací služba', 'monthly', '2025-01-15', 't1-a', 'p1'),
        ('t1', 's-rok', 'Pojištění domácnosti', 'yearly', '2025-03-01', 't1-a', 'p1'),
        ('t1', 's-konec', 'Ukončený časopis', 'quarterly', '2025-01-05', 't1-a', 'p1')`,
    ),
    env.DB.prepare(
      `INSERT INTO subscription_prices (tenant_id, id, subscription_id, valid_from, amount, currency) VALUES
        ('t1', 'pr1', 's-mesic', '2025-01-01', 19900, 'CZK'), ('t1', 'pr2', 's-mesic', '2025-07-01', 24900, 'CZK'),
        ('t1', 'pr3', 's-rok', '2025-01-01', 360000, 'CZK'), ('t1', 'pr4', 's-konec', '2025-01-01', 30000, 'CZK')`,
    ),
    env.DB.prepare(
      "UPDATE subscriptions SET status = 'ended', valid_to = '2025-06-30' WHERE tenant_id = 't1' AND id = 's-konec'",
    ),
  ]);
  await tx('tx-sub', '2025-01-15', -19900, {
    category: 'c-sluzby',
    recurrence: 'irregular',
    source: 'explicit',
  });
  await env.DB.prepare(
    `INSERT INTO subscription_payments (tenant_id, id, subscription_id, period, transaction_tenant_id, transaction_id,
      account_id, booked_at, amount, currency) VALUES ('t1', 'pay1', 's-mesic', '2025-01-15', 't1', 'tx-sub', 't1-a', '2025-01-15', -19900, 'CZK')`,
  ).run();
  await tx('tx-mesic', '2025-02-10', -150000, {
    category: 'c-energie',
    recurrence: 'monthly',
    source: 'explicit',
  });
  await tx('tx-detekce', '2025-02-11', -7700, {
    category: 'c-energie',
    recurrence: 'monthly',
    source: 'detected',
  });
  await tx('tx-vratka', '2025-03-11', 2000, {
    category: 'c-energie',
    recurrence: 'monthly',
    source: 'explicit',
  });
  await tx('tx-ctvrt', '2025-04-01', -45000, {
    category: 'c-sluzby',
    recurrence: 'quarterly',
    source: 'explicit',
  });
  await tx('tx-eur', '2025-05-01', -10000, {
    category: 'c-sluzby',
    recurrence: 'yearly',
    source: 'explicit',
    currency: 'EUR',
  });
  await tx('tx-nahodile', '2025-06-01', -3300, {
    category: 'c-ruzne',
    recurrence: 'irregular',
    source: 'explicit',
  });
  await tx('tx-nezname', '2025-06-02', -4400, { category: 'c-ruzne' });
  await tx('tx-mimo', '2025-06-03', -500000, { category: 'c-ruzne', type: 'extraordinary' });
  await tx('tx-najem', '2025-02-05', 1500000, { category: 'c-najem', type: 'income' });
  await tx('tx-prevod', '2025-03-05', 1500000, { category: 'c-najem', type: 'internal_transfer' });
  await tx('tx-uver', '2025-02-20', -1200000, { category: 'c-uver' });
  await tx('tx-cizi', '2025-02-10', -777700, {
    tenant: 't2',
    category: 'c-cizi',
    recurrence: 'monthly',
    source: 'explicit',
  });
});

describe('rozpočet pravidelných plateb', () => {
  it('seskupí platby po frekvenci s očekáváním z evidence a skutečnými pohyby zvlášť', async () => {
    const res = await get(`/t/t1/rozpocet${YEAR}`);
    expect(res.status).toBe(200);
    const html = text(await res.text());
    const section = (id: string) =>
      html.slice(html.indexOf(`id="sekce-${id}"`)).split('<section')[0]!;
    const monthly = section('monthly');
    // Očekávání: šest měsíců po 199 Kč a šest po 249 Kč, žádný dvanáctinásobek aktuální ceny.
    expect(monthly).toContain(money(6 * 19900 + 6 * 24900, 'CZK'));
    expect(monthly).not.toContain(money(12 * 24900, 'CZK'));
    // Skutečně zaplaceno: úhrada předplatného + výslovná měsíční + odhad detekce − vratka.
    expect(monthly).toContain(money(19900 + 150000 + 7700 - 2000, 'CZK'));
    expect(monthly).toContain(`z toho odhad detekce ${money(7700, 'CZK')}`);
    expect(monthly).toContain('spárovaná úhrada předplatného');
    expect(monthly).toContain('odhad detekce (nepotvrzeno)');
    const quarterly = section('quarterly');
    // Ukončené čtvrtletní předplatné očekává jen dvě splatnosti do konce platnosti.
    expect(quarterly).toContain('Ukončený časopis');
    expect(quarterly).toContain(money(2 * 30000, 'CZK'));
    expect(quarterly).toContain(money(45000, 'CZK'));
    const yearly = section('yearly');
    expect(yearly).toContain(money(360000, 'CZK'));
    expect(yearly).toContain(money(10000, 'EUR'));
    expect(yearly).toContain('známý mezisoučet');
    expect(html).toContain('Chybí přepočet cizí měny do Kč u 1 pohybů');
    expect(section('nahodile')).toContain(money(3300, 'CZK'));
    expect(section('neurceno')).toContain(money(4400, 'CZK'));
    expect(section('mimoradne')).toContain(money(500000, 'CZK'));
    expect(section('monthly')).not.toContain(money(500000, 'CZK'));
    // Pohyb spárovaný s předplatným jde do frekvence předplatného i přes jinou pravidelnost pohybu.
    expect(section('nahodile')).not.toContain(money(19900, 'CZK'));
    expect(html).toContain('se pravidelnost pohybu liší od frekvence předplatného');
    // Data jiné rodiny se nikdy nečtou.
    expect(html).not.toContain(money(777700, 'CZK'));
  });

  it('neúplný rok a omezení účtem respektují filtr', async () => {
    const html = text(await (await get('/t/t1/rozpocet?od=2025-01&do=2025-12&ucet=t1-b')).text());
    expect(html).not.toContain(money(150000, 'CZK'));
    expect(html).not.toContain('Streamovací služba');
    const bad = await get('/t/t1/rozpocet?od=2025-12&do=2025-01');
    expect(bad.status).toBe(400);
  });

  it('host s modulem pohybů čte bez předplatných, host bez něj nic', async () => {
    const guest = await get(`/t/t1/rozpocet${YEAR}`, 'guest');
    expect(guest.status).toBe(200);
    const html = text(await guest.text());
    expect(html).not.toContain('Streamovací služba');
    expect(html).toContain(
      'Evidenci pravidelných plateb (předplatná) s očekávanými částkami nevidíte',
    );
    expect(html).not.toContain('Přidat pronajímanou nemovitost');
    expect((await get(`/t/t1/rozpocet${YEAR}`, 'guestdoc')).status).toBe(403);
    expect((await get(`/t/t1/rozpocet${YEAR}`, 'other')).status).toBe(404);
  });
});

describe('pronajímaná nemovitost', () => {
  async function createProperty(): Promise<string> {
    const res = await post('/t/t1/rozpocet/nemovitosti', {
      nazev: 'Pronajímaná nemovitost',
      pozadavek: crypto.randomUUID(),
    });
    expect(res.status).toBe(303);
    return (await env.DB.prepare("SELECT id FROM rental_properties WHERE tenant_id = 't1'").first<{
      id: string;
    }>())!.id;
  }
  async function addMapping(property: string, form: Record<string, string>) {
    return post(`/t/t1/rozpocet/nemovitosti/${property}/mapovani`, {
      pozadavek: crypto.randomUUID(),
      od: '2025-01-01',
      do: '',
      ucet: '',
      podil: '',
      doklad: '',
      ...form,
    });
  }
  const mappingId = async (role: string) =>
    (await env.DB.prepare(
      "SELECT id FROM rental_property_mappings WHERE tenant_id = 't1' AND role = ?1",
    )
      .bind(role)
      .first<{ id: string }>())!.id;

  it('nastavuje jen vlastník, opakované odeslání nevytvoří druhý záznam', async () => {
    const form = { nazev: 'Pronajímaná nemovitost', pozadavek: crypto.randomUUID() };
    expect((await post('/t/t1/rozpocet/nemovitosti', form, 'member')).status).toBe(403);
    expect((await post('/t/t1/rozpocet/nemovitosti', form, 'owner', {})).status).toBe(403);
    const first = await post('/t/t1/rozpocet/nemovitosti', form);
    expect(flashOf(first)?.k).toBe('budget_saved');
    const again = await post('/t/t1/rozpocet/nemovitosti', form);
    expect(flashOf(again)?.k).toBe('budget_duplicate');
    expect(await count("SELECT count(*) AS n FROM rental_properties WHERE tenant_id = 't1'")).toBe(
      1,
    );
    const undo = await post(`/t/t1/rozpocet/sady/${flashOf(first)!.id}/vratit`, {});
    expect(flashOf(undo)?.k).toBe('budget_reverted');
    expect(await count("SELECT count(*) AS n FROM rental_properties WHERE tenant_id = 't1'")).toBe(
      0,
    );
    // Ani po vrácení sady starý formulář nic nevytvoří.
    expect(flashOf(await post('/t/t1/rozpocet/nemovitosti', form))?.k).toBe('budget_duplicate');
    expect(await count("SELECT count(*) AS n FROM rental_properties WHERE tenant_id = 't1'")).toBe(
      0,
    );
    expect(
      await count(
        "SELECT count(*) AS n FROM audit_log WHERE tenant_id = 't1' AND entity = 'rental_properties'",
      ),
    ).toBe(2);
  });

  it('bez ověřeného podílu ukáže „nenastaveno“, po nastavení spočítá provozní výsledek a tok po splátce', async () => {
    const property = await createProperty();
    expect(flashOf(await addMapping(property, { role: 'rent', kategorie: 'c-najem' }))?.k).toBe(
      'budget_saved',
    );
    const detail = async () =>
      text(await (await get(`/t/t1/rozpocet/nemovitosti/${property}${YEAR}`)).text());
    let html = await detail();
    expect(html).toContain('nenastaveno');
    expect(html).toContain('Podíl nenastaven – vlastník musí zadat ověřený podíl');
    expect(html).toContain('Převod mezi vlastními účty nebo rodinami');
    expect(html).toContain('Úvěrová platba není namapovaná');

    const rentId = await mappingId('rent');
    const shown = mappingState((await loadMapping(scope(), rentId))!);
    const edit = (form: Record<string, string>, stav = shown) =>
      post(`/t/t1/rozpocet/mapovani/${rentId}`, {
        stav,
        role: 'rent',
        kategorie: 'c-najem',
        od: '2025-01-01',
        do: '',
        ucet: '',
        podil: '',
        doklad: '',
        ...form,
      });
    const unverified = await edit({ podil: '1/1' });
    expect(flashOf(unverified)?.k).toBe('budget_failed');
    expect(flashOf(unverified)?.s).toContain('ověřený');
    const saved = await edit({ podil: '1/1', doklad: 'nájemní smlouva' });
    expect(flashOf(saved)?.k).toBe('budget_saved');
    // Druhá karta s původním stavem nic nepřepíše.
    const stale = await edit({ podil: '1/2', doklad: 'jiný doklad' });
    expect(flashOf(stale)?.k).toBe('budget_failed');
    expect((await loadMapping(scope(), rentId))!.share_denominator).toBe(1);

    expect(
      flashOf(
        await addMapping(property, {
          role: 'loan_payment',
          kategorie: 'c-uver',
          podil: '1/3',
          doklad: 'rozpis úvěru',
        }),
      )?.k,
    ).toBe('budget_saved');
    html = await detail();
    expect(html).toContain(money(1500000, 'CZK'));
    expect(html).toContain(money(-400000, 'CZK'));
    expect(html).toContain(money(1500000 - 400000, 'CZK'));
    expect(html).toContain('Rozdělení na jistinu a úrok není k dispozici u 1 splátek');
    // CZK pohyby bez uloženého amount_czk mají známou částku v Kč, nikoli chybějící přepočet.
    expect(html).not.toContain('chybí přepočet');
    expect(html).not.toContain('Chybí přepočet do Kč');
    expect(html).toContain('není to účetní ani daňový zisk');
    // Zbytek splátky zůstává domácnosti, součet = původní částka.
    expect(html).toContain(money(-800000, 'CZK'));
    expect(html).toContain('/t/t1/pohyby?id=tx-uver');
    const overview = text(await (await get(`/t/t1/rozpocet${YEAR}`)).text());
    expect(overview).toContain('Pronajímaná nemovitost');
    expect(overview).toContain(money(1100000, 'CZK'));

    // Vrácení úpravy podílu vrátí roli do stavu „nenastaveno“.
    const undo = await post(`/t/t1/rozpocet/sady/${flashOf(saved)!.id}/vratit`, {});
    expect(flashOf(undo)?.k).toBe('budget_reverted');
    expect((await loadMapping(scope(), rentId))!.share_numerator).toBeNull();
    expect(
      await count(
        "SELECT count(*) AS n FROM audit_log WHERE tenant_id = 't1' AND entity = 'rental_property_mappings'",
      ),
    ).toBe(4);
  });

  it('odebrání mapování vyžaduje potvrzení a aktuální stav', async () => {
    const property = await createProperty();
    await addMapping(property, {
      role: 'energy',
      kategorie: 'c-energie',
      podil: '50 %',
      doklad: 'vyúčtování',
    });
    const id = await mappingId('energy');
    const stav = mappingState((await loadMapping(scope(), id))!);
    expect(flashOf(await post(`/t/t1/rozpocet/mapovani/${id}/smazat`, { stav }))?.k).toBe(
      'confirm_required',
    );
    expect(
      flashOf(await post(`/t/t1/rozpocet/mapovani/${id}/smazat`, { stav, potvrzeno: '1' }))?.k,
    ).toBe('budget_deleted');
    expect(await loadMapping(scope(), id)).toBeNull();
  });

  it('odděluje rodiny', async () => {
    const property = await createProperty();
    await env.DB.prepare(
      "INSERT INTO rental_properties (tenant_id, id, name) VALUES ('t2', 'cizi-nem', 'Cizí nemovitost')",
    ).run();
    expect((await get(`/t/t1/rozpocet/nemovitosti/cizi-nem${YEAR}`)).status).toBe(404);
    expect((await get(`/t/t2/rozpocet/nemovitosti/${property}${YEAR}`, 'other')).status).toBe(404);
    expect(text(await (await get(`/t/t1/rozpocet${YEAR}`)).text())).not.toContain(
      'Cizí nemovitost',
    );
    const foreign = await addMapping(property, {
      role: 'repairs',
      kategorie: 'c-cizi',
      podil: '1/1',
      doklad: 'x',
    });
    expect(flashOf(foreign)?.k).toBe('budget_failed');
    expect(await count('SELECT count(*) AS n FROM rental_property_mappings')).toBe(0);
    const intoForeign = await post('/t/t1/rozpocet/nemovitosti/cizi-nem/mapovani', {
      pozadavek: crypto.randomUUID(),
      role: 'repairs',
      kategorie: 'c-ruzne',
      od: '2025-01-01',
    });
    expect(flashOf(intoForeign)?.k).toBe('budget_failed');
    expect(await count('SELECT count(*) AS n FROM rental_property_mappings')).toBe(0);
  });
});
