import { RECONCILIATION_SQL } from '../statements/reconciliation';
import { PERSON_SQL } from '../transactions';
import type { TenantScope } from '../tenancy';
import {
  readText,
  omittedFields,
  minor,
  paged,
  pagination,
  pageProperties,
  period,
  readTool,
  transactionProperties,
  transactionWhere,
  type TransactionInput,
} from './read-common';
import { ToolError } from './tools';

const CZK = "coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END)";
type TransactionRow = {
  id: string;
  account_id: string;
  booked_at: string;
  value_at: string | null;
  amount: number;
  currency: string;
  amount_czk: number | null;
  counterparty_name: string | null;
  counterparty_account: string | null;
  message: string | null;
  vs: string | null;
  category_id: string | null;
  person_id: string | null;
  effective_person_id: string | null;
  type: string | null;
  recurrence: string | null;
  classified_by: string | null;
  reconciliation_state: 'confirmed' | 'waiting' | 'missing' | '';
};

async function transactions(args: TransactionInput, tenant: TenantScope, eitherMissing = false) {
  const w = transactionWhere(args);
  if (eitherMissing) w.raw('(t.category_id IS NULL OR t.type IS NULL)');
  const { limit, offset } = pagination(args);
  const rows = await tenant
    .prepare(
      `SELECT ${[
        't.id',
        't.account_id',
        't.booked_at',
        't.value_at',
        't.currency',
        't.counterparty_name',
        't.counterparty_account',
        't.message',
        't.vs',
        't.category_id',
        't.person_id',
        't.type',
        't.recurrence',
        't.classified_by',
      ]
        .map((col) => readText(col))
        .join(', ')},
       t.amount, t.amount_czk, ${readText(PERSON_SQL, 'effective_person_id')},
       (${RECONCILIATION_SQL}) AS reconciliation_state
     FROM transactions t WHERE t.tenant_id = ?1${w.sql()}
     ORDER BY t.booked_at DESC, t.id ASC LIMIT ?${w.params.length + 2} OFFSET ?${w.params.length + 3}`,
      ...w.params,
      limit + 1,
      offset,
    )
    .all<TransactionRow>();
  return {
    ...paged(
      rows.results.map((r) => ({
        id: r.id,
        accountId: r.account_id,
        bookedAt: r.booked_at,
        valueAt: r.value_at,
        amountMinor: minor(r.amount),
        currency: r.currency,
        amountCzkMinor: minor(r.amount_czk ?? (r.currency === 'CZK' ? r.amount : null)),
        czkSource:
          r.amount_czk !== null ? 'stored_amount_czk' : r.currency === 'CZK' ? 'native_czk' : null,
        conversionTransactionDate: r.booked_at,
        counterpartyName: r.counterparty_name,
        counterpartyAccount: r.counterparty_account,
        message: r.message,
        vs: r.vs,
        categoryId: r.category_id,
        personId: r.person_id,
        effectivePersonId: r.effective_person_id,
        type: r.type,
        recurrence: r.recurrence,
        classifiedBy: r.classified_by,
        reconciliationState: r.reconciliation_state || 'legacy_unlinked',
        categoryMissing: r.category_id === null && !omittedFields(r).includes('category_id'),
        typeMissing: r.type === null && !omittedFields(r).includes('type'),
        omittedFields: omittedFields(r),
      })),
      args,
    ),
    units: 'signed_minor_units',
    textLimit: 1000,
    order: ['bookedAt DESC', 'id ASC'],
  };
}

export const listTransactions = readTool<TransactionInput>(
  'list_transactions',
  'Pohyby rodiny. Částky jsou podepsané celé nejmenší jednotky měny; osoba je explicitní osoba pohybu, jinak vlastník účtu. Datum včetně, limit 50 (max. 100), offset max. 10000. Živý výpis: po importu nebo opravě měnící filtr začněte znovu offset=0; nejde o snapshot. reconciliationState rozlišuje vazbu na výpis, čekající/nespárovaný alert a legacy_unlinked; confirmed není záruka úplných zůstatků.',
  'transactions',
  { ...transactionProperties, ...pageProperties },
  (args, { tenant }) => transactions(args, tenant),
);

