import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { czechIban, ibanIsValid } from '../src/account-identity';
import { pairInternalTransfers } from '../src/pairing';
import { listMemberships, TenantScope } from '../src/tenancy';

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
    expect(byId['late-out']).toMatchObject({ type: 'internal_transfer', pair_id: null });
    expect(byId.untracked).toMatchObject({ type: 'internal_transfer', pair_id: null });
    expect(byId.shop).toMatchObject({ type: null, pair_id: null });
  });

  it('dá vlastním převodům převodovou kategorii a ruční nastavení nechá', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO categories (id, tenant_id, name, kind) VALUES
          ('own', 't1', 'Interní převod', 'transfer'), ('ext', 't1', 'Převod na nesledovaný vlastní účet', 'transfer'),
          ('loan', 't1', 'Úvěry', 'expense')`,
      ),
      env.DB.prepare(
        "UPDATE transactions SET category_id = 'loan', type = 'expense', classified_by = 'rule' WHERE id IN ('out', 'late-out')",
      ),
      env.DB.prepare(
        `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_account, type, category_id, classified_by) VALUES
          ('manual', 't1', 'a1', 'k7', '2026-11-06', -1000, '000000-2222222222/0000', 'expense', 'loan', 'user'),
          ('extra', 't1', 'a1', 'k8', '2026-11-07', -2000, '000000-2222222222/0000', 'extraordinary', 'loan', 'rule'),
          ('insurer', 't1', 'a1', 'k9', '2026-11-08', -3000, '000000-3333333333/0000', 'expense', 'loan', 'rule')`,
      ),
    ]);
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await pairInternalTransfers(scope, 'owner');
    const rows = await env.DB.prepare('SELECT id, type, category_id FROM transactions').all<{
      id: string;
      type: string | null;
      category_id: string | null;
    }>();
    const byId = Object.fromEntries(rows.results.map((r) => [r.id, r]));
    expect(byId.out).toMatchObject({ type: 'internal_transfer', category_id: 'own' });
    expect(byId['late-out']).toMatchObject({ type: 'internal_transfer', category_id: 'own' });
    expect(byId.untracked).toMatchObject({ type: 'internal_transfer', category_id: 'ext' });
    expect(byId.manual).toMatchObject({ type: 'expense', category_id: 'loan' });
    expect(byId.extra).toMatchObject({ type: 'extraordinary', category_id: 'loan' });
    expect(byId.insurer).toMatchObject({ type: 'expense', category_id: 'loan' });
  });

  it('páruje převod mezi měnami podle přepočtu kurzem ČNB jen při vzájemné shodě', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO accounts (id, tenant_id, name, number, bank_code, tracked, currency) VALUES ('eur', 't1', 'EUR', '000000-4444444444', '0000', 1, 'EUR')",
      ),
      env.DB.prepare(
        `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk, counterparty_account) VALUES
          ('fx-out-1', 't1', 'a1', 'f1', '2025-02-11', -177096, 'CZK', NULL, '000000-4444444444/0000'),
          ('fx-in-1', 't1', 'eur', 'f2', '2025-02-11', 7290, 'EUR', 172800, '000000-1111111111/0000'),
          ('fx-out-2', 't1', 'a1', 'f3', '2025-02-12', -182000, 'CZK', NULL, '000000-4444444444/0000'),
          ('fx-in-2', 't1', 'eur', 'f4', '2025-02-12', 7492, 'EUR', 177500, '000000-1111111111/0000'),
          ('fx-far', 't1', 'a1', 'f5', '2025-03-01', -50000, 'CZK', NULL, '000000-4444444444/0000'),
          ('fx-far-in', 't1', 'eur', 'f6', '2025-03-01', 1000, 'EUR', 25000, '000000-1111111111/0000'),
          ('zero', 't1', 'a1', 'f7', '2025-03-05', 0, 'CZK', NULL, '000000-2222222222/0000'),
          ('zero-in', 't1', 'a2', 'f8', '2025-03-05', 0, 'CZK', NULL, '000000-1111111111/0000')`,
      ),
    ]);
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await pairInternalTransfers(scope, 'owner');
    const rows = await env.DB.prepare(
      "SELECT id, pair_id FROM transactions WHERE id LIKE 'fx%' OR id LIKE 'zero%'",
    ).all<{ id: string; pair_id: string | null }>();
    const byId = Object.fromEntries(rows.results.map((r) => [r.id, r.pair_id]));
    expect(byId['fx-out-1']).toBeTruthy();
    expect(byId['fx-out-1']).toBe(byId['fx-in-1']);
    expect(byId['fx-out-2']).toBeTruthy();
    expect(byId['fx-out-2']).toBe(byId['fx-in-2']);
    // 500 Kč proti 250 Kč je mimo toleranci kurzu.
    expect(byId['fx-far']).toBeNull();
    expect(byId['fx-far-in']).toBeNull();
    expect(byId.zero).toBeNull();
    expect(byId['zero-in']).toBeNull();
  });

  it('spáruje i převody s nesledovaným účtem, který má nahrané pohyby', async () => {
    await env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_account) VALUES
        ('a-to-untracked', 't1', 'a1', 'u1', '2026-10-01', -30000, '000000-3333333333/0000'),
        ('b-from-a1', 't1', 'a3', 'u2', '2026-10-02', 30000, '000000-1111111111/0000')`,
    ).run();
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    expect(await pairInternalTransfers(scope, 'owner')).toMatchObject({
      pairs: 2,
      untrackedTransfers: 1,
    });
    const rows = await env.DB.prepare(
      "SELECT pair_id, type FROM transactions WHERE id IN ('a-to-untracked', 'b-from-a1')",
    ).all<{ pair_id: string | null; type: string }>();
    expect(rows.results[0]!.pair_id).toBeTruthy();
    expect(rows.results[0]).toEqual(rows.results[1]);
  });

  it('is idempotent', async () => {
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await pairInternalTransfers(scope, 'owner');
    const again = await pairInternalTransfers(scope, 'owner');
    expect(again).toMatchObject({ pairs: 0, untrackedTransfers: 0, changeSetIds: [] });
  });
});

