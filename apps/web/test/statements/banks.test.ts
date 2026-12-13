import { describe, expect, it } from 'vitest';
import { checkBalance, detectBank, parseStatement } from '../../src/statements';
import { L } from './helpers';

/** Normalized synthetic account (000000- prefix dropped); built so the sensitive-data check is not confused. */
const synthetic = (number: string, bank: string) => `${number}/${bank}`;

// Synthetic statements that copy each bank's PDF layout (positions, labels), never real data.

const airbank = [
  L(1, 576, [60, 'Výpis z podnikatelského účtu']),
  L(
    1,
    537,
    [60, 'Číslo účtu:'],
    [110, '000000-1111111111 / 9901'],
    [258, 'Název účtu:'],
    [313, 'Testovací účet'],
  ),
  L(
    1,
    519,
    [60, 'Období výpisu:'],
    [129, '1. 11. 2026 - 30. 11. 2026'],
    [258, 'Datum výpisu:'],
    [326, '1. 12. 2026'],
  ),
  L(1, 501, [60, 'Frekvence výpisu:'], [143, 'měsíčně'], [258, 'Měna:'], [289, 'CZK']),
  L(1, 483, [258, 'Číslo výpisu:'], [317, '11']),
  L(
    1,
    449,
    [60, 'Počáteční zůstatek:'],
    [206, '1 000,00'],
    [258, 'Připsáno na účet:'],
    [347, '500,00'],
  ),
  L(
    1,
    431,
    [60, 'Konečný zůstatek:'],
    [206, '199,00'],
    [258, 'Odepsáno z účtu:'],
    [347, '1 301,00'],
  ),
  L(1, 394, [60, 'Zaúčtování'], [106, 'Typ'], [184, 'Název']),
  L(
    1,
    384,
    [60, 'Provedení'],
    [106, 'Kód transakce'],
    [184, 'Číslo účtu / debetní karty'],
    [323, 'Detaily'],
    [483, 'Částka CZK'],
    [534, 'Poplatky'],
  ),
  L(
    1,
    370,
    [61, '05.11.2026'],
    [109, 'Příchozí úhrada'],
    [187, 'Jan Novák'],
    [488, '500,00'],
    [549, '0,00'],
  ),
  L(1, 358, [61, '05.11.2026'], [109, '100000000001'], [187, '000000-2222222222 / 9902']),
  L(
    1,
    342,
    [61, '06.11.2026'],
    [109, 'Trvalý příkaz'],
    [325, 'Zálohy'],
    [486, '-1 300,00'],
    [549, '1,00'],
  ),
  L(
    1,
    331,
    [61, '06.11.2026'],
    [109, '100000000002'],
    [187, '000000-3333333333 / 9903'],
    [325, 'VS123 / KS0558'],
  ),
  L(1, 319, [325, 'Platba zálohy']),
  L(1, 82, [60, 'Pokračování na straně 2']),
  L(1, 24, [255, 'Air Bank a.s. / Evropská 2690/17 / 160 00 Praha 6']),
];

const csas = [
  L(1, 798, [173, 'Účet Test'], [415, 'Období: 01.12.2025 - 31.12.2025']),
  L(1, 786, [173, 'Číslo účtu/kód banky: 000000-4444444444/9904'], [485, 'Číslo výpisu: 012']),
  L(1, 740, [43, 'Měna účtu: CZK']),
  L(1, 569, [43, 'Počáteční zůstatek:'], [214, '100.00']),
  L(1, 540, [43, 'Konečný zůstatek:'], [231, '50.00']),
  L(
    1,
    503,
    [48, 'Zaúčtováno'],
    [99, 'Položka'],
    [244, 'Číslo protiúčtu'],
    [398, 'Variabilní symbol'],
    [522, 'Částka'],
  ),
  L(1, 493, [48, 'Provedeno'], [244, 'Název protiúčtu'], [398, 'Konstantní symbol']),
  L(
    1,
    484,
    [99, 'Částka obratu cizí měny'],
    [244, 'Kurz měny obratu / Kurz měny účtu'],
    [398, 'Specifický symbol'],
  ),
  L(1, 474, [99, 'Popis']),
  L(
    1,
    459,
    [48, '01.12.2025'],
    [99, 'Tuzemská odchozí úhrada'],
    [244, '000000-5555555555/9905'],
    [398, '77'],
    [512, '-1 050.00'],
  ),
  L(1, 448, [99, 'Nájem prosinec']),
  L(
    1,
    436,
    [48, '02.12.2025'],
    [99, 'Příchozí úhrada'],
    [244, '000000-6666666666/9906'],
    [521, '+1 000.00'],
  ),
  L(1, 427, [244, 'Eva Testová']),
  L(1, 414, [99, 'Platba za služby']),
  L(1, 48, [24, 'SBV|kontrolní|řádek'], [462, 'Pokračování na další straně']),
  L(1, 39, [43, 'Česká spořitelna, a.s., Praha 4'], [504, 'strana'], [540, '1/2']),
];

