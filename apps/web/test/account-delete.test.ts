import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { SNAPSHOT_COLUMNS } from '../src/account-delete';
import { sha256Hex } from '../src/crypto';
import { flashOf } from './helpers/flash';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'transaction_tags',
    'transaction_splits',
    'tags',
    'valuation_holdings',
    'valuations',
    'rule_suggestions',
    'rules',
    'recurring_series',
    'statement_expectations',
    'transaction_save_receipts',
    'transactions',
    'statements',
    'change_sets',
    'categories',
    'accounts',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.FILES.put('statements/t1/aaa.pdf', 'x');
  await env.FILES.put('statements/t1/bbb.pdf', 'y');
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member')",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES
        ('a1', 't1', 'Omylem', '000000-1111111111', '9901'),
        ('a2', 't1', 'Zůstává', '000000-2222222222', '9902')`,
    ),
    env.DB.prepare(
      "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('c1', 't1', 'Jídlo', 'expense')",
    ),
    env.DB.prepare(
      `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, status) VALUES
        ('s1', 't1', 'a1', 'statements/t1/aaa.pdf', 'aaa', 'upload', 'imported'),
        ('s2', 't1', 'a2', 'statements/t1/bbb.pdf', 'bbb', 'upload', 'imported')`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, statement_id, dedup_key, booked_at, amount, currency, type) VALUES
        ('x1', 't1', 'a1', 's1', 'k1', '2026-01-02', -1000, 'CZK', 'expense'),
        ('x2', 't1', 'a1', 's1', 'k2', '2026-01-03', -500, 'CZK', 'expense'),
        ('y1', 't1', 'a2', 's2', 'k3', '2026-01-02', -700, 'CZK', 'expense')`,
    ),
    env.DB.prepare(
      "INSERT INTO tags (tenant_id, id, name, name_key) VALUES ('t1', 'g1', 'Dovolená', 'dovolená')",
    ),
    env.DB.prepare(
      "INSERT INTO transaction_tags (tenant_id, id, transaction_id, tag_id) VALUES ('t1', 'tt1', 'x1', 'g1'), ('t1', 'tt2', 'y1', 'g1')",
    ),
    env.DB.prepare(
      `INSERT INTO transaction_splits (tenant_id, id, transaction_id, position, amount, category_id) VALUES
        ('t1', 'sp1', 'x1', 1, -600, 'c1'), ('t1', 'sp2', 'x1', 2, -400, 'c1')`,
    ),
    env.DB.prepare(
      `INSERT INTO valuations (id, tenant_id, account_id, as_of, value, currency, source, statement_id) VALUES
        ('v1', 't1', 'a1', '2026-01-31', 100, 'CZK', 'statement', 's1')`,
    ),
    env.DB.prepare(
      "INSERT INTO valuation_holdings (tenant_id, valuation_id, position, name, value) VALUES ('t1', 'v1', 1, 'Fond', 100)",
    ),
    env.DB.prepare(
      "INSERT INTO statement_expectations (tenant_id, id, account_id, frequency, tracking_from, grace_days) VALUES ('t1', 'e1', 'a1', 'monthly', '2026-01-01', 10)",
    ),
    env.DB.prepare(
      `INSERT INTO rule_suggestions (id, tenant_id, conditions, actions, origin_transaction_id)
       VALUES ('rs1', 't1', '{}', '{}', 'x2')`,
    ),
  ]);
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

async function post(form: Record<string, string>, user = 'owner') {
  return app.request(
    `${BASE}/t/t1/ucty/a1/smazat`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
      redirect: 'manual',
    },
    env,
  );
}

const count = async (sql: string) =>
  (await env.DB.prepare(`SELECT count(*) AS n FROM ${sql}`).first<{ n: number }>())!.n;

