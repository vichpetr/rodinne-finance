import {
  applyChanges,
  changeSnapshotGuard,
  currentOwnerGuard,
  type ChangeSnapshot,
  type Operation,
} from '../changes';
import { validDate } from '../cash/parse';
import type { TenantScope } from '../tenancy';
import { RENTAL_ROLES, type Mapping, type RentalRole } from './compute';
import { loadMapping, loadProperty, MAPPING_COLUMNS, type Property } from './read';

/** Popisy sad změn rozpočtu; vrácení na stránce Rozpočet přijme jen sadu s jedním z nich. */
export const BUDGET_DESCRIPTIONS = {
  propertyCreate: 'Rozpočet: nová pronajímaná nemovitost',
  propertyEdit: 'Rozpočet: úprava pronajímané nemovitosti',
  mappingCreate: 'Rozpočet: nové mapování nemovitosti',
  mappingEdit: 'Rozpočet: úprava mapování nemovitosti',
  mappingDelete: 'Rozpočet: odebrání mapování nemovitosti',
} as const;

export const MAX_DENOMINATOR = 1_000_000;
export const MAX_EVIDENCE = 500;
export const MAX_NAME = 200;
export const MAX_NOTE = 1000;

export class BudgetError extends Error {}

export const STALE =
  'Nastavení se mezitím změnilo, třeba v jiné kartě, nebo související kategorie či účet už nejsou dostupné. Nic se neuložilo; obnovte stránku a změnu zopakujte.';

/** Chyby D1 přeložené do češtiny; jiné chyby nechá probublat. */
export function budgetFailure(error: unknown): string | null {
  return /constraint|NOT NULL/i.test(String(error)) ? STALE : null;
}

/**
 * Výslovný podíl z formuláře: zlomek „1/2“ nebo celá procenta „50 %“. Prázdné = nenastaveno (null).
 * Odhad z popisu pohybu se nikdy nedělá.
 */
export function parseShare(
  raw: string,
): { numerator: number; denominator: number } | null | string {
  const v = raw.replace(/\s+/g, '').replace(',', '.');
  if (!v) return null;
  let numerator: number, denominator: number;
  const fraction = /^(\d{1,7})\/(\d{1,7})$/.exec(v);
  const percent = /^(\d{1,3})%$/.exec(v);
  if (fraction) [numerator, denominator] = [Number(fraction[1]), Number(fraction[2])];
  else if (percent) [numerator, denominator] = [Number(percent[1]), 100];
  else return 'Podíl zadejte jako zlomek (např. 1/2) nebo celá procenta (např. 50 %).';
  if (denominator < 1 || denominator > MAX_DENOMINATOR || numerator < 1 || numerator > denominator)
    return `Podíl musí být větší než nula a nejvýš celek (jmenovatel nejvýš ${MAX_DENOMINATOR.toLocaleString('cs-CZ')}).`;
  return { numerator, denominator };
}

export type MappingInput = {
  role: string;
  categoryId: string;
  accountId: string | null;
  validFrom: string;
  validTo: string | null;
  share: string;
  evidence: string;
};

type MappingValues = Omit<Mapping, 'id' | 'property_id'>;

function mappingValues(input: MappingInput): MappingValues {
  if (!(RENTAL_ROLES as readonly string[]).includes(input.role))
    throw new BudgetError('Zvolte roli platby.');
  if (!input.categoryId) throw new BudgetError('Zvolte kategorii.');
  if (!validDate(input.validFrom)) throw new BudgetError('Platnost od musí být platné datum.');
  if (input.validTo !== null && !validDate(input.validTo))
    throw new BudgetError('Platnost do musí být platné datum, nebo prázdná.');
  if (input.validTo !== null && input.validTo < input.validFrom)
    throw new BudgetError('Platnost do nesmí předcházet platnosti od.');
  const share = parseShare(input.share);
  if (typeof share === 'string') throw new BudgetError(share);
  const evidence = input.evidence.replace(/\s+/g, ' ').trim();
  if (evidence.length > MAX_EVIDENCE)
    throw new BudgetError(`Doklad podílu má nejvýš ${MAX_EVIDENCE} znaků.`);
  if (share && !evidence)
    throw new BudgetError(
      'Podíl musí být ověřený: uveďte, čím je doložený (např. smlouva, rozpis úvěru, vyúčtování).',
    );
  return {
    role: input.role as RentalRole,
    category_id: input.categoryId,
    account_id: input.accountId,
    valid_from: input.validFrom,
    valid_to: input.validTo,
    share_numerator: share?.numerator ?? null,
    share_denominator: share?.denominator ?? null,
    share_evidence: share ? evidence : null,
  };
}

