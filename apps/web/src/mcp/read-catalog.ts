import { categoryPath } from '../transactions';
import { Where } from '../listing';
import type { TenantScope } from '../tenancy';
import { maskAccounts } from './mask';
import {
  readText,
  withTextOmissions,
  idSchema,
  minor,
  paged,
  pagination,
  pageProperties,
  readTool,
  RECURRENCES,
  TYPES,
  type PageInput,
} from './read-common';

type Row = Record<string, string | number | null>;
async function rows(
  tenant: TenantScope,
  select: string,
  table: string,
  w: Where,
  order: string,
  args: PageInput,
) {
  const { limit, offset } = pagination(args);
  return (
    await tenant
      .prepare(
        `SELECT ${select} FROM ${table} WHERE tenant_id = ?1${w.sql()} ORDER BY ${order} LIMIT ?${w.params.length + 2} OFFSET ?${w.params.length + 3}`,
        ...w.params,
        limit + 1,
        offset,
      )
      .all<Row>()
  ).results;
}
export const listAccounts = readTool<
  PageInput & { active?: boolean; tracked?: boolean; kind?: string }
>(
  'list_accounts',
  'Účty pro filtry pohybů. active=true znamená neuzavřené, false uzavřené, vynecháno všechny. Čísla účtů/IBAN jsou maskované a pouze pro zobrazení.',
  'transactions',
  {
    ...pageProperties,
    active: { type: 'boolean' },
    tracked: { type: 'boolean' },
    kind: {
      type: 'string',
      enum: ['current', 'savings', 'credit_card', 'investment', 'loan', 'cash', 'other'],
    },
  },
  async (args, { tenant }) => {
    const w = new Where();
    if (args.active !== undefined) w.raw(`closed_at IS ${args.active ? '' : 'NOT '}NULL`);
    if (args.tracked !== undefined) w.add((p) => `tracked = ${p}`, Number(args.tracked));
    if (args.kind) w.add((p) => `kind = ${p}`, args.kind);
    return {
      ...paged(
        (
          await rows(
            tenant,
            `${['id', 'name', 'bank_code', 'number', 'iban', 'kind', 'currency', 'owner_person_id', 'opened_at', 'closed_at'].map((col) => readText(col)).join(', ')}, tracked`,
            'accounts',
            w,
            'accounts.name, accounts.id',
            args,
          )
        ).map(withTextOmissions),
        args,
      ),
      accountIdentifiersDisplayOnly: true,
    };
  },
);

export const listPersons = readTool<PageInput & { active?: boolean }>(
  'list_persons',
  'Osoby pro filtry pohybů. active=true výchozí; false archivované. Nevrací uživatelská ID ani e-maily.',
  'transactions',
  { ...pageProperties, active: { type: 'boolean' } },
  async (args, { tenant }) => {
    const w = new Where();
    w.add((p) => `active = ${p}`, Number(args.active ?? true));
    return paged(
      (
        await rows(
          tenant,
          `${['id', 'name'].map((col) => readText(col)).join(', ')}, active`,
          'persons',
          w,
          'persons.name, persons.id',
          args,
        )
      ).map(withTextOmissions),
      args,
    );
  },
);

export const listCategories = readTool<PageInput & { archived?: boolean; kind?: string }>(
  'list_categories',
  'Kategorie s parent_id (nejvýš jeden rodič, strom do hloubky 5) a štítkem s celou cestou Nadřazená › … › Kategorie jako v UI. direction je použitelnost podle znaménka částky: income jen kladné, expense jen záporné, both obojí i nulu; nezávisí na kind. archived=false výchozí. parent_id umožňuje sestavit celý strom ze stránek; ID jsou pro filtry, štítek jen pro zobrazení.',
  'transactions',
  {
    ...pageProperties,
    archived: { type: 'boolean' },
    kind: { type: 'string', enum: ['income', 'expense', 'transfer', 'investment'] },
  },
  async (args, { tenant }) => {
    const w = new Where();
    w.add((p) => `archived = ${p}`, Number(args.archived ?? false));
    if (args.kind) w.add((p) => `kind = ${p}`, args.kind);
    const items = (
      await rows(
        tenant,
        `${['id', 'parent_id', 'name', 'kind'].map((col) => readText(col)).join(', ')}, sort, archived, direction,
      ${readText('(SELECT p.name FROM categories p WHERE p.tenant_id = ?1 AND p.id = categories.parent_id)', 'parent_name')}`,
        'categories',
        w,
        'categories.sort, categories.name, categories.id',
        args,
      )
    ).map(withTextOmissions);
    const tree = new Map(
      (
        await tenant
          .prepare('SELECT id, name, parent_id FROM categories WHERE tenant_id = ?1 LIMIT 1001')
          .all<{ id: string; name: string; parent_id: string | null }>()
      ).results.map((c) => [c.id, c]),
    );
    return paged(
      items.map((r) => ({
        ...r,
        label: r.omittedFields.some((key) => key === 'name' || key === 'parent_name')
          ? null
          : categoryPath(String(r.id), tree) || r.name,
        omittedFields: r.omittedFields.some((key) => key === 'name' || key === 'parent_name')
          ? [...r.omittedFields, 'label']
          : r.omittedFields,
      })),
      args,
    );
  },
);

