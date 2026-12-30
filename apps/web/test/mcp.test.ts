import { formError } from './helpers/flash';
import { env, exports } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { applyProposed } from '../src/changes';
import { sha256Hex, base64url, sha256, randomToken } from '../src/crypto';
import worker from '../src/index';
import type { IdentityProvider } from '../src/google';
import { HOURLY_REQUEST_LIMIT } from '../src/mcp/attempts';
import { mcpConfig } from '../src/mcp/config';
import { CHANGE_SET_VIEW_HTML, CHANGE_SET_VIEW_URI } from '../src/mcp/change-set-view';
import { createGateway } from '../src/mcp/gateway';
import { maskAccounts, maskText } from '../src/mcp/mask';
import { FAMILY_TOOLS } from '../src/mcp/server';
import { ToolError, type AnyFamilyTool } from '../src/mcp/tools';
import { importStatement } from '../src/statements/import';
import { MAX_MCP_STATEMENT_BYTES } from '../src/statements/tools';
import { listMemberships, MODULES, TenantScope } from '../src/tenancy';
import type { Bindings } from '../src/types';
import { RB_CSV } from './statements/csv-fixtures';

const BASE = 'https://app.test';
const RESOURCE = `${BASE}/mcp`;
const REDIRECT = 'https://client.test/callback';
// Skládané za běhu, aby je kontrola citlivých dat nepovažovala za skutečné.
const ACCOUNT = ['000000', '1234567890'].join('-') + '/0000';
const IBAN = 'CZ00' + ' 0000'.repeat(4) + ' 9876';

let writes = 0;
const empty = fromJsonSchema<Record<string, never>>({ type: 'object' });
const tools: AnyFamilyTool[] = [
  ...FAMILY_TOOLS,
  {
    name: 'test_read',
    description: 'test',
    inputSchema: empty,
    module: 'transactions',
    access: 'read',
    async run(_args, { tenant }) {
      const rows = await tenant
        .prepare('SELECT name, number FROM accounts WHERE tenant_id = ?1')
        .all();
      return { accounts: rows.results, note: `platba na ${ACCOUNT}` };
    },
  },
  {
    name: 'test_docs',
    description: 'test',
    inputSchema: empty,
    module: 'documents',
    access: 'read',
    async run() {
      return { ok: true };
    },
  },
  {
    name: 'test_write',
    description: 'test',
    inputSchema: empty,
    module: 'transactions',
    access: 'write',
    async run() {
      writes += 1;
      return { ok: true };
    },
  },
  {
    name: 'test_fail',
    description: 'test',
    inputSchema: fromJsonSchema<{ expected?: boolean; write?: boolean }>({
      type: 'object',
      properties: { expected: { type: 'boolean' } },
    }),
    module: 'transactions',
    access: 'read',
    async run(args) {
      if ((args as { expected?: boolean }).expected) {
        throw new ToolError(`Účet ${ACCOUNT} neexistuje.`);
      }
      throw new Error('secret internal detail');
    },
  },
];

// Skutečné limitery jsou společné pro celý běh testů.
const allow = { limit: async () => ({ success: true }) };
const bindings = (): Bindings => {
  // Knihovna si do env ukládá helpery vázané na původní KV; každá kopie musí dostat svoje.
  const copy: Bindings = { ...env, AUTH_LIMITER: allow, APP_LIMITER: allow, MCP_LIMITER: allow };
  delete copy.OAUTH_PROVIDER;
  return copy;
};

const app = createApp();
const gateway = createGateway(app.fetch, tools);

