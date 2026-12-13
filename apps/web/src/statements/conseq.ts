import { currencyOf, dateOrNull, isDate, money, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement } from './types';

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const DATE = String.raw`(\d{1,2}\.\d{1,2}\.\d{4})`;
const CASH_ROW = /^-?\d[\d ]*,\d{2} [A-Z]{3}$/;

const PAIR = /^[A-Z]{3}\/[A-Z]{3}$/;

/** Částka na konci řádku; starší výpisy mají měnu v samostatné buňce. */
function lastCell(line: Line): string {
  const cells = line.cells.map((c) => c.text.trim());
  const last = cells[cells.length - 1] ?? '';
  return /^[A-Z]{3}$/.test(last) && cells.length > 1 ? `${cells[cells.length - 2]} ${last}` : last;
}

/** Buňka ve sloupci podle vodorovné polohy (počet kusů, cena); rozložení se mezi verzemi liší. */
function column(lines: (Line | undefined)[], from: number, to: number): string | null {
  for (const line of lines) {
    const cell = line?.cells.find(
      (c) => c.x >= from && c.x < to && /^\d[\d ]*(,\d+)?$/.test(c.text),
    );
    if (cell) return cell.text.replace(/\s/g, '');
  }
  return null;
}

/**
 * Conseq Investment Management: čtvrtletní výpis z investičního účtu. Pohyby neobsahuje,
 * jen hodnotu portfolia k datu, jednotlivé fondy, peněžní zůstatek a náklady za období.
 */
export function parseConseq(lines: Line[]): ParsedStatement {
  const contract = /Číslo smlouvy\s*\/\s*název účtu:\s*(\d+)/.exec(
    lines.find((l) => l.text.includes('Číslo smlouvy'))?.text ?? '',
  );
  if (!contract) throw new StatementFormatError('Chybí číslo smlouvy');

  const totalLine = lines.find((l) =>
    new RegExp(`^Celková hodnota portfolia k datu ${DATE}:`).test(l.text),
  );
  if (!totalLine)
    throw new StatementFormatError('Výpis Conseq bez hodnoty portfolia neumím přečíst');
  const asOf = parseDate(new RegExp(DATE).exec(totalLine.text)![1]!);
  const value = money(lastCell(totalLine), 'hodnota portfolia');
  const currency = currencyOf(lastCell(totalLine)) ?? 'CZK';

  const periodRe = new RegExp(`za období od ${DATE} do ${DATE}`);
  const period = periodRe.exec(
    lines.find(
      (l) =>
        l.text.startsWith('Zhodnocení portfolia za období') ||
        l.text.startsWith('Přehled pohybů na peněžním účtu za období'),
    )?.text ?? '',
  );

  const start = lines.findIndex((l) => l.text.startsWith('Stav investičního účtu k datu'));
  const end = lines.findIndex((l) => l.text.startsWith('Peněžní zůstatky'));
  if (start < 0 || end < start) throw new StatementFormatError('Chybí přehled fondů');
  const holdings: ParsedHolding[] = [];
  let from = start + 1;
  for (let i = from; i < end; i++) {
    const line = lines[i]!;
    // ISIN bývá slepený s typem nástroje do jedné buňky
    const isin = line.cells[0]?.text.trim().split(' ')[0] ?? '';
    if (!ISIN.test(isin)) continue;
    const block = lines.slice(from, i);
    let nameIdx = block.length - 1;
    while (
      nameIdx >= 0 &&
      !block[nameIdx]!.cells.some((c) => isDate(c.text) || PAIR.test(c.text.trim()))
    )
      nameIdx--;
    const nameLine = block[nameIdx];
    const valueLine = block.slice(nameIdx + 1).find((l) => currencyOf(lastCell(l)) !== null);
    if (!nameLine || !valueLine) throw new StatementFormatError(`Nečitelný fond ${isin}`);
    const dateAt = nameLine.cells.findIndex((c) => isDate(c.text));
    holdings.push({
      name: nameLine.cells[0]!.text.trim(),
      isin,
      units: column([line, valueLine], 190, 265),
      price: column([nameLine, valueLine], 265, 320),
      priceDate: dateAt >= 0 ? dateOrNull(nameLine.cells[dateAt]?.text) : null,
      value: money(lastCell(valueLine), `hodnota ${isin}`),
    });
    from = i + 1;
  }

  // Starší výpisy nemají řádek „celkem“, jen zůstatek v každé měně.
  const cashLine = lines.find((l) => l.text.startsWith('Peněžní zůstatky celkem:'));
  let cash = cashLine ? money(lastCell(cashLine), 'peněžní zůstatek') : null;
  if (!cashLine) {
    const totalAt = lines.findIndex((l, i) => i > end && l.text.startsWith('Celková hodnota'));
    const rows = lines
      .slice(end + 1, totalAt < 0 ? undefined : totalAt)
      .filter((l) => CASH_ROW.test(lastCell(l)) && currencyOf(lastCell(l)) === currency);
    if (rows.length)
      cash = rows.reduce((sum, l) => sum + money(lastCell(l), 'peněžní zůstatek'), 0);
  }
  const costsAt = lines.findIndex((l) => l.text.startsWith('Přehled nákladů a pobídek celkem'));
  const costsLine =
    costsAt >= 0 ? lines.slice(costsAt).find((l) => l.cells[0]?.text.trim() === 'Celkem') : null;

  return {
    bank: 'conseq',
    official: true,
    accountNumber: `${contract[1]}/CONSEQ`,
    currency,
    statementNo: null,
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: period ? parseDate(period[2]!) : asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations: [
      {
        asOf,
        currency,
        value,
        cash,
        costs: costsLine?.cells[1] ? money(costsLine.cells[1].text, 'náklady') : null,
        holdings,
      },
    ],
  };
}
