import { applyTransactionSave, guardTransactionSaveOwner, type ChangeSnapshot } from './changes';
import type { TenantScope } from './tenancy';
import { PERSON_DERIVED, typeForCategory } from './transactions';
import { sha256Hex } from './crypto';
import { categoryFitsAmount, DIRECTION_MISMATCH } from './category-direction';
import { SPLIT_LOCKED } from './splits/domain';

/** Rozdělený pohyb (RFIN-62) mění kategorii jen v editoru rozdělení. */
const isSplit = async (scope: TenantScope, id: string) =>
  !!(await scope
    .prepare(
      'SELECT 1 AS x FROM transaction_splits WHERE tenant_id = ?1 AND transaction_id = ?2 LIMIT 1',
      id,
    )
    .first());

/** `person_id` zůstává jen jako historický sloupec v CAS snapshotu; osobu určuje vlastník účtu. */
export const SAVE_FIELDS = [
  'category_id',
  'person_id',
  'type',
  'classified_by',
  'rule_id',
  'recurrence',
] as const;
export type SaveSnapshot = Record<(typeof SAVE_FIELDS)[number], string | null>;
export type SaveInput = {
  requestId: string;
  userId: string;
  base: SaveSnapshot;
  patch: Partial<Pick<SaveSnapshot, 'category_id'>>;
};
const GUARDIANSHIP_SETTLED =
  'Pohyb je dorovnáním opatrovnictví, proto nemůže být vlastním převodem. Nejdřív dorovnání odpojte v Opatrovnictví. Vaše volba není uložená.';
export const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export class SaveError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429 | 500,
    readonly current?: Record<string, unknown>,
  ) {
    super(message);
  }
}
export const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
export const identifier = (v: unknown) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 160 &&
  !Array.from(v).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
export function parseSave(value: unknown): SaveInput {
  if (
    !object(value) ||
    Object.keys(value).some((k) => !['requestId', 'userId', 'base', 'patch'].includes(k)) ||
    !identifier(value.userId) ||
    typeof value.requestId !== 'string' ||
    !REQUEST_ID.test(value.requestId) ||
    !object(value.base) ||
    !object(value.patch)
  )
    throw new SaveError('Neplatný požadavek na uložení.', 400);
  if (
    Object.keys(value.base).length !== SAVE_FIELDS.length ||
    SAVE_FIELDS.some(
      (k) =>
        !Object.hasOwn(value.base as object, k) ||
        ((value.base as Record<string, unknown>)[k] !== null &&
          !identifier((value.base as Record<string, unknown>)[k])),
    )
  )
    throw new SaveError('Chybí původní stav pohybu. Obnovte stránku.', 400);
  if (Object.hasOwn(value.patch, 'person_id')) throw new SaveError(PERSON_DERIVED, 400);
  if (
    !Object.keys(value.patch).length ||
    Object.entries(value.patch).some(
      ([k, v]) => k !== 'category_id' || (v !== null && !identifier(v)),
    )
  )
    throw new SaveError('Neplatné upravované pole.', 400);
  return value as SaveInput;
}
export const readSaveSnapshot = (scope: TenantScope, id: string) =>
  scope
    .prepare(`SELECT ${SAVE_FIELDS.join(',')} FROM transactions WHERE tenant_id=?1 AND id=?2`, id)
    .first<SaveSnapshot>();
export const sameSnapshot = (a: SaveSnapshot, b: SaveSnapshot) =>
  SAVE_FIELDS.every((k) => a[k] === b[k]);

/** Ověří aktuální oprávnění a vrátí uložený výsledek shodného pokusu (null, pokud receipt není). */
export async function replayReceipt<T>(
  scope: TenantScope,
  userId: string,
  requestId: string,
  id: string,
  hash: string,
  readCurrent: () => Promise<T | null>,
): Promise<(Record<string, unknown> & { current: T; replayed: true }) | null> {
  try {
    await guardTransactionSaveOwner(scope, userId);
  } catch {
    const owner = await scope
      .prepare(
        `SELECT 1 AS ok FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.tenant_id=?1 AND m.user_id=?2 AND m.role='owner' AND u.disabled=0`,
        userId,
      )
      .first();
    if (!owner) throw new SaveError('Oprávnění k úpravám již neplatí.', 403);
    throw new SaveError('Oprávnění ani výsledek se nepodařilo ověřit. Zkuste znovu.', 500);
  }
  const receipt = await scope
    .prepare(
      'SELECT transaction_id,payload_hash,result FROM transaction_save_receipts WHERE tenant_id=?1 AND user_id=?2 AND request_id=?3',
      userId,
      requestId,
    )
    .first<{ transaction_id: string; payload_hash: string; result: string }>();
  if (!receipt) return null;
  if (receipt.transaction_id !== id || receipt.payload_hash !== hash)
    throw new SaveError('Klíč požadavku již patří jiné změně.', 409);
  const current = await readCurrent();
  if (!current) throw new SaveError('Pohyb již není dostupný.', 404);
  return { ...(JSON.parse(receipt.result) as Record<string, unknown>), current, replayed: true };
}