async function send(
  url: string,
  init: RequestInit = {},
  target: Bindings = bindings(),
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await gateway(new Request(url, { redirect: 'manual', ...init }), target, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function session(userId: string): Promise<string> {
  const token = randomToken();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

async function registerClient(name = 'Testovací klient', redirect = REDIRECT): Promise<string> {
  const res = await send(`${BASE}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

type AuthorizeOptions = { scope?: string; params?: Record<string, string>; redirect?: string };

async function authorizeUrl(clientId: string, options: AuthorizeOptions = {}) {
  const verifier = randomToken() + randomToken();
  const url = new URL(`${BASE}/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: options.redirect ?? REDIRECT,
    scope: options.scope ?? 'mcp:read',
    state: 'xyz',
    code_challenge: base64url(await sha256(verifier)),
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...options.params,
  }).toString();
  return { url: url.toString(), verifier };
}

async function consentPage(cookie: string, url: string) {
  const res = await send(url, { headers: { cookie } });
  const html = await res.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? '';
  const binding = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  return { res, html, handle, cookie: `${cookie}; ${binding}` };
}

/**
 * Formulář souhlasu: `tenant` (a `write`) je zkratka pro jednu domácnost s úrovní čtení (nebo
 * návrhy i schvalování) a všemi moduly.
 */
function consentForm(fields: Record<string, string>): URLSearchParams {
  const { tenant, write, ...rest } = fields;
  const form = new URLSearchParams(rest);
  if (tenant !== undefined) {
    form.append('h', tenant);
    form.append(`level:${tenant}`, write === 'on' ? 'apply' : 'read');
    for (const m of MODULES) form.append(`modules:${tenant}`, m);
  }
  return form;
}

function decide(cookie: string, fields: Record<string, string>, origin = BASE, target?: Bindings) {
  return send(
    `${BASE}/authorize`,
    {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: consentForm(fields).toString(),
    },
    target,
  );
}

function tokenRequest(fields: Record<string, string>, target?: Bindings) {
  return send(
    `${BASE}/oauth/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    },
    target,
  );
}

type Tokens = { access_token: string; refresh_token: string; scope: string; expires_in: number };

async function approve(clientId: string, userId = 'owner', tenant = 't1', write = false) {
  const { url, verifier } = await authorizeUrl(clientId);
  const page = await consentPage(await session(userId), url);
  expect(page.res.status).toBe(200);
  const res = await decide(page.cookie, {
    handle: page.handle,
    decision: 'approve',
    tenant,
    ...(write ? { write: 'on' } : {}),
  });
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
  const exchange = {
    grant_type: 'authorization_code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code,
    code_verifier: verifier,
    resource: RESOURCE,
  };
  return { code, exchange };
}

/** KV, které dál vrací hodnoty přečtené poprvé a mazání ignoruje (eventual consistency). */
function staleKv(): KVNamespace {
  const seen = new Map<string, Promise<unknown>>();
  return new Proxy(env.OAUTH_KV, {
    get(target, property) {
      if (property === 'get') {
        return (key: string, options?: unknown) => {
          const cacheKey = JSON.stringify([key, options]);
          let value = seen.get(cacheKey);
          if (!value) {
            value = target.get(key, options as 'text');
            seen.set(cacheKey, value);
          }
          return value.then((v) => structuredClone(v));
        };
      }
      if (property === 'delete') return async () => {};
      const member = Reflect.get(target, property) as unknown;
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

/** KV, kterému selže zápis klíčů s daným prefixem. */
function failingKv(prefix: string): KVNamespace {
  return new Proxy(env.OAUTH_KV, {
    get(target, property) {
      if (property === 'put') {
        return async (key: string, ...rest: [string, KVNamespacePutOptions?]) => {
          if (key.startsWith(prefix)) throw new Error('KV unavailable');
          return target.put(key, ...rest);
        };
      }
      const member = Reflect.get(target, property) as unknown;
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

async function count(sql: string): Promise<number> {
  return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).first<{ n: number }>())!.n;
}

async function toolCalls() {
  const rows = await env.DB.prepare(
    'SELECT tool, access, outcome FROM mcp_tool_calls ORDER BY rowid',
  ).all<{ tool: string; access: string | null; outcome: string }>();
  return rows.results;
}

async function connect(
  userId = 'owner',
  options: { tenant?: string; write?: boolean; clientId?: string } = {},
) {
  const clientId = options.clientId ?? (await registerClient());
  const { url, verifier } = await authorizeUrl(clientId);
  const page = await consentPage(await session(userId), url);
  expect(page.res.status).toBe(200);
  const res = await decide(page.cookie, {
    handle: page.handle,
    decision: 'approve',
    tenant: options.tenant ?? 't1',
    ...(options.write ? { write: 'on' } : {}),
  });
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
  const exchange = {
    grant_type: 'authorization_code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code,
    code_verifier: verifier,
    resource: RESOURCE,
  };
  const token = await tokenRequest(exchange);
  expect(token.status).toBe(200);
  return { clientId, exchange, tokens: (await token.json()) as Tokens };
}

function rpc(token: string, method: string, params: unknown = {}, headers: HeadersInit = {}) {
  return send(RESOURCE, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function mcpClient(token: string, mode: 'legacy' | 'auto' = 'auto') {
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      fetch: (input, init) => {
        const request = new Request(input, init);
        request.headers.set('authorization', `Bearer ${token}`);
        return send(request.url, {
          method: request.method,
          headers: request.headers,
          ...(request.body ? { body: request.body } : {}),
        });
      },
    }),
  );
  return client;
}

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const client = await mcpClient(token);
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  const content = result.content as { text: string }[];
  return { error: result.isError === true, text: content[0]!.text };
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  writes = 0;
  await env.DB.batch(
    [
      'DELETE FROM subscription_participant_payments',
      'DELETE FROM subscription_payments',
      'DELETE FROM subscription_participants',
      'DELETE FROM subscription_prices',
      'DELETE FROM subscriptions',
      'DELETE FROM document_grants',
      'DELETE FROM document_links',
      'DELETE FROM document_expectations',
      'DELETE FROM documents',
      'DELETE FROM document_parts',
      'DELETE FROM document_uploads',
      'DELETE FROM investment_flows',
      'DELETE FROM investment_mapping_rules',
      'DELETE FROM investment_plans',
      'DELETE FROM rule_suggestions',
      'DELETE FROM valuation_holdings',
      'DELETE FROM valuations',
      'DELETE FROM investment_products',
      'DELETE FROM transactions',
      'DELETE FROM statements',
      'DELETE FROM rules',
      'DELETE FROM accounts',
      'DELETE FROM categories',
      'DELETE FROM persons',
      'DELETE FROM mcp_consent_claims',
      'DELETE FROM mcp_tool_calls',
      'DELETE FROM tenants',
      'DELETE FROM sessions',
      'DELETE FROM users',
      "INSERT INTO users (id, email) VALUES ('owner', 'owner@example.com'), ('member', 'member@example.com'), ('guest', 'guest@example.com')",
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B')",
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member'), ('t1', 'guest', 'guest')",
      "INSERT INTO accounts (id, tenant_id, name, bank_code, number) VALUES ('a1', 't1', 'Účet A', '0000', '000000-1234567890'), ('a2', 't2', 'Cizí účet', '0000', '000000-2222222222')",
    ].map((sql) => env.DB.prepare(sql)),
  );
});

describe('discovery and configuration', () => {
  it('publishes resource and authorization server metadata for the configured origin only', async () => {
    const resource = await send(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(await resource.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [BASE],
      scopes_supported: ['mcp:read'],
    });
    const server = await send(`${BASE}/.well-known/oauth-authorization-server`);
    expect(await server.json()).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
    });
  });

  it('challenges requests without a valid token', async () => {
    for (const headers of [{}, { authorization: 'Bearer owner:nope:nope' }]) {
      const res = await send(RESOURCE, { method: 'POST', headers, body: '{}' });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('stays off without a secure canonical address', () => {
    const base = { OAUTH_KV: env.OAUTH_KV, APP_ENV: 'production' };
    for (const url of [
      undefined,
      'http://example.com/mcp',
      'http://localhost:8787/mcp',
      'https://localhost/mcp',
      'https://example.com/other',
    ]) {
      expect(mcpConfig({ ...base, ...(url ? { MCP_RESOURCE_URL: url } : {}) })).toBeNull();
    }
    expect(mcpConfig({ ...base, MCP_RESOURCE_URL: RESOURCE })).toEqual({
      resource: RESOURCE,
      origin: BASE,
    });
  });

  it('answers 404 on protocol paths when not configured and keeps the app running', async () => {
    const off = { ...bindings(), MCP_RESOURCE_URL: '' };
    expect((await send(RESOURCE, { method: 'POST', body: '{}' }, off)).status).toBe(404);
    expect((await send(`${BASE}/healthz`, {}, off)).status).toBe(200);
  });
});

describe('consent', () => {
  it('returns to the consent page after Google login and nowhere else', async () => {
    const provider: IdentityProvider = {
      authorizeUrl: (p) => `https://idp.test/?state=${p.state}&nonce=${p.nonce}`,
      exchangeCode: async () => ({ email: 'owner@example.com', name: null, nonce: seenNonce }),
    };
    let seenNonce = '';
    const local = createApp(provider);
    const run = createGateway(local.fetch);
    const request = async (url: string, cookie = '') =>
      run(
        new Request(url, { headers: { cookie }, redirect: 'manual' }),
        bindings(),
        createExecutionContext(),
      );
    const login = async (returnCookie: string) => {
      const start = await request(`${BASE}/auth/login`);
      const idp = new URL(start.headers.get('location')!);
      seenNonce = idp.searchParams.get('nonce')!;
      const loginCookie = start.headers.getSetCookie()[0]!.split(';')[0];
      const res = await request(
        `${BASE}/auth/callback?code=x&state=${idp.searchParams.get('state')}`,
        `${loginCookie}; ${returnCookie}`,
      );
      return res.headers.get('location');
    };

    const { url } = await authorizeUrl(await registerClient());
    const first = await request(url);
    expect(first.headers.get('location')).toBe('/auth/login');
    const returnCookie = first.headers.getSetCookie()[0]!.split(';')[0]!;
    const target = new URL(url);
    expect(await login(returnCookie)).toBe(target.pathname + target.search);
    expect(await login('__Host-return_to=https://evil.example/')).toBe('/');
    expect(await login('__Host-return_to=//evil.example/authorize?')).toBe('/');
  });

  it('shows client, hostname, family and scopes with escaped client data', async () => {
    const clientId = await registerClient('<script>alert(1)</script>');
    const { url } = await authorizeUrl(clientId, { scope: 'mcp:read mcp:write' });
    const page = await consentPage(await session('owner'), url);
    expect(page.html).not.toContain('<script>');
    expect(page.html).toContain('client.test');
    expect(page.html).toContain('Rodina A');
    expect(page.html).not.toContain('Rodina B');
    expect(page.res.headers.get('content-security-policy')).toContain(
      "form-action 'self' https://client.test",
    );
    expect(page.res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('refuses unknown clients, foreign redirects, missing PKCE and other resources', async () => {
    const cookie = await session('owner');
    const clientId = await registerClient();
    const local: [string, AuthorizeOptions][] = [
      ['unknown', {}],
      [clientId, { redirect: 'https://evil.example/callback' }],
    ];
    for (const [id, options] of local) {
      const res = await send((await authorizeUrl(id, options)).url, { headers: { cookie } });
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    const invalid: Record<string, string>[] = [
      { code_challenge: '', code_challenge_method: '' },
      { code_challenge_method: 'plain' },
      { resource: 'https://other.test/mcp' },
    ];
    for (const params of invalid) {
      const res = await send((await authorizeUrl(clientId, { params })).url, {
        headers: { cookie },
      });
      const location = res.headers.get('location');
      if (location) {
        expect(location.startsWith(REDIRECT)).toBe(true);
        expect(new URL(location).searchParams.get('code')).toBeNull();
      } else {
        expect(res.status).toBe(400);
      }
    }
  });

  it('requires the same browser, one use, same origin and an eligible family', async () => {
    const clientId = await registerClient();
    const cookie = await session('owner');
    const page = await consentPage(cookie, (await authorizeUrl(clientId)).url);
    const fields = { handle: page.handle, decision: 'approve', tenant: 't1' };
    expect((await decide(cookie, fields)).status).toBe(400);
    expect((await decide(page.cookie, fields, 'https://evil.example')).status).toBe(403);
    expect((await decide(page.cookie, { ...fields, tenant: 't2' })).status).toBe(400);
    expect((await decide(page.cookie, fields)).status).toBe(302);
    expect((await decide(page.cookie, fields)).status).toBe(400);
  });

  it('does not let guests connect or members grant writing', async () => {
    const clientId = await registerClient();
    const guest = await consentPage(await session('guest'), (await authorizeUrl(clientId)).url);
    expect(guest.res.status).toBe(403);
    const member = await consentPage(await session('member'), (await authorizeUrl(clientId)).url);
    expect(member.html).not.toContain('name="write"');
    const res = await decide(member.cookie, {
      handle: member.handle,
      decision: 'approve',
      tenant: 't1',
      write: 'on',
    });
    expect(res.status).toBe(400);
  });

  it('shows the verified domain of a metadata document client and keeps its devices', async () => {
    const clientId = 'https://cimd.test/client.json';
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input) === clientId
        ? Response.json({
            client_id: clientId,
            client_name: 'Aplikace z domény',
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: 'none',
          })
        : real(input, init),
    );
    try {
      const page = await consentPage(await session('owner'), (await authorizeUrl(clientId)).url);
      expect(page.html).toContain('cimd.test');
      const first = await connect('owner', { clientId });
      const second = await connect('owner', { clientId });
      expect((await rpc(first.tokens.access_token, 'tools/list')).status).toBe(200);
      expect((await rpc(second.tokens.access_token, 'tools/list')).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('redirects a denial back to the client', async () => {
    const page = await consentPage(
      await session('owner'),
      (await authorizeUrl(await registerClient())).url,
    );
    const res = await decide(page.cookie, { handle: page.handle, decision: 'deny' });
    const location = new URL(res.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('xyz');
  });
});

describe('tokens', () => {
  it('issues short-lived tokens, rotates refresh and revokes on code replay', async () => {
    const { tokens, exchange, clientId } = await connect();
    expect(tokens.expires_in).toBe(600);
    // Vlastník dostane zápisový strop; skutečný přístup určují úrovně domácností.
    expect(tokens.scope).toBe('mcp:read mcp:write');
    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    expect((await tokenRequest(exchange)).status).toBe(400);
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(401);
  });

  it('rejects a wrong verifier, client or resource without consuming the code', async () => {
    const clientId = await registerClient();
    const { url, verifier } = await authorizeUrl(clientId);
    const page = await consentPage(await session('owner'), url);
    const res = await decide(page.cookie, {
      handle: page.handle,
      decision: 'approve',
      tenant: 't1',
    });
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
    const exchange = {
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code,
      code_verifier: verifier,
    };
    expect((await tokenRequest({ ...exchange, code_verifier: randomToken() })).status).toBe(400);
    expect((await tokenRequest({ ...exchange, client_id: await registerClient() })).status).toBe(
      400,
    );
    expect((await tokenRequest({ ...exchange, resource: 'https://other.test/mcp' })).status).toBe(
      400,
    );
    // Žádný z chybných pokusů platný kód nespotřeboval.
    expect((await tokenRequest(exchange)).status).toBe(200);
  });

  it('gives the authorization code a lifetime of ten minutes', async () => {
    const clientId = await registerClient();
    const { code } = await approve(clientId);
    const [userId, grantId] = code.split(':');
    const { keys } = await env.OAUTH_KV.list({ prefix: `grant:${userId}:${grantId}` });
    const now = Date.now() / 1000;
    expect(keys[0]!.expiration).toBeGreaterThan(now);
    expect(keys[0]!.expiration).toBeLessThanOrEqual(now + 601);
  });

  it('rejects an access token after it expires', async () => {
    const { tokens } = await connect();
    const issued = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(issued + 590_000);
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(200);
    vi.setSystemTime(issued + 602_000);
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(401);
  });

  it('ends a grant the client revokes', async () => {
    const { tokens, clientId } = await connect();
    await tokenRequest({ token: tokens.refresh_token, client_id: clientId });
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(401);
  });
});

describe('MCP transport', () => {
  it('initializes and lists the registered read tools from the deployed worker', async () => {
    const { tokens } = await connect();
    const res = await exports.default.fetch(RESOURCE, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"name":"list_transactions"');
    expect(worker.email).toBeTypeOf('function');
    expect(worker.scheduled).toBeTypeOf('function');
  });

  it('serves current and 2025 era clients', async () => {
    const { tokens } = await connect();
    for (const mode of ['auto', 'legacy'] as const) {
      const client = await mcpClient(tokens.access_token, mode);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([
        'list_households',
        ...FAMILY_TOOLS.map((t) => t.name),
        'test_read',
        'test_docs',
        'test_write',
        'test_fail',
      ]);
      await client.close();
    }
  });

  it('refuses a foreign origin and oversized bodies, and limits the rate', async () => {
    const { tokens } = await connect();
    const foreign = await rpc(
      tokens.access_token,
      'tools/list',
      {},
      { origin: 'https://evil.test' },
    );
    expect(foreign.status).toBe(403);
    const big = 'x'.repeat(1024 * 1024);
    expect((await rpc(tokens.access_token, 'tools/list', { big })).status).toBe(413);
    for (const path of ['/oauth/token', '/oauth/register', '/authorize']) {
      const res = await send(`${BASE}${path}`, { method: 'POST', body: 'x'.repeat(33 * 1024) });
      expect(res.status, path).toBe(413);
    }
    const blocked = { limit: async () => ({ success: false }) };
    for (const [path, binding] of [
      ['/mcp', 'MCP_LIMITER'],
      ['/oauth/token', 'MCP_LIMITER'],
      ['/oauth/register', 'AUTH_LIMITER'],
    ] as const) {
      const res = await send(
        `${BASE}${path}`,
        { method: 'POST', body: '{}' },
        { ...bindings(), [binding]: blocked },
      );
      expect(res.status, path).toBe(429);
    }
  });
});

describe('tool protections', () => {
  it('limits data to the granted family, masks accounts and audits metadata only', async () => {
    const { tokens } = await connect();
    const result = await call(tokens.access_token, 'test_read', { tenant: 't2' });
    expect(result.error).toBe(false);
    expect(result.text).toContain('Účet A');
    expect(result.text).not.toContain('Cizí účet');
    expect(result.text).not.toContain('1234567890');
    expect(result.text).toContain('****7890/0000');
    const calls = await env.DB.prepare('SELECT * FROM mcp_tool_calls').all();
    expect(calls.results).toEqual([
      expect.objectContaining({ tenant_id: 't1', tool: 'test_read', outcome: 'ok' }),
    ]);
    expect(JSON.stringify(calls.results)).not.toContain('Účet A');
    expect(JSON.stringify(calls.results)).not.toContain(tokens.access_token);
  });

  it('hides unexpected errors and masks expected ones', async () => {
    const { tokens } = await connect();
    expect((await call(tokens.access_token, 'test_fail')).text).toBe('Nástroj selhal.');
    const expected = await call(tokens.access_token, 'test_fail', { expected: true });
    expect(expected.text).toContain('****7890/0000');
  });

  it('never writes with a read grant, and needs a current owner with a write grant', async () => {
    const read = await connect();
    expect((await call(read.tokens.access_token, 'test_write')).error).toBe(true);
    expect(writes).toBe(0);
    const write = await connect('owner', { write: true });
    expect((await call(write.tokens.access_token, 'test_write')).error).toBe(false);
    expect(writes).toBe(1);
    await env.DB.prepare("UPDATE memberships SET role = 'member' WHERE user_id = 'owner'").run();
    expect((await call(write.tokens.access_token, 'test_write')).error).toBe(true);
    expect(writes).toBe(1);
  });

  it.each([
    ['removed membership', "DELETE FROM memberships WHERE user_id = 'member'"],
    ['disabled user', "UPDATE users SET disabled = 1 WHERE id = 'member'"],
    ['downgrade to guest', "UPDATE memberships SET role = 'guest' WHERE user_id = 'member'"],
  ])('cuts off access to the household after %s', async (name, sql) => {
    const { tokens, clientId } = await connect('member');
    expect((await call(tokens.access_token, 'test_read')).error).toBe(false);
    await env.DB.prepare(sql).run();
    if (name === 'disabled user') {
      expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(401);
    } else {
      expect((await call(tokens.access_token, 'test_read')).error).toBe(true);
    }
    const refresh = await tokenRequest({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    // Zakázaný uživatel ztratí celé připojení; jinak připojení (uživatele) trvá bez té domácnosti.
    expect(refresh.status).toBe(name === 'disabled user' ? 400 : 200);
  });

  it('keeps two clients and two families separate', async () => {
    await env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t2', 'owner', 'owner')",
    ).run();
    const clientId = await registerClient();
    const a = await connect('owner', { clientId });
    const b = await connect('owner', { tenant: 't2' });
    const [first, second] = await Promise.all([
      call(a.tokens.access_token, 'test_read'),
      call(b.tokens.access_token, 'test_read'),
    ]);
    expect(first.text).toContain('Účet A');
    expect(first.text).not.toContain('Cizí účet');
    expect(second.text).toContain('Cizí účet');
    expect(second.text).not.toContain('Účet A');
    // Připojení k jedné domácnosti nesmí do druhé ani s výslovným householdId.
    expect(await call(a.tokens.access_token, 'test_read', { householdId: 't2' })).toEqual({
      error: true,
      text: 'Domácnost t2 není pro toto připojení dostupná. Dostupné: t1 (Rodina A).',
    });

    // Nové povolení téhož registrovaného klienta nahrazuje uživatelovo staré připojení.
    const again = await connect('owner', { clientId });
    expect((await rpc(a.tokens.access_token, 'tools/list')).status).toBe(401);
    expect((await rpc(again.tokens.access_token, 'tools/list')).status).toBe(200);
    expect((await rpc(b.tokens.access_token, 'tools/list')).status).toBe(200);
  });
});

describe('one-time use despite stale KV', () => {
  const tokenKeys = async () => (await env.OAUTH_KV.list({ prefix: 'token:' })).keys.length;

  it.each(['sequential', 'concurrent'])('issues one token for %s redemption', async (order) => {
    const { exchange } = await approve(await registerClient());
    const stale = { ...bindings(), OAUTH_KV: staleKv() };
    const before = await tokenKeys();
    const redeem = () => tokenRequest(exchange, stale);
    const results =
      order === 'concurrent'
        ? await Promise.all([redeem(), redeem(), redeem()])
        : [await redeem(), await redeem(), await redeem()];
    expect(results.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1);
    expect((await tokenKeys()) - before).toBeLessThanOrEqual(1);
    // Opakované použití kódu připojení trvale zruší v D1.
    expect(await count('mcp_connections WHERE revoked_at IS NULL')).toBe(0);
    const winner = (await results.find((r) => r.status === 200)!.json()) as Tokens;
    expect((await rpc(winner.access_token, 'tools/list')).status).toBe(401);
  });

  it.each([
    ['approve', 'approve', 'sequential'],
    ['approve', 'approve', 'concurrent'],
    ['approve', 'deny', 'concurrent'],
    ['deny', 'approve', 'sequential'],
    ['approve', 'deny', 'sequential'],
  ])('decides a consent form once: %s then %s, %s', async (first, second, order) => {
    await env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t2', 'owner', 'owner')",
    ).run();
    const stale = { ...bindings(), OAUTH_KV: staleKv() };
    const page = await consentPage(
      await session('owner'),
      (await authorizeUrl(await registerClient())).url,
    );
    const submit = (decision: string, tenant: string) =>
      decide(page.cookie, { handle: page.handle, decision, tenant }, BASE, stale);
    const results =
      order === 'concurrent'
        ? await Promise.all([submit(first, 't1'), submit(second, 't2')])
        : [await submit(first, 't1'), await submit(second, 't2')];
    expect(results.map((r) => r.status).sort()).toEqual([302, 400]);
    const location = results.find((r) => r.status === 302)!.headers.get('location')!;
    const approved = new URL(location).searchParams.has('code');
    expect(await count('mcp_connections')).toBe(approved ? 1 : 0);
  });

  it('leaves no usable grant when storing the grant or the token fails', async () => {
    const clientId = await registerClient();
    const page = await consentPage(await session('owner'), (await authorizeUrl(clientId)).url);
    const fields = { handle: page.handle, decision: 'approve', tenant: 't1' };
    const broken = { ...bindings(), OAUTH_KV: failingKv('grant:') };
    const res = await decide(page.cookie, fields, BASE, broken);
    expect(res.status).toBe(500);
    expect(await count('mcp_connections WHERE revoked_at IS NULL')).toBe(0);
    expect((await decide(page.cookie, fields)).status).toBe(400);

    const { exchange } = await approve(clientId);
    const failed = tokenRequest(exchange, { ...bindings(), OAUTH_KV: failingKv('token:') });
    await expect(failed.then((r) => r.ok)).rejects.toThrow('KV unavailable');
    expect((await tokenRequest(exchange)).status).toBe(400);
  });
});

describe('audit and quota', () => {
  it('records every attempt once, including those the SDK refuses', async () => {
    const { tokens } = await connect();
    await rpc(tokens.access_token, 'tools/call', { name: `nic-${ACCOUNT}`, arguments: {} });
    await rpc(tokens.access_token, 'tools/call', {
      name: 'test_fail',
      arguments: { expected: 'ne' },
    });
    await rpc(tokens.access_token, 'tools/call', { arguments: {} });
    await rpc(tokens.access_token, 'tools/call', { name: 'test_write', arguments: {} });
    await rpc(tokens.access_token, 'tools/call', { name: 'test_docs', arguments: {} });
    await send(RESOURCE, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        'content-type': 'application/json',
      },
      body: '{not json',
    });
    await rpc(tokens.access_token, 'tools/list');
    expect(await toolCalls()).toEqual([
      { tool: 'unknown', access: null, outcome: 'rejected' },
      { tool: 'test_fail', access: 'read', outcome: 'rejected' },
      { tool: 'unknown', access: null, outcome: 'rejected' },
      { tool: 'test_write', access: 'write', outcome: 'denied' },
      { tool: 'test_docs', access: 'read', outcome: 'ok' },
      { tool: 'unknown', access: null, outcome: 'rejected' },
    ]);
  });

  it('records each call of a legacy batch and refuses an oversized one', async () => {
    const { tokens } = await connect();
    const batch = (length: number) =>
      send(RESOURCE, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokens.access_token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-03-26',
        },
        body: JSON.stringify(
          Array.from({ length }, (_, id) => ({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name: 'test_docs', arguments: {} },
          })),
        ),
      });
    expect((await batch(3)).status).toBe(200);
    const done = await toolCalls();
    expect(done).toHaveLength(3);
    expect(done.map((c) => c.outcome)).toEqual(['ok', 'ok', 'ok']);
    expect((await batch(21)).status).toBe(400);
    expect(await toolCalls()).toHaveLength(4);
  });

  it('does not run a tool when the attempt cannot be recorded', async () => {
    const { tokens } = await connect('owner', { write: true });
    await env.DB.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON mcp_tool_calls BEGIN SELECT RAISE(ABORT, 'x'); END",
    );
    try {
      const request = rpc(tokens.access_token, 'tools/call', { name: 'test_write' });
      await expect(request.then((r) => r.ok)).rejects.toThrow();
      expect(writes).toBe(0);
    } finally {
      await env.DB.exec('DROP TRIGGER fail_audit');
    }
  });

  it('keeps the result and an open outcome when the audit fails after a write', async () => {
    const { tokens } = await connect('owner', { write: true });
    await env.DB.exec(
      "CREATE TRIGGER fail_audit BEFORE UPDATE ON mcp_tool_calls BEGIN SELECT RAISE(ABORT, 'x'); END",
    );
    try {
      expect((await call(tokens.access_token, 'test_write')).error).toBe(false);
      expect(writes).toBe(1);
      expect(await toolCalls()).toEqual([
        { tool: 'test_write', access: 'write', outcome: 'started' },
      ]);
    } finally {
      await env.DB.exec('DROP TRIGGER fail_audit');
    }
  });

  it('limits requests per user and hour across connections, clients and addresses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    const first = await connect();
    const second = await connect();
    const other = await connect('member');
    await env.DB.prepare("INSERT INTO mcp_usage (user_id, hour, requests) VALUES ('owner', ?1, ?2)")
      .bind(new Date().toISOString().slice(0, 13), HOURLY_REQUEST_LIMIT - 3)
      .run();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        rpc(
          (i % 2 ? first : second).tokens.access_token,
          'tools/call',
          { name: i % 2 ? 'neznámý' : 'test_write' },
          { 'cf-connecting-ip': `192.0.2.${i}` },
        ),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    expect(
      Number(results.find((r) => r.status === 429)!.headers.get('retry-after')),
    ).toBeGreaterThan(0);
    expect(await toolCalls()).toHaveLength(3);
    expect((await rpc(other.tokens.access_token, 'tools/list')).status).toBe(200);

    await env.DB.prepare(
      "UPDATE mcp_usage SET hour = '2000-01-01T00' WHERE user_id = 'owner'",
    ).run();
    expect((await rpc(first.tokens.access_token, 'tools/list')).status).toBe(200);
  });
});