const fio = [
  L(1, 803, [40, 'Nejedná se o oficiální výpis z účtu.']),
  L(1, 773, [40, 'Období:'], [80, '01.01.2024'], [136, '-'], [142, '31.12.2024']),
  L(1, 721, [162, 'Pohyby na účtu'], [290, '000000-7777777777/2010']),
  L(
    1,
    676,
    [42, 'Stav k:'],
    [73, '01.01.2024'],
    [125, 'Stav k:'],
    [156, '31.12.2024'],
    [207, 'Suma příjmů'],
    [279, 'Suma výdajů'],
  ),
  L(
    1,
    657,
    [42, '1'],
    [49, '376,09'],
    [79, 'CZK'],
    [125, '1'],
    [137, '000,00'],
    [149, 'CZK'],
    [207, '1 223,91'],
    [254, 'CZK'],
  ),
  L(
    1,
    591,
    [42, 'Akce'],
    [69, 'Datum'],
    [119, 'Částka'],
    [188, 'Protiúčet'],
    [243, 'Zpráva pro příjemce'],
    [418, 'Poznámka'],
    [506, 'Typ'],
  ),
  L(
    1,
    573,
    [69, '24.07.2024'],
    [122, '1'],
    [134, '223,91'],
    [164, 'CZK'],
    [188, '000000-'],
    [418, 'Jan Novák'],
    [506, 'Okamžitá'],
  ),
  L(1, 560, [188, '8888888888 /'], [506, 'příchozí']),
  L(1, 547, [188, '9908'], [506, 'platba']),
  L(
    1,
    531,
    [69, '02.05.2024'],
    [119, '-1'],
    [134, '600,00'],
    [164, 'CZK'],
    [243, 'Nákup: OBCHOD, dne'],
    [418, 'Nákup: OBCHOD'],
    [506, 'Karetní'],
  ),
  L(1, 518, [243, '1.5.2024'], [506, 'transakce']),
];

const kb = [
  L(1, 695, [216, 'Přehled plateb']),
  L(1, 612, [71, 'Číslo účtu'], [188, '000000-1212121212/0100']),
  L(1, 575, [71, 'Filtr'], [188, 'Vše; Do: 11. 12. 2026']),
  L(1, 537, [57, 'Transakce']),
  L(
    1,
    507,
    [62, '30.6.2026'],
    [110, 'Připsaný úrok'],
    [249, 'ID platby'],
    [354, '213669493684187.000'],
    [501, '0,04 Kč'],
  ),
  L(1, 497, [110, 'Komerční banka'], [354, '001']),
  L(1, 486, [249, 'Kategorie'], [354, 'Ostatní']),
  L(
    1,
    465,
    [62, '8.4.2026'],
    [110, 'Odchozí platba'],
    [249, 'Zpráva pro příjemce'],
    [354, 'OBJEDNAVKA'],
    [480, '-1 689,00 Kč'],
  ),
  L(1, 455, [110, '000000-1313131313/9909'], [354, '123 NA']),
  L(1, 445, [354, 'ESHOP.CZ']),
  L(1, 435, [249, 'Variabilní symbol'], [354, '123']),
  L(1, 425, [249, 'Konstantní symbol'], [354, '308']),
  L(1, 415, [249, 'ID platby'], [354, 'RX3B9BBQH1040EG']),
  L(1, 405, [354, 'X']),
  L(1, 395, [249, 'Kategorie'], [354, 'Nákupy']),
  L(1, 49, [521, '1/2']),
  L(1, 40, [57, 'Komerční banka, a. s., se sídlem: Praha 1']),
  L(2, 779, [275, 'Přehled plateb']),
  L(
    2,
    743,
    [62, '2.4.2026'],
    [110, 'Příchozí platba'],
    [249, 'ID platby'],
    [354, 'ABC'],
    [478, '50 000,00 Kč'],
  ),
  L(2, 733, [110, 'Jan Novák'], [249, 'Kategorie'], [354, 'Převody']),
  L(2, 722, [110, '000000-1414141414/9910']),
  L(2, 480, [57, 'Datum a čas stažení: 11. 12. 2026, 10:53.']),
  L(2, 40, [57, 'Komerční banka, a. s., se sídlem: Praha 1']),
];

