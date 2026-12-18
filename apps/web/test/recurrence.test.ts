import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { applyChanges, revertChangeSet } from '../src/changes';
import { sha256Hex } from '../src/crypto';
import { runRecurrenceDetection } from '../src/maintenance';
import { listRecurringSeries } from '../src/mcp/read-recurrence';
import { addMonths } from '../src/reports';
import { DETECTION_DESCRIPTION, detectRecurrence, pragueDate } from '../src/recurrence/run';
import { classifyUnclassified } from '../src/rules';
import { TenantScope } from '../src/tenancy';

const TODAY = '2026-12-15';
const BASE = 'https://finance.example';
const LANDLORD = '000000-1234567890/0100';
const SHOP = '000000-5555555555/0300';

const scope = (tenantId = 't1', role: 'owner' | 'member' = 'owner') =>
  new TenantScope(env.DB, { tenantId, tenantName: tenantId, role, modules: null });

async function insertMoves(
  tenantId: string,
  rows: {
    id: string;
    date: string;
    amount: number;
    party?: string;
    recurrence?: string;
    source?: string | null;
  }[],
  account = `${tenantId}-a`,
) {
  for (let i = 0; i < rows.length; i += 50)
    await env.DB.batch(
      rows.slice(i, i + 50).map((r) =>
        env.DB.prepare(
          `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_account,
             recurrence, recurrence_source) VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8)`,
        ).bind(
          r.id,
          tenantId,
          account,
          r.date,
          r.amount,
          r.party ?? LANDLORD,
          r.recurrence ?? null,
          r.source ?? null,
        ),
      ),
    );
}

const monthly = (prefix: string, count: number, amount = -1500000, start = 2025) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${String(i).padStart(3, '0')}`,
    date: `${start + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-05`,
    amount,
  }));

const rec = async (tenantId = 't1') =>
  Object.fromEntries(
    (
      await env.DB.prepare(
        'SELECT id, recurrence, recurrence_source FROM transactions WHERE tenant_id = ?1 ORDER BY id',
      )
        .bind(tenantId)
        .all<{ id: string; recurrence: string | null; recurrence_source: string | null }>()
    ).results.map((r) => [r.id, [r.recurrence, r.recurrence_source]]),
  );

beforeEach(async () => {
  for (const t of [
    'recurring_series',
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
    'rules',
    'categories',
    'accounts',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'), ('guest', 'g@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["documents"]'), ('t2', 'owner', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number) VALUES
        ('t1-a', 't1', 'Běžný', '0000', '000000-1111111111'), ('t2-a', 't2', 'Běžný', '0000', '000000-2222222222')`,
    ),
  ]);
});

