import PostalMime from 'postal-mime';
import { NO_FACTS, isIsdoc, parseIsdoc, parseSpd, type DocumentFacts } from './documents/facts';
import { detect } from './documents/files';
import { REASONS, receiveEmailDocument } from './documents/matching';
import { errorSummary } from './log';
import { ToolError } from './mcp/tools';
import { informationalNotice, parseAlert } from './statements/alerts';
import {
  importAlert,
  importStatement,
  type ImportResult,
  StatementInputError,
  sha256Bytes,
} from './statements/import';
import { extractLines, type Line } from './statements/pdf';
import { TenantScope } from './tenancy';
import type { Bindings } from './types';

export const MAX_EMAIL_BYTES = 25 * 1024 * 1024;
/** Banka posílá výpisy po jednom nebo několika; víc příloh se neukládá ani nezpracuje. */
export const MAX_EMAIL_ATTACHMENTS = 20;
const TEXT_CHARS = 20_000;
const RAW_KEEP_BYTES = 1024 * 1024;

export interface AttachmentResult {
  statementId?: string;
  sha256?: string;
  transactionId?: string | null;
  notificationKey?: string | null;
  /** Doklad (RFIN-36) uložený odděleně od výpisů a zaevidovaný k párování. */
  documentIntakeId?: string;
  filename: string | null;
  status: ImportResult['status'] | 'error' | 'document' | 'info' | 'deleted';
  imported: number;
  skipped: number;
  message: string | null;
}

type Status = 'processed' | 'sender_not_allowed' | 'no_pdf' | 'error';

/** Email Routing má jedno pravidlo na tuto schránku; rodinu určuje tajná část za +. */
export const MAILBOX = 'vypisy';

export function inboxAddress(localPart: string, domain: string): string {
  return `${MAILBOX}+${localPart}@${domain}`;
}

export function newLocalPart(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return 'v' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Gmail při přeposílání posílá z adresy s +značkou (jan+caf_=…@gmail.com), proto ji vynecháme. */
export function normalizeAddress(address: string | null | undefined): string | null {
  const value = address?.trim().toLowerCase();
  if (!value) return null;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  const local = value.slice(0, at).split('+')[0];
  return `${local}@${value.slice(at + 1)}`;
}

export function normalizePattern(input: string): string | null {
  const value = input.trim().toLowerCase();
  if (/^@[a-z0-9.-]+\.[a-z]{2,}$/.test(value)) return value;
  if (/^[^\s@]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(value)) return normalizeAddress(value);
  return null;
}

export function senderAllowed(patterns: string[], addresses: (string | null)[]): boolean {
  return addresses.some((address) => {
    const normalized = normalizeAddress(address);
    if (!normalized) return false;
    const domain = normalized.slice(normalized.indexOf('@'));
    return patterns.some((p) => p === normalized || p === domain);
  });
}

/**
 * Pohyb z textu upozornění banky; u čistě informační zprávy (zůstatek, potvrzení přeposílání) výsledek „info“.
 * Null, když text žádné známé upozornění není.
 */
export async function importAlertText(
  scope: TenantScope,
  text: string | null,
  userId: string | null,
): Promise<AttachmentResult | null> {
  const alert = parseAlert(text);
  if (!alert) {
    const info = informationalNotice(text);
    return info ? { filename: null, status: 'info', imported: 0, skipped: 0, message: info } : null;
  }
  const r = await importAlert(scope, alert, userId);
  return { filename: null, ...r };
}

export function rawKey(tenantId: string, emailId: string): string {
  return `inbound-raw/${tenantId}/${emailId}.eml`;
}

export function bodyText(text: string | undefined, html: string | undefined): string {
  const source =
    text?.trim() ||
    (html ?? '')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>|<tr\b[^>]*>|<\/(p|div|tr|li|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
  return source
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line, i, lines) => line || lines[i - 1])
    .join('\n')
    .trim();
}

export function quarantinePrefix(tenantId: string, emailId: string): string {
  return `inbound/${tenantId}/${emailId}/`;
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  return typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
}

