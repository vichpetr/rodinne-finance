import { idSchema, dateSchema, pageProperties, readTool } from '../mcp/read-common';
import type { AnyFamilyTool } from '../mcp/tools';
import { getApprovedPreview } from '../mcp/approved-changes';
import { proposeInvestment } from './domain';
import { investmentProposalSchema } from './schema';
import {
  products,
  snapshots,
  flows,
  plans,
  planActual,
  portfolioFlows,
  mappingCandidates,
  type ReadInvestmentInput,
} from './read';
const properties = {
  ...pageProperties,
  productId: idSchema,
  from: dateSchema,
  to: dateSchema,
  currency: { type: 'string', pattern: '^[A-Z]{3}$' },
};
const description =
  'Živá stránkovaná evidence. Po zápisu začněte offset=0; nejde o zmrazený snapshot. Zdrojové odkazy jsou text bez automatického načítání. Peníze jsou celé minor units jedné měny, ne výnos.';
export const INVESTMENT_TOOLS: readonly AnyFamilyTool[] = [
  {
    ...readTool(
      'propose_investment_changes',
      'Navrhne nejvýše 20 produktů, snímků, doložených toků/alokací, mapování či plánů, nebo úzké odstranění chybně odvozeného toku remove_flow (nikoli bankovních údajů). Nejvýše 100 alokací celkem, 60 výslovných / 80 celkových referencí. Nemění obchodní data do výslovného schválení konkrétní sady přes apply_changes nebo SSR. Investice, aktuální vlastník, mcp:write; žádný automatický souhlas.',
      'investments',
      {},
      async () => null,
    ),
    access: 'write',
    inputSchema: investmentProposalSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async run(args, { tenant, userId }) {
      const id = await proposeInvestment(tenant, userId, args);
      return getApprovedPreview(tenant, id, { limit: 1 });
    },
  },
  ...[
    [
      'list_investment_products',
      'Produkty a jejich rozsah; účetní ocenění a produktové pozice se nepřičítají dvakrát.',
      products,
    ],
    [
      'list_product_valuations',
      'Přesné produktové snímky. chosen a openConflict jsou oddělené; rozdíl hodnoty není výnos. quantity/price jsou přesné texty jen pokud nebyly maskované; decimalTextDisplayOnly zakazuje počítání z redigovaného DTO. Legacy PDF account snímky zůstávají v list_valuations.',
      snapshots,
    ],
    [
      'list_investment_flows',
      'Doložené bankovní nebo historické toky; role alokací oddělují jistinu, výplaty, reinvestici, třetí strany, poplatky, daně, rizikovou složku a vnitřní nákup. Investiční host nedostane bankovní ID ani údaje z transakce.',
      flows,
    ],
    [
      'list_investment_plans',
      'Potvrzené plány určují pouze očekávání a nevytvářejí platby.',
      plans,
    ],
    [
      'match_investment_transactions',
      'Kandidáti přesného časově platného mapování. Nejednoznačnost se nepřiřazuje. Vyžaduje současně čtení transactions; žádný bankovní údaj jen z investments oprávnění. from/to povinné, nejvýš 366 dní.',
      mappingCandidates,
    ],
  ].map(([name, label, run]) =>
    readTool<ReadInvestmentInput>(
      name as string,
      `${label} ${description}`,
      'investments',
      Object.fromEntries(
        Object.entries(properties).filter(([key]) =>
          name === 'match_investment_transactions'
            ? key !== 'productId'
            : name === 'list_investment_products' || name === 'list_investment_plans'
              ? !['from', 'to'].includes(key)
              : true,
        ),
      ),
      (args, { tenant }) => (run as typeof products)(tenant, args),
      name === 'match_investment_transactions' ? ['from', 'to'] : [],
    ),
  ),
  readTool<{ planId: string; from: string; to: string }>(
    'reconcile_investment_plan',
    'Očekáváno versus skutečně doloženo, podle explicitního planId v alokaci. Mimořádný vklad ani třetí strana plán automaticky nesplní. Žádné fiktivní platby; nejvýš 120 termínů / 3660 dní.',
    'investments',
    { planId: idSchema, from: dateSchema, to: dateSchema },
    (args, { tenant }) => planActual(tenant, args.planId, args.from, args.to),
    ['planId', 'from', 'to'],
  ),
  readTool<{ productIds: string[]; from: string; to: string }>(
    'summarize_investment_flows',
    'Součet ověřené zaznamenané evidence po měnách, nikoli potvrzení úplné historie nebo výnos. byCurrency se nikdy nesčítá přes měny; při více měnách jsou ploché peněžní součty null. Vnitřní A→B se vyloučí jen pro výběr obou produktů; při výběru jedné strany je výběrem/vkladem. Bank native budget a produktové role jsou oddělené. Nejvýš 100 produktů / 1000 událostí; zúžit období při limitu.',
    'investments',
    {
      productIds: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: idSchema },
      from: dateSchema,
      to: dateSchema,
    },
    (args, { tenant }) => portfolioFlows(tenant, args.productIds, args.from, args.to),
    ['productIds', 'from', 'to'],
  ),
];
