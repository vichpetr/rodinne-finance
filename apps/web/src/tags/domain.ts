import {
  applyChanges,
  ChangeError,
  changeSnapshotGuard,
  currentOwnerGuard,
  TAG_SAVE_DESCRIPTION,
} from '../changes';
import type { TenantScope } from '../tenancy';

export const MAX_TAG_NAME = 60;
export const MAX_TAGS_PER_TRANSACTION = 20;
export const MAX_FILTER_TAGS = 10;

export const TAG_DESCRIPTIONS = {
  create: 'Nový tag',
  rename: 'Přejmenování tagu',
  archive: 'Archivace tagu',
  restore: 'Obnovení tagu',
} as const;
/** Sady, které smí vrátit stránka Tagy: správa katalogu i autosave vazeb v Pohybech. */
export const UNDOABLE_TAG_SETS: readonly string[] = [
  ...Object.values(TAG_DESCRIPTIONS),
  TAG_SAVE_DESCRIPTION,
];

export class TagError extends Error {}

/**
 * Název tagu: NFC, oříznutý, každý běh bílých znaků jako jedna mezera. Řídicí znaky a délka mimo 1–60
 * znaků jsou chyba (nic se nezkracuje).
 */
export function normalizeTagName(raw: string): string {
  const name = raw.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!name) throw new TagError('Název tagu je povinný.');
  if (Array.from(name).length > MAX_TAG_NAME)
    throw new TagError(`Název tagu může mít nejvýš ${MAX_TAG_NAME} znaků.`);
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name))
    throw new TagError('Název tagu obsahuje nepovolené znaky.');
  return name;
}

/** Klíč jedinečnosti v rodině: normalizovaný název bez rozdílu velikosti písmen (i s diakritikou, „Č“ = „č“). */
export function tagKey(name: string): string {
  return normalizeTagName(name).toLowerCase();
}

export type Tag = { id: string; name: string; archived: boolean };
export type TagUsage = Tag & { count: number };

export async function listTags(scope: TenantScope): Promise<Tag[]> {
  scope.require('transactions', 'read');
  const rows = await scope
    .prepare('SELECT id, name, archived FROM tags WHERE tenant_id = ?1 ORDER BY name_key, id')
    .all<{ id: string; name: string; archived: number }>();
  return rows.results.map((r) => ({ id: r.id, name: r.name, archived: r.archived === 1 }));
}

export async function tagUsage(scope: TenantScope): Promise<TagUsage[]> {
  scope.require('transactions', 'read');
  const rows = await scope
    .prepare(
      `SELECT g.id, g.name, g.archived,
        (SELECT count(*) FROM transaction_tags tt WHERE tt.tenant_id = ?1 AND tt.tag_id = g.id) AS count
      FROM tags g WHERE g.tenant_id = ?1 ORDER BY g.name_key, g.id`,
    )
    .all<{ id: string; name: string; archived: number; count: number }>();
  return rows.results.map((r) => ({
    id: r.id,
    name: r.name,
    archived: r.archived === 1,
    count: r.count,
  }));
}

/** Tagy zadaných pohybů (jen bankovních) podle id pohybu, seřazené podle názvu. */
export async function tagsOf(scope: TenantScope, ids: string[]): Promise<Map<string, Tag[]>> {
  const out = new Map<string, Tag[]>();
  if (!ids.length) return out;
  const rows = await scope
    .prepare(
      `SELECT tt.transaction_id, g.id, g.name, g.archived FROM transaction_tags tt
      JOIN tags g ON g.tenant_id = tt.tenant_id AND g.id = tt.tag_id
      WHERE tt.tenant_id = ?1 AND tt.transaction_id IN (SELECT value FROM json_each(?2))
      ORDER BY g.name_key, g.id`,
      JSON.stringify(ids),
    )
    .all<{ transaction_id: string; id: string; name: string; archived: number }>();
  for (const r of rows.results) {
    const list = out.get(r.transaction_id) ?? [];
    list.push({ id: r.id, name: r.name, archived: r.archived === 1 });
    out.set(r.transaction_id, list);
  }
  return out;
}

