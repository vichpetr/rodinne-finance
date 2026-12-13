export type BankId =
  'airbank' | 'conseq' | 'creditas' | 'csas' | 'fio' | 'kb' | 'moneta' | 'partners' | 'rb';

export interface ParsedTransaction {
  bookedAt: string;
  valueAt: string | null;
  amount: number;
  currency: string;
  counterpartyAccount: string | null;
  counterpartyName: string | null;
  message: string | null;
  vs: string | null;
  ks: string | null;
  ss: string | null;
  kind: string | null;
  bankCategory: string | null;
  bankTxId: string | null;
}

export interface ParsedStatement {
  bank: BankId;
  /** false for overviews printed from internet banking that are not official statements */
  official: boolean;
  accountNumber: string;
  currency: string;
  statementNo: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  transactions: ParsedTransaction[];
  /** Hodnota investičního účtu (výpisy investičních společností). */
  valuation?: ParsedValuation;
}

export interface ParsedHolding {
  name: string;
  isin: string | null;
  /** Počet kusů a cena jako text z výpisu (desetinná čísla, bez zaokrouhlení). */
  units: string | null;
  price: string | null;
  priceDate: string | null;
  /** Hodnota v měně účtu, v haléřích. */
  value: number;
}

export interface ParsedValuation {
  asOf: string;
  /** Celková hodnota v měně účtu, v haléřích. */
  value: number;
  cash: number | null;
  /** Náklady za období výpisu, v haléřích. */
  costs: number | null;
  holdings: ParsedHolding[];
}