const moneta = [
  L(1, 803, [369, 'Výpis z běžného účtu']),
  L(1, 788, [388, 'Číslo výpisu:'], [538, '2022/9']),
  L(1, 778, [388, 'Výpis ze dne:'], [524, '30.09.2022']),
  L(1, 767, [388, 'Předchozí výpis ze dne:'], [524, '31.08.2022']),
  L(1, 586, [48, 'Obchodní místo:'], [320, 'Počáteční zůstatek:'], [527, '624,33']),
  L(1, 551, [48, 'Bankovní spojení:'], [122, '000000-1515151515 / 0600']),
  L(1, 543, [48, 'Označení měny:'], [122, 'CZK'], [320, 'Konečný zůstatek:'], [521, '1 300,33']),
  L(
    1,
    382,
    [48, 'Datum'],
    [113, 'Bankovní spojení'],
    [255, 'Kód transakce'],
    [387, 'VS'],
    [428, 'Debetní obrat'],
    [501, 'Kreditní obrat'],
  ),
  L(
    1,
    374,
    [48, 'zpracování /'],
    [113, 'Popis'],
    [255, 'Datum zaúčtování /'],
    [386, 'KS'],
    [452, 'Částka'],
    [525, 'Částka'],
  ),
  L(1, 365, [48, 'Valuta'], [255, 'odepsání'], [387, 'SS']),
  L(
    1,
    355,
    [48, '01.09.2022'],
    [113, '000000-1616161616/9911'],
    [255, '2208310032494215873'],
    [355, '1810600061'],
    [520, '1 000,00'],
  ),
  L(1, 346, [113, 'Firma s.r.o.'], [255, '01.09.2022']),
  L(1, 338, [255, '01.09.2022'], [363, '21081101']),
  L(1, 330, [113, 'AV: Splátka úvěru']),
  L(1, 103, [234, 'výpis pokračuje na další stránce']),
  L(1, 43, [34, 'MONETA Money Bank, a. s., Vyskočilova 1442/1b']),
  L(
    2,
    715,
    [48, 'Datum'],
    [113, 'Bankovní spojení'],
    [255, 'Kód transakce'],
    [387, 'VS'],
    [428, 'Debetní obrat'],
    [501, 'Kreditní obrat'],
  ),
  L(
    2,
    706,
    [48, 'zpracování /'],
    [113, 'Popis'],
    [255, 'Datum zaúčtování /'],
    [386, 'KS'],
    [452, 'Částka'],
    [525, 'Částka'],
  ),
  L(
    2,
    616,
    [48, '13.09.2022'],
    [113, '000000-1717171717/9912'],
    [255, '220913XSB3362922897'],
    [393, '0'],
    [442, '- 324,00'],
  ),
  L(2, 607, [113, 'OKAMŽITÁ ÚHRADA'], [255, '13.09.2022'], [393, '0']),
  L(2, 599, [255, '13.09.2022']),
  L(
    2,
    526,
    [48, 'Celkový počet transakcí: 2'],
    [307, 'Součet obratů na výpisu:'],
    [447, '324,00'],
    [521, '1 000,00'],
  ),
  L(2, 43, [34, 'MONETA Money Bank, a. s., Vyskočilova 1442/1b']),
];

