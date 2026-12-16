import { formatDate } from '../layout';
import { counterpartyKey } from '../recurrence/detect';
import { symbol } from '../statements/common';

/**
 * Výročí, termíny výpovědi, očekávané platby a párování úhrad smluv (RFIN-38) bez přístupu k datům.
 * Neznámé údaje zůstávají null; nic se neodhaduje jako nula. Kontrakt v docs/contracts.md.
 */
export const CONTRACT_KINDS = [
  'insurance',
  'energy',
  'telecom',
  'lease',
  'service',
  'other',
] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];
export const FREQUENCIES = ['monthly', 'quarterly', 'semiannual', 'yearly', 'one_off'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const TERM_KINDS = ['fixed', 'renewing', 'indefinite'] as const;
export type TermKind = (typeof TERM_KINDS)[number];
export const NOTICE_UNITS = ['days', 'weeks', 'months'] as const;
export type NoticeUnit = (typeof NOTICE_UNITS)[number];

export const FREQUENCY_MONTHS: Record<Exclude<Frequency, 'one_off'>, number> = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  yearly: 12,
};
/** Povolená odchylka dne úhrady od splatnosti; okna sousedních splatností se nepřekrývají. */
export const MATCH_TOLERANCE_DAYS: Record<Frequency, number> = {
  monthly: 7,
  quarterly: 10,
  semiannual: 14,
  yearly: 21,
  one_off: 21,
};
/** Nejdelší vyhodnocované období párování a přehledu termínů. */
export const MAX_WINDOW_DAYS = 3660;

export type Contract = {
  id: string;
  name: string;
  kind: ContractKind;
  provider: string;
  contract_identifier: string | null;
  person_id: string | null;
  currency: string;
  payment_frequency: Frequency | null;
  payment_anchor_on: string | null;
  payment_counterparty_account: string | null;
  payment_counterparty_name: string | null;
  payment_vs: string | null;
  valid_from: string | null;
  valid_to: string | null;
  term_kind: TermKind | null;
  period_months: number | null;
  anniversary_on: string | null;
  notice_value: number | null;
  notice_unit: NoticeUnit | null;
  source_ref: string;
  document_id: string | null;
  note: string | null;
};
export type ContractAmount = {
  id: string;
  contract_id: string;
  valid_from: string;
  amount: number;
  source_ref: string;
  document_id: string | null;
};
export type ContractDeadline = {
  id: string;
  contract_id: string;
  term_end_on: string;
  notice_deadline_on: string | null;
  source_ref: string;
  document_id: string | null;
};
export type ContractPayment = {
  id: string;
  contract_id: string;
  due_on: string;
  transaction_id: string;
  account_id: string;
  paid_on: string;
  amount: number;
};
export type Tx = {
  id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  currency: string;
  counterparty_account: string | null;
  counterparty_name: string | null;
  vs: string | null;
};

const DAY_MS = 86_400_000;
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Posun o kalendářní měsíce: stejný den v cílovém měsíci, jinak jeho poslední den (31. 1. + 1 = 28./29. 2.,
 * 29. 2. + 12 = 28. 2. nepřestupného roku). Bez „lepení“ na konec měsíce: 28. 2. + 1 = 28. 3.
 */
