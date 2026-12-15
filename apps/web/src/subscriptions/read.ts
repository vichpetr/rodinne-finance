import { DAY_TOLERANCE, shiftMonths } from '../recurrence/detect';
import { TenantAccessError, type TenantScope } from '../tenancy';
import {
  addDays,
  expectations,
  nextDue,
  reconcile,
  type Claim,
  type Expectation,
  type Frequency,
  type Move,
  type Pause,
  type PeriodResult,
  type Price,
  type Status,
  type Terms,
} from './schedule';

export type SubscriptionRow = {
  id: string;
  name: string;
  frequency: Frequency;
  status: Status;
  valid_from: string;
  valid_to: string | null;
  pauses: string;
  payer_person_id: string | null;
  account_id: string | null;
  source_tenant_id: string | null;
  source_account_id: string | null;
  counterparty_account: string | null;
  counterparty_name: string | null;
  counterparty_key: string | null;
  vs: string | null;
  note: string | null;
};
export type ParticipantRow = {
  id: string;
  subscription_id: string;
  name: string;
  person_id: string | null;
  share_numerator: number | null;
  share_denominator: number | null;
  share_amount: number | null;
  currency: string | null;
  valid_from: string;
  valid_to: string | null;
  counterparty_account: string | null;
  counterparty_name: string | null;
  counterparty_key: string | null;
  vs: string | null;
};
export type PaymentRow = {
  id: string;
  subscription_id: string;
  period: string;
  transaction_tenant_id: string;
  transaction_id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  currency: string;
};

export const SUBSCRIPTION_COLUMNS =
  'id, name, frequency, status, valid_from, valid_to, pauses, payer_person_id, account_id, source_tenant_id, source_account_id, counterparty_account, counterparty_name, counterparty_key, vs, note';
export const PARTICIPANT_COLUMNS =
  'id, subscription_id, name, person_id, share_numerator, share_denominator, share_amount, currency, valid_from, valid_to, counterparty_account, counterparty_name, counterparty_key, vs';
const MOVE_LIMIT = 5000;
const REACH = Math.max(...Object.values(DAY_TOLERANCE));

/**
 * Plný čtenář předplatných (vlastník, člen). Host čte jen předplatná, kterých je účastníkem (`subscriptionAccess`).
 */
export function requireSubscriptionReader(scope: TenantScope): void {
  scope.require('subscriptions', 'read');
  if (scope.membership.role === 'guest') throw new TenantAccessError('read subscriptions');
}

export function pausesOf(row: Pick<SubscriptionRow, 'pauses'>): Pause[] {
  return JSON.parse(row.pauses) as Pause[];
}

export function termsOf(row: SubscriptionRow, prices: Price[]): Terms {
  return {
    frequency: row.frequency,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    status: row.status,
    pauses: pausesOf(row),
    prices,
  };
}

/** `limit` null = všechna předplatná (pro peněžní součty a posouzení jednoznačnosti). */
export async function loadSubscriptions(
  scope: TenantScope,
  ids: string[] | null = null,
  limit: number | null = 1000,
): Promise<SubscriptionRow[]> {
  const rows = await scope
    .prepare(
      `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE tenant_id = ?1
       AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2))) ORDER BY status, name, id LIMIT ?3`,
      ids ? JSON.stringify(ids) : null,
      limit ?? -1,
    )
    .all<SubscriptionRow>();
  return rows.results;
}

export async function loadPrices(scope: TenantScope, ids: string[]): Promise<Map<string, Price[]>> {
  const rows = await scope
    .prepare(
      `SELECT id, subscription_id, valid_from, amount, currency FROM subscription_prices
       WHERE tenant_id = ?1 AND subscription_id IN (SELECT value FROM json_each(?2)) ORDER BY valid_from, id`,
      JSON.stringify(ids),
    )
    .all<{
      id: string;
      subscription_id: string;
      valid_from: string;
      amount: number;
      currency: string;
    }>();
  const out = new Map<string, Price[]>(ids.map((id) => [id, []]));
  for (const r of rows.results)
    out.get(r.subscription_id)?.push({
      id: r.id,
      validFrom: r.valid_from,
      amount: r.amount,
      currency: r.currency,
    });
  return out;
}

export async function loadParticipants(
  scope: TenantScope,
  ids: string[],
): Promise<ParticipantRow[]> {
  const rows = await scope
    .prepare(
      `SELECT ${PARTICIPANT_COLUMNS} FROM subscription_participants
       WHERE tenant_id = ?1 AND subscription_id IN (SELECT value FROM json_each(?2)) ORDER BY valid_from, name, id`,
      JSON.stringify(ids),
    )
    .all<ParticipantRow>();
  return rows.results;
}

