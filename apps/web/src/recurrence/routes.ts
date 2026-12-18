import { budgetTabs } from '../budget/tabs';
import { Hono } from 'hono';
import { applyChanges, ChangeError, revertChangeSet } from '../changes';
import { formResult } from '../flash';
import { escape, formatDate, formatDateTime, formatMonth, tenantPage } from '../layout';
import { addMonths } from '../reports';
import type { Snapshot } from '../rule-learning';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip } from '../ui';
import { AMOUNT_TOLERANCE_RATIO, DAY_TOLERANCE, MIN_PAYMENTS, ONE_OFF_BELOW } from './detect';
import {
  EXCLUSION_TEXT,
  sumTotals,
  totals,
  type CostGroup,
  type CostLine,
  type GroupTotal,
  type LineState,
} from './costs';
import {
  loadCostData,
  monthLines,
  MONTHS_AHEAD,
  MONTHS_BACK,
  SECTION_CONTRACTS,
  SECTION_LOANS,
  SECTION_SUBSCRIPTIONS,
  SECTION_UNCATEGORIZED,
  SERIES_FREQUENCY,
  type CostData,
} from './costs-read';
import { DETECTION_DESCRIPTION, detectRecurrence, pragueDate } from './run';

export const EXEMPT_DESCRIPTION = 'Změna výjimek z pravidla jednorázových plateb';
export const OPTIONAL_DESCRIPTION = 'Změna kategorií mimo nutné náklady';
/** Ruční přepočet je kratší než noční běh, aby se vešel do jednoho požadavku. */
const MANUAL_MAX_CHANGES = 1000;

export const INTERVAL_LABELS: Record<string, string> = {
  monthly: 'Měsíčně',
  quarterly: 'Čtvrtletně',
  yearly: 'Ročně',
};

export function money(minor: number, currency: string): string {
  const abs = Math.abs(minor);
  const fraction = abs % 100;
  return `${minor < 0 ? '−' : ''}${Math.floor(abs / 100).toLocaleString('cs-CZ')}${fraction ? ',' + String(fraction).padStart(2, '0') : ''} ${currency === 'CZK' ? 'Kč' : currency}`;
}

const LIMITS = `<p>Stránka ukazuje, co v daném měsíci pravidelně odchází z vašich účtů na cizí účty: rozpoznané opakované platby se stejnou protistranou (číslo protiúčtu, případně VS), souhrn předplatných a splatnosti evidovaných smluv a úvěrů. Čtvrtletní a roční platba je celou částkou v měsíci, kdy odchází; nic se nerozpočítává. Příjmy, platby kartou bez čísla protiúčtu a převody na vlastní účty se nezapočítávají.</p><p>U uplynulých dnů měsíce jsou skutečně zaplacené částky, dál očekávané: další splatnost podle intervalu od poslední platby s obvyklou částkou. Skupinu určuje typ a kategorie poslední platby: typ Investice patří do spoření, kategorie označené vlastníkem jako „mimo nutné náklady“ (třeba dary) do volitelných výdajů, ostatní do nutných nákladů.</p><p>Pravidelnost se určuje automaticky každou noc ze skutečných pohybů. Měsíční a čtvrtletní řada potřebuje aspoň ${MIN_PAYMENTS.monthly} platby, roční aspoň ${MIN_PAYMENTS.yearly} platby v různých letech; data se smějí lišit o ${DAY_TOLERANCE.monthly} (měsíčně), ${DAY_TOLERANCE.quarterly} (čtvrtletně) a ${DAY_TOLERANCE.yearly} (ročně) dní, částky po sobě jdoucích plateb o ${AMOUNT_TOLERANCE_RATIO * 100} %. Roční platby se proto objeví až s výpisy ze dvou let; do té doby je doplňte jako smlouvu nebo předplatné. Vrácení sady „${DETECTION_DESCRIPTION}“ na stránce změn znamená, že detekce dotčené pohyby už nemění.</p>`;

const GROUP_TITLES: Record<CostGroup, string> = {
  essential: 'Nutné náklady',
  savings: 'Spoření a investice',
  optional: 'Dary a další mimo nutné náklady',
};
const STATE_TEXT: Record<LineState, string> = {
  paid: 'zaplaceno',
  expected: 'očekává se',
  late: 'zatím nezaplaceno',
};

