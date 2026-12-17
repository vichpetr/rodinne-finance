import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { APP_ERROR_HEADER, errorToasts } from '../src/error-toast';
import type { AppEnv } from '../src/types';
import { formError, toastFrom } from './helpers/flash';

const BASE = 'https://app.test';

function mini() {
  const app = new Hono<AppEnv>();
  app.use('*', errorToasts);
  app.post('/t/t1/konflikt', (c) => c.text('Sada se mezitím změnila.', 409));
  app.post('/t/t1/zakazano', (c) => c.text('Přístup odepřen', 403));
  app.post('/t/t1/padne', () => {
    throw new Error('boom');
  });
  app.post('/t/t1/ok', (c) => c.redirect('/t/t1/hotovo', 303));
  app.post('/jinde', (c) => c.text('Chyba mimo rodinu', 400));
  app.onError((_e, c) => c.html('<h1>Něco se pokazilo</h1>', 500, { [APP_ERROR_HEADER]: '1' }));
  return app;
}

const post = (path: string, headers: Record<string, string> = {}) =>
  mini().request(`${BASE}${path}`, { method: 'POST', headers });

describe('chyby formulářových akcí jako hláška', () => {
  it('textová chyba se vrátí na stránku, odkud formulář přišel, s chybovou hláškou', async () => {
    const res = await post('/t/t1/konflikt', { referer: `${BASE}/t/t1/ke-schvaleni?typ=claude` });
    expect(res.headers.get('location')).toBe('/t/t1/ke-schvaleni?typ=claude');
    expect(formError(res)).toBe('Sada se mezitím změnila.');
    expect(res.headers.get('content-length')).toBeNull();
  });

  it('formulář odeslaný na adresu své stránky se vrátí na ni', async () => {
    const res = await post('/t/t1/konflikt', { referer: `${BASE}/t/t1/konflikt?x=1` });
    expect(res.headers.get('location')).toBe('/t/t1/konflikt?x=1');
  });

  it('cizí nebo chybějící Referer vede na úvod rodiny', async () => {
    expect(
      (await post('/t/t1/konflikt', { referer: 'https://jinde.test/t/t1/x' })).headers.get(
        'location',
      ),
    ).toBe('/t/t1/');
    expect((await post('/t/t1/konflikt')).headers.get('location')).toBe('/t/t1/');
  });

  it('chyba aplikace při odeslání je hláška, ne prázdná stránka; značka se neposílá ven', async () => {
    const res = await post('/t/t1/padne', { referer: `${BASE}/t/t1/pohyby` });
    expect(res.headers.get('location')).toBe('/t/t1/pohyby');
    expect(toastFrom(res)?.text).toContain('Zkontrolujte, zda se změna uložila');
    expect(res.headers.has(APP_ERROR_HEADER)).toBe(false);
  });

  it('odepřený přístup, JSON, úspěch a cesty mimo rodinu nemění', async () => {
    expect((await post('/t/t1/zakazano')).status).toBe(403);
    const json = await post('/t/t1/konflikt', { accept: 'application/json' });
    expect(json.status).toBe(409);
    expect((await post('/t/t1/ok')).headers.get('location')).toBe('/t/t1/hotovo');
    expect((await post('/jinde')).status).toBe(400);
  });
});
