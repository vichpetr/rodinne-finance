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
import { proposeMatches, proposeSubscription } from './domain';
import {
  loadParticipants,
  loadPayments,
  loadSubscriptions,
  pausesOf,
  reconcileSubscriptions,
  requireSubscriptionReader,
  type SubscriptionView,
} from './read';
import { priceAt, type Move } from './schedule';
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
    'Evidovaná předplatná: služba, frekvence, stav, platnost, aktuální cena a další očekávaná splatnost, souhrn posledních 12 měsíců (očekáváno, spárováno, ke kontrole, odlišná částka). Očekávání není zaplacený pohyb. Platba z jiné domácnosti je jen příznak paidFromOtherHousehold bez jejích bankovních údajů. Vlastník a člen; host nic.',
    'subscriptions',
    { ...pageProperties, status: { type: 'string', enum: ['active', 'paused', 'ended'] } },
    (args, { tenant }) => subscriptionList(tenant, args),
  ),
  readTool<{ subscriptionId: string; from?: string; to?: string }>(
    'get_subscription',
    'Detail předplatného: cenová historie (nepřepisuje se), účastníci a přesné podíly, období v rozsahu from/to (výchozí posledních 12 měsíců, nejvýš 3660 dní) se stavem paid/unique/ambiguous/review/pending/missing, kontrola částky (differs jen ve stejné měně; fx_unknown není změna ceny) a kandidátní pohyby. Kandidáti a rozpoznané pravidelné řady jen pro vlastní účty rodiny. Žádné vymyšlené platby.',
    'subscriptions',
    { subscriptionId: idSchema, from: dateSchema, to: dateSchema },
    (args, { tenant }) => subscriptionDetail(tenant, args),
    ['subscriptionId'],
  ),
  {
    ...readTool(
      'propose_subscription_changes',
      'Navrhne 1–50 operací předplatných: set_subscription (úplná definice, ID volí klient), set_price (nová cena od data; stávající se nepřepisuje), remove_price, set_participant (podíl zlomkem shareNumerator/shareDenominator nebo pevnou částkou shareAmountMinor+currency), remove_participant, set_status (active/paused/ended k datu; přerušené a ukončené nic dalšího neočekává), link_payment (konkrétní odchozí pohyb platícího účtu k očekávanému období; jedna úhrada se započte jen jednou), unlink_payment, remove_subscription. Nic se nemění do výslovného schválení konkrétní sady přes apply_changes nebo v aplikaci. Platbu z jiné domácnosti nastavuje jen aplikace. Aktuální vlastník, mcp:write.',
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
];
