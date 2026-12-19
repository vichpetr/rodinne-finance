import { Hono, type Context } from 'hono';
import { ChangeError, revertChangeSet } from '../changes';
import { claimFlash, formResult, toastOf, type Toast } from '../flash';
import { escape, formatDate, page, tenantPage } from '../layout';
import { pragueDate } from '../recurrence/run';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip, linkButton, pageHeader, sectionCard } from '../ui';
import { COVERING_KINDS, RESERVE_MONTHS, type AccountCoverage } from './compute';
import {
  allocationShown,
  confirmComputed,
  createEnvelope,
  editEnvelope,
  ENVELOPE_DESCRIPTIONS,
  EnvelopeError,
  envelopeFailure,
  envelopeState,
  MAX_NAME,
  MAX_NOTE,
  requestSaved,
  setAllocation,
  shownEnvelope,
  STALE,
  type EnvelopeInput,
} from './domain';
import { loadOverview, type AccountView, type Envelope, type EnvelopeView } from './read';
import { amount, basisText, coverageText, KIND_LABELS, planText } from './text';

const UNDOABLE = new Set(['envelope_saved']);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/obalky`;

const COVERAGE_LABELS = {
  none: 'bez přidělení',
  covered: 'kryto doloženým zůstatkem',
  short: 'nedostatečné krytí',
  unknown: 'krytí nejde ověřit',
} as const;

const HELP = `<p>Obálka je virtuální vyčlenění části peněz, které už leží na skutečném účtu rodiny. Nevytváří bankovní převod ani nový pohyb, nemění příjmy a výdaje a do čistého jmění se znovu nezapočítává – peníze jsou dál jen zůstatkem účtu.</p><p>Jeden účet může krýt více obálek. Součet přidělení se porovnává s doloženým zůstatkem posledního výpisu se zůstatkem; přesáhne-li ho (třeba po výběru z účtu), obálka ukáže nedostatečné krytí. Cílová částka se tím nikdy sama nesnižuje.</p><p>Potřebný příspěvek = zbývající částka rozdělená do měsíčních termínů (1. den každého měsíce po dnešku až do cílového data), zaokrouhleno nahoru na haléře. Měny se nesčítají ani nepřepočítávají.</p>`;

function toasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  const scope = c.get('tenant');
  if (UNDOABLE.has(flash.k) && flash.id && scope.can('transactions', 'write'))
    toast.action = `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

const unsafe = (c: Context<AppEnv>) =>
  c.html(
    page(
      'Obálky nelze bezpečně vyčíslit',
      '<h1>Obálky nelze bezpečně vyčíslit</h1><p>Některé částky nebo jejich součty nelze bezpečně zobrazit v celých haléřích. Ověřte zdrojová data.</p>',
    ),
    422,
  );

function targetText(e: Envelope): string {
  const t = e.target_amount === null ? 'nepotvrzeno' : amount(e.target_amount, e.currency);
  return `${t}${e.target_date ? ` do ${formatDate(e.target_date)}` : ''}`;
}

function coverageCell(v: EnvelopeView): string {
  const notes: string[] = [];
  if (v.coverage.stale) notes.push('starý zůstatek');
  if (v.coverage.unverified) notes.push('neověřený zůstatek');
  const label = COVERAGE_LABELS[v.coverage.state];
  const cls = v.coverage.state === 'short' ? ' class="error-text"' : '';
  return `<span${cls}>${escape(label)}</span>${notes.length ? ` <span class="muted">(${escape(notes.join(', '))})</span>` : ''}`;
}

/** Součty po měnách; různé měny se nikdy nesčítají. */
function perCurrency(views: EnvelopeView[], pick: (v: EnvelopeView) => bigint | null): string {
  const map = new Map<string, bigint>();
  let unknown = 0;
  for (const v of views) {
    const value = pick(v);
    if (value === null) unknown++;
    else map.set(v.envelope.currency, (map.get(v.envelope.currency) ?? 0n) + value);
  }
  const parts = [...map.entries()]
    .sort(([a], [b]) => (a === 'CZK' ? -1 : b === 'CZK' ? 1 : a.localeCompare(b)))
    .map(([cur, value]) => amount(value, cur));
  return `${parts.join('; ') || '–'}${unknown ? ` (bez cíle: ${unknown})` : ''}`;
}

