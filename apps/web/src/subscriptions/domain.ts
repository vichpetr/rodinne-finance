import { proposeChanges, type ChangeSnapshot, type Operation, type Row } from '../changes';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { opaqueId, ownData } from '../mcp/write-validation';
import { counterpartyKey, DAY_TOLERANCE } from '../recurrence/detect';
import { pragueDate } from '../recurrence/run';
import { parseAccount } from '../statements/common';
import { TenantAccessError, type TenantScope } from '../tenancy';
import { incomingContexts, matchContexts, onePerRow, type MatchContext } from './collections';
import { SUBSCRIPTION_POLICY } from './policy';
import { loadIncoming, participantOf } from './settlement-read';
import { isPayer, owedCurrencies } from './settlement';
import {
  PARTICIPANT_COLUMNS,
  type ParticipantRow,
  loadSubscriptions,
  pausesOf,
  reconcileSubscriptions,
  termsOf,
  type SubscriptionRow,
} from './read';
import {
  addDays,
  isExpected,
  isPeriod,
  manualWindow,
  shareOverflow,
  SKIPPED_TYPES,
  type Pause,
  type Price,
} from './schedule';
import {
  MAX_INPUT_OPERATIONS,
  subscriptionProposalSchema,
  type SubscriptionInput,
  type SubscriptionOp,
} from './schema';

export type ProposalSource = 'mcp' | 'ui';
const fail = (message: string) => new ToolError(message);
const BAD_REF = 'Návrh odkazuje na neexistující, cizí nebo neaktivní záznam.';

async function payingScope(
  scope: TenantScope,
  userId: string,
  row: SubscriptionRow,
  sourceKind: ProposalSource,
): Promise<TenantScope> {
  if (row.source_tenant_id === null) return scope;
  if (sourceKind !== 'ui') throw fail('Úhradu z jiné domácnosti lze spárovat jen v aplikaci.');
  const other = await scope.forMembership(userId, row.source_tenant_id);
  if (!other || other.membership.role !== 'owner')
    throw fail('Úhradu z jiné domácnosti může spárovat jen vlastník obou domácností.');
  return other;
}

export function requireSubscriptionOwner(scope: TenantScope): void {
  if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
  scope.require('subscriptions', 'write');
}

function date(value: string, label: string): string {
  if (!calendarDate(value)) throw fail(`${label}: neplatné datum, použijte skutečné YYYY-MM-DD.`);
  return value;
}

function text(value: string | null | undefined, max: number): string | null {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === '') return null;
  if (Array.from(trimmed).length > max) throw fail(`Text je delší než ${max} znaků.`);
  return trimmed;
}

/** Normalizace protiúčtu jako u importu; holý text bez čísla zůstane, jak je. */
function counterpartyAccount(value: string | null | undefined): string | null {
  const raw = text(value, 100)?.replace(/\s/g, '');
  if (!raw) return null;
  return parseAccount(raw.toUpperCase()) ?? raw.toUpperCase();
}

const SUBSCRIPTION_GUARD = [
  'name',
  'frequency',
  'status',
  'valid_from',
  'valid_to',
  'pauses',
  'account_id',
  'source_tenant_id',
  'source_account_id',
  'counterparty_key',
  'vs',
] as const;
const PARTICIPANT_GUARD = [
  'name',
  'subscription_id',
  'person_id',
  'share_numerator',
  'share_denominator',
  'share_amount',
  'currency',
  'valid_from',
  'valid_to',
] as const;
const TX_SNAPSHOT = [
  'account_id',
  'booked_at',
  'amount',
  'currency',
  'counterparty_name',
  'counterparty_account',
  'vs',
] as const;

type TxRow = {
  id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  currency: string;
  counterparty_name: string | null;
  counterparty_account: string | null;
  vs: string | null;
  type: string | null;
};

async function validate(input: unknown, source: ProposalSource): Promise<SubscriptionInput> {
  if (!ownData(input) || !input || typeof input !== 'object') throw fail('Neplatný návrh.');
  // Vazba na jinou rodinu je jen z vlastnického UI; MCP připojení je pevně k jedné rodině.
  const ops = (input as { operations?: unknown }).operations;
  const stripped =
    source === 'ui' && Array.isArray(ops)
      ? {
          ...input,
          operations: ops.map((op) => {
            if (!op || typeof op !== 'object') return op;
            const rest = { ...(op as Row) };
            delete rest.sourceTenantId;
            delete rest.sourceAccountId;
            return rest;
          }),
        }
      : input;
  const result = await subscriptionProposalSchema['~standard'].validate(stripped);
  if (result.issues)
    throw fail(
      `Návrh neodpovídá schématu předplatných (nejvýš ${MAX_INPUT_OPERATIONS} operací, přesná data a částky).`,
    );
  return source === 'ui' ? (input as SubscriptionInput) : result.value;
}

/**
 * Sestaví neměnný návrh sady politiky mcp_subscriptions_v1. Nic nezapisuje do obchodních tabulek;
 * provede se až výslovným schválením konkrétní sady vlastníkem.
 */
