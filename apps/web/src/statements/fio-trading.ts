import { firstMatch, money, parseAccount, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedTransaction, ParsedValuation } from './types';

const DATE = String.raw`(\d{1,2}\.\d{1,2}\.\d{4})`;

export function isFioTradingStatement(lines: Line[]): boolean {
  return lines.some((l) => /^Typ účtu:\s*OÚ - Obchodní účet$/.test(l.text));
}

/** Začátek operace: datum a čas obchodu v prvním sloupci. */
const OPERATION_START = /^(\d{1,2}\.\d{1,2}\.\d{4}) \d{1,2}:\d{2}$/;
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
/** Sloupec „Název IN nebo kód měny“ / „Operace“ / „Upřesnění“ začíná u x≈104, „ISIN“ u x≈285. */
const TEXT_FROM = 90;
const TEXT_TO = 280;
/** Objem operace je v posledním sloupci vpravo. */
const VOLUME_FROM = 520;
const OPERATIONS_END =
  /^(Informace o pravidelné komunikaci|Celkový souhrn nákladů|Ilustrativní příklad|Vysvětlivky pojmů)/;
const HEADER = /^(Datum a čas|Trh |ID operace|Podíl PNO|Výpis operací v )/;

/**
 * Operace peněžního účtu: každá má čtyři řádky (datum a název, druh operace, ID a upřesnění, podíl
 * nákladů). Částka je objem operace v měně účtu: nákup záporný, prodej, vklad kladný.
 */
function operations(body: Line[], currency: string): ParsedTransaction[] {
  const out: ParsedTransaction[] = [];
  let current: { tx: ParsedTransaction; name: string; kind: string | null; note: string[] } | null =
    null;
  const flush = () => {
    if (!current) return;
    const { tx, name, kind, note } = current;
    tx.kind = kind;
    tx.message =
      [kind, name === currency ? null : name, ...note].filter(Boolean).join(' – ') || null;
    const own = /^Převod z účtu - Fio banka ([\d-]+)$/.exec(kind ?? '');
    if (own) tx.counterpartyAccount = `${own[1]}/2010`;
    out.push(tx);
    current = null;
  };
  for (const line of body) {
    if (OPERATIONS_END.test(line.text)) break;
    if (HEADER.test(line.text)) continue;
    const start = OPERATION_START.exec(line.cells[0]?.text.trim() ?? '');
    const text = line.cells
      .filter((c) => c.x >= TEXT_FROM && c.x < TEXT_TO)
      .map((c) => c.text.trim())
      .filter((t) => t && !/^VS:/.test(t));
    if (start) {
      flush();
      const volume = line.cells.at(-1);
      if (!volume || volume.x < VOLUME_FROM) {
        throw new StatementFormatError(`Operace z ${start[1]} nemá objem`);
      }
      current = {
        tx: {
          bookedAt: parseDate(start[1]!),
          valueAt: null,
          amount: money(volume.text, `objem operace ${start[1]}`),
          currency,
          counterpartyAccount: null,
          counterpartyName: null,
          message: null,
          vs: null,
          ks: null,
          ss: null,
          kind: null,
          bankCategory: null,
          bankTxId: null,
        },
        name: text[0] ?? '',
        kind: null,
        note: [],
      };
      const isin = line.cells.find((c) => ISIN.test(c.text.trim()));
      if (isin) current.note.unshift(isin.text.trim());
      continue;
    }
    if (!current) continue;
    const id = /^\d{6,}$/.exec(line.cells[0]?.text.trim() ?? '');
    if (id && line.cells[0]!.x < TEXT_FROM) current.tx.bankTxId = id[0];
    if (!current.kind && !id && text.length) {
      current.kind = text[0]!;
      continue;
    }
    // Upřesnění (protiúčet, vypořádaný obchod) bývá vedle ID a může pokračovat dalším řádkem.
    if (text.length && current.kind) {
      const isinNote = current.note[0] && ISIN.test(current.note[0]) ? 1 : 0;
      if (current.note.length > isinNote)
        current.note[current.note.length - 1] += ` ${text.join(' ')}`;
      else current.note.push(text.join(' '));
    }
  }
  flush();
  return out;
}

