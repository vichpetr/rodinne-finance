export type BankId =
  | 'airbank'
  | 'amundi'
  | 'conseq'
  | 'creditas'
  | 'csas'
  | 'csob'
  | 'fio'
  | 'kb'
  | 'mintos'
  | 'moneta'
  | 'partners'
  | 'rb';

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
  /** Hodnota investičního účtu (výpisy investičních společností), jedna za každou měnu fondů. */
  valuations?: ParsedValuation[];
}

export interface ParsedHolding {
  name: string;
  isin: string | null;
  /** Počet kusů a cena jako text z výpisu (desetinná čísla, bez zaokrouhlení). */
  units: string | null;
  price: string | null;
  priceDate: string | null;
  /** Hodnota v měně snímku, v haléřích (centech). */
  value: number;
}

export interface ParsedValuation {
  asOf: string;
  currency: string;
  /** Celková hodnota v měně `currency`, v haléřích (centech). */
  value: number;
  cash: number | null;
  /** Náklady za období výpisu, v haléřích. */
  costs: number | null;
  holdings: ParsedHolding[];
}