export async function proposeSubscription(
  scope: TenantScope,
  userId: string,
  input: unknown,
  sourceKind: ProposalSource = 'mcp',
  maxOperations = MAX_INPUT_OPERATIONS,
  contexts: MatchContext[] = [],
): Promise<string> {
  requireSubscriptionOwner(scope);
  const all = (input as SubscriptionInput | null)?.operations;
  if (Array.isArray(all) && all.length > maxOperations)
    throw fail('Příliš mnoho operací v jedné sadě.');
  // Hromadné párování (maxOperations) může mít víc operací; každou část ověří stejné schéma.
  const chunks =
    Array.isArray(all) && all.length > MAX_INPUT_OPERATIONS
      ? Array.from({ length: Math.ceil(all.length / MAX_INPUT_OPERATIONS) }, (_, i) =>
          all.slice(i * MAX_INPUT_OPERATIONS, (i + 1) * MAX_INPUT_OPERATIONS),
        )
      : null;
  const parsed = chunks
    ? await Promise.all(
        chunks.map((operations) => validate({ ...(input as object), operations }, sourceKind)),
      ).then(() => input as SubscriptionInput)
    : await validate(input, sourceKind);
  if (!parsed.reason.trim()) throw fail('Uveďte důvod návrhu.');
  for (const op of parsed.operations)
    for (const [key, value] of Object.entries(op))
      if (key.endsWith('Id') && typeof value === 'string') opaqueId(value);

  const ids = (kind: string, key: string) =>
    parsed.operations
      .filter((op) => op.kind === kind || kind === '*')
      .map((op) => (op as Record<string, unknown>)[key])
      .filter((v): v is string => typeof v === 'string');
  const subIds = [...new Set(ids('*', 'subscriptionId'))];
  const existing = new Map(
    (subIds.length ? await loadSubscriptions(scope, subIds) : []).map((r) => [r.id, r]),
  );
  const byIds = async <T>(table: string, columns: string, list: string[]) =>
    list.length
      ? (
          await scope
            .prepare(
              `SELECT ${columns} FROM ${table} WHERE tenant_id = ?1 AND id IN (SELECT value FROM json_each(?2))`,
              JSON.stringify([...new Set(list)]),
            )
            .all<T & { id: string }>()
        ).results
      : [];
  const priceRows = new Map(
    (
      await byIds<{
        subscription_id: string;
        valid_from: string;
        amount: number;
        currency: string;
      }>('subscription_prices', 'id, subscription_id, valid_from, amount, currency', [
        ...ids('set_price', 'priceId'),
        ...ids('remove_price', 'priceId'),
      ])
    ).map((r) => [r.id, r]),
  );
  const participantRows = new Map(
    (
      await byIds<Row>('subscription_participants', PARTICIPANT_COLUMNS, [
        ...ids('set_participant', 'participantId'),
        ...ids('remove_participant', 'participantId'),
        ...ids('link_participant_payment', 'participantId'),
      ])
    ).map((r) => [r.id, r]),
  );
  const participantPaymentRows = new Map(
    (
      await byIds<{ subscription_id: string; participant_id: string }>(
        'subscription_participant_payments',
        'id, subscription_id, participant_id',
        ids('unlink_participant_payment', 'participantPaymentId'),
      )
    ).map((r) => [r.id, r]),
  );
  const paymentRows = new Map(
    (
      await byIds<{ subscription_id: string; period: string }>(
        'subscription_payments',
        'id, subscription_id, period',
        ids('unlink_payment', 'paymentId'),
      )
    ).map((r) => [r.id, r]),
  );
  for (const r of [
    ...priceRows.values(),
    ...participantRows.values(),
    ...paymentRows.values(),
    ...participantPaymentRows.values(),
  ])
    if (!existing.has(String(r.subscription_id)))
      existing.set(
        String(r.subscription_id),
        (await loadSubscriptions(scope, [String(r.subscription_id)]))[0]!,
      );

  // Stav po dosud zpracovaných operacích téže sady.
  const virtual = new Map<string, SubscriptionRow | null>(
    [...existing].map(([id, row]) => [id, { ...row }]),
  );
  const allIds = [...virtual.keys()];
  const [dbPrices, dbParticipants, dbPayments] = allIds.length
    ? await Promise.all([
        scope
          .prepare(
            'SELECT id, subscription_id, valid_from, amount, currency FROM subscription_prices WHERE tenant_id = ?1 AND subscription_id IN (SELECT value FROM json_each(?2))',
            JSON.stringify(allIds),
          )
          .all<{
            id: string;
            subscription_id: string;
            valid_from: string;
            amount: number;
            currency: string;
          }>(),
        scope
          .prepare(
            'SELECT id, subscription_id, share_numerator, share_denominator, valid_from, valid_to FROM subscription_participants WHERE tenant_id = ?1 AND subscription_id IN (SELECT value FROM json_each(?2))',
            JSON.stringify(allIds),
          )
          .all<{
            id: string;
            subscription_id: string;
            share_numerator: number | null;
            share_denominator: number | null;
            valid_from: string;
            valid_to: string | null;
          }>(),
        scope
          .prepare(
            'SELECT id, subscription_id, period FROM subscription_payments WHERE tenant_id = ?1 AND subscription_id IN (SELECT value FROM json_each(?2))',
            JSON.stringify(allIds),
          )
          .all<{ id: string; subscription_id: string; period: string }>(),
      ]).then((r) => r.map((x) => x.results))
    : [[], [], []];
  const prices = new Map(
    (
      dbPrices as {
        id: string;
        subscription_id: string;
        valid_from: string;
        amount: number;
        currency: string;
      }[]
    ).map((p) => [p.id, p]),
  );
  const shares = new Map(
    (
      dbParticipants as {
        id: string;
        subscription_id: string;
        share_numerator: number | null;
        share_denominator: number | null;
        valid_from: string;
        valid_to: string | null;
      }[]
    ).map((p) => [p.id, p]),
  );
  const payments = new Map(
    (dbPayments as { id: string; subscription_id: string; period: string }[]).map((p) => [p.id, p]),
  );
  const participantPayments = new Map(
    (allIds.length
      ? (
          await scope
            .prepare(
              'SELECT id, subscription_id, participant_id FROM subscription_participant_payments WHERE tenant_id = ?1 AND subscription_id IN (SELECT value FROM json_each(?2))',
              JSON.stringify(allIds),
            )
            .all<{ id: string; subscription_id: string; participant_id: string }>()
        ).results
      : []
    ).map((p) => [p.id, p]),
  );
  const claimedIncoming = new Set<string>();

  const ops: Operation[] = [];
  const expected = new Map<string, ChangeSnapshot>();
  const touched = new Set<string>();
  const changedSchedule = new Set<string>();
  const guardSubscription = (id: string) => {
    const row = existing.get(id);
    if (row?.source_tenant_id && sourceKind !== 'ui')
      throw fail('Předplatné placené z jiné domácnosti lze upravit jen v aplikaci.');
    if (!row || expected.has(`subscriptions:${id}`)) return;
    expected.set(`subscriptions:${id}`, {
      entity: 'subscriptions',
      id,
      values: Object.fromEntries(SUBSCRIPTION_GUARD.map((k) => [k, row[k]])),
    });
  };
  const live = (id: string): SubscriptionRow => {
    const row = virtual.get(id);
    if (!row) throw fail(`Předplatné ${id} neexistuje.`);
    return row;
  };
  const reference = async (entity: 'persons' | 'accounts', id: string) => {
    if (expected.has(`${entity}:${id}`)) return;
    const row = await scope
      .prepare(
        entity === 'persons'
          ? 'SELECT name, active FROM persons WHERE tenant_id = ?1 AND id = ?2'
          : 'SELECT name, closed_at FROM accounts WHERE tenant_id = ?1 AND id = ?2',
        id,
      )
      .first<Row>();
    if (!row || row.active === 0) throw fail(BAD_REF);
    expected.set(`${entity}:${id}`, { entity, id, values: { name: row.name } });
  };
  const pricesOf = (id: string): Price[] =>
    [...prices.values()]
      .filter((p) => p.subscription_id === id)
      .map((p) => ({ id: p.id, validFrom: p.valid_from, amount: p.amount, currency: p.currency }));
  const paymentsOf = (id: string) => [...payments.values()].filter((p) => p.subscription_id === id);
  const claimed = new Set<string>();

  for (const op of parsed.operations) {
    switch (op.kind) {
      case 'set_subscription': {
        const before = virtual.get(op.subscriptionId) ?? null;
        if (before?.source_tenant_id && sourceKind !== 'ui')
          throw fail('Předplatné placené z jiné domácnosti lze upravit jen v aplikaci.');
        const name = text(op.name, 200);
        if (!name) throw fail('Název předplatného je povinný.');
        const validFrom = date(op.validFrom, 'Platnost od');
        const validTo = op.validTo ? date(op.validTo, 'Platnost do') : null;
        if (validTo && validTo < validFrom) throw fail('Konec platnosti je před začátkem.');
        if (op.payerPersonId) await reference('persons', op.payerPersonId);
        const other = op.sourceTenantId ?? null;
        if (other !== null) {
          if (sourceKind !== 'ui')
            throw fail('Vazbu na jinou domácnost lze nastavit jen v aplikaci.');
          if (other === scope.tenantId || !op.sourceAccountId || op.accountId)
            throw fail('Neplatný účet jiné domácnosti.');
          const sourceScope = await scope.forMembership(userId, other);
          if (!sourceScope || sourceScope.membership.role !== 'owner')
            throw fail('Platbu z jiné domácnosti může nastavit jen její vlastník.');
          const account = await sourceScope
            .prepare('SELECT id FROM accounts WHERE tenant_id = ?1 AND id = ?2', op.sourceAccountId)
            .first();
          if (!account) throw fail(BAD_REF);
        } else if (op.accountId) await reference('accounts', op.accountId);
        const party = counterpartyAccount(op.counterpartyAccount);
        const partyName = text(op.counterpartyName, 200);
        const values: Row = {
          name,
          frequency: op.frequency,
          valid_from: validFrom,
          valid_to: validTo,
          payer_person_id: op.payerPersonId ?? null,
          account_id: other === null ? (op.accountId ?? null) : null,
          source_tenant_id: other,
          source_account_id: other === null ? null : op.sourceAccountId!,
          counterparty_account: party,
          counterparty_name: partyName,
          counterparty_key: counterpartyKey(party, partyName),
          vs: text(op.vs, 10),
          note: text(op.note, 1000),
        };
        if (!before) {
          if (existing.has(op.subscriptionId) || touched.has(`new:${op.subscriptionId}`))
            throw fail(`Předplatné ${op.subscriptionId} bylo v sadě odstraněno.`);
          const insert = { id: op.subscriptionId, ...values, status: 'active', pauses: '[]' };
          ops.push({ action: 'insert', entity: 'subscriptions', values: insert });
          virtual.set(op.subscriptionId, insert as unknown as SubscriptionRow);
          touched.add(`new:${op.subscriptionId}`);
          break;
        }
        if (before.status === 'ended' && validTo === null)
          throw fail('Ukončené předplatné musí mít konec platnosti; obnovte ho změnou stavu.');
        const changed = Object.fromEntries(
          Object.entries(values).filter(([k, v]) => (before as Row)[k] !== v),
        );
        if (!Object.keys(changed).length) throw fail('Definice předplatného se nemění.');
        const linked = paymentsOf(op.subscriptionId);
        if (
          linked.length &&
          ('frequency' in changed ||
            'valid_from' in changed ||
            'source_tenant_id' in changed ||
            'account_id' in changed ||
            'source_account_id' in changed ||
            (validTo !== null && linked.some((p) => p.period > validTo)))
        )
          throw fail(
            'Předplatné má spárované úhrady: frekvenci, první splatnost ani domácnost či účet plátce nelze změnit a konec nesmí předcházet spárovanému období. Založte nové předplatné nebo nejdřív odeberte párování.',
          );
        if ('frequency' in changed || 'valid_from' in changed)
          changedSchedule.add(op.subscriptionId);
        ops.push({
          action: 'update',
          entity: 'subscriptions',
          id: op.subscriptionId,
          values: changed,
        });
        virtual.set(op.subscriptionId, { ...before, ...changed } as SubscriptionRow);
        break;
      }
      case 'set_price': {
        live(op.subscriptionId);
        guardSubscription(op.subscriptionId);
        if (priceRows.has(op.priceId) || prices.has(op.priceId))
          throw fail('Cena se nepřepisuje: novou cenu zadejte s novým ID a datem platnosti.');
        const validFrom = date(op.validFrom, 'Cena platí od');
        if (pricesOf(op.subscriptionId).some((p) => p.validFrom === validFrom))
          throw fail('K tomuto dni už cena existuje; odstraňte ji a zadejte novou.');
        const values = {
          id: op.priceId,
          subscription_id: op.subscriptionId,
          valid_from: validFrom,
          amount: op.amountMinor,
          currency: op.currency,
        };
        ops.push({ action: 'insert', entity: 'subscription_prices', values });
        prices.set(op.priceId, values);
        break;
      }
      case 'remove_price': {
        const price = prices.get(op.priceId);
        if (!price) throw fail(BAD_REF);
        guardSubscription(price.subscription_id);
        ops.push({ action: 'delete', entity: 'subscription_prices', id: op.priceId });
        prices.delete(op.priceId);
        break;
      }
      case 'set_participant': {
        live(op.subscriptionId);
        guardSubscription(op.subscriptionId);
        const name = text(op.name, 200);
        if (!name) throw fail('Jméno účastníka je povinné.');
        if (op.personId) await reference('persons', op.personId);
        const validFrom = date(op.validFrom, 'Účast od');
        const validTo = op.validTo ? date(op.validTo, 'Účast do') : null;
        if (validTo && validTo < validFrom) throw fail('Konec účasti je před začátkem.');
        const ratio = op.shareNumerator !== undefined || op.shareDenominator !== undefined;
        const fixed = op.shareAmountMinor !== undefined || op.currency !== undefined;
        if (ratio === fixed)
          throw fail(
            'Podíl zadejte buď jako zlomek (čitatel a jmenovatel), nebo jako pevnou částku s měnou.',
          );
        if (
          ratio &&
          (!op.shareNumerator || !op.shareDenominator || op.shareNumerator > op.shareDenominator)
        )
          throw fail('Zlomek podílu musí být kladný a nejvýš celek.');
        if (fixed && (!op.shareAmountMinor || !op.currency))
          throw fail('Pevný podíl potřebuje částku i měnu.');
        const party = counterpartyAccount(op.counterpartyAccount);
        const partyName = text(op.counterpartyName, 200);
        const values: Row = {
          subscription_id: op.subscriptionId,
          name,
          person_id: op.personId ?? null,
          counterparty_account: party,
          counterparty_name: partyName,
          counterparty_key: counterpartyKey(party, partyName),
          vs: text(op.vs, 10),
          share_numerator: ratio ? op.shareNumerator! : null,
          share_denominator: ratio ? op.shareDenominator! : null,
          share_amount: fixed ? op.shareAmountMinor! : null,
          currency: fixed ? op.currency! : null,
          valid_from: validFrom,
          valid_to: validTo,
        };
        if (touched.has(`link:${op.participantId}`))
          throw fail('Platbu účastníka spárujte v samostatné sadě po změně účastníka.');
        const before = participantRows.get(op.participantId);
        if (before && shares.has(op.participantId)) {
          if (before.subscription_id !== op.subscriptionId) throw fail(BAD_REF);
          const changed = Object.fromEntries(
            Object.entries(values).filter(([k, v]) => before[k] !== v),
          );
          if (!Object.keys(changed).length) throw fail('Účastník se nemění.');
          ops.push({
            action: 'update',
            entity: 'subscription_participants',
            id: op.participantId,
            values: changed,
          });
        } else {
          if (before || touched.has(`participant:${op.participantId}`))
            throw fail('Účastník byl v sadě odstraněn nebo už je zadaný.');
          ops.push({
            action: 'insert',
            entity: 'subscription_participants',
            values: { id: op.participantId, ...values },
          });
        }
        touched.add(`participant:${op.participantId}`);
        shares.set(op.participantId, {
          id: op.participantId,
          subscription_id: op.subscriptionId,
          share_numerator: values.share_numerator as number | null,
          share_denominator: values.share_denominator as number | null,
          valid_from: validFrom,
          valid_to: validTo,
        });
        break;
      }
      case 'remove_participant': {
        const share = shares.get(op.participantId);
        if (!share) throw fail(BAD_REF);
        guardSubscription(share.subscription_id);
        if ([...participantPayments.values()].some((p) => p.participant_id === op.participantId))
          throw fail('Účastník má spárované platby; nejdřív odeberte jejich párování.');
        ops.push({ action: 'delete', entity: 'subscription_participants', id: op.participantId });
        shares.delete(op.participantId);
        break;
      }
      case 'set_status': {
        const row = live(op.subscriptionId);
        const on = date(op.on, 'Datum změny stavu');
        const pauses: Pause[] = pausesOf(row).map((p) => ({ ...p }));
        const open = pauses.find((p) => p.to === null);
        const linked = paymentsOf(op.subscriptionId);
        const values: Row = {};
        if (on < row.valid_from) throw fail('Změna stavu nesmí předcházet začátku předplatného.');
        if (op.status === 'paused') {
          if (row.status !== 'active') throw fail('Přerušit lze jen aktivní předplatné.');
          if (pauses.some((p) => p.to !== null && p.to > on))
            throw fail('Přerušení se nesmí překrývat s dřívějším.');
          if (linked.some((p) => p.period >= on))
            throw fail('Od tohoto dne jsou spárované úhrady; nejdřív odeberte párování.');
          if (pauses.length >= 50) throw fail('Předplatné má příliš mnoho přerušení.');
          pauses.push({ from: on, to: null });
          Object.assign(values, { status: 'paused', pauses: JSON.stringify(pauses) });
        } else if (op.status === 'active') {
          if (row.status === 'paused') {
            if (!open || on <= open.from) throw fail('Obnovení musí následovat po přerušení.');
            open.to = on;
            Object.assign(values, { status: 'active', pauses: JSON.stringify(pauses) });
          } else if (row.status === 'ended') {
            const end = row.valid_to!;
            if (on <= end) throw fail('Obnovení musí následovat po konci předplatného.');
            // Mezera mezi koncem a obnovením nic neočekává.
            if (on > addDays(end, 1)) pauses.push({ from: addDays(end, 1), to: on });
            Object.assign(values, {
              status: 'active',
              valid_to: null,
              pauses: JSON.stringify(pauses),
            });
          } else throw fail('Předplatné už je aktivní.');
        } else {
          if (row.status === 'ended') throw fail('Předplatné už je ukončené.');
          if (linked.some((p) => p.period > on))
            throw fail('Po tomto dni jsou spárované úhrady; nejdřív odeberte párování.');
          if (open) {
            if (on < open.from) throw fail('Konec nesmí předcházet probíhajícímu přerušení.');
            open.to = addDays(on, 1);
          }
          Object.assign(values, { status: 'ended', valid_to: on, pauses: JSON.stringify(pauses) });
        }
        if (existing.has(op.subscriptionId) && !touched.has(`new:${op.subscriptionId}`))
          ops.push({ action: 'update', entity: 'subscriptions', id: op.subscriptionId, values });
        else throw fail('Stav nového předplatného nastavte až po jeho založení.');
        virtual.set(op.subscriptionId, { ...row, ...values } as SubscriptionRow);
        break;
      }
      case 'link_payment': {
        const row = live(op.subscriptionId);
        if (changedSchedule.has(op.subscriptionId))
          throw fail('Párování zadejte v samostatné sadě po změně rozvrhu.');
        guardSubscription(op.subscriptionId);
        const period = date(op.period, 'Období');
        const terms = termsOf(row, pricesOf(op.subscriptionId));
        if (!isPeriod(terms, period) || !isExpected(terms, period))
          throw fail('Zadané období není očekávanou splatností tohoto předplatného.');
        const accountId = row.account_id ?? row.source_account_id;
        if (!accountId) throw fail('Předplatné nemá platící účet; doplňte ho v definici.');
        const source = await payingScope(scope, userId, row, sourceKind);
        const tx = await source
          .prepare(
            'SELECT id, account_id, booked_at, amount, currency, counterparty_name, counterparty_account, vs, type FROM transactions WHERE tenant_id = ?1 AND id = ?2',
            op.transactionId,
          )
          .first<TxRow>();
        if (!tx || tx.account_id !== accountId)
          throw fail('Pohyb neexistuje nebo nebyl zaplacen z účtu tohoto předplatného.');
        if (tx.amount >= 0 || SKIPPED_TYPES.has(tx.type ?? ''))
          throw fail('Úhradou může být jen odchozí platba, nikoli vlastní převod.');
        const [start, end] = manualWindow(period, row.frequency);
        const day = tx.booked_at.slice(0, 10);
        if (day < start || day > end)
          throw fail('Pohyb je od splatnosti dál než jedno celé období.');
        const key = `${source.tenantId}\u0000${tx.id}`;
        if (claimed.has(key)) throw fail('Stejná úhrada je v sadě dvakrát.');
        claimed.add(key);
        const scopes = source === scope ? [scope] : [scope, source];
        for (const s of scopes) {
          const taken = await s
            .prepare(
              'SELECT 1 FROM subscription_payments WHERE tenant_id = ?1 AND transaction_tenant_id = ?2 AND transaction_id = ?3',
              source.tenantId,
              tx.id,
            )
            .first();
          if (taken) throw fail('Tato úhrada už je započtená u předplatného.');
        }
        if (source === scope)
          expected.set(`transactions:${tx.id}`, {
            entity: 'transactions',
            id: tx.id,
            values: Object.fromEntries(TX_SNAPSHOT.map((k) => [k, tx[k]])),
          });
        const id = crypto.randomUUID();
        ops.push({
          action: 'insert',
          entity: 'subscription_payments',
          values: {
            id,
            subscription_id: op.subscriptionId,
            period,
            transaction_tenant_id: source.tenantId,
            transaction_id: tx.id,
            account_id: tx.account_id,
            booked_at: tx.booked_at,
            amount: tx.amount,
            currency: tx.currency,
          },
        });
        payments.set(id, { id, subscription_id: op.subscriptionId, period });
        break;
      }
      case 'unlink_payment': {
        const payment = payments.get(op.paymentId);
        if (!payment || !paymentRows.has(op.paymentId)) throw fail(BAD_REF);
        ops.push({ action: 'delete', entity: 'subscription_payments', id: op.paymentId });
        payments.delete(op.paymentId);
        break;
      }
      case 'link_participant_payment': {
        const before = participantRows.get(op.participantId);
        if (!before || !shares.has(op.participantId)) throw fail(BAD_REF);
        if (touched.has(`participant:${op.participantId}`))
          throw fail('Platbu účastníka spárujte v samostatné sadě po změně účastníka.');
        const subscriptionId = String(before.subscription_id);
        const row = live(subscriptionId);
        guardSubscription(subscriptionId);
        const participant = participantOf(before as ParticipantRow);
        if (isPayer(participant, row.payer_person_id))
          throw fail('Plátce předplatného svůj podíl nikomu nedluží; jeho platby se nepárují.');
        const tx = await scope
          .prepare(
            'SELECT id, account_id, booked_at, amount, currency, counterparty_name, counterparty_account, vs, type FROM transactions WHERE tenant_id = ?1 AND id = ?2',
            op.transactionId,
          )
          .first<TxRow>();
        if (!tx) throw fail('Pohyb neexistuje nebo nepatří této domácnosti.');
        if (tx.amount <= 0 || SKIPPED_TYPES.has(tx.type ?? ''))
          throw fail('Platbou účastníka může být jen příchozí platba, nikoli vlastní převod.');
        if (
          !owedCurrencies(termsOf(row, pricesOf(subscriptionId)), participant, pragueDate()).has(
            tx.currency,
          )
        )
          throw fail(
            'Platba je v měně, ve které účastník nic nedluží; kurz se neodhaduje. Zadejte cenu nebo podíl v této měně.',
          );
        if (claimedIncoming.has(tx.id)) throw fail('Stejná platba účastníka je v sadě dvakrát.');
        claimedIncoming.add(tx.id);
        touched.add(`link:${op.participantId}`);
        const taken = await scope
          .prepare(
            'SELECT 1 FROM subscription_participant_payments WHERE tenant_id = ?1 AND transaction_id = ?2',
            tx.id,
          )
          .first();
        if (taken) throw fail('Tato platba už je započtená u účastníka.');
        expected.set(`transactions:${tx.id}`, {
          entity: 'transactions',
          id: tx.id,
          values: Object.fromEntries(TX_SNAPSHOT.map((k) => [k, tx[k]])),
        });
        expected.set(`subscription_participants:${op.participantId}`, {
          entity: 'subscription_participants',
          id: op.participantId,
          values: Object.fromEntries(PARTICIPANT_GUARD.map((k) => [k, before[k]])),
        });
        const id = crypto.randomUUID();
        ops.push({
          action: 'insert',
          entity: 'subscription_participant_payments',
          values: {
            id,
            subscription_id: subscriptionId,
            participant_id: op.participantId,
            transaction_id: tx.id,
            account_id: tx.account_id,
            booked_at: tx.booked_at,
            amount: tx.amount,
            currency: tx.currency,
          },
        });
        participantPayments.set(id, {
          id,
          subscription_id: subscriptionId,
          participant_id: op.participantId,
        });
        break;
      }
      case 'unlink_participant_payment': {
        const payment = participantPayments.get(op.participantPaymentId);
        if (!payment || !participantPaymentRows.has(op.participantPaymentId)) throw fail(BAD_REF);
        live(payment.subscription_id);
        guardSubscription(payment.subscription_id);
        ops.push({
          action: 'delete',
          entity: 'subscription_participant_payments',
          id: op.participantPaymentId,
        });
        participantPayments.delete(op.participantPaymentId);
        break;
      }
      case 'remove_subscription': {
        if (!existing.has(op.subscriptionId) || !virtual.get(op.subscriptionId))
          throw fail(BAD_REF);
        if (
          parsed.operations.some(
            (o) => o !== op && 'subscriptionId' in o && o.subscriptionId === op.subscriptionId,
          )
        )
          throw fail('Odstraňované předplatné nekombinujte v sadě s jinými změnami.');
        for (const p of paymentsOf(op.subscriptionId)) {
          ops.push({ action: 'delete', entity: 'subscription_payments', id: p.id });
          payments.delete(p.id);
        }
        for (const p of [...participantPayments.values()].filter(
          (p) => p.subscription_id === op.subscriptionId,
        )) {
          ops.push({ action: 'delete', entity: 'subscription_participant_payments', id: p.id });
          participantPayments.delete(p.id);
        }
        for (const s of [...shares.values()].filter(
          (s) => s.subscription_id === op.subscriptionId,
        )) {
          ops.push({ action: 'delete', entity: 'subscription_participants', id: s.id });
          shares.delete(s.id);
        }
        for (const p of pricesOf(op.subscriptionId)) {
          ops.push({ action: 'delete', entity: 'subscription_prices', id: p.id });
          prices.delete(p.id);
        }
        ops.push({ action: 'delete', entity: 'subscriptions', id: op.subscriptionId });
        virtual.set(op.subscriptionId, null);
        break;
      }
    }
  }
  for (const id of new Set([...shares.values()].map((s) => s.subscription_id))) {
    const over = shareOverflow(
      [...shares.values()]
        .filter((s) => s.subscription_id === id)
        .map((s) => ({
          id: s.id,
          validFrom: s.valid_from,
          validTo: s.valid_to,
          numerator: s.share_numerator,
          denominator: s.share_denominator,
        })),
    );
    if (over) throw fail(`Součet poměrných podílů přesahuje celek ke dni ${over}.`);
  }
  if (ops.length > 500) throw fail('Sada by měla víc než 500 operací; rozdělte ji.');
  try {
    onePerRow(ops);
  } catch {
    throw fail(
      'Sada mění stejné předplatné, cenu, účastníka nebo úhradu víckrát. Každý záznam změňte v sadě jen jednou, další změnu navrhněte samostatně.',
    );
  }
  try {
    return await proposeChanges(
      scope,
      { source: sourceKind, userId, description: parsed.reason.trim() },
      ops,
      [...expected.values()],
      SUBSCRIPTION_POLICY,
      undefined,
      contexts,
    );
  } catch (error) {
    if (error instanceof ToolError || error instanceof TenantAccessError) throw error;
    throw fail(
      'Návrh nelze bezpečně uložit: kontext se mezitím změnil. Obnovte stránku a zkuste to znovu. Obchodní data se nezměnila.',
    );
  }
}

