import { formError } from './helpers/flash';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { applyChanges, revertChangeSet } from '../src/changes';
import { sha256Hex } from '../src/crypto';
import { escape } from '../src/layout';
import { decideApproved, proposeApproved } from '../src/mcp/approved-changes';
import { maskAccounts } from '../src/mcp/mask';
import { FAMILY_TOOLS } from '../src/mcp/server';
import { monthTotals } from '../src/reports';
import {
  createTemplate,
  loadSplitTx,
  partsOf,
  saveSplit,
  SPLIT_CONFLICT,
  SPLIT_DESCRIPTIONS,
  SplitError,
  splitFingerprint,
  loadTemplate,
  templateFingerprint,
  updateTemplate,
  type PartInput,
} from '../src/splits/domain';
import { TenantScope } from '../src/tenancy';

const BASE = 'https://finance.example';
const cookies: Record<string, string> = {};
const owner = (tenantId = 't1') =>
  new TenantScope(env.DB, { tenantId, tenantName: 'Test', role: 'owner', modules: null });

const request = (path: string, init: RequestInit = {}, user = 'owner') =>
  app.request(
    `${BASE}${path}`,
    { ...init, headers: { cookie: cookies[user]!, ...(init.headers ?? {}) } },
    env,
  );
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

async function base(id: string, scope = owner()) {
  const tx = (await loadSplitTx(scope, id))!;
  return splitFingerprint(tx, (await partsOf(scope, [id])).get(id) ?? []);
}
const part = (categoryId: string, amount: number, note: string | null = null): PartInput => ({
  categoryId,
  amount,
  note,
});
async function split(id: string, parts: PartInput[], scope = owner()) {
  return saveSplit(scope, 'owner', id, parts, await base(id, scope));
}
const partRows = async (tx: string) =>
  (
    await env.DB.prepare(
      'SELECT position, amount, category_id, note FROM transaction_splits WHERE tenant_id = ?1 AND transaction_id = ?2 ORDER BY position',
    )
      .bind('t1', tx)
      .all()
  ).results;

async function mcp(name: string, args: Record<string, unknown>) {
  const tool = FAMILY_TOOLS.find((t) => t.name === name)!;
  const validated = await tool.inputSchema['~standard'].validate(args);
  if (validated.issues) throw new Error(`invalid input: ${JSON.stringify(validated.issues)}`);
  const result = await tool.run(validated.value as never, {
    tenant: owner(),
    userId: 'owner',
    connectionId: 'c',
  });
  const masked = maskAccounts(result);
  return JSON.parse(JSON.stringify(tool.formatOutput ? tool.formatOutput(masked) : masked));
}
async function byCategory() {
  const summary = await mcp('summarize_transactions', {
    from: '2026-01-01',
    to: '2026-01-31',
    groupBy: 'category',
  });
  return Object.fromEntries(
    summary.groups.items.map(
      (g: { groupId: string; expense: { totalMinor: number }; income: { totalMinor: number } }) => [
        g.groupId,
        g.expense.totalMinor || g.income.totalMinor,
      ],
    ),
  );
}

