import { CATEGORY_CLOSURE_CTE } from '../category-tree';
import { aggregateColumns, KINDS } from '../financial-summary';
import { RECONCILIATION_SQL } from '../statements/reconciliation';
import { PERSON_SQL } from '../transactions';
import type { TenantScope } from '../tenancy';
import {
  type PageInput,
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
import { tagsOf } from '../tags/domain';
import { partsOf } from '../splits/domain';
import { partCzkSql, splitJoinSql, splitStateSql } from '../splits/sql';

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
  type: string | null;
  recurrence: string | null;
  classified_by: string | null;
  reconciliation_state: 'confirmed' | 'waiting' | 'missing' | '';
  split_state: 'valid' | 'invalid' | null;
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
        't.type',
        't.recurrence',
        't.classified_by',
      ]
        .map((col) => readText(col))
        .join(', ')},
       t.amount, t.amount_czk, ${readText(PERSON_SQL, 'person_id')},
       (${RECONCILIATION_SQL}) AS reconciliation_state, ${splitStateSql('t')} AS split_state
     FROM transactions t WHERE t.tenant_id = ?1${w.sql()}
     ORDER BY t.booked_at DESC, t.id ASC LIMIT ?${w.params.length + 2} OFFSET ?${w.params.length + 3}`,
      ...w.params,
      limit + 1,
      offset,
    )
    .all<TransactionRow>();
  const page = rows.results.slice(0, limit + 1);
  const [tags, parts] = await Promise.all([
    tagsOf(
      tenant,
      page.map((r) => r.id),
    ),
    partsOf(
      tenant,
      page.filter((r) => r.split_state).map((r) => r.id),
    ),
  ]);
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
        personSource: 'account_owner',
        type: r.type,
        recurrence: r.recurrence,
        classifiedBy: r.classified_by,
        reconciliationState: r.reconciliation_state || 'legacy_unlinked',
        categoryMissing: r.category_id === null && !omittedFields(r).includes('category_id'),
        typeMissing: r.type === null && !omittedFields(r).includes('type'),
        tags: (tags.get(r.id) ?? []).map((g) => ({ id: g.id, name: g.name, archived: g.archived })),
        split: r.split_state
          ? {
              state: r.split_state,
              usedInTotals: r.split_state === 'valid',
              parts: (parts.get(r.id) ?? []).map((p) => ({
                position: p.position,
                categoryId: p.category_id,
                amountMinor: minor(p.amount),
                note: p.note,
              })),
            }
          : null,
        omittedFields: omittedFields(r),
      })),
      args,
    ),
    units: 'signed_minor_units',
    textLimit: 1000,
    order: ['bookedAt DESC', 'id ASC'],
  };
}

export const listTags = readTool<PageInput & { archived?: boolean }>(
  'list_tags',
  'Katalog tagů rodiny (RFIN-53): volitelné doplňkové štítky bankovních pohybů vedle jedné hlavní kategorie. Tag nemění kategorii, typ ani částky. archived=false (výchozí) jsou tagy nabízené k přiřazení, archived=true jen historické. transactionCount počítá pohyby s tagem. Zápis tagů přes MCP zatím není podporovaný; spravuje je vlastník v aplikaci.',
  'transactions',
  { ...pageProperties, archived: { type: 'boolean' } },
  async (args, { tenant }) => {
    const { limit, offset } = pagination(args);
    const rows = await tenant
      .prepare(
        `SELECT g.id, g.name, g.archived,
          (SELECT count(*) FROM transaction_tags tt WHERE tt.tenant_id = ?1 AND tt.tag_id = g.id) AS transaction_count
        FROM tags g WHERE g.tenant_id = ?1 AND g.archived = ?2 ORDER BY g.name_key, g.id LIMIT ?3 OFFSET ?4`,
        Number(args.archived ?? false),
        limit + 1,
        offset,
      )
      .all<{ id: string; name: string; archived: number; transaction_count: number }>();
    return paged(
      rows.results.map((r) => ({
        id: r.id,
        name: r.name,
        archived: r.archived === 1,
        transactionCount: r.transaction_count,
      })),
      args,
    );
  },
);

export const listSplitTemplates = readTool<PageInput & { archived?: boolean }>(
  'list_split_templates',
  'Šablony rozdělení pohybu (RFIN-62) pro split_transaction s templateId. Řádky se počítají v pořadí: nejdřív pevné částky (amountMinor, kladné nejmenší jednotky měny šablony), pak procenta ze zbytku po pevných částkách (percentBp = setiny procenta, zaokrouhleno dolů), nakonec jediný řádek remainder se zbytkem. Šablona platí jen pro pohyby ve své měně a v období validFrom–validTo (včetně). Zápis šablon přes MCP zatím není podporovaný; spravuje je vlastník v aplikaci.',
  'transactions',
  { ...pageProperties, archived: { type: 'boolean' } },
  async (args, { tenant }) => {
    const { limit, offset } = pagination(args);
    const rows = await tenant
      .prepare(
        `SELECT id, name, currency, valid_from, valid_to, archived FROM split_templates
         WHERE tenant_id = ?1 AND archived = ?2 ORDER BY name, id LIMIT ?3 OFFSET ?4`,
        Number(args.archived ?? false),
        limit + 1,
        offset,
      )
      .all<{
        id: string;
        name: string;
        currency: string;
        valid_from: string | null;
        valid_to: string | null;
        archived: number;
      }>();
    const lines = rows.results.length
      ? await tenant
          .prepare(
            `SELECT l.template_id, l.position, l.category_id, l.mode, l.amount, l.percent_bp, l.note
             FROM json_each(?2) j CROSS JOIN split_template_lines l
             WHERE l.tenant_id = ?1 AND l.template_id = j.value ORDER BY l.template_id, l.position`,
            JSON.stringify(rows.results.map((r) => r.id)),
          )
          .all<{
            template_id: string;
            position: number;
            category_id: string;
            mode: string;
            amount: number | null;
            percent_bp: number | null;
            note: string | null;
          }>()
      : { results: [] };
    return paged(
      rows.results.map((r) => ({
        id: r.id,
        name: r.name,
        currency: r.currency,
        validFrom: r.valid_from,
        validTo: r.valid_to,
        archived: r.archived === 1,
        lines: lines.results
          .filter((l) => l.template_id === r.id)
          .map((l) => ({
            position: l.position,
            categoryId: l.category_id,
            mode: l.mode,
            amountMinor: l.amount,
            percentBp: l.percent_bp,
            note: l.note,
          })),
      })),
      args,
    );
  },
);

export const listTransactions = readTool<TransactionInput>(
  'list_transactions',
  'Pohyby rodiny. Částky jsou podepsané celé nejmenší jednotky měny; osoba (personId) je vždy aktuální vlastník účtu, null = vlastník neznámý. Datum včetně, limit 50 (max. 100), offset max. 10000. Živý výpis: po importu nebo opravě měnící filtr začněte znovu offset=0; nejde o snapshot. tags jsou volitelné doplňkové štítky vedle jedné kategorie (archived=true se už nově nepřiřazuje); tagIds filtruje pohyby se všemi uvedenými tagy. reconciliationState rozlišuje vazbu na výpis, čekající/nespárovaný alert a legacy_unlinked; confirmed není záruka úplných zůstatků. split (RFIN-62) je rozdělení pohybu na části s vlastní kategorií a podepsanou částkou: state=valid znamená, že součty počítají části místo categoryId pohybu; invalid (součet nesedí, např. po opravě částky) se počítá celý v categoryId a čeká Ke kontrole. Filtr categoryId najde pohyb, má-li platnou část v kategorii.',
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
      args.includeDescendants !== undefined ||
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

type SummaryInput = TransactionInput & {
  groupBy?: 'month' | 'category' | 'categoryRoot' | 'person' | 'account';
};
type Aggregate = Record<string, number | string | null> & {
  group_id: string | null;
  count: number;
  untyped: number;
  transfers: number;
};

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
  'Souhrn v CZK podle typu jako Přehledy. Příjmy/výdaje oddělené od investic a mimořádných pohybů; převody a neurčený typ mimo bilanci. Chybějící FX dává totalMinor=null a známý mezisoučet. Nejvýš 3660 dnů; výchozí období 12 měsíců do dneška. groupBy month/category/categoryRoot/person/account; skupiny stránkované. Kategorie tvoří strom: categoryRoot seskupí každý pohyb pod kořenovou kategorii jeho větve (skupiny se nepřekrývají); groupBy=category s includeDescendants=true dá každé kategorii součet celé její větve včetně podkategorií a parentId (skupiny se překrývají, jejich součet není totals). Bez includeDescendants se seskupuje přesně podle kategorie pohybu. sourceQuality počítá zdrojové stavy včetně předběžných alertů odděleně od FX complete; confirmed znamená jen vazbu na výpis, ne ověřenou úplnost zůstatků. Platně rozdělený pohyb (RFIN-62) se sčítá po částech v jejich kategoriích (Kč stejným kurzem bez zaokrouhlovací ztráty); count počítá pohyby, ne části.',
  'transactions',
  {
    ...transactionProperties,
    ...pageProperties,
    groupBy: {
      type: 'string',
      enum: ['month', 'category', 'categoryRoot', 'person', 'account'],
    },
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
    const groupBy = args.groupBy ?? 'month';
    const subtreeGroups = groupBy === 'category' && args.includeDescendants === true;
    if (args.includeDescendants && !args.categoryId && !subtreeGroups)
      throw new ToolError('includeDescendants vyžaduje categoryId nebo groupBy=category.');
    const w = transactionWhere({
      ...args,
      from,
      to,
      includeDescendants: Boolean(args.categoryId && args.includeDescendants),
    });
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > 3660)
      throw new ToolError('Souhrn smí zahrnovat nejvýš 3660 dnů.');
    const { limit, offset } = pagination(args);
    const groupSql = subtreeGroups
      ? 'coalesce(cc.ancestor_id, t.category_id)'
      : {
          month: 'substr(t.booked_at, 1, 7)',
          category: 't.category_id',
          categoryRoot: 'coalesce(cr.root_id, t.category_id)',
          person: PERSON_SQL,
          account: 't.account_id',
        }[groupBy];
    const treeJoin = subtreeGroups
      ? 'LEFT JOIN category_closure cc ON cc.category_id = t.category_id'
      : groupBy === 'categoryRoot'
        ? 'LEFT JOIN category_root cr ON cr.category_id = t.category_id'
        : '';
    // Materializace brání opakovanému ověřování pokrytí alertu pro každý čítač.
    const filtered = `WITH ${treeJoin ? `RECURSIVE ${CATEGORY_CLOSURE_CTE}, ` : ''}filtered AS MATERIALIZED (
      SELECT t.id, t.booked_at, CASE WHEN s.id IS NULL THEN t.amount ELSE s.amount END AS amount,
        CASE WHEN s.id IS NULL THEN t.amount_czk ELSE ${partCzkSql('t')} END AS amount_czk, t.currency, t.type,
        CASE WHEN s.id IS NULL THEN t.category_id ELSE s.category_id END AS category_id,
        t.account_id, (${RECONCILIATION_SQL}) AS reconciliation_state
      FROM transactions t ${splitJoinSql('t', w.partFilter)} WHERE t.tenant_id = ?1${w.sql()})`;
    const parent = subtreeGroups
      ? `, ${readText(`(SELECT p.parent_id FROM categories p WHERE p.tenant_id = ?1 AND p.id = ${groupSql})`, 'parent_id')}`
      : '';
    const [total, groups] = await Promise.all([
      tenant
        .prepare(
          `${filtered} SELECT NULL AS group_id, ${aggregateColumns()} FROM filtered t`,
          ...w.params,
        )
        .first<Aggregate>(),
      tenant
        .prepare(
          `${filtered} SELECT ${readText(groupSql, 'group_id')}${parent}, ${aggregateColumns()} FROM filtered t ${treeJoin}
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
      ...(subtreeGroups ? { includeDescendants: true, groupsOverlap: true } : {}),
      ...(args.categoryId && args.includeDescendants ? { categoryFilter: 'subtree' } : {}),
      totals: summaryRow(total!),
      groups: paged(
        groups.results.map((r) => ({
          groupId: r.group_id,
          ...(subtreeGroups ? { parentId: r.parent_id } : {}),
          omittedFields: omittedFields(r),
          ...summaryRow(r),
        })),
        args,
      ),
    };
  },
);
