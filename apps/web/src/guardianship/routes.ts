import { filterSubmit } from '../filter-panel';
import { Hono, type Context } from 'hono';
import { investmentMoney } from '../investments/money';
import { escape, formatDate, formatMonth, tenantPage } from '../layout';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { FormError, parseMinor } from '../networth/routes';
import { pragueDate } from '../recurrence/run';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, pageHeader } from '../ui';
import {
  COST_KINDS,
  type Amount,
  type Balance,
  type Continuity,
  type GuardianshipReport,
  type LineTotal,
} from './compute';
import { proposeGuardianship, requireGuardianshipWriter } from './domain';
import {
  loadConfig,
  loadReport,
  requireGuardianshipOwner,
  resolveAsOf,
  type Config,
  type ReportData,
} from './read';
import type { GuardianshipOp } from './schema';
import { DRAFT_NOTICE } from './tools';

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const opt = (v: unknown) => str(v) || null;
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/opatrovnictvi`;
const changeUrl = (scope: TenantScope, id: string) =>
  `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}`;
const TITLE = 'Opatrovnictví';
const KIND_LABELS: Record<string, string> = {
  income: 'Příjem',
  expense: 'Výdaj',
  cost: 'Náklad',
  travel: 'Cestovní náhrada',
};
const BALANCE_LABELS: Record<Balance['state'], string> = {
  verified: 'ověřený výpisem',
  unverified: 'neověřený',
  missing: 'nedoloženo',
  conflict: 'rozporné výpisy',
};
const CONTINUITY_LABELS: Record<Continuity['state'], string> = {
  ok: 'navazuje',
  mismatch: 'NENAVAZUJE',
  unknown: 'nelze ověřit',
};
const OTHER_LABELS: Record<string, string> = {
  investment: 'Investice',
  extraordinary: 'Mimořádné pohyby',
  tenant_transfer: 'Převody mezi rodinami',
};

export const money = (amount: number, currency: string) => investmentMoney(amount, currency);

export function amountsText(amounts: Amount[]): string {
  if (!amounts.length) return '0 (žádné položky)';
  return amounts
    .map(
      (a) =>
        money(a.amountMinor, a.currency) +
        (a.currency === 'CZK'
          ? ''
          : a.czkMinor === null
            ? ' (přepočet na Kč neznámý)'
            : ` (${money(a.czkMinor, 'CZK')} kurzem ČNB ke dni pohybu)`),
    )
    .join('; ');
}

const balanceText = (b: Balance, currency: string) =>
  `${b.amountMinor === null ? 'neznámý' : money(b.amountMinor, currency)} (${formatDate(b.date)}, ${BALANCE_LABELS[b.state]})`;

async function errorPage(c: Context<AppEnv>, message: string, back: string) {
  return c.html(
    await tenantPage(
      c,
      TITLE,
      `<h1>Návrh nelze vytvořit</h1>${callout('error', `<p>${escape(message)}</p>`, true)}<p><a href="${escape(back)}">← Zpět</a></p>`,
    ),
    400,
  );
}

const reasonField = (value: string) =>
  `<label>Důvod změny <input name="duvod" required maxlength="1000" value="${escape(value)}"></label>`;
const submit = (text = 'Navrhnout ke schválení') =>
  `<div class="actions">${button(text, { icon: 'save' })}</div>`;
const removeForm = (action: string, label = 'Odebrat') =>
  `<form method="post" action="${escape(action)}" class="no-print">${button(label, { variant: 'secondary', icon: 'trash' })}</form>`;

function options(values: [string, string][], selected: string | null, empty?: string): string {
  return (
    (empty !== undefined ? `<option value="">${escape(empty)}</option>` : '') +
    values
      .map(
        ([v, label]) =>
          `<option value="${escape(v)}"${v === selected ? ' selected' : ''}>${escape(label)}</option>`,
      )
      .join('')
  );
}

function sourceLinks(scope: TenantScope, data: ReportData, line: LineTotal): string {
  const tx = line.transactions.map((id) => {
    const s = data.sources.get(id);
    if (!s) return `<li>${escape(id)}</li>`;
    const label = `${formatDate(s.date)} · ${s.account ?? 'hotovost'} · ${s.counterparty ?? s.category ?? ''} · ${money(s.amount, s.currency)}`;
    return `<li><a href="/t/${encodeURIComponent(scope.tenantId)}/pohyby?id=${encodeURIComponent(id)}">${escape(label)}</a>${s.cash ? ' (hotovost)' : ''}</li>`;
  });
  const costs = line.costs.map((id) => {
    const cost = data.report.costs.find((c) => c.id === id);
    return `<li><a href="#naklad-${escape(id)}">${escape(cost ? `${formatDate(cost.incurred_on)} · ${cost.purpose} · ${money(cost.amount, cost.currency)} (hrazeno opatrovníkem)` : id)}</a></li>`;
  });
  const items = [...tx, ...costs];
  return items.length
    ? `<details><summary>Zdrojové řádky (${items.length})</summary><ul class="guardianship-sources">${items.join('')}</ul></details>`
    : '';
}

function linesTable(scope: TenantScope, data: ReportData, lines: LineTotal[]): string {
  if (!lines.length) return '<p class="muted">Žádné položky.</p>';
  return `<div class="table-wrap"><table><thead><tr><th>Řádek</th><th class="num">Z účtů a hotovosti</th><th class="num">Hrazeno opatrovníkem</th><th class="num">Celkem</th></tr></thead><tbody>${lines
    .map(
      (l) =>
        `<tr><td>${escape(l.name)}${sourceLinks(scope, data, l)}</td><td class="num">${escape(l.bank.length ? amountsText(l.bank) : '–')}</td><td class="num">${escape(l.guardian.length ? amountsText(l.guardian) : '–')}</td><td class="num"><strong>${escape(amountsText(l.total))}</strong></td></tr>`,
    )
    .join('')}</tbody></table></div>`;
}

function accountsSection(report: GuardianshipReport): string {
  if (!report.accounts.length)
    return callout('warning', '<p>Rodina nemá žádný sledovaný účet; zůstatky nejsou doložené.</p>');
  return report.accounts
    .map(
      (a) =>
        `<h3>${escape(a.name)} (${escape(a.currency)})</h3><div class="table-wrap"><table><tbody>
        <tr><th>Počáteční zůstatek</th><td>${escape(balanceText(a.opening, a.currency))}</td></tr>
        <tr><th>Pohyby za období</th><td>${escape(money(a.continuity.movementsMinor, a.currency))}</td></tr>
        <tr><th>Konečný zůstatek</th><td>${escape(balanceText(a.closing, a.currency))}</td></tr>
        <tr><th>Kontrola návaznosti</th><td>${escape(CONTINUITY_LABELS[a.continuity.state])}${a.continuity.differenceMinor ? escape(` (rozdíl ${money(a.continuity.differenceMinor, a.currency)})`) : ''}</td></tr>
        </tbody></table></div>
        <details><summary>Po měsících</summary><div class="table-wrap"><table><thead><tr><th>Měsíc</th><th>Počáteční</th><th class="num">Pohyby</th><th>Konečný</th><th>Návaznost</th></tr></thead><tbody>${a.months
          .map(
            (m) =>
              `<tr><td>${escape(formatMonth(m.month))}</td><td>${escape(balanceText(m.opening, a.currency))}</td><td class="num">${escape(money(m.continuity.movementsMinor, a.currency))}</td><td>${escape(balanceText(m.closing, a.currency))}</td><td>${escape(CONTINUITY_LABELS[m.continuity.state])}</td></tr>`,
          )
          .join('')}</tbody></table></div></details>`,
    )
    .join('');
}

function costForm(
  scope: TenantScope,
  data: ReportData,
  cost: ReportData['costs'][number] | null,
  year: number,
): string {
  const v = (x: string | number | null | undefined) =>
    escape(x === null || x === undefined ? '' : String(x));
  const lines = data.lines
    .filter((l) => l.kind === 'expense' && (!l.archived || l.id === cost?.line_id))
    .map((l) => [l.id, l.name] as [string, string]);
  const persons = [...data.persons.entries()];
  return `<form method="post" action="${base(scope)}/naklady" class="stack no-print">${cost ? `<input type="hidden" name="id" value="${v(cost.id)}">` : ''}<input type="hidden" name="rok" value="${year}">
    <label>Datum nákladu <input type="date" name="datum" required value="${v(cost?.incurred_on)}"></label>
    <label>Účel <input name="ucel" required maxlength="500" value="${v(cost?.purpose)}"></label>
    <label>Druh <select name="druh">${options(
      COST_KINDS.map((k) => [k, KIND_LABELS[k]!]),
      cost?.kind ?? 'cost',
    )}</select></label>
    <label>Částka <input name="castka" required inputmode="decimal" value="${cost ? v(minorInput(cost.amount, cost.currency)) : ''}"></label>
    <label>Měna <input name="mena" required maxlength="3" pattern="[A-Z]{3}" value="${v(cost?.currency ?? 'CZK')}"></label>
    <label>Plátce <input name="platce" required maxlength="200" value="${v(cost?.payer)}"></label>
    <label>Plátce z osob domácnosti (nepovinné) <select name="osoba">${options(persons, cost?.payer_person_id ?? null, 'neuvedeno')}</select></label>
    <label>Doklad nebo zdroj (např. účtenka ze dne…, schválená cestovní náhrada) <input name="zdroj" required maxlength="500" value="${v(cost?.source_ref)}"></label>
    <label>Doklad z modulu Doklady (ID, nepovinné) <input name="doklad" maxlength="160" value="${v(cost?.document_id)}"></label>
    <label>Řádek výstupu <select name="radek">${options(lines, cost?.line_id ?? null, 'nezařazeno')}</select></label>
    <label>Poznámka <input name="poznamka" maxlength="1000" value="${v(cost?.note)}"></label>
    ${reasonField(cost ? 'Úprava nákladu opatrovníka' : 'Náklad hrazený opatrovníkem')}${submit()}</form>`;
}

const CANDIDATE_PAGE = 100;
type CandidatePick = { month: string; text: string; page: number };

function reportPage(
  scope: TenantScope,
  data: ReportData,
  year: number,
  pick: CandidatePick = { month: '', text: '', page: 1 },
): string {
  const r = data.report;
  const b = base(scope);
  const settings = data.settings!;
  const gaps = r.gaps.length
    ? `<ul>${r.gaps.map((g) => `<li>${g.blocking ? '' : '<span class="muted">(informace)</span> '}${escape(g.message)}</li>`).join('')}</ul>`
    : '<p>Žádné zjištěné mezery v podkladech.</p>';
  const status = r.complete
    ? callout(
        'info',
        `<p><strong>Podklady k ${escape(formatDate(r.asOf))} jsou úplné: výpisy pokrývají celé období, zůstatky navazují a částky v Kč mají kurz.</strong></p>`,
      )
    : callout(
        'warning',
        `<p><strong>Neúplný nebo neověřený podklad k ${escape(formatDate(r.asOf))}.</strong> Nepokryté období výpisem, chybějící kurz nebo zůstatek není nula ani odsouhlasení.</p>`,
      );
  const costs = r.costs.length
    ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Účel</th><th>Druh</th><th class="num">Částka</th><th>Plátce</th><th>Doklad / zdroj</th><th>Řádek</th><th class="num">Proplaceno k ${escape(formatDate(r.asOf))}</th><th class="num">Zbývá</th><th class="num">Proplaceno později</th></tr></thead><tbody>${r.costs
        .map((c) => {
          const line = data.lines.find((l) => l.id === c.line_id);
          const doc = c.document_id ? data.documents.get(c.document_id) : null;
          const edit = `<details class="no-print"><summary>Upravit</summary>${costForm(
            scope,
            data,
            data.costs.find((x) => x.id === c.id)!,
            year,
          )}${c.allocations.length ? '' : removeForm(`${b}/naklady/${encodeURIComponent(c.id)}/odebrat`)}</details>`;
          return `<tr id="naklad-${escape(c.id)}"><td>${escape(formatDate(c.incurred_on))}</td><td>${escape(c.purpose)}${edit}</td><td>${escape(KIND_LABELS[c.kind]!)}</td><td class="num">${escape(money(c.amount, c.currency))}</td><td>${escape(c.payer)}</td><td>${escape(c.source_ref)}${doc ? `<br><a href="/t/${encodeURIComponent(scope.tenantId)}/doklady">Doklad: ${escape(doc)}</a>` : ''}</td><td>${escape(line?.name ?? 'nezařazeno')}</td><td class="num">${escape(money(c.reimbursedMinor, c.currency))}</td><td class="num">${escape(money(c.openMinor, c.currency))}</td><td class="num">${c.reimbursedLaterMinor ? escape(money(c.reimbursedLaterMinor, c.currency)) : '–'}</td></tr>`;
        })
        .join('')}</tbody></table></div>
      <p>Celkem vzniklo: ${escape(amountsText(r.costTotals.incurred))}. Proplaceno k ${escape(formatDate(r.asOf))}: ${escape(amountsText(r.costTotals.reimbursed))}. Zbývá proplatit: ${escape(amountsText(r.costTotals.open))}.${r.costTotals.reimbursedLater.length ? ` Proplaceno až po datu stavu: ${escape(amountsText(r.costTotals.reimbursedLater))}.` : ''}</p>`
    : '<p class="muted">Žádné náklady hrazené opatrovníkem v tomto období.</p>';
  const unsettledCosts = data.costs.map(
    (c) =>
      [c.id, `${formatDate(c.incurred_on)} · ${c.purpose} · ${money(c.amount, c.currency)}`] as [
        string,
        string,
      ],
  );
  const settlements = r.settlements.length
    ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Účet</th><th>Směr</th><th class="num">Částka</th><th>Přiřazeno k nákladům</th><th class="num">Nepřiřazeno</th></tr></thead><tbody>${r.settlements
        .map(
          (s) =>
            `<tr><td><a href="/t/${encodeURIComponent(scope.tenantId)}/pohyby?id=${encodeURIComponent(s.transaction_id)}">${escape(formatDate(s.paid_on))}</a></td><td>${escape(data.accounts.get(s.account_id) ?? '')}</td><td>${s.direction === 'out' ? 'proplacení opatrovníkovi' : 'vrácení od opatrovníka'}</td><td class="num">${escape(money(s.amount, s.currency))}</td><td><ul>${s.allocations
              .map(
                (a) =>
                  `<li><a href="#naklad-${escape(a.costId)}">${escape(`${formatDate(a.incurredOn)} · ${a.purpose}`)}</a>: ${escape(money(a.amountMinor, s.currency))}${a.otherPeriod ? ' (náklad z jiného roku)' : ''}${removeForm(`${b}/prirazeni/${encodeURIComponent(a.allocationId)}/odebrat`, 'Odebrat přiřazení')}</li>`,
              )
              .join(
                '',
              )}</ul>${s.unallocatedMinor > 0 ? `<details class="no-print"><summary>Přiřadit k nákladu</summary><form method="post" action="${b}/prirazeni" class="stack"><input type="hidden" name="dorovnani" value="${escape(s.id)}"><input type="hidden" name="rok" value="${year}"><label>Náklad <select name="naklad" required>${options(unsettledCosts, null, 'vyberte')}</select></label><label>Částka <input name="castka" required inputmode="decimal"></label>${reasonField('Přiřazení dorovnání k nákladu')}${submit()}</form></details>` : ''}${s.allocations.length ? '' : removeForm(`${b}/dorovnani/${encodeURIComponent(s.id)}/odebrat`, 'Odebrat dorovnání')}</td><td class="num">${escape(money(s.unallocatedMinor, s.currency))}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '<p class="muted">Žádná dorovnání v tomto období.</p>';
  const all = [...data.sources.values()]
    .filter((s) => !s.cash && !data.claimed.has(s.id) && s.amount !== 0)
    .sort((a, b2) => a.date.localeCompare(b2.date) || a.id.localeCompare(b2.id));
  const query = pick.text.trim().toLocaleLowerCase('cs');
  const amountQuery = query.replace(/\s/g, '').replace('.', ',').replace(/^-/, '');
  const matching = all.filter((s) => {
    if (pick.month && s.date.slice(0, 7) !== pick.month) return false;
    if (!query) return true;
    const amount = minorInput(Math.abs(s.amount), s.currency);
    // Částka celá (1250) nebo přesně (1250,50), bez ohledu na znaménko a mezery.
    if (amount === amountQuery || amount.split(',')[0] === amountQuery) return true;
    return [s.id, s.account, s.counterparty, s.category]
      .filter((v): v is string => !!v)
      .some((v) => v.toLocaleLowerCase('cs').includes(query));
  });
  const pages = Math.max(1, Math.ceil(matching.length / CANDIDATE_PAGE));
  const page = Math.min(pick.page, pages);
  const shown = matching.slice((page - 1) * CANDIDATE_PAGE, page * CANDIDATE_PAGE);
  const candidates = shown.map(
    (s) =>
      [
        s.id,
        `${formatDate(s.date)} · ${s.account ?? ''} · ${s.counterparty ?? ''} · ${money(s.amount, s.currency)}`,
      ] as [string, string],
  );
  const pageLink = (n: number, label: string) => {
    const params = new URLSearchParams();
    if (data.report.asOf !== `${year}-12-31`) params.set('k', data.report.asOf);
    if (pick.month) params.set('pm', pick.month);
    if (pick.text) params.set('ph', pick.text);
    params.set('ps', String(n));
    return `<a href="${b}/${year}?${escape(params.toString())}#dorovnani">${label}</a>`;
  };
  const filtered = !!(pick.month || query);
  const notice =
    matching.length > CANDIDATE_PAGE
      ? `<p class="muted">Zobrazeno ${(page - 1) * CANDIDATE_PAGE + 1}–${(page - 1) * CANDIDATE_PAGE + shown.length} z ${matching.length} pohybů${filtered ? ' odpovídajících filtru' : ''} (strana ${page} z ${pages}). Zužte filtr podle měsíce, textu či částky, nebo listujte: ${page > 1 ? pageLink(page - 1, 'předchozí') : ''}${page > 1 && page < pages ? ' · ' : ''}${page < pages ? pageLink(page + 1, 'další') : ''}</p>`
      : `<p class="muted">Nabízeno ${matching.length} z ${all.length} volných pohybů roku${filtered ? ' (filtr)' : ''}.</p>`;
  const monthOptions: [string, string][] = Array.from({ length: 12 }, (_, i) => {
    const m = `${year}-${String(i + 1).padStart(2, '0')}`;
    return [m, formatMonth(m)] as [string, string];
  });
  const filterForm = `<form class="filter-bar" data-autosubmit method="get" action="${b}/${year}#dorovnani">${data.report.asOf !== `${year}-12-31` ? `<input type="hidden" name="k" value="${escape(data.report.asOf)}">` : ''}<label>Měsíc <select name="pm">${options(monthOptions, pick.month || null, 'všechny')}</select></label><label>Text nebo částka <input name="ph" maxlength="100" value="${escape(pick.text)}"></label>${filterSubmit('Filtrovat')}</form>`;
  const linkForm = `<details class="card no-print" id="dorovnani"${filtered || pick.page > 1 ? ' open' : ''}><summary>Navázat dorovnání na skutečný pohyb</summary>${filterForm}${notice}<form method="post" action="${b}/dorovnani" class="stack"><input type="hidden" name="rok" value="${year}"><label>Pohyb rodiny <select name="pohyb" required>${options(candidates, null, 'vyberte')}</select></label><label>Náklad (nepovinné, přiřadí se rovnou) <select name="naklad">${options(unsettledCosts, null, 'později')}</select></label><label>Přiřazená částka (nepovinné) <input name="castka" inputmode="decimal"></label><label>Poznámka <input name="poznamka" maxlength="1000"></label>${reasonField('Dorovnání nákladů opatrovníka')}${submit()}</form><p class="muted">Dorovnání je jen skutečný pohyb; příspěvek, předplatné ani schválený nárok se za proplacení nepovažují. Jeden pohyb lze použít jen jednou.</p></details>`;
  const otherPeriod = r.otherPeriodReimbursements.length
    ? `<ul>${r.otherPeriodReimbursements.map((o) => `<li>${escape(`${formatDate(o.paidOn)}: ${money(o.signedMinor, o.currency)} za náklad ze dne ${formatDate(o.incurredOn)} (${o.purpose})`)}</li>`).join('')}</ul><p class="muted">Tyto částky nejsou výdajem tohoto roku; náklad patří do roku svého vzniku.</p>`
    : '<p class="muted">Žádná.</p>';
  const narratives = data.narratives
    .map(
      (n) =>
        `<section class="guardianship-narrative"><h3>${escape(n.title)}</h3>${n.body
          .split(/\n{2,}/)
          .map((p) => `<p>${escape(p)}</p>`)
          .join(
            '',
          )}<details class="no-print"><summary>Upravit</summary><form method="post" action="${b}/zprava" class="stack"><input type="hidden" name="id" value="${escape(n.id)}"><input type="hidden" name="rok" value="${year}"><label>Nadpis <input name="nadpis" required maxlength="200" value="${escape(n.title)}"></label><label>Text <textarea name="text" required maxlength="20000" rows="8">${escape(n.body)}</textarea></label><label>Pořadí <input type="number" name="poradi" min="0" max="10000" value="${n.sort}"></label>${reasonField('Úprava slovní části')}${submit()}</form>${removeForm(`${b}/zprava/${encodeURIComponent(n.id)}/odebrat`)}</details></section>`,
    )
    .join('');
  const external = r.external.length
    ? `<ul>${r.external.map((e) => `<li>${escape(`${formatDate(e.date)} · ${e.subscription} · ${money(e.amount, e.currency)}`)}</li>`).join('')}</ul><p class="muted">Platby z účtu či karty jiné rodiny za předplatná této rodiny. Nejsou automaticky nákladem opatrovníka ani proplacením; má-li je opatrovník vyúčtovat, zapište je jako náklad.</p>`
    : '<p class="muted">Žádné.</p>';
  const others = r.other.length
    ? `<ul>${r.other.map((o) => `<li>${escape(`${OTHER_LABELS[o.type]}: ${amountsText(o.amounts)} (${o.transactions.length} pohybů)`)}</li>`).join('')}</ul>`
    : '<p class="muted">Žádné.</p>';
  const months = `<div class="table-wrap"><table><thead><tr><th>Měsíc</th><th class="num">Příjmy</th><th class="num">Výdaje</th></tr></thead><tbody>${r.months
    .map(
      (m) =>
        `<tr><td>${escape(formatMonth(m.month))}${m.closed ? '' : ' (neuzavřený)'}</td><td class="num">${escape(amountsText(m.income))}</td><td class="num">${escape(amountsText(m.expense))}</td></tr>`,
    )
    .join('')}</tbody></table></div>`;
  return `<div class="guardianship-report"><p class="no-print"><a href="${b}">← ${TITLE}</a></p>
    <h1>Podklad k ročnímu vyúčtování opatrovnictví – ${year}</h1>
    ${callout('warning', `<p><strong>${escape(DRAFT_NOTICE)}</strong></p>`)}
    <p>${settings.ward_label ? `Opatrovanec: ${escape(settings.ward_label)}. ` : ''}${settings.case_ref ? `Spisová značka: ${escape(settings.case_ref)}. ` : ''}Období ${escape(formatDate(r.period.from))} – ${escape(formatDate(r.period.to))}; stav podkladů k ${escape(formatDate(r.asOf))}; sestaveno ${escape(formatDate(data.today))}.</p>
    ${status}
    <form class="filter-bar" data-autosubmit method="get"><label>Stav k datu <input type="date" name="k" value="${escape(r.asOf)}" min="${year}-01-01" max="${year}-12-31"></label>${filterSubmit('Zobrazit')}</form>
    <p class="no-print"><a href="${b}/${year}/export.csv?k=${escape(r.asOf)}">Stáhnout CSV</a> · Tisk přes prohlížeč (Ctrl+P); formuláře se netisknou.</p>
    <h2>Poznámky k úplnosti</h2>${gaps}
    <h2>Zůstatky a kontrola návaznosti</h2><p class="muted">Zůstatky jen z výpisů. Počáteční a konečný zůstatek s pohyby účtu musí dát rozdíl nula; jinak výpis nebo pohyby chybí.</p>${accountsSection(r)}
    <h2>Příjmy</h2>${linesTable(scope, data, r.income)}<p>Celkem: <strong>${escape(amountsText(r.totals.income))}</strong></p>
    <h2>Výdaje</h2>${linesTable(scope, data, r.expense)}<p>Celkem: <strong>${escape(amountsText(r.totals.expense))}</strong></p>
    <p class="muted">Výdaje kladně (vratky je snižují). Náklad hrazený opatrovníkem patří do roku vzniku; dorovnání ho nezapočítá znovu. Měny se nesčítají.</p>
    <h2>Po měsících</h2>${months}
    <h2>Mimo příjmy a výdaje</h2><p>Vlastní převody mezi účty rodiny (vyloučené): ${r.transfers.count} pohybů, ${escape(amountsText(r.transfers.amounts))}.</p>${others}
    <h2>Náklady hrazené opatrovníkem</h2>${costs}<details class="card no-print"><summary>Nový náklad</summary>${costForm(scope, data, null, year)}<p class="muted">Odhad ani schválený nárok není platba. Cestovní náhrady jen doloženou schválenou částkou se zdrojem, nikoli sazbou z tabulky.</p></details>
    <h2>Dorovnání skutečnými pohyby</h2>${settlements}${linkForm}
    <h3>Proplacení nákladů z jiných let</h3>${otherPeriod}
    <h2>Platby z účtu či karty jiné rodiny</h2>${external}
    <h2>Slovní část</h2><p class="muted">Texty doplňuje jen vlastník; aplikace z pohybů nic neodvozuje (ani zdravotní či osobní údaje).</p>${narratives || '<p class="muted">Zatím nevyplněno.</p>'}
    <details class="card no-print"><summary>Nový oddíl slovní části</summary><form method="post" action="${b}/zprava" class="stack"><input type="hidden" name="rok" value="${year}"><label>Nadpis <input name="nadpis" required maxlength="200"></label><label>Text <textarea name="text" required maxlength="20000" rows="8"></textarea></label><label>Pořadí <input type="number" name="poradi" min="0" max="10000" value="0"></label>${reasonField('Slovní část zprávy')}${submit()}</form></details>
    <p class="muted">${escape(DRAFT_NOTICE)}</p></div>`;
}

function configPage(scope: TenantScope, config: Config, today: string): string {
  const b = base(scope);
  const s = config.settings;
  const settingsForm = `<form method="post" action="${b}/nastaveni" class="stack"><label><input type="checkbox" name="zapnuto" value="1"${s?.enabled ? ' checked' : ''}> Opatrovnictví v této domácnosti zapnuto</label><label>Označení opatrovance pro tisk (nepovinné) <input name="oznaceni" maxlength="200" value="${escape(s?.ward_label ?? '')}"></label><label>Spisová značka (nepovinné) <input name="znacka" maxlength="200" value="${escape(s?.case_ref ?? '')}"></label><label>Poznámka <input name="poznamka" maxlength="1000" value="${escape(s?.note ?? '')}"></label>${reasonField('Nastavení opatrovnictví')}${submit()}</form>`;
  if (!s?.enabled)
    return `${pageHeader(TITLE, 'Podklad k ročnímu vyúčtování pro soud z doložených údajů této domácnosti. Jen pro vlastníka; jiná rodina se nezpřístupní.')}${callout('info', '<p>Opatrovnictví zatím není zapnuté. Zapnutí je změna ke schválení.</p>')}${settingsForm}`;
  const year = Number(today.slice(0, 4));
  const years = [year, year - 1, year - 2]
    .map((y) => `<a href="${b}/${y}">Podklad za rok ${y}</a>`)
    .join('');
  const lineName = new Map(config.lines.map((l) => [l.id, l.name]));
  const mappingOf = new Map(config.mappings.map((m) => [m.category_id, m]));
  const lines = config.lines.length
    ? `<div class="table-wrap"><table><thead><tr><th>Druh</th><th>Řádek</th><th>Pořadí</th><th>Kategorie</th><th></th></tr></thead><tbody>${config.lines
        .map(
          (l) =>
            `<tr><td>${escape(KIND_LABELS[l.kind]!)}</td><td>${escape(l.name)}${l.archived ? ' (archivováno)' : ''}</td><td>${l.sort}</td><td>${escape(
              config.mappings
                .filter((m) => m.line_id === l.id)
                .map(
                  (m) =>
                    config.categories.find((c) => c.id === m.category_id)?.name ?? m.category_id,
                )
                .join(', ') || '–',
            )}</td><td><details><summary>Upravit</summary><form method="post" action="${b}/radky" class="stack"><input type="hidden" name="id" value="${escape(l.id)}"><input type="hidden" name="druh" value="${escape(l.kind)}"><label>Název <input name="nazev" required maxlength="200" value="${escape(l.name)}"></label><label>Pořadí <input type="number" name="poradi" min="0" max="10000" value="${l.sort}"></label><label><input type="checkbox" name="archivovano" value="1"${l.archived ? ' checked' : ''}> Archivováno</label>${reasonField('Úprava řádku podkladu')}${submit()}</form></details></td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '<p class="muted">Zatím žádné řádky.</p>';
  const categories = config.categories.length
    ? `<div class="table-wrap"><table><thead><tr><th>Kategorie</th><th>Druh</th><th>Řádek podkladu</th><th></th></tr></thead><tbody>${config.categories
        .map((c) => {
          const m = mappingOf.get(c.id);
          const choices = config.lines
            .filter((l) => l.kind === c.kind && (!l.archived || l.id === m?.line_id))
            .map((l) => [l.id, l.name] as [string, string]);
          return `<tr><td>${escape(c.name)}</td><td>${escape(KIND_LABELS[c.kind] ?? c.kind)}</td><td>${escape(m ? (lineName.get(m.line_id) ?? '') : 'nezařazeno')}</td><td>${choices.length ? `<form method="post" action="${b}/mapovani" class="inline"><input type="hidden" name="kategorie" value="${escape(c.id)}"><select name="radek" aria-label="Řádek pro ${escape(c.name)}">${options(choices, m?.line_id ?? null)}</select><input type="hidden" name="duvod" value="Mapování kategorie na řádek podkladu">${button('Navrhnout', { variant: 'secondary' })}</form>` : ''}${m ? removeForm(`${b}/mapovani/${encodeURIComponent(m.id)}/odebrat`, 'Zrušit mapování') : ''}</td></tr>`;
        })
        .join('')}</tbody></table></div>`
    : '<p class="muted">Rodina nemá kategorie příjmů ani výdajů.</p>';
  return `${pageHeader(TITLE, `Podklad k ročnímu vyúčtování pro soud z doložených údajů této domácnosti. ${escape(DRAFT_NOTICE)}`)}<nav class="chip-filter gd-years" aria-label="Podklad za rok">${years}</nav>
    <h2>Řádky výstupu</h2><p class="muted">Řádky a mapování kategorií potvrzuje vlastník schválením sady. Nenamapované pohyby jsou v řádku „Nezařazeno“ a podklad je neúplný.</p>${lines}
    <details class="card"><summary>Nový řádek</summary><form method="post" action="${b}/radky" class="stack"><label>Druh <select name="druh">${options(
      [
        ['expense', 'Výdaj'],
        ['income', 'Příjem'],
      ],
      'expense',
    )}</select></label><label>Název <input name="nazev" required maxlength="200"></label><label>Pořadí <input type="number" name="poradi" min="0" max="10000" value="0"></label>${reasonField('Nový řádek podkladu')}${submit()}</form></details>
    <h2>Mapování kategorií</h2>${categories}
    <h2>Nastavení</h2>${settingsForm}`;
}

function csvCell(value: string | number | null): string {
  const s = value === null ? '' : String(value);
  const formula = typeof value === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-\d+(,\d+)?$/.test(s);
  const safe = formula ? `'${s}` : s;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const decimal = (minor: number | null, currency: string) =>
  minor === null ? null : minorInput(minor, currency);

/** CSV pro tabulkový procesor: středník, desetinná čárka, každý řádek se zdroji; obsahuje vše, co stránka. */
export function reportCsv(data: ReportData): string {
  const r = data.report;
  type Cell = string | number | null;
  const rows: Cell[][] = [
    ['oddil', 'polozka', 'mesic', 'mena', 'castka', 'castka_kc', 'zdroje', 'poznamka'],
    ['upozorneni', DRAFT_NOTICE, null, null, null, null, null, null],
    [
      'stav',
      r.complete ? 'úplný' : 'neúplný nebo neověřený',
      null,
      null,
      null,
      null,
      null,
      `k ${formatDate(r.asOf)}; blokujících mezer ${r.gaps.filter((g) => g.blocking).length}`,
    ],
    [
      'hlavicka',
      data.settings?.ward_label ?? null,
      null,
      null,
      null,
      null,
      null,
      `spisová značka ${data.settings?.case_ref ?? '–'}; období ${formatDate(r.period.from)} až ${formatDate(r.period.to)}; sestaveno ${formatDate(data.today)}`,
    ],
  ];
  const kc = (a: Amount) => decimal(a.currency === 'CZK' ? a.amountMinor : a.czkMinor, 'CZK');
  const amountRows = (
    section: string,
    item: string | null,
    month: string | null,
    amounts: Amount[],
    refs: string[],
    note: string | null,
  ) => {
    for (const a of amounts)
      rows.push([
        section,
        item,
        month,
        a.currency,
        decimal(a.amountMinor, a.currency),
        kc(a),
        refs.join(' '),
        note,
      ]);
  };
  for (const g of r.gaps)
    rows.push([
      g.blocking ? 'mezera' : 'informace',
      g.code,
      null,
      null,
      null,
      null,
      g.refs.join(' '),
      g.message,
    ]);
  const balanceRow = (label: string, name: string, b: Balance, currency: string) =>
    rows.push([
      label,
      name,
      b.date,
      currency,
      decimal(b.amountMinor, currency),
      null,
      b.statementIds.join(' '),
      BALANCE_LABELS[b.state],
    ]);
  for (const a of r.accounts) {
    balanceRow('pocatecni_zustatek', a.name, a.opening, a.currency);
    balanceRow('konecny_zustatek', a.name, a.closing, a.currency);
    rows.push([
      'navaznost',
      a.name,
      null,
      a.currency,
      decimal(a.continuity.movementsMinor, a.currency),
      null,
      null,
      `${CONTINUITY_LABELS[a.continuity.state]}; rozdíl ${a.continuity.differenceMinor === null ? 'neznámý' : decimal(a.continuity.differenceMinor, a.currency)}`,
    ]);
    for (const m of a.months)
      rows.push([
        'navaznost_mesic',
        a.name,
        m.month,
        a.currency,
        decimal(m.continuity.movementsMinor, a.currency),
        null,
        [...new Set([...m.opening.statementIds, ...m.closing.statementIds])].join(' '),
        `počáteční ${decimal(m.opening.amountMinor, a.currency) ?? 'neznámý'} (${BALANCE_LABELS[m.opening.state]}); konečný ${decimal(m.closing.amountMinor, a.currency) ?? 'neznámý'} (${BALANCE_LABELS[m.closing.state]}); ${CONTINUITY_LABELS[m.continuity.state]}`,
      ]);
  }
  for (const [section, lines, totals] of [
    ['prijmy', r.income, r.totals.income],
    ['vydaje', r.expense, r.totals.expense],
  ] as const) {
    for (const l of lines) {
      amountRows(section, l.name, null, l.bank, l.transactions, 'z účtů');
      amountRows(section, l.name, null, l.guardian, l.costs, 'hrazeno opatrovníkem');
    }
    amountRows(`${section}_celkem`, null, null, totals, [], null);
  }
  for (const m of r.months) {
    amountRows('mesic_prijmy', null, m.month, m.income, [], null);
    amountRows('mesic_vydaje', null, m.month, m.expense, [], null);
  }
  amountRows(
    'vlastni_prevody_vylouceno',
    null,
    null,
    r.transfers.amounts,
    r.transfers.transactions,
    `${r.transfers.count} pohybů; mimo příjmy a výdaje`,
  );
  for (const o of r.other)
    amountRows(
      'mimo_prijmy_vydaje',
      OTHER_LABELS[o.type] ?? o.type,
      null,
      o.amounts,
      o.transactions,
      `${o.transactions.length} pohybů; mimo příjmy a výdaje`,
    );
  for (const c of r.costs) {
    const line = data.lines.find((l) => l.id === c.line_id)?.name ?? 'bez řádku';
    const doc = c.document_id ? (data.documents.get(c.document_id) ?? c.document_id) : null;
    rows.push([
      'naklad_opatrovnika',
      c.purpose,
      c.incurred_on,
      c.currency,
      decimal(c.amount, c.currency),
      c.currency === 'CZK' ? decimal(c.amount, 'CZK') : null,
      c.id,
      `${c.payer}; ${c.source_ref}${doc ? `; doklad ${doc}` : ''}; řádek ${line}; proplaceno ${decimal(c.reimbursedMinor, c.currency)}, zbývá ${decimal(c.openMinor, c.currency)}, proplaceno později ${decimal(c.reimbursedLaterMinor, c.currency)}`,
    ]);
  }
  for (const [label, amounts] of [
    ['vzniklo', r.costTotals.incurred],
    ['proplaceno', r.costTotals.reimbursed],
    ['zbyva', r.costTotals.open],
    ['proplaceno_pozdeji', r.costTotals.reimbursedLater],
  ] as const)
    amountRows('naklady_celkem', label, null, amounts, [], null);
  for (const s of r.settlements) {
    rows.push([
      'dorovnani',
      s.direction === 'out' ? 'proplacení' : 'vrácení',
      s.paid_on,
      s.currency,
      decimal(s.amount, s.currency),
      null,
      s.transaction_id,
      `nepřiřazeno ${decimal(s.unallocatedMinor, s.currency)}`,
    ]);
    for (const a of s.allocations)
      rows.push([
        'prirazeni',
        a.purpose,
        a.incurredOn,
        s.currency,
        decimal(a.amountMinor, s.currency),
        null,
        `${s.transaction_id} ${a.costId}`,
        a.otherPeriod ? 'náklad z jiného roku' : null,
      ]);
  }
  for (const o of r.otherPeriodReimbursements)
    rows.push([
      'proplaceni_jineho_roku',
      o.purpose,
      o.paidOn,
      o.currency,
      decimal(o.signedMinor, o.currency),
      null,
      o.costId,
      `náklad ze dne ${o.incurredOn}; není výdajem tohoto roku`,
    ]);
  for (const e of r.external)
    rows.push([
      'platba_jine_rodiny',
      e.subscription,
      e.date,
      e.currency,
      decimal(e.amount, e.currency),
      null,
      null,
      'předplatné z účtu či karty jiné rodiny; není automaticky nákladem ani proplacením',
    ]);
  for (const n of data.narratives)
    rows.push(['slovni_cast', n.title, null, null, null, null, null, n.body]);
  return '﻿' + rows.map((row) => row.map(csvCell).join(';')).join('\r\n') + '\r\n';
}

function amountOf(raw: unknown, currency: string): number {
  if (!/^[A-Z]{3}$/.test(currency) || !Intl.supportedValuesOf('currency').includes(currency))
    throw new FormError('Zadejte platnou měnu (ISO kód, např. CZK).');
  return parseMinor(str(raw), currency, 'Částka');
}

function digitsOf(currency: string): number {
  try {
    return (
      new Intl.NumberFormat('cs-CZ', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

export function minorInput(amount: number, currency: string): string {
  const digits = digitsOf(currency);
  const v = BigInt(amount),
    abs = v < 0n ? -v : v,
    sign = v < 0n ? '-' : '';
  if (!digits) return `${sign}${abs}`;
  const scale = 10n ** BigInt(digits);
  return `${sign}${abs / scale},${String(abs % scale).padStart(digits, '0')}`;
}

async function currencyOf(scope: TenantScope, table: string, id: string): Promise<string> {
  const row = await scope
    .prepare(`SELECT currency FROM ${table} WHERE tenant_id = ?1 AND id = ?2`, id)
    .first<{ currency: string }>();
  if (!row) throw new FormError('Návrh odkazuje na neexistující nebo cizí záznam.');
  return row.currency;
}

function yearOf(raw: string): number | null {
  if (!/^\d{4}$/.test(raw)) return null;
  const y = Number(raw);
  return y >= 1900 && y <= 9999 ? y : null;
}

export function guardianshipRoutes() {
  const app = new Hono<AppEnv>();

  const owner = (c: Context<AppEnv>) => {
    const scope = c.get('tenant');
    requireGuardianshipWriter(scope);
    return scope;
  };
  const back = (c: Context<AppEnv>, form?: Record<string, unknown>) => {
    const scope = c.get('tenant');
    const year = form ? yearOf(str(form.rok)) : null;
    return year ? `${base(scope)}/${year}` : base(scope);
  };
  const propose = async (
    c: Context<AppEnv>,
    build: () => GuardianshipOp[] | Promise<GuardianshipOp[]>,
    reason: string,
    backTo: string,
  ) => {
    const scope = owner(c);
    try {
      const id = await proposeGuardianship(
        scope,
        c.get('user').id,
        { reason: reason || 'Úprava opatrovnictví', operations: await build() },
        'ui',
      );
      return c.redirect(changeUrl(scope, id), 303);
    } catch (error) {
      if (error instanceof ToolError || error instanceof FormError)
        return errorPage(c, error.message, backTo);
      throw error;
    }
  };

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    requireGuardianshipOwner(scope);
    const config = await loadConfig(scope);
    return c.html(await tenantPage(c, TITLE, configPage(scope, config, pragueDate())));
  });

  app.post('/nastaveni', async (c) => {
    const form = await c.req.parseBody();
    return propose(
      c,
      () => [
        {
          kind: 'set_settings',
          enabled: str(form.zapnuto) === '1',
          wardLabel: opt(form.oznaceni),
          caseRef: opt(form.znacka),
          note: opt(form.poznamka),
        },
      ],
      str(form.duvod),
      back(c),
    );
  });

  app.post('/radky', async (c) => {
    const form = await c.req.parseBody();
    return propose(
      c,
      () => [
        {
          kind: 'set_line',
          lineId: str(form.id) || crypto.randomUUID(),
          lineKind: str(form.druh) === 'income' ? 'income' : 'expense',
          name: str(form.nazev),
          sort: Number(str(form.poradi) || 0),
          archived: str(form.archivovano) === '1',
        },
      ],
      str(form.duvod),
      back(c),
    );
  });

  app.post('/mapovani', async (c) => {
    const form = await c.req.parseBody();
    const scope = owner(c);
    const config = await loadConfig(scope);
    const existing = config.mappings.find((m) => m.category_id === str(form.kategorie));
    return propose(
      c,
      () => [
        {
          kind: 'map_category',
          mappingId: existing?.id ?? crypto.randomUUID(),
          lineId: str(form.radek),
          categoryId: str(form.kategorie),
        },
      ],
      str(form.duvod),
      back(c),
    );
  });

  app.post('/mapovani/:id/odebrat', async (c) =>
    propose(
      c,
      () => [{ kind: 'unmap_category', mappingId: c.req.param('id') }],
      'Zrušení mapování kategorie',
      back(c),
    ),
  );

  app.post('/naklady', async (c) => {
    const form = await c.req.parseBody();
    return propose(
      c,
      () => {
        const currency = str(form.mena).toUpperCase();
        const date = str(form.datum);
        if (!calendarDate(date)) throw new FormError('Zadejte platné datum nákladu.');
        return [
          {
            kind: 'set_cost',
            costId: str(form.id) || crypto.randomUUID(),
            incurredOn: date,
            purpose: str(form.ucel),
            costKind: str(form.druh) === 'travel' ? 'travel' : 'cost',
            amountMinor: amountOf(form.castka, currency),
            currency,
            payer: str(form.platce),
            payerPersonId: opt(form.osoba),
            sourceRef: str(form.zdroj),
            documentId: opt(form.doklad),
            lineId: opt(form.radek),
            note: opt(form.poznamka),
          },
        ];
      },
      str(form.duvod),
      back(c, form),
    );
  });

  app.post('/naklady/:id/odebrat', async (c) =>
    propose(
      c,
      () => [{ kind: 'remove_cost', costId: c.req.param('id') }],
      'Odebrání nákladu opatrovníka',
      back(c),
    ),
  );

  app.post('/dorovnani', async (c) => {
    const form = await c.req.parseBody();
    const scope = owner(c);
    return propose(
      c,
      async () => {
        const settlementId = crypto.randomUUID();
        const ops: GuardianshipOp[] = [
          {
            kind: 'link_settlement',
            settlementId,
            transactionId: str(form.pohyb),
            note: opt(form.poznamka),
          },
        ];
        if (str(form.naklad)) {
          const currency = await currencyOf(scope, 'transactions', str(form.pohyb));
          ops.push({
            kind: 'allocate',
            allocationId: crypto.randomUUID(),
            settlementId,
            costId: str(form.naklad),
            amountMinor: amountOf(form.castka, currency),
          });
        }
        return ops;
      },
      str(form.duvod),
      back(c, form),
    );
  });

  app.post('/dorovnani/:id/odebrat', async (c) =>
    propose(
      c,
      () => [{ kind: 'unlink_settlement', settlementId: c.req.param('id') }],
      'Odebrání dorovnání',
      back(c),
    ),
  );

  app.post('/prirazeni', async (c) => {
    const form = await c.req.parseBody();
    const scope = owner(c);
    return propose(
      c,
      async () => [
        {
          kind: 'allocate',
          allocationId: crypto.randomUUID(),
          settlementId: str(form.dorovnani),
          costId: str(form.naklad),
          amountMinor: amountOf(
            form.castka,
            await currencyOf(scope, 'guardianship_settlements', str(form.dorovnani)),
          ),
        },
      ],
      str(form.duvod),
      back(c, form),
    );
  });

  app.post('/prirazeni/:id/odebrat', async (c) =>
    propose(
      c,
      () => [{ kind: 'unallocate', allocationId: c.req.param('id') }],
      'Odebrání přiřazení dorovnání',
      back(c),
    ),
  );

  app.post('/zprava', async (c) => {
    const form = await c.req.parseBody();
    return propose(
      c,
      () => {
        const year = yearOf(str(form.rok));
        if (!year) throw new FormError('Neplatný rok.');
        return [
          {
            kind: 'set_narrative',
            narrativeId: str(form.id) || crypto.randomUUID(),
            year,
            title: str(form.nadpis),
            body: str(form.text),
            sort: Number(str(form.poradi) || 0),
          },
        ];
      },
      str(form.duvod),
      back(c, form),
    );
  });

  app.post('/zprava/:id/odebrat', async (c) =>
    propose(
      c,
      () => [{ kind: 'remove_narrative', narrativeId: c.req.param('id') }],
      'Odebrání slovní části',
      back(c),
    ),
  );

  const report = async (c: Context<AppEnv>) => {
    const scope = c.get('tenant');
    requireGuardianshipOwner(scope);
    const year = yearOf(c.req.param('rok') ?? '');
    if (!year) return c.notFound();
    const config = await loadConfig(scope);
    if (!config.settings?.enabled) return c.redirect(base(scope), 303);
    const today = pragueDate();
    const requested = c.req.query('k');
    const asOf = resolveAsOf(
      year,
      today,
      requested && calendarDate(requested) && requested >= `${year}-01-01` ? requested : null,
    );
    if (!asOf) return null;
    return { scope, year, data: await loadReport(scope, year, asOf, today) };
  };

  app.get('/:rok/export.csv', async (c) => {
    const result = await report(c);
    if (!result) return c.text('Rok ještě nezačal.', 404);
    if (result instanceof Response) return result;
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header(
      'Content-Disposition',
      `attachment; filename="opatrovnictvi-${result.year}-k-${result.data.report.asOf}.csv"`,
    );
    c.header('Cache-Control', 'no-store');
    return c.body(reportCsv(result.data));
  });

  app.get('/:rok', async (c) => {
    const result = await report(c);
    if (!result)
      return c.html(await tenantPage(c, TITLE, `<h1>${TITLE}</h1><p>Rok ještě nezačal.</p>`), 404);
    if (result instanceof Response) return result;
    return c.html(
      await tenantPage(
        c,
        `${TITLE} ${result.year}`,
        reportPage(result.scope, result.data, result.year, {
          month: /^\d{4}-\d{2}$/.test(c.req.query('pm') ?? '') ? c.req.query('pm')! : '',
          text: (c.req.query('ph') ?? '').slice(0, 100),
          page: Math.max(1, Math.min(10_000, Math.floor(Number(c.req.query('ps')) || 1))),
        }),
      ),
    );
  });

  return app;
}