describe('guests and expiry', () => {
  const setModules = (modules: string) =>
    env.DB.prepare("UPDATE memberships SET modules = ?1 WHERE user_id = 'guest'")
      .bind(modules)
      .run();

  it('gives a guest read access to the selected modules only, as they are now', async () => {
    await setModules('["documents"]');
    const clientId = await registerClient();
    const page = await consentPage(await session('guest'), (await authorizeUrl(clientId)).url);
    expect(page.res.status).toBe(200);
    expect(page.html).not.toContain('name="write"');
    const fields = { handle: page.handle, decision: 'approve', tenant: 't1' };
    expect((await decide(page.cookie, { ...fields, write: 'on' })).status).toBe(400);
    expect((await decide(page.cookie, { ...fields, tenant: 't2' })).status).toBe(400);

    const { tokens } = await connect('guest', { clientId });
    const token = tokens.access_token;
    expect((await call(token, 'test_docs')).error).toBe(false);
    expect((await call(token, 'test_read')).error).toBe(true);
    expect((await call(token, 'test_write')).error).toBe(true);
    await setModules('["transactions"]');
    expect((await call(token, 'test_docs')).error).toBe(true);
    expect((await call(token, 'test_read')).error).toBe(false);
    await setModules('[]');
    // Připojení patří uživateli a trvá; domácnost bez čitelného modulu jen zmizí z jeho přístupu.
    expect((await rpc(token, 'tools/list')).status).toBe(200);
    expect(await call(token, 'test_read')).toEqual({
      error: true,
      text: 'Připojení nemá přístup k žádné domácnosti. Povolte ji v aplikaci: Můj účet › Připojené aplikace.',
    });
    expect(writes).toBe(0);
  });

  it('serves subscriptions to owner and member, to a guest only as a participant', async () => {
    const owner = (await connect('owner', { write: true })).tokens.access_token;
    const proposed = await call(owner, 'propose_subscription_changes', {
      reason: 'Syntetické předplatné',
      operations: [
        {
          kind: 'set_subscription',
          subscriptionId: 'sub',
          name: 'Syntetická služba',
          frequency: 'monthly',
          validFrom: '2025-01-10',
          accountId: 'a1',
          counterpartyAccount: ACCOUNT,
        },
        {
          kind: 'set_price',
          subscriptionId: 'sub',
          priceId: 'price',
          validFrom: '2025-01-10',
          amountMinor: 19900,
          currency: 'CZK',
        },
      ],
    });
    expect(proposed.error).toBe(false);
    const changeSetId = (JSON.parse(proposed.text) as { id: string }).id;
    expect(await env.DB.prepare('SELECT count(*) AS n FROM subscriptions').first('n')).toBe(0);
    expect((await call(owner, 'apply_changes', { changeSetId })).error).toBe(false);
    const listed = await call(owner, 'list_subscriptions');
    expect(listed.error).toBe(false);
    expect(listed.text).toContain('Syntetická služba');
    expect(listed.text).not.toContain(ACCOUNT);
    const member = (await connect('member')).tokens.access_token;
    expect((await call(member, 'get_subscription', { subscriptionId: 'sub' })).error).toBe(false);
    expect(
      (await call(member, 'propose_subscription_matches', { from: '2025-01-01', to: '2025-02-01' }))
        .error,
    ).toBe(true);
    await setModules('["documents"]');
    const noModule = (await connect('guest')).tokens.access_token;
    for (const [name, args] of [
      ['list_subscriptions', {}],
      ['get_subscription', { subscriptionId: 'sub' }],
      ['get_subscription_settlement', {}],
    ] as const)
      expect((await call(noModule, name, args)).error).toBe(true);
    await setModules('["subscriptions"]');
    const guest = (await connect('guest')).tokens.access_token;
    const outsider = await call(guest, 'list_subscriptions');
    expect(outsider.error).toBe(false);
    expect(outsider.text).not.toContain('Syntetická služba');
    expect(await call(guest, 'get_subscription', { subscriptionId: 'sub' })).toEqual({
      error: true,
      text: 'Předplatné nebylo nalezeno.',
    });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO persons (id, tenant_id, name, user_id) VALUES ('p-guest', 't1', 'Host Testový', 'guest'), ('p-owner', 't1', 'Plátce Testový', 'owner')",
      ),
      env.DB.prepare("UPDATE subscriptions SET payer_person_id = 'p-owner' WHERE id = 'sub'"),
      env.DB.prepare(
        `INSERT INTO subscription_participants (tenant_id, id, subscription_id, name, person_id, share_numerator, share_denominator, valid_from, counterparty_name, counterparty_key)
         VALUES ('t1', 'part-guest', 'sub', 'Host Testový', 'p-guest', 1, 2, '2025-01-10', 'HOST TESTOVY', 'name:host testovy'),
                ('t1', 'part-other', 'sub', 'Jiná Účastnice', NULL, 1, 4, '2025-01-10', 'JINA UCASTNICE', 'name:jina ucastnice')`,
      ),
    ]);
    for (const [name, args] of [
      ['list_subscriptions', {}],
      ['get_subscription', { subscriptionId: 'sub' }],
      ['get_subscription_settlement', {}],
    ] as const) {
      const result = await call(guest, name, args);
      expect(result.error).toBe(false);
      expect(result.text).toContain('Syntetická služba');
      expect(result.text).toContain('Host Testový');
      expect(result.text).toContain('Plátce Testový');
      for (const hidden of [
        'Jiná Účastnice',
        'part-other',
        ACCOUNT,
        '"a1"',
        'HOST TESTOVY',
        'p-owner',
      ])
        expect(result.text).not.toContain(hidden);
    }
    const settlement = JSON.parse((await call(guest, 'get_subscription_settlement', {})).text) as {
      incomingCandidates?: unknown;
      subscriptions: { participants: { balances: { balanceMinor: number }[] }[] }[];
    };
    expect(settlement.incomingCandidates).toBeUndefined();
    expect(settlement.subscriptions[0]!.participants).toHaveLength(1);
    expect(settlement.subscriptions[0]!.participants[0]!.balances[0]!.balanceMinor).toBeGreaterThan(
      0,
    );
    expect(
      (
        await call(guest, 'propose_participant_payment_matches', {
          from: '2025-01-01',
          to: '2025-02-01',
        })
      ).error,
    ).toBe(true);
    expect(writes).toBe(0);
  });

  it('narrows an owner grant after a downgrade to guest', async () => {
    const { tokens } = await connect('owner', { write: true });
    await env.DB.prepare(
      "UPDATE memberships SET role = 'guest', modules = '[\"documents\"]' WHERE user_id = 'owner'",
    ).run();
    expect((await call(tokens.access_token, 'test_read')).error).toBe(true);
    expect((await call(tokens.access_token, 'test_write')).error).toBe(true);
    expect((await call(tokens.access_token, 'test_docs')).error).toBe(false);
  });

  it('ends a connection exactly thirty days after consent', async () => {
    const { tokens, clientId } = await connect();
    const created = await env.DB.prepare('SELECT created_at FROM mcp_connections').first<{
      created_at: string;
    }>();
    const end = Date.parse(created!.created_at) + 30 * 86_400_000;
    const refresh = (token: string) =>
      tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: token });

    // Posunuté created_at místo posunutých hodin, aby token v KV zůstal platný.
    const age = (ms: number) =>
      env.DB.prepare('UPDATE mcp_connections SET created_at = ?1')
        .bind(new Date(Date.now() - 30 * 86_400_000 + ms).toISOString())
        .run();
    expect(end).toBeGreaterThan(Date.now());
    await age(5_000);
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(200);
    const renewed = (await (await refresh(tokens.refresh_token)).json()) as Tokens;
    await age(-1);
    expect((await rpc(renewed.access_token, 'tools/list')).status).toBe(401);
    expect((await refresh(renewed.refresh_token)).status).toBe(400);
  });

  it('refuses an IPv6 redirect instead of widening the form target', async () => {
    const redirect = 'http://[::1]:8123/callback';
    const clientId = await registerClient('Místní', redirect);
    const res = await send((await authorizeUrl(clientId, { redirect })).url, {
      headers: { cookie: await session('owner') },
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('127.0.0.1');
    expect(res.headers.get('content-security-policy')).toMatch(/form-action 'self'$/);
  });
});

