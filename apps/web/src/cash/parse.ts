/** Pomocné funkce formuláře hotovostního pohybu (RFIN-65): měny, data a tvar nového záznamu. */

export type CashKind = 'expense' | 'income' | 'handover';

/** Nový hotovostní pohyb z formuláře v Pohybech. Předání hotovosti (kapesné) se nově nezakládá. */
export type NewCash = {
  kind: 'expense' | 'income';
  /** Kladná částka v setinách měny. */
  amount: number;
  currency: string;
  personId: string | null;
  purpose: string;
  date: string;
};

/** Nejvyšší částka jedné položky (10 milionů jednotek měny). */
export const MAX_UNITS = 10_000_000;
export const MAX_PURPOSE = 200;
export const CURRENCIES = ['CZK', 'EUR', 'USD', 'GBP'] as const;

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const CURRENCY_WORDS: Record<string, string> = {
  kc: 'CZK',
  czk: 'CZK',
  eur: 'EUR',
  '€': 'EUR',
  usd: 'USD',
  $: 'USD',
  gbp: 'GBP',
  '£': 'GBP',
};

/** Měna z označení (Kč, EUR, €, $, £…), nebo null. */
export function currencyOf(marker: string): string | null {
  return CURRENCY_WORDS[fold(marker)] ?? null;
}

export function validDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/** Částka se znaménkem, jak se ukládá do cash_entries (výdaj záporně, příjem kladně). */
export function signedAmount(p: Pick<NewCash, 'kind' | 'amount'>): number {
  return p.kind === 'income' ? p.amount : -p.amount;
}