export const listUnclassified = readTool<
  TransactionInput & { missing?: 'category' | 'type' | 'either' }
>(
  'list_unclassified',
  'Nezařazené pohyby: missing=category (výchozí), type nebo either. Chybějící kategorie a typ mají odlišný význam. Stejná filtrace a stránkování jako list_transactions. Živý výpis: po kategorizaci/opravě začněte znovu offset=0, jinak lze přeskočit řádky zmenšeného seznamu. reconciliationState má stejný zdrojový význam jako list_transactions.',
  'transactions',
  {
    ...transactionProperties,
    ...pageProperties,
    missing: { type: 'string', enum: ['category', 'type', 'either'] },
  },
  async (args, { tenant }) => {
    if (
      args.categoryMissing !== undefined ||
      args.typeMissing !== undefined ||
      args.categoryId ||
      args.type
    ) {
      throw new ToolError(
        'Pro tento nástroj použijte filtr missing místo categoryId/type/categoryMissing/typeMissing.',
      );
    }
    if (args.missing === 'either') {
      return transactions(args, tenant, true);
    }
    return transactions(
      { ...args, ...(args.missing === 'type' ? { typeMissing: true } : { categoryMissing: true }) },
      tenant,
    );
  },
);

const KINDS = ['income', 'expense', 'investment', 'extraordinary'] as const;
type SummaryInput = TransactionInput & { groupBy?: 'month' | 'category' | 'person' | 'account' };
type Aggregate = Record<string, number | string | null> & {
  group_id: string | null;
  count: number;
  untyped: number;
  transfers: number;
};

function aggregateColumns() {
  return [
    'count(*) AS count',
    'sum(CASE WHEN t.type IS NULL THEN 1 ELSE 0 END) AS untyped',
    "sum(CASE WHEN t.type IN ('internal_transfer', 'tenant_transfer') THEN 1 ELSE 0 END) AS transfers",
    ...['confirmed', 'waiting', 'missing', ''].map(
      (state) =>
        `coalesce(sum(CASE WHEN t.reconciliation_state = '${state}' THEN 1 ELSE 0 END), 0) AS source_${state || 'legacy_unlinked'}`,
    ),
    ...KINDS.flatMap((kind) => [
      `coalesce(sum(CASE WHEN t.type = '${kind}' THEN ${CZK} END), 0) AS ${kind}_known`,
      `sum(CASE WHEN t.type = '${kind}' THEN 1 ELSE 0 END) AS ${kind}_count`,
      `sum(CASE WHEN t.type = '${kind}' AND ${CZK} IS NULL THEN 1 ELSE 0 END) AS ${kind}_missing`,
    ]),
  ].join(', ');
}
function coverage(known: number, count: number, missing: number) {
  return {
    knownSubtotalMinor: minor(known),
    totalMinor: missing ? null : minor(known),
    count,
    knownCount: count - missing,
    missingFxCount: missing,
    complete: missing === 0,
  };
}
function summaryRow(row: Aggregate) {
  const result = Object.fromEntries(
    KINDS.map((kind) => [
      kind,
      coverage(
        Number(row[`${kind}_known`] ?? 0),
        Number(row[`${kind}_count`] ?? 0),
        Number(row[`${kind}_missing`] ?? 0),
      ),
    ]),
  );
  const income = result.income!;
  const expense = result.expense!;
  const confirmedCount = Number(row.source_confirmed ?? 0);
  const waitingCount = Number(row.source_waiting ?? 0);
  const missingCount = Number(row.source_missing ?? 0);
  const legacyUnlinkedCount = Number(row.source_legacy_unlinked ?? 0);
  return {
    ...result,
    sourceQuality: {
      confirmedCount,
      waitingCount,
      missingCount,
      legacyUnlinkedCount,
      countScope: 'matched_transactions_including_excluded_types',
      includesPreliminary: waitingCount + missingCount > 0,
      allMatchedStatementLinked: row.count > 0 && confirmedCount === row.count,
      statementCoverageVerified: false,
    },
    householdBalance: coverage(
      income.knownSubtotalMinor! + expense.knownSubtotalMinor!,
      income.count + expense.count,
      income.missingFxCount + expense.missingFxCount,
    ),
    matchedTransactions: row.count,
    excludedUntypedCount: row.untyped ?? 0,
    excludedTransferCount: row.transfers ?? 0,
  };
}

