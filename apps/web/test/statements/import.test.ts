import { listValuations, listValuationHoldings } from '../../src/mcp/read-investments';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { flashCookie, flashOf } from '../helpers/flash';
import { app } from '../../src/app';
import { sha256Hex } from '../../src/crypto';
import {
  acceptStatementDifference,
  alreadyRecorded,
  importStatement,
  missingAccountOf,
  reprocessStatements,
  StatementInputError,
} from '../../src/statements/import';
import type { Line } from '../../src/statements/pdf';
import { listMemberships, TenantScope } from '../../src/tenancy';
import { airbank, amundi, conseq } from './fixtures';
import { csobSecurities, patria, rbCustody, rbPortfolioPerformance } from './investment-fixtures';
import { L, minimalPdf } from './helpers';
import { RB_CSV } from './csv-fixtures';
import { george, zonkyTax } from './xlsx-fixtures';

const BASE = 'https://finance.example';
const PDF = minimalPdf([{ x: 10, y: 10, text: 'synthetic' }]);
const fixture = (lines: Line[]) => async () => lines;

beforeEach(async () => {
  for (const t of [
    'inbound_emails',
    'valuation_holdings',
    'valuations',
    'audit_log',
    'transactions',
    'statements',
    'change_sets',
    'rules',
    'accounts',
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
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'A')"),
    env.DB.prepare(
      "INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'), ('t1', 'member', 'member')",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES
        ('a1', 't1', 'Podnikatelský', '000000-1111111111', '9901'),
        ('a3', 't1', 'Spořicí', '000000-3333333333', '9903'),
        ('inv', 't1', 'Conseq', '1234567890', 'CONSEQ'),
        ('amu', 't1', 'Amundi', '1234567890', 'AMUNDI')`,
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

async function scopeFor(user: string) {
  return new TenantScope(env.DB, (await listMemberships(env.DB, user))[0]!);
}

describe('importStatement', () => {
  it('imports XLSX through Workers with the stored format and a preserved original', async () => {
    const data = george([
      [
        'Test účet',
        '000000-1111111111/9901',
        new Date('2026-12-01T00:00:00Z'),
        'Obchod Test',
        null,
        null,
        null,
        -1.23,
        'CZK',
      ],
    ]);
    const result = await importStatement(await scopeFor('owner'), env.FILES, {
      data,
      filename: 'george.xlsx',
      source: 'upload',
      userId: 'owner',
    });
    expect(result).toMatchObject({ status: 'imported', imported: 1 });
    const stored = await env.DB.prepare('SELECT format, r2_key FROM statements WHERE id = ?1')
      .bind(result.statementId)
      .first<{ format: string; r2_key: string }>();
    expect(stored!.format).toBe('xlsx');
    const object = await env.FILES.get(stored!.r2_key);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(data);
    expect(await env.DB.prepare('SELECT amount FROM transactions').first()).toEqual({
      amount: -123,
    });
  });

  it('keeps the Zonky tax report as failed with the hint and nothing imported', async () => {
    const result = await importStatement(await scopeFor('owner'), env.FILES, {
      data: zonkyTax(),
      filename: 'zonky.xlsx',
      source: 'upload',
      userId: 'owner',
    });
    expect(result).toMatchObject({ status: 'failed', imported: 0 });
    expect(result.message).toMatch(/Daňový podklad Zonky/);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM transactions').first()).toEqual({
      n: 0,
    });
  });

  it('imports CSV through the audited pipeline, keeps original bytes and deduplicates overlapping exports', async () => {
    const data = new TextEncoder().encode(RB_CSV);
    const scope = await scopeFor('owner');
    const input = { data, filename: 'rb.csv', source: 'upload' as const, userId: 'owner' };
    const first = await importStatement(scope, env.FILES, input);
    expect(first).toMatchObject({ status: 'imported', imported: 1 });
    const tx = await env.DB.prepare(
      'SELECT amount, booked_at, account_id FROM transactions',
    ).first();
    expect(tx).toMatchObject({ amount: -123456, booked_at: '2026-12-02', account_id: 'a1' });
    const row = await env.DB.prepare('SELECT r2_key FROM statements WHERE id = ?1')
      .bind(first.statementId)
      .first<{ r2_key: string }>();
    expect(row!.r2_key).toMatch(/\.csv$/);
    const original = await env.FILES.get(row!.r2_key);
    expect(new Uint8Array(await original!.arrayBuffer())).toEqual(data);
    expect(original!.httpMetadata?.contentType).toBe('text/csv');
    expect(
      (
        await env.DB.prepare(
          "SELECT count(*) AS n FROM audit_log WHERE entity = 'statements' AND action = 'insert'",
        ).first()
      )?.n,
    ).toBe(1);
    expect(await importStatement(scope, env.FILES, input)).toMatchObject({ status: 'duplicate' });
    const overlap = await importStatement(scope, env.FILES, {
      ...input,
      data: new TextEncoder().encode(RB_CSV + '\n'),
    });
    expect(overlap).toMatchObject({ status: 'imported', imported: 0, skipped: 1 });
  });

  it('rejects malformed CSV without writing any transactions and retries after a missing account is added', async () => {
    const scope = await scopeFor('owner');
    const bad = await importStatement(scope, env.FILES, {
      data: new TextEncoder().encode(RB_CSV + '\nbad row'),
      filename: 'broken.csv',
      source: 'upload',
      userId: 'owner',
    });
    expect(bad.status).toBe('failed');
    expect(await env.DB.prepare('SELECT count(*) AS n FROM transactions').first()).toEqual({
      n: 0,
    });
    const result = await importStatement(scope, env.FILES, {
      data: new TextEncoder().encode(
        RB_CSV.replace('000000-1111111111/9901', '000000-5555555555/9905'),
      ),
      filename: 'missing.csv',
      source: 'upload',
      userId: 'owner',
    });
    expect(result.status).toBe('needs_review');
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('missing', 't1', 'Test', '000000-5555555555', '9905')",
    ).run();
    const retried = await reprocessStatements(scope, env.FILES, undefined, 'owner', 'unfinished');
    expect(retried.some((r) => r.status === 'imported' && r.imported === 1)).toBe(true);
  });

  it('does not resolve an account from another tenant and enforces write permission for CSV', async () => {
    await env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t2', 'B')").run();
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('foreign', 't2', 'Test', '000000-5555555555', '9905')",
    ).run();
    const input = {
      data: new TextEncoder().encode(
        RB_CSV.replace('000000-1111111111/9901', '000000-5555555555/9905'),
      ),
      filename: 'rb.csv',
      source: 'upload' as const,
      userId: 'owner',
    };
    expect(await importStatement(await scopeFor('owner'), env.FILES, input)).toMatchObject({
      status: 'needs_review',
      imported: 0,
    });
    await expect(importStatement(await scopeFor('member'), env.FILES, input)).rejects.toThrow();
  });

  it('accepts CSV through the actual upload route', async () => {
    const form = new FormData();
    form.append('file', new File([RB_CSV], 'rb.csv', { type: 'text/csv' }));
    const res = await app.request(
      `${BASE}/t/t1/vypisy`,
      { method: 'POST', headers: { cookie: await cookie('owner'), origin: BASE }, body: form },
      env,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/vypisy');
    expect(flashOf(res)?.n).toMatchObject({ nahrano: 1, nove: 1 });
  });

  it('records the value of an investment account', async () => {
    const scope = await scopeFor('owner');
    const result = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'conseq.pdf', source: 'upload', userId: 'owner' },
      fixture(conseq),
    );
    expect(result).toMatchObject({
      status: 'imported',
      imported: 0,
      message: 'Hodnota portfolia k 30. 09. 2026: 15100.50 CZK',
    });
    const v = await env.DB.prepare('SELECT * FROM valuations').first<Record<string, unknown>>();
    expect(v).toMatchObject({
      account_id: 'inv',
      as_of: '2026-09-30',
      value: 1510050,
      cash: 10050,
      costs: 8025,
      source: 'statement',
      statement_id: result.statementId,
    });
    const holdings = await env.DB.prepare(
      'SELECT isin, units, value FROM valuation_holdings ORDER BY position',
    ).all();
    expect(holdings.results).toEqual([
      { isin: 'CZ0000000001', units: '6666,6667', value: 1000000 },
      { isin: 'LU0000000002', units: '100', value: 500000 },
    ]);
    const audit = await env.DB.prepare(
      "SELECT action FROM audit_log WHERE entity = 'valuations'",
    ).all();
    expect(audit.results).toEqual([{ action: 'insert' }]);

    const page = await app.request(
      `${BASE}/t/t1/vypisy`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(await page.text()).toContain('Hodnota 15');

    const again = await importStatement(
      scope,
      env.FILES,
      {
        data: minimalPdf([{ x: 1, y: 1, text: 'other' }]),
        filename: 'kopie.pdf',
        source: 'upload',
        userId: 'owner',
      },
      fixture(conseq),
    );
    expect(again.message).toContain('(už evidovaná)');
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM valuations').first()).toEqual({ n: 1 });
  });

  it('records one snapshot per fund currency', async () => {
    const result = await importStatement(
      await scopeFor('owner'),
      env.FILES,
      { data: PDF, filename: 'amundi.pdf', source: 'upload', userId: 'owner' },
      fixture(amundi),
    );
    expect(result.message).toBe('Hodnota portfolia k 11. 12. 2026: 13000.00 CZK, 100.00 USD');
    const rows = await env.DB.prepare(
      'SELECT account_id, currency, value, (SELECT COUNT(*) FROM valuation_holdings h WHERE h.valuation_id = v.id) AS funds FROM valuations v ORDER BY currency',
    ).all();
    expect(rows.results).toEqual([
      { account_id: 'amu', currency: 'CZK', value: 1300000, funds: 2 },
      { account_id: 'amu', currency: 'USD', value: 10000, funds: 1 },
    ]);
    const fk = await env.DB.prepare('PRAGMA foreign_key_list(valuation_holdings)').all<{
      table: string;
    }>();
    expect(fk.results.map((r) => r.table)).toEqual(['valuations', 'valuations']);
  });

  it('records investment statements of the new providers per currency', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('pat', 't1', 'Patria', '12345678', 'PATRIA')",
    ).run();
    const scope = await scopeFor('owner');
    const result = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'patria.pdf', source: 'upload', userId: 'owner' },
      fixture(patria),
    );
    expect(result).toMatchObject({
      status: 'imported',
      message: 'Hodnota portfolia k 30. 09. 2026: 16600.25 CZK, 12.34 EUR',
    });
    const rows = await env.DB.prepare(
      'SELECT account_id, currency, value, cash, (SELECT COUNT(*) FROM valuation_holdings h WHERE h.valuation_id = v.id) AS positions FROM valuations v ORDER BY currency',
    ).all();
    expect(rows.results).toEqual([
      { account_id: 'pat', currency: 'CZK', value: 1660025, cash: 150025, positions: 2 },
      { account_id: 'pat', currency: 'EUR', value: 1234, cash: 1234, positions: 0 },
    ]);

    const missing = await importStatement(
      scope,
      env.FILES,
      {
        data: minimalPdf([{ x: 1, y: 1, text: 'csob' }]),
        filename: 'csob-cp.pdf',
        source: 'upload',
        userId: 'owner',
      },
      fixture(csobSecurities),
    );
    expect(missing).toMatchObject({ status: 'needs_review' });
    expect(missingAccountOf(missing.message)).toMatchObject({
      number: '0012345678',
      bankCode: 'CSOBCP',
    });
  });

  it('finds the RB portfolio by its contract number and keeps value-only snapshots', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code, contract_number) VALUES ('rb', 't1', 'RB portfolio', '123456', 'RBPM', '7654321')",
    ).run();
    const scope = await scopeFor('owner');
    const custody = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'custody.pdf', source: 'upload', userId: 'owner' },
      fixture(rbCustody),
    );
    expect(custody.message).toBe('Hodnota portfolia k 30. 09. 2026: 10500.00 CZK');
    expect(custody).toMatchObject({ status: 'imported' });
    const performance = await importStatement(
      scope,
      env.FILES,
      {
        data: minimalPdf([{ x: 1, y: 1, text: 'performance' }]),
        filename: 'performance.pdf',
        source: 'upload',
        userId: 'owner',
      },
      fixture(rbPortfolioPerformance),
    );
    expect(performance).toMatchObject({ status: 'imported' });
    const rows = await env.DB.prepare(
      "SELECT DISTINCT account_id FROM valuations WHERE tenant_id = 't1'",
    ).all();
    expect(rows.results).toEqual([{ account_id: 'rb' }]);
  });

  it('sends a portfolio whose funds do not add up to review', async () => {
    const broken = conseq.map((l) =>
      l.text.startsWith('Peněžní zůstatky celkem')
        ? L(1, 324, [339, 'Peněžní zůstatky celkem:'], [522, '99,00 CZK'])
        : l,
    );
    const result = await importStatement(
      await scopeFor('owner'),
      env.FILES,
      { data: PDF, filename: 'conseq.pdf', source: 'upload', userId: 'owner' },
      fixture(broken),
    );
    expect(result).toMatchObject({ status: 'needs_review' });
    expect(result.message).toMatch(/nesedí s hodnotou portfolia \(rozdíl 1\.50 CZK\)/);
  });

  it('reprocesses stored statements that failed or need review', async () => {
    const scope = await scopeFor('owner');
    const failed = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'conseq.pdf', source: 'upload', userId: 'owner' },
      fixture([L(1, 10, [10, 'neznámý dokument'])]),
    );
    expect(failed.status).toBe('failed');
    const results = await reprocessStatements(
      scope,
      env.FILES,
      undefined,
      'owner',
      'unfinished',
      fixture(conseq),
    );
    expect(results.map((r) => r.status)).toEqual(['imported']);
    const rows = await env.DB.prepare('SELECT filename, status FROM statements').all();
    expect(rows.results).toEqual([{ filename: 'conseq.pdf', status: 'imported' }]);
    expect(await reprocessStatements(scope, env.FILES, undefined, 'owner', 'unfinished')).toEqual(
      [],
    );
  });

  it('stores the PDF, inserts movements, classifies them and records the change set', async () => {
    await env.DB.prepare(
      `INSERT INTO rules (id, tenant_id, name, priority, conditions, actions) VALUES
        ('r1', 't1', 'Zálohy', 10, '{"vs":"123"}', '{"type":"expense"}')`,
    ).run();
    // Protiúčet pravidlové platby nesmí být vlastní účet, jinak z ní párování udělá vlastní převod.
    await env.DB.prepare("DELETE FROM accounts WHERE id = 'a3'").run();
    const scope = await scopeFor('owner');
    const result = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'vypis.pdf', source: 'upload', userId: 'owner' },
      fixture(airbank),
    );
    expect(result).toMatchObject({ status: 'imported', imported: 3, skipped: 0 });

    const st = await env.DB.prepare('SELECT * FROM statements').first<Record<string, unknown>>();
    expect(st).toMatchObject({
      status: 'imported',
      account_id: 'a1',
      bank: 'airbank',
      transaction_count: 3,
      imported_count: 3,
      balance_difference: 0,
    });
    expect(await env.FILES.get(st!.r2_key as string)).not.toBeNull();

    const txs = await env.DB.prepare(
      'SELECT amount, statement_id, rule_id, type FROM transactions ORDER BY booked_at, amount',
    ).all();
    expect(txs.results).toHaveLength(3);
    expect(txs.results.find((t) => t.amount === -130000)).toMatchObject({
      rule_id: 'r1',
      type: 'expense',
    });
    const audit = await env.DB.prepare(
      "SELECT entity, source FROM audit_log WHERE entity = 'statements'",
    ).all();
    expect(audit.results).toEqual([{ entity: 'statements', source: 'import' }]);
  });

  it('reprocesses a file that previously failed', async () => {
    const scope = await scopeFor('owner');
    const input = { data: PDF, filename: null, source: 'upload' as const, userId: 'owner' };
    const failed = await importStatement(scope, env.FILES, input, fixture([]));
    expect(failed.status).toBe('failed');
    const ok = await importStatement(scope, env.FILES, input, fixture(airbank));
    expect(ok).toMatchObject({ status: 'imported', imported: 3 });
    const rows = await env.DB.prepare('SELECT status FROM statements').all();
    expect(rows.results).toEqual([{ status: 'imported' }]);
  });

  it('skips movements the account already has from another source and the same file twice', async () => {
    await env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount) VALUES
        ('old', 't1', 'a1', 'xlsx:1', '2026-11-05', 50000)`,
    ).run();
    const scope = await scopeFor('owner');
    const input = { data: PDF, filename: null, source: 'upload' as const, userId: 'owner' };
    const first = await importStatement(scope, env.FILES, input, fixture(airbank));
    expect(first).toMatchObject({ status: 'imported', imported: 2, skipped: 1 });
    const again = await importStatement(scope, env.FILES, input, fixture(airbank));
    expect(again.status).toBe('duplicate');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM transactions').first<{ n: number }>();
    expect(n!.n).toBe(3);
  });

  it('keeps a statement whose balances do not add up for review without importing', async () => {
    const broken = airbank.map((l) =>
      l.text.startsWith('Konečný zůstatek')
        ? L(1, l.y, [60, 'Konečný zůstatek:'], [206, '999,00'])
        : l,
    );
    const result = await importStatement(
      await scopeFor('owner'),
      env.FILES,
      { data: PDF, filename: null, source: 'upload', userId: 'owner' },
      fixture(broken),
    );
    expect(result.status).toBe('needs_review');
    expect(result.message).toContain('nesedí');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM transactions').first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it('nahraje výpis i přes rozdíl zůstatků jen s přesně přijatým rozdílem a nechá ho neověřený', async () => {
    const broken = airbank.map((l) =>
      l.text.startsWith('Konečný zůstatek')
        ? L(1, l.y, [60, 'Konečný zůstatek:'], [206, '999,00'])
        : l,
    );
    const scope = await scopeFor('owner');
    const pending = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'vypis.pdf', source: 'upload', userId: 'owner' },
      fixture(broken),
    );
    const row = await env.DB.prepare('SELECT id, balance_difference AS d FROM statements').first<{
      id: string;
      d: number;
    }>();
    expect(row!.d).not.toBe(0);

    const page = await (
      await app.request(`${BASE}/t/t1/vypisy`, { headers: { cookie: await cookie('owner') } }, env)
    ).text();
    expect(page).toContain(`action="/t/t1/vypisy/${row!.id}/rozdil"`);
    expect(page).toContain(`name="rozdil" value="${row!.d}"`);

    expect(
      await acceptStatementDifference(
        scope,
        env.FILES,
        undefined,
        'owner',
        row!.id,
        row!.d + 1,
        fixture(broken),
      ),
    ).toBeNull();
    const result = await acceptStatementDifference(
      scope,
      env.FILES,
      undefined,
      'owner',
      row!.id,
      row!.d,
      fixture(broken),
    );
    expect(pending.status).toBe('needs_review');
    expect(result).toMatchObject({ status: 'imported' });
    const st = await env.DB.prepare(
      'SELECT status, error, balance_difference AS d, change_set_id FROM statements',
    ).first<{ status: string; error: string; d: number; change_set_id: string }>();
    expect(st).toMatchObject({ status: 'imported', d: row!.d });
    expect(st!.error).toMatch(/^Nahráno i přes rozdíl zůstatků -?\d+\.\d{2} CZK$/);
    const cs = await env.DB.prepare('SELECT description FROM change_sets WHERE id = ?1')
      .bind(st!.change_set_id)
      .first<{ description: string }>();
    expect(cs!.description).toContain('nahráno i přes rozdíl');
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM transactions').first<{ n: number }>();
    expect(n!.n).toBeGreaterThan(0);
    expect(
      await acceptStatementDifference(
        scope,
        env.FILES,
        undefined,
        'owner',
        row!.id,
        row!.d,
        fixture(broken),
      ),
    ).toBeNull();
  });

  it('marks a statement of an unknown account for review and an unreadable one as failed', async () => {
    await env.DB.prepare("DELETE FROM accounts WHERE id = 'a1'").run();
    const scope = await scopeFor('owner');
    const unknown = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: null, source: 'upload', userId: 'owner' },
      fixture(airbank),
    );
    expect(unknown).toMatchObject({ status: 'needs_review' });
    expect(unknown.message).toContain('není v této rodině');

    const failed = await importStatement(scope, env.FILES, {
      data: minimalPdf([{ x: 1, y: 1, text: 'other' }]),
      filename: null,
      source: 'upload',
      userId: 'owner',
    });
    expect(failed.status).toBe('failed');
  });

  it('rejects files that are not PDFs and members without write access', async () => {
    await expect(
      importStatement(await scopeFor('owner'), env.FILES, {
        data: new TextEncoder().encode('hello'),
        filename: null,
        source: 'upload',
        userId: 'owner',
      }),
    ).rejects.toThrow(StatementInputError);
    await expect(
      importStatement(await scopeFor('member'), env.FILES, {
        data: PDF,
        filename: null,
        source: 'upload',
        userId: 'member',
      }),
    ).rejects.toThrow();
  });
});

