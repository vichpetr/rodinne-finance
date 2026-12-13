import { describe, expect, it } from 'vitest';
import { parseAccount, parseDate, parseMoney, symbol } from '../../src/statements/common';
import { checkBalance } from '../../src/statements';
import type { ParsedStatement } from '../../src/statements';

describe('parseMoney', () => {
  it.each([
    ['11 258,00', 1125800],
    ['-3 810.00', -381000],
    ['+40.00', 4000],
    ['- 3 567,89', -356789],
    ['1 800,00 CZK', 180000],
    ['-0,01 Kč', -1],
    ['0,5', 50],
    ['12', 1200],
  ])('%s → %i', (text, value) => expect(parseMoney(text)).toBe(value));

  it('rejects text that is not an amount', () => {
    expect(parseMoney('213669493684187.000')).toBeNull();
    expect(parseMoney('abc')).toBeNull();
  });
});

describe('parseAccount', () => {
  it('normalizes spaces, prefixes and leading zeros', () => {
    expect(parseAccount('000000-1234567 / 9901')).toBe('1234567/9901');
    expect(parseAccount('000019-0001234567/9901')).toBe('19-1234567/9901');
    expect(parseAccount('PETR')).toBeNull();
  });
});

it('parseDate accepts both compact and spaced dates', () => {
  expect(parseDate('5.11.2026')).toBe('2026-11-05');
  expect(parseDate('1. 2. 2026')).toBe('2026-02-01');
});

it('symbol drops leading zeros and zero values', () => {
  expect(symbol('0000000308')).toBe('308');
  expect(symbol('0')).toBeNull();
  expect(symbol('KS:12')).toBeNull();
});

describe('checkBalance', () => {
  const base = (
    opening: number | null,
    closing: number | null,
    amounts: number[],
  ): ParsedStatement => ({
    bank: 'airbank',
    official: true,
    accountNumber: '1/9901',
    currency: 'CZK',
    statementNo: null,
    periodFrom: null,
    periodTo: null,
    openingBalance: opening,
    closingBalance: closing,
    transactions: amounts.map((amount) => ({
      bookedAt: '2026-01-01',
      valueAt: null,
      amount,
      currency: 'CZK',
      counterpartyAccount: null,
      counterpartyName: null,
      message: null,
      vs: null,
      ks: null,
      ss: null,
      kind: null,
      bankCategory: null,
      bankTxId: null,
    })),
  });

  it('is ok when opening plus movements equals closing', () => {
    expect(checkBalance(base(1000, 700, [-500, 200]))).toEqual({ status: 'ok', difference: 0 });
  });
  it('reports the difference otherwise', () => {
    expect(checkBalance(base(1000, 700, [-500]))).toEqual({ status: 'mismatch', difference: 200 });
  });
  it('is unknown without balances', () => {
    expect(checkBalance(base(null, null, [-500]))).toEqual({ status: 'unknown', difference: null });
  });
});
