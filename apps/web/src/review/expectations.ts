import {
  applyChanges,
  changeSnapshotGuard,
  currentOwnerGuard,
  type ChangeSnapshot,
  type Operation,
} from '../changes';
import { validDate } from '../cash/parse';
import type { TenantScope } from '../tenancy';
import {
  FREQUENCIES,
  MAX_GRACE_DAYS,
  MAX_TRACKING,
  MIN_TRACKING,
  type Expectation,
  type Frequency,
} from './coverage';

/** Popisy sad změn nastavení očekávaných výpisů; vrácení na stránce Ke kontrole přijme jen tyto. */
export const REVIEW_DESCRIPTIONS = {
  create: 'Ke kontrole: nové očekávané výpisy účtu',
  edit: 'Ke kontrole: úprava očekávaných výpisů účtu',
  delete: 'Ke kontrole: zrušení očekávaných výpisů účtu',
} as const;

export class ExpectationError extends Error {}

export const STALE =
  'Nastavení se mezitím změnilo, třeba v jiné kartě, nebo účet už není dostupný či je zrušený. Nic se neuložilo; obnovte stránku a změnu zopakujte.';
export const INCOMPLETE = 'Formulář je zastaralý nebo neúplný. Obnovte stránku a změnu zopakujte.';

/** Chyby D1 (ztracený guard, unikátnost, cizí klíč) přeložené do češtiny; jiné chyby nechá probublat. */
export function expectationFailure(error: unknown): string | null {
  return /constraint|NOT NULL/i.test(String(error)) ? STALE : null;
}

export const EXPECTATION_COLUMNS = 'id, account_id, frequency, tracking_from, grace_days';

export async function loadExpectations(scope: TenantScope): Promise<Expectation[]> {
  return (
    await scope
      .prepare(`SELECT ${EXPECTATION_COLUMNS} FROM statement_expectations WHERE tenant_id = ?1`)
      .all<Expectation>()
  ).results;
}

export async function loadExpectation(scope: TenantScope, id: string): Promise<Expectation | null> {
  return scope
    .prepare(
      `SELECT ${EXPECTATION_COLUMNS} FROM statement_expectations WHERE tenant_id = ?1 AND id = ?2`,
      id,
    )
    .first<Expectation>();
}

export type ExpectationInput = { frequency: string; trackingFrom: string; graceDays: string };

type Values = Pick<Expectation, 'frequency' | 'tracking_from' | 'grace_days'>;

export function expectationValues(input: ExpectationInput): Values {
  if (!(FREQUENCIES as readonly string[]).includes(input.frequency))
    throw new ExpectationError('Zvolte, jak často výpis chodí.');
  const from = input.trackingFrom.trim();
  if (!validDate(from) || from < MIN_TRACKING || from > MAX_TRACKING)
    throw new ExpectationError('Začátek sledování musí být platné datum mezi roky 2000 a 2100.');
  const grace = input.graceDays.trim();
  if (!/^\d{1,3}$/.test(grace) || Number(grace) > MAX_GRACE_DAYS)
    throw new ExpectationError(`Lhůta je celý počet dní od 0 do ${MAX_GRACE_DAYS}.`);
  return {
    frequency: input.frequency as Frequency,
    tracking_from: from,
    grace_days: Number(grace),
  };
}

async function apply(
  scope: TenantScope,
  userId: string,
  description: string,
  op: Operation,
  expected: ChangeSnapshot[],
  request?: { id: string; entityId: string },
): Promise<string> {
  return applyChanges(
    scope,
    { source: 'ui', userId, description },
    [op],
    [],
    [
      currentOwnerGuard(scope, userId),
      ...(request
        ? [
            scope.prepare(
              'INSERT INTO review_form_requests (tenant_id, request_id, entity_id, user_id) VALUES (?1, ?2, ?3, ?4)',
              request.id,
              request.entityId,
              userId,
            ),
          ]
        : []),
      ...expected.map((s) => changeSnapshotGuard(scope, s)),
    ],
  );
}

export async function requestSaved(scope: TenantScope, requestId: string): Promise<boolean> {
  return Boolean(
    await scope
      .prepare(
        'SELECT 1 AS x FROM review_form_requests WHERE tenant_id = ?1 AND request_id = ?2',
        requestId,
      )
      .first(),
  );
}

