// Bez importů: soubor načítá i `node --test` (scripts/decrypt-backup.test.mjs) přes odstranění typů.

export const BACKUP_FORMAT = 'rodinne-finance-backup';
export const BACKUP_VERSION = 1;
export const BACKUP_ALG = 'ECDH-P256+HKDF-SHA256+AES-256-GCM';
export const HKDF_INFO = 'rodinne-finance-backup-v1';

export type BackupHeader = {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  alg: typeof BACKUP_ALG;
  tenant: string;
  created_at: string;
  key_fingerprint: string;
  /** Efemérní veřejný klíč odesílatele, nekomprimovaný bod P-256 v base64. */
  epk: string;
  iv: string;
  salt: string;
  compression: 'gzip' | 'none';
  /** ndjson = data rodiny, document = originál dokladu (bajty beze změny, RFIN-76). */
  content: 'ndjson' | 'document';
  tables: Record<string, number>;
  /** Jen u dokladu: SHA-256 a typ originálu, po dešifrování se hash ověří. */
  sha256?: string;
  mime?: string;
};

export type BackupKeyPair = { publicKey: string; fingerprint: string; privateJwk: JsonWebKey };

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i += 0x8000) {
    bin += String.fromCharCode(...arr.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** Zkrácený (64 bitů) hex otisk SHA-256 z SPKI veřejného klíče. */
export async function keyFingerprint(spki: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
  return [...digest.subarray(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Nový pár pro šifrování záloh. Soukromý klíč se jen jednou ukáže vlastníkovi, nikam se neukládá. */
export async function generateBackupKeyPair(): Promise<BackupKeyPair> {
  const pair = (await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as CryptoKeyPair;
  const spki = new Uint8Array(
    (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer,
  );
  const privateJwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  return { publicKey: toBase64(spki), fingerprint: await keyFingerprint(spki), privateJwk };
}

export async function deriveBackupKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  salt: Uint8Array<ArrayBuffer>,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  // Typy Workers pole jmenují `$public`, runtime i WebCrypto čtou `public`.
  const ecdh = { name: 'ECDH', public: publicKey } as unknown as Parameters<
    typeof crypto.subtle.deriveBits
  >[0];
  const shared = await crypto.subtle.deriveBits(ecdh, privateKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(HKDF_INFO) },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

/**
 * Soubor .rfbak: první řádek je hlavička JSON (zároveň AAD), za `\n` následuje AES-256-GCM
 * ciphertext gzipovaného NDJSON.
 */
export async function encryptBackup(
  recipientSpki: string,
  plaintext: Uint8Array<ArrayBuffer>,
  meta: {
    tenant: string;
    createdAt: string;
    tables: Record<string, number>;
    document?: { sha256: string; mime: string };
  },
): Promise<Uint8Array<ArrayBuffer>> {
  const spki = fromBase64(recipientSpki);
  const recipient = await crypto.subtle.importKey('spki', spki, ECDH, false, []);
  const ephemeral = (await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as CryptoKeyPair;
  const epk = (await crypto.subtle.exportKey('raw', ephemeral.publicKey)) as ArrayBuffer;
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBackupKey(ephemeral.privateKey, recipient, salt, 'encrypt');
  const header: BackupHeader = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    alg: BACKUP_ALG,
    tenant: meta.tenant,
    created_at: meta.createdAt,
    key_fingerprint: await keyFingerprint(spki),
    epk: toBase64(epk),
    iv: toBase64(iv),
    salt: toBase64(salt),
    compression: meta.document ? 'none' : 'gzip',
    content: meta.document ? 'document' : 'ndjson',
    tables: meta.tables,
    ...(meta.document ? { sha256: meta.document.sha256, mime: meta.document.mime } : {}),
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: headerBytes },
      key,
      plaintext,
    ),
  );
  const out = new Uint8Array(headerBytes.length + 1 + ciphertext.length);
  out.set(headerBytes, 0);
  out[headerBytes.length] = 0x0a;
  out.set(ciphertext, headerBytes.length + 1);
  return out;
}
