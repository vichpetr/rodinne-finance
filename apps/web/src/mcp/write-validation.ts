import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import type { Actions, Conditions } from '../rules';
import { RULE_PERSON_ERROR, validateRule } from '../rules';
import { idSchema, RECURRENCES, TYPES } from './read-common';
import { ToolError } from './tools';

export type Classification = {
  categoryId?: string | null;
  type?: string | null;
  recurrence?: string | null;
};
export type RulePatch = {
  name?: string;
  priority?: number;
  enabled?: boolean;
  conditionsPatch?: Record<string, string | number | null>;
  actionsPatch?: Record<string, string | null>;
};
export type WriteInput =
  | { kind: 'classify_transaction'; transactionId: string; changes: Classification }
  | {
      kind: 'create_rule';
      name: string;
      priority?: number;
      enabled?: boolean;
      conditions: Conditions;
      actions: Actions;
    }
  | { kind: 'edit_rule'; ruleId: string; changes: RulePatch }
  | {
      kind: 'split_transaction';
      transactionId: string;
      parts?: { categoryId: string; amountMinor: number; note?: string }[];
      templateId?: string;
      fromDocument?: {
        documentId: string;
        items: { position: number; categoryId: string }[];
        tipCategoryId?: string;
        deliveryCategoryId?: string;
        feeCategoryId?: string;
        depositCategoryId?: string;
      };
    };
export type ProposalInput = { reason: string; operations: WriteInput[] };

const str = { type: 'string', minLength: 1, maxLength: 1000 };
const nullable = (schema: JsonSchemaType | boolean): JsonSchemaType => ({
  anyOf: [schema, { type: 'null' }],
});
const object = (
  properties: NonNullable<JsonSchemaType['properties']>,
  required: string[] = [],
  minProperties = 1,
): JsonSchemaType => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
  minProperties,
});
const conditionProperties = {
  counterparty: str,
  counterpartyExact: str,
  counterpartyAccount: str,
  vs: str,
  keyword: str,
  pattern: { type: 'string', minLength: 1, maxLength: 200 },
  kind: str,
  bankCategory: str,
  amountMin: {
    description:
      'Podepsané nejmenší jednotky nativní měny pohybu (např. haléře CZK), nikoli Kč ani amount_czk.',
    type: 'integer',
    minimum: Number.MIN_SAFE_INTEGER,
    maximum: Number.MAX_SAFE_INTEGER,
  },
  amountMax: {
    description:
      'Podepsané nejmenší jednotky nativní měny pohybu (např. haléře CZK), nikoli Kč ani amount_czk.',
    type: 'integer',
    minimum: Number.MIN_SAFE_INTEGER,
    maximum: Number.MAX_SAFE_INTEGER,
  },
  accountId: idSchema,
  direction: { type: 'string', enum: ['in', 'out'] },
};
const editableConditions = Object.fromEntries(
  Object.entries(conditionProperties).filter(([key]) => key !== 'pattern'),
);
const actionProperties = {
  categoryId: idSchema,
  type: { type: 'string', enum: TYPES },
  recurrence: { type: 'string', enum: RECURRENCES },
};
// Pole zůstává ve schématu jen proto, aby validateProposal vrátil srozumitelnou chybu místo obecné chyby SDK.
const legacyPerson = {
  personId: {
    ...nullable(idSchema),
    description:
      'Nepodporováno: osobu bankovního pohybu určuje vlastník účtu. Návrh s tímto polem se odmítne (u edit_rule null jen odebere osobu ze staršího pravidla).',
  },
};
const nullableProperties = (properties: NonNullable<JsonSchemaType['properties']>) =>
  Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, nullable(value)]));
