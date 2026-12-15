import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { addDays, addMonths } from '../src/contracts/compute';
import { proposeContractMatches, proposeContracts } from '../src/contracts/domain';
import { loadContractData } from '../src/contracts/read';
import type { ContractOp } from '../src/contracts/schema';
import { CONTRACT_TOOLS } from '../src/contracts/tools';
import { sha256Hex } from '../src/crypto';
import { decideApproved, getApprovedPreview } from '../src/mcp/approved-changes';
import { maskAccounts } from '../src/mcp/mask';
import { ToolError, type ToolContext } from '../src/mcp/tools';
import { pragueDate } from '../src/recurrence/run';
import { buildMonthlySummary } from '../src/summary/data';
import { TenantAccessError, TenantScope, type Module } from '../src/tenancy';

const BASE = 'https://finance.example';
// Bez předčíslí 000000- (tak ho uloží normalizace); složené, aby ho kontrola citlivých dat nebrala jako skutečné.
const NORMALIZED_PAYEE = ['9876543210', '0100'].join('/');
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

async function apply(operations: ContractOp[], s = scope()) {
  const id = await proposeContracts(s, 'owner', { reason: 'test', operations });
  await decideApproved(s, id, 'owner', 'apply', 'ui');
  return id;
}

const CONTRACT: Extract<ContractOp, { kind: 'set_contract' }> = {
  kind: 'set_contract',
  contractId: 'home',
  name: 'Pojištění domácnosti',
  contractKind: 'insurance',
  provider: 'Testovací pojišťovna',
  contractIdentifier: '000000-1234567890/0100',
  currency: 'CZK',
  paymentFrequency: 'monthly',
  paymentAnchorOn: '2026-01-15',
  paymentCounterpartyAccount: '000000-9876543210/0100',
  paymentVs: '4455',
  validFrom: '2025-03-01',
  termKind: 'renewing',
  periodMonths: 12,
  noticeValue: 6,
  noticeUnit: 'weeks',
  sourceRef: 'pojistná smlouva čl. 2',
};
const AMOUNT: ContractOp = {
  kind: 'set_contract_amount',
  amountId: 'amt1',
  contractId: 'home',
  validFrom: '2025-03-01',
  amountMinor: 50_000,
  sourceRef: 'pojistná smlouva čl. 4',
};

