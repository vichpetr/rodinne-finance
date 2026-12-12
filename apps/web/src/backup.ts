import type { Bindings } from './types';

const PREFIX = 'backups/';
const PAGE = 1000;
const KEEP_DAYS = 35;
const SKIP = new Set(['sessions', 'd1_migrations']);

export type BackupResult = { date: string; tables: Record<string, number> };

/** Noční export všech tabulek D1 do R2 jako gzip NDJSON, starší zálohy než 35 dní maže. */
export async function runBackup(
  env: Pick<Bindings, 'DB' | 'FILES'>,
  now = new Date(),
): Promise<BackupResult> {
  const date = now.toISOString().slice(0, 10);
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  ).all<{ name: string }>();

  const counts: Record<string, number> = {};
  for (const { name } of tables.results) {
    if (SKIP.has(name)) continue;
    let lines = '';
    let count = 0;
    for (let offset = 0; ; offset += PAGE) {
      const page = await env.DB.prepare(`SELECT * FROM "${name}" ORDER BY rowid LIMIT ?1 OFFSET ?2`)
        .bind(PAGE, offset)
        .all();
      for (const row of page.results) lines += JSON.stringify(row) + '\n';
      count += page.results.length;
      if (page.results.length < PAGE) break;
    }
    await env.FILES.put(`${PREFIX}${date}/${name}.ndjson.gz`, await gzip(lines), {
      httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
      customMetadata: { rows: String(count) },
    });
    counts[name] = count;
  }
  await env.FILES.put(`${PREFIX}${date}/manifest.json`, JSON.stringify({ date, tables: counts }), {
    httpMetadata: { contentType: 'application/json' },
  });
  await pruneOld(env.FILES, now);
  return { date, tables: counts };
}

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function pruneOld(bucket: R2Bucket, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  let cursor: string | undefined;
  do {
    const list = await bucket.list({ prefix: PREFIX, ...(cursor ? { cursor } : {}) });
    const old = list.objects.filter((o) => o.key.slice(PREFIX.length, PREFIX.length + 10) < cutoff);
    if (old.length) await bucket.delete(old.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
}
