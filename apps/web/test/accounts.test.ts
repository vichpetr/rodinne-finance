import { formError } from './helpers/flash';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { czechIban } from '../src/account-identity';
import { revertChangeSet } from '../src/changes';
import { listMemberships, TenantScope } from '../src/tenancy';
import { pragueDate } from '../src/recurrence/run';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'statements',
    'transactions',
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
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member')",
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jan'), ('p2', 't2', 'Cizí')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('a1', 't1', 'Běžný', '000000-1111111111', '9901')",
    ),
  ]);
});

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

async function post(path: string, form: Record<string, string>, user = 'owner') {
  return app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );
}

const valid = {
  name: 'Spořicí',
  number: '000000-2222222222',
  bank_code: '9902',
  iban: '',
  kind: 'savings',
  currency: 'czk',
  owner_person_id: 'p1',
  tracked: 'on',
  opened_at: '2020-01-31',
  closed_at: '',
};

describe('správa účtů', () => {
  it('ukáže seznam členovi, upravovat smí jen vlastník', async () => {
    const list = await app.request(
      `${BASE}/t/t1/ucty`,
      { headers: { cookie: await cookie('member') } },
      env,
    );
    expect(list.status).toBe(200);
    const html = await list.text();
    expect(html).toContain('Běžný');
    expect(html).not.toContain('Přidat účet');
    expect((await post('/t/t1/ucty/novy', valid, 'member')).status).toBe(403);
    expect((await post('/t/t1/ucty/a1', valid, 'member')).status).toBe(403);
  });

  it('přidá účet přes sadu změn s auditem', async () => {
    const res = await post('/t/t1/ucty/novy', valid);
    expect(res.status).toBe(303);
    const row = await env.DB.prepare("SELECT * FROM accounts WHERE name = 'Spořicí'").first();
    expect(row).toMatchObject({
      tenant_id: 't1',
      number: '000000-2222222222',
      bank_code: '9902',
      kind: 'savings',
      currency: 'CZK',
      owner_person_id: 'p1',
      tracked: 1,
      opened_at: '2020-01-31',
      closed_at: null,
    });
    const audit = await env.DB.prepare(
      "SELECT a.action, c.source FROM audit_log a JOIN change_sets c ON c.id = a.change_set_id WHERE a.entity = 'accounts'",
    ).all();
    expect(audit.results).toEqual([{ action: 'insert', source: 'ui' }]);
  });

  it('odmítne neplatné hodnoty, duplicitní číslo a osobu z jiné rodiny', async () => {
    const bad = await post('/t/t1/ucty/novy', {
      ...valid,
      name: '',
      kind: 'x',
      opened_at: '31.1.2020',
    });
    expect(bad.status).toBe(400);
    const text = await bad.text();
    expect(text).toContain('Chybí název účtu');
    expect(text).toContain('Neznámý druh účtu');
    expect(text).toContain('Datum založení není platné');
    const dup = await post('/t/t1/ucty/novy', {
      ...valid,
      number: '000000-1111111111',
      bank_code: '9901',
    });
    expect(dup.status).toBe(400);
    expect(await dup.text()).toContain('už je evidovaný');
    const foreign = await post('/t/t1/ucty/novy', { ...valid, owner_person_id: 'p2' });
    expect(foreign.status).toBe(400);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM accounts').first()).toEqual({ n: 1 });
  });

  it('uloží jen změněné hodnoty a zaznamená je v auditu', async () => {
    const res = await post('/t/t1/ucty/a1', {
      ...valid,
      name: 'Běžný Jan',
      number: '000000-1111111111',
      bank_code: '9901',
      kind: 'current',
      closed_at: '2026-06-30',
      tracked: '',
    });
    expect(res.status).toBe(303);
    const audit = await env.DB.prepare(
      "SELECT before, after FROM audit_log WHERE entity = 'accounts'",
    ).first<{
      before: string;
      after: string;
    }>();
    const after = JSON.parse(audit!.after);
    expect(Object.keys(after).sort()).toEqual(
      ['closed_at', 'name', 'opened_at', 'owner_person_id', 'tracked'].sort(),
    );
    expect(after).toMatchObject({ name: 'Běžný Jan', tracked: 0, closed_at: '2026-06-30' });
    expect(JSON.parse(audit!.before)).toMatchObject({ name: 'Běžný', tracked: 1 });
    const active = await app.request(
      `${BASE}/t/t1/ucty`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    const activeHtml = await active.text();
    expect(activeHtml).not.toContain('Běžný Jan');
    expect(activeHtml).toContain('Uzavřené <span class="chip-count">1</span>');
    const page = await app.request(
      `${BASE}/t/t1/ucty?stav=uzavrene`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(await page.text()).toContain('zrušen 30. 06. 2026');
  });

  it('nenajde účet jiné rodiny', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name) VALUES ('b1', 't2', 'Cizí účet')",
    ).run();
    const res = await app.request(
      `${BASE}/t/t1/ucty/b1`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(res.status).toBe(404);
  });
});

