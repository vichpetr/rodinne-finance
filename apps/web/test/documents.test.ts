import * as pdfParser from 'unpdf';
import { formatDocumentExpiry } from '../src/documents/routes';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { decideApproved } from '../src/mcp/approved-changes';
import { TenantScope, type Module } from '../src/tenancy';
import {
  boundedBody,
  detect,
  disposition,
  filename,
  hash,
  PART_SIZE,
  FILE_LIMIT,
} from '../src/documents/files';
import { proposeDocuments } from '../src/documents/domain';
import { createGrant, download, listDocuments, missingDocuments } from '../src/documents/read';
import {
  finalizeUpload,
  objectKey,
  putPart,
  startUpload,
  uploadStatus,
} from '../src/documents/upload';
const actor = { userId: 'owner' };
const scope = (role: 'owner' | 'guest' = 'owner', modules: Module[] | null = null, tenant = 't1') =>
  new TenantScope(env.DB, { tenantId: tenant, tenantName: 'Testovací rodina', role, modules });
const sql = (text: string, ...values: unknown[]) =>
  env.DB.prepare(text)
    .bind(...values)
    .run();
const count = async (table: string) =>
  env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>('n');
export function syntheticPdf(extra = '', data = '', page = ''): Uint8Array {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R${page} >>`,
    `<< /Length ${data.length} >>\nstream\n${data}\nendstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const [i, obj] of objects.entries()) {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  body += extra;
  const xref = body.length;
  body += `xref\n0 5\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((n) => n.toString().padStart(10, '0') + ' 00000 n \n')
    .join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}
function crc(bytes: Uint8Array) {
  let value = 0xffffffff;
  for (const b of bytes) {
    value ^= b;
    for (let i = 0; i < 8; i++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return (value ^ 0xffffffff) >>> 0;
}
export async function syntheticPng(width = 1, height = 1): Promise<Uint8Array> {
  const header = new Uint8Array(13),
    view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 6;
  const compressed = new Uint8Array(
    await new Response(
      new Blob([new Uint8Array([0, 255, 0, 0, 255])])
        .stream()
        .pipeThrough(new CompressionStream('deflate')),
    ).arrayBuffer(),
  );
  const chunks = [
    ['IHDR', header],
    ['IDAT', compressed],
    ['IEND', new Uint8Array()],
  ] as const;
  const bytes = new Uint8Array(8 + chunks.reduce((n, [, b]) => n + 12 + b.length, 0));
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  for (const [name, data] of chunks) {
    new DataView(bytes.buffer).setUint32(offset, data.length);
    bytes.set(new TextEncoder().encode(name), offset + 4);
    bytes.set(data, offset + 8);
    new DataView(bytes.buffer).setUint32(
      offset + 8 + data.length,
      crc(bytes.subarray(offset + 4, offset + 8 + data.length)),
    );
    offset += 12 + data.length;
  }
  return bytes;
}
function segment(marker: number, body: number[] | Uint8Array): number[] {
  return [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
}
export function syntheticJpeg(
  options: {
    width?: number;
    height?: number;
    sof?: number;
    app?: number[][];
    trailer?: number[];
    eoi?: boolean;
  } = {},
): Uint8Array {
  const { width = 2, height = 2, sof = 0xc0, app = [], trailer = [], eoi = true } = options;
  const ascii = (text: string) => Array.from(new TextEncoder().encode(text));
  return Uint8Array.from([
    0xff,
    0xd8,
    ...segment(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...app.flat(),
    ...segment(0xdb, [0, ...new Array<number>(64).fill(1)]),
    ...segment(sof, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]),
    ...segment(0xc4, [0, ...new Array<number>(16).fill(0).map((_, i) => (i === 0 ? 1 : 0)), 0]),
    ...segment(0xda, [1, 1, 0, 0, 63, 0]),
    0x12,
    0x34,
    0xff,
    0x00,
    0x56,
    0xff,
    0xd0,
    0x78,
    ...(eoi ? [0xff, 0xd9] : []),
    ...trailer,
  ]);
}
export async function staged(
  bytes = syntheticPdf(),
  name = 'Syntetický doklad.pdf',
  tenant = scope(),
  who = actor,
) {
  const u = await startUpload(tenant, who, {
    clientUploadId: crypto.randomUUID(),
    name,
    size: bytes.length,
    sha256: await hash(bytes),
  });
  for (let i = 0; i < Math.ceil(bytes.length / PART_SIZE); i++) {
    const b = bytes.slice(i * PART_SIZE, (i + 1) * PART_SIZE);
    await putPart(
      tenant,
      env.FILES,
      who,
      { uploadId: u.uploadId, part: i, sha256: await hash(b) },
      b,
    );
  }
  return u;
}
export async function published(name = 'Syntetický doklad.pdf') {
  const u = await staged(undefined, name);
  await finalizeUpload(scope(), env.FILES, actor, u.uploadId);
  const id = await proposeDocuments(scope(), actor, {
    reason: 'Připojit doklad',
    operations: [{ kind: 'link_document', uploadId: u.uploadId, transactionId: 'tx1' }],
  });
  await decideApproved(scope(), id, 'owner', 'apply');
  const row = await env.DB.prepare(
    'SELECT id,document_id FROM document_links WHERE transaction_id=?1',
  )
    .bind('tx1')
    .first<{ id: string; document_id: string }>();
  return { upload: u, id, linkId: row!.id, documentId: row!.document_id };
}
async function cookie(user = 'owner') {
  const token = 'browser-' + crypto.randomUUID();
  await sql(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,'2999-01-01')",
    await sha256Hex(token),
    user,
  );
  return '__Host-session=' + token;
}
const target = { ...env, APP_LIMITER: { limit: async () => ({ success: true }) } };
async function request(path: string, init: RequestInit = {}) {
  return app.request('https://app.test' + path, init, target);
}
beforeEach(async () => {
  for (const table of [
    'document_grants',
    'document_links',
    'document_expectations',
    'document_intakes',
    'documents',
    'document_parts',
    'document_uploads',
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
    'statements',
    'rules',
    'categories',
    'accounts',
    'persons',
    'memberships',
    'sessions',
    'mcp_connections',
    'tenants',
    'users',
  ])
    await sql(`DELETE FROM ${table}`);
  const objects = await env.FILES.list({ prefix: 'document-' });
  if (objects.objects.length) await env.FILES.delete(objects.objects.map((o) => o.key));
  await sql(
    "INSERT INTO users(id,email) VALUES('owner','owner@example.com'),('guest','guest@example.com')",
  );
  await sql("INSERT INTO tenants(id,name) VALUES('t1','Rodina A'),('t2','Rodina B')");
  await sql(
    `INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL),('t1','guest','guest','["documents"]'),('t2','owner','owner',NULL)`,
  );
  await sql(
    "INSERT INTO accounts(id,tenant_id,name,number,bank_code) VALUES('a1','t1','Syntetický účet','000000-1111111111','0000'),('a2','t2','Jiná rodina','000000-2222222222','0000')",
  );
  await sql(
    "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,counterparty_name,counterparty_account,vs) VALUES('tx1','t1','a1','d1','2026-03-01',-12345,'CZK','Testovací obchod','000000-3333333333/0000','123'),('tx2','t1','a1','d2','2026-03-02',-5000,'CZK','Jiný obchod',NULL,NULL),('foreign','t2','a2','df','2026-03-01',-12345,'CZK','Cizí obchod',NULL,NULL)",
  );
});
describe('document format and bounded I/O', () => {
  it('validates actual PDF/PNG structure and refuses MIME-only, active and polyglot payloads', async () => {
    expect(await detect(syntheticPdf())).toBe('application/pdf');
    expect(await detect(await syntheticPng())).toBe('image/png');
    for (const bytes of [
      new TextEncoder().encode('<svg onload="x"/>'),
      new TextEncoder().encode('%PDF-1.4\nfake\n%%EOF'),
      syntheticPdf('% /JavaScript (x)\n'),
      syntheticPdf('% <script>alert(1)</script>\n'),
      new Uint8Array([...(await syntheticPng()), 60, 115, 118, 103, 62]),
      await syntheticPng(9999, 9999),
      syntheticPdf('% /J#53 (x)\n'),
      syntheticPdf('', '', ' /X (>> stream\n) /Annots [] /Y (endstream)'),
      syntheticPdf('', '', ' /X (a\\) >> stream\n) /J#53 (endstream)'),
    ])
      await expect(detect(bytes)).rejects.toThrow();
    // Data proudu (komprimovaná fotka, písmo) obsahují náhodné bajty jako „#1b“ nebo „/AP“.
    expect(await detect(syntheticPdf('', 'x#1b/AP /JS #EA\u0010y'))).toBe('application/pdf');
    const png = await syntheticPng();
    png[35] = png[35]! ^ 1;
    await expect(detect(png)).rejects.toThrow();
    expect(() => filename('..\\evil.html')).toThrow();
    expect(() => filename('x\r\nX-Header: y')).toThrow();
    const value = disposition('Doklad<script>.html', 'application/pdf');
    expect(value).toContain('attachment;');
    expect(value).toContain('.pdf');
    expect(value).not.toContain('.html');
    expect(value).not.toContain('<');
  });
  it('accepts structurally valid phone JPEG photos and refuses active, truncated or appended payloads', async () => {
    const ascii = (text: string) => Array.from(new TextEncoder().encode(text));
    expect(await detect(syntheticJpeg())).toBe('image/jpeg');
    expect(
      await detect(
        syntheticJpeg({
          width: 4032,
          height: 3024,
          sof: 0xc2,
          app: [segment(0xe1, [...ascii('Exif'), 0, 0, 1, 2, 3]), segment(0xe2, ascii('MPF\0'))],
          trailer: Array.from(syntheticJpeg()),
        }),
      ),
    ).toBe('image/jpeg');
    for (const bytes of [
      syntheticJpeg({ app: [segment(0xfe, ascii('<script>alert(1)</script>'))] }),
      syntheticJpeg({ app: [segment(0xe1, ascii('<svg onload=x>'))] }),
      syntheticJpeg({ eoi: false }),
      syntheticJpeg({ sof: 0xc3 }),
      syntheticJpeg({ width: 9000, height: 9000 }),
      syntheticJpeg({ trailer: ascii('PK\u0003\u0004zip') }),
      syntheticJpeg({ trailer: ascii('<html>') }),
      syntheticJpeg().slice(0, 30),
    ])
      await expect(detect(bytes)).rejects.toThrow();
    expect(disposition('Účtenka.HEIC.jpeg', 'image/jpeg')).toContain('.jpg');
    expect(disposition('Účtenka', 'image/jpeg')).toContain('filename="doklad.jpg"');
  });
  it('preserves an allowed astral Unicode character at the download filename boundary', () => {
    const name = 'a'.repeat(159) + String.fromCodePoint(0x10400) + '.pdf';
    expect(filename(name)).toBe(name);
    const header = disposition(name, 'application/pdf');
    expect(header.startsWith('attachment;')).toBe(true);
    const encoded = header.split("filename*=UTF-8''")[1]!;
    expect(decodeURIComponent(encoded)).toBe(name);
    expect(new Headers({ 'Content-Disposition': header }).get('Content-Disposition')).toBe(header);
  });
  it('rejects annotation appearance streams before starting the PDF parser', async () => {
    const appearance = 'q\n' + '0 0 m 1 1 l S\n'.repeat(2048) + 'Q\n';
    const compressed = new Uint8Array(
      await new Response(
        new Blob([appearance]).stream().pipeThrough(new CompressionStream('deflate')),
      ).arrayBuffer(),
    );
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Annots [5 0 R] >>',
      '<< /Length 0 >>\nstream\n\nendstream',
      '<< /Type /Annot /Subtype /FreeText /Rect [0 0 100 100] /Contents (Synthetic note) /DA (/Helv 12 Tf 0 g) /AP << /N 6 0 R >> >>',
      `<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n${String.fromCharCode(...compressed)}\nendstream`,
    ];
    let body = '%PDF-1.4\n';
    const offsets = [0];
    for (const [i, object] of objects.entries()) {
      offsets.push(body.length);
      body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    }
    const xref = body.length;
    body += `xref\n0 7\n0000000000 65535 f \n${offsets
      .slice(1)
      .map((n) => n.toString().padStart(10, '0') + ' 00000 n \n')
      .join('')}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = Uint8Array.from(body, (c) => c.charCodeAt(0));
    expect(bytes.length).toBeLessThan(2048);
    expect(appearance.length).toBeGreaterThan(20000);
    const document = await pdfParser.getDocumentProxy(new Uint8Array(bytes));
    try {
      const page = await document.getPage(1);
      const annotations = await page.getAnnotations();
      expect(annotations).toHaveLength(1);
      expect(annotations[0]!.subtype).toBe('FreeText');
    } finally {
      await document.cleanup();
    }
    const parser = vi.spyOn(pdfParser, 'getDocumentProxy');
    try {
      await expect(detect(bytes)).rejects.toThrow();
      for (const token of ['Annots', 'Annot', 'AP', 'AcroForm', 'EmbeddedFiles', 'EF', 'Filespec'])
        await expect(detect(syntheticPdf(`% /${token}\n`))).rejects.toThrow();
      expect(parser).not.toHaveBeenCalled();
    } finally {
      parser.mockRestore();
    }
  });
  it('limits actual streamed bodies even with absent or forged content length', async () => {
    for (const length of [undefined, '1']) {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(8));
          c.enqueue(new Uint8Array(8));
          c.close();
        },
      });
      await expect(
        boundedBody(
          new Request('https://app.test', {
            method: 'POST',
            headers: length ? { 'content-length': length } : {},
            body,
          }),
          12,
        ),
      ).rejects.toThrow('velký');
    }
    await expect(
      startUpload(scope(), actor, {
        clientUploadId: 'big',
        name: 'x.pdf',
        size: FILE_LIMIT + 1,
        sha256: 'a'.repeat(64),
      }),
    ).rejects.toThrow();
  });
});
describe('upload sessions and immutable publication', () => {
  it('keeps staging private, verifies hash, publishes atomically, downloads, unlinks and undoes without reviving grants', async () => {
    const p = await published();
    expect((await listDocuments(scope('guest', ['documents']))).items).toHaveLength(1);
    const guest = { userId: 'guest' },
      g = await createGrant(scope('guest', ['documents']), guest, p.linkId),
      token = g.downloadUrl.split('/').at(-1)!;
    const response = await download(scope('guest', ['documents']), env.FILES, guest, token);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(syntheticPdf());
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    const unlink = await proposeDocuments(scope(), actor, {
      reason: 'Odebrat chybnou vazbu',
      operations: [{ kind: 'unlink_document', linkId: p.linkId }],
    });
    await decideApproved(scope(), unlink, 'owner', 'apply');
    expect((await download(scope('guest', ['documents']), env.FILES, guest, token)).status).toBe(
      404,
    );
    await decideApproved(scope(), unlink, 'owner', 'revert');
    expect((await download(scope('guest', ['documents']), env.FILES, guest, token)).status).toBe(
      404,
    );
    const fresh = await createGrant(scope('guest', ['documents']), guest, p.linkId);
    expect(
      (
        await download(
          scope('guest', ['documents']),
          env.FILES,
          guest,
          fresh.downloadUrl.split('/').at(-1)!,
        )
      ).status,
    ).toBe(200);
    expect(await count('documents')).toBe(1);
    expect(await env.FILES.head(objectKey(scope(), p.upload.sha256))).not.toBeNull();
  });
  it('publishes and downloads a phone JPEG photo as an attachment', async () => {
    const bytes = syntheticJpeg({ width: 3024, height: 4032 });
    const u = await staged(bytes, 'Účtenka z obchodu.jpg');
    const done = await finalizeUpload(scope(), env.FILES, actor, u.uploadId);
    expect(done.detectedType).toBe('image/jpeg');
    const id = await proposeDocuments(scope(), actor, {
      reason: 'Připojit účtenku',
      operations: [{ kind: 'link_document', uploadId: u.uploadId, transactionId: 'tx1' }],
    });
    await decideApproved(scope(), id, 'owner', 'apply');
    const link = await env.DB.prepare('SELECT id FROM document_links WHERE transaction_id=?1')
      .bind('tx1')
      .first<string>('id');
    const g = await createGrant(scope(), actor, link!);
    const response = await download(scope(), env.FILES, actor, g.downloadUrl.split('/').at(-1)!);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(response.headers.get('content-disposition')).toContain('.jpg');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });
  it('rebuilds document tables for JPEG without losing rows or breaking dependent keys', async () => {
    const p = await published();
    await sql(
      "INSERT INTO document_intakes(id,tenant_id,sha256,upload_id,document_id,origin) VALUES('in1','t1',?1,?2,?3,'ui')",
      p.upload.sha256,
      p.upload.uploadId,
      p.documentId,
    );
    const before = await env.DB.batch([
      env.DB.prepare('SELECT * FROM document_uploads ORDER BY id'),
      env.DB.prepare('SELECT * FROM documents ORDER BY id'),
      env.DB.prepare('SELECT * FROM document_links ORDER BY id'),
      env.DB.prepare('SELECT * FROM document_intakes ORDER BY id'),
    ]);
    const migration = env.TEST_MIGRATIONS.find((m) => m.name === '0044_document_jpeg.sql')!;
    await env.DB.batch(migration.queries.map((q) => env.DB.prepare(q)));
    const after = await env.DB.batch([
      env.DB.prepare('SELECT * FROM document_uploads ORDER BY id'),
      env.DB.prepare('SELECT * FROM documents ORDER BY id'),
      env.DB.prepare('SELECT * FROM document_links ORDER BY id'),
      env.DB.prepare('SELECT * FROM document_intakes ORDER BY id'),
    ]);
    expect(after.map((r) => r.results)).toEqual(before.map((r) => r.results));
    expect((await env.DB.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
    const objects = await env.DB.prepare(
      "SELECT type,name FROM sqlite_master WHERE tbl_name IN ('document_uploads','documents','document_intakes') AND type IN ('index','trigger') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all();
    expect(objects.results.map((o) => o.name)).toEqual(
      expect.arrayContaining([
        'document_email_upload',
        'document_immutable',
        'document_intake_verified',
        'document_upload_quota',
        'document_uploads_quota',
        'document_verified',
      ]),
    );
    await expect(sql("UPDATE documents SET name='x' WHERE id=?1", p.documentId)).rejects.toThrow(
      'immutable document',
    );
    await expect(
      sql(
        "INSERT INTO document_intakes(id,tenant_id,sha256,upload_id,document_id,origin) VALUES('in2','t1',?1,'missing',?2,'ui')",
        'f'.repeat(64),
        p.documentId,
      ),
    ).rejects.toThrow('document intake not verified');
  });
  it('undoes the first document insert/link and preserves R2, but respects later link dependencies', async () => {
    const p = await published();
    await decideApproved(scope(), p.id, 'owner', 'revert');
    expect(await count('documents')).toBe(0);
    expect(await count('document_links')).toBe(0);
    expect(await env.FILES.head(objectKey(scope(), p.upload.sha256))).not.toBeNull();
    const first = await proposeDocuments(scope(), actor, {
      reason: 'Nová vazba',
      operations: [{ kind: 'link_document', uploadId: p.upload.uploadId, transactionId: 'tx1' }],
    });
    await decideApproved(scope(), first, 'owner', 'apply');
    const second = await proposeDocuments(scope(), actor, {
      reason: 'Další pohyb',
      operations: [{ kind: 'link_document', uploadId: p.upload.uploadId, transactionId: 'tx2' }],
    });
    await decideApproved(scope(), second, 'owner', 'apply');
    const before = await count('audit_log');
    await expect(decideApproved(scope(), first, 'owner', 'revert')).rejects.toThrow();
    expect(await count('audit_log')).toBe(before);
    expect(await count('document_links')).toBe(2);
  });
  it('replays the same upload/part/finalize and deduplicates concurrent approved publication', async () => {
    const bytes = syntheticPdf(),
      params = {
        clientUploadId: 'same',
        name: 'A.pdf',
        size: bytes.length,
        sha256: await hash(bytes),
      };
    const u = await startUpload(scope(), actor, params);
    expect((await startUpload(scope(), actor, params)).uploadId).toBe(u.uploadId);
    await expect(startUpload(scope(), actor, { ...params, name: 'B.pdf' })).rejects.toThrow();
    const part = { uploadId: u.uploadId, part: 0, sha256: params.sha256 };
    const sent = await Promise.allSettled([
      putPart(scope(), env.FILES, actor, part, bytes),
      putPart(scope(), env.FILES, actor, part, bytes),
    ]);
    expect(sent.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await count('document_parts')).toBe(1);
    await finalizeUpload(scope(), env.FILES, actor, u.uploadId);
    expect((await finalizeUpload(scope(), env.FILES, actor, u.uploadId)).state).toBe('verified');
    expect((await listDocuments(scope())).items).toEqual([]);
    const proposal = () =>
      proposeDocuments(scope(), actor, {
        reason: 'Vazba',
        operations: [{ kind: 'link_document', uploadId: u.uploadId, transactionId: 'tx1' }],
      });
    const a = await proposal(),
      b = await proposal();
    const applied = await Promise.allSettled([
      decideApproved(scope(), a, 'owner', 'apply'),
      decideApproved(scope(), b, 'owner', 'apply'),
    ]);
    expect(applied.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await count('documents')).toBe(1);
    expect(await count('document_links')).toBe(1);
  });
  it('accepts multiple bounded chunks and checks exact hashes and tenant-separated duplicates', async () => {
    const bytes = syntheticPdf('%' + 'x'.repeat(PART_SIZE * 2) + '\n');
    const u = await staged(bytes);
    expect(u.size).toBeGreaterThan(PART_SIZE * 2);
    expect((await uploadStatus(scope(), actor, u.uploadId)).nextPart).toBe(3);
    await finalizeUpload(scope(), env.FILES, actor, u.uploadId);
    const last = bytes.slice(PART_SIZE * 2);
    await expect(
      putPart(
        scope(),
        env.FILES,
        actor,
        { uploadId: u.uploadId, part: 2, sha256: 'f'.repeat(64) },
        last,
      ),
    ).rejects.toThrow();
    const foreignScope = scope('owner', null, 't2'),
      other = await staged(bytes, 'Jiný název.pdf', foreignScope);
    const a = await finalizeUpload(scope(), env.FILES, actor, u.uploadId),
      b = await finalizeUpload(foreignScope, env.FILES, actor, other.uploadId);
    expect(a.documentId).not.toBe(b.documentId);
    expect(await env.FILES.head(objectKey(scope(), a.sha256))).not.toBeNull();
    expect(await env.FILES.head(objectKey(foreignScope, b.sha256))).not.toBeNull();
  });
  it('handles R2 failure before write and D1 failure after the immutable object without publishing', async () => {
    const u = await staged();
    const fail = {
      get: env.FILES.get.bind(env.FILES),
      put: async () => {
        throw new Error('injected R2 failure');
      },
    } as unknown as R2Bucket;
    await expect(finalizeUpload(scope(), fail, actor, u.uploadId)).rejects.toThrow('injected');
    expect((await uploadStatus(scope(), actor, u.uploadId)).state).toBe('uploading');
    await sql(
      "CREATE TRIGGER test_fail_verify BEFORE UPDATE OF state ON document_uploads WHEN NEW.state='verified' BEGIN SELECT RAISE(ABORT,'injected D1 failure'); END",
    );
    try {
      await expect(finalizeUpload(scope(), env.FILES, actor, u.uploadId)).rejects.toThrow();
      expect(await env.FILES.head(objectKey(scope(), u.sha256))).not.toBeNull();
      expect(await count('documents')).toBe(0);
      expect((await listDocuments(scope('guest', ['documents']))).items).toEqual([]);
    } finally {
      await sql('DROP TRIGGER test_fail_verify');
    }
    expect((await finalizeUpload(scope(), env.FILES, actor, u.uploadId)).state).toBe('verified');
  });
  it('fences a delayed finalizer and cannot overwrite a mismatching preexisting object', async () => {
    const u = await staged();
    let release!: () => void, entered!: () => void;
    const arrived = new Promise<void>((r) => (entered = r)),
      wait = new Promise<void>((r) => (release = r));
    let first = true;
    const bucket = {
      get: async (key: string) => {
        if (first && key.startsWith('document-staging/')) {
          first = false;
          entered();
          await wait;
        }
        return env.FILES.get(key);
      },
      put: env.FILES.put.bind(env.FILES),
    } as unknown as R2Bucket;
    const delayed = finalizeUpload(scope(), bucket, actor, u.uploadId);
    await arrived;
    await sql("UPDATE document_uploads SET lease_until='2000-01-01' WHERE id=?1", u.uploadId);
    await expect(finalizeUpload(scope(), env.FILES, actor, u.uploadId)).rejects.toThrow(
      'jiný soubor',
    );
    vi.resetModules();
    const isolatedFinalizer = (await import('../src/documents/upload')).finalizeUpload;
    await isolatedFinalizer(scope(), env.FILES, actor, u.uploadId);
    release();
    await expect(delayed).rejects.toThrow();
    expect((await uploadStatus(scope(), actor, u.uploadId)).state).toBe('verified');
    const other = await staged(syntheticPdf('% another\n'));
    await env.FILES.put(objectKey(scope(), other.sha256), new Uint8Array([1, 2, 3]));
    await expect(finalizeUpload(scope(), env.FILES, actor, other.uploadId)).rejects.toThrow();
    expect((await uploadStatus(scope(), actor, other.uploadId)).state).toBe('uploading');
  });
  it('rechecks owner disabled/connection revocation after part upload and at final commit', async () => {
    await sql(
      `INSERT INTO mcp_connections(id,user_id,client_id,client_name,redirect_host,scopes) VALUES('upload-conn','owner','client','Klient','client.test','mcp:read mcp:write')`,
    );
    await sql(
      `INSERT INTO mcp_connection_households(connection_id,tenant_id,user_id,level) VALUES('upload-conn','t1','owner','apply')`,
    );
    const who = { userId: 'owner', connectionId: 'upload-conn' },
      u = await staged(undefined, undefined, scope(), who);
    await sql("UPDATE mcp_connections SET revoked_at='2026-01-01' WHERE id='upload-conn'");
    await expect(finalizeUpload(scope(), env.FILES, who, u.uploadId)).rejects.toThrow();
    await sql("UPDATE mcp_connections SET revoked_at=NULL WHERE id='upload-conn'");
    await sql("UPDATE users SET disabled=1 WHERE id='owner'");
    await expect(finalizeUpload(scope(), env.FILES, who, u.uploadId)).rejects.toThrow();
    await sql("UPDATE users SET disabled=0 WHERE id='owner'");
    const bucket = {
      get: env.FILES.get.bind(env.FILES),
      put: async (...args: Parameters<R2Bucket['put']>) => {
        const r = await env.FILES.put(...args);
        await sql("UPDATE mcp_connections SET revoked_at='2026-01-01' WHERE id='upload-conn'");
        return r;
      },
    } as unknown as R2Bucket;
    await expect(finalizeUpload(scope(), bucket, who, u.uploadId)).rejects.toThrow();
    expect(await count('documents')).toBe(0);
    expect(await env.FILES.head(objectKey(scope(), u.sha256))).not.toBeNull();
  });
  it('checks order, part size/hash, expiry, quotas and active owner at finalize', async () => {
    const u = await startUpload(scope(), actor, {
      clientUploadId: 'chunks',
      name: 'A.png',
      size: PART_SIZE + 1,
      sha256: 'a'.repeat(64),
    });
    const b = new Uint8Array([0]);
    await expect(
      putPart(
        scope(),
        env.FILES,
        actor,
        { uploadId: u.uploadId, part: 1, sha256: await hash(b) },
        b,
      ),
    ).rejects.toThrow();
    await expect(
      putPart(
        scope(),
        env.FILES,
        actor,
        { uploadId: u.uploadId, part: 0, sha256: await hash(b) },
        b,
      ),
    ).rejects.toThrow();
    const ready = await staged();
    await sql("UPDATE document_uploads SET expires_at='2000-01-01' WHERE id=?1", ready.uploadId);
    await expect(finalizeUpload(scope(), env.FILES, actor, ready.uploadId)).rejects.toThrow();
    const again = await staged();
    await sql("UPDATE memberships SET role='member' WHERE tenant_id='t1' AND user_id='owner'");
    await expect(finalizeUpload(scope(), env.FILES, actor, again.uploadId)).rejects.toThrow();
    await sql("UPDATE memberships SET role='owner' WHERE tenant_id='t1' AND user_id='owner'");
    for (let i = 0; i < 7; i++)
      await startUpload(scope(), actor, {
        clientUploadId: 'q' + i,
        name: 'A.pdf',
        size: 1,
        sha256: 'a'.repeat(64),
      });
    await expect(
      startUpload(scope(), actor, {
        clientUploadId: 'overflow',
        name: 'A.pdf',
        size: 1,
        sha256: 'a'.repeat(64),
      }),
    ).rejects.toThrow();
  });
});
describe('current authorization, explicit missing evidence and HTTP', () => {
  it('isolates tenants and limits guest DTOs while enforcing changes to membership/disabled/connection/expiry', async () => {
    const p = await published(),
      guestScope = scope('guest', ['documents']),
      guest = { userId: 'guest' };
    const item = (await listDocuments(guestScope)).items[0]!;
    expect(item).not.toHaveProperty('transactionId');
    expect(JSON.stringify(item)).not.toContain('Testovací obchod');
    await expect(missingDocuments(guestScope)).rejects.toThrow();
    await expect(listDocuments(guestScope, { transactionId: 'tx1' })).rejects.toThrow();
    await expect(
      proposeDocuments(scope(), actor, {
        reason: 'Cizí',
        operations: [
          { kind: 'link_document', uploadId: p.upload.uploadId, transactionId: 'foreign' },
        ],
      }),
    ).rejects.toThrow();
    expect((await listDocuments(scope('owner', null, 't2'))).items).toEqual([]);
    await expect(
      uploadStatus(scope('owner', null, 't2'), actor, p.upload.uploadId),
    ).rejects.toThrow();
    const grant = await createGrant(guestScope, guest, p.linkId),
      token = grant.downloadUrl.split('/').at(-1)!;
    await sql("UPDATE memberships SET modules='[]' WHERE user_id='guest'");
    await expect(download(guestScope, env.FILES, guest, token)).rejects.toThrow();
    await sql(`UPDATE memberships SET modules='["documents"]' WHERE user_id='guest'`);
    await sql("UPDATE users SET disabled=1 WHERE id='guest'");
    await expect(download(guestScope, env.FILES, guest, token)).rejects.toThrow();
    await sql("UPDATE users SET disabled=0 WHERE id='guest'");
    await sql("UPDATE document_grants SET expires_at='2000-01-01'");
    expect((await download(guestScope, env.FILES, guest, token)).status).toBe(404);
    await sql(
      `INSERT INTO mcp_connections(id,user_id,client_id,client_name,redirect_host,scopes) VALUES('conn','guest','client','Klient','client.test','mcp:read')`,
    );
    await sql(
      `INSERT INTO mcp_connection_households(connection_id,tenant_id,user_id,level) VALUES('conn','t1','guest','read')`,
    );
    const connGrant = await createGrant(guestScope, { ...guest, connectionId: 'conn' }, p.linkId);
    await sql("UPDATE mcp_connections SET revoked_at='2026-01-01' WHERE id='conn'");
    await expect(
      download(guestScope, env.FILES, guest, connGrant.downloadUrl.split('/').at(-1)!),
    ).rejects.toThrow();
  });
  it('reports only explicit expectations with bounded date/account filtering and preserves bank amounts', async () => {
    expect((await missingDocuments(scope())).items).toEqual([]);
    const id = await proposeDocuments(scope(), actor, {
      reason: 'Očekávání',
      operations: [
        { kind: 'expect_document', transactionId: 'tx1', expected: true, note: 'Účtenka' },
        { kind: 'expect_document', transactionId: 'tx2', expected: false, note: '' },
      ],
    });
    expect((await missingDocuments(scope())).items).toEqual([]);
    await decideApproved(scope(), id, 'owner', 'apply');
    expect((await missingDocuments(scope())).items).toHaveLength(1);
    expect((await missingDocuments(scope(), { from: '2026-03-02' })).items).toHaveLength(0);
    await published();
    expect((await missingDocuments(scope())).items).toHaveLength(0);
    expect((await missingDocuments(scope(), { missingOnly: false })).items[0]).toMatchObject({
      amountMinor: -12345,
      documentCount: 1,
    });
  });
  it('bounds HTTP upload before multipart parsing and checks missing-object and wrong-user downloads', async () => {
    const browser = await cookie();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await request('/t/t1/doklady/nahrat', {
      method: 'POST',
      headers: {
        cookie: browser,
        origin: 'https://app.test',
        'content-type': 'multipart/form-data; boundary=synthetic',
      },
      body: stream,
    });
    expect(result.status).toBe(409);
    expect(cancelled).toBe(true);
    expect(await count('document_uploads')).toBe(0);
    const p = await published(),
      grant = await createGrant(scope(), actor, p.linkId),
      token = grant.downloadUrl.split('/').at(-1)!;
    expect(
      (await download(scope('guest', ['documents']), env.FILES, { userId: 'guest' }, token)).status,
    ).toBe(404);
    await env.FILES.delete(objectKey(scope(), p.upload.sha256));
    expect((await download(scope(), env.FILES, actor, token)).status).toBe(503);
  });
  it('keeps full long notes accessible in named focusable cells and formats Prague expiry across DST', async () => {
    const note = 'Ž'.repeat(1000),
      browser = await cookie();
    const id = await proposeDocuments(scope(), actor, {
      reason: 'Dlouhá poznámka',
      operations: [{ kind: 'expect_document', transactionId: 'tx1', expected: true, note }],
    });
    const preview = await (
      await request('/t/t1/zmeny/' + id, { headers: { cookie: browser } })
    ).text();
    expect(preview).toContain(`aria-label="Po: Poznámka" tabindex="0">${note}</div>`);
    await decideApproved(scope(), id, 'owner', 'apply');
    const missing = await (
      await request('/t/t1/doklady/chybejici', { headers: { cookie: browser } })
    ).text();
    expect(missing).toContain(`aria-label="Poznámka k očekávání" tabindex="0">${note}</div>`);
    expect(formatDocumentExpiry('2026-01-15T12:00:00.000Z')).toContain('13:00:00');
    expect(formatDocumentExpiry('2026-07-15T12:00:00.000Z')).toContain('14:00:00');
    expect(formatDocumentExpiry('2026-01-15T12:00:00.000Z')).toBe('15. 01. 2026 13:00:00');
  });
  it('splits the overview into documents to pair and paired documents with their payment', async () => {
    const owner = await cookie(),
      guest = await cookie('guest');
    await published('Spárovaná faktura.pdf');
    const waiting = await staged(syntheticPdf('% jiny'), 'Čekající účtenka.pdf');
    await finalizeUpload(scope(), env.FILES, actor, waiting.uploadId);
    const html = await (await request('/t/t1/doklady', { headers: { cookie: owner } })).text();
    const pending = html.slice(
      html.indexOf('id="ke-sparovani"'),
      html.indexOf('id="doc-sparovane"'),
    );
    expect(pending).toContain('Čekající účtenka.pdf');
    expect(pending).not.toContain('Spárovaná faktura.pdf');
    const paired = html.slice(html.indexOf('id="doc-sparovane"'));
    expect(paired).toContain('Spárovaná faktura.pdf');
    expect(paired).toContain('Testovací obchod');
    expect(paired).toContain('123,45');
    const guestHtml = await (await request('/t/t1/doklady', { headers: { cookie: guest } })).text();
    expect(guestHtml).toContain('Spárovaná faktura.pdf');
    expect(guestHtml).not.toContain('Ke spárování');
    expect(guestHtml).not.toContain('Čekající účtenka.pdf');
  });
  it('uploads several documents at once and sums script batches into one message', async () => {
    const owner = await cookie(),
      headers = { cookie: owner, origin: 'https://app.test' };
    const page = await (await request('/t/t1/doklady', { headers: { cookie: owner } })).text();
    expect(page).toContain('data-upload data-upload-files="1"');
    expect(page).toContain(' multiple required');
    expect(page).toContain('/assets/upload.js');
    const form = new FormData();
    form.append('file', new File([syntheticPdf('% a')], 'a.pdf', { type: 'application/pdf' }));
    form.append('file', new File([syntheticJpeg()], 'b.jpg', { type: 'image/jpeg' }));
    form.append('file', new File([new TextEncoder().encode('x')], 'c.txt', { type: 'text/plain' }));
    const plain = await request('/t/t1/doklady/nahrat', { method: 'POST', headers, body: form });
    expect(plain.status).toBe(303);
    expect(await count('document_uploads')).toBe(3);
    expect(
      (
        await env.DB.prepare(
          "SELECT count(*) AS n FROM document_uploads WHERE state = 'verified'",
        ).first<{ n: number }>()
      )?.n,
    ).toBe(2);
    const flash = plain.headers.get('set-cookie')!.split(';')[0]!;
    const shown = await (
      await request('/t/t1/doklady', { headers: { cookie: `${owner}; ${flash}` } })
    ).text();
    expect(shown).toContain('Nahráno dokladů: 2.');
    expect(shown).toContain('Nenahráno 1');
    expect(shown).toContain('c.txt');
    const one = (name: string, bytes: Uint8Array) => {
      const f = new FormData();
      f.append('file', new File([bytes], name, { type: 'application/pdf' }));
      return f;
    };
    const first = await request('/t/t1/doklady/nahrat', {
      method: 'POST',
      headers: { ...headers, accept: 'application/json', 'x-upload-batch': 'first' },
      body: one('d.pdf', syntheticPdf('% d')),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    const next = await request('/t/t1/doklady/nahrat', {
      method: 'POST',
      headers: {
        ...headers,
        cookie: `${owner}; ${first.headers.get('set-cookie')!.split(';')[0]}`,
        accept: 'application/json',
        'x-upload-batch': 'next',
      },
      body: one('e.pdf', new TextEncoder().encode('neplatné')),
    });
    expect(await next.json()).toEqual({ ok: true });
    const summary = await (
      await request('/t/t1/doklady', {
        headers: { cookie: `${owner}; ${next.headers.get('set-cookie')!.split(';')[0]}` },
      })
    ).text();
    expect(summary).toContain('Nahráno dokladů: 1.');
    expect(summary).toContain('Nenahráno 1');
    expect(summary).toContain('e.pdf');
  });
  it('protects SSR upload with CSRF and body limit and renders escaped owner review and safe guest entry', async () => {
    const owner = await cookie(),
      guest = await cookie('guest');
    const form = new FormData();
    form.append('file', new File([syntheticPdf()], 'Doklad<script>.html', { type: 'text/html' }));
    expect(
      (
        await request('/t/t1/doklady/nahrat', {
          method: 'POST',
          headers: { cookie: owner, origin: 'https://evil.test' },
          body: form,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request('/t/t1/doklady/nahrat', {
          method: 'POST',
          headers: { cookie: owner, origin: 'https://app.test' },
          body: form,
        })
      ).status,
    ).toBe(303);
    const stagedId = await env.DB.prepare('SELECT id FROM document_uploads').first<string>('id');
    const proposal = await request('/t/t1/doklady/navrh', {
      method: 'POST',
      headers: {
        cookie: owner,
        origin: 'https://app.test',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        kind: 'link_document',
        uploadId: stagedId!,
        transactionId: 'tx1',
      }),
    });
    expect(proposal.status).toBe(303);
    const html = await (
      await request(proposal.headers.get('location')!, { headers: { cookie: owner } })
    ).text();
    expect(html).toContain('Vazba dokladu na pohyb');
    expect(html).toContain('123,45 CZK');
    expect(html).toContain('Testovací obchod');
    expect(html).toContain('Doklad&#60;script&#62;.html');
    expect(html).not.toContain('<script>');
    const home = await request('/t/t1/', { headers: { cookie: guest } });
    expect(home.status).toBe(302);
    expect(home.headers.get('location')).toBe('/t/t1/doklady');
    const guestHtml = await (await request('/t/t1/doklady', { headers: { cookie: guest } })).text();
    expect(guestHtml).not.toContain('Testovací obchod');
    expect(guestHtml).not.toContain('Nahrát originál');
    expect((await request('/t/t1/doklady/chybejici', { headers: { cookie: guest } })).status).toBe(
      403,
    );
  });
});
