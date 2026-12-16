import { sha256Hex } from '../crypto';
import { ToolError } from '../mcp/tools';
import type { TenantScope } from '../tenancy';

/** Tok koliduje s jiným tokem domácnosti na `UNIQUE (tenant_id, source_key)` (index `investment_flow_source`). */
export class FlowSourceConflictError extends ToolError {}

export const flowSourceKey = (sourceRef: unknown, sourceDate: unknown, currency: unknown) =>
  sha256Hex(JSON.stringify([sourceRef, sourceDate, currency]));

export const FLOW_SOURCE_HINT =
  'Klíč zdroje toku (sourceRef + sourceDate + měna) musí být v domácnosti jedinečný; rozlište sourceRef, např. přidejte ID bankovního pohybu nebo pořadí položky ve výpisu.';

export function isFlowSourceViolation(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed: (?:investment_flows\.tenant_id, investment_flows\.source_key|index 'investment_flow_source')/.test(
      error.message,
    )
  );
}

export type ProposedFlow = {
  index: number;
  flowId: string;
  key: string;
  sourceRef: unknown;
  sourceDate: unknown;
  occurredAt: unknown;
  amount: unknown;
  currency: unknown;
};

export const describeFlow = (f: ProposedFlow) =>
  `operace ${f.index + 1} (record_flow ${f.flowId}, ${String(f.occurredAt)}, amountMinor ${String(f.amount)} ${String(f.currency)}, sourceRef „${String(f.sourceRef)}“, sourceDate ${String(f.sourceDate)})`;

/**
 * Varování: stejný klíč zdroje nese tok v jiné čekající sadě, takže po schválení jedné z nich druhá
 * na jedinečnosti selže. Čte jen čekající sady domácnosti (index `change_sets_status`).
 */
export async function pendingFlowSourceWarnings(
  scope: TenantScope,
  flows: ProposedFlow[],
): Promise<string[]> {
  if (!flows.length) return [];
  const rows = (
    await scope
      .prepare(
        `SELECT c.id AS change_set_id, json_extract(j.value,'$.values.source_key') AS source_key, coalesce(json_extract(j.value,'$.id'),json_extract(j.value,'$.values.id')) AS flow_id
         FROM change_sets c, json_each(c.operations) j
         WHERE c.tenant_id=?1 AND c.status='proposed' AND json_extract(j.value,'$.entity')='investment_flows' AND json_extract(j.value,'$.values.source_key') IN (SELECT value FROM json_each(?2))
         ORDER BY c.id LIMIT 50`,
        JSON.stringify([...new Set(flows.map((f) => f.key))]),
      )
      .all<{ change_set_id: string; source_key: string; flow_id: string | null }>()
  ).results;
  const warnings: string[] = [];
  for (const f of flows)
    for (const r of rows)
      if (r.source_key === f.key && r.flow_id !== f.flowId)
        warnings.push(
          `Stejný zdroj jako ${describeFlow(f)} má tok ${String(r.flow_id)} v čekající sadě ${r.change_set_id}. Schválit půjde jen jedna z nich; ${FLOW_SOURCE_HINT}`,
        );
  return warnings.slice(0, 20);
}

/** Konkrétní hláška pro sadu, jejíž provedení selhalo na jedinečnosti klíče zdroje toku. */
export async function flowSourceConflict(
  scope: TenantScope,
  changeSetId: string,
  action: 'apply' | 'revert',
): Promise<FlowSourceConflictError> {
  const advice =
    action === 'apply'
      ? 'Nic se nezměnilo. Sadu odmítněte a vytvořte znovu s rozlišeným sourceRef (např. přidejte ID bankovního pohybu).'
      : 'Nic se nezměnilo. Vrácení by obnovilo tok, jehož zdroj už nese jiný tok; ten nejdřív odstraňte nebo opravte.';
  const set = await scope
    .prepare('SELECT operations FROM change_sets WHERE tenant_id=?1 AND id=?2', changeSetId)
    .first<{ operations: string }>();
  const ops = (action === 'apply' && set ? JSON.parse(set.operations) : []) as {
    entity: string;
    id?: string;
    values?: Record<string, unknown>;
  }[];
  const proposed = new Map<string, string>();
  for (const op of ops)
    if (op.entity === 'investment_flows' && typeof op.values?.source_key === 'string')
      proposed.set(op.values.source_key, String(op.id ?? op.values.id));
  const existing = proposed.size
    ? (
        await scope
          .prepare(
            `SELECT f.id, f.source_key, f.source_ref, f.source_date, f.occurred_at FROM json_each(?2) j CROSS JOIN investment_flows f ON f.tenant_id=?1 AND f.source_key=j.value ORDER BY f.id LIMIT 20`,
            JSON.stringify([...proposed.keys()]),
          )
          .all<{
            id: string;
            source_key: string;
            source_ref: string;
            source_date: string;
            occurred_at: string;
          }>()
      ).results.find((f) => proposed.get(f.source_key) !== f.id)
    : undefined;
  return new FlowSourceConflictError(
    existing
      ? `Sadu nelze provést: investiční tok se stejným zdrojem a dnem už existuje (tok ${existing.id}, sourceRef „${existing.source_ref}“, sourceDate ${existing.source_date}, datum ${existing.occurred_at}). ${advice}`
      : `Sadu nelze provést: investiční tok se stejným zdrojem (sourceRef, sourceDate a měna) už existuje. ${advice}`,
  );
}
