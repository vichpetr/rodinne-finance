import { errorSummary } from '../log';
import { TenantScope } from '../tenancy';
import type { Bindings } from '../types';
import { encryptBackup, fromBase64, toBase64 } from './backup-format';
import { exportTenant, MAX_BACKUP_BYTES } from './export';
import { copyOriginals, type OriginalsResult } from './originals';
import {
  defaultFetcher,
  DriveAuthError,
  DriveError,
  ensureFolder,
  pruneBackups,
  refreshAccessToken,
  revokeToken,
  uploadFile,
  type Fetcher,
} from './google-api';

export const KEEP_BACKUPS = 8;
export const INTERVAL_DAYS = 7;

export type DriveEnv = Pick<
  Bindings,
  'DB' | 'FILES' | 'DRIVE_TOKEN_KEY' | 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET'
>;

export type DriveState = {
  tenant_id: string;
  connected_by: string | null;
  connected_by_email: string | null;
  connected_at: string | null;
  google_account: string | null;
  refresh_token_iv: string | null;
  refresh_token_enc: string | null;
  folder_id: string | null;
  public_key: string;
  key_fingerprint: string;
  key_created_at: string;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_file_id: string | null;
  last_file_name: string | null;
  last_size: number | null;
  last_error: string | null;
  consecutive_failures: number;
};

/** Záloha na Disk běží jen s klíčem DRIVE_TOKEN_KEY a nastaveným Google OAuth klientem. */
export function driveConfigured(env: Partial<DriveEnv>): boolean {
  return Boolean(env.DRIVE_TOKEN_KEY && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

async function tokenKey(secret: string): Promise<CryptoKey> {
  const raw = fromBase64(secret);
  if (raw.byteLength !== 32) throw new Error('DRIVE_TOKEN_KEY musí mít 32 bajtů');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function sealToken(
  secret: string,
  tenantId: string,
  token: string,
): Promise<{ iv: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(tenantId) },
    await tokenKey(secret),
    new TextEncoder().encode(token),
  );
  return { iv: toBase64(iv), ciphertext: toBase64(ciphertext) };
}

export async function openToken(
  secret: string,
  tenantId: string,
  sealed: { iv: string; ciphertext: string },
): Promise<string> {
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromBase64(sealed.iv),
      additionalData: new TextEncoder().encode(tenantId),
    },
    await tokenKey(secret),
    fromBase64(sealed.ciphertext),
  );
  return new TextDecoder().decode(plain);
}

export async function loadState(scope: TenantScope): Promise<DriveState | null> {
  return scope
    .prepare(
      `SELECT d.*, u.email AS connected_by_email FROM drive_backups d
       LEFT JOIN users u ON u.id = d.connected_by WHERE d.tenant_id = ?1`,
    )
    .first<DriveState>();
}

/** `rodinne-finance-<rodina>-YYYY-MM-DDTHHMMSSZ.rfbak` podle UTC času zálohy. */
export function backupFileName(tenantId: string, at: Date): string {
  const stamp = at
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/:/g, '');
  return `rodinne-finance-${safeTenant(tenantId)}-${stamp}.rfbak`;
}

function safeTenant(tenantId: string): string {
  return tenantId.replace(/[^A-Za-z0-9_-]/g, '_');
}

function filePattern(tenantId: string): RegExp {
  return new RegExp(
    `^rodinne-finance-${safeTenant(tenantId)}-\\d{4}-\\d{2}-\\d{2}(T\\d{6}Z)?\\.rfbak$`,
  );
}

export type RunResult =
  | {
      ok: true;
      fileName: string;
      size: number;
      pruned: number;
      originals: OriginalsResult | null;
    }
  | { ok: false; error: string; disconnected: boolean };

/** Ověří, že Disk připojil uživatel, který je pořád aktivním vlastníkem rodiny. */
async function connectorStillOwner(scope: TenantScope, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const row = await scope
    .prepare(
      `SELECT 1 AS ok FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.tenant_id = ?1 AND m.user_id = ?2 AND m.role = 'owner' AND u.disabled = 0`,
      userId,
    )
    .first<{ ok: number }>();
  return row?.ok === 1;
}

