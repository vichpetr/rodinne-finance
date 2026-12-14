import type { Bindings } from '../types';

export const SCOPE_READ = 'mcp:read';
export const SCOPE_WRITE = 'mcp:write';
export const SCOPES = [SCOPE_READ, SCOPE_WRITE];
export const MCP_PATH = '/mcp';
export const AUTHORIZE_PATH = '/authorize';
export const TOKEN_PATH = '/oauth/token';
export const REGISTER_PATH = '/oauth/register';

export type McpConfig = { resource: string; origin: string };

/**
 * Kanonická adresa MCP serveru pochází jen z konfigurace, nikdy z hlavičky Host. Bez platné
 * hodnoty nebo KV je MCP vypnuté.
 */
export function mcpConfig(
  env: Pick<Bindings, 'APP_ENV' | 'MCP_RESOURCE_URL' | 'OAUTH_KV'>,
): McpConfig | null {
  if (!env.OAUTH_KV || !env.MCP_RESOURCE_URL || !URL.canParse(env.MCP_RESOURCE_URL)) return null;
  const url = new URL(env.MCP_RESOURCE_URL);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const secure =
    url.protocol === 'https:'
      ? !loopback || env.APP_ENV !== 'production'
      : url.protocol === 'http:' && loopback && env.APP_ENV !== 'production';
  const resource = `${url.origin}${MCP_PATH}`;
  if (!secure || env.MCP_RESOURCE_URL !== resource) return null;
  return { resource, origin: url.origin };
}
