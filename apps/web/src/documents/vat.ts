import { sha256Hex } from '../crypto';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import type { TenantScope } from '../tenancy';
import { objectKey } from './upload';

export type TaxDirection = 'received' | 'issued';
export type TaxRegime = 'domestic' | 'reverse_charge' | 'foreign_service';
export const TAX_RATES = ['21', '12', '0'] as const;
export type TaxRate = (typeof TAX_RATES)[number];
export const VAT_ID = '^[A-Z]{2}[0-9A-Z]{2,12}$';
export const TAX_COLUMNS =
  'id,document_id,direction,regime,counterparty_name,counterparty_vat_id,document_number,taxable_on,business_share,note';
export const TAX_LINE_COLUMNS = 'id,tax_id,position,rate,base,vat';
/**
 * Hranice 10 000 Kč včetně daně pro oddíly A.4/A.5 a B.2/B.3 kontrolního hlášení je z pokynů Finanční správy
 * k tiskopisu, ne ze zákona; zařazení je proto jen orientační podklad pro účetního.
 */
export const KH_THRESHOLD_MINOR = 1_000_000;
/** Nejvýš tolik dokladů v jednom podkladu; víc = zúžit období. */
export const MAX_REPORT_DOCUMENTS = 1000;
/** Výsledek drží Worker celý v paměti (limit 128 MiB) vedle jednoho originálu a režie. */
export const MAX_ZIP_BYTES = 64 * 1024 * 1024;

export const DIRECTION_LABELS: Record<TaxDirection, string> = {
  received: 'přijaté plnění',
  issued: 'uskutečněné plnění',
};
export const REGIME_LABELS: Record<TaxRegime, string> = {
  domestic: 'tuzemsko',
  reverse_charge: 'přenesená daňová povinnost',
  foreign_service: 'služba se zahraničím',
};
export const RATE_LABELS: Record<TaxRate, string> = {
  '21': 'základní 21 %',
  '12': 'snížená 12 %',
  '0': 'bez daně',
};

export const taxId = async (scope: TenantScope, documentId: string) =>
  'tax-' + (await sha256Hex(scope.tenantId + ':' + documentId));

export function requireTaxReader(scope: TenantScope) {
  scope.require('documents', 'read');
  if (scope.membership.role !== 'owner')
    throw new ToolError('Podklad k DPH vidí jen vlastník domácnosti.');
}

export type TaxLine = { rate: TaxRate; base: number; vat: number; deductible: number | null };
export type TaxDocument = {
  documentId: string;
  name: string;
  sha256: string;
  size: number;
  mime: string;
  direction: TaxDirection;
  regime: TaxRegime;
  counterpartyName: string | null;
  counterpartyVatId: string | null;
  documentNumber: string | null;
  taxableOn: string;
  businessShare: number;
  note: string | null;
  lines: TaxLine[];
  base: number;
  vat: number;
  /** Orientační oddíl kontrolního hlášení jen pro tuzemský režim; jinak posoudí účetní. */
  section: 'A.4' | 'A.5' | 'B.2' | 'B.3' | null;
  issues: string[];
};

/** Podíl daně k odpočtu v haléřích, zaokrouhlený na nejbližší haléř (polovina od nuly). */
export const shareOf = (vat: number, share: number) =>
  Math.sign(vat) * Math.round((Math.abs(vat) * share) / 100);

export function validPeriod(from: string | undefined, to: string | undefined) {
  if (!from || !to || !calendarDate(from) || !calendarDate(to) || to < from)
    throw new ToolError('Zadejte období od–do platnými daty.');
  if (Date.parse(to) - Date.parse(from) > 366 * 86400000)
    throw new ToolError('Období podkladu může mít nejvýš rok.');
  return { from, to };
}

/**
 * Doklady s daňovými údaji a DUZP v období (jen doklady s aktivní vazbou, jako ostatní seznamy dokladů).
 * Částky jsou v haléřích, jak je zadal vlastník; nic se nepřepočítává ani nedopočítává.
 */
