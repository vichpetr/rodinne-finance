import { Hono } from 'hono';
import { cashCzkSql, LINKED_CASH_JOIN } from './cash/ledger';
import { CATEGORY_CLOSURE_CTE } from './category-tree';
import { partCzkSql, splitJoinSql } from './splits/sql';
import { callout, linkButton, pageHeader } from './ui';
import { escape, formatMonth, page, tenantPage } from './layout';
import { filterBar, periodField } from './filter-panel';
import { selectField, Where } from './listing';
import { periodPresets } from './period';
import { pragueDate } from './recurrence/run';
import { PERSON_SQL } from './transactions';
import { aggregateColumns, KINDS } from './financial-summary';
import { RECONCILIATION_SQL } from './statements/reconciliation';
import type { TenantScope } from './tenancy';
import type { AppEnv } from './types';

const MONTH_NAMES = [
  'led',
  'úno',
  'bře',
  'dub',
  'kvě',
  'čvn',
  'čvc',
  'srp',
  'zář',
  'říj',
  'lis',
  'pro',
];

export function addMonths(month: string, n: number): string {
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Number.isInteger(n))
    throw new RangeError('Neplatný měsíc.');
  const index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + n;
  const year = Math.floor(index / 12);
  if (year < 1 || year > 9999) throw new RangeError('Rok musí být mezi 0001 a 9999.');
  return `${String(year).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

export function monthsBetween(from: string, to: string): string[] {
  addMonths(from, 0);
  addMonths(to, 0);
  const index = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5));
  const count = index(to) - index(from) + 1;
  if (count < 1 || count > 240)
    throw new RangeError('Vyberte 1 až 240 měsíců ve vzestupném pořadí.');
  return Array.from({ length: count }, (_, i) => addMonths(from, i));
}

export function pragueMonth(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Europe/Prague',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  return `${parts.find((p) => p.type === 'year')!.value.padStart(4, '0')}-${parts.find((p) => p.type === 'month')!.value}`;
}

export function lastDay(month: string): string {
  addMonths(month, 0);
  const year = Number(month.slice(0, 4)),
    m = Number(month.slice(5));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return `${month}-${days}`;
}

export function safeMinor(value: number): number {
  if (!Number.isSafeInteger(value))
    throw new RangeError('Částka překračuje bezpečný rozsah celých haléřů.');
  return value;
}
export function sumMinor(values: number[]): number {
  return safeMinor(Number(values.reduce((sum, value) => sum + BigInt(safeMinor(value)), 0n)));
}
export function averageMinor(value: number, months: number): number {
  const v = BigInt(safeMinor(value)),
    d = BigInt(months);
  return Number((v + (v < 0n ? -(d / 2n) : d / 2n)) / d);
}

const monthLabel = (month: string) => {
  const [y, m] = month.split('-');
  return `${MONTH_NAMES[Number(m) - 1]} ${y!.slice(2)}`;
};

export const czk = (cents: number) => {
  const value = BigInt(safeMinor(cents));
  const abs = value < 0n ? -value : value;
  const fraction = abs % 100n;
  return `${value < 0n ? '-' : ''}${(abs / 100n).toLocaleString('cs-CZ')}${fraction ? ',' + String(fraction).padStart(2, '0') : ''} Kč`;
};

const percent = (part: number, whole: number) =>
  whole ? `${((part / whole) * 100).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} %` : '–';

export function axisLabel(cents: number): string {
  if (cents === 0) return '0';
  const crowns = cents / 100;
  const format = (value: number, digits: number) =>
    value.toLocaleString('cs-CZ', { maximumFractionDigits: digits });
  if (Math.abs(crowns) >= 1_000_000) return `${format(crowns / 1_000_000, 1)} mil.`;
  if (Math.abs(crowns) >= 1000) return `${format(crowns / 1000, 1)} tis.`;
  if (Math.abs(crowns) >= 1) return `${format(crowns, 2)} Kč`;
  return `${cents.toLocaleString('cs-CZ', { maximumSignificantDigits: 3 })} hal.`;
}

/** Zaokrouhlí nahoru na „hezké“ číslo pro osu. */
function niceMax(value: number): number {
  if (value <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(value));
  const f = value / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * exp;
}

/** Sloupec se zaobleným koncem dál od osy (4 px) a rovným u osy. */
const r1 = (n: number) => Math.round(n * 10) / 10;

function bar(x: number, y0: number, w: number, h: number, up: boolean, round = true): string {
  if (h < 0.5) return '';
  [x, y0, w, h] = [r1(x), r1(y0), r1(w), r1(h)];
  const r = round ? Math.min(4, w / 2, h) : 0;
  if (up) {
    const top = y0 - h;
    return `M${x},${y0}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${y0}Z`;
  }
  const bottom = y0 + h;
  return `M${x},${y0}V${bottom - r}Q${x},${bottom} ${x + r},${bottom}H${x + w - r}Q${x + w},${bottom} ${x + w},${bottom - r}V${y0}Z`;
}

interface Series {
  name: string;
  cls: string;
  /** Třída pro záporné hodnoty, pokud se mají odlišit. */
  negCls?: string;
  /** Popisek záporné hodnoty v tooltipu; hodnota se pak ukáže bez znaménka. */
  negName?: string;
  /** Kreslí se do stejného sloupce jako předchozí řada: nad ni, záporné hodnoty pod osu. */
  stacked?: boolean;
  values: number[];
}

/**
 * Sloupcový graf po měsících (jedna osa, kladné nahoru, záporné dolů).
 * Hodnoty v haléřích; každý sloupec má nativní tooltip.
 */
export function monthChart(months: string[], series: Series[], title: string): string {
  const W = 960;
  const H = 260;
  const left = 64;
  const right = 8;
  const top = 12;
  const bottom = 28;
  const columns: Series[][] = [];
  for (const s of series) {
    if (s.stacked && columns.length) columns.at(-1)!.push(s);
    else columns.push([s]);
  }
  const all = columns.flatMap((column) =>
    months.flatMap((_, i) => {
      const values = column.map((s) => s.values[i] ?? 0);
      return [sumMinor(values.filter((v) => v > 0)), sumMinor(values.filter((v) => v < 0))];
    }),
  );
  const maxUp = niceMax(Math.max(0, ...all));
  const maxDown = Math.min(0, ...all) < 0 ? niceMax(-Math.min(...all)) : 0;
  const plotH = H - top - bottom;
  const scale = plotH / (maxUp + maxDown);
  const y0 = top + maxUp * scale;
  const slot = (W - left - right) / Math.max(1, months.length);
  const gap = 2;
  const groupW = Math.max(2, slot * 0.7);
  const barW = Math.max(1, (groupW - gap * (columns.length - 1)) / columns.length);

  const ticks: number[] = [];
  const step = niceMax((maxUp + maxDown) / 4);
  for (let v = 0; v <= maxUp + 1e-9; v += step) ticks.push(v);
  for (let v = -step; v >= -maxDown - 1e-9; v -= step) ticks.push(v);
  const grid = ticks
    .map((v) => {
      const y = r1(y0 - v * scale);
      return `<line x1="${left}" x2="${W - right}" y1="${y}" y2="${y}" class="grid${v === 0 ? ' zero' : ''}"/><text x="${left - 6}" y="${y + 4}" text-anchor="end" class="tick">${escape(axisLabel(v))}</text>`;
    })
    .join('');
  const every = Math.ceil(months.length / 12);
  const labels = months
    .map((m, i) =>
      i % every === 0
        ? `<text x="${left + slot * i + slot / 2}" y="${H - 8}" text-anchor="middle" class="tick">${escape(monthLabel(m))}</text>`
        : '',
    )
    .join('');
  const bars = months
    .map((m, i) => {
      const x0 = left + slot * i + (slot - groupW) / 2;
      return columns
        .map((column, j) => {
          const visible = column
            .map((s) => ({ s, v: s.values[i] ?? 0 }))
            .filter(({ v }) => Math.abs(v) * scale >= 0.5);
          return visible
            .map(({ s, v }, k) => {
              const up = v >= 0;
              const sameSide = (part: { v: number }) => part.v >= 0 === up;
              const below = visible.slice(0, k).filter(sameSide);
              const offset = below.reduce((sum, part) => sum + Math.abs(part.v) * scale, 0);
              const height = Math.abs(v) * scale;
              const space = below.length ? Math.min(gap, height / 2) : 0;
              const start = offset + space;
              const d = bar(
                x0 + j * (barW + gap),
                up ? y0 - start : y0 + start,
                barW,
                height - space,
                up,
                !visible.slice(k + 1).some(sameSide),
              );
              const text = !up && s.negName ? `${s.negName}: ${czk(-v)}` : `${s.name}: ${czk(v)}`;
              return d
                ? `<path d="${d}" class="${!up && s.negCls ? s.negCls : s.cls}"><title>${escape(`${monthLabel(m)} · ${text}`)}</title></path>`
                : '';
            })
            .join('');
        })
        .join('');
    })
    .join('');
  const legend =
    series.length > 1
      ? `<div class="legend">${series.map((s) => `<span><i class="${s.cls}"></i>${escape(s.name)}</span>`).join('')}</div>`
      : '';
  return `<figure class="chart"><figcaption>${escape(title)}</figcaption>${legend}<p class="muted report-chart-hint">Na úzké obrazovce posuňte graf vodorovně.</p><div class="report-chart-scroll" tabindex="0" role="region" aria-label="${escape(title)} – vodorovně posuvný graf"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escape(title)}">${grid}${bars}${labels}</svg></div></figure>`;
}

