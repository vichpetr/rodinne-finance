import type { Access } from '../tenancy';
import type { McpPrincipal } from './tools';

/** Požadavky (JSON-RPC zprávy) na uživatele za hodinu, přes všechna připojení, klienty a IP. */
export const HOURLY_REQUEST_LIMIT = 1000;
export const MAX_BATCH = 20;

type Message = {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

export type ParsedRequest = {
  units: number;
  tooLarge: boolean;
  /** Pokusy o volání nástroje; nečitelná zpráva se počítá jako pokus o neznámý nástroj. */
  calls: { id: unknown; name: unknown }[];
};

const isObject = (value: unknown): value is Message =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export async function parseRequest(request: Request): Promise<ParsedRequest> {
  const unreadable = { id: undefined, name: undefined };
  if (request.method !== 'POST') return { units: 1, tooLarge: false, calls: [] };
  let body: unknown;
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return { units: 1, tooLarge: false, calls: [unreadable] };
  }
  const messages = Array.isArray(body) ? body : [body];
  if (!messages.length || messages.length > MAX_BATCH) {
    return { units: 1, tooLarge: messages.length > MAX_BATCH, calls: [unreadable] };
  }
  const calls = messages.flatMap((message: unknown) => {
    if (!isObject(message)) return [unreadable];
    if (message.method === 'tools/call') {
      const params = isObject(message.params) ? (message.params as { name?: unknown }) : {};
      return [{ id: message.id, name: params.name }];
    }
    const known = typeof message.method === 'string' || 'result' in message || 'error' in message;
    return known ? [] : [unreadable];
  });
  return { units: messages.length, tooLarge: false, calls };
}

/** Atomicky přičte požadavky k běžící hodině; false = kvóta vyčerpaná. */
export async function chargeQuota(db: D1Database, userId: string, units: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO mcp_usage (user_id, hour, requests) VALUES (?1, ?2, ?3)
       ON CONFLICT (user_id) DO UPDATE SET
         requests = CASE WHEN hour = excluded.hour THEN requests + excluded.requests ELSE excluded.requests END,
         hour = excluded.hour
       RETURNING requests`,
    )
    .bind(userId, new Date().toISOString().slice(0, 13), units)
    .first<{ requests: number }>();
  return row !== null && row.requests <= HOURLY_REQUEST_LIMIT;
}

export type Outcome = 'ok' | 'denied' | 'error' | 'rejected';

export type AttemptLog = {
  /** Záznam pro právě spouštěný nástroj; bez něj se nástroj nesmí spustit. */
  take(id: unknown, tool: string): string | undefined;
  /** `tenantId` = domácnost, se kterou volání pracovalo (null, když se žádná neurčila). */
  finish(callId: string, outcome: Outcome, tenantId?: string | null): Promise<void>;
  /** Pokusy, které SDK odmítlo dřív, než došlo k nástroji. */
  rejectUntaken(): Promise<void>;
};

const key = (id: unknown, tool: string) => JSON.stringify([id ?? null, tool]);

/**
 * Zapíše metadata pokusů před jejich zpracováním, zatím bez domácnosti (určí ji až nástroj).
 * Jméno neregistrovaného nástroje se neukládá.
 */
export async function logAttempts(
  db: D1Database,
  principal: McpPrincipal,
  tools: readonly { name: string; access: Access }[],
  calls: ParsedRequest['calls'],
): Promise<AttemptLog> {
  const pending = new Map<string, string[]>();
  const statements = calls.map((call) => {
    const tool = tools.find((t) => t.name === call.name);
    const callId = crypto.randomUUID();
    const slot = key(call.id, tool?.name ?? 'unknown');
    pending.set(slot, [...(pending.get(slot) ?? []), callId]);
    return db
      .prepare(
        `INSERT INTO mcp_tool_calls (id, user_id, connection_id, client_id, tool, access, outcome)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'started')`,
      )
      .bind(
        callId,
        principal.userId,
        principal.connectionId,
        principal.clientId,
        tool?.name ?? 'unknown',
        tool?.access ?? null,
      );
  });
  if (statements.length) await db.batch(statements);

  const finish = async (callId: string, outcome: Outcome, tenantId: string | null = null) => {
    // Práce už proběhla: chyba zápisu nesmí změnit odpověď, záznam zůstane 'started'.
    try {
      await db
        .prepare(
          `UPDATE mcp_tool_calls SET outcome = ?2, tenant_id = ?3
           WHERE id = ?1 AND connection_id = ?4 AND outcome = 'started'`,
        )
        .bind(callId, outcome, tenantId, principal.connectionId)
        .run();
    } catch (error) {
      console.error('mcp audit update failed', error instanceof Error ? error.name : 'unknown');
    }
  };
  return {
    take: (id, tool) => pending.get(key(id, tool))?.shift(),
    finish,
    async rejectUntaken() {
      for (const callId of [...pending.values()].flat()) await finish(callId, 'rejected');
      pending.clear();
    },
  };
}