export const MAX_MATCH_OPERATIONS = 200;
/** Kandidáti období v rozsahu leží nejvýš o nejširší toleranci splatnosti mimo něj. */
const MATCH_REACH = Math.max(...Object.values(DAY_TOLERANCE));

/**
 * Navrhne párování jen jednoznačných shod (jediný volný kandidát ve stejné měně, který nesedí jinam).
 * Nejednoznačné a měnově odlišné shody zůstávají ke kontrole; nic se nepřiřadí bez schválení.
 */
export async function proposeMatches(
  scope: TenantScope,
  userId: string,
  args: { subscriptionIds?: string[]; from: string; to: string; today: string },
  sourceKind: ProposalSource = 'mcp',
): Promise<string> {
  requireSubscriptionOwner(scope);
  if (!calendarDate(args.from) || !calendarDate(args.to) || args.from > args.to)
    throw fail('Neplatné období párování.');
  const rows = (await loadSubscriptions(scope, args.subscriptionIds ?? null)).filter(
    (r) => sourceKind === 'ui' || r.source_tenant_id === null,
  );
  // Kontext každého platícího účtu se přečte před vyhodnocením; návrh i schválení ho ověří ve stejné dávce.
  const accounts = new Map<string, { payingTenantId: string; accountId: string }>();
  for (const r of rows) {
    const accountId = r.account_id ?? r.source_account_id;
    const payingTenantId = r.source_tenant_id ?? scope.tenantId;
    if (!accountId || (r.source_tenant_id && sourceKind !== 'ui')) continue;
    if (r.source_tenant_id) {
      const other = await scope.forMembership(userId, r.source_tenant_id);
      if (!other?.can('transactions', 'read')) continue;
    } else if (!scope.can('transactions', 'read')) continue;
    accounts.set(`${payingTenantId}\u0000${accountId}`, { payingTenantId, accountId });
  }
  const contexts = await matchContexts(scope, userId, [...accounts.values()], {
    from: addDays(args.from, -MATCH_REACH),
    to: addDays(args.to, MATCH_REACH + 1),
  });
  const views = await reconcileSubscriptions(scope, rows, {
    from: args.from,
    to: args.to,
    today: args.today,
    userId,
    allowOther: sourceKind === 'ui',
  });
  const operations: Extract<SubscriptionOp, { kind: 'link_payment' }>[] = views
    .filter((v) => !v.truncated)
    .flatMap((v) =>
      v.periods
        .filter((p) => p.state === 'unique')
        .map((p) => ({
          kind: 'link_payment' as const,
          subscriptionId: v.row.id,
          transactionId: p.candidates[0]!.id,
          period: p.period,
        })),
    )
    .slice(0, MAX_MATCH_OPERATIONS);
  if (!operations.length)
    throw fail(
      'Žádná jednoznačná shoda k navržení; nejednoznačné shody zkontrolujte v detailu předplatného.',
    );
  return proposeSubscription(
    scope,
    userId,
    { reason: 'Párování jednoznačných úhrad předplatných', operations },
    sourceKind,
    MAX_MATCH_OPERATIONS,
    contexts.filter(
      (c) =>
        (c.kind === 'account' || c.kind === 'moves') &&
        views.some(
          (v) =>
            operations.some((op) => op.subscriptionId === v.row.id) &&
            (v.row.source_tenant_id ?? scope.tenantId) === c.payingTenantId &&
            (v.row.account_id ?? v.row.source_account_id) === c.accountId,
        ),
    ),
  );
}

