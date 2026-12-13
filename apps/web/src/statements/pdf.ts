import { getDocumentProxy } from 'unpdf';

export interface Cell {
  x: number;
  text: string;
}

export interface Line {
  page: number;
  y: number;
  cells: Cell[];
  text: string;
}

export class PdfPasswordError extends Error {
  constructor() {
    super('PDF je chráněné heslem');
  }
}

interface RawItem {
  str: string;
  transform: number[];
  width: number;
  fontName?: string;
}

/**
 * Písmo Arial s kódováním Identity-H bez mapy ToUnicode (starší výpisy Conseq): pdf.js pak vrací
 * čísla glyfů místo znaků. Prvních 95 glyfů je ASCII posunuté o 29, české znaky jsou v tabulce.
 */
const ARIAL_GLYPHS: Record<number, string> = {
  105: 'á',
  112: 'é',
  116: 'í',
  126: 'ú',
  134: '§',
  179: '“',
  196: '„',
  210: 'Ú',
  227: 'š',
  229: 'ž',
  234: 'ý',
  253: 'Č',
  254: 'č',
  268: 'ě',
  284: 'ř',
  292: 'ů',
};
// eslint-disable-next-line no-control-regex -- přesně tyhle znaky hledáme
const GLYPH_IDS = /[\u0003-\u0008\u000e-\u001f]/;

export function decodeGlyphIds(text: string): string {
  let out = '';
  for (const ch of text) {
    const g = ch.codePointAt(0)!;
    // Mezeru (0x20) vkládá pdf.js sám mezi vzdálené glyfy, není to číslo glyfu.
    if (g === 0x20) out += ' ';
    else out += g >= 3 && g <= 97 ? String.fromCharCode(g + 29) : (ARIAL_GLYPHS[g] ?? '\uFFFD');
  }
  return out;
}

/** Texty písem, která místo znaků vracejí čísla glyfů (poznají se podle řídicích znaků). */
function decodeGlyphFonts(items: RawItem[]): RawItem[] {
  const glyphs = (i: RawItem) => typeof i.str === 'string' && i.fontName !== undefined;
  const fonts = new Set(
    items.filter((i) => glyphs(i) && GLYPH_IDS.test(i.str)).map((i) => i.fontName),
  );
  if (fonts.size === 0) return items;
  return items.map((i) =>
    glyphs(i) && fonts.has(i.fontName) ? { ...i, str: decodeGlyphIds(i.str) } : i,
  );
}

const ROW_TOLERANCE = 2.5;
const GAP = 2;

/** Přečte text PDF; zamčené zkusí otevřít postupně zadanými hesly. */
export async function extractLines(data: Uint8Array, passwords: string[] = []): Promise<Line[]> {
  let doc;
  for (const password of [undefined, ...passwords]) {
    try {
      doc = await getDocumentProxy(new Uint8Array(data), password ? { password } : {});
      break;
    } catch (err) {
      if (!(err instanceof Error && err.name === 'PasswordException')) throw err;
    }
  }
  if (!doc) throw new PdfPasswordError();
  const lines: Line[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const items = decodeGlyphFonts(content.items as RawItem[])
      .filter((i) => typeof i.str === 'string' && i.str.trim() !== '')
      .map((i) => ({ x: i.transform[4]!, y: i.transform[5]!, w: i.width, str: i.str }));
    lines.push(...groupRows(p, items));
  }
  await doc.cleanup?.();
  return lines;
}

export function groupRows(
  page: number,
  items: { x: number; y: number; w: number; str: string }[],
): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: { y: number; items: typeof items }[] = [];
  for (const it of sorted) {
    const row = rows.find((r) => Math.abs(r.y - it.y) <= ROW_TOLERANCE);
    if (row) row.items.push(it);
    else rows.push({ y: it.y, items: [it] });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map((r) => {
    const its = r.items.sort((a, b) => a.x - b.x);
    const cells: Cell[] = [];
    let end = -Infinity;
    for (const it of its) {
      const last = cells[cells.length - 1];
      if (last && it.x - end <= GAP) {
        last.text += (it.x - end > 0.5 && !last.text.endsWith(' ') ? ' ' : '') + it.str;
      } else {
        cells.push({ x: it.x, text: it.str });
      }
      end = Math.max(end, it.x + it.w);
    }
    for (const c of cells) c.text = c.text.replace(/\s+/g, ' ').trim();
    return { page, y: r.y, cells, text: cells.map((c) => c.text).join(' ') };
  });
}