type Summary = Record<string, number | string | null> & {
  count: number;
  untyped: number;
  uncategorized: number;
  unsafe: number;
  group_id: string | null;
  name: string | null;
};
const n = (r: Summary, key: string): number => safeMinor(Number(r[key] ?? 0));
const known = (r: Summary, kind: string): number => n(r, `${kind}_known`);
const missing = (r: Summary, kinds: readonly string[] = KINDS): number =>
  sumMinor(kinds.map((kind) => n(r, `${kind}_missing`)));
const balanceOf = (r: Summary): number => sumMinor([known(r, 'income'), known(r, 'expense')]);
const savingRate = (r: Summary): string =>
  !missing(r, ['income', 'expense']) && !r.untyped && known(r, 'income') > 0
    ? percent(balanceOf(r), known(r, 'income'))
    : '– (neúplné vstupy nebo nekladné příjmy)';
const valueText = (r: Summary, kind: string, sign = 1): string =>
  `${czk(known(r, kind) * sign)}${n(r, `${kind}_missing`) ? ' (známý mezisoučet)' : ''}`;
const balanceText = (r: Summary): string =>
  `${czk(balanceOf(r))}${missing(r, ['income', 'expense']) || r.untyped ? ' (známý mezisoučet)' : ''}`;

function quality(r: Summary): string {
  const waiting = n(r, 'source_waiting'),
    absent = n(r, 'source_missing');
  return `Pohyby: ${n(r, 'count')}. Navázané na výpis: ${n(r, 'source_confirmed')}; čekající alerty: ${waiting}; nespárované alerty po výpisu: ${absent}; starší bez prokázaného zdroje: ${n(r, 'source_legacy_unlinked')}. ${waiting + absent ? 'Zahrnuje předběžné alerty. ' : ''}Chybějící přepočty zahrnutých typů do Kč: ${missing(r)}. Bez typu: ${n(r, 'untyped')}. Hotovostní záznamy: ${n(r, 'cash_count')}. Počty zdrojů zahrnují všechny filtrované pohyby včetně převodů a pohybů bez typu.`;
}