describe('alreadyRecorded', () => {
  const tx = (bookedAt: string, amount: number) =>
    ({ bookedAt, amount }) as Parameters<typeof alreadyRecorded>[1][number];

  it('matches the same amount on the same day first, then within three days', () => {
    const a = tx('2026-11-30', 670);
    const b = tx('2026-11-30', -1000);
    const c = tx('2026-11-30', -1000);
    const d = tx('2026-11-20', 5);
    const matched = alreadyRecorded(
      [
        { booked_at: '2026-12-01', amount: 670 },
        { booked_at: '2026-11-30', amount: -1000 },
        { booked_at: '2026-11-25', amount: 5 },
      ],
      [a, b, c, d],
    );
    expect([...matched.keys()]).toEqual([b, a]);
  });

  it('matches by the bank transaction id and by the value date', () => {
    const card = {
      ...tx('2021-08-05', -1750),
      valueAt: '2021-08-01',
      bankTxId: '111',
    } as Parameters<typeof alreadyRecorded>[1][number];
    const atm = { ...tx('2022-06-05', -200), valueAt: '2022-05-30' } as Parameters<
      typeof alreadyRecorded
    >[1][number];
    const matched = alreadyRecorded(
      [
        { booked_at: '2021-07-30', amount: -1750, dedup_key: 'xlsx:acc:111' },
        { booked_at: '2022-05-30', amount: -200, dedup_key: 'xlsx:acc:222' },
      ],
      [card, atm],
    );
    expect(matched.get(card)?.dedup_key).toBe('xlsx:acc:111');
    expect(matched.get(atm)?.dedup_key).toBe('xlsx:acc:222');
  });
});

