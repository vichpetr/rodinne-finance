import { describe, expect, it } from 'vitest';
import { parseMoneyInput } from '../src/cash/domain';
import { currencyOf, signedAmount, validDate } from '../src/cash/parse';

describe('částka ve formuláři hotovosti', () => {
  it('přijme čárku i tečku a odmítne nejednoznačnost', () => {
    expect(parseMoneyInput('99,90', 'CZK')).toBe(9990);
    expect(parseMoneyInput('99.9', 'CZK')).toBe(9990);
    expect(parseMoneyInput('1 200 Kč', 'CZK')).toBe(120000);
    expect(parseMoneyInput('1 200', 'CZK')).toBe(120000);
    expect(parseMoneyInput('1.500', 'CZK')).toMatch(/nejednoznačná/);
    expect(parseMoneyInput('0', 'CZK')).toMatch(/větší než nula/);
    expect(parseMoneyInput('-50', 'CZK')).toMatch(/číslem/);
    expect(parseMoneyInput('abc', 'CZK')).toMatch(/číslem/);
    expect(parseMoneyInput('20000000', 'CZK')).toMatch(/příliš vysoká/);
    expect(parseMoneyInput('€ 12,50', 'EUR')).toBe(1250);
    expect(parseMoneyInput('12,50 EUR', 'EUR')).toBe(1250);
    expect(parseMoneyInput('12,50 Kč', 'EUR')).toMatch(/nesedí s měnou záznamu \(EUR\)/);
    expect(parseMoneyInput('$12', 'CZK')).toMatch(/nesedí s měnou/);
    expect(parseMoneyInput('12 ¥', 'CZK')).toMatch(/číslem/);
  });

  it('znaménko, měna a datum', () => {
    expect(signedAmount({ kind: 'expense', amount: 500 })).toBe(-500);
    expect(signedAmount({ kind: 'income', amount: 500 })).toBe(500);
    expect(currencyOf('Kč')).toBe('CZK');
    expect(currencyOf('€')).toBe('EUR');
    expect(currencyOf('PLN')).toBeNull();
    expect(validDate('2026-02-28')).toBe(true);
    expect(validDate('2026-02-30')).toBe(false);
    expect(validDate('28. 2. 2026')).toBe(false);
  });
});