const ruleFields = {
  name: { type: 'string', minLength: 1, maxLength: 200 },
  priority: { type: 'integer', minimum: -1000000, maximum: 1000000 },
  enabled: { type: 'boolean' },
};
const classificationSchema = object({ ...nullableProperties(actionProperties), ...legacyPerson });
const editSchema = object({
  ...ruleFields,
  conditionsPatch: object({ ...nullableProperties(editableConditions), pattern: { type: 'null' } }),
  actionsPatch: object({ ...nullableProperties(actionProperties), ...legacyPerson }),
});
export const proposalSchema = fromJsonSchema<ProposalInput>(
  object(
    {
      reason: { type: 'string', minLength: 1, maxLength: 1000 },
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: 500,
        items: {
          oneOf: [
            object(
              {
                kind: { const: 'classify_transaction' },
                transactionId: idSchema,
                changes: classificationSchema,
              },
              ['kind', 'transactionId', 'changes'],
            ),
            object(
              {
                kind: { const: 'create_rule' },
                ...ruleFields,
                conditions: object(editableConditions),
                actions: object({ ...actionProperties, ...legacyPerson }),
              },
              ['kind', 'name', 'conditions', 'actions'],
            ),
            object({ kind: { const: 'edit_rule' }, ruleId: idSchema, changes: editSchema }, [
              'kind',
              'ruleId',
              'changes',
            ]),
            object(
              {
                kind: { const: 'split_transaction' },
                transactionId: idSchema,
                parts: {
                  type: 'array',
                  maxItems: 20,
                  description:
                    'Úplný nový rozpad (nahradí stávající): 2–20 částí, podepsané nejmenší jednotky měny pohybu se stejným znaménkem jako pohyb a součtem přesně rovným částce. Prázdné pole rozdělení zruší.',
                  items: object(
                    {
                      categoryId: idSchema,
                      amountMinor: {
                        type: 'integer',
                        minimum: Number.MIN_SAFE_INTEGER,
                        maximum: Number.MAX_SAFE_INTEGER,
                      },
                      note: { type: 'string', minLength: 1, maxLength: 200 },
                    },
                    ['categoryId', 'amountMinor'],
                  ),
                },
                templateId: {
                  ...idSchema,
                  description:
                    'Místo parts: šablona rozdělení vlastníka (list_split_templates); server spočte konkrétní části.',
                },
                fromDocument: {
                  description:
                    'Místo parts: rozpad podle položek dokladu aktivně vázaného na pohyb (get_document_items). Zboží do zvolených kategorií, spropitné/doprava/poplatky/zálohy na obaly do svých kategorií, sleva poměrně podle zboží. Součet položek musí sedět na částku pohybu; server spočte konkrétní části.',
                  ...object(
                    {
                      documentId: idSchema,
                      items: {
                        type: 'array',
                        maxItems: 400,
                        description:
                          'Kategorie zboží podle pořadí položky (get_document_items). Slevy se rozpočítají poměrně automaticky.',
                        items: object(
                          {
                            position: { type: 'integer', minimum: 1, maximum: 400 },
                            categoryId: idSchema,
                          },
                          ['position', 'categoryId'],
                        ),
                      },
                      tipCategoryId: idSchema,
                      deliveryCategoryId: idSchema,
                      feeCategoryId: idSchema,
                      depositCategoryId: idSchema,
                    },
                    ['documentId', 'items'],
                  ),
                },
              },
              ['kind', 'transactionId'],
            ),
          ],
        },
      },
    },
    ['reason', 'operations'],
  ),
);

export function ownData(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(ownData);
  if (value === null || typeof value !== 'object') return true;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return false;
  return Object.entries(value).every(
    ([key, v]) => !['__proto__', 'prototype', 'constructor'].includes(key) && ownData(v),
  );
}
export function opaqueId(value: string): void {
  if (!value.trim() || Array.from(value).length > 160 || value.includes('*'))
    throw new ToolError('Neplatný nebo maskovaný identifikátor. Použijte původní nemaskované ID.');
}
const PERSON_ERROR =
  'Osobu bankovního pohybu nelze navrhnout ani nastavit pravidlem: určuje ji vlastník účtu. Odeberte personId a vlastníka případně změňte u účtu.';