/** Nová kategorie musí být v rodině a aktivní; účet v rodině. */
async function references(
  scope: TenantScope,
  values: MappingValues,
  previous: Mapping | null,
): Promise<ChangeSnapshot[]> {
  const expected: ChangeSnapshot[] = [];
  if (values.category_id !== previous?.category_id) {
    const c = await scope
      .prepare(
        'SELECT archived FROM categories WHERE tenant_id = ?1 AND id = ?2',
        values.category_id,
      )
      .first<{ archived: number }>();
    if (!c || c.archived) throw new BudgetError('Kategorie v rodině není nebo je archivovaná.');
    expected.push({ entity: 'categories', id: values.category_id, values: { archived: 0 } });
  }
  if (values.account_id !== null && values.account_id !== previous?.account_id) {
    const a = await scope
      .prepare('SELECT id FROM accounts WHERE tenant_id = ?1 AND id = ?2', values.account_id)
      .first();
    if (!a) throw new BudgetError('Účet v rodině není.');
  }
  return expected;
}

async function apply(
  scope: TenantScope,
  userId: string,
  description: string,
  ops: Operation[],
  expected: ChangeSnapshot[],
  request?: { id: string; entityId: string },
): Promise<string> {
  return applyChanges(
    scope,
    { source: 'ui', userId, description },
    ops,
    [],
    [
      currentOwnerGuard(scope, userId),
      ...(request
        ? [
            scope.prepare(
              'INSERT INTO budget_form_requests (tenant_id, request_id, entity_id, user_id) VALUES (?1, ?2, ?3, ?4)',
              request.id,
              request.entityId,
              userId,
            ),
          ]
        : []),
      ...expected.map((s) => changeSnapshotGuard(scope, s)),
    ],
  );
}

export async function requestSaved(scope: TenantScope, requestId: string): Promise<boolean> {
  return Boolean(
    await scope
      .prepare(
        'SELECT 1 AS x FROM budget_form_requests WHERE tenant_id = ?1 AND request_id = ?2',
        requestId,
      )
      .first(),
  );
}

function propertyText(name: string, note: string): { name: string; note: string | null } {
  const n = name.replace(/\s+/g, ' ').trim();
  const t = note.trim();
  if (!n || n.length > MAX_NAME)
    throw new BudgetError(`Název je povinný (nejvýš ${MAX_NAME} znaků).`);
  if (t.length > MAX_NOTE) throw new BudgetError(`Poznámka má nejvýš ${MAX_NOTE} znaků.`);
  return { name: n, note: t || null };
}

export async function createProperty(
  scope: TenantScope,
  userId: string,
  input: { name: string; note: string; requestId: string },
): Promise<{ changeSetId: string; id: string }> {
  scope.require('transactions', 'write');
  const id = crypto.randomUUID();
  const changeSetId = await apply(
    scope,
    userId,
    BUDGET_DESCRIPTIONS.propertyCreate,
    [
      {
        action: 'insert',
        entity: 'rental_properties',
        values: { id, ...propertyText(input.name, input.note), archived: 0 },
      },
    ],
    [],
    { id: input.requestId, entityId: id },
  );
  return { changeSetId, id };
}

/** Stav nemovitosti, jak ho formulář zobrazil. */
export const propertyState = (p: Property) => JSON.stringify([p.name, p.note, p.archived]);

export function parsePropertyState(id: string, raw: string): Property | null {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v) || v.length !== 3) return null;
    const [name, note, archived] = v as unknown[];
    if (typeof name !== 'string' || (note !== null && typeof note !== 'string')) return null;
    if (archived !== 0 && archived !== 1) return null;
    return { id, name, note, archived };
  } catch {
    return null;
  }
}

const propertySnapshot = (p: Property): ChangeSnapshot => ({
  entity: 'rental_properties',
  id: p.id,
  values: { name: p.name, note: p.note, archived: p.archived },
});

export async function editProperty(
  scope: TenantScope,
  userId: string,
  shown: Property,
  input: { name: string; note: string; archived: boolean },
): Promise<string | null> {
  scope.require('transactions', 'write');
  const text = propertyText(input.name, input.note);
  const values: Record<string, unknown> = {};
  if (text.name !== shown.name) values.name = text.name;
  if (text.note !== shown.note) values.note = text.note;
  if ((input.archived ? 1 : 0) !== shown.archived) values.archived = input.archived ? 1 : 0;
  if (!Object.keys(values).length) return null;
  return apply(
    scope,
    userId,
    BUDGET_DESCRIPTIONS.propertyEdit,
    [{ action: 'update', entity: 'rental_properties', id: shown.id, values }],
    [propertySnapshot(shown)],
  );
}

