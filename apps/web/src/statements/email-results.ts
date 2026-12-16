import type { AttachmentResult } from '../email';
import { escape } from '../layout';
import type { TenantScope } from '../tenancy';

const ISSUE_STATUSES = new Set(['needs_review', 'failed', 'error']);
const LABELS: Record<string, string> = {
  imported: 'nahráno',
  duplicate: 'už nahráno',
  needs_review: 'ke kontrole',
  failed: 'nečitelné',
  error: 'chyba',
  received: 'přijato',
  parsed: 'přečteno',
  quarantined: 'v karanténě',
  document: 'doklad',
  info: 'jen informace',
  deleted: 'výpis smazán',
};

export const UNFINISHED_EMAIL_SQL = `status <> 'processed' OR EXISTS (
  SELECT 1 FROM json_each(coalesce(result, '[]')) r WHERE coalesce(
    (SELECT s.status FROM statements s WHERE s.tenant_id = ?1 AND s.sha256 = json_extract(r.value, '$.sha256')),
    json_extract(r.value, '$.status')) IN ('needs_review', 'failed', 'error'))`;

interface StatementResult {
  id: string;
  sha256: string;
  status: string;
  error: string | null;
  transaction_count: number | null;
  imported_count: number | null;
}

export async function loadEmailStatements(
  scope: TenantScope,
  jsons: (string | null)[],
): Promise<Map<string, StatementResult>> {
  const hashes = [
    ...new Set(
      jsons.flatMap((json) =>
        ((json ? JSON.parse(json) : []) as AttachmentResult[]).flatMap((r) =>
          r.sha256 ? [r.sha256] : [],
        ),
      ),
    ),
  ];
  if (!hashes.length) return new Map();
  const rows = await scope
    .prepare(
      `SELECT id, sha256, status, error, transaction_count, imported_count FROM statements
    WHERE tenant_id = ?1 AND sha256 IN (SELECT value FROM json_each(?2))`,
      JSON.stringify(hashes),
    )
    .all<StatementResult>();
  return new Map(rows.results.map((r) => [r.sha256, r]));
}

const results = (json: string | null): AttachmentResult[] =>
  json ? (JSON.parse(json) as AttachmentResult[]) : [];

export function emailResultBadge(
  status: string,
  json: string | null,
  statements: Map<string, StatementResult>,
): { status: string; label: string } | null {
  if (status !== 'processed') return null;
  const items = results(json);
  if (
    items.some(
      (r) =>
        ISSUE_STATUSES.has((r.sha256 ? statements.get(r.sha256)?.status : undefined) ?? r.status) &&
        (!r.filename || !!r.sha256),
    )
  ) {
    return { status: 'needs_review', label: 'ke kontrole' };
  }
  if (items.some((r) => r.filename && !r.sha256 && ISSUE_STATUSES.has(r.status))) {
    return { status: 'history', label: 'původní výsledek příjmu' };
  }
  return null;
}

export function describeEmailResults(
  json: string | null,
  tenantId: string,
  statements: Map<string, StatementResult>,
): string {
  const base = `/t/${encodeURIComponent(tenantId)}`;
  return results(json)
    .map((r) => {
      const current = r.sha256 ? statements.get(r.sha256) : undefined;
      if (r.filename && !r.sha256 && ISSUE_STATUSES.has(r.status)) {
        return (
          `<div><details><summary>${escape(r.filename)}: původní chyba při příjmu</summary>` +
          `<p class="muted">${escape(LABELS[r.status] ?? r.status)}${r.message ? `: ${escape(r.message)}` : ''}</p></details>` +
          `<div class="muted">Starší záznam nemá vazbu na konkrétní soubor. <a href="${base}/vypisy?hledat=${encodeURIComponent(r.filename)}">Ověřit aktuální výpisy</a></div></div>`
        );
      }
      const status = current
        ? current.status === 'imported' && r.status === 'duplicate'
          ? 'duplicate'
          : current.status
        : r.status;
      const message = current ? current.error : r.message;
      const count = current?.imported_count ?? r.imported;
      const skipped =
        current?.transaction_count !== null && current?.transaction_count !== undefined
          ? current.transaction_count - count
          : r.skipped;
      return (
        `<div>${escape(r.filename ?? 'upozornění na pohyb')}: ${escape(LABELS[status] ?? status)}` +
        (status === 'imported' ? ` (${count} nových, ${skipped} už evidovaných)` : '') +
        (message
          ? ` <span class="${ISSUE_STATUSES.has(status) ? 'error-text' : 'muted'}">${escape(message)}</span>`
          : '') +
        (current
          ? ` <a href="${base}/vypisy?id=${encodeURIComponent(current.id)}">Zobrazit výpis</a>`
          : '') +
        (r.transactionId
          ? ` <a href="${base}/pohyby?id=${encodeURIComponent(r.transactionId)}">Zobrazit pohyb</a>`
          : '') +
        (r.documentIntakeId
          ? ` <a href="${base}/doklady/parovani/${encodeURIComponent(r.documentIntakeId)}">Párování dokladu</a>`
          : '') +
        '</div>'
      );
    })
    .join('');
}
