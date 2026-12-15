import { describe, expect, it } from 'vitest';
import { parseMoneyInput } from '../src/cash/domain';
import { nameForms, parseCashSentence, signedAmount } from '../src/cash/parse';

const TODAY = '2026-12-15';
const PERSONS = [
  { id: 'p-jana', name: 'Jana' },
  { id: 'p-petr', name: 'Petr' },
  { id: 'p-anicka', name: 'Anička' },
  { id: 'p-tomas', name: 'Tomáš' },
];
const parse = (text: string, persons = PERSONS, date?: string) =>
  parseCashSentence(text, persons, { today: TODAY, date: date ?? null });
const ok = (text: string, persons = PERSONS, date?: string) => {
  const r = parse(text, persons, date);
  if (!r.ok) throw new Error(r.errors.join(' | '));
  return r.value;
};
const errors = (text: string, persons = PERSONS, date?: string) => {
  const r = parse(text, persons, date);
  if (r.ok) throw new Error(`parsed: ${JSON.stringify(r.value)}`);
  return r.errors.join(' ');
};

describe('rozklad věty o hotovosti', () => {
  it('rozloží jednoduchý výdaj na částku v haléřích, účel a osobu', () => {
    expect(ok('Jana 250 Kč zmrzlina')).toEqual({
      kind: 'expense',
      amount: 25000,
      currency: 'CZK',
      personId: 'p-jana',
      recipientId: null,
      purpose: 'zmrzlina',
      date: TODAY,
    });
  });

  it('čárka, tečka, mezery a diakritika nemění význam částky', () => {
    for (const text of [
      'Jana 99,90 Kč chleba',
      'Jana 99.90 Kč chleba',
      'Jana 99,9 chleba',
      'Jana chleba 99,90',
      'jana chleba 99,90 kc',
      'Jana  chleba 99,90 Kč',
    ])
      expect(ok(text), text).toMatchObject({ amount: 9990, currency: 'CZK', personId: 'p-jana' });
    expect(ok('Petr 1 200 Kč nákup na trhu').amount).toBe(120000);
    expect(ok('Petr 1 200 Kč nákup na trhu').amount).toBe(120000);
    expect(ok('Petr 1200 nákup na trhu').amount).toBe(120000);
    expect(ok('Petr 250,- oběd').amount).toBe(25000);
    expect(ok('Tomas 20 € vstupné')).toMatchObject({
      amount: 2000,
      currency: 'EUR',
      personId: 'p-tomas',
    });
    expect(ok('Tomáš 12,5 EUR káva')).toMatchObject({ amount: 1250, currency: 'EUR' });
  });

  it('nejednoznačnou částku nehádá', () => {
    expect(errors('Jana 1.500 zmrzlina')).toMatch(/nejednoznačná/);
    expect(errors('Jana 1,500 zmrzlina')).toMatch(/nejednoznačná/);
    expect(errors('Jana 1 500 zmrzlina')).toMatch(/Není jasné, zda „1 500“/);
    expect(errors('Jana 3 rohlíky 45 zmrzlina')).toMatch(/více čísel/);
    expect(errors('Jana 45 Kč a 30 Kč zmrzlina')).toMatch(/více částek/);
    expect(errors('Jana zmrzlina')).toMatch(/Chybí částka/);
    expect(errors('Jana 0 Kč zmrzlina')).toMatch(/větší než nula/);
    expect(errors('Jana 0,00 Kč zmrzlina')).toMatch(/větší než nula/);
    expect(errors('Jana 12,345 Kč zmrzlina')).toMatch(/nejednoznačná/);
  });

  it('měnu pozná i před částkou a neznámou nebo spornou nehádá', () => {
    expect(ok('Jana $20 oběd')).toMatchObject({ amount: 2000, currency: 'USD', purpose: 'oběd' });
    expect(ok('Jana €20 oběd')).toMatchObject({ amount: 2000, currency: 'EUR', purpose: 'oběd' });
    expect(ok('Jana € 12,50 oběd')).toMatchObject({ amount: 1250, currency: 'EUR' });
    expect(ok('Jana £5 čaj')).toMatchObject({ amount: 500, currency: 'GBP' });
    expect(ok('Jana EUR 20 oběd')).toMatchObject({
      amount: 2000,
      currency: 'EUR',
      purpose: 'oběd',
    });
    expect(ok('Jana USD20 oběd')).toMatchObject({ amount: 2000, currency: 'USD' });
    expect(ok('Jana Kč 20 oběd')).toMatchObject({ amount: 2000, currency: 'CZK', purpose: 'oběd' });
    expect(ok('Jana -€20 oběd')).toMatchObject({ kind: 'expense', currency: 'EUR' });
    expect(ok('+$20 prodej Jana')).toMatchObject({ kind: 'income', currency: 'USD' });
    expect(ok('Jana €20 EUR oběd')).toMatchObject({ currency: 'EUR', amount: 2000 });
    expect(errors('Jana $20 EUR oběd')).toMatch(/dvě různé měny \(USD a EUR\)/);
    expect(errors('Jana EUR 20 Kč oběd')).toMatch(/dvě různé měny/);
    expect(errors('Jana ¥20 oběd')).toMatch(/Neznámá nebo nepřiřazená měna „¥“/);
    expect(errors('Jana 20 ¥ oběd')).toMatch(/„¥“/);
    expect(errors('Jana 20 PLN oběd')).toMatch(/Měna „PLN“ není podporovaná/);
    expect(errors('Jana CHF 20 oběd')).toMatch(/Měna „CHF“ není podporovaná/);
    expect(errors('Jana 20 zł oběd')).toMatch(/„zł“ není podporovaná/);
    expect(errors('Jana 20 oběd $')).toMatch(/nepřiřazená měna „\$“/);
  });

  it('hlídá peněžní meze', () => {
    expect(ok('Jana 0,01 Kč drobné').amount).toBe(1);
    expect(ok('Jana 10 000 000 Kč auto').amount).toBe(1_000_000_000);
    expect(errors('Jana 10 000 000,01 Kč auto')).toMatch(/příliš vysoká/);
    expect(errors('Jana 999999999 auto')).toMatch(/příliš vysoká/);
    expect(errors('Jana 1,999 auto')).toMatch(/nejednoznačná/);
  });

  it('označenou částku odliší od ostatních čísel v účelu', () => {
    expect(ok('Jana 3 rohlíky 45 Kč')).toMatchObject({ amount: 4500, purpose: '3 rohlíky' });
    expect(ok('3x rohlík Jana 15')).toMatchObject({ amount: 1500, purpose: '3x rohlík' });
  });

  it('rozpozná osobu i ve skloňovaném tvaru a nehádá neznámou', () => {
    expect(ok('pro Aničku zmrzlina 40 Kč').personId).toBe('p-anicka');
    expect(ok('Petrovi lék 120 Kč').personId).toBe('p-petr');
    expect(errors('Zuzana 120 Kč lék')).toMatch(/Chybí osoba.*Jana, Petr/);
    expect(errors('120 Kč lék')).toMatch(/Chybí osoba/);
    expect(errors('Jana Petr 120 Kč lék')).toMatch(/dvě osoby/);
    expect(errors('Jana Petr Tomáš 120 Kč lék')).toMatch(/víc než dvě osoby/);
    expect(errors('120 Kč lék', [])).toMatch(/nemá žádné osoby/);
  });

  it('nejednoznačné jméno odmítne, celé jméno ho rozliší', () => {
    const persons = [
      { id: 'p-jan', name: 'Jan Novák' },
      { id: 'p-jana', name: 'Jana Nováková' },
      { id: 'p-eva1', name: 'Eva Malá' },
      { id: 'p-eva2', name: 'Eva Velká' },
    ];
    expect(errors('Jana 50 Kč káva', persons)).toMatch(
      /„Jana“ může označovat více osob \(Jan Novák, Jana Nováková\)/,
    );
    expect(ok('Jan 50 Kč káva', persons).personId).toBe('p-jan');
    expect(ok('Jana Nováková 50 Kč káva', persons).personId).toBe('p-jana');
    expect(errors('Eva 50 Kč káva', persons)).toMatch(/více osob \(Eva Malá, Eva Velká\)/);
    expect(ok('Eva Velká 50 Kč káva', persons)).toMatchObject({
      personId: 'p-eva2',
      purpose: 'káva',
    });
  });

  it('kapesné mezi členy je předání hotovosti s dárcem a příjemcem', () => {
    expect(ok('kapesné pro Aničku od Petra 200 Kč')).toMatchObject({
      kind: 'handover',
      personId: 'p-petr',
      recipientId: 'p-anicka',
      amount: 20000,
      purpose: 'kapesné',
    });
    expect(ok('Petr dal Aničce kapesné 200')).toMatchObject({
      kind: 'handover',
      personId: 'p-petr',
      recipientId: 'p-anicka',
    });
    expect(ok('Anička dostala kapesné od Jany 150 Kč')).toMatchObject({
      kind: 'handover',
      personId: 'p-jana',
      recipientId: 'p-anicka',
    });
    expect(errors('kapesné Aničce 200 Kč')).toMatch(/kdo ho komu dal/);
    expect(errors('kapesné Petr Anička 200 Kč')).toMatch(/kdo hotovost předal/);
    expect(errors('kapesné pro Aničku od Petra +200 Kč')).toMatch(/znaménko/);
    expect(signedAmount(ok('kapesné pro Aničku od Petra 200 Kč'))).toBe(-20000);
  });

  it('příjem pozná podle znaménka nebo slova a rozpor odmítne', () => {
    expect(ok('+500 Kč prodej kola Jana')).toMatchObject({
      kind: 'income',
      amount: 50000,
      purpose: 'prodej kola',
    });
    expect(ok('Jana dostala 300 Kč od babičky').kind).toBe('income');
    expect(signedAmount(ok('+500 Kč prodej kola Jana'))).toBe(50000);
    expect(signedAmount(ok('Jana -50 Kč zmrzlina'))).toBe(-5000);
    expect(errors('Jana -500 Kč prodej kola')).toMatch(/minus odporuje/);
  });

  it('datum z věty, z pole nebo dnešek; budoucnost a rozpor odmítne', () => {
    expect(ok('včera Jana 50 Kč pečivo').date).toBe('2026-12-14');
    expect(ok('Jana 50 Kč pečivo předevčírem').date).toBe('2026-12-13');
    expect(ok('Jana 12. 3. 50 Kč pečivo')).toMatchObject({ date: '2026-03-12', amount: 5000 });
    expect(ok('Jana 1.12.2025 50 Kč pečivo').date).toBe('2025-12-01');
    expect(ok('Jana 50 Kč pečivo', PERSONS, '2026-11-30').date).toBe('2026-11-30');
    expect(errors('Jana 20. 12. 50 Kč pečivo')).toMatch(/v budoucnu/);
    expect(errors('Jana 31. 2. 50 Kč pečivo')).toMatch(/neexistuje/);
    expect(errors('včera Jana 50 Kč pečivo', PERSONS, '2026-11-30')).toMatch(/liší od data v poli/);
    expect(errors('Jana 50 Kč pečivo', PERSONS, '2027-01-01')).toMatch(/v budoucnu/);
  });

  it('chybějící účel a dlouhá věta jsou konkrétní chyby', () => {
    expect(errors('Jana 50 Kč')).toMatch(/Chybí účel/);
    expect(errors('')).toMatch(/Napište větu/);
    expect(errors(`Jana 50 Kč ${'x'.repeat(400)}`)).toMatch(/delší než 300/);
  });

  it('tvary jmen pokrývají běžné české pády', () => {
    expect([...nameForms('Anička').keys()]).toEqual(
      expect.arrayContaining(['anicka', 'anicku', 'anicce']),
    );
    expect(nameForms('Petr').get('petrovi')).toBe('dat');
    expect(nameForms('Marek').get('markovi')).toBe('dat');
    expect(nameForms('Jiří').get('jirimu')).toBe('dat');
    expect(nameForms('Marie').get('marii')).toBe('dat');
  });
});

describe('částka v poli opravy', () => {
  it('přijme čárku i tečku a odmítne nejednoznačnost', () => {
    expect(parseMoneyInput('99,90', 'CZK')).toBe(9990);
    expect(parseMoneyInput('99.9', 'CZK')).toBe(9990);
    expect(parseMoneyInput('1 200 Kč', 'CZK')).toBe(120000);
    expect(parseMoneyInput('1.500', 'CZK')).toMatch(/nejednoznačná/);
    expect(parseMoneyInput('0', 'CZK')).toMatch(/větší než nula/);
    expect(parseMoneyInput('abc', 'CZK')).toMatch(/číslem/);
    expect(parseMoneyInput('20000000', 'CZK')).toMatch(/příliš vysoká/);
    expect(parseMoneyInput('€ 12,50', 'EUR')).toBe(1250);
    expect(parseMoneyInput('12,50 EUR', 'EUR')).toBe(1250);
    expect(parseMoneyInput('12,50 Kč', 'EUR')).toMatch(/měnu nemění: záznam je v EUR/);
    expect(parseMoneyInput('$12', 'CZK')).toMatch(/měnu nemění/);
    expect(parseMoneyInput('12 ¥', 'CZK')).toMatch(/číslem/);
  });
});
