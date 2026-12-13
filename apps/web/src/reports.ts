import { Hono } from 'hono';
import { escape, page, userActions } from './layout';
import { filterForm, selectField, Where } from './listing';
import { PERSON_SQL } from './transactions';
import type { TenantScope } from './tenancy';
import type { AppEnv } from './types';

/** Částka v CZK; pohyby v cizí měně bez přepočtu se do součtů nepočítají. */
const CZK = "coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END)";
const INCOME = "t.type = 'income'";
const EXPENSE = "t.type = 'expense'";
/** Mimořádné pohyby (refinancování, půjčky, kauce) stojí mimo běžné příjmy a výdaje. */
const EXTRAORDINARY = "t.type = 'extraordinary'";
const INVESTMENT = "t.type = 'investment'";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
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
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to && out.length < 240; m = addMonths(m, 1)) out.push(m);
  return out;
}

const monthLabel = (month: string) => {
  const [y, m] = month.split('-');
  return `${MONTH_NAMES[Number(m) - 1]} ${y!.slice(2)}`;
};

export const czk = (cents: number) =>
  `${(Math.round(cents / 100) || 0).toLocaleString('cs-CZ')} Kč`;

const percent = (part: number, whole: number) =>
  whole ? `${((part / whole) * 100).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} %` : '–';

function axisLabel(cents: number): string {
  const czk = cents / 100;
  if (Math.abs(czk) >= 1_000_000) {
    return `${(czk / 1_000_000).toLocaleString('cs-CZ', { maximumFractionDigits: 1 })} mil.`;
  }
  return czk === 0 ? '0' : `${Math.round(czk / 1000).toLocaleString('cs-CZ')} tis.`;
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

function bar(x: number, y0: number, w: number, h: number, up: boolean): string {
  if (h < 0.5) return '';
  [x, y0, w, h] = [r1(x), r1(y0), r1(w), r1(h)];
  const r = Math.min(4, w / 2, h);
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
  const all = series.flatMap((s) => s.values);
  const maxUp = niceMax(Math.max(0, ...all));
  const maxDown = Math.min(0, ...all) < 0 ? niceMax(-Math.min(...all)) : 0;
  const plotH = H - top - bottom;
  const scale = plotH / (maxUp + maxDown);
  const y0 = top + maxUp * scale;
  const slot = (W - left - right) / Math.max(1, months.length);
  const gap = 2;
  const groupW = Math.max(2, slot * 0.7);
  const barW = Math.max(1, (groupW - gap * (series.length - 1)) / series.length);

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
      return series
        .map((s, j) => {
          const v = s.values[i] ?? 0;
          const d = bar(x0 + j * (barW + gap), y0, barW, Math.abs(v) * scale, v >= 0);
          return d
            ? `<path d="${d}" class="${v < 0 && s.negCls ? s.negCls : s.cls}"><title>${escape(`${monthLabel(m)} · ${s.name}: ${czk(v)}`)}</title></path>`
            : '';
        })
        .join('');
    })
    .join('');
  const legend =
    series.length > 1
      ? `<div class="legend">${series.map((s) => `<span><i class="${s.cls}"></i>${escape(s.name)}</span>`).join('')}</div>`
      : '';
  return `<figure class="chart"><figcaption>${escape(title)}</figcaption>${legend}<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escape(title)}">${grid}${bars}${labels}</svg></figure>`;
}

interface MonthRow {
  month: string;
  income: number;
  expense: number;
  investment: number;
  extraordinary: number;
}

interface CategoryRow {
  id: string | null;
  name: string | null;
  total: number;
  n: number;
}

