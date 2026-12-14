import {
  applyProposed,
  CategoryDirectionError,
  ChangeError,
  DerivedPersonError,
  proposeChanges,
  rejectProposed,
  type Operation,
} from './changes';
import { escape } from './layout';
import { APPROVAL_POLICY, proposeApproved, requireOwner } from './mcp/approved-changes';
import { RECURRENCES, TYPES } from './mcp/read-common';
import { ToolError } from './mcp/tools';
import type { RulePatch } from './mcp/write-validation';
import { normalizeRuleText, RULE_PERSON_ERROR } from './rules';
import type { TenantScope } from './tenancy';
import { categoryOptions, typeForCategory } from './transactions';

type Json = Record<string, unknown>;

export type RuleView = {
  id: string;
  name: string;
  priority: number;
  conditions: Json;
  actions: Json;
  learned: boolean;
  used: number;
};

export type RuleNames = {
  accounts: Map<string, string>;
  categories: Map<string, { label: string; archived: boolean }>;
};

export const TYPE_LABELS: Record<(typeof TYPES)[number], string> = {
  income: 'Příjem',
  expense: 'Výdaj',
  internal_transfer: 'Vlastní převod',
  investment: 'Investice',
  extraordinary: 'Mimořádný pohyb',
  tenant_transfer: 'Převod mezi rodinami',
};
export const RECURRENCE_LABELS: Record<(typeof RECURRENCES)[number], string> = {
  one_off: 'Jednorázově',
  monthly: 'Měsíčně',
  quarterly: 'Čtvrtletně',
  yearly: 'Ročně',
  irregular: 'Nepravidelně',
};

/** Textové podmínky formuláře; `pattern` (regulární výraz) se formulářem zadat ani změnit nedá. */
export const TEXT_CONDITIONS = [
  ['counterparty', 'Protistrana obsahuje'],
  ['counterpartyExact', 'Protistrana je přesně'],
  ['counterpartyAccount', 'Protiúčet'],
  ['vs', 'Variabilní symbol'],
  ['keyword', 'Protistrana nebo zpráva obsahuje'],
  ['kind', 'Druh pohybu podle banky'],
  ['bankCategory', 'Kategorie podle banky'],
] as const;
const FORM_CONDITIONS = [
  ...TEXT_CONDITIONS.map(([key]) => key),
  'amountMin',
  'amountMax',
  'accountId',
  'direction',
] as const;
const FORM_ACTIONS = ['categoryId', 'type', 'recurrence'] as const;

export class RuleNotFound extends Error {}

function parseJson(value: string): Json {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : {};
  } catch {
    return {};
  }
}

/** Aktivní pravidla v pořadí, v jakém je používá klasifikace. */
export async function listRules(scope: TenantScope): Promise<RuleView[]> {
  const [rules, used] = await scope.batch([
    scope.prepare(
      `SELECT r.id, r.name, r.priority, r.conditions, r.actions,
        (r.learned = 1 OR EXISTS (SELECT 1 FROM rule_suggestions s WHERE s.tenant_id = r.tenant_id AND s.rule_id = r.id)) AS learned
       FROM rules r WHERE r.tenant_id = ?1 AND r.enabled = 1 ORDER BY r.priority, r.created_at, r.id`,
    ),
    // Pohyby, které pravidlo zařadilo a člověk je od té doby nepřeřadil (ruční oprava rule_id vynuluje).
    scope.prepare(
      `SELECT rule_id, COUNT(*) AS n FROM transactions
       WHERE tenant_id = ?1 AND classified_by = 'rule' AND rule_id IS NOT NULL GROUP BY rule_id`,
    ),
  ]);
  const counts = new Map(
    (used!.results as { rule_id: string; n: number }[]).map((r) => [r.rule_id, r.n]),
  );
  return (
    rules!.results as {
      id: string;
      name: string;
      priority: number;
      conditions: string;
      actions: string;
      learned: number;
    }[]
  ).map((r) => ({
    id: r.id,
    name: r.name,
    priority: r.priority,
    conditions: parseJson(r.conditions),
    actions: parseJson(r.actions),
    learned: r.learned === 1,
    used: counts.get(r.id) ?? 0,
  }));
}

