import { TenantAccessError, type TenantScope } from '../tenancy';
import {
  loadParticipants,
  loadPrices,
  loadSubscriptions,
  termsOf,
  type ParticipantRow,
  type SubscriptionRow,
} from './read';
import { pragueDate } from '../recurrence/run';
import { addDays, type Terms } from './schedule';
import {
  balances,
  incomingCandidates,
  isPayer,
  owedItems,
  type Balance,
  type IncomingCandidate,
  type IncomingMove,
  type OwedItem,
  type Participant,
  type ParticipantPayment,
} from './settlement';

/**
 * Kdo předplatná čte: vlastník a člen vše; host s modulem jen předplatná, kde je účastníkem (osoba rodiny
 * propojená s jeho přihlášením), a jen své vlastní vyúčtování. Host nikdy nezapisuje.
 */
export type SubscriptionAccess = { full: true } | { full: false; personIds: string[] };

export async function subscriptionAccess(
  scope: TenantScope,
  userId: string | null,
): Promise<SubscriptionAccess> {
  scope.require('subscriptions', 'read');
  if (scope.membership.role !== 'guest') return { full: true };
  if (!userId) throw new TenantAccessError('read subscriptions');
  const rows = await scope
    .prepare('SELECT id FROM persons WHERE tenant_id = ?1 AND user_id = ?2', userId)
    .all<{ id: string }>();
  return { full: false, personIds: rows.results.map((r) => r.id) };
}

/** Předplatná, která čtenář smí vidět (host jen ta, kde je účastníkem). */
export async function visibleSubscriptions(
  scope: TenantScope,
  access: SubscriptionAccess,
  ids: string[] | null = null,
): Promise<SubscriptionRow[]> {
  // Bez stránkovacího limitu: souhrny dluhů nesmí tiše vynechat předplatná.
  const rows = await loadSubscriptions(scope, ids, null);
  if (access.full) return rows;
  if (!access.personIds.length || !rows.length) return [];
  const own = await scope
    .prepare(
      `SELECT DISTINCT subscription_id FROM subscription_participants WHERE tenant_id = ?1
       AND person_id IN (SELECT value FROM json_each(?2))`,
      JSON.stringify(access.personIds),
    )
    .all<{ subscription_id: string }>();
  const allowed = new Set(own.results.map((r) => r.subscription_id));
  return rows.filter((r) => allowed.has(r.id));
}

export function participantOf(row: ParticipantRow): Participant {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    name: row.name,
    personId: row.person_id,
    numerator: row.share_numerator,
    denominator: row.share_denominator,
    amount: row.share_amount,
    currency: row.currency,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    counterpartyKey: row.counterparty_key,
    vs: row.vs,
  };
}

export type ParticipantPaymentRow = {
  id: string;
  subscription_id: string;
  participant_id: string;
  transaction_id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  currency: string;
};

export async function loadParticipantPayments(
  scope: TenantScope,
  subscriptionIds: string[],
): Promise<ParticipantPaymentRow[]> {
  if (!subscriptionIds.length) return [];
  const rows = await scope
    .prepare(
      `SELECT id, subscription_id, participant_id, transaction_id, account_id, booked_at, amount, currency
       FROM subscription_participant_payments WHERE tenant_id = ?1
         AND subscription_id IN (SELECT value FROM json_each(?2)) ORDER BY booked_at, id`,
      JSON.stringify(subscriptionIds),
    )
    .all<ParticipantPaymentRow>();
  return rows.results;
}

export const paymentOf = (r: ParticipantPaymentRow): ParticipantPayment => ({
  id: r.id,
  participantId: r.participant_id,
  subscriptionId: r.subscription_id,
  transactionId: r.transaction_id,
  bookedAt: r.booked_at,
  amount: r.amount,
  currency: r.currency,
});

export type ParticipantSettlement = {
  row: ParticipantRow;
  participant: Participant;
  /** Plátce předplatného: svůj podíl nikomu nedluží. */
  payer: boolean;
  items: OwedItem[];
  payments: ParticipantPaymentRow[];
  balances: Balance[];
};
export type SubscriptionSettlement = {
  subscription: SubscriptionRow;
  terms: Terms;
  participants: ParticipantSettlement[];
};

/**
 * Vyúčtování předplatných k `today`. Host dostane jen své účastníky (`access.personIds`), ostatní účastníky
 * ani jejich platby ne.
 */
export async function loadSettlement(
  scope: TenantScope,
  rows: SubscriptionRow[],
  access: SubscriptionAccess,
  today: string,
): Promise<SubscriptionSettlement[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [prices, participants, payments] = await Promise.all([
    loadPrices(scope, ids),
    loadParticipants(scope, ids),
    loadParticipantPayments(scope, ids),
  ]);
  return rows.map((subscription) => {
    const terms = termsOf(subscription, prices.get(subscription.id) ?? []);
    return {
      subscription,
      terms,
      participants: participants
        .filter(
          (p) =>
            p.subscription_id === subscription.id &&
            (access.full || (p.person_id !== null && access.personIds.includes(p.person_id))),
        )
        .map((row) => {
          const participant = participantOf(row);
          const payer = isPayer(participant, subscription.payer_person_id);
          const items = payer ? [] : owedItems(terms, participant, today);
          const own = payments.filter((p) => p.participant_id === row.id);
          return {
            row,
            participant,
            payer,
            items,
            payments: own,
            balances: balances(items, own.map(paymentOf)),
          };
        }),
    };
  });
}

