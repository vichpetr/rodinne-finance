import { env } from 'cloudflare:workers';
import { afterEach, expect, it, vi } from 'vitest';
import { BOOKMARK_COOKIE, withReadReplicas } from '../src/read-replica';
import type { Bindings } from '../src/types';

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const isProtocol = (path: string) => path.startsWith('/mcp');

async function run(method: string, path: string, cookie?: string) {
  const constraints: unknown[] = [];
  const original = env.DB.withSession.bind(env.DB);
  vi.spyOn(env.DB, 'withSession').mockImplementation((c) => {
    constraints.push(c);
    return original(c);
  });
  const handler = withReadReplicas(async (_request, scoped: Bindings) => {
    const value = await scoped.DB.prepare('SELECT 1 AS one').first<number>('one');
    return new Response(String(value));
  }, isProtocol);
  const request = new Request(`https://app.test${path}`, {
    method,
    headers: cookie ? { cookie } : {},
  });
  const response = await handler(request, env as Bindings, ctx);
  return { response, constraints };
}

afterEach(() => vi.restoreAllMocks());

it('reads pages from any replica and remembers the bookmark', async () => {
  const { response, constraints } = await run('GET', '/t/t1/pohyby');
  expect(await response.text()).toBe('1');
  expect(constraints).toEqual(['first-unconstrained']);
  const cookie = response.headers.get('set-cookie');
  if (cookie)
    expect(cookie).toMatch(
      /^d1b=[0-9a-f-]+; Path=\/; Max-Age=300; HttpOnly; Secure; SameSite=Lax$/i,
    );
});

it('continues a page read from a valid bookmark and ignores a malformed one', async () => {
  const valid = await run(
    'GET',
    '/t/t1/pohyby',
    `x=1; ${BOOKMARK_COOKIE}=0000000a-00000003-00004f9e`,
  );
  expect(valid.constraints).toEqual(['0000000a-00000003-00004f9e']);
  vi.restoreAllMocks();
  const forged = await run('GET', '/t/t1/pohyby', `${BOOKMARK_COOKIE}=x';drop`);
  expect(forged.constraints).toEqual(['first-unconstrained']);
});

it('starts writes and MCP on the primary', async () => {
  const post = await run(
    'POST',
    '/t/t1/ke-schvaleni/sady',
    `${BOOKMARK_COOKIE}=0000000a-00000003-00004f9e`,
  );
  expect(post.constraints).toEqual(['first-primary']);
  vi.restoreAllMocks();
  const mcp = await run('GET', '/mcp');
  expect(mcp.constraints).toEqual(['first-primary']);
  expect(mcp.response.headers.get('set-cookie')).toBeNull();
});