describe('detekce pravidelných plateb v D1', () => {
  it('doplní měsíční řadu auditovanou systémovou sadou a druhý běh nic nemění', async () => {
    await insertMoves('t1', monthly('r', 14));
    const first = await detectRecurrence(scope(), { today: TODAY });
    expect(first).toMatchObject({ examined: 14, changed: 14, pending: 0, series: 1, conflicts: 0 });
    expect(new Set(Object.values(await rec()).map(String))).toEqual(new Set(['monthly,detected']));
    const set = await env.DB.prepare('SELECT source, description, status FROM change_sets').first();
    expect(set).toEqual({
      source: 'system',
      description: DETECTION_DESCRIPTION,
      status: 'applied',
    });
    const audit = await env.DB.prepare(
      "SELECT before, after FROM audit_log WHERE entity_id = 'r000'",
    ).first<{ before: string; after: string }>();
    expect(JSON.parse(audit!.before)).toEqual({ recurrence: null, recurrence_source: null });
    expect(JSON.parse(audit!.after)).toEqual({
      recurrence: 'monthly',
      recurrence_source: 'detected',
    });
    const series = await env.DB.prepare('SELECT * FROM recurring_series').first<
      Record<string, unknown>
    >();
    expect(series).toMatchObject({
      tenant_id: 't1',
      account_id: 't1-a',
      direction: 'out',
      recurrence: 'monthly',
      payments: 14,
      first_booked_at: '2025-01-05',
      last_booked_at: '2026-02-05',
      typical_amount: -1500000,
      status: 'ended',
    });

    const before = await env.DB.prepare(
      'SELECT (SELECT count(*) FROM change_sets) AS sets, (SELECT count(*) FROM audit_log) AS audit, (SELECT updated_at FROM recurring_series) AS updated',
    ).first();
    const second = await detectRecurrence(scope(), { today: TODAY });
    expect(second).toMatchObject({ changed: 0, pending: 0, series: 1 });
    expect(
      await env.DB.prepare(
        'SELECT (SELECT count(*) FROM change_sets) AS sets, (SELECT count(*) FROM audit_log) AS audit, (SELECT updated_at FROM recurring_series) AS updated',
      ).first(),
    ).toEqual(before);
  });

  it('nikdy nepřepíše výslovnou ani starší pravidelnost a nesoulad ukáže jako spor', async () => {
    const rows = monthly('r', 6);
    rows[1] = { ...rows[1]!, recurrence: 'yearly', source: 'explicit' } as (typeof rows)[number];
    rows[2] = { ...rows[2]!, recurrence: 'one_off' } as (typeof rows)[number];
    rows[3] = { ...rows[3]!, recurrence: 'monthly', source: 'explicit' } as (typeof rows)[number];
    await insertMoves('t1', rows);
    const result = await detectRecurrence(scope(), { today: TODAY });
    expect(result).toMatchObject({ changed: 3, conflicts: 2 });
    const r = await rec();
    expect(r.r001).toEqual(['yearly', 'explicit']);
    expect(r.r002).toEqual(['one_off', null]);
    expect(r.r003).toEqual(['monthly', 'explicit']);
    expect(r.r000).toEqual(['monthly', 'detected']);
    expect(await env.DB.prepare('SELECT conflicts FROM recurring_series').first('conflicts')).toBe(
      2,
    );
  });

  it('pozdější ruční, MCP nebo pravidlový zápis označí pravidelnost jako výslovnou', async () => {
    await insertMoves('t1', monthly('r', 4));
    await detectRecurrence(scope(), { today: TODAY });
    await applyChanges(scope(), { source: 'mcp', userId: 'owner' }, [
      { action: 'update', entity: 'transactions', id: 'r000', values: { recurrence: 'quarterly' } },
    ]);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO rules (id, tenant_id, name, conditions, actions) VALUES ('rule', 't1', 'Nájem',
          '{"counterpartyAccount":"${LANDLORD}"}', '{"recurrence":"yearly"}')`,
      ),
    ]);
    await classifyUnclassified(scope(), null);
    const r = await rec();
    expect(r.r000).toEqual(['yearly', 'explicit']);
    expect(r.r001).toEqual(['yearly', 'explicit']);
    const mcp = await env.DB.prepare(
      "SELECT a.after FROM audit_log a JOIN change_sets c ON c.id = a.change_set_id WHERE c.source = 'mcp'",
    ).first<{ after: string }>();
    expect(JSON.parse(mcp!.after)).toEqual({
      recurrence: 'quarterly',
      recurrence_source: 'explicit',
    });
    expect((await detectRecurrence(scope(), { today: TODAY })).changed).toBe(0);
    await expect(
      applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
        {
          action: 'update',
          entity: 'transactions',
          id: 'r002',
          values: { recurrence_source: 'detected' },
        },
      ]),
    ).rejects.toThrow(/cannot be changed/);
  });

  it('naučené pravidlo smí nahradit odhad detekce, ne výslovnou hodnotu', async () => {
    await insertMoves('t1', monthly('r', 3));
    await detectRecurrence(scope(), { today: TODAY });
    await env.DB.prepare(
      `INSERT INTO rules (id, tenant_id, name, conditions, actions, learned) VALUES ('rule', 't1', 'Naučené',
        '{"counterpartyAccount":"${LANDLORD}"}', '{"recurrence":"quarterly"}', 1)`,
    ).run();
    await env.DB.prepare(
      "UPDATE transactions SET recurrence_source = 'explicit' WHERE id = 'r002'",
    ).run();
    await classifyUnclassified(scope(), null);
    const r = await rec();
    expect(r.r000).toEqual(['quarterly', 'explicit']);
    expect(r.r002).toEqual(['monthly', 'explicit']);
  });

  it('vrácení sady detekce obnoví stav a detekce dotčené pohyby už nemění', async () => {
    await insertMoves('t1', monthly('r', 4));
    const { changeSetIds } = await detectRecurrence(scope(), { today: TODAY });
    await revertChangeSet(scope(), changeSetIds[0]!, 'owner');
    expect(new Set(Object.values(await rec()).map(String))).toEqual(new Set([',']));
    await insertMoves('t1', [{ id: 'r004', date: '2025-05-05', amount: -1500000 }]);
    const again = await detectRecurrence(scope(), { today: TODAY });
    expect(again.changed).toBe(1);
    const r = await rec();
    expect(r.r000).toEqual([null, null]);
    expect(r.r004).toEqual(['monthly', 'detected']);
  });

  it('vlastní odhad stáhne, když ho nová data už nepodporují', async () => {
    await insertMoves('t1', monthly('r', 3));
    await detectRecurrence(scope(), { today: TODAY });
    await env.DB.prepare(
      "UPDATE transactions SET type = 'internal_transfer' WHERE id = 'r001'",
    ).run();
    const result = await detectRecurrence(scope(), { today: TODAY });
    expect(result.changed).toBe(3);
    expect(new Set(Object.values(await rec()).map(String))).toEqual(new Set([',']));
    expect(await env.DB.prepare('SELECT count(*) AS n FROM recurring_series').first('n')).toBe(0);
  });

  it('nemíchá rodiny: data jiné rodiny nejsou důkazem ani se nemění', async () => {
    await insertMoves('t1', monthly('a', 2));
    await insertMoves(
      't2',
      monthly('b', 2).map((r, i) => ({ ...r, date: `2025-0${i + 3}-05` })),
      't2-a',
    );
    await insertMoves(
      't2',
      monthly('c', 4).map((r) => ({ ...r, party: SHOP })),
      't2-a',
    );
    const result = await detectRecurrence(scope('t1'), { today: TODAY });
    expect(result).toMatchObject({ examined: 2, changed: 0, series: 0 });
    expect(new Set(Object.values(await rec('t2')).map(String))).toEqual(new Set([',']));
    await detectRecurrence(scope('t2'), { today: TODAY });
    expect(
      (await env.DB.prepare('SELECT tenant_id, payments FROM recurring_series').all()).results,
    ).toEqual([{ tenant_id: 't2', payments: 4 }]);
    expect(new Set(Object.values(await rec('t1')).map(String))).toEqual(new Set([',']));
  });

  it('velkou historii čte po stránkách a zapisuje v omezených dávkách, další běhy ji dorovnají', async () => {
    const rows = Array.from({ length: 40 }, (_, p) =>
      monthly(`p${String(p).padStart(2, '0')}-`, 36, -10000 - p * 1000, 2023).map((r) => ({
        ...r,
        party: `000000-${String(1000000000 + p)}/0100`,
      })),
    ).flat();
    await insertMoves('t1', rows);
    const first = await detectRecurrence(scope(), { today: TODAY, maxChanges: 500, pageSize: 300 });
    expect(first).toMatchObject({ examined: 1440, changed: 500, pending: 940, series: 40 });
    expect(first.changeSetIds).toHaveLength(3);
    const sizes = (
      await env.DB.prepare(
        "SELECT count(*) AS n FROM audit_log WHERE entity = 'transactions' GROUP BY change_set_id ORDER BY n",
      ).all<{ n: number }>()
    ).results.map((r) => r.n);
    expect(sizes).toEqual([100, 200, 200]);
    const split = await env.DB.prepare(
      `SELECT (SELECT min(booked_at) FROM transactions WHERE recurrence IS NOT NULL) AS marked,
              (SELECT max(booked_at) FROM transactions WHERE recurrence IS NULL) AS unmarked`,
    ).first<{ marked: string; unmarked: string }>();
    expect(split!.marked >= split!.unmarked).toBe(true);
    let pending = first.pending;
    for (let i = 0; i < 3 && pending; i++)
      pending = (await detectRecurrence(scope(), { today: TODAY, maxChanges: 500, pageSize: 300 }))
        .pending;
    expect(pending).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM transactions WHERE recurrence = 'monthly' AND recurrence_source = 'detected'",
      ).first('n'),
    ).toBe(1440);
  });

  it('noční běh vynechá archivovanou rodinu', async () => {
    await insertMoves('t1', monthly('r', 3));
    await insertMoves('t2', monthly('s', 3), 't2-a');
    await env.DB.prepare(
      "UPDATE tenants SET archived_at = '2026-01-01T00:00:00Z' WHERE id = 't2'",
    ).run();
    const result = await runRecurrenceDetection(env, TODAY);
    expect(Object.keys(result)).toEqual(['t1']);
    expect(new Set(Object.values(await rec('t2')).map(String))).toEqual(new Set([',']));
  });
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
const get = async (path: string, user: string) =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (path: string, form: [string, string][], user: string) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );

describe('stránka Pravidelné platby', () => {
  beforeEach(async () => {
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name = 'Pronajímatel Vzor' WHERE tenant_id = 't1'",
    ).run();
  });

  it('ukáže řadu s upozorněním a vlastníkovi i nastavení; host bez pohybů nemá přístup', async () => {
    await insertMoves('t1', [
      ...monthly('r', 6, -19900, 2026),
      { id: 'r100', date: '2026-07-05', amount: -24900 },
    ]);
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name = 'Pronajímatel <Vzor>' WHERE tenant_id = 't1'",
    ).run();
    await detectRecurrence(scope(), { today: '2026-07-20' });
    const owner = await (await get('/t/t1/pravidelne-platby', 'owner')).text();
    expect(owner).toContain('Pronajímatel &#60;Vzor&#62;');
    expect(owner).toContain('Nutné náklady');
    expect(owner).toContain('poslední platba měla jinou částku');
    expect(owner).toContain('Kategorie mimo nutné náklady');
    expect(owner).toContain('Výjimky z pravidla jednorázových plateb');
    const member = await get('/t/t1/pravidelne-platby', 'member');
    expect(member.status).toBe(200);
    const html = await member.text();
    expect(html).toContain('Pronajímatel &#60;Vzor&#62;');
    expect(html).not.toContain('Uložit výjimky');
    expect((await get('/t/t1/pravidelne-platby?mesic=1999-01', 'member')).status).toBe(400);
    expect((await get('/t/t1/pravidelne-platby', 'guest')).status).toBe(403);
    expect((await post('/t/t1/pravidelne-platby/prepocet', [], 'member')).status).toBe(403);
    const overview = await (await get('/t/t1/', 'owner')).text();
    expect(overview).toContain('1 pravidelná platba má novou částku');
  });

  it('vlastník nastaví výjimku auditovanou sadou, přepočet ji použije a změnu lze vrátit', async () => {
    await env.DB.prepare(
      "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('food', 't1', 'Jídlo', 'expense'), ('rent', 't1', 'Bydlení', 'expense')",
    ).run();
    const year = Array.from({ length: 12 }, (_, i) => ({
      id: `f${i}`,
      date: `2025-${String(i + 1).padStart(2, '0')}-${String(3 + i).padStart(2, '0')}`,
      amount: -1000 - i * 777,
      party: `000000-${String(2000000000 + i)}/0100`,
    }));
    await insertMoves('t1', year);
    await env.DB.prepare("UPDATE transactions SET category_id = 'food' WHERE id = 'f0'").run();
    const saved = await post(
      '/t/t1/pravidelne-platby/vyjimky',
      [
        ['id', 'food'],
        ['was', '0'],
        ['id', 'rent'],
        ['was', '0'],
        ['on', 'food'],
      ],
      'owner',
    );
    expect(saved.status).toBe(303);
    expect(
      (await env.DB.prepare('SELECT id, recurrence_exempt FROM categories ORDER BY id').all())
        .results,
    ).toEqual([
      { id: 'food', recurrence_exempt: 1 },
      { id: 'rent', recurrence_exempt: 0 },
    ]);
    const set = await env.DB.prepare(
      "SELECT id, source FROM change_sets WHERE description LIKE 'Změna výjimek%'",
    ).first<{ id: string; source: string }>();
    expect(set!.source).toBe('ui');
    expect((await post('/t/t1/pravidelne-platby/prepocet', [], 'owner')).status).toBe(303);
    const r = await rec();
    expect(r.f0).toEqual(['irregular', 'detected']);
    expect(r.f1).toEqual(['one_off', 'detected']);
    expect(
      (await post(`/t/t1/pravidelne-platby/vyjimky/${set!.id}/vratit`, [], 'owner')).status,
    ).toBe(303);
    expect(
      await env.DB.prepare("SELECT recurrence_exempt FROM categories WHERE id = 'food'").first(
        'recurrence_exempt',
      ),
    ).toBe(0);
    await detectRecurrence(scope(), { today: TODAY });
    expect((await rec()).f0).toEqual(['one_off', 'detected']);
  });

  it('MCP nástroj vrací řady jen dané rodiny s maskovatelnými poli', async () => {
    await insertMoves('t1', monthly('r', 3));
    await insertMoves('t2', monthly('s', 3), 't2-a');
    await detectRecurrence(scope('t1'), { today: TODAY });
    await detectRecurrence(scope('t2'), { today: TODAY });
    const out = (await listRecurringSeries.run(
      { status: 'ended' },
      { tenant: scope('t1', 'member'), userId: 'member', connectionId: 'c' },
    )) as { items: Record<string, unknown>[] };
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      accountId: 't1-a',
      recurrence: 'monthly',
      typicalAmountMinor: -1500000,
      counterpartyAccount: LANDLORD,
      amountChanged: false,
    });
  });
});

describe('měsíční náklady na stránce Pravidelné platby', () => {
  const today = pragueDate();
  const month = today.slice(0, 7);
  const day = (offset: number, d = '05') => `${addMonths(month, offset)}-${d}`;

  async function series(
    id: string,
    o: {
      party: string | null;
      name: string;
      amount: number;
      last: string;
      recurrence?: string;
      type?: string;
      category?: string | null;
      status?: string;
      vs?: string | null;
    },
  ) {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_account,
           counterparty_name, vs, type, category_id) VALUES (?1, 't1', 't1-a', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(
        `${id}-tx`,
        o.last,
        o.amount,
        o.party,
        o.name,
        o.vs ?? null,
        o.type ?? 'expense',
        o.category ?? null,
      ),
      env.DB.prepare(
        `INSERT INTO recurring_series (tenant_id, id, account_id, direction, currency, counterparty_key, counterparty_name,
           counterparty_account, vs, recurrence, payments, first_booked_at, last_booked_at, next_expected_at,
           typical_amount, last_amount, status, transaction_ids)
         VALUES ('t1', ?1, 't1-a', 'out', 'CZK', ?2, ?3, ?4, ?5, ?6, 3, ?7, ?7, ?7, ?8, ?8, ?9, json_array(?10))`,
      ).bind(
        id,
        `account:${o.party ?? id}`,
        o.name,
        o.party,
        o.vs ?? null,
        o.recurrence ?? 'monthly',
        o.last,
        o.amount,
        o.status ?? 'active',
        `${id}-tx`,
      ),
    ]);
  }

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO categories (id, tenant_id, name, kind, parent_id) VALUES ('home', 't1', 'Bydlení', 'expense', NULL),
          ('svj', 't1', 'Správa', 'expense', 'home'), ('gifts', 't1', 'Dary', 'expense', NULL),
          ('charity', 't1', 'Charita', 'expense', 'gifts'), ('inv', 't1', 'Fondy', 'investment', NULL)`,
      ),
      env.DB.prepare(
        "INSERT INTO accounts (id, tenant_id, name, bank_code, number) VALUES ('t1-b', 't1', 'Spořicí', '0000', '000000-3333333333')",
      ),
    ]);
    await series('rent', {
      party: LANDLORD,
      name: 'Správa domu',
      amount: -1500000,
      last: day(-1),
      category: 'svj',
    });
    await series('gift', {
      party: '000000-9999999999/0300',
      name: 'Nadace Vzor',
      amount: -50000,
      last: day(-1, '08'),
      category: 'charity',
    });
    await series('fund', {
      party: '000000-8888888888/2010',
      name: 'Fond Vzor',
      amount: -300000,
      last: day(-1, '10'),
      type: 'investment',
      category: 'inv',
    });
    await series('own', {
      party: '000000-3333333333/0000',
      name: 'Na spořicí',
      amount: -1000000,
      last: day(-1),
    });
    await series('card', { party: null, name: 'Obchod Vzor', amount: -99000, last: day(-1) });
    await series('yearly', {
      party: '000000-7777777777/0100',
      name: 'Pojišťovna Vzor',
      amount: -1200000,
      last: day(-11, '15'),
      recurrence: 'yearly',
      category: 'svj',
    });
    await series('old', {
      party: '000000-6666666666/0100',
      name: 'Skončená Vzor',
      amount: -70000,
      last: day(-30),
      status: 'ended',
    });
  });

  it('sečte nutné náklady, spoření a dary; vlastní účet, kartu a skončené řady vynechá', async () => {
    const html = await (await get('/t/t1/pravidelne-platby', 'member')).text();
    expect(html).toContain('Správa domu');
    expect(html).toContain('Nadace Vzor');
    expect(html).toContain('Fond Vzor');
    expect(html).not.toContain('Skončená Vzor');
    // Bez označení kategorie jsou dary v nutných nákladech: 15 000 + 500 Kč.
    expect(html).toContain('Nutné náklady: 15\u00a0500 Kč');
    expect(html).toContain('Spoření a investice: 3\u00a0000 Kč');
    expect(html).toContain('převod na vlastní účet');
    expect(html).toContain('platba bez čísla protiúčtu (karta)');
    // Roční platba je celou částkou až v měsíci, kdy odchází.
    expect(html).not.toContain('Pojišťovna Vzor</td>');
    const next = await (
      await get(`/t/t1/pravidelne-platby?mesic=${addMonths(month, 1)}`, 'member')
    ).text();
    expect(next).toContain('Pojišťovna Vzor');
    expect(next).toContain('Nutné náklady: 27\u00a0500 Kč');
  });

  it('vlastník označí kategorii mimo nutné náklady auditovanou sadou s podkategoriemi a vrátí ji', async () => {
    expect(
      (
        await post(
          '/t/t1/pravidelne-platby/mimo-nutne',
          [
            ['id', 'gifts'],
            ['was', '0'],
            ['id', 'home'],
            ['was', '0'],
            ['on', 'gifts'],
          ],
          'owner',
        )
      ).status,
    ).toBe(303);
    expect(
      (
        await post(
          '/t/t1/pravidelne-platby/mimo-nutne',
          [
            ['id', 'gifts'],
            ['was', '0'],
          ],
          'member',
        )
      ).status,
    ).toBe(403);
    const html = await (await get('/t/t1/pravidelne-platby', 'owner')).text();
    expect(html).toContain('Nutné náklady: 15\u00a0000 Kč');
    expect(html).toContain('Dary a další mimo nutné náklady: 500 Kč');
    expect(html).toContain('Celkem odchází');
    expect(html).toContain('18\u00a0500 Kč');
    const set = await env.DB.prepare(
      "SELECT id, source FROM change_sets WHERE description = 'Změna kategorií mimo nutné náklady'",
    ).first<{ id: string; source: string }>();
    expect(set!.source).toBe('ui');
    expect(
      (await post(`/t/t1/pravidelne-platby/mimo-nutne/${set!.id}/vratit`, [], 'owner')).status,
    ).toBe(303);
    expect(
      await env.DB.prepare("SELECT optional_cost FROM categories WHERE id = 'gifts'").first(
        'optional_cost',
      ),
    ).toBe(0);
  });
});
