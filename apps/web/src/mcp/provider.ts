import { APP_FULL_NAME } from '../brand';
import { insufficientScope, OAuthError, OAuthProvider } from '@cloudflare/workers-oauth-provider';
import type { Bindings } from '../types';
import { chargeQuota, logAttempts, MAX_BATCH, parseRequest } from './attempts';
import {
  AUTHORIZE_PATH,
  MCP_PATH,
  REGISTER_PATH,
  SCOPE_READ,
  SCOPES,
  TOKEN_PATH,
  type McpConfig,
} from './config';
import { CONNECTION_DAYS, loadConnection, redeemCode, type McpProps } from './connections';
import { serveMcp } from './server';
import { LIST_HOUSEHOLDS, type AnyFamilyTool } from './tools';

export const ACCESS_TOKEN_SECONDS = 600;

export function createProvider(
  config: McpConfig,
  defaultHandler: ExportedHandler<Bindings> & {
    fetch: NonNullable<ExportedHandler<Bindings>['fetch']>;
  },
  tools: readonly AnyFamilyTool[],
): OAuthProvider<Bindings> {
  const { origin, resource } = config;
  return new OAuthProvider<Bindings>({
    apiRoute: resource,
    apiHandler: {
      async fetch(request, env, ctx) {
        const auth = (ctx as unknown as { auth: Parameters<typeof insufficientScope>[0] }).auth;
        const props = (ctx as unknown as { props: McpProps }).props;
        if (new URL(request.url).pathname !== MCP_PATH) return new Response(null, { status: 404 });
        const connection = await loadConnection(env.DB, props);
        if (!connection) {
          return new Response(null, {
            status: 401,
            headers: {
              'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}"`,
            },
          });
        }
        if (!auth.scope.includes(SCOPE_READ)) return insufficientScope(auth, [SCOPE_READ]);
        const parsed = await parseRequest(request);
        if (!(await chargeQuota(env.DB, props.userId, parsed.units))) {
          return new Response('Příliš mnoho požadavků, zkuste to za hodinu.', {
            status: 429,
            headers: { 'Retry-After': String(3600 - (Math.floor(Date.now() / 1000) % 3600)) },
          });
        }
        const principal = {
          userId: props.userId,
          connectionId: props.connectionId,
          clientId: auth.clientId ?? '',
          scopes: auth.scope,
        };
        const attempts = await logAttempts(
          env.DB,
          principal,
          [LIST_HOUSEHOLDS, ...tools],
          parsed.calls,
        );
        try {
          if (parsed.tooLarge) {
            return new Response(`Dávka smí mít nejvýš ${MAX_BATCH} zpráv.`, { status: 400 });
          }
          return await serveMcp(
            request,
            env.DB,
            principal,
            attempts,
            tools,
            env.FILES,
            env.PDF_PASSWORD_KEY,
          );
        } finally {
          await attempts.rejectUntaken();
        }
      },
    },
    defaultHandler,
    authorizeEndpoint: `${origin}${AUTHORIZE_PATH}`,
    tokenEndpoint: `${origin}${TOKEN_PATH}`,
    clientRegistrationEndpoint: `${origin}${REGISTER_PATH}`,
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: SCOPES,
    resourceMetadata: {
      resource,
      authorization_servers: [origin],
      resource_name: APP_FULL_NAME,
    },
    requiredScopes: [SCOPE_READ],
    accessTokenTTL: ACCESS_TOKEN_SECONDS,
    refreshTokenTTL: CONNECTION_DAYS * 86_400,
    // Stav v D1 rozhoduje i tehdy, když KV ještě vrací starý grant.
    async tokenExchangeCallback({ grantType, props, env }) {
      const { DB } = env as Bindings;
      const allowed =
        String(grantType) === 'authorization_code'
          ? await redeemCode(DB, props as McpProps)
          : (await loadConnection(DB, props as McpProps)) !== null;
      if (!allowed) {
        throw new OAuthError('invalid_grant', { description: 'Access was revoked' });
      }
    },
    onError({ code, status, internal }) {
      console.warn('oauth error', status, code, internal.category, internal.reason);
    },
  });
}