/** Stav investičních nástrojů ke konci období; hodnota v CZK podle posledního kurzu známého k tisku. */
function holdingsOf(body: Line[], printedAt: string | null): ParsedHolding[] | null {
  const at = body.findIndex((l) =>
    /^Stav (IN|investičních nástrojů)( ke konci období)?$/.test(l.text),
  );
  if (at < 0) return null;
  const header = body.findIndex(
    (l, i) => i > at && l.text.startsWith('Název Investičního nástroje'),
  );
  if (header < 0) throw new StatementFormatError('Chybí tabulka stavu investičních nástrojů');
  const holdings: ParsedHolding[] = [];
  for (const line of body.slice(header + 1)) {
    const isin = line.cells.find((c) => ISIN.test(c.text.trim()));
    if (!isin) break;
    const i = line.cells.indexOf(isin);
    holdings.push({
      name: line.cells
        .slice(0, i)
        .map((c) => c.text.trim())
        .join(' '),
      isin: isin.text.trim(),
      units: line.cells[i + 1]?.text.replace(/\s/g, '') ?? null,
      price: line.cells[i + 2]?.text.replace(/\s/g, '') ?? null,
      priceDate: printedAt,
      value: money(line.cells.at(-1)?.text, `ohodnocení ${isin.text.trim()}`),
    });
  }
  if (holdings.length === 0)
    throw new StatementFormatError('Ve stavu investičních nástrojů nic není');
  return holdings;
}

/**
 * Fio banka: výpis z obchodního účtu. Peněžní účet (počáteční a konečný stav v jedné měně) s operacemi
 * jako pohyby; stav investičních nástrojů, je-li ve výpisu, jako snímek k poslednímu dni období
 * (hodnota fondů plus hotovost, ohodnocení v CZK).
 */
export function parseFioTrading(lines: Line[]): ParsedStatement {
  const account = parseAccount(firstMatch(lines, /^Číslo účtu:\s*(\d[\d-]*\/2010)$/)?.[1]);
  if (!account) throw new StatementFormatError('Chybí číslo účtu');
  const period = firstMatch(lines, new RegExp(`^Výpis za období:\\s*${DATE}\\s*[–-]\\s*${DATE}$`));
  if (!period) throw new StatementFormatError('Chybí období výpisu');
  const periodTo = parseDate(period[2]!);
  const printed = firstMatch(lines, new RegExp(`^Datum a čas výpisu:\\s*${DATE}`));

  const end = lines.findIndex((l) => l.text === 'Vysvětlivky pojmů');
  const body = end < 0 ? lines : lines.slice(0, end);

  const cashAt = body.findIndex((l) => l.text === 'Stav peněžních prostředků');
  const summaryAt = body.findIndex((l) => l.text === 'Souhrn za období');
  if (cashAt < 0 || summaryAt < cashAt) {
    throw new StatementFormatError('Chybí stav peněžních prostředků');
  }
  const rows = body
    .slice(cashAt + 1, summaryAt)
    .filter((l) => /^[A-Z]{3}$/.test(l.cells[0]?.text.trim() ?? ''));
  if (rows.length !== 1) {
    throw new StatementFormatError('Výpis Fio obchodního účtu ve více měnách zatím neumím přečíst');
  }
  const row = rows[0]!;
  const currency = row.cells[0]!.text.trim();
  const closingBalance = money(row.cells[2]?.text, 'konečný stav');

  const emptyAt = body.findIndex((l) => l.text === 'Výpis operací');
  const operationsAt = body.findIndex((l) => l.text === `Výpis operací v ${currency}`);
  if (
    body.some((l) => /^Výpis operací v [A-Z]{3}$/.test(l.text) && l.text.slice(-3) !== currency)
  ) {
    throw new StatementFormatError('Výpis Fio obchodního účtu ve více měnách zatím neumím přečíst');
  }
  let transactions: ParsedTransaction[] = [];
  if (operationsAt >= 0) transactions = operations(body.slice(operationsAt), currency);
  else if (emptyAt < 0 || !/Nedošlo k žádným operacím/.test(body[emptyAt + 1]?.text ?? '')) {
    throw new StatementFormatError('Chybí výpis operací');
  }

  const holdings = holdingsOf(body, printed ? parseDate(printed[1]!) : null);
  const valuations: ParsedValuation[] | undefined = holdings
    ? [
        {
          asOf: periodTo,
          currency,
          value: holdings.reduce((sum, h) => sum + h.value, closingBalance),
          cash: closingBalance,
          costs: null,
          holdings,
        },
      ]
    : undefined;

  return {
    bank: 'fio',
    official: true,
    accountNumber: account,
    currency,
    statementNo: firstMatch(lines, /^Spisová značka:\s*(\d+\/\d{4})$/)?.[1] ?? null,
    periodFrom: parseDate(period[1]!),
    periodTo,
    openingBalance: money(row.cells[1]?.text, 'počáteční stav'),
    closingBalance,
    transactions,
    ...(valuations ? { valuations } : {}),
    ...(transactions.length || valuations
      ? {}
      : { summary: 'Obchodní účet Fio: stav peněžních prostředků bez operací' }),
  };
}
