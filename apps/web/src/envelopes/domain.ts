import { validDate } from '../cash/parse';
import {
  applyChanges,
  changeSnapshotGuard,
  currentOwnerGuard,
  type ChangeSnapshot,
  type Operation,
} from '../changes';
import { formatDate } from '../layout';
import { pragueDate } from '../recurrence/run';
import type { TenantScope } from '../tenancy';
import { COVERING_KINDS, ENVELOPE_KINDS, RESERVE_MONTHS, type EnvelopeKind } from './compute';
import {
  accountAllocationState,
  ENVELOPE_COLUMNS,
  loadEnvelope,
  loadOverview,
  type Envelope,
} from './read';

/** Popisy sad změn obálek; vrácení na stránce Obálky přijme jen sadu s jedním z nich. */
export const ENVELOPE_DESCRIPTIONS = {
  create: 'Obálky: nová obálka',
  edit: 'Obálky: úprava obálky',
  confirm: 'Obálky: potvrzení vypočtené rezervy',
  allocate: 'Obálky: přidělení zůstatku účtu',
} as const;

export const MAX_NAME = 200;
export const MAX_NOTE = 1000;
const MAX_MINOR = 1_000_000_000_000;

export class EnvelopeError extends Error {}

export const STALE =
  'Obálka, přidělení nebo účet se mezitím změnily, třeba v jiné kartě. Nic se neuložilo; obnovte stránku a změnu zopakujte.';

/** Chyby D1 přeložené do češtiny; jiné chyby nechá probublat. */
export function envelopeFailure(error: unknown): string | null {
  const text = String(error);
  if (/envelope archived with allocations/.test(text))
    return 'Obálka má přidělené zůstatky. Před archivací přidělení uvolněte (nastavte na 0).';
  if (/envelope currency has allocations|allocation currency mismatch/.test(text))
    return 'Měna obálky a účtu se musí shodovat; měnu obálky s přidělením nejde změnit.';
  if (/envelope is archived/.test(text)) return 'Archivované obálce nejde přidělit zůstatek.';
  return /constraint|NOT NULL/i.test(text) ? STALE : null;
}

/**
 * Částka z formuláře v setinách měny („12 345,67“), přesně bez floating-point. Prázdné = null.
 * Nula je platná (cíl 0, uvolnění přidělení).
 */
export function parseAmount(raw: string): number | null | string {
  const v = raw.replace(/[\s\u00a0\u202f]/g, '');
  if (!v) return null;
  const m = /^(\d{1,10})(?:[.,](\d{1,2}))?$/.exec(v);
  if (!m)
    return 'Částku napište číslem s nejvýš dvěma desetinnými místy, např. 150000 nebo 1 250,50.';
  const minor = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  if (minor > MAX_MINOR) return 'Částka je příliš vysoká.';
  return minor;
}

export type EnvelopeInput = {
  kind: string;
  name: string;
  currency: string;
  target: string;
  targetDate: string;
  reserveMonths: string;
  note: string;
};

type EnvelopeValues = Omit<Envelope, 'id' | 'archived'>;

export const MAX_TARGET_YEARS = 100;
const MIN_TARGET_DATE = '1900-01-01';
const maxTargetDate = (today: string) =>
  `${String(Number(today.slice(0, 4)) + MAX_TARGET_YEARS).padStart(4, '0')}${today.slice(4, 10)}`;

