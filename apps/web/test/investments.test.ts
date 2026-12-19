import { applyChanges } from '../src/changes';
import { investmentMoney } from '../src/investments/money';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, it, expect } from 'vitest';
import { TenantScope } from '../src/tenancy';
import {
  proposeInvestment,
  decimal,
  flowBoundary,
  BANK_COUNTERPART_SQL,
  BANK_POSSIBLE_SQL,
} from '../src/investments/domain';
import { decideApproved, getApprovedPreview } from '../src/mcp/approved-changes';
import {
  snapshots,
  flows,
  products,
  planActual,
  portfolioFlows,
  mappingCandidates,
  planDates,
} from '../src/investments/read';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { proposeInvestmentMatches, productPerformance } from '../src/investments/bulk';
import { FlowSourceConflictError } from '../src/investments/flow-source';

const scope = (role: 'owner' | 'guest' | 'member' = 'owner', tenant = 't1') =>
  new TenantScope(env.DB, {
    tenantId: tenant,
    tenantName: 'Test',
    role,
    modules: role === 'guest' ? ['investments'] : null,
  });
async function proposal(operations: unknown[]) {
  return proposeInvestment(scope(), 'owner', {
    reason: 'Doložená syntetická evidence',
    operations,
  });
}
async function apply(operations: unknown[]) {
  const id = await proposal(operations);
  await decideApproved(scope(), id, 'owner', 'apply');
  return id;
}
const product = (id = 'A', overrides: Record<string, unknown> = {}) => ({
  kind: 'set_product',
  productId: id,
  name: `Produkt ${id}`,
  platform: 'Testovací platforma',
  assetType: 'fund',
  personId: 'p1',
  currency: 'CZK',
  accountId: 'broker',
  ...overrides,
});
const snapshot = (
  source = 'Zdroj A',
  value: number | null = 100000,
  extra: Record<string, unknown> = {},
) => ({
  kind: 'record_snapshot',
  productId: 'A',
  asOf: '2026-03-31',
  currency: 'CZK',
  priceCurrency: 'CZK',
  state: value === null ? 'missing' : 'valid',
  valueMinor: value,
  sourceRef: source,
  sourceDate: '2026-03-31',
  origin: 'mcp',
  verification: 'verified',
  verifiedOn: '2026-03-31',
  ...extra,
});
const flow = (id = 'F', extra: Record<string, unknown> = {}) => ({
  kind: 'record_flow',
  flowId: id,
  occurredAt: '2026-01-15',
  currency: 'CZK',
  amountMinor: 100000,
  sourceRef: `Doložený syntetický výpis, řádek ${id}`,
  sourceDate: '2026-01-15',
  verification: 'verified',
  verifiedOn: '2026-03-31',
  evidenceState: 'complete',
  allocations: [{ productId: 'A', amountMinor: 100000, kind: 'principal_deposit' }],
  ...extra,
});
async function tx(
  id = 'debit',
  amount = -100000,
  account = 'bank',
  pair: string | null = null,
  date = '2026-01-15',
  currency = 'CZK',
  counterparty = '000000-2222222222/9902',
) {
  await env.DB.prepare(
    "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,pair_id,counterparty_account,vs) VALUES(?1,'t1',?2,?1,?3,?4,?5,?6,?7,'0012')",
  )
    .bind(id, account, date, amount, currency, pair, counterparty)
    .run();
}
async function count(table: string) {
  return env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>('n');
}
beforeEach(async () => {
  for (const table of [
    'investment_flows',
    'investment_mapping_rules',
    'investment_plans',
    'valuation_holdings',
    'valuations',
    'investment_products',
    'rule_suggestions',
    'audit_log',
    'transactions',
    'statements',
    'change_sets',
    'accounts',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
    env.DB.prepare(
      "INSERT INTO tenants(id,name) VALUES('t1','Syntetická rodina'),('t2','Jiná rodina')",
    ),
    env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES('t1','owner','owner')"),
    env.DB.prepare(
      "INSERT INTO persons(id,tenant_id,name) VALUES('p1','t1','Osoba Testová'),('foreign','t2','Cizí osoba')",
    ),
    env.DB.prepare(
      "INSERT INTO accounts(id,tenant_id,name,number,bank_code,kind,owner_person_id) VALUES('bank','t1','Banka','000000-1111111111','9901','current','p1'),('broker','t1','Investiční účet','000000-2222222222','9902','investment','p1')",
    ),
  ]);
});
describe('investiční evidence', () => {
  it('vytvoří neměnný schvalovaný produkt, odmítne jej nebo atomicky aplikuje a vrátí s auditem', async () => {
    const rejected = await proposal([product()]);
    expect(await count('investment_products')).toBe(0);
    expect(await getApprovedPreview(scope(), rejected)).toMatchObject({
      module: 'investments',
      policy: 'mcp_investments_v1',
      auditCount: 0,
    });
    await decideApproved(scope(), rejected, 'owner', 'reject');
    expect(await count('investment_products')).toBe(0);
    const id = await apply([product()]);
    expect(await count('investment_products')).toBe(1);
    expect(await count('audit_log')).toBe(1);
    await decideApproved(scope(), id, 'owner', 'revert');
    expect(await count('investment_products')).toBe(0);
    expect(await count('audit_log')).toBe(2);
  });
  it('zachová exact decimal, odliší nulu/missing/invalid/closed a idempotentní zdroje, konflikty i více výběrů v sadě', async () => {
    await apply([product()]);
    const id = await apply([
      snapshot('A', 0, { quantity: '0.100000000000000001', price: '12.3400', unit: 'kus' }),
      snapshot('B', 200000),
    ]);
    let rows = (await snapshots(scope())).items;
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.chosen)).toHaveLength(1);
    expect(rows.every((r) => r.openConflict)).toBe(true);
    const first = rows.find((r) => r.source_ref === 'A')!,
      second = rows.find((r) => r.source_ref === 'B')!;
    expect(first).toMatchObject({
      valueMinor: 0,
      quantityText: '0.100000000000000001',
      priceText: '12.34',
      chosen: true,
    });
    await apply([
      snapshot('A', 0, { quantity: '0.100000000000000001', price: '12.3400', unit: 'kus' }),
    ]);
    expect(await count('valuations')).toBe(2);
    const choose = await apply([
      { kind: 'select_snapshot', valuationId: second.id },
      { kind: 'select_snapshot', valuationId: first.id },
      { kind: 'select_snapshot', valuationId: second.id },
    ]);
    expect((await snapshots(scope())).items.filter((r) => r.chosen).map((r) => r.id)).toEqual([
      second.id,
    ]);
    await decideApproved(scope(), choose, 'owner', 'revert');
    expect((await snapshots(scope())).items.filter((r) => r.chosen).map((r) => r.id)).toEqual([
      first.id,
    ]);
    await apply([
      snapshot('missing', null, { asOf: '2026-04-01' }),
      snapshot('invalid', null, { asOf: '2026-04-02', state: 'invalid' }),
      snapshot('closure', null, { asOf: '2026-04-03', state: 'closed' }),
    ]);
    rows = (await snapshots(scope())).items;
    expect(
      rows
        .filter((r) => r.valueMinor === null)
        .map((r) => r.state)
        .sort(),
    ).toEqual(['closed', 'invalid', 'missing']);
    await expect(proposal([snapshot('bad', 0, { quantity: '1,000' })])).rejects.toThrow();
    await expect(proposal([snapshot('bad', 0, { state: 'missing' })])).rejects.toThrow();
    expect((await products(scope())).items).toHaveLength(1);
    expect(id).toBeTruthy();
  });
  it('jednou zabere oba legy vlastního páru i při prohozeném vstupu; paired výběr používá hranici produktu', async () => {
    await apply([product()]);
    await tx('debit', -100000, 'bank', 'pair');
    await tx('credit', 100000, 'broker', 'pair', '2026-01-15', 'CZK', '000000-1111111111/9901');
    const p1 = await proposal([flow('F', { transactionId: 'credit' })]),
      p2 = await proposal([flow('Other', { transactionId: 'debit' })]);
    const outcomes = await Promise.allSettled([
      decideApproved(scope(), p1, 'owner', 'apply'),
      decideApproved(scope(), p2, 'owner', 'apply'),
    ]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await count('investment_flows')).toBe(1);
    expect(
      (await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).ownContributionsMinor,
    ).toBe(100000);
    await tx(
      'withdraw-debit',
      -25000,
      'broker',
      'withdraw',
      '2026-02-01',
      'CZK',
      '000000-1111111111/9901',
    );
    await tx('withdraw-credit', 25000, 'bank', 'withdraw', '2026-02-01');
    await apply([
      flow('W', {
        transactionId: 'withdraw-credit',
        occurredAt: '2026-02-01',
        amountMinor: 25000,
        allocations: [{ productId: 'A', kind: 'principal_withdrawal', amountMinor: 25000 }],
      }),
    ]);
    expect(
      (await portfolioFlows(scope(), ['A'], '2026-02-01', '2026-02-28')).withdrawalsMinor,
    ).toBe(25000);
  });
  it('neoznačí legacy one-leg internal_transfer za vnitřní produktový tok a odmítne měnově chybný pár', async () => {
    await apply([product()]);
    await tx();
    await env.DB.prepare("UPDATE transactions SET type='internal_transfer' WHERE id='debit'").run();
    await apply([flow('F', { transactionId: 'debit' })]);
    expect(
      (await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).ownContributionsMinor,
    ).toBe(100000);
    await tx('x', -100000, 'bank', 'fx');
    await tx('y', 100000, 'broker', 'fx', '2026-01-15', 'EUR', '000000-1111111111/9901');
    await expect(proposal([flow('FX', { transactionId: 'x' })])).rejects.toThrow('FX');
    await expect(proposal([flow('FX2', { transactionId: 'y' })])).rejects.toThrow('FX');
  });
  it('vyhodnotí hranici vybraných produktů, rozpis pojistného a oddělené výplaty/třetí strany', async () => {
    await apply([
      product(),
      product('B', { accountId: null }),
      product('I', { assetType: 'insurance', accountId: null }),
    ]);
    await apply([
      flow('internal', {
        amountMinor: 25000,
        allocations: [
          { productId: 'A', counterProductId: 'B', kind: 'internal_transfer', amountMinor: 25000 },
        ],
      }),
      flow('premium', {
        amountMinor: 120000,
        allocations: [
          { productId: 'I', kind: 'principal_deposit', amountMinor: 90000 },
          { productId: 'I', kind: 'insurance_risk', amountMinor: 25000 },
          { productId: 'I', kind: 'fee', amountMinor: 5000 },
        ],
      }),
      flow('payout', {
        amountMinor: 9000,
        allocations: [
          { productId: 'A', kind: 'dividend', amountMinor: 2000 },
          { productId: 'A', kind: 'reinvestment', amountMinor: 2000 },
          { productId: 'A', kind: 'third_party', amountMinor: 5000 },
        ],
      }),
    ]);
    expect(await portfolioFlows(scope(), ['A', 'B'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 0,
      withdrawalsMinor: 0,
      dividendMinor: 2000,
      reinvestmentMinor: 2000,
      third_partyMinor: 5000,
    });
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      withdrawalsMinor: 25000,
      ownContributionsMinor: 0,
    });
    expect(await portfolioFlows(scope(), ['B'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 25000,
      withdrawalsMinor: 0,
    });
    expect(await portfolioFlows(scope(), ['I'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 90000,
      insurance_riskMinor: 25000,
      feeMinor: 5000,
    });
    await expect(
      proposal([
        flow('bad', {
          allocations: [{ productId: 'I', kind: 'principal_deposit', amountMinor: 100000 }],
        }),
      ]),
    ).rejects.toThrow('pojistné');
  });
  it('historický tok se pozdějším banklinkem nezdvojí a undo obnoví původní důkaz', async () => {
    await apply([product()]);
    await apply([flow('H')]);
    await tx();
    const a = await proposal([{ kind: 'link_flow', flowId: 'H', transactionId: 'debit' }]);
    const b = await proposal([{ kind: 'link_flow', flowId: 'H', transactionId: 'debit' }]);
    await decideApproved(scope(), a, 'owner', 'apply');
    await expect(decideApproved(scope(), b, 'owner', 'apply')).rejects.toThrow();
    expect(await count('investment_flows')).toBe(1);
    expect((await flows(scope())).items[0]).toMatchObject({
      bankLinked: true,
      historicalEvidence: false,
    });
    await decideApproved(scope(), a, 'owner', 'revert');
    expect((await flows(scope())).items[0]).toMatchObject({
      bankLinked: false,
      historicalEvidence: true,
    });
    expect(
      (await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).ownContributionsMinor,
    ).toBe(100000);
  });
  it('plán vytváří očekávání, ne platby; splnění vyžaduje explicitní planId', async () => {
    await apply([
      product(),
      {
        kind: 'set_plan',
        planId: 'P',
        productId: 'A',
        amountMinor: 100000,
        currency: 'CZK',
        startsOn: '2026-01-01',
        endsOn: '2026-03-31',
        recurrence: 'monthly',
        sourceRef: 'Smlouva',
        enabled: true,
      },
    ]);
    await apply([
      flow('Jan', {
        allocations: [
          { productId: 'A', kind: 'principal_deposit', amountMinor: 100000, planId: 'P' },
        ],
      }),
      flow('Mar', {
        occurredAt: '2026-03-15',
        amountMinor: 60000,
        allocations: [
          { productId: 'A', kind: 'principal_deposit', amountMinor: 60000, planId: 'P' },
        ],
      }),
      flow('one-off', {
        amountMinor: 40000,
        allocations: [{ productId: 'A', kind: 'principal_deposit', amountMinor: 40000 }],
      }),
    ]);
    expect(await planActual(scope(), 'P', '2026-01-01', '2026-03-31')).toMatchObject({
      expectedMinor: 300000,
      actualMinor: 160000,
      differenceMinor: 140000,
      createsTransactions: false,
    });
    expect(await count('transactions')).toBe(0);
  });
  it('mapuje pouze přesné identifikátory a platnost, dvojznačnost vrátí ke kontrole', async () => {
    await apply([product()]);
    await tx();
    const rule = {
      kind: 'set_mapping',
      mappingId: 'M',
      productId: 'A',
      accountId: 'bank',
      counterpartyAccount: '000000-2222222222/9902',
      vs: '12',
      direction: 'out',
      validFrom: '2026-01-01',
      validTo: '2026-01-31',
      recurrence: 'monthly',
      enabled: true,
    };
    await apply([rule]);
    expect(
      (await mappingCandidates(scope(), { from: '2026-01-01', to: '2026-01-31' })).items[0],
    ).toMatchObject({ mappingState: 'unique_candidate' });
    await apply([{ ...rule, mappingId: 'M2' }]);
    expect(
      (await mappingCandidates(scope(), { from: '2026-01-01', to: '2026-01-31' })).items[0],
    ).toMatchObject({ mappingState: 'ambiguous' });
    await expect(
      mappingCandidates(scope('guest'), { from: '2026-01-01', to: '2026-01-31' }),
    ).rejects.toThrow();
  });
  it('current owner, tenant, finance CAS a structural history guardy vracejí celou sadu včetně auditu', async () => {
    await apply([product()]);
    await tx();
    const stale = await proposal([flow('F', { transactionId: 'debit' })]);
    await env.DB.prepare("UPDATE transactions SET amount=-99999 WHERE id='debit'").run();
    const audits = await count('audit_log');
    await expect(decideApproved(scope(), stale, 'owner', 'apply')).rejects.toThrow();
    expect(await count('investment_flows')).toBe(0);
    expect(await count('audit_log')).toBe(audits);
    const denied = await proposal([snapshot()]);
    await env.DB.prepare("UPDATE memberships SET role='member' WHERE tenant_id='t1'").run();
    await expect(decideApproved(scope(), denied, 'owner', 'apply')).rejects.toThrow();
    expect(await count('valuations')).toBe(0);
    await env.DB.prepare("UPDATE memberships SET role='owner' WHERE tenant_id='t1'").run();
    await apply([snapshot()]);
    const structural = await proposal([product('A', { currency: 'EUR' })]);
    await expect(decideApproved(scope(), structural, 'owner', 'apply')).rejects.toThrow();
    await expect(
      proposeInvestment(scope('guest'), 'owner', { reason: 'Test', operations: [product()] }),
    ).rejects.toThrow();
    await expect(proposal([product('foreignProduct', { personId: 'foreign' })])).rejects.toThrow();
    expect((await products(scope('owner', 't2'))).items).toEqual([]);
  });
  it('oddělí CZK bankovní rozpočet od doložené EUR alokace a persistentní unresolved lze opravit i vrátit', async () => {
    await apply([product('A', { currency: 'EUR' })]);
    await tx('fx-debit', -250000, 'bank', 'fx');
    await tx('fx-credit', 10000, 'broker', 'fx', '2026-01-15', 'EUR', '000000-1111111111/9901');
    const unresolved = flow('FX', {
      transactionId: 'fx-credit',
      amountMinor: 250000,
      evidenceState: 'incomplete',
      allocations: [
        {
          productId: 'A',
          kind: 'unresolved',
          amountMinor: null,
          bankAmountMinor: 250000,
          currency: 'EUR',
        },
      ],
    });
    await apply([unresolved]);
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      currency: 'EUR',
      ownContributionsMinor: 0,
      incompleteEvents: 1,
      recordedEventsComplete: false,
      historyCoverageVerified: false,
    });
    const resolution = {
      ...unresolved,
      evidenceState: 'complete',
      sourceRef: 'Doložený FX rozpis v nové verzi',
      fxEvidence: { sourceRef: 'Obě bankovní strany + výpis směny', sourceDate: '2026-01-15' },
      allocations: [
        {
          productId: 'A',
          kind: 'principal_deposit',
          amountMinor: 10000,
          bankAmountMinor: 250000,
          currency: 'EUR',
          fxSourceRef: 'Výpis směny',
          fxSourceDate: '2026-01-15',
        },
      ],
    };
    const review = await proposal([resolution]);
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const page = await app.request(
      `https://app.test/t/t1/zmeny/${review}`,
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(page.status).toBe(200);
    const html = (await page.text()).replace(/\u00a0/g, ' ');
    expect(html).toContain('Částka produktu</dt><dd>100,00 EUR');
    expect(html).toContain('Částka bankovního rozpočtu</dt><dd>2 500,00 CZK');
    const changed = review;
    await decideApproved(scope(), review, 'owner', 'apply');
    expect(await count('investment_flows')).toBe(1);
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      currency: 'EUR',
      ownContributionsMinor: 10000,
      incompleteEvents: 0,
      recordedEventsComplete: true,
      historyCoverageVerified: false,
    });
    await decideApproved(scope(), changed, 'owner', 'revert');
    expect((await flows(scope())).items[0]!.allocations[0]).toMatchObject({
      kind: 'unresolved',
      amountMinor: null,
      bankAmountMinor: 250000,
    });
    expect(await count('investment_flows')).toBe(1);
    await expect(
      proposal([
        { ...resolution, allocations: [{ ...resolution.allocations[0], bankAmountMinor: 10000 }] },
      ]),
    ).rejects.toThrow();
  });

  it('nepřijme různou částku banky a produktu ve stejné měně ani chybějící explicitní měnu ocenění', async () => {
    await apply([product()]);
    await expect(
      proposal([
        flow('bad', {
          allocations: [
            {
              productId: 'A',
              kind: 'principal_deposit',
              amountMinor: 200000,
              bankAmountMinor: 100000,
              currency: 'CZK',
            },
          ],
        }),
      ]),
    ).rejects.toThrow();
    const { currency: ignored, ...withoutCurrency } = snapshot();
    expect(ignored).toBe('CZK');
    await expect(proposal([withoutCurrency])).rejects.toThrow();
    await apply([product('EUR', { currency: 'EUR', accountId: null })]);
    await apply([
      snapshot('CZK ocenění', 250000, {
        productId: 'EUR',
        currency: 'CZK',
        quantity: '1.01',
        price: '100',
        priceCurrency: 'EUR',
        unit: 'kus',
      }),
    ]);
    expect((await snapshots(scope(), { productId: 'EUR' })).items[0]).toMatchObject({
      currency: 'CZK',
      valueMinor: 250000,
      price_currency: 'EUR',
    });
  });

  it('výslovná volba vyřeší známý rozpor, nový zdroj jej otevře a undo vrátí i rozhodnutí', async () => {
    await apply([product()]);
    await apply([snapshot('a', 100), snapshot('b', 200)]);
    const b = (await snapshots(scope())).items.find((r) => r.source_ref === 'b')!;
    await apply([{ kind: 'select_snapshot', valuationId: b.id }]);
    expect(
      (await snapshots(scope())).items.every((r) => r.sourcesDisagree && !r.openConflict),
    ).toBe(true);
    const extra = await apply([snapshot('c', 300)]);
    expect((await snapshots(scope())).items.every((r) => r.openConflict)).toBe(true);
    await decideApproved(scope(), extra, 'owner', 'revert');
    expect((await snapshots(scope())).items.every((r) => !r.openConflict)).toBe(true);
  });

  it('DB triggery odmítnou vynechaný protějšek, podvržený rozpočet i chybějící JSON pole bez částečného auditu', async () => {
    await apply([product()]);
    await tx('debit', -100000, 'bank', 'pair');
    await tx('credit', 100000, 'broker', 'pair', '2026-01-15', 'CZK', '000000-1111111111/9901');
    const values = JSON.stringify([
      { productId: 'A', kind: 'principal_deposit', amountMinor: 100000 },
    ]);
    for (const allocations of [
      values,
      JSON.stringify([{ productId: 'A', kind: 'principal_deposit' }]),
      JSON.stringify([
        { productId: 'A', kind: 'principal_deposit', amountMinor: 200000, bankAmountMinor: 100000 },
      ]),
    ]) {
      await expect(
        env.DB.prepare(
          `INSERT INTO investment_flows(id,tenant_id,occurred_at,currency,amount,transaction_id,source_ref,source_key,source_date,verification,verified_on,allocations,evidence_state) VALUES('forged','t1','2026-01-15','CZK',100000,'debit','proof','proof','2026-01-15','verified','2026-01-15',?1,'complete')`,
        )
          .bind(allocations)
          .run(),
      ).rejects.toThrow();
    }
    expect(await count('investment_flows')).toBe(0);
  });

  it('omezí celkové alokace/reference před rozbalováním a odmítne nepovolenou strukturu bez návrhu', async () => {
    const before = await count('change_sets');
    const many = Array.from({ length: 6 }, (_, i) =>
      flow('overflow' + i, {
        amountMinor: 20,
        allocations: Array.from({ length: 20 }, () => ({
          productId: 'A',
          amountMinor: 1,
          kind: 'principal_deposit',
        })),
      }),
    );
    await expect(proposal(many)).rejects.toThrow();
    await expect(proposal([{ ...product(), policy: 'injected' }])).rejects.toThrow();
    expect(await count('change_sets')).toBe(before);
  });

  it('claimne vlastní legy i před cronem bez pair_id a guard odmítne phantom druhého legu', async () => {
    await apply([product()]);
    await tx('debit', -100000, 'bank');
    const early = await proposal([flow('early', { transactionId: 'debit' })]);
    await tx('credit', 100000, 'broker', null, '2026-01-15', 'CZK', '000000-1111111111/9901');
    const other = await proposal([flow('other', { transactionId: 'credit' })]);
    const outcomes = await Promise.allSettled([
      decideApproved(scope(), early, 'owner', 'apply'),
      decideApproved(scope(), other, 'owner', 'apply'),
    ]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await count('investment_flows')).toBe(1);
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 100000,
    });
    const plan = await env.DB.prepare('EXPLAIN QUERY PLAN ' + BANK_COUNTERPART_SQL)
      .bind('t1', 'debit')
      .all<{ detail: string }>();
    expect(
      plan.results.some(
        (r) => r.detail.includes('transactions_booked') && r.detail.includes('booked_at'),
      ),
    ).toBe(true);
  });
  it('přijme obě registrované identifikace účtu, smíšený IBAN/domácí zápis i IBAN-only protistranu', async () => {
    const bankIban = ['CZ00', '0000', '0000', '0000', '0000', '0001'].join(''),
      brokerIban = ['CZ00', '0000', '0000', '0000', '0000', '0002'].join('');
    await env.DB.prepare("UPDATE accounts SET iban=?1 WHERE id='bank'").bind(bankIban).run();
    await env.DB.prepare("UPDATE accounts SET number=NULL,bank_code=NULL,iban=?1 WHERE id='broker'")
      .bind(brokerIban)
      .run();
    await apply([product()]);
    await tx('debit', -100000, 'bank', null, '2026-01-15', 'CZK', brokerIban.toLowerCase());
    await tx('credit', 100000, 'broker', null, '2026-01-15', 'CZK', '000000-1111111111/9901');
    await apply([flow('iban', { transactionId: 'credit' })]);
    expect((await flows(scope())).items[0]).toMatchObject({ bankPairLinked: true });
    await expect(apply([flow('duplicate', { transactionId: 'debit' })])).rejects.toThrow();
    expect(await count('investment_flows')).toBe(1);
  });
  it('complete FX nepřekročí nativní broker kredit a interní převod zachová oba přesné měnové legy', async () => {
    await apply([
      product('A', { currency: 'CZK', accountId: 'bank' }),
      product('B', { currency: 'EUR', accountId: 'broker' }),
    ]);
    await tx('debit', -100000, 'bank');
    await tx('credit', 4000, 'broker', null, '2026-01-15', 'EUR', '000000-1111111111/9901');
    const fx = {
      transactionId: 'debit',
      fxEvidence: { sourceRef: 'Doložená směna', sourceDate: '2026-01-15' },
      allocations: [
        {
          productId: 'B',
          kind: 'principal_deposit',
          amountMinor: 4000,
          bankAmountMinor: 100000,
          currency: 'EUR',
          fxSourceRef: 'Kurz z dokladu',
          fxSourceDate: '2026-01-15',
        },
      ],
    };
    await expect(
      proposal([
        flow('wrong', { ...fx, allocations: [{ ...fx.allocations[0], amountMinor: 5000 }] }),
      ]),
    ).rejects.toThrow();
    const valid = await apply([flow('valid', fx)]);
    expect(await portfolioFlows(scope(), ['B'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 4000,
    });
    await decideApproved(scope(), valid, 'owner', 'revert');
    await apply([
      flow('internal-fx', {
        transactionId: 'credit',
        fxEvidence: fx.fxEvidence,
        allocations: [
          {
            productId: 'A',
            kind: 'internal_transfer',
            amountMinor: 100000,
            currency: 'CZK',
            counterProductId: 'B',
            counterAmountMinor: 4000,
            counterCurrency: 'EUR',
            fxSourceRef: 'Směna produktu',
            fxSourceDate: '2026-01-15',
          },
        ],
      }),
    ]);
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      currency: 'CZK',
      withdrawalsMinor: 100000,
    });
    expect(await portfolioFlows(scope(), ['B'], '2026-01-01', '2026-01-31')).toMatchObject({
      currency: 'EUR',
      ownContributionsMinor: 4000,
    });
    expect(await portfolioFlows(scope(), ['A', 'B'], '2026-01-01', '2026-01-31')).toMatchObject({
      currency: null,
      currenciesCombined: false,
      ownContributionsMinor: null,
      byCurrency: [
        { currency: 'CZK', ownContributionsMinor: 0, withdrawalsMinor: 0 },
        { currency: 'EUR', ownContributionsMinor: 0, withdrawalsMinor: 0 },
      ],
    });
  });

  it.each([
    ['částka', "UPDATE transactions SET amount=5000 WHERE id='credit'"],
    ['měna', "UPDATE transactions SET currency='USD' WHERE id='credit'"],
    ['datum mimo okno', "UPDATE transactions SET booked_at='2026-01-25' WHERE id='credit'"],
  ])(
    'pozdější změna kreditního FX legu (%s) vrátí doložený vklad ke kontrole',
    async (_, change) => {
      await apply([
        product('A', { currency: 'CZK', accountId: 'bank' }),
        product('B', { currency: 'EUR', accountId: 'broker' }),
      ]);
      await tx('debit', -100000, 'bank');
      await tx('credit', 4000, 'broker', null, '2026-01-15', 'EUR', '000000-1111111111/9901');
      await apply([
        flow('valid', {
          transactionId: 'debit',
          fxEvidence: { sourceRef: 'Doložená směna', sourceDate: '2026-01-15' },
          allocations: [
            {
              productId: 'B',
              kind: 'principal_deposit',
              amountMinor: 4000,
              bankAmountMinor: 100000,
              currency: 'EUR',
              fxSourceRef: 'Kurz z dokladu',
              fxSourceDate: '2026-01-15',
            },
          ],
        }),
      ]);
      expect((await flows(scope())).items[0]).toMatchObject({
        bankEvidenceNeedsReview: false,
        eligibleForConfirmedTotals: true,
        pairAmountMinor: 4000,
        pairCurrency: 'EUR',
      });
      await env.DB.prepare(change).run();
      expect((await flows(scope())).items[0]).toMatchObject({
        bankEvidenceNeedsReview: true,
        eligibleForConfirmedTotals: false,
      });
      expect(
        (await portfolioFlows(scope(), ['B'], '2026-01-01', '2026-01-31')).ownContributionsMinor,
      ).not.toBe(4000);
    },
  );

  it('kredit importovaný po návrhu jednostranného toku zablokuje schválení a označí uložený tok', async () => {
    await apply([product()]);
    await tx('debit', -100000, 'bank');
    const pending = await proposal([flow('single', { transactionId: 'debit' })]);
    await tx('credit', 100000, 'broker', null, '2026-01-15', 'CZK', '000000-1111111111/9901');
    await expect(decideApproved(scope(), pending, 'owner', 'apply')).rejects.toThrow();
    expect(await count('investment_flows')).toBe(0);
    await env.DB.prepare("DELETE FROM transactions WHERE id='credit'").run();
    await apply([flow('single', { transactionId: 'debit' })]);
    expect((await flows(scope())).items[0]).toMatchObject({ bankEvidenceNeedsReview: false });
    await tx('credit', 100000, 'broker', null, '2026-01-15', 'CZK', '000000-1111111111/9901');
    expect((await flows(scope())).items[0]).toMatchObject({
      bankEvidenceNeedsReview: true,
      eligibleForConfirmedTotals: false,
    });
  });

  it('výslovně zvolený protějšek se najde i za prvními třemi kandidáty', async () => {
    await apply([product()]);
    await tx('debit', -100000, 'bank');
    for (const id of ['c1', 'c2', 'c3', 'c4'])
      await tx(id, 100000, 'broker', null, '2026-01-15', 'CZK', '000000-1111111111/9901');
    await apply([flow('explicit', { transactionId: 'debit', pairTransactionId: 'c4' })]);
    expect((await flows(scope())).items[0]).toMatchObject({ pairTransactionId: 'c4' });
  });

  it('náhled výběru snímku ukáže všechny rozřešené zdroje', async () => {
    await apply([product()]);
    await apply([snapshot('A', 100000), snapshot('B', 200000), snapshot('C', 300000)]);
    const target = (await snapshots(scope())).items.find((r) => r.source_ref === 'C')!;
    const id = await proposal([{ kind: 'select_snapshot', valuationId: target.id }]);
    const preview = await getApprovedPreview(scope(), id);
    expect(preview.valuationCandidates.map((v) => v.sourceRef).sort()).toEqual(['A', 'B', 'C']);
  });

  it('dva shodné debety k jednomu kreditu vyžadují výslovnou volbu páru', async () => {
    await apply([product()]);
    await tx('debit', -100000, 'bank');
    await tx('debit2', -100000, 'bank');
    await tx('credit', 100000, 'broker', null, '2026-01-15', 'CZK', '000000-1111111111/9901');
    await expect(proposal([flow('auto', { transactionId: 'debit' })])).rejects.toThrow(/výslovně/);
    await apply([flow('explicit', { transactionId: 'debit', pairTransactionId: 'credit' })]);
    expect((await flows(scope())).items).toHaveLength(1);
  });

  it('oprava data historického toku pod novým ID nezaloží druhý tok ze stejného zdroje', async () => {
    await apply([product()]);
    await apply([flow('F')]);
    await expect(
      apply([
        flow('G', { sourceRef: 'Doložený syntetický výpis, řádek F', occurredAt: '2026-01-16' }),
      ]),
    ).rejects.toThrow();
    expect(await count('investment_flows')).toBe(1);
  });

  it('nový vlastní kredit s jinou částkou nezmění chybějící rozpis na dva prokázané vklady', async () => {
    await apply([product()]);
    await tx('debit', -100000, 'bank');
    const stale = await proposal([flow('stale', { transactionId: 'debit' })]);
    await apply([
      {
        kind: 'set_plan',
        planId: 'latePlan',
        productId: 'A',
        amountMinor: 100000,
        currency: 'CZK',
        startsOn: '2026-01-01',
        endsOn: '2026-01-31',
        recurrence: 'monthly',
        sourceRef: 'Doložený plán',
        enabled: true,
      },
    ]);
    const recorded = await apply([
      flow('existing', {
        transactionId: 'debit',
        allocations: [
          { productId: 'A', kind: 'principal_deposit', amountMinor: 100000, planId: 'latePlan' },
        ],
      }),
    ]);
    await tx('credit', 99000, 'broker', null, '2026-01-15', 'CZK', '000000-1111111111/9901');
    await expect(decideApproved(scope(), stale, 'owner', 'apply')).rejects.toThrow();
    await expect(
      proposal([
        flow('second', {
          amountMinor: 99000,
          transactionId: 'credit',
          allocations: [{ productId: 'A', kind: 'principal_deposit', amountMinor: 99000 }],
        }),
      ]),
    ).rejects.toThrow();
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 0,
      incompleteEvents: 1,
      recordedEventsComplete: false,
    });
    expect((await flows(scope())).items[0]).toMatchObject({ bankEvidenceNeedsReview: true });
    expect(await planActual(scope(), 'latePlan', '2026-01-01', '2026-01-31')).toMatchObject({
      actualMinor: 0,
      differenceMinor: 100000,
      unverifiedOrIncompletePayments: 1,
    });
    expect(recorded).toBeTruthy();
  });

  it('single-leg internal nemůže skrýt externí platbu z jiného účtu; obě doložené orientace fungují', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts(id,tenant_id,name,number,bank_code,kind,owner_person_id) VALUES('broker2','t1','Druhý broker','000000-3333333333','9903','investment','p1')",
    ).run();
    await apply([product('A'), product('B', { accountId: 'broker2' })]);
    await tx('external', -100000, 'bank');
    const allocations = [
      { productId: 'A', counterProductId: 'B', kind: 'internal_transfer', amountMinor: 100000 },
    ];
    await expect(
      proposal([flow('bad-internal', { transactionId: 'external', allocations })]),
    ).rejects.toThrow();
    await tx('source', -100000, 'broker', null, '2026-02-15', 'CZK', '000000-3333333333/9903');
    await apply([
      flow('source-flow', { transactionId: 'source', occurredAt: '2026-02-15', allocations }),
    ]);
    await tx('destination', 100000, 'broker2', null, '2026-03-15', 'CZK', '000000-2222222222/9902');
    await apply([
      flow('destination-flow', {
        transactionId: 'destination',
        occurredAt: '2026-03-15',
        allocations,
      }),
    ]);
    expect(await portfolioFlows(scope(), ['A', 'B'], '2026-01-01', '2026-03-31')).toMatchObject({
      ownContributionsMinor: 0,
      withdrawalsMinor: 0,
    });
    await expect(
      env.DB.prepare(
        `INSERT INTO investment_flows(id,tenant_id,occurred_at,currency,amount,transaction_id,source_ref,source_key,source_date,verification,verified_on,allocations,evidence_state) VALUES('raw','t1','2026-01-15','CZK',100000,'external','proof','raw','2026-01-15','verified','2026-01-15',?1,'complete')`,
      )
        .bind(JSON.stringify(allocations))
        .run(),
    ).rejects.toThrow();
  });
  it('pojistný důkaz závisí na souhrnu rolí produktu, nikoli délce array', async () => {
    await apply([product('I', { assetType: 'insurance', accountId: null })]);
    for (const allocations of [
      [{ productId: 'I', kind: 'principal_deposit', amountMinor: 120000 }],
      [
        { productId: 'I', kind: 'principal_deposit', amountMinor: 60000 },
        { productId: 'I', kind: 'principal_deposit', amountMinor: 60000 },
      ],
    ]) {
      await expect(
        proposal([flow('insurance', { amountMinor: 120000, allocations })]),
      ).rejects.toThrow('pojistné');
    }
    await apply([
      flow('insurance', {
        amountMinor: 120000,
        allocations: [{ productId: 'I', kind: 'principal_deposit', amountMinor: 120000 }],
        insuranceBreakdowns: [
          {
            productId: 'I',
            sourceRef: 'Výslovně doložená plně investiční složka, syntetický řádek',
            sourceDate: '2026-01-15',
            allInvestment: true,
          },
        ],
      }),
    ]);
    expect(await portfolioFlows(scope(), ['I'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 120000,
    });
  });

  it('nově zjištěná IBAN identita zneplatní dvě single observations a schválené odstranění umožní jedinou opravenou evidenci', async () => {
    const bankIban = ['CZ00', '0000', '0000', '0000', '0000', '0011'].join(''),
      brokerIban = ['CZ00', '0000', '0000', '0000', '0000', '0022'].join('');
    await apply([product()]);
    await tx('debit', -100000, 'bank', null, '2026-01-15', 'CZK', brokerIban);
    await tx('credit', 100000, 'broker', null, '2026-01-15', 'CZK', bankIban);
    await apply([flow('out-observation', { transactionId: 'debit' })]);
    await apply([flow('in-observation', { transactionId: 'credit' })]);
    expect(await count('investment_flows')).toBe(2);
    await applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
      { action: 'update', entity: 'accounts', id: 'bank', values: { iban: bankIban } },
      { action: 'update', entity: 'accounts', id: 'broker', values: { iban: brokerIban } },
    ]);
    expect((await flows(scope())).items.every((f) => f.bankEvidenceNeedsReview)).toBe(true);
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 0,
      incompleteEvents: 2,
      recordedEventsComplete: false,
    });
    const remove = await apply([{ kind: 'remove_flow', flowId: 'in-observation' }]);
    const canonical = await apply([
      flow('out-observation', {
        transactionId: 'debit',
        sourceRef: 'Doložené sjednocení obou stran',
      }),
    ]);
    expect(await count('investment_flows')).toBe(1);
    expect((await flows(scope())).items[0]).toMatchObject({
      bankPairLinked: true,
      bankEvidenceNeedsReview: false,
    });
    expect(await portfolioFlows(scope(), ['A'], '2026-01-01', '2026-01-31')).toMatchObject({
      ownContributionsMinor: 100000,
      incompleteEvents: 0,
    });
    const audits = await count('audit_log');
    await expect(decideApproved(scope(), remove, 'owner', 'revert')).rejects.toThrow();
    expect(await count('audit_log')).toBe(audits);
    expect(await count('investment_flows')).toBe(1);
    expect(canonical).toBeTruthy();
  });

  it('bankovní náhled zobrazuje zmrazený účet, podepsanou částku a protistranu a odmítne změněný kontext', async () => {
    await apply([product()]);
    await tx();
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name='Původní <script>test</script>',bank_tx_id='synthetic-bank-reference' WHERE id='debit'",
    ).run();
    const id = await proposal([flow('preview', { transactionId: 'debit' })]);
    await env.DB.prepare("UPDATE accounts SET name='Nový název banky' WHERE id='bank'").run();
    await env.DB.prepare(
      "UPDATE transactions SET counterparty_name='Nová protistrana' WHERE id='debit'",
    ).run();
    const preview = await getApprovedPreview(scope(), id);
    expect(preview.bankReferences[0]).toMatchObject({
      accountName: 'Banka',
      bookedAt: '2026-01-15',
      amountMinor: -100000,
      counterpartyName: 'Původní <script>test</script>',
      bankReference: 'synthetic-bank-reference',
    });
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const page = await app.request(
      `https://app.test/t/t1/zmeny/${id}`,
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(page.status).toBe(200);
    const html = (await page.text()).replace(/\u00a0/g, ' ');
    expect(html).toContain('Zmrazené bankovní podklady');
    expect(html).toContain('−1 000,00 CZK');
    expect(html).toContain('Původní &#60;script&#62;test&#60;/script&#62;');
    expect(html).not.toContain('Nová protistrana');
    expect(html).not.toContain('<script>test');
    expect(html).toContain('Složka 1');
    await expect(decideApproved(scope(), id, 'owner', 'apply')).rejects.toThrow();
    expect(await count('investment_flows')).toBe(0);
  });

  it('investiční host čte evidence bez bankovních údajů; SSR pouze escapuje zdrojové URL', async () => {
    await apply([product('A', { name: '<script>test</script>' })]);
    await tx();
    await apply([flow('F', { transactionId: 'debit', sourceRef: 'javascript:alert(1)' })]);
    const guest = (await flows(scope('guest'))).items[0]!;
    expect(guest).not.toHaveProperty('transactionId');
    expect(guest).not.toHaveProperty('counterparty_account');
    expect((await products(scope('guest'))).items[0]!.account_name).toBeNull();
    expect((await products(scope('guest'))).items[0]).not.toHaveProperty('account_id');
    expect((await products(scope('guest'))).items[0]).toMatchObject({ accountLinked: true });
    await env.DB.prepare(`INSERT INTO users(id,email) VALUES('guest','guest@example.com')`).run();
    await env.DB.prepare(
      `INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','guest','guest','["investments"]')`,
    ).run();
    const guestToken = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'guest','2999-01-01')",
    )
      .bind(await sha256Hex(guestToken))
      .run();
    const guestHeaders = { cookie: `__Host-session=${guestToken}` };
    const entry = await app.request('https://app.test/t/t1/', { headers: guestHeaders }, env);
    expect(entry.status).toBe(303);
    expect(entry.headers.get('location')).toBe('/t/t1/investice');
    const guestPage = await app.request(
      'https://app.test/t/t1/investice',
      { headers: guestHeaders },
      env,
    );
    const guestHtml = await guestPage.text();
    expect(guestPage.status).toBe(200);
    expect(guestHtml).not.toContain('Investiční účet');
    expect(guestHtml).not.toContain('/zmeny');
    expect(guestHtml).toContain('Přiřazený účet');

    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const guestFlows = await (
      await app.request('https://app.test/t/t1/investice/toky', { headers: guestHeaders }, env)
    ).text();
    expect(guestFlows).toContain('Skutečné toky a rozpisy');
    expect(guestFlows).not.toContain('Investiční účet');
    const page = await app.request(
      'https://app.test/t/t1/investice/toky',
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(
      '<a class="cat-tab active" href="/t/t1/investice/toky" aria-current="page">Toky a plány',
    );
    expect(html).not.toContain('<h2>Produkty</h2>');
    expect(html).not.toContain('<script>test');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('javascript:alert(1)');
  });
});
describe('odstranění snímku a duplicitního produktu', () => {
  const snapshotIds = () =>
    env.DB.prepare("SELECT id, selected FROM valuations WHERE product_id='A' ORDER BY as_of")
      .all<{ id: string; selected: number }>()
      .then((r) => r.results);

  it('odstraní produkt se všemi snímky v jedné sadě a undo obnoví vše', async () => {
    await apply([
      product(),
      snapshot('Tabulka 1', 100000, { origin: 'sheets', asOf: '2026-01-31' }),
      snapshot('Tabulka 2', 120000, { origin: 'sheets' }),
    ]);
    const ids = await snapshotIds();
    expect(ids).toHaveLength(2);
    await expect(proposal([{ kind: 'remove_product', productId: 'A' }])).rejects.toThrow(
      /2 snímků/,
    );
    const id = await apply([
      ...ids.map((r) => ({ kind: 'remove_snapshot', valuationId: r.id })),
      { kind: 'remove_product', productId: 'A' },
    ]);
    expect(await count('valuations')).toBe(0);
    expect(await count('investment_products')).toBe(0);
    await decideApproved(scope(), id, 'owner', 'revert');
    expect(await count('investment_products')).toBe(1);
    expect(await snapshotIds()).toEqual(ids);
  });

  it('produkt s toky ani s mapováním neodstraní', async () => {
    await apply([product(), flow()]);
    await expect(proposal([{ kind: 'remove_product', productId: 'A' }])).rejects.toThrow(/toky/);
    await apply([product('B')]);
    await apply([
      {
        kind: 'set_mapping',
        mappingId: 'm1',
        productId: 'B',
        accountId: 'bank',
        counterpartyAccount: '000000-2222222222/9902',
        vs: '12',
        direction: 'out',
        validFrom: '2026-01-01',
        recurrence: 'monthly',
        enabled: true,
      },
    ]);
    await expect(proposal([{ kind: 'remove_product', productId: 'B' }])).rejects.toThrow(
      /mapování/,
    );
  });

  it('vybraný snímek mezi více zdroji odstraní až po výběru jiného', async () => {
    await apply([product(), snapshot('Zdroj A', 100000), snapshot('Zdroj B', 100000)]);
    const ids = await snapshotIds();
    const chosen = ids.find((r) => r.selected === 1)!;
    const other = ids.find((r) => r.selected === 0)!;
    await expect(proposal([{ kind: 'remove_snapshot', valuationId: chosen.id }])).rejects.toThrow(
      /select_snapshot/,
    );
    await apply([{ kind: 'remove_snapshot', valuationId: other.id }]);
    // Zdroj přidaný až po návrhu odstranění: schválení se odmítne, výběr nezůstane prázdný.
    const stale = await proposal([{ kind: 'remove_snapshot', valuationId: chosen.id }]);
    await apply([snapshot('Zdroj C', 100000)]);
    await expect(decideApproved(scope(), stale, 'owner', 'apply')).rejects.toThrow();
    expect(await count('valuations')).toBe(2);
  });

  it('účetní snímek z výpisu neodstraní', async () => {
    await env.DB.prepare(
      "INSERT INTO valuations(id,tenant_id,account_id,as_of,value,currency,source,state,selected) VALUES('acc-v','t1','broker','2026-03-31',100,'CZK','manual','valid',1)",
    ).run();
    await expect(proposal([{ kind: 'remove_snapshot', valuationId: 'acc-v' }])).rejects.toThrow(
      /produktový snímek/,
    );
  });
});