export async function loadPayments(scope: TenantScope, ids: string[]): Promise<PaymentRow[]> {
  const rows = await scope
    .prepare(
      `SELECT id, subscription_id, period, transaction_tenant_id, transaction_id, account_id, booked_at, amount, currency
       FROM subscription_payments WHERE tenant_id = ?1 AND subscription_id IN (SELECT value FROM json_each(?2))
       ORDER BY period, booked_at, id`,
      JSON.stringify(ids),
    )
    .all<PaymentRow>();
  return rows.results;
}

export const claimOf = (p: PaymentRow): Claim => ({
  id: p.id,
  subscriptionId: p.subscription_id,
  period: p.period,
  transactionTenantId: p.transaction_tenant_id,
  transactionId: p.transaction_id,
  bookedAt: p.booked_at,
  amount: p.amount,
  currency: p.currency,
});

/**
 * Rodina, ze které se platí, pokud ji smí čtenář číst (pohyby). Cizí rodina jen přes vlastní členství
 * uživatele a jen mimo MCP (připojení je pevně k jedné rodině).
 */
export async function sourceScope(
  scope: TenantScope,
  row: Pick<SubscriptionRow, 'source_tenant_id'>,
  viewer: { userId: string | null; allowOther: boolean },
): Promise<TenantScope | null> {
  if (row.source_tenant_id === null) return scope.can('transactions', 'read') ? scope : null;
  if (!viewer.allowOther || !viewer.userId) return null;
  const other = await scope.forMembership(viewer.userId, row.source_tenant_id);
  return other?.can('transactions', 'read') ? other : null;
}

type MoveRow = {
  id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  currency: string;
  counterparty_account: string | null;
  counterparty_name: string | null;
  vs: string | null;
  type: string | null;
};

export async function loadMoves(
  source: TenantScope,
  accountId: string,
  from: string,
  to: string,
): Promise<{ moves: Move[]; truncated: boolean }> {
  const rows = await source
    .prepare(
      `SELECT id, account_id, booked_at, amount, currency, counterparty_account, counterparty_name, vs, type
       FROM transactions WHERE tenant_id = ?1 AND account_id = ?2 AND amount < 0
         AND booked_at >= ?3 AND booked_at < ?4 ORDER BY booked_at, id LIMIT ?5`,
      accountId,
      from,
      addDays(to, 1),
      MOVE_LIMIT + 1,
    )
    .all<MoveRow>();
  const series = await source
    .prepare(
      `SELECT s.id, j.value AS transaction_id FROM recurring_series s, json_each(s.transaction_ids) j
       WHERE s.tenant_id = ?1 AND s.account_id = ?2 AND s.direction = 'out'`,
      accountId,
    )
    .all<{ id: string; transaction_id: string }>();
  const inSeries = new Map(series.results.map((r) => [r.transaction_id, r.id]));
  return {
    truncated: rows.results.length > MOVE_LIMIT,
    moves: rows.results.slice(0, MOVE_LIMIT).map((r) => ({
      id: r.id,
      tenantId: source.tenantId,
      accountId: r.account_id,
      bookedAt: r.booked_at,
      amount: r.amount,
      currency: r.currency,
      counterpartyAccount: r.counterparty_account,
      counterpartyName: r.counterparty_name,
      vs: r.vs,
      type: r.type,
      seriesId: inSeries.get(r.id) ?? null,
    })),
  };
}

/** Úhrady pohybů rodiny `transactionTenant` započtené v dosažitelných rodinách (vlastní a zdrojové). */
async function claimsOn(scope: TenantScope, source: TenantScope, ids: string[]): Promise<Claim[]> {
  const scopes = source.tenantId === scope.tenantId ? [scope] : [scope, source];
  const results = await Promise.all(
    scopes.map((s) =>
      s
        .prepare(
          `SELECT id, subscription_id, period, transaction_tenant_id, transaction_id, account_id, booked_at, amount, currency
           FROM subscription_payments WHERE tenant_id = ?1 AND transaction_tenant_id = ?2
             AND transaction_id IN (SELECT value FROM json_each(?3))`,
          source.tenantId,
          JSON.stringify(ids),
        )
        .all<PaymentRow>(),
    ),
  );
  return results.flatMap((r, i) =>
    r.results.map((p) => ({
      ...claimOf(p),
      // Jen „už započteno“; období platí jen pro předplatná této rodiny.
      subscriptionId: scopes[i] === scope ? p.subscription_id : '\u0000other',
    })),
  );
}

export type SubscriptionView = {
  row: SubscriptionRow;
  terms: Terms;
  periods: PeriodResult[];
  next: Expectation | null;
  /** Čtenář nevidí pohyby zdrojové rodiny: kandidáti se nehledají. */
  sourceReadable: boolean;
  /** Načtení pohybů narazilo na limit; jednoznačnost se nehlásí. */
  truncated: boolean;
  series: SeriesMatch[];
};
export type SeriesMatch = {
  id: string;
  recurrence: string;
  currency: string;
  typical_amount: number;
  last_amount: number;
  previous_amount: number | null;
  amount_changed: number;
  amount_changed_at: string | null;
  last_booked_at: string;
  next_expected_at: string;
  status: string;
};

