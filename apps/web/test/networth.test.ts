import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { decideApproved, getApprovedPreview } from '../src/mcp/approved-changes';
import { ToolError, type ToolContext } from '../src/mcp/tools';
import { proposeNetWorth } from '../src/networth/domain';
import { loadNetWorthData, loanDetailView, netWorthOn } from '../src/networth/read';
import type { NetWorthOp } from '../src/networth/schema';
import { NETWORTH_TOOLS } from '../src/networth/tools';
import { pragueDate } from '../src/recurrence/run';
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

async function apply(operations: NetWorthOp[], s = scope()) {
  const id = await proposeNetWorth(s, 'owner', { reason: 'test', operations });
  await decideApproved(s, id, 'owner', 'apply', 'ui');
  return id;
}

const LOAN: NetWorthOp = {
  kind: 'set_loan',
  loanId: 'mortgage',
  name: 'Hypotéka',
  direction: 'liability',
  counterparty: 'Testovací banka',
  currency: 'CZK',
  accountId: 't1-l',
  installmentMinor: 1_200_000,
  installmentDay: 15,
  installmentSource: 'smlouva čl. 3',
  rentalPropertyId: 'flat',
  rentalShareNumerator: 1,
  rentalShareDenominator: 4,
  rentalShareEvidence: 'rozpis úvěru',
};

async function tx(id: string, date: string, amount: number, account = 't1-b', tenant = 't1') {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, 'CZK')`,
  )
    .bind(id, tenant, account, date, amount)
    .run();
}

beforeEach(async () => {
  for (const t of [
    'loan_payments',
    'loan_rates',
    'loan_balances',
    'loans',
    'networth_asset_values',
    'networth_assets',
    'subscription_payments',
    'subscriptions',
    'valuations',
    'investment_products',
    'rental_properties',
    'audit_log',
    'change_sets',
    'transactions',
    'statements',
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
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["networth"]'),
        ('t1', 'guesttx', 'guest', '["transactions"]'), ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name, active) VALUES ('p1', 't1', 'Jana', 1), ('p2', 't2', 'Cizí', 1)",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind, currency) VALUES
        ('t1-b', 't1', 'Běžný účet Alfa', '0000', '000000-1111111112', 'current', 'CZK'),
        ('t1-l', 't1', 'Úvěrový účet', '0000', '000000-1111111114', 'loan', 'CZK'),
        ('t2-b', 't2', 'Cizí běžný', '0000', '000000-2222222222', 'current', 'CZK')`,
    ),
    env.DB.prepare(
      "INSERT INTO rental_properties (tenant_id, id, name) VALUES ('t1', 'flat', 'Byt k pronájmu')",
    ),
    env.DB.prepare(
      `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, period_from, period_to,
        opening_balance, closing_balance, status, balance_difference, processed_at) VALUES
        ('s1', 't1', 't1-b', 's1', 's1', 'upload', '2026-11-01', '2026-11-30', 100, 250_000_00, 'imported', 0, '2026-12-01'),
        ('s2', 't1', 't1-l', 's2', 's2', 'upload', '2026-11-01', '2026-11-30', 100, -3_000_000_00, 'imported', 0, '2026-12-01')`,
    ),
  ]);
});

