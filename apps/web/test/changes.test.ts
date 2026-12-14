import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyChanges,
  applyProposed,
  ChangeError,
  proposeChanges,
  rejectProposed,
  revertChangeSet,
} from '../src/changes';
import { listMemberships, TenantAccessError, TenantScope } from '../src/tenancy';

const meta = { source: 'mcp' as const, userId: 'owner', description: 'Test' };

async function scopeFor(userId: string, tenantId = 't1'): Promise<TenantScope> {
  const m = (await listMemberships(env.DB, userId)).find((x) => x.tenantId === tenantId);
  return new TenantScope(env.DB, m!);
}

async function categoryOf(id: string) {
  return (
    await env.DB.prepare('SELECT category_id FROM transactions WHERE id = ?1')
      .bind(id)
      .first<{ category_id: string | null }>()
  )?.category_id;
}

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'transactions',
    'categories',
    'accounts',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member'), ('t2', 'owner', 'owner')",
    ),
    env.DB.prepare(
      "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('food', 't1', 'Potraviny', 'expense'), ('fun', 't1', 'Zábava', 'expense'), ('b-food', 't2', 'Jídlo', 'expense')",
    ),
    env.DB.prepare("INSERT INTO accounts (id, tenant_id, name) VALUES ('a1', 't1', 'Běžný')"),
    env.DB.prepare(
      "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount) VALUES ('tx1', 't1', 'a1', 'k1', '2026-11-01', -50000), ('tx2', 't1', 'a1', 'k2', '2026-11-02', -1200)",
    ),
  ]);
});

describe('change sets', () => {
  it('applies changes with an audit trail', async () => {
    const scope = await scopeFor('owner');
    const id = await applyChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
    ]);
    expect(await categoryOf('tx1')).toBe('food');
    const audit = await env.DB.prepare(
      'SELECT entity_id, action, before, after, source, user_id FROM audit_log WHERE change_set_id = ?1',
    )
      .bind(id)
      .all();
    expect(audit.results).toEqual([
      {
        entity_id: 'tx1',
        action: 'update',
        before: '{"category_id":null}',
        after: '{"category_id":"food"}',
        source: 'mcp',
        user_id: 'owner',
      },
    ]);
  });

  it('keeps proposals out of the data until applied', async () => {
    const scope = await scopeFor('owner');
    const id = await proposeChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
      { action: 'update', entity: 'transactions', id: 'tx2', values: { category_id: 'fun' } },
    ]);
    expect(await categoryOf('tx1')).toBeNull();
    await applyProposed(scope, id, 'owner');
    expect(await categoryOf('tx1')).toBe('food');
    expect(await categoryOf('tx2')).toBe('fun');
    await expect(applyProposed(scope, id, 'owner')).rejects.toThrow(ChangeError);
  });

  it('rejects a proposal', async () => {
    const scope = await scopeFor('owner');
    const id = await proposeChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
    ]);
    await rejectProposed(scope, id);
    await expect(applyProposed(scope, id, 'owner')).rejects.toThrow(/rejected/);
  });

  it('reverts updates, inserts and deletes', async () => {
    const scope = await scopeFor('owner');
    const id = await applyChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
      {
        action: 'insert',
        entity: 'categories',
        values: { id: 'new', name: 'Nová', kind: 'expense' },
      },
      { action: 'delete', entity: 'categories', id: 'fun' },
    ]);
    await revertChangeSet(scope, id, 'owner');
    expect(await categoryOf('tx1')).toBeNull();
    const cats = await env.DB.prepare(
      "SELECT id, name FROM categories WHERE tenant_id = 't1' ORDER BY id",
    ).all();
    expect(cats.results).toEqual([
      { id: 'food', name: 'Potraviny' },
      { id: 'fun', name: 'Zábava' },
    ]);
    const status = await env.DB.prepare('SELECT status FROM change_sets WHERE id = ?1')
      .bind(id)
      .first<{ status: string }>();
    expect(status?.status).toBe('reverted');
  });

  it('refuses to revert over later changes', async () => {
    const scope = await scopeFor('owner');
    const first = await applyChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
    ]);
    await applyChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'fun' } },
    ]);
    await expect(revertChangeSet(scope, first, 'owner')).rejects.toThrow(/changed since/);
    expect(await categoryOf('tx1')).toBe('fun');
  });

  it('is all or nothing', async () => {
    const scope = await scopeFor('owner');
    await expect(
      applyChanges(scope, meta, [
        { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
        { action: 'update', entity: 'transactions', id: 'tx2', values: { category_id: 'b-food' } },
      ]),
    ).rejects.toThrow(/FOREIGN KEY/);
    expect(await categoryOf('tx1')).toBeNull();
  });

  it('cannot touch another family', async () => {
    const scope = await scopeFor('owner', 't2');
    await expect(
      applyChanges(scope, meta, [
        { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'b-food' } },
      ]),
    ).rejects.toThrow(/not found/);
  });

  it('guards columns, actions and roles', async () => {
    const owner = await scopeFor('owner');
    await expect(
      applyChanges(owner, meta, [
        { action: 'update', entity: 'transactions', id: 'tx1', values: { amount: 1 } },
      ]),
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      applyChanges(owner, meta, [{ action: 'delete', entity: 'transactions', id: 'tx1' }]),
    ).rejects.toThrow(/not allowed/);
    await expect(
      applyChanges(owner, meta, [{ action: 'delete', entity: 'sessions', id: 'x' }]),
    ).rejects.toThrow(/unknown entity/);
    const member = await scopeFor('member');
    await expect(
      applyChanges(member, meta, [
        { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
      ]),
    ).rejects.toThrow(TenantAccessError);
  });
});

