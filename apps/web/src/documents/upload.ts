import { documentMemory, hasDocumentMemory } from './memory';
import { changeSnapshotGuard } from '../changes';
import { sha256Hex } from '../crypto';
import { ToolError } from '../mcp/tools';
import { opaqueId } from '../mcp/write-validation';
import type { TenantScope } from '../tenancy';
import { detect, FILE_LIMIT, filename, hash, PART_SIZE } from './files';
export type Actor = { userId: string; connectionId?: string };
export const now = () => new Date().toISOString();
const denied = () =>
  new ToolError('Nahrávání není dostupné, vypršelo nebo se změnilo. Obnovte jeho stav.');
export function accessSql(write: boolean): string {
  return `EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=?1 AND m.user_id=?2 AND u.disabled=0 AND ${write ? "m.role='owner'" : "(m.role IN ('owner','member') OR EXISTS(SELECT 1 FROM json_each(m.modules) WHERE value='documents'))"}) AND (?3 IS NULL OR EXISTS(SELECT 1 FROM mcp_connections c JOIN mcp_connection_households h ON h.connection_id=c.id AND h.tenant_id=?1 WHERE c.id=?3 AND c.user_id=?2 AND c.revoked_at IS NULL AND c.created_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') AND instr(' '||c.scopes||' ',' mcp:${write ? 'write' : 'read'} ')>0${write ? " AND h.level IN ('propose','apply')" : ''} AND (h.modules IS NULL OR EXISTS(SELECT 1 FROM json_each(h.modules) WHERE value='documents'))))`;
}
export function accessGuard(scope: TenantScope, actor: Actor, write = true): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?4,NULL WHERE NOT (${accessSql(write)})`,
    actor.userId,
    actor.connectionId ?? null,
    crypto.randomUUID(),
  );
}
export async function currentAccess(scope: TenantScope, actor: Actor, write = true): Promise<void> {
  scope.require('documents', write ? 'write' : 'read');
  const r = await scope
    .prepare(
      `SELECT 1 AS ok WHERE ?1 IS NOT NULL AND ${accessSql(write)}`,
      actor.userId,
      actor.connectionId ?? null,
    )
    .first();
  if (!r) throw denied();
}
export type Upload = {
  id: string;
  user_id: string;
  connection_id: string | null;
  client_id: string;
  name: string;
  expected_hash: string;
  size: number;
  next_part: number;
  state: string;
  lease: string | null;
  lease_until: string | null;
  mime: string | null;
  document_id: string | null;
  expires_at: string;
};
const columns =
  'id,user_id,connection_id,client_id,name,expected_hash,size,next_part,state,lease,lease_until,mime,document_id,expires_at';
export async function upload(
  scope: TenantScope,
  actor: Actor,
  id: string,
  live = true,
): Promise<Upload> {
  opaqueId(id);
  await currentAccess(scope, actor);
  const r = await scope
    .prepare(
      `SELECT ${columns} FROM document_uploads WHERE tenant_id=?1 AND id=?2 AND user_id=?3 AND connection_id IS ?4`,
      id,
      actor.userId,
      actor.connectionId ?? null,
    )
    .first<Upload>();
  if (!r || (live && r.state !== 'verified' && r.expires_at <= now())) throw denied();
  return r;
}
const status = (r: Upload) => ({
  uploadId: r.id,
  state: r.state,
  name: r.name,
  size: r.size,
  sha256: r.expected_hash,
  nextPart: r.next_part,
  partSize: PART_SIZE,
  expiresAt: r.expires_at,
  documentId: r.document_id,
  detectedType: r.mime,
  publication: 'approval_required',
});
export async function uploadStatus(scope: TenantScope, actor: Actor, id: string) {
  return status(await upload(scope, actor, id));
}
export async function startUpload(
  scope: TenantScope,
  actor: Actor,
  args: { clientUploadId: string; name: string; size: number; sha256: string },
) {
  await currentAccess(scope, actor);
  opaqueId(args.clientUploadId);
  filename(args.name);
  if (
    !Number.isInteger(args.size) ||
    args.size < 1 ||
    args.size > FILE_LIMIT ||
    !/^[a-f0-9]{64}$/.test(args.sha256)
  )
    throw new ToolError('Neplatná velikost nebo SHA-256. Limit je 10 MiB.');
  const old = await scope
    .prepare(
      `SELECT ${columns} FROM document_uploads WHERE tenant_id=?1 AND user_id=?2 AND client_id=?3`,
      actor.userId,
      args.clientUploadId,
    )
    .first<Upload>();
  if (old) {
    if (
      old.expected_hash !== args.sha256 ||
      old.size !== args.size ||
      old.name !== args.name ||
      old.connection_id !== (actor.connectionId ?? null)
    )
      throw denied();
    return uploadStatus(scope, actor, old.id);
  }
  const id = crypto.randomUUID(),
    expires = new Date(Date.now() + 3600000).toISOString();
  try {
    await scope.batch([
      accessGuard(scope, actor),
      scope.prepare(
        `INSERT INTO document_uploads(tenant_id,id,user_id,connection_id,client_id,name,expected_hash,size,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)`,
        id,
        actor.userId,
        actor.connectionId ?? null,
        args.clientUploadId,
        args.name,
        args.sha256,
        args.size,
        expires,
      ),
    ]);
  } catch {
    throw new ToolError(
      'Nahrávání nelze založit; limit je 10 nových souborů za 24 hodin. Při ztracené odpovědi načtěte stav stejného clientUploadId.',
    );
  }
  return uploadStatus(scope, actor, id);
}
const partKey = (scope: TenantScope, id: string, index: number) =>
  `document-staging/${scope.tenantId}/${id}/${index}`;
export const objectKey = (scope: TenantScope, sha: string) =>
  `document-originals/${scope.tenantId}/${sha}`;
export async function immutablePut(
  bucket: R2Bucket,
  key: string,
  bytes: Uint8Array,
  sha: string,
): Promise<void> {
  const result = await bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: '*' }, sha256: sha });
  if (!result) {
    const old = await bucket.get(key);
    if (
      !old ||
      old.size !== bytes.length ||
      (await hash(new Uint8Array(await old.arrayBuffer()))) !== sha
    )
      throw new ToolError('Obsah nelze bezpečně uložit. Založte nové nahrávání.');
  }
}
function expiryGuard(scope: TenantScope, id: string): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?3,NULL WHERE NOT EXISTS(SELECT 1 FROM document_uploads WHERE tenant_id=?1 AND id=?2 AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
    id,
    crypto.randomUUID(),
  );
}
export async function putPart(
  scope: TenantScope,
  bucket: R2Bucket,
  actor: Actor,
  args: { uploadId: string; part: number; sha256: string },
  bytes: Uint8Array,
) {
  const r = await upload(scope, actor, args.uploadId);
  const count = Math.ceil(r.size / PART_SIZE),
    expected = args.part === count - 1 ? r.size - args.part * PART_SIZE : PART_SIZE;
  if (
    !Number.isInteger(args.part) ||
    args.part < 0 ||
    args.part >= count ||
    bytes.length !== expected ||
    (await hash(bytes)) !== args.sha256
  )
    throw new ToolError('Část má chybnou velikost, pořadí nebo hash.');
  const old = await scope
    .prepare(
      'SELECT hash,size FROM document_parts WHERE tenant_id=?1 AND upload_id=?2 AND part=?3',
      r.id,
      args.part,
    )
    .first<{ hash: string; size: number }>();
  if (old) {
    if (old.hash !== args.sha256 || old.size !== bytes.length) throw denied();
    return status(r);
  }
  if (r.state !== 'uploading' || r.next_part !== args.part) throw denied();
  await immutablePut(bucket, partKey(scope, r.id, args.part), bytes, args.sha256);
  try {
    await scope.batch([
      accessGuard(scope, actor),
      expiryGuard(scope, r.id),
      changeSnapshotGuard(scope, {
        entity: 'document_uploads',
        id: r.id,
        values: { state: 'uploading', next_part: args.part, expires_at: r.expires_at },
      }),
      scope.prepare(
        `INSERT INTO document_parts(tenant_id,upload_id,part,hash,size) SELECT ?1,?2,?3,?4,?5 WHERE ?6>strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        r.id,
        args.part,
        args.sha256,
        bytes.length,
        r.expires_at,
      ),
      scope.prepare(
        `UPDATE document_uploads SET next_part=next_part+1 WHERE tenant_id=?1 AND id=?2 AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        r.id,
      ),
    ]);
  } catch {
    const saved = await scope
      .prepare(
        'SELECT hash FROM document_parts WHERE tenant_id=?1 AND upload_id=?2 AND part=?3',
        r.id,
        args.part,
      )
      .first<string>('hash');
    if (saved !== args.sha256) throw denied();
  }
  return uploadStatus(scope, actor, r.id);
}
export async function finalizeUpload(
  scope: TenantScope,
  bucket: R2Bucket,
  actor: Actor,
  id: string,
  ticket?: symbol,
): Promise<ReturnType<typeof status>> {
  if (!hasDocumentMemory(ticket))
    return documentMemory((held) => finalizeUpload(scope, bucket, actor, id, held));
  const r = await upload(scope, actor, id);
  if (r.state === 'verified') return status(r);
  const count = Math.ceil(r.size / PART_SIZE);
  if (r.next_part !== count) throw denied();
  const lease = crypto.randomUUID(),
    until = new Date(Date.now() + 120000).toISOString();
  const claimed = await scope.batch([
    accessGuard(scope, actor),
    scope.prepare(
      `UPDATE document_uploads SET state='finalizing',lease=?3,lease_until=?4 WHERE tenant_id=?1 AND id=?2 AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND (state='uploading' OR (state='finalizing' AND lease_until<strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
      id,
      lease,
      until,
    ),
  ]);
  if (claimed[1]!.meta.changes !== 1) throw denied();
  try {
    const parts = await scope
      .prepare(
        'SELECT part,hash,size FROM document_parts WHERE tenant_id=?1 AND upload_id=?2 ORDER BY part',
        id,
      )
      .all<{ part: number; hash: string; size: number }>();
    if (parts.results.length !== count) throw denied();
    const bytes = new Uint8Array(r.size);
    let offset = 0;
    for (const [index, p] of parts.results.entries()) {
      if (p.part !== index) throw denied();
      const o = await bucket.get(partKey(scope, id, index));
      if (!o || o.size !== p.size) throw denied();
      const b = new Uint8Array(await o.arrayBuffer());
      if ((await hash(b)) !== p.hash) throw denied();
      bytes.set(b, offset);
      offset += b.length;
    }
    if (offset !== r.size || (await hash(bytes)) !== r.expected_hash) throw denied();
    const mime = await detect(bytes),
      docId = 'doc-' + (await sha256Hex(scope.tenantId + ':' + r.expected_hash));
    await currentAccess(scope, actor);
    await immutablePut(bucket, objectKey(scope, r.expected_hash), bytes, r.expected_hash);
    await scope.batch([
      accessGuard(scope, actor),
      expiryGuard(scope, r.id),
      changeSnapshotGuard(scope, {
        entity: 'document_uploads',
        id,
        values: { state: 'finalizing', lease },
      }),
      scope.prepare(
        `UPDATE document_uploads SET state='verified',mime=?3,document_id=?4,lease=NULL,lease_until=NULL WHERE tenant_id=?1 AND id=?2`,
        id,
        mime,
        docId,
      ),
    ]);
    return uploadStatus(scope, actor, id);
  } catch (error) {
    await scope
      .prepare(
        `UPDATE document_uploads SET state='uploading',lease=NULL,lease_until=NULL WHERE tenant_id=?1 AND id=?2 AND state='finalizing' AND lease=?3`,
        id,
        lease,
      )
      .run();
    throw error;
  }
}
