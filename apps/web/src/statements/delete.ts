import type { TenantScope } from '../tenancy';

/** Výpis, ze kterého se nic nezapsalo: není nahraný, nemá sadu změn ani navázané pohyby či snímky hodnoty. */
const UNPROCESSED_SQL = `s.tenant_id = ?1 AND s.id = ?2 AND s.status <> 'imported' AND s.change_set_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.tenant_id = s.tenant_id AND t.statement_id = s.id)
  AND NOT EXISTS (SELECT 1 FROM valuations v WHERE v.tenant_id = s.tenant_id AND v.statement_id = s.id)`;

export type DeleteStatementResult = 'deleted' | 'not_found' | 'processed';

interface StatementRow {
  id: string;
  r2_key: string;
  sha256: string;
  source: string;
  status: string;
  error: string | null;
  filename: string | null;
  bank: string | null;
  account_id: string | null;
  period_from: string | null;
  period_to: string | null;
  received_at: string;
}

/**
 * Smaže nezpracovaný výpis (chyba, ke kontrole…) i jeho uložený originál. Výpis, ze kterého už vznikly pohyby nebo
 * snímky, se nesmaže: guard ve stejné dávce zastaví smazání i záznam do auditu, kdyby se mezitím nahrál.
 * U e-mailu, který výpis přinesl, se výsledek přílohy označí jako smazaný, aby nezůstal ke kontrole.
 */
export async function deleteUnprocessedStatement(
  scope: TenantScope,
  files: R2Bucket,
  userId: string,
  id: string,
): Promise<DeleteStatementResult> {
  scope.require('transactions', 'write');
  const row = await scope
    .prepare(
      `SELECT s.id, s.r2_key, s.sha256, s.source, s.status, s.error, s.filename, s.bank, s.account_id,
         s.period_from, s.period_to, s.received_at
       FROM statements s WHERE s.tenant_id = ?1 AND s.id = ?2`,
      id,
    )
    .first<StatementRow>();
  if (!row) return 'not_found';
  const deletable = await scope
    .prepare(`SELECT 1 FROM statements s WHERE ${UNPROCESSED_SQL}`, id)
    .first();
  if (!deletable) return 'processed';

  const changeSetId = crypto.randomUUID();
  const { r2_key: r2Key, sha256, ...before } = row;
  try {
    await scope.batch([
      scope.prepare(
        `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?3, NULL
         WHERE NOT EXISTS (SELECT 1 FROM statements s WHERE ${UNPROCESSED_SQL})`,
        id,
        crypto.randomUUID(),
      ),
      scope.prepare(
        `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at)
         VALUES (?2, ?1, ?3, 'ui', ?4, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
        changeSetId,
        userId,
        `Smazání nezpracovaného výpisu${row.filename ? ` ${row.filename}` : ''}`,
      ),
      scope.prepare(
        `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, before)
         VALUES (?1, ?2, ?3, 'ui', 'statements', ?4, 'delete', ?5)`,
        changeSetId,
        userId,
        id,
        JSON.stringify({ ...before, sha256 }),
      ),
      scope.prepare('DELETE FROM statements WHERE tenant_id = ?1 AND id = ?2', id),
      scope.prepare(
        `UPDATE inbound_emails SET result = (
           SELECT json_group_array(CASE WHEN json_extract(r.value, '$.sha256') = ?2
             THEN json_set(r.value, '$.status', 'deleted', '$.message', NULL) ELSE json(r.value) END)
           FROM json_each(inbound_emails.result) r)
         WHERE tenant_id = ?1 AND result IS NOT NULL
           AND EXISTS (SELECT 1 FROM json_each(inbound_emails.result) r WHERE json_extract(r.value, '$.sha256') = ?2)`,
        sha256,
      ),
    ]);
  } catch (err) {
    // Guard: výpis se mezi kontrolou a smazáním nahrál nebo zmizel.
    const still = await scope
      .prepare('SELECT status FROM statements WHERE tenant_id = ?1 AND id = ?2', id)
      .first<{ status: string }>();
    if (!still) return 'not_found';
    if (!(await scope.prepare(`SELECT 1 FROM statements s WHERE ${UNPROCESSED_SQL}`, id).first())) {
      return 'processed';
    }
    throw err;
  }
  // Stejný soubor mohl být mezitím nahrán znovu pod stejným klíčem; pak originál zůstane.
  const reused = await scope
    .prepare('SELECT 1 FROM statements WHERE tenant_id = ?1 AND r2_key = ?2', r2Key)
    .first();
  if (!reused) await files.delete(r2Key);
  return 'deleted';
}