export async function vatDocuments(
  scope: TenantScope,
  period: { from: string; to: string },
): Promise<TaxDocument[]> {
  requireTaxReader(scope);
  const { from, to } = validPeriod(period.from, period.to);
  const docs = await scope
    .prepare(
      `SELECT t.id AS taxId,t.document_id AS documentId,d.name,d.sha256,d.size,d.mime,t.direction,t.regime,
        t.counterparty_name AS counterpartyName,t.counterparty_vat_id AS counterpartyVatId,
        t.document_number AS documentNumber,t.taxable_on AS taxableOn,t.business_share AS businessShare,t.note
       FROM document_tax t JOIN documents d ON d.tenant_id=t.tenant_id AND d.id=t.document_id
       WHERE t.tenant_id=?1 AND t.taxable_on BETWEEN ?2 AND ?3
        AND EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=t.tenant_id AND l.document_id=t.document_id AND l.active=1)
       ORDER BY t.taxable_on,t.document_id LIMIT ?4`,
      from,
      to,
      MAX_REPORT_DOCUMENTS + 1,
    )
    .all<Omit<TaxDocument, 'lines' | 'base' | 'vat' | 'section' | 'issues'> & { taxId: string }>();
  if (docs.results.length > MAX_REPORT_DOCUMENTS)
    throw new ToolError(`V období je víc než ${MAX_REPORT_DOCUMENTS} dokladů; zkraťte ho.`);
  const lines = await scope
    .prepare(
      `SELECT l.tax_id AS taxId,l.rate,l.base,l.vat FROM document_tax_lines l
       JOIN document_tax t ON t.tenant_id=l.tenant_id AND t.id=l.tax_id
       WHERE l.tenant_id=?1 AND t.taxable_on BETWEEN ?2 AND ?3 ORDER BY l.tax_id,l.position`,
      from,
      to,
    )
    .all<{ taxId: string; rate: TaxRate; base: number; vat: number }>();
  const byTax = new Map<string, typeof lines.results>();
  for (const l of lines.results) byTax.set(l.taxId, [...(byTax.get(l.taxId) ?? []), l]);
  return docs.results.map(({ taxId: id, ...d }) => {
    const own = (byTax.get(id) ?? []).map((l) => ({
      rate: l.rate,
      base: l.base,
      vat: l.vat,
      deductible: d.direction === 'received' ? shareOf(l.vat, d.businessShare) : null,
    }));
    const base = own.reduce((s, l) => s + l.base, 0),
      vat = own.reduce((s, l) => s + l.vat, 0);
    const domestic = d.regime === 'domestic',
      over = base + vat > KH_THRESHOLD_MINOR;
    const section = !domestic
      ? null
      : d.direction === 'received'
        ? over
          ? 'B.2'
          : 'B.3'
        : over
          ? 'A.4'
          : 'A.5';
    const issues: string[] = [];
    if (!d.documentNumber) issues.push('chybí evidenční číslo dokladu');
    if ((section === 'B.2' || section === 'A.4' || !domestic) && !d.counterpartyVatId)
      issues.push('chybí DIČ protistrany');
    for (const l of own)
      if (l.rate !== '0' && Math.abs(Math.round((l.base * Number(l.rate)) / 100) - l.vat) > 100)
        issues.push(`daň ${l.rate} % nesedí na základ (rozdíl nad 1 Kč)`);
    return { ...d, lines: own, base, vat, section, issues };
  });
}

export type VatSummaryRow = {
  direction: TaxDirection;
  regime: TaxRegime;
  rate: TaxRate;
  base: number;
  vat: number;
  deductible: number | null;
  documents: number;
};