/**
 * Navrhne započtení jen jednoznačných příchozích plateb účastníků (sedí jedinému účastníkovi, případně jedinému
 * s přesnou částkou podílu). Nejednoznačné zůstávají ke kontrole; kontext účastníků i příchozích pohybů se ověří
 * při návrhu i schválení ve stejné dávce.
 */
export async function proposeParticipantMatches(
  scope: TenantScope,
  userId: string,
  args: { from: string; to: string },
  sourceKind: ProposalSource = 'mcp',
): Promise<string> {
  requireSubscriptionOwner(scope);
  if (!calendarDate(args.from) || !calendarDate(args.to) || args.from > args.to)
    throw fail('Neplatné období párování.');
  const contexts = await incomingContexts(scope, { from: args.from, to: addDays(args.to, 1) });
  const view = await loadIncoming(scope, args);
  const foreign = new Set(
    sourceKind === 'ui'
      ? []
      : (await loadSubscriptions(scope, null, null))
          .filter((s) => s.source_tenant_id !== null)
          .map((s) => s.id),
  );
  const participantSubscription = new Map(
    (
      await scope
        .prepare('SELECT id, subscription_id FROM subscription_participants WHERE tenant_id = ?1')
        .all<{ id: string; subscription_id: string }>()
    ).results.map((r) => [r.id, r.subscription_id]),
  );
  const operations: Extract<SubscriptionOp, { kind: 'link_participant_payment' }>[] =
    view.candidates
      .filter(
        (c) =>
          c.state === 'unique' &&
          !foreign.has(participantSubscription.get(c.participantIds[0]!) ?? ''),
      )
      .map((c) => ({
        kind: 'link_participant_payment' as const,
        participantId: c.participantIds[0]!,
        transactionId: c.move.id,
      }))
      .slice(0, MAX_MATCH_OPERATIONS);
  if (!operations.length)
    throw fail(
      'Žádná jednoznačná platba účastníka k navržení; nejednoznačné platby zkontrolujte ve vyúčtování.',
    );
  return proposeSubscription(
    scope,
    userId,
    { reason: 'Párování jednoznačných plateb účastníků předplatných', operations },
    sourceKind,
    MAX_MATCH_OPERATIONS,
    contexts,
  );
}