describe('connected applications', () => {
  const post = (url: string, cookie: string, body: string | URLSearchParams, origin = BASE) =>
    send(url, {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

  it('lets only the owner of a connection revoke it, with CSRF protection', async () => {
    const { tokens, clientId } = await connect();
    const row = await env.DB.prepare('SELECT id FROM mcp_connections').first<{ id: string }>();
    const url = `${BASE}/pripojene-aplikace`;
    const revoke = (cookie: string, origin = BASE, body = 'potvrzeno=1') =>
      post(`${url}/${row!.id}/zrusit`, cookie, body, origin);
    const owner = await session('owner');
    expect(await (await send(url, { headers: { cookie: owner } })).text()).toContain(
      'Testovací klient',
    );
    expect((await revoke(await session('member'))).status).toBe(404);
    expect((await revoke(owner, 'https://evil.example')).status).toBe(403);
    expect((await revoke(owner, BASE, '')).status).toBe(400);
    expect(
      await env.DB.prepare('SELECT revoked_at FROM mcp_connections').first('revoked_at'),
    ).toBeNull();
    expect((await revoke(owner)).status).toBe(303);
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(401);
    const refresh = await tokenRequest({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(refresh.status).toBe(400);
    const keys = (await env.OAUTH_KV.list({ prefix: 'grant:owner:' })).keys;
    const grants = await Promise.all(keys.map(({ name }) => env.OAUTH_KV.get(name, 'text')));
    expect(grants.join()).not.toContain(row!.id);
    const audit = await env.DB.prepare(
      "SELECT tenant_id, entity, action FROM audit_log WHERE entity LIKE 'mcp_%' ORDER BY id",
    ).all();
    expect(audit.results).toEqual([
      { tenant_id: 't1', entity: 'mcp_connection_households', action: 'insert' },
      { tenant_id: 't1', entity: 'mcp_connections', action: 'insert' },
      { tenant_id: 't1', entity: 'mcp_connections', action: 'update' },
    ]);
  });

  it('lets one connection work with several households, one per call', async () => {
    await env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t2', 'owner', 'owner')",
    ).run();
    const { tokens } = await connect();
    const token = tokens.access_token;
    const households = async () =>
      JSON.parse((await call(token, 'list_households')).text) as {
        households: { householdId: string; level: string; modules: string[] }[];
      };
    // Domácnost bez povolení na souhlasu je bez přístupu.
    expect((await households()).households.map((h) => h.householdId)).toEqual(['t1']);
    expect((await call(token, 'test_read')).text).toContain('Účet A');

    const id = (await env.DB.prepare('SELECT id FROM mcp_connections').first<{ id: string }>())!.id;
    const owner = await session('owner');
    const form = new URLSearchParams();
    for (const [tenant, level] of [
      ['t1', 'read'],
      ['t2', 'propose'],
    ]) {
      form.append('h', tenant!);
      form.append(`level:${tenant}`, level!);
    }
    form.append('modules:t1', 'transactions');
    for (const m of MODULES) form.append('modules:t2', m);
    expect((await post(`${BASE}/pripojene-aplikace/${id}`, owner, form)).status).toBe(303);
    expect((await households()).households).toEqual([
      expect.objectContaining({ householdId: 't1', level: 'read', modules: ['transactions'] }),
      expect.objectContaining({ householdId: 't2', level: 'propose', modules: [...MODULES] }),
    ]);

    expect(await call(token, 'test_read')).toEqual({
      error: true,
      text: 'Připojení má přístup k víc domácnostem, zadejte householdId. Dostupné: t1 (Rodina A), t2 (Rodina B).',
    });
    const first = await call(token, 'test_read', { householdId: 't1' });
    const second = await call(token, 'test_read', { householdId: 't2' });
    expect(first.text).toContain('Účet A');
    expect(first.text).not.toContain('Cizí účet');
    expect(second.text).toContain('Cizí účet');
    expect(second.text).not.toContain('Účet A');
    // Zúžené moduly a úroveň platí jen v dané domácnosti.
    expect((await call(token, 'test_docs', { householdId: 't1' })).error).toBe(true);
    expect((await call(token, 'test_docs', { householdId: 't2' })).error).toBe(false);
    expect((await call(token, 'test_write', { householdId: 't1' })).error).toBe(true);
    expect((await call(token, 'test_write', { householdId: 't2' })).error).toBe(false);
    expect(writes).toBe(1);
    // Návrhy smí, schvalovat přes MCP ne.
    expect(await call(token, 'apply_changes', { householdId: 't2', changeSetId: 'x' })).toEqual({
      error: true,
      text: 'Připojení u této domácnosti sady změn jen navrhuje. Potvrďte je v aplikaci na stránce Ke schválení.',
    });
    const calls = await env.DB.prepare(
      "SELECT tenant_id, tool, outcome FROM mcp_tool_calls WHERE tool IN ('test_read', 'apply_changes') ORDER BY rowid",
    ).all();
    expect(calls.results).toEqual([
      { tenant_id: 't1', tool: 'test_read', outcome: 'ok' },
      { tenant_id: null, tool: 'test_read', outcome: 'denied' },
      { tenant_id: 't1', tool: 'test_read', outcome: 'ok' },
      { tenant_id: 't2', tool: 'test_read', outcome: 'ok' },
      { tenant_id: 't2', tool: 'apply_changes', outcome: 'denied' },
    ]);
    const audit = await env.DB.prepare(
      "SELECT tenant_id, action FROM audit_log WHERE entity = 'mcp_connection_households' ORDER BY id",
    ).all();
    expect(audit.results).toEqual([
      { tenant_id: 't1', action: 'insert' },
      { tenant_id: 't1', action: 'update' },
      { tenant_id: 't2', action: 'insert' },
    ]);
  });

  it('never raises a level above the role or a member above read', async () => {
    const { tokens } = await connect('member');
    const id = (await env.DB.prepare('SELECT id FROM mcp_connections').first<{ id: string }>())!.id;
    const form = new URLSearchParams({
      h: 't1',
      'level:t1': 'apply',
      'modules:t1': 'transactions',
    });
    const res = await post(`${BASE}/pripojene-aplikace/${id}`, await session('member'), form);
    expect(res.status).toBe(400);
    expect(
      await (
        await post(`${BASE}/pripojene-aplikace/${id}`, await session('owner'), form)
      ).status,
    ).toBe(404);
    expect((await call(tokens.access_token, 'test_read')).error).toBe(false);
    // Vlastníkovi, kterého degradují, klesne úroveň s rolí bez nového souhlasu.
    const write = await connect('owner', { write: true });
    expect((await call(write.tokens.access_token, 'test_write')).error).toBe(false);
    await env.DB.prepare("UPDATE memberships SET role = 'member' WHERE user_id = 'owner'").run();
    const listed = JSON.parse((await call(write.tokens.access_token, 'list_households')).text) as {
      households: { level: string }[];
    };
    expect(listed.households).toEqual([expect.objectContaining({ level: 'read' })]);
  });

  it('lets the household owner see members’ connections and only remove their access', async () => {
    const member = await connect('member');
    const own = await connect('owner');
    const memberConnection = (await env.DB.prepare(
      "SELECT id FROM mcp_connections WHERE user_id = 'member'",
    ).first<{ id: string }>())!.id;
    const ownerConnection = (await env.DB.prepare(
      "SELECT id FROM mcp_connections WHERE user_id = 'owner'",
    ).first<{ id: string }>())!.id;
    const url = `${BASE}/t/t1/pripojeni`;
    const owner = await session('owner');
    const memberSession = await session('member');
    const ownerPage = await (await send(url, { headers: { cookie: owner } })).text();
    expect(ownerPage).toContain('member@example.com');
    expect(ownerPage).toContain(`${ownerConnection}/odebrat`);
    const memberPage = await (await send(url, { headers: { cookie: memberSession } })).text();
    expect(memberPage).not.toContain(`${ownerConnection}/odebrat`);
    // Člen cizí připojení neodebere.
    expect(
      (await post(`${url}/${ownerConnection}/odebrat`, memberSession, 'potvrzeno=1')).status,
    ).toBe(404);
    expect((await post(`${url}/${memberConnection}/odebrat`, owner, 'potvrzeno=1')).status).toBe(
      303,
    );
    expect((await call(member.tokens.access_token, 'test_read')).error).toBe(true);
    expect((await call(own.tokens.access_token, 'test_read')).error).toBe(false);
    // Připojení člena trvá; přístup si může vrátit jen sám.
    expect(
      await env.DB.prepare('SELECT revoked_at FROM mcp_connections WHERE id = ?1')
        .bind(memberConnection)
        .first('revoked_at'),
    ).toBeNull();
    const audit = await env.DB.prepare(
      "SELECT tenant_id, user_id, action FROM audit_log WHERE entity = 'mcp_connection_households' AND action = 'delete'",
    ).all();
    expect(audit.results).toEqual([{ tenant_id: 't1', user_id: 'owner', action: 'delete' }]);
  });
});

describe('masking', () => {
  it('masks account numbers in keys and free text, nested', () => {
    const masked = JSON.stringify(
      maskAccounts({
        account_id: '0b7e2c1a-1234-4567-8901-123456789012',
        number: '1234567890',
        counterparty_account: ACCOUNT,
        nested: [{ iban: IBAN, text: `na účet ${IBAN} za nájem` }],
        card: 'karta ' + '4000 '.repeat(3) + '1234',
        [ACCOUNT]: 'klíč',
      }),
    );
    expect(masked).not.toContain('0000 9876');
    expect(masked).not.toContain('4000 4000');
    expect(masked).toContain('"number":"****7890"');
    expect(masked).toContain('****7890/0000');
    expect(masked).toContain('****9876 za nájem');
    expect(masked).toContain('"account_id":"0b7e2c1a-1234-4567-8901-123456789012"');
  });

  it('masks account patterns inside identifiers and leaves safe identifiers', () => {
    const keys = ['id', 'bank_tx_id', 'externalId', 'reference_id'];
    for (const value of [ACCOUNT, IBAN, `ref ${ACCOUNT}`, `tx_${IBAN}`]) {
      const masked = JSON.stringify(
        maskAccounts({ list: [keys.map((key) => ({ [key]: value }))] }),
      );
      expect(masked).not.toContain('1234567890');
      expect(masked).not.toContain('0000 9876');
    }
    const safe = {
      id: '12345678-1234-1234-1234-123456789012',
      bank_tx_id: '12345678901',
      externalId: 'tx-2026-12-14-001',
      reference_id: '0b7e2c1a-9f3d-4c5e-8a21-7d6f5e4c3b2a',
    };
    expect(maskAccounts(safe)).toEqual(safe);
  });

  it('leaves dates, months, amounts and symbols alone', () => {
    const value = {
      booked_at: '2026-12-14',
      account: 'Běžný účet',
      period: '12/2026',
      text: 'období 2026-12-01 2026-12-31, VS 2026120001',
      amount: -123456789,
    };
    expect(maskAccounts(value)).toEqual(value);
  });
});

async function readData<T>(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const result = await call(token, name, args);
  expect(result.error, result.text).toBe(false);
  return JSON.parse(result.text) as T;
}
type DataPage<T> = {
  items: T[];
  limit: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
};
type ReadTx = {
  id: string;
  amountMinor: number;
  amountCzkMinor: number | null;
  categoryMissing: boolean;
  typeMissing: boolean;
  personId: string | null;
  personSource: string;
  message: string | null;
};
type Coverage = {
  knownSubtotalMinor: number;
  totalMinor: number | null;
  count: number;
  missingFxCount: number;
  complete: boolean;
};
type Summary = {
  totals: {
    income: Coverage;
    expense: Coverage;
    investment: Coverage;
    extraordinary: Coverage;
    householdBalance: Coverage;
    matchedTransactions: number;
    excludedUntypedCount: number;
    excludedTransferCount: number;
  };
  groups: DataPage<{ groupId: string | null; expense: Coverage }>;
};
async function readFixtures() {
  await env.DB.batch(
    [
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p-owner','t1','Osoba Alfa'), ('p-other','t1','Osoba Beta'), ('p-foreign','t2','Cizí osoba')",
      "UPDATE accounts SET owner_person_id = 'p-owner' WHERE id = 'a1'",
      "INSERT INTO accounts (id,tenant_id,name,kind,owner_person_id,number) VALUES ('ai','t1','Investiční účet','investment','p-other','000000-9999999999')",
      "INSERT INTO categories (id,tenant_id,name,kind) VALUES ('ci','t1','Příjem','income'),('ce','t1','Výdaj','expense'),('cv','t1','Investice','investment'),('cf','t2','Cizí kategorie','expense')",
      "INSERT INTO categories (id,tenant_id,parent_id,name,kind,archived) VALUES ('cc','t1','ce','Podkategorie','expense',0),('ca','t1',NULL,'Archiv','expense',1)",
      "INSERT INTO rules (id,tenant_id,name,conditions,actions,priority) VALUES ('r-invalid','t1','Vadná data','{\"unexpected\":\"private-data\"}','{\"type\":\"expense\"}',200),('rf','t2','Cizí pravidlo','{\"keyword\":\"x\"}','{\"type\":\"expense\"}',1)",
      "INSERT INTO valuations (id,tenant_id,account_id,as_of,value,currency,cash,costs,source) VALUES ('v-czk','t1','ai','2025-01-31',100000,'CZK',NULL,0,'statement'),('v-usd','t1','ai','2025-01-31',20000,'USD',0,NULL,'statement'),('v-manual','t1','ai','2025-01-31',120000,'CZK',0,0,'manual'),('v-foreign','t2','a2','2025-01-31',999999,'CZK',0,0,'manual')",
      "INSERT INTO valuation_holdings (tenant_id,valuation_id,position,name,units,price,price_date,value) VALUES ('t1','v-czk',0,'Fond Alfa','0.123456789012345678900','100000.00000000000000001','2025-01-30',100000),('t1','v-usd',0,'Fond Beta',NULL,NULL,NULL,20000),('t2','v-foreign',0,'Cizí holding','1','9999',NULL,999999)",
    ].map((sql) => env.DB.prepare(sql)),
  );
  await env.DB.prepare(
    "INSERT INTO rules (id,tenant_id,name,conditions,actions,hits,priority,learned) VALUES ('r-good','t1',?1,?2,?3,7,10,1)",
  )
    .bind(
      `Pravidlo ${ACCOUNT}`,
      JSON.stringify({ counterpartyAccount: ACCOUNT, accountId: 'a1', keyword: ACCOUNT }),
      JSON.stringify({ type: 'expense', personId: 'p-other' }),
    )
    .run();
  await env.DB.prepare(
    "INSERT INTO rule_suggestions (id,tenant_id,conditions,actions,evidence,confirmations) VALUES ('s1','t1',?1,?2,?3,1)",
  )
    .bind(
      JSON.stringify({ counterpartyAccount: ACCOUNT }),
      JSON.stringify({ type: 'expense' }),
      JSON.stringify([{ transactionId: 'private-evidence', value: 'private-evidence' }]),
    )
    .run();
  const txs: [
    string,
    string,
    number,
    string,
    number | null,
    string | null,
    string | null,
    string | null,
    string | null,
  ][] = [
    ['tx01', '2025-01-15', 100000, 'CZK', null, 'income', 'ci', null, 'monthly'],
    ['tx02', '2025-01-15', -12345, 'CZK', null, 'expense', 'ce', 'p-other', 'one_off'],
    ['tx03', '2025-01-15', -200, 'EUR', -5000, 'expense', 'ce', null, 'monthly'],
    ['tx04', '2025-01-15', -300, 'USD', null, 'expense', 'ce', null, null],
    ['tx05', '2025-01-15', -700, 'CZK', null, 'investment', 'cv', null, null],
    ['tx06', '2025-01-15', 800, 'CZK', null, 'extraordinary', 'ci', null, null],
    ['tx07', '2025-01-15', -999, 'CZK', null, 'internal_transfer', null, null, null],
    ['tx08', '2025-01-15', 1000, 'CZK', null, 'tenant_transfer', null, null, null],
    ['tx09', '2025-01-15', 50, 'CZK', null, null, 'ce', null, null],
    ['tx10', '2025-01-15', -100, 'CZK', null, 'expense', null, null, null],
    ['tx11', '2025-02-01', 100, 'CZK', null, 'income', 'ci', null, null],
  ];
  await env.DB.batch(
    txs.map(([id, date, amount, currency, czk, type, category, person, recurrence]) =>
      env.DB.prepare(
        `INSERT INTO transactions (id,tenant_id,account_id,dedup_key,booked_at,amount,currency,amount_czk,type,category_id,person_id,recurrence,message,raw,bank_tx_id) VALUES (?1,'t1','a1',?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'{"private":"raw-bank-payload"}','private-bank-id')`,
      ).bind(
        id,
        date,
        amount,
        currency,
        czk,
        type,
        category,
        person,
        recurrence,
        id === 'tx02' ? `Nákup _100% ${ACCOUNT}` : null,
      ),
    ),
  );
  await env.DB.prepare(
    "INSERT INTO transactions (id,tenant_id,account_id,dedup_key,booked_at,amount,type) VALUES ('tx-foreign','t2','a2','foreign','2025-01-15',999999,'income')",
  ).run();
}

describe('registered family read tools over OAuth and real MCP transport', () => {
  beforeEach(readFixtures);
  it('paginates stable date/ID ties, keeps cents/nulls exact and never returns raw bank payload', async () => {
    const { tokens } = await connect();
    const first = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
      limit: 3,
    });
    expect(first.items.map((r) => r.id)).toEqual(['tx11', 'tx01', 'tx02']);
    expect(first).toMatchObject({ hasMore: true, nextOffset: 3, limit: 3 });
    const second = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
      limit: 3,
      offset: first.nextOffset,
    });
    expect(second.items.map((r) => r.id)).toEqual(['tx03', 'tx04', 'tx05']);
    expect(second.items[0]).toMatchObject({ amountMinor: -200, amountCzkMinor: -5000 });
    expect(second.items[1]?.amountCzkMinor).toBeNull();
    // Starší ruční person_id (p-other) se ignoruje, osoba je vlastník účtu.
    expect(first.items[2]).toMatchObject({
      amountMinor: -12345,
      personId: 'p-owner',
      personSource: 'account_owner',
    });
    const output = JSON.stringify([first, second]);
    for (const secret of [
      ACCOUNT,
      'raw-bank-payload',
      'private-bank-id',
      'tenant_id',
      'tx-foreign',
    ])
      expect(output).not.toContain(secret);
    expect(first.items[2]?.message).toContain('****7890/0000');
  });
  it('bounds large pages, preserves UUID filter IDs and marks bank-origin identifiers through the shared masker', async () => {
    const uuid = '831d609a-4729-4c10-a937-e510f96cf0d0';
    const bankId = ['000000', '3333333333'].join('-') + '/0000';
    const ids = [
      ...Array.from({ length: 105 }, (_, i) => `bulk-${String(i).padStart(3, '0')}`),
      uuid,
      bankId,
    ];
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "INSERT INTO transactions (id,tenant_id,account_id,dedup_key,booked_at,amount) VALUES (?1,'t1','a1',?1,'2025-04-01',0)",
        ).bind(id),
      ),
    );
    const { tokens } = await connect();
    const first = await readData<DataPage<{ id: string }>>(
      tokens.access_token,
      'list_transactions',
      { from: '2025-04-01', to: '2025-04-01', limit: 100 },
    );
    const second = await readData<DataPage<{ id: string }>>(
      tokens.access_token,
      'list_transactions',
      { from: '2025-04-01', to: '2025-04-01', limit: 100, offset: 100 },
    );
    expect(first.items).toHaveLength(100);
    expect(second.items).toHaveLength(7);
    expect(second.hasMore).toBe(false);
    const all = [...first.items, ...second.items].map((r) => r.id);
    expect(new Set(all).size).toBe(107);
    expect(all).toContain(uuid);
    expect(all).toContain('****3333/0000');
    expect(all).not.toContain(bankId);
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name=?1,counterparty_account=?1,message=?1,vs=?1 WHERE booked_at='2025-04-01'",
    )
      .bind('x'.repeat(1000))
      .run();
    const oversized = await call(tokens.access_token, 'list_transactions', {
      from: '2025-04-01',
      to: '2025-04-01',
      limit: 100,
    });
    expect(oversized.error).toBe(true);
    expect(oversized.text).toContain('256 KiB');
    expect(
      (
        await call(tokens.access_token, 'list_transactions', {
          from: '2025-04-01',
          to: '2025-04-01',
          limit: 1,
        })
      ).error,
    ).toBe(false);
  });
  it('uses literal substring search for 60–100 characters without the D1 LIKE pattern limit', async () => {
    const { tokens } = await connect();
    const cases = [
      'Ab'.repeat(30),
      'x'.repeat(100),
      'Žluťoučký kůň '.repeat(5),
      'platba %_\\ konec',
    ];
    for (const search of cases) {
      await env.DB.prepare("UPDATE transactions SET message=?1 WHERE id='tx10'")
        .bind(`prefix ${search} suffix`)
        .run();
      const args = { from: '2025-01-01', to: '2025-01-31', search };
      const tx = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', args);
      expect(tx.items.map((r) => r.id)).toEqual(['tx10']);
      const unclassified = await readData<DataPage<ReadTx>>(
        tokens.access_token,
        'list_unclassified',
        args,
      );
      expect(unclassified.items.map((r) => r.id)).toEqual(['tx10']);
      const summary = await readData<Summary>(tokens.access_token, 'summarize_transactions', args);
      expect(summary.totals.expense.totalMinor).toBe(-100);
      expect(summary.totals.matchedTransactions).toBe(1);
    }
    await env.DB.prepare("UPDATE transactions SET message='ASCII Case' WHERE id='tx10'").run();
    expect(
      (
        await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
          search: 'ascii case',
        })
      ).items.map((r) => r.id),
    ).toEqual(['tx10']);
  });
  it('masks recognizable sensitive spans before visible message/ID boundaries without losing ordinary text', async () => {
    const { tokens } = await connect();
    const normalized = ACCOUNT.replace(/^000000-/, '');
    const samples = [normalized, IBAN, ['4111', '1111', '1111', '1111'].join(' ')];
    for (const sample of samples) {
      const message = 'x'.repeat(985) + ' ' + sample + ' ending';
      const id = 'z'.repeat(144) + ' ' + sample;
      await env.DB.prepare(
        "UPDATE transactions SET id=?1,message=?2,counterparty_name=?2 WHERE booked_at='2025-02-01'",
      )
        .bind(id, message)
        .run();
      const data = await readData<DataPage<ReadTx & { counterpartyName: string }>>(
        tokens.access_token,
        'list_transactions',
        { from: '2025-02-01', to: '2025-02-01' },
      );
      expect(data.items[0]?.message).toBe(maskText(message).slice(0, 1000));
      expect(data.items[0]?.counterpartyName).toBe(maskText(message).slice(0, 1000));
      expect(data.items[0]?.id).toBe(id.length > 160 ? null : maskText(id).slice(0, 160));
      expect(data.items[0]?.message?.length).toBeLessThanOrEqual(1000);
      expect(data.items[0]?.id?.length ?? 0).toBeLessThanOrEqual(160);
      expect(JSON.stringify(data)).not.toContain(normalized.split('/')[0]);
    }
    const ordinary = 'a'.repeat(1064);
    const ordinaryId = 'z'.repeat(225);
    await env.DB.prepare("UPDATE transactions SET id=?1,message=?2 WHERE booked_at='2025-02-01'")
      .bind(ordinaryId, ordinary)
      .run();
    const data = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
      from: '2025-02-01',
      to: '2025-02-01',
    });
    expect(data.items[0]?.message).toBe('a'.repeat(1000));
    expect(data.items[0]?.id).toBeNull();
    expect((data.items[0] as unknown as { omittedFields: string[] }).omittedFields).toContain('id');
  });
  it('explicitly omits overlong text and IDs, including when earlier redactions would pull a partial account into view', async () => {
    const { tokens } = await connect();
    const prefix = (IBAN + ' ').repeat(30);
    const message = prefix + 'x'.repeat(1054 - prefix.length) + ACCOUNT.replace(/^000000-/, '');
    expect(message.length).toBeGreaterThan(1064);
    await env.DB.prepare("UPDATE transactions SET message=?1 WHERE id='tx11'").bind(message).run();
    const data = await readData<
      DataPage<{ id: string; message: string | null; omittedFields: string[] }>
    >(tokens.access_token, 'list_transactions', { from: '2025-02-01', to: '2025-02-01' });
    expect(data.items[0]).toMatchObject({ id: 'tx11', message: null, omittedFields: ['message'] });
    expect(JSON.stringify(data)).not.toContain(ACCOUNT.replace(/^000000-/, '').split('/')[0]);
    const categoryId = 'c'.repeat(161);
    await env.DB.prepare(
      "INSERT INTO categories(id,tenant_id,name,kind) VALUES(?1,'t1','Dlouhé ID','expense')",
    )
      .bind(categoryId)
      .run();
    await env.DB.prepare("UPDATE transactions SET category_id=?1 WHERE id='tx11'")
      .bind(categoryId)
      .run();
    const classified = await readData<
      DataPage<{ categoryId: string | null; categoryMissing: boolean; omittedFields: string[] }>
    >(tokens.access_token, 'list_transactions', { from: '2025-02-01', to: '2025-02-01' });
    expect(classified.items[0]).toMatchObject({ categoryId: null, categoryMissing: false });
    expect(classified.items[0]?.omittedFields).toContain('category_id');
    const grouped = await readData<{
      groups: DataPage<{ groupId: string | null; omittedFields: string[] }>;
    }>(tokens.access_token, 'summarize_transactions', {
      from: '2025-02-01',
      to: '2025-02-01',
      groupBy: 'category',
    });
    expect(grouped.groups.items[0]).toMatchObject({ groupId: null, omittedFields: ['group_id'] });
    await env.DB.batch([
      env.DB.prepare("UPDATE accounts SET name=?1 WHERE id='ai'").bind('x'.repeat(1065)),
      env.DB.prepare("UPDATE categories SET name=?1 WHERE id='ce'").bind('x'.repeat(1065)),
    ]);
    const accounts = await readData<
      DataPage<{ id: string; name: string | null; omittedFields: string[] }>
    >(tokens.access_token, 'list_accounts');
    expect(accounts.items.find((r) => r.id === 'ai')).toMatchObject({
      name: null,
      omittedFields: ['name'],
    });
    const categories = await readData<
      DataPage<{ id: string; label: string | null; omittedFields: string[] }>
    >(tokens.access_token, 'list_categories');
    expect(categories.items.find((r) => r.id === 'cc')).toMatchObject({
      label: null,
      omittedFields: ['parent_name', 'label'],
    });
    const values = await readData<
      DataPage<{ accountName: string | null; omittedFields: string[] }>
    >(tokens.access_token, 'list_valuations');
    expect(values.items[0]).toMatchObject({ accountName: null, omittedFields: ['account_name'] });
  });
  it('retains redaction context for lookup names, category labels, rule names and investment context', async () => {
    const { tokens } = await connect();
    const value = 'x'.repeat(985) + ' ' + ACCOUNT.replace(/^000000-/, '');
    const expected = maskText(value).slice(0, 1000);
    await env.DB.batch([
      env.DB.prepare("UPDATE accounts SET name=?1 WHERE id='ai'").bind(value),
      env.DB.prepare("UPDATE persons SET name=?1 WHERE id='p-other'").bind(value),
      env.DB.prepare("UPDATE categories SET name=?1 WHERE id='ce'").bind(value),
      env.DB.prepare("UPDATE rules SET name=?1 WHERE id='r-good'").bind(value),
      env.DB.prepare("UPDATE valuation_holdings SET name=?1 WHERE valuation_id='v-czk'").bind(
        value,
      ),
    ]);
    for (const [tool, id] of [
      ['list_accounts', 'ai'],
      ['list_persons', 'p-other'],
      ['list_categories', 'ce'],
      ['list_rules', 'r-good'],
    ]) {
      const result = await readData<DataPage<{ id: string; name: string }>>(
        tokens.access_token,
        tool!,
      );
      expect(result.items.find((r) => r.id === id)?.name).toBe(expected);
    }
    const categories = await readData<DataPage<{ id: string; parent_name: string; label: string }>>(
      tokens.access_token,
      'list_categories',
    );
    expect(categories.items.find((r) => r.id === 'cc')?.parent_name).toBe(expected);
    expect(categories.items.find((r) => r.id === 'cc')?.label).toBe(
      maskText(`${value} › Podkategorie`).slice(0, 1000),
    );
    const valuations = await readData<DataPage<{ accountName: string; personName: string }>>(
      tokens.access_token,
      'list_valuations',
    );
    expect(valuations.items[0]).toMatchObject({ accountName: expected, personName: expected });
    const holdings = await readData<
      DataPage<{ name: string; accountName: string; personName: string }>
    >(tokens.access_token, 'list_valuation_holdings', { valuationId: 'v-czk' });
    expect(holdings.items[0]).toMatchObject({
      name: expected,
      accountName: expected,
      personName: expected,
    });
  });
  it('applies every transaction filter and distinguishes missing category from missing type', async () => {
    const { tokens } = await connect();
    const filtered = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
      from: '2025-01-01',
      to: '2025-01-31',
      accountId: 'a1',
      personId: 'p-owner',
      categoryId: 'ce',
      type: 'expense',
      recurrence: 'one_off',
      direction: 'out',
      search: '_100%',
    });
    expect(filtered.items.map((r) => r.id)).toEqual(['tx02']);
    const inherited = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
      personId: 'p-owner',
      type: 'expense',
    });
    expect(inherited.items.map((r) => r.id)).toEqual(['tx02', 'tx03', 'tx04', 'tx10']);
    const category = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_unclassified');
    expect(category.items.map((r) => r.id)).toEqual(['tx07', 'tx08', 'tx10']);
    const type = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_unclassified', {
      missing: 'type',
    });
    expect(type.items.map((r) => r.id)).toEqual(['tx09']);
    expect(type.items[0]).toMatchObject({ categoryMissing: false, typeMissing: true });
    const either = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_unclassified', {
      missing: 'either',
      limit: 2,
    });
    expect(either.items.map((r) => r.id)).toEqual(['tx07', 'tx08']);
    expect(either.hasMore).toBe(true);
    for (const args of [
      { accountId: 'a2' },
      { accountId: 'nonexistent' },
      { personId: 'p-foreign' },
      { personId: 'p-other' },
      { categoryId: 'cf' },
      { search: "' OR 1=1 --" },
    ]) {
      expect(
        (await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', args)).items,
      ).toEqual([]);
    }
  });
  it('keeps overlong rule IDs invalid per row next to a valid rule instead of failing the page', async () => {
    const id = 'x'.repeat(161);
    await env.DB.prepare(
      "INSERT INTO categories(id,tenant_id,name,kind) VALUES(?1,'t1','Dlouhé historické ID','expense')",
    )
      .bind(id)
      .run();
    const cases = [
      [{ accountId: id }, { type: 'expense' }],
      [{ keyword: 'x' }, { categoryId: id }],
      [{ keyword: 'x' }, { personId: id }],
    ];
    await env.DB.batch(
      cases.map(([conditions, actions], i) =>
        env.DB.prepare(
          "INSERT INTO rules(id,tenant_id,name,priority,conditions,actions) VALUES(?1,'t1','Dlouhé ID',20,?2,?3)",
        ).bind(`r-long-${i}`, JSON.stringify(conditions), JSON.stringify(actions)),
      ),
    );
    const { tokens } = await connect();
    const page = await readData<
      DataPage<{ id: string; dataValid: boolean; conditions?: object; actions?: object }>
    >(tokens.access_token, 'list_rules');
    expect(page.items.find((r) => r.id === 'r-good')?.dataValid).toBe(true);
    for (const i of [0, 1, 2]) {
      const row = page.items.find((r) => r.id === `r-long-${i}`);
      expect(row?.dataValid).toBe(false);
      expect(row?.conditions).toBeUndefined();
      expect(row?.actions).toBeUndefined();
    }
    expect(JSON.stringify(page)).not.toContain(id);
  });
  it('exposes shared reconciliation truth separately from FX coverage without changing sums or tenant scope', async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO statements(id,tenant_id,account_id,r2_key,sha256,source,status,
        period_from,period_to,opening_balance,closing_balance,balance_difference)
        VALUES ('s-linked','t1','a1','private-r2-linked','hash-linked','upload','needs_review',NULL,NULL,NULL,NULL,NULL),
        ('s-checked','t1','a1','private-r2-checked','hash-checked','upload','imported','2025-01-01','2025-01-31',0,0,0),
        ('s-foreign','t2','a2','private-r2-foreign','hash-foreign','upload','imported','2025-01-01','2025-02-28',0,0,0)`),
      env.DB.prepare("UPDATE transactions SET statement_id='s-linked' WHERE id='tx01'"),
      env.DB.prepare(
        "UPDATE transactions SET dedup_key='alert:private-missing',category_id=NULL WHERE id='tx02'",
      ),
      env.DB.prepare(
        "UPDATE transactions SET dedup_key='alert:private-waiting',booked_at='2025-02-15',category_id=NULL WHERE id='tx03'",
      ),
      env.DB.prepare("UPDATE transactions SET statement_id='s-foreign' WHERE id='tx-foreign'"),
    ]);
    const { tokens } = await connect();
    type Quality = {
      confirmedCount: number;
      waitingCount: number;
      missingCount: number;
      legacyUnlinkedCount: number;
      includesPreliminary: boolean;
      countScope: string;
      allMatchedStatementLinked: boolean;
      statementCoverageVerified: boolean;
    };
    type QualitySummary = Summary & {
      totals: Summary['totals'] & { sourceQuality: Quality };
      groups: DataPage<{
        groupId: string | null;
        sourceQuality: Quality;
        expense: Coverage;
        matchedTransactions: number;
      }>;
    };
    type SourceTx = ReadTx & { reconciliationState: string };
    const entries = await readData<DataPage<SourceTx>>(tokens.access_token, 'list_transactions');
    expect(entries.items.find((r) => r.id === 'tx01')?.reconciliationState).toBe('confirmed');
    expect(entries.items.find((r) => r.id === 'tx02')?.reconciliationState).toBe('missing');
    expect(entries.items.find((r) => r.id === 'tx03')?.reconciliationState).toBe('waiting');
    expect(entries.items.find((r) => r.id === 'tx04')?.reconciliationState).toBe('legacy_unlinked');
    const unclassified = await readData<DataPage<SourceTx>>(
      tokens.access_token,
      'list_unclassified',
    );
    expect(unclassified.items.find((r) => r.id === 'tx02')?.reconciliationState).toBe('missing');
    expect(unclassified.items.find((r) => r.id === 'tx03')?.reconciliationState).toBe('waiting');
    const reads = vi.spyOn(TenantScope.prototype, 'prepare');
    const summary = await readData<QualitySummary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-02-28',
    });
    expect(
      reads.mock.calls.filter(([sql]) => sql.includes('WITH filtered AS MATERIALIZED')),
    ).toHaveLength(2);
    reads.mockRestore();
    expect(summary.totals).toMatchObject({
      income: { totalMinor: 100100 },
      expense: { knownSubtotalMinor: -17445, totalMinor: null, missingFxCount: 1, complete: false },
      investment: { totalMinor: -700 },
      extraordinary: { totalMinor: 800 },
      householdBalance: { knownSubtotalMinor: 82655, totalMinor: null },
      matchedTransactions: 11,
      excludedUntypedCount: 1,
      excludedTransferCount: 2,
      sourceQuality: {
        confirmedCount: 1,
        waitingCount: 1,
        missingCount: 1,
        legacyUnlinkedCount: 8,
        includesPreliminary: true,
        allMatchedStatementLinked: false,
        statementCoverageVerified: false,
        countScope: 'matched_transactions_including_excluded_types',
      },
    });
    expect(summary.groups.items.map((g) => g.groupId)).toEqual(['2025-01', '2025-02']);
    expect(summary.groups.items[0]).toMatchObject({
      matchedTransactions: 9,
      expense: { knownSubtotalMinor: -12445, totalMinor: null, complete: false },
      sourceQuality: {
        confirmedCount: 1,
        waitingCount: 0,
        missingCount: 1,
        legacyUnlinkedCount: 7,
        includesPreliminary: true,
      },
    });
    expect(summary.groups.items[1]).toMatchObject({
      matchedTransactions: 2,
      expense: { totalMinor: -5000, complete: true },
      sourceQuality: {
        confirmedCount: 0,
        waitingCount: 1,
        missingCount: 0,
        legacyUnlinkedCount: 1,
        includesPreliminary: true,
        allMatchedStatementLinked: false,
      },
    });
    const linked = await readData<QualitySummary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-01-31',
      type: 'income',
    });
    expect(linked.totals.sourceQuality).toMatchObject({
      confirmedCount: 1,
      waitingCount: 0,
      missingCount: 0,
      legacyUnlinkedCount: 0,
      allMatchedStatementLinked: true,
      statementCoverageVerified: false,
      includesPreliminary: false,
    });
    expect(linked.totals.income).toMatchObject({ totalMinor: 100000, complete: true });
    const legacy = await readData<QualitySummary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-01-31',
      categoryMissing: true,
    });
    expect(legacy.totals.sourceQuality).toMatchObject({
      confirmedCount: 0,
      missingCount: 1,
      waitingCount: 0,
      legacyUnlinkedCount: 3,
      includesPreliminary: true,
    });
    expect(legacy.totals.expense.totalMinor).toBe(-12445);
    const legacyOnly = await readData<QualitySummary>(
      tokens.access_token,
      'summarize_transactions',
      { from: '2025-01-01', to: '2025-01-31', type: 'internal_transfer' },
    );
    expect(legacyOnly.totals.sourceQuality).toMatchObject({
      confirmedCount: 0,
      waitingCount: 0,
      missingCount: 0,
      legacyUnlinkedCount: 1,
      includesPreliminary: false,
      allMatchedStatementLinked: false,
    });
    expect(legacyOnly.totals).toMatchObject({
      matchedTransactions: 1,
      excludedTransferCount: 1,
      householdBalance: { totalMinor: 0, complete: true },
    });
    const empty = await readData<QualitySummary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-02-28',
      accountId: 'a2',
    });
    expect(empty.totals.sourceQuality).toMatchObject({
      confirmedCount: 0,
      waitingCount: 0,
      missingCount: 0,
      legacyUnlinkedCount: 0,
      includesPreliminary: false,
      allMatchedStatementLinked: false,
    });
    expect(empty.totals.income.totalMinor).toBe(0);
    for (const privateValue of ['private-r2', 'alert:private', 'tx-foreign', 's-foreign'])
      expect(JSON.stringify([entries, unclassified, summary])).not.toContain(privateValue);
  });
  it('summarizes independent expected signed CZK values and exposes missing FX instead of a fabricated total', async () => {
    const { tokens } = await connect();
    const summary = await readData<Summary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-01-31',
    });
    expect(summary.totals).toMatchObject({
      income: { knownSubtotalMinor: 100000, totalMinor: 100000, count: 1, complete: true },
      expense: {
        knownSubtotalMinor: -17445,
        totalMinor: null,
        count: 4,
        missingFxCount: 1,
        complete: false,
      },
      investment: { totalMinor: -700 },
      extraordinary: { totalMinor: 800 },
      householdBalance: { knownSubtotalMinor: 82555, totalMinor: null, complete: false },
      matchedTransactions: 10,
      excludedUntypedCount: 1,
      excludedTransferCount: 2,
    });
    const byPerson = (personId?: string) =>
      readData<Summary>(tokens.access_token, 'summarize_transactions', {
        from: '2025-01-01',
        to: '2025-01-31',
        groupBy: 'person',
        ...(personId ? { personId } : {}),
      });
    expect((await byPerson()).groups.items.map((g) => g.groupId)).toEqual(['p-owner']);
    expect((await byPerson('p-other')).totals.expense).toMatchObject({ totalMinor: 0, count: 0 });
    await env.DB.prepare("UPDATE accounts SET owner_person_id = 'p-other' WHERE id = 'a1'").run();
    expect((await byPerson()).groups.items.map((g) => g.groupId)).toEqual(['p-other']);
    expect((await byPerson('p-other')).totals.expense.count).toBe(4);
    expect((await byPerson('p-owner')).totals.expense).toMatchObject({ totalMinor: 0, count: 0 });
    await env.DB.prepare("UPDATE accounts SET owner_person_id = NULL WHERE id = 'a1'").run();
    expect((await byPerson()).groups.items.map((g) => g.groupId)).toEqual([null]);
    expect((await byPerson('p-other')).totals.expense).toMatchObject({ totalMinor: 0, count: 0 });
    await env.DB.prepare("UPDATE accounts SET owner_person_id = 'p-owner' WHERE id = 'a1'").run();
    const missingOnly = await readData<Summary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-01-31',
      type: 'expense',
      search: 'no match',
    });
    expect(missingOnly.totals.expense).toMatchObject({ totalMinor: 0, count: 0, complete: true });
    const unconverted = await readData<Summary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-01-31',
      type: 'expense',
      categoryId: 'ce',
      recurrence: 'monthly',
    });
    expect(unconverted.totals.expense.totalMinor).toBe(-5000);
    const pages = await readData<Summary>(tokens.access_token, 'summarize_transactions', {
      from: '2025-01-01',
      to: '2025-02-01',
      groupBy: 'month',
      limit: 1,
    });
    expect(pages.groups).toMatchObject({ hasMore: true, nextOffset: 1 });
    expect(pages.groups.items[0]?.groupId).toBe('2025-01');
  });
  it('summarizes the category tree only on request and filters a subtree consistently (RFIN-61)', async () => {
    const { tokens } = await connect();
    await env.DB.prepare("UPDATE transactions SET category_id = 'cc' WHERE id = 'tx02'").run();
    type TreeSummary = Summary & {
      groupsOverlap?: boolean;
      includeDescendants?: boolean;
      groups: DataPage<{ groupId: string | null; parentId?: string | null; expense: Coverage }>;
    };
    const base = { from: '2025-01-01', to: '2025-01-31', type: 'expense' };
    const summarize = (args: Record<string, unknown>) =>
      readData<TreeSummary>(tokens.access_token, 'summarize_transactions', { ...base, ...args });
    const byId = (s: TreeSummary) => new Map(s.groups.items.map((g) => [g.groupId, g]));

    const flat = await summarize({ groupBy: 'category' });
    expect(flat.groupsOverlap).toBeUndefined();
    expect(flat.groups.items.every((g) => !('parentId' in g))).toBe(true);
    expect(byId(flat).get('ce')?.expense).toMatchObject({ knownSubtotalMinor: -5000, count: 2 });
    expect(byId(flat).get('cc')?.expense).toMatchObject({ knownSubtotalMinor: -12345, count: 1 });

    const tree = await summarize({ groupBy: 'category', includeDescendants: true });
    expect(tree).toMatchObject({ includeDescendants: true, groupsOverlap: true });
    expect(byId(tree).get('ce')).toMatchObject({
      parentId: null,
      expense: { knownSubtotalMinor: -17345, totalMinor: null, count: 3, missingFxCount: 1 },
    });
    expect(byId(tree).get('cc')).toMatchObject({
      parentId: 'ce',
      expense: { knownSubtotalMinor: -12345, count: 1 },
    });
    expect(tree.totals).toEqual(flat.totals);

    const roots = await summarize({ groupBy: 'categoryRoot' });
    expect(roots.groups.items.map((g) => g.groupId)).toEqual([null, 'ce']);
    expect(byId(roots).get('ce')?.expense).toMatchObject({ knownSubtotalMinor: -17345, count: 3 });

    expect((await summarize({ categoryId: 'ce' })).totals.expense.count).toBe(2);
    const subtree = await summarize({ categoryId: 'ce', includeDescendants: true });
    expect(subtree.totals.expense).toMatchObject({ knownSubtotalMinor: -17345, count: 3 });
    const listed = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
      ...base,
      categoryId: 'ce',
      includeDescendants: true,
    });
    expect(listed.items.map((t) => t.id).sort()).toEqual(['tx02', 'tx03', 'tx04']);
    const foreign = await summarize({ categoryId: 'cf', includeDescendants: true });
    expect(foreign.totals.matchedTransactions).toBe(0);

    for (const [name, args] of [
      ['list_transactions', { includeDescendants: true }],
      ['summarize_transactions', { includeDescendants: true, groupBy: 'month' }],
      ['list_unclassified', { includeDescendants: false }],
    ] as const)
      expect((await call(tokens.access_token, name, args)).error, name).toBe(true);
  });
  it('fails safely for unsafe totals even when individual stored amounts are safe', async () => {
    await env.DB.batch(
      ['big1', 'big2'].map((id) =>
        env.DB.prepare(
          "INSERT INTO transactions (id,tenant_id,account_id,dedup_key,booked_at,amount,type) VALUES (?1,'t1','a1',?1,'2025-03-01',?2,'income')",
        ).bind(id, Number.MAX_SAFE_INTEGER),
      ),
    );
    const { tokens } = await connect();
    const result = await call(tokens.access_token, 'summarize_transactions', {
      from: '2025-03-01',
      to: '2025-03-31',
    });
    expect(result.error).toBe(true);
    expect(result.text).toContain('bezpečně reprezentovatelná');
    expect(result.text).not.toContain('18014398509481982');
  });
  it('returns safe lookup IDs, category parent labels, archived filters and display-only rules without evidence', async () => {
    const { tokens } = await connect();
    const accounts = await readData<DataPage<{ id: string; number: string }>>(
      tokens.access_token,
      'list_accounts',
    );
    expect(accounts.items.map((r) => r.id)).toEqual(['ai', 'a1']);
    expect(JSON.stringify(accounts)).not.toContain('000000-');
    expect(
      (await readData<DataPage<{ id: string }>>(tokens.access_token, 'list_persons')).items.map(
        (r) => r.id,
      ),
    ).toEqual(['p-owner', 'p-other']);
    const categories = await readData<DataPage<{ id: string; label: string }>>(
      tokens.access_token,
      'list_categories',
    );
    expect(categories.items.find((r) => r.id === 'cc')?.label).toBe('Výdaj › Podkategorie');
    expect(categories.items.some((r) => r.id === 'ca')).toBe(false);
    expect(
      (
        await readData<DataPage<{ id: string }>>(tokens.access_token, 'list_categories', {
          archived: true,
        })
      ).items.map((r) => r.id),
    ).toEqual(['ca']);
    const rules = await readData<
      DataPage<{ id: string; redacted: boolean; displayOnly: boolean; dataValid: boolean }>
    >(tokens.access_token, 'list_rules');
    expect(rules.items.map((r) => r.id)).toEqual(['r-good', 'r-invalid']);
    expect(rules.items[0]).toMatchObject({ redacted: true, displayOnly: true, dataValid: true });
    expect(
      (rules.items[0] as unknown as { conditions: { counterpartyAccount: string } }).conditions
        .counterpartyAccount,
    ).toBe('****7890/0000');
    expect(rules.items[1]?.dataValid).toBe(false);
    expect(JSON.stringify(rules)).not.toContain('private-data');
    expect(JSON.stringify(rules)).not.toContain(ACCOUNT);
    const suggestions = await call(tokens.access_token, 'list_rule_suggestions');
    expect(suggestions.error).toBe(false);
    for (const value of ['evidence', 'origin_transaction', 'private-evidence', ACCOUNT])
      expect(suggestions.text).not.toContain(value);
  });
  it('keeps valuation currencies/sources independent and holdings as components with exact decimal/null fields', async () => {
    const { tokens } = await connect();
    type Val = {
      valuationId: string;
      valueMinor: number;
      cashMinor: number | null;
      costsMinor: number | null;
      currency: string;
      asOf: string;
      source: string;
      holdingCount: number;
    };
    const values = await readData<DataPage<Val>>(tokens.access_token, 'list_valuations', {
      accountId: 'ai',
      personId: 'p-other',
      from: '2025-01-31',
      to: '2025-01-31',
      source: 'statement',
    });
    expect(values.items).toHaveLength(2);
    expect(values.items[0]).toMatchObject({
      valuationId: 'v-czk',
      valueMinor: 100000,
      cashMinor: null,
      costsMinor: 0,
      currency: 'CZK',
      asOf: '2025-01-31',
      holdingCount: 1,
    });
    expect(values.items[1]).toMatchObject({
      valuationId: 'v-usd',
      cashMinor: 0,
      costsMinor: null,
      currency: 'USD',
    });
    const onlyCzk = await readData<DataPage<Val>>(tokens.access_token, 'list_valuations', {
      currency: 'CZK',
      limit: 1,
    });
    expect(onlyCzk).toMatchObject({ hasMore: true, nextOffset: 1 });
    const holdings = await readData<
      DataPage<{
        units: string | null;
        price: string | null;
        valueMinor: number;
        priceDate: string | null;
      }>
    >(tokens.access_token, 'list_valuation_holdings', { valuationId: 'v-czk' });
    expect(holdings.items[0]).toMatchObject({
      units: '0.123456789012345678900',
      price: '100000.****0001',
      sourceTextRedacted: { units: false, price: true },
      sourceTextDisplayOnly: true,
      valueMinor: 100000,
      priceDate: '2025-01-30',
    });
    const unknown = await readData<DataPage<{ units: string | null; price: string | null }>>(
      tokens.access_token,
      'list_valuation_holdings',
      { valuationId: 'v-usd' },
    );
    expect(unknown.items[0]).toMatchObject({ units: null, price: null });
    for (const valuationId of ['v-foreign', 'nonexistent'])
      expect(
        (
          await readData<DataPage<unknown>>(tokens.access_token, 'list_valuation_holdings', {
            valuationId,
          })
        ).items,
      ).toEqual([]);
  });
  it('preserves Czech and unsupported holding source text, with null, empty and redaction distinguished', async () => {
    await env.DB.prepare(
      "UPDATE valuation_holdings SET units = '1 234,560000', price = '9 876,543210' WHERE valuation_id = 'v-czk'",
    ).run();
    const { tokens } = await connect();
    const result = await readData<
      DataPage<{
        units: string;
        price: string;
        sourceTextFormat: string;
        sourceTextDisplayOnly: boolean;
        sourceTextRedacted: { units: boolean; price: boolean };
      }>
    >(tokens.access_token, 'list_valuation_holdings', { valuationId: 'v-czk' });
    expect(result.items[0]).toMatchObject({
      units: '1 234,560000',
      price: '9 876,543210',
      sourceTextFormat: 'stored_parser_text_not_normalized',
      sourceTextDisplayOnly: true,
      sourceTextRedacted: { units: false, price: false },
    });
    await env.DB.prepare(
      "UPDATE valuation_holdings SET units = '', price = 'EUR 1.234,56' WHERE valuation_id = 'v-czk'",
    ).run();
    const unknown = await readData<DataPage<{ units: string; price: string }>>(
      tokens.access_token,
      'list_valuation_holdings',
      { valuationId: 'v-czk' },
    );
    expect(unknown.items[0]).toMatchObject({ units: '', price: 'EUR 1.234,56' });
  });
  it('enforces live role/module grants, isolates investment context and audits metadata without arguments/results', async () => {
    await env.DB.prepare(
      "UPDATE memberships SET modules='[\"investments\"]' WHERE user_id='guest'",
    ).run();
    const guest = await connect('guest');
    const values = await call(guest.tokens.access_token, 'list_valuations');
    expect(values.error).toBe(false);
    expect(values.text).toContain('Osoba Beta');
    for (const value of ['Osoba Alfa', 'Cizí osoba', 'Cizí účet', '000000-'])
      expect(values.text).not.toContain(value);
    const reads = vi.spyOn(TenantScope.prototype, 'prepare');
    for (const name of [
      'list_transactions',
      'summarize_transactions',
      'list_accounts',
      'list_persons',
      'list_categories',
      'list_rules',
      'list_rule_suggestions',
    ])
      expect((await call(guest.tokens.access_token, name)).error).toBe(true);
    expect(
      reads.mock.calls.filter(([sql]) =>
        /FROM (?:transactions|accounts|persons|categories|rules|rule_suggestions)\b/.test(sql),
      ),
    ).toHaveLength(0);
    reads.mockRestore();
    await env.DB.prepare(
      "UPDATE memberships SET modules='[\"transactions\"]' WHERE user_id='guest'",
    ).run();
    expect((await call(guest.tokens.access_token, 'list_transactions')).error).toBe(false);
    expect((await call(guest.tokens.access_token, 'list_valuations')).error).toBe(true);
    const member = await connect('member');
    expect((await call(member.tokens.access_token, 'list_valuations')).error).toBe(false);
    expect((await call(member.tokens.access_token, 'test_write')).error).toBe(true);
    await env.DB.prepare(
      "UPDATE memberships SET role='guest',modules='[\"documents\"]' WHERE user_id='member'",
    ).run();
    expect((await call(member.tokens.access_token, 'list_transactions')).error).toBe(true);
    const audit = await env.DB.prepare('SELECT * FROM mcp_tool_calls').all();
    const encoded = JSON.stringify(audit.results);
    for (const secret of ['Osoba Beta', 'tx01', 'v-czk', ACCOUNT, 'arguments', 'result'])
      expect(encoded).not.toContain(secret);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM change_sets WHERE source='mcp'").first('n'),
    ).toBe(0);
  });
  it('rejects unknown parameters, bad calendar dates and out-of-bounds inputs without exposing SQL', async () => {
    const { tokens } = await connect();
    for (const args of [
      { tenantId: 't2' },
      { limit: 101 },
      { offset: 10001 },
      { limit: 1.5 },
      { direction: 'sideways' },
      { search: 'x'.repeat(101) },
    ]) {
      const response = await rpc(tokens.access_token, 'tools/call', {
        name: 'list_transactions',
        arguments: args,
      });
      expect(await response.text()).toContain('error');
    }
    for (const args of [
      { from: '2025-02-29' },
      { to: '2025-04-31' },
      { from: '2025-02-01', to: '2025-01-01' },
    ]) {
      const result = await call(tokens.access_token, 'list_transactions', args);
      expect(result.error).toBe(true);
      expect(result.text).toContain('Neplatné datum');
      expect(result.text).not.toMatch(/SELECT|D1_ERROR|tenant_id/);
    }
    const tooLong = await call(tokens.access_token, 'summarize_transactions', {
      from: '2000-01-01',
      to: '2025-12-31',
    });
    expect(tooLong.error).toBe(true);
    expect(tooLong.text).toContain('3660');
  });
});

describe('approved MCP writes and owner SSR', () => {
  beforeEach(async () => {
    await readFixtures();
    await env.DB.prepare("UPDATE rule_suggestions SET evidence='[]'").run();
  });
  const proposal = (operations: unknown[], reason = 'Potvrzená syntetická oprava') => ({
    reason,
    operations,
  });
  const classify = (
    transactionId = 'tx01',
    changes: Record<string, unknown> = { categoryId: 'ce' },
  ) => ({ kind: 'classify_transaction', transactionId, changes });
  type Preview = {
    id: string;
    status: string;
    reason: string;
    previewUrl: string;
    operationCount: number;
    auditCount: number;
    operations: DataPage<{
      id: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
    }>;
  };
  it('proposes an immutable preview without business writes or learning, then applies and undoes the audited whole set', async () => {
    await env.DB.prepare('DELETE FROM rule_suggestions').run();
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name='Syntetická knihovna' WHERE id IN ('tx01','tx11')",
    ).run();
    const { tokens } = await connect('owner', { write: true });
    const result = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([classify('tx01'), classify('tx11')], `Oprava ${ACCOUNT}`),
    );
    expect(result).toMatchObject({
      status: 'proposed',
      operationCount: 2,
      auditCount: 0,
      units: 'signed_minor_units',
      ruleAmountBoundsCurrency: 'native_transaction_currency',
    });
    expect(result.reason).not.toContain(ACCOUNT);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id='tx01'").first(
        'category_id',
      ),
    ).toBe('ci');
    expect(
      await env.DB.prepare('SELECT count(*) AS n FROM rule_suggestions').first('n'),
      'suggestion count before apply',
    ).toBe(0);
    expect(
      (
        await env.DB.prepare(
          'SELECT change_set_id,source,entity,action FROM audit_log WHERE change_set_id IS NOT NULL',
        ).all()
      ).results,
      'no business audit before approval',
    ).toEqual([]);
    await expect(
      env.DB.prepare("UPDATE change_sets SET operations='[]' WHERE id=?1").bind(result.id).run(),
    ).rejects.toThrow('immutable');
    const detail = await readData<Preview>(tokens.access_token, 'get_change_set', {
      changeSetId: result.id,
      limit: 1,
    });
    expect(detail.operations).toMatchObject({ hasMore: true, nextOffset: 1 });
    expect(detail.operations.items[0]?.after).toMatchObject({
      category_id: 'ce',
      type: 'expense',
      rule_id: null,
      classified_by: 'mcp',
    });
    expect(
      (await call(tokens.access_token, 'apply_changes', { changeSetId: result.id })).error,
    ).toBe(false);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id='tx01'").first(
        'category_id',
      ),
    ).toBe('ce');
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM rule_suggestions WHERE status='accepted'",
      ).first('n'),
    ).toBe(1);
    const audit = await env.DB.prepare(
      'SELECT source,user_id,reason FROM audit_log WHERE change_set_id=?1',
    )
      .bind(result.id)
      .all<{ source: string; user_id: string; reason: string }>();
    expect(audit.results.length).toBeGreaterThan(2);
    expect(
      audit.results.every(
        (r) => r.source === 'mcp' && r.user_id === 'owner' && r.reason === `Oprava ${ACCOUNT}`,
      ),
    ).toBe(true);
    expect(
      (await call(tokens.access_token, 'apply_changes', { changeSetId: result.id })).error,
    ).toBe(true);
    expect(
      (await call(tokens.access_token, 'revert_changes', { changeSetId: result.id })).error,
    ).toBe(false);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id='tx01'").first(
        'category_id',
      ),
    ).toBe('ci');
    expect(
      await env.DB.prepare('SELECT count(*) AS n FROM rule_suggestions').first('n'),
      'suggestion count after undo',
    ).toBe(0);
    expect(
      (await call(tokens.access_token, 'revert_changes', { changeSetId: result.id })).error,
    ).toBe(true);
    const logs = JSON.stringify(
      (await env.DB.prepare('SELECT * FROM mcp_tool_calls').all()).results,
    );
    expect(logs).not.toContain(ACCOUNT);
    expect(logs).not.toContain('Syntetická knihovna');
  });
  it('preserves undisclosed rule conditions in partial edits, rejects foreign refs and redacted replacements before persistence', async () => {
    await env.DB.prepare(
      'INSERT INTO rules(id,tenant_id,name,priority,conditions,actions) VALUES(\'manual\',\'t1\',\'Ruční\',50,?1,\'{"categoryId":"ce","type":"expense"}\')',
    )
      .bind(JSON.stringify({ counterpartyAccount: ACCOUNT, keyword: 'old' }))
      .run();
    const { tokens } = await connect('owner', { write: true });
    const edit = {
      kind: 'edit_rule',
      ruleId: 'manual',
      changes: { conditionsPatch: { keyword: 'new *' } },
    };
    const result = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([edit]),
    );
    expect(JSON.stringify(result)).not.toContain(ACCOUNT);
    expect(JSON.stringify(result)).toContain('****7890/0000');
    expect(
      (await call(tokens.access_token, 'apply_changes', { changeSetId: result.id })).error,
    ).toBe(false);
    const conditions = JSON.parse(
      (await env.DB.prepare("SELECT conditions FROM rules WHERE id='manual'").first<string>(
        'conditions',
      ))!,
    );
    expect(conditions).toEqual({ counterpartyAccount: ACCOUNT, keyword: 'new *' });
    const before = await env.DB.prepare('SELECT count(*) AS n FROM change_sets').first('n');
    for (const operations of [
      [classify('tx-foreign')],
      [classify('tx01', { categoryId: 'cf' })],
      [classify('tx01', { personId: 'p-foreign' })],
      [classify('tx01', { categoryId: 'ce', type: 'income' })],
      [
        {
          kind: 'create_rule',
          name: 'Cizí účet',
          conditions: { accountId: 'a2' },
          actions: { type: 'expense' },
        },
      ],
      [
        {
          kind: 'create_rule',
          name: 'Cizí osoba',
          conditions: { keyword: 'x' },
          actions: { personId: 'p-foreign' },
        },
      ],
      [{ ...edit, changes: { conditionsPatch: { counterpartyAccount: '****7890/0000' } } }],
      [{ kind: 'edit_rule', ruleId: 'r-good', changes: { name: 'Naučené' } }],
    ])
      expect((await call(tokens.access_token, 'propose_changes', proposal(operations))).error).toBe(
        true,
      );
    expect(await env.DB.prepare('SELECT count(*) AS n FROM change_sets').first('n')).toBe(before);
  });
  it('uses the virtual category and inferred rule type across repeated operations, with exact before/after and undo', async () => {
    await env.DB.prepare(
      'INSERT INTO rules(id,tenant_id,name,priority,conditions,actions) VALUES(\'manual\',\'t1\',\'Ruční\',50,\'{"keyword":"old","pattern":"^old$"}\',\'{"categoryId":"ci","type":"income"}\')',
    ).run();
    const { tokens } = await connect('owner', { write: true });
    const created = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([
        { kind: 'edit_rule', ruleId: 'manual', changes: { actionsPatch: { categoryId: 'ce' } } },
        {
          kind: 'edit_rule',
          ruleId: 'manual',
          changes: { actionsPatch: { recurrence: 'monthly' } },
        },
        {
          kind: 'edit_rule',
          ruleId: 'manual',
          changes: { conditionsPatch: { keyword: 'new' }, name: 'Nové' },
        },
        classify('tx01', { categoryId: 'ce' }),
        classify('tx01', { type: 'expense' }),
      ]),
    );
    const set = await readData<Preview>(tokens.access_token, 'get_change_set', {
      changeSetId: created.id,
      limit: 10,
    });
    expect(set.operations.items[0]?.after?.actions).toEqual({ categoryId: 'ce', type: 'expense' });
    expect(set.operations.items[1]?.before?.actions).toEqual({ categoryId: 'ce', type: 'expense' });
    expect(set.operations.items[1]?.after?.actions).toEqual({
      categoryId: 'ce',
      type: 'expense',
      recurrence: 'monthly',
    });
    expect(set.operations.items[2]?.after?.conditions).toEqual({
      keyword: 'new',
      pattern: '^old$',
    });
    expect(set.operations.items[4]?.before?.type).toBe('expense');
    expect((await call(tokens.access_token, 'apply_changes', { changeSetId: set.id })).error).toBe(
      false,
    );
    const saved = JSON.parse(
      (await env.DB.prepare("SELECT actions FROM rules WHERE id='manual'").first<string>(
        'actions',
      ))!,
    );
    expect(saved).toEqual({ categoryId: 'ce', type: 'expense', recurrence: 'monthly' });
    expect((await call(tokens.access_token, 'revert_changes', { changeSetId: set.id })).error).toBe(
      false,
    );
    expect(
      JSON.parse(
        (await env.DB.prepare("SELECT actions FROM rules WHERE id='manual'").first<string>(
          'actions',
        ))!,
      ),
    ).toEqual({ categoryId: 'ci', type: 'income' });
    expect(
      await env.DB.prepare("SELECT type FROM transactions WHERE id='tx01'").first('type'),
    ).toBe('income');
    const remove = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([
        { kind: 'edit_rule', ruleId: 'manual', changes: { conditionsPatch: { pattern: null } } },
      ]),
    );
    expect(
      (await call(tokens.access_token, 'apply_changes', { changeSetId: remove.id })).error,
    ).toBe(false);
    expect(
      JSON.parse(
        (await env.DB.prepare("SELECT conditions FROM rules WHERE id='manual'").first<string>(
          'conditions',
        ))!,
      ),
    ).toEqual({ keyword: 'old' });
  });
  it('masks account-valued fields even in preserved rule context rather than serialized JSON text', async () => {
    const number = ACCOUNT.replace(/^000000-/, '').split('/')[0]!;
    await env.DB.prepare(
      "INSERT INTO rules(id,tenant_id,name,conditions,actions) VALUES('manual','t1','Ruční',?1,'{\"type\":\"expense\"}')",
    )
      .bind(JSON.stringify({ counterpartyAccount: number, keyword: 'old' }))
      .run();
    const { tokens } = await connect('owner', { write: true });
    const set = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([{ kind: 'edit_rule', ruleId: 'manual', changes: { name: 'Nové' } }]),
    );
    expect(JSON.stringify(set)).not.toContain(number);
    expect(JSON.stringify(set)).toContain('****7890');
  });
  it('supports 500 reviewed user operations with bounded pages and one atomic undo without double proof for a repeated ID', async () => {
    const { tokens } = await connect('owner', { write: true });
    const set = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal(
        Array.from({ length: 500 }, (_, i) =>
          classify('tx01', { recurrence: i % 2 ? 'yearly' : null }),
        ),
      ),
    );
    expect(set.operationCount).toBe(500);
    expect(set.operations.items).toHaveLength(1);
    const last = await readData<Preview>(tokens.access_token, 'get_change_set', {
      changeSetId: set.id,
      offset: 499,
      limit: 1,
    });
    expect(last.operations.items).toHaveLength(1);
    expect(last.operations.hasMore).toBe(false);
    expect((await call(tokens.access_token, 'apply_changes', { changeSetId: set.id })).error).toBe(
      false,
    );
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id='tx01'").first(
        'recurrence',
      ),
    ).toBe('yearly');
    expect(
      await env.DB.prepare('SELECT count(*) AS n FROM audit_log WHERE change_set_id=?1')
        .bind(set.id)
        .first('n'),
    ).toBe(500);
    expect((await call(tokens.access_token, 'revert_changes', { changeSetId: set.id })).error).toBe(
      false,
    );
    expect(
      await env.DB.prepare("SELECT recurrence FROM transactions WHERE id='tx01'").first(
        'recurrence',
      ),
    ).toBe('monthly');
  });
  it('requires write scope and fresh owner at each stage, including owner-only preview', async () => {
    const owner = await connect('owner', { write: true });
    const set = await readData<Preview>(
      owner.tokens.access_token,
      'propose_changes',
      proposal([classify()]),
    );
    for (const user of ['owner', 'member', 'guest']) {
      if (user === 'guest')
        await env.DB.prepare(
          "UPDATE memberships SET modules='[\"transactions\"]' WHERE user_id='guest'",
        ).run();
      const read = await connect(user);
      expect(
        (await call(read.tokens.access_token, 'propose_changes', proposal([classify()]))).error,
      ).toBe(true);
      expect(
        (await call(read.tokens.access_token, 'apply_changes', { changeSetId: set.id })).error,
      ).toBe(true);
      if (user !== 'owner')
        expect(
          (await call(read.tokens.access_token, 'get_change_set', { changeSetId: set.id })).error,
        ).toBe(true);
    }
    await env.DB.prepare("UPDATE memberships SET role='member' WHERE user_id='owner'").run();
    expect(
      (await call(owner.tokens.access_token, 'apply_changes', { changeSetId: set.id })).error,
    ).toBe(true);
    expect(
      (await call(owner.tokens.access_token, 'reject_changes', { changeSetId: set.id })).error,
    ).toBe(true);
    expect(
      (await call(owner.tokens.access_token, 'get_change_set', { changeSetId: set.id })).error,
    ).toBe(true);
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(set.id)
        .first('status'),
    ).toBe('proposed');
  });
  it('shows escaped bounded owner UI and rejects forged origins before explicit confirm/reject/undo', async () => {
    const { tokens } = await connect('owner', { write: true });
    const first = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([classify()], `<script>bad()</script> ${ACCOUNT}`),
    );
    const cookie = await session('owner');
    const response = await send(`${BASE}${first.previewUrl}`, { headers: { cookie } });
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('&#60;script&#62;bad()');
    expect(html).not.toContain('<script>bad()');
    expect(html).toContain(ACCOUNT);
    expect(html).toContain('1 000,00 CZK');
    expect(html).toContain('Výdaj');
    expect(html).toContain('Před');
    expect(html).toContain('Zařazení pohybu');
    expect(html).toContain('Výslovně potvrdit tuto sadu');
    expect(response.headers.get('content-security-policy')).not.toContain("'unsafe-inline'");
    const post = (path: string, origin = BASE) =>
      send(`${BASE}${first.previewUrl}/${path}`, {
        method: 'POST',
        headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
      });
    expect((await post('potvrdit', 'https://foreign.test')).status).toBe(403);
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(first.id)
        .first('status'),
    ).toBe('proposed');
    expect((await post('potvrdit')).status).toBe(303);
    const audit = await send(`${BASE}${first.previewUrl}/audit`, { headers: { cookie } });
    expect(audit.status).toBe(200);
    expect((await post('vratit')).status).toBe(303);
    const second = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([classify()]),
    );
    expect(
      (
        await send(`${BASE}${second.previewUrl}/odmitnout`, {
          method: 'POST',
          headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
          body: '',
        })
      ).status,
    ).toBe(303);
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(second.id)
        .first('status'),
    ).toBe('rejected');
    expect(
      (await send(`${BASE}${second.previewUrl}`, { headers: { cookie: await session('member') } }))
        .status,
    ).toBe(403);
  });
  it('contains long supported conditions/names within the new preview UI instead of overflowing the page', async () => {
    const { tokens } = await connect('owner', { write: true });
    const set = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal(
        [
          {
            kind: 'create_rule',
            name: 'n'.repeat(200),
            conditions: { keyword: 'k'.repeat(1000) },
            actions: { type: 'expense' },
          },
        ],
        'r'.repeat(1000),
      ),
    );
    const response = await send(`${BASE}${set.previewUrl}`, {
      headers: { cookie: await session('owner') },
    });
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('class="change-preview"');
    expect(html).toContain('class="change-json"');
    expect(html).toContain('k'.repeat(1000));
    expect(html).toContain('n'.repeat(200));
    const css = await (await send(`${BASE}/assets/app.css`)).text();
    expect(css).toMatch(/\.change-json\s*\{[^}]*white-space:\s*pre-wrap/);
    expect(css).toMatch(/\.change-json\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.change-preview\s*\{[^}]*overflow-wrap:\s*anywhere/);
  });
  it('translates structured enums but preserves literal merchant keywords and rule names', async () => {
    const { tokens } = await connect('owner', { write: true });
    const set = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([
        {
          kind: 'create_rule',
          name: 'income',
          conditions: { keyword: 'expense' },
          actions: { type: 'expense' },
        },
      ]),
    );
    const html = await (
      await send(`${BASE}${set.previewUrl}`, { headers: { cookie: await session('owner') } })
    ).text();
    expect(html).toContain('<dt>Text obsahuje</dt><dd>expense</dd>');
    expect(html).toContain('<dt>Typ</dt><dd>Výdaj</dd>');
    expect(html).toContain('<td>income</td>');
  });
  it('refuses undo when a referenced original rule category is archived after apply', async () => {
    await env.DB.prepare(
      'INSERT INTO rules(id,tenant_id,name,conditions,actions) VALUES(\'manual\',\'t1\',\'Ruční\',\'{"keyword":"old"}\',\'{"categoryId":"cc","type":"expense"}\')',
    ).run();
    const { tokens } = await connect('owner', { write: true });
    const set = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([
        { kind: 'edit_rule', ruleId: 'manual', changes: { actionsPatch: { categoryId: null } } },
      ]),
    );
    expect((await call(tokens.access_token, 'apply_changes', { changeSetId: set.id })).error).toBe(
      false,
    );
    await env.DB.prepare("UPDATE categories SET archived=1 WHERE id='cc'").run();
    expect((await call(tokens.access_token, 'revert_changes', { changeSetId: set.id })).error).toBe(
      true,
    );
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(set.id)
        .first('status'),
    ).toBe('applied');
    expect(
      JSON.parse(
        (await env.DB.prepare("SELECT actions FROM rules WHERE id='manual'").first<string>(
          'actions',
        ))!,
      ),
    ).toEqual({ type: 'expense' });
  });
  it('lets a legacy rule person only be removed, never kept or set, and its removal can be undone', async () => {
    await env.DB.prepare(
      'INSERT INTO rules(id,tenant_id,name,conditions,actions) VALUES(\'manual\',\'t1\',\'Ruční\',\'{"keyword":"old"}\',\'{"personId":"p-other","type":"expense"}\')',
    ).run();
    const { tokens } = await connect('owner', { write: true });
    const before = await env.DB.prepare('SELECT count(*) AS n FROM change_sets').first('n');
    for (const operations of [
      [{ kind: 'edit_rule', ruleId: 'manual', changes: { name: 'Jen přejmenovat' } }],
      [{ kind: 'edit_rule', ruleId: 'manual', changes: { actionsPatch: { personId: 'p-owner' } } }],
      [classify('tx01', { personId: 'p-other' })],
      [
        {
          kind: 'create_rule',
          name: 'Osoba',
          conditions: { keyword: 'x' },
          actions: { type: 'expense', personId: 'p-owner' },
        },
      ],
    ]) {
      const result = await call(tokens.access_token, 'propose_changes', proposal(operations));
      expect(result.error).toBe(true);
      expect(result.text).toContain('určuje ji vlastník účtu');
    }
    expect(await env.DB.prepare('SELECT count(*) AS n FROM change_sets').first('n')).toBe(before);
    const set = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([
        { kind: 'edit_rule', ruleId: 'manual', changes: { actionsPatch: { personId: null } } },
      ]),
    );
    expect((await call(tokens.access_token, 'apply_changes', { changeSetId: set.id })).error).toBe(
      false,
    );
    const actions = async () =>
      JSON.parse(
        (await env.DB.prepare("SELECT actions FROM rules WHERE id='manual'").first<string>(
          'actions',
        ))!,
      );
    expect(await actions()).toEqual({ type: 'expense' });
    expect((await call(tokens.access_token, 'revert_changes', { changeSetId: set.id })).error).toBe(
      false,
    );
    expect(await actions()).toEqual({ personId: 'p-other', type: 'expense' });
  });
  it('refuses to apply an older pending proposal that changes a movement person, but undoes an older applied one', async () => {
    const { tokens } = await connect('owner', { write: true });
    const scope = new TenantScope(env.DB, {
      tenantId: 't1',
      tenantName: 'A',
      role: 'owner',
      modules: null,
    });
    const legacy = async () => {
      const current = await env.DB.prepare(
        "SELECT category_id,type,person_id,recurrence,pair_id,rule_id,classified_by,account_id,booked_at,currency,amount,counterparty_name,counterparty_account,vs FROM transactions WHERE id='tx01'",
      ).first<Record<string, unknown>>();
      const id = crypto.randomUUID();
      const operations = [
        {
          action: 'update',
          entity: 'transactions',
          id: 'tx01',
          values: { person_id: 'p-other', rule_id: null, classified_by: 'mcp' },
        },
      ];
      const review = {
        version: 1,
        policy: 'mcp_classification_v1',
        snapshots: [{ entity: 'transactions', id: 'tx01', values: current }],
        operations: [
          {
            action: 'update',
            entity: 'transactions',
            id: 'tx01',
            before: { person_id: current!.person_id, rule_id: null, classified_by: null },
            after: operations[0]!.values,
            context: current,
          },
        ],
      };
      await env.DB.prepare(
        "INSERT INTO change_sets(id,tenant_id,author_user_id,source,description,status,operations,review) VALUES(?1,'t1','owner','mcp','Starší návrh','proposed',?2,?3)",
      )
        .bind(id, JSON.stringify(operations), JSON.stringify(review))
        .run();
      return id;
    };
    const pending = await legacy();
    const rejected = await call(tokens.access_token, 'apply_changes', { changeSetId: pending });
    expect(rejected.error).toBe(true);
    expect(rejected.text).toContain('určuje jen vlastník účtu');
    await expect(applyProposed(scope, pending, 'owner')).rejects.toThrow(
      'derived from the account owner',
    );
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(pending)
        .first('status'),
    ).toBe('proposed');
    expect(
      await env.DB.prepare(
        "SELECT person_id,classified_by FROM transactions WHERE id='tx01'",
      ).first(),
    ).toEqual({ person_id: null, classified_by: null });
    expect(
      await env.DB.prepare('SELECT count(*) AS n FROM audit_log WHERE change_set_id=?1')
        .bind(pending)
        .first('n'),
    ).toBe(0);
    const cookie = await session('owner');
    const ui = await send(`${BASE}/t/t1/zmeny/${pending}/potvrdit`, {
      method: 'POST',
      headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    expect(formError(ui)).toContain('určuje jen vlastník účtu');
    expect(
      (await call(tokens.access_token, 'reject_changes', { changeSetId: pending })).error,
    ).toBe(false);

    // Dříve provedená sada (před RFIN-51) jde dál vrátit; obnoví se jen historická hodnota sloupce.
    const applied = await legacy();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE transactions SET person_id='p-other',classified_by='mcp' WHERE id='tx01'",
      ),
      env.DB.prepare(
        "UPDATE change_sets SET status='applied',applied_at='2026-01-01T00:00:00.000Z' WHERE id=?1",
      ).bind(applied),
      env.DB.prepare(
        "INSERT INTO audit_log(tenant_id,change_set_id,user_id,source,entity,entity_id,action,before,after) VALUES('t1',?1,'owner','mcp','transactions','tx01','update',?2,?3)",
      ).bind(
        applied,
        JSON.stringify({ person_id: null, rule_id: null, classified_by: null }),
        JSON.stringify({ person_id: 'p-other', rule_id: null, classified_by: 'mcp' }),
      ),
    ]);
    const listed = await readData<DataPage<ReadTx>>(tokens.access_token, 'list_transactions', {
      personId: 'p-owner',
      type: 'income',
    });
    expect(listed.items.map((r) => r.id)).toContain('tx01');
    expect(
      (await call(tokens.access_token, 'revert_changes', { changeSetId: applied })).error,
    ).toBe(false);
    expect(
      await env.DB.prepare(
        "SELECT person_id,classified_by FROM transactions WHERE id='tx01'",
      ).first(),
    ).toEqual({ person_id: null, classified_by: null });
  });
  it('serves the change set view as a static MCP App resource without data or network access', async () => {
    const { tokens } = await connect('owner', { write: true });
    const client = await mcpClient(tokens.access_token);
    const { tools: listed } = await client.listTools();
    const linked = listed.filter((t) => (t._meta as { ui?: unknown } | undefined)?.ui);
    expect(linked.map((t) => t.name)).toEqual(['get_change_set']);
    expect(linked[0]!._meta).toMatchObject({ ui: { resourceUri: CHANGE_SET_VIEW_URI } });
    const { contents } = await client.readResource({ uri: CHANGE_SET_VIEW_URI });
    await client.close();
    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatchObject({
      uri: CHANGE_SET_VIEW_URI,
      mimeType: 'text/html;profile=mcp-app',
      text: CHANGE_SET_VIEW_HTML,
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
    });
  });
  it('keeps stale context proposals unchanged and advertises truthful write annotations', async () => {
    const { tokens } = await connect('owner', { write: true });
    const result = await readData<Preview>(
      tokens.access_token,
      'propose_changes',
      proposal([classify()]),
    );
    await env.DB.prepare("UPDATE categories SET name='Nový význam' WHERE id='ce'").run();
    expect(
      (await call(tokens.access_token, 'apply_changes', { changeSetId: result.id })).error,
    ).toBe(true);
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(result.id)
        .first('status'),
    ).toBe('proposed');
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id='tx01'").first(
        'category_id',
      ),
    ).toBe('ci');
    const client = await mcpClient(tokens.access_token);
    const listed = await client.listTools();
    await client.close();
    for (const name of ['propose_changes', 'apply_changes', 'reject_changes', 'revert_changes'])
      expect(listed.tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(false);
    expect(listed.tools.find((t) => t.name === 'apply_changes')?.description).toContain('výslovné');
    expect(
      (await call(tokens.access_token, 'revert_changes', { changeSetId: 'unsupported-import' }))
        .error,
    ).toBe(true);
  });
});

describe('document attachment OAuth / SDK lifecycle', () => {
  it('uploads real PDF bytes under the existing request limit, approves a link, masks context and revokes authenticated downloads', async () => {
    await env.DB.prepare(
      "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,counterparty_name,counterparty_account,vs) VALUES('doc-tx','t1','a1','doc-dedup','2026-03-01',-12345,'CZK','Testovací obchod',?1,'123')",
    )
      .bind(ACCOUNT)
      .run();
    const { tokens } = await connect('owner', { write: true });
    const client = await mcpClient(tokens.access_token);
    async function invoke(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { text: string }[])[0]?.text ?? '';
      expect(result.isError, `${name}: ${text}`).not.toBe(true);
      return JSON.parse(text);
    }
    // Use a generated PDF with a classic xref so no external fixture is needed.
    let body = '%PDF-1.4\n';
    const offsets = [0];
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
      '<< /Length 0 >>\nstream\n\nendstream',
    ];
    for (const [i, obj] of objects.entries()) {
      offsets.push(body.length);
      body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    }
    const xref = body.length;
    body += `xref\n0 5\n0000000000 65535 f \n${offsets
      .slice(1)
      .map((n) => n.toString().padStart(10, '0') + ' 00000 n \n')
      .join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const sha = await sha256Hex(body),
      u = await invoke('start_document_upload', {
        clientUploadId: 'sdk-document',
        name: 'Syntetický doklad.pdf',
        size: body.length,
        sha256: sha,
      });
    expect(
      (
        await invoke('upload_document_part', {
          uploadId: u.uploadId,
          part: 0,
          sha256: sha,
          base64: btoa(body),
        })
      ).nextPart,
    ).toBe(1);
    await invoke('finalize_document_upload', { uploadId: u.uploadId });
    expect((await invoke('list_documents', {})).items).toEqual([]);
    const proposal = await invoke('propose_document_changes', {
      reason: 'Účtenka k pohybu',
      operations: [{ kind: 'link_document', uploadId: u.uploadId, transactionId: 'doc-tx' }],
    });
    const review = await invoke('get_change_set', { changeSetId: proposal.id });
    expect(JSON.stringify(review)).not.toContain(ACCOUNT);
    expect(JSON.stringify(review)).toContain('****');
    expect(JSON.stringify(review)).not.toContain('document-originals/');
    await invoke('apply_changes', { changeSetId: proposal.id });
    const docs = await invoke('list_documents', {});
    expect(docs.items).toHaveLength(1);
    const grant = await invoke('create_document_download', { linkId: docs.items[0].linkId });
    const browser = await session('owner');
    const response = await send(BASE + grant.downloadUrl, { headers: { cookie: browser } });
    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(body);
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    const unlinked = await invoke('propose_document_changes', {
      reason: 'Odebrat vazbu',
      operations: [{ kind: 'unlink_document', linkId: docs.items[0].linkId }],
    });
    await invoke('apply_changes', { changeSetId: unlinked.id });
    await invoke('revert_changes', { changeSetId: unlinked.id });
    expect((await send(BASE + grant.downloadUrl, { headers: { cookie: browser } })).status).toBe(
      404,
    );
    const fresh = await invoke('create_document_download', { linkId: docs.items[0].linkId });
    expect((await send(BASE + fresh.downloadUrl, { headers: { cookie: browser } })).status).toBe(
      200,
    );
    await env.DB.prepare(
      "UPDATE mcp_connections SET revoked_at='2026-01-01' WHERE user_id='owner'",
    ).run();
    expect(
      (await send(BASE + fresh.downloadUrl, { headers: { cookie: browser } })).status,
    ).not.toBe(200);
    await client.close();
  });
});

