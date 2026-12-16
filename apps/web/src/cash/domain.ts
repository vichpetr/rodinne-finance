import {
  applyChanges,
  changeSnapshotGuard,
  currentOwnerGuard,
  type ChangeSnapshot,
  type Operation,
} from '../changes';
import { categoryFitsAmount } from '../category-direction';
import { formatDate } from '../layout';
import type { TenantScope } from '../tenancy';
import { currencyOf, signedAmount, type NewCash } from './parse';

/** Popisy sad změn hotovosti; vrácení přijme jen sadu s jedním z nich (propojení jsou jen starší sady RFIN-22). */
export const CASH_DESCRIPTIONS = {
  create: 'Hotovost: nový záznam',
  edit: 'Hotovost: oprava záznamu',
  link: 'Hotovost: propojení s výběrem z bankomatu',
  unlink: 'Hotovost: zrušení propojení s výběrem',
  delete: 'Hotovost: smazání záznamu',
} as const;

/** Útrata propojená s výběrem (jen starší záznamy RFIN-22) smí být nejdřív 3 dny před zaúčtováním výběru a nejpozději 60 dní po něm; stejné okno hlídá trigger v D1 (migrace 0028). */
export const LINK_DAYS_BEFORE = 3;
export const LINK_DAYS_AFTER = 60;

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export type CashPerson = { id: string; name: string; active: number; user_id: string | null };

export async function cashPersons(scope: TenantScope): Promise<CashPerson[]> {
  return (
    await scope
      .prepare(
        'SELECT id, name, active, user_id FROM persons WHERE tenant_id = ?1 ORDER BY name, id',
      )
      .all<CashPerson>()
  ).results;
}

export class CashError extends Error {}

type Category = { id: string; direction: string; archived: number };

async function category(scope: TenantScope, id: string, amount: number): Promise<Category> {
  const row = await scope
    .prepare('SELECT id, direction, archived FROM categories WHERE tenant_id = ?1 AND id = ?2', id)
    .first<Category>();
  if (!row || row.archived)
    throw new CashError('Zvolená kategorie v rodině není nebo je archivovaná.');
  if (!categoryFitsAmount(row.direction, amount))
    throw new CashError(
      amount < 0
        ? 'Kategorie není určená pro výdaje. Zvolte kategorii pro výdaj.'
        : 'Kategorie není určená pro příjmy. Zvolte kategorii pro příjem.',
    );
  return row;
}

const categorySnapshot = (c: Category): ChangeSnapshot => ({
  entity: 'categories',
  id: c.id,
  values: { archived: 0, direction: c.direction },
});
const activePerson = (id: string): ChangeSnapshot => ({
  entity: 'persons',
  id,
  values: { active: 1 },
});

export const STALE =
  'Záznam nebo související údaje (osoba, kategorie) se mezitím změnily, třeba v jiné kartě. Nic se neuložilo; obnovte stránku a změnu zopakujte.';

/** Chyby D1 přeložené do češtiny; jiné chyby nechá probublat. */
export function cashFailure(error: unknown): string | null {
  const text = String(error);
  if (/cash withdrawal capacity/i.test(text))
    return 'Částka nebo datum nesedí s výběrem z bankomatu, se kterým je starší záznam propojený. Nic se neuložilo.';
  if (/invalid cash entry/i.test(text)) return 'Záznam hotovosti není platný. Nic se neuložilo.';
  if (/constraint|NOT NULL/i.test(text)) return STALE;
  return null;
}

export type SaveInput = {
  entry: NewCash;
  categoryId: string | null;
  requestId: string;
  userId: string;
};

/** Nový záznam jako jedna auditovaná sada; potvrzení požadavku je ve stejné dávce, takže opakované odeslání neprojde. */
export async function saveCash(
  scope: TenantScope,
  input: SaveInput,
): Promise<{ changeSetId: string; entryId: string }> {
  scope.require('transactions', 'write');
  const { entry } = input;
  const amount = signedAmount(entry);
  const expected: ChangeSnapshot[] = [];
  if (entry.personId) expected.push(activePerson(entry.personId));
  if (!input.categoryId) throw new CashError('Zvolte kategorii.');
  const c = await category(scope, input.categoryId, amount);
  expected.push(categorySnapshot(c));
  const entryId = crypto.randomUUID();
  const ops: Operation[] = [
    {
      action: 'insert',
      entity: 'cash_entries',
      values: {
        id: entryId,
        occurred_at: entry.date,
        amount,
        currency: entry.currency,
        person_id: entry.personId,
        recipient_person_id: null,
        category_id: c.id,
        note: entry.purpose,
        withdrawal_transaction_id: null,
      },
    },
  ];
  const changeSetId = await applyChanges(
    scope,
    { source: 'ui', userId: input.userId, description: CASH_DESCRIPTIONS.create },
    ops,
    [],
    [
      currentOwnerGuard(scope, input.userId),
      scope.prepare(
        'INSERT INTO cash_entry_requests (tenant_id, request_id, cash_entry_id, user_id) VALUES (?1, ?2, ?3, ?4)',
        input.requestId,
        entryId,
        input.userId,
      ),
      ...expected.map((s) => changeSnapshotGuard(scope, s)),
    ],
  );
  return { changeSetId, entryId };
}