function categoryTable(
  rows: CategoryRow[],
  total: number,
  months: number,
  link: (id: string | null) => string,
  cls: string,
): string {
  if (rows.length === 0) return '<p class="muted">Nic za zvolené období.</p>';
  const max = Math.max(...rows.map((r) => Math.abs(r.total)));
  return `<div class="table-wrap"><table class="bars"><thead><tr><th>Kategorie</th><th class="num">Celkem</th><th class="num">Měsíčně</th><th class="num">Podíl</th><th class="num">Pohyby</th><th class="bar-col"><span class="sr-only">Graf</span></th></tr></thead><tbody>${rows
    .map(
      (r) =>
        `<tr><td><a href="${escape(link(r.id))}">${escape(r.name ?? 'Bez kategorie')}</a></td>` +
        `<td class="num">${escape(czk(Math.abs(r.total)))}</td>` +
        `<td class="num">${escape(czk(Math.abs(r.total) / months))}</td>` +
        `<td class="num">${escape(percent(Math.abs(r.total), Math.abs(total)))}</td>` +
        `<td class="num">${r.n.toLocaleString('cs-CZ')}</td>` +
        `<td class="bar-col"><span class="hbar ${cls}" style="width:${((Math.abs(r.total) / max) * 100).toFixed(1)}%"></span></td></tr>`,
    )
    .join('')}</tbody></table></div>`;
}

async function personsAndAccounts(tenant: TenantScope) {
  const [accounts, persons] = await Promise.all([
    tenant
      .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1 ORDER BY name')
      .all<{ id: string; name: string }>(),
    tenant
      .prepare('SELECT id, name FROM persons WHERE tenant_id = ?1 AND active = 1 ORDER BY name')
      .all<{ id: string; name: string }>(),
  ]);
  return { accounts: accounts.results, persons: persons.results };
}

