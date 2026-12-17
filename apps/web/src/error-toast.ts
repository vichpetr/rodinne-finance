import type { Context, MiddlewareHandler } from 'hono';
import { ADMIN_FLASH_SCOPE, setFlash, wantsJson } from './flash';
import { escape, tenantPage } from './layout';
import type { AppEnv } from './types';

/** Interní značka odpovědi `app.onError`; ven se neposílá. */
export const APP_ERROR_HEADER = 'x-app-error';

const TENANT_PATH = /^\/t\/([^/]+)\//;
const MAX_TEXT = 300;
const HIDDEN = new Set([401, 403, 404, 405, 429]);

/** Stránka, ze které formulář přišel (jen stejný původ), jinak výchozí cesta. */
function backTo(c: Context<AppEnv>, fallback: string): string {
  const referer = c.req.header('referer');
  if (!referer) return fallback;
  try {
    const url = new URL(referer);
    const own = new URL(c.req.url);
    if (url.origin !== own.origin) return fallback;
    // Formulář často odesílá na adresu své stránky (303 ho vrátí jako GET); smyčku hrozí jen u načtení stránky.
    const get = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (get && url.pathname === own.pathname) return fallback;
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}

function flashScope(path: string): { scope: string; home: string } | null {
  const tenant = TENANT_PATH.exec(path);
  if (tenant) {
    let id: string;
    try {
      id = decodeURIComponent(tenant[1]!);
    } catch {
      return null;
    }
    return { scope: id, home: `/t/${encodeURIComponent(id)}/` };
  }
  if (path === '/sprava' || path.startsWith('/sprava/'))
    return { scope: ADMIN_FLASH_SCOPE, home: '/sprava/domacnosti' };
  return null;
}

const ERROR_TEXT =
  'Akci se nepodařilo dokončit kvůli chybě aplikace. Zkontrolujte, zda se změna uložila, než ji zadáte znovu.';
const BUSY_TEXT =
  'Databáze je teď vytížená a akce se nestihla dokončit. Zkontrolujte, zda se změna uložila, a zkuste to za chvíli znovu.';

/**
 * Chyby formulářových akcí se nezobrazují jako holý text na prázdné stránce: odeslání formuláře
 * (mimo JSON) s chybovou textovou odpovědí nebo chybou aplikace se vrátí na stránku, odkud přišlo,
 * s chybovou hláškou. Textová chyba při načtení stránky rodiny se vykreslí v jejím layoutu.
 */
export const errorToasts: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const res = c.res;
  const marked = res.headers.has(APP_ERROR_HEADER);
  if (marked) res.headers.delete(APP_ERROR_HEADER);
  // Odepřený přístup, neexistující záznam a přihlášení zůstávají beze změny (nic neprozrazují).
  if (res.status < 400 || HIDDEN.has(res.status) || wantsJson(c)) return;
  const target = flashScope(c.req.path);
  if (!target) return;
  const type = res.headers.get('content-type') ?? '';
  const plain = type.startsWith('text/plain');
  if (!plain && !marked) return;
  const method = c.req.method;
  const text = plain
    ? (await res.clone().text()).trim().slice(0, MAX_TEXT) || 'Akci se nepodařilo provést.'
    : res.status === 503
      ? BUSY_TEXT
      : ERROR_TEXT;

  if (method !== 'GET' && method !== 'HEAD') {
    c.res = new Response(null, { status: 303, headers: { location: backTo(c, target.home) } });
    c.header('content-length', undefined);
    setFlash(c, 'request_error', { s: text }, target.scope);
    return;
  }
  // Načtení stránky: jen textové chyby uvnitř rodiny (ověřené členství), 404 zůstává.
  if (!plain || target.scope === ADMIN_FLASH_SCOPE || !c.get('tenant')) return;
  const back = backTo(c, target.home);
  const body = `<div class="card stack"><h1>Stránku nejde zobrazit</h1><p>${escape(text)}</p><p class="inline"><a class="button secondary" href="${escape(back)}">Zpět</a></p></div>`;
  const html = await tenantPage(c, 'Chyba', body, { toasts: [{ kind: 'error', text }] });
  c.res = new Response(html, {
    status: res.status,
    headers: { 'content-type': 'text/html; charset=UTF-8' },
  });
  c.header('content-length', undefined);
};
