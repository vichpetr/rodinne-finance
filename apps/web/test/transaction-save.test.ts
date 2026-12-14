import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { archiveLegacyCategory } from './helpers/legacy-categories';
import { sha256Hex } from '../src/crypto';
import { TenantScope } from '../src/tenancy';
import { applyTransactionSave, revertChangeSet } from '../src/changes';
import {
  parseSave,
  readSaveSnapshot,
  saveTransaction,
  type SaveInput,
} from '../src/transaction-save';

const BASE = 'https://finance.example';
let cookie: string;
const scope = () =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'Test', role: 'owner', modules: null });
function key(time = Date.now()) {
  const h = Math.floor(time).toString(16).padStart(12, '0');
  return (
    h.slice(0, 8) +
    '-' +
    h.slice(8) +
    '-7' +
    crypto.randomUUID().slice(1, 4) +
    '-8' +
    crypto.randomUUID().slice(1, 4) +
    '-' +
    crypto.randomUUID().slice(-12)
  );
}
async function input(
  patch: SaveInput['patch'] = { category_id: 'food' },
  id = 'x1',
): Promise<SaveInput> {
  return { requestId: key(), userId: 'owner', base: (await readSaveSnapshot(scope(), id))!, patch };
}
async function post(body: unknown, id = 'x1', headers: Record<string, string> = {}) {
  return app.request(
    `${BASE}/t/t1/pohyby/${id}/ulozit`,
    {
      method: 'POST',
      headers: { cookie, origin: BASE, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    env,
  );
}
async function counts() {
  return env.DB.prepare(
    'SELECT (SELECT count(*) FROM change_sets) sets,(SELECT count(*) FROM audit_log) audit,(SELECT count(*) FROM transaction_save_receipts) receipts',
  ).first();
}
beforeEach(async () => {
  await env.DB.batch(
    [
      'audit_log',
      'change_sets',
      'rule_suggestions',
      'transactions',
      'statements',
      'rules',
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
      "INSERT INTO users(id,email) VALUES('owner','owner@example.com'),('member','member@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test'),('t2','Other')"),
    env.DB.prepare(
      "INSERT INTO memberships(tenant_id,user_id,role) VALUES('t1','owner','owner'),('t1','member','member')",
    ),
    env.DB.prepare("INSERT INTO accounts(id,tenant_id,name) VALUES('a1','t1','Test')"),
    env.DB.prepare(
      "INSERT INTO persons(id,tenant_id,name) VALUES('p1','t1','Osoba Test'),('p2','t1','Jiná Test')",
    ),
    env.DB.prepare(
      "INSERT INTO categories(id,tenant_id,name,kind) VALUES('food','t1','Jídlo','expense'),('other','t1','Jiné','expense'),('foreign','t2','Jiné','expense')",
    ),
    env.DB.prepare(
      "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,counterparty_name,vs) VALUES('x1','t1','a1','x1','2026-01-01',-10000,'Test obchod','00042'),('x2','t1','a1','x2','2026-01-02',-20000,'Test obchod','42')",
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
describe('atomic transaction autosave', () => {
  it('acknowledges audit+learning, retries one request once, and preserves unrelated columns', async () => {
    const body = await input();
    const first = await post(body);
    expect(first.status).toBe(200);
    const ack = await first.json<Record<string, unknown>>();
    expect(ack).toMatchObject({
      ok: true,
      saved: { category_id: 'food', type: 'expense', classified_by: 'user' },
    });
    const before = await counts();
    expect(await (await post(body)).json()).toEqual(ack);
    expect(await counts()).toEqual(before);
    expect(
      await env.DB.prepare("SELECT amount,vs FROM transactions WHERE id='x1'").first(),
    ).toEqual({ amount: -10000, vs: '00042' });
    expect(
      await env.DB.prepare('SELECT confirmations FROM rule_suggestions').first('confirmations'),
    ).toBe(1);
    await post(await input({ category_id: 'food' }, 'x2'), 'x2');
    expect(await env.DB.prepare('SELECT status FROM rule_suggestions').first('status')).toBe(
      'accepted',
    );
  });
  it('genuine stale window conflicts, and cannot reuse key for a different payload or row', async () => {
    const body = await input();
    const stale = { ...body, requestId: key(), patch: { category_id: 'other' } };
    await post(body);
    const before = await counts();
    expect((await post(stale)).status).toBe(409);
    expect((await post({ ...body, patch: { category_id: 'other' } })).status).toBe(409);
    expect((await post(body, 'x2')).status).toBe(409);
    expect(await counts()).toEqual(before);
  });
  it('replans once after a learning race between similar rows', async () => {
    const results = await Promise.all([
      post(await input({ category_id: 'food' }, 'x1'), 'x1'),
      post(await input({ category_id: 'food' }, 'x2'), 'x2'),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(
      await env.DB.prepare("SELECT count(*) n FROM audit_log WHERE entity='transactions'").first(
        'n',
      ),
    ).toBe(2);
    expect(
      await env.DB.prepare('SELECT confirmations,status FROM rule_suggestions').first(),
    ).toEqual({ confirmations: 2, status: 'accepted' });
    expect(await env.DB.prepare('SELECT count(*) n FROM rules').first('n')).toBe(1);
  });
  it('coalesces concurrent identical requests and atomically rejects another stale edit', async () => {
    const body = await input();
    const results = await Promise.all([post(body), post(body)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(
      await env.DB.prepare("SELECT count(*) n FROM audit_log WHERE entity='transactions'").first(
        'n',
      ),
    ).toBe(1);
    const next = await input({ category_id: 'other' });
    const pair = await Promise.all([
      post(next),
      post({ ...next, requestId: key(), patch: { category_id: null } }),
    ]);
    expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  });
  it('no-op and preserved archived/inactive selections have no audit or learning', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE transactions SET category_id='food',person_id='p1',type='extraordinary',classified_by='import' WHERE id='x1'",
      ),
      env.DB.prepare("UPDATE persons SET active=0 WHERE id='p1'"),
    ]);
    await archiveLegacyCategory(env.DB, 't1', 'food');
    expect((await post(await input({ category_id: 'food' }))).status).toBe(200);
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 1 });
    expect(await readSaveSnapshot(scope(), 'x1')).toMatchObject({
      category_id: 'food',
      person_id: 'p1',
      type: 'extraordinary',
      classified_by: 'import',
    });
    const html = await (
      await app.request(`${BASE}/t/t1/pohyby`, { headers: { cookie } }, env)
    ).text();
    expect(html).toContain('value="food" selected');
    expect(html).toContain('(archivovaná)');
    expect(html).not.toContain('>Uložit</button>');
  });
  it('rejects a person patch from an older client with a clear error and no writes', async () => {
    await env.DB.prepare("UPDATE transactions SET person_id='p1' WHERE id='x1'").run();
    const base = (await readSaveSnapshot(scope(), 'x1'))!;
    for (const patch of [
      { person_id: 'p2' },
      { person_id: null },
      { category_id: 'food', person_id: 'p2' },
    ]) {
      const res = await post({ requestId: key(), userId: 'owner', base, patch });
      expect(res.status).toBe(400);
      expect((await res.json<{ error: string }>()).error).toContain('určuje ji vlastník účtu');
    }
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 0 });
    expect(await readSaveSnapshot(scope(), 'x1')).toMatchObject({
      category_id: null,
      person_id: 'p1',
    });
    await expect(
      applyTransactionSave(
        scope(),
        'owner',
        [{ entity: 'transactions', action: 'update', id: 'x1', values: { person_id: 'p2' } }],
        [{ entity: 'transactions', id: 'x1', values: base }],
        {
          requestId: key(),
          transactionId: 'x1',
          hash: 'test',
          requestedAt: Date.now(),
          result: {},
        },
      ),
    ).rejects.toThrow('derived from the account owner');
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 0 });
  });
  it('validates changed fields only and rejects unknown fields, foreign references, bad bodies', async () => {
    expect((await post(await input({ category_id: 'foreign' }))).status).toBe(400);
    expect((await post({ ...(await input()), patch: { amount: 50 } })).status).toBe(400);
    expect((await post({ ...(await input()), base: {} })).status).toBe(400);
    expect((await post(await input(), 'absent')).status).toBe(404);
    expect((await post({ ...(await input()), padding: 'x'.repeat(9000) })).status).not.toBe(200);
    expect(() =>
      parseSave({ ...{ requestId: key(), userId: 'owner' }, base: {}, patch: {} }),
    ).toThrow();
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 0 });
  });
  it('requires current auth/owner, expected login and explicit same origin even with JSON', async () => {
    const body = await input();
    expect((await post(body, 'x1', { origin: 'https://elsewhere.test' })).status).toBe(403);
    expect((await post(body, 'x1', { origin: '' })).status).toBe(403);
    expect((await post(body, 'x1', { cookie: '' })).status).toBe(401);
    expect((await post({ ...body, userId: 'member' })).status).toBe(403);
    await post(body);
    await env.DB.prepare("UPDATE memberships SET role='member' WHERE user_id='owner'").run();
    expect((await post(body)).status).toBe(403);
    await env.DB.prepare("UPDATE memberships SET role='owner' WHERE user_id='owner'").run();
    await env.DB.prepare("UPDATE users SET disabled=1 WHERE id='owner'").run();
    expect((await post(body)).status).toBe(401);
  });
  it.each(['demotion', 'disabled', 'row', 'reference'])(
    'batch guards roll back receipts, audit and evidence on race: %s',
    async (race) => {
      const base = await input();
      const tenant = scope();
      const batch = tenant.batch.bind(tenant);
      let intercepted = false;
      vi.spyOn(tenant, 'batch').mockImplementation(async (statements) => {
        if (!intercepted && statements.length > 1) {
          intercepted = true;
          await env.DB.prepare(
            race === 'demotion'
              ? "UPDATE memberships SET role='member' WHERE user_id='owner'"
              : race === 'disabled'
                ? "UPDATE users SET disabled=1 WHERE id='owner'"
                : race === 'reference'
                  ? "UPDATE categories SET archived=1 WHERE id='food'"
                  : "UPDATE transactions SET person_id='p2' WHERE id='x1'",
          ).run();
        }
        return batch(statements);
      });
      await expect(saveTransaction(tenant, 'owner', 'x1', base)).rejects.toThrow();
      expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 0 });
      expect(await env.DB.prepare('SELECT count(*) FROM rule_suggestions').first('count(*)')).toBe(
        0,
      );
    },
  );
  it('receipt replay after undo reports historical saved vs current, never reapplies; pruned old key expires', async () => {
    const body = await input();
    const result = await (await post(body)).json<{ changeSetId: string }>();
    await revertChangeSet(scope(), result.changeSetId, 'owner');
    const before = await counts();
    const replay = await (await post(body)).json<{ saved: unknown; current: unknown }>();
    expect(replay.saved).not.toEqual(replay.current);
    expect(await counts()).toEqual(before);
    await env.DB.prepare('DELETE FROM transaction_save_receipts').run();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 3600000);
    try {
      expect((await post(body)).status).toBe(409);
    } finally {
      now.mockRestore();
    }
    expect(await counts()).toEqual({ ...before, receipts: 0 });
  });
  it('enforces expiry inside D1 batch even when caller bypasses preflight', async () => {
    await expect(
      applyTransactionSave(
        scope(),
        'owner',
        [{ entity: 'transactions', action: 'update', id: 'x1', values: { category_id: 'food' } }],
        [{ entity: 'transactions', id: 'x1', values: (await readSaveSnapshot(scope(), 'x1'))! }],
        {
          requestId: key(Date.now() - 25 * 3600000),
          transactionId: 'x1',
          hash: 'test',
          requestedAt: Date.now() - 25 * 3600000,
          result: {},
        },
      ),
    ).rejects.toThrow();
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 0 });
  });
  it('keeps unrelated system FX changes and recurrence protected by the client base', async () => {
    const body = await input({ category_id: 'food' });
    await env.DB.prepare("UPDATE transactions SET amount_czk=9999 WHERE id='x1'").run();
    expect((await post(body)).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT amount_czk FROM transactions WHERE id='x1'").first('amount_czk'),
    ).toBe(9999);
    const stale = await input({ category_id: 'other' });
    await env.DB.prepare("UPDATE transactions SET recurrence='monthly' WHERE id='x1'").run();
    expect((await post(stale)).status).toBe(409);
  });
  it('does not expose or mutate a foreign family through the route', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO accounts(id,tenant_id,name) VALUES('b1','t2','Foreign')"),
      env.DB.prepare(
        "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount) VALUES('foreign-tx','t2','b1','f','2026-01-01',-100)",
      ),
    ]);
    expect((await post(await input(), 'foreign-tx')).status).toBe(404);
    const body = await input();
    expect(
      (
        await app.request(
          `${BASE}/t/t2/pohyby/foreign-tx/ulozit`,
          {
            method: 'POST',
            headers: { cookie, origin: BASE, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
          env,
        )
      ).status,
    ).toBe(404);
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 0 });
  });
  it('does not mislabel a D1 outage as revoked ownership', async () => {
    const tenant = scope();
    vi.spyOn(tenant, 'batch').mockRejectedValueOnce(new Error('synthetic unavailable'));
    await expect(saveTransaction(tenant, 'owner', 'x1', await input())).rejects.toMatchObject({
      status: 500,
    });
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 0 });
  });
  it('recovers the committed receipt if the D1 write response is lost', async () => {
    const tenant = scope();
    const batch = tenant.batch.bind(tenant);
    let lost = false;
    vi.spyOn(tenant, 'batch').mockImplementation(async (statements) => {
      const result = await batch(statements);
      if (statements.length > 1 && !lost) {
        lost = true;
        throw new Error('synthetic lost acknowledgement');
      }
      return result;
    });
    const body = await input();
    const first = await saveTransaction(tenant, 'owner', 'x1', body);
    expect(first.saved).toMatchObject({ category_id: 'food' });
    const before = await counts();
    await saveTransaction(tenant, 'owner', 'x1', body);
    expect(await counts()).toEqual(before);
  });
  it('quota is bounded and fails without partial changes', async () => {
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
      INSERT INTO transaction_save_receipts(tenant_id,user_id,request_id,transaction_id,payload_hash,result,created_at)
      SELECT 't1','owner','synthetic-'||i,'x1','hash','{}',CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) FROM n`,
    ).run();
    expect((await post(await input())).status).toBe(429);
    expect(await counts()).toEqual({ sets: 0, audit: 0, receipts: 2000 });
  });
});
