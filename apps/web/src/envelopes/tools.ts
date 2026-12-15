import { minor, readTool } from '../mcp/read-common';
import { pragueDate } from '../recurrence/run';
import type { GoalPlan } from './compute';
import { loadOverview } from './read';
import { planText } from './text';

const num = (v: bigint | null) => (v === null ? null : minor(Number(v)));

function planOutput(plan: GoalPlan) {
  return {
    state: plan.state,
    remainingMinor: 'remaining' in plan ? num(plan.remaining) : null,
    contributionMinor: plan.state === 'saving' ? num(plan.contribution) : null,
    terms: plan.state === 'saving' ? plan.terms : 0,
    firstTerm: plan.state === 'saving' ? plan.firstTerm : null,
    lastTerm: plan.state === 'saving' ? plan.lastTerm : null,
    overdue: plan.state === 'due' ? plan.overdue : false,
  };
}

/**
 * Úzké čtení obálek pro MCP: obálky, jejich přidělení, plán a krytí doloženými zůstatky. Účty jen ID a měnou,
 * bez názvů a čísel; výstup prochází společným maskováním.
 */
export const listEnvelopes = readTool<{ includeArchived?: boolean }>(
  'list_envelopes',
  'Obálky rodiny (rezerva a plánované velké akce): virtuální vyčlenění peněz na skutečných účtech, nikoli bankovní převody ani pohyby; do čistého jmění se znovu nezapočítávají. Ke každé obálce cíl, vyčleněno, zbývající částka a potřebný měsíční příspěvek (termíny = 1. den měsíce po dnešku až do cílového data, zaokrouhleno nahoru), přidělení po účtech a krytí doloženým zůstatkem posledního výpisu (verified/unverified/missing, stale = starší než 45 dní). Částky jsou nejmenší jednotky v měně obálky; měny se nesčítají. reserveBasis popisuje výdaje pro rezervu; computedTargetMinor je jen výpočet z úplných dat, nikoli doporučení.',
  'transactions',
  { includeArchived: { type: 'boolean' } },
  async (args, { tenant }) => {
    const o = await loadOverview(tenant, pragueDate(), args.includeArchived === true);
    const accounts = new Map(o.accounts.map((a) => [a.id, a]));
    return {
      today: o.today,
      units: 'minor_units',
      envelopes: o.envelopes.map((v) => ({
        id: v.envelope.id,
        kind: v.envelope.kind,
        name: v.envelope.name,
        currency: v.envelope.currency,
        targetMinor: minor(v.envelope.target_amount),
        targetDate: v.envelope.target_date,
        targetBasis: v.envelope.target_basis,
        reserveMonths: v.envelope.reserve_months,
        archived: v.envelope.archived === 1,
        allocatedMinor: num(v.allocated),
        plan: planOutput(v.plan),
        planText: planText(v.plan, v.envelope.currency),
        coverage: v.coverage,
        computedTargetMinor: num(v.computed),
        allocations: v.allocations.map((a) => ({
          accountId: a.account_id,
          amountMinor: minor(a.amount),
        })),
      })),
      accounts: [
        ...new Set(o.envelopes.flatMap((v) => v.allocations.map((a) => a.account_id))),
      ].map((id) => {
        const c = accounts.get(id)!.coverage;
        return {
          accountId: id,
          currency: c.evidence.currency,
          balanceMinor: minor(c.evidence.balance),
          balanceAsOf: c.evidence.asOf,
          verification: c.evidence.verification,
          stale: c.stale,
          laterTransactions: c.evidence.later,
          allocatedMinor: num(c.allocated),
          state: c.state,
          shortfallMinor: num(c.shortfall),
        };
      }),
      reserveBasis: {
        from: o.basis.from,
        to: o.basis.to,
        months: o.basis.months,
        expensesCzkMinor: num(o.basis.expenses),
        complete: o.basis.complete,
        emptyMonths: o.basis.emptyMonths,
        untyped: o.basis.untyped,
        missingFx: o.basis.missingFx,
        definition:
          'Skutečné výdaje jako v Přehledech: typ výdaj včetně hotovosti, po vratkách, bez převodů, investic a mimořádných pohybů, v Kč z uloženého přepočtu.',
      },
    };
  },
);

export const ENVELOPE_TOOLS = [listEnvelopes];
