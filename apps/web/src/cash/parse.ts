/**
 * Rozklad jedné české věty o hotovosti (RFIN-22) na částku v haléřích, měnu, účel, osobu a datum.
 * Nic se nehádá: neznámá nebo nejednoznačná osoba či částka je konkrétní chyba. Metoda a omezení: docs/cash.md.
 */

export type CashKind = 'expense' | 'income' | 'handover';
export type CashPerson = { id: string; name: string };

export type ParsedCash = {
  kind: CashKind;
  /** Kladná částka v setinách měny. */
  amount: number;
  currency: string;
  personId: string;
  /** Jen u předání hotovosti (kapesné): kdo hotovost dostal. */
  recipientId: string | null;
  purpose: string;
  date: string;
};

export type ParseResult = { ok: true; value: ParsedCash } | { ok: false; errors: string[] };

/** Nejvyšší částka jedné položky (10 milionů jednotek měny). */
export const MAX_UNITS = 10_000_000;
export const MAX_SENTENCE = 300;
export const MAX_PURPOSE = 200;
export const CURRENCIES = ['CZK', 'EUR', 'USD', 'GBP'] as const;

export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const CURRENCY_WORDS: Record<string, string> = {
  kc: 'CZK',
  czk: 'CZK',
  korun: 'CZK',
  koruna: 'CZK',
  koruny: 'CZK',
  eur: 'EUR',
  euro: 'EUR',
  eura: 'EUR',
  '€': 'EUR',
  usd: 'USD',
  $: 'USD',
  gbp: 'GBP',
  '£': 'GBP',
};

/** Měna z označení (Kč, EUR, €, $, £…), nebo null. */
export function currencyOf(marker: string): string | null {
  return CURRENCY_WORDS[fold(marker)] ?? null;
}

/** Kódy a značky měn, které aplikace nepodporuje; vedle částky jsou chybou, ne korunami. */
const UNKNOWN_CURRENCY =
  /^(pln|huf|chf|jpy|sek|nok|dkk|hrk|rub|uah|cny|cad|aud|bgn|ron|try|zl|zł|ft|zlotych|forintu?)$/u;
export const SUPPORTED_CURRENCIES = 'Kč (CZK), EUR (€), USD ($) a GBP (£)';

const AMOUNT =
  /(?<![\p{L}\p{N}.,])([+\-−]\s?)?(?:(kč|kc|czk|eur|usd|gbp|€|\$|£)\s?)?([+\-−]\s?)?(\d{1,3}(?: \d{3})+|\d+)(?:([.,])(\d+))?(,[-–—])?(?:\s?(kč|kc|czk|korun[ay]?|eur[oa]?|€|usd|\$|gbp|£))?(?![\p{L}\p{N}])/giu;
const DATE = /(?<![\p{N}.,])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4}))?(?![\p{N}])/gu;
const ISO_DATE = /(?<![\p{N}-])(\d{4})-(\d{2})-(\d{2})(?![\p{N}])/gu;
const RELATIVE: Record<string, number> = { dnes: 0, vcera: -1, predevcirem: -2 };

const HANDOVER = /^(kapesn\p{L}*|predal\p{L}{0,2}|dal|dala|dali)$/u;
const HANDOVER_STRONG = /^(kapesn\p{L}*|predal\p{L}{0,2})$/u;
const INCOME =
  /^(prijem|prijmy|prijal\p{L}{0,2}|dostal\p{L}{0,2}|prodej|prodal\p{L}{0,2}|vratka)$/u;
const PREPOSITIONS = new Set(['od', 'pro']);

type Span = { start: number; end: number };
type Amount = Span & {
  text: string;
  sign: '+' | '-' | null;
  minor: number | null;
  currency: string | null;
  marked: boolean;
  error: string | null;
};