/** Jedna záloha rodiny na Disk. Chyby nevyhazuje, zapisuje je do stavu. */
export async function runDriveBackup(
  env: DriveEnv,
  scope: TenantScope,
  fetcher: Fetcher = defaultFetcher,
  now = new Date(),
): Promise<RunResult> {
  const nowIso = now.toISOString();
  const state = await loadState(scope);
  if (!state?.refresh_token_enc || !state.refresh_token_iv) {
    return { ok: false, error: 'Google Disk není připojený.', disconnected: true };
  }
  if (!driveConfigured(env)) {
    return { ok: false, error: 'Záloha na Disk není na serveru nastavená.', disconnected: false };
  }
  const secret = env.DRIVE_TOKEN_KEY!;
  let folderId = state.folder_id;
  try {
    if (!(await connectorStillOwner(scope, state.connected_by))) {
      await revokeStoredToken(env, state, fetcher);
      throw new DriveAuthError(
        'Uživatel, který Disk připojil, už není vlastníkem rodiny. Disk musí znovu připojit aktuální vlastník.',
      );
    }
    const refreshToken = await openToken(secret, scope.tenantId, {
      iv: state.refresh_token_iv,
      ciphertext: state.refresh_token_enc,
    }).catch(() => {
      throw new DriveAuthError(
        'Uložený přístup k Disku nejde přečíst (změnil se klíč). Připojte Disk znovu.',
      );
    });
    const accessToken = await refreshAccessToken(fetcher, {
      clientId: env.GOOGLE_CLIENT_ID!,
      clientSecret: env.GOOGLE_CLIENT_SECRET!,
      refreshToken,
    });
    folderId = await ensureFolder(fetcher, accessToken, state.folder_id);
    const data = await exportTenant(env.DB, scope, MAX_BACKUP_BYTES);
    const file = await encryptBackup(state.public_key, data.gzip, {
      tenant: scope.tenantId,
      createdAt: nowIso,
      tables: data.tables,
    });
    const fileName = backupFileName(scope.tenantId, now);
    const fileId = await uploadFile(fetcher, accessToken, folderId, fileName, file);
    // Úspěch se zapíše hned; selhání úklidu starých souborů zálohu nezneplatní.
    // Stav se mění jen u připojení, se kterým běh začal: souběžné znovupřipojení nepřepíše.
    await scope
      .prepare(
        `UPDATE drive_backups SET folder_id = ?2, last_attempt_at = ?3, last_success_at = ?3,
           last_file_id = ?4, last_file_name = ?5, last_size = ?6, last_error = NULL,
           consecutive_failures = 0 WHERE tenant_id = ?1 AND refresh_token_enc IS ?7`,
        folderId,
        nowIso,
        fileId,
        fileName,
        file.byteLength,
        state.refresh_token_enc,
      )
      .run();
    let pruned = 0;
    try {
      pruned = await pruneBackups(
        fetcher,
        accessToken,
        folderId,
        filePattern(scope.tenantId),
        KEEP_BACKUPS,
        fileId,
      );
    } catch (error) {
      console.warn('drive prune failed', scope.tenantId, describe(error));
    }
    // Originály dokladů až po uložené záloze dat; jejich chyba zálohu nezneplatní, dožene se příště.
    let originals: OriginalsResult | null = null;
    try {
      originals = await copyOriginals(
        scope,
        env.FILES,
        fetcher,
        accessToken,
        { folderId, publicKey: state.public_key, fingerprint: state.key_fingerprint },
        now,
      );
    } catch (error) {
      console.warn('drive originals failed', scope.tenantId, describe(error));
    }
    return { ok: true, fileName, size: file.byteLength, pruned, originals };
  } catch (error) {
    const disconnected = error instanceof DriveAuthError;
    const message = error instanceof DriveError ? error.message : 'Neočekávaná chyba při záloze.';
    console.warn('drive backup failed', scope.tenantId, describe(error));
    await scope
      .prepare(
        `UPDATE drive_backups SET folder_id = ?2, last_attempt_at = ?3, last_error = ?4,
           consecutive_failures = consecutive_failures + 1,
           refresh_token_iv = CASE WHEN ?5 THEN NULL ELSE refresh_token_iv END,
           refresh_token_enc = CASE WHEN ?5 THEN NULL ELSE refresh_token_enc END
         WHERE tenant_id = ?1 AND refresh_token_enc IS ?6`,
        folderId,
        nowIso,
        message,
        disconnected ? 1 : 0,
        state.refresh_token_enc,
      )
      .run();
    return { ok: false, error: message, disconnected };
  }
}

