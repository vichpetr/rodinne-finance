import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

const BASE = 'https://finance.example';

beforeEach(async () => {
  for (const t of [
    'inbound_emails',
    'valuations',
    'statements',
    'accounts',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, email) VALUES ('owner', 'o@example.com')"),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('a1', 't1', 'Běžný', '000000-1111111111', '9901')",
    ),
  ]);
});

async function get(path: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, 'owner', '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token))
    .run();
  const res = await app.request(
    `${BASE}${path}`,
    { headers: { cookie: `__Host-session=${token}` } },
    env,
  );
  expect(res.status).toBe(200);
  return res.text();
}

/** Názvy souborů v pořadí, jak jsou v tabulce. */
const filenames = (html: string) =>
  [...html.matchAll(/<td class="wrap">([^<]*)<\/td>/g)].map((m) => m[1]);

async function statement(i: number, status: string, bank = 'airbank') {
  const day = String(1 + (i % 28)).padStart(2, '0');
  const month = String(1 + Math.floor(i / 28)).padStart(2, '0');
  await env.DB.prepare(
    `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, bank, status, received_at, filename)
     VALUES (?1, 't1', 'a1', 'k', ?1, 'upload', ?2, ?3, ?4, ?5)`,
  )
    .bind(`s${i}`, bank, status, `2026-${month}-${day}T10:00:00.000Z`, `vypis-${i}.pdf`)
    .run();
}

describe('seznam výpisů', () => {
  it('řadí nezpracované nahoru, pak nejnovější, a stránkuje po 50', async () => {
    for (let i = 0; i < 55; i++) await statement(i, i === 3 ? 'failed' : 'imported');
    const first = await get('/t/t1/vypisy');
    const names = filenames(first);
    expect(names).toHaveLength(50);
    expect(names.slice(0, 3)).toEqual(['vypis-3.pdf', 'vypis-54.pdf', 'vypis-53.pdf']);
    expect(first).toContain('1–50 z 55');
    expect(first).toContain('href="/t/t1/vypisy?strana=2"');
    const second = filenames(await get('/t/t1/vypisy?strana=2'));
    expect(second).toEqual([
      'vypis-5.pdf',
      'vypis-4.pdf',
      'vypis-2.pdf',
      'vypis-1.pdf',
      'vypis-0.pdf',
    ]);
  });

  it('filtruje podle stavu, banky a názvu souboru a filtry drží ve stránkování', async () => {
    await statement(1, 'imported', 'creditas');
    await statement(2, 'needs_review', 'creditas');
    await statement(3, 'failed', 'rb');
    expect(filenames(await get('/t/t1/vypisy?stav=nezpracovane'))).toEqual([
      'vypis-3.pdf',
      'vypis-2.pdf',
    ]);
    expect(filenames(await get('/t/t1/vypisy?banka=creditas&stav=imported'))).toEqual([
      'vypis-1.pdf',
    ]);
    expect(filenames(await get('/t/t1/vypisy?hledat=pis-3'))).toEqual(['vypis-3.pdf']);
    expect(filenames(await get('/t/t1/vypisy?hledat=%25'))).toEqual([]);
    expect(await get('/t/t1/vypisy?banka=rb')).toContain('<option value="rb" selected>');
  });
});

describe('přijaté e-maily', () => {
  it('řadí nezpracované nahoru a filtruje', async () => {
    const rows: [string, string, string, string | null][] = [
      [
        'e1',
        '2026-12-01T10:00:00.000Z',
        'processed',
        '[{"status":"imported","imported":1,"skipped":0}]',
      ],
      [
        'e2',
        '2026-12-02T10:00:00.000Z',
        'processed',
        '[{"status":"failed","imported":0,"skipped":0}]',
      ],
      ['e3', '2026-12-03T10:00:00.000Z', 'processed', null],
      ['e4', '2026-11-01T10:00:00.000Z', 'sender_not_allowed', null],
    ];
    for (const [id, at, status, result] of rows) {
      await env.DB.prepare(
        `INSERT INTO inbound_emails (id, tenant_id, received_at, envelope_from, subject, status, result)
         VALUES (?1, 't1', ?2, 'banka@example.com', ?3, ?4, ?5)`,
      )
        .bind(id, at, `Předmět ${id}`, status, result)
        .run();
    }
    const subjects = (html: string) => [...html.matchAll(/Předmět (e\d)/g)].map((m) => m[1]);
    expect(subjects(await get('/t/t1/vypisy/email'))).toEqual(['e2', 'e4', 'e3', 'e1']);
    expect(subjects(await get('/t/t1/vypisy/email?stav=nezpracovane'))).toEqual(['e2', 'e4']);
    expect(subjects(await get('/t/t1/vypisy/email?hledat=e3'))).toEqual(['e3']);
    expect(subjects(await get('/t/t1/vypisy/email?od=nikdo'))).toEqual([]);
  });
});
