import type { Conditions } from './rules';

/** Použitelnost kategorie podle znaménka částky; nezávislá na `categories.kind` i `transactions.type`. */
export const CATEGORY_DIRECTIONS = ['income', 'expense', 'both'] as const;
export type CategoryDirection = (typeof CATEGORY_DIRECTIONS)[number];

export const DIRECTION_LABELS: Record<CategoryDirection, string> = {
  income: 'Příjem',
  expense: 'Výdaj',
  both: 'Příjem i výdaj',
};

export const DIRECTION_MISMATCH =
  'Kategorie nesedí ke směru pohybu: příjem (kladná částka) potřebuje kategorii pro příjem, výdaj (záporná částka) kategorii pro výdaj, nulová částka jen kategorii pro obojí. Zvolte jinou kategorii nebo změňte použitelnost kategorie.';
export const RULE_DIRECTION_MISMATCH =
  'Kategorie pravidla nesedí ke směru, který podmínky pravidla připouštějí (směr nebo rozsah částky). Upravte podmínky nebo zvolte jinou kategorii.';
export const MISMATCH_LABEL = 'nesedí ke směru';

/** Návrh směru podle účetního druhu; převody a investice zůstávají pro obojí. */
export function directionForKind(kind: unknown): CategoryDirection {
  return kind === 'income' ? 'income' : kind === 'expense' ? 'expense' : 'both';
}

export const isCategoryDirection = (value: unknown): value is CategoryDirection =>
  typeof value === 'string' && (CATEGORY_DIRECTIONS as readonly string[]).includes(value);

/** Kladná částka = příjem nebo obojí, záporná = výdaj nebo obojí, nula jen obojí. */
export function categoryFitsAmount(direction: unknown, amount: number): boolean {
  const d = direction ?? 'both';
  if (d === 'both') return true;
  if (d === 'income') return amount > 0;
  if (d === 'expense') return amount < 0;
  return false;
}

/** SQL výraz téže kompatibility; `category` je alias tabulky categories, `amount` výraz částky. */
export const fitsSql = (category: string, amount: string) =>
  `(${category}.direction = 'both' OR (${category}.direction = 'income' AND ${amount} > 0) OR (${category}.direction = 'expense' AND ${amount} < 0))`;

/** Pravidlo je s kategorií kompatibilní, když jeho podmínky připouštějí aspoň jednu vhodnou částku. */
export function ruleCategoryFits(conditions: Conditions, direction: unknown): boolean {
  const { direction: sign, amountMin: min, amountMax: max } = conditions;
  const positive = sign !== 'out' && (max === undefined || max > 0);
  const negative = sign !== 'in' && (min === undefined || min < 0);
  const zero =
    sign === undefined && (min === undefined || min <= 0) && (max === undefined || max >= 0);
  return (
    (positive && categoryFitsAmount(direction, 1)) ||
    (negative && categoryFitsAmount(direction, -1)) ||
    (zero && categoryFitsAmount(direction, 0))
  );
}
