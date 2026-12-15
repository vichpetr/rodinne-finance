import { getApprovedPreview } from '../mcp/approved-changes';
import {
  dateSchema,
  idSchema,
  paged,
  pageProperties,
  pagination,
  period,
  readTool,
  type PageInput,
} from '../mcp/read-common';
import { ToolError, type AnyFamilyTool } from '../mcp/tools';
import { dayNumber, shiftMonths } from '../recurrence/detect';
import { pragueDate } from '../recurrence/run';
import type { TenantScope } from '../tenancy';
import { proposeMatches, proposeParticipantMatches, proposeSubscription } from './domain';
import { monthSummary } from './settlement';
import {
  debtSummary,
  loadIncoming,
  loadSettlement,
  paymentOf,
  subscriptionAccess,
  visibleSubscriptions,
  type SubscriptionAccess,
  type SubscriptionSettlement,
} from './settlement-read';
import {
  loadParticipants,
  loadPayments,
  loadSubscriptions,
  pausesOf,
  reconcileSubscriptions,
  requireSubscriptionReader,
  type SubscriptionView,
} from './read';
import { MAX_PERIODS, priceAt, type Move } from './schedule';
import { subscriptionProposalSchema } from './schema';

const MAX_RANGE_DAYS = 3660;

function range(args: { from?: string; to?: string }, today: string) {
  const to = args.to ?? today;
  const from = args.from ?? shiftMonths(to, -12);
  period(from, to);
  if (dayNumber(to) - dayNumber(from) > MAX_RANGE_DAYS)
    throw new ToolError(`Období je delší než ${MAX_RANGE_DAYS} dní; zužte ho.`);
  return { from, to };
}

const money = (amount: number | null, currency: string | null) =>
  amount === null || currency === null ? null : { amountMinor: amount, currency };

/** Bez zdrojových bankovních údajů jiné rodiny: jen to, že se platí odjinud. */
function definition(view: Pick<SubscriptionView, 'row' | 'terms' | 'next'>, today: string) {
  const { row, terms } = view;
  const current = priceAt(terms.prices, today) ?? terms.prices[0] ?? null;
  return {
    id: row.id,
    name: row.name,
    frequency: row.frequency,
    status: row.status,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    pauses: pausesOf(row),
    payerPersonId: row.payer_person_id,
    accountId: row.account_id,
    paidFromOtherHousehold: row.source_tenant_id !== null,
    counterpartyName: row.counterparty_name,
    counterpartyAccount: row.counterparty_account,
    vs: row.vs,
    hasCounterpartyIdentity: row.counterparty_key !== null,
    note: row.note,
    currentPrice: current
      ? { validFrom: current.validFrom, ...money(current.amount, current.currency) }
      : null,
    nextExpected: view.next
      ? { period: view.next.period, price: money(view.next.amount, view.next.currency) }
      : null,
  };
}

const candidate = (m: Move) => ({
  transactionId: m.id,
  bookedAt: m.bookedAt,
  amountMinor: m.amount,
  currency: m.currency,
  counterpartyName: m.counterpartyName,
  vs: m.vs,
  inRecurringSeries: Boolean(m.seriesId),
});

async function payerNames(tenant: TenantScope, settlements: SubscriptionSettlement[]) {
  const ids = [
    ...new Set(settlements.map((s) => s.subscription.payer_person_id).filter((x) => x !== null)),
  ];
  if (!ids.length) return new Map<string, string>();
  const rows = await tenant
    .prepare(
      'SELECT id, name FROM persons WHERE tenant_id = ?1 AND id IN (SELECT value FROM json_each(?2))',
      JSON.stringify(ids),
    )
    .all<{ id: string; name: string }>();
  return new Map(rows.results.map((r) => [r.id, r.name]));
}

/**
 * Vyúčtování účastníků bez bankovních údajů (žádný účet, protistrana ani ID pohybu); host dostane jen své
 * účastníky.
 */
