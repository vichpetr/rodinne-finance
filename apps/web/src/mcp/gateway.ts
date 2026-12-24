import { BUSY_RETRY_AFTER, errorSummary, isDatabaseBusy } from '../log';
import type { Bindings } from '../types';
import { AUTHORIZE_PATH, MCP_PATH, mcpConfig, REGISTER_PATH, TOKEN_PATH } from './config';
import { createProvider } from './provider';
import { FAMILY_TOOLS, MAX_MCP_BODY } from './server';
import type { AnyFamilyTool } from './tools';

const MAX_OAUTH_BODY = 32 * 1024;

type Fetch = (
  request: Request,
  env: Bindings,
  ctx: ExecutionContext,
) => Response | Promise<Response>;

function bodyLimit(path: string): number | null {
  if (path === MCP_PATH || path.startsWith(`${MCP_PATH}/`)) return MAX_MCP_BODY;
  if (path === TOKEN_PATH || path === REGISTER_PATH || path === AUTHORIZE_PATH) {
    return MAX_OAUTH_BODY;
  }
  return null;
}

export const isProtocolPath = (path: string) =>
  (bodyLimit(path) !== null && path !== AUTHORIZE_PATH) || path.startsWith('/.well-known/oauth-');

/** Načte tělo nejvýš do limitu; null = překročeno. */
async function limitBody(request: Request, limit: number): Promise<Request | null> {
  if (!request.body) return request;
  if (Number(request.headers.get('content-length') ?? 0) > limit) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Request(request, { body: await new Blob(chunks).arrayBuffer() });
}

function protocolHeaders(response: Response): Response {
  const result = new Response(response.body, response);
  result.headers.set('Cache-Control', 'no-store');
  result.headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  result.headers.set('Referrer-Policy', 'no-referrer');
  result.headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  result.headers.set('X-Content-Type-Options', 'nosniff');
  result.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return result;
}

const plain = (message: string, status: number) =>
  protocolHeaders(new Response(message, { status }));

/**
 * Vstup Workeru: protokolové cesty OAuth a MCP obslouží knihovna (bez cookies, takže bez CSRF),
 * všechno ostatní jde beze změny do aplikace.
 */
export function createGateway(
  appFetch: Fetch,
  tools: readonly AnyFamilyTool[] = FAMILY_TOOLS,
): Fetch {
  const providers = new Map<string, ReturnType<typeof createProvider>>();
  return async (request, env, ctx) => {
    const path = new URL(request.url).pathname;
    const protocol = isProtocolPath(path);
    const config = mcpConfig(env);
    if (!config) {
      return protocol ? plain('MCP není nastavené.', 404) : appFetch(request, env, ctx);
    }

    let limited = request;
    if (protocol) {
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      const limiter = path === REGISTER_PATH ? env.AUTH_LIMITER : env.MCP_LIMITER;
      const { success } = await limiter.limit({ key: `mcp:${ip}` });
      if (!success) return plain('Příliš mnoho požadavků.', 429);
      const origin = request.headers.get('origin');
      if (path.startsWith(MCP_PATH) && origin !== null && origin !== config.origin) {
        return plain('Nepovolený původ.', 403);
      }
    }
    const limit = bodyLimit(path);
    if (limit !== null) {
      const read = await limitBody(request, limit);
      if (!read) return plain('Požadavek je příliš velký.', 413);
      limited = read;
    }

    let provider = providers.get(config.resource);
    if (!provider) {
      provider = createProvider(config, { fetch: appFetch }, tools);
      providers.set(config.resource, provider);
    }
    let response: Response;
    try {
      response = await provider.fetch(limited as Parameters<typeof provider.fetch>[0], env, ctx);
    } catch (error) {
      if (!protocol || !isDatabaseBusy(error)) throw error;
      console.error('mcp database busy', path, errorSummary(error));
      const busy = plain('Databáze je přetížená, zkuste požadavek za chvíli znovu.', 503);
      busy.headers.set('Retry-After', String(BUSY_RETRY_AFTER));
      return busy;
    }
    return protocol ? protocolHeaders(response) : response;
  };
}