/** Čas v UUIDv7 klíči; přijme se jen nejvýš hodinu starý a nejvýš minutu v budoucnosti. */
export function requestTime(requestId: string): number {
  const requestedAt = parseInt(requestId.replaceAll('-', '').slice(0, 12), 16);
  if (requestedAt < Date.now() - 3600000 || requestedAt > Date.now() + 60000)
    throw new SaveError(
      'Platnost pokusu vypršela. Obnovte stránku a zkontrolujte aktuální stav.',
      409,
    );
  return requestedAt;
}

export async function saveTransaction(
  scope: TenantScope,
  userId: string,
  id: string,
  input: SaveInput,
) {
  scope.require('transactions', 'write');
  if (input.userId !== userId)
    throw new SaveError('Přihlášený uživatel se změnil. Obnovte stránku.', 403);
  const hash = await sha256Hex(
    JSON.stringify([
      id,
      input.userId,
      SAVE_FIELDS.map((k) => input.base[k]),
      ['category_id']
        .filter((k) => Object.hasOwn(input.patch, k))
        .map((k) => [k, input.patch[k as keyof typeof input.patch]]),
    ]),
  );
  const replay = () =>
    replayReceipt(scope, userId, input.requestId, id, hash, () => readSaveSnapshot(scope, id));
  const prior = await replay();
  if (prior) return prior;
  const requestedAt = requestTime(input.requestId);
  const current = await readSaveSnapshot(scope, id);
  if (!current) throw new SaveError('Pohyb nebyl nalezen.', 404);
  if (!sameSnapshot(current, input.base))
    throw new SaveError(
      'Pohyb mezitím změnil někdo jiný. Obnovte stránku a porovnejte změny.',
      409,
      current,
    );
  const values: Record<string, unknown> = {};
  const expected: ChangeSnapshot[] = [{ entity: 'transactions', id, values: current }];
  if (
    Object.hasOwn(input.patch, 'category_id') &&
    input.patch.category_id !== current.category_id
  ) {
    const categoryId = input.patch.category_id!;
    if (await isSplit(scope, id)) throw new SaveError(SPLIT_LOCKED, 409, current);
    const category = categoryId
      ? await scope
          .prepare(
            'SELECT kind,archived,direction FROM categories WHERE tenant_id=?1 AND id=?2',
            categoryId,
          )
          .first<{ kind: string; archived: number; direction: string }>()
      : null;
    if (categoryId && (!category || category.archived))
      throw new SaveError('Vybraná kategorie již není dostupná.', 400);
    if (category) {
      const tx = await scope
        .prepare('SELECT amount FROM transactions WHERE tenant_id=?1 AND id=?2', id)
        .first<{ amount: number }>();
      if (!tx || !categoryFitsAmount(category.direction, tx.amount))
        throw new SaveError(DIRECTION_MISMATCH, 400);
    }
    if (categoryId) expected.push({ entity: 'categories', id: categoryId, values: category! });
    Object.assign(values, {
      category_id: categoryId,
      classified_by: categoryId ? 'user' : null,
      rule_id: null,
      ...(category ? { type: typeForCategory(category.kind, current.type) } : {}),
    });
  }
  const saved = { ...current, ...values } as SaveSnapshot;
  try {
    await applyTransactionSave(
      scope,
      userId,
      Object.keys(values).length ? [{ entity: 'transactions', action: 'update', id, values }] : [],
      expected,
      { requestId: input.requestId, transactionId: id, hash, requestedAt, result: { saved } },
    );
  } catch (error) {
    if (error instanceof Error && /transaction has guardianship settlement/.test(error.message))
      throw new SaveError(GUARDIANSHIP_SETTLED, 409, current);
    if (Object.keys(values).length && (await isSplit(scope, id)))
      throw new SaveError(SPLIT_LOCKED, 409, current);
    const receipt = await replay();
    if (receipt) return receipt;
    const fresh = await readSaveSnapshot(scope, id);
    if (!fresh || !sameSnapshot(fresh, current))
      throw new SaveError(
        'Pohyb mezitím změnil někdo jiný. Vaše volba není uložená.',
        409,
        fresh ?? undefined,
      );
    const n = await scope
      .prepare(
        'SELECT count(*) AS n FROM transaction_save_receipts WHERE tenant_id=?1 AND user_id=?2 AND created_at>=?3',
        userId,
        Date.now() - 86400000,
      )
      .first<{ n: number }>();
    if (n && n.n >= 2000)
      throw new SaveError('Dosažen denní limit ukládání. Zkuste to později.', 429);
    throw new SaveError('Změnu se nepodařilo potvrdit. Zkuste znovu stejný pokus.', 500);
  }
  return (await replay())!;
}
