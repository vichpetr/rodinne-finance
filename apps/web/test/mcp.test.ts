import { env, exports } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { sha256Hex, base64url, sha256, randomToken } from '../src/crypto';
import worker from '../src/index';
import type { IdentityProvider } from '../src/google';
import { HOURLY_REQUEST_LIMIT } from '../src/mcp/attempts';
import { mcpConfig } from '../src/mcp/config';
import { createGateway } from '../src/mcp/gateway';
import { maskAccounts } from '../src/mcp/mask';
import { ToolError, type AnyFamilyTool } from '../src/mcp/tools';
import type { Bindings } from '../src/types';

const BASE = 'https://app.test';
const RESOURCE = `${BASE}/mcp`;
const REDIRECT = 'https://client.test/callback';
// Skládané za běhu, aby je kontrola citlivých dat nepovažovala za skutečné.
const ACCOUNT = ['000000', '1234567890'].join('-') + '/0000';
const IBAN = 'CZ00' + ' 0000'.repeat(4) + ' 9876';

let writes = 0;
const empty = fromJsonSchema<Record<string, never>>({ type: 'object' });
const tools: AnyFamilyTool[] = [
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

function decide(cookie: string, fields: Record<string, string>, origin = BASE, target?: Bindings) {
  return send(
    `${BASE}/authorize`,
    {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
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
      'DELETE FROM accounts',
      'DELETE FROM mcp_consent_claims',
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
    expect(tokens.scope).toBe('mcp:read');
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
  it('initializes and lists no domain tools from the deployed worker', async () => {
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
    expect(await res.text()).toContain('"tools":[]');
    expect(worker.email).toBeTypeOf('function');
    expect(worker.scheduled).toBeTypeOf('function');
  });

  it('serves current and 2025 era clients', async () => {
    const { tokens } = await connect();
    for (const mode of ['auto', 'legacy'] as const) {
      const client = await mcpClient(tokens.access_token, mode);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([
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
  ])('cuts off access and refresh after %s', async (_name, sql) => {
    const { tokens, clientId } = await connect('member');
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(200);
    await env.DB.prepare(sql).run();
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(401);
    const refresh = await tokenRequest({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(refresh.status).toBe(400);
  });

  it('keeps two clients and two families separate', async () => {
    await env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t2', 'owner', 'owner')",
    ).run();
    const clientId = await registerClient();
    const a = await connect('owner', { clientId });
    const b = await connect('owner', { clientId, tenant: 't2' });
    const [first, second] = await Promise.all([
      call(a.tokens.access_token, 'test_read'),
      call(b.tokens.access_token, 'test_read'),
    ]);
    expect(first.text).toContain('Účet A');
    expect(first.text).not.toContain('Cizí účet');
    expect(second.text).toContain('Cizí účet');
    expect(second.text).not.toContain('Účet A');

    // Nové povolení téhož klienta pro tutéž rodinu nahrazuje staré.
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
    expect((await rpc(token, 'tools/list')).status).toBe(401);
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
  it('lets only the owner of a connection revoke it, with CSRF protection', async () => {
    const { tokens, clientId } = await connect();
    const row = await env.DB.prepare('SELECT id FROM mcp_connections').first<{ id: string }>();
    const url = `${BASE}/t/t1/pripojeni`;
    const revoke = (cookie: string, origin = BASE) =>
      send(`${url}/${row!.id}/zrusit`, {
        method: 'POST',
        headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
      });
    const owner = await session('owner');
    expect(await (await send(url, { headers: { cookie: owner } })).text()).toContain(
      'Testovací klient',
    );
    expect((await revoke(await session('member'))).status).toBe(404);
    expect((await revoke(owner, 'https://evil.example')).status).toBe(403);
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
      "SELECT action FROM audit_log WHERE entity = 'mcp_connections' ORDER BY id",
    ).all();
    expect(audit.results).toEqual([{ action: 'insert' }, { action: 'update' }]);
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
