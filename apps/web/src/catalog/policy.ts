export const CATALOG_POLICY = 'mcp_category_catalog_v1' as const;
export const CATALOG_ENTITIES = [
  'categories',
  'category_roles',
  'rules',
  'rule_suggestions',
] as const;
export type CatalogMap = { sourceId: string; targetId: string | null };
export type CatalogTotal = {
  entity: string;
  currency: string;
  type: string | null;
  categoryId: string | null;
  count: number;
  amountMinorText: string;
};
export type CatalogDraft = {
  revision: number;
  mapping: CatalogMap[];
  preCount: number;
  bulkCount: number;
  contextBytes: number;
  baseline: CatalogTotal[];
  expected: CatalogTotal[];
  undoOf?: string;
};