describe('statement pages', () => {
  it('shows the list and the upload form to the owner only', async () => {
    const owner = await app.request(
      `${BASE}/t/t1/vypisy`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    expect(owner.status).toBe(200);
    expect(await owner.text()).toContain('type="file"');
    const member = await app.request(
      `${BASE}/t/t1/vypisy`,
      { headers: { cookie: await cookie('member') } },
      env,
    );
    expect(member.status).toBe(200);
    expect(await member.text()).not.toContain('type="file"');
  });

  it('accepts an upload and redirects back with the result', async () => {
    const form = new FormData();
    form.append('file', new File([PDF], 'vypis.pdf', { type: 'application/pdf' }));
    const res = await app.request(
      `${BASE}/t/t1/vypisy`,
      {
        method: 'POST',
        body: form,
        headers: { cookie: await cookie('owner'), origin: BASE },
        redirect: 'manual',
      },
      env,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/vypisy');
    expect(flashOf(res)).toMatchObject({ k: 'upload_summary', n: { souboru: 1, chyba: 1 } });

    const member = await app.request(
      `${BASE}/t/t1/vypisy`,
      { method: 'POST', body: form, headers: { cookie: await cookie('member'), origin: BASE } },
      env,
    );
    expect(member.status).toBe(403);
  });

  it('accepts several files at once and summarizes them', async () => {
    const form = new FormData();
    form.append('file', new File([PDF], 'a.pdf', { type: 'application/pdf' }));
    form.append('file', new File([PDF], 'a-kopie.pdf', { type: 'application/pdf' }));
    form.append('file', new File(['ne'], 'poznamka.txt', { type: 'text/plain' }));
    const owner = await cookie('owner');
    const res = await app.request(
      `${BASE}/t/t1/vypisy`,
      { method: 'POST', body: form, headers: { cookie: owner, origin: BASE }, redirect: 'manual' },
      env,
    );
    expect(res.status).toBe(303);
    const location = res.headers.get('location')!;
    expect(location).toBe('/t/t1/vypisy');
    expect(flashOf(res)).toMatchObject({ n: { souboru: 3, chyba: 2 }, names: ['poznamka.txt'] });
    const page = await (
      await app.request(
        `${BASE}${location}`,
        { headers: { cookie: `${owner}; ${flashCookie(res)}` } },
        env,
      )
    ).text();
    expect(page).toContain('class="toast toast-warning"');
    expect(page).toContain(
      'Zpracováno souborů: 3. Nepřečtené: 2 (viz seznam). Odmítnuté (nepodporovaný formát nebo velikost): poznamka.txt.',
    );
    expect(page).toContain('multiple');
    expect(page).toContain('/assets/upload.js');

    const script = await app.request(`${BASE}/assets/upload.js`, {}, env);
    expect(script.headers.get('content-type')).toContain('javascript');
  });
});

describe('smazání nezpracovaného výpisu', () => {
  const post = async (id: string, user: string, confirm = true) => {
    const form = new FormData();
    if (confirm) form.append('potvrzeno', '1');
    return app.request(
      `${BASE}/t/t1/vypisy/${id}/smazat`,
      {
        method: 'POST',
        body: form,
        headers: { cookie: await cookie(user), origin: BASE },
        redirect: 'manual',
      },
      env,
    );
  };

  it('smaže výpis s chybou i jeho soubor, zapíše audit a e-mail už nehlásí ke kontrole', async () => {
    const scope = await scopeFor('owner');
    const failed = await importStatement(scope, env.FILES, {
      data: PDF,
      filename: 'nectelny.pdf',
      source: 'email',
      userId: 'owner',
    });
    expect(failed.status).toBe('failed');
    const st = await env.DB.prepare('SELECT r2_key, sha256 FROM statements WHERE id = ?1')
      .bind(failed.statementId)
      .first<{ r2_key: string; sha256: string }>();
    expect(await env.FILES.head(st!.r2_key)).not.toBeNull();
    await env.DB.prepare(
      `INSERT INTO inbound_emails (id, tenant_id, envelope_from, status, attachments, result)
       VALUES ('e1', 't1', 'banka@example.com', 'processed', 1, ?1)`,
    )
      .bind(
        JSON.stringify([
          {
            statementId: failed.statementId,
            sha256: st!.sha256,
            filename: 'nectelny.pdf',
            status: 'failed',
            imported: 0,
            skipped: 0,
            message: 'Výpis se nepodařilo přečíst',
          },
        ]),
      )
      .run();

    const page = await (
      await app.request(`${BASE}/t/t1/vypisy`, { headers: { cookie: await cookie('owner') } }, env)
    ).text();
    expect(page).toContain(`data-select-only="${failed.statementId}"`);
    expect(page).toContain(`name="id" value="${failed.statementId}" form="smazat-vybrane"`);
    expect(page).toContain('<dialog id="smazat-vypisy"');
    expect(page).toContain('action="/t/t1/vypisy/smazat"');

    expect((await post(failed.statementId, 'member')).status).toBe(403);
    const unconfirmed = await post(failed.statementId, 'owner', false);
    expect(flashOf(unconfirmed)).toMatchObject({ k: 'confirm_required' });
    expect(
      await env.DB.prepare('SELECT 1 FROM statements WHERE id = ?1')
        .bind(failed.statementId)
        .first(),
    ).not.toBeNull();

    const res = await post(failed.statementId, 'owner');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/vypisy');
    expect(flashOf(res)).toMatchObject({ k: 'statement_deleted' });
    expect(await env.DB.prepare('SELECT count(*) AS n FROM statements').first()).toEqual({ n: 0 });
    expect(await env.FILES.head(st!.r2_key)).toBeNull();
    const audit = await env.DB.prepare(
      "SELECT a.action, a.before, c.source, c.status FROM audit_log a JOIN change_sets c ON c.id = a.change_set_id WHERE a.entity = 'statements'",
    ).first<{ action: string; before: string; source: string; status: string }>();
    expect(audit).toMatchObject({ action: 'delete', source: 'ui', status: 'applied' });
    expect(JSON.parse(audit!.before)).toMatchObject({ status: 'failed', filename: 'nectelny.pdf' });
    const email = await env.DB.prepare("SELECT result FROM inbound_emails WHERE id = 'e1'").first<{
      result: string;
    }>();
    expect(JSON.parse(email!.result)).toEqual([
      expect.objectContaining({ sha256: st!.sha256, status: 'deleted', message: null }),
    ]);
    const emails = await (
      await app.request(`${BASE}/t/t1/emaily`, { headers: { cookie: await cookie('owner') } }, env)
    ).text();
    expect(emails).toContain('výpis smazán');

    expect(flashOf(await post(failed.statementId, 'owner'))).toMatchObject({
      k: 'statement_not_found',
    });
  });

  it('smaže výpis ke kontrole, ale nahraný výpis s pohyby nechá', async () => {
    await env.DB.prepare("DELETE FROM accounts WHERE id = 'a1'").run();
    const scope = await scopeFor('owner');
    const pending = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'vypis.pdf', source: 'upload', userId: 'owner' },
      fixture(airbank),
    );
    expect(pending.status).toBe('needs_review');
    expect(flashOf(await post(pending.statementId, 'owner'))).toMatchObject({
      k: 'statement_deleted',
    });

    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, number, bank_code) VALUES ('a1', 't1', 'Podnikatelský', '000000-1111111111', '9901')",
    ).run();
    const imported = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'vypis.pdf', source: 'upload', userId: 'owner' },
      fixture(airbank),
    );
    expect(imported.status).toBe('imported');
    const page = await (
      await app.request(`${BASE}/t/t1/vypisy`, { headers: { cookie: await cookie('owner') } }, env)
    ).text();
    expect(page).not.toContain(`data-select-only="${imported.statementId}"`);
    expect(page).not.toContain(`value="${imported.statementId}" form="smazat-vybrane"`);
    expect(flashOf(await post(imported.statementId, 'owner'))).toMatchObject({
      k: 'statement_processed',
    });

    // I výpis vrácený ke kontrole zůstane, když na něj odkazují zapsané pohyby.
    await env.DB.prepare(
      "UPDATE statements SET status = 'needs_review', change_set_id = NULL",
    ).run();
    expect(flashOf(await post(imported.statementId, 'owner'))).toMatchObject({
      k: 'statement_processed',
    });
    expect(
      await env.DB.prepare('SELECT 1 FROM statements WHERE id = ?1')
        .bind(imported.statementId)
        .first(),
    ).not.toBeNull();
    const r2 = await env.DB.prepare('SELECT r2_key FROM statements').first<{ r2_key: string }>();
    expect(await env.FILES.head(r2!.r2_key)).not.toBeNull();
  });
});

