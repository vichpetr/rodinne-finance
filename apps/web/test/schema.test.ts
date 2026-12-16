import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

const GLOBAL_TABLES = new Set([
  'users',
  'sessions',
  'tenants',
  'app_meta',
  'd1_migrations',
  'fx_rates',
  'fx_years',
  // Stav OAuth vázaný na prohlížeč nebo uživatele, ne na rodinu.
  'mcp_consent_claims',
  'mcp_usage',
  // MCP připojení patří uživateli (RFIN-69); přístup k domácnosti je v mcp_connection_households.
  'mcp_connections',
  // Záznam pokusu vzniká dřív, než nástroj určí domácnost; bez ní zůstane tenant_id NULL.
  'mcp_tool_calls',
]);

async function tables(): Promise<string[]> {
  const res = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  return res.results.map((r) => r.name);
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM transactions'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare('DELETE FROM tenants'),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B')"),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, bank_code, number) VALUES ('a1', 't1', 'Běžný', '0000', '000000-1234567890')",
    ),
  ]);
});

describe('schema', () => {
  it('has tenant_id NOT NULL on every family data table', async () => {
    for (const table of await tables()) {
      if (GLOBAL_TABLES.has(table)) continue;
      const cols = await env.DB.prepare(`SELECT name, "notnull" FROM pragma_table_info(?1)`)
        .bind(table)
        .all<{ name: string; notnull: number }>();
      const tenant = cols.results.find((c) => c.name === 'tenant_id');
      expect(tenant, `${table}.tenant_id`).toBeDefined();
      expect(tenant?.notnull, `${table}.tenant_id NOT NULL`).toBe(1);
    }
  });

  it('refuses a reference into another family', async () => {
    const insert = env.DB.prepare(
      "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount) VALUES ('x1', 't2', 'a1', 'k1', '2026-01-01', -100)",
    );
    await expect(insert.run()).rejects.toThrow(/FOREIGN KEY/);
  });

  it('deduplicates transactions per family', async () => {
    const insert = (id: string) =>
      env.DB.prepare(
        "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount) VALUES (?1, 't1', 'a1', 'same', '2026-01-01', -100)",
      )
        .bind(id)
        .run();
    await insert('x1');
    await expect(insert('x2')).rejects.toThrow(/UNIQUE/);
  });

  it('rejects unknown transaction types', async () => {
    const insert = env.DB.prepare(
      "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, type) VALUES ('x1', 't1', 'a1', 'k', '2026-01-01', 1, 'gift')",
    );
    await expect(insert.run()).rejects.toThrow(/CHECK/);
  });

  it('keeps the audit log append-only', async () => {
    await env.DB.prepare(
      "INSERT INTO audit_log (tenant_id, source, entity, entity_id, action) VALUES ('t1', 'system', 'accounts', 'a1', 'insert')",
    ).run();
    await expect(env.DB.prepare("UPDATE audit_log SET reason = 'x'").run()).rejects.toThrow(
      /append-only/,
    );
  });
});
