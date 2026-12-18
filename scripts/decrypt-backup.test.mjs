import { test } from 'node:test';
import { Buffer } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { TextDecoder, TextEncoder } from 'node:util';
import { decryptBackup, fingerprintOfPrivateKey, verifyCounts } from './decrypt-backup.mjs';
// Node 22 načte TypeScript bez typů; testuje se tak přímo kód, kterým šifruje aplikace.
import { encryptBackup, generateBackupKeyPair } from '../apps/web/src/drive/backup-format.ts';

const lines = [
  { table: 'tenants', row: { id: 't-test', name: 'Rodina Testovací' } },
  { table: 'persons', row: { id: 'p1', tenant_id: 't-test', name: 'Jan Vymyšlený' } },
  { table: 'persons', row: { id: 'p2', tenant_id: 't-test', name: 'Eva Vymyšlená' } },
];
const ndjson = lines.map((l) => JSON.stringify(l) + '\n').join('');
const tables = { tenants: 1, persons: 2 };

async function sample() {
  const keys = await generateBackupKeyPair();
  const file = await encryptBackup(
    keys.publicKey,
    new Uint8Array(gzipSync(new TextEncoder().encode(ndjson))),
    { tenant: 't-test', createdAt: '2026-12-14T01:30:00.000Z', tables },
  );
  return { keys, file };
}

test('round trip: app encrypts with the public key, script decrypts with the private key', async () => {
  const { keys, file } = await sample();
  const { header, ndjson: out } = await decryptBackup(file, JSON.stringify(keys.privateJwk));
  assert.equal(out, ndjson);
  assert.equal(header.tenant, 't-test');
  assert.deepEqual(header.tables, tables);
  assert.deepEqual(verifyCounts(header, out).mismatches, []);
});

test('fingerprint of the private key matches the one stored by the app', async () => {
  const { keys } = await sample();
  assert.equal(await fingerprintOfPrivateKey(JSON.stringify(keys.privateJwk)), keys.fingerprint);
  assert.match(keys.fingerprint, /^[0-9a-f]{16}$/);
});

test('a wrong key fails', async () => {
  const { file } = await sample();
  const other = await generateBackupKeyPair();
  await assert.rejects(decryptBackup(file, JSON.stringify(other.privateJwk)), /nepatří/);
});

test('a tampered header or ciphertext fails', async () => {
  const { keys, file } = await sample();
  const jwk = JSON.stringify(keys.privateJwk);
  const body = file.slice();
  body[body.length - 1] ^= 1;
  await assert.rejects(decryptBackup(body, jwk), /Dešifrování selhalo/);
  const text = new TextDecoder().decode(file.subarray(0, file.indexOf(0x0a)));
  const forged = new TextEncoder().encode(text.replace('"persons":2', '"persons":3'));
  const swapped = new Uint8Array(forged.length + file.length - text.length);
  swapped.set(forged);
  swapped.set(file.subarray(text.length), forged.length);
  await assert.rejects(decryptBackup(swapped, jwk), /Dešifrování selhalo/);
});

test('count verification reports a mismatch', () => {
  const { mismatches } = verifyCounts({ tables: { persons: 3 } }, ndjson);
  assert.ok(mismatches.some((m) => m.startsWith('persons')));
});

test('a document original round-trips byte for byte and its hash is checked', async () => {
  const keys = await generateBackupKeyPair();
  const original = new TextEncoder().encode('%PDF-1.4\nsyntetický doklad\n%%EOF\n');
  const sha256 = Buffer.from(await webcrypto.subtle.digest('SHA-256', original)).toString('hex');
  const file = await encryptBackup(keys.publicKey, original, {
    tenant: 't-test',
    createdAt: '2026-12-18T01:30:00.000Z',
    tables: {},
    document: { sha256, mime: 'application/pdf' },
  });
  const jwk = JSON.stringify(keys.privateJwk);
  const { header, document } = await decryptBackup(file, jwk);
  assert.deepEqual(document, original);
  assert.equal(header.content, 'document');
  assert.equal(header.compression, 'none');
  const forged = await encryptBackup(keys.publicKey, original, {
    tenant: 't-test',
    createdAt: '2026-12-18T01:30:00.000Z',
    tables: {},
    document: { sha256: '0'.repeat(64), mime: 'application/pdf' },
  });
  await assert.rejects(decryptBackup(forged, jwk), /SHA-256 dokladu nesedí/);
});