export const summarizeTransactions = readTool<SummaryInput>(
  'summarize_transactions',
  'Souhrn v CZK podle typu jako Přehledy. Příjmy/výdaje oddělené od investic a mimořádných pohybů; převody a neurčený typ mimo bilanci. Chybějící FX dává totalMinor=null a známý mezisoučet. Nejvýš 3660 dnů; výchozí období 12 měsíců do dneška. groupBy month/category/person/account; skupiny stránkované. sourceQuality počítá zdrojové stavy včetně předběžných alertů odděleně od FX complete; confirmed znamená jen vazbu na výpis, ne ověřenou úplnost zůstatků.',
  'transactions',
  {
    ...transactionProperties,
    ...pageProperties,
    groupBy: { type: 'string', enum: ['month', 'category', 'person', 'account'] },
  },
  async (args, { tenant }) => {
    period(args.from, args.to);
    const today = new Date();
    const to = args.to ?? today.toISOString().slice(0, 10);
    const end = new Date(`${to}T00:00:00Z`);
    const from =
      args.from ??
      new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 11, 1))
        .toISOString()
        .slice(0, 10);
    const w = transactionWhere({ ...args, from, to });
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > 3660)
      throw new ToolError('Souhrn smí zahrnovat nejvýš 3660 dnů.');
    const { limit, offset } = pagination(args);
    const groupBy = args.groupBy ?? 'month';
    const groupSql = {
      month: 'substr(t.booked_at, 1, 7)',
      category: 't.category_id',
      person: PERSON_SQL,
      account: 't.account_id',
    }[groupBy];
    // Materializace brání opakovanému ověřování pokrytí alertu pro každý čítač.
    const filtered = `WITH filtered AS MATERIALIZED (
      SELECT t.booked_at, t.amount, t.amount_czk, t.currency, t.type, t.category_id,
        t.account_id, t.person_id, (${RECONCILIATION_SQL}) AS reconciliation_state
      FROM transactions t WHERE t.tenant_id = ?1${w.sql()})`;
    const [total, groups] = await Promise.all([
      tenant
        .prepare(
          `${filtered} SELECT NULL AS group_id, ${aggregateColumns()} FROM filtered t`,
          ...w.params,
        )
        .first<Aggregate>(),
      tenant
        .prepare(
          `${filtered} SELECT ${readText(groupSql, 'group_id')}, ${aggregateColumns()} FROM filtered t
        GROUP BY ${groupSql} ORDER BY ${groupSql} ASC LIMIT ?${w.params.length + 2} OFFSET ?${w.params.length + 3}`,
          ...w.params,
          limit + 1,
          offset,
        )
        .all<Aggregate>(),
    ]);
    return {
      from,
      to,
      currency: 'CZK',
      units: 'signed_minor_units',
      conversion: 'stored_amount_czk_or_native_czk; transaction booked date',
      groupBy,
      totals: summaryRow(total!),
      groups: paged(
        groups.results.map((r) => ({
          groupId: r.group_id,
          omittedFields: omittedFields(r),
          ...summaryRow(r),
        })),
        args,
      ),
    };
  },
);