const payingKey = (scope: TenantScope, row: SubscriptionRow) =>
  `${row.source_tenant_id ?? scope.tenantId}\u0000${row.account_id ?? row.source_account_id}`;

/**
 * Očekávání, úhrady a kandidáti pro předplatná v období [from, to]. Pohyby každého účtu se načtou
 * jednou. Jednoznačnost se posuzuje i vůči ostatním předplatným rodiny placeným ze stejného účtu,
 * aby výběr podmnožiny nevydával sdílenou platbu za jednoznačnou.
 */
export async function reconcileSubscriptions(
  scope: TenantScope,
  requested: SubscriptionRow[],
  opts: { from: string; to: string; today: string; userId: string | null; allowOther: boolean },
): Promise<SubscriptionView[]> {
  if (!requested.length) return [];
  const wanted = new Set(requested.map((r) => r.id));
  const keys = new Set(requested.map((r) => payingKey(scope, r)));
  const rows = [
    ...requested,
    ...(await loadSubscriptions(scope)).filter(
      (r) => !wanted.has(r.id) && keys.has(payingKey(scope, r)),
    ),
  ];
  const ids = rows.map((r) => r.id);
  const [prices, payments] = await Promise.all([loadPrices(scope, ids), loadPayments(scope, ids)]);
  const views = new Map<string, SubscriptionView>();
  const groups = new Map<
    string,
    { source: TenantScope; accountId: string; rows: SubscriptionRow[] }
  >();
  for (const row of rows) {
    const terms = termsOf(row, prices.get(row.id) ?? []);
    const source = await sourceScope(scope, row, opts);
    const accountId = row.account_id ?? row.source_account_id;
    views.set(row.id, {
      row,
      terms,
      periods: [],
      next: nextDue(terms, opts.today),
      sourceReadable: Boolean(source && accountId),
      truncated: false,
      series: [],
    });
    if (!source || !accountId) continue;
    const key = `${source.tenantId}\u0000${accountId}`;
    const group = groups.get(key) ?? { source, accountId, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  const ownClaims = payments.map(claimOf);
  const paying = new Map(
    [...groups.values()].flatMap((g) =>
      g.rows.map((r) => [r.id, { tenantId: g.source.tenantId, accountId: g.accountId }] as const),
    ),
  );
  const inputs = rows.map((row) => ({
    id: row.id,
    frequency: row.frequency,
    identity: { counterpartyKey: row.counterparty_key, vs: row.vs },
    // Splatnosti mimo období, jejichž okno párování se překrývá s oknem splatnosti v období, soupeří o stejné pohyby.
    expectations: expectations(
      views.get(row.id)!.terms,
      addDays(opts.from, -(REACH + DAY_TOLERANCE[row.frequency])),
      addDays(opts.to, REACH + DAY_TOLERANCE[row.frequency]),
    ),
    source: paying.get(row.id) ?? null,
  }));
  const moves: Move[] = [];
  const foreignClaims: Claim[] = [];
  for (const group of groups.values()) {
    // Okno o rok širší kryje toleranci párování.
    const loaded = await loadMoves(
      group.source,
      group.accountId,
      shiftMonths(opts.from, -12),
      shiftMonths(opts.to, 12),
    );
    if (loaded.truncated) for (const row of group.rows) views.get(row.id)!.truncated = true;
    moves.push(...loaded.moves);
    foreignClaims.push(
      ...(await claimsOn(
        scope,
        group.source,
        loaded.moves.map((m) => m.id),
      )),
    );
    for (const row of group.rows) {
      if (!row.counterparty_key || !wanted.has(row.id)) continue;
      const series = await group.source
        .prepare(
          `SELECT id, recurrence, currency, typical_amount, last_amount, previous_amount, amount_changed,
             amount_changed_at, last_booked_at, next_expected_at, status
           FROM recurring_series WHERE tenant_id = ?1 AND account_id = ?2 AND direction = 'out'
             AND counterparty_key = ?3 AND (?4 IS NULL OR vs = ?4) ORDER BY status, last_booked_at DESC LIMIT 5`,
          group.accountId,
          row.counterparty_key,
          row.vs,
        )
        .all<SeriesMatch>();
      views.get(row.id)!.series = series.results;
    }
  }
  const seen = new Set<string>();
  const claims = [...ownClaims, ...foreignClaims].filter((c) => {
    const key = `${c.transactionTenantId}\u0000${c.transactionId}\u0000${c.subscriptionId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const results = reconcile(inputs, moves, claims, opts.today);
  // Bez čitelného zdrojového účtu nejsou kandidáti; stav pak znamená jen „bez spárované úhrady“.
  for (const [id, periods] of results)
    views.get(id)!.periods = periods.filter((p) => p.period >= opts.from && p.period <= opts.to);
  return requested.map((r) => views.get(r.id)!);
}
