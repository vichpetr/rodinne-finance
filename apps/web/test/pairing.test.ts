import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { pairInternalTransfers } from '../src/pairing';
import { listMemberships, TenantScope } from '../src/tenancy';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'transactions',
    'accounts',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES ('owner', 'o@example.com')"),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner')",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, number, bank_code, tracked) VALUES
        ('a1', 't1', 'Běžný', '000000-1111111111', '0000', 1),
        ('a2', 't1', 'Spořicí', '000000-2222222222', '0000', 1),
        ('a3', 't1', 'Nesledovaný', '000000-3333333333', '0000', 0)`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_account) VALUES
        ('out', 't1', 'a1', 'k1', '2026-11-01', -1000000, '000000-2222222222/0000'),
        ('in', 't1', 'a2', 'k2', '2026-11-03', 1000000, '000000-1111111111/0000'),
        ('late-in', 't1', 'a2', 'k3', '2026-11-20', 500000, '000000-1111111111/0000'),
        ('late-out', 't1', 'a1', 'k4', '2026-11-10', -500000, '000000-2222222222/0000'),
        ('untracked', 't1', 'a1', 'k5', '2026-11-05', -20000, '000000-3333333333/0000'),
        ('shop', 't1', 'a1', 'k6', '2026-11-05', -20000, '000000-9999999999/0000')`,
    ),
  ]);
});

describe('pairing', () => {
  it('pairs transfers between own accounts within 3 days', async () => {
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const result = await pairInternalTransfers(scope, 'owner');
    expect(result).toMatchObject({ pairs: 1, untrackedTransfers: 1 });

    const rows = await env.DB.prepare(
      'SELECT id, type, pair_id FROM transactions ORDER BY id',
    ).all<{
      id: string;
      type: string | null;
      pair_id: string | null;
    }>();
    const byId = Object.fromEntries(rows.results.map((r) => [r.id, r]));
    expect(byId.out!.pair_id).toBeTruthy();
    expect(byId.out!.pair_id).toBe(byId.in!.pair_id);
    expect(byId.out!.type).toBe('internal_transfer');
    expect(byId['late-out']!.pair_id).toBeNull();
    expect(byId.untracked).toMatchObject({ type: 'internal_transfer', pair_id: null });
    expect(byId.shop).toMatchObject({ type: null, pair_id: null });
  });

  it('is idempotent', async () => {
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await pairInternalTransfers(scope, 'owner');
    const again = await pairInternalTransfers(scope, 'owner');
    expect(again.pairs).toBe(0);
  });
});
