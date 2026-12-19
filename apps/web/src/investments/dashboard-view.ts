import { escape, formatDate, formatMonth } from '../layout';
import { callout, infoTip } from '../ui';
import { investmentMoney, minorDigits } from './money';
import type {
  CompositionGroup,
  CostSummary,
  DepositBar,
  FlowsState,
  PrimaryView,
  ProductResult,
  Returns,
  Timeline,
  ValueSummary,
} from './dashboard';
import { latestValue } from './dashboard';
import { COVERAGE, RETURN_REASONS, STATES, TWR_STATES, XIRR_STATES, pct } from './routes';

/** Částka v nejmenších jednotkách; koruny jako „Kč“, jiné měny kódem. */
export const money = (amount: number, currency: string) =>
  investmentMoney(amount, currency).replace(/ CZK$/, ' Kč');
export const productCount = (n: number) =>
  `${n} ${n === 1 ? 'produkt' : n >= 2 && n <= 4 ? 'produkty' : 'produktů'}`;
export const unit = (currency: string) => (currency === 'CZK' ? 'Kč' : currency);

export const UNKNOWN = {
  noFlows: 'Neznámé – chybí spárované platby',
  incomplete: 'Neznámé – neúplná data',
  noValuation: 'Bez ocenění v období',
  noCosts: 'Neznámé – žádný doložený náklad',
} as const;

const GAP_LABELS: Record<string, string> = {
  snapshot_conflict: 'rozpor zdrojů snímku',
  snapshot_missing: 'snímek chybí (zdroj hodnotu neuvádí)',
  snapshot_invalid: 'neplatný snímek',
  missing_product_snapshot: 'některý produkt nemá v měsíci dost čerstvý snímek',
  closed_without_zero_snapshot: 'uzavřený produkt bez doloženého nulového snímku',
  missing_fx_rate: 'chybí kurz ČNB k datu snímku (hodnota v primární měně neznámá)',
  internal_transfer_split:
    'vloženo a přírůstek nedostupné – snímky produktů leží na opačných stranách interního převodu',
  composition_change:
    'změna složení portfolia – vklady a přírůstek přes změnu nejsou dostupné, další body se počítají od ní',
};

export const reasonList = (reasons: string[]) =>
  reasons.map((r) => RETURN_REASONS[r] ?? r).join('; ');

/** Text stavu XIRR: % p.a., nebo „Nedostupné – důvod“ (texty RFIN-31). */
export function xirrLabel(x: ProductResult['afterFees']['xirr']): string {
  return x.status === 'ok' && x.annualRate !== null
    ? `${pct(x.annualRate)} p.a.`
    : `Nedostupné – ${XIRR_STATES[x.status] ?? x.status}`;
}
export function twrLabel(t: ProductResult['afterFees']['twr']): string {
  if (t.status === 'ok')
    return `${pct(t.cumulative)} za období${t.annualized !== null ? `, ${pct(t.annualized)} p.a.` : ''}`;
  return `Nedostupné – ${TWR_STATES[t.reason] ?? t.reason}`;
}
export function flowsUnknownText(state: FlowsState, count?: number): string {
  if (state.state === 'no_flows')
    return `${UNKNOWN.noFlows}${count && count > 1 ? ` (${state.productIds.length} z ${count} produktů)` : ''}`;
  if (state.state === 'incomplete')
    return `${UNKNOWN.incomplete}${state.reasons.length ? ` – ${reasonList(state.reasons)}` : ''}`;
  return '';
}

// ---------------------------------------------------------------------------------------------
// Graf v čase (serverové SVG, bez skriptu; CSP bez inline stylů – barvy jen třídami)

export type ChartPoint = { date: string; value: number | null; hollow?: boolean; note?: string };
export type ChartSeries = { name: string; cls: string; points: ChartPoint[] };
const DAY = 86400000;
const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / DAY;
const r1 = (n: number) => Math.round(n * 10) / 10;

function niceStep(range: number): number {
  if (range <= 0) return 1;
  const raw = range / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
}
const compact = new Intl.NumberFormat('cs-CZ', { notation: 'compact', maximumFractionDigits: 1 });
const axisMoney = (minorValue: number, currency: string) =>
  compact.format(minorValue / 10 ** minorDigits(currency)).replace(/\u00a0/g, ' ');

/**
 * Časový graf: osa x podle skutečných dnů, body jen tam, kde je hodnota; `null` přeruší čáru (mezera).
 * Čáry jen spojují skutečné body, nejsou to data mezi nimi.
 */
