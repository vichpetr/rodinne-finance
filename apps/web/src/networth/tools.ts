import { getApprovedPreview } from '../mcp/approved-changes';
import { calendarDate, dateSchema, idSchema, readTool } from '../mcp/read-common';
import { ToolError, type AnyFamilyTool } from '../mcp/tools';
import { pragueDate } from '../recurrence/run';
import { proposeNetWorth } from './domain';
import { loadNetWorthData, loanDetailView, netWorthOn, netWorthSeries } from './read';
import { netWorthProposalSchema } from './schema';

const DEFINITION =
  'Aktiva = doložené zůstatky posledních výpisů bankovních účtů (kreditní karta se zápornou hodnotou), produktové investice z vybraných snímků (účetní ocenění jen u účtů bez navázaných produktů), ručně potvrzená ocenění dalších aktiv a doložené jistiny pohledávek; závazky = doložená jistina úvěrů. Úvěrové a investiční účty se ze zůstatků výpisů nepočítají, obálky se nepřičítají. Vše jen k datu nebo dříve, s datem a stářím; chybějící hodnota je null (neznámá), nikdy nula ani dnešní hodnota zpětně. Měny po měnách; souhrn v Kč (czk) a v primární měně domácnosti (primary, primaryCurrency; jiná než CZK křížově přes Kč) jen přes kurz ČNB k datu (nejvýš 10 dní starý), jinak známý mezisoučet. Bankovní detail jen s modulem pohybů, investiční jen s modulem investic (jinak souhrn po měnách).';

const write = {
  access: 'write' as const,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

export const NETWORTH_TOOLS: readonly AnyFamilyTool[] = [
  readTool<{ date?: string }>(
    'get_net_worth',
    `Čisté jmění rodiny k přesnému datu (výchozí dnes, Europe/Prague). ${DEFINITION} complete=false znamená neúplný výsledek: součty jsou jen známý mezisoučet. Částky v nejmenších jednotkách.`,
    'networth',
    { date: dateSchema },
    async (args, { tenant }) => {
      const date = args.date ?? pragueDate();
      if (!calendarDate(date)) throw new ToolError('Neplatné datum, použijte YYYY-MM-DD.');
      return (await netWorthOn(tenant, date)).view;
    },
  ),
  readTool<{ months?: number }>(
    'get_net_worth_history',
    `Vývoj čistého jmění: konce posledních months ukončených měsíců (1–36, výchozí 12) a dnešek. Každý bod počítá jen s údaji doloženými k tomu dni; bez historie je bod neúplný, nikdy se nepoužije pozdější hodnota. ${DEFINITION}`,
    'networth',
    { months: { type: 'integer', minimum: 1, maximum: 36 } },
    async (args, { tenant }) => ({
      units: 'minor_units',
      points: await netWorthSeries(tenant, pragueDate(), args.months ?? 12),
    }),
  ),
  readTool<Record<string, never>>(
    'list_loans',
    'Úvěry (liability) a pohledávky (receivable) rodiny: protistrana, měna, poslední doložená jistina s datem a stářím, aktuální sazba s platností, konec fixace, splatnost, evidovaná splátka a podíl na pronajímané nemovitosti. Chybějící údaje jsou null, nic se neodhaduje.',
    'networth',
    {},
    async (_args, { tenant }) => {
      const today = pragueDate();
      const data = await loadNetWorthData(tenant, [today]);
      return {
        today,
        units: 'minor_units',
        loans: data.loans.map((l) => {
          const d = loanDetailView(tenant, data, l.id, today)!;
          return { ...d.loan, refinancing: d.refinancing, balanceCount: d.balances.length };
        }),
      };
    },
  ),
  readTool<{ loanId: string }>(
    'get_loan',
    'Detail úvěru nebo pohledávky: doložené jistiny, sazby s platností, skutečné splátky (rozpis na jistinu/úrok/poplatky jen podle doloženého podkladu; celá splátka není snížení jistiny), dopočtený neověřený splátkový kalendář s předpoklady (od poslední doložené jistiny, změny sazby, mimořádné úhrady s rozpisem; plán nevytváří pohyby a nepřepisuje doložený zůstatek; status paid/unmatched/planned) a refinanční podklad bez právních či daňových závěrů. ID pohybů jen s modulem pohybů.',
    'networth',
    { loanId: idSchema },
    async (args, { tenant }) => {
      const today = pragueDate();
      const data = await loadNetWorthData(tenant, [today]);
      const detail = loanDetailView(tenant, data, args.loanId, today);
      if (!detail) throw new ToolError('Úvěr nebyl nalezen.');
      return { today, units: 'minor_units', ...detail };
    },
    ['loanId'],
  ),
  readTool<Record<string, never>>(
    'list_networth_assets',
    'Ručně evidovaná aktiva (nemovitosti, vozidla, ostatní) s oceněními k datu, měnou, vlastníkem (null = společné) a zdrojem. Bankovní účty a investice tu nejsou (ty jsou ve výpisech a investicích).',
    'networth',
    {},
    async (_args, { tenant }) => {
      const data = await loadNetWorthData(tenant, [pragueDate()]);
      const bank = tenant.can('transactions', 'read');
      const docs = tenant.can('documents', 'read');
      return {
        units: 'minor_units',
        assets: data.assets.map((a) => ({
          id: a.id,
          name: a.name,
          kind: a.kind,
          currency: a.currency,
          ownerPersonId: a.owner_person_id,
          ownerName: a.owner_person_id ? (data.names.persons.get(a.owner_person_id) ?? null) : null,
          rentalPropertyLinked: a.rental_property_id !== null,
          ...(bank ? { rentalPropertyId: a.rental_property_id } : {}),
          acquiredOn: a.acquired_on,
          disposedOn: a.disposed_on,
          archived: a.archived === 1,
          values: data.assetValues
            .filter((v) => v.asset_id === a.id)
            .map((v) => ({
              id: v.id,
              asOf: v.as_of,
              valueMinor: v.value,
              sourceRef: v.source_ref,
              sourceDate: v.source_date,
              verification: v.verification,
              ...(docs && v.document_id ? { documentId: v.document_id } : {}),
            })),
        })),
      };
    },
  ),
  {
    ...readTool(
      'propose_networth_changes',
      'Navrhne 1–20 operací čistého jmění: set_asset (úplná definice aktiva, ID volí klient; assetKind real_estate/vehicle/other), record_asset_value (ocenění k datu se zdrojem), remove_asset_value, set_loan (úplná definice úvěru/pohledávky; installment* jen doložená splátka, rentalShare* výslovný podíl na nemovitosti s dokladem), record_loan_balance (doložená jistina k datu), remove_loan_balance, set_loan_rate (sazba v % p. a. s platností, bez překryvu), remove_loan_rate, record_loan_payment (s transactionId skutečného pohybu ve stejné měně, odchozí u úvěru / příchozí u pohledávky, nebo bez pohybu s paidOn, amountMinor a sourceRef; rozpis principal/interest/fees jen celý s splitSourceRef a přesným součtem), remove_loan_payment. Jeden pohyb se nezapočte dvakrát. Nic se nezmění do výslovného schválení konkrétní sady přes apply_changes nebo v aplikaci. Aktuální vlastník, mcp:write.',
      'networth',
      {},
      async () => null,
    ),
    ...write,
    inputSchema: netWorthProposalSchema,
    async run(args, { tenant, userId }) {
      const id = await proposeNetWorth(tenant, userId, args, 'mcp');
      return getApprovedPreview(tenant, id, { limit: 1 });
    },
  },
];