describe('hromadné smazání výpisů', () => {
  it('smaže vybrané nezpracované výpisy a nahraný ponechá', async () => {
    const scope = await scopeFor('owner');
    const a = await importStatement(scope, env.FILES, {
      data: minimalPdf([{ x: 1, y: 1, text: 'jeden' }]),
      filename: 'a.pdf',
      source: 'upload',
      userId: 'owner',
    });
    const b = await importStatement(scope, env.FILES, {
      data: minimalPdf([{ x: 1, y: 1, text: 'druhy' }]),
      filename: 'b.pdf',
      source: 'upload',
      userId: 'owner',
    });
    const imported = await importStatement(
      scope,
      env.FILES,
      { data: PDF, filename: 'c.pdf', source: 'upload', userId: 'owner' },
      fixture(airbank),
    );
    expect([a.status, b.status, imported.status]).toEqual(['failed', 'failed', 'imported']);
    const form = new URLSearchParams();
    form.append('potvrzeno', '1');
    for (const id of [a.statementId, b.statementId, imported.statementId]) form.append('id', id);
    const send = async (user: string, body: URLSearchParams) =>
      app.request(
        `${BASE}/t/t1/vypisy/smazat`,
        {
          method: 'POST',
          body,
          headers: { cookie: await cookie(user), origin: BASE },
          redirect: 'manual',
        },
        env,
      );
    expect((await send('member', form)).status).toBe(403);
    const unconfirmed = new URLSearchParams(form);
    unconfirmed.delete('potvrzeno');
    expect(flashOf(await send('owner', unconfirmed))).toMatchObject({ k: 'confirm_required' });
    const res = await send('owner', form);
    expect(res.status).toBe(303);
    expect(flashOf(res)).toMatchObject({
      k: 'statements_deleted',
      n: { smazano: 2, zpracovane: 1, nenalezene: 0 },
    });
    const left = await env.DB.prepare('SELECT id FROM statements').all<{ id: string }>();
    expect(left.results.map((r) => r.id)).toEqual([imported.statementId]);
  });
});