function rowQuality(r: Summary): string {
  return `<span class="report-status"><span>Pohyby: ${n(r, 'count')} · bez typu: ${n(r, 'untyped')} · chybí přepočet: ${missing(r)}</span><span>Výpis: ${n(r, 'source_confirmed')} · čeká: ${n(r, 'source_waiting')} · nespárováno: ${n(r, 'source_missing')}</span><span>Zdroj neprokázán: ${n(r, 'source_legacy_unlinked')}</span></span>`;
}

function moneyTable(
  rows: Summary[],
  label: string,
  link: (r: Summary) => string,
  name: (r: Summary) => string,
): string {
  if (!rows.length) return '<p class="muted">Žádné dostupné pohyby pro tento výběr.</p>';
  const identityClass = `report-label${label === 'Rok' || label === 'Měsíc' ? ' report-period' : ''}`;
  return `<div class="table-wrap"><table><thead><tr><th class="${identityClass}">${escape(label)}</th><th class="num">Příjmy</th><th class="num">Výdaje</th><th class="num">Bilance</th><th class="num">Míra úspor</th><th class="num">Vloženo do investic</th><th class="num">Mimořádné pohyby</th><th>Úplnost dostupných dat</th></tr></thead><tbody>${rows.map((r) => `<tr><td class="${identityClass}">${link(r) ? `<a class="report-name" href="${escape(link(r))}">${escape(name(r))}</a>` : escape(name(r))}</td><td class="num">${escape(valueText(r, 'income'))}</td><td class="num">${escape(valueText(r, 'expense', -1))}</td><td class="num">${escape(balanceText(r))}</td><td class="num">${escape(savingRate(r))}</td><td class="num">${escape(valueText(r, 'investment', -1))}</td><td class="num">${escape(valueText(r, 'extraordinary'))}</td><td>${rowQuality(r)}</td></tr>`).join('')}</tbody></table></div>`;
}

type CategoryInfo = {
  id: string;
  parent_id: string | null;
  name: string;
  archived: number;
};
type TreeRow = Summary & { level: 'direct' | 'tree'; period: 'current' | 'previous' };
const EMPTY = { count: 0, untyped: 0, uncategorized: 0, unsafe: 0 } as Summary;

/**
 * Kategorie jako strom (RFIN-61): řádek kategorie nese součet celé větve (přímo v ní i ve všech podkategoriích),
 * takže se pohyb na každé úrovni počítá právě jednou. Rozbalení přes <details> funguje bez JavaScriptu.
 */
function categoryTree(
  rows: TreeRow[],
  categories: CategoryInfo[],
  kind: string,
  months: number,
  total: Summary,
  link: (id: string | null, subtree: boolean) => string,
): string {
  if (!rows.length) return '<p class="muted">Nic za zvolené období.</p>';
  const pick = (level: TreeRow['level'], period: TreeRow['period']) =>
    new Map(
      rows
        .filter((r) => r.level === level && r.period === period)
        .map((r) => [r.group_id, r as Summary]),
    );
  const direct = pick('direct', 'current'),
    directPrevious = pick('direct', 'previous'),
    tree = pick('tree', 'current'),
    treePrevious = pick('tree', 'previous');
  const byId = new Map(categories.map((c) => [c.id, c]));
  const shown = new Set(
    [...tree.keys(), ...treePrevious.keys()].filter((id): id is string => !!id && byId.has(id)),
  );
  const isRoot = (id: string) => {
    const parent = byId.get(id)!.parent_id;
    return !parent || !byId.has(parent);
  };
  const children = new Map<string, string[]>();
  for (const id of shown)
    if (!isRoot(id)) {
      const parent = byId.get(id)!.parent_id!;
      children.set(parent, [...(children.get(parent) ?? []), id]);
    }
  const reached = new Set<string>();
  const visit = (id: string) => {
    if (reached.has(id)) return;
    reached.add(id);
    for (const child of children.get(id) ?? []) visit(child);
  };
  for (const id of shown) if (isRoot(id)) visit(id);
  const sign = kind === 'expense' ? -1 : 1;
  const abs = (r: Summary | undefined) => Math.abs(r ? known(r, kind) : 0);
  const max = Math.max(1, ...[...tree.values(), ...direct.values()].map(abs));
  const order = (
    a: string | null,
    b: string | null,
    current: Map<string | null, Summary>,
    previous: Map<string | null, Summary>,
  ) =>
    abs(current.get(b)) - abs(current.get(a)) ||
    abs(previous.get(b)) - abs(previous.get(a)) ||
    (a ? (byId.get(a)?.name ?? a) : '').localeCompare(b ? (byId.get(b)?.name ?? b) : '', 'cs');

  const row = (
    depth: number,
    label: string,
    current: Summary,
    previous: Summary,
    expandable: boolean,
  ) =>
    `<div class="rt-row d${Math.min(depth, 5)}"><span class="rt-label">${expandable ? '<span class="cat-chevron" aria-hidden="true"></span>' : '<span class="cat-spacer"></span>'}${label}</span><span class="num">${escape(valueText(current, kind, sign))}</span><span class="num">${escape(czk(averageMinor(known(current, kind) * sign, months)))}${missing(current) ? ' (známý mezisoučet)' : ''}</span><span class="num">${escape(!missing(total) && known(total, kind) !== 0 ? percent(known(current, kind), known(total, kind)) : '–')}</span><span class="num">${escape(valueText(previous, kind, sign))}</span><span class="num">${n(current, 'count')}</span><span>${rowQuality(current)}</span><span class="bar-col"><span class="hbar ${kind === 'expense' ? 's-expense' : 's-income'}" style="width:${((abs(current) / max) * 100).toFixed(1)}%"></span></span></div>`;
  const nameLink = (id: string | null, text: string, subtree: boolean, archived = false) =>
    `<a class="report-name" href="${escape(link(id, subtree))}">${escape(text)}</a>${archived ? '<span class="muted"> (archivovaná)</span>' : ''}`;

  const node = (id: string, depth: number): string => {
    const info = byId.get(id)!;
    const kids = (children.get(id) ?? []).sort((a, b) => order(a, b, tree, treePrevious));
    const current = tree.get(id) ?? EMPTY,
      previous = treePrevious.get(id) ?? EMPTY;
    if (!kids.length)
      return row(depth, nameLink(id, info.name, false, !!info.archived), current, previous, false);
    const own = direct.get(id),
      ownPrevious = directPrevious.get(id);
    const ownRow =
      own || ownPrevious
        ? row(
            depth + 1,
            nameLink(id, `Přímo v kategorii ${info.name}`, false),
            own ?? EMPTY,
            ownPrevious ?? EMPTY,
            false,
          )
        : '';
    return `<details class="rt-node"><summary>${row(depth, nameLink(id, info.name, true, !!info.archived), current, previous, true)}</summary>${ownRow}${kids.map((k) => node(k, depth + 1)).join('')}</details>`;
  };

  const roots: string[] = [];
  const flat: (string | null)[] = [];
  for (const id of shown) {
    if (isRoot(id)) roots.push(id);
    else if (!reached.has(id)) flat.push(id);
  }
  for (const id of new Set([...direct.keys(), ...directPrevious.keys()]))
    if (id === null || !byId.has(id)) flat.push(id);
  roots.sort((a, b) => order(a, b, tree, treePrevious));
  flat.sort((a, b) => order(a, b, direct, directPrevious));
  const flatRow = (id: string | null) => {
    const info = id ? byId.get(id) : undefined;
    return row(
      0,
      nameLink(
        id,
        id === null ? 'Bez kategorie' : (info?.name ?? 'Neznámá kategorie'),
        false,
        !!info?.archived,
      ),
      direct.get(id) ?? EMPTY,
      directPrevious.get(id) ?? EMPTY,
      false,
    );
  };
  return `<div class="table-wrap"><div class="rtree"><div class="rt-row rt-head"><span>Kategorie</span><span class="num">Celkem</span><span class="num">Měsíčně</span><span class="num">Podíl</span><span class="num">Stejné měsíce loni</span><span class="num">Pohyby</span><span>Úplnost</span><span class="bar-col"><span class="sr-only">Graf</span></span></div>${roots.map((id) => node(id, 0)).join('')}${flat.map(flatRow).join('')}</div></div>`;
}