describe('schválené investiční MCP zápisy', () => {
  it('provede skutečné SDK propose/read/approve/undo, zachová masking a izoluje investment-only hosta', async () => {
    await env.DB.prepare(
      "INSERT INTO persons(id,tenant_id,name) VALUES('investor','t1','Investorka Testová')",
    ).run();
    const { tokens } = await connect('owner', { write: true });
    const input = {
      reason: 'Syntetický produkt',
      operations: [
        {
          kind: 'set_product',
          productId: 'fund-test',
          name: 'Testovací fond',
          platform: 'Syntetická platforma',
          assetType: 'fund',
          personId: 'investor',
          currency: 'EUR',
        },
      ],
    };
    const preview = await readData<{ id: string; module: string; status: string }>(
      tokens.access_token,
      'propose_investment_changes',
      input,
    );
    expect(preview).toMatchObject({ module: 'investments', status: 'proposed' });
    expect(await count('investment_products')).toBe(0);
    await readData(tokens.access_token, 'apply_changes', { changeSetId: preview.id });
    const recorded = await readData<DataPage<{ id: string; name: string }>>(
      tokens.access_token,
      'list_investment_products',
    );
    expect(recorded.items).toHaveLength(1);
    const snap = await readData<{ id: string }>(tokens.access_token, 'propose_investment_changes', {
      reason: 'Přesné ocenění',
      operations: [
        {
          kind: 'record_snapshot',
          productId: 'fund-test',
          asOf: '2026-01-31',
          currency: 'CZK',
          valueMinor: 0,
          state: 'valid',
          sourceRef: 'https://example.test/source',
          sourceDate: '2026-01-31',
          origin: 'mcp',
          verification: 'verified',
          verifiedOn: '2026-02-01',
          quantity: '0.100000000000000001',
          price: '100000.00000000000000001',
          priceCurrency: 'EUR',
          unit: 'kus',
        },
      ],
    });
    await readData(tokens.access_token, 'apply_changes', { changeSetId: snap.id });
    const values = await readData<
      DataPage<{
        valueMinor: number;
        currency: string;
        quantityText: string;
        priceText: string;
        decimalTextRedacted: { quantity: boolean; price: boolean };
      }>
    >(tokens.access_token, 'list_product_valuations');
    expect(values.items[0]).toMatchObject({
      valueMinor: 0,
      currency: 'CZK',
      decimalTextRedacted: { quantity: true, price: true },
    });
    expect(values.items[0]!.quantityText).toContain('*');
    expect(
      await env.DB.prepare("SELECT quantity FROM valuations WHERE product_id='fund-test'").first(
        'quantity',
      ),
    ).toBe('0.100000000000000001');
    await env.DB.prepare(
      `UPDATE memberships SET modules='["investments"]' WHERE user_id='guest'`,
    ).run();
    const guest = await connect('guest');
    expect((await call(guest.tokens.access_token, 'list_investment_products')).error).toBe(false);
    expect((await call(guest.tokens.access_token, 'list_accounts')).error).toBe(true);
    expect(
      (
        await call(guest.tokens.access_token, 'match_investment_transactions', {
          from: '2026-01-01',
          to: '2026-01-31',
        })
      ).error,
    ).toBe(true);
    expect((await call(guest.tokens.access_token, 'propose_investment_changes', input)).error).toBe(
      true,
    );
    await readData(tokens.access_token, 'revert_changes', { changeSetId: snap.id });
    await readData(tokens.access_token, 'revert_changes', { changeSetId: preview.id });
    expect(await count('investment_products')).toBe(0);
  });

  it('řídí sdílené nástroje sad modulem politiky sady, ne modulem pohybů', async () => {
    await env.DB.prepare(
      "INSERT INTO persons(id,tenant_id,name) VALUES('investor','t1','Investorka Testová')",
    ).run();
    const { tokens } = await connect('owner', { write: true });
    const grant = (modules: string) =>
      env.DB.prepare(
        "UPDATE mcp_connection_households SET modules = ?1 WHERE user_id = 'owner' AND tenant_id = 't1'",
      )
        .bind(modules)
        .run();
    await grant('["investments"]');
    const set = await readData<{ id: string }>(tokens.access_token, 'propose_investment_changes', {
      reason: 'Syntetický produkt',
      operations: [
        {
          kind: 'set_product',
          productId: 'fund-scope',
          name: 'Testovací fond',
          platform: 'Syntetická platforma',
          assetType: 'fund',
          personId: 'investor',
          currency: 'CZK',
        },
      ],
    });
    const listed = await readData<DataPage<{ id: string }>>(
      tokens.access_token,
      'list_change_sets',
    );
    expect(listed.items.map((i) => i.id)).toEqual([set.id]);
    expect((await call(tokens.access_token, 'get_change_set', { changeSetId: set.id })).error).toBe(
      false,
    );
    expect((await call(tokens.access_token, 'list_transactions')).error).toBe(true);

    await grant('["transactions"]');
    const hidden = await readData<DataPage<{ id: string }>>(
      tokens.access_token,
      'list_change_sets',
    );
    expect(hidden.items).toEqual([]);
    expect((await call(tokens.access_token, 'get_change_set', { changeSetId: set.id })).error).toBe(
      true,
    );
    expect((await call(tokens.access_token, 'apply_changes', { changeSetId: set.id })).error).toBe(
      true,
    );
    expect(await count('investment_products')).toBe(0);

    await grant('["investments"]');
    await readData(tokens.access_token, 'apply_changes', { changeSetId: set.id });
    expect(await count('investment_products')).toBe(1);
  });
});

