import {
  byColumn,
  clean,
  columnsFrom,
  emptyTx,
  firstMatch,
  isDate,
  joinText,
  money,
  moneyAfter,
  parseAccount,
  parseDate,
  recordsByStart,
  StatementFormatError,
  symbol,
  tableLines,
} from './common';
import { isCsasExport, parseCsasExport } from './csas-export';
import { parseCsasMu } from './csas-mu';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

const HEADER_ROWS = /^(Zaúčtováno|Provedeno|Částka obratu cizí měny|Popis$)/;

export function parseCsas(lines: Line[]): ParsedStatement {
  if (lines.some((l) => l.text.includes('Číslo majetkového účtu:'))) return parseCsasMu(lines);
  if (lines.some((l) => l.text.startsWith('Identifikační údaje účtu')))
    return parseFeeOverview(lines);
  if (isCsasExport(lines)) return parseCsasExport(lines);
  const accountNumber = parseAccount(
    firstMatch(lines, /Číslo účtu\/kód banky:\s*([\d\s/-]+)/)?.[1],
  );
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const period = firstMatch(
    lines,
    /Období:\s*(\d{1,2}\.\d{1,2}\.\d{4})\s*-\s*(\d{1,2}\.\d{1,2}\.\d{4})/,
  );
  const currency = firstMatch(lines, /Měna účtu:\s*([A-Z]{3})/)?.[1] ?? 'CZK';

  const table = tableLines(lines, {
    header: (l) => l.text.startsWith('Zaúčtováno') && l.text.includes('Částka'),
    skip: (l) => HEADER_ROWS.test(l.text),
    stop: (l) => /^(Konečný zůstatek|Pokračování na další|SLUŽBY K ÚČTU)/.test(l.text),
    footerY: 60,
  });
  const columns = columnsFrom(table.header, [
    { name: 'date', label: 'Zaúčtováno' },
    { name: 'item', label: 'Položka' },
    { name: 'party', label: 'Číslo protiúčtu' },
    { name: 'symbol', label: 'Variabilní symbol' },
    { name: 'amount', label: 'Částka', shift: 50 },
  ]);

  const transactions: ParsedTransaction[] = [];
  for (const record of recordsByStart(table.lines, (l) => {
    // Druhý řádek záznamu může mít ve stejném sloupci datum provedení, ale nikdy položku.
    const c = byColumn(l, columns);
    return isDate(c.date) && c.item !== undefined;
  })) {
    const first = byColumn(record[0]!, columns);
    const rest = record.slice(1).map((l) => byColumn(l, columns));
    const names = rest.map((r) => r.party).filter((p): p is string => p !== undefined);
    const symbols = rest.map((r) => r.symbol).filter((p): p is string => p !== undefined);
    const description = rest
      .map((r) => r.item ?? r.date)
      .filter((p): p is string => p !== undefined);

    // „Ceny za služby“ nemá částku na prvním řádku, jednotlivé ceny jsou na dalších řádcích.
    const itemized = first.amount === undefined && rest.some((r) => r.amount !== undefined);
    const amount = itemized
      ? rest.reduce((sum, r) => sum + (r.amount === undefined ? 0 : money(r.amount, 'částka')), 0)
      : money(first.amount, 'částka');
    if (itemized && amount === 0) continue;

    const tx = emptyTx();
    tx.bookedAt = parseDate(first.date!);
    tx.amount = amount;
    tx.currency = currency;
    tx.kind = clean(first.item);
    tx.counterpartyAccount = parseAccount(first.party);
    tx.counterpartyName = clean(names[0]);
    tx.vs = symbol(first.symbol);
    tx.ks = symbol(symbols[0]);
    tx.ss = symbol(symbols[1]);
    tx.message = joinText([...description, ...names.slice(1).filter((n) => n !== names[0])]);
    transactions.push(tx);
  }

  return {
    bank: 'csas',
    official: true,
    accountNumber,
    currency,
    statementNo: clean(firstMatch(lines, /Číslo výpisu:\s*(\S+)/)?.[1]),
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: period ? parseDate(period[2]!) : null,
    openingBalance: moneyAfter(lines, /Počáteční zůstatek:/),
    closingBalance: moneyAfter(lines, /Konečný zůstatek:/),
    transactions,
  };
}

/**
 * Roční výpis poplatků (směrnice o platebních účtech): jen souhrn bez pohybů. Období se neukládá,
 * aby se dokument nepočítal jako pokrytí účtu výpisy.
 */
function parseFeeOverview(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(
    firstMatch(lines, /^Identifikační údaje účtu\s+(\d[\d\s/-]*)/)?.[1],
  );
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const period = firstMatch(lines, /^Období\s+Od (\d{2}\.\d{2}\.\d{4}) do (\d{2}\.\d{2}\.\d{4})/);
  const amountAfter = (label: RegExp) => {
    const i = lines.findIndex((l) => label.test(l.text));
    if (i < 0) return null;
    // Částka bývá o půl řádku níž než popisek, který se zalamuje.
    for (const l of lines.slice(i, i + 3)) {
      const m = /(-?[\d\s]+,\d{2} Kč)$/.exec(l.text);
      if (m) return clean(m[1]);
    }
    return null;
  };
  const parts = [
    ['zaplacené poplatky', amountAfter(/^Zaplacené poplatky celkem/)],
    ['zaplacené úroky', amountAfter(/^Zaplacené úroky celkem/)],
    ['připsané úroky', amountAfter(/^Připsané úroky celkem/)],
  ].filter((p): p is [string, string] => p[1] !== null);
  const range = period ? ` ${period[1]} – ${period[2]}` : '';
  return {
    bank: 'csas',
    official: true,
    accountNumber,
    currency: 'CZK',
    statementNo: null,
    periodFrom: null,
    periodTo: null,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    summary: `Výpis poplatků${range}${parts.length ? `: ${parts.map((p) => p.join(' ')).join(', ')}` : ''}`,
  };
}
