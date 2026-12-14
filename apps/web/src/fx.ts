import { applyChanges, MAX_OPERATIONS, type Operation } from './changes';
import type { TenantScope } from './tenancy';

/** Roční soubor kurzů devizového trhu ČNB (formát popisuje FAQ ČNB). */
export const cnbYearUrl = (year: number) =>
  `https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/rok.txt?rok=${year}`;

/** Denní soubor kurzů ČNB; záloha pro letošní rok, když roční soubor neodpoví. */
export const cnbDailyUrl = (date: string) => {
  const [y, m, d] = date.split('-');
  return `https://www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt?date=${d}.${m}.${y}`;
};

/** Měny, které se ukládají; ostatní pohyby v cizí měně zůstanou bez přepočtu. */
export const CURRENCIES = new Set([
  'EUR',
  'USD',
  'GBP',
  'CHF',
  'PLN',
  'HUF',
  'SEK',
  'NOK',
  'DKK',
  'JPY',
  'CAD',
  'AUD',
  'CNY',
  'HRK',
  'RON',
  'BGN',
  'TRY',
]);

/** Nejstarší rok, pro který se kurzy stahují. */
export const FIRST_YEAR = 2010;
/** Kolik ročních souborů se stáhne nejvýš za jeden běh, ať se ČNB nezahltí. */
const YEARS_PER_RUN = 4;
/** Starší kurz než tolik dní se k pohybu nepoužije (výpadek dat). */
const MAX_RATE_AGE_DAYS = 10;
const REFRESH_HOURS = 6;

export type Rate = { currency: string; date: string; rate: number };

/**
 * Rozebere roční soubor: řádek „Datum|1 AUD|100 JPY|…“ určuje sloupce (může se v roce opakovat),
 * datové řádky „02.01.2024|15,123|…“. Kurz je za uvedené množství, ukládá se za 1 jednotku.
 */
export function parseCnbYear(text: string): Rate[] {
  const out: Rate[] = [];
  let columns: { code: string; amount: number }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cells = line.split('|');
    if (/^(Datum|Date)$/i.test(cells[0]!.trim())) {
      columns = cells.slice(1).map((h) => {
        const [amount, code] = h.trim().split(/\s+/);
        return { code: (code ?? '').toUpperCase(), amount: Number(amount) };
      });
      continue;
    }
    const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(cells[0]!.trim());
    if (!m) continue;
    const date = `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
    cells.slice(1).forEach((cell, i) => {
      const col = columns[i];
      const value = Number(cell.trim().replace(',', '.'));
      if (!col || !CURRENCIES.has(col.code) || !(col.amount > 0) || !(value > 0)) return;
      out.push({ currency: col.code, date, rate: value / col.amount });
    });
  }
  return out;
}

/** Denní soubor: „13.12.2026 #240“, hlavička „země|měna|množství|kód|kurz“, řádky po měnách. */
export function parseCnbDaily(text: string): Rate[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})\b/.exec(lines[0] ?? '');
  if (!m) return [];
  const date = `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  const out: Rate[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split('|');
    if (cells.length < 5) continue;
    const amount = Number(cells[2]);
    const code = cells[3]!.trim().toUpperCase();
    const value = Number(cells[4]!.trim().replace(',', '.'));
    if (CURRENCIES.has(code) && amount > 0 && value > 0) {
      out.push({ currency: code, date, rate: value / amount });
    }
  }
  return out;
}

/** Kolik denních souborů se stáhne nejvýš za běh. */
const DAYS_PER_RUN = 25;

/** Doplní letošní kurzy po dnech od posledního uloženého dne do dneška. */
async function syncDaily(
  db: D1Database,
  fetcher: (url: string) => Promise<Response>,
  now: Date,
): Promise<number> {
  const year = now.getUTCFullYear();
  const last = await db
    .prepare("SELECT max(rate_date) AS d FROM fx_rates WHERE currency = 'EUR' AND rate_date >= ?1")
    .bind(`${year}-01-01`)
    .first<{ d: string | null }>();
  const today = now.toISOString().slice(0, 10);
  const day = new Date(`${last?.d ?? `${year - 1}-12-31`}T00:00:00Z`);
  let fetched = 0;
  while (fetched < DAYS_PER_RUN) {
    day.setUTCDate(day.getUTCDate() + 1);
    const date = day.toISOString().slice(0, 10);
    if (date > today) break;
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    const res = await fetcher(cnbDailyUrl(date));
    fetched++;
    if (!res.ok) {
      console.warn('cnb daily rates', date, res.status);
      break;
    }
    const rates = parseCnbDaily(await res.text());
    // Svátek nebo dnešek před vyhlášením: ČNB vrátí poslední platný den, ten už uložený je.
    if (rates.length) await storeRates(db, rates);
  }
  return fetched;
}

