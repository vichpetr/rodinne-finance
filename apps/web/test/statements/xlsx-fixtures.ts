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
