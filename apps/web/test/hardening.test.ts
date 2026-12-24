import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

const BASE = 'https://app.test';

describe('hardening', () => {
  it('sends HSTS and no-store', async () => {
    const res = await exports.default.fetch(`${BASE}/auth/signed-out`);
    expect(res.headers.get('strict-transport-security')).toBe(
      'max-age=63072000; includeSubDomains',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
  });

  it.each(['/', '/auth/signed-out', '/healthz', '/neexistuje', '/mcp'])(
    'keeps %s out of search engines',
    async (path) => {
      const res = await exports.default.fetch(`${BASE}${path}`, { redirect: 'manual' });
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    },
  );

  it('rejects cross-site form posts', async () => {
    const res = await exports.default.fetch(`${BASE}/auth/logout`, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      redirect: 'manual',
    });
    expect(res.status).toBe(403);
  });

  it('allows same-origin form posts', async () => {
    const res = await exports.default.fetch(`${BASE}/auth/logout`, {
      method: 'POST',
      headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
    });
    expect(res.status).toBe(303);
  });

  it('answers 429 when the rate limit is exhausted', async () => {
    const blocked = { limit: async () => ({ success: false }) };
    const res = await createApp().request(
      `${BASE}/auth/login`,
      {},
      { ...env, AUTH_LIMITER: blocked },
    );
    expect(res.status).toBe(429);
  });
});