async function storeRates(db: D1Database, rates: Rate[]): Promise<void> {
  const CHUNK = 1000;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rates.length; i += CHUNK) {
    const json = JSON.stringify(rates.slice(i, i + CHUNK).map((r) => [r.currency, r.date, r.rate]));
    statements.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO fx_rates (currency, rate_date, czk_per_unit)
           SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?1)`,
        )
        .bind(json),
    );
  }
  if (statements.length) await db.batch(statements);
}

/**
 * Stáhne chybějící roky (nejvýš několik za běh) a obnoví letošní rok, pokud je starší než pár hodin.
 * Vrací stažené roky.
 */
export async function syncCnbRates(
  db: D1Database,
  fetcher: (url: string) => Promise<Response> = (url) => fetch(url),
  now = new Date(),
): Promise<number[]> {
  const thisYear = now.getUTCFullYear();
  const known = new Map(
    (
      await db.prepare('SELECT year, fetched_at, complete FROM fx_years').all<{
        year: number;
        fetched_at: string;
        complete: number;
      }>()
    ).results.map((r) => [r.year, r]),
  );
  const due: number[] = [];
  for (let y = thisYear; y >= FIRST_YEAR && due.length < YEARS_PER_RUN; y--) {
    const k = known.get(y);
    if (!k) due.push(y);
    else if (!k.complete && now.getTime() - Date.parse(k.fetched_at) > REFRESH_HOURS * 3_600_000) {
      due.push(y);
    }
  }
  const done: number[] = [];
  for (const year of due) {
    const res = await fetcher(cnbYearUrl(year));
    if (!res.ok) {
      console.warn('cnb rates', year, res.status);
      continue;
    }
    const rates = parseCnbYear(await res.text());
    if (rates.length === 0) {
      console.warn('cnb rates empty', year);
      continue;
    }
    await storeRates(db, rates);
    await db
      .prepare('INSERT OR REPLACE INTO fx_years (year, fetched_at, complete) VALUES (?1, ?2, ?3)')
      .bind(year, now.toISOString(), year < thisYear ? 1 : 0)
      .run();
    done.push(year);
  }
  if (due.includes(thisYear) && !done.includes(thisYear)) await syncDaily(db, fetcher, now);
  return done;
}

/** Doplní pohybům v cizí měně částku v Kč podle kurzu ČNB k datu zaúčtování (nebo posledního dřívějšího). */
export async function fillAmountCzk(scope: TenantScope): Promise<number> {
  const rows = (
    await scope
      .prepare(
        `SELECT t.id, t.amount, r.czk_per_unit AS rate FROM transactions t
         JOIN fx_rates r ON r.currency = t.currency AND r.rate_date = (
           SELECT max(rate_date) FROM fx_rates
           WHERE currency = t.currency AND rate_date <= t.booked_at
             AND rate_date >= date(t.booked_at, '-${MAX_RATE_AGE_DAYS} days'))
         WHERE t.tenant_id = ?1 AND t.currency <> 'CZK' AND t.amount_czk IS NULL
         LIMIT ${MAX_OPERATIONS * 4}`,
      )
      .all<{ id: string; amount: number; rate: number }>()
  ).results;
  const ops: Operation[] = rows.map((r) => ({
    action: 'update',
    entity: 'transactions',
    id: r.id,
    values: { amount_czk: Math.round(r.amount * r.rate) },
  }));
  for (let i = 0; i < ops.length; i += MAX_OPERATIONS) {
    await applyChanges(
      scope,
      { source: 'system', userId: null, description: 'Přepočet na Kč kurzem ČNB' },
      ops.slice(i, i + MAX_OPERATIONS),
    );
  }
  return ops.length;
}