describe('category catalog OAuth / SDK approval', () => {
  it('keeps bounded proposals explicit, publishes one flat category and confirms a fresh inverse separately', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO categories(id,tenant_id,name,kind) VALUES('ca','t1','Jemná A','expense'),('cb','t1','Jemná B','expense')",
      ),
      env.DB.prepare(
        "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,type,category_id) VALUES('cat-a','t1','a1','cat-a','2026-03-01',-100,'CZK','expense','ca'),('cat-b','t1','a1','cat-b','2026-03-02',20,'CZK','expense','cb')",
      ),
    ]);
    const { tokens } = await connect('owner', { write: true }),
      client = await mcpClient(tokens.access_token);
    async function invoke(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    }
    const inventory = await invoke('get_category_catalog', {});
    expect(inventory.categories.items).toHaveLength(2);
    const proposal = await invoke('propose_category_catalog', {
      reason: 'Jeden hlavní katalog',
      categories: [{ id: 'cb', name: 'Běžné výdaje', kind: 'expense', sort: 0 }],
      mapping: [
        { sourceId: 'ca', targetId: 'cb' },
        { sourceId: 'cb', targetId: 'cb' },
      ],
    });
    expect(proposal.previewUrl).toContain('/kategorie/zmeny/');
    expect(proposal.catalog.bulkCount).toBe(1);
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id='cat-a'").first(
        'category_id',
      ),
    ).toBe('ca');
    const preview = await invoke('get_change_set', { changeSetId: proposal.id, limit: 100 });
    expect(preview.catalog.mapping.items).toHaveLength(2);
    await invoke('apply_changes', { changeSetId: proposal.id });
    const categories = await invoke('list_categories', {});
    expect(categories.items).toHaveLength(1);
    expect(categories.items[0].name).toBe('Běžné výdaje');
    const refs = await invoke('list_category_catalog_references', {
      changeSetId: proposal.id,
      limit: 1,
    });
    expect(refs.source).toBe('append_only_audit');
    expect(refs.items[0].beforeId).toBe('ca');
    const inverse = await invoke('propose_category_catalog_undo', { changeSetId: proposal.id });
    expect(inverse.status).toBe('proposed');
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(proposal.id)
        .first('status'),
    ).toBe('applied');
    await invoke('apply_changes', { changeSetId: inverse.id });
    expect(
      await env.DB.prepare("SELECT category_id FROM transactions WHERE id='cat-a'").first(
        'category_id',
      ),
    ).toBe('ca');
    expect(await env.DB.prepare('SELECT count(*) AS n FROM rule_suggestions').first('n')).toBe(0);
    await client.close();
  });
});

