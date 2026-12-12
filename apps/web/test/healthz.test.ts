import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('worker', () => {
  it('reports health including database', async () => {
    const res = await exports.default.fetch('https://app.test/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', env: 'production', db: true });
  });

  it('sends security headers', async () => {
    const res = await exports.default.fetch('https://app.test/healthz');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });
});
