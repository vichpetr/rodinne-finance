import { firstMatch, money, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedValuation } from './types';

const DATE = String.raw`(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})`;
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
/** Fondy ČSOB mají ve starších výpisech místo ISIN dvanáctimístný kód ČSOB. */
const CSOB_CODE = /^\d{12}$/;
export const CSOB_SECURITIES_TITLE = 'Výpis z účtu cenných papírů';

const cellIn = (line: Line | undefined, from: number, to: number) =>
  line?.cells.find((c) => c.x >= from && c.x < to)?.text.trim();

/**
 * Výpis nenese číslo účtu, jen identifikaci v čárových kódech: „*<3 číslice><10 číslic><datum tisku
 * RRMMDD>*“ a „>><10 číslic><10 číslic><počet stran><<“. Účet je desetimístné číslo společné oběma
 * kódům; když kódy nesedí s datem tisku nebo spolu, výpis se odmítne.
 */
function accountId(lines: Line[]): string {
  const printed = firstMatch(lines, new RegExp(`^Datum tisku:\\s*${DATE}$`));
  const star = firstMatch(lines, /^\*(\d{3})(\d{10})(\d{6})\*$/);
  const arrows = firstMatch(lines, /^>>\d{10}(\d{10})\d{1,4}<<$/);
  if (printed && star && arrows) {
    const [y, m, d] = parseDate(printed[1]!).split('-');
    if (star[3] === `${y!.slice(2)}${m}${d}` && arrows[1] === star[2]) return star[2]!;
  }
  throw new StatementFormatError('Ve výpisu ČSOB z účtu cenných papírů chybí identifikace účtu');
}

/**
 * ČSOB: výpis z účtu cenných papírů. Snímek je stav portfolia k datu po měnách cenných papírů
 * („Celkový aktuální objem v měně“), pozice ze složení portfolia; nic se nepřepočítává.
 */
export function parseCsobSecurities(lines: Line[]): ParsedStatement {
  const state = firstMatch(lines, new RegExp(`^STAV VAŠEHO PORTFOLIA K ${DATE}$`));
  const taxYear = firstMatch(lines, /^PODKLADY PRO DAŇOVÉ PŘIZNÁNÍ ZA ROK (\d{4})$/)?.[1];
  if (!state && taxYear) {
    throw new StatementFormatError(
      `Podklady ČSOB pro daňové přiznání za rok ${taxYear} obsahují jen prodeje a k nim přiřazené nákupy, ne stav portfolia, proto se neimportují. Nahrajte čtvrtletní výpis se stavem portfolia.`,
    );
  }
  if (!state) throw new StatementFormatError('Výpis ČSOB bez stavu portfolia neumím přečíst');
  const asOf = parseDate(state[1]!);
  const accountNumber = `${accountId(lines)}/CSOBCP`;
  const statementNo = firstMatch(lines, /^Číslo výpisu:\s*(\S+)$/)?.[1] ?? null;

  const byCurrency = new Map<string, ParsedValuation>();
  for (const line of lines) {
    const m = /^Cenné papíry v ([A-Z]{3})\b/.exec(line.text);
    if (!m) continue;
    if (byCurrency.has(m[1]!)) throw new StatementFormatError(`Měna ${m[1]} je ve stavu dvakrát`);
    byCurrency.set(m[1]!, {
      asOf,
      currency: m[1]!,
      value: money(line.cells[1]?.text, `objem v ${m[1]}`),
      cash: null,
      costs: null,
      holdings: [],
    });
  }
  if (byCurrency.size === 0) throw new StatementFormatError('Ve výpisu ČSOB chybí stav portfolia');

  const header = lines.find(
    (l) => l.text.startsWith('Název cenného papíru') && l.text.includes('Aktuální objem'),
  );
  if (header) {
    const value = header.cells.find((c) => c.text === 'Aktuální objem')!;
    const czk = header.cells.filter((c) => c.text === 'Aktuální objem')[1];
    const currencyX = header.cells.find((c) => c.text === 'Měna')?.x ?? 0;
    for (const [i, line] of lines.entries()) {
      const next = lines[i + 1];
      // Za kódem může ve stejné buňce stát produktové skóre („770000001170      6“).
      const code = next?.cells[0]?.text.trim().split(/\s+/)[0] ?? '';
      const currency = cellIn(line, currencyX - 10, currencyX + 20);
      if (!(ISIN.test(code) || CSOB_CODE.test(code)) || !currency || !/^[A-Z]{3}$/.test(currency))
        continue;
      const isin = ISIN.test(code) ? code : null;
      const valuation = byCurrency.get(currency);
      if (!valuation) throw new StatementFormatError(`Pozice v měně ${currency} chybí ve stavu`);
      const label = isin ?? `kód ČSOB ${code}`;
      const holding: ParsedHolding = {
        name: line.cells[0]!.text.trim(),
        isin,
        units: cellIn(next, currencyX - 30, currencyX + 40)?.replace(/\s/g, '') ?? null,
        price: cellIn(next, currencyX + 40, value.x - 40)?.replace(/\s|[A-Z]$/g, '') || null,
        priceDate: null,
        value: money(cellIn(line, value.x - 10, czk ? czk.x - 10 : Infinity), `objem ${label}`),
      };
      valuation.holdings.push(holding);
    }
  }

  return {
    bank: 'csob',
    official: true,
    accountNumber,
    currency: byCurrency.has('CZK') ? 'CZK' : [...byCurrency.keys()][0]!,
    statementNo,
    periodFrom: null,
    periodTo: asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations: [...byCurrency.values()],
  };
}
