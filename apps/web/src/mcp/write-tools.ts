import { fromJsonSchema } from '@modelcontextprotocol/server';
import {
  decideApproved,
  getApprovedPreview,
  listApprovedSets,
  proposeApproved,
} from './approved-changes';
import { CHANGE_SET_VIEW_URI } from './change-set-view';
import { idSchema, pageProperties, readTool, type PageInput } from './read-common';
import { proposalSchema } from './write-validation';
import type { AnyFamilyTool } from './tools';

const preview: AnyFamilyTool = {
  ...readTool<PageInput & { changeSetId: string }>(
    'get_change_set',
    'Konkrétní neměnný náhled schvalované MCP sady: před/po, důvod, autor, stav a auditní počet. Pouze aktuální vlastník. Výstup je maskovaný display-only; nepoužívat jako plnou náhradu pravidla. Klient s MCP Apps ukáže náhled, ve kterém uživatel může klasifikační sadu sám schválit nebo odmítnout; pak apply_changes nevolejte znovu.',
    'transactions',
    { ...pageProperties, changeSetId: idSchema },
    (args, { tenant }) => getApprovedPreview(tenant, args.changeSetId, args),
    ['changeSetId'],
  ),
  policyModule: true,
  viewUri: CHANGE_SET_VIEW_URI,
};
const list: AnyFamilyTool = {
  ...readTool<PageInput & { status?: string }>(
    'list_change_sets',
    'Schvalované sady klasifikace, ručních pravidel, dokladů a investiční evidence. Pouze aktuální vlastník, žádné nepodporované importy nebo starší sady bez bezpečného náhledu.',
    'transactions',
    {
      ...pageProperties,
      status: { type: 'string', enum: ['proposed', 'applied', 'rejected', 'reverted'] },
    },
    (args, { tenant }) => listApprovedSets(tenant, args),
  ),
  policyModule: true,
};
const propose: AnyFamilyTool = {
  ...readTool(
    'propose_changes',
    'Navrhne 1–500 klasifikací nebo vytvoření/dílčí úpravy ručních pravidel; obchodní data ani učení se zatím nemění. Vraťte uživateli náhled a vyžádejte výslovné schválení konkrétní sady. Pravidlové JSON patche: null odstraní klíč, neuvedené klíče se zachovají. Priorita −1000000 až1000000 ponechává rezervu pro učení. Kategorie musí sedět ke znaménku částky podle direction z list_categories (income kladné, expense záporné, both i nula); pravidlo musí podmínkami připouštět aspoň jednu vhodnou částku. Nekompatibilní návrh se odmítne, apply ho znovu kontroluje. Vyžaduje mcp:write a aktuálního vlastníka.',
    'transactions',
    {},
    async () => null,
  ),
  access: 'write',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: proposalSchema,
  async run(args, { tenant, userId }) {
    const id = await proposeApproved(tenant, userId, args);
    return getApprovedPreview(tenant, id, { limit: 1 });
  },
};
const actions = (['apply', 'reject', 'revert'] as const).map((action): AnyFamilyTool => ({
  ...readTool<{ changeSetId: string }>(
    `${action === 'apply' ? 'apply' : action === 'reject' ? 'reject' : 'revert'}_changes`,
    action === 'apply'
      ? 'Provede konkrétní schválenou sadu. Klient MUSÍ nejdřív ukázat náhled a získat výslovné uživatelovo potvrzení této konkrétní changeSetId. Nikdy automaticky po propose_changes ani na základě OAuth souhlasu. Modelový boolean není důkaz souhlasu. Změněný kontext nebo opakování bezpečně odmítne.'
      : action === 'reject'
        ? 'Odmítne konkrétní navrženou sadu po výslovném rozhodnutí uživatele. Obchodní data se nemění.'
        : 'Vrátí konkrétní provedenou MCP sadu až po výslovném uživatelském potvrzení. Pozdější konfliktní změny ochrání odmítnutím. Nikdy automaticky a nikdy libovolný bankovní import. U katalogu připraví pouze novou inverse sadu proposedRevertId, která vyžaduje další výslovné potvrzení; původní katalog zatím nevrací.',
    'transactions',
    { changeSetId: idSchema },
    async () => null,
    ['changeSetId'],
  ),
  access: 'write',
  approval: true,
  policyModule: true,
  inputSchema: fromJsonSchema<{ changeSetId: string }>({
    type: 'object',
    additionalProperties: false,
    properties: { changeSetId: idSchema },
    required: ['changeSetId'],
  }),
  annotations: {
    destructiveHint: action !== 'reject',
    idempotentHint: false,
    openWorldHint: false,
  },
  run: (args, { tenant, userId }) =>
    decideApproved(tenant, (args as { changeSetId: string }).changeSetId, userId, action),
}));
export const WRITE_TOOLS: readonly AnyFamilyTool[] = [propose, list, preview, ...actions];
