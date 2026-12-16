import { describe, expect, it } from 'vitest';
import {
  applyTemplate,
  checkTemplateLines,
  formatPercent,
  kindFitsType,
  parsePercent,
  SplitError,
  type TemplateLine,
} from '../src/splits/template';

const fixed = (amount: number): TemplateLine => ({ mode: 'fixed', amount, percent_bp: null });
const percent = (bp: number): TemplateLine => ({ mode: 'percent', amount: null, percent_bp: bp });
const rest: TemplateLine = { mode: 'remainder', amount: null, percent_bp: null };

describe('applyTemplate', () => {
  it('takes fixed amounts first, then floored percentages of the rest, remainder absorbs rounding', () => {
    expect(applyTemplate(-100000, [fixed(25000), percent(3333), rest])).toEqual([
      -25000, -24997, -50003,
    ]);
    expect(applyTemplate(100, [percent(3333), percent(3333), rest])).toEqual([33, 33, 34]);
  });

  it('keeps the sum exact and the sign of the transaction for many totals', () => {
    const lines = [fixed(7), percent(1250), percent(3333), rest];
    for (const total of [101, -101, 9999, -123457, 1_000_000_07]) {
      const parts = applyTemplate(total, lines);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
      expect(parts.every((p) => Math.sign(p) === Math.sign(total))).toBe(true);
    }
  });

  it('is deterministic and independent of line order for the remainder position', () => {
    expect(applyTemplate(-1000, [rest, percent(5000)])).toEqual([-500, -500]);
    expect(applyTemplate(-1001, [percent(5000), rest])).toEqual([-500, -501]);
  });

  it('refuses overflow, zero parts and zero totals instead of adjusting', () => {
    expect(() => applyTemplate(-1000, [fixed(1001), rest])).toThrow(/vyšší než částka/);
    expect(() => applyTemplate(-1000, [fixed(1000), rest])).toThrow(/nulovou část/);
    expect(() => applyTemplate(-1, [percent(1000), rest])).toThrow(/nulovou část/);
    expect(() => applyTemplate(0, [fixed(1), rest])).toThrow(SplitError);
  });

  it('validates template lines', () => {
    expect(() => checkTemplateLines([rest])).toThrow(/2 až 20/);
    expect(() => checkTemplateLines([fixed(1), fixed(2)])).toThrow(/právě jeden/);
    expect(() => checkTemplateLines([rest, rest])).toThrow(/právě jeden/);
    expect(() => checkTemplateLines([percent(6000), percent(4000), rest])).toThrow(/pod 100/);
    expect(() => checkTemplateLines([fixed(0), rest])).toThrow(/kladná/);
    expect(() => checkTemplateLines([percent(0), rest])).toThrow(/Procento/);
    expect(() =>
      checkTemplateLines(Array.from({ length: 21 }, (_, i) => (i ? fixed(1) : rest))),
    ).toThrow(SplitError);
    expect(() => checkTemplateLines([percent(9999), rest])).not.toThrow();
  });
});

describe('helpers', () => {
  it('parses and formats percentages in hundredths', () => {
    expect(parsePercent('33,33')).toBe(3333);
    expect(parsePercent('12.5 %')).toBe(1250);
    expect(parsePercent('7')).toBe(700);
    for (const bad of ['', '0', '100', '-5', '1,234', 'abc']) expect(parsePercent(bad)).toBeNull();
    expect(formatPercent(3333)).toBe('33,33 %');
    expect(formatPercent(1250)).toBe('12,50 %');
    expect(formatPercent(700)).toBe('7 %');
  });

  it('keeps the transaction type within the same kind', () => {
    expect(kindFitsType('expense', 'expense')).toBe(true);
    expect(kindFitsType('income', 'expense')).toBe(false);
    expect(kindFitsType('expense', null)).toBe(false);
  });
});
