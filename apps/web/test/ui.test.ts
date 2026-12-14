import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { parseFlash, renderToast } from '../src/flash';
import { flashCookie, flashOf } from './helpers/flash';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'statements',
    'accounts',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member'), ('t2', 'owner', 'owner')",
    ),
    env.DB.prepare("INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jan')"),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('a1', 't1', 'Běžný', '000000-1111111111', '9901')",
    ),
  ]);
});

async function session(userId = 'owner') {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

async function get(path: string, extraCookie = '', user = 'owner') {
  const cookie = [await session(user), extraCookie].filter(Boolean).join('; ');
  return app.request(`${BASE}${path}`, { headers: { cookie } }, env);
}

async function post(
  path: string,
  form: Record<string, string>,
  opts: { json?: boolean; origin?: string; user?: string } = {},
) {
  return app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: {
        cookie: await session(opts.user),
        origin: opts.origin ?? BASE,
        ...(opts.json ? { accept: 'application/json' } : {}),
      },
      body: new URLSearchParams(form),
    },
    env,
  );
}

const flashValue = (payload: object) =>
  `__Host-rf_flash=${encodeURIComponent(JSON.stringify(payload))}`;

describe('hlášky (toasty)', () => {
  it('zobrazí hlášku z flash cookie jednou, se správným typem, a cookie smaže', async () => {
    const saved = await post('/t/t1/domacnost/osoby/p1', { name: 'Jan Nový', active: 'on' });
    expect(saved.status).toBe(303);
    expect(saved.headers.get('location')).toBe('/t/t1/domacnost');
    expect(flashOf(saved)).toEqual({ t: 't1', k: 'saved' });
    const cookieHeader = saved.headers.getSetCookie().find((c) => c.startsWith('__Host-rf_flash'));
    expect(cookieHeader).toMatch(/HttpOnly/);
    expect(cookieHeader).toMatch(/Secure/);
    expect(cookieHeader).toMatch(/Path=\//);

    const shown = await get('/t/t1/domacnost', flashCookie(saved));
    const html = await shown.text();
    expect(html).toContain('<div class="toast toast-success" role="status" data-timeout="5000">');
    expect(html).toContain('Uloženo.');
    // Bez JavaScriptu je oblast hlášek nahoře nad obsahem (pruh), ne až za ním.
    expect(html.indexOf('data-toasts')).toBeLessThan(html.indexOf('<main'));
    expect(shown.headers.getSetCookie().join()).toMatch(/__Host-rf_flash=;.*Max-Age=0/i);

    const again = await (await get('/t/t1/domacnost')).text();
    expect(again).not.toContain('class="toast ');
  });

  it('chybu nechá do zavření, varování 8 s, úspěch a info 5 s', () => {
    expect(renderToast({ kind: 'error', text: 'x' })).toContain('role="alert">');
    expect(renderToast({ kind: 'error', text: 'x' })).not.toContain('data-timeout');
    expect(renderToast({ kind: 'warning', text: 'x' })).toContain('data-timeout="8000"');
    expect(renderToast({ kind: 'info', text: 'x' })).toContain('data-timeout="5000"');
    expect(renderToast({ kind: 'success', text: '<b>' })).toContain('&#60;b&#62;');
  });

  it('text hlášky nejde podvrhnout adresou ani vlastní cookie', async () => {
    const forged = '<img src=x onerror=alert(1)>Podvrh';
    const html = await (
      await get(`/t/t1/domacnost?chyba=${encodeURIComponent(forged)}&ulozeno&hotovo=x&zprava=saved`)
    ).text();
    expect(html).not.toContain('Podvrh');
    expect(html).not.toContain('class="toast ');

    for (const bad of [
      { t: 't1', k: 'neznamy' },
      { t: 't1', k: 'upload_summary', n: { souboru: 'Podvrh' } },
      { t: 't1', k: 'upload_summary', names: ['x'.repeat(61)] },
      { t: 't1', k: 'catalog_done', id: '"><script>' },
    ]) {
      const page = await (await get('/t/t1/domacnost', flashValue(bad))).text();
      expect(page, JSON.stringify(bad)).not.toContain('class="toast ');
    }
    expect(parseFlash('{"t":"t1","k":"saved","text":"x"}')).toEqual({ t: 't1', k: 'saved' });
    const extra = await (
      await get('/t/t1/domacnost', flashValue({ t: 't1', k: 'saved', text: 'Podvrh' }))
    ).text();
    expect(extra).toContain('Uloženo.');
    expect(extra).not.toContain('Podvrh');

    const escaped = await (
      await get('/t/t1/zaloha', flashValue({ t: 't1', k: 'drive_backup_failed', s: forged }))
    ).text();
    expect(escaped).toContain('class="toast toast-error" role="alert"');
    expect(escaped).toContain('&#60;img src=x onerror=alert(1)&#62;Podvrh');
    expect(escaped).not.toContain('<img src=x');
  });

  it('hláška jiné domácnosti se nezobrazí a zůstane do vypršení', async () => {
    const other = flashValue({ t: 't2', k: 'saved' });
    const res = await get('/t/t1/domacnost', other);
    expect(await res.text()).not.toContain('class="toast ');
    expect(res.headers.getSetCookie().join()).not.toContain('rf_flash');
    expect(await (await get('/t/t2/domacnost', other)).text()).toContain('Uloženo.');
  });

  it('dávky nahrávání ze skriptu sečte do jedné hlášky', async () => {
    const upload = async (name: string, batch: 'first' | 'next', extra = '') => {
      const form = new FormData();
      form.append('file', new File(['ne'], name, { type: 'text/plain' }));
      return app.request(
        `${BASE}/t/t1/vypisy`,
        {
          method: 'POST',
          body: form,
          headers: {
            cookie: [await session(), extra].filter(Boolean).join('; '),
            origin: BASE,
            accept: 'application/json',
            'x-upload-batch': batch,
          },
        },
        env,
      );
    };
    const first = await upload(
      'a.txt',
      'first',
      flashValue({ t: 't1', k: 'upload_summary', n: { souboru: 9 } }),
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    expect(flashOf(first)).toMatchObject({ n: { souboru: 1 }, names: ['a.txt'] });
    const second = await upload('b.txt', 'next', flashCookie(first));
    expect(flashOf(second)).toMatchObject({ n: { souboru: 2 }, names: ['a.txt', 'b.txt'] });
  });
});

describe('tlačítka a potvrzení', () => {
  it('nevratné akce mají plnou červenou volbu až v potvrzovacím panelu', async () => {
    const html = await (await get('/t/t1/domacnost')).text();
    expect(html).toContain('<details class="confirm"><summary class="button reject">');
    expect(html).toMatch(
      /<form method="post" action="\/t\/t1\/domacnost\/uzivatele\/member\/odebrat"><input type="hidden" name="potvrzeno" value="1"><button type="submit" class="danger">/,
    );
    const css = await (await app.request(`${BASE}/assets/app.css`, {}, env)).text();
    expect(css).toContain('button.danger');
    expect(css).toContain('button.reject');
  });

  it('ikonová tlačítka mají popisek pro čtečky i tooltip', async () => {
    await env.DB.prepare(
      "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('c1', 't1', 'Potraviny', 'expense')",
    ).run();
    const html = await (await get('/t/t1/kategorie')).text();
    expect(html).toContain('aria-label="Smazat Potraviny" data-tip="Smazat Potraviny"');
    expect(html).not.toContain('style="');
  });

  it('nápověda za ikonou i je přístupná i bez skriptu', async () => {
    const html = await (await get('/t/t1/zaloha')).text();
    expect(html).toMatch(
      /<button type="button" class="tip-btn" aria-label="Jak záloha funguje" aria-describedby="tip-zaloha"[^>]*>/,
    );
    expect(html).toContain('<span class="tip-body" role="tooltip" id="tip-zaloha">');
    const css = await (await app.request(`${BASE}/assets/app.css`, {}, env)).text();
    expect(css).toContain('.tip-btn:focus-visible + .tip-body');
    const js = await app.request(`${BASE}/assets/ui.js`, {}, env);
    expect(js.headers.get('content-type')).toContain('javascript');
    expect(await js.text()).toContain('data-tip-toggle');
  });
});

describe('automatické ukládání formulářů', () => {
  it('existující POST vrátí JSON pro fetch a zapíše přes audit', async () => {
    const html = await (await get('/t/t1/domacnost')).text();
    expect(html).toContain('action="/t/t1/domacnost/osoby/p1" data-autosave-form');
    expect(html).toContain('data-save-status');

    const ok = await post('/t/t1/domacnost/osoby/p1', { name: 'Jan Upravený' }, { json: true });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, kind: 'success', message: 'Uloženo.' });
    expect(ok.headers.getSetCookie().join()).not.toContain('rf_flash');
    expect(
      await env.DB.prepare("SELECT entity, action FROM audit_log WHERE entity = 'persons'").all(),
    ).toMatchObject({ results: [{ entity: 'persons', action: 'update' }] });

    const bad = await post('/t/t1/domacnost/osoby/p1', { name: '' }, { json: true });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      ok: false,
      error: 'Jméno je povinné (nejvýš 100 znaků).',
    });
  });

  it('fetch z cizího původu odmítne před zápisem, člen nic nezmění', async () => {
    const foreign = await post(
      '/t/t1/domacnost/osoby/p1',
      { name: 'Cizí' },
      { json: true, origin: 'https://evil.example' },
    );
    expect(foreign.status).toBe(403);
    const member = await post(
      '/t/t1/domacnost/osoby/p1',
      { name: 'Člen' },
      { json: true, user: 'member' },
    );
    expect(member.status).toBe(403);
    expect(await env.DB.prepare("SELECT name FROM persons WHERE id = 'p1'").first('name')).toBe(
      'Jan',
    );
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_log').first('n')).toBe(0);
  });

  it('účet uloží automaticky jen bezpečná pole, číslo účtu tlačítkem', async () => {
    const html = await (await get('/t/t1/ucty/a1')).text();
    expect(html).toContain('data-autosave-form');
    expect(html).toMatch(/name="number"[^>]*data-autosave-manual/);
    expect(html).toMatch(/name="tracked"(?![^>]*data-autosave-manual)/);

    const ok = await post(
      '/t/t1/ucty/a1',
      {
        name: 'Běžný',
        number: '000000-1111111111',
        bank_code: '9901',
        kind: 'current',
        currency: 'CZK',
      },
      { json: true },
    );
    expect(await ok.json()).toMatchObject({ ok: true });
    expect(
      await env.DB.prepare("SELECT tracked FROM accounts WHERE id = 'a1'").first('tracked'),
    ).toBe(0);

    const bad = await post(
      '/t/t1/ucty/a1',
      { name: '', kind: 'current', currency: 'CZK' },
      { json: true },
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ ok: false });
  });
});