describe('reviewed transaction guards', () => {
  it('rejects stale reviewed context and legacy proposals without changing their status', async () => {
    const scope = await scopeFor('owner');
    const id = await proposeChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
    ]);
    await env.DB.prepare("UPDATE transactions SET amount=amount+1 WHERE id='tx1'").run();
    await expect(applyProposed(scope, id, 'owner')).rejects.toThrow();
    expect(await categoryOf('tx1')).toBeNull();
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1').bind(id).first('status'),
    ).toBe('proposed');
    await env.DB.prepare(
      "INSERT INTO change_sets(id,tenant_id,source,status,operations) VALUES('legacy','t1','mcp','proposed',?1)",
    )
      .bind(
        JSON.stringify([
          { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
        ]),
      )
      .run();
    await expect(applyProposed(scope, 'legacy', 'owner')).rejects.toThrow('legacy');
  });
  it('guards ordinary rule apply and undo races unconditionally, with at most one business/audit outcome', async () => {
    const scope = await scopeFor('owner');
    const id = await proposeChanges(scope, meta, [
      {
        action: 'insert',
        entity: 'rules',
        values: {
          id: 'manual',
          name: 'Pravidlo',
          conditions: '{"keyword":"syntetické"}',
          actions: '{"type":"expense"}',
        },
      },
    ]);
    const race = async (action: () => Promise<unknown>) => {
      const original = scope.batch.bind(scope);
      let arrivals = 0;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      const spy = vi.spyOn(scope, 'batch').mockImplementation(async (statements) => {
        if (statements.length >= 3) {
          if (++arrivals === 2) release();
          await ready;
        }
        return original(statements);
      });
      try {
        const outcomes = await Promise.allSettled([action(), action()]);
        expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(outcomes.filter((r) => r.status === 'rejected')).toHaveLength(1);
        const rejected = outcomes.find((r) => r.status === 'rejected');
        expect(String(rejected?.status === 'rejected' ? rejected.reason : '')).toContain(
          'change_sets.source',
        );
      } finally {
        spy.mockRestore();
      }
    };
    await race(() => applyProposed(scope, id, 'owner'));
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM rules WHERE id='manual'").first('n'),
    ).toBe(1);
    expect(
      await env.DB.prepare('SELECT count(*) AS n FROM audit_log WHERE change_set_id=?1')
        .bind(id)
        .first('n'),
    ).toBe(1);
    await race(() => revertChangeSet(scope, id, 'owner'));
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM rules WHERE id='manual'").first('n'),
    ).toBe(0);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM change_sets WHERE source='system'").first(
        'n',
      ),
    ).toBe(1);
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1').bind(id).first('status'),
    ).toBe('reverted');
  });
  it('rolls back status, data and audit on batch failure and protects a row changed after undo planning', async () => {
    const scope = await scopeFor('owner');
    const id = await proposeChanges(scope, meta, [
      {
        action: 'insert',
        entity: 'rules',
        values: {
          id: 'manual',
          name: 'Pravidlo',
          conditions: '{"keyword":"syntetické"}',
          actions: '{"type":"expense"}',
        },
      },
    ]);
    await env.DB.prepare(
      "CREATE TRIGGER fail_change_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'synthetic failure'); END",
    ).run();
    try {
      await expect(applyProposed(scope, id, 'owner')).rejects.toThrow();
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_change_audit').run();
    }
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1').bind(id).first('status'),
    ).toBe('proposed');
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM rules WHERE id='manual'").first('n'),
    ).toBe(0);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first('n')).toBe(0);
    await applyProposed(scope, id, 'owner');
    const original = scope.batch.bind(scope);
    const spy = vi.spyOn(scope, 'batch').mockImplementation(async (statements) => {
      if (statements.length >= 3)
        await env.DB.prepare("UPDATE rules SET name='Pozdější změna' WHERE id='manual'").run();
      return original(statements);
    });
    try {
      await expect(revertChangeSet(scope, id, 'owner')).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(await env.DB.prepare("SELECT name FROM rules WHERE id='manual'").first('name')).toBe(
      'Pozdější změna',
    );
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1').bind(id).first('status'),
    ).toBe('applied');
    expect(await env.DB.prepare('SELECT count(*) AS n FROM change_sets').first('n')).toBe(1);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first('n')).toBe(1);
  });
  it('keeps virtual before/after state and later independent data through multi-op undo', async () => {
    const scope = await scopeFor('owner');
    const id = await proposeChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'fun' } },
    ]);
    const review = JSON.parse(
      (await env.DB.prepare('SELECT review FROM change_sets WHERE id=?1')
        .bind(id)
        .first<string>('review'))!,
    );
    expect(review.operations[1].before).toEqual({ category_id: 'food' });
    await applyProposed(scope, id, 'owner');
    await env.DB.prepare("UPDATE transactions SET amount_czk=7 WHERE id='tx1'").run();
    await revertChangeSet(scope, id, 'owner');
    expect(await categoryOf('tx1')).toBeNull();
    expect(
      await env.DB.prepare("SELECT amount_czk FROM transactions WHERE id='tx1'").first(
        'amount_czk',
      ),
    ).toBe(7);
  });
});

it.each(['demotion', 'disabled'])(
  'checks fresh owner inside the write batch after planning: %s',
  async (mode) => {
    const scope = await scopeFor('owner');
    const id = await proposeChanges(scope, meta, [
      { action: 'update', entity: 'transactions', id: 'tx1', values: { category_id: 'food' } },
    ]);
    const original = scope.batch.bind(scope);
    const spy = vi.spyOn(scope, 'batch').mockImplementation(async (statements) => {
      if (statements.length >= 3)
        await env.DB.prepare(
          mode === 'demotion'
            ? "UPDATE memberships SET role='member' WHERE user_id='owner'"
            : "UPDATE users SET disabled=1 WHERE id='owner'",
        ).run();
      return original(statements);
    });
    try {
      await expect(applyProposed(scope, id, 'owner')).rejects.toThrow('change_sets.source');
    } finally {
      spy.mockRestore();
    }
    expect(await categoryOf('tx1')).toBeNull();
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1').bind(id).first('status'),
    ).toBe('proposed');
    expect(await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first('n')).toBe(0);
  },
);