const CASH_CZK = cashCzkSql('c', 'w');

/**
 * Bankovní pohyby a hotovost v jednom tvaru (RFIN-22, docs/cash.md). Útraty propojené s výběrem z bankomatu
 * se od výběru odečtou (jen u typů, které se sčítají), takže výběr a útrata nejsou dva výdaje; nevyúčtovaný
 * zbytek zůstává u výběru. Předání hotovosti mezi členy je vlastní převod, ne příjem ani výdaj.
 * Pohyb s platným rozdělením (RFIN-62) dá jeden řádek na část (stejné `id`, typ pohybu, kategorie a částka
 * části); počty proto počítají odlišná `id`.
 */
export const LEDGER_SQL = `SELECT t.id, t.account_id, t.booked_at, t.currency,
    CASE WHEN s.id IS NULL THEN t.category_id ELSE s.category_id END AS category_id, t.type,
    CASE WHEN s.id IS NOT NULL THEN s.amount ELSE t.amount + coalesce(l.native, 0) END AS amount,
    CASE WHEN s.id IS NOT NULL THEN ${partCzkSql('t')} WHEN l.native IS NULL THEN t.amount_czk
      WHEN t.amount_czk IS NULL OR l.czk IS NULL THEN NULL
      ELSE t.amount_czk + l.czk END AS amount_czk,
    ${PERSON_SQL} AS effective_person_id, (${RECONCILIATION_SQL}) AS reconciliation_state
  FROM transactions t ${LINKED_CASH_JOIN} ${splitJoinSql('t')}
  WHERE t.tenant_id = ?1
  UNION ALL
  SELECT c.id, w.account_id, c.occurred_at, c.currency, c.category_id,
    CASE WHEN c.recipient_person_id IS NOT NULL THEN 'internal_transfer' WHEN c.amount < 0 THEN 'expense' ELSE 'income' END,
    c.amount, ${CASH_CZK}, c.person_id, 'cash'
  FROM cash_entries c LEFT JOIN transactions w ON w.tenant_id = ?1 AND w.id = c.withdrawal_transaction_id
  WHERE c.tenant_id = ?1`;

const COLUMNS = `${aggregateColumns()},
  coalesce(sum(CASE WHEN t.reconciliation_state = 'cash' THEN 1 ELSE 0 END), 0) AS cash_count,
  coalesce(sum(CASE WHEN t.category_id IS NULL THEN 1 ELSE 0 END), 0) AS uncategorized,
  coalesce(sum(CASE WHEN t.amount != cast(t.amount AS INTEGER) OR abs(t.amount) > 9007199254740991 OR
    (t.amount_czk IS NOT NULL AND (t.amount_czk != cast(t.amount_czk AS INTEGER) OR abs(t.amount_czk) > 9007199254740991)) THEN 1 ELSE 0 END), 0) AS unsafe`;

function withPeriod(w: Where, start?: string, end?: string): Where {
  if (start) w.add((p) => `t.booked_at >= ${p}`, `${start}-01`);
  if (end) w.add((p) => `substr(t.booked_at, 1, 10) <= ${p}`, lastDay(end));
  return w;
}