function settlementOut(
  s: SubscriptionSettlement,
  payers: Map<string, string>,
  full: boolean,
  month?: string,
) {
  return {
    subscriptionId: s.subscription.id,
    name: s.subscription.name,
    frequency: s.subscription.frequency,
    status: s.subscription.status,
    payerName: s.subscription.payer_person_id
      ? (payers.get(s.subscription.payer_person_id) ?? null)
      : null,
    ...(full ? { payerPersonId: s.subscription.payer_person_id } : {}),
    participants: s.participants.map((p) => ({
      participantId: p.row.id,
      name: p.row.name,
      ...(full ? { personId: p.row.person_id } : {}),
      isPayer: p.payer,
      share:
        p.row.share_numerator !== null
          ? {
              kind: 'ratio',
              numerator: p.row.share_numerator,
              denominator: p.row.share_denominator,
            }
          : { kind: 'fixed', amountMinor: p.row.share_amount, currency: p.row.currency },
      validFrom: p.row.valid_from,
      validTo: p.row.valid_to,
      ...(full ? { hasPaymentIdentity: p.row.counterparty_key !== null } : {}),
      // Výpis je jen posledních MAX_PERIODS období; zůstatky níže počítají všechna.
      owedPeriodCount: p.items.length,
      owed: p.items.slice(-MAX_PERIODS).map((i) => ({
        period: i.period,
        share: money(i.amount, i.currency),
        roundedDown: !i.exact,
      })),
      payments: p.payments.map((x) => ({
        ...(full ? { participantPaymentId: x.id, transactionId: x.transaction_id } : {}),
        bookedAt: x.booked_at,
        amountMinor: x.amount,
        currency: x.currency,
      })),
      balances: p.balances.map((b) => ({
        currency: b.currency,
        owedMinor: b.owed,
        paidMinor: b.paid,
        balanceMinor: b.balance,
      })),
      ...(month
        ? {
            month: monthSummary(p.items, p.payments.map(paymentOf), month).map((l) => ({
              currency: l.currency,
              owedInMonthMinor: l.owed,
              paidInMonthMinor: l.paid,
              balanceAtMonthEndMinor: l.balanceAtEnd,
            })),
          }
        : {}),
    })),
  };
}

async function guestSubscriptions(
  tenant: TenantScope,
  access: SubscriptionAccess,
  ids: string[] | null,
  month?: string,
) {
  const today = pragueDate();
  const settlements = await loadSettlement(
    tenant,
    await visibleSubscriptions(tenant, access, ids),
    access,
    today,
  );
  const payers = await payerNames(tenant, settlements);
  return settlements.map((s) => {
    const current = priceAt(s.terms.prices, today) ?? null;
    return {
      ...settlementOut(s, payers, false, month),
      validFrom: s.subscription.valid_from,
      validTo: s.subscription.valid_to,
      currentPrice: current
        ? { validFrom: current.validFrom, ...money(current.amount, current.currency) }
        : null,
    };
  });
}

export async function subscriptionSettlement(
  tenant: TenantScope,
  userId: string,
  args: { subscriptionIds?: string[]; month?: string; from?: string; to?: string },
) {
  const access = await subscriptionAccess(tenant, userId);
  const today = pragueDate();
  const month = args.month ?? today.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7))
    throw new ToolError('Neplatný měsíc; použijte YYYY-MM nejpozději v aktuálním měsíci.');
  const settlements = await loadSettlement(
    tenant,
    await visibleSubscriptions(tenant, access, args.subscriptionIds ?? null),
    access,
    today,
  );
  const payers = await payerNames(tenant, settlements);
  const debts = debtSummary(settlements).map((d) => ({
    debtorName: d.debtorName,
    creditorName: d.creditorPersonId ? (payers.get(d.creditorPersonId) ?? null) : null,
    currency: d.currency,
    amountMinor: d.amount,
  }));
  let incoming = null;
  if (access.full && tenant.can('transactions', 'read')) {
    const { from, to } = range(args, today);
    const view = await loadIncoming(tenant, { from, to });
    const visible = new Set(settlements.flatMap((s) => s.participants.map((p) => p.row.id)));
    incoming = {
      range: { from, to },
      truncated: view.truncated,
      candidates: view.candidates
        .filter((c) => c.participantIds.some((id) => visible.has(id)))
        .map((c) => ({
          transactionId: c.move.id,
          bookedAt: c.move.bookedAt,
          amountMinor: c.move.amount,
          currency: c.move.currency,
          counterpartyName: c.move.counterpartyName,
          vs: c.move.vs,
          state: c.state,
          participantIds: c.participantIds,
        })),
    };
  }
  return {
    month,
    debts,
    subscriptions: settlements.map((s) => settlementOut(s, payers, access.full, month)),
    ...(incoming ? { incomingCandidates: incoming } : {}),
    units: 'signed_minor_units',
    balanceSign: 'positive = participant owes the payer; negative = overpaid',
    noCurrencyConversion: true,
  };
}