describe('pokrytí výpisů v seznamu účtů', () => {
  it('seskupí účty podle druhu se zůstatkem z posledního výpisu a hledáním (RFIN-92)', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO accounts (id, tenant_id, name, kind, currency) VALUES ('a2', 't1', 'Rezerva', 'savings', 'CZK'), ('a3', 't1', 'Karta', 'credit_card', 'EUR')",
      ),
      env.DB.prepare(
        `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, period_from, period_to, status, opening_balance, closing_balance, balance_difference)
         VALUES ('s1', 't1', 'a1', 's1', 's1', 'upload', '2026-01-01', '2026-01-31', 'imported', 100000, 150050, 0),
                ('s2', 't1', 'a2', 's2', 's2', 'upload', '2026-01-01', '2026-01-31', 'imported', NULL, 500000, NULL)`,
      ),
    ]);
    const get = async (query = '') =>
      (
        await app.request(
          `${BASE}/t/t1/ucty${query}`,
          {
            headers: { cookie: await cookie('owner') },
          },
          env,
        )
      ).text();
    const html = await get();
    const titles = [...html.matchAll(/<h2 class="card-title">([^<]+)</g)].map((m) => m[1]);
    expect(titles).toEqual(['Běžné účty', 'Spořicí účty', 'Kreditní karty']);
    expect(html).toContain('1 účet · 1');
    expect(html).toContain('500,50 CZK');
    expect(html).toContain('<span class="chip-ok"');
    expect(html).toContain('>neověřeno</span>');
    expect(html).toContain('1 účet · bez zůstatku 1');
    expect(html).not.toContain('chybí');
    const found = await get('?hledat=rez');
    expect(found).toContain('Rezerva');
    expect(found).not.toContain('Běžný');
  });

  it('ukáže měsíce pokryté zpracovanými výpisy a nic netvrdí o chybějících', async () => {
    const today = pragueDate();
    const month = (back: number) => {
      const d = new Date(
        Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - back, 1),
      );
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
      return { from: d.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
    };
    const full = month(1);
    const part = month(2);
    const label = (m: { from: string }) => `${m.from.slice(5, 7)}/${m.from.slice(0, 4)}`;
    const insert = (id: string, from: string, to: string, status = 'imported') =>
      env.DB.prepare(
        `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, period_from, period_to, status)
         VALUES (?1, 't1', 'a1', ?1, ?1, 'upload', ?2, ?3, ?4)`,
      )
        .bind(id, from, to, status)
        .run();
    await insert('s1', full.from, full.to);
    await insert('s2', part.from, `${part.from.slice(0, 8)}10`);
    await insert('s3', month(3).from, month(3).to, 'failed');

    const html = await (
      await app.request(`${BASE}/t/t1/ucty`, { headers: { cookie: await cookie('member') } }, env)
    ).text();
    expect(html).toContain('(výpisy za 12 měsíců)');
    expect(html).toContain(`class="cov-full" title="${label(full)}: pokryto výpisem"`);
    expect(html).toContain(`class="cov-part" title="${label(part)}: pokryto jen částečně"`);
    expect(html).toContain(`class="cov-none" title="${label(month(3))}: bez výpisu"`);
    expect(html.match(/class="cov-(full|part|none)"/g)).toHaveLength(12);
    expect(html).not.toContain('chybí');
  });
});

