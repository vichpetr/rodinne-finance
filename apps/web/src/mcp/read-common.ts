import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import { subtreeSql } from '../category-tree';
import { categoryMatchSql } from '../splits/sql';
import { Where } from '../listing';
import { PERSON_SQL } from '../transactions';
import { ToolError, type AnyFamilyTool, type ToolContext } from './tools';

export const TYPES = [
  'income',
  'expense',
  'internal_transfer',
  'investment',
  'extraordinary',
  'tenant_transfer',
] as const;
export const RECURRENCES = ['one_off', 'monthly', 'quarterly', 'yearly', 'irregular'] as const;
export const idSchema = { type: 'string', minLength: 1, maxLength: 160 };
export const dateSchema = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
export const pageProperties = {
  limit: { type: 'integer', minimum: 1, maximum: 100 },
  offset: { type: 'integer', minimum: 0, maximum: 10000 },
};
export const transactionProperties = {
  from: dateSchema,
  to: dateSchema,
  accountId: idSchema,
  personId: idSchema,
  categoryId: idSchema,
  categoryMissing: { type: 'boolean' },
  includeDescendants: {
    description:
      'S categoryId vybere kategorii i všechny její podkategorie (celou větev stromu). Výchozí false = jen přesně categoryId.',
    type: 'boolean',
  },
  typeMissing: { type: 'boolean' },
  type: { type: 'string', enum: TYPES },
  recurrence: { type: 'string', enum: RECURRENCES },
  direction: { type: 'string', enum: ['in', 'out', 'zero'] },
  search: { type: 'string', minLength: 1, maxLength: 100 },
  tagIds: {
    description:
      'Jen pohyby, které mají všechny uvedené tagy (AND, nejvýš 10 ID z list_tags). Každý pohyb se započítá jednou.',
    type: 'array',
    minItems: 1,
    maxItems: 10,
    uniqueItems: true,
    items: idSchema,
  },
};
export type PageInput = { limit?: number; offset?: number };
export type TransactionInput = PageInput & {
  from?: string;
  to?: string;
  accountId?: string;
  personId?: string;
  categoryId?: string;
  categoryMissing?: boolean;
  includeDescendants?: boolean;
  typeMissing?: boolean;
  type?: (typeof TYPES)[number];
  recurrence?: (typeof RECURRENCES)[number];
  direction?: 'in' | 'out' | 'zero';
  search?: string;
  tagIds?: string[];
};

export function readTool<T extends object>(
  name: string,
  description: string,
  module: 'transactions' | 'investments' | 'documents' | 'subscriptions' | 'networth' | 'contracts',
  properties: NonNullable<JsonSchemaType['properties']>,
  run: (args: T, context: ToolContext) => Promise<unknown>,
  required: string[] = [],
): AnyFamilyTool {
  return {
    name,
    description,
    module,
    access: 'read',
    inputSchema: fromJsonSchema<T>({
      type: 'object',
      additionalProperties: false,
      properties,
      required,
    }),
    run: (args, context) => run(args as T, context),
    formatOutput(masked) {
      const output = clipOutput(masked);
      if (!outputFits(output)) {
        throw new ToolError('Výsledek překračuje 256 KiB. Zmenšete limit nebo zpřesněte filtry.');
      }
      return output;
    },
  };
}

/** Mez odpovědi čtecích nástrojů; hodnota už musí být zamaskovaná a oříznutá (`clipOutput`). */
export function outputFits(clipped: unknown): boolean {
  return new TextEncoder().encode(JSON.stringify(clipped)).length <= 256 * 1024;
}

