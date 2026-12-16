import { normAccount } from '../rules';
import type { Row } from '../changes';
import type { TenantScope } from '../tenancy';
import { period, minor } from '../mcp/read-common';
import {
  BANK_COUNTERPART_SQL,
  bankContextConflict,
  exactSum,
  flowBoundary,
  investmentError,
  normalizeVs,
  proposeInvestment,
  requireInvestmentOwner,
} from './domain';
import type { Allocation } from './schema';
import { SNAPSHOT_CONFLICT_COLUMNS, isOpenConflict } from './read';
import { ToolError } from '../mcp/tools';

const FLOWS_PER_SET = 20;
const MAX_SCAN = 5000;
const MAX_FLOWS_READ = 20000;
const COST_KEYS = ['fee', 'tax', 'insurance_risk'];

export type MatchInput = {
  from: string;
  to: string;
  maxSets?: number;
  skipTransactionIds?: string[];
};
type Candidate = { op: Record<string, unknown>; transactionId: string };

/**
 * Hromadně navrhne bankovní toky podle potvrzených mapovacích pravidel. Každá sada je běžný
 * neměnný návrh `proposeInvestment`, takže platí všechny jeho kontroly (claim legů, páry,
 * měny, CAS); nic se nezapíše bez výslovného schválení konkrétní sady.
 */