function envelopeValues(
  input: EnvelopeInput,
  previous: Envelope | null,
  today: string,
): EnvelopeValues {
  if (!(ENVELOPE_KINDS as readonly string[]).includes(input.kind))
    throw new EnvelopeError('Zvolte druh obálky.');
  const kind = input.kind as EnvelopeKind;
  const name = input.name.replace(/\s+/g, ' ').trim();
  if (!name || name.length > MAX_NAME)
    throw new EnvelopeError(`Název je povinný (nejvýš ${MAX_NAME} znaků).`);
  const note = input.note.trim();
  if (note.length > MAX_NOTE) throw new EnvelopeError(`Poznámka má nejvýš ${MAX_NOTE} znaků.`);
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new EnvelopeError('Měna je třípísmenný kód, např. CZK.');
  const target = parseAmount(input.target);
  if (typeof target === 'string') throw new EnvelopeError(target);
  const targetDate = input.targetDate.trim() || null;
  if (targetDate !== null && !validDate(targetDate))
    throw new EnvelopeError('Cílové datum musí být platné datum, nebo prázdné.');
  if (targetDate !== null && (targetDate < MIN_TARGET_DATE || targetDate > maxTargetDate(today)))
    throw new EnvelopeError(
      `Cílové datum musí být mezi ${formatDate(MIN_TARGET_DATE)} a ${formatDate(maxTargetDate(today))} (nejvýš ${MAX_TARGET_YEARS} let dopředu).`,
    );
  let reserveMonths: number | null = null;
  if (kind === 'reserve') {
    reserveMonths = Number(input.reserveMonths);
    if (!(RESERVE_MONTHS as readonly number[]).includes(reserveMonths))
      throw new EnvelopeError('Rezerva je násobek 3, 4 nebo 5 měsíců výdajů.');
  } else {
    if (target === null) throw new EnvelopeError('Velká akce potřebuje cílovou částku.');
    if (targetDate === null) throw new EnvelopeError('Velká akce potřebuje cílové datum.');
  }
  // Ručně nezměněná, dříve potvrzená vypočtená částka si původ ponechá; jinak je cíl ruční.
  const keepComputed =
    previous?.target_basis === 'computed' &&
    previous.target_amount === target &&
    kind === 'reserve' &&
    previous.reserve_months === reserveMonths &&
    previous.currency === currency;
  return {
    kind,
    name,
    currency,
    target_amount: target,
    target_date: targetDate,
    reserve_months: reserveMonths,
    target_basis: target === null ? null : keepComputed ? 'computed' : 'manual',
    target_basis_note: keepComputed ? previous.target_basis_note : null,
    note: note || null,
  };
}

async function apply(
  scope: TenantScope,
  userId: string,
  description: string,
  ops: Operation[],
  expected: ChangeSnapshot[],
  extra: D1PreparedStatement[] = [],
): Promise<string> {
  return applyChanges(
    scope,
    { source: 'ui', userId, description },
    ops,
    [],
    [
      currentOwnerGuard(scope, userId),
      ...extra,
      ...expected.map((s) => changeSnapshotGuard(scope, s)),
    ],
  );
}

export async function requestSaved(scope: TenantScope, requestId: string): Promise<boolean> {
  return Boolean(
    await scope
      .prepare(
        'SELECT 1 AS x FROM envelope_form_requests WHERE tenant_id = ?1 AND request_id = ?2',
        requestId,
      )
      .first(),
  );
}

export async function createEnvelope(
  scope: TenantScope,
  userId: string,
  input: EnvelopeInput,
  requestId: string,
): Promise<{ changeSetId: string; id: string }> {
  scope.require('transactions', 'write');
  const values = envelopeValues(input, null, pragueDate());
  const id = crypto.randomUUID();
  const changeSetId = await apply(
    scope,
    userId,
    ENVELOPE_DESCRIPTIONS.create,
    [{ action: 'insert', entity: 'envelopes', values: { id, ...values, archived: 0 } }],
    [],
    [
      scope.prepare(
        'INSERT INTO envelope_form_requests (tenant_id, request_id, entity_id, user_id) VALUES (?1, ?2, ?3, ?4)',
        requestId,
        id,
        userId,
      ),
    ],
  );
  return { changeSetId, id };
}

const FIELDS = ENVELOPE_COLUMNS.split(', ').filter((c) => c !== 'id') as (keyof Omit<
  Envelope,
  'id'
>)[];

/** Stav obálky, jak ho formulář zobrazil; server ho porovná a hlídá ve stejné D1 dávce jako zápis. */
export const envelopeState = (e: Envelope) => JSON.stringify(FIELDS.map((f) => e[f]));

export function parseEnvelopeState(id: string, raw: string): Envelope | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length !== FIELDS.length) return null;
  const e = Object.fromEntries([
    ['id', id],
    ...FIELDS.map((f, i) => [f, (v as unknown[])[i]]),
  ]) as Record<string, unknown>;
  for (const f of ['kind', 'name', 'currency']) if (typeof e[f] !== 'string') return null;
  for (const f of ['target_date', 'target_basis', 'target_basis_note', 'note'])
    if (e[f] !== null && typeof e[f] !== 'string') return null;
  for (const f of ['target_amount', 'reserve_months'])
    if (e[f] !== null && !Number.isSafeInteger(e[f])) return null;
  if (e.archived !== 0 && e.archived !== 1) return null;
  return e as Envelope;
}