function parseAmount(m: RegExpExecArray): Amount {
  const [text, sign1, lead, sign2, intRaw, sep, frac, dash, unit] = m;
  const start = m.index;
  const span = { start, end: start + text.length, text };
  const signRaw = sign1 ?? sign2;
  const sign: Amount['sign'] = signRaw ? (signRaw.trim() === '+' ? '+' : '-') : null;
  const leading = lead ? currencyOf(lead) : null;
  const trailing = unit ? currencyOf(unit) : null;
  const currency = leading ?? trailing ?? (dash ? 'CZK' : null);
  const marked = Boolean(lead || unit || dash);
  const base = { ...span, sign, currency, marked, minor: null };
  if (sign1 && sign2) return { ...base, error: `Částka „${text.trim()}“ má dvě znaménka.` };
  if (leading && trailing && leading !== trailing)
    return {
      ...base,
      error: `Částka „${text.trim()}“ má dvě různé měny (${leading} a ${trailing}). Ponechte jen jednu.`,
    };
  const grouped = intRaw!.includes(' ');
  if (grouped && !marked)
    return {
      ...base,
      error: `Není jasné, zda „${text.trim()}“ je jedna částka. Napište ji bez mezer, nebo připojte měnu (např. ${intRaw!.replace(/ /g, '')} Kč).`,
    };
  if (sep && frac !== undefined && frac.length === 3)
    return {
      ...base,
      error: `Částka „${text.trim()}“ je nejednoznačná: napište ${intRaw}${frac} (tisíce) nebo ${intRaw},${frac.slice(0, 2)} (desetinné místo).`,
    };
  if (sep && frac !== undefined && frac.length > 3)
    return {
      ...base,
      error: `Částka „${text.trim()}“ má víc než dvě desetinná místa.`,
    };
  const digits = intRaw!.replace(/ /g, '');
  if (digits.length > 8 || Number(digits) > MAX_UNITS)
    return {
      ...base,
      error: `Částka „${text.trim()}“ je příliš vysoká (nejvýš ${MAX_UNITS.toLocaleString('cs-CZ')}).`,
    };
  const minor = Number(digits) * 100 + (frac ? Number(frac.padEnd(2, '0')) : 0);
  if (minor > MAX_UNITS * 100)
    return {
      ...base,
      error: `Částka „${text.trim()}“ je příliš vysoká (nejvýš ${MAX_UNITS.toLocaleString('cs-CZ')}).`,
    };
  if (minor === 0) return { ...base, error: 'Částka musí být větší než nula.' };
  return { ...base, minor, error: null };
}

