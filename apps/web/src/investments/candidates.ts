import { Where } from '../listing';
import { paged, pagination, type PageInput } from '../mcp/read-common';
import { pragueDate } from '../recurrence/run';
import type { TenantScope } from '../tenancy';
import { latestDetails, priceChange, type PriceChange } from './positions';

/*
 * Sledované investiční možnosti (RFIN-97): fondy, ETF, akcie a další tituly, které v portfoliu nejsou.
 * Jen doložené údaje se zdrojem a datem; aplikace nic nestahuje, nehodnotí ani nedoporučuje.
 */

export type CandidateInput = PageInput & {
  candidateId?: string | undefined;
  candidateIds?: string[];
  excludeRejected?: boolean;
  assetType?: string | undefined;
  status?: string | undefined;
  region?: string | undefined;
  currency?: string | undefined;
  dividendPolicy?: string | undefined;
  maxTer?: string | undefined;
  maxRisk?: number | undefined;
  search?: string | undefined;
  sort?: CandidateSort | undefined;
};
export const CANDIDATE_SORTS = ['name', 'ter', 'perf_1y', 'perf_3y', 'perf_5y', 'risk'] as const;
export type CandidateSort = (typeof CANDIDATE_SORTS)[number];
// Neznámý údaj je vždy až na konci, nikdy se neřadí jako nula.
const ORDER: Record<CandidateSort, string> = {
  name: 'c.name COLLATE NOCASE',
  ter: 'c.ter IS NULL, CAST(c.ter AS REAL)',
  perf_1y: 'c.perf_1y IS NULL, CAST(c.perf_1y AS REAL) DESC',
  perf_3y: 'c.perf_3y IS NULL, CAST(c.perf_3y AS REAL) DESC',
  perf_5y: 'c.perf_5y IS NULL, CAST(c.perf_5y AS REAL) DESC',
  risk: 'c.risk_class IS NULL, c.risk_class',
};

type CandidateRow = {
  id: string;
  name: string;
  asset_type: string;
  isin: string | null;
  ticker: string | null;
  exchange: string | null;
  region: string | null;
  focus: string | null;
  currency: string;
  ter: string | null;
  dividend_policy: string | null;
  fund_size_millions: string | null;
  fund_size_currency: string | null;
  risk_class: number | null;
  perf_1y: string | null;
  perf_3y: string | null;
  perf_5y: string | null;
  perf_as_of: string | null;
  status: string;
  note: string | null;
  source_ref: string;
  source_date: string;
};
export type Quote = { id: string; date: string; price: string; currency: string; source: string };
export type Candidate = {
  id: string;
  name: string;
  assetType: string;
  isin: string | null;
  ticker: string | null;
  exchange: string | null;
  region: string | null;
  focus: string | null;
  currency: string;
  terPercent: string | null;
  dividendPolicy: string | null;
  fundSizeMillions: string | null;
  fundSizeCurrency: string | null;
  riskClass: number | null;
  perf1yPercent: string | null;
  perf3yPercentPa: string | null;
  perf5yPercentPa: string | null;
  perfAsOf: string | null;
  status: string;
  note: string | null;
  sourceRef: string;
  sourceDate: string;
  /** Aktivní produkty portfolia, které stejný ISIN drží přímo nebo v posledním známém rozpisu. */
  heldIn: { productId: string; name: string }[];
  quotes: Quote[];
  priceChange: PriceChange | null;
};

/** ISIN → aktivní produkty, které ho drží. */
export async function heldIsins(scope: TenantScope) {
  const today = pragueDate();
  const products = (
    await scope
      .prepare(
        'SELECT id, name, isin FROM investment_products WHERE tenant_id = ?1 AND (closed_at IS NULL OR closed_at > ?2) ORDER BY name, id LIMIT 1000',
        today,
      )
      .all<{ id: string; name: string; isin: string | null }>()
  ).results;
  const details = await latestDetails(
    scope,
    products.map((p) => p.id),
    today,
  );
  const held = new Map<string, { productId: string; name: string }[]>();
  for (const p of products) {
    const isins = new Set([p.isin, ...(details.get(p.id)?.positions ?? []).map((x) => x.isin)]);
    for (const isin of isins)
      if (isin) held.set(isin, [...(held.get(isin) ?? []), { productId: p.id, name: p.name }]);
  }
  return held;
}

