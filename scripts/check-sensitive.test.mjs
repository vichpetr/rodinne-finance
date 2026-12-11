import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkContent, checkPath } from './check-sensitive.mjs';

test('blocks statement exports and secret files', () => {
  assert.ok(checkPath('data/vypis.CSV'));
  assert.ok(checkPath('apps/api/.dev.vars'));
  assert.ok(checkPath('.env.production'));
  assert.equal(checkPath('apps/api/src/index.ts'), null);
});

test('detects Czech account numbers and IBANs', () => {
  assert.equal(checkContent('ucet 19-123456789/0800')[0]?.what, 'číslo účtu (CZ)');
  assert.equal(checkContent('CZ65 0800 0000 1920 0014 5399')[0]?.what, 'IBAN');
});

test('ignores dates and ordinary numbers', () => {
  assert.deepEqual(checkContent('const d = "2026/12/11"; const n = 123456/2026;'), []);
});

test('detects locally listed names', () => {
  assert.equal(checkContent('protistrana Novák', ['novák']).length, 1);
});

test('allows synthetic accounts with prefix 000000', () => {
  assert.deepEqual(checkContent('ucet 000000-1234567890/0800'), []);
});