beforeEach(async () => {
  await env.DB.batch(
    [
      'transaction_splits',
      'split_template_lines',
      'split_templates',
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
      "INSERT INTO users(id,email) VALUES('owner','owner@example.com'),('member','member@example.com'),('other','other@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test'),('t2','Jiná')"),
    env.DB.prepare(
      "INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL),('t1','member','member',NULL),('t2','other','owner',NULL)",
    ),
    env.DB.prepare(
      "INSERT INTO accounts(id,tenant_id,name) VALUES('a1','t1','Běžný test'),('a2','t2','Cizí test')",
    ),
    env.DB.prepare(
      `INSERT INTO categories(id,tenant_id,name,kind,direction,archived) VALUES
       ('misc','t1','Různé','expense','both',0),('food','t1','Jídlo','expense','expense',0),
       ('house','t1','Bydlení','expense','expense',0),('salary','t1','Mzda','income','income',0),
       ('bonus','t1','Odměny','income','income',0),('old','t1','Stará','expense','expense',1),
       ('foreign','t2','Cizí','expense','both',0)`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,category_id,type,counterparty_name)
       VALUES('x1','t1','a1','x1','2026-01-05',-60000,'misc','expense','Test správce'),
       ('x2','t1','a1','x2','2026-01-06',30000,'salary','income','Test zaměstnavatel'),
       ('x3','t1','a1','x3','2026-01-07',-10000,'food','expense','Test obchod'),
       ('x4','t1','a1','x4','2026-01-08',-500,NULL,NULL,'Test bez typu'),
       ('y1','t2','a2','y1','2026-01-05',-500,'foreign','expense','Cizí obchod')`,
    ),
    env.DB.prepare(
      "INSERT INTO cash_entries(id,tenant_id,occurred_at,amount,currency,category_id,note) VALUES('c1','t1','2026-01-09',-5000,'CZK','food','Test hotovost')",
    ),
  ]);
  for (const user of ['owner', 'member', 'other']) {
    const token = crypto.randomUUID();
    cookies[user] = `__Host-session=${token}`;
    await env.DB.prepare("INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')")
      .bind(await sha256Hex(token), user)
      .run();
  }
});

describe('schema', () => {
  const insert = (tenant: string, id: string, tx: string, amount: number, category: string) =>
    env.DB.prepare(
      'INSERT INTO transaction_splits(tenant_id,id,transaction_id,position,amount,category_id) VALUES(?1,?2,?3,1,?4,?5)',
    )
      .bind(tenant, id, tx, amount, category)
      .run();

  it('keeps parts in the family of the transaction and with its sign', async () => {
    await expect(insert('t1', 's1', 'y1', -100, 'food')).rejects.toThrow(
      /FOREIGN KEY|split part sign/,
    );
    await expect(insert('t1', 's2', 'x1', -100, 'foreign')).rejects.toThrow(/FOREIGN KEY/);
    await expect(insert('t1', 's3', 'x1', 100, 'food')).rejects.toThrow(/split part sign/);
    await expect(insert('t1', 's4', 'x1', 0, 'food')).rejects.toThrow(/CHECK/);
    await insert('t1', 's5', 'x1', -100, 'food');
    await expect(insert('t1', 's6', 'x1', -200, 'food')).rejects.toThrow(/UNIQUE/);
  });
});

describe('saving a split', () => {
  it('stores parts as one audited change set with undo and keeps the transaction untouched', async () => {
    const id = await split('x1', [part('food', -40000, 'Test část'), part('house', -20000)]);
    expect(id).toBeTruthy();
    expect(await partRows('x1')).toEqual([
      { position: 1, amount: -40000, category_id: 'food', note: 'Test část' },
      { position: 2, amount: -20000, category_id: 'house', note: null },
    ]);
    expect(
      await env.DB.prepare('SELECT category_id, type, amount FROM transactions WHERE id = ?1')
        .bind('x1')
        .first(),
    ).toEqual({ category_id: 'misc', type: 'expense', amount: -60000 });
    const set = await env.DB.prepare(
      "SELECT source, description, (SELECT count(*) FROM audit_log a WHERE a.change_set_id = c.id AND a.entity = 'transaction_splits') AS n FROM change_sets c WHERE id = ?1",
    )
      .bind(id)
      .first();
    expect(set).toEqual({ source: 'ui', description: SPLIT_DESCRIPTIONS.save, n: 2 });

    expect(await split('x1', [part('food', -40000, 'Test část'), part('house', -20000)])).toBe(
      null,
    );
    const changed = await split('x1', [
      part('food', -30000),
      part('house', -20000),
      part('misc', -10000),
    ]);
    expect((await partRows('x1')).length).toBe(3);
    await revertChangeSet(owner(), changed!, 'owner');
    expect((await partRows('x1')).map((r) => r.amount)).toEqual([-40000, -20000]);
    await revertChangeSet(owner(), id!, 'owner');
    expect(await partRows('x1')).toEqual([]);

    await split('x1', [part('food', -40000), part('house', -20000)]);
    const cleared = await split('x1', []);
    expect(
      await env.DB.prepare('SELECT description FROM change_sets WHERE id = ?1')
        .bind(cleared)
        .first('description'),
    ).toBe(SPLIT_DESCRIPTIONS.clear);
    expect(await partRows('x1')).toEqual([]);
  });

  it('refuses parts that do not add up, change the kind or direction, or are unavailable', async () => {
    const refused = async (id: string, parts: PartInput[], message: RegExp) =>
      expect(split(id, parts)).rejects.toThrow(message);
    await refused('x1', [part('food', -40000), part('house', -10000)], /Součet částí/);
    await refused('x1', [part('food', -60000)], /2 až 20/);
    await refused('x1', [part('food', -70000), part('house', 10000)], /stejný směr/);
    await refused('x1', [part('food', -40000), part('bonus', -20000)], /jiného druhu/);
    await refused('x2', [part('salary', 20000), part('food', 10000)], /jiného druhu/);
    await refused('x1', [part('food', -40000), part('old', -20000)], /není dostupná/);
    await refused('x1', [part('food', -40000), part('foreign', -20000)], /není dostupná/);
    await refused('x4', [part('food', -300), part('house', -200)], /nemá typ/);
    await expect(
      saveSplit(owner(), 'owner', 'y1', [part('food', -300), part('house', -200)], ''),
    ).rejects.toThrow(/nebyl nalezen/);
    await env.DB.prepare("UPDATE categories SET direction = 'income' WHERE id = 'house'").run();
    await refused('x1', [part('food', -40000), part('house', -20000)], /směr/i);
    expect(await env.DB.prepare('SELECT count(*) FROM transaction_splits').first('count(*)')).toBe(
      0,
    );
    expect(await env.DB.prepare('SELECT count(*) FROM change_sets').first('count(*)')).toBe(0);
  });

  it('splits income into income categories', async () => {
    await split('x2', [part('salary', 20000), part('bonus', 10000)]);
    expect((await partRows('x2')).map((r) => r.category_id)).toEqual(['salary', 'bonus']);
  });
});

describe('races and locks', () => {
  it('rejects a split prepared over a state that changed meanwhile', async () => {
    const stale = await base('x1');
    const res = await form('/t/t1/pohyby/x1/kategorie', { category_id: 'house' });
    expect(res.status).toBeLessThan(400);
    await expect(
      saveSplit(owner(), 'owner', 'x1', [part('food', -40000), part('house', -20000)], stale),
    ).rejects.toThrow(SPLIT_CONFLICT);
    expect(await partRows('x1')).toEqual([]);
  });

  it('locks the parent category of a split transaction for every writer', async () => {
    await split('x1', [part('food', -40000), part('house', -20000)]);
    const res = await form('/t/t1/pohyby/x1/kategorie', { category_id: 'house' });
    expect(formError(res)).toContain('rozdělený');
    await expect(
      applyChanges(owner(), { source: 'ui', userId: 'owner' }, [
        {
          action: 'update',
          entity: 'transactions',
          id: 'x1',
          values: { category_id: 'food', classified_by: 'user' },
        },
      ]),
    ).rejects.toThrow();
    await expect(
      proposeApproved(owner(), 'owner', {
        reason: 'Test',
        operations: [
          { kind: 'classify_transaction', transactionId: 'x1', changes: { categoryId: 'food' } },
        ],
      }),
    ).rejects.toThrow(/rozdělený/);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id = 'x1'").first(
        'category_id',
      ),
    ).toBe('misc');
  });

  it('rejects a batch that would leave the split not adding up', async () => {
    await split('x1', [part('food', -40000), part('house', -20000)]);
    const [first] = (await partsOf(owner(), ['x1'])).get('x1')!;
    await expect(
      applyChanges(owner(), { source: 'ui', userId: 'owner' }, [
        { action: 'delete', entity: 'transaction_splits', id: first!.id },
      ]),
    ).rejects.toThrow();
    expect((await partRows('x1')).length).toBe(2);
  });
});

describe('reads', () => {
  it('counts parts in their categories in Přehledy, MCP summaries and the Pohyby filter', async () => {
    const before = await monthTotals(owner(), '2026-01');
    expect(await byCategory()).toMatchObject({ misc: -60000, food: -10000 });

    await split('x1', [part('food', -40000), part('house', -20000)]);
    expect(await monthTotals(owner(), '2026-01')).toEqual(before);
    const grouped = await byCategory();
    expect(grouped.misc).toBeUndefined();
    expect(grouped).toMatchObject({ food: -50000, house: -20000 });
    const total = await mcp('summarize_transactions', { from: '2026-01-01', to: '2026-01-31' });
    expect(total.totals.expense.count).toBe(2);

    const filtered = await mcp('summarize_transactions', {
      from: '2026-01-01',
      to: '2026-01-31',
      categoryId: 'food',
    });
    expect(filtered.totals.expense.totalMinor).toBe(-50000);
    expect(filtered.totals.expense.count).toBe(2);

    const page = await (
      await request('/t/t1/pohyby?kategorie=food&od=2026-01-01&do=2026-01-31')
    ).text();
    expect(page.match(/data-split="valid"/g)?.length).toBe(1);
    expect(page).toContain('550,00');
    expect(page).toContain('Test hotovost');
    const misc = await (
      await request('/t/t1/pohyby?kategorie=misc&od=2026-01-01&do=2026-01-31')
    ).text();
    expect(misc).toContain('Žádné pohyby');
    const marked = await (await request('/t/t1/pohyby?rozdeleni=ano')).text();
    expect(marked).toContain('Test správce');
    expect(marked).not.toContain('Test obchod');
    expect(marked).not.toContain('Test hotovost');
  });

  it('shows the split in MCP list_transactions with masking', async () => {
    await split('x1', [part('food', -40000, '000000-1234567890'), part('house', -20000)]);
    const listed = await mcp('list_transactions', {});
    const x1 = listed.items.find((t: { id: string }) => t.id === 'x1');
    expect(x1.split.state).toBe('valid');
    expect(x1.split.parts.map((p: { categoryId: string }) => p.categoryId)).toEqual([
      'food',
      'house',
    ]);
    expect(JSON.stringify(listed)).not.toContain('1234567890');
    expect(listed.items.find((t: { id: string }) => t.id === 'x3').split).toBeNull();
    const onlyHouse = await mcp('list_transactions', { categoryId: 'house' });
    expect(onlyHouse.items.map((t: { id: string }) => t.id)).toEqual(['x1']);
  });

  it('invalidates the split when the amount changes and flags it in Ke kontrole', async () => {
    await split('x1', [part('food', -40000), part('house', -20000)]);
    const reviewPage = async () => (await request('/t/t1/ke-kontrole?skupina=rozdeleni')).text();
    let review = await reviewPage();
    expect(review).not.toContain('/t/t1/pohyby/x1/rozdeleni');

    await env.DB.prepare("UPDATE transactions SET amount = -70000 WHERE id = 'x1'").run();
    expect((await partRows('x1')).map((r) => r.amount)).toEqual([-40000, -20000]);
    expect(await byCategory()).toMatchObject({ misc: -70000, food: -10000 });
    review = await reviewPage();
    expect(review).toContain('Rozdělené platby, které nesedí');
    expect(review).toContain('/t/t1/pohyby/x1/rozdeleni');
    const invalid = await (await request('/t/t1/pohyby?rozdeleni=nesedi')).text();
    expect(invalid).toContain('data-split="invalid"');
    expect(invalid).toContain('Test správce');
    const listed = await mcp('list_transactions', {});
    expect(listed.items.find((t: { id: string }) => t.id === 'x1').split.state).toBe('invalid');

    await split('x1', [part('food', -50000), part('house', -20000)]);
    review = await reviewPage();
    expect(review).not.toContain('/t/t1/pohyby/x1/rozdeleni');
  });
});

describe('MCP proposals', () => {
  it('proposes a split that only applies after explicit approval, and can be reverted', async () => {
    const id = await proposeApproved(owner(), 'owner', {
      reason: 'Test',
      operations: [
        {
          kind: 'split_transaction',
          transactionId: 'x1',
          parts: [
            { categoryId: 'food', amountMinor: -45000 },
            { categoryId: 'house', amountMinor: -15000, note: 'Test' },
          ],
        },
      ],
    });
    expect(await partRows('x1')).toEqual([]);
    await decideApproved(owner(), id, 'owner', 'apply');
    expect((await partRows('x1')).map((r) => r.amount)).toEqual([-45000, -15000]);
    await decideApproved(owner(), id, 'owner', 'revert');
    expect(await partRows('x1')).toEqual([]);

    await expect(
      proposeApproved(owner(), 'owner', {
        reason: 'Test',
        operations: [
          {
            kind: 'split_transaction',
            transactionId: 'x1',
            parts: [
              { categoryId: 'food', amountMinor: -45000 },
              { categoryId: 'salary', amountMinor: -15000 },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/jiného druhu/);
  });

  it('applies a template and refuses a stale proposal', async () => {
    const { id: templateId } = await createTemplate(owner(), 'owner', {
      name: 'Test šablona',
      currency: 'CZK',
      validFrom: '2026-01-01',
      validTo: null,
      lines: [
        { categoryId: 'food', mode: 'fixed', amount: 10000, percent_bp: null, note: null },
        { categoryId: 'house', mode: 'percent', amount: null, percent_bp: 3333, note: null },
        { categoryId: 'misc', mode: 'remainder', amount: null, percent_bp: null, note: null },
      ],
    });
    const templates = await mcp('list_split_templates', {});
    expect(templates.items[0]).toMatchObject({ id: templateId, currency: 'CZK', archived: false });
    expect(templates.items[0].lines.map((l: { mode: string }) => l.mode)).toEqual([
      'fixed',
      'percent',
      'remainder',
    ]);
    const proposal = await proposeApproved(owner(), 'owner', {
      reason: 'Test',
      operations: [{ kind: 'split_transaction', transactionId: 'x1', templateId }],
    });
    await split('x1', [part('food', -30000), part('house', -30000)]);
    await expect(decideApproved(owner(), proposal, 'owner', 'apply')).rejects.toThrow();
    await split('x1', []);
    const fresh = await proposeApproved(owner(), 'owner', {
      reason: 'Test',
      operations: [{ kind: 'split_transaction', transactionId: 'x1', templateId }],
    });
    await decideApproved(owner(), fresh, 'owner', 'apply');
    expect((await partRows('x1')).map((r) => r.amount)).toEqual([-10000, -16665, -33335]);
    await expect(
      proposeApproved(owner(), 'owner', {
        reason: 'Test',
        operations: [{ kind: 'split_transaction', transactionId: 'x2', templateId }],
      }),
    ).rejects.toThrow();
  });
});

describe('SSR', () => {
  it('saves a split from the editor form and offers undo', async () => {
    const page = await request('/t/t1/pohyby/x1/rozdeleni');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Rozdělení pohybu');
    expect(html).not.toContain('value="salary"');
    const zaklad = await base('x1');
    const saved = await form('/t/t1/pohyby/x1/rozdeleni', {
      zaklad,
      radku: '3',
      kategorie_0: 'food',
      castka_0: '400',
      poznamka_0: '',
      kategorie_1: 'house',
      castka_1: '200,00',
      poznamka_1: 'Test',
      kategorie_2: '',
      castka_2: '',
      poznamka_2: '',
      akce: 'ulozit',
    });
    expect(saved.status).toBe(303);
    expect((await partRows('x1')).map((r) => r.amount)).toEqual([-40000, -20000]);

    const wrong = await form('/t/t1/pohyby/x1/rozdeleni', {
      zaklad: await base('x1'),
      radku: '2',
      kategorie_0: 'food',
      castka_0: '100',
      kategorie_1: 'house',
      castka_1: '100',
      akce: 'ulozit',
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain('Součet částí');

    const setId = await env.DB.prepare(
      'SELECT id FROM change_sets WHERE description = ?1 ORDER BY rowid DESC LIMIT 1',
    )
      .bind(SPLIT_DESCRIPTIONS.save)
      .first<string>('id');
    expect((await form(`/t/t1/pohyby/rozdeleni/sady/${setId}/vratit`, {})).status).toBe(303);
    expect(await partRows('x1')).toEqual([]);
  });

  it('manages templates and fills the editor from one', async () => {
    const created = await form('/t/t1/pohyby/sablony-rozdeleni', {
      nazev: 'Test zálohy',
      mena: 'CZK',
      od: '',
      do: '',
      radku: '2',
      kategorie_0: 'food',
      rezim_0: 'percent',
      hodnota_0: '25',
      kategorie_1: 'house',
      rezim_1: 'remainder',
      hodnota_1: '',
      akce: 'ulozit',
    });
    expect(created.status).toBe(303);
    const list = await (await request('/t/t1/pohyby/sablony-rozdeleni')).text();
    expect(list).toContain('Test zálohy');
    const templateId = await env.DB.prepare(
      "SELECT id FROM split_templates WHERE tenant_id='t1'",
    ).first<string>('id');
    const filled = await form('/t/t1/pohyby/x1/rozdeleni', {
      zaklad: await base('x1'),
      radku: '0',
      sablona: templateId!,
      akce: 'sablona',
    });
    expect(filled.status).toBe(200);
    const html = await filled.text();
    expect(html).toContain('value="150"');
    expect(html).toContain('value="450"');
    expect(await partRows('x1')).toEqual([]);

    const invalid = await form('/t/t1/pohyby/sablony-rozdeleni', {
      nazev: 'Test bez zbytku',
      mena: 'CZK',
      radku: '2',
      kategorie_0: 'food',
      rezim_0: 'percent',
      hodnota_0: '25',
      kategorie_1: 'house',
      rezim_1: 'fixed',
      hodnota_1: '100',
      akce: 'ulozit',
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('zbytek');
  });

  it('lets only the owner edit splits and templates', async () => {
    expect((await request('/t/t1/pohyby/x1/rozdeleni', {}, 'member')).status).toBe(403);
    expect((await request('/t/t1/pohyby/sablony-rozdeleni', {}, 'member')).status).toBe(403);
    expect((await request('/t/t1/pohyby/x1/rozdeleni', {}, 'other')).status).toBe(404);
    expect((await request('/t/t2/pohyby/y1/rozdeleni', {}, 'owner')).status).toBe(404);
    await expect(
      saveSplit(owner('t2'), 'owner', 'x1', [part('food', -40000), part('house', -20000)], ''),
    ).rejects.toThrow(SplitError);
  });
});

describe('review findings', () => {
  const twoLines = {
    name: 'Test šablona',
    currency: 'CZK',
    validFrom: null,
    validTo: null,
    lines: [
      { categoryId: 'food', mode: 'percent' as const, amount: null, percent_bp: 5000, note: null },
      {
        categoryId: 'house',
        mode: 'remainder' as const,
        amount: null,
        percent_bp: null,
        note: null,
      },
    ],
  };

  it('shows the parent payment and part amounts in its currency in the approval preview', async () => {
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name = 'Test 000000-1234567890' WHERE id = 'x1'",
    ).run();
    const id = await proposeApproved(owner(), 'owner', {
      reason: 'Test',
      operations: [
        {
          kind: 'split_transaction',
          transactionId: 'x1',
          parts: [
            { categoryId: 'food', amountMinor: -45000 },
            { categoryId: 'house', amountMinor: -15000 },
          ],
        },
      ],
    });
    const html = await (await request(`/t/t1/zmeny/${id}`)).text();
    expect(html).toContain('Rozdělovaná platba');
    expect(html).toContain('Běžný test');
    expect(html).toContain('Test 000000-1234567890');
    expect(html).toMatch(/600,00\s*CZK/);
    expect(html).toMatch(/450,00\s*CZK/);
    expect(html).not.toContain('>-45000<');

    const preview = await mcp('get_change_set', { changeSetId: id });
    expect(preview.splitPayments).toEqual([
      expect.objectContaining({
        transactionId: 'x1',
        accountName: 'Běžný test',
        bookedAt: '2026-01-05',
        amountMinor: -60000,
        currency: 'CZK',
      }),
    ]);
    expect(JSON.stringify(preview)).not.toContain('1234567890');

    await env.DB.prepare("UPDATE transactions SET booked_at = '2026-01-04' WHERE id = 'x1'").run();
    await expect(decideApproved(owner(), id, 'owner', 'apply')).rejects.toThrow();
    expect(await partRows('x1')).toEqual([]);
  });

  it('rejects intermediate and final editor submits over a state that changed meanwhile', async () => {
    const stale = await base('x1');
    await split('x1', [part('food', -30000), part('house', -30000)]);
    const rows = {
      zaklad: stale,
      radku: '2',
      kategorie_0: 'food',
      castka_0: '500',
      kategorie_1: 'house',
      castka_1: '100',
    };
    for (const akce of ['radky', 'odebrat-1', 'ulozit']) {
      const res = await form('/t/t1/pohyby/x1/rozdeleni', { ...rows, akce });
      expect(res.status).toBe(409);
      const html = await res.text();
      expect(html).toContain('mezitím změnily');
      expect(html).toContain(`value="${escape(await base('x1'))}"`);
    }
    expect((await partRows('x1')).map((r) => r.amount)).toEqual([-30000, -30000]);

    const fresh = await form('/t/t1/pohyby/x1/rozdeleni', {
      ...rows,
      zaklad: await base('x1'),
      akce: 'radky',
    });
    expect(fresh.status).toBe(200);
  });

  it('rejects template submits over a template that changed meanwhile', async () => {
    const { id } = await createTemplate(owner(), 'owner', twoLines);
    const before = (await loadTemplate(owner(), id))!;
    const stale = templateFingerprint(before.template, before.lines);
    await updateTemplate(owner(), 'owner', id, { ...twoLines, name: 'Test jiná' }, stale);
    const data = {
      zaklad: stale,
      nazev: 'Test přepis',
      mena: 'CZK',
      radku: '2',
      kategorie_0: 'food',
      rezim_0: 'percent',
      hodnota_0: '',
      kategorie_1: 'house',
      rezim_1: 'remainder',
      hodnota_1: '',
    };
    for (const akce of ['radky', 'ulozit']) {
      const res = await form(`/t/t1/pohyby/sablony-rozdeleni/${id}`, { ...data, akce });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain('Šablona se mezitím změnila');
    }
    expect(
      await env.DB.prepare('SELECT name FROM split_templates WHERE id = ?1').bind(id).first('name'),
    ).toBe('Test jiná');
  });

  it('combines categoryId with categoryMissing=false instead of overwriting the part filter', async () => {
    await split('x1', [part('food', -40000), part('house', -20000)]);
    const args = { from: '2026-01-01', to: '2026-01-31', categoryId: 'food' };
    const plain = await mcp('summarize_transactions', args);
    const combined = await mcp('summarize_transactions', { ...args, categoryMissing: false });
    expect(plain.totals.expense.totalMinor).toBe(-50000);
    expect(combined.totals.expense.totalMinor).toBe(-50000);
    expect(combined.totals.expense.count).toBe(2);
  });
});
