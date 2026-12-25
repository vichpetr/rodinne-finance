import { idSchema, dateSchema, pageProperties, readTool } from '../mcp/read-common';
import type { AnyFamilyTool } from '../mcp/tools';
import { getApprovedPreview } from '../mcp/approved-changes';
import { proposeInvestment } from './domain';
import { listCosts, listFeeRates, productCosts } from './costs';
import { investmentProposalSchema } from './schema';
import { proposeInvestmentMatches, productPerformance, type MatchInput } from './bulk';
import { investmentReturns, type ReturnsInput } from './returns';
import {
  MAX_IMPORT_ROWS,
  previewHistoryImport,
  proposeHistoryImport,
  type HistoryImportInput,
} from './history-import';
import { ASSET_TYPES, CANDIDATE_STATUSES, CANDIDATE_TYPES, DIVIDEND_POLICIES } from './schema';
import { CANDIDATE_SORTS, candidates, type CandidateInput } from './candidates';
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
const text = (max: number) => ({ type: 'string', maxLength: max });
const nullableText = (max: number) => ({ anyOf: [text(max), { type: 'null' }] });
const importProperties = {
  rows: {
    type: 'array',
    minItems: 1,
    maxItems: MAX_IMPORT_ROWS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'value'],
      properties: {
        source: {
          description: 'Původ buňky (soubor, list, buňka); z názvu souboru se datum neodvozuje.',
          type: 'object',
          additionalProperties: false,
          required: ['file', 'cell'],
          properties: {
            file: { type: 'string', minLength: 1, maxLength: 200 },
            sheet: nullableText(200),
            cell: { type: 'string', minLength: 1, maxLength: 60 },
          },
        },
        date: { ...nullableText(40), description: 'Přesné datum YYYY-MM-DD; jinak ke kontrole.' },
        product: { ...nullableText(200), description: 'Alias produktu z tabulky.' },
        productId: { anyOf: [idSchema, { type: 'null' }] },
        personId: { anyOf: [idSchema, { type: 'null' }] },
        assetType: { anyOf: [{ type: 'string', enum: ASSET_TYPES }, { type: 'null' }] },
        currency: nullableText(10),
        value: { ...text(100), description: 'Text buňky tak, jak je (např. „1 234,50 Kč“).' },
        quantity: nullableText(100),
        unit: nullableText(40),
        price: nullableText(100),
        priceCurrency: nullableText(10),
      },
    },
  },
  aliases: {
    description:
      'Mapa alias → productId, kterou vlastník potvrzuje schválením návrhu (alias je ve zdroji snímku).',
    type: 'object',
    maxProperties: 500,
    additionalProperties: idSchema,
  },
  controlTotals: {
    type: 'array',
    maxItems: 2000,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['date', 'currency', 'total'],
      properties: {
        date: text(40),
        currency: text(10),
        total: text(100),
        source: nullableText(200),
      },
    },
  },
  maxListed: { type: 'integer', minimum: 0, maximum: 500 },
};
const importDescription =
  'Řádky normalizované z ročních tabulek (zdroj buňky, přesné datum, alias nebo productId, měna, hodnota jako text buňky, volitelně množství/jednotka/cena kovu). Produkt jen podle productId, mapy aliases nebo datovaného aliasu produktu, nikdy podle pořadí; neznámý či nejednoznačný alias je ke kontrole. #REF!, #N/A, „-“ a prázdné = rejected (nikdy 0), „0 Kč“ je nula; české formáty přesně na minor units bez zaokrouhlení. Proti snímkům rodiny i čekajícím návrhům: stejná hodnota produkt+den+měna = duplicate, jiná = conflict s oběma zdroji, jinak accepted; překryv ročních tabulek stejně. Report pokrytí se součty po datu a měně proti controlTotals (rozdíl se vysvětlí, nedorovná).';
const description =
  'Živá stránkovaná evidence. Po zápisu začněte offset=0; nejde o zmrazený snapshot. Zdrojové odkazy jsou text bez automatického načítání. Peníze jsou celé minor units jedné měny, ne výnos.';
