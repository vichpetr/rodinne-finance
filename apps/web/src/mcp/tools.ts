import {
  fromJsonSchema,
  type CallToolResult,
  type McpServer,
  type StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import { MODULES, TenantAccessError, type Access, type Module, type TenantScope } from '../tenancy';
import type { AttemptLog } from './attempts';
import { SCOPE_READ, SCOPE_WRITE } from './config';
import {
  householdScope,
  loadConnection,
  type Connection,
  type HouseholdAccess,
  type McpProps,
} from './connections';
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
  /** Rozhoduje o sadě změn (potvrzení, odmítnutí, vrácení): jen s úrovní „Návrhy i schvalování“. */
  approval?: boolean;
  /** Modul určuje politika konkrétní sady změn; nástroj ho ověřuje sám (`loadApprovedSet`, `decideApproved`). */
  policyModule?: boolean;
  formatOutput?(masked: unknown): unknown;
  /** Náhled pro klienty s MCP Apps (ui:// zdroj); ostatní klienti ho ignorují. */
  viewUri?: string;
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

export const HOUSEHOLD_PARAM = 'householdId';

const householdProperty = {
  type: 'string',
  minLength: 1,
  maxLength: 160,
  description:
    'ID domácnosti z list_households. Povinné, když má připojení přístup k víc domácnostem; nástroj vždy pracuje jen s jednou.',
};

type WithHousehold = { householdId?: string; args: unknown };

/**
 * Přidá k vstupu nástroje parametr householdId. Původní schéma ho nevidí: odebere se před
 * validací a předá se zvlášť.
 */
export function withHousehold(
  schema: StandardSchemaWithJSON,
): StandardSchemaWithJSON<WithHousehold> {
  const inner = schema['~standard'];
  const extend = (json: Record<string, unknown>) => ({
    ...json,
    type: 'object',
    properties: {
      ...(json.properties as Record<string, unknown> | undefined),
      [HOUSEHOLD_PARAM]: householdProperty,
    },
  });
  return {
    '~standard': {
      version: 1,
      vendor: inner.vendor,
      jsonSchema: {
        input: (options) => extend(inner.jsonSchema.input(options)),
        output: (options) => extend(inner.jsonSchema.output(options)),
      },
      async validate(value, options) {
        let householdId: string | undefined;
        let rest = value;
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          const { [HOUSEHOLD_PARAM]: id, ...others } = value as Record<string, unknown>;
          if (id !== undefined) {
            if (typeof id !== 'string' || !id.length || id.length > 160) {
              return {
                issues: [
                  {
                    message: 'householdId musí být ID z list_households.',
                    path: [HOUSEHOLD_PARAM],
                  },
                ],
              };
            }
            householdId = id;
          }
          rest = others;
        }
        const result = await inner.validate(rest, options);
        if (result.issues) return { issues: result.issues };
        return {
          value:
            householdId === undefined
              ? { args: result.value }
              : { householdId, args: result.value },
        };
      },
    },
  };
}

const listed = (connection: Connection) =>
  connection.households
    .map((h) => `${h.membership.tenantId} (${h.membership.tenantName})`)
    .join(', ');

/** Domácnost volání, nebo text chyby pro klienta. */
export function pickHousehold(
  connection: Connection,
  householdId: string | undefined,
): HouseholdAccess | string {
  const { households } = connection;
  if (!households.length) {
    return 'Připojení nemá přístup k žádné domácnosti. Povolte ji v aplikaci: Můj účet › Připojené aplikace.';
  }
  if (householdId === undefined) {
    if (households.length === 1) return households[0]!;
    return `Připojení má přístup k víc domácnostem, zadejte householdId. Dostupné: ${listed(connection)}.`;
  }
  return (
    households.find((h) => h.membership.tenantId === householdId) ??
    `Domácnost ${householdId} není pro toto připojení dostupná. Dostupné: ${listed(connection)}.`
  );
}

