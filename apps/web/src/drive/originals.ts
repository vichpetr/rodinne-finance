import { objectKey } from '../documents/upload';
import type { TenantScope } from '../tenancy';
import { encryptBackup } from './backup-format';
import { uploadFile, type Fetcher } from './google-api';

/** Jeden běh zálohy nahraje nejvýš tolik originálů a bajtů; zbytek dožene další běh. */
export const ORIGINALS_PER_RUN = 100;
export const ORIGINAL_BYTES_PER_RUN = 200 * 1024 * 1024;

export type OriginalsResult = { copied: number; failed: number; remaining: number };

/** `rodinne-finance-<rodina>-doklad-<sha256>-<otisk klíče>.rfdoc`; úklid záloh (.rfbak) je nemaže. */
export function originalFileName(tenantId: string, sha256: string, fingerprint: string): string {
  return `rodinne-finance-${tenantId.replace(/[^A-Za-z0-9_-]/g, '_')}-doklad-${sha256}-${fingerprint}.rfdoc`;
}

/**
 * Originály dokladů rodiny (zveřejněné doklady a doklady přijaté k párování), které v dané složce
 * pod aktuálním klíčem ještě nejsou. Každý se šifruje zvlášť stejným klíčem jako záloha dat.
 */
async function pendingOriginals(
  scope: TenantScope,
  folderId: string,
  fingerprint: string,
): Promise<{ sha256: string; mime: string; size: number }[]> {
  const rows = await scope
    .prepare(
      `SELECT o.sha256, max(o.mime) AS mime, max(o.size) AS size FROM (
         SELECT d.sha256, d.mime, d.size FROM documents d WHERE d.tenant_id = ?1
         UNION ALL
         SELECT i.sha256, u.mime, u.size FROM document_intakes i
         JOIN document_uploads u ON u.tenant_id = i.tenant_id AND u.id = i.upload_id
         WHERE i.tenant_id = ?1 AND u.state = 'verified'
       ) o
       WHERE NOT EXISTS (SELECT 1 FROM drive_document_copies c WHERE c.tenant_id = ?1
         AND c.folder_id = ?2 AND c.key_fingerprint = ?3 AND c.sha256 = o.sha256)
       GROUP BY o.sha256 ORDER BY o.sha256`,
      folderId,
      fingerprint,
    )
    .all<{ sha256: string; mime: string; size: number }>();
  return rows.results;
}

export async function copyOriginals(
  scope: TenantScope,
  files: R2Bucket,
  fetcher: Fetcher,
  accessToken: string,
  target: { folderId: string; publicKey: string; fingerprint: string },
  now: Date,
): Promise<OriginalsResult> {
  const sorted = await pendingOriginals(scope, target.folderId, target.fingerprint);
  // Náhodný začátek v pořadí: originály, které stále selhávají, nesmí natrvalo zablokovat zbytek.
  const start = sorted.length ? crypto.getRandomValues(new Uint32Array(1))[0]! % sorted.length : 0;
  const pending = [...sorted.slice(start), ...sorted.slice(0, start)];
  let copied = 0,
    failed = 0,
    bytes = 0;
  for (const doc of pending) {
    if (copied + failed >= ORIGINALS_PER_RUN || bytes + doc.size > ORIGINAL_BYTES_PER_RUN) break;
    bytes += doc.size;
    try {
      const object = await files.get(objectKey(scope, doc.sha256));
      if (!object) throw new Error('missing original');
      const data = new Uint8Array(await object.arrayBuffer());
      const file = await encryptBackup(target.publicKey, data, {
        tenant: scope.tenantId,
        createdAt: now.toISOString(),
        tables: {},
        document: { sha256: doc.sha256, mime: doc.mime },
      });
      const fileId = await uploadFile(
        fetcher,
        accessToken,
        target.folderId,
        originalFileName(scope.tenantId, doc.sha256, target.fingerprint),
        file,
      );
      await scope
        .prepare(
          `INSERT OR IGNORE INTO drive_document_copies (tenant_id, folder_id, key_fingerprint, sha256, file_id, size)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
          target.folderId,
          target.fingerprint,
          doc.sha256,
          fileId,
          doc.size,
        )
        .run();
      copied++;
    } catch (error) {
      console.warn(
        'drive original failed',
        scope.tenantId,
        error instanceof Error ? error.name : 'error',
      );
      failed++;
    }
  }
  return { copied, failed, remaining: pending.length - copied };
}

/** Kolik originálů dokladů rodina má a kolik z nich už je ve složce pod aktuálním klíčem. */
export async function originalsStatus(
  scope: TenantScope,
  folderId: string | null,
  fingerprint: string,
): Promise<{ total: number; copied: number }> {
  const row = await scope
    .prepare(
      `WITH o AS (
         SELECT d.sha256 FROM documents d WHERE d.tenant_id = ?1
         UNION
         SELECT i.sha256 FROM document_intakes i
         JOIN document_uploads u ON u.tenant_id = i.tenant_id AND u.id = i.upload_id
         WHERE i.tenant_id = ?1 AND u.state = 'verified'
       )
       SELECT count(*) AS total, count(c.sha256) AS copied FROM o
       LEFT JOIN drive_document_copies c ON c.tenant_id = ?1 AND c.folder_id = ?2
         AND c.key_fingerprint = ?3 AND c.sha256 = o.sha256`,
      folderId,
      fingerprint,
    )
    .first<{ total: number; copied: number }>();
  return { total: row?.total ?? 0, copied: row?.copied ?? 0 };
}