export function addMonths(date: string, months: number): string {
  const y = +date.slice(0, 4),
    m = +date.slice(5, 7),
    d = +date.slice(8, 10);
  const index = y * 12 + (m - 1) + months;
  const ty = Math.floor(index / 12),
    tm = (index % 12) + 1;
  return `${pad(ty, 4)}-${pad(tm)}-${pad(Math.min(d, daysInMonth(ty, tm)))}`;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

const monthIndex = (date: string) => +date.slice(0, 4) * 12 + +date.slice(5, 7) - 1;

/**
 * Odhad posledního dne pro doručení výpovědi: konec období minus lhůta. Dny a týdny jako dny (týden = 7 dní),
 * kalendářní měsíce posunem o měsíce (nikdy 30 dní). Konec období je výroční den, takže odhad je o den
 * opatrnější než počítání od posledního dne období. Není to právní závěr; rozhoduje smlouva.
 */
export function noticeDeadline(termEnd: string, value: number, unit: NoticeUnit): string {
  if (unit === 'months') return addMonths(termEnd, -value);
  return addDays(termEnd, -(unit === 'weeks' ? value * 7 : value));
}

/**
 * Nejzazší konec období, jehož odhad výpovědi může padnout do `to`. U měsíců celý cílový měsíc: 31. 3. minus
 * měsíc je 28. 2., takže dotaz končící 28. 2. musí sáhnout až na konec března.
 */
function noticeReach(to: string, value: number, unit: NoticeUnit): string {
  if (unit !== 'months') return addDays(to, unit === 'weeks' ? value * 7 : value);
  const shifted = addMonths(to, value);
  return `${shifted.slice(0, 8)}${pad(daysInMonth(+shifted.slice(0, 4), +shifted.slice(5, 7)))}`;
}

/** Hranice smluvních období (výroční dny) v [from, to]: od výročního dne po celých obdobích, v platnosti. */
export function periodBoundaries(c: Contract, from: string, to: string): string[] {
  const anchor = c.anniversary_on ?? c.valid_from;
  const m = c.period_months;
  if (!anchor || !m) return [];
  const out: string[] = [];
  let k = Math.floor((monthIndex(from) - monthIndex(anchor)) / m) - 1;
  for (; ; k++) {
    const d = addMonths(anchor, k * m);
    if (d > to || (c.valid_to !== null && d > c.valid_to)) break;
    if (d < from || (c.valid_from !== null && d <= c.valid_from)) continue;
    out.push(d);
  }
  return out;
}

export function amountAt(amounts: ContractAmount[], date: string): ContractAmount | null {
  let best: ContractAmount | null = null;
  for (const a of amounts)
    if (a.valid_from <= date && (!best || a.valid_from > best.valid_from)) best = a;
  return best;
}

/** Splatnosti v [from, to] počítané vždy od první splatnosti; null = rozvrh neznámý (chybí frekvence či datum). */
export function dueDates(c: Contract, from: string, to: string): string[] | null {
  if (!c.payment_frequency || !c.payment_anchor_on) return null;
  const inRange = (d: string) =>
    d >= from &&
    (c.valid_from === null || d >= c.valid_from) &&
    (c.valid_to === null || d <= c.valid_to);
  if (c.payment_frequency === 'one_off')
    return inRange(c.payment_anchor_on) && c.payment_anchor_on <= to ? [c.payment_anchor_on] : [];
  const step = FREQUENCY_MONTHS[c.payment_frequency];
  const out: string[] = [];
  const start = Math.max(
    0,
    Math.floor((monthIndex(from) - monthIndex(c.payment_anchor_on)) / step) - 1,
  );
  for (let k = start; ; k++) {
    const d = addMonths(c.payment_anchor_on, k * step);
    if (d > to || (c.valid_to !== null && d > c.valid_to)) break;
    if (inRange(d)) out.push(d);
  }
  return out;
}

export type Gap =
  | 'term_kind_unknown'
  | 'period_unknown'
  | 'anniversary_unknown'
  | 'notice_unknown'
  | 'frequency_unknown'
  | 'payment_anchor_unknown'
  | 'amount_unknown'
  | 'match_keys_missing';
export const GAP_TEXT: Record<Gap, string> = {
  term_kind_unknown: 'chybí druh trvání (na dobu určitou, s obnovou, neurčitou)',
  period_unknown: 'chybí délka smluvního období',
  anniversary_unknown: 'chybí výroční den i začátek platnosti',
  notice_unknown: 'chybí výpovědní lhůta, termín výpovědi nejde odhadnout',
  frequency_unknown: 'chybí frekvence plateb',
  payment_anchor_unknown: 'chybí datum první splatnosti',
  amount_unknown: 'chybí částka platby',
  match_keys_missing: 'chybí protiúčet, VS nebo název příjemce pro párování úhrad',
};

export function hasMatchKeys(c: Contract): boolean {
  return Boolean(c.payment_counterparty_account || c.payment_counterparty_name || c.payment_vs);
}

export function contractGaps(c: Contract, amounts: ContractAmount[]): Gap[] {
  const gaps: Gap[] = [];
  if (!c.term_kind) gaps.push('term_kind_unknown');
  if (c.term_kind === 'renewing') {
    if (!c.period_months) gaps.push('period_unknown');
    if (!c.anniversary_on && !c.valid_from) gaps.push('anniversary_unknown');
    if (!c.notice_value) gaps.push('notice_unknown');
  }
  if (!c.payment_frequency) gaps.push('frequency_unknown');
  else if (!c.payment_anchor_on) gaps.push('payment_anchor_unknown');
  if (!amounts.length) gaps.push('amount_unknown');
  if (!hasMatchKeys(c)) gaps.push('match_keys_missing');
  return gaps;
}

export type EventKind = 'anniversary' | 'term_end' | 'notice_deadline' | 'end';
/** confirmed = potvrzený termín ze smlouvy, contract = údaj smlouvy, computed = dopočteno z výročí, estimate = odhad. */
export type Basis = 'confirmed' | 'contract' | 'computed' | 'estimate';
export type ContractEvent = {
  contractId: string;
  kind: EventKind;
  date: string;
  basis: Basis;
  /** Konec období, ke kterému se termín výpovědi vztahuje. */
  termEnd: string | null;
  sourceRef: string;
  explanation: string;
};

const UNIT_TEXT: Record<NoticeUnit, [string, string, string]> = {
  days: ['den', 'dny', 'dní'],
  weeks: ['týden', 'týdny', 'týdnů'],
  months: ['kalendářní měsíc', 'kalendářní měsíce', 'kalendářních měsíců'],
};
export function noticeText(value: number, unit: NoticeUnit): string {
  const [one, few, many] = UNIT_TEXT[unit];
  return `${value} ${value === 1 ? one : value < 5 ? few : many}`;
}

/** Potvrzený konec období nahradí nejbližší dopočtený výroční den (při shodné vzdálenosti dřívější). */
function nearest(boundaries: string[], date: string): string | null {
  let best: string | null = null;
  for (const b of boundaries) {
    if (best === null) best = b;
    else {
      const db = Math.abs(dayDiff(b, date)),
        dc = Math.abs(dayDiff(best, date));
      if (db < dc || (db === dc && b < best)) best = b;
    }
  }
  return best;
}

/**
 * Nadcházející výročí, konce a termíny výpovědi smlouvy v [from, to]. Potvrzené termíny mají přednost před
 * dopočtenými a odhadnutými; každý termín nese podklad.
 */
export function contractEvents(
  c: Contract,
  deadlines: ContractDeadline[],
  from: string,
  to: string,
): ContractEvent[] {
  const events: ContractEvent[] = [];
  const notice = c.notice_value && c.notice_unit ? { v: c.notice_value, u: c.notice_unit } : null;
  const renewing = c.term_kind === 'renewing';
  const reach = notice && renewing ? noticeReach(to, notice.v, notice.u) : to;
  const confirmed = deadlines.filter((d) => d.contract_id === c.id);
  const m = c.period_months ?? 0;
  const ends = confirmed.map((d) => d.term_end_on);
  const lowest = ends.reduce((a, d) => (d < a ? d : a), from);
  const highest = ends.reduce((a, d) => (d > a ? d : a), reach);
  const span = m ? periodBoundaries(c, addMonths(lowest, -m), addMonths(highest, m)) : [];
  const replaced = new Set<string>();
  for (const d of confirmed) {
    const near = nearest(
      span.filter((b) => Math.abs(monthIndex(b) - monthIndex(d.term_end_on)) <= m),
      d.term_end_on,
    );
    if (near) replaced.add(near);
  }
  const noticeEstimate = (termEnd: string, sourceRef: string) => {
    if (!notice || !renewing) return;
    events.push({
      contractId: c.id,
      kind: 'notice_deadline',
      date: noticeDeadline(termEnd, notice.v, notice.u),
      basis: 'estimate',
      termEnd,
      sourceRef,
      explanation: `Odhad: konec období ${formatDate(termEnd)} minus výpovědní lhůta ${noticeText(notice.v, notice.u)}. Rozhoduje znění smlouvy.`,
    });
  };
  for (const b of periodBoundaries(c, from, reach)) {
    if (replaced.has(b)) continue;
    events.push({
      contractId: c.id,
      kind: 'anniversary',
      date: b,
      basis: 'computed',
      termEnd: renewing ? b : null,
      sourceRef: c.source_ref,
      explanation: `Dopočteno z výročního dne ${formatDate(c.anniversary_on ?? c.valid_from)} po ${m} kalendářních měsících${renewing ? '; smlouva se k tomuto dni obnovuje, pokud není vypovězena' : ''}.`,
    });
    noticeEstimate(b, c.source_ref);
  }
  for (const d of confirmed) {
    events.push({
      contractId: c.id,
      kind: 'term_end',
      date: d.term_end_on,
      basis: 'confirmed',
      termEnd: d.term_end_on,
      sourceRef: d.source_ref,
      explanation: 'Potvrzený konec období ze smlouvy nebo od poskytovatele.',
    });
    if (d.notice_deadline_on)
      events.push({
        contractId: c.id,
        kind: 'notice_deadline',
        date: d.notice_deadline_on,
        basis: 'confirmed',
        termEnd: d.term_end_on,
        sourceRef: d.source_ref,
        explanation: 'Potvrzený poslední termín výpovědi ze smlouvy nebo od poskytovatele.',
      });
    else noticeEstimate(d.term_end_on, d.source_ref);
  }
  if (c.valid_to)
    events.push({
      contractId: c.id,
      kind: 'end',
      date: c.valid_to,
      basis: 'contract',
      termEnd: null,
      sourceRef: c.source_ref,
      explanation: 'Konec platnosti uvedený ve smlouvě.',
    });
  return events
    .filter((e) => e.date >= from && e.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
}

const digits = (v: string | null) => (v ? v.replace(/\s/g, '').toUpperCase() : null);

/** Pohyb odpovídá klíčům smlouvy, jen když sedí všechny vyplněné (protiúčet, VS, název příjemce). */
export function matchesKeys(c: Contract, tx: Tx): boolean {
  if (!hasMatchKeys(c)) return false;
  if (c.payment_counterparty_account) {
    const want = counterpartyKey(digits(c.payment_counterparty_account), null);
    if (!want || want !== counterpartyKey(digits(tx.counterparty_account), null)) return false;
  }
  if (c.payment_vs && symbol(tx.vs) !== c.payment_vs) return false;
  if (c.payment_counterparty_name) {
    const want = counterpartyKey(null, c.payment_counterparty_name);
    if (!want || want !== counterpartyKey(null, tx.counterparty_name)) return false;
  }
  return true;
}

export type PeriodState =
  | 'paid'
  | 'paid_different'
  | 'unique'
  | 'ambiguous'
  | 'different'
  | 'unverifiable'
  | 'missing'
  | 'no_keys'
  | 'pending';
export const STATE_TEXT: Record<PeriodState, string> = {
  paid: 'zaplaceno',
  paid_different: 'zaplaceno jinou částkou',
  unique: 'nalezena jednoznačná úhrada (čeká na potvrzení)',
  ambiguous: 'více možných úhrad – ke kontrole',
  different: 'nalezena platba s odlišnou částkou – ke kontrole',
  unverifiable: 'neznámá částka, platbu nejde ověřit – ke kontrole',
  missing: 'úhrada v importovaných pohybech nenalezena',
  no_keys: 'nelze ověřit: chybí údaje pro párování',
  pending: 'ještě není po splatnosti',
};
/** Stavy, které vyžadují pozornost (ke kontrole). */
export const ATTENTION: readonly PeriodState[] = [
  'paid_different',
  'ambiguous',
  'different',
  'unverifiable',
  'missing',
];

export type Candidate = { id: string; exact: boolean; shared: boolean };
export type Period = {
  dueOn: string;
  expectedMinor: number | null;
  amountId: string | null;
  state: PeriodState;
  offSchedule: boolean;
  payment: ContractPayment | null;
  differenceMinor: number | null;
  candidates: Candidate[];
};
export type Reconciled = { contractId: string; scheduleKnown: boolean; periods: Period[] };

/**
 * Splatnosti v [from, to] proti skutečným pohybům. Kandidát je volný odchozí pohyb v měně smlouvy se všemi
 * klíči a dnem v toleranci. Pohyb, který je kandidátem více splatností (i jiných smluv), je nejednoznačný.
 * Žádné pohyby nevznikají; chybějící úhrada znamená jen, že ji importované pohyby neobsahují.
 */
export function reconcile(
  contracts: Contract[],
  amounts: ContractAmount[],
  payments: ContractPayment[],
  txs: Tx[],
  from: string,
  to: string,
  today: string,
): Reconciled[] {
  // Pohyb v toleranci splatnosti z [from, to] může být kandidátem i splatnosti až o dvě tolerance dál.
  const widest = Math.max(...Object.values(MATCH_TOLERANCE_DAYS));
  const wideFrom = addDays(from, -2 * widest),
    wideTo = addDays(to, 2 * widest);
  const plans = contracts.map((c) => {
    const schedule = dueDates(c, wideFrom, wideTo);
    const own = payments.filter(
      (p) => p.contract_id === c.id && p.due_on >= wideFrom && p.due_on <= wideTo,
    );
    const dues = [...new Set([...(schedule ?? []), ...own.map((p) => p.due_on)])].sort();
    const tol = MATCH_TOLERANCE_DAYS[c.payment_frequency ?? 'one_off'];
    const raw = dues.map((dueOn) => {
      const payment = own.find((p) => p.due_on === dueOn) ?? null;
      const candidates = payment
        ? []
        : txs.filter(
            (t) =>
              t.amount < 0 &&
              t.currency === c.currency &&
              Math.abs(dayDiff(dueOn, t.booked_at.slice(0, 10))) <= tol &&
              matchesKeys(c, t),
          );
      return { dueOn, payment, candidates, schedule };
    });
    return { c, schedule, tol, raw };
  });
  const uses = new Map<string, number>();
  for (const p of plans)
    for (const r of p.raw) for (const t of r.candidates) uses.set(t.id, (uses.get(t.id) ?? 0) + 1);
  return plans.map(({ c, schedule, tol, raw }) => ({
    contractId: c.id,
    scheduleKnown: schedule !== null,
    periods: raw
      .filter((r) => r.dueOn >= from && r.dueOn <= to)
      .map(({ dueOn, payment, candidates }) => {
        const amount = amountAt(
          amounts.filter((a) => a.contract_id === c.id),
          dueOn,
        );
        const expected = amount?.amount ?? null;
        const list: Candidate[] = candidates.map((t) => ({
          id: t.id,
          exact: expected !== null && -t.amount === expected,
          shared: (uses.get(t.id) ?? 0) > 1,
        }));
        const exact = list.filter((x) => x.exact);
        let state: PeriodState;
        let difference: number | null = null;
        if (payment) {
          if (expected === null || payment.amount === expected) state = 'paid';
          else {
            state = 'paid_different';
            difference = payment.amount - expected;
          }
        } else if (!hasMatchKeys(c)) state = addDays(dueOn, tol) < today ? 'no_keys' : 'pending';
        else if (exact.length === 1 && !exact[0]!.shared) state = 'unique';
        else if (exact.length) state = 'ambiguous';
        else if (list.length) state = expected === null ? 'unverifiable' : 'different';
        else state = addDays(dueOn, tol) < today ? 'missing' : 'pending';
        return {
          dueOn,
          expectedMinor: expected,
          amountId: amount?.id ?? null,
          state,
          offSchedule: schedule !== null && !schedule.includes(dueOn),
          payment,
          differenceMinor: difference,
          candidates: list,
        };
      }),
  }));
}