const snapshot = (e: Envelope): ChangeSnapshot => ({
  entity: 'envelopes',
  id: e.id,
  values: Object.fromEntries(FIELDS.map((f) => [f, e[f]])),
});

/** Obálka ve stavu, který uživatel viděl; jinak česká chyba (zastaralý formulář) nebo null (neexistuje). */
export async function shownEnvelope(
  scope: TenantScope,
  id: string,
  raw: string,
): Promise<Envelope | string | null> {
  const current = await loadEnvelope(scope, id);
  if (!current) return null;
  const shown = parseEnvelopeState(id, raw);
  if (!shown) return 'Formulář je zastaralý nebo neúplný. Obnovte stránku a změnu zopakujte.';
  return envelopeState(shown) === envelopeState(current) ? shown : STALE;
}

export async function editEnvelope(
  scope: TenantScope,
  userId: string,
  shown: Envelope,
  input: EnvelopeInput & { archived: boolean },
): Promise<string | null> {
  scope.require('transactions', 'write');
  const next = { ...envelopeValues(input, shown, pragueDate()), archived: input.archived ? 1 : 0 };
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) if (shown[k as keyof Envelope] !== v) values[k] = v;
  if (!Object.keys(values).length) return null;
  return apply(
    scope,
    userId,
    ENVELOPE_DESCRIPTIONS.edit,
    [{ action: 'update', entity: 'envelopes', id: shown.id, values }],
    [snapshot(shown)],
  );
}

/**
 * Vlastník potvrdí aktuální výpočet rezervy jako cílovou částku. Formulář nese hodnotu, kterou ukázal; server
 * ji spočítá znovu a uloží jen shodnou z úplných dat. Pozdější výpočty cíl nemění.
 */
export async function confirmComputed(
  scope: TenantScope,
  userId: string,
  shown: Envelope,
  shownValue: string,
  today: string,
): Promise<string> {
  scope.require('transactions', 'write');
  if (shown.kind !== 'reserve' || shown.archived)
    throw new EnvelopeError('Vypočtenou částku lze potvrdit jen u aktivní rezervy.');
  const overview = await loadOverview(scope, today);
  const view = overview.envelopes.find((v) => v.envelope.id === shown.id);
  if (!view || view.computed === null)
    throw new EnvelopeError(
      'Výpočet z výdajů teď nejde použít: data za období nejsou úplná nebo rezerva není v Kč. Cílovou částku zadejte ručně.',
    );
  if (String(view.computed) !== shownValue) throw new EnvelopeError(STALE);
  const b = overview.basis;
  const note = `Průměr skutečných výdajů ${formatDate(b.from)} až ${formatDate(b.to)} (${b.months} měsíců) × ${shown.reserve_months}, potvrzeno ${formatDate(today)}`;
  return apply(
    scope,
    userId,
    ENVELOPE_DESCRIPTIONS.confirm,
    [
      {
        action: 'update',
        entity: 'envelopes',
        id: shown.id,
        values: {
          target_amount: Number(view.computed),
          target_basis: 'computed',
          target_basis_note: note,
        },
      },
    ],
    [snapshot(shown)],
  );
}

export type AllocationInput = {
  accountId: string;
  amount: string;
  /** Součet přidělení na účtu a částka této obálky, jak je formulář ukázal. */
  shown: string;
  overcommit: boolean;
};

export function allocationShown(total: number, own: number | null): string {
  return JSON.stringify([total, own]);
}

/**
 * Nastaví přidělení zůstatku účtu obálce (0 = uvolní). Hlídá ve stejné D1 dávce aktuálního vlastníka, obálku,
 * měnu účtu, řádek přidělení i součet přidělení na účtu, takže souběžná změna jiné obálky na stejném účtu se
 * neprojde s posouzením krytí podle starého stavu. Přidělení nad doložený zůstatek (nebo bez něj) vyžaduje
 * výslovné potvrzení; bankovní pohyb ani převod nevzniká.
 */