describe('schválení chybějícího účtu z výpisu', () => {
  it('předvyplní účet z výpisu ke kontrole, po přidání výpis nahraje', async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM accounts WHERE id = 'a1'"),
      env.DB.prepare("DELETE FROM persons WHERE tenant_id = 't1'"),
      env.DB.prepare(
        "INSERT INTO persons (id, tenant_id, name, user_id) VALUES ('po', 't1', 'Jan', 'owner')",
      ),
    ]);
    const pending = await importStatement(await scopeFor('owner'), env.FILES, {
      data: new TextEncoder().encode(RB_CSV),
      filename: 'rb.csv',
      source: 'upload',
      userId: 'owner',
    });
    expect(pending.status).toBe('needs_review');
    const headers = { cookie: await cookie('owner'), origin: BASE };

    const list = await (await app.request(`${BASE}/t/t1/vypisy`, { headers }, env)).text();
    expect(list).toContain(`/t/t1/ucty/novy?vypis=${pending.statementId}`);

    const form = await (
      await app.request(`${BASE}/t/t1/ucty/novy?vypis=${pending.statementId}`, { headers }, env)
    ).text();
    expect(form).toContain('name="number" value="1111111111"');
    expect(form).toContain('name="bank_code" value="9901"');
    expect(form).toContain('<option value="po" selected>');
    expect(form).toContain(`name="vypis" value="${pending.statementId}"`);

    const res = await app.request(
      `${BASE}/t/t1/ucty/novy`,
      {
        method: 'POST',
        headers,
        body: new URLSearchParams({
          vypis: pending.statementId,
          name: 'Raiffeisenbank',
          number: '1111111111',
          bank_code: '9901',
          kind: 'current',
          currency: 'CZK',
          owner_person_id: 'po',
          tracked: 'on',
        }),
      },
      env,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/vypisy');
    expect(flashOf(res)?.n).toEqual({ souboru: 1, nahrano: 1, nove: 1 });
    const st = await env.DB.prepare('SELECT status FROM statements').all<{ status: string }>();
    expect(st.results).toEqual([{ status: 'imported' }]);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM transactions').first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('účet Revolut z výpisu předvyplní jako běžný účet v měně výpisu', async () => {
    await env.DB.prepare(
      `INSERT INTO statements (tenant_id, id, r2_key, sha256, source, status, error, bank)
       VALUES ('t1', 'st-rev', 'statements/t1/x.pdf', 'x', 'upload', 'needs_review',
         'Účet XX00TEST00000000000001-EUR/REVOLUT není v této rodině evidovaný', 'revolut')`,
    ).run();
    const form = await (
      await app.request(
        `${BASE}/t/t1/ucty/novy?vypis=st-rev`,
        { headers: { cookie: await cookie('owner') } },
        env,
      )
    ).text();
    expect(form).toContain('name="number" value="XX00TEST00000000000001-EUR"');
    expect(form).toContain('name="bank_code" value="REVOLUT"');
    expect(form).toContain('name="iban" value="XX00TEST00000000000001"');
    expect(form).toContain('name="currency" value="EUR"');
    expect(form).toMatch(/<option value="current" selected>/);
  });

  it('výpis měnového podúčtu se stejným číslem čeká na vlastní účet v té měně', async () => {
    await env.DB.prepare("DELETE FROM accounts WHERE id = 'a3'").run();
    const pending = await importStatement(await scopeFor('owner'), env.FILES, {
      data: new TextEncoder().encode(RB_CSV.replace(';CZK;', ';EUR;')),
      filename: 'rb-eur.csv',
      source: 'upload',
      userId: 'owner',
    });
    expect(pending).toMatchObject({
      status: 'needs_review',
      message: 'Účet 1111111111/9901 v měně EUR není v této rodině evidovaný',
    });
    expect(missingAccountOf(pending.message)).toEqual({
      accountNumber: '1111111111/9901',
      number: '1111111111',
      bankCode: '9901',
      currency: 'EUR',
    });

    const headers = { cookie: await cookie('owner'), origin: BASE };
    const form = await (
      await app.request(`${BASE}/t/t1/ucty/novy?vypis=${pending.statementId}`, { headers }, env)
    ).text();
    expect(form).toContain('v měně EUR, který rodina zatím nemá');
    expect(form).toContain('name="currency" value="EUR"');

    const res = await app.request(
      `${BASE}/t/t1/ucty/novy`,
      {
        method: 'POST',
        headers,
        body: new URLSearchParams({
          vypis: pending.statementId,
          name: 'Podnikatelský EUR',
          number: '000000-1111111111',
          bank_code: '9901',
          kind: 'current',
          currency: 'EUR',
        }),
      },
      env,
    );
    expect(res.status).toBe(303);
    const created = await env.DB.prepare(
      "SELECT id FROM accounts WHERE tenant_id = 't1' AND currency = 'EUR'",
    ).first<{ id: string }>();
    const st = await env.DB.prepare('SELECT account_id, status FROM statements').all();
    expect(st.results).toEqual([{ account_id: created!.id, status: 'imported' }]);

    const czk = await importStatement(await scopeFor('owner'), env.FILES, {
      data: new TextEncoder().encode(RB_CSV),
      filename: 'rb.csv',
      source: 'upload',
      userId: 'owner',
    });
    expect(czk.status).toBe('imported');
    const czkRow = await env.DB.prepare('SELECT account_id FROM statements WHERE id = ?1')
      .bind(czk.statementId)
      .first();
    expect(czkRow).toEqual({ account_id: 'a1' });

    const again = await app.request(
      `${BASE}/t/t1/ucty/novy`,
      {
        method: 'POST',
        headers,
        body: new URLSearchParams({
          name: 'Další EUR',
          number: '000000-1111111111',
          bank_code: '9901',
          kind: 'current',
          currency: 'EUR',
        }),
      },
      env,
    );
    expect(await again.text()).toContain(
      'Účet s tímto číslem a měnou už je evidovaný („Podnikatelský EUR“)',
    );
  });

  it('výpis v cizí měně bez jakéhokoli účtu předvyplní nový účet v měně výpisu', async () => {
    await env.DB.prepare("DELETE FROM accounts WHERE id = 'a1'").run();
    const pending = await importStatement(await scopeFor('owner'), env.FILES, {
      data: new TextEncoder().encode(RB_CSV.replace(';CZK;', ';EUR;')),
      filename: 'rb-eur.csv',
      source: 'upload',
      userId: 'owner',
    });
    expect(pending.message).toBe('Účet 1111111111/9901 v měně EUR není v této rodině evidovaný');
    const form = await (
      await app.request(
        `${BASE}/t/t1/ucty/novy?vypis=${pending.statementId}`,
        { headers: { cookie: await cookie('owner') } },
        env,
      )
    ).text();
    expect(form).toContain('name="currency" value="EUR"');
  });

  it('nabízí schválení jen u výpisu, kterému chybí účet', async () => {
    const res = await app.request(
      `${BASE}/t/t1/ucty/novy?vypis=neexistuje`,
      { headers: { cookie: await cookie('owner') } },
      env,
    );
    const html = await res.text();
    expect(html).not.toContain('name="vypis"');
    expect(html).toContain('Přidat účet');
  });
});