export const INVESTMENT_TOOLS: readonly AnyFamilyTool[] = [
  {
    ...readTool(
      'propose_investment_changes',
      'Navrhne nejvýše 20 produktů, snímků, doložených toků/alokací, mapování, plánů, kusů a cen k existujícímu snímku (set_snapshot_detail: celý nový obsah quantity/unit/price/priceCurrency/positions, hodnota se nemění), sledovaných možností mimo portfolio (set_candidate, record_candidate_quote, remove_candidate_quote, remove_candidate; jen doložená fakta, žádné doporučení), sazeb nákladů (set_fee_rate) či nákladových položek a souhrnů (record_cost), nebo úzké odstranění chybně odvozeného toku remove_flow, chybného nákladu remove_cost / remove_fee_rate, produktového snímku remove_snapshot (ne z výpisu, ne vybraný mezi více zdroji) či duplicitního produktu remove_product (bez toků a vazeb; jeho snímky odstraňte v téže sadě dřív) (nikoli bankovních údajů). Náklady z výpisů, KID a sazebníků: neznámá hodnota je valueState/certainty unknown, nikdy 0; změna sazby je nový řádek s validFrom; skutečný náklad odhad nepřepisuje, ale nahradí ve výpočtu; nejednoznačný vstup uveďte s reviewNote (zůstane ke kontrole). Položka vyžaduje sourceLocator (strana/řádek); opakované zpracování téhož řádku nic nového nezapíše. Nejvýše 100 alokací celkem, 60 výslovných / 80 celkových referencí. Nemění obchodní data do výslovného schválení konkrétní sady přes apply_changes nebo SSR. Investice, aktuální vlastník, mcp:write; žádný automatický souhlas.',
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
      const warnings: string[] = [];
      const id = await proposeInvestment(tenant, userId, args, warnings);
      const preview = await getApprovedPreview(tenant, id, { limit: 1 });
      return warnings.length ? { ...preview, warnings } : preview;
    },
  },
  readTool<HistoryImportInput>(
    'preview_investment_history_import',
    `Náhled importu historie snímků z Google Sheets; nic nezapisuje. ${importDescription} Vlastník a člen s modulem investic.`,
    'investments',
    importProperties,
    (args, { tenant }) => previewHistoryImport(tenant, args),
    ['rows'],
  ),
  {
    ...readTool<HistoryImportInput>(
      'propose_investment_history_import',
      `Stejné vyhodnocení jako preview_investment_history_import a z accepted řádků neměnné návrhy record_snapshot (origin sheets, verification unverified, zdroj buňky v sourceRef) po 20 v sadě, nejvýš maxSets sad (1–50, výchozí 10). Nic nezapíše bez výslovného schválení každé sady přes apply_changes nebo Ke schválení; řádky v čekajících návrzích jsou duplicate, takže opakované volání navrhne jen zbytek. Beze změny nevznikne žádná sada. ${importDescription} Investice, aktuální vlastník, mcp:write.`,
      'investments',
      {
        ...importProperties,
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        maxSets: { type: 'integer', minimum: 1, maximum: 50 },
      },
      async () => null,
      ['rows'],
    ),
    access: 'write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async run(args, { tenant, userId }) {
      return proposeHistoryImport(tenant, userId, args as HistoryImportInput);
    },
  },
  {
    ...readTool<MatchInput>(
      'propose_investment_matches',
      'Hromadně navrhne bankovní toky z jednoznačných kandidátů potvrzených mapovacích pravidel (set_mapping): vklad nebo výběr jistiny podle směru platby, nejvýš 20 toků v sadě a nejvýš maxSets×20 toků (maxSets 1–10, výchozí 5) na jedno volání. Sadu odmítnutou validací půlí, takže mohou vzniknout menší sady; odmítnuté pohyby vrátí v rejectedTransactionIds a při dalším volání je předejte ve skipTransactionIds. Přeskočí nejednoznačné shody, jinou měnu (FX), pojištění bez rozpisu, už spárované pohyby a pohyby v čekajících návrzích. Sady jen navrhne; každou konkrétní changeSetId musí vlastník výslovně schválit přes apply_changes nebo Ke schválení. Po schválení zavolejte znovu pro další sady. from/to povinné, nejvýš 3700 dní a 5000 prohledaných pohybů.',
      'investments',
      {
        from: dateSchema,
        to: dateSchema,
        maxSets: { type: 'integer', minimum: 1, maximum: 10 },
        skipTransactionIds: {
          description:
            'Pohyby, které už dřív vrátilo rejectedTransactionIds a mají se přeskočit (nejvýš 500).',
          type: 'array',
          maxItems: 500,
          uniqueItems: true,
          items: idSchema,
        },
      },
      async () => null,
      ['from', 'to'],
    ),
    access: 'write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async run(args, { tenant, userId }) {
      return proposeInvestmentMatches(tenant, userId, args as MatchInput);
    },
  },
  readTool<Record<string, never>>(
    'investment_performance',
    'Čistý přírůstek po produktech: poslední vybraný platný snímek + výběry jistiny a výplaty − vlastní vklady − příspěvky třetích stran − náklady placené mimo produkt, jen z ověřených úplných zaznamenaných toků do data snímku. Bez zaznamenaných toků je přírůstek null (neznámý), ne rovný hodnotě. Souhrny jen po měnách a jen z produktů se známým přírůstkem; snímky nejsou ze stejného dne. Není to XIRR ani TWR a úplnost historie není ověřena.',
    'investments',
    {},
    (_args, { tenant }) => productPerformance(tenant),
  ),
  readTool<ReturnsInput>(
    'investment_returns',
    'Výnos za období [from, to] po produktech a za portfolio vybraných produktů (productIds = hranice portfolia; bez nich všechny neuzavřené, nejvýš 100). Počáteční ocenění = poslední vybraný platný snímek nejvýš 31 dní před from, jinak první v období; koncové = poslední do to; skutečná data ocenění jsou ve výstupu. Toky jen ověřené úplné po počátečním ocenění až do koncového včetně. Přírůstek = konec − začátek − vlastní vklady − příspěvky třetích stran + výběry + výplaty − náklady placené mimo portfolio (náklad navázaný na tok se neodečte podruhé). Přesun mezi dvěma vybranými produkty je v agregátu vyloučen, na produktu je tokem. XIRR (ACT/365, p.a.) se stavy insufficient_data, zero_length, undefined, no_convergence, ambiguous; TWR jen s oceněním ke dni každého toku jistiny, jinak unavailable. Před poplatky = přičtení doložených skutečných poplatků (RFIN-41), reconstruction full/partial/unavailable; odhady jsou jen zvlášť. Chybějící ocenění nebo neověřený tok = status incomplete s důvodem, rozdíl hodnot je jen změna hodnoty. Měny zvlášť; combinedCzk a combinedPrimary (v primární měně domácnosti primaryCurrency) jen kurzem ČNB ke každému datu (bez kurzu nedostupné). annuityPercent/annuityWithholdingPercent přidají scénář renty z koncové hodnoty (scénář, ne výnos). Úplnost historie se neověřuje. Nejvýš 3700 dní.',
    'investments',
    {
      productIds: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: idSchema },
      from: dateSchema,
      to: dateSchema,
      currency: { type: 'string', pattern: '^[A-Z]{3}$' },
      annuityPercent: { type: 'string', pattern: '^\\d{1,3}(\\.\\d{1,6})?$' },
      annuityWithholdingPercent: { type: 'string', pattern: '^\\d{1,3}(\\.\\d{1,6})?$' },
    },
    (args, { tenant }) => investmentReturns(tenant, args),
    ['from', 'to'],
  ),
  ...[
    [
      'list_investment_products',
      'Produkty a jejich rozsah; účetní ocenění a produktové pozice se nepřičítají dvakrát.',
      products,
    ],
    [
      'list_product_valuations',
      'Přesné produktové snímky. chosen a openConflict jsou oddělené; rozdíl hodnoty není výnos. quantity/price jsou přesné texty jen pokud nebyly maskované; positions je rozpis titulů snímku (název, ticker, ISIN, kusy, cena, hodnota) nebo null, součást hodnoty snímku, nepřičítat; decimalTextDisplayOnly zakazuje počítání z redigovaného DTO. Legacy PDF account snímky zůstávají v list_valuations.',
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
  readTool<{ productId: string; from: string; to: string }>(
    'summarize_investment_costs',
    'Náklady produktu za období odděleně: skutečné (actual), odhady (estimates, nahrazené skutečným nákladem jsou superseded_by_actual), neznámé (unknown, nikdy 0) a pokrytí období skutečnými záznamy. Souhrn za období je autoritativní, položky uvnitř jsou jen rozpis (within_summary) a nepřičítají se; překryvy bez vnoření jsou conflict a nevstupují do součtů. Souhrn valuations.costs účetního snímku se váže na období výpisu (jen jediný produkt na účtu, jinak account_level). alreadyInValueMinor (strženo v portfoliu nebo v ceně/NAV) se od hodnoty znovu neodečítá; paidOutsideMinor hodnota neobsahuje. Sazby po úsecích podle validFrom a přednosti zdroje výpis > smlouva > KID > sazebník. Měny se nesčítají; není to výnos. Nejvýš 3700 dní.',
    'investments',
    { productId: idSchema, from: dateSchema, to: dateSchema },
    (args, { tenant }) => productCosts(tenant, args),
    ['productId', 'from', 'to'],
  ),
  readTool<ReadInvestmentInput>(
    'list_investment_costs',
    `Zaznamenané nákladové položky a souhrny produktů (skutečné, odhady, neznámé) se zdrojem, ověřením a způsobem úhrady; filtr from/to podle překryvu období. Pro výpočet použijte summarize_investment_costs, výpis sám dvojí započtení neřeší. ${description}`,
    'investments',
    properties,
    (args, { tenant }) => listCosts(tenant, args),
  ),
  readTool<ReadInvestmentInput>(
    'list_investment_fee_rates',
    `Doložené sazby nákladů (procento nebo pevná částka, základ, frekvence, platnost, zdroj a přednost, ISIN/třída, sleva). Neznámá sazba má valueState unknown, není nula. ${description}`,
    'investments',
    properties,
    (args, { tenant }) => listFeeRates(tenant, args),
  ),
  readTool<CandidateInput>(
    'list_investment_candidates',
    'Sledované fondy, ETF, akcie a další tituly mimo portfolio: doložené údaje se zdrojem a datem, ceny v čase a heldIn (aktivní produkty se stejným ISIN). null = neznámé, ne nula; filtry maxTer a maxRisk neznámé hodnoty vynechají. perf1yPercent je za rok, perf3yPercentPa a perf5yPercentPa jsou ročně, vždy k perfAsOf; priceChange je jen změna ceny bez dividend a není to výnos. Nejde o investiční doporučení. Aplikace nic nestahuje: údaje doplňte návrhem set_candidate / record_candidate_quote z veřejného zdroje.',
    'investments',
    {
      ...pageProperties,
      candidateId: idSchema,
      assetType: { type: 'string', enum: CANDIDATE_TYPES },
      status: { type: 'string', enum: CANDIDATE_STATUSES },
      region: { type: 'string', minLength: 1, maxLength: 100 },
      currency: { type: 'string', pattern: '^[A-Z]{3}$' },
      dividendPolicy: { type: 'string', enum: DIVIDEND_POLICIES },
      maxTer: { type: 'string', pattern: '^\\d{1,3}(\\.\\d{1,6})?$' },
      maxRisk: { type: 'integer', minimum: 1, maximum: 7 },
      search: { type: 'string', minLength: 1, maxLength: 100 },
      sort: { type: 'string', enum: CANDIDATE_SORTS },
    },
    (args, { tenant }) => candidates(tenant, args),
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