describe('smazání účtu', () => {
  it('snímek v auditu pokrývá všechny sloupce mazaných tabulek', async () => {
    for (const [table, cols] of Object.entries(SNAPSHOT_COLUMNS)) {
      const info = await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{
        name: string;
      }>();
      expect(
        info.results.map((r) => r.name).filter((n) => n !== 'tenant_id'),
        table,
      ).toEqual([...cols]);
    }
  });

  it('nabídne smazání v modalu jen vlastníkovi a bez správného názvu nic nesmaže', async () => {
    const html = await (
      await app.request(`${BASE}/t/t1/ucty/a1`, { headers: { cookie: await cookie('owner') } }, env)
    ).text();
    expect(html).toContain('data-dialog-open="smazat-ucet"');
    expect(html).toContain('<dialog id="smazat-ucet"');
    expect(html).toContain('action="/t/t1/ucty/a1/smazat"');
    expect(html).toContain('výpisy: 1');
    expect(html).toContain('pohyby: 2');

    expect([403, 404]).toContain(
      (await post({ potvrzeno: '1', nazev: 'Omylem' }, 'member')).status,
    );
    const wrong = await post({ potvrzeno: '1', nazev: 'Zůstává' });
    expect(wrong.status).toBe(303);
    expect(wrong.headers.get('location')).toBe('/t/t1/ucty/a1');
    expect(flashOf(wrong)).toMatchObject({ k: 'account_delete_name' });
    expect(await count("accounts WHERE id = 'a1'")).toBe(1);
    expect(await count("transactions WHERE account_id = 'a1'")).toBe(2);
  });

  it('smaže účet s výpisy, pohyby a navázanými řádky, ostatní účty nechá', async () => {
    const res = await post({ potvrzeno: '1', nazev: 'Omylem' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/ucty');
    expect(flashOf(res)).toMatchObject({ k: 'account_deleted', n: { vypisu: 1, pohybu: 2 } });

    expect(await count("accounts WHERE id = 'a1'")).toBe(0);
    expect(await count("statements WHERE account_id = 'a1'")).toBe(0);
    expect(await count("transactions WHERE account_id = 'a1'")).toBe(0);
    expect(await count('transaction_splits')).toBe(0);
    expect(await count('valuations')).toBe(0);
    expect(await count('valuation_holdings')).toBe(0);
    expect(await count('statement_expectations')).toBe(0);
    expect(await count("transaction_tags WHERE id = 'tt1'")).toBe(0);
    expect(await count("transaction_tags WHERE id = 'tt2'")).toBe(1);
    expect(await count("transactions WHERE id = 'y1'")).toBe(1);
    expect(await count("rule_suggestions WHERE id = 'rs1' AND origin_transaction_id IS NULL")).toBe(
      1,
    );
    expect(await env.FILES.head('statements/t1/aaa.pdf')).toBeNull();
    expect(await env.FILES.head('statements/t1/bbb.pdf')).not.toBeNull();

    const audit = await env.DB.prepare(
      `SELECT a.entity, count(*) AS n FROM audit_log a JOIN change_sets c ON c.id = a.change_set_id
       WHERE c.source = 'ui' AND c.status = 'applied' AND a.action = 'delete' GROUP BY a.entity ORDER BY a.entity`,
    ).all<{ entity: string; n: number }>();
    expect(audit.results).toEqual([
      { entity: 'accounts', n: 1 },
      { entity: 'statement_expectations', n: 1 },
      { entity: 'statements', n: 1 },
      { entity: 'transaction_splits', n: 2 },
      { entity: 'transaction_tags', n: 1 },
      { entity: 'transactions', n: 2 },
      { entity: 'valuation_holdings', n: 1 },
      { entity: 'valuations', n: 1 },
    ]);
    const tx = await env.DB.prepare(
      "SELECT before FROM audit_log WHERE entity = 'transactions' AND entity_id = 'x1'",
    ).first<{ before: string }>();
    expect(JSON.parse(tx!.before)).toMatchObject({ id: 'x1', account_id: 'a1', amount: -1000 });
  });

  it('nesmaže účet, na který odkazují data jiného modulu', async () => {
    await env.DB.prepare(
      `INSERT INTO rules (id, tenant_id, name, conditions, actions)
       VALUES ('r1', 't1', 'Účet', '{"accountId":"a1"}', '{}')`,
    ).run();
    const page = await (
      await app.request(`${BASE}/t/t1/ucty/a1`, { headers: { cookie: await cookie('owner') } }, env)
    ).text();
    expect(page).toContain('Účet teď smazat nejde');
    expect(page).toContain('pravidla');
    expect(page).not.toContain('action="/t/t1/ucty/a1/smazat"');
    const res = await post({ potvrzeno: '1', nazev: 'Omylem' });
    expect(flashOf(res)).toMatchObject({ k: 'account_delete_blocked', s: 'pravidla' });
    expect(await count("accounts WHERE id = 'a1'")).toBe(1);
    expect(await count('audit_log')).toBe(0);
  });
});
