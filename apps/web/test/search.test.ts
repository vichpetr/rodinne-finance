import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { containsSql, SEARCH_MAX_LENGTH, searchText } from '../src/listing';

const BASE = 'https://finance.example';

const ASCII_MESSAGE =
  'Platba za rocni predplatne sluzby Testovaci Hudba Premium pro celou rodinu, obdobi leden az prosinec 2026, objednavka c. 42';
const CZECH_MESSAGE =
  'Příspěvek na letní tábor Žluťoučký kůň úpěl ďábelské ódy – úhrada za děti, turnus červenec 2026, záloha i doplatek dohromady';
const ASCII_100 =
  'rocni predplatne sluzby Testovaci Hudba Premium pro celou rodinu, obdobi leden az prosinec 2026, obj';
const ASCII_60_UPPER = 'PLATBA ZA ROCNI PREDPLATNE SLUZBY TESTOVACI HUDBA PREMIUM PR';
const CZECH_100 =
  'letní tábor Žluťoučký kůň úpěl ďábelské ódy – úhrada za děti, turnus červenec 2026, záloha i doplate';
const CZECH_65 = 'Žluťoučký kůň úpěl ďábelské ódy – úhrada za děti, turnus červenec';
const PAGED_QUERY =
  'Úhrada „100% & spol.“ <dárek> za zboží objednané v e-shopu Testovací Kramářství';
const PAGED_MESSAGE = (n: number) => `${PAGED_QUERY}, číslo ${n}`;

beforeEach(async () => {
  for (const t of [
    'audit_log',
    'change_sets',
    'transactions',
    'statements',
    'inbound_emails',
    'categories',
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
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('other', 'x@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A'), ('t2', 'B')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t2', 'other', 'owner')",
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jana Testová'), ('q1', 't2', 'Cizí osoba')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, owner_person_id) VALUES ('a1', 't1', 'Běžný', 'p1'), ('a2', 't1', 'Spořicí', NULL), ('b1', 't2', 'Cizí', 'q1')",
    ),
  ]);
  const tx = env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, counterparty_name, counterparty_account, message, vs, type)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
  );
  await env.DB.batch([
    tx.bind('s1', 't1', 'a1', '2026-11-03', -12900, 'Hudba Test', null, ASCII_MESSAGE, null, null),
    tx.bind('s2', 't1', 'a1', '2026-11-04', -350000, 'Tábor Test', null, CZECH_MESSAGE, null, null),
    tx.bind('s3', 't1', 'a2', '2026-11-05', -100, 'Obchod', null, 'sleva 100% ihned', null, null),
    tx.bind('s4', 't1', 'a2', '2026-11-06', -100, 'Obchod', null, 'kod A_B', null, null),
    tx.bind('s5', 't1', 'a2', '2026-11-07', -100, 'Obchod', null, 'cesta C:\\data', null, null),
    tx.bind(
      's6',
      't1',
      'a2',
      '2026-11-08',
      -100,
      'Protistrana',
      '000000-1234567890/9901',
      null,
      '424242',
      null,
    ),
    tx.bind('f1', 't2', 'b1', '2026-11-03', -12900, 'Hudba Test', null, ASCII_MESSAGE, null, null),
    tx.bind('f2', 't2', 'b1', '2026-11-04', -350000, 'Tábor Test', null, CZECH_MESSAGE, null, null),
  ]);
});

