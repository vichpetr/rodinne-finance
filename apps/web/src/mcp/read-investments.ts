import { Where } from '../listing';
import {
  readText,
  omittedFields,
  dateSchema,
  idSchema,
  minor,
  paged,
  pagination,
  pageProperties,
  period,
  readTool,
  type PageInput,
} from './read-common';
import { maskAccounts } from './mask';
import { ToolError } from './tools';

type ValuationInput = PageInput & {
  from?: string;
  to?: string;
  accountId?: string;
  personId?: string;
  currency?: string;
  source?: 'statement' | 'manual' | 'mcp';
  valuationId?: string;
};
const properties = {
  ...pageProperties,
  from: dateSchema,
  to: dateSchema,
  accountId: idSchema,
  personId: idSchema,
  currency: { type: 'string', pattern: '^[A-Z]{3}$' },
  source: { type: 'string', enum: ['statement', 'manual', 'mcp'] },
  valuationId: idSchema,
};
function where(args: ValuationInput) {
  period(args.from, args.to);
  const w = new Where();
  if (args.from) w.add((p) => `v.as_of >= ${p}`, args.from);
  if (args.to) w.add((p) => `v.as_of <= ${p}`, args.to);
  if (args.accountId) w.add((p) => `v.account_id = ${p}`, args.accountId);
  if (args.personId) w.add((p) => `a.owner_person_id = ${p}`, args.personId);
  if (args.currency) w.add((p) => `v.currency = ${p}`, args.currency);
  if (args.source) w.add((p) => `v.source = ${p}`, args.source);
  if (args.valuationId) w.add((p) => `v.id = ${p}`, args.valuationId);
  return w;
}
const JOINS = `JOIN accounts a ON a.tenant_id = v.tenant_id AND a.id = v.account_id
  LEFT JOIN persons p ON p.tenant_id = a.tenant_id AND p.id = a.owner_person_id`;
type ContextRow = {
  id: string;
  account_id: string;
  account_name: string;
  owner_person_id: string | null;
  person_name: string | null;
  as_of: string;
  currency: string;
  source: string;
  statement_id: string | null;
};
const SELECT = [
  ...[
    'v.id',
    'v.account_id',
    'a.owner_person_id',
    'v.as_of',
    'v.currency',
    'v.source',
    'v.statement_id',
  ].map((col) => readText(col)),
  readText('a.name', 'account_name'),
  readText('p.name', 'person_name'),
].join(', ');
function context(r: ContextRow) {
  return {
    valuationId: r.id,
    accountId: r.account_id,
    accountName: r.account_name,
    personId: r.owner_person_id,
    personName: r.person_name,
    asOf: r.as_of,
    currency: r.currency,
    source: r.source,
    statementId: r.statement_id,
    omittedFields: omittedFields(r),
  };
}
export function holdingSourceText(value: string | null): string | null {
  if (value !== null && value.length > 1000) {
    throw new ToolError('Uložené množství nebo cena překračuje limit textového výstupu.');
  }
  return value;
}
export const listValuations = readTool<ValuationInput>(
  'list_valuations',
  'Existující ocenění účtů k přesnému asOf, samostatně pro každou měnu a zdroj. valueMinor je celá hodnota snímku, holdings jsou její části: nesčítat znovu. cash/costs null=neznámé, 0=známá nula. Nejde o výnosnost ani součet současného portfolia.',
  'investments',
  properties,
  async (args, { tenant }) => {
    const w = where(args);
    const { limit, offset } = pagination(args);
    const rows = await tenant
      .prepare(
        `SELECT ${SELECT}, v.value, v.cash, v.costs, ${readText('v.created_at')},
      (SELECT count(*) FROM valuation_holdings h WHERE h.tenant_id = v.tenant_id AND h.valuation_id = v.id) AS holding_count
      FROM valuations v ${JOINS} WHERE v.tenant_id = ?1${w.sql()}
      ORDER BY v.as_of DESC, v.id ASC LIMIT ?${w.params.length + 2} OFFSET ?${w.params.length + 3}`,
        ...w.params,
        limit + 1,
        offset,
      )
      .all<
        ContextRow & {
          value: number;
          cash: number | null;
          costs: number | null;
          created_at: string;
          holding_count: number;
        }
      >();
    return {
      ...paged(
        rows.results.map((r) => ({
          ...context(r),
          valueMinor: minor(r.value),
          cashMinor: minor(r.cash),
          costsMinor: minor(r.costs),
          createdAt: r.created_at,
          holdingCount: r.holding_count,
        })),
        args,
      ),
      units: 'minor_units_per_currency',
      holdingsAreComponents: true,
      currenciesCombined: false,
    };
  },
);
export const listValuationHoldings = readTool<ValuationInput>(
  'list_valuation_holdings',
  'Paginované složky jednoho existujícího ocenění (valuationId povinné). valueMinor má měnu snímku, units a price jsou uložené neinterpretované texty parseru výpisu bez normalizace desetinného oddělovače nebo null; sourceTextRedacted označuje maskování a sourceTextDisplayOnly zakazuje číselné použití. Žádné přičítání k hodnotě ocenění.',
  'investments',
  properties,
  async (args, { tenant }) => {
    const w = where(args);
    const { limit, offset } = pagination(args);
    const rows = await tenant
      .prepare(
        `SELECT ${SELECT}, h.position, ${readText('h.name')},
      ${readText('h.isin')}, substr(h.units, 1, 1001) AS units, substr(h.price, 1, 1001) AS price, ${readText('h.price_date')}, h.value
      FROM valuation_holdings h JOIN valuations v ON v.tenant_id = h.tenant_id AND v.id = h.valuation_id
      ${JOINS} WHERE v.tenant_id = ?1${w.sql()}
      ORDER BY h.position ASC LIMIT ?${w.params.length + 2} OFFSET ?${w.params.length + 3}`,
        ...w.params,
        limit + 1,
        offset,
      )
      .all<
        ContextRow & {
          position: number;
          name: string;
          isin: string | null;
          units: string | null;
          price: string | null;
          price_date: string | null;
          value: number;
        }
      >();
    return {
      ...paged(
        rows.results.map((r) => ({
          ...context(r),
          position: r.position,
          name: r.name,
          isin: r.isin,
          units: holdingSourceText(r.units),
          price: holdingSourceText(r.price),
          sourceTextFormat: 'stored_parser_text_not_normalized',
          sourceTextDisplayOnly: true,
          sourceTextRedacted: {
            units: maskAccounts(r.units) !== r.units,
            price: maskAccounts(r.price) !== r.price,
          },
          priceDate: r.price_date,
          valueMinor: minor(r.value),
        })),
        args,
      ),
      units: 'minor_units_per_currency',
      holdingsAreComponents: true,
    };
  },
  ['valuationId'],
);