export async function requestSaved(scope: TenantScope, requestId: string): Promise<boolean> {
  return Boolean(
    await scope
      .prepare(
        'SELECT 1 AS x FROM cash_entry_requests WHERE tenant_id = ?1 AND request_id = ?2',
        requestId,
      )
      .first(),
  );
}

export type CashEntry = {
  id: string;
  occurred_at: string;
  amount: number;
  currency: string;
  person_id: string | null;
  recipient_person_id: string | null;
  category_id: string | null;
  note: string | null;
  withdrawal_transaction_id: string | null;
};

export async function loadEntry(scope: TenantScope, id: string): Promise<CashEntry | null> {
  return scope
    .prepare(
      `SELECT id, occurred_at, amount, currency, person_id, recipient_person_id, category_id, note, withdrawal_transaction_id
       FROM cash_entries WHERE tenant_id = ?1 AND id = ?2`,
      id,
    )
    .first<CashEntry>();
}

const STATE_TEXT = ['occurred_at', 'currency'] as const;
const STATE_NULLABLE = [
  'person_id',
  'recipient_person_id',
  'category_id',
  'note',
  'withdrawal_transaction_id',
] as const;

/** Stav záznamu, jak ho formulář zobrazil; server ho porovná ve stejné D1 dávce jako zápis. */
export function entryState(e: CashEntry): string {
  return JSON.stringify([
    e.occurred_at,
    e.amount,
    e.currency,
    e.person_id,
    e.recipient_person_id,
    e.category_id,
    e.note,
    e.withdrawal_transaction_id,
  ]);
}

/** Záznam z klientského snímku `stav`; null, když snímek chybí nebo nemá očekávaný tvar. */
export function parseEntryState(id: string, raw: string): CashEntry | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length !== 8) return null;
  const [occurred_at, amount, currency, ...rest] = v as unknown[];
  const entry = {
    id,
    occurred_at,
    amount,
    currency,
    ...Object.fromEntries(STATE_NULLABLE.map((k, i) => [k, rest[i]])),
  } as Record<string, unknown>;
  if (STATE_TEXT.some((k) => typeof entry[k] !== 'string')) return null;
  if (!Number.isSafeInteger(entry.amount)) return null;
  if (STATE_NULLABLE.some((k) => entry[k] !== null && typeof entry[k] !== 'string')) return null;
  return entry as CashEntry;
}

const entrySnapshot = (e: CashEntry): ChangeSnapshot => ({
  entity: 'cash_entries',
  id: e.id,
  values: {
    occurred_at: e.occurred_at,
    amount: e.amount,
    currency: e.currency,
    person_id: e.person_id,
    recipient_person_id: e.recipient_person_id,
    category_id: e.category_id,
    note: e.note,
    withdrawal_transaction_id: e.withdrawal_transaction_id,
  },
});

async function apply(
  scope: TenantScope,
  userId: string,
  description: string,
  ops: Operation[],
  expected: ChangeSnapshot[],
): Promise<string> {
  return applyChanges(
    scope,
    { source: 'ui', userId, description },
    ops,
    [],
    [currentOwnerGuard(scope, userId), ...expected.map((s) => changeSnapshotGuard(scope, s))],
  );
}

export type EditInput = {
  date: string;
  /** Kladná částka v setinách. */
  amount: number;
  note: string;
  categoryId: string | null;
  /** Null = výslovně bez osoby; undefined = pole formulář neposlal, osoba se nemění. */
  personId?: string | null | undefined;
};

