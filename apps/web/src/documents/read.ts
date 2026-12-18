import { randomToken, sha256Hex } from '../crypto';
import { ToolError } from '../mcp/tools';
import { paged, pagination, period, minor, type PageInput } from '../mcp/read-common';
import type { TenantScope } from '../tenancy';
import { accessGuard, currentAccess, now, objectKey, type Actor } from './upload';
import { disposition } from './files';
export type DocumentList = PageInput & { transactionId?: string; search?: string | undefined };
export async function listDocuments(scope: TenantScope, args: DocumentList = {}) {
  scope.require('documents', 'read');
  if (args.transactionId) scope.require('transactions', 'read');
  const { limit, offset } = pagination(args);
  const rows = await scope
    .prepare(
      `SELECT p.*,(SELECT count(*) FROM document_items i WHERE i.tenant_id=?1 AND i.document_id=p.documentId) AS itemCount FROM (SELECT l.id AS linkId,d.id AS documentId,d.name,d.size,d.mime,d.sha256 ${scope.can('transactions', 'read') ? ',l.transaction_id AS transactionId' : ''} FROM document_links l JOIN documents d ON d.tenant_id=l.tenant_id AND d.id=l.document_id WHERE l.tenant_id=?1 AND l.active=1 AND (?4 IS NULL OR l.transaction_id=?4) AND (?5 IS NULL OR instr(lower(d.name),lower(?5))>0) ORDER BY d.name,l.id LIMIT ?2 OFFSET ?3) p ORDER BY p.name,p.linkId`,
      limit + 1,
      offset,
      args.transactionId ?? null,
      args.search ?? null,
    )
    .all();
  return paged(rows.results, args);
}
export type DocumentItem = {
  id: string;
  position: number;
  name: string;
  quantity: string | null;
  unit: string | null;
  totalMinor: number;
  currency: string;
  vatRate: string | null;
  vatAmountMinor: number | null;
  kind: string;
  source: string;
};
/** Položky schváleného dokladu v pořadí; neznámá sazba či DPH je null, nikdy nula. */
export async function documentItems(scope: TenantScope, documentId: string) {
  scope.require('documents', 'read');
  const doc = await scope
    .prepare(
      `SELECT d.id,d.name FROM documents d WHERE d.tenant_id=?1 AND d.id=?2 AND EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=d.tenant_id AND l.document_id=d.id AND l.active=1)`,
      documentId,
    )
    .first<{ id: string; name: string }>();
  if (!doc) throw new ToolError('Doklad není dostupný.');
  const rows = await scope
    .prepare(
      `SELECT id,position,name,quantity,unit,total AS totalMinor,currency,vat_rate AS vatRate,vat_amount AS vatAmountMinor,kind,source FROM document_items WHERE tenant_id=?1 AND document_id=?2 ORDER BY position`,
      documentId,
    )
    .all<DocumentItem>();
  const totals = new Map<string, number>();
  for (const r of rows.results)
    totals.set(r.currency, (totals.get(r.currency) ?? 0) + r.totalMinor);
  return {
    documentId: doc.id,
    name: doc.name,
    items: rows.results,
    totals: [...totals].map(([currency, totalMinor]) => ({ currency, totalMinor })),
  };
}
export async function missingDocuments(
  scope: TenantScope,
  args: PageInput & {
    from?: string | undefined;
    to?: string | undefined;
    accountId?: string | undefined;
    missingOnly?: boolean;
  } = {},
) {
  scope.require('documents', 'read');
  scope.require('transactions', 'read');
  period(args.from, args.to);
  const { limit, offset } = pagination(args);
  const rows = await scope
    .prepare(
      `SELECT e.id,e.note,t.id AS transactionId,t.booked_at AS bookedAt,t.amount AS amountMinor,t.currency,CASE WHEN length(t.counterparty_name)<=1064 THEN t.counterparty_name ELSE NULL END AS counterpartyName,CASE WHEN length(a.name)<=1064 THEN a.name ELSE NULL END AS accountName,(SELECT count(*) FROM document_links l WHERE l.tenant_id=e.tenant_id AND l.transaction_id=e.transaction_id AND l.active=1) AS documentCount FROM document_expectations e JOIN transactions t ON t.tenant_id=e.tenant_id AND t.id=e.transaction_id JOIN accounts a ON a.tenant_id=t.tenant_id AND a.id=t.account_id WHERE e.tenant_id=?1 AND e.expected=1 AND (?2 IS NULL OR t.booked_at>=?2) AND (?3 IS NULL OR t.booked_at<=?3) AND (?4 IS NULL OR t.account_id=?4) ${args.missingOnly === false ? '' : 'AND NOT EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=e.tenant_id AND l.transaction_id=e.transaction_id AND l.active=1)'} ORDER BY t.booked_at DESC,t.id LIMIT ?5 OFFSET ?6`,
      args.from ?? null,
      args.to ?? null,
      args.accountId ?? null,
      limit + 1,
      offset,
    )
    .all<Record<string, unknown>>();
  for (const r of rows.results) {
    minor(r.amountMinor as number);
    r.omittedFields = [];
    if (r.counterpartyName === null)
      (r.omittedFields as string[]).push('counterpartyNameUnavailableOrOversized');
    if (r.accountName === null)
      (r.omittedFields as string[]).push('accountNameUnavailableOrOversized');
  }
  return paged(rows.results, args);
}
export async function createGrant(scope: TenantScope, actor: Actor, linkId: string) {
  await currentAccess(scope, actor, false);
  const token = randomToken(),
    id = await sha256Hex(token),
    expires = new Date(Date.now() + 300000).toISOString();
  const r = await scope.batch([
    accessGuard(scope, actor, false),
    scope.prepare(
      `DELETE FROM document_grants WHERE tenant_id=?1 AND user_id=?2 AND expires_at<=?3`,
      actor.userId,
      now(),
    ),
    scope.prepare(
      `INSERT INTO document_grants(tenant_id,id,link_id,user_id,connection_id,expires_at) SELECT ?1,?2,l.id,?4,?5,?6 FROM document_links l WHERE l.tenant_id=?1 AND l.id=?3 AND l.active=1`,
      id,
      linkId,
      actor.userId,
      actor.connectionId ?? null,
      expires,
    ),
  ]);
  if (r[2]!.meta.changes !== 1) throw new ToolError('Doklad není dostupný.');
  return {
    downloadUrl: `/t/${encodeURIComponent(scope.tenantId)}/doklady/stahnout/${token}`,
    expiresAt: expires,
    requiresSameUserLogin: true,
    accessModel: 'opaque_authenticated_revocable',
    disposition: 'attachment',
  };
}
export async function download(
  scope: TenantScope,
  bucket: R2Bucket,
  actor: Actor,
  token: string,
): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token))
    return new Response('Odkaz není dostupný nebo vypršel.', { status: 404 });
  const row = await scope
    .prepare(
      `SELECT d.name,d.sha256,d.size,d.mime,g.connection_id FROM document_grants g JOIN document_links l ON l.tenant_id=g.tenant_id AND l.id=g.link_id JOIN documents d ON d.tenant_id=l.tenant_id AND d.id=l.document_id WHERE g.tenant_id=?1 AND g.id=?2 AND g.user_id=?3 AND g.expires_at>?4 AND l.active=1`,
      await sha256Hex(token),
      actor.userId,
      now(),
    )
    .first<{
      name: string;
      sha256: string;
      size: number;
      mime: string;
      connection_id: string | null;
    }>();
  if (!row) return new Response('Odkaz není dostupný nebo vypršel.', { status: 404 });
  const bound = {
    userId: actor.userId,
    ...(row.connection_id ? { connectionId: row.connection_id } : {}),
  };
  await currentAccess(scope, bound, false);
  const obj = await bucket.get(objectKey(scope, row.sha256));
  if (!obj || obj.size !== row.size)
    return new Response('Originál dočasně není dostupný.', { status: 503 });
  // Recheck access after storage I/O before exposing the original stream.
  await currentAccess(scope, bound, false);
  const valid = await scope
    .prepare(
      `SELECT 1 FROM document_grants g JOIN document_links l ON l.tenant_id=g.tenant_id AND l.id=g.link_id WHERE g.tenant_id=?1 AND g.id=?2 AND g.expires_at>?3 AND l.active=1`,
      await sha256Hex(token),
      now(),
    )
    .first();
  if (!valid) {
    await obj.body.cancel();
    return new Response('Odkaz není dostupný nebo vypršel.', { status: 404 });
  }
  return originalResponse(obj.body, row);
}
export function originalResponse(
  body: ReadableStream,
  row: { name: string; size: number; mime: string },
): Response {
  return new Response(body, {
    headers: {
      'Content-Type': row.mime,
      'Content-Disposition': disposition(row.name, row.mime),
      'Content-Length': String(row.size),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
