import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getSessionUser } from '../auth';
import { base64url, randomToken, sha256, timingSafeEqual } from '../crypto';
import { escape, formatDateTime, page, userActions, tenantPage } from '../layout';
import { setFlash } from '../flash';
import { icon } from '../icons';
import { button, callout, confirmAction, confirmed, infoTip } from '../ui';
import { listMemberships, TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { generateBackupKeyPair, type BackupKeyPair } from './backup-format';
import {
  driveConfigured,
  INTERVAL_DAYS,
  KEEP_BACKUPS,
  loadState,
  revokeStoredToken,
  runDriveBackup,
  sealToken,
  type DriveState,
} from './drive-backup';
import { originalsStatus } from './originals';
import {
  defaultFetcher,
  DRIVE_SCOPE,
  DriveError,
  exchangeDriveCode,
  FOLDER_NAME,
} from './google-api';

const GOOGLE_CONSENT_ORIGIN = 'https://accounts.google.com';

const DRIVE_COOKIE = 'drive_connect';
const cookieOptions = {
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  prefix: 'host',
} as const;
const NOT_CONFIGURED = 'Záloha na Disk není na serveru nastavená.';

type Pending = { s: string; v: string; t: string; u: string };

const basePath = (tenantId: string) => `/t/${encodeURIComponent(tenantId)}/zaloha`;

function audit(
  scope: TenantScope,
  userId: string,
  action: 'insert' | 'update' | 'delete',
  before: unknown,
  after: unknown,
): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO audit_log (tenant_id, user_id, source, entity, entity_id, action, before, after)
     VALUES (?1, ?2, 'ui', 'drive_backups', ?1, ?3, ?4, ?5)`,
    userId,
    action,
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
  );
}

/** Jen neutajené údaje o nastavení; tokeny ani klíče do auditu nepatří. */
function auditView(state: Pick<DriveState, 'connected_by' | 'key_fingerprint' | 'folder_id'>) {
  return {
    connected_by: state.connected_by,
    key_fingerprint: state.key_fingerprint,
    folder_id: state.folder_id,
  };
}

function formatSize(bytes: number | null): string {
  if (bytes === null) return '–';
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} KiB`;
  return `${(bytes / 1024 / 1024).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} MiB`;
}

function keyPage(c: Context<AppEnv>, tenantId: string, tenantName: string, keys: BackupKeyPair) {
  const json = JSON.stringify(keys.privateJwk, null, 2);
  const fileName = `rodinne-finance-${tenantId.replace(/[^A-Za-z0-9_-]/g, '_')}-klic-${keys.fingerprint}.json`;
  const href = `data:application/json;charset=utf-8,${encodeURIComponent(json)}`;
  c.header('Cache-Control', 'no-store');
  return c.html(
    page(
      'Klíč k zálohám',
      `<p><a href="${basePath(tenantId)}">← Záloha na Google Disk</a></p>` +
        `<h1>Soukromý klíč k zálohám – ${escape(tenantName)}</h1>` +
        '<div class="card">' +
        callout(
          'warning',
          '<p><strong>Uložte si ho hned. Aplikace ho nemá a znovu ho neukáže.</strong> ' +
            'Bez něj zálohy na Disku nepůjde rozšifrovat. Neukládejte ho na stejný Google Disk jako zálohy; ' +
            'patří do správce hesel nebo na offline médium.</p>',
          true,
        ) +
        `<p>Otisk klíče: <code>${escape(keys.fingerprint)}</code></p>` +
        `<p><a class="button" href="${escape(href)}" download="${escape(fileName)}">${icon('download', 16)}Stáhnout klíč (${escape(fileName)})</a></p>` +
        `<label>Klíč (JWK) ke zkopírování<textarea readonly rows="10" cols="80" spellcheck="false">${escape(json)}</textarea></label>` +
        `<p><a href="${basePath(tenantId)}">Klíč mám uložený, pokračovat</a></p></div>`,
      userActions(c.get('user')?.email ?? ''),
    ),
  );
}

