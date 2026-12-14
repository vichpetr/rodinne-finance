import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { applyProposed } from '../src/changes';
import { TenantScope } from '../src/tenancy';

it('expands existing applied/proposed history without backfill and fails closed on legacy review-less proposals', async () => {
  const catalogTriggers = await env.DB.prepare(
    "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name GLOB 'catalog_*'",
  ).all<{ name: string; sql: string }>();
  await env.DB.batch(
    catalogTriggers.results.map((t) => env.DB.prepare(`DROP TRIGGER "${t.name}"`)),
  );
  await env.DB.batch([
    env.DB.prepare('DROP TRIGGER change_sets_review_immutable'),
    env.DB.prepare('ALTER TABLE change_sets DROP COLUMN review'),
    env.DB.prepare('ALTER TABLE change_sets DROP COLUMN decided_by'),
    env.DB.prepare('ALTER TABLE change_sets DROP COLUMN decided_at'),
    env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Syntetická rodina')"),
    env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES('t1','owner','owner')"),
    env.DB.prepare(
      "INSERT INTO change_sets(id,tenant_id,author_user_id,source,status,description,operations) VALUES('history','t1','owner','mcp','applied','Historie','[]'),('pending','t1','owner','mcp','proposed','Starší návrh','[]')",
    ),
  ]);
  const migration = env.TEST_MIGRATIONS.find((m) => m.name === '0015_change_reviews.sql')!;
  expect(migration).toBeDefined();
  await env.DB.batch(migration.queries.map((sql) => env.DB.prepare(sql)));
  await env.DB.batch(catalogTriggers.results.map((t) => env.DB.prepare(t.sql)));
  const records = await env.DB.prepare(
    'SELECT id,status,description,operations,review,decided_by,decided_at FROM change_sets ORDER BY id',
  ).all();
  expect(records.results).toEqual([
    {
      id: 'history',
      status: 'applied',
      description: 'Historie',
      operations: '[]',
      review: null,
      decided_by: null,
      decided_at: null,
    },
    {
      id: 'pending',
      status: 'proposed',
      description: 'Starší návrh',
      operations: '[]',
      review: null,
      decided_by: null,
      decided_at: null,
    },
  ]);
  const scope = new TenantScope(env.DB, {
    tenantId: 't1',
    tenantName: 'Syntetická rodina',
    role: 'owner',
    modules: null,
  });
  await expect(applyProposed(scope, 'pending', 'owner')).rejects.toThrow('legacy');
  expect(
    await env.DB.prepare("SELECT status FROM change_sets WHERE id='pending'").first('status'),
  ).toBe('proposed');
});
