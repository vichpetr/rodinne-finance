import { contractMovesFingerprint } from '../contracts/fingerprint';
import { ChangeError, type Operation, type Row } from '../changes';
import type { TenantScope } from '../tenancy';
import { isPayer, owedCurrencies, type Participant } from './settlement';
import {
  isExpected,
  isPeriod,
  shareOverflow,
  SKIPPED_TYPES,
  type Frequency,
  type Pause,
  type Status,
  type Terms,
} from './schedule';

const ENTITIES = new Set([
  'subscriptions',
  'subscription_prices',
  'subscription_participants',
  'subscription_payments',
  'subscription_participant_payments',
]);

/** Řádek předplatného (i cena, účastník, úhrada) smí sada změnit nejvýš jednou; jinak by kontroly viděly jiný stav. */
export function onePerRow(ops: Operation[]): void {
  const seen = new Set<string>();
  for (const op of ops) {
    if (!ENTITIES.has(op.entity)) continue;
    const id = op.action === 'insert' ? op.values.id : op.id;
    if (typeof id !== 'string') continue;
    const key = `${op.entity}:${id}`;
    if (seen.has(key)) throw new ChangeError(`${key} changed more than once in one set`);
    seen.add(key);
  }
}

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
 * Vlastní pohyb se smí spárovat jen jako skutečná platba (úhrada předplatného i příchozí platba účastníka), ne jako převod; ověřuje se ve stejné D1 dávce, takže
 * pozdější přeznačení pohybu na převod sadu odmítne. Pohyb jiné rodiny hlídá externalGuards.
 */
