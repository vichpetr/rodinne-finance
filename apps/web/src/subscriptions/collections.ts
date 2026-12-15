import { ChangeError, type Operation, type Row } from '../changes';
import type { TenantScope } from '../tenancy';
import {
  isExpected,
  isPeriod,
  shareOverflow,
  SKIPPED_TYPES,
  type Frequency,
  type Pause,
  type Status,
} from './schedule';

const FINGERPRINT = `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (
  SELECT id || ':' || coalesce(share_numerator, '') || '/' || coalesce(share_denominator, '') || ':' || valid_from
    || ':' || coalesce(valid_to, '') AS x
  FROM subscription_participants WHERE tenant_id = ?1 AND subscription_id = ?3 ORDER BY id)`;

/**
 * Součet poměrných podílů se ověří nad aktuálními účastníky při návrhu, schválení i vrácení (jiná sada mohla
 * mezitím přidat podíl). Otisk kolekce ve stejné D1 dávce odmítne souběžnou změnu mezi čtením a zápisem.
 */
export async function shareGuards(
  scope: TenantScope,
  ops: Operation[],
  current: Map<string, Row | undefined>,
): Promise<D1PreparedStatement[]> {
  const touched = new Set<string>();
  for (const op of ops) {
    if (op.entity !== 'subscription_participants') continue;
    const before = op.action === 'insert' ? undefined : current.get(`${op.entity}:${op.id}`);
    for (const value of [
      before?.subscription_id,
      op.action === 'delete' ? null : op.values.subscription_id,
    ])
      if (typeof value === 'string') touched.add(value);
  }
  const statements: D1PreparedStatement[] = [];
  for (const subscriptionId of touched) {
    const [rows, fingerprint] = await scope.batch([
      scope.prepare(
        `SELECT id, subscription_id, share_numerator, share_denominator, valid_from, valid_to
         FROM subscription_participants WHERE tenant_id = ?1 AND subscription_id = ?2`,
        subscriptionId,
      ),
      scope.prepare(FINGERPRINT.replace('?3', '?2'), subscriptionId),
    ]);
    const shares = new Map((rows!.results as Row[]).map((r) => [String(r.id), r]));
    for (const op of ops) {
      if (op.entity !== 'subscription_participants') continue;
      if (op.action === 'insert')
        shares.set(String(op.values.id ?? crypto.randomUUID()), op.values);
      else if (op.action === 'delete') shares.delete(op.id);
      else shares.set(op.id, { ...current.get(`${op.entity}:${op.id}`), ...op.values });
    }
    const over = shareOverflow(
      [...shares.entries()]
        .filter(([, s]) => s.subscription_id === subscriptionId)
        .map(([id, s]) => ({
          id,
          validFrom: String(s.valid_from),
          validTo: (s.valid_to as string | null) ?? null,
          numerator: (s.share_numerator as number | null) ?? null,
          denominator: (s.share_denominator as number | null) ?? null,
        })),
    );
    if (over) throw new ChangeError(`participant shares exceed the whole on ${over}`);
    // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
    statements.push(
      scope.prepare(
        `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${FINGERPRINT}) IS NOT ?4`,
        crypto.randomUUID(),
        subscriptionId,
        (fingerprint!.results[0] as { fp: string }).fp,
      ),
    );
  }
  return statements;
}

const PAYMENTS_FINGERPRINT = `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (
  SELECT id || ':' || period AS x FROM subscription_payments WHERE tenant_id = ?1 AND subscription_id = ?3 ORDER BY id)`;
const SCHEDULE = [
  'frequency',
  'valid_from',
  'valid_to',
  'status',
  'pauses',
  'account_id',
  'source_tenant_id',
  'source_account_id',
];

function checkPayment(scope: TenantScope, subscription: Row, payment: Row): void {
  const terms = {
    frequency: subscription.frequency as Frequency,
    validFrom: String(subscription.valid_from),
    validTo: (subscription.valid_to as string | null) ?? null,
    status: subscription.status as Status,
    pauses: JSON.parse(String(subscription.pauses)) as Pause[],
    prices: [],
  };
  const period = String(payment.period);
  if (!isPeriod(terms, period) || !isExpected(terms, period))
    throw new ChangeError(`linked payment ${period} is outside the schedule`);
  if (
    payment.transaction_tenant_id !==
      ((subscription.source_tenant_id as string | null) ?? scope.tenantId) ||
    payment.account_id !== (subscription.account_id ?? subscription.source_account_id)
  )
    throw new ChangeError('linked payment is not from the paying account');
}

/**
 * Změna rozvrhu (konec, přerušení, frekvence, začátek) i platící rodiny či účtu se ověří nad aktuálně spárovanými úhradami při návrhu,
 * schválení i vrácení: úhrada spárovaná po návrhu nesmí zůstat mimo očekávané období. Otisk úhrad ve stejné
 * D1 dávce odmítne souběžné párování mezi čtením a zápisem.
 */
