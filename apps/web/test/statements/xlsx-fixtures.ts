import { utils, write } from 'xlsx';

const GEORGE_HEADER = [
  'Own account name',
  'Own Account Number',
  'Processing Date',
  'Partner Name',
  'Partner Account Number',
  'Bank code',
  'Incoming Amount',
  'Outgoing Amount',
  'Currency',
  'Variable Symbol',
  'Category',
  'Reference ID',
];
export function george(rows: unknown[][], formulaTotals = false): Uint8Array {
  const book = utils.book_new();
  utils.book_append_sheet(
    book,
    utils.aoa_to_sheet([['Export transakcí'], GEORGE_HEADER, ...rows]),
    'Pohyby',
  );
  if (formulaTotals) {
    const sheet = book.Sheets.Pohyby!;
    for (const c of [6, 7]) {
      const col = utils.encode_col(c);
      sheet[utils.encode_cell({ r: rows.length, c })] = {
        t: 'n',
        v: 0,
        f: `SUM(${col}3:${col}${rows.length})`,
      };
    }
  }
  return new Uint8Array(write(book, { type: 'array', bookType: 'xlsx' }));
}

/** Daňový podklad Zonky (syntetický): souhrn nahoře, participace s ročními součty, vzorce. */
export function zonkyTax(): Uint8Array {
  const book = utils.book_new();
  const sheet = utils.aoa_to_sheet([
    [null, null, 'Podklady pro daňové přiznání'],
    [],
    [null, null, null, 'Do 31.12.2025', 2026, 'Celkem'],
    [null, null, 'Výdaje'],
    [],
    [null, 'Upozornění: Air Bank a.s., provozovatel Zonky, neposkytuje daňové poradenství.'],
    [],
    [null, null, 'Detailní přehled jednotlivých participací'],
    ['ID investice', 'Smlouva', 'Název', 'Datum', 'Investice do 31.12.2025', 'Investice 2026'],
    [1, '000000001', 'Testovací půjčka', '1.2.2025', -200, 0],
  ]);
  utils.book_append_sheet(book, sheet, 'Zonky - 2026');
  return new Uint8Array(write(book, { type: 'array', bookType: 'xlsx' }));
}