function summaryStatement(
  tenant: TenantScope,
  w: Where,
  group = '',
  join = '',
  extra = '',
  suffix = '',
): D1PreparedStatement {
  return tenant.prepare(
    `WITH ledger AS (${LEDGER_SQL}), filtered AS MATERIALIZED (
      SELECT * FROM ledger t WHERE 1 = 1${w.sql()}
    ) SELECT ${group ? `${group} AS group_id,` : ''} ${COLUMNS}${extra} FROM filtered t ${join}${group ? ` GROUP BY ${group}` : ''}${suffix}`,
    ...w.params,
  );
}

/**
 * Jedna typová tabulka kategorií pro vybrané období i stejné měsíce o rok dříve: `direct` podle kategorie
 * pohybu, `tree` podle každého předka (včetně kategorie samotné). Období se mohou překrývat, proto UNION ALL.
 */
function categoryTreeStatement(
  tenant: TenantScope,
  w: Where,
  kind: string,
  current: [string, string],
  previous: [string, string],
): D1PreparedStatement {
  w.raw(`t.type = '${kind}'`);
  const range = ([start, end]: [string, string]) =>
    `t.booked_at >= ${w.param(`${start}-01`)} AND substr(t.booked_at, 1, 10) <= ${w.param(lastDay(end))}`;
  const currentRange = range(current),
    previousRange = range(previous);
  return tenant.prepare(
    `WITH RECURSIVE ${CATEGORY_CLOSURE_CTE}, ledger AS (${LEDGER_SQL}), filtered AS MATERIALIZED (
      SELECT t.*, 'current' AS period FROM ledger t WHERE ${currentRange}${w.sql()}
      UNION ALL
      SELECT t.*, 'previous' AS period FROM ledger t WHERE ${previousRange}${w.sql()}
    )
    SELECT 'direct' AS level, t.period, t.category_id AS group_id, ${COLUMNS}
      FROM filtered t GROUP BY t.period, t.category_id
    UNION ALL
    SELECT 'tree' AS level, t.period, cc.ancestor_id AS group_id, ${COLUMNS}
      FROM filtered t JOIN category_closure cc ON cc.category_id = t.category_id
      GROUP BY t.period, cc.ancestor_id`,
    ...w.params,
  );
}

export interface MonthTotals {
  count: number;
  income: string;
  expense: string;
  balance: string;
}

/**
 * Příjmy, výdaje a bilance celé domácnosti za jeden měsíc stejným výpočtem jako Přehledy.
 * Null, když částky nejde bezpečně vyčíslit v celých haléřích.
 */
export async function monthTotals(tenant: TenantScope, month: string): Promise<MonthTotals | null> {
  try {
    const row = await summaryStatement(
      tenant,
      withPeriod(new Where(), month, month),
    ).first<Summary>();
    if (!row || row.unsafe) return null;
    return {
      count: n(row, 'count'),
      income: valueText(row, 'income'),
      expense: valueText(row, 'expense', -1),
      balance: balanceText(row),
    };
  } catch {
    return null;
  }
}

/** Rozdíly typových součtů dvou období; neúplné nebo prázdné období rozdíl nevyčísluje. */
function kindDifferences(total: Summary, previous: Summary): string[] {
  const labels = {
    income: 'Příjmy',
    expense: 'Výdaje',
    investment: 'Investice',
    extraordinary: 'Mimořádné pohyby',
  };
  return KINDS.map((kind) => {
    if (
      missing(total, [kind]) ||
      missing(previous, [kind]) ||
      total.untyped ||
      previous.untyped ||
      !total.count ||
      !previous.count
    )
      return `${labels[kind]}: rozdíl nelze úplně vyčíslit.`;
    const sign = kind === 'expense' || kind === 'investment' ? -1 : 1;
    try {
      return `${labels[kind]}: rozdíl známých dostupných částek ${czk(sumMinor([known(total, kind), -known(previous, kind)]) * sign)}.`;
    } catch {
      return `${labels[kind]}: rozdíl přesahuje bezpečný rozsah.`;
    }
  });
}

export type MonthFigures = {
  count: number;
  income: string;
  expense: string;
  balance: string;
  investment: string;
  extraordinary: string;
  savingRate: string;
  untyped: number;
  uncategorized: number;
  missingFx: number;
  sourceWaiting: number;
  sourceMissing: number;
  sourceConfirmed: number;
  cashCount: number;
};

function figures(r: Summary): MonthFigures {
  return {
    count: n(r, 'count'),
    income: valueText(r, 'income'),
    expense: valueText(r, 'expense', -1),
    balance: balanceText(r),
    investment: valueText(r, 'investment', -1),
    extraordinary: valueText(r, 'extraordinary'),
    savingRate: savingRate(r),
    untyped: n(r, 'untyped'),
    uncategorized: n(r, 'uncategorized'),
    missingFx: missing(r),
    sourceWaiting: n(r, 'source_waiting'),
    sourceMissing: n(r, 'source_missing'),
    sourceConfirmed: n(r, 'source_confirmed'),
    cashCount: n(r, 'cash_count'),
  };
}

/**
 * Měsíc celé domácnosti a stejný měsíc předchozího roku stejným výpočtem jako Přehledy (měsíční souhrn, RFIN-29).
 * Null, když částky nejde bezpečně vyčíslit v celých haléřích.
 */
export async function monthComparison(
  tenant: TenantScope,
  month: string,
): Promise<{ current: MonthFigures; previous: MonthFigures; differences: string[] } | null> {
  const previousMonth = addMonths(month, -12);
  try {
    const [current, previous] = await tenant.batch([
      summaryStatement(tenant, withPeriod(new Where(), month, month)),
      summaryStatement(tenant, withPeriod(new Where(), previousMonth, previousMonth)),
    ]);
    const a = current!.results[0] as Summary | undefined;
    const b = previous!.results[0] as Summary | undefined;
    if (!a || !b || a.unsafe || b.unsafe) return null;
    return { current: figures(a), previous: figures(b), differences: kindDifferences(a, b) };
  } catch {
    return null;
  }
}

