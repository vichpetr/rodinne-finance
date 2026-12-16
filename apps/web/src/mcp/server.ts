import { CATALOG_TOOLS } from '../catalog/tools';
import { DOCUMENT_TOOLS } from '../documents/tools';
import { ENVELOPE_TOOLS } from '../envelopes/tools';
import { INVESTMENT_TOOLS } from '../investments/tools';
import { NETWORTH_TOOLS } from '../networth/tools';
import { CONTRACT_TOOLS } from '../contracts/tools';
import { GUARDIANSHIP_TOOLS } from '../guardianship/tools';
import { SUBSCRIPTION_TOOLS } from '../subscriptions/tools';
import { STATEMENT_TOOLS } from '../statements/tools';
import { WRITE_TOOLS } from './write-tools';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import {
  listAccounts,
  listCategories,
  listPersons,
  listRules,
  listRuleSuggestions,
} from './read-catalog';
import { listValuations, listValuationHoldings } from './read-investments';
import { listRecurringSeries } from './read-recurrence';
import {
  listTags,
  listSplitTemplates,
  listTransactions,
  listUnclassified,
  summarizeTransactions,
} from './read-transactions';
import type { AttemptLog } from './attempts';
import {
  registerFamilyTool,
  registerHouseholdsTool,
  type AnyFamilyTool,
  type McpPrincipal,
} from './tools';

export const MAX_MCP_BODY = 1024 * 1024;

const silent = { debug() {}, info() {}, warn() {}, error() {} };

/** Doménové nástroje serveru. */
export const FAMILY_TOOLS: readonly AnyFamilyTool[] = [
  ...WRITE_TOOLS,
  ...STATEMENT_TOOLS,
  ...CATALOG_TOOLS,
  ...DOCUMENT_TOOLS,
  ...INVESTMENT_TOOLS,
  ...SUBSCRIPTION_TOOLS,
  ...ENVELOPE_TOOLS,
  ...NETWORTH_TOOLS,
  ...CONTRACT_TOOLS,
  ...GUARDIANSHIP_TOOLS,
  listTransactions,
  listUnclassified,
  summarizeTransactions,
  listRecurringSeries,
  listAccounts,
  listPersons,
  listCategories,
  listTags,
  listSplitTemplates,
  listRules,
  listRuleSuggestions,
  listValuations,
  listValuationHoldings,
];

/** Nový server pro každý požadavek; mezi klienty se nic nesdílí. */
export async function serveMcp(
  request: Request,
  db: D1Database,
  principal: McpPrincipal,
  attempts: AttemptLog,
  tools: readonly AnyFamilyTool[],
  files?: R2Bucket,
  passwordKey?: string,
): Promise<Response> {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: 'rodinne-finance', version: '1.0.0' },
        { capabilities: { tools: { listChanged: false } } },
      );
      registerHouseholdsTool(server, db, principal, attempts);
      for (const tool of tools)
        registerFamilyTool(server, db, principal, attempts, tool, files, passwordKey);
      return server;
    },
    {
      maxRequestBodySize: MAX_MCP_BODY,
      // Server nic neoznamuje, dlouho otevřené odběry by jen přežívaly zrušení přístupu.
      maxSubscriptions: 0,
      logger: silent,
      onerror: (error) => console.warn('mcp request rejected', error.name),
    },
  );
  const response = await handler.fetch(request);
  // Celé tělo: nástroj u streamované odpovědi doběhne až během čtení.
  const body = response.body ? await response.arrayBuffer() : null;
  return new Response(body, response);
}