export async function proposeInvestmentMatches(
  scope: TenantScope,
  userId: string,
  input: MatchInput,
) {
  requireInvestmentOwner(scope);
  scope.require('transactions', 'read');
  const { from, to } = input;
  period(from, to);
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 3700) throw investmentError();
  const maxSets = input.maxSets ?? 5;
  if (!Number.isInteger(maxSets) || maxSets < 1 || maxSets > 10) throw investmentError();
  const skip = new Set(input.skipTransactionIds ?? []);
  if (skip.size > 500) throw investmentError();

  const [rulesResult, txResult, pendingResult] = await scope.batch([
    scope.prepare(
      `SELECT r.id,r.product_id,r.account_id,r.counterparty_account,r.vs,r.direction,r.valid_from,r.valid_to,p.currency,p.asset_type,p.account_id AS product_account_id FROM investment_mapping_rules r JOIN investment_products p ON p.tenant_id=r.tenant_id AND p.id=r.product_id WHERE r.tenant_id=?1 AND r.enabled=1 LIMIT 1001`,
    ),
    scope.prepare(
      `SELECT t.id,t.account_id,t.booked_at,t.amount,t.currency,t.counterparty_account,t.vs FROM transactions t WHERE t.tenant_id=?1 AND t.booked_at>=?2 AND t.booked_at<?3 AND t.amount!=0 AND t.account_id IN (SELECT account_id FROM investment_mapping_rules WHERE tenant_id=?1 AND enabled=1) AND t.id NOT IN (SELECT transaction_id FROM investment_flows WHERE tenant_id=?1 AND transaction_id IS NOT NULL) AND t.id NOT IN (SELECT pair_transaction_id FROM investment_flows WHERE tenant_id=?1 AND pair_transaction_id IS NOT NULL) ORDER BY t.booked_at,t.id LIMIT ${MAX_SCAN + 1}`,
      from,
      nextDay(to),
    ),
    scope.prepare(
      `SELECT coalesce(json_extract(j.value,'$.id'),json_extract(j.value,'$.values.id')) AS id,json_extract(j.value,'$.values.transaction_id') AS transaction_id,json_extract(j.value,'$.values.pair_transaction_id') AS pair_transaction_id FROM change_sets c, json_each(c.operations) j WHERE c.tenant_id=?1 AND c.status='proposed' AND json_extract(j.value,'$.entity')='investment_flows'`,
    ),
  ]);
  const rules = rulesResult!.results as Row[];
  if (rules.length > 1000) throw investmentError();
  const scanned = txResult!.results as Row[];
  const truncated = scanned.length > MAX_SCAN;
  const transactions = scanned.slice(0, MAX_SCAN);
  const pending = new Set(
    (pendingResult!.results as Row[]).flatMap((r) => [
      String(r.id),
      ...(r.transaction_id ? [`tx:${String(r.transaction_id)}`] : []),
      ...(r.pair_transaction_id ? [`tx:${String(r.pair_transaction_id)}`] : []),
    ]),
  );

  const skipped = {
    ambiguous: 0,
    needsFx: 0,
    insurance: 0,
    alreadyPending: 0,
    skippedByCaller: 0,
  };
  let unmapped = 0;
  const today = new Date().toISOString().slice(0, 10);
  const candidates: Candidate[] = [];
  const raw: { t: Row; rule: Row; amount: number }[] = [];
  const matchedProducts = new Map<string, Set<string>>();
  for (const t of transactions) {
    const amount = minor(Number(t.amount))!;
    const date = String(t.booked_at).slice(0, 10);
    const matching = rules.filter(
      (r) =>
        r.account_id === t.account_id &&
        r.counterparty_account === normAccount(String(t.counterparty_account ?? '')) &&
        r.vs === normalizeVs(t.vs as string | null) &&
        String(r.valid_from) <= String(t.booked_at) &&
        (r.valid_to === null || String(r.valid_to) >= date) &&
        r.direction === (amount < 0 ? 'out' : 'in'),
    );
    if (matching.length)
      matchedProducts.set(String(t.id), new Set(matching.map((r) => String(r.product_id))));
    if (!matching.length) {
      unmapped++;
      continue;
    }
    if (matching.length > 1) {
      skipped.ambiguous++;
      continue;
    }
    const rule = matching[0]!;
    if (rule.currency !== t.currency) {
      skipped.needsFx++;
      continue;
    }
    if (rule.asset_type === 'insurance') {
      skipped.insurance++;
      continue;
    }
    if (skip.has(String(t.id))) {
      skipped.skippedByCaller++;
      continue;
    }
    if (pending.has(`fm-${String(t.id)}`) || pending.has(`tx:${String(t.id)}`)) {
      skipped.alreadyPending++;
      continue;
    }
    raw.push({ t, rule, amount });
  }

  // Protějšek vlastního převodu určuje stejně jako bank(): nejdřív pair_id, jinak účtový pár do 3 dnů.
  // Tok nese datum odchozího legu a jeden pár se v jednom volání navrhne nejvýš jednou.
  const head = raw.slice(0, maxSets * FLOWS_PER_SET + 20);
  // Pohled investment_bank_legs je drahý (D1 hlásí přetížení), proto se počítá jen pro pohyby,
  // které mají pair_id nebo levně nalezený možný protějšek (jiný účet, ±3 dny, opačné znaménko).
  const possible = head.length
    ? (
        await scope
          .prepare(
            `SELECT t.id FROM json_each(?2) j CROSS JOIN transactions t ON t.tenant_id=?1 AND t.id=j.value WHERE t.pair_id IS NOT NULL OR EXISTS(SELECT 1 FROM transactions o WHERE o.tenant_id=?1 AND o.booked_at>=date(t.booked_at,'-3 days') AND o.booked_at<date(t.booked_at,'+4 days') AND o.account_id!=t.account_id AND ((o.currency=t.currency AND o.amount=-t.amount) OR (o.currency!=t.currency AND o.amount*t.amount<0)))`,
            JSON.stringify(head.map((h) => String(h.t.id))),
          )
          .all<{ id: string }>()
      ).results.map((r) => r.id)
    : [];
  const partnerRows = possible.length
    ? (
        await scope
          .prepare(
            `SELECT j.value AS id,
 (SELECT json_group_array(json_object('id',o.id,'amount',o.amount,'currency',o.currency,'date',substr(o.booked_at,1,10),'claimed',(EXISTS(SELECT 1 FROM investment_flows f WHERE f.tenant_id=?1 AND f.transaction_id=o.id) OR EXISTS(SELECT 1 FROM investment_flows f WHERE f.tenant_id=?1 AND f.pair_transaction_id=o.id)))) FROM transactions o WHERE o.tenant_id=?1 AND o.id IN (SELECT x.id FROM transactions x JOIN transactions s ON s.tenant_id=x.tenant_id AND s.id=j.value WHERE x.tenant_id=?1 AND s.pair_id IS NOT NULL AND x.pair_id=s.pair_id AND x.id!=s.id ORDER BY x.id LIMIT 3)) AS paired,
 (SELECT json_group_array(json_object('id',o.id,'amount',o.amount,'currency',o.currency,'date',substr(o.booked_at,1,10),'claimed',(EXISTS(SELECT 1 FROM investment_flows f WHERE f.tenant_id=?1 AND f.transaction_id=o.id) OR EXISTS(SELECT 1 FROM investment_flows f WHERE f.tenant_id=?1 AND f.pair_transaction_id=o.id)))) FROM transactions o WHERE o.tenant_id=?1 AND o.id IN (${BANK_COUNTERPART_SQL.replaceAll('?2', 'j.value')})) AS legs
 FROM json_each(?2) j`,
            JSON.stringify(possible),
          )
          .all<{ id: string; paired: string; legs: string }>()
      ).results
    : [];
  const partners = new Map(
    partnerRows.map((r) => {
      const paired = JSON.parse(r.paired) as Row[];
      return [r.id, paired.length ? paired : (JSON.parse(r.legs) as Row[])];
    }),
  );
  const claimedPairs = new Set<string>();
  for (const { t, rule, amount } of head) {
    const own = partners.get(String(t.id)) ?? [];
    if (own.length > 1) {
      skipped.ambiguous++;
      continue;
    }
    const other = own[0];
    let date = String(t.booked_at).slice(0, 10);
    if (other) {
      if (other.currency !== t.currency) {
        skipped.needsFx++;
        continue;
      }
      // Legy mapované na různé produkty jsou převod mezi produkty; jeden tok by druhý produkt ztratil.
      if (
        [...(matchedProducts.get(String(other.id)) ?? [])].some(
          (id) => id !== String(rule.product_id),
        )
      ) {
        skipped.ambiguous++;
        continue;
      }
      const key = [String(t.id), String(other.id)].sort().join('|');
      if (other.claimed || pending.has(`tx:${String(other.id)}`) || claimedPairs.has(key)) {
        skipped.alreadyPending++;
        continue;
      }
      claimedPairs.add(key);
      if (amount > 0) date = String(other.date);
    }
    const productBank = rule.product_account_id === t.account_id;
    const deposit = productBank ? amount > 0 : amount < 0;
    const amountMinor = Math.abs(amount);
    candidates.push({
      transactionId: String(t.id),
      op: {
        kind: 'record_flow',
        flowId: `fm-${String(t.id)}`,
        occurredAt: date,
        currency: t.currency,
        amountMinor,
        sourceRef: `Bankovní pohyb ${String(t.id)} podle mapování ${String(rule.id)}`,
        sourceDate: date,
        verification: 'verified',
        verifiedOn: today,
        evidenceState: 'complete',
        transactionId: String(t.id),
        allocations: [
          {
            productId: rule.product_id,
            amountMinor,
            kind: deposit ? 'principal_deposit' : 'principal_withdrawal',
          },
        ],
      },
    });
  }

  const chunks: Candidate[][] = [];
  for (let i = 0; i < candidates.length; i += FLOWS_PER_SET)
    chunks.push(candidates.slice(i, i + FLOWS_PER_SET));
  const created: { changeSetId: string; flowCount: number }[] = [];
  const failed: string[] = [];
  const flowsCreated = () => exactSum(created.map((c) => c.flowCount));
  let attempts = 0;
  // Rozpůlení jedné odmítnuté dvacítky na jednotlivé pohyby stojí nejvýš ~10 návrhů.
  const maxAttempts = maxSets + 40;
  let stoppedEarly: string | null = null;
  const propose = async (input: Candidate[]): Promise<void> => {
    const batch = input.slice(0, maxSets * FLOWS_PER_SET - flowsCreated());
    if (!batch.length || attempts >= maxAttempts || stoppedEarly) return;
    attempts++;
    try {
      const id = await proposeInvestment(scope, userId, {
        reason: `Párování investičních plateb podle mapování ${from} až ${to}`,
        operations: batch.map((c) => c.op),
      });
      created.push({ changeSetId: id, flowCount: batch.length });
    } catch (error) {
      // Jen validační odmítnutí se půlí; chyba prostředí (limit dotazů, D1) volání ukončí
      // a pohyby zůstanou kandidáty pro další volání.
      if (!(error instanceof ToolError)) {
        stoppedEarly ??= error instanceof Error ? error.message.slice(0, 200) : 'unknown';
        return;
      }
      if (batch.length === 1) {
        failed.push(batch[0]!.transactionId);
        return;
      }
      const half = Math.ceil(batch.length / 2);
      await propose(batch.slice(0, half));
      await propose(batch.slice(half));
    }
  };
  for (const chunk of chunks) {
    if (flowsCreated() >= maxSets * FLOWS_PER_SET || attempts >= maxAttempts || stoppedEarly) break;
    await propose(chunk);
  }
  const proposedFlows = exactSum(created.map((c) => c.flowCount));
  return {
    from,
    to,
    createdSets: created.map((c) => ({
      ...c,
      previewUrl: `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(c.changeSetId)}`,
    })),
    proposedFlows,
    remainingCandidates:
      Math.max(0, candidates.length - proposedFlows - failed.length) + raw.length - head.length,
    rejectedByValidation: failed.length,
    stoppedEarly,
    rejectedTransactionIds: failed.slice(0, 50),
    skipped,
    unmappedTransactions: unmapped,
    scannedTransactions: transactions.length,
    scanTruncated: truncated,
    requiresExplicitConfirmation: true,
  };
}

