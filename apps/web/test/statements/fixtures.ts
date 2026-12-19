import { L } from './helpers';

// Synthetic statements that copy each bank's PDF layout (positions, labels), never real data.

export const airbank = [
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

export const csas = [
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

/** Řádek „Ceny za služby“ s cenami na dalších řádcích a datum provedení na druhém řádku záznamu. */
export const csasServiceFees = [
  L(1, 798, [173, 'Účet Test'], [415, 'Období: 01.01.2025 - 31.03.2025']),
  L(1, 786, [173, 'Číslo účtu/kód banky: 000000-4444444444/9904'], [485, 'Číslo výpisu: 001']),
  L(1, 740, [43, 'Měna účtu: CZK']),
  L(1, 569, [43, 'Počáteční zůstatek:'], [214, '100.00']),
  L(1, 540, [43, 'Konečný zůstatek:'], [231, '150.00']),
  ...csas.slice(5, 9),
  L(
    1,
    459,
    [48, '12.01.2025'],
    [99, 'Příchozí úhrada'],
    [244, '000000-6666666666/9906'],
    [521, '+60.00'],
  ),
  L(1, 450, [48, '11.01.2025'], [244, 'Eva Testová']),
  L(1, 437, [99, '11.01.2025']),
  L(1, 425, [48, '31.01.2025'], [99, 'Ceny za služby']),
  L(1, 414, [99, 'Cena za vedení účtu'], [530, '0.00']),
  L(1, 402, [99, 'Děkujeme za aktivní využívání služeb.']),
  L(1, 390, [48, '31.03.2025'], [99, 'Ceny za služby']),
  L(1, 378, [99, 'Cena za vedení účtu'], [519, '-8.00']),
  L(1, 366, [99, 'Výběr z bankomatu'], [519, '-2.00']),
  L(1, 354, [244, 'Konečný zůstatek:'], [509, '150.00']),
  L(1, 39, [43, 'Česká spořitelna, a.s., Praha 4'], [504, 'strana'], [540, '1/1']),
];

export const csasFeeOverview = [
  L(1, 659, [43, 'Výpis poplatků']),
  L(1, 633, [43, 'za rok 2025']),
  L(1, 43, [42, 'Česká spořitelna, a.s., Praha 4, Olbrachtova 1929/62']),
  L(2, 774, [241, 'Výpis poplatků']),
  L(2, 649, [45, 'Název účtu'], [173, 'Plus účet']),
  L(2, 633, [45, 'Identifikační údaje účtu'], [173, '000000-4444444444/9904']),
  L(2, 603, [45, 'Období'], [173, 'Od 01.01.2025 do 31.12.2025']),
  L(2, 468, [45, 'Zaplacené poplatky celkem (zaplacené poplatky za balíček']),
  L(2, 461, [499, '1 200,00 Kč']),
  L(2, 454, [45, 'služeb a další poplatky celkem)']),
  L(2, 429, [45, 'Zaplacené úroky celkem'], [511, '0,00 Kč']),
  L(2, 402, [45, 'Připsané úroky celkem'], [511, '0,00 Kč']),
  L(2, 43, [42, 'Česká spořitelna, a.s., Praha 4, Olbrachtova 1929/62']),
];

const csasExportFooter = (page: number, pages: number) => [
  L(
    page,
    40,
    [57, 'Česká spořitelna, a.s., Praha 4, Olbrachtova 1929/62'],
    [496, `Strana ${page}/${pages}`],
  ),
  L(page, 31, [57, 'zapsaná v obchodním rejstříku'], [481, 'GEVO001_20260724']),
];

/** Export transakční historie z Georgu (nejnovější nahoře, po měsících). */
export const csasExport = [
  L(1, 728, [57, 'Export transakční historie']),
  L(1, 683, [57, 'Typ produktu: Plus účet'], [300, 'Od:'], [489, '01.11.2026']),
  L(1, 672, [57, 'Majitel: Test Testový'], [300, 'Do:'], [489, '16.12.2026']),
  L(1, 649, [57, 'Číslo účtu: 000000-4444444444/9904']),
  L(1, 628, [300, 'Počáteční zůstatek:'], [465, '1 000,00 Kč']),
  L(1, 584, [300, 'Konečný zůstatek:'], [465, '1 500,00 Kč']),
  L(1, 562, [57, 'Prosinec 2026']),
  L(
    1,
    543,
    [62, '11.12.2026'],
    [116, 'Domov Test'],
    [300, 'Variabilní symbol: 77'],
    [476, '-1 200,00 Kč'],
  ),
  L(1, 532, [116, '000035-5555555555/9905'], [300, 'Konstantní symbol: 0308']),
  L(1, 522, [116, 'Trvalý příkaz'], [300, 'Specifický symbol: 9']),
  L(1, 511, [116, 'Nájem prosinec']),
  L(1, 501, [116, 'ID transakce: TEST0001']),
  L(
    1,
    476,
    [62, '07.12.2026'],
    [116, 'Obchod Test'],
    [300, 'Variabilní symbol: 5122026'],
    [488, '-300,00 Kč'],
  ),
  L(1, 466, [62, 'provedeno'], [116, 'Platba kartou'], [300, 'Konstantní symbol: 1178']),
  L(1, 456, [62, '05.12.2026'], [116, '451161XXXXXX0000']),
  L(1, 445, [116, 'ID transakce: TEST0002']),
  ...csasExportFooter(1, 2),
  L(2, 794, [57, 'Listopad 2026']),
  L(2, 774, [62, '20.11.2026'], [116, 'Eva Testová'], [479, '2 000,00 Kč']),
  L(2, 764, [116, '000000-6666666666/9906']),
  L(2, 754, [116, 'Příchozí úhrada']),
  L(2, 744, [116, 'ID transakce: TEST0003']),
  L(2, 717, [62, '01.11.2026'], [116, 'XNA'], [501, '0,00 Kč']),
  L(2, 707, [116, 'Založení účtu']),
  L(2, 681, [
    57,
    'Export transakční historie ke dni 16.12.2026, 17:16 obsahuje pouze zaúčtované transakce.',
  ]),
  ...csasExportFooter(2, 2),
];

export const fio = [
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

export const kb = [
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

export const moneta = [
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

export const partners = [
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

export const rb = [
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

/** Výpis RB „dle PSD“ (do roku 2018): data bez roku, dvouřádkové záznamy, poplatek v druhém řádku. */
export const rbPsd = [
  L(
    1,
    784,
    [302, 'Bankovní výpis dle PSD za měsíc:'],
    [408, 'leden Za období'],
    [468, '01.01.2018/31.01.2018'],
  ),
  L(1, 774, [518, 'Strana'], [540, '1/1']),
  L(1, 734, [29, 'Číslo účtu:'], [160, '000000-2121212121/5500']),
  L(1, 714, [29, 'Měna:'], [160, 'CZK']),
  L(1, 693, [29, 'Počáteční zůstatek'], [267, '100.00']),
  L(1, 633, [29, 'Konečný zůstatek'], [256, '1 090.00']),
  L(1, 623, [36, 'Z toho blokováno'], [276, '0.00'], [588, 'DMT0000000001 • T 1']),
  L(1, 590, [577, 'TISK: test • 01.01.2026 10:00:00']),
  L(1, 575, [23, 'Zpráva pro klienta']),
  L(1, 555, [23, 'webových stránkách banky na adrese www.rb.cz.']),
  L(1, 530, [23, 'Pohyby na běžném účtu']),
  L(
    1,
    515,
    [24, 'Datum'],
    [81, 'Číslo účtu'],
    [224, 'Název účtu'],
    [367, 'VS'],
    [422, 'Valuta'],
    [482, 'Směna'],
    [548, 'Částka'],
  ),
  L(
    1,
    505,
    [24, 'Kód transakce'],
    [81, 'Typ transakce'],
    [224, 'Poznámka'],
    [367, 'SS'],
    [422, 'KS'],
    [475, 'Poplatek'],
    [546, 'Zpráva'],
  ),
  L(
    1,
    492,
    [24, '03.01.'],
    [81, '000000-2222222222/0100'],
    [223, 'Firma s.r.o.'],
    [366, '20180001'],
    [421, '03.01.'],
    [531, '1 000.00'],
  ),
  L(1, 482, [24, '3100000001'], [81, 'Příchozí platba'], [223, 'Faktura']),
  L(
    1,
    470,
    [24, '05.01.'],
    [81, '000000-3333333333/5500'],
    [223, 'PK:123456XXXXXX0000'],
    [421, '30.12.'],
    [545, '-6.00'],
  ),
  L(1, 460, [24, '123456'], [81, 'Platba kartou'], [223, 'OBCHOD, PRAHA, CZE'], [421, '1178']),
  L(
    1,
    448,
    [24, '15.01.'],
    [81, '000000-4444444444/0710'],
    [366, '55'],
    [421, '15.01.'],
    [545, '-2.00'],
  ),
  L(
    1,
    438,
    [24, '3100000002'],
    [81, 'Trvalý převod'],
    [223, 'záloha'],
    [421, '0558'],
    [554, '-2.00'],
  ),
  L(1, 258, [23, 'Rozpis poplatků']),
  L(1, 243, [24, 'Datum'], [60, 'Rozpis poplatku pro transakci 3100000002'], [410, 'Částka']),
  L(1, 230, [24, '15.01.'], [60, 'Informace o zůstatku'], [403, '2.00 CZK']),
];

/** Rozvržení RB 2018–2022: poplatek těsně u částky, razítko tisku uprostřed tabulky, zalomená kategorie. */
export const rbNarrow = [
  L(1, 760, [430, 'Výpis z běžného účtu'], [380, 'poř. č. 1 za období 1.1.2021 - 31.1.2021']),
  L(1, 618, [42, 'Číslo účtu:'], [160, '000000-2121212121/5500 CZK']),
  L(1, 638, [42, 'Počáteční zůstatek:'], [238, '100.00']),
  L(1, 617, [42, 'Konečný zůstatek:'], [220, '1 080.81'], [588, '0000aaaa1111bbbb • T 1']),
  L(1, 590, [577, 'TISK: test • 01.01.2026 10:00:00']),
  L(
    1,
    550,
    [42, 'Datum'],
    [118, 'Kategorie transakce'],
    [216, 'Typ transakce'],
    [364, 'VS'],
    [426, 'Poplatek'],
    [483, 'Částka'],
  ),
  L(
    1,
    539,
    [42, 'Valuta'],
    [118, 'Číslo protiúčtu'],
    [216, 'Zpráva'],
    [364, 'KS'],
    [483, 'Původní částka'],
  ),
  L(
    1,
    528,
    [42, 'Kód transakce'],
    [118, 'Název protiúčtu'],
    [216, 'Poznámka'],
    [364, 'SS'],
    [483, 'Kurz'],
  ),
  L(
    1,
    500,
    [42, '4.1.2021'],
    [119, 'Platba'],
    [216, 'Jednorázová úhrada'],
    [455, '-0.19'],
    [521, '-1.00 CZK'],
  ),
  L(1, 489, [42, '4.1.2021'], [119, '000000-3333333333/5500']),
  L(1, 478, [42, '4000000001'], [119, 'Jan Novák']),
  L(
    1,
    460,
    [42, '13.1.2021'],
    [119, 'Výběr hotovosti z'],
    [216, 'Výběr hotovosti z bankomatu'],
    [500, '-1 500.00 CZK'],
  ),
  L(1, 450, [119, 'bankomatu']),
  L(1, 440, [42, '11.1.2021'], [119, 'KS:1178'], [364, '1178']),
  L(1, 430, [42, '4000000002'], [119, 'JAN NOVÁK'], [216, 'PK: 123456XXXXXX0000']),
  L(
    2,
    724,
    [42, 'Datum'],
    [118, 'Kategorie transakce'],
    [216, 'Typ transakce'],
    [364, 'VS'],
    [426, 'Poplatek'],
    [483, 'Částka'],
  ),
  L(2, 616, [588, '0000aaaa1111bbbb • T 1']),
  L(
    2,
    590,
    [42, '30.1.2021'],
    [119, 'Platba'],
    [216, 'Příchozí úhrada'],
    [500, '2 482.00 CZK'],
    [577, 'TISK: test • 01.01.2026 10:00:00'],
  ),
  L(2, 579, [42, '30.1.2021'], [119, '000000-2222222222/0100']),
  L(2, 568, [42, '4000000003'], [119, 'Firma s.r.o.']),
  L(2, 20, [35, 'Raiffeisenbank a.s., Hvězdova 1716/2b, 140 78 Praha 4']),
];

const creditasHeader = [
  L(1, 784, [346, 'VÝPIS Z BĚŽNÉHO ÚČTU']),
  L(1, 692, [343, 'Jan Novák']),
  L(
    1,
    587,
    [45, 'Číslo účtu:'],
    [125, '000000-1234567890/9902'],
    [295, 'Název produktu:'],
    [394, 'Běžný účet FO'],
  ),
  L(1, 565, [45, 'Období výpisu:'], [125, '1.11.2026 - 30.11.2026'], [295, 'Měna:'], [394, 'CZK']),
  L(1, 541, [45, 'Číslo výpisu:'], [125, '11 / 2026'], [295, 'Frekvence:'], [394, 'Měsíčně']),
  L(1, 473, [45, 'Počáteční zůstatek:'], [125, '1 027,53'], [295, 'Připsáno:'], [394, '0,00']),
  L(1, 451, [45, 'Konečný zůstatek:'], [125, '1 027,53'], [295, 'Odepsáno:'], [394, '0,00']),
];
const creditasFooter = [L(1, 49, [45, 'Banka CREDITAS a.s., Sokolovská 1, 186 00 Praha 8'])];

export const creditas = [
  ...creditasHeader,
  L(1, 395, [45, 'Během období výpisu nebyly zpracovány žádné transakce.']),
  ...creditasFooter,
];

const creditasTable = (page: number, y: number) => [
  L(
    page,
    y,
    [48, 'Zaúčtování'],
    [102, 'Typ transakce'],
    [181, 'Číslo účtu / karty'],
    [295, 'Detaily'],
    [498, 'Částka v CZK'],
  ),
  L(page, y - 9, [48, 'Provedení'], [102, 'Číslo transakce'], [181, 'Název']),
];

/** Převod z jiného účtu, platba kartou v cizí měně (přes dvě strany) a splátka úvěru bance. */
export const creditasWithMovements = [
  ...creditasHeader.map((l) =>
    l.text.startsWith('Konečný') ? L(1, 451, [45, 'Konečný zůstatek:'], [125, '210,03']) : l,
  ),
  ...creditasTable(1, 400),
  L(
    1,
    373,
    [45, '3.11.2026'],
    [102, 'Příchozí úhrada'],
    [181, '000000-2222222222/0800'],
    [295, 'VS:0012345'],
    [514, '2 500,00'],
  ),
  L(1, 363, [102, '1000000001'], [181, 'Karel Testovací'], [295, 'Okamžitá platba']),
  L(
    1,
    348,
    [45, '5.11.2026'],
    [102, 'Odchozí úhrada'],
    [181, '123456******7890'],
    [295, 'Testovací obchod'],
    [523, '-317,50'],
  ),
  L(1, 339, [45, '4.11.2026'], [102, '1000000002'], [295, 'Dublin IRL']),
  L(1, 329, [295, '-12,70 EUR']),
  ...creditasFooter,
  ...creditasTable(2, 716),
  L(2, 688, [295, 'Kurz 25,0000 CZK/EUR']),
  L(
    2,
    660,
    [45, '20.11.2026'],
    [102, 'Splátka úroku'],
    [181, 'Banka CREDITAS'],
    [295, 'Úhrada úroků z úvěru 999'],
    [512, '-3 000,00'],
  ),
  L(2, 651, [102, '1000000003']),
  L(2, 640, [45, 'Informace k pojištění pohledávek z vkladů: Vklad podléhá ochraně.']),
  L(2, 49, [45, 'Banka CREDITAS a.s., Sokolovská 1, 186 00 Praha 8']),
];

/** Konec roku 2020: stejná tabulka, hlavička částečně anglicky a s řádkem navíc. */
export const creditasEnglishHeader = creditasWithMovements.flatMap((l) =>
  l.text.startsWith('Zaúčtování')
    ? [
        L(l.page, l.y, [48, 'Posting'], [116, 'Typ transakce'], [196, 'Account number / Payment']),
        L(l.page, l.y - 9, [48, 'realizationed'], [116, 'Číslo transakce'], [196, 'Card Number']),
        L(l.page, l.y - 19, [196, 'Account Type Name']),
      ]
    : l.text.startsWith('Provedení')
      ? []
      : [l],
);

/** Výpis do října 2020: jiná hlavička a čtyřřádkové záznamy. */
export const creditasOld = [
  L(1, 793, [321, 'VÝPIS ZE SPOŘICÍHO ÚČTU']),
  L(1, 670, [45, 'Účet:'], [164, '000000-1234567890/9902']),
  L(1, 659, [45, 'Měna:'], [164, 'CZK']),
  L(1, 619, [45, 'Číslo výpisu:'], [164, '10 / 2020']),
  L(1, 597, [45, 'Období výpisu:'], [164, '1.10.2020 - 31.10.2020']),
  L(1, 580, [45, 'Počáteční zůstatek:'], [164, '100,00']),
  L(1, 546, [45, 'Konečný zůstatek:'], [164, '1 100,50']),
  L(1, 463, [48, 'Datum realizace'], [139, 'Číslo účtu'], [343, 'VS'], [525, 'Částka']),
  L(1, 454, [48, 'Datum zaúčtování'], [400, 'částka/Měna']),
  L(1, 444, [48, 'Číslo transakce'], [139, 'Název účtu'], [343, 'KS'], [530, 'Měna']),
  L(1, 435, [48, 'Typ transakce'], [139, 'Poznámka'], [343, 'SS'], [505, 'Měnový kurz']),
  L(1, 417, [139, '000000-2222222222/0800'], [343, '77'], [519, '1 000,00']),
  L(1, 404, [48, '2.10.2020']),
  L(1, 392, [48, '1000000004'], [139, 'Karel Testovací'], [534, 'CZK']),
  L(1, 380, [48, 'Příchozí úhrada'], [139, 'Splátka']),
  L(1, 251, [530, '0,50']),
  L(1, 239, [48, '31.10.2020']),
  L(1, 227, [48, '1000000005'], [139, 'Banka CREDITAS'], [534, 'CZK']),
  L(1, 214, [48, 'Úrok'], [139, 'Úrok z kladného zůstatku']),
  ...creditasFooter,
];

export const csasIncoming = `Dobrý den, pane Nováku,

na účet Osobní účet - Jan 000000-1111111111/9901 právě dorazila platba ve výši 1 250,50 Kč.

Na účtu je nově k dispozici 10 000,00 Kč.

Vaše Česká spořitelna

Informace o transakci

Datum a čas platby: 13. 12. 2026 19:23
Směr platby: příchozí
Číslo účtu: 000000-1111111111 <tel:1111111111>/9901

Číslo účtu protistrany: 000000-2222222222/9902

Částka v měně transakce: 1 250,50 Kč
Částka v měně účtu: 1 250,50 Kč

Konstantní symbol: 0

Zpráva pro příjemce: Test platby`;

export const conseqFooter = (page: number) => [
  L(page, 41, [37, 'doc-ver: SYNTHETIC'], [546, `Strana ${page}`]),
  L(page, 28, [42, 'Conseq Investment Management, a. s.,'], [170, 'Ulice 1, Praha 1, 110 00,']),
];

/** Čtvrtletní výpis z investičního účtu Conseq: dva fondy a hotovost, náklady na druhé straně. */
export const conseq = [
  L(1, 717, [37, 'Výpis z investičního účtu']),
  L(1, 675, [37, 'Klient:'], [108, 'Jan Novák']),
  L(1, 623, [420, 'Datum vystavení:'], [523, '30.09.2026']),
  L(1, 609, [37, 'Číslo smlouvy / název účtu: 1234567890 / Sporeni - test']),
  L(1, 595, [37, 'Investiční program:'], [170, 'Active Invest']),
  L(1, 528, [37, 'Celková hodnota portfolia k datu 30.09.2026:'], [490, '15 100,50 CZK']),
  L(1, 511, [37, 'Zhodnocení portfolia za období od 01.07.2026 do 30.09.2026'], [536, '-0,86%']),
  L(1, 486, [37, 'Stav investičního účtu k datu 30.09.2026']),
  L(1, 474, [37, 'Investiční nástroj']),
  L(
    1,
    468,
    [205, 'Datum ceny'],
    [275, 'Cena / ks'],
    [333, 'Tržní hodnota celkem'],
    [427, 'Směnný'],
    [518, 'Tržní hodnota'],
  ),
  L(
    1,
    460,
    [37, 'ISIN'],
    [228, 'Počet'],
    [277, 'AÚV / ks'],
    [341, 'v měně inv. nástroje'],
    [441, 'kurz'],
    [509, 'v základní měně'],
  ),
  L(1, 450, [37, 'Testovací fond A (CZK)'], [212, '30.09.2026'], [287, '1,5000'], [428, 'CZK/CZK']),
  L(1, 442, [348, '10 000,00'], [395, 'CZK'], [505, '10 000,00 CZK']),
  L(
    1,
    438,
    [37, 'CZ0000000001'],
    [99, 'Cenný papír kol. invest.'],
    [223, '6 666,6667'],
    [438, '1,0000'],
  ),
  L(1, 430, [37, 'Testovací fond B (EUR)'], [212, '29.09.2026'], [287, '2,0000'], [428, 'EUR/CZK']),
  L(1, 422, [348, '200,00'], [395, 'EUR'], [505, '5 000,00 CZK']),
  L(1, 418, [37, 'LU0000000002'], [99, 'Cenný papír kol. invest.'], [223, '100'], [438, '25,0000']),
  L(1, 403, [346, 'Smíšená aktiva celkem:'], [497, '15 000,00 CZK']),
  L(
    1,
    373,
    [37, 'Peněžní zůstatky'],
    [377, 'Zůstatek'],
    [429, 'Směnný'],
    [503, 'Hodnota zůstatku'],
  ),
  L(1, 343, [39, 'CZK'], [370, '100,50 CZK'], [528, '100,50 CZK']),
  L(1, 324, [339, 'Peněžní zůstatky celkem:'], [522, '100,50 CZK']),
  L(1, 294, [37, 'Celková hodnota portfolia :'], [492, '15 100,50 CZK']),
  ...conseqFooter(1),
  L(2, 745, [37, 'Přehled nákladů a pobídek celkem od 01.07.2026 do 30.09.2026']),
  L(2, 694, [39, 'Náklady na investiční nástroje'], [297, '80,25 CZK'], [548, '0,55%']),
  L(2, 665, [39, 'Celkem'], [291, '80,25 CZK'], [545, '0,55%']),
  ...conseqFooter(2),
];

const csobHead = (page: number) => [
  L(page, 796, [34, 'VÝPIS Z ÚČTU']),
  L(page, 762, [34, 'Období:'], [97, '1. 11. 2026 - 30. 11. 2026']),
  L(page, 751, [34, 'Účet:'], [97, '000000-1111111111/9901']),
  L(page, 715, [34, 'Strana:'], [97, `${page}/2`]),
];
const csobFooter = (page: number) => [
  L(page, 34, [34, 'Československá obchodní banka, a. s., Ulice 1, 150 57 Praha 5']),
];
const csobHeader = (page: number, y: number) => [
  L(
    page,
    y,
    [34, 'Datum'],
    [63, 'Označení platby'],
    [227, 'Název protiúčtu'],
    [378, 'Identifikace'],
    [463, 'Částka'],
    [530, 'Zůstatek'],
  ),
  L(
    page,
    y - 9,
    [34, 'Valuta'],
    [63, 'Protiúčet nebo poznámka'],
    [227, 'VS'],
    [306, 'KS'],
    [362, 'SS'],
  ),
];

/** Měsíční výpis ČSOB: převod, platba kartou s místem, platba s VS a poznámkou; pohyb přes stránku. */
export const csob = [
  ...csobHead(1),
  L(1, 692, [34, 'Rok/č. výpisu:'], [97, '2026/11']),
  L(1, 646, [34, 'Měna:'], [97, 'CZK']),
  L(1, 522, [312, 'Počáteční zůstatek:'], [531, '1 000,00']),
  L(1, 511, [312, 'Konečný zůstatek:'], [531, '1 449,00']),
  ...csobHeader(1, 423),
  L(
    1,
    400,
    [34, '03.11.'],
    [63, 'Bezhotovostní převod EB'],
    [227, 'JAN NOVÁK'],
    [396, '101'],
    [465, '500,00'],
    [537, '1 500,00'],
  ),
  L(1, 390, [63, '000000-2222222222/9902'], [298, '0968']),
  L(
    1,
    331,
    [34, '05.11.'],
    [63, 'Transakce platební kartou'],
    [396, '102'],
    [462, '-801,00'],
    [537, '699,00'],
  ),
  L(1, 321, [227, '405000309'], [298, '1178'], [328, '2503106429']),
  L(1, 312, [63, 'Místo: Kavarna Test'], [227, 'Praha 8']),
  L(1, 302, [63, 'Částka: 801 CZK 03.11.2026']),
  ...csobFooter(1),
  ...csobHead(2),
  ...csobHeader(2, 690),
  L(
    2,
    666,
    [34, '16.11.'],
    [63, 'Odchozí úhrada okamžitá'],
    [396, '103'],
    [466, '-250,00'],
    [537, '449,00'],
  ),
  L(2, 657, [34, '17.11.'], [63, '000000-3333333333/9903'], [227, '1066120953'], [298, '0308']),
  L(2, 647, [63, 'OBJEDNAVKA TEST']),
  L(
    2,
    634,
    [34, '30.11.'],
    [63, 'Příchozí úhrada'],
    [227, 'Firma s.r.o.'],
    [396, '104'],
    [458, '1 000,00'],
    [530, '1 449,00'],
  ),
  L(2, 624, [63, '000000-4444444444/9904'], [227, '2026'], [362, '7']),
  L(2, 590, [34, 'Prosíme Vás o včasné překontrolování uvedených údajů.']),
  ...csobFooter(2),
];

const amundiFooter = (page: number) => [
  L(page, 26, [
    43,
    'Výpis z majetkového účtu vlastníka ze samostatné evidence investičních nástrojů vedené',
  ]),
  L(
    page,
    19,
    [43, 'Amundi Czech Republic Asset Management, a.s., IČ: 00000000, se sídlem Ulice 1, Praha.'],
    [522, `Strana ${page}`],
  ),
];
const amundiTableHeader = (y: number) =>
  L(
    1,
    y,
    [47, 'Název fondu'],
    [148, 'Kategorie'],
    [255, 'Počet kusů'],
    [345, 'Cena za kus'],
    [393, 'Datum ceny'],
    [459, 'Celková hodnota'],
    [528, 'Měna'],
  );

/** Zpráva o vývoji majetku Amundi: fondy v CZK (víceřádkové názvy) a v USD, potom pokyny. */
export const amundi = [
  L(1, 782, [198, 'POTVRZENÍ O TRANSAKCI']),
  L(1, 763, [198, 'Zpráva o vývoji majetku k datu 11.12.2026']),
  L(
    1,
    698,
    [83, 'Datum vyhotovení zprávy (výpisu): 11.12.2026'],
    [431, 'Číslo smlouvy: 1234567890'],
  ),
  L(1, 603, [57, 'Klient:'], [139, 'Jan Novák']),
  L(1, 467, [88, 'STAVOVÝ VÝPIS JEDNOTLIVÝCH FONDŮ ČI ETF']),
  amundiTableHeader(439),
  L(1, 425, [47, 'Testovací fond']),
  L(
    1,
    416,
    [47, 'Akcie CZK'],
    [148, 'Akciový fond'],
    [269, '10,0000'],
    [347, '1 000,0000'],
    [400, '10.12.2026'],
    [484, '10 000,00'],
    [528, 'CZK'],
  ),
  L(1, 408, [47, 'Capitalisation']),
  L(
    1,
    394,
    [47, 'Druhý fond'],
    [148, 'Smíšený fond'],
    [247, '2 000,0000'],
    [364, '1,5000'],
    [400, '30.11.2026'],
    [483, '3 000,00'],
    [528, 'CZK'],
  ),
  L(1, 380, [357, 'CELKEM'], [481, '13 000,00'], [528, 'CZK']),
  amundiTableHeader(329),
  L(1, 315, [47, 'Dolarový fond A acc']),
  L(
    1,
    311,
    [148, 'Akciový fond'],
    [268, '5,0000'],
    [358, '20,0000'],
    [401, '10.12.2026'],
    [489, '100,00'],
    [528, 'USD'],
  ),
  L(1, 306, [47, '- USD']),
  L(1, 270, [357, 'CELKEM'], [487, '100,00'], [528, 'USD']),
  L(1, 226, [85, 'POTVRZENÍ O TRANSAKCÍCH (ZMĚNOVÝ VÝPIS)']),
  L(1, 144, [47, 'Dolarový fond A'], [480, '700,00'], [514, 'CZK /']),
  ...amundiFooter(1),
  L(2, 582, [45, 'Doplňující informace']),
  L(2, 564, [47, 'Seznam ISIN kódů a emitentů podílů investičních fondů']),
  L(
    2,
    553,
    [47, 'CZ0000000001 Druhý fond'],
    [302, 'LU0000000002'],
    [353, 'Dolarový fond A acc - USD'],
  ),
  L(2, 544, [47, 'LU0000000003'], [98, 'Testovací fond Akcie CZK Capitalisation']),
  L(2, 515, [47, 'Dodatečné informace spojené s podílovými listy či akciemi']),
  ...amundiFooter(2),
];

/** Čtvrtletní výpis Mintos: jedno portfolio, peněžní účet, poplatky, součet jistin v přehledu účtu. */
export const mintos = [
  L(1, 1099, [123, 'Periodic statement of Financial instruments']),
  L(1, 1063, [31, 'Statement period:'], [114, '01.04.2026 - 30.06.2026']),
  L(1, 1019, [31, 'Client:'], [62, 'Jan Novák']),
  L(1, 1002, [31, 'Investor ID:'], [84, '12345678']),
  L(1, 950, [31, 'Statement currency: EUR'], [145, '(unless stated otherwise)']),
  L(1, 837, [31, 'MINTOS CORE PORTFOLIO']),
  L(1, 819, [31, 'Portfolio'], [126, 'High-Yield']),
  L(1, 802, [126, 'Currency: EUR']),
  L(
    1,
    697,
    [31, 'Opening balance'],
    [126, 'Investments'],
    [221, 'Repayments'],
    [316, 'Sale'],
    [412, 'Closing balance'],
  ),
  L(1, 679, [91, '1,000.00'], [186, '300.50'], [278, '-100.00'], [388, '0.00'], [472, '1,200.50']),
  L(1, 442, [31, 'Total Management fees'], [487, '0.46']),
  L(1, 427, [31, 'TOTAL'], [487, '0.46']),
  L(6, 1100, [
    31,
    'The report provides details of all financial instruments and client funds held by Mintos at the end of June',
  ]),
  L(6, 1065, [31, 'Cash account']),
  L(6, 1046, [31, 'Currency'], [126, 'Opening balance'], [221, 'Closing balance']),
  L(6, 1016, [31, 'EUR'], [126, '84.36'], [221, '20.00']),
  L(6, 976, [30, 'Portfolio Management (MINTOS CORE PORTFOLIO)']),
  L(
    6,
    889,
    [30, 'Set of Notes (Notes'],
    [126, 'LVX0000000001'],
    [210, 'EUR'],
    [322, '292'],
    [403, '1,200.50'],
    [474, '1,190.00'],
  ),
  L(6, 838, [30, 'Total'], [210, 'EUR'], [302, '292'], [392, '1,200.50'], [463, '1,190.00']),
];

export const airbankCardAlert = `Dobrý den,

zůstatek na účtu Běžný účet CZK číslo 000000-1111111111/3030 se snížil o částku 123,45 CZK. Dostupný zůstatek k 7.11.2026 v 09:00 je 876,55 CZK.

Pro úplnost uvádíme detaily této úhrady:

Platba kartou (nezaúčtováno) v TESTOVACI OBCHOD, Brno 1, 000
Částka: 123,45 CZK
Karta: 400000******0001
Datum provedení: 7.11.2026
Kód transakce: 900000000001

Vaše Air Bank`;

export const csobOrderAlert = `---------- Forwarded message ---------
Od: ČSOB <noreply@csob.cz>
Subject: Moje info - Potvrzení přijetí platebního příkazu

Dobrý den,

dne 16.11.2026 jsme přijali následující příkaz.

*Parametry příkazu*
Typ příkazu Okamžitý příkaz k úhradě
Účet 000000-1111111111/0300
Účet protistrany 000000-3333333333/9903
Částka -250,00 CZK
Datum splatnosti 16.11.2026
Variabilní symbol 4321

Přejeme příjemný den.
Vaše ČSOB`;

export const airbankTransferAlert = airbankCardAlert
  .replace(
    'Platba kartou (nezaúčtováno) v TESTOVACI OBCHOD, Brno 1, 000',
    'Odchozí úhrada na účet číslo 000000-3333333333/9903',
  )
  .replace('Datum provedení', 'Datum zaúčtování')
  .replace(
    'Kód transakce: 900000000001',
    'Variabilní symbol: 00000123\nKód transakce: 100000000002',
  );

const jtFooter = (page: number, pages: number) => [
  L(page, 368, [818, '90000001']),
  L(page, 66, [28, `Strana ${page} / ${pages}`]),
  L(page, 52, [28, 'J&T BANKA, a.s., Ulice 1, 100 00 Praha 1, Česká republika, tel.: 800 000 000']),
];

const jtHeader = (period: string) => [
  L(1, 538, [578, 'VÝPIS Z INVESTIČNÍHO PORTFOLIA']),
  L(1, 489, [28, 'Období:'], [82, period]),
  L(1, 477, [28, 'Název:'], [82, 'Jan Novák']),
  L(1, 465, [28, 'Portfolio:'], [82, '12345678']),
  L(1, 453, [28, 'Měna:'], [82, 'CZK']),
  L(1, 441, [28, 'Majitel:'], [82, 'Jan Novák, nar.01.01.1980']),
  L(1, 363, [28, 'Stav na konci období']),
  L(
    1,
    345,
    [28, 'Název'],
    [224, 'Úschova'],
    [321, 'Typ aktiva'],
    [436, 'Počet ks'],
    [513, 'Tržní cena'],
    [618, 'AÚV'],
    [667, 'Tržní hodnota'],
    [757, 'Tržní hodnota'],
  ),
];

/** Měsíční výpis J&T: dvě akcie a peněžní složka, pohyby na druhé straně. */
export const jt = [
  ...jtHeader('01.03.2026 - 31.03.2026'),
  L(1, 312, [28, 'Celkový stav portfolia:'], [751, '30 150,25 CZK']),
  L(1, 298, [28, 'Investiční nástroje'], [751, '29 000,00 CZK']),
  L(
    1,
    282,
    [28, 'Alfa Strojírny a.s.'],
    [224, 'CDCP ČR'],
    [325, 'Akcie'],
    [444, '20'],
    [499, '1 000,00 CZK'],
    [663, '20 000,00 CZK'],
    [756, '20 000,00 CZK'],
  ),
  L(1, 272, [28, 'CZ0000000018']),
  L(
    1,
    257,
    [28, 'BETA NÁPOJE'],
    [224, 'CDCP ČR'],
    [325, 'Akcie'],
    [439, '30'],
    [499, '300,00 CZK'],
    [663, '9 000,00 CZK'],
    [756, '9 000,00 CZK'],
  ),
  L(1, 247, [28, 'CZ0000000026']),
  L(1, 208, [28, 'Peněžní složky'], [760, '1 150,25 CZK']),
  L(1, 192, [28, 'Peněžní složka v CZK'], [668, '1 150,25 CZK'], [760, '1 150,25 CZK']),
  ...jtFooter(1, 2),
  L(2, 540, [28, 'Pohyby za období']),
  L(
    2,
    499,
    [28, 'Datum pohybu'],
    [121, 'Typ pohybu'],
    [280, 'Název'],
    [466, 'Počet ks'],
    [527, 'Poplatek / daň'],
    [592, 'Objem v originální měně'],
    [729, 'Objem v měně platby'],
  ),
  L(
    2,
    488,
    [28, 'Datum zobchodování'],
    [121, 'ID transakce'],
    [280, 'ISIN / trh'],
    [440, 'Hodnota za kus'],
  ),
  L(2, 467, [28, 'JTB-peněžní složka v CZK - stav před'], [776, '500,00 CZK']),
  L(2, 451, [28, '02.03.2026'], [112, 'Vklad klienta'], [756, '10 000,00 CZK']),
  L(2, 440, [28, '02.03.2026'], [112, 'PL:111']),
  L(
    2,
    421,
    [28, '04.03.2026'],
    [112, 'Nákup'],
    [283, 'BETA NÁPOJE'],
    [474, '30 ks'],
    [530, '99,75 CZK / -'],
    [630, '9 150,00 CZK'],
    [753, '-9 249,75 CZK'],
  ),
  L(
    2,
    411,
    [28, '02.03.2026'],
    [112, 'TOP:222, 333/1'],
    [283, 'CZ0000000026/CZ - BCPP'],
    [466, '305,00 CZK'],
  ),
  L(
    2,
    392,
    [28, '20.03.2026'],
    [112, 'Dividenda'],
    [283, 'Alfa Strojírny a.s.'],
    [479, '20 ks'],
    [530, '- / 15,00 CZK'],
    [630, '100,00 CZK'],
    [753, '85,00 CZK'],
  ),
  L(2, 382, [28, '10.03.2026'], [112, 'TOP:444/1'], [283, 'CZ0000000018'], [466, '5,00 CZK']),
  L(
    2,
    362,
    [28, '11.03.2026'],
    [112, 'Poplatek - evidence inv. Nástrojů'],
    [530, '0,83 CZK / 0,17 CZK'],
    [753, '-1,00 CZK'],
  ),
  L(2, 352, [28, '09.03.2026'], [112, 'TOP:555/1']),
  L(2, 340, [28, 'Poznámka: 02/2026']),
  L(2, 322, [28, '25.03.2026'], [112, 'Výběr klienta'], [756, '-184,00 CZK']),
  L(2, 312, [28, '25.03.2026'], [112, 'PL:666']),
  L(2, 294, [28, 'JTB-peněžní složka v CZK - stav po'], [760, '1 150,25 CZK']),
  L(2, 280, [28, 'Vysvětlivky:']),
  L(2, 269, [
    28,
    'Výpis zobrazuje stavy počítané podle data vypořádání – tzv. Vypořádané portfolio.',
  ]),
  ...jtFooter(2, 2),
];

/** Výpis J&T portfolia bez majetku a bez pohybů (starší titulek). */
export const jtEmpty = [
  ...jtHeader('01.08.2025 - 31.08.2025').map((l) =>
    l.text === 'VÝPIS Z INVESTIČNÍHO PORTFOLIA' ? L(1, 538, [578, 'VÝPIS Z OBCHODOVÁNÍ']) : l,
  ),
  L(1, 312, [28, 'Celkový stav portfolia:'], [751, '0,00 CZK']),
  L(1, 298, [28, 'Není evidován žádný majetek']),
  L(1, 280, [28, 'Vysvětlivky:']),
  ...jtFooter(1, 1),
];

/** Roční přehled nákladů a pobídek J&T. */
export const jtCosts = [
  L(1, 538, [300, 'PŘEHLED NÁKLADŮ A POBÍDEK']),
  L(1, 489, [28, 'Klient:'], [150, 'Jan Novák']),
  L(1, 465, [28, 'Portfolio:'], [150, '12345678']),
  L(1, 400, [
    40,
    'pobídek v souvislosti s finančními nástroji nebo investičními službami, které byly realizovány v období 01.01.2025 -',
  ]),
  L(1, 389, [40, '31.12.2025.']),
  L(1, 360, [52, 'Náklady na služby'], [250, '12,00 CZK'], [500, 'N/A']),
  L(1, 330, [52, 'Náklady celkem'], [250, '12,00 CZK'], [500, 'N/A']),
  ...jtFooter(1, 1),
];

const csasMuFooter = (page: number) => [
  L(
    page,
    39,
    [43, 'Česká spořitelna, a.s., Praha 4, Olbrachtova 1929/62, PSČ 140 00, IČO: 45244782,'],
    [540, `${page}/2`],
  ),
];

const csasMuHeader = (page: number) => [
  L(page, 800, [184, 'Přehled obchodů']),
  L(page, 789, [435, 'Období:'], [466, '01.07.2026 - 02.10.2026']),
  L(page, 786, [184, 'Výpis z majetkového účtu']),
];

/** ČS výpis z majetkového účtu: pravidelný nákup fondu, burzovní nákup a cena za vedení. */
export const csasMu = [
  ...csasMuHeader(1),
  L(1, 738, [43, 'Číslo majetkového účtu: 7654321']),
  L(1, 728, [43, 'Majitel: Jan Novák']),
  L(1, 535, [
    44,
    'PODÍLOVÉ LISTY A DALŠÍ CENNÉ PAPÍRY KOLEKTIVNÍHO INVESTOVÁNÍ - Provedené pokyny a transakce',
  ]),
  L(
    1,
    524,
    [44, 'Podání pokynu/Valuta'],
    [147, 'Produkt'],
    [354, 'Počet CP'],
    [459, 'Objem obchodu v měně'],
  ),
  L(1, 515, [44, 'Pokyn/Služba'], [147, 'ISIN'], [354, 'Cena'], [516, 'obchodu']),
  L(1, 506, [44, 'Provedení pokynu'], [147, 'Měna obchodu'], [354, 'Směnný kurz']),
  L(1, 497, [44, 'Číslo pokynu'], [147, 'Měna úhrady']),
  L(
    1,
    449,
    [44, '06.03.2026 07:33:22'],
    [147, 'Gama Global Equity'],
    [354, '0.053'],
    [525, '1 497.87'],
  ),
  L(1, 440, [44, 'Pravidelný nákup PL'], [147, 'LU0000000003'], [354, '9 146.52 k'], [534, '0.00']),
  L(1, 431, [354, '07.07.2026'], [525, '484.77']),
  L(1, 422, [43, '07.07.2026'], [147, 'CZK'], [533, '13.10']),
  L(1, 413, [43, '11111111'], [537, '1.45']),
  L(1, 404, [147, 'Gama Asset Management B.V.']),
  L(1, 300, [
    44,
    'CENNÉ PAPÍRY OBCHODOVANÉ NA BURZÁCH A JINÝCH TRZÍCH - Provedené pokyny a transakce',
  ]),
  L(
    1,
    290,
    [44, 'Podání pokynu/Valuta'],
    [147, 'Název'],
    [340, 'Počet CP'],
    [489, 'Objem obchodu'],
  ),
  L(1, 270, [44, '29.08.2026 16:20:04'], [147, 'DELTA LÉKÁRNY'], [340, '150'], [514, '25 740.00']),
  L(1, 261, [44, 'Nákup CP/Limit'], [147, 'CZ0000000034'], [340, '171.00'], [514, '25 650.00']),
  L(1, 252, [44, '29.08.2026 16:20:05'], [147, 'CZK'], [340, '0.00'], [534, '0.00']),
  L(1, 243, [44, '02.09.2026'], [147, 'BCPP'], [340, '0.00'], [530, '90.00']),
  L(1, 234, [44, '22222222']),
  L(1, 60, [43, 'Pokračování na další straně']),
  ...csasMuFooter(1),
  ...csasMuHeader(2),
  L(2, 535, [44, 'SPRÁVA MAJETKOVÉHO ÚČTU']),
  L(
    2,
    524,
    [44, 'Rozhodné datum'],
    [126, 'Splatnost'],
    [176, 'Typ služby'],
    [361, 'Cena'],
    [534, 'Stav'],
  ),
  L(2, 515, [361, 'Měna'], [497, 'Datum úhrady']),
  L(
    2,
    505,
    [44, '30.09.2026'],
    [126, '02.10.2026'],
    [176, 'Cena za vedení investic'],
    [361, '3.43'],
    [508, 'Neuhrazeno'],
  ),
  L(2, 496, [176, 'Vedení evidence CP za 3. kvartál 2026'], [361, 'CZK']),
  L(2, 484, [43, 'Instrukce k uhrazení']),
  L(2, 443, [43, 'VYSVĚTLIVKY']),
  ...csasMuFooter(2),
];

function jtAccountFooter(page: number, pages: number) {
  return [
    L(page, 796.6, [475.7, 'VÝPIS Z ÚČTU']),
    L(page, 777.6, [482.7, 'BĚŽNÝ ÚČET']),
    L(
      page,
      78.7,
      [42.5, `Strana č.: ${page}/${pages}`],
      [457.6, 'Číslo účtu: 000000-6666666666/9910'],
    ),
    L(page, 56.2, [42.5, 'J&T BANKA, a.s., Ulice 1, 100 00 Praha 1, Česká republika']),
  ];
}

function jtAccountTableHeader(page: number, y: number) {
  return [
    L(
      page,
      y,
      [42.5, 'Datum'],
      [99.2, 'Typ transakce'],
      [288.6, 'Číslo protiúčtu'],
      [501.8, 'Částka (CZK)'],
    ),
    L(
      page,
      y - 12.5,
      [42.5, 'Valuta'],
      [99.2, 'Zpráva pro příjemce'],
      [288.6, 'Název protiúčtu'],
      [517, 'Poplatek'],
    ),
    L(page, y - 24.7, [99.2, 'Detail transakce']),
  ];
}

export const jtAccount = [
  ...jtAccountFooter(1, 2),
  L(1, 704.8, [42.5, 'Číslo účtu:'], [138.1, '000000-6666666666/9910']),
  L(1, 681.3, [42.5, 'Název účtu:'], [138.1, 'NOVÁK, JAN']),
  L(1, 670, [42.5, 'Měna účtu:'], [138.1, 'CZK']),
  L(1, 658.6, [42.5, 'Za období:'], [138.1, '01. 03. 2026 - 31. 03. 2026'], [311.8, '10000 Praha']),
  L(1, 647.3, [42.5, 'Datum výpisu:'], [138.1, '31. 03. 2026']),
  L(1, 635.9, [42.5, 'Číslo výpisu:'], [138.1, '2/2026']),
  L(1, 541.8, [42.5, 'Souhrn']),
  L(1, 529.5, [42.5, 'Aktuální úroková sazba (p.a.):'], [518.7, '0,00 %']),
  L(1, 171.6, [42.5, 'Počáteční zůstatek'], [515.2, '1,00'], [537.3, 'CZK']),
  L(1, 160.3, [42.5, 'Obrat kredit (připsáno)'], [488.2, '600,00'], [537.6, 'CZK']),
  L(1, 149, [42.5, 'z toho připsané hrubé úroky (+)'], [508.5, '0,00'], [537.7, 'CZK']),
  L(1, 137.6, [42.5, 'Obrat debet (odečteno)'], [485.1, '- 550,00'], [537.6, 'CZK']),
  L(1, 126.3, [42.5, 'z toho poplatky (-)'], [508.5, '0,00'], [537.7, 'CZK']),
  L(1, 114.9, [42.5, 'Konečný zůstatek'], [515.2, '51,00'], [537.3, 'CZK']),
  L(1, 471, [42.5, 'Rozpis transakcí']),
  ...jtAccountTableHeader(1, 450),
  L(
    1,
    425,
    [42.5, '13. 03. 2026'],
    [99.2, 'Příchozí úhrada tuzemská'],
    [288.6, '000000-7777777777/9907'],
    [512.4, '500,00'],
  ),
  L(1, 412.7, [42.5, '13. 03. 2026'], [99.2, '---'], [288.6, 'JAN NOVÁK']),
  L(1, 400.6, [99.2, 'Okamžitá platba realizovaná 13. 03. 2026']),
  L(
    1,
    375,
    [42.5, '13. 03. 2026'],
    [99.2, 'Investování - nákup'],
    [288.6, '0001234567.0001'],
    [509.4, '-450,00'],
  ),
  L(1, 362.8, [42.5, '13. 03. 2026'], [99.2, 'Banka protiúčtu: 5800'], [288.6, 'J&T BANKA, a.s.']),
  L(
    1,
    337,
    [42.5, '27. 03. 2026'],
    [99.2, 'Příchozí úhrada tuzemská'],
    [288.6, '0001234567.0001/5800'],
    [512.4, '100,00'],
  ),
  ...jtAccountFooter(2, 2),
  ...jtAccountTableHeader(2, 740),
  L(2, 715, [42.5, '27. 03. 2026'], [99.2, 'VS:100012345'], [288.6, 'J&T BANKA, a.s.']),
  L(
    2,
    690,
    [42.5, '30. 03. 2026'],
    [99.2, 'Odchozí úhrada tuzemská'],
    [288.6, '000000-7777777777/9907'],
    [509.4, '-100,00'],
  ),
  L(2, 677.8, [42.5, '30. 03. 2026'], [99.2, 'VS:0000000000'], [520, '0,00']),
  L(2, 640, [
    42.5,
    'Váš vklad je chráněn v rámci zákonného systému pojištění pohledávek z vkladů.',
  ]),
].sort((a, b) => a.page - b.page || b.y - a.y);

function revolutPage(page: number, company: string) {
  return [
    L(page, 757, [448, 'Výpis v EUR']),
    L(page, 744, [438, 'Vygenerováno dne 15. 12. 2026']),
    L(page, 731, [490, company]),
    L(page, 96, [85, 'Nahlásit ztrátu nebo krádež karty'], [220, 'Právní text o ochraně peněz.']),
    L(page, 46, [40, `© 2026 ${company}`], [503, 'Strana'], [529, String(page)]),
  ];
}

const revolutTable = (page: number, y: number) =>
  L(
    page,
    y,
    [43, 'Datum'],
    [125, 'Popis'],
    [335, 'Odchozí peníze'],
    [417, 'Příchozí peníze'],
    [523, 'Zůstatek'],
  );

export const revolut = [
  ...revolutPage(1, 'Revolut Ltd'),
  L(1, 689, [40, 'JAN NOVÁK']),
  L(1, 666, [40, 'Ulice 1'], [353, 'IBAN'], [387, 'XX00TEST00000000000001']),
  L(1, 653, [40, '10000'], [353, 'BIC'], [387, 'TESTXX21']),
  L(1, 630, [40, 'Praha'], [353, 'IBAN'], [387, 'XX00TEST00000000000002']),
  L(1, 484, [40, 'Souhrn zůstatku'], [461, 'Od 1. března 2019 do 6. října 2020']),
  L(
    1,
    452,
    [43, 'Produkt'],
    [253, 'Počáteční zůstatek'],
    [335, 'Odchozí peníze'],
    [417, 'Příchozí peníze'],
  ),
  L(
    1,
    426,
    [43, 'Účet (elektronické peníze)'],
    [253, '0,00€'],
    [335, '1 010,00€'],
    [417, '1 100,00€'],
    [531, '90,00€'],
  ),
  L(
    1,
    402,
    [43, 'Osobní a Skupinové Kapsy'],
    [253, '0,00€'],
    [335, '0,00€'],
    [417, '0,10€'],
    [535, '0,10€'],
  ),
  L(
    1,
    383,
    [43, 'Celkem'],
    [253, '0,00€'],
    [335, '1 010,00€'],
    [417, '1 100,10€'],
    [531, '90,10€'],
  ),
  L(1, 318, [40, 'Transakce účtu od 1. března 2019 do 6. října 2020']),
  revolutTable(1, 293),
  L(1, 273, [43, '22. 7. 2019'], [125, 'Směněno na EUR'], [417, '1 100,00€'], [526, '1 100,00€']),
  L(1, 266, [417, '27 500,00 CZK']),
  L(
    1,
    249,
    [43, '23. 7. 2019'],
    [125, 'Převod pro uživatele EVA NOVÁ'],
    [335, '10,00€'],
    [526, '1 090,00€'],
  ),
  L(1, 242, [125, 'Reference: Oběd']),
  L(1, 237, [125, 'Komu: EVA NOVÁ']),
  L(1, 220, [43, '24. 7. 2019'], [125, 'Obchod Alfa'], [335, '1 000,00€'], [531, '90,00€']),
  L(1, 213, [125, 'Komu: Obchod Alfa, Město']),
  L(1, 208, [125, 'Karta: 123456******0000']),
  L(1, 180, [40, 'Transakce v Osobních a Skupinových Kapsách od 1. března 2019 do 6. října 2020']),
  revolutTable(1, 160),
  L(1, 140, [43, '3. 10. 2020'], [125, 'Cashback'], [417, '0,10€'], [535, '0,10€']),
  ...revolutPage(2, 'Revolut Bank UAB'),
  L(2, 484, [40, 'Souhrn zůstatku'], [456, 'Od 6. října 2020 do 15. prosince 2026']),
  L(
    2,
    452,
    [43, 'Produkt'],
    [253, 'Počáteční zůstatek'],
    [335, 'Odchozí peníze'],
    [417, 'Příchozí peníze'],
  ),
  L(
    2,
    426,
    [43, 'Účet (běžný účet)'],
    [253, '90,00€'],
    [335, '40,00€'],
    [417, '25,00€'],
    [531, '75,00€'],
  ),
  L(2, 389, [43, 'Celkem'], [253, '90,00€'], [335, '40,00€'], [417, '25,00€'], [531, '75,00€']),
  L(2, 324, [40, 'Transakce účtu od 6. října 2020 do 15. prosince 2026']),
  revolutTable(2, 300),
  L(2, 280, [43, '5. 1. 2022'], [125, 'Platba od FIRMA AS'], [417, '25,00€'], [526, '115,00€']),
  L(2, 273, [125, 'Reference: Withdrawal']),
  L(2, 268, [125, 'Od: FIRMA AS, XX00TEST00000000000003']),
  L(2, 250, [43, '14. 12. 2026'], [125, 'Služba Beta'], [335, '40,00€'], [531, '75,00€']),
  L(2, 243, [125, 'Kurz Revolutu 1,00€ = 1,07$ (kurz ECB * 1,00€ = 1,08$)'], [335, '42,80$']),
  L(2, 238, [125, 'Komu: Beta, Inc., Web']),
  L(2, 233, [125, 'Karta: 123456******0000']),
  L(2, 200, [40, 'Vráceno z 6. října 2020 na 15. prosince 2026']),
  L(
    2,
    180,
    [43, 'Datum začátku'],
    [125, 'Popis'],
    [335, 'Odchozí peníze'],
    [417, 'Příchozí peníze'],
  ),
  L(2, 160, [43, '23. 10. 2020'], [125, 'Zrušená platba'], [335, '5,00€']),
];

const revolutTradingHeader = (page: number) => [
  L(page, 773, [397, 'Account Statement']),
  L(page, 761, [450, 'Generated on the 15 Dec 2026']),
  L(page, 712, [60, 'Ulice 1'], [298, 'Period'], [356, '08 Oct 2019 - 15 Dec 2026']),
  L(page, 705, [298, 'Account name'], [356, 'Jan Novák']),
  L(page, 698, [60, 'Praha'], [298, 'Account number'], [356, '12345678']),
];

export const revolutTrading = [
  ...revolutTradingHeader(1),
  L(1, 646, [60, 'USD Account summary']),
  L(1, 632, [179, 'Starting'], [278, 'Ending']),
  L(1, 617, [60, 'Positions Value'], [179, 'US$0'], [258, 'US$1,200.50']),
  L(1, 603, [60, 'Cash value*'], [179, 'US$0'], [273, 'US$5.25']),
  L(1, 588, [60, 'Total'], [179, 'US$0'], [258, 'US$1,205.75']),
  L(1, 541, [60, 'USD Portfolio breakdown']),
  L(
    1,
    527,
    [60, 'Symbol'],
    [95, 'Company'],
    [240, 'ISIN'],
    [313, 'Quantity'],
    [354, 'Price'],
    [405, 'Value'],
    [496, '% of Portfolio'],
  ),
  L(
    1,
    512,
    [60, 'ALFA'],
    [95, 'Alfa Corp'],
    [240, 'US0000000018'],
    [313, '10'],
    [354, 'US$100.05'],
    [405, 'US$1,000.50'],
    [516, '82.98%'],
  ),
  L(
    1,
    498,
    [60, 'BETA'],
    [95, 'Beta Software Inc'],
    [240, 'US0000000026'],
    [313, '2'],
    [354, 'US$100'],
    [405, 'US$200'],
    [516, '16.59%'],
  ),
  L(1, 386, [60, 'Positions Value'], [405, 'US$1,200.50'], [514, '99.56%']),
  L(1, 372, [60, 'Cash value'], [405, 'US$5.25'], [518, '0.44%']),
  L(1, 319, [60, 'USD Transactions']),
  L(
    1,
    305,
    [60, 'Date'],
    [139, 'SymbolType'],
    [353, 'Quantity'],
    [390, 'Price'],
    [427, 'SideValue'],
    [476, 'Fees'],
    [501, 'Commission'],
  ),
  L(
    1,
    290,
    [60, '08 Oct 2019 04:50:15 GMT'],
    [160, 'Cash top-up'],
    [439, 'US$1,500'],
    [476, 'US$0'],
    [520, 'US$0'],
  ),
  L(
    1,
    276,
    [60, '09 Oct 2019 15:56:34 GMT'],
    [139, 'ALFA'],
    [160, 'Trade - Market'],
    [353, '10'],
    [390, 'US$100'],
    [427, 'Buy US$1,001.23'],
    [476, 'US$0'],
    [512, 'US$1.23'],
  ),
  L(
    1,
    262,
    [60, '10 Oct 2019 15:56:34 GMT BETATrade - Market'],
    [353, '3.5'],
    [390, 'US$100.00Sell US$349.99'],
    [476, 'US$0.01'],
    [520, 'US$0'],
  ),
  L(
    1,
    247,
    [60, '31 Oct 2019 23:25:09 GMT'],
    [160, 'Custody fee'],
    [439, '-US$0.02'],
    [476, 'US$0'],
    [520, 'US$0'],
  ),
  L(
    1,
    233,
    [60, '14 Feb 2020 07:13:48 GMT'],
    [139, 'ALFA'],
    [160, 'Dividend'],
    [439, 'US$4.24'],
    [476, 'US$0'],
    [520, 'US$0'],
  ),
  L(
    1,
    219,
    [60, '31 Aug 2020 08:17:45 GMT'],
    [139, 'ALFA'],
    [160, 'Stock split'],
    [353, '5'],
    [439, 'US$0'],
    [476, 'US$0'],
    [520, 'US$0'],
  ),
  L(
    2,
    784,
    [60, '06 Aug 2023 08:22:20 GMT'],
    [160, 'Transfer from Revolut Bank UAB to Revolut Securities Europe UAB'],
    [439, 'US$4.24'],
    [476, 'US$0'],
    [520, 'US$0'],
  ),
  L(
    2,
    770,
    [60, '25 Jun 2024 04:10:09 GMT'],
    [160, 'Cash withdrawal'],
    [439, '-US$847.73'],
    [476, 'US$0'],
    [520, 'US$0'],
  ),
  L(3, 646, [60, 'EUR Account summary']),
  L(3, 617, [60, 'Positions Value'], [179, '€0'], [289, '€0']),
  L(3, 603, [60, 'Cash value*'], [179, '€0'], [289, '€0']),
  L(3, 588, [60, 'Total'], [179, '€0'], [289, '€0']),
  L(3, 541, [60, 'EUR Portfolio breakdown']),
  L(3, 512, [60, 'Positions Value'], [366, '€0'], [526, '0%']),
  L(3, 445, [60, 'EUR Transactions']),
  L(4, 741, [60, 'Glossary']),
];

export const revolutPnl = [
  L(1, 544, [680, 'Sells Summary']),
  L(1, 538, [178, 'USD Profit and Loss Statement']),
  L(1, 530, [680, 'Gross Proceeds'], [770, 'US$1,000.00']),
  L(
    1,
    515,
    [178, 'Period'],
    [251, '08 Oct 2019 - 14 Dec 2026'],
    [680, 'Cost Basis'],
    [770, 'US$900.00'],
  ),
  L(
    1,
    501,
    [28, 'Ulice 1'],
    [178, 'Account number'],
    [251, '12345678'],
    [680, 'Gross PnL'],
    [775, 'US$100.00'],
  ),
  L(1, 493, [178, 'USD Account number'], [251, 'ABCDEF0123456789']),
  L(1, 461, [680, 'Net other income'], [780, 'US$4.24']),
  L(1, 420, [28, '© 2026 Revolut Securities Europe UAB']),
];

/** Novější podoba upozornění ČS (George): „Z účtu“ a „Na účet“ místo „Číslo účtu“. */
export const csasOutgoingFromTo = `Dobrý den, pane Nováku,

z účtu Osobní účet - Jan 000000-1111111111/0800 odešla platba ve výši 1 000,00 Kč .

Na účtu zůstává k dispozici 0,00 Kč.

Vaše Česká spořitelna

Informace o transakci

Datum a čas platby: 14. 12. 2026 17:04

Směr platby: odchozí

Z účtu: 000000-1111111111/0800

Na účet: 000000-3333333333/9903

Částka v měně transakce: 1 000,00 Kč

Částka v měně účtu: 1 000,00 Kč

Konstantní symbol: 0`;

export const csasCardAlert = `Dobrý den, pane Nováku,

potvrzujeme platbu kartou 0001 ve výši 1 419,00 Kč ze dne 16. 12. 2026 u TESTOVACI.SLUZBA.COM .

Na účtu Osobní účet - Jan 000000-1111111111 je k dispozici 3 304,80 Kč .

Česká spořitelna`;

export const csasBalanceInfo = `Dobrý den,

dostupný zůstatek na Vašem účtu 000000-1111111111 k 14.12.2026 00:45 je 0,00 USD.

Vaše Česká spořitelna`;

export const gmailForwardingConfirmation = `Účet jan@example.com žádá o automatické přeposílání e‑mailů na vaši
e‑mailovou
adresu vypisy+test@example.com.

potvrďte žádost kliknutím na následující odkaz:

https://mail.google.com/mail/vf-%5BTEST%5D-TEST

Děkujeme, že používáte Gmail.`;

export const airbankNamedTransferAlert = airbankTransferAlert
  .replace('Odchozí úhrada na účet číslo', 'Odchozí úhrada na účet TESTOVACI FIRMA A.S. číslo')
  .replace(
    'Variabilní symbol: 00000123',
    'Variabilní symbol: 00000123\nZpráva pro příjemce: 0\n0\n000000000001',
  );

export const airbankIncomingAlert = airbankCardAlert
  .replace('se snížil o částku', 'se zvýšil o částku')
  .replace(
    'Platba kartou (nezaúčtováno) v TESTOVACI OBCHOD, Brno 1, 000',
    'Příchozí úhrada z účtu NOVAK JAN číslo 000000-2222222222/9902',
  )
  .replace('Karta: 400000******0001\n', '')
  .replace('Datum provedení', 'Datum zaúčtování')
  .replace('Kód transakce: 900000000001', 'Kód transakce: 100000000003');
