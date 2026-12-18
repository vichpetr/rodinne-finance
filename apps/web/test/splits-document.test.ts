import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { decideApproved, proposeApproved } from '../src/mcp/approved-changes';
import { loadSplitTx, partsOf, splitFingerprint } from '../src/splits/domain';
import { partsFromItems, type DocumentItemRow } from '../src/splits/document';
import { SplitError } from '../src/splits/template';
import { TenantScope, type Module } from '../src/tenancy';

const BASE = 'https://finance.example';
const owner = (modules: Module[] | null = null) =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'Test', role: 'owner', modules });
let cookie = '';

const item = (
  position: number,
  total: number,
  kind = 'item',
  name = `Syntetická položka ${position}`,
): DocumentItemRow => ({ position, name, total, currency: 'CZK', kind });
const parts = async () =>
  (
    await env.DB.prepare(
      "SELECT amount, category_id AS category FROM transaction_splits WHERE tenant_id='t1' AND transaction_id='x1' ORDER BY position",
    ).all()
  ).results;

beforeEach(async () => {
  await env.DB.batch(
    [
      'transaction_splits',
      'document_items',
      'document_links',
      'documents',
      'document_uploads',
      'audit_log',
      'change_sets',
      'rule_suggestions',
      'transactions',
      'categories',
      'accounts',
      'memberships',
      'sessions',
      'tenants',
      'users',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  const sha = 'a'.repeat(64);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test')"),
    env.DB.prepare(
      "INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL)",
    ),
    env.DB.prepare("INSERT INTO accounts(id,tenant_id,name) VALUES('a1','t1','Běžný test')"),
    env.DB.prepare(
      `INSERT INTO categories(id,tenant_id,name,kind,direction,archived) VALUES
       ('misc','t1','Různé','expense','both',0),('food','t1','Potraviny','expense','expense',0),
       ('drug','t1','Drogerie','expense','expense',0),('ship','t1','Doprava','expense','expense',0),
       ('tipc','t1','Spropitné','expense','expense',0)`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,category_id,type,counterparty_name)
       VALUES('x1','t1','a1','x1','2026-01-05',-100000,'misc','expense','Test obchod')`,
    ),
    env.DB.prepare(
      `INSERT INTO document_uploads(tenant_id,id,user_id,client_id,name,expected_hash,size,next_part,state,mime,document_id,expires_at)
       VALUES('t1','u1','owner','c1','Účtenka.pdf',?1,10,1,'verified','application/pdf','d1','2999-01-01')`,
    ).bind(sha),
    env.DB.prepare(
      "INSERT INTO documents(tenant_id,id,upload_id,name,sha256,size,mime) VALUES('t1','d1','u1','Účtenka.pdf',?1,10,'application/pdf')",
    ).bind(sha),
    env.DB.prepare(
      "INSERT INTO document_links(tenant_id,id,document_id,transaction_id,active) VALUES('t1','l1','d1','x1',1)",
    ),
    env.DB.prepare(
      `INSERT INTO document_items(tenant_id,id,document_id,position,name,total,currency,kind,source) VALUES
       ('t1','i1','d1',1,'Syntetické mléko',60000,'CZK','item','mcp'),
       ('t1','i2','d1',2,'Syntetické mýdlo',30000,'CZK','item','mcp'),
       ('t1','i3','d1',3,'Sleva',-10000,'CZK','discount','mcp'),
       ('t1','i4','d1',4,'Doprava',15000,'CZK','delivery','mcp'),
       ('t1','i5','d1',5,'Spropitné',5000,'CZK','tip','mcp')`,
    ),
  ]);
  const token = crypto.randomUUID();
  cookie = `__Host-session=${token}`;
  await env.DB.prepare(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
  )
    .bind(await sha256Hex(token))
    .run();
});

describe('parts from document items', () => {
  const tx = { amount: -100000, currency: 'CZK' };
  const cats = (food: number[], drug: number[]) =>
    new Map([...food.map((p) => [p, 'food'] as const), ...drug.map((p) => [p, 'drug'] as const)]);

  it('spreads the discount by goods and keeps tip and delivery in their own categories', () => {
    expect(
      partsFromItems(
        tx,
        [
          item(1, 60000),
          item(2, 30000),
          item(3, -10000, 'discount'),
          item(4, 15000, 'delivery'),
          item(5, 5000, 'tip'),
        ],
        { itemCategories: cats([1], [2]), kindCategories: { delivery: 'ship', tip: 'tipc' } },
      ).map((p) => [p.categoryId, p.amount]),
    ).toEqual([
      ['food', -53333],
      ['drug', -26667],
      ['ship', -15000],
      ['tipc', -5000],
    ]);
  });

  it('gives rounding remainders to the largest fractions and never estimates', () => {
    const r = partsFromItems(
      { amount: -298, currency: 'CZK' },
      [item(1, 100), item(2, 100), item(3, 100), item(4, -2, 'discount')],
      {
        itemCategories: new Map([
          [1, 'food'],
          [2, 'drug'],
          [3, 'ship'],
        ]),
        kindCategories: {},
      },
    );
    expect(r.map((p) => p.amount)).toEqual([-99, -99, -100]);
    expect(r.reduce((s, p) => s + p.amount, 0)).toBe(-298);
  });

  it('refuses mismatched totals, missing categories, one category and other currencies', () => {
    const run =
      (items: DocumentItemRow[], food: number[], drug: number[], kinds = {}) =>
      () =>
        partsFromItems(tx, items, { itemCategories: cats(food, drug), kindCategories: kinds });
    expect(run([item(1, 60000), item(2, 30000)], [1], [2])).toThrow(/neshoduje/);
    expect(run([item(1, 60000), item(2, 40000)], [1], [])).toThrow(/položky 2/);
    expect(run([item(1, 60000), item(2, 40000)], [1, 2], [])).toThrow(/jedné kategorii/);
    expect(run([item(1, 90000), item(2, 10000, 'tip')], [1], [])).toThrow(/spropitné/);
    expect(run([{ ...item(1, 60000), currency: 'EUR' }, item(2, 40000)], [1], [2])).toThrow(
      SplitError,
    );
    expect(
      run([item(1, 60000), item(2, 140000), item(3, -100000, 'discount')], [1], [2]),
    ).not.toThrow();
  });
});

describe('document split writers', () => {
  const fromDocument = {
    documentId: 'd1',
    items: [
      { position: 1, categoryId: 'food' },
      { position: 2, categoryId: 'drug' },
    ],
    deliveryCategoryId: 'ship',
    tipCategoryId: 'tipc',
  };

  it('proposes a split from items over MCP that only applies after approval', async () => {
    const id = await proposeApproved(owner(), 'owner', {
      reason: 'Rozpad účtenky',
      operations: [{ kind: 'split_transaction', transactionId: 'x1', fromDocument }],
    });
    expect(await parts()).toEqual([]);
    await decideApproved(owner(), id, 'owner', 'apply');
    expect(await parts()).toEqual([
      { amount: -53333, category: 'food' },
      { amount: -26667, category: 'drug' },
      { amount: -15000, category: 'ship' },
      { amount: -5000, category: 'tipc' },
    ]);
    await expect(
      proposeApproved(owner(['transactions']), 'owner', {
        reason: 'Bez dokladů',
        operations: [{ kind: 'split_transaction', transactionId: 'x1', fromDocument }],
      }),
    ).rejects.toThrow();
    await env.DB.prepare("UPDATE document_links SET active=0 WHERE id='l1'").run();
    await expect(
      proposeApproved(owner(), 'owner', {
        reason: 'Odpojený doklad',
        operations: [{ kind: 'split_transaction', transactionId: 'x1', fromDocument }],
      }),
    ).rejects.toThrow(/není na tento pohyb vázaný/);
  });

  it('prefills the editor from the document and saves only on confirmation', async () => {
    const tx = (await loadSplitTx(owner(), 'x1'))!;
    const zaklad = splitFingerprint(tx, (await partsOf(owner(), ['x1'])).get('x1') ?? []);
    const page = await (
      await app.request(`${BASE}/t/t1/pohyby/x1/rozdeleni`, { headers: { cookie } }, env)
    ).text();
    expect(page).toContain('Rozdělit podle položek dokladu');
    expect(page).toContain('Syntetické mýdlo');
    const res = await app.request(
      `${BASE}/t/t1/pohyby/x1/rozdeleni`,
      {
        method: 'POST',
        headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          zaklad,
          radku: '0',
          doklad: 'd1',
          dkat_1: 'food',
          dkat_2: 'drug',
          dextra_delivery: 'ship',
          dextra_tip: 'tipc',
          akce: 'doklad',
        }).toString(),
      },
      env,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('spočtené z položek dokladu');
    expect(html).toContain('value="533,33"');
    expect(await parts()).toEqual([]);
  });
});
