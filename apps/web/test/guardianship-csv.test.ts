import { describe, expect, it } from 'vitest';
import { computeReport, type ReportInput } from '../src/guardianship/compute';
import type { ReportData } from '../src/guardianship/read';
import { reportCsv } from '../src/guardianship/routes';

const tx = (id: string, date: string, amount: number, type: string, category: string | null) => ({
  bank: { id, account_id: 'a', date, amount, currency: 'CZK' },
  ledger: {
    id,
    account_id: 'a',
    date,
    currency: 'CZK',
    category_id: category,
    type,
    amount,
    amount_czk: amount,
    cash: 0,
  },
});
const rows = [
  tx('i1', '2024-01-10', 500, 'income', 'pension'),
  tx('e1', '2024-02-01', -300, 'expense', 'care'),
  tx('inv', '2024-02-15', -200, 'investment', null),
  tx('tt', '2024-03-01', -400, 'tenant_transfer', null),
  tx('p1', '2024-03-10', -100, 'expense', null),
  tx('own', '2024-03-15', -50, 'internal_transfer', null),
];
const input: ReportInput = {
  year: 2024,
  asOf: '2024-03-31',
  accounts: [
    { id: 'a', name: 'Účet A', currency: 'CZK', tracked: 1, opened_at: null, closed_at: null },
  ],
  statements: [
    {
      id: 's1',
      account_id: 'a',
      period_from: '2024-01-01',
      period_to: '2024-03-31',
      opening_balance: 1_000,
      closing_balance: 450,
      verified: 1,
      imported: 1,
    },
  ],
  bankTx: rows.map((r) => r.bank),
  ledger: rows.map((r) => r.ledger),
  lines: [
    { id: 'L-in', kind: 'income', name: 'Důchod', sort: 1, archived: 0 },
    { id: 'L-care', kind: 'expense', name: 'Péče', sort: 1, archived: 0 },
  ],
  mappings: [
    { id: 'm1', line_id: 'L-in', category_id: 'pension' },
    { id: 'm2', line_id: 'L-care', category_id: 'care' },
  ],
  costs: [
    {
      id: 'c1',
      incurred_on: '2024-03-05',
      purpose: 'Léky',
      kind: 'cost',
      amount: 100,
      currency: 'CZK',
      payer: 'Opatrovník',
      payer_person_id: null,
      source_ref: 'účtenka 1',
      document_id: null,
      line_id: 'L-care',
      note: null,
    },
  ],
  settlements: [
    {
      id: 'S1',
      transaction_id: 'p1',
      account_id: 'a',
      paid_on: '2024-03-10',
      amount: -100,
      currency: 'CZK',
      note: null,
    },
  ],
  allocations: [{ id: 'A1', settlement_id: 'S1', cost_id: 'c1', amount: 100, currency: 'CZK' }],
  external: [
    {
      id: 'x1',
      subscription: 'Syntetická služba',
      date: '2024-03-20',
      amount: 50,
      currency: 'CZK',
    },
  ],
};

