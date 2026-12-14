import { catalogSchema, proposeCatalog } from './domain';
import { catalogInventory, catalogReferences } from './read';
import { proposeCatalogUndo } from './undo';
import { getApprovedPreview } from '../mcp/approved-changes';
import { readTool, idSchema, pageProperties, paged, type PageInput } from '../mcp/read-common';
import type { AnyFamilyTool } from '../mcp/tools';
export const CATALOG_TOOLS: readonly AnyFamilyTool[] = [
  readTool<PageInput>(
    'get_category_catalog',
    'Aktuální úplný katalog (nejvýš200) s nativními přesnými kontrolními součty a počty použití. Jen vlastník. Každá kategorie má direction (income/expense/both = použitelnost podle znaménka částky, nastavuje vlastník v UI) a počty kladných/záporných bankovních pohybů; katalog direction nemění ani neodhaduje, nová kategorie má both. Nevrací soukromé bankovní raw payloady.',
    'transactions',
    pageProperties,
    async (a, c) => {
      const r = await catalogInventory(c.tenant);
      return { ...r, categories: paged(r.categories, a), baseline: paged(r.baseline, a) };
    },
  ),
  {
    ...readTool(
      'propose_category_catalog',
      'Vytvoří konkrétní neměnný plán celého katalogu (strom: každá kategorie nejvýš jeden parentId mezi cíli, stejný kind, bez cyklů, nejvýš 5 úrovní, název unikátní pod stejným rodičem) a explicitního old→new mapování (targetId:null vymaže jen kategorii, nikoli type). Zachovává druhy, provenance a přesné nativní součty. Nejvýše200kategorií/300souvisejících rules/100suggestions/500řídicích operací/50000bank+cash referencí, současně4KiBcontext/řádek a10MiBcelkem. Žádné skutečné přesuny ani učení do výslovného schválení této sady. Kolize rozhodnutí/evidence odmítne. Jeden pendingplán na rodinu; starý vlastník výslovně odmítne.',
      'transactions',
      {},
      async (a, c) => {
        const id = await proposeCatalog(c.tenant, c.userId, a);
        return getApprovedPreview(c.tenant, id, { limit: 1 });
      },
    ),
    access: 'write',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: catalogSchema,
  },
  {
    ...readTool<{ changeSetId: string }>(
      'propose_category_catalog_undo',
      'Připraví nový aktuální konkrétní inverse náhled appliedcatalogu z append-only auditu. NIC ještě nevrací; i tato nová sada vyžaduje kontrolu a výslovné potvrzení. Pozdější konfliktní editace/závislosti chrání odmítnutím. Nepovoluje obecný importundo.',
      'transactions',
      { changeSetId: idSchema },
      async (a, c) => {
        const id = await proposeCatalogUndo(c.tenant, c.userId, a.changeSetId);
        return getApprovedPreview(c.tenant, id, { limit: 1 });
      },
      ['changeSetId'],
    ),
    access: 'write',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  readTool<{
    changeSetId: string;
    afterRow?: number;
    limit?: number;
  }>(
    'list_category_catalog_references',
    'Zmrazené konkrétní bank/cash reference katalogového návrhu nebo appliedauditu. Jen vlastník. KeysetnextCursor umožní celý rozsah50000 bezoffset limitu; limit1–100. Bez rawbankJSON. Kontext je maskovaný display-only a není externí oprávnění k zápisu.',
    'transactions',
    {
      changeSetId: idSchema,
      afterRow: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    (a, c) => catalogReferences(c.tenant, a.changeSetId, a),
    ['changeSetId'],
  ),
];
