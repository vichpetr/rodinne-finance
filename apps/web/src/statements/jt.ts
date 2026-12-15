import {
  clean,
  currencyOf,
  emptyTx,
  isDate,
  joinText,
  money,
  parseDate,
  StatementFormatError,
} from './common';
import { parseJtAccount } from './jt-account';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedTransaction } from './types';

const PERIOD = /Období:\s*(\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})/;
const ISIN = /^([A-Z]{2}[A-Z0-9]{9}\d)\b/;
/** Sloupec „Tržní hodnota v měně obchodování“ začíná zhruba tady; dřívější sloupce jsou vlevo. */
const VALUE_X = 700;
/** Číslo dokumentu, které J&T tiskne na každou stranu vpravo. */
const DOC_NO_X = 800;
const BEFORE = /peněžní složka v [A-Z]{3} - stav před$/;
const AFTER = /peněžní složka v [A-Z]{3} - stav po$/;

const text = (line: Line | undefined, i: number) => line?.cells[i]?.text.trim() ?? '';
const last = (line: Line) => line.cells[line.cells.length - 1]!.text.trim();

function cellAt(line: Line | undefined, from: number, to = Infinity): string | null {
  const cell = line?.cells.find((c) => c.x >= from && c.x < to);
  return cell ? cell.text.trim() : null;
}

function plainNumber(value: string | null): string | null {
  const t = value?.replace(/\s|ks|[A-Z]{3}/g, '');
  return t && /^\d+(,\d+)?$/.test(t) ? t : null;
}

function holdings(lines: Line[], currency: string): ParsedHolding[] {
  const start = lines.findIndex((l) => l.text.startsWith('Celkový stav portfolia:'));
  const out: ParsedHolding[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(Peněžní složky|Strana \d|Pohyby za období|Vysvětlivky)/.test(line.text)) break;
    if (line.cells.length < 4 || line.text.startsWith('Investiční nástroje')) continue;
    const valueCell = line.cells.filter((c) => c.x >= VALUE_X && c.x < DOC_NO_X).pop();
    if (!valueCell || currencyOf(valueCell.text) !== currency) {
      throw new StatementFormatError(`Nečitelná pozice: ${text(line, 0)}`);
    }
    const isin = ISIN.exec(text(lines[i + 1], 0));
    out.push({
      name: text(line, 0),
      isin: isin ? isin[1]! : null,
      units: plainNumber(cellAt(line, 400, 490)),
      price: plainNumber(cellAt(line, 490, 600)),
      priceDate: null,
      value: money(valueCell.text, `hodnota ${text(line, 0)}`),
    });
    if (isin) i++;
  }
  return out;
}

/**
 * Pohyby na peněžní složce portfolia. Každý pohyb má dva řádky: datum pohybu s typem a částkami,
 * pod ním datum zobchodování s ID transakce (a ISIN nebo poznámkou o období poplatku).
 */
function movements(lines: Line[], currency: string): ParsedTransaction[] {
  const out: ParsedTransaction[] = [];
  let inTable = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (BEFORE.test(text(line, 0))) {
      inTable = true;
      continue;
    }
    if (AFTER.test(text(line, 0))) break;
    if (!inTable || !isDate(text(line, 0)) || line.cells.length < 3) continue;
    const detail = lines[i + 1];
    // Druhý řádek pohybu: datum zobchodování a ID transakce (PL:…, TOP:…).
    const hasDetail = isDate(text(detail, 0)) && /^[A-Z]{2,4}:/.test(text(detail, 1));
    const tx = emptyTx();
    tx.bookedAt = parseDate(text(line, 0));
    tx.valueAt = hasDetail ? parseDate(text(detail, 0)) : null;
    tx.amount = money(last(line), `pohyb ${text(line, 1)}`);
    tx.currency = currencyOf(last(line)) ?? currency;
    tx.kind = clean(text(line, 1));
    const name = cellAt(line, 250, 440);
    const units = line.cells.find((c) => / ks$/.test(c.text.trim()))?.text.trim();
    const feeTax = line.cells.find((c) => c.text.includes(' / '))?.text.trim();
    const isin = hasDetail ? ISIN.exec(cellAt(detail, 250, 440) ?? '') : null;
    const note = lines
      .slice(i + 1, i + 4)
      .find((l) => l.text.startsWith('Poznámka:'))
      ?.text.replace(/^Poznámka:\s*/, '');
    tx.message = joinText([
      name ?? undefined,
      units,
      isin?.[1],
      feeTax ? `poplatek / daň ${feeTax}` : undefined,
      note ? `za ${note}` : undefined,
    ]);
    tx.bankTxId = hasDetail ? clean(text(detail, 1)) : null;
    if (hasDetail) i++;
    out.push(tx);
  }
  return out;
}