const CONDITIONS = new Set([
  'counterparty',
  'counterpartyExact',
  'counterpartyAccount',
  'vs',
  'keyword',
  'pattern',
  'kind',
  'bankCategory',
  'amountMin',
  'amountMax',
  'accountId',
  'direction',
]);
const ACTIONS = new Set(['categoryId', 'type', 'personId', 'recurrence']);
export function parseRuleJson(conditions: string, actions: string) {
  try {
    if (conditions.length > 8192 || actions.length > 8192) return null;
    const c: unknown = JSON.parse(conditions);
    const a: unknown = JSON.parse(actions);
    const object = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === 'object' && !Array.isArray(v);
    if (!object(c) || !object(a) || !Object.keys(c).length || !Object.keys(a).length) return null;
    for (const [k, v] of Object.entries(c)) {
      if (!CONDITIONS.has(k)) return null;
      if (k === 'amountMin' || k === 'amountMax') {
        if (typeof v !== 'number' || !Number.isSafeInteger(v)) return null;
      } else if (typeof v !== 'string' || !v.trim() || v.length > 1000) return null;
      if (k === 'accountId' && typeof v === 'string' && Array.from(v).length > 160) return null;
      if (k === 'direction' && v !== 'in' && v !== 'out') return null;
    }
    for (const [k, v] of Object.entries(a)) {
      if (!ACTIONS.has(k) || typeof v !== 'string' || !v || v.length > 1000) return null;
      if ((k === 'categoryId' || k === 'personId') && Array.from(v).length > 160) return null;
      if (k === 'type' && !(TYPES as readonly string[]).includes(v)) return null;
      if (k === 'recurrence' && !(RECURRENCES as readonly string[]).includes(v)) return null;
    }
    return { conditions: c, actions: a };
  } catch {
    return null;
  }
}
function rule(row: Row) {
  const parsed = parseRuleJson(String(row.conditions), String(row.actions));
  const safe = parsed ? maskAccounts(parsed) : null;
  const fields = Object.fromEntries(
    Object.entries(row).filter(([key]) => key !== 'conditions' && key !== 'actions'),
  );
  return {
    ...withTextOmissions(fields),
    ...parsed,
    dataValid: parsed !== null,
    redacted: parsed !== null && JSON.stringify(parsed) !== JSON.stringify(safe),
    displayOnly: true,
  };
}
export const listRules = readTool<PageInput & { enabled?: boolean }>(
  'list_rules',
  'Klasifikační pravidla v pořadí priority a vytvoření, včetně enabled/hits/learned. Podmínky a akce jsou maskované display-only; nepoužívat jako plnou náhradu původního pravidla. Vadná data: dataValid=false.',
  'transactions',
  { ...pageProperties, enabled: { type: 'boolean' } },
  async (args, { tenant }) => {
    const w = new Where();
    if (args.enabled !== undefined) w.add((p) => `enabled = ${p}`, Number(args.enabled));
    return paged(
      (
        await rows(
          tenant,
          `${['id', 'name', 'last_matched_at', 'created_at'].map((col) => readText(col)).join(', ')}, priority, enabled, hits, learned, substr(conditions, 1, 8193) AS conditions, substr(actions, 1, 8193) AS actions`,
          'rules',
          w,
          'rules.priority, rules.created_at, rules.id',
          args,
        )
      ).map(rule),
      args,
    );
  },
);
export const listRuleSuggestions = readTool<
  PageInput & { status?: 'pending' | 'accepted' | 'rejected'; ruleId?: string }
>(
  'list_rule_suggestions',
  'Návrhy pravidel: výchozí pending. Bez původních pohybů, origin ID a evidence; jen podmínky/akce, stav a počet potvrzení. Maskovaný display-only výstup.',
  'transactions',
  {
    ...pageProperties,
    status: { type: 'string', enum: ['pending', 'accepted', 'rejected'] },
    ruleId: idSchema,
  },
  async (args, { tenant }) => {
    const w = new Where();
    w.add((p) => `status = ${p}`, args.status ?? 'pending');
    if (args.ruleId) w.add((p) => `rule_id = ${p}`, args.ruleId);
    const items = await rows(
      tenant,
      `${['id', 'status', 'rule_id', 'created_at'].map((col) => readText(col)).join(', ')}, confirmations, substr(conditions, 1, 8193) AS conditions, substr(actions, 1, 8193) AS actions`,
      'rule_suggestions',
      w,
      'rule_suggestions.created_at DESC, rule_suggestions.id',
      args,
    );
    return paged(
      items.map((r) => rule({ ...r, confirmations: minor(Number(r.confirmations)) })),
      args,
    );
  },
);