function amounts(t: GroupTotal): string {
  const parts = [...t.amounts.entries()]
    .sort(([a], [b]) => (a === 'CZK' ? -1 : b === 'CZK' ? 1 : a.localeCompare(b)))
    .map(([c, a]) => money(a, c));
  return parts.length ? parts.join(' + ') : money(0, 'CZK');
}
const unknownNote = (t: GroupTotal) =>
  t.unknown
    ? ` + ${t.unknown} ${t.unknown === 1 ? 'platba' : t.unknown < 5 ? 'platby' : 'plateb'} s neznámou částkou`
    : '';

const tile = (label: string, value: string, note = '') =>
  `<div class="tile"><div class="muted">${escape(label)}</div><div class="hero">${escape(value)}</div><div class="muted">${escape(note)}</div></div>`;

function lineRow(l: CostLine): string {
  const amount = l.amount === null ? 'neznámá' : money(l.amount, l.currency);
  const date = l.date ? ` ${escape(formatDate(l.date))}` : '';
  return (
    `<tr${l.state === 'late' ? ' class="row-warn"' : ''}><td>${escape(l.label)}${l.details.map((d) => `<div class="muted">${escape(d)}</div>`).join('')}</td>` +
    `<td>${escape(l.frequency ?? '')}</td>` +
    `<td class="nowrap">${escape(STATE_TEXT[l.state])}${date}${l.warnings.map((w) => `<div class="error-text">${escape(w)}</div>`).join('')}</td>` +
    `<td class="num nowrap">${escape(amount)}</td></tr>`
  );
}

function groupSection(group: CostGroup, lines: CostLine[], total: GroupTotal): string {
  const own = lines.filter((l) => l.group === group);
  if (!own.length) return '';
  const sections = new Map<string, CostLine[]>();
  for (const l of own) sections.set(l.section, [...(sections.get(l.section) ?? []), l]);
  const fixed = [SECTION_SUBSCRIPTIONS, SECTION_CONTRACTS, SECTION_LOANS, SECTION_UNCATEGORIZED];
  const order = [...sections.keys()].sort(
    (a, b) => fixed.indexOf(a) - fixed.indexOf(b) || a.localeCompare(b, 'cs'),
  );
  const body = order
    .map((name) => {
      const rows = sections
        .get(name)!
        .sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0) || a.label.localeCompare(b.label, 'cs'));
      const sub = totals(rows)[group];
      return (
        `<tr class="group-row"><th colspan="3" scope="rowgroup">${escape(name)}</th><th class="num nowrap">${escape(amounts(sub))}</th></tr>` +
        rows.map(lineRow).join('')
      );
    })
    .join('');
  return (
    `<section id="${group}"><h2>${escape(GROUP_TITLES[group])}: ${escape(amounts(total))}${escape(unknownNote(total))}</h2>` +
    `<div class="table-wrap" role="region" tabindex="0" aria-label="${escape(GROUP_TITLES[group])}"><table><thead><tr><th>Příjemce</th><th>Frekvence</th><th>Stav</th><th class="num">Částka</th></tr></thead><tbody>${body}</tbody></table></div></section>`
  );
}

function excludedSection(data: CostData): string {
  const rows = data.series.filter((s) => s.status === 'active' && data.excluded.has(s.id));
  if (!rows.length) return '';
  return (
    `<details><summary>Rozpoznané pravidelné platby, které se nezapočítávají (${rows.length})</summary>` +
    `<div class="table-wrap" role="region" tabindex="0" aria-label="Nezapočtené řady"><table><thead><tr><th>Protistrana</th><th>Účet</th><th>Frekvence</th><th class="num">Obvyklá částka</th><th>Důvod</th></tr></thead><tbody>` +
    rows
      .map(
        (s) =>
          `<tr><td>${escape(s.counterparty_name ?? s.counterparty_account ?? '')}${s.counterparty_name && s.counterparty_account ? `<div class="muted">${escape(s.counterparty_account)}</div>` : ''}${s.vs ? `<div class="muted">VS ${escape(s.vs)}</div>` : ''}</td>` +
          `<td>${escape(s.account_name ?? '')}</td><td>${escape(SERIES_FREQUENCY[s.recurrence])}</td>` +
          `<td class="num nowrap">${escape(money(-s.typical_amount, s.currency))}</td><td>${escape(EXCLUSION_TEXT[data.excluded.get(s.id)!])}</td></tr>`,
      )
      .join('') +
    '</tbody></table></div></details>'
  );
}

