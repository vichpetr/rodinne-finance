import { applyChanges, type Operation } from '../changes';
import { sha256Hex } from '../crypto';
import { errorSummary } from '../log';
import type { Snapshot } from '../rule-learning';
import type { TenantScope } from '../tenancy';
import {
  coveredYears,
  detectAccount,
  type AccountMove,
  type DetectedSeries,
  type Recurrence,
} from './detect';

export const DETECTION_DESCRIPTION = 'Detekce pravidelných plateb';
/** Nejvýš tolik změněných pohybů za jeden běh a rodinu; zbytek dorovná další běh. */
export const MAX_CHANGES_PER_RUN = 2000;
export const CHANGE_SET_SIZE = 200;
const PAGE_SIZE = 5000;
const SERIES_BATCH = 50;
/** Převody mezi vlastními účty a rodinami nejsou platby protistraně. */
const SKIPPED_TYPES = new Set(['internal_transfer', 'tenant_transfer']);

type TxRow = {
  id: string;
  booked_at: string;
  amount: number;
  currency: string;
  counterparty_account: string | null;
  counterparty_name: string | null;
  vs: string | null;
  category_id: string | null;
  type: string | null;
  recurrence: string | null;
  recurrence_source: string | null;
};

export type SeriesRow = {
  id: string;
  account_id: string;
  direction: string;
  currency: string;
  counterparty_key: string;
  counterparty_name: string | null;
  counterparty_account: string | null;
  vs: string | null;
  recurrence: string;
  payments: number;
  first_booked_at: string;
  last_booked_at: string;
  next_expected_at: string;
  typical_amount: number;
  last_amount: number;
  previous_amount: number | null;
  amount_changed_at: string | null;
  amount_changed: number;
  status: string;
  conflicts: number;
  transaction_ids: string;
};
const SERIES_COLUMNS = [
  'account_id',
  'direction',
  'currency',
  'counterparty_key',
  'counterparty_name',
  'counterparty_account',
  'vs',
  'recurrence',
  'payments',
  'first_booked_at',
  'last_booked_at',
  'next_expected_at',
  'typical_amount',
  'last_amount',
  'previous_amount',
  'amount_changed_at',
  'amount_changed',
  'status',
  'conflicts',
  'transaction_ids',
] as const;

export type RecurrenceRun = {
  examined: number;
  changed: number;
  /** Změny, které se kvůli limitu běhu nebo souběžné úpravě nezapsaly; dorovná je další běh. */
  pending: number;
  conflicts: number;
  series: number;
  changeSetIds: string[];
};

export function pragueDate(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(now);
}

/** Pohyby, které detektor nesmí znovu měnit: vlastník vrátil sadu detekce, která je měnila. */
async function rejectedByUndo(scope: TenantScope): Promise<Set<string>> {
  const rows = await scope
    .prepare(
      `SELECT DISTINCT a.entity_id FROM change_sets cs
       JOIN audit_log a ON a.change_set_id = cs.id AND a.tenant_id = cs.tenant_id
       WHERE cs.tenant_id = ?1 AND cs.status = 'reverted' AND cs.source = 'system'
         AND cs.description = ?2 AND a.entity = 'transactions'`,
      DETECTION_DESCRIPTION,
    )
    .all<{ entity_id: string }>();
  return new Set(rows.results.map((r) => r.entity_id));
}

async function accountRows(
  scope: TenantScope,
  accountId: string,
  pageSize: number,
): Promise<TxRow[]> {
  const rows: TxRow[] = [];
  let after = ['', ''];
  for (;;) {
    const page = await scope
      .prepare(
        `SELECT id, booked_at, amount, currency, counterparty_account, counterparty_name, vs, category_id,
           type, recurrence, recurrence_source FROM transactions
         WHERE tenant_id = ?1 AND account_id = ?2 AND (booked_at > ?3 OR (booked_at = ?3 AND id > ?4))
         ORDER BY booked_at, id LIMIT ?5`,
        accountId,
        after[0],
        after[1],
        pageSize,
      )
      .all<TxRow>();
    rows.push(...page.results);
    if (page.results.length < pageSize) return rows;
    const last = page.results.at(-1)!;
    after = [last.booked_at, last.id];
  }
}

/** Detektor smí doplnit jen prázdnou pravidelnost bez původu nebo upravit vlastní dřívější odhad. */
const detectorOwns = (row: TxRow) =>
  row.recurrence_source === 'detected' ||
  (row.recurrence_source === null && row.recurrence === null);

/**
 * Přepočet pravidelnosti jedné rodiny. Zápisy jsou auditované sady se zdrojem system po
 * nejvýš CHANGE_SET_SIZE pohybech s CAS na původní hodnotu; opakovaný běh bez nových dat nic nemění.
 */
