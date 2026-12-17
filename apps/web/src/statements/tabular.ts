import { read, utils } from 'xlsx';
import { clean, emptyTx, parseAccount, parseMoney, StatementFormatError, symbol } from './common';
import type { BankId, ParsedStatement, ParsedTransaction } from './types';

const MAX_ROWS = 20_000;
const MAX_COLUMNS = 100;
type Cell = string | number | Date | boolean | null;

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  const pushCell = () => {
    row.push(cell);
    if (row.length > MAX_COLUMNS) throw new StatementFormatError('Export má příliš mnoho sloupců');
    cell = '';
    closed = false;
  };
  const pushRow = () => {
    pushCell();
    if (row.some((v) => v.trim())) rows.push(row);
    if (rows.length > MAX_ROWS + 100)
      throw new StatementFormatError('Export má příliš mnoho řádků');
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
        closed = true;
      } else cell += c;
    } else if (c === ';') pushCell();
    else if (c === '\r' || c === '\n') {
      pushRow();
      if (c === '\r' && text[i + 1] === '\n') i++;
    } else if (c === '"' && cell === '' && !closed) quoted = true;
    else if (closed || c === '"') throw new StatementFormatError('Neplatné uvozovky v CSV');
    else cell += c;
  }
  if (quoted) throw new StatementFormatError('Neukončené uvozovky v CSV');
  if (cell || row.length || closed) pushRow();
  return rows;
}

const MAX_XLSX_EXPANDED = 50 * 1024 * 1024;

const invalidXlsx = () =>
  new StatementFormatError('Neplatný nebo příliš velký XLSX archiv po rozbalení');

type ZipEntry = { method: number; compressed: number; size: number; local: number };

/**
 * Centrální adresář ZIPu přesně tak, jak ho čte SheetJS: konec adresáře hledá od konce souboru
 * a pro položky bere počet záznamů na disku, proto obojí musí sedět s jediným platným koncem.
 */
function xlsxEntries(data: Uint8Array): ZipEntry[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
    if (
      view.getUint32(i, true) === 0x06054b50 &&
      i + 22 + view.getUint16(i + 20, true) === data.length
    ) {
      end = i;
      break;
    }
  }
  if (end < 0) throw invalidXlsx();
  for (let i = data.length - 4; i > end; i--)
    if (view.getUint32(i, true) === 0x06054b50) throw invalidXlsx();
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  let offset = view.getUint32(end + 16, true);
  if (
    count === 0 ||
    count > 256 ||
    view.getUint16(end + 8, true) !== count ||
    offset + directorySize !== end ||
    view.getUint16(end + 4, true) !== 0 ||
    view.getUint16(end + 6, true) !== 0
  )
    throw invalidXlsx();
  const entries: ZipEntry[] = [];
  let expanded = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) throw invalidXlsx();
    const size = view.getUint32(offset + 24, true);
    expanded += size;
    if (expanded > MAX_XLSX_EXPANDED) throw invalidXlsx();
    entries.push({
      method: view.getUint16(offset + 10, true),
      compressed: view.getUint32(offset + 20, true),
      size,
      local: view.getUint32(offset + 42, true),
    });
    offset +=
      46 +
      view.getUint16(offset + 28, true) +
      view.getUint16(offset + 30, true) +
      view.getUint16(offset + 32, true);
  }
  if (offset !== end) throw invalidXlsx();
  return entries;
}

function checkXlsxArchive(data: Uint8Array): void {
  xlsxEntries(data);
}

async function inflatedSize(bytes: Uint8Array, limit: number): Promise<number | null> {
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return size;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
    }
  } catch {
    return null;
  }
}

/**
 * Velikosti v ZIPu jsou jen tvrzení odesílatele a čistě JS inflate v SheetJS je nehlídá. Před
 * parsováním proto každou položku nativně rozbalí a ověří, že dá přesně deklarovanou velikost.
 */
export async function verifyXlsxArchive(data: Uint8Array): Promise<void> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (const entry of xlsxEntries(data)) {
    const { local } = entry;
    if (local + 30 > data.length || view.getUint32(local, true) !== 0x04034b50) throw invalidXlsx();
    if (view.getUint16(local + 8, true) !== entry.method) throw invalidXlsx();
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + entry.compressed > data.length) throw invalidXlsx();
    if (entry.method === 0) {
      if (entry.compressed !== entry.size) throw invalidXlsx();
      continue;
    }
    if (entry.method !== 8) throw invalidXlsx();
    const size = await inflatedSize(data.subarray(start, start + entry.compressed), entry.size);
    if (size !== entry.size) throw invalidXlsx();
  }
}

function decodeCsv(data: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data);
  } catch {
    return new TextDecoder('windows-1250', { fatal: true, ignoreBOM: false }).decode(data);
  }
}