export async function importAttachments(
  scope: TenantScope,
  files: R2Bucket,
  attachments: { filename: string | null; data: Uint8Array }[],
  userId: string | null,
  passwordKey?: string | undefined,
  extract?: (data: Uint8Array, passwords?: string[]) => Promise<Line[]>,
): Promise<AttachmentResult[]> {
  const results: AttachmentResult[] = [];
  for (const { filename, data } of attachments) {
    const sha256 = await sha256Bytes(data);
    try {
      const r = await importStatement(
        scope,
        files,
        { data, filename: filename?.slice(0, 200) ?? null, source: 'email', userId, passwordKey },
        extract,
      );
      results.push({
        filename,
        statementId: r.statementId,
        sha256,
        status: r.status,
        imported: r.imported,
        skipped: r.skipped,
        message: r.message,
      });
    } catch (err) {
      if (!(err instanceof StatementInputError))
        console.error('email import failed', errorSummary(err));
      results.push({
        filename,
        sha256,
        status: 'error',
        imported: 0,
        skipped: 0,
        message: err instanceof StatementInputError ? err.message : 'Import selhal',
      });
    }
  }
  return results;
}

function isStatementAttachment(a: { mimeType: string; filename: string | null }): boolean {
  return (
    a.mimeType.toLowerCase() === 'application/pdf' || /\.(pdf|csv|xlsx)$/i.test(a.filename ?? '')
  );
}

type MailAttachment = {
  mimeType: string;
  filename: string | null;
  disposition?: string | null | undefined;
  related?: boolean | undefined;
  content: ArrayBuffer | Uint8Array | string;
};
const MAX_ISDOC_BYTES = 1024 * 1024;

export function isIsdocAttachment(a: MailAttachment): boolean {
  if (/\.isdoc$/i.test(a.filename ?? '')) return true;
  const type = a.mimeType.toLowerCase();
  if (!/^(application|text)\/xml$/.test(type) && !/\.xml$/i.test(a.filename ?? '')) return false;
  const bytes = toBytes(a.content);
  return bytes.length <= MAX_ISDOC_BYTES && isIsdoc(new TextDecoder().decode(bytes));
}

/** Originál dokladu: PDF, PNG nebo fotka JPEG jako skutečná příloha, ne vložený obrázek podpisu. */
function isDocumentOriginal(a: MailAttachment): boolean {
  if (a.disposition === 'inline' || a.related) return false;
  const type = a.mimeType.toLowerCase();
  return (
    ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg', 'image/pjpeg'].includes(type) ||
    /\.(pdf|png|jpe?g)$/i.test(a.filename ?? '')
  );
}

/**
 * Doklad místo výpisu: zpráva s fakturou ISDOC, nebo předmět (po Re:/Fwd:) začínající slovem
 * doklad, faktura či účtenka. Ostatní PDF dál zpracovává import výpisů.
 */
export function isDocumentEmail(subject: string | null, attachments: MailAttachment[]): boolean {
  const topic = (subject ?? '').trim().replace(/^(?:(?:re|fw|fwd|tr|pd|vs)\s*:\s*)+/i, '');
  return (
    attachments.some(isIsdocAttachment) ||
    /^(?:doklad|faktura|účtenka|uctenka)(?![\p{L}\p{N}])/iu.test(topic)
  );
}

async function pdfText(data: Uint8Array): Promise<string> {
  return (await extractLines(data)).map((l) => l.text).join('\n');
}

/**
 * Uloží originály dokladů z jedné zprávy a zaeviduje je k párování. Údaje bere jen ze strukturovaného
 * zdroje (jediná příloha ISDOC k jedinému originálu, nebo řetězec SPD v textu PDF), nikdy z názvu souboru.
 */