function describe(error: unknown): string {
  return error instanceof DriveError ? `DriveError: ${error.message}` : errorSummary(error);
}

/**
 * Noční běh: zálohuje rodiny s připojeným Diskem, jejichž poslední úspěšná záloha je starší
 * než 7 dní (nebo žádná). Chyba jedné rodiny neovlivní ostatní.
 */
export async function runDriveBackups(
  env: DriveEnv,
  fetcher: Fetcher = defaultFetcher,
  now = new Date(),
): Promise<Record<string, 'ok' | 'failed'>> {
  if (!driveConfigured(env)) return {};
  // Margin of an hour so a backup at 01:31 is due again at the cron a week later.
  const cutoff = new Date(now.getTime() - INTERVAL_DAYS * 86_400_000 + 3_600_000).toISOString();
  const due = await env.DB.prepare(
    `SELECT d.tenant_id, t.name FROM drive_backups d JOIN tenants t ON t.id = d.tenant_id
     WHERE d.refresh_token_enc IS NOT NULL AND t.archived_at IS NULL AND (d.last_success_at IS NULL OR d.last_success_at < ?1)
     ORDER BY d.tenant_id`,
  )
    .bind(cutoff)
    .all<{ tenant_id: string; name: string }>();
  const result: Record<string, 'ok' | 'failed'> = {};
  for (const row of due.results) {
    const scope = new TenantScope(env.DB, {
      tenantId: row.tenant_id,
      tenantName: row.name,
      role: 'owner',
      modules: null,
    });
    try {
      result[row.tenant_id] = (await runDriveBackup(env, scope, fetcher, now)).ok ? 'ok' : 'failed';
    } catch (error) {
      console.error('drive backup crashed', row.tenant_id, describe(error));
      result[row.tenant_id] = 'failed';
    }
  }
  return result;
}

/**
 * Odvolá refresh token u Googlu (best effort); stav v D1 maže volající. Revoke ruší autorizaci
 * celého Google účtu pro náš klient, proto jen u posledního připojení téhož účtu a nikdy
 * u neznámého účtu (token se pak jen zapomene).
 */
export async function revokeStoredToken(
  env: DriveEnv,
  state: DriveState,
  fetcher: Fetcher = defaultFetcher,
): Promise<void> {
  if (!env.DRIVE_TOKEN_KEY || !state.refresh_token_enc || !state.refresh_token_iv) return;
  if (!state.google_account) return;
  // Systémový dotaz přes rodiny jako v runDriveBackups, jen nad účtem a existencí tokenu.
  const shared = await env.DB.prepare(
    `SELECT 1 AS used FROM drive_backups WHERE google_account = ?1 AND tenant_id <> ?2
       AND refresh_token_enc IS NOT NULL LIMIT 1`,
  )
    .bind(state.google_account, state.tenant_id)
    .first<{ used: number }>();
  if (shared) return;
  try {
    const token = await openToken(env.DRIVE_TOKEN_KEY, state.tenant_id, {
      iv: state.refresh_token_iv,
      ciphertext: state.refresh_token_enc,
    });
    if (!(await revokeToken(fetcher, token))) console.warn('drive revoke refused');
  } catch (error) {
    console.warn('drive revoke failed', describe(error));
  }
}