async function cookie(userId = 'owner') {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

async function request(path: string) {
  const res = await app.request(`${BASE}${path}`, { headers: { cookie: await cookie() } }, env);
  const html = await res.text();
  return {
    status: res.status,
    html,
    ids: [...html.matchAll(/<tr id="([^"]+)"/g)].map((m) => m[1]),
  };
}

async function search(text: string, extra = '') {
  const r = await request(`/t/t1/pohyby?hledat=${encodeURIComponent(text)}${extra}`);
  expect(r.status).toBe(200);
  return r.ids;
}

describe('searchText', () => {
  it('ořízne mezery a přijme 100 znaků včetně diakritiky', () => {
    expect(SEARCH_MAX_LENGTH).toBe(100);
    expect(searchText('  abc  ', 'Hledat')).toEqual({ value: 'abc', error: null });
    expect(searchText(undefined, 'Hledat')).toEqual({ value: '', error: null });
    expect(searchText('ž'.repeat(100), 'Hledat')).toEqual({ value: 'ž'.repeat(100), error: null });
    expect(searchText('%_\\', 'Hledat')).toEqual({ value: '%_\\', error: null });
  });

  it('delší nebo neplatný text odmítne srozumitelnou hláškou, nezkracuje ho', () => {
    const long = searchText('a'.repeat(101), 'Hledat');
    expect(long.value).toBe('a'.repeat(101));
    expect(long.error).toBe('Pole „Hledat“ může mít nejvýš 100 znaků (zadáno 101).');
    expect(searchText('ž'.repeat(101), 'Soubor').error).toBe(
      'Pole „Soubor“ může mít nejvýš 100 znaků (zadáno 101).',
    );
    expect(searchText('a\u0000b', 'Hledat').error).toBe('Pole „Hledat“ obsahuje nepovolené znaky.');
    expect(searchText('a\nb', 'Hledat').error).toBe('Pole „Hledat“ obsahuje nepovolené znaky.');
    expect(searchText('a\uD800b', 'Hledat').error).toBe('Pole „Hledat“ obsahuje nepovolené znaky.');
    expect(searchText('😀', 'Hledat').error).toBeNull();
  });

  it('containsSql hledá doslovně přes instr bez LIKE', () => {
    const sql = containsSql(['t.message', 't.vs'], '?2');
    expect(sql).toBe(
      "instr(lower(coalesce(t.message, '')), lower(?2)) > 0 OR instr(lower(coalesce(t.vs, '')), lower(?2)) > 0",
    );
    expect(sql).not.toMatch(/LIKE|GLOB/);
  });

  it('% _ a zpětné lomítko jsou v D1 doslovné znaky', async () => {
    const rows = await env.DB.prepare(
      `SELECT value FROM json_each('["sleva 100% ihned","kod A_B","cesta C:\\\\data","AxB"]')
       WHERE ${containsSql(['value'], '?1')} ORDER BY value`,
    );
    const hits = async (q: string) =>
      (await rows.bind(q).all<{ value: string }>()).results.map((r) => r.value);
    expect(await hits('%')).toEqual(['sleva 100% ihned']);
    expect(await hits('_')).toEqual(['kod A_B']);
    expect(await hits('\\')).toEqual(['cesta C:\\data']);
    expect(await hits('a_b')).toEqual(['kod A_B']);
    expect(await hits('A%B')).toEqual([]);
  });
});

describe('hledání v pohybech (RFIN-47)', () => {
  it('najde ASCII i český text o délce 60–100 znaků', async () => {
    expect([ASCII_100.length, ASCII_60_UPPER.length, CZECH_100.length, CZECH_65.length]).toEqual([
      100, 60, 100, 65,
    ]);
    expect(await search(ASCII_100)).toEqual(['s1']);
    expect(await search(ASCII_60_UPPER)).toEqual(['s1']);
    expect(await search(CZECH_100)).toEqual(['s2']);
    expect(await search(CZECH_65)).toEqual(['s2']);
  });

  it('velikost písmen sjednocuje jen u ASCII jako dřív', async () => {
    expect(await search('žluťoučký')).toEqual([]);
    expect(await search('ŽLUŤOUČKÝ')).toEqual([]);
    expect(await search('Žluťoučký')).toEqual(['s2']);
    expect(await search('TÁBOR TEST')).toEqual([]);
    expect(await search('tábor test')).toEqual(['s2']);
  });

  it('% _ a zpětné lomítko nejsou zástupné znaky', async () => {
    expect(await search('%')).toEqual(['s3']);
    expect(await search('_')).toEqual(['s4']);
    expect(await search('\\')).toEqual(['s5']);
    expect(await search('A%B')).toEqual([]);
  });

  it('hledá i v protiúčtu a VS, bez výsledku vrátí prázdný seznam', async () => {
    expect(await search('000000-1234567890')).toEqual(['s6']);
    expect(await search('4242')).toEqual(['s6']);
    const none = await request(
      `/t/t1/pohyby?hledat=${encodeURIComponent(`${ASCII_100.slice(1)}x`)}`,
    );
    expect(none.status).toBe(200);
    expect(none.ids).toEqual([]);
    expect(none.html).toContain('Žádné pohyby.');
  });

  it('data jiné rodiny nevidí', async () => {
    expect(await search(ASCII_100)).toEqual(['s1']);
    const { html } = await request(`/t/t1/pohyby?hledat=${encodeURIComponent(CZECH_100)}`);
    expect(html).not.toContain('f2');
    expect(html).toContain('1–1 z 1');
    const foreign = await request(`/t/t2/pohyby?hledat=${encodeURIComponent(ASCII_100)}`);
    expect(foreign.status).toBe(404);
    expect(foreign.ids).toEqual([]);
  });

  it('kombinuje text s ostatními filtry, stránkuje a sčítá', async () => {
    const tx = env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, message, type)
       VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7)`,
    );
    const batch = [];
    for (let n = 0; n < 55; n++) {
      const day = String(1 + (n % 28)).padStart(2, '0');
      batch.push(
        tx.bind(
          `p${String(n).padStart(2, '0')}`,
          't1',
          'a1',
          `2026-09-${day}`,
          -100,
          PAGED_MESSAGE(n),
          'expense',
        ),
      );
    }
    batch.push(
      tx.bind('d1', 't1', 'a2', '2026-09-10', -100, PAGED_MESSAGE(1), 'expense'),
      tx.bind('d2', 't1', 'a1', '2026-09-10', 100, PAGED_MESSAGE(2), 'expense'),
      tx.bind('d3', 't1', 'a1', '2026-08-31', -100, PAGED_MESSAGE(3), 'expense'),
      tx.bind('d4', 't1', 'a1', '2026-10-01', -100, PAGED_MESSAGE(4), 'expense'),
      tx.bind('d5', 't1', 'a1', '2026-09-10', -100, PAGED_MESSAGE(5), 'income'),
      tx.bind('d6', 't1', 'a1', '2026-09-10', -100, 'Úhrada za zboží', 'expense'),
      tx.bind('d7', 't2', 'b1', '2026-09-10', -100, PAGED_MESSAGE(6), 'expense'),
    );
    await env.DB.batch(batch);

    const filters =
      '&ucet=a1&osoba=p1&kategorie=bez&typ=expense&smer=vydaj&od=2026-09-01&do=2026-09-30';
    const first = await request(`/t/t1/pohyby?hledat=${encodeURIComponent(PAGED_QUERY)}${filters}`);
    expect(first.status).toBe(200);
    expect(first.ids).toHaveLength(50);
    expect(first.ids.every((id) => /^p\d\d$/.test(id ?? ''))).toBe(true);
    expect(first.html).toContain('1–50 z 55');
    expect(first.html).toContain('výdaje -55,00');
    expect(first.html).toContain(
      'value="Úhrada „100% &#38; spol.“ &#60;dárek&#62; za zboží objednané v e-shopu Testovací Kramářství"',
    );

    const next = first.html.match(/<a href="([^"]+)">Další →<\/a>/)?.[1];
    expect(next).toBeDefined();
    expect(next).not.toMatch(/[<>"]/);
    const href = next!.replaceAll('&#38;', '&');
    expect(new URL(href, BASE).searchParams.get('hledat')).toBe(PAGED_QUERY);
    const second = await request(href);
    expect(second.status).toBe(200);
    expect(second.html).toContain('51–55 z 55');
    expect(second.ids).toHaveLength(5);
    expect(new Set([...first.ids, ...second.ids]).size).toBe(55);
  });

  it('příliš dlouhý nebo neplatný text vrátí hlášku místo chyby serveru', async () => {
    const long = await request(`/t/t1/pohyby?hledat=${'a'.repeat(101)}`);
    expect(long.status).toBe(400);
    expect(long.html).toContain('Pole „Hledat“ může mít nejvýš 100 znaků (zadáno 101).');
    expect(long.ids).toEqual([]);
    expect(long.html).not.toMatch(/LIKE|GLOB|SQLITE|D1_ERROR/);
    expect(long.html).toContain(`value="${'a'.repeat(101)}"`);

    const czech = await request(`/t/t1/pohyby?hledat=${encodeURIComponent('č'.repeat(150))}`);
    expect(czech.status).toBe(400);
    expect(czech.html).toContain('(zadáno 150)');

    const control = await request('/t/t1/pohyby?hledat=a%00b');
    expect(control.status).toBe(400);
    expect(control.html).toContain('Pole „Hledat“ obsahuje nepovolené znaky.');
  });

  it('HTML ve vstupu se escapuje', async () => {
    const { status, html } = await request(
      `/t/t1/pohyby?hledat=${encodeURIComponent('"><script>alert(1)</script>&')}`,
    );
    expect(status).toBe(200);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('value="&#34;&#62;&#60;script&#62;alert(1)&#60;/script&#62;&#38;"');
  });
});

describe('hledání ve výpisech a e-mailech', () => {
  const FILENAME =
    'vypis-z-uctu-000000-1234567890-za-obdobi-rijen-2026-vcetne-poplatku-a-uroku-č-1.pdf';

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, bank, status, received_at, filename)
         VALUES ('st1', 't1', 'a1', 'k', 'h1', 'upload', 'airbank', 'imported', '2026-11-01T10:00:00.000Z', ?1),
                ('st2', 't1', 'a1', 'k', 'h2', 'upload', 'airbank', 'imported', '2026-11-02T10:00:00.000Z', 'jiny_soubor.pdf'),
                ('st3', 't2', 'b1', 'k', 'h3', 'upload', 'airbank', 'imported', '2026-11-03T10:00:00.000Z', ?1)`,
      ).bind(FILENAME),
      env.DB.prepare(
        `INSERT INTO inbound_emails (id, tenant_id, received_at, envelope_from, header_from, subject, status)
         VALUES ('e1', 't1', '2026-11-01T10:00:00.000Z', 'vypisy@banka-test.example', 'Testovací banka – oddělení elektronických výpisů <vypisy@banka-test.example>', ?1, 'processed'),
                ('e2', 't1', '2026-11-02T10:00:00.000Z', 'jiny@example.com', NULL, 'Jiný předmět', 'processed'),
                ('e3', 't2', '2026-11-03T10:00:00.000Z', 'vypisy@banka-test.example', NULL, ?1, 'processed')`,
      ).bind(`Předmět: ${FILENAME}`),
    ]);
  });

  const filenames = (html: string) =>
    [...html.matchAll(/<td class="wrap">([^<]*)<\/td>/g)].map((m) => m[1]);

  it('výpisy hledají doslovně dlouhý název souboru', async () => {
    expect(FILENAME.length).toBeGreaterThan(60);
    const r = await request(`/t/t1/vypisy?hledat=${encodeURIComponent(FILENAME)}`);
    expect(r.status).toBe(200);
    expect(filenames(r.html)).toEqual([FILENAME]);
    expect(r.html).toContain('1–1 z 1');
    expect(filenames((await request('/t/t1/vypisy?hledat=_')).html)).toEqual(['jiny_soubor.pdf']);
    const long = await request(`/t/t1/vypisy?hledat=${'x'.repeat(101)}`);
    expect(long.status).toBe(400);
    expect(long.html).toContain('Pole „Soubor“ může mít nejvýš 100 znaků (zadáno 101).');
    expect(filenames(long.html)).toEqual([]);
  });

  it('e-maily hledají doslovně dlouhý předmět i odesílatele', async () => {
    const subjects = (html: string) => (html.match(/Předmět: vypis-z-uctu/g) ?? []).length;
    const bySubject = await request(`/t/t1/emaily?hledat=${encodeURIComponent(FILENAME)}`);
    expect(bySubject.status).toBe(200);
    expect(subjects(bySubject.html)).toBe(1);
    expect(bySubject.html).not.toContain('Jiný předmět');
    const sender = 'Testovací banka – oddělení elektronických výpisů <vypisy@banka-test.example>';
    const bySender = await request(`/t/t1/emaily?od=${encodeURIComponent(sender)}`);
    expect(bySender.status).toBe(200);
    expect(subjects(bySender.html)).toBe(1);
    expect(bySender.html).not.toContain('Jiný předmět');
    const long = await request(`/t/t1/emaily?od=${'x'.repeat(101)}`);
    expect(long.status).toBe(400);
    expect(long.html).toContain('Pole „Od“ může mít nejvýš 100 znaků (zadáno 101).');
    expect(long.html).not.toContain('Jiný předmět');
  });
});
