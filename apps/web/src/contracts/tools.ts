import { getApprovedPreview } from '../mcp/approved-changes';
import { dateSchema, idSchema, period, readTool } from '../mcp/read-common';
import { ToolError, type AnyFamilyTool } from '../mcp/tools';
import { pragueDate } from '../recurrence/run';
import { addDays, addMonths, dayDiff, MAX_WINDOW_DAYS } from './compute';
import { proposeContractMatches, proposeContracts } from './domain';
import {
  contractView,
  deadlinesOverview,
  loadContractData,
  paymentsView,
  reconcileAll,
} from './read';
import { contractProposalSchema } from './schema';

const write = {
  access: 'write' as const,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

function range(args: { from?: string; to?: string }, today: string) {
  const to = args.to ?? today;
  const from = args.from ?? addMonths(to, -12);
  period(from, to);
  if (dayDiff(from, to) > MAX_WINDOW_DAYS)
    throw new ToolError(`Období je delší než ${MAX_WINDOW_DAYS} dní; zužte ho.`);
  return { from, to };
}

const FIELDS =
  'contractIdentifier je číslo smlouvy či pojistky (obecný identifikátor, ne platební účet). Částky v nejmenších jednotkách měny smlouvy; null = neznámé, nikdy nula. gaps vyjmenuje chybějící podklady.';

export const CONTRACT_TOOLS: readonly AnyFamilyTool[] = [
  readTool<Record<string, never>>(
    'list_contracts',
    `Smlouvy a pojistky rodiny: poskytovatel, číslo smlouvy, osoba, aktuální částka platby se zdrojem a platností, frekvence, platnost, druh trvání, výroční den, výpovědní lhůta (dny, týdny nebo kalendářní měsíce), potvrzené termíny a nejbližší termíny na 90 dní. ${FIELDS} Klíče párování plateb jen s modulem pohybů, doklady jen s modulem dokladů.`,
    'contracts',
    {},
    async (_args, { tenant }) => {
      const today = pragueDate();
      const data = await loadContractData(tenant, null);
      const horizon = addDays(today, 90);
      return {
        today,
        units: 'minor_units',
        contracts: data.contracts.map((c) => ({
          ...contractView(tenant, data, c, today),
          upcoming: deadlinesOverview({ ...data, contracts: [c] }, today, horizon).events.map(
            (e) => ({ kind: e.kind, date: e.date, basis: e.basis, termEnd: e.termEnd }),
          ),
        })),
      };
    },
  ),
  readTool<{ contractId: string; from?: string; to?: string }>(
    'get_contract',
    `Detail smlouvy: údaje se zdrojem, historie částek, potvrzené termíny, termíny v následujícím roce s podkladem (confirmed > contract > computed > estimate) a s modulem pohybů stav úhrad po splatnostech v období from/to (výchozí posledních 12 měsíců, nejvýš ${MAX_WINDOW_DAYS} dní): paid, paid_different, unique (jednoznačný kandidát čeká na potvrzení), ambiguous, different, unverifiable (neznámá částka), missing (v importovaných pohybech nenalezeno), no_keys, pending. Kandidáti jsou skutečné pohyby; nic se nevytváří. ${FIELDS}`,
    'contracts',
    { contractId: idSchema, from: dateSchema, to: dateSchema },
    async (args, { tenant }) => {
      const today = pragueDate();
      const { from, to } = range(args, today);
      const data = await loadContractData(tenant, { from, to });
      const c = data.contracts.find((x) => x.id === args.contractId);
      if (!c) throw new ToolError('Smlouva nebyla nalezena.');
      const deadlines = deadlinesOverview({ ...data, contracts: [c] }, today, addMonths(today, 12));
      const reconciled = data.bank
        ? reconcileAll(data, from, to, today).find((r) => r.contractId === c.id)!
        : null;
      return {
        today,
        units: 'minor_units',
        contract: contractView(tenant, data, c, today),
        deadlines,
        payments: reconciled
          ? { period: { from, to }, ...paymentsView(data, reconciled, c.currency) }
          : { available: false, reason: 'Stav úhrad vyžaduje přístup k pohybům.' },
      };
    },
    ['contractId'],
  ),
  readTool<{ days?: number }>(
    'list_contract_deadlines',
    'Nadcházející výročí, konce období a poslední dny pro výpověď všech platných smluv od dneška na days dní (1–730, výchozí 90). Každý termín má podklad (basis confirmed/contract/computed/estimate, zdroj a vysvětlení) a období přehledu. Odhad výpovědi = konec období minus lhůta, kalendářní měsíce bez převodu na dny; potvrzený termín má přednost. Neúplné smlouvy jsou vyjmenované. Není to právní závěr a nic se neodesílá.',
    'contracts',
    { days: { type: 'integer', minimum: 1, maximum: 730 } },
    async (args, { tenant }) => {
      const today = pragueDate();
      const data = await loadContractData(tenant, null);
      return deadlinesOverview(data, today, addDays(today, args.days ?? 90));
    },
  ),
  {
    ...readTool(
      'propose_contract_changes',
      'Navrhne 1–20 operací smluv: set_contract (úplná definice, ID volí klient; contractKind insurance/energy/telecom/lease/service/other, termKind fixed/renewing/indefinite nebo null = neznámé, periodMonths a anniversaryOn pro výročí, noticeValue+noticeUnit days/weeks/months, paymentFrequency monthly/quarterly/semiannual/yearly/one_off s paymentAnchorOn, klíče párování paymentCounterpartyAccount/paymentCounterpartyName/paymentVs, sourceRef povinný), set_contract_amount (částka platby od data se zdrojem), remove_contract_amount, set_contract_deadline (potvrzený konec období a případně termín výpovědi ze smlouvy), remove_contract_deadline, link_contract_payment (skutečný odchozí pohyb ve měně smlouvy ke splatnosti; jeden pohyb jen jednou), unlink_contract_payment. Nic se nezmění do výslovného schválení konkrétní sady přes apply_changes nebo v aplikaci. Aktuální vlastník, mcp:write.',
      'contracts',
      {},
      async () => null,
    ),
    ...write,
    inputSchema: contractProposalSchema,
    async run(args, { tenant, userId }) {
      const id = await proposeContracts(tenant, userId, args, 'mcp');
      return getApprovedPreview(tenant, id, { limit: 1 });
    },
  },
  {
    ...readTool(
      'propose_contract_matches',
      `Navrhne spárování jen jednoznačných úhrad v období from/to (nejvýš ${MAX_WINDOW_DAYS} dní, nejvýš 20 v sadě; další zavolejte znovu po schválení): jediný volný odchozí pohyb se všemi klíči smlouvy, přesnou částkou a měnou v toleranci splatnosti, který nesedí jiné splatnosti ani smlouvě. Nejednoznačné, odlišné a neověřitelné zůstávají ke kontrole. Nic se nepřiřadí samo. Aktuální vlastník, mcp:write.`,
      'contracts',
      {
        contractIds: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          uniqueItems: true,
          items: idSchema,
        },
        from: dateSchema,
        to: dateSchema,
      },
      async () => null,
      ['from', 'to'],
    ),
    ...write,
    async run(args, { tenant, userId }) {
      const input = args as { contractIds?: string[]; from: string; to: string };
      const today = pragueDate();
      const { from, to } = range(input, today);
      const id = await proposeContractMatches(
        tenant,
        userId,
        { ...(input.contractIds ? { contractIds: input.contractIds } : {}), from, to, today },
        'mcp',
      );
      return getApprovedPreview(tenant, id, { limit: 20 });
    },
  },
];