const DUPLICATE = (name: string, archived: boolean) =>
  new TagError(
    archived
      ? `Tag „${name}“ už existuje mezi archivovanými. Obnovte ho místo založení nového.`
      : `Tag „${name}“ už existuje.`,
  );

async function sameKey(scope: TenantScope, key: string, except?: string) {
  return scope
    .prepare(
      'SELECT id, name, archived FROM tags WHERE tenant_id = ?1 AND name_key = ?2 AND id IS NOT ?3',
      key,
      except ?? null,
    )
    .first<{ id: string; name: string; archived: number }>();
}

function uniqueFailure(error: unknown): never {
  if (error instanceof Error && /UNIQUE/i.test(error.message))
    throw new TagError('Tag se stejným názvem mezitím vznikl. Obnovte stránku.');
  if (error instanceof ChangeError || (error instanceof Error && /NOT NULL/i.test(error.message)))
    throw new TagError('Tag se mezitím změnil. Obnovte stránku a zkuste to znovu.');
  throw error;
}

export async function createTag(scope: TenantScope, userId: string, raw: string) {
  scope.require('transactions', 'write');
  const name = normalizeTagName(raw);
  const key = tagKey(name);
  const existing = await sameKey(scope, key);
  if (existing) throw DUPLICATE(existing.name, existing.archived === 1);
  const id = crypto.randomUUID();
  const changeSetId = await applyChanges(
    scope,
    { source: 'ui', userId, description: TAG_DESCRIPTIONS.create },
    [{ action: 'insert', entity: 'tags', values: { id, name, name_key: key } }],
    [],
    [currentOwnerGuard(scope, userId)],
  ).catch(uniqueFailure);
  return { id, changeSetId };
}

type Current = { name: string; name_key: string; archived: number };
async function current(scope: TenantScope, id: string) {
  const row = await scope
    .prepare('SELECT name, name_key, archived FROM tags WHERE tenant_id = ?1 AND id = ?2', id)
    .first<Current>();
  if (!row) throw new TagError('Tag neexistuje.');
  return row;
}

/** Přejmenuje tag; `expected` je název, který vlastník měnil (CAS proti souběžné úpravě). */
export async function renameTag(
  scope: TenantScope,
  userId: string,
  id: string,
  raw: string,
  expected: string,
): Promise<string | null> {
  scope.require('transactions', 'write');
  const name = normalizeTagName(raw);
  const key = tagKey(name);
  const row = await current(scope, id);
  if (row.name !== expected)
    throw new TagError('Tag se mezitím změnil. Obnovte stránku a zkuste to znovu.');
  if (row.name === name) return null;
  const existing = await sameKey(scope, key, id);
  if (existing) throw DUPLICATE(existing.name, existing.archived === 1);
  return applyChanges(
    scope,
    { source: 'ui', userId, description: TAG_DESCRIPTIONS.rename },
    [{ action: 'update', entity: 'tags', id, values: { name, name_key: key } }],
    [],
    [
      currentOwnerGuard(scope, userId),
      changeSnapshotGuard(scope, { entity: 'tags', id, values: row }),
    ],
  ).catch(uniqueFailure);
}

/** Archivace jen skryje tag z nových přiřazení; historické vazby i filtr zůstávají. */
export async function setTagArchived(
  scope: TenantScope,
  userId: string,
  id: string,
  archived: boolean,
): Promise<string | null> {
  scope.require('transactions', 'write');
  const row = await current(scope, id);
  if ((row.archived === 1) === archived) return null;
  return applyChanges(
    scope,
    {
      source: 'ui',
      userId,
      description: archived ? TAG_DESCRIPTIONS.archive : TAG_DESCRIPTIONS.restore,
    },
    [{ action: 'update', entity: 'tags', id, values: { archived: archived ? 1 : 0 } }],
    [],
    [
      currentOwnerGuard(scope, userId),
      changeSnapshotGuard(scope, { entity: 'tags', id, values: row }),
    ],
  ).catch(uniqueFailure);
}
