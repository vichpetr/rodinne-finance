import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { proposeGuardianship } from '../src/guardianship/domain';
import { loadReport } from '../src/guardianship/read';
import type { GuardianshipOp } from '../src/guardianship/schema';
import { GUARDIANSHIP_TOOLS } from '../src/guardianship/tools';
import { decideApproved } from '../src/mcp/approved-changes';
import { pairInternalTransfers } from '../src/pairing';
import { readSaveSnapshot, saveTransaction, SaveError } from '../src/transaction-save';
import { maskAccounts } from '../src/mcp/mask';
import { ToolError, type ToolContext } from '../src/mcp/tools';
import { TenantAccessError, TenantScope, type Module } from '../src/tenancy';

const BASE = 'https://finance.example';
const scope = (
  tenantId = 't1',
  role: 'owner' | 'member' | 'guest' = 'owner',
  modules: Module[] | null = null,
) => new TenantScope(env.DB, { tenantId, tenantName: tenantId, role, modules });

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}
const get = async (path: string, user = 'owner') =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (path: string, form: Record<string, string>, user = 'owner') =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>())!.n;
const html = async (res: Response) =>
  (await res.text())
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/[\u00a0\u202f]/g, ' ');

async function apply(operations: GuardianshipOp[], s = scope()) {
  const id = await proposeGuardianship(s, 'owner', { reason: 'test', operations });
  await decideApproved(s, id, 'owner', 'apply', 'ui');
  return id;
}