export function summarize(docs: TaxDocument[]): VatSummaryRow[] {
  const rows = new Map<string, VatSummaryRow>();
  for (const d of docs)
    for (const l of d.lines) {
      const key = `${d.direction}|${d.regime}|${l.rate}`;
      const row = rows.get(key) ?? {
        direction: d.direction,
        regime: d.regime,
        rate: l.rate,
        base: 0,
        vat: 0,
        deductible: d.direction === 'received' ? 0 : null,
        documents: 0,
      };
      row.base += l.base;
      row.vat += l.vat;
      if (row.deductible !== null) row.deductible += l.deductible ?? 0;
      row.documents += 1;
      rows.set(key, row);
    }
  return [...rows.values()].sort((a, b) =>
    `${a.direction}${a.regime}${TAX_RATES.indexOf(a.rate)}`.localeCompare(
      `${b.direction}${b.regime}${TAX_RATES.indexOf(b.rate)}`,
    ),
  );
}

/** MCP výstup: bez DIČ (u fyzické osoby z něj jde poznat rodné číslo) a bez interních klíčů. */
export async function vatReport(scope: TenantScope, period: { from?: string; to?: string }) {
  const docs = await vatDocuments(scope, validPeriod(period.from, period.to));
  return {
    from: period.from,
    to: period.to,
    currency: 'CZK',
    note: 'Podklad pro účetního, ne daňové přiznání ani kontrolní hlášení. Oddíl KH je orientační podle hranice 10 000 Kč včetně daně.',
    summary: summarize(docs).map((r) => ({
      direction: r.direction,
      regime: r.regime,
      rate: r.rate,
      baseMinor: r.base,
      vatMinor: r.vat,
      deductibleMinor: r.deductible,
      lines: r.documents,
    })),
    documents: docs.map((d) => ({
      documentId: d.documentId,
      name: d.name,
      direction: d.direction,
      regime: d.regime,
      counterpartyName: d.counterpartyName,
      vatIdPresent: d.counterpartyVatId !== null,
      documentNumber: d.documentNumber,
      taxableOn: d.taxableOn,
      businessShare: d.businessShare,
      section: d.section,
      baseMinor: d.base,
      vatMinor: d.vat,
      lines: d.lines.map((l) => ({
        rate: l.rate,
        baseMinor: l.base,
        vatMinor: l.vat,
        deductibleMinor: l.deductible,
      })),
      issues: d.issues,
    })),
  };
}

const money = (minor: number) => {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')}`;
};
/** Peněžní hodnota z `money()` je důvěryhodné číslo; ochrana proti vzorcům jen u textu od uživatele. */
class Num {
  constructor(readonly text: string) {}
}
const cell = (value: string | number | Num | null) => {
  if (value instanceof Num) return value.text;
  let s = value === null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s) && typeof value === 'string') s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

/** Název souboru v ZIP; stejný název je i ve sloupci CSV, aby účetní dohledal originál. */
export function zipNames(docs: TaxDocument[]): Map<string, string> {
  const names = new Map<string, string>(),
    used = new Set<string>();
  const ext: Record<string, string> = {
    'application/pdf': 'pdf',
    'image/png': 'png',
    'image/jpeg': 'jpg',
  };
  for (const d of docs) {
    if (names.has(d.documentId)) continue;
    const stem = `${d.taxableOn}_${d.documentNumber ?? d.name.replace(/\.[^.]*$/, '')}`
      .normalize('NFC')
      .replace(/[^\p{L}\p{N}._-]+/gu, '_')
      .slice(0, 80);
    let name = `${stem}.${ext[d.mime] ?? 'bin'}`;
    for (let i = 2; used.has(name.toLowerCase()); i++)
      name = `${stem}_${i}.${ext[d.mime] ?? 'bin'}`;
    used.add(name.toLowerCase());
    names.set(d.documentId, name);
  }
  return names;
}