describe('CSV podkladu', () => {
  it('obsahuje vše ze stránky včetně pohybů mimo příjmy a výdaje', () => {
    const report = computeReport(input);
    const data = {
      settings: {
        id: 'settings',
        enabled: 1,
        ward_label: 'Opatrovanec X',
        case_ref: 'Sp 0/2024',
        note: null,
      },
      lines: input.lines,
      mappings: input.mappings,
      categories: [],
      today: '2024-04-02',
      report,
      costs: input.costs,
      settlements: input.settlements,
      narratives: [{ id: 'n1', year: 2024, title: 'Bydlení', body: '=SUM(A1)', sort: 0 }],
      sources: new Map(),
      persons: new Map(),
      documents: new Map(),
      accounts: new Map(),
      claimed: new Set(),
    } as unknown as ReportData;
    const csv = reportCsv(data);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv.slice(1).split('\r\n')).toEqual([
      'oddil;polozka;mesic;mena;castka;castka_kc;zdroje;poznamka',
      'upozorneni;"Podklad – návrh k přepsání. Není ověřeným soudním formulářem ani podaným vyúčtováním; nic se neodesílá.";;;;;;',
      'stav;neúplný nebo neověřený;;;;;;"k 31. 03. 2024; blokujících mezer 1"',
      'hlavicka;Opatrovanec X;;;;;;"spisová značka Sp 0/2024; období 01. 01. 2024 až 31. 12. 2024; sestaveno 02. 04. 2024"',
      'mezera;period_open;;;;;;Rok není uzavřený: podklad je jen k 31. 03. 2024, další měsíce chybí.',
      'informace;external_payments;;;;;;1 plateb předplatného z účtu či karty jiné rodiny je uvedeno zvlášť a nezapočítává se samo jako náklad ani proplacení.',
      'pocatecni_zustatek;Účet A;2023-12-31;CZK;10,00;;s1;ověřený výpisem',
      'konecny_zustatek;Účet A;2024-03-31;CZK;4,50;;s1;ověřený výpisem',
      'navaznost;Účet A;;CZK;-5,50;;;"navazuje; rozdíl 0,00"',
      'navaznost_mesic;Účet A;2024-01;CZK;5,00;;s1;"počáteční 10,00 (ověřený výpisem); konečný neznámý (nedoloženo); nelze ověřit"',
      'navaznost_mesic;Účet A;2024-02;CZK;-5,00;;;"počáteční neznámý (nedoloženo); konečný neznámý (nedoloženo); nelze ověřit"',
      'navaznost_mesic;Účet A;2024-03;CZK;-5,50;;s1;"počáteční neznámý (nedoloženo); konečný 4,50 (ověřený výpisem); nelze ověřit"',
      'prijmy;Důchod;;CZK;5,00;5,00;i1;z účtů',
      'prijmy_celkem;;;CZK;5,00;5,00;;',
      'vydaje;Péče;;CZK;3,00;3,00;e1;z účtů',
      'vydaje;Péče;;CZK;1,00;1,00;c1;hrazeno opatrovníkem',
      'vydaje_celkem;;;CZK;4,00;4,00;;',
      'mesic_prijmy;;2024-01;CZK;5,00;5,00;;',
      'mesic_vydaje;;2024-02;CZK;3,00;3,00;;',
      'mesic_vydaje;;2024-03;CZK;1,00;1,00;;',
      'vlastni_prevody_vylouceno;;;CZK;-0,50;-0,50;own;"1 pohybů; mimo příjmy a výdaje"',
      'mimo_prijmy_vydaje;Investice;;CZK;-2,00;-2,00;inv;"1 pohybů; mimo příjmy a výdaje"',
      'mimo_prijmy_vydaje;Převody mezi rodinami;;CZK;-4,00;-4,00;tt;"1 pohybů; mimo příjmy a výdaje"',
      'naklad_opatrovnika;Léky;2024-03-05;CZK;1,00;1,00;c1;"Opatrovník; účtenka 1; řádek Péče; proplaceno 1,00, zbývá 0,00, proplaceno později 0,00"',
      'naklady_celkem;vzniklo;;CZK;1,00;1,00;;',
      'naklady_celkem;proplaceno;;CZK;1,00;1,00;;',
      'naklady_celkem;zbyva;;CZK;0,00;0,00;;',
      'dorovnani;proplacení;2024-03-10;CZK;-1,00;;p1;nepřiřazeno 0,00',
      'prirazeni;Léky;2024-03-05;CZK;1,00;;p1 c1;',
      'platba_jine_rodiny;Syntetická služba;2024-03-20;CZK;0,50;;;"předplatné z účtu či karty jiné rodiny; není automaticky nákladem ani proplacením"',
      "slovni_cast;Bydlení;;;;;;'=SUM(A1)",
      '',
    ]);
    expect(report.totals.expense).toEqual([{ currency: 'CZK', amountMinor: 400, czkMinor: 400 }]);
  });
});
