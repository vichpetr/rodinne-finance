export async function archiveLegacyCategory(
  db: D1Database,
  tenantId: string,
  id: string,
): Promise<void> {
  const definition = await db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='catalog_archive_references'",
    )
    .first<string>('sql');
  if (!definition) throw new Error('latest catalog guard required for legacy fixture');
  await db.prepare('DROP TRIGGER catalog_archive_references').run();
  try {
    await db
      .prepare('UPDATE categories SET archived=1 WHERE tenant_id=?1 AND id=?2')
      .bind(tenantId, id)
      .run();
  } finally {
    await db.prepare(definition).run();
  }
}
