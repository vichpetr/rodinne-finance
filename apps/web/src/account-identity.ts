import { normAccount } from './rules';

/** IBAN bez mezer velkými písmeny; jiný text vrací beze změny (jen bez mezer). */
export function normalizeIban(value: string): string {
  return value.replace(/\s/g, '').toUpperCase();
}

const IBAN = /^[A-Z]{2}\d{2}[0-9A-Z]{8,30}$/;

/** Kontrolní číslice IBAN (ISO 13616, mod 97). */
export function ibanIsValid(value: string): boolean {
  const iban = normalizeIban(value);
  if (!IBAN.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (ch) =>
    String(ch.charCodeAt(0) - 55),
  );
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

/**
 * Tuzemské číslo účtu z českého IBAN (CZkk BBBB PPPPPP NNNNNNNNNN): předčíslí a číslo bez úvodních nul.
 * Jiný než platný český IBAN vrací null.
 */
export function czechAccountFromIban(value: string): { number: string; bankCode: string } | null {
  const iban = normalizeIban(value);
  const m = /^CZ\d{2}(\d{4})(\d{6})(\d{10})$/.exec(iban);
  if (!m || !ibanIsValid(iban)) return null;
  const prefix = m[2]!.replace(/^0+/, '');
  const base = m[3]!.replace(/^0+/, '') || '0';
  return { number: prefix ? `${prefix}-${base}` : base, bankCode: m[1]! };
}

/** Český IBAN z tuzemského čísla účtu. */
export function czechIban(number: string, bankCode: string): string | null {
  const m = /^(?:(\d{1,6})-)?(\d{1,10})$/.exec(number.replace(/\s/g, ''));
  if (!m || !/^\d{4}$/.test(bankCode)) return null;
  const bban = bankCode + (m[1] ?? '').padStart(6, '0') + m[2]!.padStart(10, '0');
  for (let check = 2; check <= 98; check++) {
    const iban = `CZ${String(check).padStart(2, '0')}${bban}`;
    if (ibanIsValid(iban)) return iban;
  }
  return null;
}

/**
 * Klíč protiúčtu pro hledání vlastního účtu: český IBAN se převede na číslo/kód banky,
 * jiný IBAN zůstane IBANem, tuzemské číslo projde `normAccount`.
 */
export function accountKey(value: string | null | undefined): string {
  const raw = (value ?? '').replace(/\s/g, '');
  const czech = czechAccountFromIban(raw);
  if (czech) return normAccount(`${czech.number}/${czech.bankCode}`);
  if (IBAN.test(raw.toUpperCase())) return raw.toUpperCase();
  return normAccount(raw);
}

export type IdentifiedAccount = {
  id: string;
  number: string | null;
  bank_code: string | null;
  iban: string | null;
  currency: string;
};

/** Klíče, pod kterými účet může být protiúčtem jiného pohybu. */
export function accountKeys(a: Omit<IdentifiedAccount, 'id' | 'currency'>): string[] {
  const keys = new Set<string>();
  if (a.number && a.bank_code) keys.add(normAccount(`${a.number}/${a.bank_code}`));
  if (a.iban) keys.add(accountKey(a.iban));
  // Revolut a podobné účty bez českého kódu banky mají číslo <IBAN>-<měna>.
  const sub = a.number ? /^([A-Z]{2}\d{2}[0-9A-Z]{8,30})-[A-Z]{3}$/.exec(a.number) : null;
  if (sub) keys.add(sub[1]!);
  return [...keys];
}

/**
 * Hledání vlastních účtů podle protiúčtu v libovolném zápisu (číslo/kód banky nebo IBAN).
 * Jeden IBAN může patřit více měnovým účtům; pak má přednost účet v měně pohybu.
 */
export function ownAccountIndex<T extends IdentifiedAccount>(accounts: readonly T[]) {
  const byKey = new Map<string, T[]>();
  for (const a of accounts) {
    for (const key of accountKeys(a)) {
      const list = byKey.get(key) ?? [];
      if (!list.includes(a)) list.push(a);
      byKey.set(key, list);
    }
  }
  return {
    /** Účty pro protiúčet, v pořadí podle shody měny. Prázdné pole = není vlastní účet. */
    find(counterparty: string | null | undefined, currency?: string | null): T[] {
      if (!counterparty) return [];
      const list = byKey.get(accountKey(counterparty)) ?? [];
      if (list.length < 2 || !currency) return list;
      return [...list].sort(
        (a, b) => Number(b.currency === currency) - Number(a.currency === currency),
      );
    },
  };
}
