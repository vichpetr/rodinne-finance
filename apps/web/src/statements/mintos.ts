import { parseDate, parseMoney, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedValuation } from './types';

/** Anglický zápis částky „1,234.56“. */
function amount(value: string | undefined, what: string): number {
  const parsed = value === undefined ? null : parseMoney(value.replace(/,/g, ''));
  if (parsed === null)
    throw new StatementFormatError(`Nečitelná částka (${what}): ${value ?? '–'}`);
  return parsed;
}

const text = (line: Line | undefined, i: number) => line?.cells[i]?.text.trim();

/**
 * Mintos: čtvrtletní „Periodic statement of Financial instruments“. Snímek tvoří zůstatky
 * portfolií (jistina dluhopisů/půjček) a peněžní účet; jednotlivé půjčky se neukládají.
 */
export function parseMintos(lines: Line[]): ParsedStatement {
  const investor = /^Investor ID:\s*(\d+)/.exec(
    lines.find((l) => l.text.startsWith('Investor ID:'))?.text ?? '',
  );
  if (!investor) throw new StatementFormatError('Chybí Investor ID');
  const period = /(\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})/.exec(
    lines.find((l) => l.text.startsWith('Statement period:'))?.text ?? '',
  );
  if (!period) throw new StatementFormatError('Chybí období výpisu');
  const asOf = parseDate(period[2]!);
  const currency =
    /Statement currency:\s*([A-Z]{3})/.exec(
      lines.find((l) => l.text.startsWith('Statement currency:'))?.text ?? '',
    )?.[1] ?? 'EUR';

  const byCurrency = new Map<string, ParsedValuation>();
  const valuation = (cur: string) => {
    let v = byCurrency.get(cur);
    if (!v) {
      v = { asOf, currency: cur, value: 0, cash: null, costs: null, holdings: [] };
      byCurrency.set(cur, v);
    }
    return v;
  };

  // Portfolia na první straně: název, měna, řádek se zůstatky pod záhlavím „Opening balance … Closing balance“.
  for (const [i, line] of lines.entries()) {
    if (line.page !== 1) break;
    if (!(line.text.startsWith('Opening balance') && line.text.includes('Closing balance')))
      continue;
    const before = lines.slice(0, i).reverse();
    const kind = before.find((l) => /^MINTOS .*PORTFOLIO$/.test(l.text))?.text ?? 'Portfolio';
    const name = text(
      before.find((l) => text(l, 0) === 'Portfolio'),
      1,
    );
    const cur = /^Currency:\s*([A-Z]{3})/.exec(
      before.find((l) => l.text.startsWith('Currency:'))?.text ?? '',
    )?.[1];
    const values = lines[i + 1]!;
    const holding: ParsedHolding = {
      name: name ? `${kind} – ${name}` : kind,
      isin: null,
      units: null,
      price: null,
      priceDate: asOf,
      value: amount(values.cells[values.cells.length - 1]?.text, 'zůstatek portfolia'),
    };
    const v = valuation(cur ?? currency);
    v.holdings.push(holding);
    v.value += holding.value;
  }

  const cashAt = lines.findIndex((l) => l.text === 'Cash account');
  if (cashAt >= 0) {
    for (const line of lines.slice(cashAt + 2)) {
      const cur = text(line, 0) ?? '';
      if (!/^[A-Z]{3}$/.test(cur)) break;
      const v = valuation(cur);
      v.cash = amount(text(line, line.cells.length - 1), 'peněžní účet');
      v.value += v.cash;
    }
  }

  const total = lines.find((l) => text(l, 0) === 'Total' && l.cells.length >= 5);
  if (total) {
    const v = byCurrency.get(text(total, 1) ?? '');
    const principal = amount(text(total, 3), 'jistina celkem');
    const portfolios = v?.holdings.reduce((s, h) => s + h.value, 0) ?? 0;
    if (principal !== portfolios) {
      throw new StatementFormatError('Součet portfolií nesedí s jistinou ve výpisu účtu');
    }
  }

  const fees = lines.find((l) => text(l, 0) === 'TOTAL');
  if (fees && byCurrency.has('EUR')) {
    byCurrency.get('EUR')!.costs = amount(text(fees, fees.cells.length - 1), 'poplatky');
  }
  if (byCurrency.size === 0) throw new StatementFormatError('Ve výpisu Mintos chybí zůstatky');

  return {
    bank: 'mintos',
    official: true,
    accountNumber: `${investor[1]}/MINTOS`,
    currency,
    statementNo: null,
    periodFrom: parseDate(period[1]!),
    periodTo: asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations: [...byCurrency.values()],
  };
}