export function vatCsv(docs: TaxDocument[]): string {
  const names = zipNames(docs);
  const header = [
    'DUZP',
    'Směr',
    'Režim',
    'Oddíl KH (orientačně)',
    'Protistrana',
    'DIČ protistrany',
    'Evidenční číslo',
    'Sazba',
    'Základ (Kč)',
    'DPH (Kč)',
    'Podíl podnikání (%)',
    'DPH k odpočtu (Kč)',
    'Soubor v ZIP',
    'Upozornění',
    'Poznámka',
  ];
  const rows = docs.flatMap((d) =>
    d.lines.map((l) =>
      [
        d.taxableOn,
        DIRECTION_LABELS[d.direction],
        REGIME_LABELS[d.regime],
        d.section,
        d.counterpartyName,
        d.counterpartyVatId,
        d.documentNumber,
        l.rate === '0' ? 'bez daně' : `${l.rate} %`,
        new Num(money(l.base)),
        new Num(money(l.vat)),
        d.businessShare,
        l.deductible === null ? null : new Num(money(l.deductible)),
        names.get(d.documentId) ?? null,
        d.issues.join(', ') || null,
        d.note,
      ]
        .map(cell)
        .join(';'),
    ),
  );
  return '\ufeff' + [header.map(cell).join(';'), ...rows].join('\r\n') + '\r\n';
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * ZIP bez komprese (metoda store, UTF-8 názvy); originály PDF/JPEG/PNG už komprimované jsou. Výstup se alokuje
 * jednou podle známých velikostí a data každého souboru se do něj zapíšou hned, takže v paměti je kromě výsledku
 * vždy jen jeden originál.
 */
class ZipWriter {
  private readonly enc = new TextEncoder();
  private readonly central: Uint8Array[] = [];
  private readonly out: Uint8Array;
  private at = 0;
  private count = 0;

  constructor(entries: { name: string; size: number }[]) {
    let total = 22;
    for (const e of entries) total += 76 + 2 * this.enc.encode(e.name).length + e.size;
    this.out = new Uint8Array(total);
  }

  add(fileName: string, data: Uint8Array) {
    const name = this.enc.encode(fileName),
      crc = crc32(data),
      offset = this.at;
    const local = new DataView(this.out.buffer, this.at, 30);
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    this.out.set(name, this.at + 30);
    this.out.set(data, this.at + 30 + name.length);
    this.at += 30 + name.length + data.length;
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, data.length, true);
    dir.setUint32(24, data.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    this.central.push(new Uint8Array(dir.buffer), name);
    this.count++;
  }

  finish(): Uint8Array {
    const start = this.at;
    for (const p of this.central) {
      this.out.set(p, this.at);
      this.at += p.length;
    }
    const end = new DataView(this.out.buffer, this.at, 22);
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.count, true);
    end.setUint16(10, this.count, true);
    end.setUint32(12, this.at - start, true);
    end.setUint32(16, start, true);
    this.at += 22;
    return this.out.subarray(0, this.at);
  }
}

export function zip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const writer = new ZipWriter(files.map((f) => ({ name: f.name, size: f.data.length })));
  for (const f of files) writer.add(f.name, f.data);
  return writer.finish();
}

/** Originály dokladů podkladu; každý se ověří velikostí a SHA-256 jako při zálohování. */
export async function vatZip(
  scope: TenantScope,
  bucket: R2Bucket,
  docs: TaxDocument[],
): Promise<Uint8Array> {
  const names = zipNames(docs);
  const unique = [...new Map(docs.map((d) => [d.documentId, d])).values()];
  if (unique.reduce((s, d) => s + d.size, 0) > MAX_ZIP_BYTES)
    throw new ToolError(
      `Originály za období přesahují ${MAX_ZIP_BYTES / 1024 / 1024} MiB; zkraťte období.`,
    );
  const writer = new ZipWriter(
    unique.map((d) => ({ name: names.get(d.documentId)!, size: d.size })),
  );
  for (const d of unique) {
    const obj = await bucket.get(objectKey(scope, d.sha256));
    if (!obj || obj.size !== d.size)
      throw new ToolError('Některý originál dočasně není dostupný; zkuste to znovu.');
    const data = new Uint8Array(await obj.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    if ([...digest].map((b) => b.toString(16).padStart(2, '0')).join('') !== d.sha256)
      throw new ToolError('Originál neodpovídá uloženému otisku; export se zastavil.');
    writer.add(names.get(d.documentId)!, data);
  }
  return writer.finish();
}
