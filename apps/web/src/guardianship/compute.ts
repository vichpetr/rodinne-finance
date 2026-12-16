import { addDays } from '../contracts/compute';
import { formatDate } from '../layout';
import { lastDay } from '../reports';
import { gaps as uncovered } from '../review/coverage';

/**
 * Roční podklad k vyúčtování opatrovnictví (RFIN-39) bez přístupu k datům. Pracuje jen s doloženými údaji:
 * zůstatky z výpisů, skutečné pohyby, náklady se zdrojem a skutečná dorovnání. Neznámé zůstává null a podklad
 * je neúplný; měny se nesčítají. Kontrakt v docs/guardianship.md.
 */
export const COST_KINDS = ['cost', 'travel'] as const;
export type CostKind = (typeof COST_KINDS)[number];
export const LINE_KINDS = ['income', 'expense'] as const;
export type LineKind = (typeof LINE_KINDS)[number];
export const OTHER_TYPES = ['investment', 'extraordinary', 'tenant_transfer'] as const;
export type OtherType = (typeof OTHER_TYPES)[number];

export type Account = {
  id: string;
  name: string;
  currency: string;
  tracked: number;
  opened_at: string | null;
  closed_at: string | null;
};
export type Statement = {
  id: string;
  account_id: string;
  period_from: string | null;
  period_to: string | null;
  opening_balance: number | null;
  closing_balance: number | null;
  verified: number;
  /** Pohyby výpisu jsou naimportované; jen takový výpis dokládá období (jako pokrytí v RFIN-28). */
  imported: number;
};
export type BankTx = {
  id: string;
  account_id: string;
  date: string;
  amount: number;
  currency: string;
};
export type LedgerRow = {
  id: string;
  account_id: string | null;
  date: string;
  currency: string;
  category_id: string | null;
  type: string | null;
  amount: number;
  amount_czk: number | null;
  cash: number;
};
export type Line = { id: string; kind: LineKind; name: string; sort: number; archived: number };
export type Mapping = { id: string; line_id: string; category_id: string };
export type Cost = {
  id: string;
  incurred_on: string;
  purpose: string;
  kind: CostKind;
  amount: number;
  currency: string;
  payer: string;
  payer_person_id: string | null;
  source_ref: string;
  document_id: string | null;
  line_id: string | null;
  note: string | null;
};
export type Settlement = {
  id: string;
  transaction_id: string;
  account_id: string;
  paid_on: string;
  amount: number;
  currency: string;
  note: string | null;
};
export type Allocation = {
  id: string;
  settlement_id: string;
  cost_id: string;
  amount: number;
  currency: string;
};
export type ExternalPayment = {
  id: string;
  subscription: string;
  date: string;
  amount: number;
  currency: string;
};

export type ReportInput = {
  year: number;
  asOf: string;
  accounts: Account[];
  statements: Statement[];
  bankTx: BankTx[];
  ledger: LedgerRow[];
  lines: Line[];
  mappings: Mapping[];
  costs: Cost[];
  settlements: Settlement[];
  allocations: Allocation[];
  external: ExternalPayment[];
};

export type Amount = { currency: string; amountMinor: number; czkMinor: number | null };
export type Gap = { code: string; blocking: boolean; message: string; refs: string[] };
export type BalanceState = 'verified' | 'unverified' | 'missing' | 'conflict';
export type Balance = {
  date: string;
  amountMinor: number | null;
  state: BalanceState;
  statementIds: string[];
};
export type Continuity = {
  state: 'ok' | 'mismatch' | 'unknown';
  movementsMinor: number;
  differenceMinor: number | null;
};
export type AccountMonth = {
  month: string;
  opening: Balance;
  closing: Balance;
  continuity: Continuity;
};
export type AccountReport = {
  id: string;
  name: string;
  currency: string;
  opening: Balance;
  closing: Balance;
  continuity: Continuity;
  months: AccountMonth[];
};
export type LineTotal = {
  lineId: string | null;
  name: string;
  kind: LineKind;
  bank: Amount[];
  guardian: Amount[];
  total: Amount[];
  transactions: string[];
  costs: string[];
};
export type CostView = Cost & {
  reimbursedMinor: number;
  reimbursedLaterMinor: number;
  openMinor: number;
  status: 'reimbursed' | 'partial' | 'open';
  allocations: {
    allocationId: string;
    settlementId: string;
    paidOn: string;
    signedMinor: number;
  }[];
};
export type SettlementView = Settlement & {
  direction: 'out' | 'in';
  allocatedMinor: number;
  unallocatedMinor: number;
  allocations: {
    allocationId: string;
    costId: string;
    incurredOn: string;
    purpose: string;
    amountMinor: number;
    otherPeriod: boolean;
  }[];
};
export type MonthFlows = { month: string; closed: boolean; income: Amount[]; expense: Amount[] };