const MAX_QUOTES = 400;
export async function candidates(scope: TenantScope, args: CandidateInput = {}) {
  scope.require('investments', 'read');
  const w = new Where();
  if (args.candidateId) w.add((p) => `c.id = ${p}`, args.candidateId);
  if (args.candidateIds)
    w.add((p) => `c.id IN (SELECT value FROM json_each(${p}))`, JSON.stringify(args.candidateIds));
  if (args.excludeRejected) w.raw("c.status != 'rejected'");
  if (args.assetType) w.add((p) => `c.asset_type = ${p}`, args.assetType);
  if (args.status) w.add((p) => `c.status = ${p}`, args.status);
  if (args.region) w.add((p) => `c.region = ${p}`, args.region);
  if (args.currency) w.add((p) => `c.currency = ${p}`, args.currency);
  if (args.dividendPolicy) w.add((p) => `c.dividend_policy = ${p}`, args.dividendPolicy);
  if (args.maxTer) w.add((p) => `CAST(c.ter AS REAL) <= CAST(${p} AS REAL)`, args.maxTer);
  if (args.maxRisk) w.add((p) => `c.risk_class <= ${p}`, args.maxRisk);
  if (args.search)
    w.add(
      (p) =>
        `instr(lower(c.name || ' ' || coalesce(c.isin,'') || ' ' || coalesce(c.ticker,'') || ' ' || coalesce(c.focus,'')), lower(${p})) > 0`,
      args.search,
    );
  const { limit, offset } = pagination(args);
  const rows = (
    await scope
      .prepare(
        `SELECT c.* FROM investment_candidates c WHERE c.tenant_id = ?1${w.sql()}
          ORDER BY ${ORDER[args.sort ?? 'name']}, c.name COLLATE NOCASE, c.id LIMIT ${limit + 1} OFFSET ${offset}`,
        ...w.params,
      )
      .all<CandidateRow>()
  ).results;
  const [quotes, held] = rows.length
    ? await Promise.all([
        scope
          .prepare(
            `SELECT id, candidate_id, as_of, price, currency, source_ref FROM (
              SELECT q.*, row_number() OVER (PARTITION BY q.candidate_id ORDER BY q.as_of DESC, q.id) AS n
              FROM json_each(?2) i CROSS JOIN investment_candidate_quotes q ON q.tenant_id = ?1 AND q.candidate_id = i.value
            ) WHERE n <= ?3 ORDER BY as_of, id`,
            JSON.stringify(rows.map((r) => r.id)),
            args.candidateId ? MAX_QUOTES : 60,
          )
          .all<{
            id: string;
            candidate_id: string;
            as_of: string;
            price: string;
            currency: string;
            source_ref: string;
          }>()
          .then((r) => r.results),
        heldIsins(scope),
      ])
    : [[], new Map<string, { productId: string; name: string }[]>()];
  return paged(
    rows.map((r): Candidate => {
      const own = quotes
        .filter((q) => q.candidate_id === r.id)
        .map((q) => ({
          id: q.id,
          date: q.as_of,
          price: q.price,
          currency: q.currency,
          source: q.source_ref,
        }));
      return {
        id: r.id,
        name: r.name,
        assetType: r.asset_type,
        isin: r.isin,
        ticker: r.ticker,
        exchange: r.exchange,
        region: r.region,
        focus: r.focus,
        currency: r.currency,
        terPercent: r.ter,
        dividendPolicy: r.dividend_policy,
        fundSizeMillions: r.fund_size_millions,
        fundSizeCurrency: r.fund_size_currency,
        riskClass: r.risk_class,
        perf1yPercent: r.perf_1y,
        perf3yPercentPa: r.perf_3y,
        perf5yPercentPa: r.perf_5y,
        perfAsOf: r.perf_as_of,
        status: r.status,
        note: r.note,
        sourceRef: r.source_ref,
        sourceDate: r.source_date,
        heldIn: r.isin ? (held.get(r.isin) ?? []) : [],
        quotes: own,
        priceChange: priceChange(own),
      };
    }),
    args,
  );
}

export async function candidateFacets(scope: TenantScope) {
  const rows = await scope
    .prepare(
      'SELECT DISTINCT region, currency FROM investment_candidates WHERE tenant_id = ?1 ORDER BY region, currency LIMIT 500',
    )
    .all<{ region: string | null; currency: string }>();
  return {
    regions: [...new Set(rows.results.flatMap((r) => (r.region ? [r.region] : [])))],
    currencies: [...new Set(rows.results.map((r) => r.currency))].sort(),
  };
}
