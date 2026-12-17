import type { Bindings } from './types';

type Fetch = (
  request: Request,
  env: Bindings,
  ctx: ExecutionContext,
) => Response | Promise<Response>;

/** Cookie se záložkou D1: stránka po vlastním zápisu čte z repliky nejméně tak čerstvé jako zápis. */
export const BOOKMARK_COOKIE = 'd1b';
const BOOKMARK_MAX_AGE = 300;
const BOOKMARK_PATTERN = /^[0-9a-f-]{8,128}$/i;

function bookmarkFrom(request: Request): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== BOOKMARK_COOKIE) continue;
    const value = rest.join('=');
    return BOOKMARK_PATTERN.test(value) ? value : null;
  }
  return null;
}

function sessionDatabase(db: D1Database, session: D1DatabaseSession): D1Database {
  return {
    prepare: (query: string) => session.prepare(query),
    batch: <T>(statements: D1PreparedStatement[]) => session.batch<T>(statements),
    exec: (query: string) => db.exec(query),
    dump: () => db.dump(),
    withSession: (constraint?: D1SessionConstraint | D1SessionBookmark) =>
      db.withSession(constraint),
  } as D1Database;
}

/**
 * Čtení stránek (GET/HEAD) jde přes D1 Sessions API na repliku, takže drahý zápis na primární databázi
 * nezablokuje zobrazení. Zápisy (POST…) a MCP/OAuth začínají na primáru: kontroly přístupu, zrušení
 * připojení a guardy sad vidí vždy aktuální stav. Zápis replika sama přepošle na primár.
 * Crony a příjem e-mailu tímto nejdou a čtou primár přímo.
 */
export function withReadReplicas(inner: Fetch, isProtocolPath: (path: string) => boolean): Fetch {
  return async (request, env, ctx) => {
    const protocol = isProtocolPath(new URL(request.url).pathname);
    const readOnly = !protocol && (request.method === 'GET' || request.method === 'HEAD');
    const previous = protocol ? null : bookmarkFrom(request);
    const session = env.DB.withSession(
      readOnly ? (previous ?? 'first-unconstrained') : 'first-primary',
    );
    const response = await inner(request, { ...env, DB: sessionDatabase(env.DB, session) }, ctx);
    const bookmark = protocol ? null : session.getBookmark();
    if (!bookmark || bookmark === previous || !BOOKMARK_PATTERN.test(bookmark)) return response;
    const result = new Response(response.body, response);
    result.headers.append(
      'Set-Cookie',
      `${BOOKMARK_COOKIE}=${bookmark}; Path=/; Max-Age=${BOOKMARK_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`,
    );
    return result;
  };
}