export async function importDocumentAttachments(
  scope: TenantScope,
  files: R2Bucket,
  input: {
    emailId: string;
    originals: { filename: string | null; data: Uint8Array }[];
    isdocs: { filename: string | null; data: Uint8Array }[];
    text?: ((data: Uint8Array) => Promise<string>) | undefined;
  },
): Promise<AttachmentResult[]> {
  const results: AttachmentResult[] = [];
  if (!input.originals.length) {
    for (const x of input.isdocs)
      results.push({
        filename: x.filename,
        status: 'error',
        imported: 0,
        skipped: 0,
        message: 'Faktura ISDOC bez originálu PDF, PNG nebo JPEG se neukládá; pošlete ji i s PDF.',
      });
    return results;
  }
  let shared: DocumentFacts | null = null;
  if (input.isdocs.length > 1)
    shared = NO_FACTS('Více příloh ISDOC v jedné zprávě nelze jednoznačně přiřadit.');
  else if (input.isdocs.length === 1 && input.originals.length > 1)
    shared = NO_FACTS('ISDOC nelze jednoznačně přiřadit k jednomu z více originálů.');
  else if (input.isdocs.length === 1) {
    const data = input.isdocs[0]!.data;
    shared =
      data.length > MAX_ISDOC_BYTES
        ? NO_FACTS('Příloha ISDOC je příliš velká.')
        : parseIsdoc(
            new TextDecoder().decode(data),
            'isdoc:' + (await sha256Bytes(data)).slice(0, 16),
          );
  }
  for (const { filename, data } of input.originals) {
    const sha256 = await sha256Bytes(data);
    try {
      let facts = shared;
      if (!facts) {
        // Validace dokladu (velikost, struktura, stránky) před jakýmkoli čtením textu.
        const mime = await detect(data);
        let text = '';
        try {
          if (mime === 'application/pdf') text = await (input.text ?? pdfText)(data);
        } catch {
          text = '';
        }
        facts =
          parseSpd(text) ??
          NO_FACTS(
            'Doklad neobsahuje strukturované údaje (ISDOC ani platební řetězec SPD v textu).',
          );
      }
      const r = await receiveEmailDocument(scope, files, {
        data,
        filename,
        emailId: input.emailId,
        facts,
      });
      const i = r.intake;
      results.push({
        filename,
        sha256,
        documentIntakeId: i.id,
        status: 'document',
        imported: 0,
        skipped: r.duplicate ? 1 : 0,
        message: r.duplicate
          ? 'Stejný doklad už byl přijat; nevznikl druhý originál ani vazba.'
          : i.status === 'linked'
            ? 'Doklad automaticky spárován s pohybem.'
            : i.status === 'waiting'
              ? 'Doklad uložen, čeká na odpovídající platbu.'
              : i.reason
                ? `Doklad ke kontrole: ${REASONS[i.reason]}`
                : 'Doklad uložen.',
      });
    } catch (err) {
      if (!(err instanceof ToolError)) console.error('email document failed', errorSummary(err));
      results.push({
        filename,
        sha256,
        status: 'error',
        imported: 0,
        skipped: 0,
        message: err instanceof ToolError ? err.message : 'Doklad se nepodařilo uložit',
      });
    }
  }
  return results;
}

/** Přílohy rozdělené na výpisy a doklady; doklady jen u zprávy rozpoznané jako doklad. */
export function splitAttachments(subject: string | null, attachments: MailAttachment[]) {
  const document = isDocumentEmail(subject, attachments);
  const isdocs = document ? attachments.filter(isIsdocAttachment) : [];
  const originals = document
    ? attachments.filter((a) => !isdocs.includes(a) && isDocumentOriginal(a))
    : [];
  const statements = attachments.filter(
    (a) =>
      !isdocs.includes(a) &&
      !originals.includes(a) &&
      isStatementAttachment(a) &&
      (!document || /\.(csv|xlsx)$/i.test(a.filename ?? '')),
  );
  return { document, isdocs, originals, statements };
}

const QUARANTINE_EXT: Record<string, string> = {
  statement: 'pdf',
  original: 'doklad',
  isdoc: 'isdoc',
};

/**
 * Handler Email Workeru. Neznámou adresu odmítne. Zprávu na adresu rodiny vždy zaeviduje,
 * ale výpisy importuje jen od povolených odesílatelů.
 */