function envelopeTable(scope: TenantScope, views: EnvelopeView[]): string {
  if (!views.length) return '<p class="muted">Žádná aktivní obálka.</p>';
  const rows = views
    .map((v) => {
      const e = v.envelope;
      const contribution =
        v.plan.state === 'saving'
          ? `${amount(v.plan.contribution, e.currency)} / měs. (${v.plan.terms}×)`
          : v.plan.state === 'reached'
            ? 'není potřeba'
            : v.plan.state === 'due'
              ? 'jednorázově'
              : '–';
      const remaining =
        v.plan.state === 'no_target'
          ? 'nejde spočítat'
          : amount('remaining' in v.plan ? v.plan.remaining : 0n, e.currency);
      return `<tr><td><a href="${base(scope)}/${encodeURIComponent(e.id)}">${escape(e.name)}</a></td><td>${escape(KIND_LABELS[e.kind])}${e.reserve_months ? ` (${e.reserve_months}× výdaje)` : ''}</td><td class="num">${escape(targetText(e))}</td><td class="num">${escape(amount(v.allocated, e.currency))}</td><td class="num">${escape(remaining)}</td><td class="num">${escape(contribution)}</td><td>${coverageCell(v)}</td></tr>`;
    })
    .join('');
  return `<div class="table-wrap"><table><thead><tr><th>Obálka</th><th>Druh</th><th class="num">Cíl</th><th class="num">Vyčleněno</th><th class="num">Zbývá</th><th class="num">Potřebný příspěvek</th><th>Krytí</th></tr></thead><tbody>${rows}</tbody></table></div><p class="muted">Součty po měnách – cíle: ${escape(perCurrency(views, (v) => (v.envelope.target_amount === null ? null : BigInt(v.envelope.target_amount))))}; vyčleněno: ${escape(perCurrency(views, (v) => v.allocated))}.</p>`;
}

function accountTable(accounts: AccountView[]): string {
  const shown = accounts.filter((a) => a.coverage.allocated > 0n);
  if (!shown.length) return '<p class="muted">Žádnému účtu zatím není přidělená obálka.</p>';
  return `<div class="table-wrap"><table><thead><tr><th>Účet</th><th class="num">Doložený zůstatek</th><th class="num">Přiděleno obálkám</th><th class="num">Volné / chybí</th><th>Stav</th></tr></thead><tbody>${shown
    .map((a) => {
      const c = a.coverage;
      const balance =
        c.evidence.balance === null
          ? 'chybí'
          : `${amount(c.evidence.balance, a.currency)} k ${formatDate(c.evidence.asOf)}`;
      const diff =
        c.state === 'short'
          ? `<span class="error-text">chybí ${escape(amount(c.shortfall, a.currency))}</span>`
          : c.free === null
            ? 'nejde ověřit'
            : escape(amount(c.free, a.currency));
      return `<tr><td>${escape(a.name)}</td><td class="num">${escape(balance)}</td><td class="num">${escape(amount(c.allocated, a.currency))}</td><td class="num">${diff}</td><td>${escape(coverageText(c, a.currency))}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}

function envelopeFields(e: Envelope | null, hasAllocations: boolean): string {
  const kind = e?.kind ?? 'goal';
  const target =
    e?.target_amount === null || e?.target_amount === undefined
      ? ''
      : (e.target_amount / 100).toFixed(2).replace('.', ',');
  return (
    `<label>Druh <select name="druh" required>${(['goal', 'reserve'] as const)
      .map((k) => `<option value="${k}"${kind === k ? ' selected' : ''}>${KIND_LABELS[k]}</option>`)
      .join('')}</select></label>` +
    `<label>Název <input name="nazev" maxlength="${MAX_NAME}" required value="${escape(e?.name ?? '')}"></label>` +
    `<label>Měna <input name="mena" maxlength="3" required value="${escape(e?.currency ?? 'CZK')}"${hasAllocations ? ' readonly' : ''} pattern="[A-Za-z]{3}"></label>` +
    `<label>Cílová částka <input name="cil" inputmode="decimal" value="${escape(target)}" placeholder="u rezervy lze nechat prázdné"></label>` +
    `<label>Cílové datum <input type="date" name="datum" value="${escape(e?.target_date ?? '')}"></label>` +
    `<label>Rezerva: násobek měsíčních výdajů <select name="mesicu">${RESERVE_MONTHS.map((m) => `<option value="${m}"${(e?.reserve_months ?? 3) === m ? ' selected' : ''}>${m} měsíce</option>`).join('')}</select></label>` +
    `<label>Poznámka <input name="poznamka" maxlength="${MAX_NOTE}" value="${escape(e?.note ?? '')}"></label>`
  );
}