export type GuardianshipReport = {
  year: number;
  period: { from: string; to: string };
  asOf: string;
  complete: boolean;
  gaps: Gap[];
  accounts: AccountReport[];
  months: MonthFlows[];
  income: LineTotal[];
  expense: LineTotal[];
  totals: { income: Amount[]; expense: Amount[] };
  other: { type: OtherType; amounts: Amount[]; transactions: string[] }[];
  transfers: { count: number; amounts: Amount[]; transactions: string[] };
  untyped: string[];
  costs: CostView[];
  costTotals: {
    incurred: Amount[];
    reimbursed: Amount[];
    open: Amount[];
    reimbursedLater: Amount[];
  };
  settlements: SettlementView[];
  otherPeriodReimbursements: {
    costId: string;
    incurredOn: string;
    purpose: string;
    paidOn: string;
    currency: string;
    signedMinor: number;
  }[];
  external: ExternalPayment[];
};

class Totals {
  private readonly map = new Map<string, { amount: bigint; czk: bigint | null }>();
  add(currency: string, amount: number, czk: number | null): void {
    const current = this.map.get(currency) ?? { amount: 0n, czk: 0n };
    const converted = currency === 'CZK' ? amount : czk;
    this.map.set(currency, {
      amount: current.amount + BigInt(amount),
      czk: current.czk === null || converted === null ? null : current.czk + BigInt(converted),
    });
  }
  merge(other: Totals): this {
    for (const [currency, v] of other.map) {
      const current = this.map.get(currency) ?? { amount: 0n, czk: 0n };
      this.map.set(currency, {
        amount: current.amount + v.amount,
        czk: current.czk === null || v.czk === null ? null : current.czk + v.czk,
      });
    }
    return this;
  }
  list(): Amount[] {
    return [...this.map.entries()]
      .sort(([a], [b]) => (a === 'CZK' ? -1 : b === 'CZK' ? 1 : a.localeCompare(b)))
      .map(([currency, v]) => ({
        currency,
        amountMinor: safe(v.amount),
        czkMinor: v.czk === null ? null : safe(v.czk),
      }));
  }
}

function safe(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError('Částka překračuje bezpečný rozsah.');
  return n;
}

const day = (value: string | null) => (value ? value.slice(0, 10) : null);

/** Doložený zůstatek na konci dne `date`: konečný zůstatek výpisu končícího tím dnem nebo počáteční výpisu od dalšího dne. */
export function balanceAt(statements: Statement[], accountId: string, date: string): Balance {
  const next = addDays(date, 1);
  const found: { id: string; amount: number; verified: boolean }[] = [];
  for (const s of statements) {
    if (s.account_id !== accountId) continue;
    if (day(s.period_to) === date && s.closing_balance !== null)
      found.push({ id: s.id, amount: s.closing_balance, verified: s.verified === 1 });
    if (day(s.period_from) === next && s.opening_balance !== null)
      found.push({ id: s.id, amount: s.opening_balance, verified: s.verified === 1 });
  }
  const statementIds = [...new Set(found.map((f) => f.id))].sort();
  if (!found.length) return { date, amountMinor: null, state: 'missing', statementIds };
  if (new Set(found.map((f) => f.amount)).size > 1)
    return { date, amountMinor: null, state: 'conflict', statementIds };
  return {
    date,
    amountMinor: found[0]!.amount,
    state: found.some((f) => f.verified) ? 'verified' : 'unverified',
    statementIds,
  };
}