export type OverviewMonth = {
  /** Haléře v Kč; `incomplete` = některé pohyby nemají kurz nebo typ, částka je známý mezisoučet. */
  income: number;
  expense: number;
  balance: number;
  count: number;
  incomplete: boolean;
};
export type OverviewCategory = {
  id: string;
  name: string;
  expense: number;
  previous: number;
  incomplete: boolean;
};

/**
 * Data přehledu domácnosti (RFIN-90): měsíc a předchozí měsíc stejným výpočtem jako Přehledy a výdaje měsíce
 * podle hlavních (kořenových) kategorií přes strom kategorií. Null, když částky nejde bezpečně vyčíslit.
 */
export async function overviewMonth(
  tenant: TenantScope,
  month: string,
): Promise<{
  current: OverviewMonth;
  previous: OverviewMonth;
  categories: OverviewCategory[];
} | null> {
  const prev = addMonths(month, -1);
  try {
    const [cur, before, tree, roots] = await tenant.batch([
      summaryStatement(tenant, withPeriod(new Where(), month, month)),
      summaryStatement(tenant, withPeriod(new Where(), prev, prev)),
      categoryTreeStatement(tenant, new Where(), 'expense', [month, month], [prev, prev]),
      tenant.prepare('SELECT id, name FROM categories WHERE tenant_id = ?1 AND parent_id IS NULL'),
    ]);
    const a = cur!.results[0] as Summary | undefined;
    const b = before!.results[0] as Summary | undefined;
    if (!a || !b || a.unsafe || b.unsafe) return null;
    const month_ = (r: Summary): OverviewMonth => ({
      income: known(r, 'income'),
      expense: -known(r, 'expense'),
      balance: balanceOf(r),
      count: n(r, 'count'),
      incomplete: missing(r, ['income', 'expense']) > 0 || Number(r.untyped ?? 0) > 0,
    });
    const rootNames = new Map(
      (roots!.results as { id: string; name: string }[]).map((r) => [r.id, r.name]),
    );
    const byRoot = new Map<string, OverviewCategory>();
    for (const row of tree!.results as (Summary & {
      level: string;
      period: string;
      group_id: string | null;
    })[]) {
      if (row.level !== 'tree' || !row.group_id || !rootNames.has(row.group_id) || row.unsafe)
        continue;
      const entry = byRoot.get(row.group_id) ?? {
        id: row.group_id,
        name: rootNames.get(row.group_id)!,
        expense: 0,
        previous: 0,
        incomplete: false,
      };
      if (row.period === 'current') {
        entry.expense = -known(row, 'expense');
        entry.incomplete = n(row, 'expense_missing') > 0;
      } else entry.previous = -known(row, 'expense');
      byRoot.set(row.group_id, entry);
    }
    const categories = [...byRoot.values()]
      .filter((c) => c.expense > 0)
      .sort((x, y) => y.expense - x.expense);
    return { current: month_(a), previous: month_(b), categories };
  } catch {
    return null;
  }
}

