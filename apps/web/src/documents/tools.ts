import { getApprovedPreview } from '../mcp/approved-changes';
import { dateSchema, idSchema, pageProperties, readTool, type PageInput } from '../mcp/read-common';
import { ToolError, type AnyFamilyTool, type ToolContext } from '../mcp/tools';
import { documentProposalSchema, proposeDocuments } from './domain';
import { PART_SIZE } from './files';
import { createGrant, listDocuments, missingDocuments } from './read';
import { finalizeUpload, putPart, startUpload, uploadStatus } from './upload';
const sha = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const files = (ctx: ToolContext) => {
  if (!ctx.files) throw new ToolError('Úložiště není dostupné.');
  return ctx.files;
};
function write<T extends object>(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  run: (args: T, ctx: ToolContext) => Promise<unknown>,
): AnyFamilyTool {
  return {
    ...readTool<T>(name, description, 'documents', properties, run, required),
    access: 'write',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  };
}
const start = write<Parameters<typeof startUpload>[2]>(
  'start_document_upload',
  'Založí neveřejné nahrávání dokladu (PDF/PNG, 1–10 MiB). clientUploadId je stabilní při retry; SHA-256 celého souboru a velikost jsou povinné. Nejvýše 10 nových souborů/24 hodin. Části 256 KiB (poslední kratší), nejvýše 40, platnost hodina. Žádné zveřejnění ani vazba bez následného výslovného schválení.',
  {
    clientUploadId: idSchema,
    name: { type: 'string', minLength: 1, maxLength: 200 },
    size: { type: 'integer', minimum: 1, maximum: 10485760 },
    sha256: sha,
  },
  ['clientUploadId', 'name', 'size', 'sha256'],
  (args, ctx) => startUpload(ctx.tenant, ctx, args),
);
const part = write<{ uploadId: string; part: number; sha256: string; base64: string }>(
  'upload_document_part',
  'Nahraje jednu část v pořadí od 0, přesný hash a standardní base64. 256 KiB kromě poslední části. Opakování téže části je bezpečné pouze pro stejné bytes/hash. Nepoužívá R2 multipart a nemění MCP request limit 1 MiB.',
  {
    uploadId: idSchema,
    part: { type: 'integer', minimum: 0, maximum: 39 },
    sha256: sha,
    base64: { type: 'string', minLength: 4, maxLength: 349528 },
  },
  ['uploadId', 'part', 'sha256', 'base64'],
  async (args, ctx) => {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.base64))
      throw new ToolError('Neplatná standardní base64.');
    const text = atob(args.base64);
    if (text.length > PART_SIZE || btoa(text) !== args.base64)
      throw new ToolError('Neplatná část souboru.');
    return putPart(
      ctx.tenant,
      files(ctx),
      ctx,
      args,
      Uint8Array.from(text, (c) => c.charCodeAt(0)),
    );
  },
);
const finish = write<{ uploadId: string }>(
  'finalize_document_upload',
  'Ověří všechny části, celkový hash a skutečný formát PDF/PNG. PDF s anotacemi, formuláři, přílohami či aktivními prvky odmítne ještě před jejich dekódováním. Originál uloží neměnně a tenantově odděleně. Ztracenou odpověď ověřte get_document_upload; souběžný finalizer odmítne, neúspěšný pokus lze opakovat. Doklad zůstává neveřejný až do schválení vazby.',
  { uploadId: idSchema },
  ['uploadId'],
  (args, ctx) => finalizeUpload(ctx.tenant, files(ctx), ctx, args.uploadId),
);
const status = write<{ uploadId: string }>(
  'get_document_upload',
  'Stav vlastního nahrávání, pořadí další části a detekovaný typ, bez R2 klíčů nebo obsahu. Aktuální vlastník; žádný katalog stagingu hostům.',
  { uploadId: idSchema },
  ['uploadId'],
  (args, ctx) => uploadStatus(ctx.tenant, ctx, args.uploadId),
);
const proposal: AnyFamilyTool = {
  ...write(
    'propose_document_changes',
    'Navrhne 1–20 vazeb ověřeného nahrávání na pohyb, odebrání vazby nebo explicitních očekávání dokladu. Obchodní metadata/vazby se změní až po výslovném potvrzení konkrétního před/po přes apply_changes nebo vlastnické UI. Unlink nikdy nemaže originál; undo neobnoví staré přístupové odkazy.',
    {},
    [],
    async (args, ctx) => {
      const id = await proposeDocuments(ctx.tenant, ctx, args);
      return getApprovedPreview(ctx.tenant, id, { limit: 1 });
    },
  ),
  inputSchema: documentProposalSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};
export const DOCUMENT_TOOLS: readonly AnyFamilyTool[] = [
  start,
  part,
  finish,
  status,
  proposal,
  readTool<PageInput & { transactionId?: string; search?: string }>(
    'list_documents',
    'Pouze schválené aktivní přílohy. Documents-only host nevidí bankovní ledger ani transactionId; filtr transactionId vyžaduje také transactions:read. Živý výpis, po změně začít offset 0; při offsetLimitReached zúžit vyhledávání.',
    'documents',
    {
      ...pageProperties,
      transactionId: idSchema,
      search: { type: 'string', minLength: 1, maxLength: 100 },
    },
    (a, c) => listDocuments(c.tenant, a),
  ),
  readTool<PageInput & { from?: string; to?: string; accountId?: string; missingOnly?: boolean }>(
    'list_missing_documents',
    'Výslovně očekávané doklady; implicitně jen pohyby bez aktivní přílohy. Není to seznam všech plateb bez souboru. Vyžaduje documents:read i transactions:read. Živý výpis; po změně offset 0, při offsetLimitReached zúžit období nebo účet.',
    'documents',
    {
      ...pageProperties,
      from: dateSchema,
      to: dateSchema,
      accountId: idSchema,
      missingOnly: { type: 'boolean' },
    },
    (a, c) => missingDocuments(c.tenant, a),
  ),
  {
    ...readTool<{ linkId: string }>(
      'create_document_download',
      'Vydá krátký autentizovaný přístupový odkaz na konkrétní aktivní přílohu (5 minut). Vyžaduje přihlášení stejného uživatele v aplikaci, aktuální modul, vazbu i stále aktivní MCP připojení. Opaque odkaz není kryptografický podpis ani veřejné R2 URL. Vždy attachment; nevrací soubor/base64 ani interní klíče.',
      'documents',
      { linkId: idSchema },
      (a, c) => createGrant(c.tenant, c, a.linkId),
      ['linkId'],
    ),
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
];