/** Značka měny mimo rozpoznané částky nebo neznámý kód měny přímo u čísla; nikdy se z nich nestanou koruny. */
function unknownCurrencies(text: string, amounts: Amount[]): string[] {
  const errors = new Set<string>();
  const inside = (i: number) => amounts.some((a) => i >= a.start && i < a.end);
  for (const m of text.matchAll(/\p{Sc}/gu))
    if (!inside(m.index) || !currencyOf(m[0]))
      errors.add(
        `Neznámá nebo nepřiřazená měna „${m[0]}“. Podporované jsou ${SUPPORTED_CURRENCIES}, značku pište přímo u částky.`,
      );
  const bare = (w: string | undefined) => fold((w ?? '').replace(/^[\p{P}]+|[\p{P}]+$/gu, ''));
  for (const a of amounts) {
    const before = /(\S+)\s*$/u.exec(text.slice(0, a.start))?.[1];
    const after = /^\s*(\S+)/u.exec(text.slice(a.end))?.[1];
    for (const w of [before, after])
      if (UNKNOWN_CURRENCY.test(bare(w)))
        errors.add(`Měna „${w}“ není podporovaná. Podporované jsou ${SUPPORTED_CURRENCIES}.`);
  }
  return [...errors];
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function validDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

type Word = Span & { raw: string; core: string; folded: string };

/** Tvary křestního jména v pádech (bez diakritiky); `dat` = 3. pád (komu). */
export function nameForms(name: string): Map<string, 'nom' | 'dat' | 'other'> {
  const n = fold(name);
  const forms = new Map<string, 'nom' | 'dat' | 'other'>([[n, 'nom']]);
  const add = (form: string, kase: 'dat' | 'other') => {
    if (form.length >= 2 && !forms.has(form)) forms.set(form, kase);
  };
  const last = n.at(-1) ?? '';
  if (last === 'a') {
    const stem = n.slice(0, -1);
    for (const s of ['y', 'u', 'o', 'ou']) add(stem + s, 'other');
    if (stem.endsWith('k')) add(stem.slice(0, -1) + 'ce', 'dat');
    else if (stem.endsWith('h') || stem.endsWith('g')) add(stem.slice(0, -1) + 'ze', 'dat');
    else if (stem.endsWith('r')) add(stem + 'e', 'dat');
    else add(stem + 'e', 'dat');
  } else if (last === 'e') {
    const stem = n.slice(0, -1);
    add(stem + 'i', 'dat');
    add(stem + 'ii', 'dat');
  } else if (last === 'i' || last === 'y') {
    add(n + 'ho', 'other');
    add(n + 'mu', 'dat');
    add(n + 'm', 'other');
  } else if (last === 'o' || last === 'u') {
    for (const s of ['a', 'em']) add(n.slice(0, -1) + s, 'other');
    add(n.slice(0, -1) + 'ovi', 'dat');
  } else if (/[a-z]/.test(last)) {
    const stem = n.endsWith('ek') && n.length > 3 ? n.slice(0, -2) + 'k' : n;
    for (const s of ['a', 'em', 'e', 'u', 'i']) add(stem + s, 'other');
    add(stem + 'ovi', 'dat');
  }
  return forms;
}

type Mention = {
  person: CashPerson;
  words: number[];
  kase: 'nom' | 'dat' | 'other';
  prep: string | null;
};

function findPersons(
  words: Word[],
  persons: CashPerson[],
): { mentions: Mention[]; errors: string[] } {
  const errors: string[] = [];
  const firstForms = persons.map((p) => ({
    person: p,
    tokens: fold(p.name).split(/\s+/).filter(Boolean),
  }));
  const formsCache = new Map<string, Map<string, 'nom' | 'dat' | 'other'>>();
  const forms = (token: string) => {
    let f = formsCache.get(token);
    if (!f) formsCache.set(token, (f = nameForms(token)));
    return f;
  };
  const claimed = new Set<number>();
  const mentions: Mention[] = [];
  // Celé jméno (všechna slova jména za sebou) je jednoznačné i tam, kde by samotné křestní jméno nebylo.
  const multi = firstForms
    .filter((p) => p.tokens.length > 1)
    .sort((a, b) => b.tokens.length - a.tokens.length);
  for (let i = 0; i < words.length; i++) {
    const hits = multi.filter(
      (p) =>
        i + p.tokens.length <= words.length &&
        p.tokens.every((t, k) => forms(t).has(words[i + k]!.folded)),
    );
    if (!hits.length) continue;
    const longest = hits[0]!.tokens.length;
    const best = hits.filter((h) => h.tokens.length === longest);
    if (best.length > 1) {
      errors.push(
        `„${words
          .slice(i, i + longest)
          .map((w) => w.core)
          .join(' ')}“ odpovídá více osobám (${best.map((b) => b.person.name).join(', ')}).`,
      );
      continue;
    }
    const idx = Array.from({ length: longest }, (_, k) => i + k);
    idx.forEach((k) => claimed.add(k));
    mentions.push({
      person: best[0]!.person,
      words: idx,
      kase: forms(best[0]!.tokens[0]!).get(words[i]!.folded)!,
      prep: null,
    });
    i += longest - 1;
  }
  for (let i = 0; i < words.length; i++) {
    if (claimed.has(i)) continue;
    const w = words[i]!;
    if (w.folded.length < 2) continue;
    const hits = firstForms.filter((p) => forms(p.tokens[0]!).has(w.folded));
    if (!hits.length) continue;
    if (hits.length > 1) {
      errors.push(
        `„${w.core}“ může označovat více osob (${hits.map((h) => h.person.name).join(', ')}). Napište celé jméno.`,
      );
      claimed.add(i);
      continue;
    }
    claimed.add(i);
    mentions.push({
      person: hits[0]!.person,
      words: [i],
      kase: forms(hits[0]!.tokens[0]!).get(w.folded)!,
      prep: null,
    });
  }
  for (const m of mentions) {
    const before = words[m.words[0]! - 1];
    if (before && PREPOSITIONS.has(before.folded)) m.prep = before.folded;
  }
  mentions.sort((a, b) => a.words[0]! - b.words[0]!);
  return { mentions, errors };
}

export function parseCashSentence(
  input: string,
  persons: CashPerson[],
  options: { today: string; date?: string | null },
): ParseResult {
  const errors: string[] = [];
  const text = input
    .normalize('NFC')
    .replace(/[\u00a0\u202f\u2007\u2009]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return { ok: false, errors: ['Napište větu, např. „Jana 250 Kč zmrzlina“.'] };
  if (text.length > MAX_SENTENCE)
    return { ok: false, errors: [`Věta je delší než ${MAX_SENTENCE} znaků.`] };

  const removed: Span[] = [];
  let sentenceDate = null as string | null;
  const dateErrors: string[] = [];
  const takeDate = (iso: string, span: Span, label: string) => {
    if (!validDate(iso)) dateErrors.push(`Datum „${label}“ neexistuje.`);
    else if (sentenceDate && sentenceDate !== iso) dateErrors.push('Věta obsahuje dvě různá data.');
    else sentenceDate = iso;
    removed.push(span);
  };
  for (const m of text.matchAll(ISO_DATE))
    takeDate(`${m[1]}-${m[2]}-${m[3]}`, { start: m.index, end: m.index + m[0].length }, m[0]);
  for (const m of text.matchAll(DATE)) {
    const year = m[3] ?? options.today.slice(0, 4);
    takeDate(
      `${year}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`,
      { start: m.index, end: m.index + m[0].length },
      m[0].trim(),
    );
    if (!m[3] && sentenceDate && sentenceDate > options.today)
      dateErrors.push(`Datum „${m[0].trim()}“ je v budoucnu. Uveďte i rok.`);
  }
  const outside = (s: Span) => !removed.some((r) => s.start < r.end && r.start < s.end);

  const amounts = [...text.matchAll(AMOUNT)].map(parseAmount).filter(outside);
  const marked = amounts.filter((a) => a.marked);
  let amount: Amount | null = null;
  if (marked.length === 1) amount = marked[0]!;
  else if (marked.length > 1)
    errors.push(
      `Věta obsahuje více částek (${marked.map((a) => a.text.trim()).join(', ')}). Nechte jen jednu.`,
    );
  else if (amounts.length === 1) amount = amounts[0]!;
  else if (amounts.length > 1)
    errors.push(
      `Věta obsahuje více čísel (${amounts.map((a) => a.text.trim()).join(', ')}). Označte částku měnou, např. „${amounts.at(-1)!.text.trim()} Kč“.`,
    );
  else errors.push('Chybí částka, např. „250 Kč“ nebo „99,90“.');
  if (amount?.error) errors.push(amount.error);
  errors.push(...unknownCurrencies(text, amounts));
  if (amount) removed.push(amount);

  const words: Word[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    const span = { start: m.index, end: m.index + m[0].length };
    if (!outside(span)) continue;
    const core = m[0].replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '');
    if (!core) continue;
    words.push({ ...span, raw: m[0], core, folded: fold(core) });
  }

  for (const w of words)
    if (Object.hasOwn(RELATIVE, w.folded)) {
      const iso = addDays(options.today, RELATIVE[w.folded]!);
      if (sentenceDate && sentenceDate !== iso) dateErrors.push('Věta obsahuje dvě různá data.');
      sentenceDate = iso;
    }
  const field = options.date?.trim() || null;
  if (field && !validDate(field)) dateErrors.push('Datum v poli Datum není platné.');
  if (field && sentenceDate && field !== sentenceDate)
    dateErrors.push('Datum ve větě se liší od data v poli Datum. Ponechte jen jedno.');
  const date = sentenceDate ?? field ?? options.today;
  if (validDate(date)) {
    if (date > options.today) dateErrors.push('Datum nesmí být v budoucnu.');
    if (date < '2000-01-01') dateErrors.push('Datum musí být nejdřív 1. 1. 2000.');
  }
  errors.push(...new Set(dateErrors));

  const found = findPersons(words, persons);
  errors.push(...found.errors);
  const distinct = [...new Map(found.mentions.map((m) => [m.person.id, m])).values()];
  const handoverWord = words.some((w) => HANDOVER.test(w.folded));
  const strongHandover = words.some((w) => HANDOVER_STRONG.test(w.folded));
  const incomeWord = words.some((w) => INCOME.test(w.folded));

  let kind: CashKind = 'expense';
  let personId: string | null = null;
  let recipientId: string | null = null;
  if (!found.errors.length) {
    if (distinct.length === 0)
      errors.push(
        persons.length
          ? `Chybí osoba. Uveďte člena rodiny: ${persons.map((p) => p.name).join(', ')}.`
          : 'Rodina nemá žádné osoby. Přidejte je na stránce Členové a přístupy.',
      );
    else if (distinct.length > 2)
      errors.push('Věta obsahuje víc než dvě osoby. Zapište každou položku zvlášť.');
    else if (distinct.length === 2) {
      if (!handoverWord && !found.mentions.some((m) => m.prep === 'od'))
        errors.push(
          'Ve větě jsou dvě osoby. Jde-li o předání hotovosti, napište např. „kapesné pro Aničku od Petra 200 Kč“; jinak uveďte jen jednu osobu.',
        );
      else {
        const role = (m: Mention) =>
          m.prep === 'od' ? 'giver' : m.prep === 'pro' || m.kase === 'dat' ? 'recipient' : null;
        const [a, b] = distinct as [Mention, Mention];
        let giver: Mention | null = null;
        let recipient: Mention | null = null;
        const ra = role(a),
          rb = role(b);
        if (ra === 'giver' && rb !== 'giver') [giver, recipient] = [a, b];
        else if (rb === 'giver' && ra !== 'giver') [giver, recipient] = [b, a];
        else if (ra === 'recipient' && rb === null) [giver, recipient] = [b, a];
        else if (rb === 'recipient' && ra === null) [giver, recipient] = [a, b];
        if (!giver || !recipient)
          errors.push(
            'Není jasné, kdo hotovost předal a kdo ji dostal. Napište např. „kapesné pro Aničku od Petra 200 Kč“.',
          );
        else {
          kind = 'handover';
          personId = giver.person.id;
          recipientId = recipient.person.id;
          if (amount?.sign) errors.push('U předání hotovosti neuvádějte znaménko částky.');
        }
      }
    } else {
      personId = distinct[0]!.person.id;
      if (strongHandover)
        errors.push(
          'U kapesného uveďte, kdo ho komu dal, např. „kapesné pro Aničku od Petra 200 Kč“.',
        );
      else if (amount?.sign === '+' || incomeWord) {
        if (amount?.sign === '-')
          errors.push('Znaménko minus odporuje příjmu ve větě. Ponechte jen jedno.');
        kind = 'income';
      }
    }
  }

  const skip = new Set<number>();
  for (const m of found.mentions) {
    m.words.forEach((i) => skip.add(i));
    if (m.prep) skip.add(m.words[0]! - 1);
  }
  words.forEach((w, i) => {
    if (Object.hasOwn(RELATIVE, w.folded)) skip.add(i);
    if (kind === 'handover' && HANDOVER.test(w.folded) && !HANDOVER_STRONG.test(w.folded))
      skip.add(i);
  });
  let purpose = words
    .filter((_, i) => !skip.has(i))
    .map((w) => w.raw)
    .join(' ')
    .replace(/^[\s\p{P}]+|[\s,;:–—-]+$/gu, '')
    .trim();
  if (!purpose && kind === 'handover') purpose = 'Předání hotovosti';
  if (!purpose && !errors.length) errors.push('Chybí účel, např. „zmrzlina“ nebo „nákup na trhu“.');
  if (purpose.length > MAX_PURPOSE) errors.push(`Účel je delší než ${MAX_PURPOSE} znaků.`);

  if (errors.length || !amount?.minor || !personId)
    return { ok: false, errors: [...new Set(errors)] };
  return {
    ok: true,
    value: {
      kind,
      amount: amount.minor,
      currency: amount.currency ?? 'CZK',
      personId,
      recipientId,
      purpose,
      date,
    },
  };
}

/** Částka se znaménkem, jak se ukládá do cash_entries (výdaj a předání záporně z pohledu osoby). */
export function signedAmount(p: ParsedCash): number {
  return p.kind === 'income' ? p.amount : -p.amount;
}
