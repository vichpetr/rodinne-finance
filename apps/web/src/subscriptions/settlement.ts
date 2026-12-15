import { counterpartyKey } from '../recurrence/detect';
import {
  addDays,
  allExpectations,
  normalizeVs,
  priceAt,
  ratioAmount,
  SKIPPED_TYPES,
  type Terms,
} from './schedule';

/**
 * Vyúčtování podílů předplatného (RFIN-33) bez přístupu k datům. Podíl vzniká ke dni splatnosti každého
 * očekávaného období (roční předplatné jednou ročně, nerozpočítává se na měsíce) z ceny platné k té splatnosti.
 * Zůstatky se drží zvlášť pro každou měnu; kurz se nikdy neodhaduje. Kontrakt v docs/subscriptions.md.
 */

export type Participant = {
  id: string;
  subscriptionId: string;
  name: string;
  personId: string | null;
  numerator: number | null;
  denominator: number | null;
  amount: number | null;
  currency: string | null;
  validFrom: string;
  validTo: string | null;
  counterpartyKey: string | null;
  vs: string | null;
};

export type OwedItem = {
  participantId: string;
  subscriptionId: string;
  period: string;
  /** null = pro období není zadaná cena; nedluží se nic, jen se to ukáže. */
  amount: number | null;
  currency: string | null;
  /** Poměrný podíl se dělí beze zbytku; jinak se zaokrouhlí dolů a zbytek nese plátce. */
  exact: boolean;
};

export type ParticipantPayment = {
  id: string;
  participantId: string;
  subscriptionId: string;
  transactionId: string;
  bookedAt: string;
  amount: number;
  currency: string;
};

export type Balance = {
  currency: string;
  owed: number;
  paid: number;
  /** Kladný = účastník dluží plátci; záporný = přeplatek, plátce dluží účastníkovi. */
  balance: number;
};

/** Plátce svůj podíl nikomu nedluží. */
export const isPayer = (p: Participant, payerPersonId: string | null) =>
  payerPersonId !== null && p.personId === payerPersonId;

/** Podíl účastníka z ceny k danému dni (pevný podíl je pevný v jeho měně). */
export function shareAt(
  terms: Terms,
  p: Participant,
  day: string,
): { amount: number; currency: string; exact: boolean } | null {
  if (p.amount !== null && p.currency !== null)
    return { amount: p.amount, currency: p.currency, exact: true };
  const price = priceAt(terms.prices, day);
  if (!price || p.numerator === null || p.denominator === null) return null;
  const part = ratioAmount(price.amount, p.numerator, p.denominator);
  return { amount: part.minor, currency: price.currency, exact: part.exact };
}

/** Podíly za splatná očekávaná období v době účasti, nejpozději k `today`. */
export function owedItems(terms: Terms, p: Participant, today: string): OwedItem[] {
  const end = p.validTo !== null && p.validTo < today ? p.validTo : today;
  if (end < p.validFrom) return [];
  return allExpectations(terms, p.validFrom, end).map((e) => {
    const share = shareAt(terms, p, e.period);
    return {
      participantId: p.id,
      subscriptionId: p.subscriptionId,
      period: e.period,
      amount: share?.amount ?? null,
      currency: share?.currency ?? null,
      exact: share?.exact ?? true,
    };
  });
}