export function recurrenceRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('transactions', 'read');
    await next();
  });

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const base = `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby`;
    const today = pragueDate();
    const current = today.slice(0, 7);
    const months = Array.from({ length: MONTHS_BACK + MONTHS_AHEAD + 1 }, (_, i) =>
      addMonths(current, i - MONTHS_BACK),
    );
    const month = c.req.query('mesic') ?? current;
    if (!months.includes(month)) return c.text('Neplatný měsíc.', 400);
    const data = await loadCostData(scope, today);
    const lines = monthLines(data, month);
    const t = totals(lines);
    const all = sumTotals(t.essential, t.savings, t.optional);
    const ahead = months.slice(MONTHS_BACK).map((m) => {
      const mt = totals(monthLines(data, m));
      return {
        month: m,
        essential: mt.essential,
        all: sumTotals(mt.essential, mt.savings, mt.optional),
      };
    });
    const monthName = formatMonth(month);
    const select = `<form class="inline filters" method="get" action="${escape(base)}"><label>Měsíc <select name="mesic">${months
      .map(
        (m) =>
          `<option value="${m}"${m === month ? ' selected' : ''}>${escape(formatMonth(m))}${m === current ? ' (tento)' : ''}</option>`,
      )
      .join(
        '',
      )}</select></label>${button('Zobrazit', { variant: 'secondary', icon: 'filter' })}</form>`;
    const tiles =
      '<div class="tiles">' +
      tile('Nutné náklady', amounts(t.essential), unknownNote(t.essential).trim()) +
      tile('Spoření a investice', amounts(t.savings)) +
      tile('Dary a mimo nutné', amounts(t.optional), unknownNote(t.optional).trim()) +
      tile('Celkem odchází', amounts(all), 'včetně spoření a darů') +
      '</div>';
    const overview =
      `<details${month === current ? ' open' : ''}><summary>Příštích 12 měsíců</summary><div class="table-wrap" role="region" tabindex="0" aria-label="Příštích 12 měsíců"><table><thead><tr><th>Měsíc</th><th class="num">Nutné náklady</th><th class="num">Celkem vč. spoření a darů</th></tr></thead><tbody>` +
      ahead
        .map(
          (r) =>
            `<tr${r.month === month ? ' class="row-current"' : ''}><td><a href="${escape(`${base}?mesic=${r.month}`)}">${escape(formatMonth(r.month))}</a></td><td class="num nowrap">${escape(amounts(r.essential))}${escape(unknownNote(r.essential))}</td><td class="num nowrap">${escape(amounts(r.all))}${escape(unknownNote(r.all))}</td></tr>`,
        )
        .join('') +
      '</tbody></table></div></details>';
    const notices: string[] = [];
    if (!data.subscriptions) notices.push('předplatná nevidíte, souhrn předplatných proto chybí');
    if (!data.contracts) notices.push('smlouvy nevidíte, jejich splatnosti chybí');
    if (!data.loans) notices.push('úvěry nevidíte, jejich splátky chybí');
    const content = lines.length
      ? (['essential', 'savings', 'optional'] as const)
          .map((g) => groupSection(g, lines, t[g]))
          .join('')
      : `<p class="muted">V měsíci ${escape(monthName)} nejsou žádné rozpoznané ani evidované pravidelné platby. Detekce běží každou noc.</p>`;
    const owner = scope.can('transactions', 'write');
    return c.html(
      await tenantPage(
        c,
        'Pravidelné platby',
        `${budgetTabs(scope, 'pravidelne-platby')}<h1>Pravidelné platby ${infoTip('pravidelnost-meze', LIMITS, 'Co se počítá a jak')}</h1>` +
          `<p class="muted">Co v měsíci pravidelně odchází na cizí účty, tedy kolik je potřeba vydělat na pokrytí nákladů. Čtvrtletní a roční platby jsou celou částkou v měsíci, kdy odcházejí.</p>` +
          select +
          `<h2 class="visually-hidden">${escape(monthName)}</h2>` +
          tiles +
          (notices.length ? callout('info', `<p>${escape(notices.join('; '))}.</p>`) : '') +
          overview +
          content +
          excludedSection(data) +
          (owner ? await ownerSection(scope, base, data) : ''),
      ),
    );
  });

  app.post('/prepocet', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const run = await detectRecurrence(scope, {
      userId: c.get('user').id,
      maxChanges: MANUAL_MAX_CHANGES,
    });
    return formResult(
      c,
      'recurrence_recomputed',
      `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby`,
      { n: { zmeneno: run.changed, zbyva: run.pending, rady: run.series } },
    );
  });

  for (const flag of Object.values(FLAGS)) {
    app.post(`/${flag.path}`, async (c) => {
      const scope = c.get('tenant');
      scope.require('transactions', 'write');
      const back = `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby#${flag.path}`;
      const form = await c.req.parseBody({ all: true });
      const ids = [form.id ?? []].flat().map(String);
      const was = [form.was ?? []].flat().map(String);
      const checked = new Set([form.on ?? []].flat().map(String));
      if (ids.length !== was.length || ids.length > 5000 || was.some((w) => w !== '0' && w !== '1'))
        return c.text('Neplatný formulář', 400);
      const ops: {
        action: 'update';
        entity: string;
        id: string;
        values: Record<string, unknown>;
      }[] = [];
      const expected: Snapshot[] = [];
      ids.forEach((id, i) => {
        const next = checked.has(id) ? 1 : 0;
        if (Number(was[i]) === next) return;
        expected.push({
          entity: 'categories',
          id,
          values: { [flag.column]: Number(was[i]), archived: 0 },
        });
        ops.push({ action: 'update', entity: 'categories', id, values: { [flag.column]: next } });
      });
      if (ops.length)
        try {
          await applyChanges(
            scope,
            { source: 'ui', userId: c.get('user').id, description: flag.description },
            ops,
            expected,
          );
        } catch (error) {
          if (!(error instanceof ChangeError) && !/constraint/i.test(String(error))) throw error;
          return formResult(c, 'recurrence_exempt_conflict', back);
        }
      return formResult(c, 'saved', back);
    });

    app.post(`/${flag.path}/:id/vratit`, async (c) => {
      const scope = c.get('tenant');
      scope.require('transactions', 'write');
      const id = c.req.param('id');
      const set = await scope
        .prepare(
          "SELECT operations FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'ui' AND description = ?3",
          id,
          flag.description,
        )
        .first<{ operations: string }>();
      const ops = set ? (JSON.parse(set.operations) as { entity: string; values: object }[]) : [];
      if (
        !ops.length ||
        ops.some(
          (op) => op.entity !== 'categories' || Object.keys(op.values).join() !== flag.column,
        )
      )
        return c.notFound();
      const back = `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby#${flag.path}`;
      try {
        await revertChangeSet(scope, id, c.get('user').id);
      } catch (error) {
        if (!(error instanceof ChangeError) && !/constraint/i.test(String(error))) throw error;
        return formResult(c, 'recurrence_exempt_conflict', back);
      }
      return formResult(c, 'saved', back);
    });
  }

  return app;
}