function setsPerson(op: unknown): boolean {
  if (!op || typeof op !== 'object') return false;
  const { changes, actions } = op as Record<string, unknown>;
  const has = (v: unknown, nullAllowed = false) =>
    !!v &&
    typeof v === 'object' &&
    Object.hasOwn(v, 'personId') &&
    !(nullAllowed && (v as Record<string, unknown>).personId === null);
  const patch =
    changes && typeof changes === 'object'
      ? (changes as Record<string, unknown>).actionsPatch
      : undefined;
  return has(changes) || has(actions) || has(patch, true);
}
export async function validateProposal(input: unknown): Promise<ProposalInput> {
  if (!ownData(input)) throw new ToolError('Neplatná struktura návrhu.');
  const operations = (input as { operations?: unknown } | null)?.operations;
  if (Array.isArray(operations) && operations.some(setsPerson)) throw new ToolError(PERSON_ERROR);
  const validated = await proposalSchema['~standard'].validate(input);
  if (validated.issues)
    throw new ToolError('Neplatný návrh: povoleno 1–500 operací a pouze popsaná pole.');
  const result = validated.value;
  if (!result.reason.trim()) throw new ToolError('Důvod je povinný.');
  for (const op of result.operations) {
    if (op.kind === 'classify_transaction') {
      opaqueId(op.transactionId);
      if (op.changes.categoryId) opaqueId(op.changes.categoryId);
    } else if (op.kind === 'split_transaction') {
      opaqueId(op.transactionId);
      if ([op.parts, op.templateId, op.fromDocument].filter((x) => x !== undefined).length !== 1)
        throw new ToolError('Rozdělení potřebuje právě jedno z parts, templateId a fromDocument.');
      if (op.templateId) opaqueId(op.templateId);
      if (op.fromDocument) {
        opaqueId(op.fromDocument.documentId);
        for (const item of op.fromDocument.items) opaqueId(item.categoryId);
        if (
          new Set(op.fromDocument.items.map((i) => i.position)).size !==
          op.fromDocument.items.length
        )
          throw new ToolError('Pořadí položky smí být ve fromDocument jen jednou.');
      }
      for (const part of op.parts ?? []) opaqueId(part.categoryId);
    } else if (op.kind === 'create_rule') {
      if (!op.name.trim()) throw new ToolError('Název pravidla je povinný.');
      checkedRule(op.conditions, op.actions);
    } else {
      opaqueId(op.ruleId);
      if (op.changes.name !== undefined && !op.changes.name.trim())
        throw new ToolError('Název pravidla je povinný.');
      if (op.changes.conditionsPatch?.counterpartyAccount?.toString().includes('*'))
        throw new ToolError('Maskovaný protiúčet nelze uložit. Neuvedené podmínky se zachovají.');
    }
  }
  return result;
}
export function checkedRule(
  conditions: unknown,
  actions: unknown,
): { conditions: Conditions; actions: Actions } {
  try {
    if (!ownData(conditions) || !ownData(actions)) throw new Error('structure');
    const result = validateRule(conditions, actions);
    for (const value of Object.values(result.conditions)) {
      if (typeof value === 'string' && Array.from(value).length > 1000) throw new Error('length');
      if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('integer');
    }
    if (
      Object.keys(result.actions).some((key) => !['categoryId', 'type', 'recurrence'].includes(key))
    )
      throw new Error('action');
    if (result.conditions.counterpartyAccount?.includes('*')) throw new Error('redacted');
    for (const id of [result.conditions.accountId, result.actions.categoryId])
      if (id !== undefined) opaqueId(id);
    if (result.actions.type && !(TYPES as readonly string[]).includes(result.actions.type))
      throw new Error('type');
    if (
      result.actions.recurrence &&
      !(RECURRENCES as readonly string[]).includes(result.actions.recurrence)
    )
      throw new Error('recurrence');
    if (
      result.conditions.amountMin !== undefined &&
      result.conditions.amountMax !== undefined &&
      result.conditions.amountMin > result.conditions.amountMax
    )
      throw new Error('range');
    return result;
  } catch (error) {
    if (error instanceof Error && error.message === RULE_PERSON_ERROR)
      throw new ToolError(PERSON_ERROR);
    throw new ToolError(
      'Neplatné pravidlo nebo maskovaný identifikátor/protiúčet. Neuvedené podmínky při dílčí úpravě zůstanou zachované.',
    );
  }
}
export function patchJson(
  previous: string,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const parsed: unknown = JSON.parse(previous);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new ToolError('Starší pravidlo nemá podporovaný formát.');
  const result = { ...parsed } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete result[key];
    else result[key] = value;
  }
  return result;
}