/**
 * J&T Banka: měsíční výpis z investičního portfolia (dřív „Výpis z obchodování“). Snímek tvoří
 * tržní hodnoty pozic a peněžní složka; pohyby peněžní složky (vklady, nákupy, dividendy,
 * poplatky) jsou pohyby účtu portfolia. Roční přehled nákladů a pobídek nemá hodnoty ani pohyby.
 * Výpis z běžného účtu čte `parseJtAccount`.
 */
export function parseJt(lines: Line[]): ParsedStatement {
  const portfolio = /^Portfolio:\s*(\d+)/.exec(
    lines.find((l) => l.text.startsWith('Portfolio:'))?.text ?? '',
  );
  if (!portfolio) {
    if (lines.some((l) => l.text.startsWith('BĚŽNÝ ÚČET') || /Měna účtu:/.test(l.text))) {
      return parseJtAccount(lines);
    }
    throw new StatementFormatError('Chybí číslo portfolia');
  }
  const accountNumber = `${portfolio[1]}/JTBANK`;

  if (lines.some((l) => l.text.startsWith('PŘEHLED NÁKLADŮ A POBÍDEK'))) {
    const range = /v období (\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})/.exec(
      lines.map((l) => l.text).join(' '),
    );
    const total = lines.find((l) => text(l, 0) === 'Náklady celkem');
    return {
      bank: 'jt',
      official: true,
      accountNumber,
      currency: 'CZK',
      statementNo: null,
      periodFrom: range ? parseDate(range[1]!) : null,
      periodTo: range ? parseDate(range[2]!) : null,
      openingBalance: null,
      closingBalance: null,
      transactions: [],
      summary: `Přehled nákladů a pobídek${total ? `: náklady celkem ${text(total, 1)}` : ''}`,
    };
  }

  const period = PERIOD.exec(lines.find((l) => l.text.startsWith('Období:'))?.text ?? '');
  if (!period) throw new StatementFormatError('Chybí období výpisu');
  const currency = /^Měna:\s*([A-Z]{3})/.exec(
    lines.find((l) => l.text.startsWith('Měna:'))?.text ?? '',
  )?.[1];
  if (!currency) throw new StatementFormatError('Chybí měna portfolia');
  const totalLine = lines.find((l) => l.text.startsWith('Celkový stav portfolia:'));
  if (!totalLine) throw new StatementFormatError('Výpis J&T bez stavu portfolia neumím přečíst');
  const asOf = parseDate(period[2]!);
  const value = money(last(totalLine), 'stav portfolia');

  const cashLine = lines.find((l) => l.text.startsWith('Peněžní složky'));
  const cash = cashLine ? money(last(cashLine), 'peněžní složky') : 0;
  const before = lines.find((l) => BEFORE.test(text(l, 0)));
  const after = lines.find((l) => AFTER.test(text(l, 0)));
  const transactions = before ? movements(lines, currency) : [];

  return {
    bank: 'jt',
    official: true,
    accountNumber,
    currency,
    statementNo: null,
    periodFrom: parseDate(period[1]!),
    periodTo: asOf,
    // Bez tabulky pohybů se peněžní složka za měsíc nezměnila.
    openingBalance: before ? money(last(before), 'stav před') : cash,
    closingBalance: after ? money(last(after), 'stav po') : cash,
    transactions,
    valuations: [{ asOf, currency, value, cash, costs: null, holdings: holdings(lines, currency) }],
  };
}
