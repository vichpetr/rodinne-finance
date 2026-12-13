import { dateOrNull, isDate, money, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedValuation } from './types';

const ISIN = /([A-Z]{2}[A-Z0-9]{9}\d)/;
const NAME_X = 60;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Názvy fondů podle seznamu ISIN kódů na konci výpisu. */
function isinsByName(lines: Line[]): Map<string, string> {
  const start = lines.findIndex((l) => l.text.startsWith('Seznam ISIN kódů'));
  const out = new Map<string, string>();
  if (start < 0) return out;
  const text: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.page !== lines[start]!.page || line.text.startsWith('Dodatečné informace')) break;
    text.push(...line.cells.map((c) => c.text), '|');
  }
  const parts = text.join(' ').split(ISIN);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    out.set(norm(parts[i + 1]!.replace(/\|/g, ' ')), parts[i]!);
  }
  return out;
}

/**
 * Amundi: výpis z majetkového účtu (zpráva o vývoji majetku, potvrzení o transakci). Bere se
 * stavový výpis fondů; každá měna fondů dává vlastní snímek. Pokyny (investice, odkupy) se
 * nečtou, vklady jsou v pohybech bankovních účtů.
 */
export function parseAmundi(lines: Line[]): ParsedStatement {
  const contract = /Číslo smlouvy:\s*(\d+)/.exec(
    lines.find((l) => l.text.includes('Číslo smlouvy:'))?.text ?? '',
  );
  if (!contract) throw new StatementFormatError('Chybí číslo smlouvy');
  const asOfMatch = /k datu (\d{1,2}\.\d{1,2}\.\d{4})/.exec(
    lines.find((l) => /^Zpráva o vývoji majetku k datu/.test(l.text))?.text ?? '',
  );
  if (!asOfMatch) throw new StatementFormatError('Výpis Amundi bez stavu majetku neumím přečíst');
  const asOf = parseDate(asOfMatch[1]!);
  const isins = isinsByName(lines);

  const start = lines.findIndex((l) => l.text.startsWith('STAVOVÝ VÝPIS'));
  const end = lines.findIndex(
    (l, i) => i > start && /^POTVRZENÍ O TRANSAKCÍCH|^Doplňující informace/.test(l.text),
  );
  if (start < 0) throw new StatementFormatError('Chybí stavový výpis fondů');
  const table = lines.slice(start + 1, end < 0 ? undefined : end);

  const valuations: ParsedValuation[] = [];
  let holdings: { holding: ParsedHolding; currency: string }[] = [];
  let names: Line[] = [];
  let pending: { data: Line; names: Line[] } | null = null;

  const flush = () => {
    if (!pending) return;
    const { data } = pending;
    const name = norm(pending.names.map((l) => l.cells[0]!.text).join(' '));
    const cells = data.cells.filter((c) => c.x >= 140);
    // Kategorie, počet kusů, cena za kus, datum ceny, celková hodnota, měna
    const dateAt = cells.findIndex((c) => isDate(c.text));
    const currency = cells[cells.length - 1]!.text.trim();
    holdings.push({
      currency,
      holding: {
        name,
        isin: isins.get(name) ?? null,
        units: cells[dateAt - 2]?.text.replace(/\s/g, '') ?? null,
        price: cells[dateAt - 1]?.text.replace(/\s/g, '') ?? null,
        priceDate: dateOrNull(cells[dateAt]?.text),
        value: money(cells[dateAt + 1]?.text, `hodnota ${name}`),
      },
    });
    pending = null;
  };

  let lastY = Infinity;
  for (const line of table) {
    if (line.text.startsWith('Název fondu')) {
      lastY = line.y;
      continue;
    }
    const total = line.cells.find((c) => c.text.trim() === 'CELKEM');
    if (total) {
      flush();
      const cells = line.cells.filter((c) => c.x > total.x);
      const currency = cells[cells.length - 1]!.text.trim();
      const value = money(cells[0]?.text, 'celkem');
      if (holdings.some((h) => h.currency !== currency)) {
        throw new StatementFormatError('Fondy v jedné tabulce mají různé měny');
      }
      valuations.push({
        asOf,
        currency,
        value,
        cash: null,
        costs: null,
        holdings: holdings.map((h) => h.holding),
      });
      holdings = [];
      names = [];
      lastY = line.y;
      continue;
    }
    const isData = line.cells.some((c) => isDate(c.text));
    const nameCell = line.cells[0] && line.cells[0].x < NAME_X ? line.cells[0] : null;
    // Řádky jednoho fondu jsou blíž než 10 bodů; větší mezera začíná další fond.
    if (lastY - line.y > 10) flush();
    if (isData) {
      if (pending) flush();
      pending = { data: line, names: [...names, ...(nameCell ? [line] : [])] };
      names = [];
    } else if (nameCell) {
      if (pending) pending.names.push(line);
      else names.push(line);
    }
    lastY = line.y;
  }
  flush();
  if (holdings.length || valuations.length === 0) {
    throw new StatementFormatError('Ve stavovém výpisu chybí součet fondů');
  }

  return {
    bank: 'amundi',
    official: true,
    accountNumber: `${contract[1]}/AMUNDI`,
    currency: 'CZK',
    statementNo: null,
    periodFrom: null,
    periodTo: asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations,
  };
}