describe('čisté jmění: zápisy přes schvalovanou sadu', () => {
  it('návrh nic nemění, schválení zapíše s auditem a vrácení vrátí', async () => {
    const id = await proposeNetWorth(scope(), 'owner', {
      reason: 'Nová hypotéka',
      operations: [
        LOAN,
        {
          kind: 'record_loan_balance',
          balanceId: 'b1',
          loanId: 'mortgage',
          asOf: '2026-11-30',
          principalMinor: 3_000_000_00,
          sourceRef: 'roční výpis úvěru',
          sourceDate: '2026-12-02',
          verification: 'verified',
        },
        {
          kind: 'set_loan_rate',
          rateId: 'r1',
          loanId: 'mortgage',
          validFrom: '2024-01-01',
          ratePercent: '4,79',
          sourceRef: 'smlouva',
        },
      ],
    });
    expect(await count('SELECT count(*) AS n FROM loans')).toBe(0);
    const preview = await getApprovedPreview(scope(), id, {}, 'ui');
    expect(preview).toMatchObject({
      policy: 'mcp_networth_v1',
      module: 'networth',
      operationCount: 3,
    });
    const page = await html(await get(`/t/t1/zmeny/${id}`));
    expect(page).toContain('Doložená jistina');
    expect(page).toContain('3 000 000,00 CZK');
    expect(page).toContain('4,79 %');
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    expect(await count('SELECT count(*) AS n FROM loans WHERE rental_share_denominator = 4')).toBe(
      1,
    );
    expect(await count("SELECT count(*) AS n FROM loan_rates WHERE rate = '4.79'")).toBe(1);
    expect(await count('SELECT count(*) AS n FROM audit_log WHERE change_set_id = ?1', id)).toBe(3);
    await decideApproved(scope(), id, 'owner', 'revert', 'ui');
    expect(await count('SELECT count(*) AS n FROM loans')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM loan_balances')).toBe(0);
  });

  it('jen aktuální vlastník navrhuje; člen a host nic nezapíší ani přes formulář', async () => {
    await expect(
      proposeNetWorth(scope('t1', 'member'), 'member', { reason: 'x', operations: [LOAN] }),
    ).rejects.toBeInstanceOf(TenantAccessError);
    const res = await post(
      '/t/t1/jmeni/uvery',
      { nazev: 'X', protistrana: 'Y', mena: 'CZK' },
      'member',
    );
    expect(res.status).toBe(403);
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
  });

  it('cizí rodina: odkazy do jiné domácnosti se odmítnou a data se nemíchají', async () => {
    await apply([
      {
        ...LOAN,
        rentalPropertyId: null,
        rentalShareNumerator: null,
        rentalShareDenominator: null,
        rentalShareEvidence: null,
      },
    ]);
    await expect(
      proposeNetWorth(scope('t2'), 'other', {
        reason: 'x',
        operations: [
          {
            kind: 'record_loan_balance',
            balanceId: 'evil',
            loanId: 'mortgage',
            asOf: '2026-11-30',
            principalMinor: 1,
            sourceRef: 'x',
            sourceDate: '2026-11-30',
            verification: 'unverified',
          },
        ],
      }),
    ).rejects.toThrow('neexistující, cizí');
    await expect(
      proposeNetWorth(scope('t1'), 'owner', {
        reason: 'x',
        operations: [
          {
            ...LOAN,
            loanId: 'l2',
            personId: 'p2',
            rentalPropertyId: null,
            rentalShareNumerator: null,
            rentalShareDenominator: null,
            rentalShareEvidence: null,
          },
        ],
      }),
    ).rejects.toThrow('neexistující, cizí');
    const other = await netWorthOn(scope('t2'), '2026-12-01');
    expect(other.view.items.map((i) => i.refId)).toEqual(['t2-b']);
  });

  it('splátka: jen skutečný pohyb ve směru a měně úvěru, jednou; rozpis jen celý a přesně', async () => {
    await apply([LOAN]);
    await tx('pay1', '2026-12-15', -1_200_000);
    await tx('incoming', '2026-12-15', 1_200_000);
    const pay = (
      over: Partial<Extract<NetWorthOp, { kind: 'record_loan_payment' }>> = {},
    ): NetWorthOp => ({
      kind: 'record_loan_payment',
      paymentId: crypto.randomUUID(),
      loanId: 'mortgage',
      paymentKind: 'regular',
      transactionId: 'pay1',
      ...over,
    });
    const propose = (op: NetWorthOp) =>
      proposeNetWorth(scope(), 'owner', { reason: 'splátka', operations: [op] });
    await expect(propose(pay({ transactionId: 'incoming' }))).rejects.toThrow('odchozí');
    await expect(
      propose(pay({ principalMinor: 1_000_000, interestMinor: 200_000 })),
    ).rejects.toThrow('Rozpis splátky');
    await expect(
      propose(
        pay({
          principalMinor: 1_000_000,
          interestMinor: 190_000,
          feesMinor: 0,
          splitSourceRef: 'rozpis',
        }),
      ),
    ).rejects.toThrow('přesně rovnat');
    await apply([
      pay({
        paymentId: 'first',
        principalMinor: 1_000_000,
        interestMinor: 199_000,
        feesMinor: 1_000,
        splitSourceRef: 'rozpis banky',
      }),
    ]);
    expect(
      await env.DB.prepare(
        'SELECT paid_on, amount, account_id, principal FROM loan_payments',
      ).first(),
    ).toEqual({
      paid_on: '2026-12-15',
      amount: 1_200_000,
      account_id: 't1-b',
      principal: 1_000_000,
    });
    await expect(propose(pay())).rejects.toThrow('jeden pohyb se celý nezapočte dvakrát');
    await expect(
      env.DB.prepare(
        `INSERT INTO loan_payments (tenant_id, id, loan_id, kind, paid_on, amount, transaction_id, account_id)
         VALUES ('t1', 'dup', 'mortgage', 'regular', '2026-12-15', 1200000, 'pay1', 't1-b')`,
      ).run(),
    ).rejects.toThrow();
    // Pohyb zabraný předplatným se jako splátka nezapočte (ani zápisem mimo aplikaci).
    await tx('sub', '2026-12-10', -1_200_000);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO subscriptions (tenant_id, id, name, frequency, valid_from) VALUES ('t1', 'sub1', 'Služba', 'monthly', '2026-01-10')",
      ),
      env.DB.prepare(
        `INSERT INTO subscription_payments (tenant_id, id, subscription_id, period, transaction_tenant_id, transaction_id, account_id, booked_at, amount, currency)
         VALUES ('t1', 'sp', 'sub1', '2026-12-10', 't1', 'sub', 't1-b', '2026-12-10', -1200000, 'CZK')`,
      ),
    ]);
    await expect(propose(pay({ transactionId: 'sub' }))).rejects.toThrow('započtený jinde');
    await expect(
      env.DB.prepare(
        `INSERT INTO loan_payments (tenant_id, id, loan_id, kind, paid_on, amount, transaction_id, account_id)
         VALUES ('t1', 'dup2', 'mortgage', 'regular', '2026-12-10', 1200000, 'sub', 't1-b')`,
      ).run(),
    ).rejects.toThrow('already claimed');
    // Splátka bez rozpisu není snížení jistiny.
    await apply([
      pay({
        paymentId: 'nosplit',
        transactionId: null,
        paidOn: '2026-11-15',
        amountMinor: 1_200_000,
        sourceRef: 'potvrzení',
      }),
    ]);
    const data = await loadNetWorthData(scope(), ['2026-12-15']);
    const detail = loanDetailView(scope(), data, 'mortgage', '2026-12-15')!;
    expect(detail.payments.map((p) => p.reducesPrincipalMinor)).toEqual([null, 1_000_000]);
  });

  it('nová sazba z formuláře ukončí dosavadní a překryv se odmítne', async () => {
    await apply([
      LOAN,
      {
        kind: 'set_loan_rate',
        rateId: 'r1',
        loanId: 'mortgage',
        validFrom: '2024-01-01',
        ratePercent: '4.79',
        sourceRef: 'smlouva',
      },
    ]);
    await expect(
      proposeNetWorth(scope(), 'owner', {
        reason: 'x',
        operations: [
          {
            kind: 'set_loan_rate',
            rateId: 'r2',
            loanId: 'mortgage',
            validFrom: '2026-01-01',
            ratePercent: '3.9',
            sourceRef: 'dodatek',
          },
        ],
      }),
    ).rejects.toThrow('překrývají');
    const res = await post('/t/t1/jmeni/uvery/mortgage/sazby', {
      od: '2026-01-01',
      sazba: '3,9',
      zdroj: 'dodatek',
      duvod: 'refixace',
    });
    expect(res.status).toBe(303);
    const id = res.headers.get('location')!.split('/').at(-1)!;
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    const rates = await env.DB.prepare(
      'SELECT valid_from, valid_to, rate FROM loan_rates ORDER BY valid_from',
    ).all();
    expect(rates.results).toEqual([
      { valid_from: '2024-01-01', valid_to: '2025-12-31', rate: '4.79' },
      { valid_from: '2026-01-01', valid_to: null, rate: '3.9' },
    ]);
  });

  it('vrácení odebrané evidence po změně měny či směru rodiče se odmítne', async () => {
    const ASSET: NetWorthOp = {
      kind: 'set_asset',
      assetId: 'car',
      name: 'Auto',
      assetKind: 'vehicle',
      currency: 'CZK',
    };
    await apply([
      ASSET,
      {
        kind: 'record_asset_value',
        valueId: 'cv',
        assetId: 'car',
        asOf: '2026-01-31',
        valueMinor: 200_000_00,
        sourceRef: 'inzerce',
        sourceDate: '2026-01-31',
        verification: 'unverified',
      },
      { ...LOAN, accountId: null },
      {
        kind: 'record_loan_balance',
        balanceId: 'lb',
        loanId: 'mortgage',
        asOf: '2026-06-30',
        principalMinor: 1_000_00,
        sourceRef: 'výpis',
        sourceDate: '2026-07-01',
        verification: 'verified',
      },
    ]);
    const removeValue = await apply([{ kind: 'remove_asset_value', valueId: 'cv' }]);
    const removeBalance = await apply([{ kind: 'remove_loan_balance', balanceId: 'lb' }]);
    await apply([{ ...ASSET, currency: 'EUR' }]);
    await apply([{ ...LOAN, accountId: null, direction: 'receivable' }]);
    await expect(decideApproved(scope(), removeValue, 'owner', 'revert', 'ui')).rejects.toThrow();
    await expect(decideApproved(scope(), removeBalance, 'owner', 'revert', 'ui')).rejects.toThrow();
    expect(await count('SELECT count(*) AS n FROM networth_asset_values')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM loan_balances')).toBe(0);
    await apply([ASSET]);
    await apply([{ ...LOAN, accountId: null }]);
    await apply([{ ...ASSET, name: 'Auto (přejmenované)' }]);
    await decideApproved(scope(), removeValue, 'owner', 'revert', 'ui');
    await decideApproved(scope(), removeBalance, 'owner', 'revert', 'ui');
    expect(await count('SELECT count(*) AS n FROM networth_asset_values')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM loan_balances')).toBe(1);
  });

  it('překryv sazeb hlídá i schválení: dva dříve vytvořené návrhy neprojdou oba', async () => {
    await apply([LOAN]);
    const rateOp = (rateId: string, validFrom: string, validTo?: string): NetWorthOp => ({
      kind: 'set_loan_rate',
      rateId,
      loanId: 'mortgage',
      validFrom,
      ...(validTo ? { validTo } : {}),
      ratePercent: '4',
      sourceRef: 'smlouva',
    });
    const first = await proposeNetWorth(scope(), 'owner', {
      reason: 'rok',
      operations: [rateOp('ra', '2026-01-01', '2026-12-31')],
    });
    const second = await proposeNetWorth(scope(), 'owner', {
      reason: 'od února',
      operations: [rateOp('rb', '2026-02-01')],
    });
    await decideApproved(scope(), first, 'owner', 'apply', 'ui');
    await expect(decideApproved(scope(), second, 'owner', 'apply', 'ui')).rejects.toThrow(
      'překrývala',
    );
    expect(await count('SELECT count(*) AS n FROM loan_rates')).toBe(1);
    await expect(
      env.DB.prepare(
        `INSERT INTO loan_rates (tenant_id, id, loan_id, valid_from, rate, source_ref)
         VALUES ('t1', 'rc', 'mortgage', '2026-12-31', '5', 'x')`,
      ).run(),
    ).rejects.toThrow('loan rates overlap');
    await expect(
      env.DB.prepare(
        "UPDATE loan_rates SET valid_to = NULL WHERE tenant_id = 't1' AND id = 'ra'",
      ).run(),
    ).resolves.toBeTruthy();
  });
});

