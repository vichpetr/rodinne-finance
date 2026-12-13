import { describe, expect, it } from 'vitest';
import { extractLines, groupRows } from '../../src/statements/pdf';
import { minimalPdf } from './helpers';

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
