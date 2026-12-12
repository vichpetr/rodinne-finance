import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { LoginError, type IdentityProvider } from '../src/google';

const BASE = 'https://app.test';

type Fake = { email: string; nonce?: string; fail?: boolean };

function fakeProvider(fake: Fake): IdentityProvider {
  return {
    authorizeUrl: (p) => `https://idp.test/auth?state=${p.state}&nonce=${p.nonce}`,
    async exchangeCode() {
      if (fake.fail) throw new LoginError('bad code');
      return { email: fake.email, name: 'Testovací Uživatel', nonce: fake.nonce ?? null };
    },
  };
}

function cookieValue(res: Response, name: string): string | undefined {
  const all = res.headers.getSetCookie();
  const hit = all.find((c) => c.startsWith(`__Host-${name}=`));
  return hit?.split(';')[0]?.split('=').slice(1).join('=');
}

async function startLogin(app: ReturnType<typeof createApp>) {
  const res = await app.request(`${BASE}/auth/login`, {}, env);
  const location = new URL(res.headers.get('location')!);
  return {
    res,
    state: location.searchParams.get('state')!,
    nonce: location.searchParams.get('nonce')!,
    loginCookie: cookieValue(res, 'login')!,
  };
}

async function callback(app: ReturnType<typeof createApp>, state: string, loginCookie: string) {
  return app.request(
    `${BASE}/auth/callback?code=abc&state=${state}`,
    { headers: { cookie: `__Host-login=${loginCookie}` } },
    env,
  );
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM users'),
    env.DB.prepare("INSERT INTO users (id, email) VALUES ('u1', 'alice@example.com')"),
    env.DB.prepare("INSERT INTO users (id, email, disabled) VALUES ('u2', 'bob@example.com', 1)"),
  ]);
});

describe('auth', () => {
  it('redirects anonymous visitors to login', async () => {
    const res = await exports.default.fetch(`${BASE}/`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login');
  });

  it('starts Google login with PKCE, state and nonce', async () => {
    const res = await exports.default.fetch(`${BASE}/auth/login`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get('location')!);
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('client_id')).toBe('test-client');
    expect(url.searchParams.get('redirect_uri')).toBe(`${BASE}/auth/callback`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(url.searchParams.get('nonce')).toBeTruthy();
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('__Host-login='))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
  });

  it('rejects a callback with a wrong state', async () => {
    const app = createApp(fakeProvider({ email: 'alice@example.com' }));
    const { loginCookie } = await startLogin(app);
    const res = await callback(app, 'wrong', loginCookie);
    expect(res.status).toBe(400);
  });

  it('rejects a callback with a wrong nonce', async () => {
    const app = createApp(fakeProvider({ email: 'alice@example.com', nonce: 'other' }));
    const { state, loginCookie } = await startLogin(app);
    expect((await callback(app, state, loginCookie)).status).toBe(400);
  });

  it('rejects a failed code exchange', async () => {
    const app = createApp(fakeProvider({ email: 'alice@example.com', fail: true }));
    const { state, loginCookie } = await startLogin(app);
    expect((await callback(app, state, loginCookie)).status).toBe(400);
  });

  it('denies accounts outside the allowlist and disabled accounts', async () => {
    for (const email of ['eve@example.com', 'bob@example.com']) {
      const fake: Fake = { email };
      const app = createApp(fakeProvider(fake));
      const { state, nonce, loginCookie } = await startLogin(app);
      fake.nonce = nonce;
      const res = await callback(app, state, loginCookie);
      expect(res.status).toBe(403);
      expect(cookieValue(res, 'session')).toBeUndefined();
    }
  });

  it('signs in an allowed user, serves pages and signs out', async () => {
    const fake: Fake = { email: 'Alice@Example.com' };
    const app = createApp(fakeProvider(fake));
    const { state, nonce, loginCookie } = await startLogin(app);
    fake.nonce = nonce;

    const res = await callback(app, state, loginCookie);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    const token = cookieValue(res, 'session')!;
    expect(token).toBeTruthy();

    const stored = await env.DB.prepare('SELECT id, user_id FROM sessions').all();
    expect(stored.results).toEqual([{ id: await sha256Hex(token), user_id: 'u1' }]);

    const home = await app.request(
      `${BASE}/`,
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(home.status).toBe(200);
    expect(await home.text()).toContain('alice@example.com');

    const out = await app.request(
      `${BASE}/auth/logout`,
      { method: 'POST', headers: { cookie: `__Host-session=${token}`, origin: BASE } },
      env,
    );
    expect(out.status).toBe(303);
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>();
    expect(left?.n).toBe(0);

    const after = await app.request(
      `${BASE}/`,
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(after.status).toBe(302);
  });

  it('ignores expired sessions', async () => {
    const token = 'expired-token';
    await env.DB.prepare(
      "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'u1', '2000-01-01T00:00:00.000Z')",
    )
      .bind(await sha256Hex(token))
      .run();
    const res = await exports.default.fetch(`${BASE}/`, {
      headers: { cookie: `__Host-session=${token}` },
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
  });

  it('answers 401 for anonymous non-GET requests', async () => {
    const res = await exports.default.fetch(`${BASE}/`, {
      method: 'POST',
      headers: { origin: BASE },
    });
    expect(res.status).toBe(401);
  });
});