/** Datum propojené útraty musí zůstat v okně výběru; stejné okno hlídá trigger v D1 (migrace 0028). */
async function checkLinkWindow(
  scope: TenantScope,
  withdrawalId: string,
  date: string,
): Promise<void> {
  const w = await scope
    .prepare('SELECT booked_at FROM transactions WHERE tenant_id = ?1 AND id = ?2', withdrawalId)
    .first<{ booked_at: string }>();
  if (!w) return;
  const booked = w.booked_at.slice(0, 10);
  if (date < addDays(booked, -LINK_DAYS_BEFORE) || date > addDays(booked, LINK_DAYS_AFTER))
    throw new CashError(
      `Útrata propojená s výběrem z bankomatu zaúčtovaným ${formatDate(booked)} může mít datum nejdřív ${LINK_DAYS_BEFORE} dny před ním a nejpozději ${LINK_DAYS_AFTER} dní po něm. Pro jiné datum záznam smažte a zapište znovu.`,
    );
}

/** Oprava data, částky, popisu, kategorie a osoby; směr (výdaj, příjem, předání) zůstává. */
export async function editCash(
  scope: TenantScope,
  userId: string,
  entry: CashEntry,
  input: EditInput,
): Promise<{ changeSetId: string; entry: CashEntry } | null> {
  scope.require('transactions', 'write');
  const amount = entry.amount < 0 ? -input.amount : input.amount;
  const values: Record<string, unknown> = {};
  const expected: ChangeSnapshot[] = [entrySnapshot(entry)];
  if (input.date !== entry.occurred_at) {
    values.occurred_at = input.date;
    if (entry.withdrawal_transaction_id)
      await checkLinkWindow(scope, entry.withdrawal_transaction_id, input.date);
  }
  if (amount !== entry.amount) values.amount = amount;
  if (input.note !== (entry.note ?? '')) values.note = input.note;
  if (entry.recipient_person_id === null) {
    if (!input.categoryId) throw new CashError('Zvolte kategorii.');
    // The unchanged historical category is kept even if archived or its direction changed (RFIN-52).
    if (input.categoryId !== entry.category_id) {
      const c = await category(scope, input.categoryId, amount);
      expected.push(categorySnapshot(c));
      values.category_id = c.id;
    }
    // Unchanged person keeps the historical (possibly inactive) one; only a new choice must be active.
    if (input.personId !== undefined && input.personId !== entry.person_id) {
      if (input.personId) expected.push(activePerson(input.personId));
      values.person_id = input.personId;
    }
  }
  if (!Object.keys(values).length) return null;
  const changeSetId = await apply(
    scope,
    userId,
    CASH_DESCRIPTIONS.edit,
    [{ action: 'update', entity: 'cash_entries', id: entry.id, values }],
    expected,
  );
  return { changeSetId, entry: { ...entry, ...values } as CashEntry };
}

export async function deleteCash(
  scope: TenantScope,
  userId: string,
  entry: CashEntry,
): Promise<string> {
  scope.require('transactions', 'write');
  return apply(
    scope,
    userId,
    CASH_DESCRIPTIONS.delete,
    [{ action: 'delete', entity: 'cash_entries', id: entry.id }],
    [entrySnapshot(entry)],
  );
}

/**
 * Kladná částka v setinách z pole formuláře: čárka i tečka jako desetinný oddělovač (nejvýš 2 místa),
 * mezery jako oddělovač tisíců. Tři číslice za oddělovačem jsou nejednoznačné.
 */
export function parseMoneyInput(raw: string, currency: string): number | string {
  let v = raw.replace(/[\u00a0\u202f\u2009]/g, ' ').trim();
  const marker = /^(kč|kc|czk|eur|usd|gbp|€|\$|£)\s*|\s*(kč|kc|czk|eur|usd|gbp|€|\$|£)$/i;
  for (let i = 0; i < 2; i++) {
    const found = marker.exec(v);
    if (!found) break;
    if (currencyOf((found[1] ?? found[2])!) !== currency)
      return `Měna u částky nesedí s měnou záznamu (${currency}). Napište jen číslo.`;
    v = v.slice(0, found.index) + v.slice(found.index + found[0].length);
  }
  const m = /^(\d{1,3}(?: \d{3})+|\d+)(?:[.,](\d{1,3}))?$/.exec(v);
  if (!m) return 'Částku napište číslem, např. 250 nebo 99,90.';
  if (m[2]?.length === 3)
    return `Částka „${raw.trim()}“ je nejednoznačná: tisíce pište bez tečky, desetinná místa nejvýš dvě.`;
  const digits = m[1]!.replace(/ /g, '');
  if (digits.length > 8 || Number(digits) > 10_000_000)
    return 'Částka je příliš vysoká (nejvýš 10 000 000).';
  const minor = Number(digits) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0);
  if (minor <= 0 || minor > 1_000_000_000)
    return 'Částka musí být větší než nula a nejvýš 10 000 000.';
  return minor;
}