async function tx(
  id: string,
  date: string,
  amount: number,
  patch: { account?: string; tenant?: string; vs?: string; counterparty?: string } = {},
) {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, counterparty_account, vs)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, 'CZK', ?6, ?7)`,
  )
    .bind(
      id,
      patch.tenant ?? 't1',
      patch.account ?? 't1-b',
      date,
      amount,
      patch.counterparty ?? '000000-9876543210/0100',
      patch.vs ?? '4455',
    )
    .run();
}

beforeEach(async () => {
  for (const t of [
    'contract_payments',
    'contract_deadlines',
    'contract_amounts',
    'contracts',
    'loan_payments',
    'loans',
    'subscription_payments',
    'subscriptions',
    'documents',
    'document_uploads',
    'audit_log',
    'change_sets',
    'transactions',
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
        ('guest', 'g@example.com'), ('guesttx', 't@example.com'), ('other', 'x@example.com')`,
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["contracts"]'),
        ('t1', 'guesttx', 'guest', '["transactions"]'), ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name, active) VALUES ('p1', 't1', 'Jana', 1), ('p2', 't2', 'Cizí', 1)",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind, currency) VALUES
        ('t1-b', 't1', 'Běžný účet Alfa', '0000', '000000-1111111112', 'current', 'CZK'),
        ('t2-b', 't2', 'Cizí běžný', '0000', '000000-2222222222', 'current', 'CZK')`,
    ),
    env.DB.prepare(
      `INSERT INTO document_uploads(tenant_id,id,user_id,client_id,name,expected_hash,size,next_part,state,mime,document_id,expires_at)
       VALUES ('t1','u1','owner','c1','smlouva.pdf',printf('%064d',1),1,1,'verified','application/pdf','doc1','2999-01-01'),
              ('t2','u2','other','c2','cizi.pdf',printf('%064d',2),1,1,'verified','application/pdf','doc2','2999-01-01')`,
    ),
    env.DB.prepare(
      `INSERT INTO documents(id,tenant_id,upload_id,name,sha256,size,mime) VALUES
        ('doc1','t1','u1','smlouva.pdf',printf('%064d',1),1,'application/pdf'),
        ('doc2','t2','u2','cizi.pdf',printf('%064d',2),1,'application/pdf')`,
    ),
  ]);
});

describe('evidence smluv přes schválené sady', () => {
  it('návrh nic nezapíše; schválení zapíše s auditem a vrácení vše odebere', async () => {
    const id = await proposeContracts(scope(), 'owner', {
      reason: 'nová pojistka',
      operations: [{ ...CONTRACT, documentId: 'doc1', personId: 'p1' }, AMOUNT],
    });
    expect(await count('SELECT count(*) AS n FROM contracts')).toBe(0);
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    expect(await count('SELECT count(*) AS n FROM contracts')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM audit_log WHERE change_set_id = ?1', id)).toBe(2);
    const row = await env.DB.prepare(
      "SELECT contract_identifier, payment_vs, payment_counterparty_account FROM contracts WHERE id = 'home'",
    ).first();
    expect(row).toEqual({
      contract_identifier: '000000-1234567890/0100',
      payment_vs: '4455',
      payment_counterparty_account: NORMALIZED_PAYEE,
    });
    await decideApproved(scope(), id, 'owner', 'revert', 'ui');
    expect(await count('SELECT count(*) AS n FROM contracts')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM contract_amounts')).toBe(0);
  });

  it('jen aktuální vlastník; člen ani host nenavrhne', async () => {
    for (const s of [scope('t1', 'member'), scope('t1', 'guest', ['contracts'])])
      await expect(
        proposeContracts(s, 'member', { reason: 'x', operations: [CONTRACT] }),
      ).rejects.toBeInstanceOf(TenantAccessError);
  });

  it('cizí osoba, doklad i pohyb jiné rodiny se odmítnou', async () => {
    await apply([CONTRACT, AMOUNT]);
    await tx('foreign', '2026-01-15', -50_000, { tenant: 't2', account: 't2-b' });
    for (const operations of [
      [{ ...CONTRACT, contractId: 'x', personId: 'p2' }],
      [{ ...CONTRACT, contractId: 'x', documentId: 'doc2' }],
      [{ ...AMOUNT, amountId: 'a2', validFrom: '2026-01-01', documentId: 'doc2' }],
      [
        {
          kind: 'link_contract_payment',
          paymentId: 'p',
          contractId: 'home',
          transactionId: 'foreign',
          dueOn: '2026-01-15',
        },
      ],
    ] as ContractOp[][])
      await expect(proposeContracts(scope(), 'owner', { reason: 'x', operations })).rejects.toThrow(
        /neexistující, cizí/,
      );
  });

  it('neznámé hodnoty zůstávají null a neúplné podklady jsou vyjmenované', async () => {
    await apply([
      {
        kind: 'set_contract',
        contractId: 'bare',
        name: 'Elektřina',
        contractKind: 'energy',
        provider: 'Testovací dodavatel',
        currency: 'CZK',
        sourceRef: 'smlouva',
      },
    ]);
    const tool = CONTRACT_TOOLS.find((t) => t.name === 'list_contracts')!;
    const out = (await tool.run({}, ctx())) as {
      contracts: { currentAmount: unknown; notice: unknown; gaps: { code: string }[] }[];
    };
    expect(out.contracts[0]!.currentAmount).toBeNull();
    expect(out.contracts[0]!.notice).toBeNull();
    expect(out.contracts[0]!.gaps.map((g) => g.code)).toEqual([
      'term_kind_unknown',
      'frequency_unknown',
      'amount_unknown',
      'match_keys_missing',
    ]);
  });

  it('nekonzistentní výpovědní lhůta, smlouva na dobu určitou bez konce a termín po konci se odmítnou', async () => {
    await expect(
      proposeContracts(scope(), 'owner', {
        reason: 'x',
        operations: [{ ...CONTRACT, noticeUnit: null }],
      }),
    ).rejects.toThrow(/počet i jednotku/);
    await expect(
      proposeContracts(scope(), 'owner', {
        reason: 'x',
        operations: [{ ...CONTRACT, termKind: 'fixed' }],
      }),
    ).rejects.toThrow(/dobu určitou/);
    await apply([CONTRACT]);
    await expect(
      proposeContracts(scope(), 'owner', {
        reason: 'x',
        operations: [
          {
            kind: 'set_contract_deadline',
            deadlineId: 'd',
            contractId: 'home',
            termEndOn: '2027-03-01',
            noticeDeadlineOn: '2027-03-02',
            sourceRef: 'x',
          },
        ],
      }),
    ).rejects.toThrow(/po konci období/);
  });

  it('vrácení odebrané částky se odmítne po změně měny smlouvy', async () => {
    await apply([CONTRACT, AMOUNT]);
    const removal = await apply([{ kind: 'remove_contract_amount', amountId: 'amt1' }]);
    await apply([{ ...CONTRACT, currency: 'EUR' }]);
    await expect(decideApproved(scope(), removal, 'owner', 'revert', 'ui')).rejects.toThrow();
    expect(await count('SELECT count(*) AS n FROM contract_amounts')).toBe(0);
  });

  it('měnu smlouvy s částkami nejde změnit ani návrhem, ani přímo', async () => {
    await apply([CONTRACT, AMOUNT]);
    await expect(
      proposeContracts(scope(), 'owner', {
        reason: 'x',
        operations: [{ ...CONTRACT, currency: 'EUR' }],
      }),
    ).rejects.toThrow(/Měnu smlouvy/);
    await expect(
      env.DB.prepare("UPDATE contracts SET currency = 'EUR' WHERE id = 'home'").run(),
    ).rejects.toThrow(/currency/);
  });
});

const ctx = (s = scope(), userId = 'owner'): ToolContext => ({
  tenant: s,
  userId,
  connectionId: 'c',
});
const tool = (name: string) => CONTRACT_TOOLS.find((t) => t.name === name)!;

describe('úhrady skutečnými pohyby', () => {
  beforeEach(async () => {
    await apply([CONTRACT, AMOUNT]);
  });

  it('jednoznačnou shodu navrhne hromadně, schválení ji spáruje a pohyb nejde použít podruhé', async () => {
    await tx('jan', '2026-01-16', -50_000);
    await tx('feb', '2026-02-14', -45_000);
    const id = await proposeContractMatches(scope(), 'owner', {
      from: '2026-01-01',
      to: '2026-02-28',
      today: '2026-03-31',
    });
    const preview = await getApprovedPreview(scope(), id);
    expect(preview.operationCount).toBe(1);
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    expect(
      await env.DB.prepare('SELECT due_on, transaction_id, amount FROM contract_payments').first(),
    ).toEqual({ due_on: '2026-01-15', transaction_id: 'jan', amount: 50_000 });
    await expect(
      proposeContracts(scope(), 'owner', {
        reason: 'x',
        operations: [
          {
            kind: 'link_contract_payment',
            paymentId: 'again',
            contractId: 'home',
            transactionId: 'jan',
            dueOn: '2026-02-15',
          },
        ],
      }),
    ).rejects.toThrow(/už je započtený/);
    await expect(
      env.DB.prepare(
        `INSERT INTO subscriptions (tenant_id, id, name, frequency, valid_from) VALUES ('t1', 's1', 'Test', 'monthly', '2026-01-01')`,
      ).run(),
    ).resolves.toBeTruthy();
    await expect(
      env.DB.prepare(
        `INSERT INTO subscription_payments (tenant_id, id, subscription_id, period, transaction_tenant_id, transaction_id, account_id, booked_at, amount, currency)
         VALUES ('t1', 'sp', 's1', '2026-01-15', 't1', 'jan', 't1-b', '2026-01-16', -50000, 'CZK')`,
      ).run(),
    ).rejects.toThrow(/already claimed/);
    const detail = (await tool('get_contract').run(
      { contractId: 'home', from: '2026-01-01', to: '2026-02-28' },
      ctx(),
    )) as { payments: { periods: { state: string; differenceMinor: number | null }[] } };
    expect(detail.payments.periods.map((p) => p.state)).toEqual(['paid', 'different']);
  });

  it('hromadné párování nepřekročí limit sady', async () => {
    for (let i = 0; i < 25; i++) await tx(`m${i}`, addMonths('2024-01-15', i), -50_000);
    await apply([
      { ...CONTRACT, paymentAnchorOn: '2024-01-15', validFrom: '2024-01-01' },
      { ...AMOUNT, amountId: 'amt0', validFrom: '2024-01-01' },
    ]);
    const id = await proposeContractMatches(scope(), 'owner', {
      from: '2024-01-01',
      to: '2026-01-31',
      today: '2026-03-31',
    });
    expect((await getApprovedPreview(scope(), id)).operationCount).toBe(20);
  });

  it('pohyb sedící dvěma smlouvám ani dva kandidáti se hromadně nenavrhnou', async () => {
    await apply([
      { ...CONTRACT, contractId: 'twin', name: 'Druhá pojistka' },
      { ...AMOUNT, amountId: 'amt2', contractId: 'twin' },
    ]);
    await tx('shared', '2026-01-15', -50_000);
    await expect(
      proposeContractMatches(scope(), 'owner', {
        from: '2026-01-01',
        to: '2026-01-31',
        today: '2026-03-31',
      }),
    ).rejects.toThrow(/Žádná jednoznačná shoda/);
    const detail = (await tool('get_contract').run(
      { contractId: 'home', from: '2026-01-01', to: '2026-01-31' },
      ctx(),
    )) as { payments: { periods: { state: string }[] } };
    expect(detail.payments.periods[0]!.state).toBe('ambiguous');
  });

  it('pohyb sedící i splatnosti jiné smlouvy za koncem období se hromadně nenavrhne', async () => {
    await apply([
      { ...CONTRACT, contractId: 'late', name: 'Druhá pojistka', paymentAnchorOn: '2026-01-25' },
      { ...AMOUNT, amountId: 'amt2', contractId: 'late' },
    ]);
    await tx('edge', '2026-01-20', -50_000);
    await expect(
      proposeContractMatches(scope(), 'owner', {
        from: '2026-01-01',
        to: '2026-01-20',
        today: '2026-03-31',
      }),
    ).rejects.toThrow(/Žádná jednoznačná shoda/);
    const detail = (await tool('get_contract').run(
      { contractId: 'home', from: '2026-01-01', to: '2026-01-20' },
      ctx(),
    )) as { payments: { periods: { dueOn: string; state: string }[] } };
    expect(detail.payments.periods).toMatchObject([{ dueOn: '2026-01-15', state: 'ambiguous' }]);
  });

  it('nový kandidát za koncem období, ale v toleranci splatnosti, schválení odmítne', async () => {
    await tx('jan', '2026-01-16', -50_000);
    const id = await proposeContractMatches(scope(), 'owner', {
      from: '2026-01-01',
      to: '2026-01-16',
      today: '2026-03-31',
    });
    await tx('later', '2026-01-21', -50_000);
    await expect(decideApproved(scope(), id, 'owner', 'apply', 'ui')).rejects.toThrow(ToolError);
    expect(await count('SELECT count(*) AS n FROM contract_payments')).toBe(0);
  });

  it('nový pohyb v okně mezi návrhem a schválením schválení odmítne', async () => {
    await tx('jan', '2026-01-16', -50_000);
    const id = await proposeContractMatches(scope(), 'owner', {
      from: '2026-01-01',
      to: '2026-01-31',
      today: '2026-03-31',
    });
    await tx('jan2', '2026-01-14', -50_000);
    await expect(decideApproved(scope(), id, 'owner', 'apply', 'ui')).rejects.toThrow(ToolError);
    expect(await count('SELECT count(*) AS n FROM contract_payments')).toBe(0);
  });

  it('chybějící platba se jen ukáže, žádný pohyb nevznikne', async () => {
    const before = await count('SELECT count(*) AS n FROM transactions');
    const detail = (await tool('get_contract').run(
      { contractId: 'home', from: '2026-01-01', to: '2026-01-31' },
      ctx(),
    )) as { payments: { periods: { state: string }[] } };
    expect(detail.payments.periods[0]!.state).toBe('missing');
    expect(await count('SELECT count(*) AS n FROM transactions')).toBe(before);
  });

  it('trigger odmítne úhradu, která nesedí s pohybem, i mimo sady', async () => {
    await tx('jan', '2026-01-16', -50_000);
    await expect(
      env.DB.prepare(
        `INSERT INTO contract_payments (tenant_id, id, contract_id, due_on, transaction_id, account_id, paid_on, amount)
         VALUES ('t1', 'x', 'home', '2026-01-15', 'jan', 't1-b', '2026-01-16', 40000)`,
      ).run(),
    ).rejects.toThrow(/does not match/);
  });

  it('ručně jen splatnost podle rozvrhu a jedna úhrada na splatnost', async () => {
    await tx('jan', '2026-01-16', -50_000);
    await tx('jan2', '2026-01-17', -50_000);
    await expect(
      proposeContracts(scope(), 'owner', {
        reason: 'x',
        operations: [
          {
            kind: 'link_contract_payment',
            paymentId: 'p',
            contractId: 'home',
            transactionId: 'jan',
            dueOn: '2026-01-16',
          },
        ],
      }),
    ).rejects.toThrow(/není splatností/);
    await expect(
      proposeContracts(scope(), 'owner', {
        reason: 'x',
        operations: ['jan', 'jan2'].map((t, i) => ({
          kind: 'link_contract_payment' as const,
          paymentId: `p${i}`,
          contractId: 'home',
          transactionId: t,
          dueOn: '2026-01-15',
        })),
      }),
    ).rejects.toThrow(/jen jednu úhradu/);
  });
});

describe('čtení, oprávnění a maskování', () => {
  beforeEach(async () => {
    await apply([{ ...CONTRACT, documentId: 'doc1' }, AMOUNT]);
  });

  it('identifikátor smlouvy se nemaskuje, protiúčet plateb ano (přesný výstup)', async () => {
    const out = maskAccounts(await tool('list_contracts').run({}, ctx())) as {
      contracts: Record<string, unknown>[];
    };
    const c = out.contracts[0]!;
    expect(c.contractIdentifier).toBe('000000-1234567890/0100');
    expect(c.paymentCounterpartyAccount).toBe('****3210/0100');
    expect(c.paymentVs).toBe('4455');
    expect(c.documentId).toBe('doc1');
    expect(c.documentName).toBe('smlouva.pdf');
    expect(Object.keys(c)).not.toContain('downloadUrl');
    const iban = maskAccounts({ contractIdentifier: 'CZ00' + ' 0000'.repeat(4) + ' 9876' }) as {
      contractIdentifier: string;
    };
    expect(iban.contractIdentifier).toBe('****9876');
    const preview = maskAccounts(
      await getApprovedPreview(
        scope(),
        (await env.DB.prepare("SELECT id FROM change_sets WHERE status = 'applied'").first<{
          id: string;
        }>())!.id,
      ),
    ) as { operations: { items: { after: Record<string, unknown> }[] } };
    const after = preview.operations.items[0]!.after;
    expect(after.contract_identifier).toBe('000000-1234567890/0100');
    expect(after.payment_counterparty_account).toBe('****3210/0100');
  });

  it('host jen se smlouvami nevidí klíče plateb, úhrady ani doklad', async () => {
    const guest = scope('t1', 'guest', ['contracts']);
    const list = (await tool('list_contracts').run({}, ctx(guest, 'guest'))) as {
      contracts: Record<string, unknown>[];
    };
    const keys = Object.keys(list.contracts[0]!);
    for (const k of ['paymentCounterpartyAccount', 'paymentVs', 'documentId', 'documentName'])
      expect(keys).not.toContain(k);
    expect(list.contracts[0]!.contractIdentifier).toBe('000000-1234567890/0100');
    const detail = (await tool('get_contract').run(
      { contractId: 'home' },
      ctx(guest, 'guest'),
    )) as {
      payments: { available: boolean };
    };
    expect(detail.payments.available).toBe(false);
    await expect(
      loadContractData(scope('t1', 'guest', ['transactions']), null),
    ).rejects.toBeInstanceOf(TenantAccessError);
  });

  it('jiná rodina smlouvu nevidí', async () => {
    await expect(
      tool('get_contract').run({ contractId: 'home' }, ctx(scope('t2'), 'other')),
    ).rejects.toThrow(/nebyla nalezena/);
  });

  it('přehled termínů má období a podklad; potvrzený termín má přednost', async () => {
    const today = pragueDate();
    const end = addMonths(today, 1);
    await apply([
      {
        kind: 'set_contract_deadline',
        deadlineId: 'd1',
        contractId: 'home',
        termEndOn: end,
        noticeDeadlineOn: addDays(today, 3),
        sourceRef: 'dopis pojišťovny',
      },
    ]);
    const out = (await tool('list_contract_deadlines').run({ days: 60 }, ctx())) as {
      period: { from: string; to: string };
      events: { kind: string; basis: string; date: string; sourceRef: string }[];
    };
    expect(out.period).toEqual({ from: today, to: addDays(today, 60) });
    expect(out.events).toContainEqual(
      expect.objectContaining({
        kind: 'notice_deadline',
        basis: 'confirmed',
        date: addDays(today, 3),
        sourceRef: 'dopis pojišťovny',
      }),
    );
    expect(out.events.some((e) => e.kind === 'term_end' && e.date === end)).toBe(true);
  });

  it('měsíční souhrn dostane podklady pro upozornění bez čísla smlouvy a VS', async () => {
    const today = pragueDate();
    await apply([
      {
        kind: 'set_contract_deadline',
        deadlineId: 'd1',
        contractId: 'home',
        termEndOn: addDays(today, 40),
        noticeDeadlineOn: addDays(today, 10),
        sourceRef: 'dopis',
      },
    ]);
    const month = addMonths(today, -1).slice(0, 7);
    const summary = await buildMonthlySummary(scope(), month, { today, waitDays: 10 });
    const section = summary.sections.find((s) => s.key === 'lhuty')!;
    expect(section.status).toBe('ok');
    expect(section.items.join('\n')).toContain('Poslední den pro výpověď (potvrzeno)');
    expect(section.items.join('\n')).toContain('Úhrada Pojištění domácnosti');
    const text = JSON.stringify(section);
    expect(text).not.toContain('1234567890');
    expect(text).not.toContain('4455');
    const noModule = await buildMonthlySummary(scope('t1', 'guest', ['transactions']), month, {
      today,
      waitDays: 10,
    });
    expect(noModule.sections.find((s) => s.key === 'lhuty')!.status).toBe('unavailable');
  });
});

describe('stránka /smlouvy', () => {
  beforeEach(async () => {
    await apply([CONTRACT, AMOUNT]);
  });

  it('vlastník vidí přehled a detail, host bez modulu dostane 403 a položku v menu nevidí', async () => {
    const res = await get('/t/t1/smlouvy');
    expect(res.status).toBe(200);
    const body = await html(res);
    expect(body).toContain('Pojištění domácnosti');
    expect(body).toContain('Nadcházející termíny');
    expect(body).toContain('Nová smlouva nebo pojistka');
    const detail = await html(await get('/t/t1/smlouvy/home'));
    expect(detail).toContain('6 týdnů');
    expect(detail).toContain('Úhrady');
    expect((await get('/t/t1/smlouvy', 'guesttx')).status).toBe(403);
    expect(await html(await get('/t/t1/pohyby', 'guesttx'))).not.toContain('/smlouvy');
    const guest = await html(await get('/t/t1/smlouvy/home', 'guest'));
    expect(guest).not.toContain('Úhrady');
    expect(guest).not.toContain('Upravit smlouvu');
  });

  it('formulář vytvoří jen návrh a přesměruje na náhled; člen nezapisuje', async () => {
    const res = await post('/t/t1/smlouvy/home/castky', {
      od: '2026-06-01',
      castka: '550,50',
      zdroj: 'dodatek',
      duvod: 'zdražení',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/\/t\/t1\/zmeny\//);
    expect(await count('SELECT count(*) AS n FROM contract_amounts')).toBe(1);
    const preview = await html(await get(res.headers.get('location')!));
    expect(preview).toContain('Částka platby smlouvy');
    expect(preview).toContain('550,50 CZK');
    const member = await post(
      '/t/t1/smlouvy/home/castky',
      { od: '2026-06-01', castka: '1', zdroj: 'x', duvod: 'x' },
      'member',
    );
    expect(member.status).toBe(403);
  });

  it('host jen se smlouvami jde z přehledu domácnosti rovnou na smlouvy', async () => {
    const res = await get('/t/t1/', 'guest');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/t/t1/smlouvy');
  });
});