type Flag = {
  path: string;
  column: 'recurrence_exempt' | 'optional_cost';
  description: string;
  title: string;
  intro: string;
  save: string;
};
const FLAGS: Record<Flag['column'], Flag> = {
  optional_cost: {
    path: 'mimo-nutne',
    column: 'optional_cost',
    description: OPTIONAL_DESCRIPTION,
    title: 'Kategorie mimo nutné náklady',
    intro:
      'Pravidelné platby v zaškrtnutých kategoriích a jejich podkategoriích (typicky dary) se nepočítají do nutných nákladů, jen do celkového součtu. Platby typu Investice patří do spoření vždy.',
    save: 'Uložit kategorie',
  },
  recurrence_exempt: {
    path: 'vyjimky',
    column: 'recurrence_exempt',
    description: EXEMPT_DESCRIPTION,
    title: 'Výjimky z pravidla jednorázových plateb',
    intro: `Pohyby v zaškrtnutých kategoriích (typicky potraviny, restaurace, hotovost, doprava, úklid) se při méně než ${ONE_OFF_BELOW} platbách za rok neoznačí jako jednorázové, ale jako nahodilé. Bez zaškrtnutí se nic nevyjímá. Změna se projeví při dalším přepočtu.`,
    save: 'Uložit výjimky',
  },
};