describe('noční údržba', () => {
  it('označí vlastní převody ve všech rodinách', async () => {
    const { runMaintenance } = await import('../src/maintenance');
    expect(await runMaintenance(env)).toEqual({ t1: 1 });
    const out = await env.DB.prepare("SELECT type FROM transactions WHERE id = 'out'").first();
    expect(out).toMatchObject({ type: 'internal_transfer' });
    const audit = await env.DB.prepare(
      "SELECT count(*) AS n FROM audit_log WHERE source = 'system'",
    ).first<{ n: number }>();
    expect(audit!.n).toBeGreaterThan(0);
  });
});

describe('párování podle IBAN', () => {
  it('pozná vlastní účet v protiúčtu zapsaném českým IBANem', async () => {
    await env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_account) VALUES
        ('iban-out', 't1', 'a2', 'k20', '2026-12-01', -70000, ?1),
        ('iban-in', 't1', 'a1', 'k21', '2026-12-02', 70000, '000000-2222222222/0000')`,
    )
      .bind(czechIban('000000-1111111111', '0000'))
      .run();
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await pairInternalTransfers(scope, 'owner');
    const rows = await env.DB.prepare(
      "SELECT id, type, pair_id FROM transactions WHERE id LIKE 'iban-%' ORDER BY id",
    ).all<{ id: string; type: string; pair_id: string | null }>();
    expect(rows.results.map((r) => r.type)).toEqual(['internal_transfer', 'internal_transfer']);
    expect(rows.results[0]!.pair_id).toBeTruthy();
    expect(rows.results[0]!.pair_id).toBe(rows.results[1]!.pair_id);
  });

  it('zahraniční IBAN s více měnovými účty spáruje s účtem v měně pohybu', async () => {
    let iban = '';
    for (let check = 2; check <= 98 && !iban; check++) {
      const candidate = `LT${String(check).padStart(2, '0')}0000000000000000`;
      if (ibanIsValid(candidate)) iban = candidate;
    }
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO accounts (id, tenant_id, name, number, bank_code, currency, tracked) VALUES
          ('r-czk', 't1', 'Revolut CZK', ?1, 'REVOLUT', 'CZK', 1),
          ('r-eur', 't1', 'Revolut EUR', ?2, 'REVOLUT', 'EUR', 1),
          ('a-eur', 't1', 'EUR účet', '000000-4444444444', '0000', 'EUR', 1)`,
      ).bind(`${iban}-CZK`, `${iban}-EUR`),
      env.DB.prepare(
        `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, counterparty_account) VALUES
          ('eur-in', 't1', 'a-eur', 'k30', '2026-12-05', 20000, 'EUR', ?1),
          ('eur-out', 't1', 'r-eur', 'k31', '2026-12-04', -20000, 'EUR', '000000-4444444444/0000')`,
      ).bind(iban),
    ]);
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await pairInternalTransfers(scope, 'owner');
    const rows = await env.DB.prepare(
      "SELECT id, pair_id FROM transactions WHERE id LIKE 'eur-%' ORDER BY id",
    ).all<{ id: string; pair_id: string | null }>();
    expect(rows.results[0]!.pair_id).toBeTruthy();
    expect(rows.results[0]!.pair_id).toBe(rows.results[1]!.pair_id);
  });
});