describe('kolize klíče zdroje toku (RFIN-73)', () => {
  const same = { sourceRef: 'Syntetický kupón 2026', sourceDate: '2026-01-15' };
  it('dva toky se stejným zdrojem a dnem v jedné sadě odmítne už návrh', async () => {
    await apply([product()]);
    const error = await proposal([flow('G', same), flow('H', same)]).catch((e: Error) => e);
    expect(error).toBeInstanceOf(FlowSourceConflictError);
    expect((error as Error).message).toContain('operace 2 (record_flow H');
    expect((error as Error).message).toContain('operace 1 (record_flow G');
    expect((error as Error).message).toContain('rozlište sourceRef');
    expect(await count('change_sets')).toBe(1);
  });

  it('kolizi s uloženým tokem odmítne při návrhu, rozlišený sourceRef projde', async () => {
    await apply([product()]);
    await apply([flow('G', same)]);
    await expect(proposal([flow('H', same)])).rejects.toThrow(
      /operace 1 \(record_flow H, 2026-01-15, amountMinor 100000 CZK, sourceRef „Syntetický kupón 2026“.*uložený tok G/,
    );
    await expect(proposal([flow('G', { ...same, amountMinor: 100000 })])).resolves.toBeTypeOf(
      'string',
    );
    await apply([flow('H', { ...same, sourceRef: 'Syntetický kupón 2026, pohyb tx-2' })]);
    expect(await count('investment_flows')).toBe(2);
    await apply([{ kind: 'remove_flow', flowId: 'G' }, flow('I', same)]);
    expect(
      await env.DB.prepare(
        'SELECT group_concat(id) AS ids FROM investment_flows ORDER BY id',
      ).first('ids'),
    ).toBe('H,I');
  });

  it('kolizi s čekající sadou jen varuje a schválení druhé sady vrátí konkrétní hlášku', async () => {
    await apply([product()]);
    const first = await proposal([flow('G', same)]);
    const warnings: string[] = [];
    const second = await proposeInvestment(
      scope(),
      'owner',
      { reason: 'Druhý návrh', operations: [flow('H', same)] },
      warnings,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`tok G v čekající sadě ${first}`);
    await decideApproved(scope(), first, 'owner', 'apply');
    const error = await decideApproved(scope(), second, 'owner', 'apply').catch((e: Error) => e);
    expect(error).toBeInstanceOf(FlowSourceConflictError);
    expect((error as Error).message).toContain(
      'investiční tok se stejným zdrojem a dnem už existuje (tok G, sourceRef „Syntetický kupón 2026“, sourceDate 2026-01-15',
    );
    expect((error as Error).message).not.toContain('očekávaném stavu');
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id=?1')
        .bind(second)
        .first('status'),
    ).toBe('proposed');

    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const body = new URLSearchParams({ zpet: 'ceka', typ: '', potvrzeno: '1', akce: 'schvalit' });
    body.append('id', second);
    const session = `__Host-session=${token}`;
    const res = await app.request(
      'https://app.test/t/t1/ke-schvaleni/sady',
      { method: 'POST', headers: { cookie: session, origin: 'https://app.test' }, body },
      env,
    );
    expect(res.status).toBe(303);
    const flash = res.headers
      .getSetCookie()
      .find((c) => c.startsWith('__Host-rf_flash='))!
      .split(';')[0];
    const html = await (
      await app.request(
        `https://app.test${res.headers.get('location')}`,
        { headers: { cookie: `${session}; ${flash}` } },
        env,
      )
    ).text();
    expect(html).toContain('investiční tok se stejným zdrojem a dnem už existuje');
  });
});
describe('hromadné párování a čistý přírůstek', () => {
  const rule = (id: string, direction: 'in' | 'out') => ({
    kind: 'set_mapping',
    mappingId: id,
    productId: 'A',
    accountId: 'bank',
    counterpartyAccount: '000000-2222222222/9902',
    vs: '12',
    direction,
    validFrom: '2026-01-01',
    recurrence: 'irregular',
    enabled: true,
  });
  const period = { from: '2026-01-01', to: '2026-12-31' };
  it('navrhne sady z jednoznačných kandidátů, přeskočí FX a čekající, schválené znovu nenavrhne', async () => {
    await apply([product(), rule('MO', 'out'), rule('MI', 'in'), snapshot()]);
    await tx('d1', -50000, 'bank', null, '2026-01-15');
    await tx('d2', -30000, 'bank', null, '2026-02-15');
    await tx('c1', 10000, 'bank', null, '2026-03-10');
    await tx('d3', -20000, 'bank', null, '2026-04-15');
    await tx('fx', -7000, 'bank', null, '2026-02-20', 'EUR');
    await tx('other', -9000, 'bank', null, '2026-02-21', 'CZK', '000000-3333333333/9903');

    const before = await productPerformance(scope());
    expect(before.items[0]).toMatchObject({
      netGainMinor: null,
      netGainState: 'no_recorded_flows',
    });

    const first = await proposeInvestmentMatches(scope(), 'owner', period);
    expect(first).toMatchObject({
      proposedFlows: 4,
      skipped: { needsFx: 1, ambiguous: 0, alreadyPending: 0 },
      unmappedTransactions: 1,
      requiresExplicitConfirmation: true,
    });
    expect(first.createdSets).toHaveLength(1);
    expect(await count('investment_flows')).toBe(0);
    const again = await proposeInvestmentMatches(scope(), 'owner', period);
    expect(again.createdSets).toHaveLength(0);
    expect(again.skipped.alreadyPending).toBe(4);

    await decideApproved(scope(), first.createdSets[0]!.changeSetId, 'owner', 'apply');
    expect(await count('investment_flows')).toBe(4);
    const kinds = (await flows(scope(), { limit: 10 })).items.map((f) => f.allocations[0].kind);
    expect(kinds.sort()).toEqual([
      'principal_deposit',
      'principal_deposit',
      'principal_deposit',
      'principal_withdrawal',
    ]);
    const after = await proposeInvestmentMatches(scope(), 'owner', period);
    expect(after.createdSets).toHaveLength(0);
    expect(after.proposedFlows).toBe(0);

    const perf = await productPerformance(scope());
    expect(perf.items[0]).toMatchObject({
      valueMinor: 100000,
      valueAsOf: '2026-03-31',
      contributionsMinor: 80000,
      withdrawalsMinor: 10000,
      netContributedMinor: 70000,
      netGainMinor: 30000,
      netGainState: 'known',
      recordedFlowCount: 3,
      flowsAfterValuation: 1,
      firstRecordedFlowAt: '2026-01-15',
    });
    expect(perf.byCurrency).toEqual([
      {
        currency: 'CZK',
        productsWithKnownGain: 1,
        valueMinor: 100000,
        netContributedMinor: 70000,
        netGainMinor: 30000,
      },
    ]);
    expect(perf.historyCoverageVerified).toBe(false);
  });
  it('oba legy vlastního převodu navrhne jednou s datem odchozího legu', async () => {
    await apply([
      product(),
      rule('MO', 'out'),
      {
        ...rule('BI', 'in'),
        accountId: 'broker',
        counterpartyAccount: '000000-1111111111/9901',
      },
    ]);
    await tx('in-leg', 40000, 'broker', null, '2026-01-13', 'CZK', '000000-1111111111/9901');
    await tx('out-leg', -40000, 'bank', null, '2026-01-15');
    const res = await proposeInvestmentMatches(scope(), 'owner', period);
    expect(res).toMatchObject({
      proposedFlows: 1,
      rejectedByValidation: 0,
      skipped: { alreadyPending: 1 },
    });
    await decideApproved(scope(), res.createdSets[0]!.changeSetId, 'owner', 'apply');
    expect((await flows(scope(), { limit: 10 })).items).toMatchObject([
      { occurred_at: '2026-01-15', pairTransactionId: 'in-leg' },
    ]);
    const again = await proposeInvestmentMatches(scope(), 'owner', period);
    expect(again.proposedFlows).toBe(0);
  });
  it('předběžná kontrola protějšku porovnává alfanumerické číslo účtu bez ohledu na velikost písmen', async () => {
    await env.DB.prepare("UPDATE accounts SET number='000000-AbCd' WHERE id='broker'").run();
    await tx('out-mixed', -7000, 'bank', null, '2026-02-03', 'CZK', 'ABCD/9902');
    await tx('in-mixed', 7000, 'broker', null, '2026-02-03', 'CZK', '000000-1111111111/9901');
    expect(await scope().prepare(BANK_POSSIBLE_SQL, 'out-mixed').first()).toBeTruthy();
  });
  it('převod mezi dvěma mapovanými produkty nechá ke kontrole', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts(id,tenant_id,name,number,bank_code,kind,owner_person_id) VALUES('broker2','t1','Druhý broker','000000-3333333333','9903','investment','p1')",
    ).run();
    await apply([
      product('A'),
      product('B', { accountId: 'broker2' }),
      {
        ...rule('AO', 'out'),
        accountId: 'broker',
        counterpartyAccount: '000000-3333333333/9903',
      },
      {
        ...rule('BI', 'in'),
        productId: 'B',
        accountId: 'broker2',
        counterpartyAccount: '000000-2222222222/9902',
      },
    ]);
    await tx('a-out', -5000, 'broker', null, '2026-02-02', 'CZK', '000000-3333333333/9903');
    await tx('b-in', 5000, 'broker2', null, '2026-02-02', 'CZK', '000000-2222222222/9902');
    const res = await proposeInvestmentMatches(scope(), 'owner', period);
    expect(res).toMatchObject({ proposedFlows: 0, skipped: { ambiguous: 2 } });
  });
  it('poplatek stržený z účtu produktu neodečte podruhé, zaplacený zvenku ano', async () => {
    await apply([product(), snapshot('Zdroj A', 9900)]);
    await tx('dep', -10000, 'bank', null, '2026-01-10');
    await tx('fee-in', -100, 'broker', null, '2026-01-20', 'CZK', '000000-4444444444/9904');
    const fee = (id: string, transactionId: string, date: string) =>
      flow(id, {
        transactionId,
        occurredAt: date,
        sourceDate: date,
        amountMinor: 100,
        allocations: [{ productId: 'A', kind: 'fee', amountMinor: 100 }],
      });
    await apply([
      flow('D', {
        transactionId: 'dep',
        occurredAt: '2026-01-10',
        sourceDate: '2026-01-10',
        amountMinor: 10000,
        allocations: [{ productId: 'A', kind: 'principal_deposit', amountMinor: 10000 }],
      }),
      fee('FI', 'fee-in', '2026-01-20'),
    ]);
    expect((await productPerformance(scope())).items[0]).toMatchObject({
      netGainMinor: -100,
      costsOutsideMinor: 0,
    });
    await tx('fee-out', -100, 'bank', null, '2026-01-25', 'CZK', '000000-4444444444/9904');
    await apply([fee('FO', 'fee-out', '2026-01-25')]);
    expect((await productPerformance(scope())).items[0]).toMatchObject({
      netGainMinor: -200,
      costsOutsideMinor: 100,
    });
  });
  it('rozdělí kandidáty po 20 a respektuje maxSets; host ani člen nenavrhují', async () => {
    await apply([product(), rule('MO', 'out')]);
    for (let i = 0; i < 45; i++)
      await tx(
        `d${i}`,
        -1000 - i,
        'bank',
        null,
        `2026-0${1 + Math.floor(i / 28)}-${String(1 + (i % 28)).padStart(2, '0')}`,
      );
    const res = await proposeInvestmentMatches(scope(), 'owner', { ...period, maxSets: 2 });
    expect(res.createdSets.map((s) => s.flowCount)).toEqual([20, 20]);
    expect(res.remainingCandidates).toBe(5);
    await expect(proposeInvestmentMatches(scope('guest'), 'owner', period)).rejects.toThrow();
    await expect(proposeInvestmentMatches(scope('member'), 'owner', period)).rejects.toThrow();
  });
  it('odmítnutý kandidát se izoluje i při maxSets 1 a rozpor snímků přírůstek nezná', async () => {
    await apply([product(), rule('MO', 'out'), snapshot()]);
    await tx('bad', -1000, 'bank', null, '2026-01-02');
    await env.DB.prepare(
      "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,counterparty_account) VALUES('bad-credit','t1','broker','bad-credit','2026-01-02',999,'CZK','000000-1111111111/9901')",
    ).run();
    for (let i = 0; i < 21; i++)
      await tx(`ok${i}`, -2000 - i, 'bank', null, `2026-02-${String(1 + i).padStart(2, '0')}`);
    const res = await proposeInvestmentMatches(scope(), 'owner', { ...period, maxSets: 1 });
    expect(res).toMatchObject({ proposedFlows: 20, remainingCandidates: 1 });
    expect(res.rejectedTransactionIds).toEqual(['bad']);
    const next = await proposeInvestmentMatches(scope(), 'owner', {
      ...period,
      skipTransactionIds: ['bad'],
    });
    expect(next.skipped).toMatchObject({ skippedByCaller: 1, alreadyPending: 20 });
    expect(next).toMatchObject({ proposedFlows: 1, remainingCandidates: 0 });
    await decideApproved(scope(), res.createdSets[0]!.changeSetId, 'owner', 'apply');
    expect((await productPerformance(scope())).items[0]).toMatchObject({ netGainState: 'known' });
    await apply([snapshot('Zdroj B', 200000)]);
    expect((await productPerformance(scope())).items[0]).toMatchObject({
      netGainMinor: null,
      netGainState: 'snapshot_conflict',
    });
  });
  it('neověřený tok přírůstek nezná a stránka ukáže sekci přírůstku', async () => {
    await apply([product(), snapshot()]);
    await apply([flow('F', { verification: 'unverified', verifiedOn: null })]);
    const perf = await productPerformance(scope());
    expect(perf.items[0]).toMatchObject({
      netGainMinor: null,
      unverifiedOrIncompleteFlows: 1,
    });
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const page = await app.request(
      'https://app.test/t/t1/investice',
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    const html = await page.text();
    expect(html).toContain('Čistý přírůstek podle zaznamenaných plateb');
    expect(html).toContain('Neznámý – chybí zaznamenané platby');
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1001) INSERT INTO investment_products(id,tenant_id,name,platform,asset_type,person_id,currency) SELECT 'bulk'||i,'t1','Produkt '||i,'Testovací platforma','fund','p1','CZK' FROM n",
    ).run();
    const limited = await app.request(
      'https://app.test/t/t1/investice',
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(limited.status).toBe(200);
    expect(await limited.text()).toContain('Souhrn přírůstku teď není k dispozici');
  });
});
describe('přesnost a termíny', () => {
  it('nepoužívá float pro desetinné množství nebo velké součty', () => {
    expect(decimal('0.100000000000000001')).toBe('0.100000000000000001');
    expect(investmentMoney(123, 'JPY')).toBe('123 JPY');
    expect(investmentMoney(123, 'KWD')).toBe('0,123 KWD');
    expect(decimal('0.000')).toBe('0');
    for (const text of ['1,5', '1e2', '-1', 'NaN', '1 000', '01'])
      expect(() => decimal(text)).toThrow();
    expect(
      flowBoundary(
        [{ productId: 'A', counterProductId: 'B', kind: 'internal_transfer', amountMinor: 25000 }],
        new Set(['B']),
      ),
    ).toMatchObject({ ownContributions: 25000, withdrawals: 0 });
    expect(planDates('2024-01-31', '2024-03-31', 'monthly')).toEqual([
      '2024-01-31',
      '2024-02-29',
      '2024-03-31',
    ]);
    expect(planDates('2020-01-01', '2030-01-01', 'monthly', '2020-01-02')).toHaveLength(120);
  });
});