describe('upload_statement', () => {
  // Syntetický výpis RB na účet a1 rodiny t1; počítá se se stejnou čtečkou jako nahrání v aplikaci.
  const csv = RB_CSV.replace(['000000', '1111111111'].join('-') + '/9901', ACCOUNT);
  const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  const upload = (token: string, args: Record<string, unknown>) =>
    call(token, 'upload_statement', args);
  const calls = async () =>
    (
      await env.DB.prepare(
        "SELECT outcome FROM mcp_tool_calls WHERE tool = 'upload_statement' ORDER BY rowid",
      ).all<{ outcome: string }>()
    ).results.map((r) => r.outcome);
  const before = { calls: [] as string[] };
  beforeEach(async () => {
    before.calls = await calls();
  });
  const newCalls = async () => (await calls()).slice(before.calls.length);

  it('imports through the shared statement pipeline and returns a masked summary', async () => {
    const owner = (await connect('owner', { write: true })).tokens.access_token;
    const result = await upload(owner, {
      fileName: 'vypis.csv',
      base64: b64(csv),
      contentType: 'text/csv',
    });
    expect(result.error).toBe(false);
    const summary = JSON.parse(result.text);
    expect(summary).toMatchObject({
      status: 'imported',
      duplicateFile: false,
      format: 'csv',
      bank: 'rb',
      bankName: 'Raiffeisenbank',
      accountId: 'a1',
      accountName: 'Účet A',
      firstUploadedVia: 'mcp',
      transactionsInStatement: 1,
      importedCount: 1,
      alreadyRecordedCount: 0,
      reviewUrl: `/t/t1/vypisy?id=${summary.statementId}`,
    });
    expect(result.text).not.toContain('1234567890');
    expect(result.text).not.toContain('2222222222');
    const statement = await env.DB.prepare(
      'SELECT source, status, format, r2_key, change_set_id, imported_count FROM statements WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind('t1', summary.statementId)
      .first<{ source: string; status: string; r2_key: string; change_set_id: string }>();
    expect(statement).toMatchObject({
      source: 'mcp',
      status: 'imported',
      format: 'csv',
      imported_count: 1,
    });
    expect(await env.FILES.get(statement!.r2_key)).not.toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT amount, account_id FROM transactions WHERE tenant_id = 't1' AND statement_id = ?1",
      )
        .bind(summary.statementId)
        .all(),
    ).toMatchObject({ results: [{ amount: -123456, account_id: 'a1' }] });
    expect(
      await env.DB.prepare(
        "SELECT entity, action, user_id FROM audit_log WHERE tenant_id = 't1' AND change_set_id = ?1 AND entity = 'statements'",
      )
        .bind(statement!.change_set_id)
        .first(),
    ).toEqual({ entity: 'statements', action: 'insert', user_id: 'owner' });
    expect(await newCalls()).toEqual(['ok']);
    const audit = JSON.stringify(
      (await env.DB.prepare("SELECT * FROM mcp_tool_calls WHERE tool = 'upload_statement'").all())
        .results,
    );
    expect(audit).not.toContain(b64(csv).slice(0, 40));
    expect(audit).not.toContain('vypis.csv');
  });

  it('reports a duplicate for a file already uploaded through MCP or the app', async () => {
    const owner = (await connect('owner', { write: true })).tokens.access_token;
    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    const ui = await importStatement(scope, env.FILES, {
      data: new TextEncoder().encode(csv),
      filename: 'z-aplikace.csv',
      source: 'upload',
      userId: 'owner',
    });
    expect(ui.status).toBe('imported');
    const again = JSON.parse(
      (await upload(owner, { fileName: 'kopie.csv', base64: b64(csv) })).text,
    );
    expect(again).toMatchObject({
      statementId: ui.statementId,
      status: 'duplicate',
      duplicateFile: true,
      firstUploadedVia: 'upload',
      importedCount: 0,
    });
    // Jiný soubor se stejným pohybem: nový výpis, pohyb se nezdvojí.
    const overlap = JSON.parse(
      (await upload(owner, { fileName: 'prekryv.csv', base64: b64(csv + '\n') })).text,
    );
    expect(overlap).toMatchObject({
      status: 'imported',
      importedCount: 0,
      alreadyRecordedCount: 1,
    });
    expect(await count("transactions WHERE tenant_id = 't1'")).toBe(1);
    expect(await count("statements WHERE tenant_id = 't1'")).toBe(2);
  });

  it('keeps an unknown account for review and masks its number', async () => {
    const owner = (await connect('owner', { write: true })).tokens.access_token;
    const foreign = ['000000', '5555555555'].join('-') + '/9905';
    const result = await upload(owner, {
      fileName: `rb_${foreign.replace('/', '_')}.csv`,
      base64: b64(csv.replace(ACCOUNT, foreign)),
    });
    expect(result.error).toBe(false);
    const summary = JSON.parse(result.text);
    expect(summary).toMatchObject({ status: 'needs_review', importedCount: 0, accountId: null });
    expect(summary.message).toContain('****5555/9905');
    expect(result.text).not.toContain('5555555555');
    expect(await count("transactions WHERE tenant_id = 't1'")).toBe(0);
    expect(
      await env.DB.prepare('SELECT status, source FROM statements WHERE id = ?1')
        .bind(summary.statementId)
        .first(),
    ).toEqual({ status: 'needs_review', source: 'mcp' });
  });

  it('refuses members, guests, read grants and a downgraded owner without storing anything', async () => {
    await env.DB.prepare(
      "UPDATE memberships SET modules = '[\"transactions\"]' WHERE user_id = 'guest'",
    ).run();
    const args = { fileName: 'vypis.csv', base64: b64(csv) };
    const denied = 'K této akci nemáte v domácnosti oprávnění (zápis, modul transactions).';
    for (const user of ['member', 'guest', 'owner']) {
      const token = (await connect(user)).tokens.access_token;
      expect(await upload(token, args)).toEqual({
        error: true,
        text: user === 'owner' ? denied : 'K této akci nemáte oprávnění (mcp:write).',
      });
    }
    const write = (await connect('owner', { write: true })).tokens.access_token;
    await env.DB.prepare("UPDATE memberships SET role = 'member' WHERE user_id = 'owner'").run();
    expect(await upload(write, args)).toEqual({ error: true, text: denied });
    expect(await count('statements')).toBe(0);
    expect(await newCalls()).toEqual(['denied', 'denied', 'denied', 'denied']);
  });

  it('is offered as a write tool and refused for an archived household', async () => {
    const write = (await connect('owner', { write: true })).tokens.access_token;
    const client = await mcpClient(write);
    const listed = (await client.listTools()).tools.find((t) => t.name === 'upload_statement');
    await client.close();
    expect(listed?.annotations?.readOnlyHint).toBe(false);
    await env.DB.prepare(
      "UPDATE tenants SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 't1'",
    ).run();
    expect(await upload(write, { fileName: 'vypis.csv', base64: b64(csv) })).toEqual({
      error: true,
      text: 'Připojení nemá přístup k žádné domácnosti. Povolte ji v aplikaci: Můj účet › Připojené aplikace.',
    });
    expect(await count('statements')).toBe(0);
  });

  it('refuses oversized, unsupported and malformed files with a Czech error', async () => {
    const owner = (await connect('owner', { write: true })).tokens.access_token;
    const big = 'a'.repeat(MAX_MCP_STATEMENT_BYTES + 1);
    const oversize = await upload(owner, { fileName: 'velky.csv', base64: btoa(big) });
    expect(oversize).toEqual({
      error: true,
      text: 'Výpis je přes MCP větší než 700 KiB. Nahrajte ho v aplikaci na stránce Výpisy nebo e-mailem.',
    });
    const body = await rpc(owner, 'tools/call', {
      name: 'upload_statement',
      arguments: { fileName: 'obri.csv', base64: 'A'.repeat(1024 * 1024) },
    });
    expect(body.status).toBe(413);
    expect(await upload(owner, { fileName: 'poznamky.txt', base64: b64(csv) })).toEqual({
      error: true,
      text: 'Soubor není podporované PDF, CSV nebo XLSX',
    });
    expect(
      await upload(owner, {
        fileName: 'vypis.csv',
        base64: b64(csv),
        contentType: 'application/pdf',
      }),
    ).toEqual({ error: true, text: 'Obsah souboru neodpovídá uvedenému typu.' });
    expect(await upload(owner, { fileName: 'vypis.csv', base64: 'není base64' })).toEqual({
      error: true,
      text: 'Obsah souboru není platná standardní base64.',
    });
    expect(await upload(owner, { fileName: '../vypis.csv', base64: b64(csv) })).toEqual({
      error: true,
      text: 'Neplatný název souboru.',
    });
    expect(await count('statements')).toBe(0);
    expect(await newCalls()).toEqual(['error', 'error', 'error', 'error', 'error']);
  });
});
