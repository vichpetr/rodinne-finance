import { describe, expect, it } from 'vitest';
import {
  decodeGlyphIds,
  extractLines,
  groupRows,
  PdfPasswordError,
} from '../../src/statements/pdf';
import { LOCKED_PDF_PASSWORD, lockedPdf, minimalPdf } from './helpers';

describe('extractLines', () => {
  it('reads positioned text from a PDF and groups it into lines', async () => {
    const pdf = minimalPdf([
      { x: 60, y: 700, text: '05.11.2026' },
      { x: 130, y: 700, text: 'Odchozi uhrada' },
      { x: 480, y: 701, text: '-1 250,00' },
      { x: 60, y: 688, text: 'second line' },
    ]);
    const lines = await extractLines(pdf);
    expect(lines.map((l) => l.text)).toEqual([
      '05.11.2026 Odchozi uhrada -1 250,00',
      'second line',
    ]);
    expect(lines[0]!.cells.map((c) => Math.round(c.x))).toEqual([60, 130, 480]);
  });

  it('rejects a file that is not a PDF', async () => {
    await expect(extractLines(new TextEncoder().encode('not a pdf'))).rejects.toThrow();
  });
});

describe('groupRows', () => {
  it('joins adjacent text items into one cell and keeps distant ones apart', () => {
    const lines = groupRows(1, [
      { x: 10, y: 100, w: 20, str: '1' },
      { x: 31, y: 100.5, w: 30, str: '250,00' },
      { x: 200, y: 99, w: 30, str: 'CZK' },
      { x: 10, y: 80, w: 30, str: 'next' },
    ]);
    expect(lines.map((l) => l.cells.map((c) => c.text))).toEqual([['1 250,00', 'CZK'], ['next']]);
  });
});

describe('extractLines with a password', () => {
  it('opens a locked PDF with one of the given passwords', async () => {
    const lines = await extractLines(lockedPdf(), ['wrong', LOCKED_PDF_PASSWORD]);
    expect(lines.map((l) => l.text)).toEqual(['locked synthetic']);
  });

  it('reports a locked PDF it cannot open', async () => {
    await expect(extractLines(lockedPdf())).rejects.toBeInstanceOf(PdfPasswordError);
    await expect(extractLines(lockedPdf(), ['wrong'])).rejects.toBeInstanceOf(PdfPasswordError);
  });
});

describe('decodeGlyphIds', () => {
  it('turns Arial glyph numbers back into text', () => {
    const glyphs = (ids: number[]) => String.fromCharCode(...ids);
    // „Číslo účtu: 12“ jako čísla glyfů písma Arial
    expect(decodeGlyphIds(glyphs([253, 116, 86, 79, 82, 3, 126, 254, 87, 88, 29, 3, 20, 21]))).toBe(
      'Číslo účtu: 12',
    );
    expect(decodeGlyphIds(glyphs([46, 79, 76, 72, 81, 87, 29]) + ' ')).toBe('Klient: ');
  });
});