/**
 * Jediný způsob registrace doménových nástrojů: ověří scope, domácnost volání, její úroveň,
 * moduly a aktuální roli, uzavře záznam o volání a zamaskuje výstup. Zápisové nástroje mění
 * data přes `applyChanges` se `source: 'mcp'`.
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
      inputSchema: withHousehold(tool.inputSchema),
      annotations: {
        ...tool.annotations,
        readOnlyHint: tool.access === 'read' && tool.annotations?.readOnlyHint !== false,
      },
      ...(tool.viewUri ? { _meta: { ui: { resourceUri: tool.viewUri } } } : {}),
    },
    async ({ householdId, args }, ctx): Promise<CallToolResult> => {
      const callId = attempts.take(ctx.mcpReq.id, tool.name);
      if (!callId) return text('Nástroj selhal.', true);
      const { userId, connectionId, scopes } = principal;
      let started = false;
      let tenantId: string | null = null;
      try {
        const connection = await loadConnection(db, principal);
        const scope = tool.access === 'write' ? SCOPE_WRITE : SCOPE_READ;
        if (!connection || !scopes.includes(scope)) {
          await attempts.finish(callId, 'denied');
          return text(`K této akci nemáte oprávnění (${scope}).`, true);
        }
        const household = pickHousehold(connection, householdId);
        if (typeof household === 'string') {
          await attempts.finish(callId, 'denied');
          return text(maskText(household), true);
        }
        tenantId = household.membership.tenantId;
        const tenant = householdScope(db, household);
        const allowed = tool.policyModule
          ? MODULES.some((m) => tenant.can(m, tool.access))
          : tenant.can(tool.module, tool.access);
        if (!allowed) {
          await attempts.finish(callId, 'denied', tenantId);
          return text(
            `K této akci nemáte v domácnosti oprávnění (${tool.access === 'write' ? 'zápis' : 'čtení'}${tool.policyModule ? '' : `, modul ${tool.module}`}).`,
            true,
          );
        }
        if (tool.approval && household.level !== 'apply') {
          await attempts.finish(callId, 'denied', tenantId);
          return text(
            'Připojení u této domácnosti sady změn jen navrhuje. Potvrďte je v aplikaci na stránce Ke schválení.',
            true,
          );
        }
        started = true;
        const result = await tool.run(args, { tenant, userId, connectionId, files, passwordKey });
        const masked = maskAccounts(result);
        const output = JSON.stringify(tool.formatOutput ? tool.formatOutput(masked) : masked);
        await attempts.finish(callId, 'ok', tenantId);
        return text(output);
      } catch (error) {
        if (error instanceof TenantAccessError) {
          await attempts.finish(callId, 'denied', tenantId);
          return text('K této akci nemáte oprávnění.', true);
        }
        await attempts.finish(callId, 'error', tenantId);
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

/** Nástroj připojení (ne domácnosti): které domácnosti a jak smí. */
export const LIST_HOUSEHOLDS = { name: 'list_households', access: 'read' } as const;

export function registerHouseholdsTool(
  server: McpServer,
  db: D1Database,
  principal: McpPrincipal,
  attempts: AttemptLog,
): void {
  server.registerTool(
    LIST_HOUSEHOLDS.name,
    {
      description:
        'Domácnosti, ke kterým má toto připojení přístup: householdId, název, role uživatele, úroveň (read = čtení, propose = i návrhy sad změn ke schválení v aplikaci, apply = i potvrzení, odmítnutí a vrácení sad přes MCP) a čitelné moduly. householdId se předává ostatním nástrojům; každé volání pracuje jen s jednou domácností.',
      inputSchema: withHousehold(
        fromJsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
      ),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, ctx): Promise<CallToolResult> => {
      const callId = attempts.take(ctx.mcpReq.id, LIST_HOUSEHOLDS.name);
      if (!callId) return text('Nástroj selhal.', true);
      try {
        const connection = await loadConnection(db, principal);
        if (!connection) {
          await attempts.finish(callId, 'denied');
          return text('K této akci nemáte oprávnění.', true);
        }
        const households = connection.households.map((h) => ({
          householdId: h.membership.tenantId,
          name: h.membership.tenantName,
          role: h.membership.role,
          level: h.level,
          modules: h.modules,
        }));
        await attempts.finish(callId, 'ok');
        return text(JSON.stringify(maskAccounts({ households })));
      } catch (error) {
        await attempts.finish(callId, 'error');
        console.error(
          'mcp tool failed',
          LIST_HOUSEHOLDS.name,
          error instanceof Error ? error.name : 'unknown',
        );
        return text('Nástroj selhal.', true);
      }
    },
  );
}
