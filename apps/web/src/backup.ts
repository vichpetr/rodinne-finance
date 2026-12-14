import type { Bindings } from './types';

const PREFIX = 'backups/';
const PAGE = 1000;
const KEEP_DAYS = 35;
// Catalog previews are ephemeral; restored pending sets require a new sealed preview.
const SKIP = new Set([
  'sessions',
  'd1_migrations',
  'category_catalog_rows',
  'category_catalog_seals',
  'category_catalog_restore',
]);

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
    const { body, count } = await exportTable(env.DB, name);
    await env.FILES.put(`${PREFIX}${date}/${name}.ndjson.gz`, body, {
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

/** Compresses page by page so memory holds one page plus the gzip output, not the raw table. */
async function exportTable(
  db: D1Database,
  name: string,
): Promise<{ body: Uint8Array; count: number }> {
  const gzip = new CompressionStream('gzip');
  const writer = gzip.writable.getWriter();
  const chunks: Uint8Array[] = [];
  const collected = (async () => {
    const reader = gzip.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      chunks.push(value);
    }
  })();
  const encoder = new TextEncoder();
  let count = 0;
  try {
    for (let offset = 0; ; offset += PAGE) {
      const page = await db
        .prepare(`SELECT * FROM "${name}" ORDER BY rowid LIMIT ?1 OFFSET ?2`)
        .bind(PAGE, offset)
        .all();
      if (page.results.length)
        await writer.write(
          encoder.encode(page.results.map((row) => JSON.stringify(row) + '\n').join('')),
        );
      count += page.results.length;
      if (page.results.length < PAGE) break;
    }
    await writer.close();
  } catch (error) {
    await writer.abort(error);
    await collected.catch(() => {});
    throw error;
  }
  await collected;
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.byteLength;
  }
  return { body, count };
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
