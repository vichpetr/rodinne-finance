import { dueDate, rateAt, toCzk, type FxRate, type LoanInput } from '../networth/compute';
import { addMonths, lastDay } from '../reports';

/**
 * Splátky úvěrů v rozpočtu aktuálního a příštího měsíce (RFIN-64) bez přístupu k datům. Jen úvěry (závazky),
 * pohledávky se nezahrnují. Částky jsou celé nejmenší jednotky měny úvěru v BigInt, měny se nesčítají; Kč jen
 * kurzem ČNB `rateAt` k dnešku. Neznámá splátka je null a počítá se zvlášť, nikdy jako nula. Kontrakt
 * v docs/budget.md.
 */
export type BudgetLoan = Pick<
  LoanInput,
  | 'id'
  | 'name'
  | 'counterparty'
  | 'direction'
  | 'currency'
  | 'opened_on'
  | 'maturity_on'
  | 'closed_on'
  | 'installment_amount'
  | 'installment_day'
>;
export type BudgetLoanPayment = {
  id: string;
  loan_id: string;
  kind: 'regular' | 'extra';
  paid_on: string;
  amount: number;
};

/** documented = evidovaná pravidelná splátka úvěru; last_payment = odhad z poslední pravidelné platby. */
export type ExpectedBasis = 'documented' | 'last_payment' | 'unknown';
export type LoanStatus = 'paid' | 'waiting' | 'overdue';

export type LoanMonthLine = {
  loan: BudgetLoan;
  /** null = neznámá splátka (nikdy nula). */
  expected: bigint | null;
  basis: ExpectedBasis;
  /** Datum poslední pravidelné platby, ze které je odhad. */
  basisDate: string | null;
  /** Den splatnosti v měsíci (zkrácený na konec měsíce); jen u evidované splátky. */
  due: string | null;
  status: LoanStatus;
  /** Součet pravidelných splátek s datem v měsíci (null = žádná). */
  paid: bigint | null;
  paidCount: number;
  /** Mimořádné úhrady v měsíci: jen informace, nejsou pravidelnou splátkou. */
  extraCount: number;
  extra: bigint;
};

export type LoanCurrencyTotal = {
  currency: string;
  /** Součet známých očekávaných splátek. */
  expected: bigint;
  /** Z toho zatím nezaplacené (stav čeká nebo po splatnosti). */
  remaining: bigint;
  paid: bigint;
  extra: bigint;
  unknown: number;
  unknownRemaining: number;
  estimated: number;
};

export type CzkTotal = {
  known: bigint;
  /** Měny bez kurzu ČNB k datu; Kč je pak známý mezisoučet. */
  missingRates: string[];
  rates: { currency: string; rateDate: string; czkPerUnit: number }[];
};

export type LoanMonth = {
  month: string;
  current: boolean;
  lines: LoanMonthLine[];
  currencies: LoanCurrencyTotal[];
  czkExpected: CzkTotal;
  czkRemaining: CzkTotal;
  unknown: number;
};

/** Úvěr je v měsíci otevřený: neuzavřený do konce měsíce, nesplatný před jeho začátkem, založený nejpozději v něm. */
export function openInMonth(loan: BudgetLoan, month: string): boolean {
  const start = `${month}-01`,
    end = lastDay(month);
  return (
    loan.direction === 'liability' &&
    (loan.closed_on === null || loan.closed_on > end) &&
    (loan.maturity_on === null || loan.maturity_on >= start) &&
    (loan.opened_on === null || loan.opened_on <= end)
  );
}

/** Poslední pravidelná platba do dneška (podle data, při shodě podle ID). */
function lastRegular(payments: BudgetLoanPayment[], today: string): BudgetLoanPayment | null {
  let best: BudgetLoanPayment | null = null;
  for (const p of payments)
    if (
      p.kind === 'regular' &&
      p.paid_on <= today &&
      (best === null || p.paid_on > best.paid_on || (p.paid_on === best.paid_on && p.id > best.id))
    )
      best = p;
  return best;
}