export function timeChart(opts: {
  id: string;
  title: string;
  desc: string;
  currency: string;
  series: ChartSeries[];
  markers?: { date: string; label: string }[];
  gaps?: { date: string; label: string }[];
  /** Změny složení portfolia: svislá tečkovaná čára přes celý graf. */
  breaks?: { date: string; label: string }[];
  includeZero?: boolean;
}): string {
  const W = 720,
    H = 300,
    left = 64,
    right = 16,
    top = 22,
    bottom = 36;
  const plotW = W - left - right,
    plotH = H - top - bottom;
  const dates = [
    ...opts.series.flatMap((s) => s.points.map((p) => p.date)),
    ...(opts.markers ?? []).map((m) => m.date),
    ...(opts.gaps ?? []).map((g) => g.date),
    ...(opts.breaks ?? []).map((g) => g.date),
  ].sort();
  let d0 = day(dates[0]!),
    d1 = day(dates.at(-1)!);
  if (d1 - d0 < 30) [d0, d1] = [d0 - 15, d1 + 15];
  const x = (d: string) => r1(left + ((day(d) - d0) / (d1 - d0)) * plotW);
  const values = opts.series.flatMap((s) =>
    s.points.map((p) => p.value).filter((v): v is number => v !== null),
  );
  let lo = Math.min(...values, opts.includeZero === false ? Infinity : 0),
    hi = Math.max(...values, opts.includeZero === false ? -Infinity : 0);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) [lo, hi] = [0, 1];
  if (lo === hi) hi = lo + 1;
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const y = (v: number) => r1(top + plotH - ((v - lo) / (hi - lo)) * plotH);
  const grid: string[] = [];
  for (let v = lo; v <= hi + step / 2; v += step)
    grid.push(
      `<line x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}" class="grid${Math.abs(v) < step / 2 ? ' zero' : ''}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end" class="tick">${escape(axisMoney(Math.abs(v) < step / 2 ? 0 : v, opts.currency))}</text>`,
    );
  // Popisky osy x na začátcích měsíců, nejvýš ~7.
  const start = new Date(d0 * DAY),
    months: string[] = [];
  for (
    let m = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    m.getTime() / DAY <= d1;
    m = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1))
  )
    months.push(m.toISOString().slice(0, 10));
  const every = Math.max(1, Math.ceil(months.length / 7));
  const xTicks = months
    .filter((_, i) => i % every === 0)
    .map(
      (m) =>
        `<line x1="${x(m)}" x2="${x(m)}" y1="${top + plotH}" y2="${top + plotH + 4}" class="grid"/><text x="${x(m)}" y="${H - 14}" text-anchor="middle" class="tick">${escape(formatMonth(m.slice(0, 7)))}</text>`,
    )
    .join('');
  const lines = opts.series
    .map((s) => {
      const segments: string[] = [];
      let current: string[] = [];
      for (const p of s.points) {
        if (p.value === null) {
          if (current.length > 1) segments.push(current.join(' '));
          current = [];
          continue;
        }
        current.push(`${current.length ? 'L' : 'M'}${x(p.date)},${y(p.value)}`);
      }
      if (current.length > 1) segments.push(current.join(' '));
      const path = segments.length
        ? `<path d="${segments.join(' ')}" class="iv-line ${s.cls}"/>`
        : '';
      const dots = s.points
        .filter((p) => p.value !== null)
        .map(
          (p) =>
            `<circle cx="${x(p.date)}" cy="${y(p.value!)}" r="3.5" class="iv-dot ${s.cls}${p.hollow ? ' iv-hollow' : ''}"><title>${escape(`${formatDate(p.date)} · ${s.name}: ${money(p.value!, opts.currency)}${p.note ? ` (${p.note})` : ''}`)}</title></circle>`,
        )
        .join('');
      return path + dots;
    })
    .join('');
  const base = top + plotH;
  const markers = (opts.markers ?? [])
    .map(
      (m) =>
        `<path d="M${x(m.date)},${base - 8} l-4,7 h8 z" class="iv-plan"><title>${escape(`${formatDate(m.date)} · ${m.label}`)}</title></path>`,
    )
    .join('');
  const gaps = (opts.gaps ?? [])
    .map(
      (g) =>
        `<g class="iv-gap"><line x1="${x(g.date)}" x2="${x(g.date)}" y1="${base - 18}" y2="${base}"/><title>${escape(`${formatDate(g.date)} · ${g.label}`)}</title></g>`,
    )
    .join('');
  const breaks = (opts.breaks ?? [])
    .map(
      (g) =>
        `<g class="iv-break"><line x1="${x(g.date)}" x2="${x(g.date)}" y1="${top}" y2="${base}"/><title>${escape(`${formatDate(g.date)} · ${g.label}`)}</title></g>`,
    )
    .join('');
  const legend = [
    ...opts.series.map((s) => `<span><i class="iv-key ${s.cls}"></i>${escape(s.name)}</span>`),
    ...(opts.markers?.length
      ? ['<span><i class="iv-key iv-plan"></i>Plánovaný vklad (očekávání, ne platba)</span>']
      : []),
    ...(opts.gaps?.length ? ['<span><i class="iv-key iv-gap"></i>Chybí data (mezera)</span>'] : []),
    ...(opts.breaks?.length
      ? ['<span><i class="iv-key iv-break"></i>Změna složení portfolia</span>']
      : []),
  ].join('');
  return `<figure class="chart iv-chart"><figcaption>${escape(opts.title)}</figcaption><div class="legend iv-legend">${legend}</div><p class="muted iv-chart-hint">Graf lze posunout vodorovně.</p><div class="iv-chart-scroll" tabindex="0" role="region" aria-label="${escape(opts.title)} – posuvný graf"><svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="${opts.id}-t ${opts.id}-d"><title id="${opts.id}-t">${escape(opts.title)}</title><desc id="${opts.id}-d">${escape(opts.desc)}</desc><text x="${left - 6}" y="12" text-anchor="end" class="tick">${escape(unit(opts.currency))}</text>${grid.join('')}${xTicks}${gaps}${breaks}${lines}${markers}</svg></div></figure>`;
}

/**
 * Sloupcový graf portfolia po měsících: vklady (počáteční hodnota úseku + čisté vklady) a přírůstek hodnoty
 * produktů se známými vklady, nad nimi šedě hodnota ostatních produktů. Výška sloupce = hodnota portfolia.
 * Mezera je jen značka, ne nulový sloupec.
 */
