import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { runBackup } from '../src/backup';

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
});