it('přestaví naplněné staré ocenění bez ztráty dat/holdings a následně zachová PDF import i legacy MCP čtení', async () => {
  await env.DB.prepare('DROP VIEW investment_bank_legs').run();
  // Pozdější triggery (0034–0036) a tabulky (0038) odkazují na investiční tabulky; simulace stavu před 0019 je nemá.
  for (const trigger of [
    'loan_payment_claim_insert',
    'loan_payment_claim_update',
    'contract_payment_claim_insert',
    'contract_payment_claim_update',
    'guardianship_settlement_claim_insert',
    'guardianship_settlement_claim_update',
  ])
    await env.DB.prepare(`DROP TRIGGER ${trigger}`).run();
  for (const table of [
    'investment_costs',
    'investment_fee_rates',
    'investment_flows',
    'investment_mapping_rules',
    'investment_plans',
    'valuation_holdings',
    'valuations',
    'investment_products',
  ])
    await env.DB.prepare(`DROP TABLE ${table}`).run();
  for (const name of ['0009_valuations.sql', '0010_valuations_by_currency.sql']) {
    const m = env.TEST_MIGRATIONS.find((m) => m.name === name)!;
    await env.DB.batch(m.queries.map((q) => env.DB.prepare(q)));
  }
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO statements(id,tenant_id,account_id,r2_key,sha256,source,status) VALUES('old-statement','t1','amu','synthetic','synthetic','upload','imported')",
    ),
    env.DB.prepare(
      "INSERT INTO valuations(id,tenant_id,account_id,as_of,value,currency,cash,costs,source,statement_id,change_set_id,created_at) VALUES('czk','t1','amu','2025-01-31',12345,'CZK',0,NULL,'statement','old-statement','old-set','2025-02-01'),('usd','t1','amu','2025-01-31',6789,'USD',NULL,0,'statement','old-statement',NULL,'2025-02-01')",
    ),
    env.DB.prepare(
      "INSERT INTO valuation_holdings(tenant_id,valuation_id,position,name,isin,units,price,price_date,value) VALUES('t1','czk',0,'Testovací fond','CZ0000000001','1 234,560000','0,100000000000000001','2025-01-30',12345),('t1','usd',0,'Jiný fond',NULL,NULL,'','2025-01-31',6789)",
    ),
  ]);
  const columns =
    'id,tenant_id,account_id,as_of,value,currency,cash,costs,source,statement_id,change_set_id,created_at';
  const before = (await env.DB.prepare(`SELECT ${columns} FROM valuations ORDER BY id`).all())
    .results;
  const holdings = (
    await env.DB.prepare('SELECT * FROM valuation_holdings ORDER BY valuation_id').all()
  ).results;
  const migration = env.TEST_MIGRATIONS.find((m) => m.name === '0019_investment_evidence.sql')!;
  await env.DB.batch(migration.queries.map((q) => env.DB.prepare(q)));
  expect(
    (await env.DB.prepare(`SELECT ${columns} FROM valuations ORDER BY id`).all()).results,
  ).toEqual(before);
  expect(
    (await env.DB.prepare('SELECT * FROM valuation_holdings ORDER BY valuation_id').all()).results,
  ).toEqual(holdings);
  expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  await expect(
    env.DB.prepare(
      "INSERT INTO valuations(id,tenant_id,account_id,as_of,value,currency,source) VALUES('null','t1','amu','2025-02-01',NULL,'CZK','mcp')",
    ).run(),
  ).rejects.toThrow();
  const tenant = new TenantScope(env.DB, {
    tenantId: 't1',
    tenantName: 'Test',
    role: 'owner',
    modules: null,
  });
  const result = await importStatement(
    tenant,
    env.FILES,
    {
      data: minimalPdf([{ x: 1, y: 1, text: 'synthetic' }]),
      filename: 'amundi.pdf',
      source: 'upload',
      userId: 'owner',
    },
    async () => amundi,
  );
  expect(result.status).toBe('imported');
  const context = { tenant, userId: 'owner', connectionId: 'test' };
  const valuations = (await listValuations.run({}, context)) as { items: unknown[] };
  expect(valuations.items).toHaveLength(4);
  const oldHoldings = (await listValuationHoldings.run({ valuationId: 'czk' }, context)) as {
    items: { units: string; price: string }[];
  };
  expect(oldHoldings.items[0]).toMatchObject({
    units: '1 234,560000',
    price: '0,100000000000000001',
  });
  expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
});
