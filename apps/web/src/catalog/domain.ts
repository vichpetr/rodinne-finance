import { forwardBudget } from './budget';
import { fromJsonSchema } from '@modelcontextprotocol/server';
import { proposeChanges, type ChangeSnapshot, type Operation, type Row } from '../changes';
import { ToolError } from '../mcp/tools';
import { idSchema } from '../mcp/read-common';
import { opaqueId } from '../mcp/write-validation';
import { transferCategories } from '../pairing';
import { learningIdentity } from '../rule-learning';
import type { TenantScope } from '../tenancy';
import { revision } from './bulk';
import { CATALOG_POLICY, type CatalogMap } from './policy';
import { totals, mappedTotals } from './money';
const MAX_EVIDENCE_LENGTH = 65536;
export const MAX_CATEGORY_DEPTH = 5;
export type Definition = {
  id: string;
  name: string;
  kind: string;
  sort: number;
  parentId?: string | null;
};
export type CatalogInput = { reason: string; categories: Definition[]; mapping: CatalogMap[] };
export const catalogSchema = fromJsonSchema<CatalogInput>({
  type: 'object',
  additionalProperties: false,
  properties: {
    reason: { type: 'string', minLength: 1, maxLength: 1000 },
    categories: {
      type: 'array',
      minItems: 1,
      maxItems: 200,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: idSchema,
          name: { type: 'string', minLength: 1, maxLength: 200 },
          kind: { type: 'string', enum: ['income', 'expense', 'transfer', 'investment'] },
          sort: { type: 'integer', minimum: -1000000, maximum: 1000000 },
          parentId: { anyOf: [idSchema, { type: 'null' }] },
        },
        required: ['id', 'name', 'kind', 'sort'],
      },
    },
    mapping: {
      type: 'array',
      minItems: 0,
      maxItems: 200,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { sourceId: idSchema, targetId: { anyOf: [idSchema, { type: 'null' }] } },
        required: ['sourceId', 'targetId'],
      },
    },
  },
  required: ['reason', 'categories', 'mapping'],
});
export const normalizeCategoryName = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
export const keyName = (value: string) => normalizeCategoryName(value).toLocaleLowerCase('cs');
const canonical = (value: unknown) =>
  JSON.stringify(
    Object.fromEntries(Object.entries(value as object).sort(([a], [b]) => a.localeCompare(b))),
  );
function own(v: unknown): boolean {
  return (
    v === null ||
    typeof v !== 'object' ||
    ((Array.isArray(v) ||
      Object.getPrototypeOf(v) === Object.prototype ||
      Object.getPrototypeOf(v) === null) &&
      Object.entries(v).every(
        ([k, x]) => !['__proto__', 'constructor', 'prototype'].includes(k) && own(x),
      ))
  );
}
export function catalogOwner(scope: TenantScope) {
  scope.require('transactions', 'write');
  if (scope.membership.role !== 'owner')
    throw new ToolError('Katalog smí měnit pouze aktuální vlastník.');
}
const bad = () =>
  new ToolError(
    'Katalog nebo jeho reference se změnily, patří jiné rodině nebo překračují bezpečný rozsah.',
  );