const partners = [
  L(1, 700, [28, 'Výpis z účtu']),
  L(
    1,
    667,
    [28, 'Číslo účtu:'],
    [206, '000000-1818181818/6363'],
    [313, 'Od data:'],
    [519, '13. 10. 2026'],
  ),
  L(1, 646, [313, 'Do data:'], [522, '11. 12. 2026']),
  L(
    1,
    626,
    [28, 'Název účtu:'],
    [193, 'Spořicí účet'],
    [313, 'Počáteční zůstatek:'],
    [528, '0,00 CZK'],
  ),
  L(1, 606, [28, 'Měna:'], [265, 'CZK'], [313, 'Konečný zůstatek:'], [511, '1 805,69 CZK']),
  L(1, 562, [126, 'Typ']),
  L(1, 552, [34, 'Zaúčtování'], [126, 'Číslo účtu/ Číslo karty']),
  L(1, 542, [34, 'Provedení'], [126, 'ID transakce'], [384, 'Detaily'], [537, 'Částka']),
  L(1, 523, [126, 'Příchozí platba']),
  L(1, 518, [34, '11. 12. 2026']),
  L(1, 513, [126, '000000-1919191919/6363'], [384, 'Eva Testová'], [520, '1 800,00 CZK']),
  L(1, 508, [34, '11. 12. 2026']),
  L(1, 502, [126, '01a26444-99e3-7c41-80e2-6f10de1b5644']),
  L(1, 484, [34, '30. 11. 2026'], [126, 'Úroky']),
  L(1, 478, [384, 'Partners Banka'], [533, '6,70 CZK']),
  L(1, 473, [34, '1. 12. 2026'], [126, '01a22f0e-d48f-7ced-a7b2-83725a594683']),
  L(1, 63, [552, '1 / 3']),
  L(1, 39, [179, 'Partners Banka, a.s. / Türkova 2319 / 5b']),
  L(2, 776, [126, 'Typ']),
  L(2, 766, [34, 'Zaúčtování'], [126, 'Číslo účtu/ Číslo karty']),
  L(2, 756, [34, 'Provedení'], [126, 'ID transakce'], [384, 'Detaily'], [537, 'Částka']),
  L(2, 736, [126, 'Odchozí platba']),
  L(2, 732, [34, '4. 11. 2026']),
  L(2, 727, [126, '000000-2020202020/6363'], [524, '-1,01 CZK']),
  L(2, 721, [34, '4. 11. 2026']),
  L(2, 716, [126, '01a1a75b-c0c2-7862-836c-13d332e00fa0']),
  L(2, 488, [28, 'Vaše peníze jsou chráněny pojištěním vkladů.']),
  L(2, 39, [179, 'Partners Banka, a.s. / Türkova 2319 / 5b']),
];

const rb = [
  L(1, 805, [242, 'Výpis z běžného účtu č. 1 CZK']),
  L(
    1,
    789,
    [317, 'Pořadové č. výpisu:'],
    [402, '11'],
    [412, 'za období:'],
    [459, '1. 11. 2026 - 30. 11. 2026'],
  ),
  L(1, 723, [35, 'Číslo účtu:'], [175, '000000-2121212121/5500 CZK']),
  L(1, 651, [35, 'Počáteční zůstatek:'], [253, '100.00']),
  L(1, 606, [35, 'Konečný zůstatek:'], [253, '61.00']),
  L(
    1,
    509,
    [38, 'Datum'],
    [100, 'Kategorie transakce'],
    [208, 'Typ transakce'],
    [362, 'VS'],
    [440, 'Poplatek'],
    [527, 'Částka'],
  ),
  L(
    1,
    496,
    [38, 'Valuta'],
    [100, 'Číslo protiúčtu'],
    [208, 'Zpráva'],
    [362, 'KS'],
    [499, 'Původní částka'],
  ),
  L(
    1,
    482,
    [38, 'Kód transakce'],
    [100, 'Název protiúčtu'],
    [208, 'Poznámka'],
    [362, 'SS'],
    [538, 'Kurz'],
  ),
  L(1, 464, [38, '30. 11. 2026'], [100, 'Poplatek'], [208, 'Vedení účtu'], [516, '-29.00 CZK']),
  L(1, 453, [38, '30. 11. 2026'], [208, 'KS:898'], [362, '898']),
  L(1, 442, [38, '9839290998'], [208, 'Souhrnná položka']),
  L(1, 427, [38, 'V rámci souhrnné položky jsou zahrnuty poplatky:']),
  L(1, 412, [38, '●'], [50, 'Přímé bankovnictví: 0.00 CZK']),
  L(
    1,
    336,
    [38, '28. 11. 2026'],
    [100, 'Platba'],
    [208, 'Odchozí úhrada'],
    [362, '55'],
    [440, '-5.00'],
    [516, '-5.00 CZK'],
  ),
  L(1, 325, [38, '28. 11. 2026'], [100, '000000-2222222222/9913'], [208, 'Děkuji']),
  L(1, 314, [38, '9839291007'], [100, 'Jan Novák']),
  L(1, 278, [35, 'Přehled pohledávek po splatnosti po produktech']),
  L(1, 222, [38, 'Běžný účet'], [204, '0.00']),
  L(1, 20, [35, 'Raiffeisenbank a.s., Hvězdova 1716/2b, 140 78 Praha 4']),
];

