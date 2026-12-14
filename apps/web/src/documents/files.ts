import { getDocumentProxy } from 'unpdf';
import { ToolError } from '../mcp/tools';
export const FILE_LIMIT = 10 * 1024 * 1024;
export const PART_SIZE = 256 * 1024;
const invalid = () =>
  new ToolError(
    'Podporujeme pouze neaktivní PDF (nejvýše 100 stran) a PNG do 4 milionů pixelů, nejvýše 10 MiB. Soubor není platný nebo obsahuje nepovolený obsah.',
  );
export async function hash(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
export function filename(value: string): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 200 ||
    !value.trim() ||
    /[\p{Cc}\p{Cf}\\/]/u.test(value)
  )
    throw new ToolError('Neplatný název souboru (1–200 znaků, bez cest a řídicích znaků).');
  return value;
}
export function disposition(name: string, mime: string): string {
  const ext = mime === 'application/pdf' ? '.pdf' : '.png';
  const safe =
    name
      .replace(/\.[^.]*$/, '')
      .replace(/[^\p{L}\p{N} _.-]/gu, '_')
      .replace(/^\.+/, '')
      .slice(0, 160) || 'doklad';
  return `attachment; filename="doklad${ext}"; filename*=UTF-8''${encodeURIComponent(safe + ext).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`;
}
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
async function png(bytes: Uint8Array): Promise<void> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8,
    width = 0,
    height = 0,
    color = 0,
    ended = false,
    data = false,
    palette = false,
    transparency = false;
  const chunks: Uint8Array[] = [];
  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset),
      type = String.fromCharCode(...bytes.slice(offset + 4, offset + 8));
    if (
      len > FILE_LIMIT ||
      offset + 12 + len > bytes.length ||
      !['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)
    )
      throw invalid();
    if (crc32(bytes.subarray(offset + 4, offset + 8 + len)) !== view.getUint32(offset + 8 + len))
      throw invalid();
    if (offset === 8 && type !== 'IHDR') throw invalid();
    if (type === 'IHDR') {
      if (offset !== 8 || len !== 13) throw invalid();
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      const depth = bytes[offset + 16]!;
      color = bytes[offset + 17]!;
      if (
        !width ||
        !height ||
        width * height > 4000000 ||
        depth !== 8 ||
        ![0, 2, 4, 6].includes(color) ||
        bytes[offset + 18] !== 0 ||
        bytes[offset + 19] !== 0 ||
        bytes[offset + 20] !== 0
      )
        throw invalid();
    }
    if (type === 'PLTE') {
      if (data || palette || ![2, 6].includes(color) || len < 3 || len > 768 || len % 3 !== 0)
        throw invalid();
      palette = true;
    }
    if (type === 'tRNS') {
      if (data || transparency || !((color === 0 && len === 2) || (color === 2 && len === 6)))
        throw invalid();
      transparency = true;
    }
    if (type === 'IDAT') {
      data = true;
      chunks.push(bytes.slice(offset + 8, offset + 8 + len));
    }
    if (type === 'IEND') {
      if (len !== 0 || offset + 12 !== bytes.length || !data) throw invalid();
      ended = true;
      break;
    }
    offset += 12 + len;
  }
  if (!ended) throw invalid();
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[color]!;
  const stride = 1 + width * channels,
    expected = stride * height;
  const stream = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  let total = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      for (let i = 0; i < r.value.length; i++)
        if ((total + i) % stride === 0 && r.value[i]! > 4) throw invalid();
      total += r.value.length;
      if (total > expected) throw invalid();
    }
  } finally {
    await reader.cancel();
  }
  if (total !== expected) throw invalid();
}
export async function detect(bytes: Uint8Array): Promise<'application/pdf' | 'image/png'> {
  if (!bytes.length || bytes.length > FILE_LIMIT) throw invalid();
  if (
    bytes.length >= 8 &&
    bytes.slice(0, 8).every((b, i) => b === [137, 80, 78, 71, 13, 10, 26, 10][i])
  ) {
    try {
      await png(bytes);
      return 'image/png';
    } catch {
      throw invalid();
    }
  }
  const text = new TextDecoder('latin1').decode(bytes);
  if (
    !/^%PDF-1\.[0-7][\r\n]/.test(text) ||
    !/%%EOF\s*$/.test(text) ||
    /<\s*\/?(?:html|script|svg|iframe)\b/i.test(text) ||
    /\/(?:JavaScript|JS|Launch|EmbeddedFile|OpenAction|AA|XFA|RichMedia|Encrypt|ObjStm|XRef)\b/.test(
      text,
    ) ||
    /#[0-9a-f]{2}/i.test(text)
  )
    throw invalid();
  let doc;
  try {
    doc = await getDocumentProxy(new Uint8Array(bytes), {
      maxImageSize: 4000000,
      stopAtErrors: true,
    });
    if (
      doc.numPages < 1 ||
      doc.numPages > 100 ||
      (await doc.getJSActions()) ||
      (await doc.getAttachments()) ||
      (await doc.getOpenAction())
    )
      throw invalid();
    for (let i = 1; i <= doc.numPages; i++) {
      const p = await doc.getPage(i);
      const v = p.getViewport({ scale: 1 });
      if (v.width > 20000 || v.height > 20000 || (await p.getJSActions())) throw invalid();
      const a = await p.getAnnotations();
      if (a.some((a) => a.url || a.unsafeUrl || a.file || a.actions)) throw invalid();
    }
    return 'application/pdf';
  } catch {
    throw invalid();
  } finally {
    await doc?.cleanup();
  }
}
export async function boundedBody(request: Request, limit: number): Promise<Uint8Array> {
  if (Number(request.headers.get('content-length') ?? 0) > limit)
    throw new ToolError('Požadavek je příliš velký.');
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.length;
      if (total > limit) throw new ToolError('Požadavek je příliš velký.');
      chunks.push(r.value);
    }
  } finally {
    await reader.cancel();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    result.set(c, offset);
    offset += c.length;
  }
  return result;
}