function envelopeInput(form: Record<string, unknown>): EnvelopeInput {
  return {
    kind: str(form.druh),
    name: str(form.nazev),
    currency: str(form.mena),
    target: str(form.cil),
    targetDate: str(form.datum),
    reserveMonths: str(form.mesicu),
    note: str(form.poznamka),
  };
}

function allocationTable(
  scope: TenantScope,
  view: EnvelopeView,
  accounts: AccountView[],
  owner: boolean,
): string {
  const e = view.envelope;
  const own = new Map(view.allocations.map((a) => [a.account_id, a.amount]));
  const rows = accounts.filter(
    (a) =>
      own.has(a.id) ||
      (owner &&
        !e.archived &&
        a.currency === e.currency &&
        !a.closed_at &&
        (COVERING_KINDS as readonly string[]).includes(a.kind)),
  );
  if (!rows.length)
    return `<p class="muted">${owner ? `Rodina nemá otevřený spořicí, běžný ani jiný bankovní účet v ${escape(e.currency)}, který by obálku kryl.` : 'Obálka nemá přidělený zůstatek žádného účtu.'}</p>`;
  const state = escape(envelopeState(e));
  return `<div class="table-wrap"><table><thead><tr><th>Účet</th><th class="num">Přiděleno této obálce</th><th class="num">Přiděleno celkem</th><th>Doložený zůstatek a krytí</th>${owner && !e.archived ? '<th>Změnit přidělení</th>' : ''}</tr></thead><tbody>${rows
    .map((a) => {
      const c: AccountCoverage = a.coverage;
      const mine = own.get(a.id) ?? null;
      const form =
        owner && !e.archived
          ? `<td><form method="post" action="${base(scope)}/${encodeURIComponent(e.id)}/prideleni" class="stack"><input type="hidden" name="stav" value="${state}"><input type="hidden" name="ucet" value="${escape(a.id)}"><input type="hidden" name="prideleni" value="${escape(allocationShown(Number(c.allocated), mine))}"><label>Částka <input name="castka" inputmode="decimal" required value="${mine === null ? '' : escape((mine / 100).toFixed(2).replace('.', ','))}" placeholder="0 = uvolnit"></label><label class="check"><input type="checkbox" name="prekroceni" value="1"> Přidělit i nad doložený zůstatek</label><div class="actions">${button('Uložit', { icon: 'save' })}</div></form></td>`
          : '';
      return `<tr><td>${escape(a.name)}</td><td class="num">${escape(mine === null ? '–' : amount(mine, a.currency))}</td><td class="num">${escape(amount(c.allocated, a.currency))}</td><td>${escape(coverageText(c, a.currency))}</td>${form}</tr>`;
    })
    .join('')}</tbody></table></div>`;
}

