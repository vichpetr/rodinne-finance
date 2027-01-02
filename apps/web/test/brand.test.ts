import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

const BASE = 'https://app.test';
const app = createApp();

describe('značka aplikace', () => {
  it('stránka má název Křeček s podtitulem a odkazy na ikony', async () => {
    const html = await (await app.request(`${BASE}/auth/signed-out`, {}, env)).text();
    expect(html).toMatch(/<title>[^<]+ – Křeček<\/title>/);
    expect(html).toContain('aria-label="Křeček – Rodinné finance"');
    expect(html).toContain('<span class="brand-sub">Rodinné finance</span>');
    for (const href of ['/favicon.svg', '/favicon.ico', '/apple-touch-icon.png'])
      expect(html).toContain(`href="${href}"`);
  });

  it.each([
    ['/favicon.svg', 'image/svg+xml', [0x3c, 0x73, 0x76, 0x67]],
    ['/favicon.ico', 'image/x-icon', [0, 0, 1, 0]],
    ['/apple-touch-icon.png', 'image/png', [0x89, 0x50, 0x4e, 0x47]],
  ])('%s je dostupná bez přihlášení', async (path, type, magic) => {
    const res = await app.request(BASE + path, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain(type);
    expect([...new Uint8Array(await res.arrayBuffer()).slice(0, 4)]).toEqual(magic);
  });
});