function statusSection(
  state: DriveState | null,
  configured: boolean,
  base: string,
  originals: { total: number; copied: number } | null = null,
): string {
  if (!state?.refresh_token_enc) {
    const lost = state
      ? callout(
          'error',
          `<p>Disk je odpojený${state.last_error ? `: ${escape(state.last_error)}` : '.'}</p>`,
        )
      : '<p>Google Disk zatím není připojený.</p>';
    const connect = configured
      ? `<form class="inline" method="post" action="${base}/pripojit">${button('Připojit Google Disk', { icon: 'link' })}</form>`
      : '';
    return lost + connect;
  }
  const result = state.last_error
    ? `<span class="error-text">chyba: ${escape(state.last_error)}</span>`
    : state.last_success_at
      ? 'v pořádku'
      : '–';
  const folder = state.folder_id
    ? `<a href="https://drive.google.com/drive/folders/${encodeURIComponent(state.folder_id)}" rel="noreferrer" target="_blank">${escape(FOLDER_NAME)}</a>`
    : `${escape(FOLDER_NAME)} <span class="muted">(vznikne při první záloze)</span>`;
  return (
    '<div class="table-wrap"><table><tbody>' +
    `<tr><th>Stav</th><td>Připojeno uživatelem ${escape(state.connected_by_email ?? '–')} ${escape(formatDateTime(state.connected_at))}</td></tr>` +
    `<tr><th>Složka</th><td>${folder}</td></tr>` +
    `<tr><th>Poslední pokus</th><td>${escape(state.last_attempt_at ? formatDateTime(state.last_attempt_at) : '–')}</td></tr>` +
    `<tr><th>Poslední úspěšná záloha</th><td>${escape(state.last_success_at ? formatDateTime(state.last_success_at) : 'zatím žádná')}` +
    `${state.last_file_name ? ` <span class="muted">${escape(state.last_file_name)}</span>` : ''}</td></tr>` +
    `<tr><th>Velikost</th><td>${escape(formatSize(state.last_size))}</td></tr>` +
    `<tr><th>Výsledek</th><td>${result}</td></tr>` +
    (originals
      ? `<tr><th>Originály dokladů</th><td>${originals.copied} z ${originals.total} na Disku${
          originals.total > originals.copied
            ? ' <span class="muted">(zbytek se nahraje při další záloze)</span>'
            : ''
        }</td></tr>`
      : '') +
    '</tbody></table></div>' +
    '<div class="actions">' +
    (configured
      ? `<form class="inline" method="post" action="${base}/spustit">${button('Zálohovat teď', { icon: 'upload' })}</form>`
      : '') +
    confirmAction({
      action: `${base}/odpojit`,
      text: 'Odpojit',
      icon: 'unlink',
      question:
        'Odpojit Google Disk? Aplikace zruší své oprávnění i šifrovací klíč; soubory na Disku zůstanou. Pro další zálohy bude potřeba Disk připojit znovu a uložit si nový klíč.',
      confirm: 'Ano, odpojit Disk',
    }) +
    '</div>'
  );
}