export function paymentTypeGuards(scope: TenantScope, ops: Operation[]): D1PreparedStatement[] {
  return ops
    .filter(
      (op) =>
        op.action === 'insert' &&
        ((op.entity === 'subscription_payments' &&
          op.values.transaction_tenant_id === scope.tenantId) ||
          op.entity === 'subscription_participant_payments'),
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

const MATCH = `s.tenant_id = ?1 AND ((?3 = ?1 AND s.source_tenant_id IS NULL AND s.account_id = ?4)
  OR (?3 <> ?1 AND s.source_tenant_id = ?3 AND s.source_account_id = ?4))`;
const ACCOUNT_FINGERPRINT = `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (SELECT x FROM (
  SELECT json_array('s', s.id, s.frequency, s.status, s.valid_from, s.valid_to, s.pauses, s.account_id,
    s.source_tenant_id, s.source_account_id, s.counterparty_key, s.vs) AS x FROM subscriptions s WHERE ${MATCH}
  UNION ALL SELECT json_array('p', p.id, p.subscription_id, p.valid_from, p.amount, p.currency)
    FROM subscription_prices p JOIN subscriptions s ON s.tenant_id = p.tenant_id AND s.id = p.subscription_id
    WHERE p.tenant_id = ?1 AND ${MATCH}
  UNION ALL SELECT json_array('y', y.id, y.subscription_id, y.period, y.transaction_tenant_id, y.transaction_id)
    FROM subscription_payments y JOIN subscriptions s ON s.tenant_id = y.tenant_id AND s.id = y.subscription_id
    WHERE y.tenant_id = ?1 AND ${MATCH}) ORDER BY x)`;
const MOVES_FINGERPRINT = `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (
  SELECT json_array(id, booked_at, amount, currency, counterparty_name, counterparty_account, vs, type) AS x
  FROM transactions WHERE tenant_id = ?1 AND account_id = ?3 AND amount < 0 AND booked_at >= ?4 AND booked_at < ?5
  ORDER BY id)`;

/**
 * Kontext, nad kterým hromadné párování vyhodnotilo jednoznačnost: všechna předplatná rodiny placená z účtu
 * (rozvrh, identita protistrany, ceny, úhrady) a odchozí pohyby účtu v okně párování.
 */
export type MatchContext =
  | { kind: 'account'; payingTenantId: string; accountId: string; fingerprint: string }
  | { kind: 'participants'; fingerprint: string }
  | { kind: 'incoming'; from: string; to: string; fingerprint: string }
  | { kind: 'contract_moves'; from: string; to: string; fingerprint: string }
  | {
      kind: 'moves';
      payingTenantId: string;
      accountId: string;
      from: string;
      to: string;
      fingerprint: string;
    };

const PARTICIPANTS_FINGERPRINT = `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (SELECT x FROM (
  SELECT json_array('s', id, payer_person_id, frequency, status, valid_from, valid_to, pauses) AS x
    FROM subscriptions WHERE tenant_id = ?1
  UNION ALL SELECT json_array('u', id, subscription_id, person_id, share_numerator, share_denominator, share_amount,
    currency, valid_from, valid_to, counterparty_key, vs) FROM subscription_participants WHERE tenant_id = ?1
  UNION ALL SELECT json_array('p', id, subscription_id, valid_from, amount, currency)
    FROM subscription_prices WHERE tenant_id = ?1
  UNION ALL SELECT json_array('y', id, participant_id, transaction_id)
    FROM subscription_participant_payments WHERE tenant_id = ?1) ORDER BY x)`;
const INCOMING_FINGERPRINT = `SELECT coalesce(json_group_array(x), '[]') AS fp FROM (
  SELECT json_array(id, account_id, booked_at, amount, currency, counterparty_name, counterparty_account, vs, type) AS x
  FROM transactions WHERE tenant_id = ?1 AND amount > 0 AND booked_at >= ?3 AND booked_at < ?4 ORDER BY id)`;

/**
 * Kontext hromadného párování příchozích plateb účastníků: všichni účastníci rodiny (identita, podíly,
 * platnost), předplatná, ceny a už spárované platby, a příchozí pohyby rodiny v okně `[from, to)`.
 */
export async function incomingContexts(
  scope: TenantScope,
  window: { from: string; to: string },
): Promise<MatchContext[]> {
  const [participants, incoming] = await scope.batch([
    scope.prepare(PARTICIPANTS_FINGERPRINT),
    scope.prepare(
      INCOMING_FINGERPRINT.replace('?3', '?2').replace('?4', '?3'),
      window.from,
      window.to,
    ),
  ]);
  return [
    { kind: 'participants', fingerprint: (participants!.results[0] as { fp: string }).fp },
    { kind: 'incoming', ...window, fingerprint: (incoming!.results[0] as { fp: string }).fp },
  ];
}

async function payingScope(
  scope: TenantScope,
  userId: string | null,
  tenantId: string,
): Promise<TenantScope> {
  if (tenantId === scope.tenantId) return scope;
  const other = userId ? await scope.forMembership(userId, tenantId) : null;
  if (!other || !other.can('transactions', 'read'))
    throw new ChangeError('paying household is not readable');
  return other;
}

export async function matchContexts(
  scope: TenantScope,
  userId: string | null,
  accounts: { payingTenantId: string; accountId: string }[],
  window: { from: string; to: string },
): Promise<MatchContext[]> {
  const out: MatchContext[] = [];
  for (const { payingTenantId, accountId } of accounts) {
    const account = await scope
      .prepare(
        ACCOUNT_FINGERPRINT.replaceAll('?3', '?2').replaceAll('?4', '?3'),
        payingTenantId,
        accountId,
      )
      .first<{ fp: string }>();
    out.push({ kind: 'account', payingTenantId, accountId, fingerprint: account!.fp });
    const paying = await payingScope(scope, userId, payingTenantId);
    const moves = await paying
      .prepare(
        MOVES_FINGERPRINT.replace('?3', '?2').replace('?4', '?3').replace('?5', '?4'),
        accountId,
        window.from,
        window.to,
      )
      .first<{ fp: string }>();
    out.push({ kind: 'moves', payingTenantId, accountId, ...window, fingerprint: moves!.fp });
  }
  return out;
}

/** Kontext hromadného párování se od návrhu nezměnil; jinak selže celá dávka (návrh i schválení). */
export async function matchContextGuards(
  scope: TenantScope,
  userId: string | null,
  contexts: MatchContext[],
): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  for (const c of contexts) {
    // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
    if (c.kind === 'participants')
      statements.push(
        scope.prepare(
          `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${PARTICIPANTS_FINGERPRINT}) IS NOT ?3`,
          crypto.randomUUID(),
          c.fingerprint,
        ),
      );
    else if (c.kind === 'incoming')
      statements.push(
        scope.prepare(
          `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${INCOMING_FINGERPRINT.replace(
            '?4',
            '?5',
          ).replace('?3', '?4')}) IS NOT ?3`,
          crypto.randomUUID(),
          c.fingerprint,
          c.from,
          c.to,
        ),
      );
    else if (c.kind === 'contract_moves')
      statements.push(
        scope.prepare(
          `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${contractMovesFingerprint('?4', '?5')}) IS NOT ?3`,
          crypto.randomUUID(),
          c.fingerprint,
          c.from,
          c.to,
        ),
      );
    else if (c.kind === 'account')
      statements.push(
        scope.prepare(
          `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${ACCOUNT_FINGERPRINT.replaceAll(
            '?4',
            '?5',
          ).replaceAll('?3', '?4')}) IS NOT ?3`,
          crypto.randomUUID(),
          c.fingerprint,
          c.payingTenantId,
          c.accountId,
        ),
      );
    else
      statements.push(
        (await payingScope(scope, userId, c.payingTenantId)).prepare(
          `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${MOVES_FINGERPRINT.replace(
            '?5',
            '?7',
          )
            .replace('?4', '?6')
            .replace('?3', '?5')}) IS NOT ?3`,
          crypto.randomUUID(),
          c.fingerprint,
          null,
          c.accountId,
          c.from,
          c.to,
        ),
      );
  }
  return statements;
}

const eligibility = (subscription: string, participant: string) => `SELECT json_array(
  (SELECT json_array(payer_person_id, frequency, status, valid_from, valid_to, pauses) FROM subscriptions
    WHERE tenant_id = ?1 AND id = ${subscription}),
  (SELECT coalesce(json_group_array(x), '[]') FROM (SELECT json_array(id, valid_from, amount, currency) AS x
    FROM subscription_prices WHERE tenant_id = ?1 AND subscription_id = ${subscription} ORDER BY id)),
  (SELECT json_array(subscription_id, person_id, share_numerator, share_denominator, share_amount, currency,
    valid_from, valid_to) FROM subscription_participants WHERE tenant_id = ?1 AND id = ${participant})) AS fp`;

/**
 * Každá vkládaná platba účastníka (ruční i hromadné párování, obnova vrácením sady) se při návrhu, schválení
 * i vrácení ověří nad aktuálním předplatným, cenami a účastníkem (včetně změn téže sady): účastník patří
 * předplatnému, není jeho plátcem a dluží v měně platby. Otisk těchto řádků ve stejné D1 dávce odmítne souběžnou
 * změnu ceny, plátce nebo účastníka mezi čtením a zápisem.
 */
export async function participantPaymentGuards(
  scope: TenantScope,
  ops: Operation[],
): Promise<D1PreparedStatement[]> {
  const inserts = ops.filter(
    (op): op is Extract<Operation, { action: 'insert' }> =>
      op.entity === 'subscription_participant_payments' && op.action === 'insert',
  );
  // Stejný den jako pragueDate(); recurrence/run importuje changes, proto bez něj.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(new Date());
  const statements: D1PreparedStatement[] = [];
  for (const op of inserts) {
    const subscriptionId = String(op.values.subscription_id);
    const participantId = String(op.values.participant_id);
    const [subs, prices, participants, fingerprint] = await scope.batch([
      scope.prepare(
        'SELECT id, frequency, status, valid_from, valid_to, pauses, payer_person_id FROM subscriptions WHERE tenant_id = ?1 AND id = ?2',
        subscriptionId,
      ),
      scope.prepare(
        'SELECT id, subscription_id, valid_from, amount, currency FROM subscription_prices WHERE tenant_id = ?1 AND subscription_id = ?2',
        subscriptionId,
      ),
      scope.prepare(
        'SELECT id, subscription_id, person_id, share_numerator, share_denominator, share_amount, currency, valid_from, valid_to FROM subscription_participants WHERE tenant_id = ?1 AND id = ?2',
        participantId,
      ),
      scope.prepare(eligibility('?2', '?3'), subscriptionId, participantId),
    ]);
    let subscription = subs!.results[0] as Row | undefined;
    let participant = participants!.results[0] as Row | undefined;
    const priceRows = new Map((prices!.results as Row[]).map((r) => [String(r.id), r]));
    for (const other of ops) {
      const id = other.action === 'insert' ? String(other.values.id) : other.id;
      if (other.entity === 'subscriptions' && id === subscriptionId)
        subscription = other.action === 'delete' ? undefined : { ...subscription, ...other.values };
      else if (other.entity === 'subscription_participants' && id === participantId)
        participant = other.action === 'delete' ? undefined : { ...participant, ...other.values };
      else if (other.entity === 'subscription_prices') {
        if (other.action === 'delete') priceRows.delete(id);
        else if (other.values.subscription_id === subscriptionId || priceRows.has(id))
          priceRows.set(id, { ...priceRows.get(id), ...other.values });
      }
    }
    if (!subscription || !participant || participant.subscription_id !== subscriptionId)
      throw new ChangeError('participant of the payment not found');
    const p: Participant = {
      id: participantId,
      subscriptionId,
      name: '',
      personId: (participant.person_id as string | null) ?? null,
      numerator: (participant.share_numerator as number | null) ?? null,
      denominator: (participant.share_denominator as number | null) ?? null,
      amount: (participant.share_amount as number | null) ?? null,
      currency: (participant.currency as string | null) ?? null,
      validFrom: String(participant.valid_from),
      validTo: (participant.valid_to as string | null) ?? null,
      counterpartyKey: null,
      vs: null,
    };
    if (isPayer(p, (subscription.payer_person_id as string | null) ?? null))
      throw new ChangeError('the payer does not owe a share');
    const terms: Terms = {
      frequency: subscription.frequency as Frequency,
      validFrom: String(subscription.valid_from),
      validTo: (subscription.valid_to as string | null) ?? null,
      status: subscription.status as Status,
      pauses: JSON.parse(String(subscription.pauses)) as Pause[],
      prices: [...priceRows.values()]
        .filter((r) => r.subscription_id === subscriptionId)
        .map((r) => ({
          id: String(r.id),
          validFrom: String(r.valid_from),
          amount: Number(r.amount),
          currency: String(r.currency),
        })),
    };
    if (!owedCurrencies(terms, p, today).has(String(op.values.currency)))
      throw new ChangeError('participant does not owe in the payment currency');
    // The NOT NULL failure aborts the whole batch, as with changeSnapshotGuard.
    statements.push(
      scope.prepare(
        `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE (${eligibility('?4', '?5')}) IS NOT ?3`,
        crypto.randomUUID(),
        (fingerprint!.results[0] as { fp: string }).fp,
        subscriptionId,
        participantId,
      ),
    );
  }
  return statements;
}