function date(value: Cell): string {
  let iso: string;
  if (value instanceof Date) iso = value.toISOString().slice(0, 10);
  else {
    const m =
      /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?: (?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/.exec(
        String(value ?? '').trim(),
      );
    if (!m) throw new StatementFormatError('Neplatné datum v exportu');
    iso = `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  }
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso)
    throw new StatementFormatError('Neplatné datum v exportu');
  return iso;
}

function amount(value: Cell): number {
  const result =
    typeof value === 'number' ? Math.round(value * 100) : parseMoney(String(value ?? ''));
  if (result === null || !Number.isSafeInteger(result))
    throw new StatementFormatError('Neplatná částka v exportu');
  if (typeof value === 'number' && Math.abs(value * 100 - result) > 0.00001)
    throw new StatementFormatError('Částka v exportu má více než dvě desetinná místa');
  return result;
}

/**
 * Daňové podklady Zonky (Investor i Rentiér) mají jen roční součty investic, poplatků a výnosů po
 * participacích, bez čísla účtu, stavu portfolia a datovaných pohybů; nic z nich nejde věrně
 * zapsat jako pohyb ani snímek účtu.
 */
function zonkyTaxReport(rows: Cell[][]): string | null {
  const head = rows.slice(0, 20).flatMap((r) => r.map((v) => String(v ?? '')));
  if (!head.some((v) => v.trim() === 'Podklady pro daňové přiznání')) return null;
  if (!head.some((v) => /\bZonky\b/.test(v))) return null;
  return 'Daňový podklad Zonky obsahuje jen roční součty po participacích bez stavu portfolia, čísla účtu a datovaných pohybů, proto se neimportuje. Hodnotu portfolia zadejte jako snímek a roční poplatky jako náklad za období (Investice).';
}

export function parseTabularStatement(data: Uint8Array, filename: string): ParsedStatement {
  let rows: Cell[][];
  let formulaTotals = false;
  if (/\.xlsx$/i.test(filename)) {
    checkXlsxArchive(data);
    const book = read(data.slice(), {
      type: 'array',
      cellDates: true,
      sheets: 0,
      sheetRows: MAX_ROWS + 102,
    });
    const sheet = book.Sheets[book.SheetNames[0] ?? ''];
    if (!sheet) throw new StatementFormatError('V XLSX chybí první list');
    const range = utils.decode_range(sheet['!fullref'] ?? sheet['!ref'] ?? 'A1');
    if (range.e.r >= MAX_ROWS + 100 || range.e.c >= MAX_COLUMNS)
      throw new StatementFormatError('Export je příliš rozsáhlý');
    rows = utils.sheet_to_json<Cell[]>(sheet, { header: 1, defval: null, blankrows: true });
    const reverseCountIndex = rows
      .slice()
      .reverse()
      .findIndex((row) => row.includes('Transactions:'));
    const countRowIndex = reverseCountIndex < 0 ? -1 : rows.length - 1 - reverseCountIndex;
    if (countRowIndex > 0) {
      const countCol = rows[countRowIndex]!.indexOf('Transactions:');
      formulaTotals = [countCol, countCol + 1].every(
        (c) =>
          !!sheet[utils.encode_cell({ r: range.s.r + countRowIndex - 1, c: range.s.c + c })]?.f,
      );
    }
    rows = rows.filter((row) => row.some((value) => value !== null && value !== ''));
  } else rows = parseCsv(decodeCsv(data));

  const zonky = zonkyTaxReport(rows);
  if (zonky) throw new StatementFormatError(zonky);

  const headerAt = rows.findIndex((r) =>
    r.some((v) =>
      ['Own account name', 'Datum provedení', 'číslo účtu'].includes(String(v ?? '').trim()),
    ),
  );
  if (headerAt < 0 || headerAt > 100) throw new StatementFormatError('Neznámá hlavička exportu');
  const header = rows[headerAt]!.map((v) => String(v ?? '').trim());
  if (new Set(header.filter(Boolean)).size !== header.filter(Boolean).length)
    throw new StatementFormatError('Export obsahuje duplicitní sloupce');
  const has = (name: string) => header.includes(name);
  const bank: BankId = has('Own account name')
    ? 'csas'
    : has('Zaúčtovaná částka')
      ? 'rb'
      : has('Částka v měně účtu')
        ? 'airbank'
        : has('datum zaúčtování') && has('částka')
          ? 'csob'
          : (() => {
              throw new StatementFormatError('Nepodporovaný formát exportu');
            })();
  const required =
    bank === 'csas'
      ? ['Own Account Number', 'Processing Date', 'Outgoing Amount', 'Incoming Amount', 'Currency']
      : bank === 'airbank'
        ? ['Datum provedení', 'Částka v měně účtu', 'Poplatek v měně účtu', 'Měna účtu']
        : bank === 'rb'
          ? ['Číslo účtu', 'Datum provedení', 'Zaúčtovaná částka', 'Poplatky', 'Měna účtu']
          : ['číslo účtu', 'datum zaúčtování', 'částka', 'měna'];
  if (required.some((name) => !has(name)))
    throw new StatementFormatError('V exportu chybí povinné sloupce');
  if (/\.xlsx$/i.test(filename) && bank !== 'csas')
    throw new StatementFormatError('Nepodporovaný XLSX export');
  const transactions: ParsedTransaction[] = [];
  let accountNumber: string | null = null;
  let currency: string | null = null;
  let dataRows = rows.slice(headerAt + 1);
  let totals: { incoming: number; outgoing: number; count: number } | null = null;
  if (bank === 'csas' && dataRows.length >= 2) {
    const countRow = dataRows[dataRows.length - 1]!;
    const totalRow = dataRows[dataRows.length - 2]!;
    const incoming = header.indexOf('Incoming Amount');
    const outgoing = header.indexOf('Outgoing Amount');
    const onlyAmounts = (row: Cell[]) =>
      row.every((v, i) => v === null || v === '' || i === incoming || i === outgoing);
    if (countRow[incoming] === 'Transactions:' && onlyAmounts(countRow) && onlyAmounts(totalRow)) {
      const count = Number(countRow[outgoing]);
      if (!Number.isSafeInteger(count) || count < 0)
        throw new StatementFormatError('Neplatný počet pohybů v exportu');
      totals = {
        incoming: formulaTotals ? 0 : amount(totalRow[incoming] ?? null),
        outgoing: formulaTotals ? 0 : amount(totalRow[outgoing] ?? null),
        count,
      };
      dataRows = dataRows.slice(0, -2);
    }
  }
  for (const row of dataRows) {
    if (transactions.length >= MAX_ROWS)
      throw new StatementFormatError('Export má příliš mnoho pohybů');
    if (!/\.xlsx$/i.test(filename) && row.length !== header.length)
      throw new StatementFormatError('Počet sloupců pohybu nesedí s hlavičkou CSV');
    const get = (name: string): Cell => {
      const v = row[header.indexOf(name)];
      return v === '' || v === undefined ? null : v;
    };
    const text = (name: string) => clean(String(get(name) ?? ''));
    const join = (...names: string[]) => clean(names.map(text).filter(Boolean).join(' | '));
    const own =
      bank === 'airbank'
        ? (() => {
            const n = /(?:^|[/\\])airbank_((?:\d{1,6}-)?\d{2,10})_/i.exec(filename)?.[1];
            return n ? `${n}/3030` : null;
          })()
        : text(
            bank === 'csas' ? 'Own Account Number' : bank === 'rb' ? 'Číslo účtu' : 'číslo účtu',
          );
    const account = parseAccount(own ?? undefined);
    const curr = text(bank === 'csas' ? 'Currency' : bank === 'csob' ? 'měna' : 'Měna účtu');
    if (!account || !curr || !/^[A-Z]{3}$/.test(curr))
      throw new StatementFormatError('V exportu chybí platný účet nebo měna');
    if ((accountNumber && accountNumber !== account) || (currency && currency !== curr))
      throw new StatementFormatError('Export obsahuje více účtů nebo měn');
    accountNumber = account;
    currency = curr;
    const tx = emptyTx();
    tx.currency = curr;
    if (bank === 'csas') {
      tx.bookedAt = date(get('Processing Date'));
      const incoming = get('Incoming Amount');
      const outgoing = get('Outgoing Amount');
      if (incoming === null && outgoing === null)
        throw new StatementFormatError('V pohybu chybí částka');
      const credit = amount(incoming ?? 0);
      const debit = amount(outgoing ?? 0);
      if (credit < 0 || debit > 0 || (credit !== 0 && debit !== 0))
        throw new StatementFormatError('Neplatná znaménka příjmu a výdaje v exportu George');
      tx.amount = debit + credit;
      const cp = text('Partner Account Number');
      tx.counterpartyAccount = parseAccount(
        cp && !cp.includes('/') ? `${cp}/${text('Bank code') ?? ''}` : (cp ?? undefined),
      );
      tx.counterpartyName = text('Partner Name');
      tx.kind = text('Transaction Type');
      tx.message = join(
        'Message for recipient',
        'Message for me',
        'Note',
        'Card Location',
        'Order/Approval name',
        'Instrument Investment Name',
      );
      tx.vs = symbol(text('Variable Symbol'));
      tx.ks = symbol(text('Constant Symbol'));
      tx.ss = symbol(text('Specific Symbol'));
      tx.bankCategory = text('Category');
      tx.bankTxId = text('Reference ID');
    } else if (bank === 'airbank') {
      tx.bookedAt = date(get('Datum zaúčtování') ?? get('Datum provedení'));
      tx.valueAt = date(get('Datum provedení'));
      const fee = get('Poplatek v měně účtu');
      if (fee !== null && amount(fee) !== 0)
        throw new StatementFormatError(
          'Air Bank CSV s nenulovým poplatkem zatím nelze načíst; nahraj PDF výpis',
        );
      tx.amount = amount(get('Částka v měně účtu'));
      tx.counterpartyAccount = parseAccount(text('Číslo účtu protistrany') ?? undefined);
      tx.counterpartyName = text('Název protistrany');
      tx.kind = text('Typ úhrady');
      tx.message = join(
        'Zpráva pro příjemce',
        'Poznámka k úhradě',
        'Poznámka pro mne',
        'Obchodní místo',
      );
      tx.vs = symbol(text('Variabilní symbol'));
      tx.ks = symbol(text('Konstantní symbol'));
      tx.ss = symbol(text('Specifický symbol'));
      tx.bankCategory = text('Kategorie plateb');
      tx.bankTxId = text('Referenční číslo');
    } else if (bank === 'rb') {
      const fee = get('Poplatky');
      if (fee !== null && amount(fee) !== 0)
        throw new StatementFormatError(
          'RB CSV s nenulovým poplatkem zatím nelze načíst; nahraj PDF výpis',
        );
      tx.bookedAt = date(get('Datum zaúčtování') ?? get('Datum provedení'));
      tx.valueAt = date(get('Datum provedení'));
      tx.amount = amount(get('Zaúčtovaná částka'));
      tx.counterpartyAccount = parseAccount(text('Číslo protiúčtu') ?? undefined);
      tx.counterpartyName = text('Název protiúčtu') ?? text('Název obchodníka');
      tx.kind = text('Typ transakce');
      tx.message = join('Zpráva', 'Poznámka', 'Vlastní poznámka', 'Název obchodníka', 'Město');
      tx.vs = symbol(text('VS'));
      tx.ks = symbol(text('KS'));
      tx.ss = symbol(text('SS'));
      tx.bankCategory = text('Kategorie transakce');
      tx.bankTxId = text('Id transakce');
    } else {
      tx.bookedAt = date(get('datum zaúčtování'));
      tx.amount = amount(get('částka'));
      const cp = text('číslo protiúčtu');
      tx.counterpartyAccount = parseAccount(
        cp && !cp.includes('/') ? `${cp}/${text('kód banky protiúčtu') ?? ''}` : (cp ?? undefined),
      );
      tx.message = join('zpráva', 'vlastní poznámka', 'název trvalého příkazu');
      tx.counterpartyName =
        text('jméno protistrany') ??
        clean(/Místo: ([^,]+(?:,[^,]+)?)/.exec(text('zpráva') ?? '')?.[1]);
      tx.kind = text('označení operace');
      tx.bankCategory = text('kategorie');
      tx.bankTxId = text('ID transakce');
      tx.vs = symbol(text('variabilní symbol'));
      tx.ks = symbol(text('konstantní symbol'));
      tx.ss = symbol(text('specifický symbol'));
    }
    if (!Number.isSafeInteger(tx.amount))
      throw new StatementFormatError('Částka je mimo podporovaný rozsah');
    transactions.push(tx);
  }
  if (!accountNumber || !currency || transactions.length === 0)
    throw new StatementFormatError('Export neobsahuje pohyby');
  if (
    totals &&
    (totals.count !== transactions.length ||
      (!formulaTotals &&
        (totals.incoming !== transactions.reduce((sum, tx) => sum + Math.max(0, tx.amount), 0) ||
          totals.outgoing !== transactions.reduce((sum, tx) => sum - Math.min(0, tx.amount), 0))))
  )
    throw new StatementFormatError('Pohyby nesedí se součty nebo počtem v exportu George');
  const dates = transactions.map((tx) => tx.bookedAt).sort();
  return {
    bank,
    official: false,
    accountNumber,
    currency,
    statementNo: null,
    periodFrom: dates[0]!,
    periodTo: dates[dates.length - 1]!,
    openingBalance: null,
    closingBalance: null,
    transactions,
  };
}

export function statementFormat(
  data: Uint8Array,
  filename: string | null,
): 'pdf' | 'csv' | 'xlsx' | null {
  if (new TextDecoder().decode(data.subarray(0, 5)) === '%PDF-') return 'pdf';
  if (/\.xlsx$/i.test(filename ?? '') && data[0] === 0x50 && data[1] === 0x4b) return 'xlsx';
  if (/\.csv$/i.test(filename ?? '') && !data.includes(0)) return 'csv';
  return null;
}
