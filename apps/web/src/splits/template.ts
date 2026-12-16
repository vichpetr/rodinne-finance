import { typeForCategory } from '../transactions';

/** Nejvýš tolik částí na pohyb i řádků na šablonu (stejná mez jako CHECK v migraci 0039). */
export const MAX_PARTS = 20;
export const MAX_NOTE = 200;
/** 100 % v setinách procenta. */
export const FULL_PERCENT = 10000;

export class SplitError extends Error {}

export type TemplateLine = {
  mode: 'fixed' | 'percent' | 'remainder';
  /** Kladná částka v nejmenších jednotkách měny šablony (jen fixed). */
  amount: number | null;
  /** Setiny procenta, 1–9999 (jen percent). */
  percent_bp: number | null;
};

/**
 * Rozdělí podepsanou částku pohybu podle řádků šablony (pořadí výsledku = pořadí řádků): nejdřív pevné
 * částky, pak procenta ze zbytku po pevných částkách zaokrouhlená dolů na celé nejmenší jednotky, nakonec
 * zbytek včetně zaokrouhlovacích rozdílů. Nic se tiše neupravuje: přečerpání nebo nulová část je chyba.
 */
export function applyTemplate(total: number, lines: TemplateLine[]): number[] {
  if (!Number.isSafeInteger(total) || total === 0)
    throw new SplitError('Pohyb s nulovou nebo neplatnou částkou nejde rozdělit.');
  checkTemplateLines(lines);
  const sign = total < 0 ? -1n : 1n;
  const whole = BigInt(Math.abs(total));
  const fixed = lines.reduce((sum, l) => sum + (l.mode === 'fixed' ? BigInt(l.amount!) : 0n), 0n);
  if (fixed > whole)
    throw new SplitError('Pevné částky šablony jsou vyšší než částka pohybu. Nic se neupravilo.');
  const rest = whole - fixed;
  const shares = lines.map((l) =>
    l.mode === 'fixed'
      ? BigInt(l.amount!)
      : l.mode === 'percent'
        ? (rest * BigInt(l.percent_bp!)) / BigInt(FULL_PERCENT)
        : 0n,
  );
  const used = shares.reduce((a, b) => a + b, 0n);
  const remainderIndex = lines.findIndex((l) => l.mode === 'remainder');
  shares[remainderIndex] = whole - used;
  if (shares.some((s) => s <= 0n))
    throw new SplitError(
      'Šablona by u tohoto pohybu dala nulovou část (částka je pro pevné částky nebo procenta příliš malá).',
    );
  return shares.map((s) => Number(s * sign));
}

/** Řádky šablony: 2–20, právě jeden zbytek, procenta dohromady pod 100 %. */
export function checkTemplateLines(lines: TemplateLine[]): void {
  if (lines.length < 2 || lines.length > MAX_PARTS)
    throw new SplitError(`Šablona potřebuje 2 až ${MAX_PARTS} řádků.`);
  if (lines.filter((l) => l.mode === 'remainder').length !== 1)
    throw new SplitError('Šablona musí mít právě jeden řádek „zbytek“.');
  let percent = 0;
  for (const l of lines) {
    if (l.mode === 'fixed' && !(Number.isSafeInteger(l.amount) && l.amount! > 0))
      throw new SplitError('Pevná částka musí být kladná.');
    if (
      l.mode === 'percent' &&
      !(Number.isInteger(l.percent_bp) && l.percent_bp! >= 1 && l.percent_bp! < FULL_PERCENT)
    )
      throw new SplitError('Procento musí být větší než 0 a menší než 100.');
    if (l.mode === 'percent') percent += l.percent_bp!;
  }
  if (percent >= FULL_PERCENT)
    throw new SplitError('Procenta dohromady musí být pod 100 %, aby zbytek dostal svou část.');
}

/** Kategorie druhu `kind` nezmění typ pohybu (rozdělení jen v rámci stejného druhu). */
export function kindFitsType(kind: string, type: string | null): boolean {
  return type !== null && typeForCategory(kind, type) === type;
}

/** Procento z formuláře („33,33“) na setiny procenta; null = neplatné. */
export function parsePercent(raw: string): number | null {
  const m = /^(\d{1,2})(?:[.,](\d{1,2}))?$/.exec(raw.replace(/\s|%/g, ''));
  if (!m) return null;
  const bp = Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0);
  return bp >= 1 && bp < FULL_PERCENT ? bp : null;
}

export const formatPercent = (bp: number) =>
  `${Math.floor(bp / 100)}${bp % 100 ? ',' + String(bp % 100).padStart(2, '0') : ''} %`;
