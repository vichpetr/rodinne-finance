import { readTool } from '../mcp/read-common';
import { ToolError, type AnyFamilyTool, type ToolContext } from '../mcp/tools';
import { importStatement, StatementInputError } from './import';
import { BANKS } from './routes';
import { statementFormat } from './tabular';

/**
 * Největší výpis v jednom volání. Base64 (4/3) i s JSON-RPC obálkou se musí vejít do 1 MiB těla MCP;
 * větší soubor jde nahrát v aplikaci nebo e-mailem (limit 10 MB).
 */
export const MAX_MCP_STATEMENT_BYTES = 700 * 1024;

const CONTENT_TYPES = {
  'application/pdf': 'pdf',
  'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
} as const;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

type UploadInput = {
  fileName: string;
  base64: string;
  contentType?: keyof typeof CONTENT_TYPES;
};

function decode(base64: string): Uint8Array {
  if (base64.length > Math.ceil(MAX_MCP_STATEMENT_BYTES / 3) * 4) {
    throw new ToolError(
      `Výpis je přes MCP větší než ${MAX_MCP_STATEMENT_BYTES / 1024} KiB. Nahrajte ho v aplikaci na stránce Výpisy nebo e-mailem.`,
    );
  }
  if (!BASE64.test(base64)) throw new ToolError('Obsah souboru není platná standardní base64.');
  const text = atob(base64);
  if (text.length === 0) throw new ToolError('Soubor je prázdný.');
  if (text.length > MAX_MCP_STATEMENT_BYTES) {
    throw new ToolError(
      `Výpis je přes MCP větší než ${MAX_MCP_STATEMENT_BYTES / 1024} KiB. Nahrajte ho v aplikaci na stránce Výpisy nebo e-mailem.`,
    );
  }
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

async function uploadStatement(args: UploadInput, ctx: ToolContext) {
  if (!ctx.files) throw new ToolError('Úložiště není dostupné.');
  const fileName = args.fileName.trim();
  // eslint-disable-next-line no-control-regex
  if (!fileName || /[\u0000-\u001f\u007f/\\]/.test(fileName)) {
    throw new ToolError('Neplatný název souboru.');
  }
  const data = decode(args.base64);
  const format = statementFormat(data, fileName);
  if (args.contentType && format && CONTENT_TYPES[args.contentType] !== format) {
    throw new ToolError('Obsah souboru neodpovídá uvedenému typu.');
  }
  let result;
  try {
    result = await importStatement(ctx.tenant, ctx.files, {
      data,
      filename: fileName.slice(0, 200),
      source: 'mcp',
      userId: ctx.userId,
      passwordKey: ctx.passwordKey,
    });
  } catch (error) {
    if (error instanceof StatementInputError) throw new ToolError(error.message);
    throw error;
  }
  const row = await ctx.tenant
    .prepare(
      `SELECT s.format, s.bank, s.account_id, a.name AS account_name, s.period_from, s.period_to,
         s.source, s.transaction_count
       FROM statements s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
       WHERE s.tenant_id = ?1 AND s.id = ?2`,
      result.statementId,
    )
    .first<{
      format: string | null;
      bank: string | null;
      account_id: string | null;
      account_name: string | null;
      period_from: string | null;
      period_to: string | null;
      source: string;
      transaction_count: number | null;
    }>();
  return {
    statementId: result.statementId,
    status: result.status,
    duplicateFile: result.status === 'duplicate',
    format: row?.format ?? format,
    bank: row?.bank ?? null,
    bankName: row?.bank ? (BANKS[row.bank] ?? row.bank) : null,
    accountId: row?.account_id ?? null,
    accountName: row?.account_name ?? null,
    periodFrom: row?.period_from ?? null,
    periodTo: row?.period_to ?? null,
    firstUploadedVia: row?.source ?? null,
    transactionsInStatement: row?.transaction_count ?? null,
    importedCount: result.imported,
    alreadyRecordedCount: result.skipped,
    message: result.message,
    reviewUrl: `/t/${encodeURIComponent(ctx.tenant.tenantId)}/vypisy?id=${encodeURIComponent(result.statementId)}`,
  };
}

const upload: AnyFamilyTool = {
  ...readTool<UploadInput>(
    'upload_statement',
    `Nahraje bankovní nebo investiční výpis (PDF, CSV nebo XLSX v base64, nejvýš ${MAX_MCP_STATEMENT_BYTES / 1024} KiB) stejnou cestou jako nahrání v aplikaci nebo e-mailem: rozpozná banku, ověří zůstatky, přeskočí už evidované pohyby a nové zařadí pravidly. Stejný soubor podruhé vrátí duplicate. Výpis, který nejde přečíst nebo nesedí (chybí účet, nesedí zůstatek), zůstane uložený ve stavu needs_review/failed k ruční kontrole v aplikaci (reviewUrl). Zamčené PDF se zkusí otevřít hesly uloženými v aplikaci; heslo se sem nezadává. Výsledek je maskovaný. Vyžaduje mcp:write a aktuálního vlastníka.`,
    'transactions',
    {
      fileName: { type: 'string', minLength: 1, maxLength: 200 },
      base64: { type: 'string', minLength: 4, maxLength: 1048576 },
      contentType: { type: 'string', enum: Object.keys(CONTENT_TYPES) },
    },
    uploadStatement,
    ['fileName', 'base64'],
  ),
  access: 'write',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export const STATEMENT_TOOLS: readonly AnyFamilyTool[] = [upload];
