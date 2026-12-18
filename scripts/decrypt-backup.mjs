#!/usr/bin/env node
// Dešifruje zálohu rodiny z Google Disku (.rfbak) nebo originál dokladu (.rfdoc) soukromým klíčem z aplikace.
// Použití: node scripts/decrypt-backup.mjs <soubor.rfbak> <privatni-klic.json> > zaloha.ndjson
//          node scripts/decrypt-backup.mjs <soubor.rfdoc> <privatni-klic.json> > doklad.pdf
// Počty řádků z hlavičky (manifest) jdou na stderr, NDJSON na stdout; u dokladu bajty originálu s ověřeným SHA-256.
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Buffer } from 'node:buffer';
import { TextDecoder, TextEncoder } from 'node:util';
import { gunzipSync } from 'node:zlib';

const subtle = webcrypto.subtle;
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const HKDF_INFO = 'rodinne-finance-backup-v1';

const b64 = (text) => new Uint8Array(Buffer.from(text, 'base64'));

export function parseBackup(bytes) {
  const nl = bytes.indexOf(0x0a);
  if (nl <= 0) throw new Error('Soubor není záloha Rodinných financí (chybí hlavička).');
  const headerBytes = bytes.subarray(0, nl);
  const header = JSON.parse(new TextDecoder().decode(headerBytes));
  if (header.format !== 'rodinne-finance-backup' || header.version !== 1) {
    throw new Error(`Nepodporovaný formát zálohy: ${header.format} v${header.version}`);
  }
  return { header, headerBytes, ciphertext: bytes.subarray(nl + 1) };
}

async function importPrivateKey(keyText) {
  const trimmed = keyText.trim();
  if (trimmed.startsWith('-----BEGIN')) {
    const der = b64(trimmed.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
    return subtle.importKey('pkcs8', der, ECDH, true, ['deriveBits']);
  }
  return subtle.importKey('jwk', JSON.parse(trimmed), ECDH, true, ['deriveBits']);
}

/** Otisk veřejné části soukromého klíče, stejně jako ho ukazuje aplikace. */
export async function fingerprintOfPrivateKey(keyText) {
  const jwk = await subtle.exportKey('jwk', await importPrivateKey(keyText));
  const pub = await subtle.importKey(
    'jwk',
    { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    ECDH,
    true,
    [],
  );
  const spki = new Uint8Array(await subtle.exportKey('spki', pub));
  const digest = new Uint8Array(await subtle.digest('SHA-256', spki));
  return Buffer.from(digest.subarray(0, 8)).toString('hex');
}

/** Vrací hlavičku a dešifrovaný obsah: rozbalený NDJSON text, u dokladu bajty originálu. */
export async function decryptBackup(bytes, keyText) {
  const { header, headerBytes, ciphertext } = parseBackup(bytes);
  const fingerprint = await fingerprintOfPrivateKey(keyText);
  if (fingerprint !== header.key_fingerprint) {
    throw new Error(
      `Klíč nepatří k záloze: otisk klíče ${fingerprint}, záloha čeká ${header.key_fingerprint}.`,
    );
  }
  const privateKey = await importPrivateKey(keyText);
  const epk = await subtle.importKey('raw', b64(header.epk), ECDH, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: epk }, privateKey, 256);
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: b64(header.salt),
      info: new TextEncoder().encode(HKDF_INFO),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  let gz;
  try {
    gz = await subtle.decrypt(
      { name: 'AES-GCM', iv: b64(header.iv), additionalData: headerBytes },
      key,
      ciphertext,
    );
  } catch {
    throw new Error('Dešifrování selhalo: soubor je poškozený nebo klíč nesedí.');
  }
  if (header.content === 'document') {
    const data = new Uint8Array(gz);
    const digest = Buffer.from(await subtle.digest('SHA-256', data)).toString('hex');
    if (digest !== header.sha256) {
      throw new Error(`SHA-256 dokladu nesedí: ${digest}, hlavička ${header.sha256}.`);
    }
    return { header, document: data };
  }
  const ndjson = gunzipSync(new Uint8Array(gz)).toString('utf8');
  return { header, ndjson };
}

/** Spočítá řádky po tabulkách a porovná je s manifestem v hlavičce. */
export function verifyCounts(header, ndjson) {
  const counts = {};
  for (const line of ndjson.split('\n')) {
    if (!line) continue;
    const { table } = JSON.parse(line);
    counts[table] = (counts[table] ?? 0) + 1;
  }
  const mismatches = [];
  for (const name of new Set([...Object.keys(header.tables), ...Object.keys(counts)])) {
    if ((header.tables[name] ?? 0) !== (counts[name] ?? 0)) {
      mismatches.push(`${name}: manifest ${header.tables[name] ?? 0}, soubor ${counts[name] ?? 0}`);
    }
  }
  return { counts, mismatches };
}

async function main([file, keyFile]) {
  if (!file || !keyFile) {
    console.error(
      'Použití: node scripts/decrypt-backup.mjs <soubor.rfbak> <privatni-klic.json> > zaloha.ndjson',
    );
    process.exit(2);
  }
  const { header, ndjson, document } = await decryptBackup(
    new Uint8Array(await readFile(file)),
    await readFile(keyFile, 'utf8'),
  );
  if (document) {
    process.stdout.write(document);
    console.error(
      `Rodina ${header.tenant}, doklad ${header.mime}, SHA-256 ${header.sha256} ověřen.`,
    );
    return;
  }
  const { mismatches } = verifyCounts(header, ndjson);
  process.stdout.write(ndjson);
  console.error(`Rodina ${header.tenant}, záloha z ${header.created_at}`);
  for (const [name, n] of Object.entries(header.tables)) console.error(`  ${name}: ${n}`);
  if (mismatches.length) {
    console.error(`Počty řádků nesedí s manifestem:\n  ${mismatches.join('\n  ')}`);
    process.exit(1);
  }
  console.error('Počty řádků sedí s manifestem.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
