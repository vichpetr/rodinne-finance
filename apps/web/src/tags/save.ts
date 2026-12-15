import { applyTagSave, type ChangeSnapshot, type Operation } from '../changes';
import { sha256Hex } from '../crypto';
import type { TenantScope } from '../tenancy';
import {
  identifier,
  object,
  REQUEST_ID,
  replayReceipt,
  requestTime,
  SaveError,
} from '../transaction-save';
import { MAX_TAGS_PER_TRANSACTION } from './domain';

/** Množina tagů pohybu jako seřazené pole ID; jediné pole snapshotu i patche autosave tagů. */
export type TagSnapshot = { tag_ids: string[] };
export type TagSaveInput = {
  requestId: string;
  userId: string;
  base: TagSnapshot;
  patch: TagSnapshot;
};

const sorted = (ids: string[]) => [...ids].sort();

function tagSet(value: unknown): string[] | null {
  if (!object(value) || Object.keys(value).length !== 1 || !Array.isArray(value.tag_ids))
    return null;
  const ids = value.tag_ids as unknown[];
  if (ids.length > MAX_TAGS_PER_TRANSACTION || !ids.every(identifier)) return null;
  const list = ids as string[];
  if (new Set(list).size !== list.length) return null;
  return sorted(list);
}

export function parseTagSave(value: unknown): TagSaveInput {
  if (
    !object(value) ||
    Object.keys(value).some((k) => !['requestId', 'userId', 'base', 'patch'].includes(k)) ||
    !identifier(value.userId) ||
    typeof value.requestId !== 'string' ||
    !REQUEST_ID.test(value.requestId)
  )
    throw new SaveError('Neplatný požadavek na uložení.', 400);
  const base = tagSet(value.base);
  if (!base) throw new SaveError('Chybí původní stav tagů pohybu. Obnovte stránku.', 400);
  const patch = tagSet(value.patch);
  if (!patch)
    throw new SaveError(
      `Neplatné tagy: každý nejvýš jednou a nejvýš ${MAX_TAGS_PER_TRANSACTION} na pohyb.`,
      400,
    );
  return {
    requestId: value.requestId,
    userId: value.userId as string,
    base: { tag_ids: base },
    patch: { tag_ids: patch },
  };
}

export async function readTagSnapshot(
  scope: TenantScope,
  transactionId: string,
): Promise<(TagSnapshot & { links: Map<string, string> }) | null> {
  const [tx, links] = await scope.batch([
    scope.prepare(
      'SELECT 1 AS ok FROM transactions WHERE tenant_id = ?1 AND id = ?2',
      transactionId,
    ),
    scope.prepare(
      'SELECT id, tag_id FROM transaction_tags WHERE tenant_id = ?1 AND transaction_id = ?2',
      transactionId,
    ),
  ]);
  if (!tx!.results.length) return null;
  const map = new Map(
    (links!.results as { id: string; tag_id: string }[]).map((r) => [r.tag_id, r.id]),
  );
  return { tag_ids: sorted([...map.keys()]), links: map };
}
const plain = async (scope: TenantScope, id: string): Promise<TagSnapshot | null> => {
  const s = await readTagSnapshot(scope, id);
  return s && { tag_ids: s.tag_ids };
};
const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);

/** Fails the batch unless the transaction's whole tag set still equals `ids`. */
function tagSetGuard(scope: TenantScope, transactionId: string, ids: string[]) {
  return scope.prepare(
    `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE
      (SELECT count(*) FROM transaction_tags WHERE tenant_id = ?1 AND transaction_id = ?3) <> json_array_length(?4)
      OR EXISTS (SELECT 1 FROM json_each(?4) j WHERE NOT EXISTS (
        SELECT 1 FROM transaction_tags WHERE tenant_id = ?1 AND transaction_id = ?3 AND tag_id = j.value))`,
    crypto.randomUUID(),
    transactionId,
    JSON.stringify(ids),
  );
}