export function reportRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/prehledy`;
    const txBase = `/t/${encodeURIComponent(tenant.tenantId)}/pohyby`;
    const thisMonth = new Date().toISOString().slice(0, 7);
    const q = (name: string) => (c.req.query(name) ?? '').trim();
    let to = MONTH.test(q('do')) ? q('do') : thisMonth;
    let from = MONTH.test(q('od')) ? q('od') : addMonths(to, -11);
    if (from > to) [from, to] = [to, from];
    const filter = { od: from, do: to, ucet: q('ucet'), osoba: q('osoba') };

    const accountScope = () => {
      const w = new Where();
      if (filter.ucet) w.add((p) => `t.account_id = ${p}`, filter.ucet);
      if (filter.osoba) {
        w.add((p) => `${PERSON_SQL} = ${p}`, filter.osoba);
      }
      return w;
    };
    const scope = accountScope();
    const period = accountScope();
    period.add((p) => `t.booked_at >= ${p}`, `${from}-01`);
    period.add((p) => `t.booked_at < ${p}`, `${addMonths(to, 1)}-01`);
    const inRange = period.sql();
    const params = period.params;

    const byCategory = (kind: string) =>
      tenant
        .prepare(
          `SELECT t.category_id AS id, cat.name, sum(${CZK}) AS total, count(*) AS n
           FROM transactions t LEFT JOIN categories cat ON cat.tenant_id = t.tenant_id AND cat.id = t.category_id
           WHERE t.tenant_id = ?1 AND ${kind}${inRange}
           GROUP BY t.category_id ORDER BY abs(sum(${CZK})) DESC`,
          ...params,
        )
        .all<CategoryRow>();

    const [monthly, expenses, incomes, years, unclassified, lists, people] = await Promise.all([
      tenant
        .prepare(
          `SELECT substr(t.booked_at, 1, 7) AS month,
             coalesce(sum(CASE WHEN ${INCOME} THEN ${CZK} END), 0) AS income,
             coalesce(sum(CASE WHEN ${EXPENSE} THEN ${CZK} END), 0) AS expense,
             coalesce(sum(CASE WHEN ${INVESTMENT} THEN ${CZK} END), 0) AS investment,
             coalesce(sum(CASE WHEN ${EXTRAORDINARY} THEN ${CZK} END), 0) AS extraordinary
           FROM transactions t WHERE t.tenant_id = ?1${inRange}
           GROUP BY month ORDER BY month`,
          ...params,
        )
        .all<MonthRow>(),
      byCategory(EXPENSE),
      byCategory(INCOME),
      tenant
        .prepare(
          `SELECT substr(t.booked_at, 1, 4) AS month,
             coalesce(sum(CASE WHEN ${INCOME} THEN ${CZK} END), 0) AS income,
             coalesce(sum(CASE WHEN ${EXPENSE} THEN ${CZK} END), 0) AS expense,
             coalesce(sum(CASE WHEN ${INVESTMENT} THEN ${CZK} END), 0) AS investment,
             coalesce(sum(CASE WHEN ${EXTRAORDINARY} THEN ${CZK} END), 0) AS extraordinary
           FROM transactions t WHERE t.tenant_id = ?1${scope.sql()}
           GROUP BY month ORDER BY month DESC`,
          ...scope.params,
        )
        .all<MonthRow>(),
      tenant
        .prepare(
          `SELECT count(*) AS n FROM transactions t
           WHERE t.tenant_id = ?1 AND t.type IS NULL${inRange}`,
          ...params,
        )
        .first<{ n: number }>(),
      personsAndAccounts(tenant),
      tenant
        .prepare(
          `SELECT ${PERSON_SQL} AS person_id,
             coalesce(sum(CASE WHEN ${INCOME} THEN ${CZK} END), 0) AS income,
             coalesce(sum(CASE WHEN ${EXPENSE} THEN ${CZK} END), 0) AS expense,
             coalesce(sum(CASE WHEN ${INVESTMENT} THEN ${CZK} END), 0) AS investment
           FROM transactions t WHERE t.tenant_id = ?1${inRange}
           GROUP BY 1 ORDER BY abs(expense) DESC`,
          ...params,
        )
        .all<{ person_id: string | null; income: number; expense: number; investment: number }>(),
    ]);

    const months = monthsBetween(from, to);
    const byMonth = new Map(monthly.results.map((r) => [r.month, r]));
    const income = months.map((m) => byMonth.get(m)?.income ?? 0);
    const expense = months.map((m) => byMonth.get(m)?.expense ?? 0);
    const balance = months.map((_, i) => income[i]! + expense[i]!);
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const totalIncome = sum(income);
    const totalExpense = sum(expense);
    const totalInvest = sum(months.map((m) => byMonth.get(m)?.investment ?? 0));
    const totalExtra = sum(months.map((m) => byMonth.get(m)?.extraordinary ?? 0));
    const totalBalance = totalIncome + totalExpense;

    const tile = (label: string, value: string, note = '') =>
      `<div class="tile"><div class="muted">${escape(label)}</div><div class="hero">${escape(value)}</div>${note ? `<div class="muted">${escape(note)}</div>` : ''}</div>`;
    const tiles =
      '<div class="tiles">' +
      tile('Příjmy', czk(totalIncome), `průměr ${czk(totalIncome / months.length)} měsíčně`) +
      tile('Výdaje', czk(-totalExpense), `průměr ${czk(-totalExpense / months.length)} měsíčně`) +
      tile('Bilance', czk(totalBalance), `míra úspor ${percent(totalBalance, totalIncome)}`) +
      tile('Vloženo do investic', czk(-totalInvest)) +
      tile('Mimořádné pohyby', czk(totalExtra), 'mimo příjmy a výdaje') +
      '</div>';

    const drill = (extra: Record<string, string>) => {
      // „do“ v pohybech platí včetně, proto poslední den měsíce.
      const last = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 0));
      const p = new URLSearchParams({
        od: `${from}-01`,
        do: last.toISOString().slice(0, 10),
        ...(filter.ucet ? { ucet: filter.ucet } : {}),
        ...extra,
      });
      return `${txBase}?${p}`;
    };
    const unclassifiedNote = unclassified?.n
      ? `<p class="notice">Pohyby bez určeného typu za období: ${unclassified.n.toLocaleString('cs-CZ')}. V součtech chybí. <a href="${escape(drill({ kategorie: 'bez' }))}">Zobrazit pohyby bez kategorie</a></p>`
      : '';

    const yearTable = `<div class="table-wrap"><table><thead><tr><th>Rok</th><th class="num">Příjmy</th><th class="num">Výdaje</th><th class="num">Bilance</th><th class="num">Míra úspor</th><th class="num">Vloženo do investic</th></tr></thead><tbody>${years.results
      .map(
        (y) =>
          `<tr><td>${escape(y.month)}</td><td class="num">${escape(czk(y.income))}</td><td class="num">${escape(czk(-y.expense))}</td>` +
          `<td class="num ${y.income + y.expense < 0 ? 'neg' : ''}">${escape(czk(y.income + y.expense))}</td>` +
          `<td class="num">${escape(percent(y.income + y.expense, y.income))}</td><td class="num">${escape(czk(-y.investment))}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;

    const personName = new Map(lists.persons.map((p) => [p.id, p.name]));
    const personTable = `<div class="table-wrap"><table><thead><tr><th>Osoba</th><th class="num">Příjmy</th><th class="num">Výdaje</th><th class="num">Bilance</th><th class="num">Vloženo do investic</th></tr></thead><tbody>${people.results
      .filter((r) => r.income || r.expense || r.investment)
      .map((r) => {
        const name = r.person_id ? (personName.get(r.person_id) ?? '?') : 'Bez osoby';
        const link = r.person_id
          ? `<a href="${escape(`${base}?${new URLSearchParams({ od: from, do: to, osoba: r.person_id })}`)}">${escape(name)}</a>`
          : escape(name);
        return (
          `<tr><td>${link}</td><td class="num">${escape(czk(r.income))}</td><td class="num">${escape(czk(-r.expense))}</td>` +
          `<td class="num ${r.income + r.expense < 0 ? 'neg' : ''}">${escape(czk(r.income + r.expense))}</td><td class="num">${escape(czk(-r.investment))}</td></tr>`
        );
      })
      .join(
        '',
      )}</tbody></table></div><p class="muted">Osoba pohybu je vlastník účtu, pokud u pohybu není nastavená jiná.</p>`;

    const filters = filterForm(
      base,
      [
        `<label>Od <input type="month" name="od" value="${escape(from)}"></label>`,
        `<label>Do <input type="month" name="do" value="${escape(to)}"></label>`,
        selectField(
          'ucet',
          'Účet',
          lists.accounts.map((a) => [a.id, a.name]),
          filter.ucet,
        ),
        selectField(
          'osoba',
          'Osoba',
          lists.persons.map((p) => [p.id, p.name]),
          filter.osoba,
        ),
      ],
      Boolean(q('od') || q('do') || filter.ucet || filter.osoba),
    );

    return c.html(
      page(
        'Přehledy',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<h1>Přehledy</h1>${filters}${unclassifiedNote}${tiles}` +
          monthChart(
            months,
            [
              { name: 'Příjmy', cls: 's-income', values: income },
              { name: 'Výdaje', cls: 's-expense', values: expense.map((v) => -v) },
            ],
            'Příjmy a výdaje po měsících',
          ) +
          monthChart(
            months,
            [{ name: 'Bilance', cls: 's-income', negCls: 's-expense', values: balance }],
            'Bilance po měsících (přebytek nahoru, schodek dolů)',
          ) +
          `<h2>Výdaje podle kategorií</h2>${categoryTable(expenses.results, totalExpense, months.length, (id) => drill({ kategorie: id ?? 'bez' }), 's-expense')}` +
          `<h2>Příjmy podle kategorií</h2>${categoryTable(incomes.results, totalIncome, months.length, (id) => drill({ kategorie: id ?? 'bez' }), 's-income')}` +
          `<h2>Podle osob</h2>${personTable}` +
          `<h2>Roky v číslech</h2>${yearTable}` +
          '<p class="muted">Příjmy, výdaje a investice podle typu pohybu; mimořádné pohyby a převody mezi vlastními účty se do nich nepočítají. Částky v CZK.</p>',
        userActions(c.get('user').email),
      ),
    );
  });

  return app;
}