export async function catalogRows(
  scope: TenantScope,
  entity: 'categories' | 'rules' | 'rule_suggestions' | 'category_roles',
  filter?: { ids?: string[]; categoryIds?: string[]; withoutCategory?: boolean },
): Promise<Row[]> {
  const fields = {
    categories: ['id', 'parent_id', 'name', 'kind', 'sort', 'archived'],
    rules: ['id', 'name', 'conditions', 'actions', 'priority', 'enabled', 'learned'],
    rule_suggestions: [
      'id',
      'conditions',
      'actions',
      'origin_transaction_id',
      'confirmations',
      'status',
      'rule_id',
      'evidence',
      'created_at',
    ],
    category_roles: ['id', 'category_id'],
  }[entity];
  const numeric = new Set(['sort', 'archived', 'priority', 'enabled', 'learned', 'confirmations']);
  const texts = fields.filter((c) => !numeric.has(c));
  const max = (c: string) =>
    c === 'conditions' || c === 'actions'
      ? 8192
      : c === 'evidence'
        ? MAX_EVIDENCE_LENGTH
        : c === 'id' || c.endsWith('_id')
          ? 160
          : 1000;
  const limit = { categories: 200, rules: 300, rule_suggestions: 100, category_roles: 2 }[entity];
  const result = await scope
    .prepare(
      `SELECT ${fields.map((c) => (numeric.has(c) ? c : `CASE WHEN length(${c})>${max(c)} THEN NULL ELSE ${c} END AS ${c}`)).join(',')},max(${texts.map((c) => `coalesce(length(${c})>${max(c)},0)`).join(',')},0) AS oversized FROM ${entity} WHERE tenant_id=?1 ${filter?.ids ? 'AND id IN(SELECT value FROM json_each(?3))' : filter?.categoryIds ? `AND (json_extract(actions,'$.categoryId') IN(SELECT value FROM json_each(?3)) ${filter.withoutCategory ? "OR json_extract(actions,'$.categoryId') IS NULL" : ''})` : ''} ORDER BY id LIMIT ?2`,
      limit + 1,
      ...(filter ? [JSON.stringify(filter.ids ?? filter.categoryIds ?? [])] : []),
    )
    .all<Row>();
  if (result.results.length > limit)
    throw new ToolError(
      `Katalog překračuje limit ${limit} souvisejících záznamů ${entity}; rozsah není zkrácen na podmnožinu.`,
    );
  if (result.results.some((r) => r.oversized)) throw bad();
  return result.results.map((r) =>
    Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'oversized')),
  );
}
function snapshot(entity: string, row: Row): ChangeSnapshot {
  return {
    entity,
    id: String(row.id),
    values: Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'id')),
  };
}
function evidence(row: Row): string[] {
  const v = JSON.parse(String(row.evidence));
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw bad();
  return [
    ...new Set(v.length ? v : row.origin_transaction_id ? [String(row.origin_transaction_id)] : []),
  ];
}
export async function proposeCatalog(
  scope: TenantScope,
  userId: string,
  input: unknown,
  source: 'ui' | 'mcp' = 'mcp',
): Promise<string> {
  catalogOwner(scope);
  const epoch = await revision(scope);
  if (!own(input)) throw bad();
  const parsed = await catalogSchema['~standard'].validate(input);
  if (parsed.issues || !parsed.value.reason.trim()) throw new ToolError('Neplatný plán katalogu.');
  const plan = parsed.value;
  const changed = plan.mapping.filter((m) => m.sourceId !== m.targetId);
  const related = [
    ...new Set(changed.flatMap((m) => (m.targetId ? [m.sourceId, m.targetId] : [m.sourceId]))),
  ];
  const data = await Promise.all([
    catalogRows(scope, 'categories'),
    catalogRows(scope, 'rules', { categoryIds: changed.map((m) => m.sourceId) }),
    catalogRows(scope, 'rule_suggestions', {
      categoryIds: related,
      withoutCategory: changed.some((m) => m.targetId === null),
    }),
    catalogRows(scope, 'category_roles'),
    totals(scope),
    transferCategories(scope),
  ]);
  const [old, rules, suggestions, roles, baseline, legacyRoles] = data;
  const current = new Map(old.map((r) => [String(r.id), r])),
    targets = new Map<string, Definition>(),
    names = new Set<string>();
  for (const c of plan.categories) {
    opaqueId(c.id);
    const name = normalizeCategoryName(c.name);
    if (c.parentId) opaqueId(c.parentId);
    const nameKey = JSON.stringify([c.parentId ?? null, keyName(name)]);
    if (!name || targets.has(c.id) || names.has(nameKey))
      throw new ToolError(
        'Cílový katalog má prázdné nebo duplicitní ID či normalizovaný název pod stejnou nadřazenou kategorií.',
      );
    if (current.get(c.id)?.archived === 1)
      throw new ToolError(
        'Archivované ID zůstává historickým zdrojem; pro nový aktivní cíl zvolte nové ID.',
      );
    if (current.has(c.id) && current.get(c.id)!.kind !== c.kind)
      throw new ToolError('Katalogová úprava nemění účetní druh kategorie.');
    targets.set(c.id, { ...c, name, parentId: c.parentId ?? null });
    names.add(nameKey);
  }
  for (const c of targets.values()) {
    if (!c.parentId) continue;
    const parent = targets.get(c.parentId);
    if (!parent)
      throw new ToolError('Nadřazená kategorie musí být jiná aktivní cílová kategorie katalogu.');
    if (parent.kind !== c.kind)
      throw new ToolError('Podkategorie musí mít stejný účetní druh jako nadřazená kategorie.');
    let depth = 1;
    for (let at: Definition | undefined = c; at?.parentId; at = targets.get(at.parentId))
      if (++depth > MAX_CATEGORY_DEPTH || at.parentId === c.id)
        throw new ToolError(
          `Strom kategorií nesmí obsahovat cyklus ani být hlubší než ${MAX_CATEGORY_DEPTH} úrovní.`,
        );
  }
  if (old.length + [...targets.keys()].filter((id) => !current.has(id)).length > 200)
    throw new ToolError(
      'Současné a nové kategorie by dohromady překročily limit 200; katalog ani jeho vrácení by nešlo bezpečně načíst. Použijte existující ID nebo méně nových cílů.',
    );
  const mapping = new Map<string, string | null>();
  for (const m of plan.mapping) {
    opaqueId(m.sourceId);
    if (m.targetId) opaqueId(m.targetId);
    if (
      !current.has(m.sourceId) ||
      mapping.has(m.sourceId) ||
      (m.targetId !== null &&
        !targets.has(m.targetId) &&
        !(m.targetId === m.sourceId && current.get(m.sourceId)?.archived === 1))
    )
      throw bad();
    if (
      m.targetId &&
      targets.has(m.targetId) &&
      current.get(m.sourceId)!.kind !== targets.get(m.targetId)!.kind
    )
      throw new ToolError(
        'Sloučení různých účetních druhů vyžaduje samostatné rozhodnutí; tento plán je nepřepisuje.',
      );
    mapping.set(m.sourceId, m.targetId);
  }
  if (mapping.size !== current.size)
    throw new ToolError(
      'Mapování musí výslovně pokrýt celý současný katalog včetně archivovaných kategorií.',
    );
  for (const c of targets.values())
    if (current.has(c.id) && mapping.get(c.id) !== c.id)
      throw new ToolError(
        'Existující cílové ID musí mapovat samo na sebe; řetězce a cykly nejsou povolené.',
      );
  const pre: Operation[] = [],
    post: Operation[] = [];
  for (const c of targets.values()) {
    const row = current.get(c.id),
      values = { parent_id: null, name: c.name, kind: c.kind, sort: c.sort, archived: 0 };
    pre.push(
      row
        ? { action: 'update', entity: 'categories', id: c.id, values }
        : { action: 'insert', entity: 'categories', values: { id: c.id, ...values } },
    );
  }
  const moved = (row: Row) =>
    !targets.has(String(row.id)) &&
    typeof row.parent_id === 'string' &&
    mapping.has(row.parent_id) &&
    mapping.get(row.parent_id) !== row.parent_id;
  // UNIQUE(tenant_id,parent_id,name) ignores NULL parents, so a colliding child stays at the root.
  const siblings = new Set(
    [...targets.values()]
      .filter((c) => c.parentId)
      .map((c) => JSON.stringify([c.parentId, c.name])),
  );
  for (const row of old)
    if (!targets.has(String(row.id)) && !moved(row) && row.parent_id !== null) {
      const key = JSON.stringify([row.parent_id, row.name]);
      if (!siblings.has(key)) siblings.add(key);
      else
        pre.push({
          action: 'update',
          entity: 'categories',
          id: String(row.id),
          values: { parent_id: null },
        });
    }
  for (const row of old) {
    if (!moved(row)) continue;
    let parent: string | null = mapping.get(String(row.parent_id))!;
    if (parent !== null) {
      const key = JSON.stringify([parent, row.name]);
      if (siblings.has(key)) parent = null;
      else siblings.add(key);
    }
    pre.push({
      action: 'update',
      entity: 'categories',
      id: String(row.id),
      values: { parent_id: parent },
    });
  }
  for (const c of targets.values())
    if (c.parentId)
      pre.push({
        action: 'update',
        entity: 'categories',
        id: c.id,
        values: { parent_id: c.parentId },
      });
  const remapActions = (text: string) => {
    const a: unknown = JSON.parse(text);
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw bad();
    const next = { ...a } as Record<string, unknown>;
    if (typeof next.categoryId === 'string' && mapping.has(next.categoryId)) {
      const target = mapping.get(next.categoryId)!;
      if (target === null) delete next.categoryId;
      else next.categoryId = target;
    }
    if (!Object.keys(next).length)
      throw new ToolError(
        'Odebrání kategorie by vytvořilo pravidlo či návrh bez jediné akce. Rozhodněte o něm samostatně.',
      );
    return next;
  };
  for (const rule of rules) {
    const next = remapActions(String(rule.actions));
    if (canonical(next) !== canonical(JSON.parse(String(rule.actions))))
      post.push({
        action: 'update',
        entity: 'rules',
        id: String(rule.id),
        values: { actions: JSON.stringify(next) },
      });
  }
  const groups = new Map<string, { row: Row; actions: Record<string, unknown> }[]>();
  for (const row of suggestions) {
    const actions = remapActions(String(row.actions)),
      key = canonical(JSON.parse(String(row.conditions))) + ':' + canonical(actions);
    const list = groups.get(key) ?? [];
    list.push({ row, actions });
    groups.set(key, list);
  }
  const finalSuggestionIds = new Set<string>();
  for (const group of groups.values()) {
    const first = group[0]!,
      changed = group.some(
        (x) => canonical(x.actions) !== canonical(JSON.parse(String(x.row.actions))),
      );
    if (!changed) continue;
    if (
      group.length > 1 &&
      group.some(
        (x) =>
          x.row.status !== 'pending' ||
          x.row.rule_id !== null ||
          x.row.confirmations !== evidence(x.row).length,
      )
    )
      throw new ToolError(
        `Kolize návrhů pravidel (${group.map((x) => String(x.row.id)).join(', ')}): stav či důkazy neumožňují jednoznačné sloučení. Změňte mapování nebo nejprve rozhodněte jednotlivé návrhy.`,
      );
    const shouldRekey = group.length > 1 || String(first.row.id).startsWith('learned-');
    const id = shouldRekey
      ? await learningIdentity(
          scope.tenantId,
          JSON.parse(String(first.row.conditions)),
          first.actions,
        )
      : String(first.row.id);
    if (
      finalSuggestionIds.has(id) ||
      suggestions.some((r) => r.id === id && !group.some((x) => x.row.id === r.id))
    )
      throw new ToolError('Canonical identita návrhu koliduje s jiným existujícím návrhem.');
    finalSuggestionIds.add(id);
    if (id === first.row.id && group.length === 1) {
      post.push({
        action: 'update',
        entity: 'rule_suggestions',
        id,
        values: { actions: JSON.stringify(first.actions) },
      });
      continue;
    }
    const existing = group.find((x) => x.row.id === id);
    for (const x of group)
      if (x.row.id !== id)
        post.push({ action: 'delete', entity: 'rule_suggestions', id: String(x.row.id) });
    const { id: discard, ...values } = (existing ?? first).row;
    void discard;
    values.actions = JSON.stringify(first.actions);
    if (group.length > 1) {
      const union = [...new Set(group.flatMap((x) => evidence(x.row)))];
      const merged = JSON.stringify(union);
      if (merged.length > MAX_EVIDENCE_LENGTH)
        throw new ToolError(
          'Sloučené důkazy návrhů pravidel by překročily limit 65 536 znaků; sloučení by nešlo vrátit.',
        );
      values.evidence = merged;
      values.confirmations = union.length;
      values.origin_transaction_id = union[0] ?? null;
      values.created_at = group.map((x) => String(x.row.created_at)).sort()[0]!;
    }
    post.push(
      existing
        ? { action: 'update', entity: 'rule_suggestions', id, values }
        : { action: 'insert', entity: 'rule_suggestions', values: { id, ...values } },
    );
  }
  const inserted = post
    .filter((op) => op.entity === 'rule_suggestions' && op.action === 'insert')
    .flatMap((op) => (op.action === 'insert' ? [String(op.values.id)] : []));
  if (inserted.length) {
    const occupied = await catalogRows(scope, 'rule_suggestions', { ids: inserted });
    if (
      occupied.some(
        (r) =>
          !post.some(
            (op) => op.entity === 'rule_suggestions' && op.action === 'delete' && op.id === r.id,
          ),
      )
    )
      throw new ToolError('Canonical identita koliduje s jiným existujícím návrhem.');
  }
  const resolve = (id: string | null) =>
    id ? (mapping.get(id) ?? (mapping.has(id) ? null : id)) : null;
  const tracked = resolve(legacyRoles.tracked),
    untracked = resolve(legacyRoles.untracked);
  if (
    (legacyRoles.tracked && !tracked) ||
    (legacyRoles.untracked && !untracked) ||
    (legacyRoles.tracked !== legacyRoles.untracked && tracked === untracked)
  )
    throw new ToolError(
      'Odlišné role sledovaných a nesledovaných vlastních převodů nelze odstranit či sloučit.',
    );
  for (const [id, category_id] of [
    ['tracked', tracked],
    ['untracked', untracked],
  ] as const) {
    const row = roles.find((r) => r.id === id);
    if (category_id === null) {
      if (row) post.push({ action: 'delete', entity: 'category_roles', id });
      continue;
    }
    post.push(
      row
        ? { action: 'update', entity: 'category_roles', id, values: { category_id } }
        : { action: 'insert', entity: 'category_roles', values: { id, category_id } },
    );
  }
  for (const row of old)
    if (!targets.has(String(row.id)) && row.archived !== 1)
      post.push({
        action: 'update',
        entity: 'categories',
        id: String(row.id),
        values: { archived: 1 },
      });
  const ops = [...pre, ...post];
  if (ops.length > 500)
    throw new ToolError(
      'Katalog vyžaduje více než 500 řídicích operací; rozdělte věcné rozhodnutí. Limit běžných operací se nemění.',
    );
  const bulkCount = baseline
    .filter(
      (r) =>
        r.categoryId !== null &&
        mapping.has(r.categoryId) &&
        mapping.get(r.categoryId) !== r.categoryId,
    )
    .reduce((n, r) => n + r.count, 0);
  if (bulkCount > 50000)
    throw new ToolError(
      'Plán mění více než 50 000 bankovních a hotovostních referencí dohromady. Žádná podmnožina se nepřesune.',
    );
  const contextBytes = await forwardBudget(scope, plan.mapping);
  return proposeChanges(
    scope,
    { source, userId, description: plan.reason },
    ops,
    [
      ...old.map((r) => snapshot('categories', r)),
      ...rules.map((r) => snapshot('rules', r)),
      ...suggestions.map((r) => snapshot('rule_suggestions', r)),
      ...roles.map((r) => snapshot('category_roles', r)),
    ],
    CATALOG_POLICY,
    {
      revision: epoch,
      mapping: plan.mapping,
      preCount: pre.length,
      bulkCount,
      contextBytes,
      baseline,
      expected: mappedTotals(baseline, plan.mapping),
    },
  );
}
