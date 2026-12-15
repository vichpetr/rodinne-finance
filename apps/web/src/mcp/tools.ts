import type {
  CallToolResult,
  McpServer,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import { TenantAccessError, type Access, type Module, type TenantScope } from '../tenancy';
import type { AttemptLog } from './attempts';
import { SCOPE_READ, SCOPE_WRITE } from './config';
import { loadConnection, type McpProps } from './connections';
import { maskAccounts, maskText } from './mask';

export type McpPrincipal = McpProps & { clientId: string; scopes: string[] };

export type ToolContext = {
  tenant: TenantScope;
  userId: string;
  connectionId: string;
  files?: R2Bucket | undefined;
  /** Secret PDF_PASSWORD_KEY pro uložená hesla k zamčeným PDF výpisům. */
  passwordKey?: string | undefined;
};

/** Chyba, jejíž text smí vidět klient. Ostatní chyby se klientovi neprozrazují. */
export class ToolError extends Error {}

export type FamilyTool<Input extends StandardSchemaWithJSON> = {
  name: string;
  description: string;
  inputSchema: Input;
  module: Module;
  access: Access;
  formatOutput?(masked: unknown): unknown;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  run(args: StandardSchemaWithJSON.InferOutput<Input>, context: ToolContext): Promise<unknown>;
};

export type AnyFamilyTool = FamilyTool<StandardSchemaWithJSON>;

const text = (value: string, isError = false): CallToolResult => ({
  content: [{ type: 'text', text: value }],
  ...(isError ? { isError: true } : {}),
});

/**
 * Jediný způsob registrace doménových nástrojů: ověří scope, aktuální roli a modul, uzavře
 * záznam o volání a zamaskuje výstup. Zápisové nástroje mění data přes `applyChanges`
 * se `source: 'mcp'`.
 */
export function registerFamilyTool(
  server: McpServer,
  db: D1Database,
  principal: McpPrincipal,
  attempts: AttemptLog,
  tool: AnyFamilyTool,
  files?: R2Bucket,
  passwordKey?: string,
): void {
  // Po spuštění zápisu nejde z chyby poznat, zda se data změnila.
  const failed =
    tool.access === 'write'
      ? 'Nástroj selhal a výsledek zápisu není jistý. Před opakováním ověřte stav dat.'
      : 'Nástroj selhal.';
  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        ...tool.annotations,
        readOnlyHint: tool.access === 'read' && tool.annotations?.readOnlyHint !== false,
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const callId = attempts.take(ctx.mcpReq.id, tool.name);
      if (!callId) return text('Nástroj selhal.', true);
      const { userId, connectionId, scopes } = principal;
      let started = false;
      try {
        const tenant = await loadConnection(db, principal);
        const scope = tool.access === 'write' ? SCOPE_WRITE : SCOPE_READ;
        if (!tenant || !scopes.includes(scope) || !tenant.can(tool.module, tool.access)) {
          await attempts.finish(callId, 'denied');
          return text(`K této akci nemáte oprávnění (${scope}).`, true);
        }
        started = true;
        const result = await tool.run(args, { tenant, userId, connectionId, files, passwordKey });
        const masked = maskAccounts(result);
        const output = JSON.stringify(tool.formatOutput ? tool.formatOutput(masked) : masked);
        await attempts.finish(callId, 'ok');
        return text(output);
      } catch (error) {
        if (error instanceof TenantAccessError) {
          await attempts.finish(callId, 'denied');
          return text('K této akci nemáte oprávnění.', true);
        }
        await attempts.finish(callId, 'error');
        if (error instanceof ToolError) return text(maskText(error.message), true);
        console.error(
          'mcp tool failed',
          tool.name,
          error instanceof Error ? error.name : 'unknown',
        );
        return text(started ? failed : 'Nástroj selhal.', true);
      }
    },
  );
}