export async function scheduleGuards(
  scope: TenantScope,
  ops: Operation[],
  current: Map<string, Row | undefined>,
): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  for (const op of ops) {
    if (op.entity !== 'subscriptions' || op.action !== 'update') continue;
    if (!SCHEDULE.some((k) => Object.hasOwn(op.values, k))) continue;
    const next = { ...current.get(`subscriptions:${op.id}`), ...op.values };
    const [rows, fingerprint] = await scope.batch([
      scope.prepare(
        'SELECT id, period, transaction_tenant_id, account_id FROM subscription_payments WHERE tenant_id = ?1 AND subscription_id = ?2',
        op.id,
      ),
      scope.prepare(PAYMENTS_FINGERPRINT.replace('?3', '?2'), op.id),
    ]);
    const linked = new Map((rows!.results as Row[]).map((r) => [String(r.id), r]));
    for (const other of ops) {
      if (other.entity !== 'subscription_payments') continue;
      if (other.action === 'delete') linked.delete(other.id);
      else if (other.action === 'insert' && other.values.subscription_id === op.id)
        linked.set(String(other.values.id ?? crypto.randomUUID()), other.values);
    }
    for (const payment of linked.values()) checkPayment(scope, next, payment);
    // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
    statements.push(
      scope.prepare(
        `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${PAYMENTS_FINGERPRINT}) IS NOT ?4`,
        crypto.randomUUID(),
        op.id,
        (fingerprint!.results[0] as { fp: string }).fp,
      ),
    );
  }
  return statements;
}

/**
 * Vlastní pohyb se smí spárovat jen jako skutečná platba, ne jako převod; ověřuje se ve stejné D1 dávce, takže
 * pozdější přeznačení pohybu na převod sadu odmítne. Pohyb jiné rodiny hlídá externalGuards.
 */
export function paymentTypeGuards(scope: TenantScope, ops: Operation[]): D1PreparedStatement[] {
  return ops
    .filter(
      (op) =>
        op.entity === 'subscription_payments' &&
        op.action === 'insert' &&
        op.values.transaction_tenant_id === scope.tenantId,
    )
    .map((op) =>
      // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
      scope.prepare(
        `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE NOT EXISTS (
          SELECT 1 FROM transactions WHERE tenant_id = ?1 AND id = ?3
            AND coalesce(type, '') NOT IN (SELECT value FROM json_each(?4)))`,
        crypto.randomUUID(),
        op.action === 'insert' ? op.values.transaction_id : null,
        JSON.stringify([...SKIPPED_TYPES]),
      ),
    );
}

/**
 * Každá vkládaná úhrada (nové párování i obnova vrácením sady) musí sedět do aktuálního rozvrhu a platícího účtu
 * předplatného. CAS rozvrhových sloupců předplatného ve stejné D1 dávce odmítne souběžnou změnu rozvrhu.
 */
export async function paymentScheduleGuards(
  scope: TenantScope,
  ops: Operation[],
): Promise<D1PreparedStatement[]> {
  const inserts = ops.filter(
    (op): op is Extract<Operation, { action: 'insert' }> =>
      op.entity === 'subscription_payments' && op.action === 'insert',
  );
  if (!inserts.length) return [];
  const ids = [...new Set(inserts.map((op) => String(op.values.subscription_id)))];
  const stored = await scope
    .prepare(
      `SELECT id, ${SCHEDULE.join(', ')} FROM subscriptions WHERE tenant_id = ?1
       AND id IN (SELECT value FROM json_each(?2))`,
      JSON.stringify(ids),
    )
    .all<Row>();
  const before = new Map(stored.results.map((r) => [String(r.id), r]));
  const effective = new Map<string, Row | null>(before);
  for (const op of ops) {
    if (op.entity !== 'subscriptions') continue;
    if (op.action === 'insert') effective.set(String(op.values.id), op.values);
    else if (op.action === 'update')
      effective.set(op.id, { ...effective.get(op.id), ...op.values });
    else effective.set(op.id, null);
  }
  for (const op of inserts) {
    const subscription = effective.get(String(op.values.subscription_id));
    if (!subscription) throw new ChangeError('subscription of the payment not found');
    checkPayment(scope, subscription, op.values);
  }
  return [...before.values()].map((row) =>
    // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
    scope.prepare(
      `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE NOT EXISTS (
        SELECT 1 FROM subscriptions WHERE tenant_id = ?1 AND id = ?3
        ${SCHEDULE.map((key, i) => `AND ${key} IS ?${i + 4}`).join(' ')})`,
      crypto.randomUUID(),
      row.id,
      ...SCHEDULE.map((key) => row[key]),
    ),
  );
}

const PRICES_FINGERPRINT = `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (
  SELECT id || ':' || valid_from || ':' || amount || ':' || currency AS x
  FROM subscription_prices WHERE tenant_id = ?1 AND subscription_id = ?3 ORDER BY id)`;

export type PriceFingerprint = { subscriptionId: string; fingerprint: string };

export async function priceFingerprints(
  scope: TenantScope,
  subscriptionIds: string[],
): Promise<PriceFingerprint[]> {
  if (!subscriptionIds.length) return [];
  const results = await scope.batch(
    subscriptionIds.map((id) => scope.prepare(PRICES_FINGERPRINT.replace('?3', '?2'), id)),
  );
  return subscriptionIds.map((subscriptionId, i) => ({
    subscriptionId,
    fingerprint: (results[i]!.results[0] as { fp: string }).fp,
  }));
}

/** Cenová historie předplatného se od návrhu nezměnila (ani vložením nové ceny); jinak selže celá dávka. */
export function priceFingerprintGuard(
  scope: TenantScope,
  expected: PriceFingerprint,
): D1PreparedStatement {
  // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
  return scope.prepare(
    `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${PRICES_FINGERPRINT}) IS NOT ?4`,
    crypto.randomUUID(),
    expected.subscriptionId,
    expected.fingerprint,
  );
}