describe('IBAN a sloučení účtů', () => {
  it('doplní číslo účtu z českého IBAN a pozná duplicitu zapsanou IBANem', async () => {
    const iban = czechIban('000000-2222222222', '9902')!;
    const res = await post('/t/t1/ucty/novy', { ...valid, number: '', bank_code: '', iban });
    expect(res.status).toBe(303);
    expect(
      await env.DB.prepare(
        "SELECT number, bank_code, iban FROM accounts WHERE name = 'Spořicí'",
      ).first(),
    ).toEqual({ number: '2222222222', bank_code: '9902', iban });
    const dup = await post('/t/t1/ucty/novy', {
      ...valid,
      name: 'Znovu',
      number: '',
      bank_code: '',
      iban: czechIban('000000-1111111111', '9901')!,
    });
    expect(dup.status).toBe(400);
    expect(await dup.text()).toContain('už je evidovaný („Běžný“)');
    const mismatch = await post('/t/t1/ucty/novy', {
      ...valid,
      name: 'Jiný',
      number: '000000-5555555555',
      iban: czechIban('000000-3333333333', '9902')!,
    });
    expect(await mismatch.text()).toContain('IBAN neodpovídá číslu účtu');
    const checksum = await post('/t/t1/ucty/novy', {
      ...valid,
      name: 'Překlep',
      number: '',
      bank_code: '',
      iban: iban.slice(0, 2) + (iban[2] === '9' ? '1' : '9') + iban.slice(3),
    });
    expect(await checksum.text()).toContain('kontrolní číslice');
  });

  it('sloučí prázdný účet zapsaný IBANem do účtu s číslem a jde to vrátit', async () => {
    const iban = czechIban('000000-1111111111', '9901')!;
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, iban, tracked) VALUES ('dup', 't1', 'vlastní účet', ?1, 0)",
    )
      .bind(iban)
      .run();
    const page = await app.request(
      `${BASE}/t/t1/ucty/dup`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(await page.text()).toContain('Běžný · 000000-1111111111/9901 (stejný účet)');
    const res = await post('/t/t1/ucty/dup/sloucit', { target: 'a1' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/ucty/a1');
    const rows = await env.DB.prepare('SELECT id, iban FROM accounts ORDER BY id').all();
    expect(rows.results).toEqual([{ id: 'a1', iban }]);
    const set = await env.DB.prepare(
      "SELECT id, description FROM change_sets WHERE description LIKE 'Sloučení%'",
    ).first<{ id: string; description: string }>();
    expect(set!.description).toBe('Sloučení účtu vlastní účet do Běžný');

    const scope = new TenantScope(env.DB, (await listMemberships(env.DB, 'owner'))[0]!);
    await revertChangeSet(scope, set!.id, 'owner');
    const back = await env.DB.prepare('SELECT id, iban FROM accounts ORDER BY id').all();
    expect(back.results).toEqual([
      { id: 'a1', iban: null },
      { id: 'dup', iban },
    ]);
  });

  it('nesloučí účet s pohyby ani pro člena', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO accounts (id, tenant_id, name) VALUES ('dup', 't1', 'Duplicitní')",
      ),
      env.DB.prepare(
        "INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount) VALUES ('t', 't1', 'dup', 'k', '2026-11-01', -100)",
      ),
    ]);
    expect((await post('/t/t1/ucty/dup/sloucit', { target: 'a1' }, 'member')).status).toBe(403);
    const res = await post('/t/t1/ucty/dup/sloucit', { target: 'a1' });
    expect(formError(res)).toContain('navázaná data: pohyby');
    const page = await app.request(
      `${BASE}/t/t1/ucty/dup`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(await page.text()).toContain('Na tomto účtu jsou: pohyby');
    expect(await env.DB.prepare('SELECT count(*) AS n FROM accounts').first()).toEqual({ n: 2 });
  });
});
