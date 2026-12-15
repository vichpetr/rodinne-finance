import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { maskAccounts } from '../src/mcp/mask';
import { FAMILY_TOOLS } from '../src/mcp/server';
import { TenantScope } from '../src/tenancy';
import {
  createTag,
  normalizeTagName,
  renameTag,
  setTagArchived,
  tagKey,
  TagError,
} from '../src/tags/domain';
import { transactionWhere } from '../src/mcp/read-common';
import { parseTagSave } from '../src/tags/save';

const BASE = 'https://finance.example';
const cookies: Record<string, string> = {};
const owner = () =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'Test', role: 'owner', modules: null });

function key(time = Date.now()) {
  const h = Math.floor(time).toString(16).padStart(12, '0');
  const r = crypto.randomUUID().replaceAll('-', '');
  return `${h.slice(0, 8)}-${h.slice(8)}-7${r.slice(0, 3)}-8${r.slice(3, 6)}-${r.slice(6, 18)}`;
}

async function request(
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
  user = 'owner',
) {
  return app.request(
    `${BASE}${path}`,
    { ...init, headers: { cookie: cookies[user]!, ...init.headers } },
    env,
  );
}
const form = (path: string, data: Record<string, string>, user = 'owner') =>
  request(
    path,
    {
      method: 'POST',
      body: new URLSearchParams(data).toString(),
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
    },
    user,
  );
async function tagIds(tx: string) {
  return (
    await env.DB.prepare(
      'SELECT tag_id FROM transaction_tags WHERE tenant_id = ?1 AND transaction_id = ?2 ORDER BY tag_id',
    )
      .bind('t1', tx)
      .all<{ tag_id: string }>()
  ).results.map((r) => r.tag_id);
}
async function saveBody(tx: string, next: string[], userId = 'owner') {
  return {
    requestId: key(),
    userId,
    base: { tag_ids: await tagIds(tx) },
    patch: { tag_ids: [...next].sort() },
  };
}
const saveTags = (
  tx: string,
  body: unknown,
  headers: Record<string, string> = {},
  user = 'owner',
) =>
  request(
    `/t/t1/pohyby/${tx}/tagy`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { origin: BASE, 'content-type': 'application/json', ...headers },
    },
    user,
  );
async function lastSet(description: string) {
  return env.DB.prepare(
    "SELECT id FROM change_sets WHERE tenant_id = 't1' AND description = ?1 AND status = 'applied' ORDER BY rowid DESC LIMIT 1",
  )
    .bind(description)
    .first<string>('id');
}
const counts = () =>
  env.DB.prepare(
    'SELECT (SELECT count(*) FROM change_sets) sets, (SELECT count(*) FROM audit_log) audit, (SELECT count(*) FROM transaction_tags) links',
  ).first();

