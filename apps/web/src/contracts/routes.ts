import { filterSubmit } from '../filter-panel';
import { Hono, type Context } from 'hono';
import { investmentMoney } from '../investments/money';
import { escape, formatDate, tenantPage } from '../layout';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { FormError, parseMinor } from '../networth/routes';
import { pragueDate } from '../recurrence/run';
import { TenantAccessError, type TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip, linkButton, pageHeader, sectionCard } from '../ui';
import {
  addDays,
  addMonths,
  CONTRACT_KINDS,
  dayDiff,
  FREQUENCIES,
  MAX_WINDOW_DAYS,
  NOTICE_UNITS,
  TERM_KINDS,
  type Contract,
  type ContractEvent,
} from './compute';
import { proposeContractMatches, proposeContracts } from './domain';
import {
  BASIS_LABELS,
  contractView,
  deadlinesOverview,
  EVENT_LABELS,
  FREQUENCY_LABELS,
  KIND_LABELS,
  loadContractData,
  paymentsView,
  reconcileAll,
  TERM_LABELS,
  type ContractData,
} from './read';
import type { ContractOp } from './schema';

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const opt = (v: unknown) => str(v) || null;
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/smlouvy`;
const changeUrl = (scope: TenantScope, id: string) =>
  `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}`;
const money = (amount: number | null, currency: string) =>
  amount === null ? 'neznámá' : escape(investmentMoney(amount, currency));
const UNIT_LABELS = { days: 'dny', weeks: 'týdny', months: 'kalendářní měsíce' } as const;

const HELP =
  '<p>Evidence smluv a pojistek se zdrojem údajů. Výročí se dopočítá z výročního dne po celých kalendářních měsících (chybějící den v kratším měsíci = jeho poslední den, 29. 2. v nepřestupném roce = 28. 2.). Poslední den pro výpověď je odhad: konec období minus výpovědní lhůta (kalendářní měsíce se nepřevádějí na dny). Potvrzený termín ze smlouvy má vždy přednost.</p><p>Termíny jsou jen podklad, ne právní závěr; rozhoduje znění smlouvy. Aplikace nic neodesílá poskytovatelům.</p><p>Úhrady se párují jen se skutečnými pohyby; chybějící úhrada znamená, že ji importované pohyby neobsahují.</p>';

async function errorPage(c: Context<AppEnv>, message: string, back: string) {
  return c.html(
    await tenantPage(
      c,
      'Smlouvy a pojistky',
      `<h1>Návrh nelze vytvořit</h1>${callout('error', `<p>${escape(message)}</p>`, true)}<p><a href="${escape(back)}">← Zpět</a></p>`,
    ),
    400,
  );
}

const reasonField = (value: string) =>
  `<label>Důvod změny <input name="duvod" required maxlength="1000" value="${escape(value)}"></label>`;

function options(
  values: readonly string[],
  labels: Record<string, string>,
  selected: string | null,
  empty?: string,
) {
  return (
    (empty !== undefined ? `<option value="">${escape(empty)}</option>` : '') +
    values
      .map(
        (v) =>
          `<option value="${v}"${v === selected ? ' selected' : ''}>${escape(labels[v] ?? v)}</option>`,
      )
      .join('')
  );
}

function contractFields(data: ContractData, c: Contract | null): string {
  const v = (x: string | number | null | undefined) =>
    escape(x === null || x === undefined ? '' : String(x));
  const persons = [...data.names.persons.entries()]
    .map(
      ([id, name]) =>
        `<option value="${escape(id)}"${id === c?.person_id ? ' selected' : ''}>${escape(name)}</option>`,
    )
    .join('');
  return (
    `<label>Název <input name="nazev" required maxlength="200" value="${v(c?.name)}"></label>` +
    `<label>Druh <select name="druh">${options(CONTRACT_KINDS, KIND_LABELS, c?.kind ?? 'insurance')}</select></label>` +
    `<label>Poskytovatel <input name="poskytovatel" required maxlength="200" value="${v(c?.provider)}"></label>` +
    `<label>Číslo smlouvy / pojistky <input name="cislo" maxlength="100" value="${v(c?.contract_identifier)}"></label>` +
    `<label>Osoba <select name="osoba"><option value="">nikdo konkrétní</option>${persons}</select></label>` +
    `<label>Měna <input name="mena" required maxlength="3" pattern="[A-Z]{3}" value="${v(c?.currency ?? 'CZK')}"></label>` +
    `<label>Zdroj údajů (např. pojistná smlouva ze dne…) <input name="zdroj" required maxlength="500" value="${v(c?.source_ref)}"></label>` +
    `<fieldset><legend>Platnost a výročí</legend>` +
    `<label>Platnost od <input type="date" name="od" value="${v(c?.valid_from)}"></label>` +
    `<label>Platnost do <input type="date" name="do" value="${v(c?.valid_to)}"></label>` +
    `<label>Trvání <select name="trvani">${options(TERM_KINDS, TERM_LABELS, c?.term_kind ?? null, 'neznámé')}</select></label>` +
    `<label>Smluvní období v kalendářních měsících <input type="number" name="obdobi" min="1" max="120" value="${v(c?.period_months)}"></label>` +
    `<label>Výroční den (prázdné = začátek platnosti) <input type="date" name="vyroci" value="${v(c?.anniversary_on)}"></label>` +
    `<label>Výpovědní lhůta <input type="number" name="lhuta" min="1" max="3650" value="${v(c?.notice_value)}"></label>` +
    `<label>Jednotka lhůty <select name="jednotka">${options(NOTICE_UNITS, UNIT_LABELS, c?.notice_unit ?? null, 'neznámá')}</select></label>` +
    `</fieldset><fieldset><legend>Platby</legend>` +
    `<label>Frekvence <select name="frekvence">${options(FREQUENCIES, FREQUENCY_LABELS, c?.payment_frequency ?? null, 'neznámá')}</select></label>` +
    `<label>První splatnost <input type="date" name="splatnost" value="${v(c?.payment_anchor_on)}"></label>` +
    `<label>Protiúčet příjemce <input name="protiucet" maxlength="100" value="${v(c?.payment_counterparty_account)}"></label>` +
    `<label>Variabilní symbol <input name="vs" inputmode="numeric" pattern="[0-9]{1,10}" maxlength="10" value="${v(c?.payment_vs)}"></label>` +
    `<label>Název příjemce v pohybech <input name="prijemce" maxlength="200" value="${v(c?.payment_counterparty_name)}"></label>` +
    `</fieldset>` +
    `<label>Doklad (ID schváleného dokladu, nepovinné) <input name="doklad" maxlength="160" value="${v(c?.document_id)}"></label>` +
    `<label>Poznámka <input name="poznamka" maxlength="1000" value="${v(c?.note)}"></label>`
  );
}

function optInt(raw: unknown, label: string): number | null {
  if (!str(raw)) return null;
  const n = Number(str(raw));
  if (!Number.isInteger(n)) throw new FormError(`${label}: zadejte celé číslo.`);
  return n;
}

function contractOp(form: Record<string, unknown>, id: string): ContractOp {
  const pickEnum = <T extends string>(values: readonly T[], raw: unknown): T | null =>
    values.includes(str(raw) as T) ? (str(raw) as T) : null;
  return {
    kind: 'set_contract',
    contractId: id,
    name: str(form.nazev),
    contractKind: pickEnum(CONTRACT_KINDS, form.druh) ?? 'other',
    provider: str(form.poskytovatel),
    contractIdentifier: opt(form.cislo),
    personId: opt(form.osoba),
    currency: str(form.mena).toUpperCase(),
    paymentFrequency: pickEnum(FREQUENCIES, form.frekvence),
    paymentAnchorOn: opt(form.splatnost),
    paymentCounterpartyAccount: opt(form.protiucet),
    paymentCounterpartyName: opt(form.prijemce),
    paymentVs: opt(form.vs),
    validFrom: opt(form.od),
    validTo: opt(form.do),
    termKind: pickEnum(TERM_KINDS, form.trvani),
    periodMonths: optInt(form.obdobi, 'Smluvní období'),
    anniversaryOn: opt(form.vyroci),
    noticeValue: optInt(form.lhuta, 'Výpovědní lhůta'),
    noticeUnit: pickEnum(NOTICE_UNITS, form.jednotka),
    sourceRef: str(form.zdroj),
    documentId: opt(form.doklad),
    note: opt(form.poznamka),
  };
}

function eventRows(
  events: (ContractEvent & { contractName?: string })[],
  scope: TenantScope,
  withName: boolean,
) {
  if (!events.length) return '<p class="muted">V období žádný termín.</p>';
  return `<div class="table-wrap"><table><thead><tr><th>Datum</th>${withName ? '<th>Smlouva</th>' : ''}<th>Termín</th><th>Podklad</th></tr></thead><tbody>${events
    .map(
      (e) =>
        `<tr><td>${escape(formatDate(e.date))}</td>${withName ? `<td><a href="${base(scope)}/${encodeURIComponent(e.contractId)}">${escape(e.contractName ?? '')}</a></td>` : ''}<td>${escape(EVENT_LABELS[e.kind])}${e.kind === 'notice_deadline' && e.termEnd ? ` <span class="muted">(ke konci období ${escape(formatDate(e.termEnd))})</span>` : ''}</td><td><strong>${escape(BASIS_LABELS[e.basis])}</strong> – ${escape(e.explanation)} <span class="muted">Zdroj: ${escape(e.sourceRef)}</span></td></tr>`,
    )
    .join('')}</tbody></table></div>`;
}

export function contractRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('contracts', 'read');
    await next();
  });
  app.onError((e, c) => {
    if (e instanceof TenantAccessError) return c.text('Přístup odepřen', 403);
    if (e instanceof RangeError)
      return c.html(
        '<h1>Smlouvy nelze bezpečně zobrazit</h1><p>Některé částky nelze bezpečně zobrazit v celých nejmenších jednotkách.</p>',
        422,
      );
    throw e;
  });

  const owner = (c: Context<AppEnv>) => {
    const scope = c.get('tenant');
    if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
    scope.require('contracts', 'write');
    return scope;
  };
  const propose = async (
    c: Context<AppEnv>,
    build: () => ContractOp[] | Promise<string>,
    reason: string,
    back: string,
  ) => {
    const scope = owner(c);
    try {
      const built = build();
      const id =
        typeof (built as Promise<string>).then === 'function'
          ? await (built as Promise<string>)
          : await proposeContracts(
              scope,
              c.get('user').id,
              { reason: reason || 'Úprava smluv', operations: built as ContractOp[] },
              'ui',
            );
      return c.redirect(changeUrl(scope, id), 303);
    } catch (error) {
      if (error instanceof ToolError || error instanceof FormError)
        return errorPage(c, error.message, back);
      throw error;
    }
  };

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const today = pragueDate();
    const days = Math.min(730, Math.max(1, Number(c.req.query('dni')) || 90));
    const from = addMonths(today, -12);
    const data = await loadContractData(scope, { from, to: today });
    const overview = deadlinesOverview(data, today, addDays(today, days));
    const isOwner = scope.membership.role === 'owner';
    const list = data.contracts.length
      ? `<div class="table-wrap"><table><thead><tr><th>Smlouva</th><th>Poskytovatel</th><th>Číslo</th><th class="num">Platba</th><th>Trvání</th><th>Podklady</th></tr></thead><tbody>${data.contracts
          .map((k) => {
            const view = contractView(scope, data, k, today);
            return `<tr><td><a href="${base(scope)}/${encodeURIComponent(k.id)}">${escape(k.name)}</a> <span class="muted">(${escape(KIND_LABELS[k.kind])}${view.ended ? ', skončila' : ''})</span></td><td>${escape(k.provider)}</td><td>${escape(k.contract_identifier ?? '–')}</td><td class="num">${view.currentAmount ? `${money(view.currentAmount.amountMinor, k.currency)} ${escape(k.payment_frequency ? FREQUENCY_LABELS[k.payment_frequency] : 'frekvence neznámá')}` : 'neznámá'}</td><td>${escape(k.term_kind ? TERM_LABELS[k.term_kind] : 'neznámé')}${view.notice ? `, výpověď ${escape(view.notice.text)}` : ''}</td><td>${view.complete ? 'úplné' : `<span class="error-text">neúplné: ${escape(view.gaps.map((g) => g.text).join('; '))}</span>`}</td></tr>`;
          })
          .join('')}</tbody></table></div>`
      : '<p class="muted">Žádná smlouva ani pojistka.</p>';
    let review = '';
    if (data.bank) {
      const issues = reconcileAll(data, from, today, today).flatMap((r) =>
        paymentsView(data, r, '')
          .periods.filter((p) => p.needsReview)
          .map((p) => ({ contract: data.contracts.find((k) => k.id === r.contractId)!, p })),
      );
      review =
        (issues.length
          ? `<ul class="plain">${issues.map(({ contract, p }) => `<li><a href="${base(scope)}/${encodeURIComponent(contract.id)}">${escape(contract.name)}</a> – splatnost ${escape(formatDate(p.dueOn))}: ${escape(p.stateText)}${p.differenceMinor !== null ? ` (rozdíl ${money(p.differenceMinor, contract.currency)})` : ''}</li>`).join('')}</ul>`
          : '<p class="muted">Nic ke kontrole.</p>') +
        (isOwner
          ? `<form method="post" action="${base(scope)}/parovani">${button('Navrhnout spárování jednoznačných úhrad', { variant: 'secondary', icon: 'link' })}</form>`
          : '');
    }
    const body =
      `<div class="contracts reports">` +
      pageHeader(
        `Smlouvy a pojistky ${infoTip('smlouvy', HELP, 'Jak se termíny počítají')}`,
        'Termíny výročí, výpovědních lhůt a fixací. Jen podklad z evidence, ne právní závěr.',
        isOwner ? linkButton('Nová smlouva', '#nova-smlouva', { icon: 'plus' }) : '',
      ) +
      sectionCard(
        'sekce-terminy',
        'Nadcházející termíny',
        `<form class="filter-bar" data-autosubmit method="get"><label>Na dní <input type="number" name="dni" min="1" max="730" value="${days}"></label>${filterSubmit('Zobrazit')}</form>` +
          `<p>Období ${escape(formatDate(overview.period.from))} – ${escape(formatDate(overview.period.to))}.</p>` +
          eventRows(overview.events, scope, true) +
          (overview.complete
            ? ''
            : callout(
                'warning',
                `<p>Některé smlouvy nemají podklady pro termíny: ${overview.incomplete.map((i) => `${escape(i.name)} (${escape(i.gaps.map((g) => g.text).join('; '))})`).join(', ')}.</p>`,
              )) +
          `<p class="muted">${escape(overview.note)}</p>`,
      ) +
      sectionCard('sekce-smlouvy', 'Smlouvy', list) +
      (review
        ? sectionCard('sekce-uhrady', 'Úhrady ke kontrole (posledních 12 měsíců)', review)
        : '') +
      (isOwner
        ? `<details class="card" id="nova-smlouva"><summary>Nová smlouva nebo pojistka</summary><form method="post" action="${base(scope)}" class="stack">${contractFields(data, null)}${reasonField('Nová smlouva')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>`
        : '') +
      '</div>';
    return c.html(await tenantPage(c, 'Smlouvy a pojistky', body));
  });

  app.post('/', async (c) => {
    const form = await c.req.parseBody();
    return propose(
      c,
      () => [contractOp(form, crypto.randomUUID())],
      str(form.duvod),
      base(c.get('tenant')),
    );
  });

  app.post('/parovani', async (c) => {
    const scope = c.get('tenant');
    const today = pragueDate();
    return propose(
      c,
      () =>
        proposeContractMatches(
          scope,
          c.get('user').id,
          { from: addMonths(today, -12), to: today, today },
          'ui',
        ),
      '',
      base(scope),
    );
  });

  app.get('/:id', async (c) => {
    const scope = c.get('tenant');
    const today = pragueDate();
    const qFrom = c.req.query('od');
    const qTo = c.req.query('do');
    const to = qTo && calendarDate(qTo) ? qTo : today;
    const from =
      qFrom && calendarDate(qFrom) && qFrom <= to && dayDiff(qFrom, to) <= MAX_WINDOW_DAYS
        ? qFrom
        : addMonths(to, -12);
    const data = await loadContractData(scope, { from, to });
    const k = data.contracts.find((x) => x.id === c.req.param('id'));
    if (!k) return c.notFound();
    const view = contractView(scope, data, k, today);
    const isOwner = scope.membership.role === 'owner';
    const back = `${base(scope)}/${encodeURIComponent(k.id)}`;
    const remove = (path: string) =>
      isOwner
        ? `<td><form method="post" action="${back}/${path}/odebrat">${button('Odebrat', { variant: 'secondary', icon: 'trash' })}</form></td>`
        : '';
    const doc = (d: { documentId?: string; documentName?: string | null }) =>
      d.documentId
        ? ` · doklad <a href="/t/${encodeURIComponent(scope.tenantId)}/doklady?search=${encodeURIComponent(d.documentName ?? '')}">${escape(d.documentName ?? d.documentId)}</a>`
        : '';
    const facts =
      `<dl class="budget-summary"><dt>Druh</dt><dd>${escape(KIND_LABELS[k.kind])}</dd><dt>Poskytovatel</dt><dd>${escape(k.provider)}</dd>` +
      `<dt>Číslo smlouvy / pojistky</dt><dd>${escape(k.contract_identifier ?? 'neuvedeno')}</dd>` +
      `<dt>Osoba</dt><dd>${escape(view.personName ?? 'nikdo konkrétní')}</dd>` +
      `<dt>Platnost</dt><dd>${escape(formatDate(k.valid_from) || 'neznámý začátek')} – ${escape(formatDate(k.valid_to) || (k.term_kind === 'fixed' ? '' : 'bez konce'))}</dd>` +
      `<dt>Trvání</dt><dd>${escape(k.term_kind ? TERM_LABELS[k.term_kind] : 'neznámé')}${k.period_months ? `, období ${k.period_months} měs.` : ''}${k.anniversary_on ? `, výroční den ${escape(formatDate(k.anniversary_on))}` : ''}</dd>` +
      `<dt>Výpovědní lhůta</dt><dd>${view.notice ? escape(view.notice.text) : 'neznámá'}</dd>` +
      `<dt>Platba</dt><dd>${view.currentAmount ? `${money(view.currentAmount.amountMinor, k.currency)} od ${escape(formatDate(view.currentAmount.validFrom))}` : 'částka neznámá'}, ${escape(k.payment_frequency ? FREQUENCY_LABELS[k.payment_frequency] : 'frekvence neznámá')}${k.payment_anchor_on ? `, první splatnost ${escape(formatDate(k.payment_anchor_on))}` : ''}</dd>` +
      (data.bank
        ? `<dt>Párování úhrad</dt><dd>${[k.payment_counterparty_account && `protiúčet ${escape(k.payment_counterparty_account)}`, k.payment_vs && `VS ${escape(k.payment_vs)}`, k.payment_counterparty_name && `příjemce ${escape(k.payment_counterparty_name)}`].filter(Boolean).join(', ') || 'bez klíčů'}</dd>`
        : '') +
      `<dt>Zdroj</dt><dd>${escape(k.source_ref)}${doc(view)}</dd>` +
      (k.note ? `<dt>Poznámka</dt><dd>${escape(k.note)}</dd>` : '') +
      `</dl>` +
      (view.complete
        ? ''
        : callout(
            'warning',
            `<p>Neúplné podklady: ${escape(view.gaps.map((g) => g.text).join('; '))}. Neznámé údaje se nepočítají jako nula.</p>`,
          ));
    const amounts =
      `<h2>Částky platby</h2>` +
      (view.amounts.length
        ? `<div class="table-wrap"><table><thead><tr><th>Platí od</th><th class="num">Částka</th><th>Zdroj</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${view.amounts.map((a) => `<tr><td>${escape(formatDate(a.validFrom))}</td><td class="num">${money(a.amountMinor, k.currency)}</td><td>${escape(a.sourceRef)}${doc(a)}</td>${remove(`castky/${encodeURIComponent(a.id)}`)}</tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">Částka není evidovaná (neznámá).</p>') +
      (isOwner
        ? `<details class="card"><summary>Přidat částku od data</summary><form method="post" action="${back}/castky" class="stack"><label>Platí od <input type="date" name="od" required></label><label>Částka jedné platby (${escape(k.currency)}) <input name="castka" required inputmode="decimal"></label><label>Zdroj <input name="zdroj" required maxlength="500"></label><label>Doklad (ID, nepovinné) <input name="doklad" maxlength="160"></label>${reasonField('Částka platby smlouvy')}${button('Navrhnout ke schválení', { icon: 'save' })}</form></details>`
        : '');
    const confirmed =
      `<h2>Potvrzené termíny ze smlouvy</h2>` +
      (view.confirmedDeadlines.length
        ? `<div class="table-wrap"><table><thead><tr><th>Konec období</th><th>Poslední den pro výpověď</th><th>Zdroj</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${view.confirmedDeadlines.map((d) => `<tr><td>${escape(formatDate(d.termEndOn))}</td><td>${escape(formatDate(d.noticeDeadlineOn) || 'neuveden')}</td><td>${escape(d.sourceRef)}${doc(d)}</td>${remove(`terminy/${encodeURIComponent(d.id)}`)}</tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">Žádný potvrzený termín; termíny níže jsou dopočtené nebo odhadnuté.</p>') +
      (isOwner
        ? `<details class="card"><summary>Přidat potvrzený termín</summary><form method="post" action="${back}/terminy" class="stack"><label>Konec období <input type="date" name="konec" required></label><label>Poslední den pro výpověď (nepovinné) <input type="date" name="vypoved"></label><label>Zdroj (smlouva, dopis poskytovatele) <input name="zdroj" required maxlength="500"></label><label>Doklad (ID, nepovinné) <input name="doklad" maxlength="160"></label>${reasonField('Potvrzený termín smlouvy')}${button('Navrhnout ke schválení', { icon: 'save' })}</form></details>`
        : '');
    const events = deadlinesOverview({ ...data, contracts: [k] }, today, addMonths(today, 12));
    let payments = '';
    if (data.bank) {
      const r = reconcileAll(data, from, to, today).find((x) => x.contractId === k.id)!;
      const pv = paymentsView(data, r, k.currency);
      const txText = (t: {
        bookedAt?: string;
        amountMinor?: number;
        counterpartyName?: string | null;
        accountName?: string | null;
      }) =>
        `${escape(formatDate(t.bookedAt))} · ${t.amountMinor !== undefined ? money(t.amountMinor, k.currency) : ''} · ${escape(t.counterpartyName ?? 'neuvedená protistrana')} · ${escape(t.accountName ?? '')}`;
      payments =
        `<h2>Úhrady</h2><form class="filter-bar" data-autosubmit method="get"><label>Od <input type="date" name="od" value="${escape(from)}"></label><label>Do <input type="date" name="do" value="${escape(to)}"></label>${filterSubmit('Zobrazit')}</form>` +
        (pv.scheduleKnown
          ? ''
          : callout(
              'warning',
              '<p>Rozvrh plateb není známý (chybí frekvence nebo první splatnost); níže jsou jen evidované úhrady.</p>',
            )) +
        (pv.periods.length
          ? `<div class="table-wrap"><table><thead><tr><th>Splatnost</th><th class="num">Očekáváno</th><th>Stav</th><th>Pohyb</th></tr></thead><tbody>${pv.periods
              .map(
                (p) =>
                  `<tr><td>${escape(formatDate(p.dueOn))}${p.offSchedule ? ' <span class="muted">(mimo rozvrh)</span>' : ''}</td><td class="num">${money(p.expectedMinor, k.currency)}</td><td>${p.needsReview ? `<span class="error-text">${escape(p.stateText)}</span>` : escape(p.stateText)}${p.differenceMinor !== null ? ` (rozdíl ${money(p.differenceMinor, k.currency)})` : ''}</td><td>${
                    p.payment
                      ? `${txText(p.payment)}${isOwner ? `<form method="post" action="${back}/uhrady/${encodeURIComponent(p.payment.paymentId)}/odebrat">${button('Odebrat vazbu', { variant: 'secondary', icon: 'trash' })}</form>` : ''}`
                      : p.candidates
                          .map(
                            (cand) =>
                              `<div>${txText(cand)}${cand.exactAmount ? '' : ' <span class="muted">(jiná částka)</span>'}${cand.alsoFitsElsewhere ? ' <span class="muted">(sedí i jinde)</span>' : ''}${isOwner ? `<form method="post" action="${back}/uhrady"><input type="hidden" name="pohyb" value="${escape(cand.transactionId)}"><input type="hidden" name="splatnost" value="${escape(p.dueOn)}">${button('Navrhnout jako úhradu', { variant: 'secondary', icon: 'link' })}</form>` : ''}</div>`,
                          )
                          .join('') || '–'
                  }</td></tr>`,
              )
              .join('')}</tbody></table></div>`
          : '<p class="muted">V období žádná splatnost.</p>') +
        (isOwner
          ? `<form method="post" action="${back}/parovani"><input type="hidden" name="od" value="${escape(from)}"><input type="hidden" name="do" value="${escape(to)}">${button('Navrhnout spárování jednoznačných úhrad', { variant: 'secondary', icon: 'link' })}</form>`
          : '');
    }
    const edit = isOwner
      ? `<details class="card"><summary>Upravit smlouvu</summary><form method="post" action="${back}" class="stack">${contractFields(data, k)}${reasonField('Úprava smlouvy')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>`
      : '';
    const body =
      `<div class="contracts reports"><p><a href="${base(scope)}">← Smlouvy a pojistky</a></p><h1>${escape(k.name)}</h1>` +
      facts +
      `<h2>Termíny na 12 měsíců</h2>${eventRows(events.events, scope, false)}<p class="muted">${escape(events.note)}</p>` +
      confirmed +
      amounts +
      payments +
      edit +
      '</div>';
    return c.html(await tenantPage(c, k.name, body));
  });

  const contractFor = (c: Context<AppEnv>) =>
    c
      .get('tenant')
      .prepare(
        `SELECT id, currency FROM contracts WHERE tenant_id = ?1 AND id = ?2`,
        c.req.param('id'),
      )
      .first<{ id: string; currency: string }>();
  const backOf = (c: Context<AppEnv>) =>
    `${base(c.get('tenant'))}/${encodeURIComponent(c.req.param('id') ?? '')}`;

  app.post('/:id', async (c) => {
    const form = await c.req.parseBody();
    const k = await contractFor(c);
    if (!k) return c.notFound();
    return propose(c, () => [contractOp(form, k.id)], str(form.duvod), backOf(c));
  });

  app.post('/:id/castky', async (c) => {
    const form = await c.req.parseBody();
    const k = await contractFor(c);
    if (!k) return c.notFound();
    return propose(
      c,
      () => [
        {
          kind: 'set_contract_amount',
          amountId: crypto.randomUUID(),
          contractId: k.id,
          validFrom: str(form.od),
          amountMinor: parseMinor(str(form.castka), k.currency, 'Částka'),
          sourceRef: str(form.zdroj),
          documentId: opt(form.doklad),
        },
      ],
      str(form.duvod),
      backOf(c),
    );
  });

  app.post('/:id/terminy', async (c) => {
    const form = await c.req.parseBody();
    const k = await contractFor(c);
    if (!k) return c.notFound();
    return propose(
      c,
      () => [
        {
          kind: 'set_contract_deadline',
          deadlineId: crypto.randomUUID(),
          contractId: k.id,
          termEndOn: str(form.konec),
          noticeDeadlineOn: opt(form.vypoved),
          sourceRef: str(form.zdroj),
          documentId: opt(form.doklad),
        },
      ],
      str(form.duvod),
      backOf(c),
    );
  });

  app.post('/:id/uhrady', async (c) => {
    const form = await c.req.parseBody();
    const k = await contractFor(c);
    if (!k) return c.notFound();
    return propose(
      c,
      () => [
        {
          kind: 'link_contract_payment',
          paymentId: crypto.randomUUID(),
          contractId: k.id,
          transactionId: str(form.pohyb),
          dueOn: str(form.splatnost),
        },
      ],
      'Úhrada smlouvy skutečným pohybem',
      backOf(c),
    );
  });

  app.post('/:id/parovani', async (c) => {
    const form = await c.req.parseBody();
    const k = await contractFor(c);
    if (!k) return c.notFound();
    const today = pragueDate();
    return propose(
      c,
      () =>
        proposeContractMatches(
          c.get('tenant'),
          c.get('user').id,
          {
            contractIds: [k.id],
            from: str(form.od) || addMonths(today, -12),
            to: str(form.do) || today,
            today,
          },
          'ui',
        ),
      '',
      backOf(c),
    );
  });

  for (const [path, kind, key, reason] of [
    ['castky', 'remove_contract_amount', 'amountId', 'Odebrání chybně evidované částky'],
    ['terminy', 'remove_contract_deadline', 'deadlineId', 'Odebrání chybně potvrzeného termínu'],
    ['uhrady', 'unlink_contract_payment', 'paymentId', 'Odebrání chybné vazby úhrady'],
  ] as const)
    app.post(`/:id/${path}/:rowId/odebrat`, async (c) =>
      propose(c, () => [{ kind, [key]: c.req.param('rowId') } as ContractOp], reason, backOf(c)),
    );

  return app;
}
