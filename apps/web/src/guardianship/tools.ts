import { getApprovedPreview } from '../mcp/approved-changes';
import { dateSchema, readTool } from '../mcp/read-common';
import { ToolError, type AnyFamilyTool } from '../mcp/tools';
import { pragueDate } from '../recurrence/run';
import { proposeGuardianship } from './domain';
import { loadReport, loadSettings, requireGuardianshipOwner, resolveAsOf } from './read';
import { guardianshipProposalSchema } from './schema';

export const DRAFT_NOTICE =
  'Podklad – návrh k přepsání. Není ověřeným soudním formulářem ani podaným vyúčtováním; nic se neodesílá.';

const write = {
  access: 'write' as const,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

export const GUARDIANSHIP_TOOLS: readonly AnyFamilyTool[] = [
  readTool<{ year: number; asOf?: string }>(
    'get_guardianship_report',
    'Podklad k ročnímu vyúčtování opatrovnictví za rok (jen aktuální vlastník rodiny se zapnutým opatrovnictvím). Doložené počáteční a konečné zůstatky z výpisů a kontrola návaznosti po účtech a měsících, příjmy a výdaje podle řádků potvrzených vlastníkem (vlastní převody vyloučené), náklady hrazené opatrovníkem s proplacením k datu asOf, dorovnání skutečnými pohyby, slovní části vyplněné vlastníkem a výčet mezer (gaps; blocking = neúplné). Částky v nejmenších jednotkách po měnách; czkMinor jen kurzem ČNB ke dni pohybu, null = neznámé. Neznámé není nula. Jen podklad k přepsání, ne soudní formulář.',
    'transactions',
    { year: { type: 'integer', minimum: 1900, maximum: 9999 }, asOf: dateSchema },
    async (args, { tenant }) => {
      requireGuardianshipOwner(tenant);
      const settings = await loadSettings(tenant);
      if (!settings?.enabled) throw new ToolError('Opatrovnictví není v této domácnosti zapnuté.');
      const today = pragueDate();
      const asOf = resolveAsOf(args.year, today, args.asOf);
      if (!asOf) throw new ToolError('Rok ještě nezačal.');
      const data = await loadReport(tenant, args.year, asOf, today);
      return {
        notice: DRAFT_NOTICE,
        generatedOn: today,
        units: 'minor_units',
        caseRef: settings.case_ref,
        wardLabel: settings.ward_label,
        ...data.report,
        narratives: data.narratives.map((n) => ({ id: n.id, title: n.title, body: n.body })),
      };
    },
    ['year'],
  ),
  {
    ...readTool(
      'propose_guardianship_changes',
      'Navrhne 1–50 operací opatrovnictví: set_settings (zapnutí, označení pro tisk), set_line (řádek výstupu income/expense), map_category/unmap_category (kategorie stejného druhu na řádek), set_cost (náklad hrazený opatrovníkem: datum, účel, costKind cost/travel, částka a měna, plátce, povinný sourceRef, volitelně documentId z Dokladů a výdajový lineId; cestovní náhrada jen doložená schválená částka, nikdy sazba), remove_cost, link_settlement (skutečný pohyb rodiny jako dorovnání; jeden pohyb jednou, ne vlastní převod), unlink_settlement, allocate (část dorovnání k nákladu ve stejné měně; proplaceno nepřesáhne náklad), unallocate, set_narrative/remove_narrative (slovní část za rok psaná vlastníkem). Odhad ani schválený nárok není platba. Nic se nezmění do výslovného schválení sady přes apply_changes nebo v aplikaci. Aktuální vlastník, mcp:write.',
      'transactions',
      {},
      async () => null,
    ),
    ...write,
    inputSchema: guardianshipProposalSchema,
    async run(args, { tenant, userId }) {
      const id = await proposeGuardianship(tenant, userId, args, 'mcp');
      return getApprovedPreview(tenant, id, { limit: 5 });
    },
  },
];
