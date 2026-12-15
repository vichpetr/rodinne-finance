import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { decideApproved, getApprovedPreview } from '../src/mcp/approved-changes';
import { ToolError, type ToolContext } from '../src/mcp/tools';
import { counterpartyKey } from '../src/recurrence/detect';
import { proposeParticipantMatches, proposeSubscription } from '../src/subscriptions/domain';
import { loadSubscriptions } from '../src/subscriptions/read';
import {
  balances,
  incomingCandidates,
  monthSummary,
  owedCurrencies,
  owedItems,
  type IncomingMove,
  type Participant,
} from '../src/subscriptions/settlement';
import {
  debtSummary,
  loadSettlement,
  subscriptionAccess,
} from '../src/subscriptions/settlement-read';
import { SUBSCRIPTION_TOOLS } from '../src/subscriptions/tools';
import type { Terms } from '../src/subscriptions/schedule';
import { TenantAccessError, TenantScope, type Module, type Role } from '../src/tenancy';

const BASE = 'https://finance.example';
const SERVICE = 'Syntetická streamovací služba';
const ALFA = 'Alfa Syntetická';
const BETA = 'Beta Vymyšlený';

const scope = (tenantId = 't1', role: Role = 'owner', modules: Module[] | null = null) =>
  new TenantScope(env.DB, { tenantId, tenantName: tenantId, role, modules });