describe('detectBank', () => {
  it.each([
    ['airbank', airbank],
    ['csas', csas],
    ['fio', fio],
    ['kb', kb],
    ['moneta', moneta],
    ['partners', partners],
    ['rb', rb],
  ] as const)('%s', (bank, lines) => expect(detectBank(lines)).toBe(bank));

  it('returns null for an unknown document', () => {
    expect(detectBank([L(1, 700, [10, 'Faktura'])])).toBeNull();
    expect(() => parseStatement([L(1, 700, [10, 'Faktura'])])).toThrow(/banku/);
  });
});

describe('Air Bank', () => {
  const st = parseStatement(airbank);
  it('reads the header', () => {
    expect(st).toMatchObject({
      bank: 'airbank',
      official: true,
      accountNumber: '1111111111/9901',
      currency: 'CZK',
      statementNo: '11',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      openingBalance: 100000,
      closingBalance: 19900,
    });
  });
  it('reads transactions and splits a fee into its own movement', () => {
    expect(st.transactions).toHaveLength(3);
    expect(st.transactions[0]).toMatchObject({
      bookedAt: '2026-11-05',
      valueAt: '2026-11-05',
      amount: 50000,
      counterpartyName: 'Jan Novák',
      counterpartyAccount: '2222222222/9902',
      kind: 'Příchozí úhrada',
      bankTxId: '100000000001',
    });
    expect(st.transactions[1]).toMatchObject({
      amount: -130000,
      counterpartyAccount: '3333333333/9903',
      vs: '123',
      ks: '558',
      message: 'Zálohy Platba zálohy',
    });
    expect(st.transactions[2]).toMatchObject({
      amount: -100,
      kind: 'Poplatek',
      bankTxId: '100000000002-poplatek',
    });
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Česká spořitelna', () => {
  const st = parseStatement(csas);
  it('reads header and transactions, ignoring footer control lines', () => {
    expect(st).toMatchObject({
      accountNumber: '4444444444/9904',
      statementNo: '012',
      periodFrom: '2025-12-01',
      periodTo: '2025-12-31',
      openingBalance: 10000,
      closingBalance: 5000,
    });
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2025-12-01',
        amount: -105000,
        counterpartyAccount: '5555555555/9905',
        vs: '77',
        message: 'Nájem prosinec',
        kind: 'Tuzemská odchozí úhrada',
      }),
      expect.objectContaining({
        amount: 100000,
        counterpartyName: 'Eva Testová',
        message: 'Platba za služby',
      }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Fio', () => {
  const st = parseStatement(fio);
  it('reads the movement overview with split amounts and accounts', () => {
    expect(st).toMatchObject({
      official: false,
      accountNumber: synthetic('7777777777', '2010'),
      openingBalance: 137609,
      closingBalance: 100000,
      periodFrom: '2024-01-01',
      periodTo: '2024-12-31',
    });
    expect(st.transactions[0]).toMatchObject({
      bookedAt: '2024-07-24',
      amount: 122391,
      counterpartyAccount: '8888888888/9908',
      message: 'Jan Novák',
      kind: 'Okamžitá příchozí platba',
    });
    expect(st.transactions[1]).toMatchObject({
      amount: -160000,
      counterpartyAccount: null,
      message: 'Nákup: OBCHOD, dne 1.5.2024 | Nákup: OBCHOD',
      kind: 'Karetní transakce',
    });
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('KB', () => {
  const st = parseStatement(kb);
  it('reads labelled fields across lines and pages', () => {
    expect(st).toMatchObject({
      official: false,
      accountNumber: synthetic('1212121212', '0100'),
      periodTo: '2026-12-11',
    });
    expect(st.transactions).toHaveLength(3);
    expect(st.transactions[0]).toMatchObject({
      bookedAt: '2026-06-30',
      amount: 4,
      counterpartyName: 'Komerční banka',
      bankTxId: '213669493684187.000001',
      bankCategory: 'Ostatní',
    });
    expect(st.transactions[1]).toMatchObject({
      amount: -168900,
      counterpartyAccount: '1313131313/9909',
      message: 'OBJEDNAVKA 123 NA ESHOP.CZ',
      vs: '123',
      ks: '308',
      bankTxId: 'RX3B9BBQH1040EGX',
      bankCategory: 'Nákupy',
    });
    expect(st.transactions[2]).toMatchObject({
      amount: 5000000,
      counterpartyName: 'Jan Novák',
      counterpartyAccount: '1414141414/9910',
    });
    expect(checkBalance(st).status).toBe('unknown');
  });
});

describe('Moneta', () => {
  const st = parseStatement(moneta);
  it('reads debit and credit columns and symbols by row', () => {
    expect(st).toMatchObject({
      accountNumber: synthetic('1515151515', '0600'),
      statementNo: '2022/9',
      periodFrom: '2022-09-01',
      periodTo: '2022-09-30',
      openingBalance: 62433,
      closingBalance: 130033,
    });
    expect(st.transactions).toEqual([
      expect.objectContaining({
        amount: 100000,
        counterpartyAccount: '1616161616/9911',
        counterpartyName: 'Firma s.r.o.',
        vs: '1810600061',
        ss: '21081101',
        message: 'AV: Splátka úvěru',
        valueAt: '2022-09-01',
      }),
      expect.objectContaining({ bookedAt: '2022-09-13', amount: -32400, vs: null, ks: null }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Partners', () => {
  const st = parseStatement(partners);
  it('groups record lines by vertical gaps', () => {
    expect(st).toMatchObject({
      accountNumber: '1818181818/6363',
      periodFrom: '2026-10-13',
      periodTo: '2026-12-11',
      openingBalance: 0,
      closingBalance: 180569,
    });
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2026-12-11',
        amount: 180000,
        kind: 'Příchozí platba',
        counterpartyName: 'Eva Testová',
        counterpartyAccount: '1919191919/6363',
        bankTxId: '01a26444-99e3-7c41-80e2-6f10de1b5644',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-30',
        valueAt: '2026-12-01',
        amount: 670,
        kind: 'Úroky',
      }),
      expect.objectContaining({ bookedAt: '2026-11-04', amount: -101, kind: 'Odchozí platba' }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Raiffeisenbank', () => {
  const st = parseStatement(rb);
  it('reads three-row records, continuation lines and fees', () => {
    expect(st).toMatchObject({
      accountNumber: synthetic('2121212121', '5500'),
      statementNo: '11',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      openingBalance: 10000,
      closingBalance: 6100,
    });
    expect(st.transactions).toHaveLength(3);
    expect(st.transactions[0]).toMatchObject({
      amount: -2900,
      bankCategory: 'Poplatek',
      kind: 'Vedení účtu',
      ks: '898',
      bankTxId: '9839290998',
    });
    expect(st.transactions[0]!.message).toContain('Přímé bankovnictví');
    expect(st.transactions[1]).toMatchObject({
      amount: -500,
      vs: '55',
      counterpartyAccount: '2222222222/9913',
      counterpartyName: 'Jan Novák',
      message: 'Děkuji',
    });
    expect(st.transactions[2]).toMatchObject({ amount: -500, kind: 'Poplatek' });
    expect(checkBalance(st).status).toBe('ok');
  });
});