export async function detectRecurrence(
  scope: TenantScope,
  options: { userId?: string | null; today?: string; maxChanges?: number; pageSize?: number } = {},
): Promise<RecurrenceRun> {
  scope.require('transactions', 'write');
  const today = options.today ?? pragueDate();
  const maxChanges = options.maxChanges ?? MAX_CHANGES_PER_RUN;
  const exempt = new Set(
    (
      await scope
        .prepare('SELECT id FROM categories WHERE tenant_id = ?1 AND recurrence_exempt = 1')
        .all<{ id: string }>()
    ).results.map((r) => r.id),
  );
  const locked = await rejectedByUndo(scope);
  const accounts = await scope
    .prepare('SELECT id FROM accounts WHERE tenant_id = ?1 ORDER BY id')
    .all<{ id: string }>();

  const ops: { op: Operation; expected: Snapshot; bookedAt: string }[] = [];
  const series: SeriesRow[] = [];
  let examined = 0;
  let conflicts = 0;
  for (const { id: accountId } of accounts.results) {
    const rows = await accountRows(scope, accountId, options.pageSize ?? PAGE_SIZE);
    examined += rows.length;
    const eligible = rows.filter((r) => !SKIPPED_TYPES.has(r.type ?? ''));
    const moves: AccountMove[] = eligible.map((r) => ({
      id: r.id,
      date: r.booked_at.slice(0, 10),
      amount: r.amount,
      currency: r.currency,
      counterpartyAccount: r.counterparty_account,
      counterpartyName: r.counterparty_name,
      vs: r.vs,
      exempt: r.category_id !== null && exempt.has(r.category_id),
    }));
    const { decisions, series: found } = detectAccount(moves, {
      today,
      covered: coveredYears(
        rows.map((r) => r.booked_at.slice(0, 10)),
        today,
      ),
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const row of rows) {
      if (locked.has(row.id) || !detectorOwns(row)) continue;
      const desired: Recurrence | null = decisions.get(row.id) ?? null;
      const source = desired === null ? null : 'detected';
      if (row.recurrence === desired && row.recurrence_source === source) continue;
      ops.push({
        op: {
          action: 'update',
          entity: 'transactions',
          id: row.id,
          values: { recurrence: desired, recurrence_source: source },
        },
        expected: {
          entity: 'transactions',
          id: row.id,
          values: { recurrence: row.recurrence, recurrence_source: row.recurrence_source },
        },
        bookedAt: row.booked_at,
      });
    }
    for (const s of found) {
      const disputed = s.transactionIds.filter((id) => {
        const row = byId.get(id)!;
        return !detectorOwns(row) && row.recurrence !== null && row.recurrence !== s.interval;
      }).length;
      conflicts += disputed;
      series.push(await seriesRow(accountId, s, disputed));
    }
  }

  const changeSetIds: string[] = [];
  let changed = 0;
  // Nejnovější pohyby první: při velkém doplnění historie se aktuální platby označí hned první noc.
  ops.sort((a, b) => (a.bookedAt < b.bookedAt ? 1 : a.bookedAt > b.bookedAt ? -1 : 0));
  const writable = ops.slice(0, maxChanges);
  for (let i = 0; i < writable.length; i += CHANGE_SET_SIZE) {
    const chunk = writable.slice(i, i + CHANGE_SET_SIZE);
    try {
      changeSetIds.push(
        await applyChanges(
          scope,
          { source: 'system', userId: options.userId ?? null, description: DETECTION_DESCRIPTION },
          chunk.map((c) => c.op),
          chunk.map((c) => c.expected),
        ),
      );
      changed += chunk.length;
    } catch (error) {
      // A concurrent edit fails the CAS guard of this chunk only; the next run recomputes it.
      console.warn('recurrence chunk skipped', scope.tenantId, errorSummary(error));
    }
  }
  await syncSeries(scope, series);
  return {
    examined,
    changed,
    pending: ops.length - changed,
    conflicts,
    series: series.length,
    changeSetIds,
  };
}

async function seriesRow(
  accountId: string,
  s: DetectedSeries,
  conflicts: number,
): Promise<SeriesRow> {
  return {
    id: (await sha256Hex(JSON.stringify([accountId, s.key]))).slice(0, 32),
    account_id: accountId,
    direction: s.direction,
    currency: s.currency,
    counterparty_key: s.counterpartyKey,
    counterparty_name: s.counterpartyName,
    counterparty_account: s.counterpartyAccount,
    vs: s.vs,
    recurrence: s.interval,
    payments: s.transactionIds.length,
    first_booked_at: s.firstBookedAt,
    last_booked_at: s.lastBookedAt,
    next_expected_at: s.nextExpectedAt,
    typical_amount: s.typicalAmount,
    last_amount: s.lastAmount,
    previous_amount: s.previousAmount,
    amount_changed_at: s.amountChangedAt,
    amount_changed: s.amountChanged ? 1 : 0,
    status: s.status,
    conflicts,
    transaction_ids: JSON.stringify(s.transactionIds),
  };
}

/** Přepíše jen změněné řady a smaže ty, které už detekce nenachází; běh bez změn nic nezapíše. */
async function syncSeries(scope: TenantScope, desired: SeriesRow[]): Promise<void> {
  const current = await scope
    .prepare(`SELECT id, ${SERIES_COLUMNS.join(', ')} FROM recurring_series WHERE tenant_id = ?1`)
    .all<SeriesRow>();
  const existing = new Map(current.results.map((r) => [r.id, r]));
  const statements: D1PreparedStatement[] = [];
  for (const row of desired) {
    const old = existing.get(row.id);
    existing.delete(row.id);
    if (old && SERIES_COLUMNS.every((c) => old[c] === row[c])) continue;
    statements.push(
      scope.prepare(
        `INSERT INTO recurring_series (tenant_id, id, ${SERIES_COLUMNS.join(', ')})
         VALUES (?1, ?2, ${SERIES_COLUMNS.map((_, i) => `?${i + 3}`).join(', ')})
         ON CONFLICT (tenant_id, id) DO UPDATE SET ${SERIES_COLUMNS.map((c) => `${c} = excluded.${c}`).join(', ')},
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        row.id,
        ...SERIES_COLUMNS.map((c) => row[c]),
      ),
    );
  }
  for (const id of existing.keys())
    statements.push(
      scope.prepare('DELETE FROM recurring_series WHERE tenant_id = ?1 AND id = ?2', id),
    );
  for (let i = 0; i < statements.length; i += SERIES_BATCH)
    await scope.batch(statements.slice(i, i + SERIES_BATCH));
}