export function depositBarChart(opts: {
  id: string;
  title: string;
  desc: string;
  currency: string;
  bars: DepositBar[];
  breaks?: { date: string; label: string }[];
  /** Plánované vklady (očekávání, ne platby): značka pod sloupcem jejich měsíce. */
  markers?: { date: string; label: string }[];
  gapLabel: (gap: string) => string;
}): string {
  const n = opts.bars.length;
  const left = 64,
    right = 16,
    top = 22,
    bottom = 36,
    H = 300;
  const W = Math.max(720, left + right + n * 16);
  const plotW = W - left - right,
    plotH = H - top - bottom;
  const slot = plotW / Math.max(n, 1);
  const bw = r1(Math.max(2, Math.min(28, slot * 0.72)));
  const cx = (i: number) => r1(left + slot * (i + 0.5));
  const tops = opts.bars.flatMap((b) =>
    b.valueMinor === null ? [] : [b.valueMinor, Math.max(b.investedMinor ?? 0, 0) + b.otherMinor],
  );
  let lo = Math.min(0, ...opts.bars.map((b) => b.valueMinor ?? 0)),
    hi = Math.max(0, ...tops);
  if (lo === hi) hi = lo + 1;
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const y = (v: number) => r1(top + plotH - ((v - lo) / (hi - lo)) * plotH);
  const grid: string[] = [];
  for (let v = lo; v <= hi + step / 2; v += step)
    grid.push(
      `<line x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}" class="grid${Math.abs(v) < step / 2 ? ' zero' : ''}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end" class="tick">${escape(axisMoney(Math.abs(v) < step / 2 ? 0 : v, opts.currency))}</text>`,
    );
  const every = Math.max(1, Math.ceil(n / 8));
  const xTicks = opts.bars
    .map((b, i) =>
      i % every === 0
        ? `<text x="${cx(i)}" y="${H - 14}" text-anchor="middle" class="tick">${escape(formatMonth(b.date.slice(0, 7)))}</text>`
        : '',
    )
    .join('');
  const m = (v: number) => money(v, opts.currency);
  const rect = (i: number, from: number, to: number, cls: string) =>
    to === from
      ? ''
      : `<rect x="${r1(cx(i) - bw / 2)}" y="${Math.min(y(from), y(to))}" width="${bw}" height="${r1(Math.abs(y(from) - y(to)))}" class="iv-bar ${cls}"/>`;
  let anyKnown = false,
    anyOther = false,
    anyLoss = false;
  const base = top + plotH;
  const bars = opts.bars
    .map((b, i) => {
      const month = formatMonth(b.date.slice(0, 7));
      if (b.valueMinor === null || b.gap)
        return `<g class="iv-gap"><line x1="${cx(i)}" x2="${cx(i)}" y1="${base - 18}" y2="${base}"/><title>${escape(`${month} · ${opts.gapLabel(b.gap ?? 'missing_product_snapshot')}`)}</title></g>`;
      const parts: string[] = [];
      const lines = [`${formatDate(b.date)} · hodnota ${m(b.valueMinor)}`];
      let stack = 0;
      if (b.investedMinor !== null && b.knownValueMinor !== null) {
        anyKnown = true;
        const kv = b.knownValueMinor;
        const dep = Math.min(Math.max(b.investedMinor, 0), Math.max(kv, 0));
        parts.push(rect(i, 0, dep, 'iv-invested'));
        if (kv > dep) parts.push(rect(i, dep, kv, 'iv-gain'));
        if (b.investedMinor > kv) {
          anyLoss = true;
          parts.push(
            `<line x1="${r1(cx(i) - bw / 2)}" x2="${r1(cx(i) + bw / 2)}" y1="${y(b.investedMinor)}" y2="${y(b.investedMinor)}" class="iv-loss"/>`,
          );
        }
        stack = kv;
        lines.push(
          `vklady ${m(b.investedMinor)}`,
          `${kv >= b.investedMinor ? 'přírůstek' : 'ztráta'} hodnoty ${m(kv - b.investedMinor)}`,
        );
        if (b.gainMinor !== null && b.gainMinor !== kv - b.investedMinor)
          lines.push(`přírůstek včetně výplat a nákladů ${m(b.gainMinor)}`);
      }
      if (b.otherMinor) {
        anyOther = true;
        parts.push(rect(i, stack, stack + b.otherMinor, 'iv-other'));
        lines.push(`produkty bez známých vkladů ${m(b.otherMinor)}`);
      }
      return `<g>${parts.join('')}<title>${escape(lines.join(' · '))}</title></g>`;
    })
    .join('');
  const breaks = (opts.breaks ?? [])
    .map((g) => {
      const i = opts.bars.findIndex((b) => b.date === g.date);
      if (i < 0) return '';
      const xb = r1(cx(i) - slot / 2);
      return `<g class="iv-break"><line x1="${xb}" x2="${xb}" y1="${top}" y2="${base}"/><title>${escape(`${formatDate(g.date)} · ${g.label}`)}</title></g>`;
    })
    .join('');
  const byMonth = new Map<string, string[]>();
  for (const mk of opts.markers ?? []) {
    const key = mk.date.slice(0, 7);
    if (!opts.bars.some((b) => b.date.slice(0, 7) === key)) continue;
    byMonth.set(key, [...(byMonth.get(key) ?? []), `${formatDate(mk.date)} · ${mk.label}`]);
  }
  const markers = [...byMonth]
    .map(([key, labels]) => {
      const i = opts.bars.findIndex((b) => b.date.slice(0, 7) === key);
      return `<path d="M${cx(i)},${base - 8} l-4,7 h8 z" class="iv-plan"><title>${escape(labels.join('; '))}</title></path>`;
    })
    .join('');
  const legend = [
    anyKnown
      ? '<span><i class="iv-key iv-invested"></i>Vklady (počáteční hodnota + čisté vklady)</span>'
      : '',
    anyKnown ? '<span><i class="iv-key iv-gain"></i>Přírůstek hodnoty</span>' : '',
    anyLoss ? '<span><i class="iv-key iv-loss"></i>Vklady nad hodnotou (ztráta)</span>' : '',
    anyOther ? '<span><i class="iv-key iv-other"></i>Produkty bez známých vkladů</span>' : '',
    opts.bars.some((b) => b.valueMinor === null)
      ? '<span><i class="iv-key iv-gap"></i>Chybí data (mezera)</span>'
      : '',
    breaks ? '<span><i class="iv-key iv-break"></i>Změna složení portfolia</span>' : '',
    markers
      ? '<span><i class="iv-key iv-plan"></i>Plánovaný vklad (očekávání, ne platba)</span>'
      : '',
  ].join('');
  return `<figure class="chart iv-chart"><figcaption>${escape(opts.title)}</figcaption><div class="legend iv-legend">${legend}</div><p class="muted iv-chart-hint">Graf lze posunout vodorovně.</p><div class="iv-chart-scroll" tabindex="0" role="region" aria-label="${escape(opts.title)} – posuvný graf"><svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="${opts.id}-t ${opts.id}-d"><title id="${opts.id}-t">${escape(opts.title)}</title><desc id="${opts.id}-d">${escape(opts.desc)}</desc><text x="${left - 6}" y="12" text-anchor="end" class="tick">${escape(unit(opts.currency))}</text>${grid.join('')}${xTicks}${breaks}${bars}${markers}</svg></div></figure>`;
}

