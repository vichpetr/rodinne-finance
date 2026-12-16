import { formatDate } from '../layout';
import { money } from '../recurrence/routes';
import { safeMinor } from '../reports';
import type {
  AccountCoverage,
  EnvelopeKind,
  GoalPlan,
  ReserveBasis,
  Verification,
} from './compute';

export const KIND_LABELS: Record<EnvelopeKind, string> = {
  reserve: 'Rezerva',
  goal: 'Velká akce',
};

export const VERIFICATION_LABELS: Record<Verification, string> = {
  verified: 'ověřený výpisem',
  unverified: 'neověřený (výpis bez úplných zůstatků nebo pohyby nesedí)',
  missing: 'chybí',
};

export const amount = (value: bigint | number, currency: string) =>
  money(safeMinor(Number(value)), currency);

/** Měsíc „2027-03-01“ česky jako datum termínu. */
const term = (date: string) => formatDate(date);

/** Jednořádkový popis plánu obálky pro stránku, souhrn i MCP. */
export function planText(plan: GoalPlan, currency: string): string {
  switch (plan.state) {
    case 'no_target':
      return 'Cílová částka není potvrzená; zbývající částku ani příspěvek nejde spočítat.';
    case 'reached':
      return plan.surplus > 0n
        ? `Cíl je naplněný (vyčleněno o ${amount(plan.surplus, currency)} víc). Příspěvek není potřeba.`
        : 'Cíl je naplněný. Příspěvek není potřeba.';
    case 'no_date':
      return `Zbývá ${amount(plan.remaining, currency)}. Bez cílového data se měsíční příspěvek nepočítá.`;
    case 'due':
      return plan.overdue
        ? `Cílové datum už minulo a zbývá ${amount(plan.remaining, currency)}. Žádný měsíční termín nezbývá; doplňte jednorázově nebo upravte cíl.`
        : `Do cílového data nezbývá žádný měsíční termín (1. den měsíce). Zbývá ${amount(plan.remaining, currency)} vyčlenit jednorázově.`;
    case 'saving':
      return `Zbývá ${amount(plan.remaining, currency)}. Potřebný příspěvek ${amount(plan.contribution, currency)} měsíčně v ${plan.terms} ${plan.terms === 1 ? 'termínu' : 'termínech'} (1. den měsíce, ${term(plan.firstTerm)} – ${term(plan.lastTerm)}), zaokrouhleno nahoru na haléře.`;
  }
}

export function coverageText(c: AccountCoverage, currency: string): string {
  const ev = c.evidence;
  if (ev.balance === null) return 'Zůstatek z výpisu chybí – krytí nejde ověřit.';
  const parts = [
    `Zůstatek ${amount(ev.balance, currency)} k ${formatDate(ev.asOf)} (${VERIFICATION_LABELS[ev.verification]})`,
  ];
  if (c.state === 'short')
    parts.push(`přidělení přesahuje zůstatek o ${amount(c.shortfall, currency)}`);
  if (c.stale) parts.push('zůstatek je starý');
  if (ev.later) parts.push(`po datu zůstatku je ${ev.later} dalších pohybů, které nezahrnuje`);
  return `${parts.join('; ')}.`;
}

export function basisText(b: ReserveBasis): string[] {
  const out = [
    `Období: ${formatDate(b.from)} až ${formatDate(b.to)} (${b.months} ukončených měsíců). Skutečné výdaje stejně jako v Přehledech: pohyby typu výdaj včetně hotovosti, po vratkách, bez převodů, investic a mimořádných pohybů, v Kč z uloženého přepočtu.`,
    `Známé výdaje za období: ${amount(b.expenses, 'CZK')}${b.complete ? '' : ' (jen známý mezisoučet)'}.`,
  ];
  if (b.emptyMonths.length)
    out.push(
      `Měsíce bez jakýchkoli pohybů: ${b.emptyMonths.map(formatDate).join(', ')} – data nejsou úplná.`,
    );
  if (b.untyped) out.push(`Pohyby bez určeného typu: ${b.untyped}.`);
  if (b.missingFx) out.push(`Výdaje bez přepočtu do Kč: ${b.missingFx}.`);
  if (!b.complete)
    out.push(
      'Z neúplných dat se rezerva nevyčísluje a nic se nedoporučuje; cílovou částku lze zadat ručně.',
    );
  return out;
}