function nextDay(date: string) {
  return new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
}

type ProductRow = {
  id: string;
  name: string;
  platform: string;
  person_name: string;
  currency: string;
  account_id: string | null;
  closed_at: string | null;
  as_of: string | null;
  value: number | null;
  conflicting_sources: number | null;
  unreviewed_sources: number | null;
};

/**
 * Čistý přírůstek produktu k poslednímu vybranému platnému snímku: hodnota + výběry jistiny
 * a výplaty − vlastní vklady − příspěvky třetích stran − náklady placené mimo účet produktu,
 * jen z ověřených úplných zaznamenaných toků do data snímku. Bez toků je přírůstek neznámý.
 */
export async function productPerformance(scope: TenantScope) {
  scope.require('investments', 'read');
  const [productsResult, flowsResult] = await scope.batch([
    scope.prepare(
      `SELECT p.id,p.name,p.platform,ps.name AS person_name,p.currency,p.account_id,p.closed_at,v.as_of,v.value,${SNAPSHOT_CONFLICT_COLUMNS} FROM investment_products p JOIN persons ps ON ps.tenant_id=p.tenant_id AND ps.id=p.person_id LEFT JOIN valuations v ON v.id=(SELECT x.id FROM valuations x WHERE x.tenant_id=p.tenant_id AND x.product_id=p.id AND x.currency=p.currency AND x.selected=1 AND x.state='valid' AND x.value IS NOT NULL ORDER BY x.as_of DESC,x.id LIMIT 1) WHERE p.tenant_id=?1 ORDER BY p.name,p.id LIMIT 1001`,
    ),
    scope.prepare(
      `SELECT f.occurred_at,f.currency,f.allocations,f.verification,f.evidence_state,(SELECT group_concat(t.account_id) FROM transactions t WHERE t.tenant_id=f.tenant_id AND t.id IN (f.transaction_id,f.pair_transaction_id)) AS bank_accounts,${bankContextConflict('f')} AS bank_context_conflict FROM investment_flows f WHERE f.tenant_id=?1 ORDER BY f.occurred_at,f.id LIMIT ${MAX_FLOWS_READ + 1}`,
    ),
  ]);
  const products = productsResult!.results as ProductRow[];
  const flowRows = flowsResult!.results as Row[];
  if (products.length > 1000 || flowRows.length > MAX_FLOWS_READ) throw investmentError();
  const byId = new Map(products.map((p) => [p.id, p]));
  type Acc = {
    parts: Record<string, number[]>;
    eligible: number;
    ineligible: number;
    afterValuation: number;
    firstFlowAt: string | null;
  };
  const acc = new Map<string, Acc>(
    products.map((p) => [
      p.id,
      { parts: {}, eligible: 0, ineligible: 0, afterValuation: 0, firstFlowAt: null },
    ]),
  );
  for (const row of flowRows) {
    const allocations = (JSON.parse(String(row.allocations)) as Allocation[]).map((a) => ({
      ...a,
      currency: a.currency ?? String(row.currency),
      counterCurrency: a.counterCurrency ?? a.currency ?? String(row.currency),
    }));
    const involved = new Set<string>();
    for (const a of allocations) {
      involved.add(a.productId);
      if (a.counterProductId) involved.add(a.counterProductId);
    }
    const eligible =
      row.verification === 'verified' &&
      row.evidence_state === 'complete' &&
      !Number(row.bank_context_conflict);
    for (const id of involved) {
      const product = byId.get(id),
        state = acc.get(id);
      if (!product || !state) continue;
      const date = String(row.occurred_at);
      if (product.as_of !== null && date > product.as_of) {
        state.afterValuation++;
        continue;
      }
      if (!eligible) {
        state.ineligible++;
        continue;
      }
      state.eligible++;
      state.firstFlowAt ??= date;
      // Náklad stržený přímo z účtu produktu už je v hodnotě snímku, znovu se neodečte.
      const insideProduct =
        product.account_id !== null &&
        String(row.bank_accounts ?? '')
          .split(',')
          .includes(product.account_id);
      for (const [key, value] of Object.entries(
        flowBoundary(allocations, new Set([id]), product.currency),
      ))
        if (!(insideProduct && COST_KEYS.includes(key))) (state.parts[key] ??= []).push(value);
    }
  }
  const sum = (state: Acc, key: string) => exactSum(state.parts[key] ?? []);
  const items = products.map((p) => {
    const state = acc.get(p.id)!;
    const valueMinor = minor(p.value);
    const contributions = sum(state, 'ownContributions'),
      withdrawals = sum(state, 'withdrawals'),
      payouts = exactSum([sum(state, 'dividend'), sum(state, 'interest'), sum(state, 'coupon')]),
      thirdParty = sum(state, 'third_party'),
      costs = exactSum([sum(state, 'fee'), sum(state, 'tax'), sum(state, 'insurance_risk')]);
    const conflict =
      valueMinor !== null && isOpenConflict(p.conflicting_sources, p.unreviewed_sources);
    const known = valueMinor !== null && !conflict && state.eligible > 0;
    return {
      productId: p.id,
      name: p.name,
      platform: p.platform,
      personName: p.person_name,
      currency: p.currency,
      closedAt: p.closed_at,
      valueMinor,
      valueAsOf: p.as_of,
      contributionsMinor: contributions,
      withdrawalsMinor: withdrawals,
      payoutsMinor: payouts,
      thirdPartyMinor: thirdParty,
      costsOutsideMinor: costs,
      netContributedMinor: exactSum([contributions, thirdParty, -withdrawals]),
      netGainMinor: known
        ? exactSum([valueMinor, withdrawals, payouts, -contributions, -thirdParty, -costs])
        : null,
      netGainState:
        valueMinor === null
          ? 'no_valuation'
          : conflict
            ? 'snapshot_conflict'
            : state.eligible === 0
              ? 'no_recorded_flows'
              : 'known',
      recordedFlowCount: state.eligible,
      unverifiedOrIncompleteFlows: state.ineligible,
      flowsAfterValuation: state.afterValuation,
      firstRecordedFlowAt: state.firstFlowAt,
    };
  });
  const totals = new Map<string, { value: number[]; gain: number[]; net: number[] }>();
  for (const item of items) {
    if (item.netGainMinor === null) continue;
    const t = totals.get(item.currency) ?? { value: [], gain: [], net: [] };
    t.value.push(item.valueMinor!);
    t.gain.push(item.netGainMinor);
    t.net.push(item.netContributedMinor);
    totals.set(item.currency, t);
  }
  return {
    items,
    byCurrency: [...totals].map(([currency, t]) => ({
      currency,
      productsWithKnownGain: t.gain.length,
      valueMinor: exactSum(t.value),
      netContributedMinor: exactSum(t.net),
      netGainMinor: exactSum(t.gain),
    })),
    basis: 'recorded_verified_flows_until_latest_valuation',
    historyCoverageVerified: false,
    valuationsNotSimultaneous: true,
    returnsCalculated: false,
    note: 'Čistý přírůstek vychází jen ze zaznamenaných ověřených plateb do data posledního snímku. Chybějící starší vklady ho nadhodnotí; nejde o XIRR ani TWR.',
  };
}