function continuity(opening: Balance, closing: Balance, movements: bigint): Continuity {
  const movementsMinor = safe(movements);
  if (opening.amountMinor === null || closing.amountMinor === null)
    return { state: 'unknown', movementsMinor, differenceMinor: null };
  const difference = safe(BigInt(closing.amountMinor) - BigInt(opening.amountMinor) - movements);
  return {
    state: difference === 0 ? 'ok' : 'mismatch',
    movementsMinor,
    differenceMinor: difference,
  };
}

export function monthsOf(year: number, asOf: string): string[] {
  const last = Number(asOf.slice(5, 7));
  return Array.from({ length: last }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
}

const BALANCE_TEXT: Record<BalanceState, string> = {
  verified: 'ověřený',
  unverified: 'neověřený',
  missing: 'nedoložený',
  conflict: 'rozporný',
};

export function computeReport(input: ReportInput): GuardianshipReport {
  const { year, asOf } = input;
  const from = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  if (asOf < from || asOf > yearEnd)
    throw new RangeError('Datum stavu musí ležet v roce podkladu.');
  const inPeriod = (date: string) => date >= from && date <= asOf;
  const gaps: Gap[] = [];
  const gap = (code: string, message: string, refs: string[] = [], blocking = true) =>
    gaps.push({ code, blocking, message, refs });
  const months = monthsOf(year, asOf);
  if (asOf < yearEnd)
    gap(
      'period_open',
      `Rok není uzavřený: podklad je jen k ${formatDate(asOf)}, další měsíce chybí.`,
    );

  const accounts: AccountReport[] = [];
  const checked = new Set<string>();
  for (const account of input.accounts) {
    if (!account.tracked) continue;
    const own = input.bankTx.filter((t) => t.account_id === account.id && inPeriod(t.date));
    const used = [
      ...own.map((t) => t.date),
      ...input.ledger
        .filter((r) => r.account_id === account.id && inPeriod(r.date))
        .map((r) => r.date),
    ].sort();
    const outside =
      (account.opened_at && account.opened_at.slice(0, 10) > asOf) ||
      (account.closed_at && account.closed_at.slice(0, 10) < from);
    if (outside && !used.length) continue;
    checked.add(account.id);
    const foreign = own.filter((t) => t.currency !== account.currency);
    if (foreign.length)
      gap(
        'account_currency',
        `Účet ${account.name}: ${foreign.length} pohybů v jiné měně než účet; návaznost zůstatků nelze ověřit.`,
        foreign.map((t) => t.id),
      );
    const sum = (start: string, end: string) =>
      own
        .filter((t) => t.currency === account.currency && t.date >= start && t.date <= end)
        .reduce((s, t) => s + BigInt(t.amount), 0n);
    const openedOn = account.opened_at?.slice(0, 10);
    const closedOn = account.closed_at?.slice(0, 10);
    const range = {
      from: openedOn && openedOn > from ? openedOn : from,
      to: closedOn && closedOn < asOf ? closedOn : asOf,
    };
    // Pohyb mimo evidované otevření či zrušení účtu musí být také doložený výpisem.
    if (range.from > range.to) Object.assign(range, { from: used[0]!, to: used.at(-1)! });
    if (used.length && used[0]! < range.from) range.from = used[0]!;
    if (used.length && used.at(-1)! > range.to) range.to = used.at(-1)!;
    const ownStatements = input.statements.filter(
      (st) => st.account_id === account.id && st.period_from && st.period_to,
    );
    const interval = (st: Statement) => ({
      from: st.period_from!.slice(0, 10),
      to: st.period_to!.slice(0, 10),
    });
    const imported = ownStatements.filter((st) => st.imported);
    const pending = ownStatements.filter((st) => !st.imported);
    const span = (h: { from: string; to: string }) =>
      h.from === h.to ? formatDate(h.from) : `${formatDate(h.from)} až ${formatDate(h.to)}`;
    const missing: { from: string; to: string }[] = [];
    const waiting: { from: string; to: string }[] = [];
    for (const hole of uncovered(range, imported.map(interval))) {
      const bare = uncovered(hole, pending.map(interval));
      missing.push(...bare);
      let cursor = hole.from;
      for (const b of [...bare, { from: addDays(hole.to, 1), to: addDays(hole.to, 1) }]) {
        if (b.from > cursor) waiting.push({ from: cursor, to: addDays(b.from, -1) });
        cursor = addDays(b.to, 1);
      }
    }
    if (waiting.length)
      gap(
        'statement_pending',
        `Účet ${account.name}: výpis čeká na kontrolu za ${waiting.map(span).join(', ')}; jeho pohyby nejsou naimportované, období není doložené.`,
        pending
          .filter((st) =>
            waiting.some((w) => interval(st).from <= w.to && interval(st).to >= w.from),
          )
          .map((st) => st.id),
      );
    if (missing.length)
      gap(
        'statement_coverage',
        `Účet ${account.name}: výpisy nepokrývají ${missing.map(span).join(', ')}; pohyby ani zůstatky za toto období nejsou doložené.`,
      );
    // Zůstatky a návaznost jen v aktivním období účtu v roce (stejné jako pokrytí).
    const opening = balanceAt(input.statements, account.id, addDays(range.from, -1));
    const closing = balanceAt(input.statements, account.id, range.to);
    const yearCheck = continuity(opening, closing, sum(range.from, range.to));
    const accountMonths = months.map((month) => {
      const start = `${month}-01`;
      const end = lastDay(month) < asOf ? lastDay(month) : asOf;
      const o = balanceAt(input.statements, account.id, addDays(start, -1));
      const c = balanceAt(input.statements, account.id, end);
      return { month, opening: o, closing: c, continuity: continuity(o, c, sum(start, end)) };
    });
    for (const [label, b] of [
      ['počáteční', opening],
      ['konečný', closing],
    ] as const)
      if (b.state !== 'verified')
        gap(
          `balance_${b.state}`,
          `Účet ${account.name}: ${label} zůstatek k ${formatDate(b.date)} je ${BALANCE_TEXT[b.state]}.`,
          b.statementIds,
        );
    if (yearCheck.state === 'mismatch')
      gap(
        'continuity_mismatch',
        `Účet ${account.name}: počáteční zůstatek a pohyby nedávají konečný zůstatek (rozdíl ${yearCheck.differenceMinor} v nejmenších jednotkách ${account.currency}); pohyby nebo výpis chybí.`,
      );
    const boundaries = new Set<string>();
    for (const st of ownStatements) {
      boundaries.add(st.period_to!.slice(0, 10));
      boundaries.add(addDays(st.period_from!.slice(0, 10), -1));
    }
    for (const d of [...boundaries].sort()) {
      if (d < range.from || d >= range.to) continue;
      const b = balanceAt(input.statements, account.id, d);
      if (b.state === 'conflict')
        gap(
          'balance_conflict',
          `Účet ${account.name}: zůstatek k ${formatDate(d)} se mezi výpisy liší; navazující výpisy si odporují.`,
          b.statementIds,
        );
    }
    for (const st of imported) {
      const span = interval(st);
      if (span.from < from || span.to > asOf) continue;
      if (st.opening_balance === null || st.closing_balance === null) continue;
      const difference =
        BigInt(st.closing_balance) - BigInt(st.opening_balance) - sum(span.from, span.to);
      if (difference !== 0n)
        gap(
          'statement_mismatch',
          `Účet ${account.name}: výpis za ${span.from} až ${span.to} nenavazuje na pohyby (rozdíl ${difference} v nejmenších jednotkách ${account.currency}).`,
          [st.id],
        );
    }
    accounts.push({
      id: account.id,
      name: account.name,
      currency: account.currency,
      opening,
      closing,
      continuity: yearCheck,
      months: accountMonths,
    });
  }
  const excluded = input.ledger.filter(
    (r) =>
      inPeriod(r.date) &&
      r.account_id !== null &&
      !checked.has(r.account_id) &&
      !input.settlements.some((st) => st.transaction_id === r.id),
  );
  if (excluded.length)
    gap(
      'unchecked_excluded',
      `${excluded.length} pohybů z nesledovaných účtů (bez kontroly výpisy) není v příjmech, výdajích ani převodech.`,
      excluded.map((r) => r.id),
      false,
    );
  const trackedAccounts = new Set(input.accounts.filter((a) => a.tracked).map((a) => a.id));
  const costsInPeriod = new Set(
    input.costs.filter((c) => inPeriod(c.incurred_on)).map((c) => c.id),
  );
  // Dorovnání z jiného roku, které snižuje náklad tohoto období, musí být aspoň ze sledovaného účtu.
  const settlementsUnchecked = input.settlements.filter((st) =>
    inPeriod(st.paid_on)
      ? !checked.has(st.account_id)
      : st.paid_on < from &&
        !trackedAccounts.has(st.account_id) &&
        input.allocations.some((a) => a.settlement_id === st.id && costsInPeriod.has(a.cost_id)),
  );
  if (settlementsUnchecked.length)
    gap(
      'settlement_unchecked',
      `${settlementsUnchecked.length} dorovnání z účtu, který se nekontroluje výpisy; proplacení není doložené.`,
      settlementsUnchecked.map((st) => st.transaction_id),
    );
  const manualCash = input.ledger.filter((r) => inPeriod(r.date) && r.account_id === null);
  if (manualCash.length)
    gap(
      'cash_manual',
      `${manualCash.length} hotovostních položek bez vazby na výběr je doloženo jen ručním zápisem; výpisem je ověřit nelze.`,
      manualCash.map((r) => r.id),
      false,
    );
  if (!accounts.length)
    gap(
      'no_accounts',
      'Za období není žádný sledovaný účet s doloženými zůstatky; podklad nemá z čeho vycházet.',
    );

  const lineById = new Map(input.lines.map((l) => [l.id, l]));
  const lineOfCategory = new Map(input.mappings.map((m) => [m.category_id, m.line_id]));
  const settled = new Set(input.settlements.map((s) => s.transaction_id));
  type Bucket = {
    lineId: string | null;
    kind: LineKind;
    bank: Totals;
    guardian: Totals;
    transactions: string[];
    costs: string[];
  };
  const buckets = new Map<string, Bucket>();
  const bucket = (kind: LineKind, lineId: string | null) => {
    const key = `${kind}:${lineId ?? ''}`;
    let b = buckets.get(key);
    if (!b) {
      b = { lineId, kind, bank: new Totals(), guardian: new Totals(), transactions: [], costs: [] };
      buckets.set(key, b);
    }
    return b;
  };
  const monthly = new Map(months.map((m) => [m, { income: new Totals(), expense: new Totals() }]));
  const other = new Map(OTHER_TYPES.map((t) => [t, { totals: new Totals(), ids: [] as string[] }]));
  const transfers = { count: 0, totals: new Totals(), ids: [] as string[] };
  const untyped: string[] = [];
  const unmapped: string[] = [];
  let fxMissing = 0;

  for (const row of input.ledger) {
    if (!inPeriod(row.date)) continue;
    if (row.account_id !== null && !checked.has(row.account_id)) continue;
    // Kurz i u dorovnání, i když do příjmů a výdajů nevstupuje.
    if (row.currency !== 'CZK' && row.amount_czk === null) fxMissing++;
    if (settled.has(row.id)) continue;
    if (row.type === null) {
      untyped.push(row.id);
      continue;
    }
    if (row.type === 'internal_transfer') {
      transfers.count++;
      transfers.totals.add(row.currency, row.amount, row.amount_czk);
      transfers.ids.push(row.id);
      continue;
    }
    if (row.type !== 'income' && row.type !== 'expense') {
      const o = other.get(row.type as OtherType);
      if (o) {
        o.totals.add(row.currency, row.amount, row.amount_czk);
        o.ids.push(row.id);
      } else untyped.push(row.id);
      continue;
    }
    const kind = row.type;
    const mapped = row.category_id ? lineOfCategory.get(row.category_id) : undefined;
    const line = mapped ? lineById.get(mapped) : undefined;
    const lineId = line && line.kind === kind ? line.id : null;
    if (!lineId) unmapped.push(row.id);
    const sign = kind === 'expense' ? -1 : 1;
    const czk = row.amount_czk === null ? null : row.amount_czk * sign;
    const b = bucket(kind, lineId);
    b.bank.add(row.currency, row.amount * sign, czk);
    b.transactions.push(row.id);
    monthly.get(row.date.slice(0, 7))?.[kind].add(row.currency, row.amount * sign, czk);
  }

  const settlementById = new Map(input.settlements.map((s) => [s.id, s]));
  const costById = new Map(input.costs.map((c) => [c.id, c]));
  const signed = (a: Allocation) =>
    (settlementById.get(a.settlement_id)?.amount ?? 0) < 0 ? a.amount : -a.amount;
  const costs: CostView[] = [];
  const costTotals = {
    incurred: new Totals(),
    reimbursed: new Totals(),
    open: new Totals(),
    reimbursedLater: new Totals(),
  };
  for (const cost of input.costs) {
    if (!inPeriod(cost.incurred_on)) continue;
    const allocations = input.allocations
      .filter((a) => a.cost_id === cost.id)
      .map((a) => ({
        allocationId: a.id,
        settlementId: a.settlement_id,
        paidOn: settlementById.get(a.settlement_id)?.paid_on ?? '',
        signedMinor: signed(a),
      }))
      .sort(
        (a, b) => a.paidOn.localeCompare(b.paidOn) || a.allocationId.localeCompare(b.allocationId),
      );
    const by = allocations.filter((a) => a.paidOn <= asOf).reduce((s, a) => s + a.signedMinor, 0);
    const later = allocations.filter((a) => a.paidOn > asOf).reduce((s, a) => s + a.signedMinor, 0);
    const open = cost.amount - by;
    costs.push({
      ...cost,
      allocations,
      reimbursedMinor: by,
      reimbursedLaterMinor: later,
      openMinor: open,
      status: open === 0 ? 'reimbursed' : by === 0 ? 'open' : 'partial',
    });
    const czk = cost.currency === 'CZK' ? cost.amount : null;
    costTotals.incurred.add(cost.currency, cost.amount, czk);
    costTotals.reimbursed.add(cost.currency, by, cost.currency === 'CZK' ? by : null);
    costTotals.open.add(cost.currency, open, cost.currency === 'CZK' ? open : null);
    if (later) costTotals.reimbursedLater.add(cost.currency, later, null);
    const line = cost.line_id ? lineById.get(cost.line_id) : undefined;
    const lineId = line?.kind === 'expense' ? line.id : null;
    if (!lineId) unmapped.push(cost.id);
    const b = bucket('expense', lineId);
    b.guardian.add(cost.currency, cost.amount, czk);
    b.costs.push(cost.id);
    monthly.get(cost.incurred_on.slice(0, 7))?.expense.add(cost.currency, cost.amount, czk);
  }
  costs.sort((a, b) => a.incurred_on.localeCompare(b.incurred_on) || a.id.localeCompare(b.id));

  const settlements: SettlementView[] = [];
  const otherPeriodReimbursements: GuardianshipReport['otherPeriodReimbursements'] = [];
  for (const s of input.settlements) {
    if (!inPeriod(s.paid_on)) continue;
    const allocations = input.allocations
      .filter((a) => a.settlement_id === s.id)
      .map((a) => {
        const cost = costById.get(a.cost_id);
        const incurredOn = cost?.incurred_on ?? '';
        return {
          allocationId: a.id,
          costId: a.cost_id,
          incurredOn,
          purpose: cost?.purpose ?? '',
          amountMinor: a.amount,
          otherPeriod: !inPeriod(incurredOn),
        };
      });
    for (const a of allocations)
      if (a.otherPeriod)
        otherPeriodReimbursements.push({
          costId: a.costId,
          incurredOn: a.incurredOn,
          purpose: a.purpose,
          paidOn: s.paid_on,
          currency: s.currency,
          signedMinor: s.amount < 0 ? a.amountMinor : -a.amountMinor,
        });
    const allocated = allocations.reduce((sum, a) => sum + a.amountMinor, 0);
    const unallocated = Math.abs(s.amount) - allocated;
    if (unallocated > 0)
      gap(
        'settlement_unallocated',
        `Dorovnání ${s.paid_on} (${s.currency}) nemá přiřazený náklad k části ${unallocated} v nejmenších jednotkách.`,
        [s.transaction_id],
      );
    settlements.push({
      ...s,
      direction: s.amount < 0 ? 'out' : 'in',
      allocatedMinor: allocated,
      unallocatedMinor: unallocated,
      allocations,
    });
  }
  settlements.sort((a, b) => a.paid_on.localeCompare(b.paid_on) || a.id.localeCompare(b.id));
  otherPeriodReimbursements.sort(
    (a, b) => a.paidOn.localeCompare(b.paidOn) || a.costId.localeCompare(b.costId),
  );

  if (untyped.length)
    gap(
      'untyped',
      `${untyped.length} pohybů bez typu; nejsou v příjmech ani výdajích, součty jsou jen známým mezisoučtem.`,
      untyped,
    );
  if (unmapped.length)
    gap(
      'unmapped',
      `${unmapped.length} položek bez potvrzeného řádku výstupu (kategorie není namapovaná); jsou v řádku „Nezařazeno“.`,
      unmapped,
    );
  if (fxMissing)
    gap(
      'fx_missing',
      `${fxMissing} pohybů v cizí měně nemá kurz ČNB; přepočet na Kč je u nich neznámý, proto je podklad neúplný. Součty v původní měně platí.`,
    );
  if (input.costs.some((c) => inPeriod(c.incurred_on) && c.currency !== 'CZK'))
    gap(
      'fx_costs',
      'Náklady opatrovníka v cizí měně se na Kč nepřepočítávají; součet v Kč je neznámý, proto je podklad neúplný. Uvedeny jsou v původní měně.',
    );
  const external = input.external.filter((e) => inPeriod(e.date));
  if (external.length)
    gap(
      'external_payments',
      `${external.length} plateb předplatného z účtu či karty jiné rodiny je uvedeno zvlášť a nezapočítává se samo jako náklad ani proplacení.`,
      [],
      false,
    );

  const name = (kind: LineKind, lineId: string | null) =>
    lineId
      ? lineById.get(lineId)!.name
      : kind === 'income'
        ? 'Nezařazené příjmy'
        : 'Nezařazené výdaje';
  const ordered = (kind: LineKind): LineTotal[] =>
    [...buckets.values()]
      .filter((b) => b.kind === kind)
      .sort((a, b) => {
        if (a.lineId === null) return 1;
        if (b.lineId === null) return -1;
        const la = lineById.get(a.lineId)!,
          lb = lineById.get(b.lineId)!;
        return (
          la.sort - lb.sort || la.name.localeCompare(lb.name, 'cs') || la.id.localeCompare(lb.id)
        );
      })
      .map((b) => ({
        lineId: b.lineId,
        name: name(kind, b.lineId),
        kind,
        bank: b.bank.list(),
        guardian: b.guardian.list(),
        total: new Totals().merge(b.bank).merge(b.guardian).list(),
        transactions: b.transactions,
        costs: b.costs,
      }));
  const sumKind = (kind: LineKind) => {
    const t = new Totals();
    for (const b of buckets.values()) if (b.kind === kind) t.merge(b.bank).merge(b.guardian);
    return t.list();
  };

  return {
    year,
    period: { from, to: yearEnd },
    asOf,
    complete: !gaps.some((g) => g.blocking),
    gaps,
    accounts,
    months: months.map((month) => ({
      month,
      closed: lastDay(month) <= asOf,
      income: monthly.get(month)!.income.list(),
      expense: monthly.get(month)!.expense.list(),
    })),
    income: ordered('income'),
    expense: ordered('expense'),
    totals: { income: sumKind('income'), expense: sumKind('expense') },
    other: OTHER_TYPES.map((type) => ({
      type,
      amounts: other.get(type)!.totals.list(),
      transactions: other.get(type)!.ids,
    })).filter((o) => o.transactions.length),
    transfers: {
      count: transfers.count,
      amounts: transfers.totals.list(),
      transactions: transfers.ids,
    },
    untyped,
    costs,
    costTotals: {
      incurred: costTotals.incurred.list(),
      reimbursed: costTotals.reimbursed.list(),
      open: costTotals.open.list(),
      reimbursedLater: costTotals.reimbursedLater.list(),
    },
    settlements,
    otherPeriodReimbursements,
    external,
  };
}