describe('čisté jmění: výpočet a přístup', () => {
  async function seed() {
    await apply([
      LOAN,
      {
        kind: 'record_loan_balance',
        balanceId: 'b1',
        loanId: 'mortgage',
        asOf: '2026-06-30',
        principalMinor: 3_000_000_00,
        sourceRef: 'výpis',
        sourceDate: '2026-07-01',
        verification: 'verified',
      },
      {
        kind: 'set_asset',
        assetId: 'house',
        name: 'Byt',
        assetKind: 'real_estate',
        currency: 'CZK',
        ownerPersonId: 'p1',
        rentalPropertyId: 'flat',
        acquiredOn: '2020-05-01',
      },
      {
        kind: 'record_asset_value',
        valueId: 'v1',
        assetId: 'house',
        asOf: '2026-01-31',
        valueMinor: 6_000_000_00,
        sourceRef: 'odhad banky',
        sourceDate: '2026-02-05',
        verification: 'verified',
      },
      {
        kind: 'set_loan_rate',
        rateId: 'r1',
        loanId: 'mortgage',
        validFrom: '2024-01-01',
        ratePercent: '3.6',
        sourceRef: 'smlouva',
      },
    ]);
  }

  it('nový rozdílný zdroj po výběru snímku znovu otevře rozpor jako v investicích', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO investment_products (id, tenant_id, name, platform, asset_type, person_id, currency)
         VALUES ('fund', 't1', 'Fond', 'Platforma', 'fund', 'p1', 'CZK')`,
      ),
      env.DB.prepare(
        `INSERT INTO valuations (id, tenant_id, product_id, as_of, value, currency, source, source_ref, source_date, source_key, selected, resolved_sources)
         VALUES ('va', 't1', 'fund', '2026-11-30', 10000, 'CZK', 'manual', 'a', '2026-11-30', 'a', 0, NULL),
                ('vb', 't1', 'fund', '2026-11-30', 20000, 'CZK', 'manual', 'b', '2026-11-30', 'b', 1, '["va","vb"]')`,
      ),
    ]);
    const before = (await netWorthOn(scope(), '2026-12-01')).view;
    expect(before.items.find((i) => i.refId === 'fund')).toMatchObject({
      state: 'ok',
      amountMinor: 20000,
    });
    await env.DB.prepare(
      `INSERT INTO valuations (id, tenant_id, product_id, as_of, value, currency, source, source_ref, source_date, source_key)
       VALUES ('vc', 't1', 'fund', '2026-11-30', 30000, 'CZK', 'manual', 'c', '2026-11-30', 'c')`,
    ).run();
    const after = (await netWorthOn(scope(), '2026-12-01')).view;
    expect(after.items.find((i) => i.refId === 'fund')).toMatchObject({
      state: 'conflict',
      amountMinor: null,
    });
    expect(after.complete).toBe(false);
  });

  it('k přesnému datu: úvěrový účet se nepočítá, chybějící historie není nula', async () => {
    await seed();
    const { view } = await netWorthOn(scope(), '2026-12-01');
    expect(view.complete).toBe(true);
    expect(view.byCurrency).toEqual([
      {
        currency: 'CZK',
        assetsMinor: 6_250_000_00,
        liabilitiesMinor: 3_000_000_00,
        netMinor: 3_250_000_00,
        complete: true,
      },
    ]);
    expect(view.excluded.map((e) => [e.refId, e.reason])).toEqual([['t1-l', 'loan_account']]);
    expect(view.items.find((i) => i.refId === 'house')).toMatchObject({
      asOf: '2026-01-31',
      ageDays: 304,
    });
    const past = (await netWorthOn(scope(), '2026-03-31')).view;
    expect(past.complete).toBe(false);
    expect(past.items.find((i) => i.refId === 't1-b')).toMatchObject({
      amountMinor: null,
      state: 'missing',
    });
    expect(past.items.find((i) => i.refId === 'mortgage')).toMatchObject({ amountMinor: null });
    expect(past.byCurrency[0]).toMatchObject({
      assetsMinor: 6_000_000_00,
      liabilitiesMinor: 0,
      complete: false,
    });
  });

  it('stránka a detail úvěru ukazují kalendář, refinanční podklad a podíl na nemovitosti', async () => {
    await seed();
    const page = await html(await get('/t/t1/jmeni?k=2026-12-01'));
    expect(page).toContain('Čisté jmění');
    expect(page).toContain('3 250 000,00 CZK');
    expect(page).toContain('Běžný účet Alfa');
    expect(page).toContain('Vývoj ke konci měsíců');
    const detail = await html(await get('/t/t1/jmeni/uvery/mortgage'));
    expect(detail).toContain('Refinanční podklad');
    expect(detail).toContain('1/4 (Byt k pronájmu)');
    expect(detail).toContain('750 000,00 CZK');
    expect(detail).toContain('Dopočtený splátkový kalendář');
    expect(detail).toContain('nevytváří žádné pohyby');
    expect(await html(await get('/t/t1/jmeni/aktiva/house'))).toContain('odhad banky');
    const property = await html(await get('/t/t1/rozpocet/nemovitosti/flat'));
    expect(property).toContain('V čistém jmění');
    expect(property).toContain('podíl 1/4 (rozpis úvěru)');
    expect((await get('/t/t1/jmeni/uvery/nic')).status).toBe(404);
  });

  it('nabídka pohybů ke splátce bere odchozí pohyby z běžného účtu, ne jen z úvěrového', async () => {
    await seed();
    const day = new Date().toISOString().slice(0, 10);
    await tx('repay', day, -1_200_000);
    await tx('income', day, 1_200_000);
    await tx('foreign', day, -1_200_000, 't2-b', 't2');
    const detail = await html(await get('/t/t1/jmeni/uvery/mortgage'));
    expect(detail).toContain('<option value="repay">');
    expect(detail).not.toContain('<option value="income">');
    expect(detail).not.toContain('<option value="foreign">');
  });

  it('host jen s modulem jmění vidí bankovní a investiční části jen jako souhrn; bez modulu nic', async () => {
    await seed();
    const guest = scope('t1', 'guest', ['networth']);
    const { view } = await netWorthOn(guest, '2026-12-01');
    expect(view.items.find((i) => i.class === 'bank')).toMatchObject({
      refId: null,
      name: 'Bankovní účty (souhrn)',
      amountMinor: 250_000_00,
    });
    expect(view.excluded.some((e) => e.class === 'bank')).toBe(false);
    expect(view.byCurrency[0]!.netMinor).toBe(3_250_000_00);
    const page = await html(await get('/t/t1/jmeni?k=2026-12-01', 'guest'));
    expect(page).not.toContain('Běžný účet Alfa');
    expect(page).not.toContain('Úvěrový účet');
    expect(page).not.toContain('Nový úvěr');
    const data = await loadNetWorthData(guest, [pragueDate()]);
    const detail = loanDetailView(guest, data, 'mortgage', pragueDate())!;
    expect(detail.loan.accountId).toBeNull();
    expect(detail.refinancing.rentalShare?.propertyName).toBeNull();
    expect((await get('/t/t1/jmeni', 'guesttx')).status).toBe(403);
    const ctx: ToolContext = {
      tenant: scope('t1', 'guest', ['transactions']),
      userId: 'guesttx',
      connectionId: 'c',
    };
    await expect(
      NETWORTH_TOOLS.find((t) => t.name === 'get_net_worth')!.run({}, ctx),
    ).rejects.toBeInstanceOf(TenantAccessError);
    const guestCtx: ToolContext = { tenant: guest, userId: 'guest', connectionId: 'c' };
    await expect(
      NETWORTH_TOOLS.find((t) => t.name === 'propose_networth_changes')!.run(
        { reason: 'x', operations: [LOAN] },
        guestCtx,
      ),
    ).rejects.toBeInstanceOf(TenantAccessError);
    expect(
      await NETWORTH_TOOLS.find((t) => t.name === 'get_net_worth_history')!.run(
        { months: 2 },
        guestCtx,
      ),
    ).toMatchObject({
      points: expect.arrayContaining([expect.objectContaining({ complete: expect.any(Boolean) })]),
    });
  });

  it('MCP get_loan vrací kalendář jako neověřený dopočet a neznámý úvěr je chyba', async () => {
    await seed();
    const ctx: ToolContext = { tenant: scope(), userId: 'owner', connectionId: 'c' };
    const tool = (name: string) => NETWORTH_TOOLS.find((t) => t.name === name)!;
    const loan = (await tool('get_loan').run({ loanId: 'mortgage' }, ctx)) as {
      schedule: {
        computed: boolean;
        verified: boolean;
        createsTransactions: boolean;
        rows: unknown[];
      };
    };
    expect(loan.schedule).toMatchObject({
      computed: true,
      verified: false,
      createsTransactions: false,
    });
    expect(loan.schedule.rows.length).toBeGreaterThan(0);
    await expect(tool('get_loan').run({ loanId: 'nic' }, ctx)).rejects.toBeInstanceOf(ToolError);
    expect(await tool('list_loans').run({}, ctx)).toMatchObject({
      loans: [expect.objectContaining({ id: 'mortgage' })],
    });
  });

  it('formulář nového majetku vytvoří návrh a přesměruje na náhled', async () => {
    const res = await post('/t/t1/jmeni/aktiva', {
      nazev: 'Auto',
      druh: 'vehicle',
      mena: 'CZK',
      vlastnik: 'p1',
      duvod: 'Nový majetek',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/^\/t\/t1\/zmeny\//);
    expect(await count('SELECT count(*) AS n FROM networth_assets')).toBe(0);
    const bad = await post('/t/t1/jmeni/aktiva/x/oceneni', { castka: '1' });
    expect(bad.status).toBe(404);
  });
});