function reserveSection(
  scope: TenantScope,
  view: EnvelopeView,
  basis: string[],
  owner: boolean,
): string {
  const e = view.envelope;
  if (e.kind !== 'reserve') return '';
  let body = `<p>${basis.map(escape).join('<br>')}</p>`;
  if (e.currency !== 'CZK')
    body += callout(
      'info',
      '<p>Rezerva není v Kč; výdaje se počítají v Kč, proto se cíl z výdajů nevyčísluje.</p>',
    );
  else if (view.computed === null)
    body += callout(
      'warning',
      '<p>Výpočet z výdajů teď nejde použít (neúplná data nebo nulové výdaje). Nejde o doporučení ani o potvrzení dostatečné rezervy.</p>',
    );
  else {
    body += `<p>Výpočet z úplných dat: ${escape(amount(view.computed, 'CZK'))} (průměr měsíčních výdajů × ${e.reserve_months}, nahoru na haléře). Je to jen výpočet; cílovou částkou se stane, až ho vlastník potvrdí.</p>`;
    if (e.target_amount !== null && BigInt(e.target_amount) !== view.computed)
      body += callout(
        'info',
        `<p>Potvrzený cíl (${escape(amount(e.target_amount, e.currency))}) se od aktuálního výpočtu liší. Cíl se sám nemění.</p>`,
      );
    if (
      owner &&
      !e.archived &&
      (e.target_amount === null || BigInt(e.target_amount) !== view.computed)
    )
      body += `<form method="post" action="${base(scope)}/${encodeURIComponent(e.id)}/potvrdit-vypocet"><input type="hidden" name="stav" value="${escape(envelopeState(e))}"><input type="hidden" name="vypocet" value="${escape(String(view.computed))}">${button('Potvrdit vypočtenou částku jako cíl', { icon: 'check' })}</form>`;
  }
  return `<h2>Podklad rezervy</h2>${body}`;
}