async function tx(
  id: string,
  date: string,
  amount: number,
  patch: { account?: string; tenant?: string; type?: string | null; category?: string | null } = {},
) {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, type, category_id, counterparty_name)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, 'CZK', ?6, ?7, 'Syntetický obchod')`,
  )
    .bind(
      id,
      patch.tenant ?? 't1',
      patch.account ?? 't1-b',
      date,
      amount,
      patch.type === undefined ? 'expense' : patch.type,
      patch.category === undefined ? null : patch.category,
    )
    .run();
}

async function statement(
  id: string,
  from: string,
  to: string,
  opening: number,
  closing: number,
  status = 'imported',
) {
  await env.DB.prepare(
    `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, period_from, period_to,
      opening_balance, closing_balance, status, balance_difference, processed_at)
     VALUES (?1, 't1', 't1-b', ?1, ?1, 'upload', ?2, ?3, ?4, ?5, ?6, 0, ?3)`,
  )
    .bind(id, from, to, opening, closing, status)
    .run();
}

const ENABLE: GuardianshipOp = { kind: 'set_settings', enabled: true, caseRef: 'Sp 0/2025' };
const COST = (
  patch: Partial<Extract<GuardianshipOp, { kind: 'set_cost' }>> = {},
): GuardianshipOp => ({
  kind: 'set_cost',
  costId: 'c1',
  incurredOn: '2025-10-01',
  purpose: 'Léky',
  costKind: 'cost',
  amountMinor: 100_000,
  currency: 'CZK',
  payer: 'Opatrovník',
  sourceRef: 'účtenka 1',
  ...patch,
});

beforeEach(async () => {
  for (const t of [
    'guardianship_allocations',
    'guardianship_settlements',
    'guardianship_costs',
    'guardianship_line_mappings',
    'guardianship_lines',
    'guardianship_narratives',
    'guardianship_settings',
    'transaction_save_receipts',
    'contract_payments',
    'contracts',
    'cash_entries',
    'audit_log',
    'change_sets',
    'transactions',
    'statements',
    'categories',
    'documents',
    'document_uploads',
    'accounts',
    'persons',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('guest', 'g@example.com'), ('other', 'x@example.com')`,
    ),
    env.DB.prepare(
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Opatrovanec'), ('t2', 'Opatrovník')",
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["transactions"]'),
        ('t2', 'owner', 'owner', NULL), ('t2', 'other', 'member', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind, currency) VALUES
        ('t1-b', 't1', 'Účet opatrovance', '0000', '000000-1111111112', 'current', 'CZK'),
        ('t1-s', 't1', 'Spořicí', '0000', '000000-1111111113', 'savings', 'CZK'),
        ('t2-b', 't2', 'Účet opatrovníka', '0000', '000000-2222222222', 'current', 'CZK')`,
    ),
    env.DB.prepare(
      `INSERT INTO categories (id, tenant_id, name, kind) VALUES ('cat-pension', 't1', 'Důchod', 'income'),
        ('cat-care', 't1', 'Péče', 'expense'), ('cat-food', 't1', 'Strava', 'expense'),
        ('cat-x', 't2', 'Cizí', 'expense')`,
    ),
  ]);
});

describe('evidence přes schválené sady', () => {
  it('bez zapnutí nic; návrh nic nezapíše, schválení s auditem, vrácení vše odebere', async () => {
    await expect(
      proposeGuardianship(scope(), 'owner', { reason: 'x', operations: [COST()] }),
    ).rejects.toThrow(/není v této domácnosti zapnuté/);
    const id = await proposeGuardianship(scope(), 'owner', {
      reason: 'zapnutí a náklad',
      operations: [ENABLE, COST()],
    });
    expect(await count('SELECT count(*) AS n FROM guardianship_costs')).toBe(0);
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    expect(await count('SELECT count(*) AS n FROM guardianship_costs')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM audit_log WHERE change_set_id = ?1', id)).toBe(2);
    await decideApproved(scope(), id, 'owner', 'revert', 'ui');
    expect(await count('SELECT count(*) AS n FROM guardianship_costs')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM guardianship_settings')).toBe(0);
  });

  it('jen aktuální vlastník čte i navrhuje; člen ani host ne', async () => {
    await apply([ENABLE]);
    for (const s of [scope('t1', 'member'), scope('t1', 'guest', ['transactions'])]) {
      await expect(
        proposeGuardianship(s, 'member', { reason: 'x', operations: [COST()] }),
      ).rejects.toBeInstanceOf(TenantAccessError);
      await expect(loadReport(s, 2025, '2025-12-31', '2026-01-01')).rejects.toBeInstanceOf(
        TenantAccessError,
      );
    }
    expect((await get('/t/t1/opatrovnictvi/2025', 'member')).status).toBe(403);
    expect((await get('/t/t1/opatrovnictvi', 'guest')).status).toBe(403);
    expect(await html(await get('/t/t1/', 'member'))).not.toContain('/opatrovnictvi');
  });

  it('pohyb, osoba, doklad ani kategorie jiné rodiny se nepřijmou', async () => {
    await apply([ENABLE, { kind: 'set_line', lineId: 'L', lineKind: 'expense', name: 'Péče' }]);
    await tx('foreign', '2025-05-01', -500, { tenant: 't2', account: 't2-b' });
    for (const op of [
      { kind: 'link_settlement', settlementId: 's', transactionId: 'foreign' },
      { kind: 'map_category', mappingId: 'm', lineId: 'L', categoryId: 'cat-x' },
      COST({ documentId: 'nope' }),
    ] as GuardianshipOp[])
      await expect(
        proposeGuardianship(scope(), 'owner', { reason: 'x', operations: [op] }),
      ).rejects.toThrow(/neexistující, cizí/);
  });

  it('mapování jen kategorie stejného druhu a nejvýš jednou', async () => {
    await apply([
      ENABLE,
      { kind: 'set_line', lineId: 'L', lineKind: 'expense', name: 'Péče' },
      { kind: 'map_category', mappingId: 'm1', lineId: 'L', categoryId: 'cat-care' },
    ]);
    await expect(
      apply([{ kind: 'map_category', mappingId: 'm2', lineId: 'L', categoryId: 'cat-pension' }]),
    ).rejects.toThrow(/stejného druhu/);
    await expect(
      apply([{ kind: 'map_category', mappingId: 'm3', lineId: 'L', categoryId: 'cat-care' }]),
    ).rejects.toThrow(/už je namapovaná/);
    await expect(
      env.DB.prepare(
        "INSERT INTO guardianship_line_mappings (tenant_id, id, line_id, category_id) VALUES ('t1', 'z', 'L', 'cat-pension')",
      ).run(),
    ).rejects.toThrow(/kind mismatch/);
  });
});

describe('dorovnání a částečné proplacení', () => {
  beforeEach(async () => {
    await apply([ENABLE, COST()]);
    await tx('pay1', '2025-11-30', -60_000);
    await tx('pay2', '2026-02-01', -40_000);
  });

  it('částečné a meziroční proplacení: náklad v roce vzniku, proplacení jinde se nezapočte jako výdaj', async () => {
    await apply([
      { kind: 'link_settlement', settlementId: 's1', transactionId: 'pay1' },
      {
        kind: 'allocate',
        allocationId: 'a1',
        settlementId: 's1',
        costId: 'c1',
        amountMinor: 60_000,
      },
    ]);
    await apply([
      { kind: 'link_settlement', settlementId: 's2', transactionId: 'pay2' },
      {
        kind: 'allocate',
        allocationId: 'a2',
        settlementId: 's2',
        costId: 'c1',
        amountMinor: 40_000,
      },
    ]);
    const y2025 = (await loadReport(scope(), 2025, '2025-12-31', '2026-12-15')).report;
    expect(
      y2025.costs.map((c) => [c.reimbursedMinor, c.openMinor, c.reimbursedLaterMinor]),
    ).toEqual([[60_000, 40_000, 40_000]]);
    expect(y2025.totals.expense).toEqual([
      { currency: 'CZK', amountMinor: 100_000, czkMinor: 100_000 },
    ]);
    const y2026 = (await loadReport(scope(), 2026, '2026-12-15', '2026-12-15')).report;
    expect(y2026.costs).toEqual([]);
    expect(y2026.totals.expense).toEqual([]);
    expect(y2026.otherPeriodReimbursements.map((o) => [o.costId, o.signedMinor])).toEqual([
      ['c1', 40_000],
    ]);
  });

  it('jeden pohyb jednou i při souběžných schváleních; přeplacení hlídá trigger', async () => {
    const first = await proposeGuardianship(scope(), 'owner', {
      reason: 'a',
      operations: [{ kind: 'link_settlement', settlementId: 'sa', transactionId: 'pay1' }],
    });
    const second = await proposeGuardianship(scope(), 'owner', {
      reason: 'b',
      operations: [{ kind: 'link_settlement', settlementId: 'sb', transactionId: 'pay1' }],
    });
    await decideApproved(scope(), first, 'owner', 'apply', 'ui');
    await expect(decideApproved(scope(), second, 'owner', 'apply', 'ui')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('SELECT count(*) AS n FROM guardianship_settlements')).toBe(1);

    await tx('pay3', '2025-12-01', -90_000);
    await apply([{ kind: 'link_settlement', settlementId: 'sc', transactionId: 'pay3' }]);
    const x = await proposeGuardianship(scope(), 'owner', {
      reason: 'x',
      operations: [
        {
          kind: 'allocate',
          allocationId: 'x1',
          settlementId: 'sa',
          costId: 'c1',
          amountMinor: 60_000,
        },
      ],
    });
    const y = await proposeGuardianship(scope(), 'owner', {
      reason: 'y',
      operations: [
        {
          kind: 'allocate',
          allocationId: 'y1',
          settlementId: 'sc',
          costId: 'c1',
          amountMinor: 50_000,
        },
      ],
    });
    await decideApproved(scope(), x, 'owner', 'apply', 'ui');
    await expect(decideApproved(scope(), y, 'owner', 'apply', 'ui')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('SELECT coalesce(sum(amount), 0) AS n FROM guardianship_allocations')).toBe(
      60_000,
    );
    await expect(
      apply([
        { kind: 'allocate', allocationId: 'z', settlementId: 'sa', costId: 'c1', amountMinor: 1 },
      ]),
    ).rejects.toThrow(/přesahuje nepřiřazenou část/);
  });

  it('pohyb dorovnání nejde použít jako úhradu smlouvy a naopak; vlastní převod není dorovnání', async () => {
    await apply([{ kind: 'link_settlement', settlementId: 's1', transactionId: 'pay1' }]);
    await env.DB.prepare(
      "INSERT INTO contracts (tenant_id, id, name, kind, provider, currency, source_ref) VALUES ('t1', 'k', 'Smlouva', 'other', 'Poskytovatel', 'CZK', 'zdroj')",
    ).run();
    await expect(
      env.DB.prepare(
        "INSERT INTO contract_payments (tenant_id, id, contract_id, due_on, transaction_id, account_id, paid_on, amount) VALUES ('t1', 'cp', 'k', '2025-11-30', 'pay1', 't1-b', '2025-11-30', 60000)",
      ).run(),
    ).rejects.toThrow(/already claimed/);
    await tx('own', '2025-06-01', -1_000, { type: 'internal_transfer' });
    await expect(
      apply([{ kind: 'link_settlement', settlementId: 's2', transactionId: 'own' }]),
    ).rejects.toThrow(/Vlastní převod/);
    await expect(
      env.DB.prepare(
        "INSERT INTO guardianship_settlements (tenant_id, id, transaction_id, account_id, paid_on, amount, currency) VALUES ('t1', 'raw', 'own', 't1-b', '2025-06-01', -1000, 'CZK')",
      ).run(),
    ).rejects.toThrow(/does not match/);
  });

  it('vrácení přiřazení po změně měny nákladu se odmítne ve stejné dávce', async () => {
    await apply([
      { kind: 'link_settlement', settlementId: 's1', transactionId: 'pay1' },
      {
        kind: 'allocate',
        allocationId: 'a1',
        settlementId: 's1',
        costId: 'c1',
        amountMinor: 10_000,
      },
    ]);
    await expect(apply([COST({ currency: 'EUR' })])).rejects.toThrow(/Měnu nákladu/);
    const removal = await apply([{ kind: 'unallocate', allocationId: 'a1' }]);
    await apply([COST({ currency: 'EUR' })]);
    await expect(decideApproved(scope(), removal, 'owner', 'revert', 'ui')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('SELECT count(*) AS n FROM guardianship_allocations')).toBe(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM change_sets WHERE id = ?1 AND status = 'applied'",
        removal,
      ),
    ).toBe(1);
  });
});

describe('meze proplacení a změny pohybu s dorovnáním', () => {
  beforeEach(async () => {
    await apply([ENABLE, COST()]);
    await tx('big', '2025-10-05', -100_000);
    await tx('ref', '2025-10-10', 50_000, { type: 'income' });
    await tx('pay1', '2025-11-30', -60_000);
  });
  const allocate = (allocationId: string, settlementId: string, amountMinor: number) =>
    ({ kind: 'allocate', allocationId, settlementId, costId: 'c1', amountMinor }) as const;

  it('odebrání vratky ani odpojení nesmí nechat proplaceno nad částkou nákladu; dávky i vrácení drží meze', async () => {
    await apply([
      { kind: 'link_settlement', settlementId: 's-big', transactionId: 'big' },
      { kind: 'link_settlement', settlementId: 's-ref', transactionId: 'ref' },
      { kind: 'link_settlement', settlementId: 's-1', transactionId: 'pay1' },
      allocate('a-big', 's-big', 100_000),
      allocate('a-ref', 's-ref', 50_000),
      allocate('a-1', 's-1', 50_000),
    ]);
    await expect(apply([{ kind: 'unallocate', allocationId: 'a-ref' }])).rejects.toThrow(
      /Proplaceno by přesáhlo/,
    );
    await expect(apply([{ kind: 'unlink_settlement', settlementId: 's-ref' }])).rejects.toThrow(
      /Proplaceno by přesáhlo/,
    );
    await expect(
      env.DB.prepare("DELETE FROM guardianship_allocations WHERE id = 'a-ref'").run(),
    ).rejects.toThrow(/over-reimbursed/);
    await expect(
      env.DB.prepare("UPDATE guardianship_allocations SET amount = 10000 WHERE id = 'a-ref'").run(),
    ).rejects.toThrow(/over-reimbursed/);
    await expect(
      apply([
        { kind: 'unallocate', allocationId: 'a-ref' },
        { kind: 'unallocate', allocationId: 'a-1' },
      ]),
    ).rejects.toThrow(/Proplaceno by přesáhlo/);
    const both = await apply([
      { kind: 'unallocate', allocationId: 'a-1' },
      { kind: 'unallocate', allocationId: 'a-ref' },
    ]);
    expect(await count('SELECT count(*) AS n FROM guardianship_allocations')).toBe(1);
    await decideApproved(scope(), both, 'owner', 'revert', 'ui');
    expect(await count('SELECT count(*) AS n FROM guardianship_allocations')).toBe(3);
    await expect(
      env.DB.prepare("UPDATE guardianship_costs SET amount = 90000 WHERE id = 'c1'").run(),
    ).rejects.toThrow(/over-reimbursed/);
  });

  it('autosave nepřeklasifikuje pohyb s dorovnáním na vlastní převod a vrátí českou chybu', async () => {
    await env.DB.prepare(
      "INSERT INTO categories (id, tenant_id, name, kind) VALUES ('cat-transfer', 't1', 'Převod', 'transfer')",
    ).run();
    await apply([{ kind: 'link_settlement', settlementId: 's-1', transactionId: 'pay1' }]);
    const base = (await readSaveSnapshot(scope(), 'pay1'))!;
    const h = Date.now().toString(16).padStart(12, '0');
    const requestId = `${h.slice(0, 8)}-${h.slice(8)}-7000-8000-000000000001`;
    const error = await saveTransaction(scope(), 'owner', 'pay1', {
      requestId,
      userId: 'owner',
      base,
      patch: { category_id: 'cat-transfer' },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SaveError);
    expect((error as SaveError).status).toBe(409);
    expect((error as SaveError).message).toMatch(/dorovnáním opatrovnictví/);
    expect(await readSaveSnapshot(scope(), 'pay1')).toMatchObject({
      type: 'expense',
      category_id: null,
    });
    await expect(
      env.DB.prepare("UPDATE transactions SET amount = -1 WHERE id = 'pay1'").run(),
    ).rejects.toThrow(/guardianship settlement/);
  });

  it('párování vlastních převodů pohyb s dorovnáním vynechá', async () => {
    await apply([{ kind: 'link_settlement', settlementId: 's-1', transactionId: 'pay1' }]);
    await tx('in1', '2025-11-30', 60_000, { account: 't1-s', type: 'income' });
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE transactions SET counterparty_account = '000000-1111111113/0000' WHERE id = 'pay1'",
      ),
      env.DB.prepare(
        "UPDATE transactions SET counterparty_account = '000000-1111111112/0000' WHERE id = 'in1'",
      ),
    ]);
    await pairInternalTransfers(scope(), 'owner');
    const types = await env.DB.prepare(
      "SELECT id, type FROM transactions WHERE id IN ('pay1', 'in1') ORDER BY id",
    ).all<{ id: string; type: string }>();
    expect(types.results).toEqual([
      { id: 'in1', type: 'internal_transfer' },
      { id: 'pay1', type: 'expense' },
    ]);
    expect(await count('SELECT count(*) AS n FROM guardianship_settlements')).toBe(1);
  });

  it('CSV částky podle desetinných míst měny (JPY bez, KWD tři)', async () => {
    await apply([
      COST({ costId: 'cj', currency: 'JPY', amountMinor: 1_000, purpose: 'Jenová' }),
      COST({ costId: 'ck', currency: 'KWD', amountMinor: 1_234, purpose: 'Dinárová' }),
    ]);
    const text = await (await get('/t/t1/opatrovnictvi/2025/export.csv')).text();
    expect(text).toContain('naklad_opatrovnika;Jenová;2025-10-01;JPY;1000;;cj;');
    expect(text).toContain('proplaceno 0, zbývá 1000');
    expect(text).toContain('naklad_opatrovnika;Dinárová;2025-10-01;KWD;1,234;;ck;');
    expect(text).toContain('proplaceno 0,000, zbývá 1,234');
    expect(text).toContain('naklad_opatrovnika;Léky;2025-10-01;CZK;1000,00;1000,00;c1;');
  });
});

describe('výběr pohybu pro dorovnání', () => {
  it('500 lednových pohybů nezakryje prosincové proplacení: filtr, hledání i stránkování', async () => {
    await apply([ENABLE]);
    const insert = env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, type, counterparty_name)
       VALUES (?1, 't1', 't1-b', ?1, ?2, ?3, 'CZK', 'expense', 'Syntetický obchod')`,
    );
    await env.DB.batch(
      Array.from({ length: 500 }, (_, i) =>
        insert.bind(`jan${String(i).padStart(3, '0')}`, '2025-01-15', -(1_000 + i)),
      ),
    );
    await env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, type, counterparty_name)
       VALUES ('dec1', 't1', 't1-b', 'dec1', '2025-12-20', -123456, 'CZK', 'expense', 'Opatrovník proplacení')`,
    ).run();
    const option = 'value="dec1"';
    const first = await html(await get('/t/t1/opatrovnictvi/2025'));
    expect(first).not.toContain(option);
    expect(first).toContain(
      'Zobrazeno 1–100 z 501 pohybů (strana 1 z 6). Zužte filtr podle měsíce, textu či částky, nebo listujte:',
    );
    expect(first).toContain('href="/t/t1/opatrovnictvi/2025?ps=2#dorovnani"');
    const last = await html(await get('/t/t1/opatrovnictvi/2025?ps=6'));
    expect(last).toContain(option);
    expect(last).toContain('Zobrazeno 501–501 z 501 pohybů (strana 6 z 6)');
    for (const query of ['pm=2025-12', 'ph=1234,56', 'ph=1%20234', 'ph=proplacen%C3%AD']) {
      const page = await html(await get(`/t/t1/opatrovnictvi/2025?${query}`));
      expect(page, query).toContain(option);
      expect(page, query).toContain('Nabízeno 1 z 501 volných pohybů roku (filtr).');
    }
    const res = await post('/t/t1/opatrovnictvi/dorovnani', {
      rok: '2025',
      pohyb: 'dec1',
      duvod: 'Dorovnání',
    });
    expect(res.status).toBe(303);
    const id = res.headers.get('location')!.split('/').pop()!;
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    expect(
      await count(
        "SELECT count(*) AS n FROM guardianship_settlements WHERE transaction_id = 'dec1'",
      ),
    ).toBe(1);
  });
});

describe('roční podklad', () => {
  beforeEach(async () => {
    await apply([
      ENABLE,
      { kind: 'set_line', lineId: 'L-in', lineKind: 'income', name: 'Důchod' },
      { kind: 'set_line', lineId: 'L-care', lineKind: 'expense', name: 'Péče a léky', sort: 1 },
      { kind: 'map_category', mappingId: 'm1', lineId: 'L-in', categoryId: 'cat-pension' },
      { kind: 'map_category', mappingId: 'm2', lineId: 'L-care', categoryId: 'cat-care' },
      COST({ lineId: 'L-care', purpose: 'Léky 000000-1234567890/0100' }),
      {
        kind: 'set_narrative',
        narrativeId: 'n1',
        year: 2025,
        title: 'Bydlení',
        body: 'Text doplněný vlastníkem.',
      },
    ]);
    await statement('st1', '2025-01-01', '2025-12-31', 500_000, 520_000);
    await tx('in1', '2025-02-28', 30_000, { type: 'income', category: 'cat-pension' });
    await tx('out1', '2025-03-01', -5_000, { type: 'expense', category: 'cat-care' });
    await tx('mv1', '2025-04-01', -5_000, { type: 'internal_transfer' });
    await tx('mv2', '2025-04-01', 5_000, { type: 'internal_transfer', account: 't1-s' });
    await tx('t2-x', '2025-05-01', -999_999, { tenant: 't2', account: 't2-b' });
  });

  it('součty po řádcích, vlastní převody mimo, chybějící výpis účtu je neúplnost, data jiné rodiny ne', async () => {
    const r = (await loadReport(scope(), 2025, '2025-12-31', '2026-12-15')).report;
    expect(r.income).toEqual([
      expect.objectContaining({
        name: 'Důchod',
        total: [{ currency: 'CZK', amountMinor: 30_000, czkMinor: 30_000 }],
        transactions: ['in1'],
      }),
    ]);
    expect(r.expense.map((l) => [l.name, l.bank, l.guardian])).toEqual([
      [
        'Péče a léky',
        [{ currency: 'CZK', amountMinor: 5_000, czkMinor: 5_000 }],
        [{ currency: 'CZK', amountMinor: 100_000, czkMinor: 100_000 }],
      ],
    ]);
    expect(r.transfers.count).toBe(2);
    const main = r.accounts.find((a) => a.id === 't1-b')!;
    expect(main.continuity).toEqual({ state: 'ok', movementsMinor: 20_000, differenceMinor: 0 });
    expect(r.accounts.find((a) => a.id === 't1-s')!.opening.state).toBe('missing');
    expect(r.complete).toBe(false);
    expect(r.gaps.map((g) => g.code)).toEqual([
      'statement_coverage',
      'balance_missing',
      'balance_missing',
    ]);
    expect(r.gaps[0]!.message).toBe(
      'Účet Spořicí: výpisy nepokrývají 01. 01. 2025 až 31. 12. 2025; pohyby ani zůstatky za toto období nejsou doložené.',
    );
    expect(JSON.stringify(r)).not.toContain('t2-x');
  });

  it('období doložené jen výpisem ke kontrole nebo neúspěšným výpisem není pokryté', async () => {
    await env.DB.prepare("DELETE FROM statements WHERE id = 'st1'").run();
    await statement('jan', '2025-01-01', '2025-01-31', 500_000, 500_000);
    await statement('pend', '2025-02-01', '2025-11-30', 500_000, 520_000, 'needs_review');
    await statement('dec', '2025-12-01', '2025-12-31', 520_000, 520_000);
    const main = (r: Awaited<ReturnType<typeof loadReport>>['report']) =>
      r.gaps.filter((g) => g.message.startsWith('Účet Účet opatrovance'));
    const r = (await loadReport(scope(), 2025, '2025-12-31', '2026-12-15')).report;
    expect(r.accounts.find((a) => a.id === 't1-b')!.continuity.state).toBe('ok');
    expect(main(r)).toEqual([
      {
        code: 'statement_pending',
        blocking: true,
        message:
          'Účet Účet opatrovance: výpis čeká na kontrolu za 01. 02. 2025 až 30. 11. 2025; jeho pohyby nejsou naimportované, období není doložené.',
        refs: ['pend'],
      },
    ]);
    await env.DB.prepare("UPDATE statements SET status = 'failed' WHERE id = 'pend'").run();
    const failed = (await loadReport(scope(), 2025, '2025-12-31', '2026-12-15')).report;
    expect(main(failed).map((g) => g.code)).toEqual(['statement_coverage']);
    expect(main(failed)[0]!.message).toContain('01. 02. 2025 až 30. 11. 2025');
  });

  it('cizí měna bez kurzu: součet v původní měně platí, přepočet na Kč je neznámý, ne nula', async () => {
    await env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk, type, category_id)
       VALUES ('eur1', 't1', 't1-b', 'eur1', '2025-07-01', -1000, 'EUR', NULL, 'expense', 'cat-care'),
              ('eur2', 't1', 't1-b', 'eur2', '2025-07-02', -500, 'EUR', -12500, 'expense', 'cat-care')`,
    ).run();
    const r = (await loadReport(scope(), 2025, '2025-12-31', '2026-12-15')).report;
    expect(r.expense[0]!.bank).toEqual([
      { currency: 'CZK', amountMinor: 5_000, czkMinor: 5_000 },
      { currency: 'EUR', amountMinor: 1_500, czkMinor: null },
    ]);
    expect(r.gaps.find((g) => g.code === 'fx_missing')).toMatchObject({ blocking: true });
    expect(r.complete).toBe(false);
    expect(r.gaps.find((g) => g.code === 'account_currency')).toMatchObject({
      blocking: true,
      refs: ['eur1', 'eur2'],
    });
  });

  it('MCP podklad: jen vlastník, přesné maskování textu nákladu', async () => {
    const tool = GUARDIANSHIP_TOOLS.find((t) => t.name === 'get_guardianship_report')!;
    const ctx = (s: TenantScope): ToolContext => ({
      tenant: s,
      userId: 'owner',
      connectionId: 'c',
    });
    const out = maskAccounts(await tool.run({ year: 2025 }, ctx(scope()))) as {
      notice: string;
      costs: { purpose: string }[];
      caseRef: string;
      narratives: { body: string }[];
    };
    expect(out.notice).toContain('návrh k přepsání');
    expect(out.costs[0]!.purpose).toBe('Léky ****7890/0100');
    expect(out.caseRef).toBe('Sp 0/2025');
    expect(out.narratives).toEqual([
      { id: 'n1', title: 'Bydlení', body: 'Text doplněný vlastníkem.' },
    ]);
    await expect(tool.run({ year: 2025 }, ctx(scope('t1', 'member')))).rejects.toBeInstanceOf(
      TenantAccessError,
    );
    await expect(tool.run({ year: 2025 }, ctx(scope('t2')))).rejects.toThrow(/není v této/);
    const propose = GUARDIANSHIP_TOOLS.find((t) => t.name === 'propose_guardianship_changes')!;
    const preview = (await propose.run(
      { reason: 'mcp', operations: [COST({ costId: 'c2', amountMinor: 1 })] },
      ctx(scope()),
    )) as { status: string; requiresExplicitConfirmation: boolean };
    expect(preview).toMatchObject({ status: 'proposed', requiresExplicitConfirmation: true });
    expect(await count("SELECT count(*) AS n FROM guardianship_costs WHERE id = 'c2'")).toBe(0);
  });

  it('česká tisknutelná stránka se zdrojovými řádky a CSV export', async () => {
    const page = await html(await get('/t/t1/opatrovnictvi/2025'));
    expect(page).toContain('Podklad k ročnímu vyúčtování opatrovnictví – 2025');
    expect(page).toContain('Podklad – návrh k přepsání. Není ověřeným soudním formulářem');
    expect(page).toContain('Neúplný nebo neověřený podklad k 31. 12. 2025');
    expect(page).toContain('/t/t1/pohyby?id=in1');
    expect(page).toContain('href="#naklad-c1"');
    expect(page).toContain('Spisová značka: Sp 0/2025');
    expect(page).toContain('Text doplněný vlastníkem.');
    expect(page).toContain('class="guardianship-report"');
    expect(page).not.toContain('999');
    const csv = await get('/t/t1/opatrovnictvi/2025/export.csv');
    expect(csv.headers.get('content-type')).toContain('text/csv');
    const text = await csv.text();
    expect(text).toContain('prijmy;Důchod;;CZK;300,00;300,00;in1;z účtů');
    expect(text).toContain('vydaje;Péče a léky;;CZK;1000,00;1000,00;c1;hrazeno opatrovníkem');
    expect(text).toContain(
      'upozorneni;"Podklad – návrh k přepsání. Není ověřeným soudním formulářem ani podaným vyúčtováním; nic se neodesílá."',
    );
    expect((await get('/t/t1/opatrovnictvi/2025/export.csv', 'member')).status).toBe(403);
  });

  it('formulář vytvoří jen návrh ke schválení', async () => {
    const res = await post('/t/t1/opatrovnictvi/naklady', {
      rok: '2025',
      datum: '2025-06-01',
      ucel: 'Doprava k lékaři',
      druh: 'travel',
      castka: '250,50',
      mena: 'CZK',
      platce: 'Opatrovník',
      zdroj: 'schválená náhrada dle dokladu',
      duvod: 'Cestovní náhrada',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/^\/t\/t1\/zmeny\//);
    const id = res.headers.get('location')!.split('/').pop()!;
    expect(await count('SELECT count(*) AS n FROM guardianship_costs')).toBe(1);
    const preview = await html(await get(`/t/t1/zmeny/${id}`));
    expect(preview).toContain('Náklad hrazený opatrovníkem');
    expect(preview).toContain('Cestovní náhrada (doložená částka)');
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    expect(
      await env.DB.prepare(
        "SELECT amount, kind FROM guardianship_costs WHERE purpose = 'Doprava k lékaři'",
      ).first(),
    ).toEqual({ amount: 25_050, kind: 'travel' });
    expect(
      (await post('/t/t1/opatrovnictvi/naklady', { rok: '2025', datum: 'x' }, 'member')).status,
    ).toBe(403);
  });
});
