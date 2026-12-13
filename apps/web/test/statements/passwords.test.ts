import { describe, expect, it } from 'vitest';
import { decryptPassword, encryptPassword } from '../../src/statements/passwords';

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

describe('pdf password encryption', () => {
  it('round-trips and hides the password', async () => {
    const sealed = await encryptPassword(KEY, 't1', 'tajne-heslo');
    expect(sealed.ciphertext).not.toContain('tajne');
    expect(atob(sealed.ciphertext)).not.toContain('tajne-heslo');
    expect(await decryptPassword(KEY, 't1', sealed)).toBe('tajne-heslo');
  });

  it('does not decrypt for another tenant or key', async () => {
    const sealed = await encryptPassword(KEY, 't1', 'tajne-heslo');
    await expect(decryptPassword(KEY, 't2', sealed)).rejects.toThrow();
    const other = btoa(String.fromCharCode(...new Uint8Array(32).fill(8)));
    await expect(decryptPassword(other, 't1', sealed)).rejects.toThrow();
  });

  it('rejects a key of the wrong length', async () => {
    await expect(encryptPassword(btoa('short'), 't1', 'x')).rejects.toThrow(/32 bajtů/);
  });
});