async function tx(
  id: string,
  date: string,
  amount: number,
  party: string,
  extra: { currency?: string; type?: string; tenantId?: string; account?: string } = {},
) {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, counterparty_name, type)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8)`,
  )
    .bind(
      id,
      extra.tenantId ?? 't1',
      extra.account ?? 'a1',
      date,
      amount,
      extra.currency ?? 'CZK',
      party,
      extra.type ?? (amount > 0 ? 'income' : 'expense'),
    )
    .run();
}

const subscription = (id = 'video', overrides: Record<string, unknown> = {}) => [
  {
    kind: 'set_subscription',
    subscriptionId: id,
    name: id === 'video' ? 'Video služba' : 'Hudební služba',
    frequency: 'monthly',
    validFrom: '2025-01-10',
    accountId: 'a1',
    payerPersonId: 'p1',
    counterpartyName: SERVICE,
    ...overrides,
  },
  {
    kind: 'set_price',
    subscriptionId: id,
    priceId: `${id}-price`,
    validFrom: '2025-01-10',
    amountMinor: 30000,
    currency: 'CZK',
  },
];
const participant = (
  participantId: string,
  name: string,
  overrides: Record<string, unknown> = {},
) => ({
  kind: 'set_participant',
  participantId,
  subscriptionId: 'video',
  name,
  shareNumerator: 1,
  shareDenominator: 3,
  validFrom: '2025-01-10',
  ...Object.fromEntries(
    Object.entries({ counterpartyName: name, ...overrides }).filter(([, v]) => v !== undefined),
  ),
});

async function apply(operations: unknown[], source: 'mcp' | 'ui' = 'mcp') {
  const id = await proposeSubscription(
    scope(),
    'owner',
    { reason: 'Syntetický test', operations },
    source,
  );
  await decideApproved(scope(), id, 'owner', 'apply', source);
  return id;
}
const count = (table: string) =>
  env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>('n');
const link = (participantId: string, transactionId: string) => ({
  kind: 'link_participant_payment',
  participantId,
  transactionId,
});
const proposedCount = () =>
  env.DB.prepare("SELECT count(*) AS n FROM change_sets WHERE status = 'proposed'").first<number>(
    'n',
  );

/** Předplatné 300 Kč měsíčně, plátce p1 (sám účastník), Alfa a Beta po třetině. */
async function shared() {
  await apply([
    ...subscription(),
    participant('payer', 'Osoba Testová', { personId: 'p1', counterpartyName: undefined }),
    participant('alfa', ALFA, { personId: 'p-guest' }),
    participant('beta', BETA),
  ]);
}

beforeEach(async () => {
  for (const t of [
    'subscription_participant_payments',
    'subscription_payments',
    'subscription_participants',
    'subscription_prices',
    'subscriptions',
    'audit_log',
    'change_sets',
    'rule_suggestions',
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
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'), ('guest', 'g@example.com'), ('guest2', 'h@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["subscriptions"]'),
        ('t1', 'guest2', 'guest', '["subscriptions","transactions"]'),
        ('t2', 'owner', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO persons (id, tenant_id, name, user_id) VALUES ('p1', 't1', 'Osoba Testová', 'owner'),
        ('p-guest', 't1', 'Host Alfa', 'guest'), ('p-guest2', 't1', 'Host Gama', 'guest2')`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind) VALUES
        ('a1', 't1', 'Běžný Alfa', '0000', '000000-1111111111', 'current'),
        ('card', 't2', 'Karta Beta', '0000', '000000-2222222222', 'credit_card')`,
    ),
  ]);
});

const terms = (frequency: Terms['frequency'] = 'monthly', amount = 30000): Terms => ({
  frequency,
  validFrom: '2025-01-10',
  validTo: null,
  status: 'active',
  pauses: [],
  prices: [{ id: 'p', validFrom: '2025-01-10', amount, currency: 'CZK' }],
});
const person = (overrides: Partial<Participant> = {}): Participant => ({
  id: 'x',
  subscriptionId: 'video',
  name: ALFA,
  personId: null,
  numerator: 1,
  denominator: 3,
  amount: null,
  currency: null,
  validFrom: '2025-01-10',
  validTo: null,
  counterpartyKey: counterpartyKey(null, ALFA),
  vs: null,
  ...overrides,
});
const move = (overrides: Partial<IncomingMove> = {}): IncomingMove => ({
  id: 'm',
  accountId: 'a1',
  bookedAt: '2025-02-12',
  amount: 10000,
  currency: 'CZK',
  counterpartyAccount: null,
  counterpartyName: ALFA,
  vs: null,
  type: 'income',
  ...overrides,
});

describe('výpočet vyúčtování', () => {
  it('podíl je splatný s každým obdobím, poměrný se zaokrouhlí dolů', () => {
    const items = owedItems(terms('monthly', 19900), person(), '2025-03-15');
    expect(items.map((i) => [i.period, i.amount, i.exact])).toEqual([
      ['2025-01-10', 6633, false],
      ['2025-02-10', 6633, false],
      ['2025-03-10', 6633, false],
    ]);
    expect(owedItems(terms(), person({ validTo: '2025-02-20' }), '2025-06-01')).toHaveLength(2);
  });

  it('roční předplatné je splatné jednou ročně, nerozpočítává se na měsíce', () => {
    const items = owedItems(
      terms('yearly', 120000),
      person({ numerator: 1, denominator: 4 }),
      '2026-06-01',
    );
    expect(items.map((i) => [i.period, i.amount])).toEqual([
      ['2025-01-10', 30000],
      ['2026-01-10', 30000],
    ]);
  });

  it('zůstatky se vedou po měnách a kurz se neodhaduje', () => {
    const items = owedItems(
      terms(),
      person({ numerator: null, denominator: null, amount: 500, currency: 'EUR' }),
      '2025-02-15',
    );
    const result = balances(items, [
      {
        id: 'y',
        participantId: 'x',
        subscriptionId: 'video',
        transactionId: 't',
        bookedAt: '2025-02-01',
        amount: 12000,
        currency: 'CZK',
      },
    ]);
    expect(result).toEqual([
      { currency: 'CZK', owed: 0, paid: 12000, balance: -12000 },
      { currency: 'EUR', owed: 1000, paid: 0, balance: 1000 },
    ]);
  });

  it('měsíční přehled sečte splatné podíly a platby v měsíci a zůstatek ke konci měsíce', () => {
    const items = owedItems(terms(), person(), '2025-04-01');
    const pay = (bookedAt: string, amount: number) => ({
      id: bookedAt,
      participantId: 'x',
      subscriptionId: 'video',
      transactionId: bookedAt,
      bookedAt,
      amount,
      currency: 'CZK',
    });
    const payments = [pay('2025-01-20', 10000), pay('2025-03-05', 5000)];
    expect(monthSummary(items, payments, '2025-02')).toEqual([
      { currency: 'CZK', owed: 10000, paid: 0, balanceAtEnd: 10000 },
    ]);
    expect(monthSummary(items, payments, '2025-03')).toEqual([
      { currency: 'CZK', owed: 10000, paid: 5000, balanceAtEnd: 15000 },
    ]);
  });

  it('zůstatek počítá všechna splatná období, i nad zobrazovací limit', () => {
    const long: Terms = {
      ...terms(),
      validFrom: '2000-01-10',
      prices: [{ id: 'p', validFrom: '2000-01-10', amount: 30000, currency: 'CZK' }],
    };
    const items = owedItems(long, person({ validFrom: '2000-01-10' }), '2025-03-15');
    expect(items).toHaveLength(303);
    expect(balances(items, [])).toEqual([
      { currency: 'CZK', owed: 3030000, paid: 0, balance: 3030000 },
    ]);
  });

  it('měny plateb jen z cen platných pro období účasti', () => {
    const switched: Terms = {
      ...terms(),
      prices: [
        { id: 'czk', validFrom: '2025-01-10', amount: 30000, currency: 'CZK' },
        { id: 'eur', validFrom: '2025-07-10', amount: 1200, currency: 'EUR' },
      ],
    };
    const early = person({ validTo: '2025-06-30' });
    const late = person({ id: 'late', validFrom: '2025-08-01' });
    expect(owedCurrencies(switched, early, '2025-12-01')).toEqual(new Set(['CZK']));
    expect(owedCurrencies(switched, late, '2025-12-01')).toEqual(new Set(['EUR']));
    expect(
      incomingCandidates(
        [{ participant: early, terms: switched }],
        [move({ currency: 'EUR', amount: 400, bookedAt: '2025-06-12' })],
        new Set(),
        '2025-12-01',
      ),
    ).toEqual([]);
  });

  it('příchozí platbu přiřadí jen jednoznačně; víc možností nechá ke kontrole', () => {
    const t = terms();
    const one = person({ id: 'one' });
    const other = person({ id: 'other', subscriptionId: 'music', numerator: 1, denominator: 2 });
    const unique = incomingCandidates(
      [{ participant: one, terms: t }],
      [move()],
      new Set(),
      '2025-06-01',
    );
    expect(unique).toMatchObject([{ state: 'unique', participantIds: ['one'] }]);
    const both = [
      { participant: one, terms: t },
      { participant: other, terms: t },
    ];
    expect(
      incomingCandidates(both, [move({ amount: 12345 })], new Set(), '2025-06-01'),
    ).toMatchObject([{ state: 'ambiguous', participantIds: ['one', 'other'] }]);
    // Přesná částka podílu rozhodne jen tehdy, když sedí jedinému z nich.
    expect(
      incomingCandidates(both, [move({ amount: 15000 })], new Set(), '2025-06-01'),
    ).toMatchObject([{ state: 'unique', participantIds: ['other'] }]);
    expect(incomingCandidates(both, [move()], new Set(['m']), '2025-06-01')).toEqual([]);
    expect(
      incomingCandidates(
        [{ participant: one, terms: t }],
        [move({ currency: 'EUR' })],
        new Set(),
        '2025-06-01',
      ),
    ).toEqual([]);
    expect(
      incomingCandidates(
        [{ participant: one, terms: t }],
        [move({ type: 'internal_transfer' })],
        new Set(),
        '2025-06-01',
      ),
    ).toEqual([]);
    expect(
      incomingCandidates(
        [{ participant: person({ id: 'nokey', counterpartyKey: null }), terms: t }],
        [move()],
        new Set(),
        '2025-06-01',
      ),
    ).toEqual([]);
  });
});

describe('platby účastníků přes schvalované sady', () => {
  it('jednoznačné platby navrhne, nic nezapíše do schválení, vrácení je odebere', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await tx('in-beta', '2025-02-14', 10000, BETA);
    await tx('in-other', '2025-02-15', 10000, 'Někdo Úplně Jiný');
    await tx('in-payer', '2025-02-16', 10000, 'Osoba Testová');
    const id = await proposeParticipantMatches(scope(), 'owner', {
      from: '2025-01-01',
      to: '2025-03-31',
    });
    expect(await count('subscription_participant_payments')).toBe(0);
    const preview = await getApprovedPreview(scope(), id);
    expect(preview.operations.items.map((op) => op.after?.transaction_id)).toEqual([
      'in-alfa',
      'in-beta',
    ]);
    await decideApproved(scope(), id, 'owner', 'apply');
    const rows = await env.DB.prepare(
      'SELECT participant_id, transaction_id, amount, currency FROM subscription_participant_payments ORDER BY transaction_id',
    ).all();
    expect(rows.results).toEqual([
      { participant_id: 'alfa', transaction_id: 'in-alfa', amount: 10000, currency: 'CZK' },
      { participant_id: 'beta', transaction_id: 'in-beta', amount: 10000, currency: 'CZK' },
    ]);
    const audit = await env.DB.prepare(
      'SELECT entity, action FROM audit_log WHERE change_set_id = ?1',
    )
      .bind(id)
      .all();
    expect(audit.results).toHaveLength(2);
    expect(audit.results[0]).toMatchObject({
      entity: 'subscription_participant_payments',
      action: 'insert',
    });

    const rowsSub = await loadSubscriptions(scope());
    const [settlement] = await loadSettlement(scope(), rowsSub, { full: true }, '2025-03-15');
    const alfa = settlement!.participants.find((p) => p.row.id === 'alfa')!;
    expect(alfa.balances).toEqual([{ currency: 'CZK', owed: 30000, paid: 10000, balance: 20000 }]);
    expect(settlement!.participants.find((p) => p.row.id === 'payer')).toMatchObject({
      payer: true,
      items: [],
    });
    expect(debtSummary([settlement!])).toEqual([
      {
        debtorPersonId: 'p-guest',
        debtorName: ALFA,
        creditorPersonId: 'p1',
        currency: 'CZK',
        amount: 20000,
      },
      {
        debtorPersonId: null,
        debtorName: BETA,
        creditorPersonId: 'p1',
        currency: 'CZK',
        amount: 20000,
      },
    ]);

    await decideApproved(scope(), id, 'owner', 'revert');
    expect(await count('subscription_participant_payments')).toBe(0);
  });

  it('jednu platbu nezapočte dvakrát ani přes dvě čekající sady', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    const first = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [link('alfa', 'in-alfa')],
    });
    const second = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [link('beta', 'in-alfa')],
    });
    await expect(
      proposeSubscription(scope(), 'owner', {
        reason: 'x',
        operations: [link('alfa', 'in-alfa'), link('beta', 'in-alfa')],
      }),
    ).rejects.toThrow('dvakrát');
    await decideApproved(scope(), first, 'owner', 'apply');
    await expect(decideApproved(scope(), second, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscription_participant_payments')).toBe(1);
    expect(
      await env.DB.prepare('SELECT status FROM change_sets WHERE id = ?1')
        .bind(second)
        .first('status'),
    ).toBe('proposed');
    await expect(
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [link('beta', 'in-alfa')] }),
    ).rejects.toThrow('už je započtená');
  });

  it('plátce, odchozí pohyb, vlastní převod a jiná měna se nezapočtou', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await tx('out', '2025-02-12', -10000, ALFA);
    await tx('transfer', '2025-02-12', 10000, ALFA, { type: 'internal_transfer' });
    await tx('eur', '2025-02-12', 400, ALFA, { currency: 'EUR' });
    const attempt = (op: unknown) =>
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [op] });
    await expect(attempt(link('payer', 'in-alfa'))).rejects.toThrow('Plátce');
    await expect(attempt(link('alfa', 'out'))).rejects.toThrow('příchozí');
    await expect(attempt(link('alfa', 'transfer'))).rejects.toThrow('příchozí');
    await expect(attempt(link('alfa', 'eur'))).rejects.toThrow('kurz se neodhaduje');
    await expect(attempt(link('alfa', 'neexistuje'))).rejects.toThrow('Pohyb neexistuje');
  });

  it('platbu v měně ceny mimo účast účastníka nespáruje', async () => {
    await apply([
      ...subscription(),
      {
        kind: 'set_price',
        subscriptionId: 'video',
        priceId: 'video-eur',
        validFrom: '2025-07-10',
        amountMinor: 1200,
        currency: 'EUR',
      },
      participant('alfa', ALFA, { validTo: '2025-06-30' }),
    ]);
    await tx('eur', '2025-06-20', 400, ALFA, { currency: 'EUR' });
    await expect(
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [link('alfa', 'eur')] }),
    ).rejects.toThrow('kurz se neodhaduje');
    await expect(
      proposeParticipantMatches(scope(), 'owner', { from: '2025-06-01', to: '2025-06-30' }),
    ).rejects.toThrow('Žádná jednoznačná');
  });

  it('ruční párování při schválení ověří aktuální cenu a plátce', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await tx('in-beta', '2025-02-14', 10000, BETA);
    const currency = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [link('beta', 'in-beta')],
    });
    const payer = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [link('alfa', 'in-alfa')],
    });
    // Oprava ceny z CZK na EUR: beta už v CZK nedluží.
    await apply([
      { kind: 'remove_price', priceId: 'video-price' },
      {
        kind: 'set_price',
        subscriptionId: 'video',
        priceId: 'video-eur',
        validFrom: '2025-01-10',
        amountMinor: 1200,
        currency: 'EUR',
      },
    ]);
    await expect(decideApproved(scope(), currency, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    await apply([
      { kind: 'remove_price', priceId: 'video-eur' },
      {
        kind: 'set_price',
        subscriptionId: 'video',
        priceId: 'video-czk',
        validFrom: '2025-01-10',
        amountMinor: 30000,
        currency: 'CZK',
      },
    ]);
    // Alfa se mezitím stala plátcem.
    await apply([subscription('video', { payerPersonId: 'p-guest' })[0]]);
    await expect(decideApproved(scope(), payer, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscription_participant_payments')).toBe(0);
  });

  it('vrácení odebrání platby ověří aktuální měnu účastníka', async () => {
    await shared();
    await tx('in-beta', '2025-02-14', 10000, BETA);
    await apply([link('beta', 'in-beta')]);
    const paymentId = (await env.DB.prepare(
      'SELECT id FROM subscription_participant_payments',
    ).first('id')) as string;
    const unlinked = await apply([
      { kind: 'unlink_participant_payment', participantPaymentId: paymentId },
    ]);
    await apply([
      { kind: 'remove_price', priceId: 'video-price' },
      {
        kind: 'set_price',
        subscriptionId: 'video',
        priceId: 'video-eur',
        validFrom: '2025-01-10',
        amountMinor: 1200,
        currency: 'EUR',
      },
    ]);
    await expect(decideApproved(scope(), unlinked, 'owner', 'revert')).rejects.toThrow();
    expect(await count('subscription_participant_payments')).toBe(0);
  });

  it('pohyb změněný po návrhu na vlastní převod nebo jinou částku schválení odmítne', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await tx('in-alfa2', '2025-03-12', 10000, ALFA);
    const typed = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [link('alfa', 'in-alfa')],
    });
    const amount = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [link('alfa', 'in-alfa2')],
    });
    await env.DB.prepare(
      "UPDATE transactions SET type = 'internal_transfer' WHERE id = 'in-alfa'",
    ).run();
    await env.DB.prepare("UPDATE transactions SET amount = 9000 WHERE id = 'in-alfa2'").run();
    await expect(decideApproved(scope(), typed, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    await expect(decideApproved(scope(), amount, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscription_participant_payments')).toBe(0);
    expect(await proposedCount()).toBe(2);
  });

  it('hromadný návrh selže při schválení, když přibude účastník nebo příchozí pohyb', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    const bulk = await proposeParticipantMatches(scope(), 'owner', {
      from: '2025-01-01',
      to: '2025-03-31',
    });
    // Nový účastník se stejnou identitou by z platby udělal nejednoznačnou.
    await apply([
      ...subscription('music'),
      participant('alfa-music', ALFA, { subscriptionId: 'music' }),
    ]);
    await expect(decideApproved(scope(), bulk, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_participant_payments')).toBe(0);
    await expect(
      proposeParticipantMatches(scope(), 'owner', { from: '2025-01-01', to: '2025-03-31' }),
    ).rejects.toThrow('Žádná jednoznačná');

    const again = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [{ kind: 'remove_subscription', subscriptionId: 'music' }],
    });
    await decideApproved(scope(), again, 'owner', 'apply');
    const second = await proposeParticipantMatches(scope(), 'owner', {
      from: '2025-01-01',
      to: '2025-03-31',
    });
    await tx('in-late', '2025-03-01', 10000, BETA);
    await expect(decideApproved(scope(), second, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscription_participant_payments')).toBe(0);
  });

  it('účastníka s platbami nejde odebrat; odstranění předplatného je odebere a vrácení obnoví', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await apply([link('alfa', 'in-alfa')]);
    await expect(
      proposeSubscription(scope(), 'owner', {
        reason: 'x',
        operations: [{ kind: 'remove_participant', participantId: 'alfa' }],
      }),
    ).rejects.toThrow('spárované platby');
    await expect(
      proposeSubscription(scope(), 'owner', {
        reason: 'x',
        operations: [
          participant('alfa', ALFA, { personId: 'p-guest', vs: '123' }),
          link('alfa', 'in-alfa'),
        ],
      }),
    ).rejects.toBeInstanceOf(ToolError);
    const removed = await apply([{ kind: 'remove_subscription', subscriptionId: 'video' }]);
    expect(await count('subscription_participant_payments')).toBe(0);
    await decideApproved(scope(), removed, 'owner', 'revert');
    expect(await count('subscription_participant_payments')).toBe(1);
    expect(await count('subscription_participants')).toBe(3);
  });

  it('odebrání platby účastníka je auditované a vratné', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await apply([link('alfa', 'in-alfa')]);
    const paymentId = (await env.DB.prepare(
      'SELECT id FROM subscription_participant_payments',
    ).first('id')) as string;
    const unlinked = await apply([
      { kind: 'unlink_participant_payment', participantPaymentId: paymentId },
    ]);
    expect(await count('subscription_participant_payments')).toBe(0);
    await decideApproved(scope(), unlinked, 'owner', 'revert');
    expect(await count('subscription_participant_payments')).toBe(1);
  });

  it('databáze odmítne vymyšlenou platbu i cizího účastníka', async () => {
    await shared();
    await apply(subscription('music'));
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    const insert = (subscriptionId: string, amount: number) =>
      env.DB.prepare(
        `INSERT INTO subscription_participant_payments (tenant_id, id, subscription_id, participant_id, transaction_id, account_id, booked_at, amount, currency)
         VALUES ('t1', ?1, ?2, 'alfa', 'in-alfa', 'a1', '2025-02-12', ?3, 'CZK')`,
      )
        .bind(crypto.randomUUID(), subscriptionId, amount)
        .run();
    await expect(insert('video', 99999)).rejects.toThrow();
    await expect(insert('music', 10000)).rejects.toThrow();
    await insert('video', 10000);
    await expect(insert('video', 10000)).rejects.toThrow();
  });

  it('identita účastníka se uloží s klíčem pro párování', async () => {
    await apply([
      ...subscription(),
      participant('alfa', ALFA, {
        counterpartyName: undefined,
        counterpartyAccount: '000000-1234567890/0000',
        vs: '0042',
      }),
    ]);
    expect(
      await env.DB.prepare(
        "SELECT counterparty_account, counterparty_key, vs FROM subscription_participants WHERE id = 'alfa'",
      ).first(),
    ).toEqual({
      counterparty_account: '1234567890/0000',
      counterparty_key: 'account:1234567890/0000',
      vs: '0042',
    });
  });

  it('MCP nenavrhne ani nezapočte platbu účastníka předplatného placeného jinou rodinou', async () => {
    await apply(
      [
        ...subscription('video', {
          accountId: null,
          sourceTenantId: 't2',
          sourceAccountId: 'card',
        }),
        participant('alfa', ALFA),
      ],
      'ui',
    );
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await expect(
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [link('alfa', 'in-alfa')] }),
    ).rejects.toThrow('jiné domácnosti');
    await expect(
      proposeParticipantMatches(scope(), 'owner', { from: '2025-01-01', to: '2025-03-31' }),
    ).rejects.toThrow('Žádná jednoznačná');
    // Vlastník obou rodin to v aplikaci smí; sada je pak mimo MCP.
    const id = await proposeParticipantMatches(
      scope(),
      'owner',
      { from: '2025-01-01', to: '2025-03-31' },
      'ui',
    );
    await expect(decideApproved(scope(), id, 'owner', 'apply', 'mcp')).rejects.toBeInstanceOf(
      ToolError,
    );
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    expect(await count('subscription_participant_payments')).toBe(1);
  });

  it('návrhy jen aktuální vlastník; člen a host ne', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    for (const s of [scope('t1', 'member'), scope('t1', 'guest', ['subscriptions'])]) {
      await expect(
        proposeParticipantMatches(s, 'member', { from: '2025-01-01', to: '2025-03-31' }),
      ).rejects.toBeInstanceOf(TenantAccessError);
      await expect(
        proposeSubscription(s, 'member', { reason: 'x', operations: [link('alfa', 'in-alfa')] }),
      ).rejects.toBeInstanceOf(TenantAccessError);
    }
    const tool = SUBSCRIPTION_TOOLS.find((t) => t.name === 'propose_participant_payment_matches')!;
    const context: ToolContext = { tenant: scope(), userId: 'owner', connectionId: 'c' };
    expect(await tool.run({ from: '2025-01-01', to: '2025-03-31' }, context)).toMatchObject({
      policy: 'mcp_subscriptions_v1',
    });
  });
});

describe('přístup hosta', () => {
  it('host vidí jen předplatná, kde je účastníkem, a jen své vyúčtování', async () => {
    await shared();
    await apply(subscription('music'));
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await apply([link('alfa', 'in-alfa')]);
    const guest = scope('t1', 'guest', ['subscriptions']);
    const access = await subscriptionAccess(guest, 'guest');
    expect(access).toEqual({ full: false, personIds: ['p-guest'] });
    const context: ToolContext = { tenant: guest, userId: 'guest', connectionId: 'c' };
    const run = (name: string, args: object) =>
      SUBSCRIPTION_TOOLS.find((t) => t.name === name)!.run(args, context);
    const listed = JSON.stringify(await run('list_subscriptions', {}));
    expect(listed).toContain('Video služba');
    expect(listed).not.toContain('Hudební služba');
    const settlement = JSON.stringify(await run('get_subscription_settlement', {}));
    for (const text of [listed, settlement]) {
      expect(text).toContain(ALFA);
      expect(text).toContain('Osoba Testová');
      for (const hidden of [BETA, SERVICE, 'in-alfa', 'a1', 'Běžný Alfa', 'p-guest', 'beta'])
        expect(text).not.toContain(hidden);
    }
    await expect(run('get_subscription', { subscriptionId: 'music' })).rejects.toBeInstanceOf(
      ToolError,
    );
    // Host s modulem pohybů nedostane ani tak nespárované příchozí platby ostatních.
    const guest2 = scope('t1', 'guest', ['subscriptions', 'transactions']);
    await env.DB.prepare(
      "UPDATE subscription_participants SET person_id = 'p-guest2' WHERE id = 'beta'",
    ).run();
    const other = (await SUBSCRIPTION_TOOLS.find(
      (t) => t.name === 'get_subscription_settlement',
    )!.run({}, { tenant: guest2, userId: 'guest2', connectionId: 'c' })) as Record<string, unknown>;
    expect(other.incomingCandidates).toBeUndefined();
    expect(JSON.stringify(other)).not.toContain(ALFA);
  });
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
const get = async (path: string, user: string) =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (path: string, form: [string, string][], user: string) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );

describe('stránky vyúčtování', () => {
  it('vlastník vidí kdo komu dluží, kandidáty a navrhne párování', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    const page = await get('/t/t1/predplatna/vyuctovani?od=2025-01-01&do=2025-03-31', 'owner');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Kdo komu dluží');
    expect(html).toContain(BETA);
    expect(html).toContain('jednoznačně');
    expect(html).toContain('Navrhnout započtení jednoznačných plateb');
    const bulk = await post(
      '/t/t1/predplatna/vyuctovani/parovani',
      [
        ['od', '2025-01-01'],
        ['do', '2025-03-31'],
      ],
      'owner',
    );
    expect(bulk.status).toBe(303);
    expect(bulk.headers.get('location')).toMatch(/^\/t\/t1\/zmeny\//);
    const manual = await post(
      '/t/t1/predplatna/video/ucastnici/alfa/platby',
      [['transaction', 'in-alfa']],
      'owner',
    );
    expect(manual.status).toBe(303);
    const identity = await post(
      '/t/t1/predplatna/video/ucastnici/beta/identita',
      [
        ['counterparty_account', '000000-1234567890/0000'],
        ['vs', '7'],
      ],
      'owner',
    );
    expect(identity.status).toBe(303);
    expect(await count('subscription_participant_payments')).toBe(0);
    expect(await proposedCount()).toBe(3);
    const detail = await (
      await get('/t/t1/predplatna/video?od=2025-01-01&do=2025-03-31', 'owner')
    ).text();
    expect(detail).toContain('Vyúčtování účastníků');
    expect(detail).toContain('Příchozí platby účastníků ke kontrole');
  });

  it('člen vidí vyúčtování bez akcí a nic nenavrhne', async () => {
    await shared();
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    const html = await (
      await get('/t/t1/predplatna/vyuctovani?od=2025-01-01&do=2025-03-31', 'member')
    ).text();
    expect(html).toContain('Kdo komu dluží');
    expect(html).toContain('jednoznačně');
    expect(html).not.toContain('Navrhnout započtení');
    expect(
      (
        await post(
          '/t/t1/predplatna/video/ucastnici/alfa/platby',
          [['transaction', 'in-alfa']],
          'member',
        )
      ).status,
    ).toBe(403);
  });

  it('host vidí jen své předplatné a vyúčtování, bez bankovních údajů a akcí', async () => {
    await shared();
    await apply(subscription('music'));
    await tx('in-alfa', '2025-02-12', 10000, ALFA);
    await apply([link('alfa', 'in-alfa')]);
    const nav = await (await get('/t/t1/predplatna', 'guest')).text();
    expect(nav).toContain('Video služba');
    expect(nav).not.toContain('Hudební služba');
    const detail = await get('/t/t1/predplatna/video', 'guest');
    expect(detail.status).toBe(200);
    const vyuctovani = await get('/t/t1/predplatna/vyuctovani?mesic=2025-02', 'guest');
    expect(vyuctovani.status).toBe(200);
    const pages = [await detail.text(), await vyuctovani.text()];
    for (const html of pages) expect(html).toContain(ALFA);
    for (const html of [nav, ...pages]) {
      for (const hidden of [
        BETA,
        SERVICE,
        'Běžný Alfa',
        '1111111111',
        'Navrhnout',
        'Příchozí platby',
      ])
        expect(html).not.toContain(hidden);
    }
    expect((await get('/t/t1/predplatna/music', 'guest')).status).toBe(404);
    expect(
      (
        await post(
          '/t/t1/predplatna/video/ucastnici/alfa/platby',
          [['transaction', 'in-alfa']],
          'guest',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          '/t/t1/predplatna/vyuctovani/parovani',
          [
            ['od', '2025-01-01'],
            ['do', '2025-03-31'],
          ],
          'guest',
        )
      ).status,
    ).toBe(403);
    const id = (await env.DB.prepare('SELECT id FROM change_sets LIMIT 1').first('id')) as string;
    expect((await get(`/t/t1/zmeny/${id}`, 'guest')).status).not.toBe(200);
  });
});