export async function createMapping(
  scope: TenantScope,
  userId: string,
  propertyId: string,
  input: MappingInput,
  requestId: string,
): Promise<{ changeSetId: string; id: string }> {
  scope.require('transactions', 'write');
  const property = await loadProperty(scope, propertyId);
  if (!property || property.archived)
    throw new BudgetError('Nemovitost neexistuje nebo je archivovaná.');
  const values = mappingValues(input);
  const expected = await references(scope, values, null);
  const id = crypto.randomUUID();
  const changeSetId = await apply(
    scope,
    userId,
    BUDGET_DESCRIPTIONS.mappingCreate,
    [
      {
        action: 'insert',
        entity: 'rental_property_mappings',
        values: { id, property_id: propertyId, ...values },
      },
    ],
    [...expected, { entity: 'rental_properties', id: propertyId, values: { archived: 0 } }],
    { id: requestId, entityId: id },
  );
  return { changeSetId, id };
}

const MAPPING_FIELDS = MAPPING_COLUMNS.split(', ').filter((c) => c !== 'id') as (keyof Omit<
  Mapping,
  'id'
>)[];

/** Stav mapování, jak ho formulář zobrazil; server ho porovná a hlídá ve stejné D1 dávce jako zápis. */
export const mappingState = (m: Mapping) => JSON.stringify(MAPPING_FIELDS.map((f) => m[f]));

export function parseMappingState(id: string, raw: string): Mapping | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length !== MAPPING_FIELDS.length) return null;
  const m = Object.fromEntries([
    ['id', id],
    ...MAPPING_FIELDS.map((f, i) => [f, (v as unknown[])[i]]),
  ]) as Record<string, unknown>;
  for (const f of ['property_id', 'role', 'category_id', 'valid_from'])
    if (typeof m[f] !== 'string') return null;
  for (const f of ['account_id', 'share_evidence', 'valid_to'])
    if (m[f] !== null && typeof m[f] !== 'string') return null;
  for (const f of ['share_numerator', 'share_denominator'])
    if (m[f] !== null && !Number.isSafeInteger(m[f])) return null;
  return m as Mapping;
}

const mappingSnapshot = (m: Mapping): ChangeSnapshot => ({
  entity: 'rental_property_mappings',
  id: m.id,
  values: Object.fromEntries(MAPPING_FIELDS.map((f) => [f, m[f]])),
});

export async function editMapping(
  scope: TenantScope,
  userId: string,
  shown: Mapping,
  input: MappingInput,
): Promise<{ changeSetId: string; mapping: Mapping } | null> {
  scope.require('transactions', 'write');
  const next = mappingValues(input);
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) if (shown[k as keyof Mapping] !== v) values[k] = v;
  if (!Object.keys(values).length) return null;
  const expected = await references(scope, next, shown);
  const changeSetId = await apply(
    scope,
    userId,
    BUDGET_DESCRIPTIONS.mappingEdit,
    [{ action: 'update', entity: 'rental_property_mappings', id: shown.id, values }],
    [mappingSnapshot(shown), ...expected],
  );
  return { changeSetId, mapping: { ...shown, ...next } };
}

export async function deleteMapping(
  scope: TenantScope,
  userId: string,
  shown: Mapping,
): Promise<string> {
  scope.require('transactions', 'write');
  return apply(
    scope,
    userId,
    BUDGET_DESCRIPTIONS.mappingDelete,
    [{ action: 'delete', entity: 'rental_property_mappings', id: shown.id }],
    [mappingSnapshot(shown)],
  );
}

/** Záznam ve stavu, který uživatel viděl; jinak česká chyba (zastaralý formulář) nebo null (neexistuje). */
export async function shownMapping(
  scope: TenantScope,
  id: string,
  raw: string,
): Promise<Mapping | string | null> {
  const current = await loadMapping(scope, id);
  if (!current) return null;
  const shown = parseMappingState(id, raw);
  if (!shown) return 'Formulář je zastaralý nebo neúplný. Obnovte stránku a změnu zopakujte.';
  return mappingState(shown) === mappingState(current) ? shown : STALE;
}

export async function shownProperty(
  scope: TenantScope,
  id: string,
  raw: string,
): Promise<Property | string | null> {
  const current = await loadProperty(scope, id);
  if (!current) return null;
  const shown = parsePropertyState(id, raw);
  if (!shown) return 'Formulář je zastaralý nebo neúplný. Obnovte stránku a změnu zopakujte.';
  return propertyState(shown) === propertyState(current) ? shown : STALE;
}