export async function setAllocation(
  scope: TenantScope,
  userId: string,
  shown: Envelope,
  input: AllocationInput,
  today: string,
): Promise<string | null> {
  scope.require('transactions', 'write');
  if (shown.archived) throw new EnvelopeError('Archivované obálce nejde přidělit zůstatek.');
  const amount = parseAmount(input.amount);
  if (typeof amount === 'string') throw new EnvelopeError(amount);
  if (amount === null) throw new EnvelopeError('Zadejte částku (0 přidělení uvolní).');
  const overview = await loadOverview(scope, today);
  const account = overview.accounts.find((a) => a.id === input.accountId);
  if (!account) throw new EnvelopeError('Účet v rodině není.');
  const state = await accountAllocationState(scope, shown.id, account.id);
  if (input.shown !== allocationShown(state.total, state.own)) throw new EnvelopeError(STALE);
  if ((state.own ?? 0) === amount) return null;
  // Snížení a uvolnění musí projít i u účtu, který mezitím přestal obálky krýt; podmínky platí jen pro navýšení.
  const increase = amount > (state.own ?? 0);
  if (
    increase &&
    (!(COVERING_KINDS as readonly string[]).includes(account.kind) || account.closed_at)
  )
    throw new EnvelopeError(
      'Obálku může krýt jen otevřený spořicí, běžný nebo jiný bankovní účet (ne úvěr, karta, investice ani hotovost).',
    );
  if (increase && account.currency !== shown.currency)
    throw new EnvelopeError(
      `Účet je v ${account.currency}, obálka v ${shown.currency}. Měny se nepřepočítávají; zvolte účet ve stejné měně.`,
    );
  const newTotal = BigInt(state.total) - BigInt(state.own ?? 0) + BigInt(amount);
  const balance = account.coverage.evidence.balance;
  const exceeds = balance === null || newTotal > BigInt(balance);
  if (increase && exceeds && !input.overcommit)
    throw new EnvelopeError(
      balance === null
        ? 'Účet nemá doložený zůstatek z výpisu, krytí nejde ověřit. Pokud přesto chcete přidělit, potvrďte to zaškrtnutím.'
        : 'Součet přidělení by přesáhl doložený zůstatek účtu. Pokud přesto chcete přidělit, potvrďte to zaškrtnutím.',
    );
  let op: Operation;
  if (state.ownId === null)
    op = {
      action: 'insert',
      entity: 'envelope_allocations',
      values: { id: crypto.randomUUID(), envelope_id: shown.id, account_id: account.id, amount },
    };
  else if (amount === 0) op = { action: 'delete', entity: 'envelope_allocations', id: state.ownId };
  else
    op = { action: 'update', entity: 'envelope_allocations', id: state.ownId, values: { amount } };
  return apply(
    scope,
    userId,
    ENVELOPE_DESCRIPTIONS.allocate,
    [op],
    [
      snapshot(shown),
      ...(increase
        ? [
            {
              entity: 'accounts',
              id: account.id,
              values: { currency: account.currency, closed_at: null, kind: account.kind },
            },
          ]
        : []),
      ...(state.ownId
        ? [
            {
              entity: 'envelope_allocations',
              id: state.ownId,
              values: { envelope_id: shown.id, account_id: account.id, amount: state.own },
            },
          ]
        : []),
    ],
    [allocationSumGuard(scope, account.id, state.total, shown.id, state.ownId !== null)],
  );
}

/**
 * Součet přidělení na účtu a existence řádku této obálky musí být ty, podle kterých se krytí posoudilo
 * (CAS přes všechny obálky na účtu); jinak NOT NULL constraint zruší celou dávku.
 */
export function allocationSumGuard(
  scope: TenantScope,
  accountId: string,
  total: number,
  envelopeId: string,
  ownExists: boolean,
): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE
      (SELECT coalesce(sum(amount), 0) FROM envelope_allocations WHERE tenant_id = ?1 AND account_id = ?3) IS NOT ?4
      OR (SELECT count(*) FROM envelope_allocations WHERE tenant_id = ?1 AND account_id = ?3 AND envelope_id = ?5) != ?6`,
    crypto.randomUUID(),
    accountId,
    total,
    envelopeId,
    ownExists ? 1 : 0,
  );
}
