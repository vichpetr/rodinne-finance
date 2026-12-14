import type { TenantScope } from '../tenancy';
import { DriveError } from './google-api';

const PAGE = 1000;
export const MAX_BACKUP_BYTES = 50 * 1024 * 1024;

/**
 * Tabulky se sloupcem tenant_id, které do zálohy rodiny nepatří: přístupové údaje a tokeny,
 * provozní stav OAuth/MCP, potvrzení autosave a dočasný staging katalogu (viz backup.ts).
 */
const SKIP = new Set([
  'sessions',
  'd1_migrations',
  'pdf_passwords',
  'drive_backups',
  'document_grants',
  'transaction_save_receipts',
  'category_catalog_rows',
  'category_catalog_seals',
  'category_catalog_restore',
  'category_catalog_execution',
]);

const skipped = (name: string) => SKIP.has(name) || name.startsWith('mcp_');

export type TenantExport = { gzip: Uint8Array<ArrayBuffer>; tables: Record<string, number> };

/** Tabulky s daty rodin (mají sloupec tenant_id) bez vynechaných. */
export async function tenantTables(db: D1Database): Promise<string[]> {
  const tables = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .all<{ name: string }>();
  const out: string[] = [];
  for (const { name } of tables.results) {
    if (skipped(name) || !/^[a-z0-9_]+$/.test(name)) continue;
    const cols = await db.prepare(`PRAGMA table_info("${name}")`).all<{ name: string }>();
    if (cols.results.some((c) => c.name === 'tenant_id')) out.push(name);
  }
  return out;
}

/**
 * Gzip NDJSON s řádky `{"table": …, "row": …}` jen pro jednu rodinu: nejdřív její řádek
 * `tenants`, pak tabulky s tenant_id. Stránkuje jako noční záloha, v paměti drží jen výstup.
 */
export async function exportTenant(
  db: D1Database,
  scope: TenantScope,
  limit = MAX_BACKUP_BYTES,
): Promise<TenantExport> {
  const gzip = new CompressionStream('gzip');
  const writer = gzip.writable.getWriter();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const collected = (async () => {
    const reader = gzip.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      chunks.push(value);
      size += value.byteLength;
    }
  })();
  const tooBig = () =>
    new DriveError(
      `Záloha by měla přes ${Math.round(limit / 1024 / 1024)} MiB, na Disk se nenahraje. Ozvěte se správci.`,
    );
  const encoder = new TextEncoder();
  const tables: Record<string, number> = {};
  const write = async (table: string, rows: unknown[]) => {
    if (rows.length) {
      await writer.write(
        encoder.encode(rows.map((row) => JSON.stringify({ table, row }) + '\n').join('')),
      );
    }
    tables[table] = (tables[table] ?? 0) + rows.length;
    if (size > limit) throw tooBig();
  };
  try {
    // tenants nemá tenant_id, jde o jediný řádek rodiny podle primárního klíče.
    const tenant = await db
      .prepare('SELECT * FROM tenants WHERE id = ?1')
      .bind(scope.tenantId)
      .all();
    await write('tenants', tenant.results);
    for (const name of await tenantTables(db)) {
      for (let offset = 0; ; offset += PAGE) {
        const page = await scope
          .prepare(
            `SELECT * FROM "${name}" WHERE tenant_id = ?1 ORDER BY rowid LIMIT ?2 OFFSET ?3`,
            PAGE,
            offset,
          )
          .all();
        await write(name, page.results);
        if (page.results.length < PAGE) break;
      }
    }
    await writer.close();
  } catch (error) {
    await writer.abort(error).catch(() => {});
    await collected.catch(() => {});
    throw error;
  }
  await collected;
  if (size > limit) throw tooBig();
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return { gzip: out, tables };
}
