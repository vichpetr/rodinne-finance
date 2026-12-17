export type BankId =
  | 'airbank'
  | 'amundi'
  | 'conseq'
  | 'creditas'
  | 'csas'
  | 'csob'
  | 'fio'
  | 'jt'
  | 'kb'
  | 'mintos'
  | 'moneta'
  | 'partners'
  | 'patria'
  | 'rb'
  | 'rentea'
  | 'revolut';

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
  /** Pokyny z přehledu obchodů majetkového účtu; peníze za ně jdou přes bankovní účet. */
  trades?: ParsedTrade[];
  /** Shrnutí dokumentu bez pohybů a hodnot, ukáže se u importu. */
  summary?: string;
}

export interface ParsedTrade {
  date: string;
  kind: string;
  name: string | null;
  isin: string | null;
  units: string | null;
  /** Objem obchodu nebo cena služby v měně `currency`, v haléřích (centech). */
  amount: number;
  currency: string;
  reference: string | null;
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