export async function loadRule(scope: TenantScope, id: string): Promise<RuleView> {
  const row = await scope
    .prepare(
      `SELECT r.id, r.name, r.priority, r.conditions, r.actions,
        (r.learned = 1 OR EXISTS (SELECT 1 FROM rule_suggestions s WHERE s.tenant_id = r.tenant_id AND s.rule_id = r.id)) AS learned
       FROM rules r WHERE r.tenant_id = ?1 AND r.id = ?2 AND r.enabled = 1`,
      id,
    )
    .first<{
      id: string;
      name: string;
      priority: number;
      conditions: string;
      actions: string;
      learned: number;
    }>();
  if (!row) throw new RuleNotFound();
  return {
    id: row.id,
    name: row.name,
    priority: row.priority,
    conditions: parseJson(row.conditions),
    actions: parseJson(row.actions),
    learned: row.learned === 1,
    used: 0,
  };
}

export async function ruleNames(scope: TenantScope): Promise<RuleNames> {
  const [accounts, categories] = await Promise.all([
    scope
      .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1')
      .all<{ id: string; name: string }>(),
    categoryOptions(scope, true),
  ]);
  return {
    accounts: new Map(accounts.results.map((a) => [a.id, a.name])),
    categories: new Map(
      categories.map((c) => [
        c.id,
        { label: c.label.replace(/ \(archivovaná\)$/, ''), archived: c.archived === true },
      ]),
    ),
  };
}

export function formatMinor(value: number): string {
  const abs = Math.abs(value);
  return `${value < 0 ? '−' : ''}${Math.trunc(abs / 100).toLocaleString('cs-CZ')},${String(abs % 100).padStart(2, '0')}`;
}

const quoted = (v: unknown) => `„${String(v)}“`;

/** Čitelný popis podmínek („Když …“); vrací escapované HTML. */
export function describeConditions(conditions: Json, names: RuleNames): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(conditions)) {
    switch (key) {
      case 'counterparty':
        parts.push(`protistrana obsahuje ${quoted(value)}`);
        break;
      case 'counterpartyExact':
        parts.push(`protistrana je ${quoted(value)}`);
        break;
      case 'counterpartyAccount':
        parts.push(`protiúčet je ${String(value)}`);
        break;
      case 'vs':
        parts.push(`VS je ${String(value)}`);
        break;
      case 'keyword':
        parts.push(`text obsahuje ${quoted(value)}`);
        break;
      case 'pattern':
        parts.push(`odpovídá vzoru /${String(value)}/`);
        break;
      case 'kind':
        parts.push(`druh pohybu je ${quoted(value)}`);
        break;
      case 'bankCategory':
        parts.push(`kategorie banky je ${quoted(value)}`);
        break;
      case 'amountMin':
        parts.push(`částka od ${typeof value === 'number' ? formatMinor(value) : String(value)}`);
        break;
      case 'amountMax':
        parts.push(`částka do ${typeof value === 'number' ? formatMinor(value) : String(value)}`);
        break;
      case 'accountId':
        parts.push(`účet ${names.accounts.get(String(value)) ?? 'neznámý účet'}`);
        break;
      case 'direction':
        parts.push(value === 'in' ? 'směr příjem' : value === 'out' ? 'směr výdaj' : 'směr ?');
        break;
      default:
        parts.push(`${key}: ${String(value)}`);
    }
  }
  if (!parts.length) return '<span class="muted">bez podmínek</span>';
  const text = parts.join(' a ');
  return escape(text.charAt(0).toLocaleUpperCase('cs-CZ') + text.slice(1));
}

