import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runBackup } from '../src/backup';
import { tablePages } from '../src/table-pages';

async function readNdjson(key: string): Promise<unknown[]> {
  const obj = await env.FILES.get(key);
  const text = await new Response(obj!.body.pipeThrough(new DecompressionStream('gzip'))).text();
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe('backup', () => {
  it('exports tables to R2 and skips sessions', async () => {
    await env.DB.prepare('DELETE FROM tenants').run();
    await env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A')").run();
    const result = await runBackup(env, new Date('2026-12-12T01:30:00Z'));
    expect(result.tables.tenants).toBe(1);
    expect(result.tables).not.toHaveProperty('sessions');
    expect(await readNdjson('backups/2026-12-12/tenants.ndjson.gz')).toEqual([
      expect.objectContaining({ id: 't1', name: 'Rodina A' }),
    ]);
    const manifest = await env.FILES.get('backups/2026-12-12/manifest.json');
    expect(JSON.parse(await manifest!.text())).toMatchObject({ date: '2026-12-12' });
  });

  it('removes backups older than 35 days', async () => {
    await env.FILES.put('backups/2026-10-01/tenants.ndjson.gz', 'x');
    await env.FILES.put('backups/2026-11-20/tenants.ndjson.gz', 'x');
    await env.FILES.put('statements/keep.pdf', 'x');
    await runBackup(env, new Date('2026-12-12T01:30:00Z'));
    expect(await env.FILES.head('backups/2026-10-01/tenants.ndjson.gz')).toBeNull();
    expect(await env.FILES.head('backups/2026-11-20/tenants.ndjson.gz')).not.toBeNull();
    expect(await env.FILES.head('statements/keep.pdf')).not.toBeNull();
  });

  it('pages by data size, not row count', async () => {
    await env.DB.prepare('DELETE FROM tenants').run();
    const big = 'x'.repeat(300);
    const insert = env.DB.prepare('INSERT INTO tenants (id, name) VALUES (?1, ?2)');
    await env.DB.batch(
      Array.from({ length: 25 }, (_, i) => insert.bind(`t${String(i).padStart(2, '0')}`, big)),
    );
    let probes = 0;
    const query = (sql: string, ...params: unknown[]) => {
      if (sql.includes(' AS s ')) probes++;
      return env.DB.prepare(sql).bind(...params);
    };
    const sizes: number[] = [];
    const ids: string[] = [];
    for await (const rows of tablePages(env.DB, 'tenants', query, '1', 1, 1000)) {
      sizes.push(rows.length);
      ids.push(...rows.map((r) => String(r.id)));
    }
    expect(Math.max(...sizes)).toBeLessThanOrEqual(3);
    expect(ids).toHaveLength(25);
    expect(probes).toBe(1);
    expect(new Set(ids).size).toBe(25);
    const result = await runBackup(env, new Date('2026-12-12T01:30:00Z'));
    expect(result.tables.tenants).toBe(25);
    expect(await readNdjson('backups/2026-12-12/tenants.ndjson.gz')).toHaveLength(25);
  });

  it('returns a single oversized row as its own page', async () => {
    await env.DB.prepare('DELETE FROM tenants').run();
    await env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('a', ?1), ('b', 'B')")
      .bind('y'.repeat(5000))
      .run();
    const query = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params);
    const pages: number[] = [];
    for await (const rows of tablePages(env.DB, 'tenants', query, '1', 1, 1000))
      pages.push(rows.length);
    expect(pages).toEqual([1, 1]);
  });
});