/** Stránka /t/:tenantId/zaloha; jen pro aktuálního vlastníka rodiny. */
export function driveRoutes() {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    if (c.get('tenant').membership.role !== 'owner') return c.text('Přístup odepřen', 403);
    await next();
  });

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    const base = basePath(tenant.tenantId);
    const configured = driveConfigured(c.env);
    const state = await loadState(tenant);
    const originals = state?.refresh_token_enc
      ? await originalsStatus(tenant, state.folder_id, state.key_fingerprint)
      : null;
    // Formulář „Připojit Google Disk“ končí přesměrováním na Google a form-action platí i pro ně.
    if (configured) c.set('formAction', GOOGLE_CONSENT_ORIGIN);
    const keyInfo = state
      ? `<h2>Šifrovací klíč</h2><div class="card"><p>Zálohy se šifrují veřejným klíčem s otiskem <code>${escape(state.key_fingerprint)}</code> ` +
        `(vytvořen ${escape(formatDateTime(state.key_created_at))}). Soukromý klíč má jen vlastník, aplikace ho neuchovává.</p>` +
        (configured
          ? `<form class="inline" method="post" action="${base}/klic">${button('Vytvořit nový klíč', { variant: 'secondary', icon: 'key' })}</form> ` +
            '<span class="muted">Další zálohy půjdou otevřít jen novým klíčem; starší zůstanou na starém.</span>'
          : '') +
        '</div>'
      : '';
    return c.html(
      await tenantPage(
        c,
        'Záloha na Google Disk',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<h1>Záloha na Google Disk ${infoTip(
            'zaloha',
            `Jednou za ${INTERVAL_DAYS} dní aplikace nahraje šifrovanou zálohu dat jen této rodiny do složky „${escape(FOLDER_NAME)}“ ` +
              `na Disku vlastníka, který ho připojil. Aplikace vidí jen soubory, které sama vytvořila; ponechává posledních ${KEEP_BACKUPS} záloh. ` +
              'Originály dokladů (účtenky, faktury) se k ní přidávají jako samostatné šifrované soubory .rfdoc a nikdy se nemažou. Originály bankovních výpisů v záloze nejsou.',
            'Jak záloha funguje',
          )}</h1>` +
          (configured ? '' : callout('warning', `<p>${NOT_CONFIGURED}</p>`)) +
          `<div class="card">${statusSection(state, configured, base, originals)}</div>` +
          keyInfo,
      ),
    );
  });

  app.post('/pripojit', async (c) => {
    if (!driveConfigured(c.env)) return c.text(NOT_CONFIGURED, 503);
    const tenant = c.get('tenant');
    const user = c.get('user');
    const pending: Pending = { s: randomToken(), v: randomToken(), t: tenant.tenantId, u: user.id };
    setCookie(c, DRIVE_COOKIE, base64url(new TextEncoder().encode(JSON.stringify(pending))), {
      ...cookieOptions,
      maxAge: 600,
    });
    const url = new URL('/o/oauth2/v2/auth', GOOGLE_CONSENT_ORIGIN);
    url.search = new URLSearchParams({
      client_id: c.env.GOOGLE_CLIENT_ID!,
      redirect_uri: new URL('/auth/callback', c.req.url).toString(),
      response_type: 'code',
      scope: `openid ${DRIVE_SCOPE}`,
      state: pending.s,
      code_challenge: base64url(await sha256(pending.v)),
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      login_hint: user.email,
    }).toString();
    return c.redirect(url.toString(), 303);
  });

  app.post('/spustit', async (c) => {
    if (!driveConfigured(c.env)) return c.text(NOT_CONFIGURED, 503);
    const tenant = c.get('tenant');
    const result = await runDriveBackup(c.env, tenant);
    if (result.ok) setFlash(c, 'drive_backup_done');
    else setFlash(c, 'drive_backup_failed', { s: result.error });
    return c.redirect(basePath(tenant.tenantId), 303);
  });

  app.post('/klic', async (c) => {
    if (!driveConfigured(c.env)) return c.text(NOT_CONFIGURED, 503);
    const tenant = c.get('tenant');
    const state = await loadState(tenant);
    if (!state) return c.redirect(basePath(tenant.tenantId), 303);
    const keys = await generateBackupKeyPair();
    await tenant.batch([
      tenant.prepare(
        `UPDATE drive_backups SET public_key = ?2, key_fingerprint = ?3,
           key_created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE tenant_id = ?1`,
        keys.publicKey,
        keys.fingerprint,
      ),
      audit(tenant, c.get('user').id, 'update', auditView(state), {
        ...auditView(state),
        key_fingerprint: keys.fingerprint,
      }),
    ]);
    return keyPage(c, tenant.tenantId, tenant.membership.tenantName, keys);
  });

  app.post('/odpojit', async (c) => {
    const tenant = c.get('tenant');
    if (!confirmed(await c.req.parseBody())) {
      setFlash(c, 'confirm_required');
      return c.redirect(basePath(tenant.tenantId), 303);
    }
    const state = await loadState(tenant);
    if (state) {
      await revokeStoredToken(c.env, state);
      await tenant.batch([
        tenant.prepare('DELETE FROM drive_backups WHERE tenant_id = ?1'),
        audit(tenant, c.get('user').id, 'delete', auditView(state), null),
      ]);
    }
    setFlash(c, 'drive_disconnected');
    return c.redirect(basePath(tenant.tenantId), 303);
  });

  return app;
}

function readPending(value: string | undefined): Pending | null {
  if (!value) return null;
  try {
    const json = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const parsed = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(json, (ch) => ch.charCodeAt(0))),
    );
    if (
      typeof parsed?.s === 'string' &&
      typeof parsed.v === 'string' &&
      typeof parsed.t === 'string' &&
      typeof parsed.u === 'string'
    ) {
      return parsed as Pending;
    }
  } catch {
    // poškozená cookie
  }
  return null;
}

function failPage(c: Context<AppEnv>, tenantId: string, message: string, status: 400 | 403 | 503) {
  return c.html(
    page(
      'Záloha na Google Disk',
      `${callout('error', `<p>${escape(message)}</p>`, true)}<p><a href="${basePath(tenantId)}">Zpět na zálohu</a></p>`,
    ),
    status,
  );
}

/**
 * Callback připojení Disku na sdíleném /auth/callback. Vrací null, pokud požadavek nepatří
 * k připojení Disku (chybí cookie nebo nesedí state) – pak pokračuje běžné přihlášení.
 */
export async function driveCallback(c: Context<AppEnv>): Promise<Response | null> {
  const pending = readPending(getCookie(c, DRIVE_COOKIE, 'host'));
  const returnedState = c.req.query('state');
  if (!pending || !returnedState || !timingSafeEqual(pending.s, returnedState)) return null;
  deleteCookie(c, DRIVE_COOKIE, cookieOptions);

  if (!driveConfigured(c.env)) return failPage(c, pending.t, NOT_CONFIGURED, 503);
  if (c.req.query('error')) {
    return failPage(c, pending.t, 'Připojení Google Disku bylo zrušeno.', 400);
  }
  const user = await getSessionUser(c);
  const membership = user
    ? (await listMemberships(c.env.DB, user.id)).find((m) => m.tenantId === pending.t)
    : undefined;
  if (!user || user.id !== pending.u || membership?.role !== 'owner') {
    return failPage(c, pending.t, 'Disk může připojit jen přihlášený vlastník rodiny.', 403);
  }
  c.set('user', user);
  const code = c.req.query('code');
  if (!code) return failPage(c, pending.t, 'Google nevrátil autorizační kód.', 400);

  let refreshToken: string;
  let googleAccount: string | null;
  try {
    ({ refreshToken, googleAccount } = await exchangeDriveCode(defaultFetcher, {
      clientId: c.env.GOOGLE_CLIENT_ID!,
      clientSecret: c.env.GOOGLE_CLIENT_SECRET!,
      redirectUri: new URL('/auth/callback', c.req.url).toString(),
      code,
      codeVerifier: pending.v,
    }));
  } catch (error) {
    console.warn('drive connect failed', error instanceof Error ? error.message : 'unknown');
    const message =
      error instanceof DriveError ? error.message : 'Připojení Google Disku se nepodařilo.';
    return failPage(c, pending.t, message, 400);
  }

  const scope = new TenantScope(c.env.DB, membership);
  const previous = await loadState(scope);
  const keys = previous ? null : await generateBackupKeyPair();
  const sealed = await sealToken(c.env.DRIVE_TOKEN_KEY!, scope.tenantId, refreshToken);
  const after = {
    connected_by: user.id,
    key_fingerprint: previous?.key_fingerprint ?? keys!.fingerprint,
    folder_id: previous?.folder_id ?? null,
  };
  // A concurrent first connect makes the plain INSERT fail rather than pairing a shown key with another stored one.
  const write = keys
    ? scope.prepare(
        `INSERT INTO drive_backups (tenant_id, connected_by, connected_at, refresh_token_iv,
           refresh_token_enc, public_key, key_fingerprint, google_account)
         VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?3, ?4, ?5, ?6, ?7)`,
        user.id,
        sealed.iv,
        sealed.ciphertext,
        keys.publicKey,
        keys.fingerprint,
        googleAccount,
      )
    : scope.prepare(
        `UPDATE drive_backups SET connected_by = ?2, connected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
           refresh_token_iv = ?3, refresh_token_enc = ?4, google_account = ?5, last_error = NULL,
           consecutive_failures = 0
         WHERE tenant_id = ?1`,
        user.id,
        sealed.iv,
        sealed.ciphertext,
        googleAccount,
      );
  await scope.batch([
    write,
    audit(
      scope,
      user.id,
      previous ? 'update' : 'insert',
      previous ? auditView(previous) : null,
      after,
    ),
  ]);
  if (keys) return keyPage(c, scope.tenantId, membership.tenantName, keys);
  setFlash(c, 'drive_connected', {}, scope.tenantId);
  return c.redirect(basePath(scope.tenantId), 303);
}