/** Čitelný popis zařazení („Zařadit do“); vrací escapované HTML. */
export function describeActions(actions: Json, names: RuleNames): string {
  const lines: string[] = [];
  const category = actions.categoryId;
  if (typeof category === 'string') {
    const c = names.categories.get(category);
    lines.push(
      c
        ? `<strong>${escape(c.label)}</strong>${c.archived ? ' <span class="muted">(archivovaná, nepoužije se)</span>' : ''}`
        : '<span class="muted">neznámá kategorie</span>',
    );
  }
  const extra: string[] = [];
  if (typeof actions.type === 'string')
    extra.push(TYPE_LABELS[actions.type as keyof typeof TYPE_LABELS] ?? actions.type);
  if (typeof actions.recurrence === 'string')
    extra.push(
      RECURRENCE_LABELS[actions.recurrence as keyof typeof RECURRENCE_LABELS] ?? actions.recurrence,
    );
  if (extra.length) lines.push(`<span class="muted">${escape(extra.join(' · '))}</span>`);
  if (Object.hasOwn(actions, 'personId'))
    lines.push('<span class="muted">starší nastavení osoby (ignoruje se)</span>');
  return lines.join('<br>') || '<span class="muted">nic</span>';
}

/** Text, ve kterém hledá filtr stránky: název, podmínky i cíl bez diakritiky. */
export function searchText(rule: RuleView, names: RuleNames): string {
  const category =
    typeof rule.actions.categoryId === 'string'
      ? (names.categories.get(rule.actions.categoryId)?.label ?? '')
      : '';
  const plain = (html: string) =>
    html.replace(/<[^>]*>/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  return normalizeRuleText(
    [
      rule.name,
      plain(describeConditions(rule.conditions, names)),
      category,
      plain(describeActions(rule.actions, names)),
    ].join(' '),
  );
}

/** Hodnoty formuláře z uloženého pravidla. */
export function formValues(rule: RuleView): Record<string, string> {
  const values: Record<string, string> = {
    name: rule.name,
    priority: String(rule.priority),
  };
  for (const key of FORM_CONDITIONS) {
    const v = rule.conditions[key];
    if (v === undefined) continue;
    values[key] =
      (key === 'amountMin' || key === 'amountMax') && typeof v === 'number'
        ? formatMinor(v).replace('−', '-').replace(/\s/g, '')
        : String(v);
  }
  for (const key of FORM_ACTIONS) {
    const v = rule.actions[key];
    if (typeof v === 'string') values[key] = v;
  }
  return values;
}

/** Částka v jednotkách měny („-1 500,50“) na nejmenší jednotky (haléře). */
export function parseAmount(raw: string, label: string): number {
  const text = raw.replace(/\s/g, '').replace('−', '-').replace(',', '.');
  const m = /^(-?)(\d{1,13})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new ToolError(`${label}: zadejte číslo, nejvýš se dvěma desetinnými místy.`);
  const minor = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' ? -minor : minor;
}

type FormInput = {
  name: string;
  priority: number | undefined;
  conditions: Record<string, string | number>;
  actions: Record<string, string>;
  removePattern: boolean;
  pattern: string | undefined;
};

/** Přečte formulář a odmítne pole, která UI pravidlu nastavit nedovolí (osoba, nový vzor). */
export function readForm(body: Record<string, unknown>): FormInput {
  for (const key of Object.keys(body))
    if (/person|osoba/i.test(key)) throw new ToolError(RULE_PERSON_ERROR);
  const text = (key: string) => {
    const v = body[key];
    return typeof v === 'string' ? v.trim() : '';
  };
  const conditions: Record<string, string | number> = {};
  for (const [key] of TEXT_CONDITIONS) if (text(key)) conditions[key] = text(key);
  if (text('amountMin')) conditions.amountMin = parseAmount(text('amountMin'), 'Částka od');
  if (text('amountMax')) conditions.amountMax = parseAmount(text('amountMax'), 'Částka do');
  if (text('accountId')) conditions.accountId = text('accountId');
  if (text('direction')) {
    if (text('direction') !== 'in' && text('direction') !== 'out')
      throw new ToolError('Neznámý směr pohybu.');
    conditions.direction = text('direction');
  }
  const actions: Record<string, string> = {};
  for (const key of FORM_ACTIONS) if (text(key)) actions[key] = text(key);
  let priority: number | undefined;
  if (text('priority')) {
    priority = Number(text('priority'));
    if (!Number.isInteger(priority) || Math.abs(priority) > 1000000)
      throw new ToolError('Priorita musí být celé číslo od −1 000 000 do 1 000 000.');
  }
  const name = text('name');
  if (Array.from(name).length > 200) throw new ToolError('Název může mít nejvýš 200 znaků.');
  return {
    name,
    priority,
    conditions,
    actions,
    removePattern: body.odebrat_vzor === '1',
    pattern: typeof body.pattern === 'string' ? body.pattern : undefined,
  };
}

const PATTERN_ERROR =
  'Vzor (regulární výraz) nejde v aplikaci zadat ani změnit. Použijte jiné podmínky; stávající vzor lze ponechat nebo odebrat.';

async function applyOrReject(scope: TenantScope, id: string, userId: string): Promise<void> {
  try {
    await applyProposed(scope, id, userId);
  } catch (error) {
    await rejectProposed(scope, id, userId).catch(() => undefined);
    throw error;
  }
}

function friendly(error: unknown): unknown {
  if (error instanceof CategoryDirectionError) return new ToolError(error.message);
  if (error instanceof DerivedPersonError) return new ToolError(RULE_PERSON_ERROR);
  if (
    error instanceof ChangeError ||
    (error instanceof Error && /constraint|changed since/i.test(error.message))
  )
    return new ToolError(
      'Pravidlo se mezitím změnilo nebo na něj odkazují jiná data. Obnovte stránku a zkuste to znovu; nic se nezměnilo.',
    );
  return error;
}

/** Stejná aplikační logika jako schvalované MCP zápisy (validace, směr, review), jen hned potvrzená vlastníkem. */
async function proposeAndApply(scope: TenantScope, userId: string, input: unknown) {
  const id = await proposeApproved(scope, userId, input, 'ui');
  try {
    await applyOrReject(scope, id, userId);
  } catch (error) {
    throw friendly(error);
  }
  return id;
}

export async function createRule(
  scope: TenantScope,
  userId: string,
  form: FormInput,
  names: RuleNames,
): Promise<string> {
  requireOwner(scope);
  scope.require('transactions', 'write');
  if (form.pattern !== undefined) throw new ToolError(PATTERN_ERROR);
  if (!Object.keys(form.conditions).length)
    throw new ToolError('Pravidlo potřebuje aspoň jednu podmínku.');
  if (!Object.keys(form.actions).length)
    throw new ToolError('Vyberte, kam pravidlo pohyb zařadí (kategorii, typ nebo pravidelnost).');
  return proposeAndApply(scope, userId, {
    reason: `Nové pravidlo: ${plainDescription(form.conditions, names)}`,
    operations: [
      {
        kind: 'create_rule',
        name: form.name || 'Ruční pravidlo',
        ...(form.priority !== undefined ? { priority: form.priority } : {}),
        conditions: form.conditions,
        actions: form.actions,
      },
    ],
  });
}

/**
 * Úprava ručního pravidla jako dílčí patch: měnit se smí jen pole formuláře, ostatní
 * (např. stávající vzor) se zachová. Vrací null, když se nic nezměnilo.
 */
export async function updateRule(
  scope: TenantScope,
  userId: string,
  rule: RuleView,
  form: FormInput,
  names: RuleNames,
): Promise<string | null> {
  requireOwner(scope);
  scope.require('transactions', 'write');
  if (rule.learned) throw new ToolError('Naučené pravidlo nejde upravit, jen smazat.');
  if (form.pattern !== undefined && form.pattern !== rule.conditions.pattern)
    throw new ToolError(PATTERN_ERROR);
  const changes: RulePatch = {};
  if (!form.name) throw new ToolError('Název pravidla je povinný.');
  if (form.name !== rule.name) changes.name = form.name;
  if (form.priority === undefined) throw new ToolError('Priorita je povinná.');
  if (form.priority !== rule.priority) changes.priority = form.priority;
  const conditionsPatch: Record<string, string | number | null> = {};
  for (const key of FORM_CONDITIONS) {
    const next = form.conditions[key];
    const previous = rule.conditions[key];
    if (next === undefined) {
      if (previous !== undefined) conditionsPatch[key] = null;
    } else if (next !== previous) conditionsPatch[key] = next;
  }
  if (form.removePattern && rule.conditions.pattern !== undefined) conditionsPatch.pattern = null;
  const actionsPatch: Record<string, string | null> = {};
  for (const key of ['categoryId', 'recurrence'] as const) {
    const next = form.actions[key];
    const previous = rule.actions[key];
    if (next === undefined) {
      if (previous !== undefined) actionsPatch[key] = null;
    } else if (next !== previous) actionsPatch[key] = next;
  }
  // Prázdný typ = podle kategorie: u změněné kategorie ho dopočítá sdílená logika, u stejné
  // kategorie se výslovný typ nahradí výchozím typem kategorie.
  if (form.actions.type !== undefined) {
    if (form.actions.type !== rule.actions.type) actionsPatch.type = form.actions.type;
  } else if (!form.actions.categoryId) {
    if (rule.actions.type !== undefined) actionsPatch.type = null;
  } else if (
    form.actions.categoryId === rule.actions.categoryId &&
    rule.actions.type !== undefined
  ) {
    const category = await scope
      .prepare(
        'SELECT kind FROM categories WHERE tenant_id = ?1 AND id = ?2',
        form.actions.categoryId,
      )
      .first<{ kind: string }>();
    const derived = category ? typeForCategory(category.kind, null) : null;
    if (derived !== (rule.actions.type ?? null)) actionsPatch.type = derived;
  }
  if (Object.hasOwn(rule.actions, 'personId')) actionsPatch.personId = null;
  if (Object.keys(conditionsPatch).length) changes.conditionsPatch = conditionsPatch;
  if (Object.keys(actionsPatch).length) changes.actionsPatch = actionsPatch;
  if (!Object.keys(changes).length) return null;
  const nextConditions = { ...rule.conditions };
  for (const [k, v] of Object.entries(conditionsPatch))
    if (v === null) delete nextConditions[k];
    else nextConditions[k] = v;
  return proposeAndApply(scope, userId, {
    reason: `Úprava pravidla: ${plainDescription(nextConditions, names)}`,
    operations: [{ kind: 'edit_rule', ruleId: rule.id, changes }],
  });
}

/**
 * Smazání pravidla. Pravidlo, na které už odkazují zařazené pohyby nebo návrh z oprav,
 * nejde odstranit bez přepsání historie, proto se jen vypne (zmizí ze seznamu i z klasifikace).
 */
export async function removeRule(
  scope: TenantScope,
  userId: string,
  rule: RuleView,
  names: RuleNames,
): Promise<{ changeSetId: string; disabled: boolean }> {
  requireOwner(scope);
  scope.require('transactions', 'write');
  const ref = await scope
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM transactions WHERE tenant_id = ?1 AND rule_id = ?2)
        OR EXISTS (SELECT 1 FROM rule_suggestions WHERE tenant_id = ?1 AND rule_id = ?2) AS referenced`,
      rule.id,
    )
    .first<{ referenced: number }>();
  const disabled = ref?.referenced === 1;
  const op: Operation = disabled
    ? { action: 'update', entity: 'rules', id: rule.id, values: { enabled: 0 } }
    : { action: 'delete', entity: 'rules', id: rule.id };
  let id: string;
  try {
    id = await proposeChanges(
      scope,
      {
        source: 'ui',
        userId,
        description: `${disabled ? 'Vypnutí' : 'Smazání'} pravidla: ${plainDescription(rule.conditions, names)}`,
      },
      [op],
      [],
      APPROVAL_POLICY,
    );
    await applyOrReject(scope, id, userId);
  } catch (error) {
    throw friendly(error);
  }
  return { changeSetId: id, disabled };
}

function plainDescription(conditions: Json, names: RuleNames): string {
  const text = describeConditions(conditions, names)
    .replace(/<[^>]*>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  return Array.from(text).length > 300 ? `${Array.from(text).slice(0, 299).join('')}…` : text;
}