async function guestDetail(tenant: TenantScope, access: SubscriptionAccess, id: string) {
  const [view] = await guestSubscriptions(tenant, access, [id]);
  if (!view) throw new ToolError('Předplatné nebylo nalezeno.');
  return { ...view, units: 'signed_minor_units', guestView: true };
}

async function guestList(
  tenant: TenantScope,
  access: SubscriptionAccess,
  args: PageInput & { status?: 'active' | 'paused' | 'ended' },
) {
  const { limit, offset } = pagination(args);
  return {
    ...paged(
      (await guestSubscriptions(tenant, access, null))
        .filter((r) => !args.status || r.status === args.status)
        .slice(offset, offset + limit + 1),
      args,
    ),
    units: 'signed_minor_units',
    guestView: true,
  };
}

export async function subscriptionDetail(
  tenant: TenantScope,
  args: { subscriptionId: string; from?: string; to?: string },
) {
  requireSubscriptionReader(tenant);
  const today = pragueDate();
  const { from, to } = range(args, today);
  const [row] = await loadSubscriptions(tenant, [args.subscriptionId]);
  if (!row) throw new ToolError('Předplatné nebylo nalezeno.');
  const [view] = await reconcileSubscriptions(tenant, [row], {
    from,
    to,
    today,
    userId: null,
    allowOther: false,
  });
  const [participants, payments] = await Promise.all([
    loadParticipants(tenant, [row.id]),
    loadPayments(tenant, [row.id]),
  ]);
  const foreign = row.source_tenant_id !== null;
  const bank = view!.sourceReadable;
  return {
    ...definition(view!, today),
    priceHistory: view!.terms.prices.map((p) => ({
      priceId: p.id,
      validFrom: p.validFrom,
      amountMinor: p.amount,
      currency: p.currency,
    })),
    participants: participants.map((p) => ({
      participantId: p.id,
      name: p.name,
      personId: p.person_id,
      share:
        p.share_numerator !== null
          ? { kind: 'ratio', numerator: p.share_numerator, denominator: p.share_denominator }
          : { kind: 'fixed', amountMinor: p.share_amount, currency: p.currency },
      validFrom: p.valid_from,
      validTo: p.valid_to,
      counterpartyName: p.counterparty_name,
      counterpartyAccount: p.counterparty_account,
      vs: p.vs,
      hasPaymentIdentity: p.counterparty_key !== null,
    })),
    range: { from, to },
    periods: view!.periods.map((p) => ({
      period: p.period,
      expected: money(p.expected.amount, p.expected.currency),
      state: p.state,
      amountCheck: p.check,
      payments: p.payments.map((c) => ({
        paymentId: c.id,
        bookedAt: c.bookedAt,
        amountMinor: c.amount,
        currency: c.currency,
        ...(foreign ? {} : { transactionId: c.transactionId }),
      })),
      candidates: bank ? p.candidates.map(candidate) : [],
      otherCurrencyCandidates: bank ? p.otherCurrency.map(candidate) : [],
    })),
    linkedPaymentCount: payments.length,
    bankCandidatesAvailable: bank,
    candidatesTruncated: view!.truncated,
    recurringSeries: bank
      ? view!.series.map((s) => ({
          seriesId: s.id,
          recurrence: s.recurrence,
          status: s.status,
          currency: s.currency,
          typicalAmountMinor: s.typical_amount,
          lastAmountMinor: s.last_amount,
          previousAmountMinor: s.previous_amount,
          amountChanged: s.amount_changed === 1,
          amountChangedAt: s.amount_changed_at,
          nextExpectedAt: s.next_expected_at,
        }))
      : [],
    units: 'signed_minor_units',
    expectationsAreNotPayments: true,
  };
}