export function reportRoutes() {
  const app = new Hono<AppEnv>();
  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/prehledy`;
    const txBase = `/t/${encodeURIComponent(tenant.tenantId)}/pohyby`;
    const q = (name: string) => (c.req.query(name) ?? '').trim();
    let from: string, to: string, previousFrom: string, previousTo: string, months: string[];
    const yearOffset = Number(q('rokyOffset') || 0);
    try {
      to = q('do') || pragueMonth();
      from = q('od') || addMonths(to, -11);
      months = monthsBetween(from, to);
      if (Number(from.slice(0, 4)) < 2)
        throw new RangeError('Pro meziroční srovnání vyberte roky 0002 až 9999.');
      previousFrom = addMonths(from, -12);
      previousTo = addMonths(to, -12);
      if (!Number.isInteger(yearOffset) || yearOffset < 0 || yearOffset > 10000 || yearOffset % 20)
        throw new RangeError('Neplatná strana roků.');
    } catch (e) {
      return c.html(
        page(
          'Neplatné období',
          `<h1>Neplatné období</h1><p>${escape((e as Error).message)}</p><a href="${base}">Zvolit období znovu</a>`,
        ),
        400,
      );
    }
    const filter = { od: from, do: to, ucet: q('ucet'), osoba: q('osoba') };
    const scope = (start?: string, end?: string) => {
      const w = new Where();
      if (filter.ucet) w.add((p) => `t.account_id = ${p}`, filter.ucet);
      if (filter.osoba === 'bez') w.raw('t.effective_person_id IS NULL');
      else if (filter.osoba) w.add((p) => `t.effective_person_id = ${p}`, filter.osoba);
      return withPeriod(w, start, end);
    };
    const query = (w: Where, group = '', join = '', extra = '', suffix = '') =>
      summaryStatement(tenant, w, group, join, extra, suffix);
    const selected = scope(from, to);
    const categoryQuery = (kind: string) =>
      categoryTreeStatement(tenant, scope(), kind, [from, to], [previousFrom, previousTo]);
    let results: D1Result[];
    try {
      results = await tenant.batch([
        query(selected),
        query(selected, 'substr(t.booked_at, 1, 7)', '', '', ' ORDER BY group_id'),
        query(scope(previousFrom, previousTo)),
        categoryQuery('expense'),
        categoryQuery('income'),
        query(
          selected,
          't.effective_person_id',
          '',
          '',
          ' ORDER BY abs(expense_known) DESC, group_id',
        ),
        query(
          scope(),
          'substr(t.booked_at, 1, 4)',
          '',
          '',
          ` ORDER BY group_id DESC LIMIT 21 OFFSET ${yearOffset}`,
        ),
        tenant.prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1 ORDER BY name'),
        tenant.prepare('SELECT id, name, active FROM persons WHERE tenant_id = ?1 ORDER BY name'),
        tenant.prepare('SELECT id, parent_id, name, archived FROM categories WHERE tenant_id = ?1'),
      ]);
      for (const result of results.slice(0, 7))
        for (const raw of result.results) {
          const row = raw as Summary;
          if (row.unsafe) throw new RangeError('Unsafe monetary input');
          for (const kind of KINDS) known(row, kind);
          balanceOf(row);
        }
    } catch {
      return c.html(
        page(
          'Přehled nelze bezpečně vyčíslit',
          '<h1>Přehled nelze bezpečně vyčíslit</h1><p>Dostupné částky nebo jejich součty nelze bezpečně zobrazit v celých haléřích, případně nejsou dostupné podklady. Zužte období či účet a ověřte zdrojová data.</p>',
        ),
        422,
      );
    }
    const rows = (i: number) => results[i]!.results as Summary[];
    const total = rows(0)[0]!,
      previous = rows(2)[0]!;
    const byMonth = new Map(rows(1).map((r) => [r.group_id, r]));
    const empty = { count: 0, untyped: 0, uncategorized: 0 } as Summary;
    const monthly = months.map((m) => byMonth.get(m) ?? { ...empty, group_id: m });
    const income = monthly.map((r) => known(r, 'income'));
    const expense = monthly.map((r) => known(r, 'expense'));
    const investment = monthly.map((r) => known(r, 'investment'));
    const balance = monthly.map(balanceOf);
    const lists = {
      accounts: results[7]!.results as { id: string; name: string }[],
      persons: results[8]!.results as { id: string; name: string; active: number }[],
      categories: results[9]!.results as CategoryInfo[],
    };
    const drill = (extra: Record<string, string>) =>
      `${txBase}?${new URLSearchParams({
        od: `${from}-01`,
        do: lastDay(to),
        ...(filter.ucet ? { ucet: filter.ucet } : {}),
        ...(filter.osoba ? { osoba: filter.osoba } : {}),
        ...extra,
      })}`;
    const href = (extra: Record<string, string>) =>
      `${base}?${new URLSearchParams({ ...filter, ...extra })}`;
    const tile = (label: string, value: string, note = '') =>
      `<div class="tile"><div class="muted">${escape(label)}</div><div class="hero">${escape(value)}</div><div class="muted">${escape(note)}</div></div>`;
    const tiles =
      '<div class="tiles">' +
      tile(
        'Příjmy',
        valueText(total, 'income'),
        `průměr ${czk(averageMinor(known(total, 'income'), months.length))} měsíčně${missing(total, ['income']) ? ' ze známých částek' : ''}`,
      ) +
      tile(
        'Výdaje',
        valueText(total, 'expense', -1),
        `průměr ${czk(averageMinor(-known(total, 'expense'), months.length))} měsíčně${missing(total, ['expense']) ? ' ze známých částek' : ''}`,
      ) +
      tile('Bilance', balanceText(total), `míra úspor ${savingRate(total)}`) +
      tile('Vloženo do investic', valueText(total, 'investment', -1), 'odloženo, mimo výdaje') +
      tile('Mimořádné pohyby', valueText(total, 'extraordinary'), 'mimo příjmy a výdaje') +
      '</div>';
    const notices = `${total.count ? '' : callout('info', '<p>Žádné dostupné pohyby za zvolené období. Nulový součet není důkazem nulové aktivity rodiny.</p>')}
      ${missing(total) ? callout('warning', '<p>Chybí přepočet cizích měn. Zobrazené známé mezisoučty nejsou úplné částky.</p>') : ''}
      ${total.untyped ? callout('warning', `<p>Pohyby bez určeného typu za období: ${total.untyped}. V součtech podle typu chybí. <a href="${escape(drill({ typ: 'bez' }))}">Zobrazit pohyby bez typu</a></p>`) : ''}
      ${total.uncategorized ? callout('info', `<p>Pohyby bez kategorie: ${total.uncategorized}. Určený typ se do součtů počítá. <a href="${escape(drill({ kategorie: 'bez' }))}">Zobrazit pohyby bez kategorie</a></p>`) : ''}`;
    const personNames = new Map(lists.persons.map((p) => [p.id, p.name]));
    const presets = periodPresets(pragueDate(), 'month', { capAtCurrentMonth: true });
    const filters = filterBar({
      action: base,
      active: Boolean(q('od') || q('do') || filter.ucet || filter.osoba),
      fields: [
        periodField({
          mode: 'month',
          from,
          to,
          presets,
          inputAttrs: 'min="0002-01" max="9999-12"',
        }),
        selectField(
          'ucet',
          'Účet',
          lists.accounts.map((a) => [a.id, a.name]),
          filter.ucet,
        ),
        selectField(
          'osoba',
          'Osoba',
          [
            ['bez', 'Vlastník účtu neznámý'],
            ...lists.persons.map(
              (p) => [p.id, `${p.name}${p.active ? '' : ' (neaktivní)'}`] as [string, string],
            ),
          ],
          filter.osoba,
        ),
      ],
    });
    const comparison = moneyTable(
      [
        { ...total, name: `${formatMonth(from)} až ${formatMonth(to)} (vybrané měsíce)` },
        {
          ...previous,
          name: `${formatMonth(previousFrom)} až ${formatMonth(previousTo)} (stejné měsíce předchozího roku)`,
        },
      ],
      'Období',
      () => '',
      (r) => r.name!,
    );
    const differences = kindDifferences(total, previous).join(' ');
    const years = rows(6).slice(0, 20);
    const yearNav = `<nav class="pager">${yearOffset ? `<a href="${escape(href({ rokyOffset: String(yearOffset - 20) }))}#roky">Novější roky</a>` : ''}${rows(6).length > 20 ? `<a href="${escape(href({ rokyOffset: String(yearOffset + 20) }))}#roky">Starší roky</a>` : ''}</nav>`;
    return c.html(
      await tenantPage(
        c,
        'Přehledy',
        `<div class="reports">${pageHeader('Přehledy', 'Příjmy, výdaje a investice po měsících, kategoriích a osobách za zvolené období.', linkButton('Rozpočet', `/t/${encodeURIComponent(tenant.tenantId)}/rozpocet?${new URLSearchParams(filter)}`, { variant: 'secondary', icon: 'budget' }))}${filters}${notices}${tiles}
      <div class="report-charts">${monthChart(
        months,
        [
          { name: 'Příjmy', cls: 's-income', values: income },
          { name: 'Výdaje', cls: 's-expense', values: expense.map((v) => -v) },
          {
            name: 'Odloženo do investic (mimo výdaje)',
            cls: 's-investment',
            negName: 'Vybráno z investic (čistě)',
            stacked: true,
            values: investment.map((v) => -v),
          },
        ],
        'Příjmy, výdaje a investice po měsících',
      )}
      ${monthChart(months, [{ name: 'Bilance', cls: 's-income', negCls: 's-expense', values: balance }], 'Bilance po měsících (přebytek nahoru, schodek dolů)')}</div>
      <p class="muted">Zelená část sloupce jsou peníze odložené do investic, ne výdaj; do součtu výdajů ani bilance nevstupuje. Zelená pod osou znamená, že se v měsíci z investic víc vybralo, než vložilo. Grafy ukazují pouze známé částky. Měsíc bez dostupných pohybů není důkazem nulové aktivity; chybějící přepočty a zdroje uvádí tabulka.</p>
      <details class="card rp-quality"><summary>Úplnost podkladů</summary><p>${escape(quality(total))}</p>
      <p class="muted">Řádkové stavy: „výpis“ je navázání na výpis, „čeká“ je čekající alert, „nespárováno“ je alert po pokrytí výpisem. Oba druhy alertů jsou předběžné; „zdroj neprokázán“ označuje starší pohyby bez vazby. „Chybí přepočet“ počítá chybějící přepočty zahrnutých typů do Kč. Zdrojové počty zahrnují i převody a pohyby bez typu.</p>
      <p class="muted">Přehled dostupných dat, nikoli potvrzení úplné historie. Vazba na výpis nepotvrzuje kontrolu všech zůstatků ani přítomnost všech výpisů. U starších pohybů bez vazby není zdrojový stav prokázaný. Přepočty měn a stav zdrojů jsou oddělené informace.</p></details>
      <h2>Měsíce v číslech</h2>${moneyTable(
        monthly,
        'Měsíc',
        () => '',
        (r) => formatMonth(r.group_id!),
      )}
      <h2>Stejné měsíce předchozího roku</h2>${comparison}<p>${escape(differences)}</p><p class="muted">Obě období používají stejný účet a osobu. Rozdíly dostupných částek nejsou potvrzením úplné historie obou období.</p>
      <h2>Výdaje podle kategorií</h2>${categoryTree(rows(3) as TreeRow[], lists.categories, 'expense', months.length, total, (id, subtree) => drill({ kategorie: id ?? 'bez', typ: 'expense', ...(subtree ? { podkategorie: '1' } : {}) }))}
      <h2>Příjmy podle kategorií</h2>${categoryTree(rows(4) as TreeRow[], lists.categories, 'income', months.length, total, (id, subtree) => drill({ kategorie: id ?? 'bez', typ: 'income', ...(subtree ? { podkategorie: '1' } : {}) }))}
      <p class="muted">Nadřazená kategorie ukazuje součet celé větve: pohyby přímo v ní i ve všech podkategoriích (každý pohyb jednou); rozbalením uvidíte podkategorie a řádek „Přímo v kategorii“. Archivované kategorie zůstávají pod svou nadřazenou. Sloupec „Stejné měsíce loni“ používá stejný účet, osobu a typ.</p>
      <h2>Podle osob</h2>${moneyTable(
        rows(5),
        'Osoba',
        (r) => href({ osoba: r.group_id ?? 'bez' }),
        (r) =>
          r.group_id ? (personNames.get(r.group_id) ?? 'Neznámá osoba') : 'Vlastník účtu neznámý',
      )}
      <p class="muted">Osoba bankovního pohybu je vždy aktuální vlastník účtu; mění se jen v nastavení účtu. U hotovosti je to osoba záznamu; útrata propojená s výběrem se odečte od výběru a počítá se u osoby, která utrácela.</p>
      <h2 id="roky">Roky v číslech – celé dostupné roky</h2><p class="muted">Všechny dostupné kalendářní roky pro vybraný účet a osobu, po 20 řádcích. Tento rozsah se liší od vybraných měsíců nahoře; aktuální rok může být neúplný.</p>${moneyTable(
        years,
        'Rok',
        () => '',
        (r) => r.group_id!,
      )}${yearNav}
      <p class="muted">Příjmy, výdaje a investice podle typu pohybu. Mimořádné pohyby, vlastní převody a převody mezi rodinami jsou mimo běžné příjmy a výdaje. Hotovost je zahrnutá: útraty propojené s výběrem z bankomatu se od výběru odečtou (výdaj se nezapočte dvakrát), kapesné mezi členy je převod. Hotovostní pohyby zapisuje vlastník v Pohybech. Předběžné alerty zůstávají zahrnuté. Výdaje a investice jsou zobrazeny s obráceným znaménkem: čistá vratka je záporný výdaj. Částky v Kč, přesně na haléře; měsíční průměry zaokrouhlené na haléře. Podíly jsou orientační, při vratkách mohou být záporné nebo přes 100 %. Míra úspor vychází jen z dostupných určených typů a nekladné příjmy nemají sazbu.</p></div>`,
      ),
    );
  });
  return app;
}