export function balances(items: OwedItem[], payments: ParticipantPayment[]): Balance[] {
  const byCurrency = new Map<string, Balance>();
  const get = (currency: string) => {
    let b = byCurrency.get(currency);
    if (!b) byCurrency.set(currency, (b = { currency, owed: 0, paid: 0, balance: 0 }));
    return b;
  };
  for (const i of items)
    if (i.amount !== null && i.currency !== null) get(i.currency).owed += i.amount;
  for (const p of payments) get(p.currency).paid += p.amount;
  for (const b of byCurrency.values()) b.balance = b.owed - b.paid;
  return [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

/** Platbu lze poslat předem nejvýš na rok dopředu. */
const PREPAY_DAYS = 366;

/**
 * Měny, ve kterých účastník dluží: pevný podíl v jeho měně, poměrný v měnách cen platných k očekávaným obdobím
 * jeho účasti (do konce účasti, nejdál rok po `today`). Cena mimo účast měnu nepřidá.
 */
export function owedCurrencies(terms: Terms, p: Participant, today: string): Set<string> {
  if (p.currency !== null) return new Set([p.currency]);
  const horizon = addDays(today, PREPAY_DAYS);
  const end = p.validTo !== null && p.validTo < horizon ? p.validTo : horizon;
  const out = new Set<string>();
  if (end < p.validFrom) return out;
  for (const e of allExpectations(terms, p.validFrom, end)) if (e.currency) out.add(e.currency);
  return out;
}

export type IncomingMove = {
  id: string;
  accountId: string;
  bookedAt: string;
  amount: number;
  currency: string;
  counterpartyAccount: string | null;
  counterpartyName: string | null;
  vs: string | null;
  type: string | null;
};

/** Platba může přijít až měsíc před začátkem účasti a čtvrt roku po jejím konci. */
const EARLY_DAYS = 31;
const LATE_DAYS = 92;

export function fitsParticipant(
  move: IncomingMove,
  p: Participant,
  currencies: Set<string>,
): boolean {
  if (!p.counterpartyKey || move.amount <= 0 || SKIPPED_TYPES.has(move.type ?? '')) return false;
  if (!currencies.has(move.currency)) return false;
  if (counterpartyKey(move.counterpartyAccount, move.counterpartyName) !== p.counterpartyKey)
    return false;
  if (p.vs !== null && normalizeVs(move.vs) !== normalizeVs(p.vs)) return false;
  const day = move.bookedAt.slice(0, 10);
  if (day < addDays(p.validFrom, -EARLY_DAYS)) return false;
  return p.validTo === null || day <= addDays(p.validTo, LATE_DAYS);
}

export type IncomingCandidate = {
  move: IncomingMove;
  /** unique = sedí právě jednomu účastníkovi (případně jedinému s přesnou částkou podílu). */
  state: 'unique' | 'ambiguous';
  participantIds: string[];
};

/**
 * Kandidáti příchozích plateb. Pohyb, který sedí víc účastníkům (např. stejný člověk ve dvou předplatných),
 * je jednoznačný jen tehdy, když přesně odpovídá podílu jediného z nich; jinak se nikdy nepřiřadí sám.
 */
export function incomingCandidates(
  participants: { participant: Participant; terms: Terms }[],
  moves: IncomingMove[],
  claimed: Set<string>,
  today: string,
): IncomingCandidate[] {
  const prepared = participants.map((x) => ({
    ...x,
    currencies: owedCurrencies(x.terms, x.participant, today),
  }));
  const out: IncomingCandidate[] = [];
  for (const move of moves) {
    if (claimed.has(move.id)) continue;
    const fitting = prepared.filter((x) => fitsParticipant(move, x.participant, x.currencies));
    if (!fitting.length) continue;
    const state: IncomingCandidate['state'] = fitting.length === 1 ? 'unique' : 'ambiguous';
    if (state === 'ambiguous') {
      const exact = fitting.filter((x) => {
        const share = shareAt(x.terms, x.participant, move.bookedAt.slice(0, 10));
        return share !== null && share.currency === move.currency && share.amount === move.amount;
      });
      if (exact.length === 1) {
        out.push({ move, state: 'unique', participantIds: [exact[0]!.participant.id] });
        continue;
      }
    }
    out.push({ move, state, participantIds: fitting.map((x) => x.participant.id) });
  }
  return out;
}

export type MonthLine = {
  currency: string;
  /** Podíly se splatností v daném měsíci. */
  owed: number;
  /** Platby účastníka zaúčtované v daném měsíci. */
  paid: number;
  /** Zůstatek ke konci měsíce (kladný = účastník dluží plátci). */
  balanceAtEnd: number;
};

/** Měsíční vyúčtování účastníka (`month` = YYYY-MM) ze splatných podílů a skutečných plateb. */
export function monthSummary(
  items: OwedItem[],
  payments: ParticipantPayment[],
  month: string,
): MonthLine[] {
  const upTo = balances(
    items.filter((i) => i.period.slice(0, 7) <= month),
    payments.filter((p) => p.bookedAt.slice(0, 7) <= month),
  );
  const inMonth = balances(
    items.filter((i) => i.period.slice(0, 7) === month),
    payments.filter((p) => p.bookedAt.slice(0, 7) === month),
  );
  return upTo.map((b) => {
    const m = inMonth.find((x) => x.currency === b.currency);
    return {
      currency: b.currency,
      owed: m?.owed ?? 0,
      paid: m?.paid ?? 0,
      balanceAtEnd: b.balance,
    };
  });
}
