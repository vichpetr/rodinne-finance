import type { TenantScope } from '../tenancy';

/** Klíč pro šifrování hesel k PDF: secret PDF_PASSWORD_KEY, 32 bajtů v base64. */
async function importKey(secret: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0));
  if (raw.byteLength !== 32) throw new Error('PDF_PASSWORD_KEY musí mít 32 bajtů');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const toB64 = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export async function encryptPassword(
  secret: string,
  tenantId: string,
  password: string,
): Promise<{ iv: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(tenantId) },
    await importKey(secret),
    new TextEncoder().encode(password),
  );
  return { iv: toB64(iv), ciphertext: toB64(ciphertext) };
}

export async function decryptPassword(
  secret: string,
  tenantId: string,
  stored: { iv: string; ciphertext: string },
): Promise<string> {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(stored.iv), additionalData: new TextEncoder().encode(tenantId) },
    await importKey(secret),
    fromB64(stored.ciphertext),
  );
  return new TextDecoder().decode(plain);
}

export interface PasswordRow {
  id: string;
  label: string;
  created_at: string;
}

export async function listPasswords(scope: TenantScope): Promise<PasswordRow[]> {
  const rows = await scope
    .prepare(
      'SELECT id, label, created_at FROM pdf_passwords WHERE tenant_id = ?1 ORDER BY created_at',
    )
    .all<PasswordRow>();
  return rows.results;
}

/** Hesla rodiny v čitelné podobě; jen pro otevření PDF, nikdy se nezobrazují ani neukládají. */
export async function loadPasswords(scope: TenantScope, secret: string): Promise<string[]> {
  const rows = await scope
    .prepare('SELECT iv, ciphertext FROM pdf_passwords WHERE tenant_id = ?1 ORDER BY created_at')
    .all<{ iv: string; ciphertext: string }>();
  const out: string[] = [];
  for (const row of rows.results) {
    try {
      out.push(await decryptPassword(secret, scope.tenantId, row));
    } catch {
      console.error('pdf password could not be decrypted');
    }
  }
  return out;
}