export function czkTotal(map: Map<string, bigint>, rates: FxRate[], date: string): CzkTotal {
  const out: CzkTotal = { known: 0n, missingRates: [], rates: [] };
  for (const [currency, amount] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (currency === 'CZK') {
      out.known += amount;
      continue;
    }
    const rate = rateAt(rates, currency, date);
    if (!rate) {
      out.missingRates.push(currency);
      continue;
    }
    out.rates.push({ currency, ...rate });
    out.known += toCzk(amount, currency, rate.czkPerUnit);
  }
  return out;
}

export function loanMonth(
  loans: BudgetLoan[],
  payments: BudgetLoanPayment[],
  rates: FxRate[],
  month: string,
  today: string,
): LoanMonth {
  const current = month === today.slice(0, 7);
  const lines: LoanMonthLine[] = [];
  for (const loan of loans) {
    if (!openInMonth(loan, month)) continue;
    const own = payments.filter((p) => p.loan_id === loan.id);
    const inMonth = own.filter((p) => p.paid_on.slice(0, 7) === month);
    const regular = inMonth.filter((p) => p.kind === 'regular');
    const extras = inMonth.filter((p) => p.kind === 'extra');
    let expected: bigint | null = null,
      basis: ExpectedBasis = 'unknown',
      basisDate: string | null = null,
      due: string | null = null;
    if (loan.installment_amount !== null && loan.installment_day !== null) {
      expected = BigInt(loan.installment_amount);
      basis = 'documented';
      due = dueDate(month, loan.installment_day);
    } else {
      const last = lastRegular(own, today);
      if (last) {
        expected = BigInt(last.amount);
        basis = 'last_payment';
        basisDate = last.paid_on;
      }
    }
    const paid = regular.length ? regular.reduce((s, p) => s + BigInt(p.amount), 0n) : null;
    lines.push({
      loan,
      expected,
      basis,
      basisDate,
      due,
      status:
        paid !== null ? 'paid' : current && due !== null && due < today ? 'overdue' : 'waiting',
      paid,
      paidCount: regular.length,
      extraCount: extras.length,
      extra: extras.reduce((s, p) => s + BigInt(p.amount), 0n),
    });
  }
  const byCurrency = new Map<string, LoanCurrencyTotal>();
  for (const l of lines) {
    const t = byCurrency.get(l.loan.currency) ?? {
      currency: l.loan.currency,
      expected: 0n,
      remaining: 0n,
      paid: 0n,
      extra: 0n,
      unknown: 0,
      unknownRemaining: 0,
      estimated: 0,
    };
    if (l.expected === null) {
      t.unknown++;
      if (l.status !== 'paid') t.unknownRemaining++;
    } else {
      t.expected += l.expected;
      if (l.status !== 'paid') t.remaining += l.expected;
    }
    if (l.basis === 'last_payment') t.estimated++;
    t.paid += l.paid ?? 0n;
    t.extra += l.extra;
    byCurrency.set(l.loan.currency, t);
  }
  const currencies = [...byCurrency.values()].sort((a, b) =>
    a.currency === 'CZK' ? -1 : b.currency === 'CZK' ? 1 : a.currency.localeCompare(b.currency),
  );
  const pick = (k: 'expected' | 'remaining') =>
    czkTotal(new Map(currencies.map((t) => [t.currency, t[k]])), rates, today);
  return {
    month,
    current,
    lines,
    currencies,
    czkExpected: pick('expected'),
    czkRemaining: pick('remaining'),
    unknown: lines.filter((l) => l.expected === null).length,
  };
}

/** Aktuální a příští kalendářní měsíc (podle `today` v Europe/Prague). Kurz ČNB k dnešku pro oba měsíce. */
export function loanBudget(
  loans: BudgetLoan[],
  payments: BudgetLoanPayment[],
  rates: FxRate[],
  today: string,
): [LoanMonth, LoanMonth] {
  const month = today.slice(0, 7);
  return [
    loanMonth(loans, payments, rates, month, today),
    loanMonth(loans, payments, rates, addMonths(month, 1), today),
  ];
}
