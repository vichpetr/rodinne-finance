import { describe, expect, it } from 'vitest';
import {
  accountKey,
  czechAccountFromIban,
  czechIban,
  ibanIsValid,
  ownAccountIndex,
} from '../src/account-identity';

describe('IBAN a čísla účtů', () => {
  it('převede český IBAN na číslo účtu a zpět', () => {
    const plain = czechIban('000000-1234567890', '0000')!;
    expect(ibanIsValid(plain)).toBe(true);
    expect(czechAccountFromIban(plain)).toEqual({ number: '1234567890', bankCode: '0000' });
    expect(accountKey(plain)).toBe(accountKey('000000-1234567890/0000'));
    const prefixed = czechIban('19-0000012345', '0000')!;
    expect(czechAccountFromIban(prefixed.toLowerCase())).toEqual({
      number: '19-12345',
      bankCode: '0000',
    });
    expect(accountKey(prefixed)).toBe(accountKey('19-0000012345/0000'));
  });

  it('odmítne IBAN se špatnou kontrolní číslicí', () => {
    const iban = czechIban('000000-1234567890', '0000')!;
    const broken = iban.slice(0, 23) + (iban[23] === '1' ? '2' : '1');
    expect(ibanIsValid(broken)).toBe(false);
    expect(czechAccountFromIban(broken)).toBeNull();
  });

  it('vybere z účtů se stejným IBAN ten v měně pohybu', () => {
    let iban = '';
    for (let check = 2; check <= 98 && !iban; check++) {
      const candidate = `LT${String(check).padStart(2, '0')}0000000000000000`;
      if (ibanIsValid(candidate)) iban = candidate;
    }
    const index = ownAccountIndex([
      { id: 'czk', number: `${iban}-CZK`, bank_code: 'REVOLUT', iban: null, currency: 'CZK' },
      { id: 'eur', number: `${iban}-EUR`, bank_code: 'REVOLUT', iban: null, currency: 'EUR' },
    ]);
    expect(index.find(iban, 'EUR').map((a) => a.id)).toEqual(['eur', 'czk']);
    expect(index.find(iban, 'CZK').map((a) => a.id)).toEqual(['czk', 'eur']);
    expect(index.find('000000-1/0000', 'CZK')).toEqual([]);
  });
});
