import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { CookieOptions } from 'hono/utils/cookie';
import { base64url, randomToken, sha256, sha256Hex, timingSafeEqual } from './crypto';
import { driveCallback } from './drive/routes';
import { LoginError, type IdentityProvider } from './google';
import { page } from './layout';
import { errorSummary } from './log';
import type { AppEnv } from './types';

const SESSION_COOKIE = 'session';
const LOGIN_COOKIE = 'login';
const RETURN_COOKIE = 'return_to';
/** Jediný povolený návrat po přihlášení: souhlasová stránka na stejném původu. */
const RETURN_PREFIX = '/authorize?';
const MAX_RETURN_LENGTH = 3000;
const SESSION_DAYS = 30;

const baseCookie: CookieOptions = {
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  prefix: 'host',
};

export type User = {
  id: string;
  email: string;
  name: string | null;
  defaultTenantId: string | null;
  /** Globální správce aplikace (RFIN-60); čte se z D1 při každém požadavku. */
  isAppAdmin: boolean;
};

export function authRoutes(provider: IdentityProvider) {
  const auth = new Hono<AppEnv>();

  auth.get('/login', async (c) => {
    const clientId = c.env.GOOGLE_CLIENT_ID;
    if (!clientId || !c.env.GOOGLE_CLIENT_SECRET) {
      return c.html(page('Přihlášení', '<p>Přihlášení zatím není nastavené.</p>'), 503);
    }
    const state = randomToken();
    const verifier = randomToken();
    const nonce = randomToken();
    setCookie(c, LOGIN_COOKIE, `${state}.${verifier}.${nonce}`, { ...baseCookie, maxAge: 600 });
    return c.redirect(
      provider.authorizeUrl({
        clientId,
        redirectUri: redirectUri(c.req.url),
        state,
        codeChallenge: base64url(await sha256(verifier)),
        nonce,
      }),
    );
  });

  auth.get('/callback', async (c) => {
    // Google redirect URI je jen jeden; připojení Disku se pozná podle vlastní cookie a state.
    const drive = await driveCallback(c);
    if (drive) return drive;
    const stored = getCookie(c, LOGIN_COOKIE, 'host');
    deleteCookie(c, LOGIN_COOKIE, baseCookie);
    const [state, verifier, nonce] = stored?.split('.') ?? [];
    const code = c.req.query('code');
    const returnedState = c.req.query('state');
    if (
      !state ||
      !verifier ||
      !nonce ||
      !code ||
      !returnedState ||
      !timingSafeEqual(state, returnedState)
    ) {
      return c.html(page('Přihlášení', loginAgain('Přihlášení vypršelo nebo je neplatné.')), 400);
    }

    let identity;
    try {
      identity = await provider.exchangeCode({
        clientId: c.env.GOOGLE_CLIENT_ID ?? '',
        clientSecret: c.env.GOOGLE_CLIENT_SECRET ?? '',
        redirectUri: redirectUri(c.req.url),
        code,
        codeVerifier: verifier,
      });
    } catch (err) {
      console.warn('login failed', err instanceof LoginError ? err.message : errorSummary(err));
      return c.html(page('Přihlášení', loginAgain('Přihlášení se nepodařilo.')), 400);
    }
    if (!identity.nonce || !timingSafeEqual(identity.nonce, nonce)) {
      return c.html(page('Přihlášení', loginAgain('Přihlášení je neplatné.')), 400);
    }

    const user = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?1 AND disabled = 0')
      .bind(identity.email)
      .first<{ id: string }>();
    if (!user) {
      console.warn('login denied for account outside allowlist');
      return c.html(page('Přístup odepřen', '<p>Tento účet nemá do aplikace přístup.</p>'), 403);
    }

    const token = randomToken();
    const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
    await c.env.DB.batch([
      c.env.DB.prepare(
        'INSERT INTO sessions (id, user_id, expires_at, user_agent) VALUES (?1, ?2, ?3, ?4)',
      ).bind(
        await sha256Hex(token),
        user.id,
        expires.toISOString(),
        c.req.header('user-agent') ?? null,
      ),
      c.env.DB.prepare(
        "UPDATE users SET last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), name = COALESCE(name, ?2) WHERE id = ?1",
      ).bind(user.id, identity.name),
      c.env.DB.prepare(
        "DELETE FROM sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
      ),
    ]);
    setCookie(c, SESSION_COOKIE, token, { ...baseCookie, expires });
    const returnTo = getCookie(c, RETURN_COOKIE, 'host');
    if (returnTo !== undefined) deleteCookie(c, RETURN_COOKIE, baseCookie);
    return c.redirect(returnTo?.startsWith(RETURN_PREFIX) ? returnTo : '/');
  });

  auth.post('/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE, 'host');
    if (token) {
      await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?1')
        .bind(await sha256Hex(token))
        .run();
    }
    deleteCookie(c, SESSION_COOKIE, baseCookie);
    return c.redirect('/auth/signed-out', 303);
  });

  auth.get('/signed-out', (c) => c.html(page('Odhlášeno', loginAgain('Byli jste odhlášeni.'))));

  return auth;
}

export function rememberReturnTo(c: Context<AppEnv>, target: string): boolean {
  if (!target.startsWith(RETURN_PREFIX) || encodeURIComponent(target).length > MAX_RETURN_LENGTH) {
    return false;
  }
  setCookie(c, RETURN_COOKIE, target, { ...baseCookie, maxAge: 600 });
  return true;
}

export async function getSessionUser(c: Context<AppEnv>): Promise<User | null> {
  const token = getCookie(c, SESSION_COOKIE, 'host');
  const row = token
    ? await c.env.DB.prepare(
        `SELECT u.id, u.email, u.name, u.default_tenant_id AS defaultTenantId, u.is_app_admin AS isAppAdmin
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ?1 AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND u.disabled = 0`,
      )
        .bind(await sha256Hex(token))
        .first<Omit<User, 'isAppAdmin'> & { isAppAdmin: number }>()
    : null;
  return row ? { ...row, isAppAdmin: row.isAppAdmin === 1 } : null;
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await getSessionUser(c);
  if (!user) {
    if (c.req.method === 'GET') return c.redirect('/auth/login');
    return c.text('Nepřihlášeno', 401);
  }
  c.set('user', user);
  await next();
};

function redirectUri(requestUrl: string): string {
  return new URL('/auth/callback', requestUrl).toString();
}

function loginAgain(message: string): string {
  return `<p>${message}</p><p><a href="/auth/login">Přihlásit se přes Google</a></p>`;
}
