import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { flashCookie, flashOf } from './helpers/flash';
import { TenantScope } from '../src/tenancy';
import { applyOrReject, quickChange, updateCategory } from '../src/catalog/manage';
import { proposeCatalog } from '../src/catalog/domain';
import { applyProposed, rejectProposed } from '../src/changes';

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

  it('renames as one direct audited change of one categories row', async () => {
    const res = await post('/upravit', { akce: 'rename', id: id('groc'), nazev: 'Nákup jídla' });
    expect(res.status).toBe(303);
    const sets = await scope
      .prepare('SELECT id,status,source,operations,review FROM change_sets WHERE tenant_id=?1')
      .all<{
        id: string;
        status: string;
        source: string;
        operations: string;
        review: string | null;
      }>();
    expect(sets.results).toHaveLength(1);
    const set = sets.results[0]!;
    expect(set).toMatchObject({ status: 'applied', source: 'ui', review: null });
    expect(JSON.parse(set.operations)).toEqual([
      { action: 'update', entity: 'categories', id: id('groc'), values: { name: 'Nákup jídla' } },
    ]);
    expect(flashOf(res)?.id).toBe(set.id);
    const audit = await scope
      .prepare(
        'SELECT entity,entity_id,action,before,after,source,user_id FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2',
        set.id,
      )
      .all<Record<string, string>>();
    expect(audit.results).toEqual([
      {
        entity: 'categories',
        entity_id: id('groc'),
        action: 'update',
        before: JSON.stringify({ name: 'Potraviny' }),
        after: JSON.stringify({ name: 'Nákup jídla' }),
        source: 'ui',
        user_id: user,
      },
    ]);
    // Uložení beze změny nevytvoří žádnou sadu.
    expect(
      (await quickChange(scope, user, { action: 'rename', id: id('groc'), name: ' Nákup  jídla' }))
        .changeSetId,
    ).toBeNull();
  });

  it('pins inferred transfer roles before renaming a transfer category, and undo unpins them', async () => {
    await sql(
      `INSERT INTO categories(id,tenant_id,name,kind,sort) VALUES
        (?1,?3,'Interní převod','transfer',10),
        (?2,?3,'Převod na nesledovaný účet','transfer',11)`,
      id('tr'),
      id('untr'),
      tenant,
    );
    const roles = () =>
      scope
        .prepare('SELECT id,category_id FROM category_roles WHERE tenant_id=?1 ORDER BY id')
        .all<{ id: string; category_id: string }>()
        .then((r) => r.results);
    const res = await post('/upravit', { akce: 'rename', id: id('untr'), nazev: 'Mimo rodinu' });
    expect(res.status).toBe(303);
    expect(await roles()).toEqual([
      { id: 'tracked', category_id: id('tr') },
      { id: 'untracked', category_id: id('untr') },
    ]);
    // Další přejmenování už role jen ponechá.
    await post('/upravit', { akce: 'rename', id: id('tr'), nazev: 'Mezi účty' });
    expect(await roles()).toHaveLength(2);
    const first = flashOf(res)!.id;
    await post('/upravit', { akce: 'rename', id: id('tr'), nazev: 'Interní převod' });
    const undo = await post(`/vratit/${first}`, { druh: 'transfer' });
    expect(undo.status).toBe(303);
    expect((await category('untr'))?.name).toBe('Převod na nesledovaný účet');
    expect(await roles()).toEqual([]);
  });

  it('refuses undoing a rename when dropping the pinned roles would change transfer pairing', async () => {
    await sql(
      `INSERT INTO categories(id,tenant_id,name,kind,sort) VALUES
        (?1,?3,'Interní převod','transfer',10),
        (?2,?3,'Převod na nesledovaný účet','transfer',11)`,
      id('tr'),
      id('untr'),
      tenant,
    );
    const first = flashOf(
      await post('/upravit', { akce: 'rename', id: id('tr'), nazev: 'Mezi účty' }),
    )!.id;
    await post('/upravit', { akce: 'rename', id: id('untr'), nazev: 'Mimo rodinu' });
    const undo = await post(`/vratit/${first}`, { druh: 'transfer' });
    expect(undo.status).toBe(409);
    expect(await undo.text()).toContain('zařazování převodů');
    expect((await category('tr'))?.name).toBe('Mezi účty');
    expect(
      await scope
        .prepare('SELECT count(*) AS n FROM category_roles WHERE tenant_id=?1')
        .first<number>('n'),
    ).toBe(2);
  });

  it('rejects duplicate names case-insensitively after NFKC normalization', async () => {
    const clash = await post('/upravit', {
      akce: 'rename',
      id: id('groc'),
      nazev: 'ＲＥＳＴＡＵＲＡＣＥ',
    });
    expect(clash.status).toBe(409);
    expect(await clash.text()).toContain('už je kategorie „Restaurace“');
    await expect(
      quickChange(scope, user, { action: 'rename', id: id('food'), name: 'mzda <B>' }),
    ).rejects.toThrow('už je kategorie „Mzda <b>“');
    await expect(
      quickChange(scope, user, { action: 'rename', id: id('groc'), name: '   ' }),
    ).rejects.toThrow('nesmí být prázdný');
    await expect(
      quickChange(scope, user, { action: 'move', id: id('cafe'), parentId: id('food') }),
    ).resolves.toMatchObject({ changeSetId: expect.any(String) });
    await sql(
      `INSERT INTO categories(id,tenant_id,name,kind,parent_id,sort,archived) VALUES
        (?1,?3,'KAVÁRNY','expense',?4,6,0),(?2,?3,'Archiv','expense',?5,7,1)`,
      id('cafe2'),
      id('old'),
      tenant,
      id('rest'),
      id('food'),
    );
    await expect(
      quickChange(scope, user, { action: 'move', id: id('cafe2'), parentId: id('food') }),
    ).rejects.toThrow('už je kategorie „Kavárny“');
    await expect(
      quickChange(scope, user, { action: 'rename', id: id('groc'), name: 'Archiv' }),
    ).rejects.toThrow('smazaná kategorie se stejným názvem');
    await expect(
      quickChange(scope, user, { action: 'rename', id: id('old'), name: 'Kafe' }),
    ).rejects.toThrow('už byla smazána');
    expect(
      await scope
        .prepare("SELECT count(*) AS n FROM change_sets WHERE tenant_id=?1 AND status<>'applied'")
        .first('n'),
    ).toBe(0);
  });

  it('validates moves: kind, cycles and maximum depth', async () => {
    await sql(
      `INSERT INTO categories(id,tenant_id,name,kind,parent_id,sort) VALUES
        (?1,?5,'Úroveň 4','expense',?6,6),(?2,?5,'Úroveň 5','expense',?1,7),
        (?3,?5,'Samostatná','expense',NULL,8),(?4,?5,'Pod samostatnou','expense',?3,9)`,
      id('l4'),
      id('l5'),
      id('solo'),
      id('solo2'),
      tenant,
      id('cafe'),
    );
    await expect(
      quickChange(scope, user, { action: 'move', id: id('solo2'), parentId: id('l5') }),
    ).rejects.toThrow('víc než 5 úrovní');
    await expect(
      quickChange(scope, user, { action: 'move', id: id('solo'), parentId: id('l4') }),
    ).rejects.toThrow('víc než 5 úrovní');
    await expect(
      quickChange(scope, user, { action: 'move', id: id('rest'), parentId: id('l4') }),
    ).rejects.toThrow('vlastní podkategorii');
    await expect(
      quickChange(scope, user, { action: 'move', id: id('groc'), parentId: id('salary') }),
    ).rejects.toThrow('stejného druhu');
    const ok = await quickChange(scope, user, {
      action: 'move',
      id: id('solo2'),
      parentId: id('l4'),
    });
    expect(ok.changeSetId).toEqual(expect.any(String));
    expect((await category('solo2'))?.parent_id).toBe(id('l4'));
  });

  it('undoes a direct move through revertChangeSet and refuses a stale undo', async () => {
    const moved = await post('/upravit', { akce: 'move', id: id('cafe'), rodic: id('groc') });
    const setId = flashOf(moved)!.id!;
    expect((await category('cafe'))?.parent_id).toBe(id('groc'));
    const undo = await post(`/vratit/${setId}`, { druh: 'expense' });
    expect(undo.status).toBe(303);
    expect((await category('cafe'))?.parent_id).toBe(id('rest'));
    const statuses = await scope
      .prepare('SELECT status,source FROM change_sets WHERE tenant_id=?1 ORDER BY created_at,id')
      .all<{ status: string; source: string }>();
    expect(statuses.results.map((r) => `${r.source}:${r.status}`).sort()).toEqual([
      'system:applied',
      'ui:reverted',
    ]);
    const shown = await app.request(
      'https://app.test' + String(undo.headers.get('location')),
      { headers: { cookie: `${cookie}; ${flashCookie(undo)}` } },
      bindings(),
    );
    const page = await shown.text();
    expect(page).toContain('Změna vrácena.');
    expect(page).not.toContain('/vratit/');
    expect((await post(`/vratit/${setId}`, { druh: 'expense' })).status).toBe(409);

    const renamed = flashOf(
      await post('/upravit', { akce: 'rename', id: id('groc'), nazev: 'Drogerie' }),
    )!.id!;
    await quickChange(scope, user, { action: 'rename', id: id('groc'), name: 'Drogerie a jídlo' });
    const stale = await post(`/vratit/${renamed}`, { druh: 'expense' });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('nejde vrátit');
    expect((await category('groc'))?.name).toBe('Drogerie a jídlo');
  });

  it('a direct rename bumps the catalog revision so an older pending proposal cannot apply', async () => {
    const rows = await scope
      .prepare('SELECT id,name,kind,sort,parent_id FROM categories WHERE tenant_id=?1')
      .all<{ id: string; name: string; kind: string; sort: number; parent_id: string | null }>();
    const proposal = await proposeCatalog(
      scope,
      user,
      {
        reason: 'Syntetická přestavba',
        categories: rows.results.map((r) => ({
          id: r.id,
          name: r.id === id('salary') ? 'Výplata' : r.name,
          kind: r.kind,
          sort: r.sort,
          parentId: r.parent_id,
        })),
        mapping: rows.results.map((r) => ({ sourceId: r.id, targetId: r.id })),
      },
      'ui',
    );
    // Pending návrh rychlé úpravy dál blokuje.
    const blocked = await post('/upravit', { akce: 'rename', id: id('groc'), nazev: 'Nákup' });
    expect(blocked.status).toBe(409);
    expect(await blocked.text()).toContain('Čeká rozpracovaná hromadná přestavba');
    // Souběžná přímá úprava (mimo kontrolu pending návrhu) zvýší revision.
    await updateCategory(scope, user, { action: 'rename', id: id('groc'), name: 'Nákup' });
    await expect(applyProposed(scope, proposal, user)).rejects.toThrow();
    expect((await category('salary'))?.name).toBe('Mzda <b>');
    expect((await category('groc'))?.name).toBe('Nákup');
    await rejectProposed(scope, proposal, user);
    expect(
      (await post('/upravit', { akce: 'rename', id: id('groc'), nazev: 'Jídlo domů' })).status,
    ).toBe(303);
  });

  it('refuses a direct edit when the user is no longer an active owner', async () => {
    await sql('UPDATE users SET disabled=1 WHERE id=?1', user);
    await expect(
      updateCategory(scope, user, { action: 'rename', id: id('groc'), name: 'Nákup' }),
    ).rejects.toThrow('mezitím změnily');
    expect((await category('groc'))?.name).toBe('Potraviny');
    expect(
      await scope.prepare('SELECT count(*) AS n FROM change_sets WHERE tenant_id=?1').first('n'),
    ).toBe(0);
  });

  describe('catalog quick change apply failure', () => {
    async function proposal() {
      const rows = await scope
        .prepare('SELECT id,name,kind,sort,parent_id FROM categories WHERE tenant_id=?1')
        .all<{ id: string; name: string; kind: string; sort: number; parent_id: string | null }>();
      return proposeCatalog(
        scope,
        user,
        {
          reason: 'Syntetická nová kategorie',
          categories: [
            ...rows.results.map((r) => ({
              id: r.id,
              name: r.name,
              kind: r.kind,
              sort: r.sort,
              parentId: r.parent_id,
            })),
            { id: id('new'), name: 'Nová', kind: 'expense', sort: 10, parentId: null },
          ],
          mapping: rows.results.map((r) => ({ sourceId: r.id, targetId: r.id })),
        },
        'ui',
      );
    }
    const status = (setId: string) =>
      scope
        .prepare('SELECT status FROM change_sets WHERE tenant_id=?1 AND id=?2', setId)
        .first('status');
    const failingApply = async () => {
      throw new Error('D1_ERROR: synthetic failure');
    };

    it('rejects the proposal after a failed apply, retrying the reject', async () => {
      const setId = await proposal();
      let calls = 0;
      await expect(
        applyOrReject(scope, setId, user, {
          apply: failingApply,
          reject: async (s, i, u) => {
            if (++calls < 3) throw new Error('D1_ERROR: synthetic reject failure');
            await rejectProposed(s, i, u);
          },
        }),
      ).rejects.toThrow('nic se nezměnilo');
      expect(calls).toBe(3);
      expect(await status(setId)).toBe('rejected');
      expect(
        (await post('/upravit', { akce: 'rename', id: id('groc'), nazev: 'Nákup' })).status,
      ).toBe(303);
    });

    it('tells the owner when the proposal stays pending', async () => {
      const setId = await proposal();
      await expect(
        applyOrReject(scope, setId, user, {
          apply: failingApply,
          reject: async () => {
            throw new Error('D1_ERROR: synthetic reject failure');
          },
        }),
      ).rejects.toThrow('zůstal v „Ke schválení“');
      expect(await status(setId)).toBe('proposed');
    });

    it('treats an apply that committed before failing as success', async () => {
      const setId = await proposal();
      await applyOrReject(scope, setId, user, {
        apply: async (s, i, u) => {
          await applyProposed(s, i, u);
          throw new Error('network lost after commit');
        },
        reject: rejectProposed,
      });
      expect(await status(setId)).toBe('applied');
      expect((await category('new'))?.name).toBe('Nová');
    });
  });
});