/** Účet rodiny, který není zrušený; guard ve stejné dávce hlídá, že se to mezitím nezměnilo. */
async function openAccount(scope: TenantScope, accountId: string): Promise<ChangeSnapshot> {
  const a = await scope
    .prepare('SELECT closed_at FROM accounts WHERE tenant_id = ?1 AND id = ?2', accountId)
    .first<{ closed_at: string | null }>();
  if (!a) throw new ExpectationError('Účet v rodině není.');
  if (a.closed_at) throw new ExpectationError('Zrušenému účtu nejde nastavit očekávané výpisy.');
  return { entity: 'accounts', id: accountId, values: { closed_at: null } };
}

export async function createExpectation(
  scope: TenantScope,
  userId: string,
  accountId: string,
  input: ExpectationInput,
  requestId: string,
): Promise<{ changeSetId: string; id: string }> {
  scope.require('transactions', 'write');
  const values = expectationValues(input);
  const account = await openAccount(scope, accountId);
  const existing = await scope
    .prepare(
      'SELECT 1 AS x FROM statement_expectations WHERE tenant_id = ?1 AND account_id = ?2',
      accountId,
    )
    .first();
  if (existing) throw new ExpectationError(STALE);
  const id = crypto.randomUUID();
  const changeSetId = await apply(
    scope,
    userId,
    REVIEW_DESCRIPTIONS.create,
    {
      action: 'insert',
      entity: 'statement_expectations',
      values: { id, account_id: accountId, ...values },
    },
    [account],
    { id: requestId, entityId: id },
  );
  return { changeSetId, id };
}

const FIELDS = ['account_id', 'frequency', 'tracking_from', 'grace_days'] as const;

/** Stav nastavení, jak ho formulář zobrazil; server ho porovná a hlídá ve stejné D1 dávce jako zápis. */
export const expectationState = (e: Expectation) => JSON.stringify(FIELDS.map((f) => e[f]));

export function parseExpectationState(id: string, raw: string): Expectation | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length !== FIELDS.length) return null;
  const [account_id, frequency, tracking_from, grace_days] = v as unknown[];
  if (typeof account_id !== 'string' || typeof tracking_from !== 'string') return null;
  if (!(FREQUENCIES as readonly unknown[]).includes(frequency)) return null;
  if (!Number.isSafeInteger(grace_days)) return null;
  return {
    id,
    account_id,
    frequency: frequency as Frequency,
    tracking_from,
    grace_days: grace_days as number,
  };
}

const snapshot = (e: Expectation): ChangeSnapshot => ({
  entity: 'statement_expectations',
  id: e.id,
  values: Object.fromEntries(FIELDS.map((f) => [f, e[f]])),
});

/** Záznam ve stavu, který uživatel viděl; jinak česká chyba (zastaralý formulář) nebo null (neexistuje). */
export async function shownExpectation(
  scope: TenantScope,
  id: string,
  raw: string,
): Promise<Expectation | string | null> {
  const current = await loadExpectation(scope, id);
  if (!current) return null;
  const shown = parseExpectationState(id, raw);
  if (!shown) return INCOMPLETE;
  return expectationState(shown) === expectationState(current) ? shown : STALE;
}

export async function editExpectation(
  scope: TenantScope,
  userId: string,
  shown: Expectation,
  input: ExpectationInput,
): Promise<string | null> {
  scope.require('transactions', 'write');
  const next = expectationValues(input);
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) if (shown[k as keyof Expectation] !== v) values[k] = v;
  if (!Object.keys(values).length) return null;
  return apply(
    scope,
    userId,
    REVIEW_DESCRIPTIONS.edit,
    { action: 'update', entity: 'statement_expectations', id: shown.id, values },
    [snapshot(shown), await openAccount(scope, shown.account_id)],
  );
}

export async function deleteExpectation(
  scope: TenantScope,
  userId: string,
  shown: Expectation,
): Promise<string> {
  scope.require('transactions', 'write');
  return apply(
    scope,
    userId,
    REVIEW_DESCRIPTIONS.delete,
    { action: 'delete', entity: 'statement_expectations', id: shown.id },
    [snapshot(shown)],
  );
}
