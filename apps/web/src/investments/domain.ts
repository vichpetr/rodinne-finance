import {
  type ChangeSnapshot,
  type Operation,
  type Row,
  ChangeError,
  proposeChanges,
} from '../changes';
import { INVESTMENT_POLICY, INVESTMENT_ENTITIES } from '../investment-policy';
import { sha256Hex } from '../crypto';
import { normAccount } from '../rules';
import type { TenantScope } from '../tenancy';
import { ToolError } from '../mcp/tools';
import { calendarDate, minor, period } from '../mcp/read-common';
import { opaqueId, ownData } from '../mcp/write-validation';
import { investmentProposalSchema, type Allocation } from './schema';
import { isIsin } from './isin';
import { positionValue, type Position } from './positions';
import {
  FLOW_SOURCE_HINT,
  FlowSourceConflictError,
  type ProposedFlow,
  describeFlow,
  flowSourceKey,
  pendingFlowSourceWarnings,
} from './flow-source';

export const BANK_COUNTERPART_SQL = `SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=?1 AND a.id=?2 AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND (a.currency!=b.currency OR a.amount=-b.amount) AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3`;
export const BANK_UNBALANCED_SQL = `SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=?1 AND a.id=?2 AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND a.currency=b.currency AND a.amount!=-b.amount AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3`;
// Levná nadmnožina podmínek BANK_COUNTERPART_SQL a BANK_UNBALANCED_SQL: jiný účet, ±3 dny, opačné
// znaménko a číslo účtu nebo IBAN protějšku obsažené v protiúčtu. Drahý pohled se bez ní vůbec nepřipravuje.
export const BANK_POSSIBLE_SQL = `SELECT 1 FROM transactions pt JOIN transactions po ON po.tenant_id=pt.tenant_id AND po.booked_at>=date(pt.booked_at,'-3 days') AND po.booked_at<date(pt.booked_at,'+4 days') AND po.account_id!=pt.account_id AND po.amount*pt.amount<0 JOIN accounts pa ON pa.tenant_id=po.tenant_id AND pa.id=po.account_id WHERE pt.tenant_id=?1 AND pt.id=?2 AND (pa.number IS NULL OR instr(upper(replace(pt.counterparty_account,' ','')),upper(ltrim(CASE WHEN instr(replace(pa.number,' ',''),'-')>0 THEN substr(replace(pa.number,' ',''),instr(replace(pa.number,' ',''),'-')+1) ELSE replace(pa.number,' ','') END,'0')))>0 OR (pa.iban IS NOT NULL AND instr(upper(replace(pt.counterparty_account,' ','')),upper(replace(pa.iban,' ','')))>0)) LIMIT 1`;
// Levná BANK_POSSIBLE_SQL jde před drahým pohledem: seznam toků ji vyhodnocuje pro každý tok a bez ní
// trvá stránka Investice desítky sekund a přetíží D1.
export function bankContextConflict(alias: 'f' | 'NEW'): string {
  const bind = (sql: string) =>
    sql.replaceAll('?1', `${alias}.tenant_id`).replaceAll('?2', `${alias}.transaction_id`);
  return `(${alias}.transaction_id IS NOT NULL AND (
 NOT EXISTS(SELECT 1 FROM transactions current WHERE current.tenant_id=${alias}.tenant_id AND current.id=${alias}.transaction_id AND abs(current.amount)=${alias}.amount AND current.currency=${alias}.currency AND substr(current.booked_at,1,10)=${alias}.occurred_at)
 OR (${alias}.pair_transaction_id IS NULL AND EXISTS(${bind(BANK_POSSIBLE_SQL)}) AND (EXISTS(${bind(BANK_UNBALANCED_SQL)}) OR EXISTS(${bind(BANK_COUNTERPART_SQL)})))
 OR (${alias}.pair_transaction_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=${alias}.tenant_id AND a.id=${alias}.transaction_id AND b.id=${alias}.pair_transaction_id AND b.amount=${alias}.pair_amount AND b.currency=${alias}.pair_currency AND substr(b.booked_at,1,10)=${alias}.pair_occurred_at AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND a.amount<0 AND b.amount>0 AND (a.currency!=b.currency OR a.amount=-b.amount) AND ((a.pair_id IS NULL AND b.pair_id IS NULL) OR a.pair_id=b.pair_id)))
 OR EXISTS(SELECT 1 FROM transactions current JOIN transactions other ON other.tenant_id=current.tenant_id AND other.pair_id=current.pair_id WHERE current.tenant_id=${alias}.tenant_id AND current.id=${alias}.transaction_id AND current.pair_id IS NOT NULL AND (EXISTS(SELECT 1 FROM investment_flows claimed WHERE claimed.tenant_id=other.tenant_id AND claimed.transaction_id=other.id AND claimed.id!=${alias}.id) OR EXISTS(SELECT 1 FROM investment_flows claimed WHERE claimed.tenant_id=other.tenant_id AND claimed.pair_transaction_id=other.id AND claimed.id!=${alias}.id)))
 ))`;
}
export const investmentError = () =>
  new ToolError(
    'Neplatný investiční kontext, neúplný důkaz nebo změněná data. Zkontrolujte náhled a zdroj.',
  );
