import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { flashCookie, flashOf } from './helpers/flash';
import { TenantScope } from '../src/tenancy';
import { quickChange } from '../src/catalog/manage';

let tenant: string, user: string, scope: TenantScope, cookie: string;
const id = (s: string) => tenant + '-' + s;
const sql = (s: string, ...v: unknown[]) =>
  env.DB.prepare(s)
    .bind(...v)
    .run();
const bindings = () => ({ ...env, APP_LIMITER: { limit: async () => ({ success: true }) } });
const get = async (path: string) =>
  app.request(`https://app.test/t/${tenant}/kategorie${path}`, { headers: { cookie } }, bindings());
const post = (path: string, body: Record<string, string>) =>
  app.request(
    `https://app.test/t/${tenant}/kategorie${path}`,
    {
      method: 'POST',
      headers: {
        cookie,
        origin: 'https://app.test',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(body),
    },
    bindings(),
  );
const category = (key: string) =>
  scope
    .prepare('SELECT name,parent_id,archived FROM categories WHERE tenant_id=?1 AND id=?2', id(key))
    .first<{ name: string; parent_id: string | null; archived: number }>();
const txCategory = (key: string) =>
  scope
    .prepare('SELECT category_id FROM transactions WHERE tenant_id=?1 AND id=?2', id(key))
    .first<string | null>('category_id');

async function tx(key: string, cat: string) {
  await sql(
    "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,type,category_id,classified_by) VALUES(?1,?2,?3,?1,date('now','-1 month'),-12345,'CZK','expense',?4,'user')",
    id(key),
    tenant,
    id('account'),
    cat,
  );
}

beforeEach(async () => {
  tenant = crypto.randomUUID();
  user = crypto.randomUUID();
  await sql('INSERT INTO users(id,email) VALUES(?1,?2)', user, user + '@example.com');
  await sql("INSERT INTO tenants(id,name) VALUES(?1,'Syntetická rodina')", tenant);
  await sql("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?1,?2,'owner')", tenant, user);
  scope = new TenantScope(env.DB, {
    tenantId: tenant,
    tenantName: 'Test',
    role: 'owner',
    modules: null,
  });
  await sql(
    "INSERT INTO accounts(id,tenant_id,name,number,bank_code) VALUES(?1,?2,'Syntetický účet','000000-1111111111','0000')",
    id('account'),
    tenant,
  );
  await sql(
    `INSERT INTO categories(id,tenant_id,name,kind,parent_id,sort) VALUES
      (?1,?6,'Jídlo','expense',NULL,1),
      (?2,?6,'Restaurace','expense',?1,2),
      (?3,?6,'Kavárny','expense',?2,3),
      (?4,?6,'Potraviny','expense',?1,4),
      (?5,?6,'Mzda <b>','income',NULL,5)`,
    id('food'),
    id('rest'),
    id('cafe'),
    id('groc'),
    id('salary'),
    tenant,
  );
  await tx('t1', id('rest'));
  await tx('t2', id('rest'));
  await tx('t3', id('cafe'));
  const token = crypto.randomUUID();
  await sql(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
    await sha256Hex(token),
    user,
  );
  cookie = '__Host-session=' + token;
});

describe('category tree management', () => {
  it('renders the tree by kind with counts, sums and escaped names', async () => {
    const html = await (await get('')).text();
    expect(html).toContain('Restaurace');
    expect(html).toContain('Kavárny');
    expect(html).toContain('celkem 3<');
    expect(html).toContain('−370 Kč');
    expect(html).not.toContain('Mzda');
    const income = await (await get('?druh=income')).text();
    expect(income).toContain('Mzda &#60;b&#62;');
    expect(income).not.toContain('Mzda <b>');
    const search = await (await get('?hledat=kav')).text();
    expect(search).toContain('Kavárny');
    expect(search).not.toContain('Potraviny');
  });

  it('renames in place without touching transactions and undoes the rename', async () => {
    expect(await (await get(`?prejmenovat=${id('rest')}`)).text()).toContain('name="nazev"');
    const res = await post('/upravit', {
      akce: 'rename',
      id: id('rest'),
      nazev: '  Jídlo  venku ',
    });
    expect(res.status).toBe(303);
    expect((await category('rest'))?.name).toBe('Jídlo venku');
    expect(await txCategory('t1')).toBe(id('rest'));
    const location = String(res.headers.get('location'));
    expect(location).not.toContain('hotovo');
    const shown = await app.request(
      'https://app.test' + location,
      { headers: { cookie: `${cookie}; ${flashCookie(res)}` } },
      bindings(),
    );
    const page = await shown.text();
    expect(page).toContain('Přejmenování kategorie');
    expect(page).toContain('class="toast toast-success"');
    const changeSet = flashOf(res)!.id!;
    expect(page).toContain(`/vratit/${changeSet}`);
    // Hláška se po zobrazení maže, při dalším načtení už není.
    expect(shown.headers.getSetCookie().join()).toMatch(/__Host-rf_flash=;.*Max-Age=0/i);
    expect((await post(`/vratit/${changeSet}`, { druh: 'expense' })).status).toBe(303);
    expect((await category('rest'))?.name).toBe('Restaurace');
  });

  it('deletes a used category into a target, moves rules and lifts its children one level', async () => {
    await sql(
      'INSERT INTO rules(id,tenant_id,name,priority,conditions,actions) VALUES(?1,?2,\'Syntetické\',1,\'{"keyword":"bistro"}\',?3)',
      id('rule'),
      tenant,
      JSON.stringify({ categoryId: id('rest') }),
    );
    const dialog = await (await get(`/smazat/${id('rest')}`)).text();
    expect(dialog).toContain('2 pohyby');
    expect(dialog).toContain('1 pravidlo');
    expect(dialog).toContain('Kavárny');
    expect(dialog).not.toContain(`value="${id('salary')}"`);
    const res = await post('/upravit', {
      akce: 'delete',
      id: id('rest'),
      kam: 'target',
      cil: id('groc'),
    });
    expect(res.status).toBe(303);
    expect(await txCategory('t1')).toBe(id('groc'));
    expect(await txCategory('t3')).toBe(id('cafe'));
    expect((await category('rest'))?.archived).toBe(1);
    expect((await category('cafe'))?.parent_id).toBe(id('food'));
    expect(
      await scope
        .prepare(
          "SELECT json_extract(actions,'$.categoryId') AS c FROM rules WHERE tenant_id=?1 AND id=?2",
          id('rule'),
        )
        .first('c'),
    ).toBe(id('groc'));
    const tree = await (await get('')).text();
    expect(tree).not.toContain('Restaurace');
    expect(tree).not.toContain('Smazané kategorie se starými pohyby');
  });

  it('deletes an empty category without asking and can leave transactions uncategorised', async () => {
    expect(await (await get(`/smazat/${id('groc')}`)).text()).toContain('nemá žádné pohyby');
    await post('/upravit', { akce: 'delete', id: id('groc'), kam: 'none' });
    expect((await category('groc'))?.archived).toBe(1);
    expect(await (await get('')).text()).not.toContain('Smazané kategorie');
    await post('/upravit', { akce: 'delete', id: id('cafe'), kam: 'none' });
    expect(await txCategory('t3')).toBeNull();
  });

  it('creates and moves categories but refuses moving under its own descendant or other kind', async () => {
    const res = await post('/upravit', {
      akce: 'create',
      nazev: 'Rychlé občerstvení',
      druh: 'expense',
      rodic: id('rest'),
    });
    expect(res.status).toBe(303);
    const created = await scope
      .prepare("SELECT parent_id FROM categories WHERE tenant_id=?1 AND name='Rychlé občerstvení'")
      .first('parent_id');
    expect(created).toBe(id('rest'));
    await post('/upravit', { akce: 'move', id: id('cafe'), rodic: '' });
    expect((await category('cafe'))?.parent_id).toBeNull();
    const cycle = await post('/upravit', { akce: 'move', id: id('food'), rodic: id('rest') });
    expect(await cycle.text()).toContain('vlastní podkategorii');
    await expect(
      quickChange(scope, user, { action: 'move', id: id('food'), parentId: id('salary') }),
    ).rejects.toThrow('stejného druhu');
    expect((await category('food'))?.parent_id).toBeNull();
  });

  it('refuses a sibling name clash without leaving a pending proposal', async () => {
    await expect(
      quickChange(scope, user, { action: 'rename', id: id('groc'), name: 'restaurace' }),
    ).rejects.toThrow();
    expect(
      await scope
        .prepare("SELECT count(*) AS n FROM change_sets WHERE tenant_id=?1 AND status='proposed'")
        .first('n'),
    ).toBe(0);
    expect((await category('groc'))?.name).toBe('Potraviny');
  });
});