export async function receiveEmail(
  message: Pick<ForwardableEmailMessage, 'from' | 'to' | 'raw' | 'rawSize' | 'setReject'>,
  env: Pick<Bindings, 'DB' | 'FILES' | 'EMAIL_DOMAIN' | 'PDF_PASSWORD_KEY'>,
  extract?: (data: Uint8Array, passwords?: string[]) => Promise<Line[]>,
  documentText?: (data: Uint8Array) => Promise<string>,
): Promise<void> {
  const domain = env.EMAIL_DOMAIN?.toLowerCase();
  const to = message.to.toLowerCase();
  const at = to.lastIndexOf('@');
  const local = to.slice(0, at);
  const [mailbox, tag] = local.split('+', 2);
  if (!domain || to.slice(at + 1) !== domain || (tag ? mailbox !== MAILBOX : !mailbox)) {
    return message.setReject('Unknown address');
  }
  // vypisy+<tajný kód>@… nebo kratší <kód>@… bez „+“
  const inbox = await env.DB.prepare(
    `SELECT e.tenant_id, t.name FROM email_inboxes e JOIN tenants t ON t.id = e.tenant_id
     WHERE ${tag ? 'e.local_part' : 'e.short_local_part'} = ?1 AND t.archived_at IS NULL`,
  )
    .bind(tag ?? local)
    .first<{ tenant_id: string; name: string }>();
  if (!inbox) return message.setReject('Unknown address');
  if (message.rawSize > MAX_EMAIL_BYTES) return message.setReject('Message too large');

  const scope = new TenantScope(env.DB, {
    tenantId: inbox.tenant_id,
    tenantName: inbox.name,
    role: 'owner',
    modules: null,
  });
  const id = crypto.randomUUID();
  const record = (
    status: Status,
    fields: {
      headerFrom?: string | null;
      subject?: string | null;
      attachments?: number;
      result?: AttachmentResult[] | null;
      snippet?: string | null;
    },
  ) =>
    scope
      .prepare(
        `INSERT INTO inbound_emails (tenant_id, id, envelope_from, header_from, subject, status, attachments, result, snippet)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        id,
        message.from.slice(0, 320),
        fields.headerFrom?.slice(0, 320) ?? null,
        fields.subject?.slice(0, 300) ?? null,
        status,
        fields.attachments ?? 0,
        fields.result ? JSON.stringify(fields.result) : null,
        fields.snippet ?? null,
      )
      .run();

  let raw: ArrayBuffer;
  let email: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    raw = await new Response(message.raw).arrayBuffer();
    email = await PostalMime.parse(raw, {
      attachmentEncoding: 'arraybuffer',
    });
  } catch {
    await record('error', { snippet: 'Zprávu se nepodařilo přečíst' });
    return;
  }

  const headerFrom = email.from?.address ?? null;
  const parts = splitAttachments(email.subject ?? null, email.attachments);
  const pdfs = parts.statements;
  const count = pdfs.length + parts.originals.length + parts.isdocs.length;
  const base = { headerFrom, subject: email.subject ?? null, attachments: count };
  const snippet = bodyText(email.text, email.html).slice(0, TEXT_CHARS) || null;
  if (count > MAX_EMAIL_ATTACHMENTS) {
    await record('error', {
      ...base,
      snippet: `Zpráva má ${count} příloh s výpisy nebo doklady, zpracuje se nejvýš ${MAX_EMAIL_ATTACHMENTS}. Pošlete je ve více zprávách nebo je nahrajte ručně.`,
    });
    return;
  }
  // Zprávy bez importu (např. upozornění na pohyb) se uschovají celé, aby šly zpracovat později.
  const keepRaw = () =>
    raw.byteLength <= RAW_KEEP_BYTES
      ? env.FILES.put(rawKey(inbox.tenant_id, id), raw, {
          httpMetadata: { contentType: 'message/rfc822' },
        })
      : Promise.resolve();

  const senders = await scope
    .prepare('SELECT pattern FROM email_senders WHERE tenant_id = ?1')
    .all<{ pattern: string }>();
  const patterns = senders.results.map((r) => r.pattern);
  if (!senderAllowed(patterns, [message.from, headerFrom])) {
    // Přílohy se uschovají, aby šel výpis či doklad nahrát dodatečně po povolení odesílatele.
    const held = [
      ...pdfs.map((a) => ({ a, kind: 'statement' })),
      ...parts.originals.map((a) => ({ a, kind: 'original' })),
      ...parts.isdocs.map((a) => ({ a, kind: 'isdoc' })),
    ];
    await Promise.all(
      held.map(({ a, kind }, i) =>
        env.FILES.put(
          `${quarantinePrefix(inbox.tenant_id, id)}${i}.${kind !== 'statement' ? QUARANTINE_EXT[kind] : /\.csv$/i.test(a.filename ?? '') ? 'csv' : /\.xlsx$/i.test(a.filename ?? '') ? 'xlsx' : 'pdf'}`,
          toBytes(a.content),
          {
            customMetadata: { filename: encodeURIComponent(a.filename ?? ''), kind },
          },
        ),
      ),
    );
    await keepRaw();
    await record('sender_not_allowed', { ...base, snippet });
    return;
  }
  if (count === 0) {
    await keepRaw();
    const alert = await importAlertText(scope, snippet, null);
    if (alert) await record('processed', { ...base, snippet, result: [alert] });
    else await record('no_pdf', { ...base, snippet });
    return;
  }

  const results = [
    ...(await importAttachments(
      scope,
      env.FILES,
      pdfs.map((a) => ({ filename: a.filename, data: toBytes(a.content) })),
      null,
      env.PDF_PASSWORD_KEY,
      extract,
    )),
    ...(await importDocumentAttachments(scope, env.FILES, {
      emailId: id,
      originals: parts.originals.map((a) => ({ filename: a.filename, data: toBytes(a.content) })),
      isdocs: parts.isdocs.map((a) => ({ filename: a.filename, data: toBytes(a.content) })),
      text: documentText,
    })),
  ];
  await record('processed', { ...base, result: results });
}
