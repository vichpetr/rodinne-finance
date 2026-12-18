import { ENDING_DAYS, listWarranties } from './warranties';
import { vatReport } from './vat';
import { getApprovedPreview } from '../mcp/approved-changes';
import { dateSchema, idSchema, pageProperties, readTool, type PageInput } from '../mcp/read-common';
import { ToolError, type AnyFamilyTool, type ToolContext } from '../mcp/tools';
import { documentProposalSchema, proposeDocuments } from './domain';
import { PART_SIZE } from './files';
import {
  intakeDetail,
  listIntakes,
  MATCH_FILTERS,
  registerFacts,
  type FactsInput,
} from './matching';
import { createGrant, documentItems, listDocuments, missingDocuments } from './read';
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
  'Založí neveřejné nahrávání dokladu (PDF/PNG/JPEG, 1–10 MiB). clientUploadId je stabilní při retry; SHA-256 celého souboru a velikost jsou povinné. Nejvýše 10 nových souborů/24 hodin. Části 256 KiB (poslední kratší), nejvýše 40, platnost hodina. Žádné zveřejnění ani vazba bez následného výslovného schválení.',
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
  'Ověří všechny části, celkový hash a skutečný formát PDF/PNG/JPEG. PDF s anotacemi, formuláři, přílohami či aktivními prvky odmítne ještě před jejich dekódováním. Originál uloží neměnně a tenantově odděleně. Ztracenou odpověď ověřte get_document_upload; souběžný finalizer odmítne, neúspěšný pokus lze opakovat. Doklad zůstává neveřejný až do schválení vazby.',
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
    'Navrhne 1–20 vazeb ověřeného nahrávání na pohyb, odebrání vazby, explicitních očekávání dokladu, potvrzení kandidáta párování (confirm_document_match), jeho odmítnutí (dismiss_document_match) nebo položky schváleného dokladu (set_document_items: celý seznam nahradí dosavadní, nejvýš 400, částka s DPH v nejmenších jednotkách, sleva záporná, neznámé DPH vynechat, nikdy 0), záruku k dokladu (set_document_warranty: startsOn = převzetí, endsOn nebo months; basis statutory bez konce navrhne 24 měsíců podle § 2165 odst. 1 OZ, jen podklad k potvrzení) či její odebrání (remove_document_warranty), daňové údaje dokladu (set_document_tax: plnění received/issued, režim domestic/reverse_charge/foreign_service, DUZP, podíl podnikání 1–100 %, řádky rate 21/12/0 se základem a daní v haléřích Kč; nahradí dosavadní) či jejich odebrání (remove_document_tax). Potvrzení párování dokladu s ISDOC převezme i jeho položky. Obchodní metadata/vazby se změní až po výslovném potvrzení konkrétního před/po přes apply_changes nebo vlastnické UI. Unlink nikdy nemaže originál; undo neobnoví staré přístupové odkazy.',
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
const facts = write<FactsInput>(
  'register_document_facts',
  'Zaeviduje k vlastnímu ověřenému nahrávání údaje pro párování (původ mcp): kladná částka k úhradě v nejmenších jednotkách, měna ISO, datum dokladu (vystavení či splatnost) a volitelně VS (1–10 číslic, úvodní nuly se ignorují; porovnává se jen přesně). paymentKind partial/summary/refund se nikdy neváže jako plná úhrada. Hledá se jen ve vlastní rodině v okně −30 až +45 dní. Nic samo nepřipojí: u jediné shody vrátí návrh sady k výslovnému potvrzení, jinak stav ke kontrole s důvodem. Opakované zadání téhož obsahu nevytvoří druhý doklad ani vazbu.',
  {
    uploadId: idSchema,
    amountMinor: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
    currency: { type: 'string', pattern: '^[A-Z]{3}$' },
    date: dateSchema,
    vs: { type: 'string', pattern: '^[0-9]{1,10}$' },
    paymentKind: { type: 'string', enum: ['full', 'partial', 'summary', 'refund'] },
  },
  ['uploadId', 'amountMinor', 'currency', 'date'],
  async (args, ctx) => {
    const intake = await registerFacts(ctx.tenant, ctx, args, 'mcp');
    const detail = await intakeDetail(ctx.tenant, intake.id);
    if (intake.status !== 'review' || intake.reason !== 'unique_match') return { match: detail };
    const id = await proposeDocuments(ctx.tenant, ctx, {
      reason: 'Potvrzení jediné shody dokladu',
      operations: [
        {
          kind: 'confirm_document_match',
          intakeId: intake.id,
          transactionId: detail.candidates[0]!.id as string,
        },
      ],
    });
    return { match: detail, proposal: await getApprovedPreview(ctx.tenant, id, { limit: 5 }) };
  },
);
const matches = readTool<PageInput & { filter?: string }>(
  'list_document_matches',
  'Doklady k párování (e-mail, ručně, MCP) s důvodem: kontrola (výchozí), ceka, sparovano, odmitnuto, vse. Jen aktuální vlastník; neschválený staging hosté nevidí. Údaje dokladu mají původ (isdoc, spd, ui, mcp). Živý výpis; po změně začít offset 0.',
  'documents',
  { ...pageProperties, filter: { type: 'string', enum: MATCH_FILTERS } },
  (a, c) => listIntakes(c.tenant, a),
);
const match = readTool<{ intakeId: string }>(
  'get_document_match',
  'Detail dokladu k párování: zdroj (e-mail, nahrání), hash, údaje s původem, okno data a kandidátní pohyby téže rodiny. Vazbu nebo odmítnutí navrhněte přes propose_document_changes (confirm_document_match, dismiss_document_match); rozhoduje až výslovné schválení.',
  'documents',
  { intakeId: idSchema },
  (a, c) => intakeDetail(c.tenant, a.intakeId),
  ['intakeId'],
);
export const DOCUMENT_TOOLS: readonly AnyFamilyTool[] = [
  start,
  part,
  finish,
  status,
  proposal,
  facts,
  matches,
  match,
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
  readTool<{ documentId: string }>(
    'get_document_items',
    'Položky schváleného dokladu (účtenka, faktura) v pořadí: název, množství, částka s DPH v nejmenších jednotkách (sleva záporná), sazba a částka DPH (null = neznámá, ne nula), druh (item, discount, tip, delivery, fee, deposit) a původ (isdoc, ui, mcp), plus součty po měnách. Položky nastaví nebo přepíše propose_document_changes operací set_document_items, rozhoduje výslovné schválení.',
    'documents',
    { documentId: idSchema },
    (a, c) => documentItems(c.tenant, a.documentId),
    ['documentId'],
  ),
  readTool<{ from: string; to: string }>(
    'get_vat_report',
    'Podklad k DPH pro vlastníka (plátce, OSVČ): doklady s daňovými údaji a DUZP v období (nejvýš rok), souhrn základu, DPH a DPH k odpočtu (daň × podíl podnikání) podle směru, režimu a sazby, orientační oddíl kontrolního hlášení (A.4/A.5, B.2/B.3 podle hranice 10 000 Kč včetně daně) a upozornění na chybějící údaje. Částky v haléřích Kč. DIČ se nevrací (jen vatIdPresent). Údaje se zadávají přes propose_document_changes operací set_document_tax. Není to přiznání ani KH.',
    'documents',
    { from: dateSchema, to: dateSchema },
    (a, c) => vatReport(c.tenant, a),
    ['from', 'to'],
  ),
  readTool<PageInput & { filter?: 'active' | 'ending' | 'all'; documentId?: string }>(
    'list_document_warranties',
    `Záruky k dokladům s aktivní vazbou seřazené podle konce: věc, doklad, volitelná položka, převzetí (startsOn), poslední den (endsOn), druh (statutory = zákonná doba pro vytknutí vady, extended, document) a stav (active, ending = končí do ${ENDING_DAYS} dnů, expired). filter: active (výchozí, nekončí dřív než dnes), ending, all. Podklad, ne právní posouzení.`,
    'documents',
    {
      ...pageProperties,
      filter: { type: 'string', enum: ['active', 'ending', 'all'] },
      documentId: idSchema,
    },
    (a, c) => listWarranties(c.tenant, a),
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