// ---------------------------------------------------------------------------------------------
// Sekce stránky

const amountOr = (v: number | null | undefined, currency: string, unknown: string) =>
  v === null || v === undefined
    ? `<span class="muted">${escape(unknown)}</span>`
    : escape(money(v, currency));

export function timelineSection(opts: {
  id: string;
  timeline: Timeline;
  heading: string;
  unknownFlows: string;
  plans?: { date: string; label: string }[];
  names: ReadonlyMap<string, string>;
  /** Portfolio: místo čar hodnoty sloupce vklady + přírůstek (`depositBars`). */
  bars?: DepositBar[];
}): string {
  const { timeline: t, id } = opts;
  const valued = t.rows.filter((r) => r.valueMinor !== null);
  if (!valued.length)
    return `<h3>${escape(opts.heading)}</h3><p class="muted">V období není žádný platný snímek hodnoty, graf nelze nakreslit.</p>`;
  const nonSimultaneous = valued.filter((r) => !r.simultaneous);
  const point = (r: Timeline['rows'][number], v: number | null): ChartPoint => ({
    date: r.date,
    value: r.gap ? null : v,
    hollow: !r.simultaneous,
    ...(r.simultaneous || !r.oldestDate
      ? {}
      : { note: `poslední známé hodnoty, nejstarší z ${formatDate(r.oldestDate)}` }),
  });
  const gaps = t.rows
    .filter((r) => r.gap)
    .map((r) => ({
      date: r.date,
      label: GAP_LABELS[r.gap!] ?? r.gap!,
    }));
  const nameOf = (pid: string) => opts.names.get(pid) ?? pid;
  const exitText = (e: Timeline['exits'][number]) =>
    `Od ${formatMonth(e.month)} bez ${e.products.map((x) => `${nameOf(x.productId)} (poslední ocenění ${formatDate(x.lastDate)})`).join(', ')}`;
  const breaks = t.rows
    .filter((r) => r.segmentStart)
    .map((r) => {
      const exit = [...t.exits].reverse().find((e) => e.month <= r.date.slice(0, 7));
      return { date: r.date, label: exit ? exitText(exit) : 'Změna složení portfolia' };
    });
  // Na začátku nového úseku se čáry přeruší (vloženo a přírůstek se od něj počítají znovu).
  const line = (v: (r: Timeline['rows'][number]) => number | null): ChartPoint[] =>
    t.rows.flatMap((r) => [
      ...(r.segmentStart ? [{ date: r.date, value: null }] : []),
      point(r, v(r)),
    ]);
  const barsKnown = opts.bars?.some((b) => b.investedMinor !== null) ?? false;
  const barsOther = opts.bars?.some((b) => b.valueMinor !== null && b.otherMinor) ?? false;
  const valueChart = opts.bars
    ? depositBarChart({
        id: `${id}-v`,
        title: `${opts.heading}: vklady a přírůstek (${unit(t.currency)})`,
        desc: `Sloupec po měsících = hodnota portfolia ze skutečných snímků. ${barsKnown ? 'U produktů se spárovanými ověřenými platbami je rozdělená na vklady (počáteční hodnota + čisté vklady) a přírůstek hodnoty. ' : ''}${barsOther ? 'Šedě hodnota produktů, jejichž vklady známé nejsou. ' : ''}${valued.length} bodů od ${formatDate(valued[0]!.date)} do ${formatDate(valued.at(-1)!.date)}.`,
        currency: t.currency,
        bars: opts.bars,
        breaks,
        ...(opts.plans?.length ? { markers: opts.plans } : {}),
        gapLabel: (g) => GAP_LABELS[g] ?? g,
      })
    : timeChart({
        id: `${id}-v`,
        title: `${opts.heading}: hodnota a vložené prostředky (${unit(t.currency)})`,
        desc: `Hodnota ze skutečných snímků${t.flowsKnown ? ' a počáteční hodnota plus kumulované čisté vklady z ověřených plateb' : '; vložené prostředky nejsou známé'}. ${valued.length} bodů od ${formatDate(valued[0]!.date)} do ${formatDate(valued.at(-1)!.date)}.`,
        currency: t.currency,
        series: [
          {
            name: 'Hodnota (snímky)',
            cls: 'iv-value',
            points: line((r) => r.valueMinor),
          },
          ...(t.flowsKnown
            ? [
                {
                  name: 'Počáteční hodnota + čisté vklady',
                  cls: 'iv-invested',
                  points: line((r) => r.investedMinor),
                },
              ]
            : []),
        ],
        ...(opts.plans?.length ? { markers: opts.plans } : {}),
        gaps,
        breaks,
      });
  const gainSeries = [
    ...(t.flowsKnown
      ? [
          {
            name: 'Přírůstek od začátku (po nákladech)',
            cls: 'iv-gain',
            points: line((r) => r.cumulativeGainMinor),
          },
        ]
      : []),
    ...(t.costsKnown
      ? [
          {
            name: `Skutečné náklady kumulovaně${t.costsPartial ? ' (částečné pokrytí)' : ''}`,
            cls: 'iv-cost',
            points: line((r) => r.cumulativeCostsMinor),
          },
        ]
      : []),
  ];
  const gainChart = gainSeries.length
    ? timeChart({
        id: `${id}-g`,
        title: `${opts.heading}: přírůstek a skutečné náklady v čase (${unit(t.currency)})`,
        desc: `${t.flowsKnown ? 'Kumulovaný přírůstek po nákladech od prvního snímku. ' : ''}${t.costsKnown ? 'Kumulované doložené skutečné náklady bez daní ke konci jejich období (včetně nákladů už stržených v hodnotě – nesčítají se s přírůstkem).' : ''}`,
        currency: t.currency,
        series: gainSeries,
        gaps,
        breaks,
      })
    : '';
  const notes = [
    ...t.exits.map(
      (e) =>
        `${escape(exitText(e))} – v období už nemá pozdější snímek, z hodnoty portfolia vypadává (není to nula ani výběr). Vklady a přírůstek přes změnu složení nejsou dostupné, další body je počítají od ní.`,
    ),
    t.rows.some((r) => r.flowsUnavailable)
      ? 'V některých bodech leží snímky produktů na opačných stranách interního převodu mezi nimi; vloženo a přírůstek tam nejsou dostupné (hodnota ano).'
      : '',
    !t.flowsKnown
      ? barsKnown
        ? `Vklady a přírůstek celého portfolia: ${escape(opts.unknownFlows)}. Sloupce je proto rozdělují jen u produktů se spárovanými ověřenými platbami, hodnota ostatních je šedá (není to přírůstek ani vklad).`
        : `Vložené prostředky a přírůstek: ${escape(opts.unknownFlows)}. Graf ukazuje jen hodnotu; změna hodnoty není výnos.`
      : '',
    !t.costsKnown
      ? `Náklady: ${
          t.costsUnavailable === 'converted'
            ? 'v primární měně se nepřepočítávají, jsou u portfolia v měně produktů'
            : t.costsUnavailable === 'other_currency'
              ? 'některý skutečný náklad je v jiné měně než graf (kurz se neodhaduje)'
              : t.costsUnavailable === 'amounts_incomplete'
                ? 'některý skutečný náklad nemá doloženou částku (např. jen procento)'
                : `${UNKNOWN.noCosts.toLowerCase()} u některého produktu`
        } – křivka nákladů se nekreslí, není to nula.`
      : '',
    nonSimultaneous.length
      ? `Prázdné body skládají poslední známé hodnoty produktů z různých dnů v měsíci (nejstarší z ${escape(formatDate([...nonSimultaneous].map((r) => r.oldestDate!).sort()[0]!))}); nejde o ocenění k jednomu dni.`
      : '',
    t.withoutValuation.length
      ? `Bez snímku v období (v hodnotě chybí): ${escape(t.withoutValuation.map((pid) => opts.names.get(pid) ?? pid).join(', '))}.`
      : '',
  ].filter(Boolean);
  const header = [
    'Datum',
    'Hodnota',
    'Počáteční hodnota + čisté vklady',
    'Změna hodnoty v intervalu',
    'Vklady − výběry v intervalu',
    'Výplaty v intervalu',
    'Náklady mimo hodnotu v intervalu',
    'Přírůstek v intervalu',
    'Přírůstek od začátku',
    'Skutečné náklady kumulovaně',
  ];
  const na = (v: number | null | undefined, unknown = 'neznámé') =>
    amountOr(v, t.currency, unknown);
  const rows = t.rows
    .map((r) =>
      r.gap
        ? `<tr><td>${escape(t.granularity === 'month' ? formatMonth(r.date.slice(0, 7)) : formatDate(r.date))}</td><td colspan="${header.length - 1}" class="muted">Mezera – ${escape(GAP_LABELS[r.gap] ?? r.gap)}</td></tr>`
        : `<tr><td>${escape(formatDate(r.date))}${r.simultaneous ? '' : `<br><span class="muted">nejstarší ${escape(formatDate(r.oldestDate))}</span>`}</td><td>${na(r.valueMinor)}</td><td>${na(r.investedMinor)}${r.flowsUnavailable ? `<br><span class="muted">${escape(GAP_LABELS[r.flowsUnavailable] ?? r.flowsUnavailable)}</span>` : ''}</td><td>${r.interval ? na(r.interval.valueChangeMinor) : '–'}</td><td>${r.interval ? na(r.interval.netDepositsMinor) : '–'}</td><td>${r.interval ? na(r.interval.payoutsMinor) : '–'}</td><td>${r.interval ? na(r.interval.costsOutsideMinor) : '–'}</td><td>${r.interval ? na(r.interval.gainMinor) : '–'}${r.interval?.unavailable ? `<br><span class="muted">${escape(GAP_LABELS[r.interval.unavailable] ?? r.interval.unavailable)}</span>` : ''}</td><td>${na(r.cumulativeGainMinor)}</td><td>${na(r.cumulativeCostsMinor)}</td></tr>`,
    )
    .join('');
  return `<h3>${escape(opts.heading)}</h3><div class="iv-charts">${valueChart}${gainChart}</div>${notes.map((n) => `<p class="muted">${n}</p>`).join('')}<details class="iv-data"><summary>Data grafu v tabulce</summary><div class="table-wrap" tabindex="0" role="region" aria-label="${escape(opts.heading)} – data grafu"><table><caption class="sr-only">${escape(opts.heading)} – body grafu a intervalové přírůstky</caption><thead><tr>${header.map((h) => `<th scope="col">${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

export function cardsSection(opts: {
  values: ValueSummary[];
  groups: {
    currency: string;
    aggregate: Returns['portfolio']['byCurrency'][number] | undefined;
    flows: FlowsState;
    products: number;
  }[];
  /** Souhrn v primární měně domácnosti (RFIN-71), jen když se přepočítává: `groups` je pak jediná skupina. */
  primary?: { view: PrimaryView; summary: ValueSummary | undefined } | undefined;
  costs: CostSummary;
  names: ReadonlyMap<string, string>;
  single?: boolean;
}): string {
  const tile = (label: string, value: string, note = '', warn = false) =>
    `<div class="tile${warn ? ' tile-warn' : ''}"><div class="tile-label">${escape(label)}</div><div class="hero">${value}</div>${note ? `<div class="muted small">${note}</div>` : ''}</div>`;
  const blocks = opts.groups.map((g) => {
    const v = opts.values.find((x) => x.currency === g.currency);
    const a = g.aggregate;
    const known = g.flows.state === 'known' && a?.status === 'known';
    const unknown = escape(
      g.flows.state === 'known' && a && a.status !== 'known'
        ? `${UNKNOWN.incomplete} – ${reasonList(a.reasons)}`
        : flowsUnknownText(g.flows, g.products),
    );
    const valueNote = !v?.valuedProducts
      ? ''
      : v.oldestDate === v.newestDate
        ? `k ${escape(formatDate(v.newestDate))}`
        : `poslední známé hodnoty, nejstarší z ${escape(formatDate(v.oldestDate))}, nejnovější z ${escape(formatDate(v.newestDate))} – není to ocenění k jednomu dni`;
    const without = v?.withoutValuation.length
      ? `; ${productCount(v.withoutValuation.length)} bez ocenění v období (známý mezisoučet)`
      : '';
    const ended = v?.ended.length
      ? `; ukončené (nesčítají se): ${v.ended.map((x) => `${escape(opts.names.get(x.productId) ?? x.productId)} – ${escape(money(x.valueMinor, g.currency))} k ${escape(formatDate(x.date))}`).join(', ')}`
      : '';
    const f = a?.flows;
    const tiles = [
      opts.primary
        ? primaryValueTile(opts.primary.view, opts.primary.summary, opts.names, tile)
        : tile(
            `Hodnota (${unit(g.currency)})`,
            v?.valuedProducts
              ? escape(money(v.valueMinor, g.currency))
              : escape(
                  v?.ended.length ? 'Všechny produkty v období skončily' : UNKNOWN.noValuation,
                ),
            valueNote + without + ended,
            !!v?.withoutValuation.length,
          ),
      tile(
        'Vlastní vklady / výběry',
        known && f
          ? `${escape(money(f.ownContributionsMinor, g.currency))} / ${escape(money(f.withdrawalsMinor, g.currency))}`
          : `<span class="iv-unknown">${unknown}</span>`,
        known && f
          ? `za období ocenění${f.thirdPartyContributionsMinor ? `; příspěvky třetích stran ${escape(money(f.thirdPartyContributionsMinor, g.currency))}` : ''}${f.internalInMinor || f.internalOutMinor ? `; převody z/do produktů mimo výběr: dovnitř ${escape(money(f.internalInMinor, g.currency))}, ven ${escape(money(f.internalOutMinor, g.currency))}` : ''}; přesuny mezi vybranými produkty vynechány`
          : '',
        !known,
      ),
      tile(
        'Čistý přírůstek po nákladech',
        known && a?.afterFees.gainMinor !== null && a?.afterFees.gainMinor !== undefined
          ? escape(money(a.afterFees.gainMinor, g.currency))
          : `<span class="iv-unknown">${unknown}</span>`,
        known && a
          ? `XIRR ${escape(xirrLabel(a.afterFees.xirr))}; TWR ${escape(twrLabel(a.afterFees.twr))}${a.beforeFees.reconstruction === 'partial' ? '; před poplatky jen částečná rekonstrukce (dolní mez)' : ''}${opts.primary ? '; hodnoty i toky kurzem ČNB ke dni každého ocenění a toku' : ''}`
          : 'Změna hodnoty není výnos.',
        !known,
      ),
      tile(
        'Vyplacené výnosy',
        known && f
          ? escape(money(f.payoutsMinor, g.currency))
          : `<span class="iv-unknown">${unknown}</span>`,
        known ? 'dividendy, úroky a kupóny vyplacené mimo produkt' : '',
        !known,
      ),
    ];
    if (opts.primary)
      return `<h3 class="iv-currency">Celkem v ${escape(unit(g.currency))} (primární měna domácnosti, ${productCount(g.products)})</h3><div class="tiles iv-tiles">${tiles.join('')}</div>`;
    return `<h3 class="iv-currency">${g.products === 1 && opts.single ? `Produkt v ${escape(g.currency)}` : `Portfolio v ${escape(g.currency)} (${productCount(g.products)})`}</h3><div class="tiles iv-tiles">${tiles.join('')}</div>`;
  });
  const c = opts.costs;
  const cov = c.coverage;
  const costTiles = `<div class="tiles iv-tiles">${[
    tile(
      'Skutečné náklady (doložené)',
      c.actual.length
        ? c.actual.map((t) => escape(money(t.totalExTaxMinor, t.currency))).join('<br>')
        : `<span class="iv-unknown">${UNKNOWN.noCosts}</span>`,
      c.actual.length
        ? c.actual
            .map(
              (t) =>
                `bez daní${t.taxMinor ? `, daně ${escape(money(t.taxMinor, t.currency))}` : ''}; už v hodnotě ${escape(money(t.alreadyInValueMinor, t.currency))}, placeno mimo ${escape(money(t.paidOutsideMinor, t.currency))}${t.amountsComplete ? '' : ' (součet neúplný)'}`,
            )
            .join('<br>')
        : 'Neznámý náklad není nula.',
      !c.actual.length,
    ),
    tile(
      'Odhady nákladů (nezapočtené)',
      c.estimates.length
        ? c.estimates.map((t) => escape(money(t.totalExTaxMinor, t.currency))).join('<br>')
        : '<span class="muted">Bez platných odhadů</span>',
      'Odhad se do výnosu nepřimíchává; skutečný náklad ho nahrazuje.',
    ),
    tile(
      'Pokrytí nákladů daty',
      `${cov.full} / ${cov.full + cov.partial + cov.none + cov.conflict + cov.unavailable}`,
      [
        'produktů s plným pokrytím období',
        cov.partial ? `${cov.partial}× částečné` : '',
        cov.none ? `${cov.none}× žádný doložený náklad` : '',
        cov.conflict ? `${cov.conflict}× rozpor zdrojů` : '',
        cov.unavailable ? `${cov.unavailable}× bez období ocenění` : '',
        c.hasUnknown ? 'některé náklady jsou neznámé' : '',
        c.needsReview ? 'některé záznamy čekají na kontrolu' : '',
      ]
        .filter(Boolean)
        .join('; '),
      cov.full !== cov.full + cov.partial + cov.none + cov.conflict + cov.unavailable,
    ),
  ].join('')}</div>`;
  return `${blocks.join('')}<h3>Náklady</h3>${costTiles}`;
}

/** Hodnota portfolia v primární měně: každý snímek kurzem ČNB ke svému dni, bez kurzu známý mezisoučet. */
function primaryValueTile(
  view: PrimaryView,
  v: ValueSummary | undefined,
  names: ReadonlyMap<string, string>,
  tile: (label: string, value: string, note?: string, warn?: boolean) => string,
): string {
  const name = (id: string) => escape(names.get(id) ?? id);
  const incomplete = view.missing.length > 0 || !!v?.withoutValuation.length;
  const notes = [
    !v?.valuedProducts
      ? ''
      : v.oldestDate === v.newestDate
        ? `k ${escape(formatDate(v.newestDate))}`
        : `poslední známé hodnoty, nejstarší z ${escape(formatDate(v.oldestDate))}, nejnovější z ${escape(formatDate(v.newestDate))}`,
    'každý snímek kurzem ČNB ke dni snímku',
    view.missing.length
      ? `<strong>neúplné – známý mezisoučet</strong>, bez kurzu: ${view.missing.map((m) => `${name(m.productId)} (${escape(m.currency)} k ${escape(formatDate(m.date))})`).join(', ')}`
      : '',
    v?.withoutValuation.length
      ? `${productCount(v.withoutValuation.length)} bez ocenění v období (známý mezisoučet)`
      : '',
    v?.ended.length
      ? `ukončené (nesčítají se): ${v.ended.map((x) => name(x.productId)).join(', ')}`
      : '',
  ].filter(Boolean);
  return tile(
    `Hodnota (${unit(view.currency)})`,
    v?.valuedProducts
      ? escape(money(v.valueMinor, view.currency))
      : `<span class="iv-unknown">Neznámá – ${view.missing.length ? 'chybí kurz' : UNKNOWN.noValuation.toLowerCase()}</span>`,
    notes.join('; '),
    incomplete,
  );
}

export function comparisonTable(
  products: ProductResult[],
  flowCounts: ReadonlyMap<string, number>,
  link: (productId: string) => string,
  primary?: PrimaryView,
  total?: { value: ValueSummary | undefined; incomplete: boolean },
): string {
  const inPrimary = (p: ProductResult) => {
    if (!primary || p.currency === primary.currency) return null;
    const date = latestValue(p)?.date;
    const last = primary.products
      .find((x) => x.productId === p.productId)
      ?.series?.points.find((pt) => pt.date === date);
    return last && !last.gap ? last.valueMinor : undefined;
  };
  const valueCell = (p: ProductResult) => {
    const last = p.series?.points.filter((pt) => !pt.gap).at(-1);
    if (!last) return `<span class="muted">${UNKNOWN.noValuation}</span>`;
    const native = escape(money(last.valueMinor!, p.currency));
    const date = `<span class="muted">k ${escape(formatDate(last.date))}</span>`;
    const converted = inPrimary(p);
    if (converted === null) return `${native}<br>${date}`;
    if (converted === undefined)
      return `<span class="iv-unknown">v ${escape(unit(primary!.currency))} neznámé (chybí kurz)</span><br><span class="muted">${native}</span> ${date}`;
    return `${escape(money(converted, primary!.currency))}<br><span class="muted">${native}</span> ${date}`;
  };
  if (!products.length) return '';
  const rows = products.map((p) => {
    const hasFlows = !!flowCounts.get(p.productId);
    const known = hasFlows && p.status === 'known';
    const unknown = !hasFlows
      ? UNKNOWN.noFlows
      : `${UNKNOWN.incomplete} – ${reasonList(p.reasons)}`;
    const cov = p.series?.costs.coverage;
    const actual = p.series?.costs.actual ?? [];
    return `<tr><th scope="row"><a href="${escape(link(p.productId))}">${escape(p.name)}</a><br><span class="muted">${escape(p.currency)}</span></th><td>${valueCell(p)}</td><td>${known ? `${escape(money(p.flows.ownContributionsMinor, p.currency))}<br>${escape(money(p.flows.withdrawalsMinor, p.currency))}${p.flows.internalInMinor || p.flows.internalOutMinor ? `<br><span class="muted">přesuny ${escape(money(p.flows.internalInMinor, p.currency))} / ${escape(money(p.flows.internalOutMinor, p.currency))}</span>` : ''}` : `<span class="iv-unknown">${escape(unknown)}</span>`}</td><td>${known ? `<strong>${escape(money(p.afterFees.gainMinor!, p.currency))}</strong>` : '<span class="muted">neznámé</span>'}</td><td>${known ? escape(xirrLabel(p.afterFees.xirr)) : '<span class="muted">nedostupné</span>'}</td><td>${known ? escape(twrLabel(p.afterFees.twr)) : '<span class="muted">nedostupné</span>'}</td><td>${actual.length ? actual.map((t) => escape(money(t.totalExTaxMinor, t.currency))).join('<br>') : `<span class="muted">${UNKNOWN.noCosts}</span>`}<br><span class="muted">${escape(cov ? (COVERAGE[cov.state] ?? cov.state) : 'Bez období ocenění')}${p.beforeFees.reconstruction === 'partial' ? '; před poplatky částečná rekonstrukce' : ''}</span></td></tr>`;
  });
  return `<div class="table-wrap" tabindex="0" role="region" aria-label="Porovnání produktů – vodorovně posuvná tabulka"><table class="iv-compare"><thead><tr>${['Produkt', primary ? `Hodnota v ${unit(primary.currency)} (v měně produktu) a datum` : 'Hodnota a její datum', 'Vklady / výběry', 'Přírůstek (měna produktu)', 'XIRR', 'TWR', 'Skutečné náklady a stav'].map((h) => `<th scope="col">${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody>${
    total?.value?.valuedProducts
      ? `<tfoot><tr><th scope="row">Celkem${total.incomplete ? ' (známý mezisoučet)' : ''}</th><td><strong>${escape(money(total.value.valueMinor, total.value.currency))}</strong></td><td colspan="5" class="muted">${primary ? `přepočteno kurzem ČNB ke dni každého snímku; ` : ''}součet a výnos portfolia jsou v kartách nahoře</td></tr></tfoot>`
      : ''
  }</table></div><p class="muted">Výnosy produktů se nesčítají ani neprůměrují; portfolio má vlastní výpočet ze sečtených hodnot a toků.</p>`;
}

const COMPOSITION_LABELS = {
  product: 'Produkt',
  platform: 'Platforma',
  person: 'Osoba',
  assetType: 'Typ aktiva',
  currency: 'Měna',
} as const;
export function compositionSection(
  byDimension: [keyof typeof COMPOSITION_LABELS, CompositionGroup[]][],
  primary?: PrimaryView,
  names: ReadonlyMap<string, string> = new Map(),
): string {
  const parts = byDimension
    .filter(([, groups]) => groups.length > 0)
    .map(([dimension, groups], index) => {
      const labelOf = (g: CompositionGroup) =>
        dimension === 'assetType' ? (STATES[g.label] ?? g.label) : g.label;
      // První pohled jako pruhy (návrh RFIN-93), ostatní sbalené tabulky.
      if (index === 0)
        return `<ul class="ov-bars iv-bars" aria-label="Podle: ${escape(COMPOSITION_LABELS[dimension].toLowerCase())}">${groups
          .map(
            (g) =>
              `<li><div class="iv-bar-row"><span class="ov-bar-name">${escape(labelOf(g))}</span><span class="ov-bar-value">${escape(money(g.valueMinor, g.currency))}${g.share === null ? '' : ` <span class="muted">· ${escape(pct(g.share))}</span>`}</span></div><span class="ov-bar" aria-hidden="true"><i class="w${Math.round((g.share ?? 0) * 20) * 5}"></i></span></li>`,
          )
          .join('')}</ul>`;
      const rows = groups
        .map(
          (g) =>
            `<tr><th scope="row">${escape(dimension === 'assetType' ? (STATES[g.label] ?? g.label) : g.label)}</th><td>${escape(money(g.valueMinor, g.currency))}</td><td>${g.share === null ? '–' : `${escape(pct(g.share))} z ${escape(g.currency)}`}<span class="iv-share" aria-hidden="true"><span class="iv-share-bar iv-w${Math.round((g.share ?? 0) * 20) * 5}"></span></span></td></tr>`,
        )
        .join('');
      return `<details class="iv-comp"><summary>Podle: ${escape(COMPOSITION_LABELS[dimension].toLowerCase())}</summary><table><thead><tr><th scope="col">${escape(COMPOSITION_LABELS[dimension])}</th><th scope="col">Poslední známá hodnota</th><th scope="col">${primary ? `Podíl (v ${escape(unit(primary.currency))})` : 'Podíl v měně'}</th></tr></thead><tbody>${rows}</tbody></table></details>`;
    });
  return parts.length
    ? `${parts[0]}<div class="iv-comps">${parts.slice(1).join('')}</div><p class="muted iv-note">Složení z posledních produktových snímků v období (mohou být z různých dnů). Účetní snímek celého účtu ani jeho pozice se nepřičítají, ${primary ? `hodnoty jsou přepočtené na ${escape(unit(primary.currency))} kurzem ČNB ke dni každého snímku.${primary.missing.length ? ` <strong>Neúplné – známý mezisoučet</strong>, bez kurzu: ${escape(primary.missing.map((m) => `${names.get(m.productId) ?? m.productId} (${m.currency} k ${formatDate(m.date)})`).join(', '))}.` : ''}` : 'měny se nesčítají.'}</p>`
    : '<p class="muted">Žádný produkt nemá v období ocenění, složení nelze ukázat.</p>';
}

export function annuitySection(
  annuity: Returns['annuityScenario'],
  form: string,
  helpId: string,
): string {
  const rows = (annuity ?? [])
    .map(
      (a) =>
        `<li>Z hodnoty ${escape(money(a.valueMinor, a.currency))} (ocenění ${escape(a.valuationDates.map(formatDate).join(', ') || '–')}) při ${escape(a.annualPercent)} % ročně a srážce ${escape(a.withholdingPercent)} %: ${a.yearlyMinor === null ? 'nelze spočítat' : `<strong>ročně ${escape(money(a.yearlyMinor, a.currency))}</strong>, měsíčně ${escape(money(a.monthlyMinor!, a.currency))}`}${a.productsWithoutValuation.length ? ` (bez ocenění, nezahrnuto: ${productCount(a.productsWithoutValuation.length)})` : ''}.</li>`,
    )
    .join('');
  return `<h2>Scénář renty ${infoTip(helpId, 'Parametrický scénář z koncových hodnot a zadaného procenta, zaokrouhleno dolů. Není to výnos, předpověď ani doporučení.', 'Co je scénář renty')}</h2>${callout('info', '<strong>Scénář, ne výnos.</strong> Ukazuje jen, kolik by dalo zadané procento z dnešní hodnoty.')}${form}${rows ? `<ul>${rows}</ul>` : '<p class="muted">Zadejte procento renty (např. 4) a případně srážku daně.</p>'}`;
}