async function historySection(scope: TenantScope): Promise<string> {
  const sets = await scope
    .prepare(
      `SELECT id, description, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui'
       AND description IN (SELECT value FROM json_each(?2)) ORDER BY applied_at DESC, id LIMIT 10`,
      JSON.stringify(Object.values(ENVELOPE_DESCRIPTIONS)),
    )
    .all<{ id: string; description: string; status: string; applied_at: string | null }>();
  if (!sets.results.length) return '';
  return `<h2>Poslední změny obálek</h2><ul class="plain">${sets.results
    .map(
      (s) =>
        `<li>${escape(formatDate(s.applied_at))} – ${escape(s.description.replace('Obálky: ', ''))} – ${s.status === 'reverted' ? 'vráceno' : 'provedeno'}${s.status === 'applied' ? `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(s.id)}/vratit" class="inline">${button('Vrátit', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
    )
    .join('')}</ul>`;
}

async function failure(
  c: Context<AppEnv>,
  error: unknown,
  back: string,
  duplicate?: () => Promise<boolean>,
): Promise<Response> {
  if (error instanceof EnvelopeError)
    return formResult(c, 'envelope_failed', back, { s: error.message });
  if (duplicate && /envelope_form_requests/.test(String(error)) && (await duplicate()))
    return formResult(c, 'envelope_duplicate', back);
  if (error instanceof ChangeError) return formResult(c, 'envelope_failed', back, { s: STALE });
  const message = envelopeFailure(error);
  if (message) return formResult(c, 'envelope_failed', back, { s: message });
  throw error;
}

export function envelopeRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'read');
    const owner = scope.can('transactions', 'write');
    let body: string;
    try {
      const o = await loadOverview(scope, pragueDate());
      const active = o.envelopes.filter((v) => !v.envelope.archived);
      const archived = o.envelopes.filter((v) => v.envelope.archived);
      const notices: string[] = [];
      const short = active.filter((v) => v.coverage.state === 'short').length;
      if (short)
        notices.push(
          callout(
            'warning',
            `<p>Nedostatečné krytí u ${short} obálek: přidělení přesahuje doložený zůstatek účtu. Cíle se tím nemění; uvolněte přidělení nebo doplňte účet.</p>`,
          ),
        );
      if (active.some((v) => v.coverage.state === 'unknown' || v.coverage.stale))
        notices.push(
          callout(
            'info',
            '<p>U některých účtů chybí zůstatek z výpisu nebo je starší než 45 dní; krytí obálek proto nejde spolehlivě ověřit.</p>',
          ),
        );
      const createForm = owner
        ? `<details class="card" id="nova-obalka"><summary>Založit obálku</summary><form method="post" action="${base(scope)}" class="stack"><input type="hidden" name="pozadavek" value="${crypto.randomUUID()}">${envelopeFields(null, false)}<p class="muted">Velká akce potřebuje cílovou částku a datum. Rezerva může začít bez cíle; ten pak zadáte ručně nebo potvrdíte výpočet z výdajů.</p><div class="actions">${button('Založit', { icon: 'plus' })}</div></form></details>`
        : '';
      body =
        `<div class="envelopes reports">` +
        pageHeader(
          `Obálky ${infoTip('obalky', HELP, 'Jak obálky fungují')}`,
          'Virtuální vyčlenění peněz na skutečných účtech: nevzniká převod ani pohyb a do čistého jmění se nic nezapočítává znovu.',
          owner ? linkButton('Založit obálku', '#nova-obalka', { icon: 'plus' }) : '',
        ) +
        notices.join('') +
        sectionCard('sekce-aktivni', 'Aktivní obálky', envelopeTable(scope, active)) +
        createForm +
        sectionCard('sekce-kryti', 'Krytí účty', accountTable(o.accounts)) +
        sectionCard(
          'sekce-rezerva',
          'Skutečné výdaje pro rezervu',
          `<p class="muted">${basisText(o.basis).map(escape).join('<br>')}</p>`,
        ) +
        (archived.length
          ? sectionCard(
              'sekce-archiv',
              'Archivované obálky',
              `<ul class="plain">${archived.map((v) => `<li><a href="${base(scope)}/${encodeURIComponent(v.envelope.id)}">${escape(v.envelope.name)}</a></li>`).join('')}</ul>`,
            )
          : '') +
        (owner ? await historySection(scope) : '') +
        '</div>';
    } catch (error) {
      if (error instanceof RangeError) return unsafe(c);
      throw error;
    }
    return c.html(await tenantPage(c, 'Obálky', body, { toasts: toasts(c) }));
  });

  app.get('/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'read');
    const owner = scope.can('transactions', 'write');
    let body: string;
    try {
      const o = await loadOverview(scope, pragueDate());
      const view = o.envelopes.find((v) => v.envelope.id === c.req.param('id'));
      if (!view) return c.notFound();
      const e = view.envelope;
      const warnings: string[] = [];
      if (view.coverage.state === 'short')
        warnings.push(
          'Nedostatečné krytí: na některém účtu přidělení všech obálek přesahuje doložený zůstatek. Cíl se tím nesnižuje.',
        );
      if (view.coverage.state === 'unknown')
        warnings.push('Některý účet nemá zůstatek z výpisu; krytí nejde ověřit.');
      if (view.coverage.stale) warnings.push('Zůstatek některého účtu je starší než 45 dní.');
      if (view.coverage.unverified)
        warnings.push('Zůstatek některého účtu není ověřený výpisem s úplnými zůstatky.');
      const editForm = owner
        ? `<details class="card"><summary>Upravit obálku</summary><form method="post" action="${base(scope)}/${encodeURIComponent(e.id)}" class="stack"><input type="hidden" name="stav" value="${escape(envelopeState(e))}">${envelopeFields(e, view.allocations.length > 0)}<label class="check"><input type="checkbox" name="archivovana" value="1"${e.archived ? ' checked' : ''}> Archivovaná (nejdřív uvolněte přidělení)</label><div class="actions">${button('Uložit', { icon: 'save' })}</div></form></details>`
        : '';
      body =
        `<div class="envelopes reports"><p><a href="${base(scope)}">← Obálky</a></p>` +
        `<h1>${escape(e.name)}${e.archived ? ' <span class="muted">(archivovaná)</span>' : ''} ${infoTip('obalka', HELP, 'Jak obálky fungují')}</h1>` +
        (e.note ? `<p>${escape(e.note)}</p>` : '') +
        (warnings.length ? callout('warning', `<p>${warnings.map(escape).join('<br>')}</p>`) : '') +
        `<dl class="budget-summary"><dt>Druh</dt><dd>${escape(KIND_LABELS[e.kind])}${e.reserve_months ? ` – ${e.reserve_months}× měsíční výdaje` : ''}</dd>` +
        `<dt>Cíl</dt><dd>${escape(targetText(e))}${e.target_basis === 'computed' ? ` <span class="muted">(potvrzený výpočet: ${escape(e.target_basis_note ?? '')})</span>` : e.target_basis === 'manual' ? ' <span class="muted">(zadáno ručně)</span>' : ''}</dd>` +
        `<dt>Vyčleněno</dt><dd>${escape(amount(view.allocated, e.currency))}</dd>` +
        `<dt>Plán</dt><dd>${escape(planText(view.plan, e.currency))}</dd>` +
        `<dt>Krytí</dt><dd>${coverageCell(view)}</dd></dl>` +
        `<h2>Přidělení z účtů</h2>${allocationTable(scope, view, o.accounts, owner)}` +
        reserveSection(scope, view, basisText(o.basis), owner) +
        editForm +
        '</div>';
    } catch (error) {
      if (error instanceof RangeError) return unsafe(c);
      throw error;
    }
    return c.html(await tenantPage(c, 'Obálka', body, { toasts: toasts(c) }));
  });

  app.post('/', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const requestId = str(form.pozadavek);
    if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return c.text('Neplatný formulář', 400);
    if (await requestSaved(scope, requestId))
      return formResult(c, 'envelope_duplicate', base(scope));
    try {
      const saved = await createEnvelope(scope, c.get('user').id, envelopeInput(form), requestId);
      return formResult(c, 'envelope_saved', `${base(scope)}/${encodeURIComponent(saved.id)}`, {
        id: saved.changeSetId,
      });
    } catch (error) {
      return failure(c, error, base(scope), () => requestSaved(scope, requestId));
    }
  });

  app.post('/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const back = `${base(scope)}/${encodeURIComponent(id)}`;
    const shown = await shownEnvelope(scope, id, str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'envelope_failed', back, { s: shown });
    try {
      const changeSetId = await editEnvelope(scope, c.get('user').id, shown, {
        ...envelopeInput(form),
        archived: str(form.archivovana) === '1',
      });
      return changeSetId
        ? formResult(c, 'envelope_saved', back, { id: changeSetId })
        : formResult(c, 'envelope_unchanged', back);
    } catch (error) {
      return failure(c, error, back);
    }
  });

  app.post('/:id/prideleni', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const back = `${base(scope)}/${encodeURIComponent(id)}`;
    const shown = await shownEnvelope(scope, id, str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'envelope_failed', back, { s: shown });
    try {
      const changeSetId = await setAllocation(
        scope,
        c.get('user').id,
        shown,
        {
          accountId: str(form.ucet),
          amount: str(form.castka),
          shown: str(form.prideleni),
          overcommit: str(form.prekroceni) === '1',
        },
        pragueDate(),
      );
      return changeSetId
        ? formResult(c, 'envelope_saved', back, { id: changeSetId })
        : formResult(c, 'envelope_unchanged', back);
    } catch (error) {
      return failure(c, error, back);
    }
  });

  app.post('/:id/potvrdit-vypocet', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const back = `${base(scope)}/${encodeURIComponent(id)}`;
    const shown = await shownEnvelope(scope, id, str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'envelope_failed', back, { s: shown });
    try {
      const changeSetId = await confirmComputed(
        scope,
        c.get('user').id,
        shown,
        str(form.vypocet),
        pragueDate(),
      );
      return formResult(c, 'envelope_saved', back, { id: changeSetId });
    } catch (error) {
      return failure(c, error, back);
    }
  });

  app.post('/sady/:id/vratit', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const id = c.req.param('id');
    const set = await scope
      .prepare(
        "SELECT description FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'ui'",
        id,
      )
      .first<{ description: string | null }>();
    if (!set || !(Object.values(ENVELOPE_DESCRIPTIONS) as string[]).includes(set.description ?? ''))
      return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch (error) {
      if (error instanceof ChangeError || envelopeFailure(error))
        return formResult(c, 'envelope_failed', base(scope), {
          s: 'Změnu nejde vrátit: obálka nebo přidělení se mezitím změnily, změna už je vrácená, nebo obálka má přidělení.',
        });
      throw error;
    }
    return formResult(c, 'envelope_reverted', base(scope));
  });

  return app;
}