/**
 * Autosave tagů jednoho bankovního pohybu (RFIN-53). Stejný kontrakt jako autosave kategorie:
 * očekávaný user ID, UUIDv7 klíč s receiptem, CAS původní množiny a aktivita nově přidaných tagů
 * v jedné D1 dávce s auditem. Kategorie, typ ani bankovní údaje se nemění.
 */
export async function saveTags(
  scope: TenantScope,
  userId: string,
  id: string,
  input: TagSaveInput,
) {
  scope.require('transactions', 'write');
  if (input.userId !== userId)
    throw new SaveError('Přihlášený uživatel se změnil. Obnovte stránku.', 403);
  const hash = await sha256Hex(
    JSON.stringify(['tags', id, input.userId, input.base.tag_ids, input.patch.tag_ids]),
  );
  const replay = () =>
    replayReceipt(scope, userId, input.requestId, id, hash, () => plain(scope, id));
  const prior = await replay();
  if (prior) return prior;
  const requestedAt = requestTime(input.requestId);
  const current = await readTagSnapshot(scope, id);
  if (!current) throw new SaveError('Pohyb nebyl nalezen.', 404);
  if (!same(current.tag_ids, input.base.tag_ids))
    throw new SaveError(
      'Tagy pohybu mezitím změnil někdo jiný. Obnovte stránku a porovnejte změny.',
      409,
      { tag_ids: current.tag_ids },
    );
  const added = input.patch.tag_ids.filter((t) => !current.links.has(t));
  const removed = current.tag_ids.filter((t) => !input.patch.tag_ids.includes(t));
  const expected: ChangeSnapshot[] = [{ entity: 'transactions', id, values: {} }];
  if (added.length) {
    const found = await scope
      .prepare(
        'SELECT id FROM tags WHERE tenant_id = ?1 AND archived = 0 AND id IN (SELECT value FROM json_each(?2))',
        JSON.stringify(added),
      )
      .all<{ id: string }>();
    if (found.results.length !== added.length)
      throw new SaveError('Vybraný tag již není dostupný. Obnovte stránku.', 400);
    for (const tag of added) expected.push({ entity: 'tags', id: tag, values: { archived: 0 } });
  }
  const ops: Operation[] = [
    ...removed.map((tag): Operation => ({
      action: 'delete',
      entity: 'transaction_tags',
      id: current.links.get(tag)!,
    })),
    ...added.map((tag): Operation => ({
      action: 'insert',
      entity: 'transaction_tags',
      values: { id: crypto.randomUUID(), transaction_id: id, tag_id: tag },
    })),
  ];
  const saved = { tag_ids: input.patch.tag_ids };
  try {
    await applyTagSave(scope, userId, ops, expected, [tagSetGuard(scope, id, current.tag_ids)], {
      requestId: input.requestId,
      transactionId: id,
      hash,
      requestedAt,
      result: { saved },
    });
  } catch {
    const receipt = await replay();
    if (receipt) return receipt;
    const fresh = await plain(scope, id);
    if (!fresh || !same(fresh.tag_ids, current.tag_ids))
      throw new SaveError(
        'Tagy pohybu mezitím změnil někdo jiný. Vaše volba není uložená.',
        409,
        fresh ?? undefined,
      );
    const stillActive = added.length
      ? await scope
          .prepare(
            'SELECT count(*) AS n FROM tags WHERE tenant_id = ?1 AND archived = 0 AND id IN (SELECT value FROM json_each(?2))',
            JSON.stringify(added),
          )
          .first<{ n: number }>()
      : null;
    if (stillActive && stillActive.n !== added.length)
      throw new SaveError('Vybraný tag mezitím někdo archivoval. Vaše volba není uložená.', 409);
    throw new SaveError('Změnu se nepodařilo potvrdit. Zkuste znovu stejný pokus.', 500);
  }
  return (await replay())!;
}