export function calendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function period(from?: string, to?: string): void {
  if (
    (from !== undefined && !calendarDate(from)) ||
    (to !== undefined && !calendarDate(to)) ||
    (from !== undefined && to !== undefined && from > to)
  ) {
    throw new ToolError('Neplatné datum nebo pořadí období. Použijte skutečné datum YYYY-MM-DD.');
  }
}
export function pagination(args: PageInput): { limit: number; offset: number } {
  const limit = args.limit ?? 50;
  const offset = args.offset ?? 0;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > 10000
  ) {
    throw new ToolError('Limit musí být 1–100 a offset 0–10000.');
  }
  return { limit, offset };
}
export function paged<T>(rows: T[], args: PageInput) {
  const { limit, offset } = pagination(args);
  const hasMore = rows.length > limit;
  return {
    items: rows.slice(0, limit),
    limit,
    offset,
    hasMore,
    nextOffset: hasMore && offset + limit <= 10000 ? offset + limit : null,
    offsetLimitReached: hasMore && offset + limit > 10000,
  };
}
export function minor(value: number | null): number | null {
  if (value !== null && !Number.isSafeInteger(value))
    throw new ToolError('Částka není bezpečně reprezentovatelná v celých nejmenších jednotkách.');
  return value;
}
/** Filtr pohybů; `partFilter` omezí části rozděleného pohybu na vybranou kategorii (RFIN-62). */
export function transactionWhere(
  args: TransactionInput,
): Where & { partFilter?: (column: string) => string } {
  period(args.from, args.to);
  if ((args.categoryMissing && args.categoryId) || (args.typeMissing && args.type)) {
    throw new ToolError('Filtr chybějící hodnoty nelze kombinovat s konkrétní hodnotou.');
  }
  const w: Where & { partFilter?: (column: string) => string } = new Where();
  if (args.from) w.add((p) => `t.booked_at >= ${p}`, args.from);
  if (args.to) w.add((p) => `t.booked_at <= ${p}`, args.to);
  if (args.accountId) w.add((p) => `t.account_id = ${p}`, args.accountId);
  if (args.personId) w.add((p) => `${PERSON_SQL} = ${p}`, args.personId);
  if (args.includeDescendants && !args.categoryId)
    throw new ToolError('includeDescendants vyžaduje categoryId.');
  if (args.categoryId) {
    const p = w.param(args.categoryId);
    w.partFilter = (col) =>
      args.includeDescendants ? `${col} IN ${subtreeSql(p)}` : `${col} = ${p}`;
    w.raw(categoryMatchSql('t', w.partFilter));
  }
  if (args.categoryMissing !== undefined) {
    const previous = w.partFilter;
    const missing = (col: string) => `${col} IS ${args.categoryMissing ? '' : 'NOT '}NULL`;
    w.partFilter = previous ? (col) => `(${previous(col)} AND ${missing(col)})` : missing;
    w.raw(categoryMatchSql('t', missing));
  }
  if (args.typeMissing !== undefined) w.raw(`t.type IS ${args.typeMissing ? '' : 'NOT '}NULL`);
  if (args.type) w.add((p) => `t.type = ${p}`, args.type);
  if (args.recurrence) w.add((p) => `t.recurrence = ${p}`, args.recurrence);
  if (args.direction)
    w.raw(`t.amount ${args.direction === 'in' ? '>' : args.direction === 'out' ? '<' : '='} 0`);
  if ((args.tagIds?.length ?? 0) > 10)
    throw new ToolError(
      `Filtr tagIds smí obsahovat nejvýš 10 tagů (zadáno ${args.tagIds!.length}).`,
    );
  for (const tag of args.tagIds ?? [])
    w.add(
      (p) =>
        `EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.tenant_id = ?1 AND tt.transaction_id = t.id AND tt.tag_id = ${p})`,
      tag,
    );
  if (args.search)
    w.add(
      (p) =>
        ['t.counterparty_name', 't.counterparty_account', 't.message', 't.vs']
          .map((col) => `instr(lower(coalesce(${col}, '')), lower(${p})) > 0`)
          .join(' OR '),
      args.search,
    );
  return w;
}

const isId = (key: string) => key === 'id' || key.endsWith('_id') || key.endsWith('Id');
const textLimit = (key: string) => (isId(key) ? 160 : 1000);

// Delší vstup se vynechá celý: zkrácení před maskou by mohlo zničit citlivý vzor.
export function readText(column: string, alias = column.split('.').at(-1)!): string {
  const limit = isId(alias) ? 160 : 1064;
  return `CASE WHEN length(${column}) > ${limit} THEN NULL ELSE substr(${column}, 1, ${limit}) END AS ${alias},
    coalesce(length(${column}) > ${limit}, 0) AS ${alias}_text_omitted`;
}
export function omittedFields(row: object): string[] {
  return Object.entries(row)
    .filter(([key, value]) => key.endsWith('_text_omitted') && value === 1)
    .map(([key]) => key.slice(0, -'_text_omitted'.length));
}
export function withTextOmissions(
  row: object,
): Record<string, unknown> & { omittedFields: string[] } {
  return {
    ...Object.fromEntries(Object.entries(row).filter(([key]) => !key.endsWith('_text_omitted'))),
    omittedFields: omittedFields(row),
  };
}
export function clipOutput(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    if (isId(key)) {
      if (Array.from(value).length > 160)
        throw new ToolError('Identifikátor přesahuje podporovanou délku.');
      return value;
    }
    if ((key === 'units' || key === 'price') && value.length > 1000) {
      throw new ToolError('Maskovaný text množství nebo ceny překračuje limit výstupu.');
    }
    return value.slice(0, textLimit(key));
  }
  if (Array.isArray(value)) return value.map((v) => clipOutput(v, key));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipOutput(v, k)]));
  }
  return value;
}