export type Debt = {
  /** Osoba rodiny dlužníka, nebo null u účastníka mimo domácnost (pak rozhoduje jméno). */
  debtorPersonId: string | null;
  debtorName: string;
  creditorPersonId: string | null;
  currency: string;
  /** Kladný = dlužník dluží věřiteli (plátci); záporný = přeplatek. */
  amount: number;
};

/** „Kdo komu dluží“: zůstatky sečtené přes předplatná podle dlužníka, plátce a měny; nuly se vynechají. */
export function debtSummary(settlements: SubscriptionSettlement[]): Debt[] {
  const sums = new Map<string, Debt>();
  for (const s of settlements)
    for (const p of s.participants) {
      if (p.payer) continue;
      const debtor = p.row.person_id ?? `name:${p.row.name.trim().toLocaleLowerCase('cs')}`;
      for (const b of p.balances) {
        const key = `${debtor}\u0000${s.subscription.payer_person_id ?? ''}\u0000${b.currency}`;
        const current = sums.get(key) ?? {
          debtorPersonId: p.row.person_id,
          debtorName: p.row.name,
          creditorPersonId: s.subscription.payer_person_id,
          currency: b.currency,
          amount: 0,
        };
        current.amount += b.balance;
        sums.set(key, current);
      }
    }
  return [...sums.values()]
    .filter((d) => d.amount !== 0)
    .sort(
      (a, b) =>
        a.debtorName.localeCompare(b.debtorName, 'cs') || a.currency.localeCompare(b.currency),
    );
}

const INCOMING_LIMIT = 5000;

export type IncomingView = {
  candidates: IncomingCandidate[];
  truncated: boolean;
  window: { from: string; to: string };
};

/**
 * Příchozí pohyby rodiny v `[from, to]` jako kandidáti plateb účastníků. Jednoznačnost se posuzuje vůči všem
 * účastníkům rodiny (mimo plátce), ne jen vůči zobrazeným. Vyžaduje čtení pohybů.
 */
export async function loadIncoming(
  scope: TenantScope,
  range: { from: string; to: string },
): Promise<IncomingView> {
  scope.require('transactions', 'read');
  const window = { from: range.from, to: addDays(range.to, 1) };
  // Jednoznačnost se posuzuje proti všem účastníkům rodiny, bez stránkovacího limitu.
  const subscriptions = await loadSubscriptions(scope, null, null);
  const ids = subscriptions.map((s) => s.id);
  const [prices, participants, moves] = await Promise.all([
    loadPrices(scope, ids),
    loadParticipants(scope, ids),
    scope
      .prepare(
        `SELECT id, account_id, booked_at, amount, currency, counterparty_account, counterparty_name, vs, type
         FROM transactions WHERE tenant_id = ?1 AND amount > 0 AND booked_at >= ?2 AND booked_at < ?3
         ORDER BY booked_at, id LIMIT ?4`,
        window.from,
        window.to,
        INCOMING_LIMIT + 1,
      )
      .all<{
        id: string;
        account_id: string;
        booked_at: string;
        amount: number;
        currency: string;
        counterparty_account: string | null;
        counterparty_name: string | null;
        vs: string | null;
        type: string | null;
      }>(),
  ]);
  const truncated = moves.results.length > INCOMING_LIMIT;
  const list: IncomingMove[] = moves.results.slice(0, INCOMING_LIMIT).map((m) => ({
    id: m.id,
    accountId: m.account_id,
    bookedAt: m.booked_at,
    amount: m.amount,
    currency: m.currency,
    counterpartyAccount: m.counterparty_account,
    counterpartyName: m.counterparty_name,
    vs: m.vs,
    type: m.type,
  }));
  const claimed = list.length
    ? await scope
        .prepare(
          `SELECT transaction_id FROM subscription_participant_payments WHERE tenant_id = ?1
           AND transaction_id IN (SELECT value FROM json_each(?2))`,
          JSON.stringify(list.map((m) => m.id)),
        )
        .all<{ transaction_id: string }>()
    : { results: [] };
  const bySubscription = new Map(subscriptions.map((s) => [s.id, s]));
  const eligible = participants
    .map((row) => {
      const subscription = bySubscription.get(row.subscription_id)!;
      return {
        participant: participantOf(row),
        terms: termsOf(subscription, prices.get(subscription.id) ?? []),
        payer: subscription.payer_person_id,
      };
    })
    .filter((x) => !isPayer(x.participant, x.payer));
  const candidates = incomingCandidates(
    eligible,
    list,
    new Set(claimed.results.map((r) => r.transaction_id)),
    pragueDate(),
  );
  // Při limitu pohybů se jednoznačnost nehlásí.
  return {
    candidates: truncated
      ? candidates.map((c) => ({ ...c, state: 'ambiguous' as const }))
      : candidates,
    truncated,
    window,
  };
}