beforeEach(async () => {
  await env.DB.batch(
    [
      'transaction_tags',
      'tags',
      'transaction_save_receipts',
      'audit_log',
      'change_sets',
      'rule_suggestions',
      'cash_entries',
      'transactions',
      'categories',
      'accounts',
      'persons',
      'memberships',
      'tenants',
      'sessions',
      'users',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users(id,email) VALUES('owner','owner@example.com'),('member','member@example.com'),('guest','guest@example.com'),('other','other@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test'),('t2','Jiná')"),
    env.DB.prepare(
      `INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL),('t1','member','member',NULL),
       ('t1','guest','guest','["transactions"]'),('t2','other','owner',NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO accounts(id,tenant_id,name) VALUES('a1','t1','Běžný test'),('a2','t2','Cizí test')",
    ),
    env.DB.prepare(
      "INSERT INTO categories(id,tenant_id,name,kind) VALUES('food','t1','Jídlo','expense')",
    ),
    env.DB.prepare(
      `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,category_id,type,counterparty_name)
       VALUES('x1','t1','a1','x1','2026-01-01',-10000,'food','expense','Test obchod'),
       ('x2','t1','a1','x2','2026-01-02',-20000,NULL,NULL,'Test kavárna'),
       ('y1','t2','a2','y1','2026-01-01',-500,NULL,NULL,'Cizí obchod')`,
    ),
    env.DB.prepare(
      `INSERT INTO tags(tenant_id,id,name,name_key) VALUES('t1','trip','dovolená','dovolená'),('t1','proj','projekt A','projekt a'),
       ('t1','old','Starý tag','starý tag'),('t2','foreign','dovolená','dovolená')`,
    ),
  ]);
  for (const user of ['owner', 'member', 'guest', 'other']) {
    const token = crypto.randomUUID();
    cookies[user] = `__Host-session=${token}`;
    await env.DB.prepare("INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')")
      .bind(await sha256Hex(token), user)
      .run();
  }
});

describe('tag names', () => {
  it('trims, collapses whitespace and folds case including diacritics', () => {
    expect(normalizeTagName('  projekt \t  A  ')).toBe('projekt A');
    expect(tagKey('Dovolená')).toBe(tagKey(' DOVOLENÁ '));
    expect(tagKey('Čechy')).toBe('čechy');
    expect(tagKey('é')).toBe(tagKey('é'));
    for (const bad of ['', '   ', 'x'.repeat(61), 'a\u0000b', 'a​b'])
      expect(() => normalizeTagName(bad)).toThrow(TagError);
    expect(normalizeTagName('x'.repeat(60))).toHaveLength(60);
  });

  it('keeps catalog names unique per family, case-insensitively', async () => {
    const created = await form('/t/t1/tagy', { nazev: '  DOVOLENÁ ' });
    expect(created.status).toBe(303);
    expect(
      await env.DB.prepare("SELECT count(*) n FROM tags WHERE tenant_id='t1'").first('n'),
    ).toBe(3);
    await form('/t/t1/tagy', { nazev: 'Projekt   B' });
    expect(
      await env.DB.prepare(
        "SELECT name, name_key FROM tags WHERE tenant_id='t1' AND name_key='projekt b'",
      ).first(),
    ).toEqual({ name: 'Projekt B', name_key: 'projekt b' });
    await expect(
      env.DB.prepare(
        "INSERT INTO tags(tenant_id,id,name,name_key) VALUES('t1','dup','x','dovolená')",
      ).run(),
    ).rejects.toThrow(/UNIQUE/);
    await expect(
      env.DB.prepare(
        "INSERT INTO tags(tenant_id,id,name,name_key) VALUES('t1','sp','a  b','a  b')",
      ).run(),
    ).rejects.toThrow(/CHECK/);
  });

  it('refuses duplicate links and links to another family', async () => {
    const link = (id: string, tx: string, tag: string) =>
      env.DB.prepare(
        "INSERT INTO transaction_tags(tenant_id,id,transaction_id,tag_id) VALUES('t1',?1,?2,?3)",
      )
        .bind(id, tx, tag)
        .run();
    await link('l1', 'x1', 'trip');
    await expect(link('l2', 'x1', 'trip')).rejects.toThrow(/UNIQUE/);
    await expect(link('l3', 'x1', 'foreign')).rejects.toThrow(/FOREIGN KEY/);
    await expect(link('l4', 'y1', 'trip')).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe('tag autosave in Pohyby', () => {
  it('assigns and removes tags with audit, receipt replay and undo, without touching the category', async () => {
    const body = await saveBody('x1', ['trip', 'proj']);
    const response = await saveTags('x1', body);
    expect(response.status).toBe(200);
    const ack = await response.json<Record<string, unknown>>();
    expect(ack).toMatchObject({
      ok: true,
      requestId: body.requestId,
      saved: { tag_ids: ['proj', 'trip'] },
      current: { tag_ids: ['proj', 'trip'] },
    });
    const before = await counts();
    expect(await (await saveTags('x1', body)).json()).toEqual(ack);
    expect(await counts()).toEqual(before);
    expect(
      await env.DB.prepare(
        "SELECT category_id, type, amount, classified_by FROM transactions WHERE id='x1'",
      ).first(),
    ).toEqual({ category_id: 'food', type: 'expense', amount: -10000, classified_by: null });
    expect(
      (
        await env.DB.prepare(
          'SELECT entity, action, source FROM audit_log WHERE change_set_id = ?1 ORDER BY entity_id',
        )
          .bind(ack.changeSetId)
          .all()
      ).results,
    ).toEqual([
      { entity: 'transaction_tags', action: 'insert', source: 'ui' },
      { entity: 'transaction_tags', action: 'insert', source: 'ui' },
    ]);

    const remove = await saveTags('x1', await saveBody('x1', ['trip']));
    expect(remove.status).toBe(200);
    expect(await tagIds('x1')).toEqual(['trip']);

    const removal = await lastSet('Úprava tagů pohybu');
    expect((await form(`/t/t1/tagy/sady/${removal}/vratit`, {})).status).toBe(303);
    expect(await tagIds('x1')).toEqual(['proj', 'trip']);
    expect((await form(`/t/t1/tagy/sady/${ack.changeSetId as string}/vratit`, {})).status).toBe(
      303,
    );
    expect(await tagIds('x1')).toEqual([]);
  });

  it('undo re-checks the snapshot and refuses when the links changed since', async () => {
    const first = await (
      await saveTags('x1', await saveBody('x1', ['trip']))
    ).json<{
      changeSetId: string;
    }>();
    await saveTags('x1', await saveBody('x1', []));
    await saveTags('x1', await saveBody('x1', ['trip']));
    const undo = await form(`/t/t1/tagy/sady/${first.changeSetId}/vratit`, {});
    expect(undo.status).toBe(303);
    expect(undo.headers.get('set-cookie')).toContain('tag_failed');
    expect(await tagIds('x1')).toEqual(['trip']);
  });

  it('guards origin, user, snapshot, stale base and unknown or foreign tags', async () => {
    const body = await saveBody('x1', ['trip']);
    const before = await counts();
    expect((await saveTags('x1', body, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await saveTags('x1', { ...body, userId: 'member' })).status).toBe(403);
    expect((await saveTags('x1', { ...body, base: {} })).status).toBe(400);
    expect((await saveTags('x1', { ...body, base: { tag_ids: ['proj'] } })).status).toBe(409);
    expect((await saveTags('x1', { ...body, patch: { tag_ids: ['trip', 'trip'] } })).status).toBe(
      400,
    );
    expect((await saveTags('x1', { ...body, requestId: crypto.randomUUID() })).status).toBe(400);
    expect((await saveTags('x1', { ...body, requestId: key(Date.now() - 7200000) })).status).toBe(
      409,
    );
    expect((await saveTags('x1', { ...body, patch: { tag_ids: ['foreign'] } })).status).toBe(400);
    expect((await saveTags('y1', { ...body, base: { tag_ids: [] } })).status).toBe(404);
    expect((await saveTags('x1', body, { 'content-type': 'text/plain' })).status).toBe(400);
    expect(await counts()).toEqual(before);
    expect(() => parseTagSave({ ...body, extra: 1 })).toThrow();
  });

  it('allows only the owner to edit tags or manage the catalog', async () => {
    for (const user of ['member', 'guest']) {
      expect((await saveTags('x1', await saveBody('x1', ['trip'], user), {}, user)).status).toBe(
        403,
      );
      expect((await request('/t/t1/tagy', {}, user)).status).toBe(403);
      expect((await form('/t/t1/tagy', { nazev: 'nový' }, user)).status).toBe(403);
      expect((await form('/t/t1/tagy/trip/archivovat', {}, user)).status).toBe(403);
    }
    expect((await request('/t/t1/tagy', {}, 'other')).status).toBe(404);
    expect((await request('/t/t1/tagy')).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT count(*) n FROM tags WHERE tenant_id='t1'").first('n'),
    ).toBe(3);
  });

  it('shows chips read-only to members and an editor only to the owner', async () => {
    await saveTags('x1', await saveBody('x1', ['trip']));
    const member = await (await request('/t/t1/pohyby', {}, 'member')).text();
    expect(member).toContain('dovolená');
    expect(member).not.toContain('data-tag-row');
    const ownerHtml = await (await request('/t/t1/pohyby')).text();
    expect(ownerHtml).toContain('data-tag-row');
    expect(ownerHtml).toContain('Tagy (pohyb má všechny vybrané)');
  });
});

describe('tag catalog', () => {
  it('renames and archives with audit and undo, keeping historical links', async () => {
    await saveTags('x1', await saveBody('x1', ['old']));
    await form('/t/t1/tagy/old/prejmenovat', { nazev: 'Dřívější', puvodni: 'Starý tag' });
    expect(await env.DB.prepare("SELECT name, name_key FROM tags WHERE id='old'").first()).toEqual({
      name: 'Dřívější',
      name_key: 'dřívější',
    });
    const rename = await lastSet('Přejmenování tagu');
    const stale = await form('/t/t1/tagy/old/prejmenovat', { nazev: 'Jiný', puvodni: 'Starý tag' });
    expect(stale.headers.get('set-cookie')).toContain('tag_failed');
    const clash = await form('/t/t1/tagy/old/prejmenovat', {
      nazev: 'PROJEKT a',
      puvodni: 'Dřívější',
    });
    expect(clash.headers.get('set-cookie')).toContain('tag_failed');

    await form('/t/t1/tagy/old/archivovat', {});
    expect(await env.DB.prepare("SELECT archived FROM tags WHERE id='old'").first('archived')).toBe(
      1,
    );
    expect(await tagIds('x1')).toEqual(['old']);
    const html = await (await request('/t/t1/pohyby')).text();
    const select = html.slice(
      html.indexOf('data-tag-add'),
      html.indexOf('</select>', html.indexOf('data-tag-add')),
    );
    expect(select).not.toContain('value="old"');
    expect(select).toContain('value="trip"');
    expect(html).toContain('chip chip-tag archived');
    expect(html).toContain('Dřívější (archivovaný)');
    expect((await saveTags('x2', await saveBody('x2', ['old']))).status).toBe(400);
    expect((await request(`/t/t1/pohyby?${new URLSearchParams({ tag: 'old' })}`)).status).toBe(200);

    const archive = await lastSet('Archivace tagu');
    await form(`/t/t1/tagy/sady/${archive}/vratit`, {});
    expect(await env.DB.prepare("SELECT archived FROM tags WHERE id='old'").first('archived')).toBe(
      0,
    );
    await form(`/t/t1/tagy/sady/${rename}/vratit`, {});
    expect(await env.DB.prepare("SELECT name, name_key FROM tags WHERE id='old'").first()).toEqual({
      name: 'Starý tag',
      name_key: 'starý tag',
    });
    expect(
      await env.DB.prepare("SELECT count(*) n FROM audit_log WHERE entity='tags'").first('n'),
    ).toBe(4);
  });

  it('undoes a created tag only while it has no links and never deletes otherwise', async () => {
    await form('/t/t1/tagy', { nazev: 'projekt B' });
    const created = await lastSet('Nový tag');
    const id = await env.DB.prepare("SELECT id FROM tags WHERE name_key='projekt b'").first<string>(
      'id',
    );
    await saveTags('x1', await saveBody('x1', [id!]));
    const blocked = await form(`/t/t1/tagy/sady/${created}/vratit`, {});
    expect(blocked.headers.get('set-cookie')).toContain('tag_failed');
    expect(
      await env.DB.prepare('SELECT count(*) n FROM tags WHERE id=?1').bind(id).first('n'),
    ).toBe(1);
    await expect(
      import('../src/changes').then(({ applyChanges }) =>
        applyChanges(owner(), { source: 'ui', userId: 'owner' }, [
          { action: 'delete', entity: 'tags', id: 'trip' },
        ]),
      ),
    ).rejects.toThrow(/not allowed/);
  });

  it('rechecks current ownership at commit time for every catalog write', async () => {
    const scope = owner();
    const before = await counts();
    for (const demote of [
      "UPDATE memberships SET role = 'member' WHERE user_id = 'owner'",
      "UPDATE users SET disabled = 1 WHERE id = 'owner'",
    ]) {
      await env.DB.prepare(demote).run();
      await expect(createTag(scope, 'owner', 'projekt C')).rejects.toThrow();
      await expect(renameTag(scope, 'owner', 'trip', 'cesta', 'dovolená')).rejects.toThrow();
      await expect(setTagArchived(scope, 'owner', 'trip', true)).rejects.toThrow();
      await env.DB.batch([
        env.DB.prepare("UPDATE memberships SET role = 'owner' WHERE user_id = 'owner'"),
        env.DB.prepare("UPDATE users SET disabled = 0 WHERE id = 'owner'"),
      ]);
    }
    expect(await counts()).toEqual(before);
    expect(await env.DB.prepare("SELECT name, archived FROM tags WHERE id='trip'").first()).toEqual(
      {
        name: 'dovolená',
        archived: 0,
      },
    );
  });

  it('refuses undo of sets that are not tag changes', async () => {
    expect((await form('/t/t1/tagy/sady/unknown/vratit', {})).status).toBe(404);
  });
});

describe('tag filter', () => {
  it('requires all selected tags and counts each transaction once in totals and pages', async () => {
    const stmts = [];
    for (let i = 0; i < 60; i++) {
      const id = `m${String(i).padStart(2, '0')}`;
      stmts.push(
        env.DB.prepare(
          "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount) VALUES(?1,'t1','a1',?1,'2026-02-01',-100)",
        ).bind(id),
        env.DB.prepare(
          "INSERT INTO transaction_tags(tenant_id,id,transaction_id,tag_id) VALUES('t1',?1,?2,'trip'),('t1',?3,?2,'proj')",
        ).bind(`${id}a`, id, `${id}b`),
      );
    }
    stmts.push(
      env.DB.prepare(
        "INSERT INTO transaction_tags(tenant_id,id,transaction_id,tag_id) VALUES('t1','only','x1','trip')",
      ),
      env.DB.prepare(
        "INSERT INTO cash_entries(id,tenant_id,occurred_at,amount,note) VALUES('c1','t1','2026-02-01',-700,'Hotovost test')",
      ),
    );
    await env.DB.batch(stmts);
    const page = async (query: [string, string][]) =>
      (await request(`/t/t1/pohyby?${new URLSearchParams(query)}`)).text();
    const rows = (html: string) => html.match(/<tr id="/g)?.length ?? 0;

    const both = await page([
      ['tag', 'trip'],
      ['tag', 'proj'],
    ]);
    expect(both).toContain('1–50 z 60');
    expect(rows(both)).toBe(50);
    expect(both).toMatch(/výdaje [−-]60,00\sCZK/);
    expect(both).toContain('tag=trip&#38;tag=proj&#38;strana=2');
    const second = await page([
      ['tag', 'trip'],
      ['tag', 'proj'],
      ['strana', '2'],
    ]);
    expect(rows(second)).toBe(10);

    const one = await page([['tag', 'trip']]);
    expect(one).toContain('1–50 z 61');
    expect(one).toMatch(/výdaje [−-]160,00\sCZK/);
    expect(one).not.toContain('Hotovost test');

    expect(await page([])).toContain('z 63');
    expect(
      await page([
        ['tag', 'trip'],
        ['tag', 'old'],
      ]),
    ).toContain('0–0 z 0');
  });
});

describe('tag filter limit', () => {
  it('rejects more than 10 selected tags visibly instead of dropping some', async () => {
    const query = new URLSearchParams(
      Array.from({ length: 11 }, (_, i): [string, string] => ['tag', `t${i}`]),
    );
    const response = await request(`/t/t1/pohyby?${query}`);
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('Filtr může obsahovat nejvýš 10 tagů (vybráno 11).');
    expect(html).not.toContain('<tr id="');
    expect(
      (
        await request(
          `/t/t1/pohyby?${new URLSearchParams(
            query
              .getAll('tag')
              .slice(0, 10)
              .map((t) => ['tag', t]),
          )}`,
        )
      ).status,
    ).toBe(200);
  });

  it('rejects more than 10 MCP tagIds with a clear error', async () => {
    const tagIds = Array.from({ length: 11 }, (_, i) => `t${i}`);
    const tool = FAMILY_TOOLS.find((t) => t.name === 'list_transactions')!;
    expect((await tool.inputSchema['~standard'].validate({ tagIds })).issues).toBeTruthy();
    expect(() => transactionWhere({ tagIds })).toThrow('nejvýš 10 tagů');
  });
});

describe('MCP tag reads', () => {
  const tool = (name: string) => FAMILY_TOOLS.find((t) => t.name === name)!;
  const run = async (name: string, args: Record<string, unknown>) => {
    const t = tool(name);
    const validated = await t.inputSchema['~standard'].validate(args);
    if (validated.issues) throw new Error('invalid input');
    const result = await t.run(validated.value as never, {
      tenant: owner(),
      userId: 'owner',
      connectionId: 'c',
    });
    const masked = maskAccounts(result);
    return JSON.parse(JSON.stringify(t.formatOutput ? t.formatOutput(masked) : masked));
  };

  it('lists transactions with masked tag names and filters by all given tags', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO tags(tenant_id,id,name,name_key) VALUES('t1','acct','000000-1234567890','000000-1234567890')",
      ),
      env.DB.prepare(
        "INSERT INTO transaction_tags(tenant_id,id,transaction_id,tag_id) VALUES('t1','l1','x1','acct'),('t1','l2','x1','trip'),('t1','l3','x2','trip')",
      ),
    ]);
    const all = await run('list_transactions', {});
    const x1 = all.items.find((t: { id: string }) => t.id === 'x1');
    expect(x1.tags).toEqual([
      { id: 'acct', name: '****7890', archived: false },
      { id: 'trip', name: 'dovolená', archived: false },
    ]);
    expect(JSON.stringify(all)).not.toContain('1234567890');
    expect(all.items.find((t: { id: string }) => t.id === 'x2').tags).toHaveLength(1);

    const both = await run('list_transactions', { tagIds: ['trip', 'acct'] });
    expect(both.items.map((t: { id: string }) => t.id)).toEqual(['x1']);
    const summary = await run('summarize_transactions', {
      tagIds: ['trip'],
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(summary.totals.matchedTransactions).toBe(2);

    const catalog = await run('list_tags', {});
    expect(catalog.items.map((t: { name: string }) => t.name)).toContain('****7890');
    expect(catalog.items.find((t: { id: string }) => t.id === 'trip').transactionCount).toBe(2);
    expect((await run('list_tags', { archived: true })).items).toEqual([]);
  });
});