export const normalizeVs = (value: string | null) => (value ?? '').trim().replace(/^0+/, '') || '0';
export function decimal(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 200 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value))
    throw new ToolError(
      'Množství a cena musí být nezáporný přesný desetinný text s tečkou, bez exponentu a oddělovačů tisíců.',
    );
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}
const POSITIONS_LIMIT = 32768;
/** Rozpis titulů: kusy, cena nebo hodnota s měnou; součet v měně snímku nesmí převýšit jeho hodnotu. */
export function positionsText(
  raw: unknown,
  snapshotValue: number | null,
  currency: string,
): string | null {
  if (raw === null || raw === undefined) return null;
  const list = (raw as Position[]).map((p) => {
    const quantity = decimal(p.quantity),
      price = decimal(p.price);
    if (!p.name.trim()) throw investmentError();
    if (p.isin && !isIsin(p.isin))
      throw new ToolError(`ISIN u titulu „${p.name}“ nemá platnou kontrolní číslici.`);
    if (price !== null && !p.priceCurrency)
      throw new ToolError(`Cena titulu „${p.name}“ nemá měnu.`);
    if ((p.valueMinor ?? null) !== null && !p.currency)
      throw new ToolError(`Hodnota titulu „${p.name}“ nemá měnu.`);
    if (quantity === null && (p.valueMinor ?? null) === null)
      throw new ToolError(`Titul „${p.name}“ nemá počet kusů ani hodnotu.`);
    minor(p.valueMinor ?? null);
    return {
      name: p.name,
      ticker: p.ticker ?? null,
      isin: p.isin ?? null,
      quantity,
      unit: quantity === null ? null : (p.unit ?? 'ks'),
      price,
      priceCurrency: price === null ? null : p.priceCurrency!,
      valueMinor: p.valueMinor ?? null,
      currency: (p.valueMinor ?? null) === null ? null : p.currency!,
    };
  });
  const values = list.map((p) => positionValue(p));
  if (
    snapshotValue !== null &&
    // Zaokrouhlení nejvýš jedna nejmenší jednotka na titul.
    exactSum(values.map((v) => (v && !v.derived && v.currency === currency ? v.valueMinor : 0))) >
      snapshotValue + list.length
  )
    throw new ToolError('Součet hodnot titulů je vyšší než hodnota snímku.');
  const text = JSON.stringify(list);
  if (text.length > POSITIONS_LIMIT)
    throw new ToolError('Rozpis titulů je příliš dlouhý, zkraťte názvy.');
  return text;
}
function percentText(value: unknown, max100 = true): string | null {
  const text = decimal(value);
  if (text === null) return null;
  const [int, frac] = text.split('.') as [string, string?];
  if (max100 && (BigInt(int) > 100n || (BigInt(int) === 100n && frac)))
    throw new ToolError('Procento musí být nejvýš 100.');
  return text;
}
export function exactSum(values: number[]): number {
  const sum = values.reduce((a, b) => a + BigInt(minor(b)!), 0n);
  return minor(Number(sum))!;
}
export function requireInvestmentOwner(scope: TenantScope) {
  scope.require('investments', 'write');
  if (scope.membership.role !== 'owner') throw investmentError();
}
function snapshot(entity: string, id: string, row: Row): ChangeSnapshot {
  return {
    entity,
    id,
    values: Object.fromEntries(
      Object.entries(row).filter(
        ([k]) =>
          !['id', 'tenant_id', 'created_at', 'updated_at', 'change_set_id', 'oversized'].includes(
            k,
          ),
      ),
    ),
  };
}
/** S `warnings` navíc ohlásí kolize klíče zdroje toku s jinými čekajícími sadami. */
export async function proposeInvestment(
  scope: TenantScope,
  userId: string,
  input: unknown,
  warnings?: string[],
  source: 'mcp' | 'ui' = 'mcp',
): Promise<string> {
  requireInvestmentOwner(scope);
  if (!ownData(input)) throw investmentError();
  const validated = await investmentProposalSchema['~standard'].validate(input);
  if (validated.issues) throw investmentError();
  const parsed = validated.value;
  const nonBlank = (value: unknown) => {
    if (typeof value === 'string' && !value.trim()) throw investmentError();
  };
  nonBlank(parsed.reason);
  for (const op of parsed.operations) {
    for (const key of [
      'name',
      'platform',
      'sourceRef',
      'unit',
      'sourceLocator',
      'reviewNote',
      'discountNote',
      'isin',
      'shareClass',
      'ticker',
      'exchange',
      'region',
      'focus',
      'note',
    ])
      nonBlank(op[key]);
    if (op.fxEvidence) nonBlank((op.fxEvidence as { sourceRef: string }).sourceRef);
    for (const item of [
      ...((op.allocations ?? []) as { fxSourceRef?: string }[]),
      ...((op.insuranceBreakdowns ?? []) as { sourceRef?: string }[]),
      ...((op.aliases ?? []) as { name?: string }[]),
    ])
      for (const key of ['fxSourceRef', 'sourceRef', 'name'])
        nonBlank((item as Record<string, unknown>)[key]);
  }

  const expected = new Map<string, ChangeSnapshot>();
  const virtual = new Map<string, Row | null>();
  if (
    parsed.operations.reduce(
      (n, op) => n + (Array.isArray(op.allocations) ? op.allocations.length : 0),
      0,
    ) > 100
  )
    throw investmentError();
  const columns = (entity: string) => {
    if (entity === 'transactions')
      return [
        'account_id',
        'booked_at',
        'amount',
        'currency',
        'counterparty_name',
        'bank_tx_id',
        'counterparty_account',
        'vs',
        'pair_id',
      ];
    if (entity === 'accounts')
      return [
        'name',
        'number',
        'iban',
        'bank_code',
        'currency',
        'kind',
        'owner_person_id',
        'closed_at',
      ];
    if (entity === 'persons') return ['name', 'active'];
    const spec = INVESTMENT_ENTITIES[entity as keyof typeof INVESTMENT_ENTITIES];
    if (!spec) throw investmentError();
    return spec.columns;
  };
  const numeric = new Set([
    'amount',
    'value',
    'cash',
    'costs',
    'selected',
    'active',
    'enabled',
    'discount_amount',
    'risk_class',
  ]);
  const prepareRead = (entity: string, id: string) => {
    const cols = columns(entity);
    const limit = (col: string) =>
      [
        'allocations',
        'aliases',
        'resolved_sources',
        'fx_evidence',
        'insurance_evidence',
        'positions',
      ].includes(col)
        ? 32768
        : 1000;
    return scope.prepare(
      `SELECT id,${cols.map((col) => (numeric.has(col) ? col : `CASE WHEN length(${col})>${limit(col)} THEN NULL ELSE ${col} END AS ${col}`)).join(',')}, max(0,${cols
        .filter((c) => !numeric.has(c))
        .map((col) => `coalesce(length(${col})>${limit(col)},0)`)
        .join(',')}) AS oversized FROM ${entity} WHERE tenant_id=?1 AND id=?2`,
      id,
    );
  };
  const remember = (entity: string, id: string, row: Row | null) => {
    if (row?.oversized) throw investmentError();
    if (!expected.has(`${entity}:${id}`))
      expected.set(
        `${entity}:${id}`,
        row ? snapshot(entity, id, row) : { entity, id, values: null },
      );
    virtual.set(`${entity}:${id}`, row);
  };
  const preload = new Map<string, { entity: string; id: string }>();
  const add = (entity: string, id: unknown) => {
    if (typeof id === 'string') {
      opaqueId(id);
      preload.set(`${entity}:${id}`, { entity, id });
    }
  };
  for (const op of parsed.operations) {
    for (const [key, entity] of Object.entries({
      productId: 'investment_products',
      personId: 'persons',
      accountId: 'accounts',
      flowId: 'investment_flows',
      valuationId: 'valuations',
      mappingId: 'investment_mapping_rules',
      planId: 'investment_plans',
      rateId: 'investment_fee_rates',
      costId: 'investment_costs',
      candidateId: 'investment_candidates',
      quoteId: 'investment_candidate_quotes',
      transactionId: 'transactions',
      pairTransactionId: 'transactions',
    }))
      add(entity, op[key]);
    for (const proof of (op.insuranceBreakdowns ?? []) as { productId: string }[])
      add('investment_products', proof.productId);
    for (const a of (op.allocations ?? []) as Allocation[]) {
      add('investment_products', a.productId);
      add('investment_products', a.counterProductId);
      add('investment_plans', a.planId);
    }
  }
  if (preload.size > 60) throw investmentError();
  const loaded = preload.size
    ? await scope.batch([...preload.values()].map(({ entity, id }) => prepareRead(entity, id)))
    : [];
  [...preload.values()].forEach(({ entity, id }, i) =>
    remember(entity, id, (loaded[i]!.results[0] as Row) ?? null),
  );
  const operations: Operation[] = [];
  const read = async (entity: string, id: unknown, required = true): Promise<Row | null> => {
    if (typeof id !== 'string') throw investmentError();
    opaqueId(id);
    const key = `${entity}:${id}`;
    if (!virtual.has(key)) {
      if (expected.size >= 80) throw investmentError();
      remember(entity, id, await prepareRead(entity, id).first<Row>());
    }
    const row = virtual.get(key) ?? null;
    if (!row && required) throw investmentError();
    return row;
  };
  const put = async (entity: string, id: string, values: Row) => {
    const previous = await read(entity, id, false);
    operations.push(
      previous
        ? { action: 'update', entity, id, values }
        : { action: 'insert', entity, values: { id, ...values } },
    );
    virtual.set(`${entity}:${id}`, { ...previous, id, ...values });
  };
  const sourceKeys = new Map<string, string>();
  let unchanged = 0;
  /** Sazba a náklad: stejný řádek zdroje jen jednou, opakované zpracování beze změny nic nezapíše. */
  const putEvidence = async (
    entity: 'investment_fee_rates' | 'investment_costs',
    id: string,
    values: Row,
    correction: boolean,
    economic: string[],
  ) => {
    const key = `${entity}:${String(values.source_key)}`;
    const duplicate =
      (sourceKeys.has(key) && sourceKeys.get(key) !== id) ||
      (await scope
        .prepare(
          `SELECT 1 FROM ${entity} WHERE tenant_id=?1 AND source_key=?2 AND id!=?3`,
          values.source_key,
          id,
        )
        .first());
    if (duplicate)
      throw new ToolError(
        'Stejný řádek zdroje už je zaznamenaný pod jiným ID. Duplicita nevznikne; opravte původní záznam.',
      );
    sourceKeys.set(key, id);
    const current = await read(entity, id, false);
    if (current) {
      const changed = Object.keys(values).filter((k) => current[k] !== values[k]);
      if (!changed.length) {
        unchanged++;
        return;
      }
      if (!correction && changed.some((k) => economic.includes(k)))
        throw new ToolError(
          entity === 'investment_fee_rates'
            ? 'Změna sazby se zapisuje jako nový řádek s validFrom; minulost se nepřepisuje. Oprava chybně přepsaného údaje vyžaduje correction:true.'
            : 'Skutečný náklad nenahrazuje odhad přepisem: zapište nový záznam. Oprava chybně přepsaného údaje vyžaduje correction:true.',
        );
    }
    await put(entity, id, values);
  };
  /** Stav po dosud zpracovaných operacích sady; tok smazaný nebo přeložený dřív v sadě klíč uvolní. */
  const uniqueFlowSource = async (flow: ProposedFlow) => {
    const holds = (id: string) => {
      const row = virtual.get(`investment_flows:${id}`);
      return row !== undefined ? row?.source_key === flow.key : null;
    };
    for (const other of flowSources)
      if (other.flowId !== flow.flowId && holds(other.flowId))
        throw new FlowSourceConflictError(
          `Stejný zdroj jako ${describeFlow(flow)} má v téže sadě ${describeFlow(other)}. ${FLOW_SOURCE_HINT}`,
        );
    const stored = (
      await scope
        .prepare(
          'SELECT id,occurred_at,amount,currency FROM investment_flows WHERE tenant_id=?1 AND source_key=?2 AND id!=?3 LIMIT 5',
          flow.key,
          flow.flowId,
        )
        .all<{ id: string; occurred_at: string; amount: number; currency: string }>()
    ).results.find((row) => holds(row.id) ?? true);
    if (stored)
      throw new FlowSourceConflictError(
        `Stejný zdroj jako ${describeFlow(flow)} už nese uložený tok ${stored.id} (${stored.occurred_at}, amountMinor ${stored.amount} ${stored.currency}). ${FLOW_SOURCE_HINT}`,
      );
  };
  const product = async (id: unknown, currency?: unknown, day?: unknown) => {
    const p = (await read('investment_products', id))!;
    if (
      (currency && p.currency !== currency) ||
      (p.closed_at && day && String(p.closed_at) < String(day))
    )
      throw investmentError();
    return p;
  };
  const dates = (...values: unknown[]) => {
    for (const v of values)
      if (v != null && (typeof v !== 'string' || !calendarDate(v))) throw investmentError();
  };
  const selectedBuckets = new Map<string, string | null>();
  const selected = async (p: unknown, date: unknown, currency: unknown) => {
    const key = JSON.stringify([p, date, currency]);
    if (!selectedBuckets.has(key)) {
      const row = await scope
        .prepare(
          'SELECT id FROM valuations WHERE tenant_id=?1 AND product_id=?2 AND as_of=?3 AND currency=?4 AND selected=1',
          p,
          date,
          currency,
        )
        .first<{ id: string }>();
      selectedBuckets.set(key, row?.id ?? null);
    }
    const id = selectedBuckets.get(key);
    if (id) await read('valuations', id);
    return { key, id };
  };
  const bank = async (txId: unknown, requestedPair: unknown, event: Row) => {
    let tx = (await read('transactions', txId))!;
    minor(tx.amount as number);
    let pair = tx.pair_id
      ? (
          await scope
            .prepare(
              'SELECT id FROM transactions WHERE tenant_id=?1 AND pair_id=?2 AND id!=?3 ORDER BY id LIMIT 3',
              tx.pair_id,
              tx.id,
            )
            .all<{ id: string }>()
        ).results
      : [];
    const possible =
      typeof requestedPair === 'string' ||
      !!(await scope.prepare(BANK_POSSIBLE_SQL, tx.id).first());
    if (!pair.length && possible) {
      pair = (await scope.prepare(BANK_COUNTERPART_SQL, tx.id).all<{ id: string }>()).results;
      if (typeof requestedPair === 'string' && !pair.some((row) => row.id === requestedPair))
        pair = (
          await scope
            .prepare(
              BANK_COUNTERPART_SQL.replace('ORDER BY b.id LIMIT 3', 'AND b.id=?3'),
              tx.id,
              requestedPair,
            )
            .all<{ id: string }>()
        ).results;
    }
    if (!tx.pair_id && pair.length > 1 && typeof requestedPair === 'string')
      pair = pair.filter((row) => row.id === requestedPair);
    if (!pair.length && possible && (await scope.prepare(BANK_UNBALANCED_SQL, tx.id).first()))
      throw new ToolError(
        'Vlastní protějšek má jinou nativní částku. Vyžaduje doložený rozpis a kontrolu; nevzniknou dva vklady.',
      );
    if (pair.length > 1) throw investmentError();
    let other: Row | null = null;
    if (pair.length) {
      other = (await read('transactions', pair[0]!.id))!;
      minor(other.amount as number);
      if (
        !tx.pair_id &&
        typeof requestedPair !== 'string' &&
        (await scope.prepare(BANK_COUNTERPART_SQL, other.id).all()).results.length > 1
      )
        throw new ToolError(
          'Protější pohyb má více možných párů. Zvolte druhou stranu převodu výslovně.',
        );
      if (requestedPair && requestedPair !== other.id) throw investmentError();
      if ((tx.amount as number) > 0) [tx, other] = [other, tx];
      const a = (await read('accounts', tx.account_id))!,
        b = (await read('accounts', other.account_id))!;
      if (
        !calendarDate(String(tx.booked_at).slice(0, 10)) ||
        !calendarDate(String(other.booked_at).slice(0, 10)) ||
        Math.abs(Date.parse(String(tx.booked_at)) - Date.parse(String(other.booked_at))) /
          86400000 >
          3 ||
        ((tx.pair_id !== null || other.pair_id !== null) && tx.pair_id !== other.pair_id) ||
        tx.account_id === other.account_id ||
        (tx.amount as number) >= 0 ||
        Number(other.amount) <= 0 ||
        (tx.currency === other.currency && other.amount !== -Number(tx.amount)) ||
        ![
          a.number && a.bank_code ? normAccount(`${a.number}/${a.bank_code}`).toUpperCase() : null,
          a.iban ? normAccount(String(a.iban)).toUpperCase() : null,
        ].includes(normAccount(String(other.counterparty_account ?? '')).toUpperCase()) ||
        ![
          b.number && b.bank_code ? normAccount(`${b.number}/${b.bank_code}`).toUpperCase() : null,
          b.iban ? normAccount(String(b.iban)).toUpperCase() : null,
        ].includes(normAccount(String(tx.counterparty_account ?? '')).toUpperCase())
      ) {
        throw new ToolError(
          'Bankovní pár nemá jednoznačný měnový a účtový důkaz. Vyžaduje kontrolu; bez doloženého FX nelze vytvořit dva toky ani hádat přepočet.',
        );
      }
    } else if (requestedPair) throw investmentError();
    if (
      event.currency !== tx.currency ||
      event.amount !== Math.abs(tx.amount as number) ||
      event.occurred_at !== String(tx.booked_at).slice(0, 10)
    )
      throw investmentError();
    for (const a of JSON.parse(String(event.allocations)) as Allocation[]) {
      if (other) {
        const p = await product(a.productId);
        if (a.kind === 'principal_deposit' && p.account_id !== other.account_id)
          throw investmentError();
        if (
          ['principal_withdrawal', 'dividend', 'interest', 'coupon'].includes(a.kind) &&
          p.account_id !== tx.account_id
        )
          throw investmentError();
        if (a.kind === 'internal_transfer') {
          const destination = await product(a.counterProductId);
          if (p.account_id !== tx.account_id || destination.account_id !== other.account_id)
            throw investmentError();
        }
      } else {
        const p = await product(a.productId);
        const productBank = p.account_id === tx.account_id;
        if (a.kind === 'internal_transfer') {
          const dest = await product(a.counterProductId);
          if (
            Number(tx.amount) < 0
              ? p.account_id !== tx.account_id
              : dest.account_id !== tx.account_id
          )
            throw investmentError();
        }
        if (
          a.kind === 'principal_deposit' &&
          (productBank ? Number(tx.amount) <= 0 : Number(tx.amount) >= 0)
        )
          throw investmentError();
        if (
          ['principal_withdrawal', 'dividend', 'interest', 'coupon'].includes(a.kind) &&
          (productBank ? Number(tx.amount) >= 0 : Number(tx.amount) <= 0)
        )
          throw investmentError();
      }
      if (a.kind === 'purchase_within_account') {
        const p = await product(a.productId);
        if (p.account_id !== tx.account_id && p.account_id !== other?.account_id)
          throw investmentError();
      }
    }
    if (other && tx.currency !== other.currency && event.evidence_state === 'complete') {
      if (!event.fx_evidence)
        throw new ToolError('Chybí doložený FX rozpis obou nativních bankovních stran.');
      const allocations = JSON.parse(String(event.allocations)) as Allocation[];
      const creditAmounts: number[] = [],
        debitAmounts: number[] = [];
      for (const allocation of allocations) {
        const p = await product(allocation.productId),
          currency = allocation.currency ?? event.currency;
        if (allocation.kind === 'internal_transfer') {
          const cp = await product(allocation.counterProductId);
          if (
            cp.account_id === other.account_id &&
            (allocation.counterCurrency ?? currency) === other.currency
          )
            creditAmounts.push(allocation.counterAmountMinor ?? allocation.amountMinor!);
        } else if (
          p.account_id === other.account_id &&
          currency === other.currency &&
          allocation.amountMinor !== null
        )
          creditAmounts.push(allocation.amountMinor);
        if (
          p.account_id === tx.account_id &&
          currency === tx.currency &&
          allocation.amountMinor !== null &&
          allocation.kind !== 'internal_transfer'
        )
          debitAmounts.push(allocation.amountMinor);
      }
      if (!(
        (creditAmounts.length === allocations.length && exactSum(creditAmounts) === other.amount) ||
        (debitAmounts.length === allocations.length &&
          exactSum(debitAmounts) === -Number(tx.amount))
      ))
        throw new ToolError(
          'Produktový rozpis neodpovídá druhému nativnímu bankovnímu legu. Složitý FX rozpis ponechte jako neúplný, nikoli odhadnutý příspěvek.',
        );
    }
    return {
      transaction_id: tx.id,
      pair_transaction_id: other?.id ?? null,
      pair_amount: other ? Number(other.amount) : null,
      pair_currency: other?.currency ?? null,
      pair_occurred_at: other ? String(other.booked_at).slice(0, 10) : null,
    };
  };
  const flowSources: ProposedFlow[] = [];
  for (const [index, op] of parsed.operations.entries()) {
    for (const key of [
      'productId',
      'personId',
      'accountId',
      'flowId',
      'planId',
      'mappingId',
      'valuationId',
      'transactionId',
      'pairTransactionId',
      'rateId',
      'costId',
      'candidateId',
      'quoteId',
    ])
      if (op[key] != null) {
        if (typeof op[key] !== 'string') throw investmentError();
        opaqueId(op[key] as string);
      }
    if (op.kind === 'remove_flow') {
      const current = (await read('investment_flows', op.flowId))!;
      if (current.transaction_id) await read('transactions', current.transaction_id);
      if (current.pair_transaction_id) await read('transactions', current.pair_transaction_id);
      operations.push({ action: 'delete', entity: 'investment_flows', id: String(op.flowId) });
      virtual.set(`investment_flows:${op.flowId}`, null);
      continue;
    }
    if (op.kind === 'remove_snapshot') {
      const target = (await read('valuations', op.valuationId))!;
      if (!expected.get(`valuations:${target.id}`)?.values) throw investmentError();
      if (!target.product_id || target.statement_id)
        throw new ToolError(
          'Odstranit jde jen produktový snímek zadaný ručně, z tabulky nebo přes MCP; snímky z výpisů se mažou s výpisem.',
        );
      await product(target.product_id);
      const bucket = await selected(target.product_id, target.as_of, target.currency);
      const blockers = await scope.batch([
        scope.prepare(
          'SELECT id FROM valuations WHERE tenant_id=?1 AND product_id=?2 AND as_of=?3 AND currency=?4 AND id!=?5 LIMIT 51',
          target.product_id,
          target.as_of,
          target.currency,
          target.id,
        ),
        scope.prepare(
          'SELECT (SELECT count(*) FROM investment_costs WHERE tenant_id=?1 AND valuation_id=?2)+(SELECT count(*) FROM valuation_holdings WHERE tenant_id=?1 AND valuation_id=?2) AS n',
          target.id,
        ),
      ]);
      const siblings = new Set(
        (blockers[0]!.results as { id: string }[])
          .map((r) => r.id)
          .filter((id) => virtual.get(`valuations:${id}`) !== null),
      );
      for (const row of virtual.values())
        if (
          row &&
          row.id !== target.id &&
          row.product_id === target.product_id &&
          row.as_of === target.as_of &&
          row.currency === target.currency
        )
          siblings.add(String(row.id));
      if (bucket.id === target.id && siblings.size)
        throw new ToolError(
          'Snímek je vybraný mezi více zdroji ke stejnému dni; nejdřív vyberte jiný (select_snapshot), pak ho odstraňte.',
        );
      if ((blockers[1]!.results[0] as { n: number }).n)
        throw new ToolError(
          'Na snímek odkazuje náklad nebo rozpis pozic; nejdřív odstraňte náklad (remove_cost).',
        );
      operations.push({ action: 'delete', entity: 'valuations', id: String(target.id) });
      virtual.set(`valuations:${target.id}`, null);
      if (bucket.id === target.id) selectedBuckets.set(bucket.key, null);
      continue;
    }
    if (op.kind === 'remove_product') {
      const p = (await read('investment_products', op.productId))!;
      const flows = await scope
        .prepare(
          `SELECT 1 FROM investment_flows f, json_each(f.allocations) j WHERE f.tenant_id=?1
            AND (json_extract(j.value,'$.productId')=?2 OR json_extract(j.value,'$.counterProductId')=?2) LIMIT 1`,
          p.id,
        )
        .first();
      const holds = (row: Row | null | undefined) =>
        !!row &&
        typeof row.allocations === 'string' &&
        (JSON.parse(row.allocations) as Allocation[]).some(
          (a) => a.productId === p.id || a.counterProductId === p.id,
        );
      if (
        flows ||
        [...virtual.entries()].some(([k, row]) => k.startsWith('investment_flows:') && holds(row))
      )
        throw new ToolError(
          'Produkt má zaznamenané toky; ty jsou historie a produkt s nimi odstranit nejde. Uzavřete ho (closedAt).',
        );
      const stored = (
        await scope.batch(
          [
            'valuations',
            'investment_mapping_rules',
            'investment_plans',
            'investment_fee_rates',
            'investment_costs',
            'loans',
          ].map((entity) =>
            scope.prepare(
              `SELECT '${entity}' AS entity, id FROM ${entity} WHERE tenant_id=?1 AND product_id=?2 LIMIT 101`,
              p.id,
            ),
          ),
        )
      ).flatMap((r) => r.results as { entity: string; id: string }[]);
      const remaining = new Set(
        stored
          .filter((r) => virtual.get(`${r.entity}:${r.id}`) !== null)
          .map((r) => `${r.entity}:${r.id}`),
      );
      for (const [key, row] of virtual)
        if (row && row.product_id === p.id && !key.startsWith('investment_products:'))
          remaining.add(key);
      if (remaining.size) {
        const snapshots = [...remaining].filter((k) => k.startsWith('valuations:')).length;
        throw new ToolError(
          snapshots === remaining.size
            ? `Produkt má ${snapshots} snímků; v téže sadě je nejdřív odstraňte (remove_snapshot), pak produkt.`
            : 'Na produkt odkazuje mapování, plán, sazba, náklad nebo úvěr; nejdřív je odstraňte či přesměrujte.',
        );
      }
      operations.push({ action: 'delete', entity: 'investment_products', id: String(p.id) });
      virtual.set(`investment_products:${p.id}`, null);
      continue;
    }
    if (op.kind === 'set_product') {
      dates(op.closedAt);
      const person = (await read('persons', op.personId))!;
      if (!person.active) throw investmentError();
      if (op.accountId) await read('accounts', op.accountId);
      const aliases = (op.aliases ?? []) as { name: string; from: string; to?: string | null }[];
      for (const a of aliases) {
        dates(a.from, a.to);
        period(a.from, a.to ?? undefined);
      }
      await put('investment_products', String(op.productId), {
        name: op.name,
        platform: op.platform,
        asset_type: op.assetType,
        person_id: op.personId,
        currency: op.currency,
        isin: op.isin ?? null,
        account_id: op.accountId ?? null,
        aliases: JSON.stringify(aliases),
        closed_at: op.closedAt ?? null,
        // Vynechaný ticker zachová uložený, aby ho starší volání bez pole nesmazalo.
        ticker:
          op.ticker === undefined
            ? (virtual.get(`investment_products:${String(op.productId)}`)?.ticker ?? null)
            : op.ticker,
      });
    } else if (op.kind === 'record_snapshot') {
      dates(op.asOf, op.sourceDate, op.verifiedOn);
      if (op.verification === 'verified' && !op.verifiedOn) throw investmentError();
      const p = await product(op.productId);
      const value = op.valueMinor as number | null;
      if ((op.state === 'valid') !== (value !== null)) throw investmentError();
      minor(value);
      const quantity = decimal(op.quantity),
        price = decimal(op.price);
      if (
        ((quantity !== null || price !== null) && !op.unit) ||
        (price !== null && !op.priceCurrency)
      )
        throw investmentError();
      const sourceKey = await sha256Hex(JSON.stringify([op.origin, op.sourceRef, op.sourceDate]));
      const id =
        'iv-' +
        (await sha256Hex(JSON.stringify([scope.tenantId, p.id, op.asOf, op.currency, sourceKey])));
      const current = await read('valuations', id, false);
      const values: Row = {
        account_id: null,
        product_id: p.id,
        as_of: op.asOf,
        value,
        currency: op.currency,
        cash: null,
        costs: null,
        source: op.origin,
        statement_id: null,
        source_date: op.sourceDate,
        source_ref: op.sourceRef,
        source_key: sourceKey,
        verification: op.verification,
        verified_on: op.verifiedOn ?? null,
        quantity,
        price,
        price_currency: op.priceCurrency ?? null,
        unit: op.unit ?? null,
        state: op.state,
      };
      if (op.positions !== undefined && op.positions !== null)
        values.positions = positionsText(op.positions, value, String(op.currency));
      if (current) {
        if (Object.entries(values).some(([k, v]) => current[k] !== v))
          throw new ToolError(
            'Stejný zdrojový klíč již nese jiný snímek. Novou verzi zdroje uveďte samostatným odkazem; hodnotu nepřepisujte.',
          );
        await put('valuations', id, { verification: current.verification });
      } else {
        const bucket = await selected(p.id, op.asOf, op.currency);
        await put('valuations', id, { ...values, selected: bucket.id ? 0 : 1 });
        if (!bucket.id) selectedBuckets.set(bucket.key, id);
      }
    } else if (op.kind === 'set_snapshot_detail') {
      const target = (await read('valuations', op.valuationId))!;
      if (!target.product_id)
        throw new ToolError(
          'Kusy a ceny jde doplnit jen k produktovému snímku; pozice výpisu účtu nahrává import.',
        );
      await product(target.product_id);
      const quantity = decimal(op.quantity),
        price = decimal(op.price);
      if (
        ((quantity !== null || price !== null) && !op.unit) ||
        (price !== null && !op.priceCurrency)
      )
        throw new ToolError('Množství a cena potřebují jednotku, cena i měnu.');
      await put('valuations', String(target.id), {
        quantity,
        price,
        price_currency: price === null ? null : op.priceCurrency,
        unit: quantity === null && price === null ? null : op.unit,
        positions: positionsText(
          op.positions,
          target.value as number | null,
          String(target.currency),
        ),
        detail_source: op.sourceRef,
      });
    } else if (op.kind === 'set_candidate') {
      dates(op.perfAsOf, op.sourceDate);
      if (op.isin && !isIsin(String(op.isin)))
        throw new ToolError('ISIN nemá platnou kontrolní číslici.');
      if (op.fundSizeMillions && !op.fundSizeCurrency)
        throw new ToolError('Velikost fondu potřebuje měnu.');
      if ((op.perf1y || op.perf3y || op.perf5y) && !op.perfAsOf)
        throw new ToolError('Výkonnost potřebuje datum, ke kterému platí.');
      const id = String(op.candidateId);
      const twin = (row: Row | null | undefined) =>
        !!op.isin && row?.isin === op.isin && row.currency === op.currency;
      if (
        [...virtual].some(
          ([key, row]) =>
            key.startsWith('investment_candidates:') &&
            key !== `investment_candidates:${id}` &&
            twin(row),
        ) ||
        (op.isin &&
          (
            await scope
              .prepare(
                'SELECT id FROM investment_candidates WHERE tenant_id=?1 AND isin=?2 AND currency=?3 AND id!=?4',
                op.isin,
                op.currency,
                id,
              )
              .all<{ id: string }>()
          ).results.some((r) => {
            const known = virtual.get(`investment_candidates:${r.id}`);
            return known === undefined || twin(known);
          }))
      )
        throw new ToolError('Titul s tímto ISIN a měnou už mezi sledovanými je; upravte ho.');
      await put('investment_candidates', id, {
        name: op.name,
        asset_type: op.assetType,
        isin: op.isin ?? null,
        ticker: op.ticker ?? null,
        exchange: op.exchange ?? null,
        region: op.region ?? null,
        focus: op.focus ?? null,
        currency: op.currency,
        ter: percentText(op.ter),
        dividend_policy: op.dividendPolicy ?? null,
        fund_size_millions: decimal(op.fundSizeMillions),
        fund_size_currency: op.fundSizeMillions ? op.fundSizeCurrency : null,
        risk_class: op.riskClass ?? null,
        perf_1y: op.perf1y ?? null,
        perf_3y: op.perf3y ?? null,
        perf_5y: op.perf5y ?? null,
        perf_as_of: op.perfAsOf ?? null,
        status: op.status,
        note: op.note ?? null,
        source_ref: op.sourceRef,
        source_date: op.sourceDate,
      });
    } else if (op.kind === 'record_candidate_quote') {
      dates(op.asOf);
      await read('investment_candidates', op.candidateId);
      const price = decimal(op.price);
      const id =
        'cq-' +
        (await sha256Hex(JSON.stringify([scope.tenantId, op.candidateId, op.asOf, op.currency])));
      const current = await read('investment_candidate_quotes', id, false);
      if (current && current.price !== price && op.correction !== true)
        throw new ToolError(
          'K tomuto dni a měně už je zapsaná jiná cena. Opravu chybného údaje potvrďte correction:true.',
        );
      await put('investment_candidate_quotes', id, {
        candidate_id: op.candidateId,
        as_of: op.asOf,
        price,
        currency: op.currency,
        source_ref: op.sourceRef,
      });
    } else if (op.kind === 'remove_candidate_quote') {
      await read('investment_candidate_quotes', op.quoteId);
      operations.push({
        action: 'delete',
        entity: 'investment_candidate_quotes',
        id: String(op.quoteId),
      });
      virtual.set(`investment_candidate_quotes:${String(op.quoteId)}`, null);
    } else if (op.kind === 'remove_candidate') {
      const id = String(op.candidateId);
      await read('investment_candidates', id);
      const quotes = (
        await scope
          .prepare(
            'SELECT id FROM investment_candidate_quotes WHERE tenant_id=?1 AND candidate_id=?2 LIMIT 41',
            id,
          )
          .all<{ id: string }>()
      ).results.filter((q) => virtual.get(`investment_candidate_quotes:${q.id}`) !== null);
      if (
        quotes.length ||
        [...virtual].some(
          ([key, row]) =>
            key.startsWith('investment_candidate_quotes:') && row?.candidate_id === id,
        )
      )
        throw new ToolError(
          'Titul má zapsané ceny; nejdřív je odstraňte (remove_candidate_quote), nebo ho označte jako vyřazený.',
        );
      operations.push({ action: 'delete', entity: 'investment_candidates', id });
      virtual.set(`investment_candidates:${id}`, null);
    } else if (op.kind === 'select_snapshot') {
      const target = (await read('valuations', op.valuationId))!;
      if (!target.product_id) throw investmentError();
      await product(target.product_id);
      const bucket = await selected(target.product_id, target.as_of, target.currency);
      if (bucket.id && bucket.id !== target.id) await put('valuations', bucket.id, { selected: 0 });
      const sources = (
        await scope
          .prepare(
            'SELECT id FROM valuations WHERE tenant_id=?1 AND product_id=?2 AND as_of=?3 AND currency=?4 ORDER BY id LIMIT 51',
            target.product_id,
            target.as_of,
            target.currency,
          )
          .all<{ id: string }>()
      ).results;
      if (sources.length > 50) throw investmentError();
      const ids = new Set(sources.map((s) => s.id));
      for (const row of virtual.values())
        if (
          row &&
          row.product_id === target.product_id &&
          row.as_of === target.as_of &&
          row.currency === target.currency
        )
          ids.add(String(row.id));
      if (ids.size > 50) throw investmentError();
      for (const id of ids) await read('valuations', id);
      await put('valuations', String(target.id), {
        selected: 1,
        resolved_sources: JSON.stringify([...ids].sort()),
      });
      selectedBuckets.set(bucket.key, String(target.id));
    } else if (op.kind === 'record_flow' || op.kind === 'link_flow') {
      let values: Row;
      if (op.kind === 'link_flow') {
        const current = (await read('investment_flows', op.flowId))!;
        if (current.transaction_id) throw investmentError();
        values = { ...current };
      } else {
        dates(
          op.occurredAt,
          op.sourceDate,
          op.verifiedOn,
          (op.fxEvidence as { sourceDate: string } | undefined)?.sourceDate,
        );
        if (op.verification === 'verified' && !op.verifiedOn) throw investmentError();
        const allocations = op.allocations as Allocation[];
        if (
          exactSum(allocations.map((a) => a.bankAmountMinor ?? a.amountMinor!)) !== op.amountMinor
        )
          throw new ToolError(
            'Doložené alokace se musí přesně rovnat celé zdrojové platbě v jedné nativní měně.',
          );
        for (const a of allocations) {
          opaqueId(a.productId);
          await product(a.productId, a.currency ?? op.currency, op.occurredAt);
          if (a.kind === 'unresolved') {
            if (a.amountMinor !== null || !a.bankAmountMinor || op.evidenceState !== 'incomplete')
              throw investmentError();
          } else if (a.amountMinor === null) throw investmentError();
          if ((a.currency ?? op.currency) !== op.currency && a.kind !== 'unresolved') {
            dates(a.fxSourceDate);
            if (!a.bankAmountMinor || !a.fxSourceRef || !a.fxSourceDate) throw investmentError();
          }
          if (
            a.kind !== 'unresolved' &&
            (a.currency ?? op.currency) === op.currency &&
            a.bankAmountMinor !== undefined &&
            a.bankAmountMinor !== a.amountMinor
          )
            throw investmentError();
          if (a.kind === 'internal_transfer') {
            if (!a.counterProductId || a.counterProductId === a.productId) throw investmentError();
            await product(
              a.counterProductId,
              a.counterCurrency ?? a.currency ?? op.currency,
              op.occurredAt,
            );
            if ((a.counterCurrency ?? a.currency ?? op.currency) !== (a.currency ?? op.currency)) {
              if (!a.counterAmountMinor || !a.fxSourceRef || !a.fxSourceDate)
                throw investmentError();
              dates(a.fxSourceDate);
            } else if (a.counterAmountMinor !== undefined && a.counterAmountMinor !== a.amountMinor)
              throw investmentError();
          } else if (a.counterProductId) throw investmentError();
          if (a.planId) {
            const plan = (await read('investment_plans', a.planId))!;
            if (
              plan.product_id !== a.productId ||
              plan.currency !== (a.currency ?? op.currency) ||
              String(plan.starts_on) > String(op.occurredAt) ||
              (plan.ends_on !== null && String(plan.ends_on) < String(op.occurredAt)) ||
              a.kind !== 'principal_deposit'
            )
              throw investmentError();
          }
        }
        const insuranceProof = (op.insuranceBreakdowns ?? []) as {
          productId: string;
          sourceRef: string;
          sourceDate: string;
          allInvestment: boolean;
        }[];
        for (const proof of insuranceProof) {
          dates(proof.sourceDate);
          const p = await product(proof.productId);
          if (p.asset_type !== 'insurance') throw investmentError();
        }
        for (const id of new Set(allocations.map((a) => a.productId))) {
          const p = await product(id),
            parts = allocations.filter((a) => a.productId === id);
          if (
            p.asset_type === 'insurance' &&
            parts.some((a) => a.kind === 'principal_deposit') &&
            parts.every((a) => a.kind === 'principal_deposit') &&
            op.evidenceState === 'complete' &&
            !insuranceProof.some((proof) => proof.productId === id && proof.allInvestment)
          )
            throw new ToolError(
              'Celé pojistné nelze označit za investici bez doloženého rozpisu nebo výslovného důkazu plně investiční složky.',
            );
        }
        if (allocations.some((a) => a.kind === 'unresolved') && op.evidenceState !== 'incomplete')
          throw investmentError();
        values = {
          occurred_at: op.occurredAt,
          currency: op.currency,
          amount: op.amountMinor,
          transaction_id: null,
          pair_transaction_id: null,
          pair_amount: null,
          pair_currency: null,
          pair_occurred_at: null,
          source_ref: op.sourceRef,
          source_date: op.sourceDate,
          verification: op.verification,
          verified_on: op.verifiedOn ?? null,
          evidence_state: op.evidenceState,
          allocations: JSON.stringify(allocations),
          fx_evidence: op.fxEvidence ? JSON.stringify(op.fxEvidence) : null,
          insurance_evidence: insuranceProof.length ? JSON.stringify(insuranceProof) : null,
        };
      }
      if (op.transactionId)
        Object.assign(values, await bank(op.transactionId, op.pairTransactionId, values));
      else if (op.pairTransactionId) throw investmentError();
      if (op.kind === 'link_flow')
        await put('investment_flows', String(op.flowId), {
          transaction_id: values.transaction_id,
          pair_transaction_id: values.pair_transaction_id,
          pair_amount: values.pair_amount,
          pair_currency: values.pair_currency,
          pair_occurred_at: values.pair_occurred_at,
        });
      else {
        values.source_key = await flowSourceKey(
          values.source_ref,
          values.source_date,
          values.currency,
        );
        const flow: ProposedFlow = {
          index,
          flowId: String(op.flowId),
          key: String(values.source_key),
          sourceRef: values.source_ref,
          sourceDate: values.source_date,
          occurredAt: values.occurred_at,
          amount: values.amount,
          currency: values.currency,
        };
        await uniqueFlowSource(flow);
        flowSources.push(flow);
        const old = await read('investment_flows', op.flowId, false);
        if (
          old?.transaction_id &&
          values.transaction_id !== old.transaction_id &&
          values.pair_transaction_id !== old.transaction_id
        )
          throw investmentError();
        await put('investment_flows', String(op.flowId), values);
      }
    } else if (op.kind === 'set_mapping') {
      dates(op.validFrom, op.validTo);
      period(String(op.validFrom), (op.validTo ?? undefined) as string | undefined);
      await product(op.productId);
      await read('accounts', op.accountId);
      if (
        typeof op.counterpartyAccount !== 'string' ||
        op.counterpartyAccount.includes('*') ||
        !op.counterpartyAccount.trim()
      )
        throw investmentError();
      await put('investment_mapping_rules', String(op.mappingId), {
        product_id: op.productId,
        account_id: op.accountId,
        counterparty_account: normAccount(op.counterpartyAccount),
        vs: normalizeVs(op.vs as string),
        direction: op.direction,
        valid_from: op.validFrom,
        valid_to: op.validTo ?? null,
        recurrence: op.recurrence,
        enabled: Number(op.enabled),
      });
    } else if (op.kind === 'remove_cost' || op.kind === 'remove_fee_rate') {
      const entity = op.kind === 'remove_cost' ? 'investment_costs' : 'investment_fee_rates';
      const id = String(op.kind === 'remove_cost' ? op.costId : op.rateId);
      await read(entity, id);
      operations.push({ action: 'delete', entity, id });
      virtual.set(`${entity}:${id}`, null);
    } else if (op.kind === 'set_fee_rate') {
      dates(op.validFrom, op.validTo, op.foundOn, op.sourceDate, op.verifiedOn);
      period(String(op.validFrom), (op.validTo ?? undefined) as string | undefined);
      if (op.verification === 'verified' && !op.verifiedOn) throw investmentError();
      const p = await product(op.productId);
      const percent = percentText(op.percent),
        discount = percentText(op.discountPercent),
        amount = minor((op.amountMinor ?? null) as number | null);
      if (
        op.valueState === 'unknown'
          ? percent !== null || amount !== null || discount !== null
          : (percent === null) === (amount === null)
      )
        throw new ToolError(
          'Známá sazba má právě jednu hodnotu: procento, nebo pevnou částku (i skutečnou nulu). Neznámá sazba nemá hodnotu a není nula.',
        );
      if (amount !== null && !op.currency) throw investmentError();
      if (op.sourceKind === 'kid' && !op.isin)
        throw new ToolError('Sazba z KID vyžaduje ISIN a platnost dokumentu.');
      if (op.isin && p.isin && op.isin !== p.isin)
        throw new ToolError('ISIN sazby neodpovídá produktu.');
      const values: Row = {
        product_id: p.id,
        fee_type: op.feeType,
        value_state: op.valueState,
        percent,
        amount,
        currency: op.currency ?? null,
        calculation_base: op.calculationBase ?? null,
        frequency: op.frequency ?? null,
        charge_method: op.chargeMethod ?? null,
        discount_percent: discount,
        discount_note: op.discountNote ?? null,
        valid_from: op.validFrom,
        valid_to: op.validTo ?? null,
        found_on: op.foundOn,
        source_kind: op.sourceKind,
        source_ref: op.sourceRef,
        source_locator: op.sourceLocator ?? null,
        source_date: op.sourceDate,
        isin: op.isin ?? null,
        share_class: op.shareClass ?? null,
        verification: op.verification,
        verified_on: op.verifiedOn ?? null,
        review_note: op.reviewNote ?? null,
      };
      values.source_key = await sha256Hex(
        JSON.stringify([
          'rate',
          p.id,
          op.feeType,
          op.sourceKind,
          op.sourceRef,
          values.source_locator,
          op.sourceDate,
          op.validFrom,
          values.isin,
          values.share_class,
        ]),
      );
      await putEvidence('investment_fee_rates', String(op.rateId), values, op.correction === true, [
        'product_id',
        'fee_type',
        'value_state',
        'percent',
        'amount',
        'currency',
        'calculation_base',
        'frequency',
        'charge_method',
        'discount_percent',
        'valid_from',
      ]);
    } else if (op.kind === 'record_cost') {
      dates(op.periodFrom, op.periodTo, op.foundOn, op.sourceDate, op.verifiedOn);
      period(String(op.periodFrom), String(op.periodTo));
      if (op.verification === 'verified' && !op.verifiedOn) throw investmentError();
      const p = await product(op.productId);
      const percent = percentText(op.percent),
        amount = minor((op.amountMinor ?? null) as number | null),
        discount = minor((op.discountAmountMinor ?? null) as number | null);
      if (
        op.certainty === 'unknown'
          ? percent !== null || amount !== null || discount !== null
          : percent === null && amount === null
      )
        throw new ToolError(
          'Skutečný nebo odhadnutý náklad má částku či procento; neznámý náklad nemá žádnou hodnotu a není nula.',
        );
      if (op.feeType === 'total' && op.granularity !== 'summary') throw investmentError();
      if (op.granularity === 'item' && !op.sourceLocator)
        throw new ToolError(
          'Nákladová položka vyžaduje sourceLocator (strana/řádek), aby opakované zpracování nevytvořilo duplicitu.',
        );
      if (op.valuationId) {
        const v = (await read('valuations', op.valuationId))!;
        const statement = v.statement_id
          ? await scope
              .prepare(
                'SELECT period_from,period_to FROM statements WHERE tenant_id=?1 AND id=?2',
                v.statement_id,
              )
              .first<{ period_from: string | null; period_to: string | null }>()
          : null;
        const statementPeriod = Boolean(statement?.period_from && statement.period_to);
        if (
          op.feeType !== 'total' ||
          op.periodFrom !== (statementPeriod ? statement!.period_from : v.as_of) ||
          op.periodTo !== (statementPeriod ? statement!.period_to : v.as_of)
        )
          throw new ToolError(
            'Na souhrn nákladů účetního snímku smí navázat jen celkový souhrn (total) za celé období výpisu. Užší souhrn zapište bez valuationId; zůstane rozpisem souhrnu snímku.',
          );
        if (
          op.granularity !== 'summary' ||
          op.certainty !== 'actual' ||
          v.product_id !== null ||
          !p.account_id ||
          v.account_id !== p.account_id ||
          v.costs === null ||
          v.currency !== op.currency
        )
          throw new ToolError(
            'Souhrn nákladů účetního snímku patří jen ke skutečnému souhrnu produktu na stejném účtu a ve stejné měně.',
          );
      }
      if (op.flowId) {
        const f = (await read('investment_flows', op.flowId))!;
        const kind = op.feeType === 'tax' ? 'tax' : 'fee';
        if (
          op.granularity !== 'item' ||
          op.certainty !== 'actual' ||
          !(JSON.parse(String(f.allocations)) as Allocation[]).some(
            (a) =>
              a.productId === p.id &&
              a.kind === kind &&
              (a.currency ?? f.currency) === op.currency &&
              a.amountMinor === amount,
          )
        )
          throw new ToolError(
            'Nákladová položka toku musí odpovídat jeho alokaci poplatku či daně téhož produktu, měny a částky.',
          );
      }
      const values: Row = {
        product_id: p.id,
        fee_type: op.feeType,
        granularity: op.granularity,
        certainty: op.certainty,
        amount,
        percent,
        currency: op.currency,
        calculation_base: op.calculationBase ?? null,
        charge_method: op.chargeMethod ?? null,
        discount_amount: discount,
        period_from: op.periodFrom,
        period_to: op.periodTo,
        found_on: op.foundOn,
        source_kind: op.sourceKind,
        source_ref: op.sourceRef,
        source_locator: op.sourceLocator ?? null,
        source_date: op.sourceDate,
        verification: op.verification,
        verified_on: op.verifiedOn ?? null,
        valuation_id: op.valuationId ?? null,
        flow_id: op.flowId ?? null,
        review_note: op.reviewNote ?? null,
      };
      values.source_key = await sha256Hex(
        JSON.stringify([
          'cost',
          p.id,
          op.feeType,
          op.granularity,
          op.currency,
          op.sourceKind,
          op.sourceRef,
          values.source_locator,
          op.sourceDate,
          op.periodFrom,
          op.periodTo,
        ]),
      );
      await putEvidence('investment_costs', String(op.costId), values, op.correction === true, [
        'product_id',
        'fee_type',
        'granularity',
        'certainty',
        'amount',
        'percent',
        'currency',
        'charge_method',
        'period_from',
        'period_to',
        'valuation_id',
        'flow_id',
      ]);
    } else if (op.kind === 'set_plan') {
      dates(op.startsOn, op.endsOn);
      period(String(op.startsOn), (op.endsOn ?? undefined) as string | undefined);
      await product(op.productId, op.currency);
      await put('investment_plans', String(op.planId), {
        product_id: op.productId,
        amount: op.amountMinor,
        currency: op.currency,
        starts_on: op.startsOn,
        ends_on: op.endsOn ?? null,
        recurrence: op.recurrence,
        source_ref: op.sourceRef,
        enabled: Number(op.enabled),
      });
    }
  }

  for (let round = 0; round < 3; round++) {
    const refs = new Map<string, { entity: string; id: string }>();
    const ref = (entity: string, id: unknown) => {
      if (typeof id === 'string' && !virtual.has(`${entity}:${id}`))
        refs.set(`${entity}:${id}`, { entity, id });
    };
    const collect = (entity: string, row: Row | null) => {
      if (!row) return;
      if (entity === 'transactions') ref('accounts', row.account_id);
      if (entity === 'investment_products') {
        ref('persons', row.person_id);
        ref('accounts', row.account_id);
      }
      if (
        [
          'valuations',
          'investment_mapping_rules',
          'investment_plans',
          'investment_fee_rates',
          'investment_costs',
        ].includes(entity)
      )
        ref('investment_products', row.product_id);
      if (entity === 'investment_candidate_quotes') ref('investment_candidates', row.candidate_id);
      if (entity === 'investment_mapping_rules') ref('accounts', row.account_id);
      if (entity === 'investment_flows')
        for (const a of JSON.parse(String(row.allocations)) as Allocation[]) {
          ref('investment_products', a.productId);
          ref('investment_products', a.counterProductId);
        }
    };
    for (const entry of expected.values()) collect(entry.entity, entry.values);
    for (const [key, row] of virtual) collect(key.slice(0, key.indexOf(':')), row);
    if (!refs.size) break;
    if (expected.size + refs.size > 80) throw investmentError();
    const rows = await scope.batch(
      [...refs.values()].map(({ entity, id }) => prepareRead(entity, id)),
    );
    [...refs.values()].forEach(({ entity, id }, i) =>
      remember(entity, id, (rows[i]!.results[0] as Row) ?? null),
    );
  }
  if (!operations.length && unchanged)
    throw new ToolError('Sazby a náklady už jsou zaznamenané beze změny; nová sada nevznikne.');
  if (operations.length > 40) throw investmentError();
  if (warnings) warnings.push(...(await pendingFlowSourceWarnings(scope, flowSources)));
  try {
    return await proposeChanges(
      scope,
      { source, userId, description: parsed.reason },
      operations,
      [...expected.values()],
      INVESTMENT_POLICY,
    );
  } catch (error) {
    // Chyba prostředí (D1, limit) není validační odmítnutí; hromadné párování ji musí rozpoznat.
    if (error instanceof ChangeError || error instanceof ToolError) throw investmentError();
    throw error;
  }
}

export function flowBoundary(
  allocations: Allocation[],
  selected: ReadonlySet<string>,
  currency?: string,
) {
  const groups: Record<string, number[]> = {
    ownContributions: [],
    withdrawals: [],
    dividend: [],
    interest: [],
    coupon: [],
    third_party: [],
    reinvestment: [],
    fee: [],
    tax: [],
    insurance_risk: [],
    purchase_within_account: [],
    unresolved: [],
  };
  for (const a of allocations) {
    const included = selected.has(a.productId),
      counter = a.counterProductId ? selected.has(a.counterProductId) : false;
    if (a.kind === 'internal_transfer') {
      if (included && !counter && (!currency || a.currency === currency))
        groups.withdrawals!.push(a.amountMinor!);
      if (!included && counter && (!currency || (a.counterCurrency ?? a.currency) === currency))
        groups.ownContributions!.push(a.counterAmountMinor ?? a.amountMinor!);
    } else if (included && (!currency || a.currency === currency)) {
      groups[
        a.kind === 'principal_deposit'
          ? 'ownContributions'
          : a.kind === 'principal_withdrawal'
            ? 'withdrawals'
            : a.kind
      ]!.push(a.amountMinor ?? 0);
    }
  }
  return Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, exactSum(v)]));
}
