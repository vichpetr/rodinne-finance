const PROBE_ROWS = 1000;
/** Characters of column text per page; with JSON and gzip buffers the peak stays far below 128 MB. */
export const PAGE_CHARS = 2_000_000;

export type PageQuery = (sql: string, ...params: unknown[]) => D1PreparedStatement;

/**
 * Reads a table in rowid order in pages bounded by data size instead of row count: 1000 rows of
 * change_sets with large reviews no longer fit into the Worker's memory. Probes measure each row's
 * size once (up to 1000 rows per probe), pages are then read by rowid range (keyset, no OFFSET).
 * `where` is ANDed into every query; `query` binds its own leading parameters and the rowid bounds
 * follow as ?{firstParam} and ?{firstParam + 1}.
 */
export async function* tablePages(
  db: D1Database,
  table: string,
  query: PageQuery,
  where = '1',
  firstParam = 1,
  pageChars = PAGE_CHARS,
): AsyncGenerator<Record<string, unknown>[]> {
  const cols = await db.prepare(`PRAGMA table_info("${table}")`).all<{ name: string }>();
  const size = cols.results.map((c) => `coalesce(length("${c.name}"), 0)`).join(' + ') || '0';
  const from = `?${firstParam}`;
  const to = `?${firstParam + 1}`;
  let after = Number.MIN_SAFE_INTEGER;
  let pending: { r: number; s: number }[] = [];
  let more = true;
  for (;;) {
    if (!pending.length) {
      if (!more) return;
      const probe = await query(
        `SELECT rowid AS r, ${size} AS s FROM "${table}" WHERE ${where} AND rowid > ${from}
         ORDER BY rowid LIMIT ${PROBE_ROWS}`,
        after,
      ).all<{ r: number; s: number }>();
      pending = probe.results;
      more = pending.length === PROBE_ROWS;
      if (!pending.length) return;
    }
    let used = 0;
    let take = 0;
    while (take < pending.length && (take === 0 || used + pending[take]!.s <= pageChars)) {
      used += pending[take]!.s;
      take++;
    }
    const last = pending[take - 1]!.r;
    pending = pending.slice(take);
    const page = await query(
      `SELECT * FROM "${table}" WHERE ${where} AND rowid > ${from} AND rowid <= ${to} ORDER BY rowid`,
      after,
      last,
    ).all<Record<string, unknown>>();
    yield page.results;
    after = last;
  }
}
