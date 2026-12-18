import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { proposeDocuments } from '../src/documents/domain';
import { listWarranties } from '../src/documents/warranties';
import { decideApproved } from '../src/mcp/approved-changes';
import { TenantScope, type Module } from '../src/tenancy';

const BASE = 'https://finance.example';
const owner = (modules: Module[] | null = null) =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'Test', role: 'owner', modules });
const actor = { userId: 'owner' };
const propose = (op: Record<string, unknown>) =>
  proposeDocuments(owner(), actor, {
    reason: 'Záruka',
    operations: [{ kind: 'set_document_warranty', documentId: 'd1', ...op }],
  });
const warranties = async () =>
  (
    await env.DB.prepare(
      "SELECT name,item_position AS position,starts_on AS startsOn,ends_on AS endsOn,basis FROM document_warranties WHERE tenant_id='t1' ORDER BY ends_on",
    ).all()
  ).results;

let cookie = '';

beforeEach(async () => {
  await env.DB.batch(
    [
      'document_warranties',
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

describe('document warranties', () => {
  it('defaults the statutory period to 24 months and lists it once approved', async () => {
    const id = await propose({
      name: 'Syntetická pračka',
      itemPosition: 1,
      startsOn: '2026-01-31',
      basis: 'statutory',
    });
    expect(await warranties()).toEqual([]);
    await decideApproved(owner(), id, 'owner', 'apply');
    expect(await warranties()).toEqual([
      {
        name: 'Syntetická pračka',
        position: 1,
        startsOn: '2026-01-31',
        endsOn: '2028-01-31',
        basis: 'statutory',
      },
    ]);
    const list = await listWarranties(owner(), { filter: 'all' }, '2028-01-10');
    expect(list.items).toMatchObject([
      { itemName: 'Syntetické mléko', state: 'ending', documentName: 'Účtenka.pdf' },
    ]);
    expect((await listWarranties(owner(), {}, '2028-02-01')).items).toEqual([]);
    expect((await listWarranties(owner(), { filter: 'all' }, '2028-02-01')).items[0]!.state).toBe(
      'expired',
    );
  });

  it('rejects ambiguous or invalid ends and unknown items', async () => {
    await expect(
      propose({
        name: 'X',
        startsOn: '2026-01-01',
        endsOn: '2027-01-01',
        months: 12,
        basis: 'extended',
      }),
    ).rejects.toThrow(/ne obojím/);
    await expect(propose({ name: 'X', startsOn: '2026-01-01', basis: 'extended' })).rejects.toThrow(
      /zadejte konec/,
    );
    await expect(
      propose({ name: 'X', startsOn: '2026-01-01', endsOn: '2025-12-31', basis: 'document' }),
    ).rejects.toThrow(/po jejím začátku/);
    await expect(
      propose({ name: 'X', startsOn: '2026-02-30', basis: 'statutory' }),
    ).rejects.toThrow(/Neplatné datum/);
    await expect(
      propose({ name: 'X', itemPosition: 9, startsOn: '2026-01-01', basis: 'statutory' }),
    ).rejects.toThrow(/položku 9/);
  });

  it('removes a warranty through an approved set and undo restores it', async () => {
    await decideApproved(
      owner(),
      await propose({
        name: 'Syntetická lednička',
        startsOn: '2026-01-01',
        months: 36,
        basis: 'extended',
      }),
      'owner',
      'apply',
    );
    const [w] = (await env.DB.prepare('SELECT id FROM document_warranties').all<{ id: string }>())
      .results;
    const remove = await proposeDocuments(owner(), actor, {
      reason: 'Konec',
      operations: [{ kind: 'remove_document_warranty', warrantyId: w!.id }],
    });
    await decideApproved(owner(), remove, 'owner', 'apply');
    expect(await warranties()).toEqual([]);
    await decideApproved(owner(), remove, 'owner', 'revert');
    expect(await warranties()).toMatchObject([{ endsOn: '2029-01-01', basis: 'extended' }]);
  });

  it('shows ending warranties in Ke kontrole and the warranties page, hides them without documents', async () => {
    const soon = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    await decideApproved(
      owner(),
      await propose({
        name: 'Syntetická sekačka',
        startsOn: '2026-01-01',
        endsOn: soon,
        basis: 'document',
      }),
      'owner',
      'apply',
    );
    const page = await app.request(
      `${BASE}/t/t1/doklady/zaruky?filtr=ending`,
      { headers: { cookie } },
      env,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Syntetická sekačka');
    expect(html).toContain('Přidat záruku');
    const review = await (
      await app.request(`${BASE}/t/t1/ke-kontrole`, { headers: { cookie } }, env)
    ).text();
    expect(review).toContain('Záruky končící do 30 dnů');
    await env.DB.prepare('UPDATE document_links SET active=0').run();
    expect((await listWarranties(owner(), { filter: 'all' })).items).toEqual([]);
  });

  it('proposes a warranty from the owner form', async () => {
    const res = await app.request(
      `${BASE}/t/t1/doklady/navrh`,
      {
        method: 'POST',
        headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          kind: 'set_document_warranty',
          documentId: 'd1',
          name: 'Syntetická trouba',
          startsOn: '2026-03-01',
          endsOn: '',
          itemPosition: '',
          basis: 'statutory',
          note: '',
        }).toString(),
      },
      env,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/\/zmeny\//);
    const preview = await (
      await app.request(`${BASE}${res.headers.get('location')}`, { headers: { cookie } }, env)
    ).text();
    expect(preview).toContain('Záruka');
    expect(preview).toContain('2028-03-01');
  });

  it('keeps an item warranty attached to the same item when items are replaced', async () => {
    await decideApproved(
      owner(),
      await propose({
        name: 'Syntetické mléko',
        itemPosition: 1,
        startsOn: '2026-01-01',
        basis: 'statutory',
      }),
      'owner',
      'apply',
    );
    const items = (names: string[]) =>
      proposeDocuments(owner(), actor, {
        reason: 'Položky',
        operations: [
          {
            kind: 'set_document_items',
            documentId: 'd1',
            currency: 'CZK',
            items: names.map((name) => ({ name, totalMinor: 100 })),
          },
        ],
      });
    await expect(items(['Syntetické mýdlo', 'Syntetické mléko'])).rejects.toThrow(/položku 1/);
    await expect(items(['Syntetické mléko', 'Syntetické mýdlo'])).resolves.toBeTruthy();
  });

  it('finds documents for a new warranty by name', async () => {
    const hit = await (
      await app.request(`${BASE}/t/t1/doklady/zaruky?doklad=účtenka`, { headers: { cookie } }, env)
    ).text();
    expect(hit).toContain('<option value="d1">');
    const miss = await (
      await app.request(`${BASE}/t/t1/doklady/zaruky?doklad=nic`, { headers: { cookie } }, env)
    ).text();
    expect(miss).toContain('Hledání nenašlo');
  });
});