async function flagSection(
  scope: TenantScope,
  base: string,
  flag: Flag,
  categories: { id: string; path: string; value: number; kind: string }[],
): Promise<string> {
  const sets = await scope
    .prepare(
      "SELECT id, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui' AND description = ?2 ORDER BY applied_at DESC, id LIMIT 5",
      flag.description,
    )
    .all<{ id: string; status: string; applied_at: string | null }>();
  const items = categories
    .map(
      (r) =>
        `<li><label><input type="checkbox" name="on" value="${escape(r.id)}"${r.value ? ' checked' : ''}> ${escape(r.path)}</label><input type="hidden" name="id" value="${escape(r.id)}"><input type="hidden" name="was" value="${r.value}"></li>`,
    )
    .join('');
  const history = sets.results.length
    ? `<h4>Poslední změny</h4><ul>${sets.results
        .map(
          (r) =>
            `<li>${escape(formatDateTime(r.applied_at))} – ${r.status === 'reverted' ? 'vráceno' : 'provedeno'}${r.status === 'applied' ? `<form method="post" action="${base}/${flag.path}/${encodeURIComponent(r.id)}/vratit" class="inline">${button('Vrátit tuto změnu', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
        )
        .join('')}</ul>`
    : '';
  return (
    `<section id="${flag.path}"><h3>${escape(flag.title)}</h3><p>${escape(flag.intro)}</p>` +
    (categories.length
      ? `<form method="post" action="${base}/${flag.path}"><ul class="plain">${items}</ul>${button(flag.save, { icon: 'save' })}</form>`
      : callout('info', '<p>Rodina zatím nemá žádné kategorie.</p>')) +
    history +
    '</section>'
  );
}

async function ownerSection(scope: TenantScope, base: string, data: CostData) {
  const rows = await scope
    .prepare(
      'SELECT id, kind, archived, recurrence_exempt, optional_cost FROM categories WHERE tenant_id = ?1',
    )
    .all<{
      id: string;
      kind: string;
      archived: number;
      recurrence_exempt: number;
      optional_cost: number;
    }>();
  const active = rows.results
    .filter((r) => r.archived === 0)
    .map((r) => ({ ...r, path: data.categoryPaths.get(r.id) ?? r.id }))
    .sort((a, b) => a.path.localeCompare(b.path, 'cs'));
  const list = (column: Flag['column'], filter: (r: (typeof active)[number]) => boolean) =>
    active.filter(filter).map((r) => ({ id: r.id, path: r.path, kind: r.kind, value: r[column] }));
  return (
    `<details id="nastaveni"><summary>Nastavení</summary>` +
    (await flagSection(
      scope,
      base,
      FLAGS.optional_cost,
      list('optional_cost', (r) => r.kind === 'expense'),
    )) +
    (await flagSection(
      scope,
      base,
      FLAGS.recurrence_exempt,
      list('recurrence_exempt', () => true),
    )) +
    `<h3>Přepočet</h3><p>Detekce pravidelných plateb běží každou noc. Po změně výjimek nebo nahrání starších výpisů ji můžete spustit hned; jeden přepočet změní nejvýš ${MANUAL_MAX_CHANGES.toLocaleString('cs-CZ')} pohybů, zbytek dokončí další.</p>` +
    `<form method="post" action="${base}/prepocet">${button('Přepočítat teď', { variant: 'secondary', icon: 'refresh' })}</form></details>`
  );
}