export async function subscriptionList(
  tenant: TenantScope,
  args: PageInput & { status?: 'active' | 'paused' | 'ended' },
) {
  requireSubscriptionReader(tenant);
  const { limit, offset } = pagination(args);
  const today = pragueDate();
  const rows = (await loadSubscriptions(tenant))
    .filter((r) => !args.status || r.status === args.status)
    .slice(offset, offset + limit + 1);
  const views = await reconcileSubscriptions(tenant, rows, {
    from: shiftMonths(today, -12),
    to: today,
    today,
    userId: null,
    allowOther: false,
  });
  return {
    ...paged(
      views.map((v) => ({
        ...definition(v, today),
        lastYear: {
          expected: v.periods.length,
          paid: v.periods.filter((p) => p.state === 'paid').length,
          uniqueMatches: v.periods.filter((p) => p.state === 'unique').length,
          needsReview: v.periods.filter((p) => p.state === 'ambiguous' || p.state === 'review')
            .length,
          amountDiffers: v.periods.filter((p) => p.check.state === 'differs').length,
        },
      })),
      args,
    ),
    units: 'signed_minor_units',
  };
}

const write = {
  access: 'write' as const,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

export const SUBSCRIPTION_TOOLS: readonly AnyFamilyTool[] = [
  readTool<PageInput & { status?: 'active' | 'paused' | 'ended' }>(
    'list_subscriptions',
    'Evidovaná předplatná: služba, frekvence, stav, platnost, aktuální cena a další očekávaná splatnost, souhrn posledních 12 měsíců (očekáváno, spárováno, ke kontrole, odlišná částka). Očekávání není zaplacený pohyb. Platba z jiné domácnosti je jen příznak paidFromOtherHousehold bez jejích bankovních údajů. Host s modulem dostane jen předplatná, kterých je účastníkem, bez bankovních údajů a jen své vyúčtování.',
    'subscriptions',
    { ...pageProperties, status: { type: 'string', enum: ['active', 'paused', 'ended'] } },
    async (args, { tenant, userId }) => {
      const access = await subscriptionAccess(tenant, userId);
      return access.full ? subscriptionList(tenant, args) : guestList(tenant, access, args);
    },
  ),
  readTool<{ subscriptionId: string; from?: string; to?: string }>(
    'get_subscription',
    'Detail předplatného: cenová historie (nepřepisuje se), účastníci a přesné podíly, období v rozsahu from/to (výchozí posledních 12 měsíců, nejvýš 3660 dní) se stavem paid/unique/ambiguous/review/pending/missing, kontrola částky (differs jen ve stejné měně; fx_unknown není změna ceny) a kandidátní pohyby. Kandidáti a rozpoznané pravidelné řady jen pro vlastní účty rodiny. Žádné vymyšlené platby. Host dostane jen předplatné, kterého je účastníkem, a jen své vyúčtování.',
    'subscriptions',
    { subscriptionId: idSchema, from: dateSchema, to: dateSchema },
    async (args, { tenant, userId }) => {
      const access = await subscriptionAccess(tenant, userId);
      return access.full
        ? subscriptionDetail(tenant, args)
        : guestDetail(tenant, access, args.subscriptionId);
    },
    ['subscriptionId'],
  ),
  readTool<{ subscriptionIds?: string[]; month?: string; from?: string; to?: string }>(
    'get_subscription_settlement',
    'Vyúčtování mezi účastníky předplatných (à la Splitwise): podíl z ceny splatný se splatností každého období (roční jednou ročně) do dneška, započtené skutečné příchozí platby, zůstatky po měnách (kladný = účastník dluží plátci; kurz se neodhaduje), souhrn kdo komu dluží a měsíční přehled month (YYYY-MM, výchozí aktuální). Vlastník a člen s přístupem k pohybům dostanou i nespárované příchozí platby účastníků v období from/to (unique/ambiguous). Host jen svá předplatná a své vyúčtování, bez bankovních údajů.',
    'subscriptions',
    {
      subscriptionIds: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        uniqueItems: true,
        items: idSchema,
      },
      month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
      from: dateSchema,
      to: dateSchema,
    },
    (args, { tenant, userId }) => subscriptionSettlement(tenant, userId, args),
  ),
  {
    ...readTool(
      'propose_subscription_changes',
      'Navrhne 1–50 operací předplatných: set_subscription (úplná definice, ID volí klient), set_price (nová cena od data; stávající se nepřepisuje), remove_price, set_participant (podíl zlomkem shareNumerator/shareDenominator nebo pevnou částkou shareAmountMinor+currency), remove_participant, set_status (active/paused/ended k datu; přerušené a ukončené nic dalšího neočekává), link_payment (konkrétní odchozí pohyb platícího účtu k očekávanému období; jedna úhrada se započte jen jednou), unlink_payment, link_participant_payment (konkrétní příchozí pohyb rodiny jako platba účastníka na jeho podíl; jen v měně, kterou dluží, plátci ne), unlink_participant_payment, remove_subscription. set_participant může nést identitu účastníka pro rozpoznání jeho plateb (counterpartyAccount nebo counterpartyName, volitelně vs). Nic se nemění do výslovného schválení konkrétní sady přes apply_changes nebo v aplikaci. Platbu z jiné domácnosti nastavuje jen aplikace. Aktuální vlastník, mcp:write.',
      'subscriptions',
      {},
      async () => null,
    ),
    ...write,
    inputSchema: subscriptionProposalSchema,
    async run(args, { tenant, userId }) {
      const id = await proposeSubscription(tenant, userId, args, 'mcp');
      return getApprovedPreview(tenant, id, { limit: 1 });
    },
  },
  {
    ...readTool<{ subscriptionIds?: string[]; from: string; to: string }>(
      'propose_subscription_matches',
      'Navrhne spárování jen jednoznačných shod v období from/to (nejvýš 3660 dní): jediný volný odchozí pohyb platícího účtu se stejnou spolehlivou protistranou (a VS), měnou a splatností v toleranci, který nesedí do jiného období ani předplatného. Nejednoznačné a měnově odlišné shody nenavrhuje. Výsledek je návrh ke schválení, nic se nepřiřadí samo. Aktuální vlastník, mcp:write.',
      'subscriptions',
      {
        subscriptionIds: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          uniqueItems: true,
          items: idSchema,
        },
        from: dateSchema,
        to: dateSchema,
      },
      async () => null,
      ['from', 'to'],
    ),
    ...write,
    async run(args, { tenant, userId }) {
      const input = args as { subscriptionIds?: string[]; from: string; to: string };
      const today = pragueDate();
      const { from, to } = range(input, today);
      const id = await proposeMatches(
        tenant,
        userId,
        {
          ...(input.subscriptionIds ? { subscriptionIds: input.subscriptionIds } : {}),
          from,
          to,
          today,
        },
        'mcp',
      );
      return getApprovedPreview(tenant, id, { limit: 1 });
    },
  },
  {
    ...readTool<{ from: string; to: string }>(
      'propose_participant_payment_matches',
      'Navrhne započtení jen jednoznačných příchozích plateb účastníků v období from/to (nejvýš 3660 dní): nespárovaný příchozí pohyb rodiny se stejnou identitou účastníka (protiúčet nebo jméno, případně VS) v měně, kterou dluží, který sedí jedinému účastníkovi (nebo jedinému s přesnou částkou podílu). Nejednoznačné nenavrhuje; nic se nezapočte bez schválení. Aktuální vlastník, mcp:write.',
      'subscriptions',
      { from: dateSchema, to: dateSchema },
      async () => null,
      ['from', 'to'],
    ),
    ...write,
    async run(args, { tenant, userId }) {
      const { from, to } = range(args as { from: string; to: string }, pragueDate());
      const id = await proposeParticipantMatches(tenant, userId, { from, to }, 'mcp');
      return getApprovedPreview(tenant, id, { limit: 1 });
    },
  },
];
