import { Hono, type Context } from 'hono';
import { ChangeError, revertChangeSet } from '../changes';
import { claimFlash, formResult, messageOf, toastOf, wantsJson, type Toast } from '../flash';
import { escape, tenantPage } from '../layout';
import { pragueDate } from '../recurrence/run';
import { categoryFitsAmount, MISMATCH_LABEL } from '../category-direction';
import { categoryOptions, type CategoryOption } from '../transactions';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, confirmAction, confirmed, linkButton, saveState } from '../ui';
import {
  CASH_DESCRIPTIONS,
  CashError,
  cashFailure,
  cashPersons,
  deleteCash,
  editCash,
  entryState,
  loadEntry,
  parseEntryState,
  parseMoneyInput,
  requestSaved,
  saveCash,
  STALE,
  type CashEntry,
  type CashPerson,
} from './domain';
import { CURRENCIES, MAX_PURPOSE, validDate } from './parse';

const UNDOABLE = new Set(['cash_saved', 'cash_updated', 'cash_deleted']);
/** Rozdělení pohybu (RFIN-62) se ukládá z Pohybů, hláška s Vrátit se ukazuje tam. */
const SPLIT_UNDOABLE = new Set(['split_saved', 'split_cleared']);
const KIND_LABELS = { expense: 'Výdaj', income: 'Příjem', handover: 'Předání hotovosti' } as const;

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const tenantPath = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}`;
const pohyby = (scope: TenantScope) => `${tenantPath(scope)}/pohyby`;
/** Formuláře hotovostního pohybu jsou součástí Pohybů (RFIN-65). */
export const cashBase = (scope: TenantScope) => `${pohyby(scope)}/hotovost`;

const plainAmount = (minor: number) => {
  const abs = Math.abs(minor);
  return `${Math.floor(abs / 100)}${abs % 100 ? ',' + String(abs % 100).padStart(2, '0') : ''}`;
};

export const cashKind = (e: { amount: number; recipient_person_id: string | null }) =>
  e.recipient_person_id ? 'handover' : e.amount < 0 ? 'expense' : 'income';

/** Hláška po změně hotovosti s tlačítkem Vrátit; ostatní hlášky beze změny. */
export function cashToasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  const scope = c.get('tenant');
  if (UNDOABLE.has(flash.k) && flash.id && scope.can('transactions', 'write'))
    toast.action = `<form method="post" action="${cashBase(scope)}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  if (SPLIT_UNDOABLE.has(flash.k) && flash.id && scope.can('transactions', 'write'))
    toast.action = `<form method="post" action="${pohyby(scope)}/rozdeleni/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

function categorySelect(options: CategoryOption[], amount: number, current: string | null) {
  const fits = (o: CategoryOption) => categoryFitsAmount(o.direction, amount);
  // Historické přiřazení zůstává k výběru i archivované nebo se změněným směrem; nové volby se filtrují.
  const shown = options.filter((o) => o.id === current || (!o.archived && fits(o)));
  return `<select name="kategorie" required><option value="">– vyberte –</option>${shown
    .map(
      (o) =>
        `<option value="${escape(o.id)}"${o.id === current ? ' selected' : ''}>${escape(o.label)}${fits(o) ? '' : ` (${MISMATCH_LABEL})`}</option>`,
    )
    .join('')}</select>`;
}

/** Aktivní osoby a navíc současná osoba záznamu (i neaktivní), aby ji oprava jiného pole nezměnila. */
function personSelect(persons: CashPerson[], current: string | null): string {
  const shown = persons.filter((p) => p.active || p.id === current);
  return `<select name="osoba"><option value=""${current === null ? ' selected' : ''}>– neuvedena –</option>${shown
    .map(
      (p) =>
        `<option value="${escape(p.id)}"${p.id === current ? ' selected' : ''}>${escape(p.name)}${p.active ? '' : ' (neaktivní)'}</option>`,
    )
    .join('')}</select>`;
}

const back = (scope: TenantScope) => `<p><a href="${escape(pohyby(scope))}">← Pohyby</a></p>`;

export function cashRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/novy', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const q = (name: string) => (c.req.query(name) ?? '').trim();
    const kind = q('smer') === 'prijem' ? 'income' : 'expense';
    const today = pragueDate();
    const date = validDate(q('datum')) && q('datum') <= today ? q('datum') : today;
    const currency = (CURRENCIES as readonly string[]).includes(q('mena')) ? q('mena') : 'CZK';
    const persons = await cashPersons(scope);
    const userId = c.get('user').id;
    const own = persons.find((p) => p.active && p.user_id === userId);
    const person =
      c.req.query('osoba') !== undefined
        ? persons.some((p) => p.active && p.id === q('osoba'))
          ? q('osoba')
          : null
        : (own?.id ?? null);
    const options = await categoryOptions(scope);
    const signed = kind === 'income' ? 1 : -1;
    const toggle = (value: string, text: string, active: boolean) =>
      `<a href="${escape(`${cashBase(scope)}/novy?smer=${value}`)}"${active ? ' aria-current="true"' : ''}>${text}</a>`;
    const body =
      back(scope) +
      `<h1>Přidat hotovostní pohyb</h1>` +
      `<p class="muted">Hotovost, která neprošla bankovním účtem (např. dárek nebo útrata z peněženky). Výběr z bankomatu i vklad hotovosti na účet jsou běžné bankovní pohyby a zapisovat je sem nemusíte.</p>` +
      `<nav class="chip-filter" aria-label="Typ pohybu">${toggle('vydaj', 'Výdaj', kind === 'expense')}${toggle('prijem', 'Příjem', kind === 'income')}</nav>` +
      `<form method="post" action="${escape(cashBase(scope))}" class="card stack cash-form">` +
      `<input type="hidden" name="smer" value="${kind === 'income' ? 'prijem' : 'vydaj'}">` +
      `<input type="hidden" name="pozadavek" value="${crypto.randomUUID()}">` +
      `<p><strong>${KIND_LABELS[kind]}</strong></p>` +
      `<label>Částka <input name="castka" inputmode="decimal" value="${escape(q('castka'))}" required autocomplete="off" placeholder="250"></label>` +
      `<label>Měna <select name="mena">${CURRENCIES.map((m) => `<option${m === currency ? ' selected' : ''}>${m}</option>`).join('')}</select></label>` +
      `<label>Datum <input type="date" name="datum" value="${escape(date)}" max="${today}" required></label>` +
      `<label>Kategorie ${categorySelect(options, signed, options.some((o) => o.id === q('kategorie') && categoryFitsAmount(o.direction, signed)) ? q('kategorie') : null)}</label>` +
      `<label>Popis <input name="popis" maxlength="${MAX_PURPOSE}" value="${escape(q('popis'))}" required autocomplete="off"></label>` +
      `<label>Osoba ${personSelect(persons, person)}</label>` +
      `<div class="actions">${button('Uložit', { icon: 'save' })}</div></form>`;
    return c.html(
      await tenantPage(c, 'Přidat hotovostní pohyb', `<div class="cash">${body}</div>`),
    );
  });

  app.post('/', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const userId = c.get('user').id;
    const form = await c.req.parseBody();
    const requestId = str(form.pozadavek);
    if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return c.text('Neplatný formulář', 400);
    const kind = str(form.smer) === 'prijem' ? 'income' : 'expense';
    const currency = str(form.mena) || 'CZK';
    const date = str(form.datum).trim();
    const purpose = str(form.popis).replace(/\s+/g, ' ').trim();
    const personId = str(form.osoba) || null;
    const categoryId = str(form.kategorie) || null;
    const retry = `${cashBase(scope)}/novy?${new URLSearchParams({
      smer: kind === 'income' ? 'prijem' : 'vydaj',
      castka: str(form.castka).slice(0, 40),
      mena: currency,
      datum: date,
      kategorie: categoryId ?? '',
      popis: purpose.slice(0, MAX_PURPOSE),
      osoba: personId ?? '',
    })}`;
    const fail = (s: string) => formResult(c, 'cash_failed', retry, { s });
    if (await requestSaved(scope, requestId)) return formResult(c, 'cash_duplicate', pohyby(scope));
    if (!(CURRENCIES as readonly string[]).includes(currency)) return fail('Neznámá měna.');
    if (!validDate(date) || date > pragueDate() || date < '2000-01-01')
      return fail('Datum musí být platné, nejdřív 1. 1. 2000 a ne v budoucnu.');
    const amount = parseMoneyInput(str(form.castka), currency);
    if (typeof amount === 'string') return fail(amount);
    if (!purpose || purpose.length > MAX_PURPOSE)
      return fail(`Popis je povinný (nejvýš ${MAX_PURPOSE} znaků).`);
    if (personId && !(await cashPersons(scope)).some((p) => p.id === personId && p.active))
      return fail('Zvolená osoba v rodině není nebo není aktivní.');
    try {
      const saved = await saveCash(scope, {
        entry: { kind, amount, currency, personId, purpose, date },
        categoryId,
        requestId,
        userId,
      });
      return formResult(c, 'cash_saved', `${pohyby(scope)}#${encodeURIComponent(saved.entryId)}`, {
        id: saved.changeSetId,
      });
    } catch (error) {
      return failure(c, error, retry, () => requestSaved(scope, requestId));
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
    if (!set || !(Object.values(CASH_DESCRIPTIONS) as string[]).includes(set.description ?? ''))
      return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch (error) {
      if (error instanceof ChangeError)
        return formResult(c, 'cash_failed', pohyby(scope), {
          s: 'Změnu nejde vrátit: záznam se mezitím změnil nebo už je vrácená.',
        });
      return failure(c, error, pohyby(scope));
    }
    return formResult(c, 'cash_reverted', pohyby(scope));
  });

  app.get('/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const entry = await loadEntry(scope, c.req.param('id'));
    if (!entry) return c.notFound();
    const [options, persons] = await Promise.all([
      categoryOptions(scope, true),
      cashPersons(scope),
    ]);
    const action = `${cashBase(scope)}/${encodeURIComponent(entry.id)}`;
    const state = `<input type="hidden" name="stav" value="${escape(entryState(entry))}" data-state-key="hotovost:${escape(entry.id)}">`;
    const kind = cashKind(entry);
    const handover = kind === 'handover';
    const names = new Map(persons.map((p) => [p.id, p.name]));
    const edit =
      `<form class="card stack cash-form" method="post" action="${escape(action)}" data-autosave-form>${state}` +
      `<p><strong>${KIND_LABELS[kind]}</strong> · ${escape(entry.currency)}${handover ? ` · ${escape(names.get(entry.person_id ?? '') ?? '?')} → ${escape(names.get(entry.recipient_person_id ?? '') ?? '?')}` : ''}</p>` +
      `<label>Částka <input name="castka" inputmode="decimal" value="${escape(plainAmount(entry.amount))}" required></label>` +
      `<label>Datum <input type="date" name="datum" value="${escape(entry.occurred_at)}" max="${pragueDate()}" required></label>` +
      (handover
        ? ''
        : `<label>Kategorie ${categorySelect(options, entry.amount, entry.category_id)}</label>`) +
      `<label>Popis <input name="popis" maxlength="${MAX_PURPOSE}" value="${escape(entry.note ?? '')}" required></label>` +
      (handover ? '' : `<label>Osoba ${personSelect(persons, entry.person_id)}</label>`) +
      `<div class="actions">${button('Uložit opravu', { icon: 'save', attrs: 'data-autosave-submit' })}${saveState()}</div></form>`;
    const linked = entry.withdrawal_transaction_id
      ? callout(
          'info',
          '<p>Starší záznam je propojený s výběrem z bankomatu. V přehledech se od výběru odečte, aby se výdaj nezapočetl dvakrát.</p>',
        )
      : '';
    const remove = confirmAction({
      action: `${action}/smazat`,
      hiddenHtml: state,
      text: 'Smazat pohyb',
      question:
        'Smazat tento hotovostní pohyb? Smazání půjde vrátit v hlášce nebo v historii změn.',
      confirm: 'Smazat',
      trigger: 'reject',
    });
    return c.html(
      await tenantPage(
        c,
        'Hotovostní pohyb',
        `<div class="cash">${back(scope)}<h1>Hotovostní pohyb</h1>${linked}${edit}<div class="actions">${remove}${linkButton('Zpět na pohyby', pohyby(scope), { variant: 'secondary' })}</div></div>`,
        { toasts: cashToasts(c) },
      ),
    );
  });

  app.post('/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const entry = await shownEntry(scope, id, form);
    const here = `${cashBase(scope)}/${encodeURIComponent(id)}`;
    if (entry === null) return c.notFound();
    if (typeof entry === 'string') return formResult(c, 'cash_failed', here, { s: entry });
    const date = str(form.datum).trim();
    if (!validDate(date) || date > pragueDate() || date < '2000-01-01')
      return formResult(c, 'cash_failed', here, {
        s: 'Datum musí být platné, nejdřív 1. 1. 2000 a ne v budoucnu.',
      });
    const amount = parseMoneyInput(str(form.castka), entry.currency);
    if (typeof amount === 'string') return formResult(c, 'cash_failed', here, { s: amount });
    const note = str(form.popis).replace(/\s+/g, ' ').trim();
    if (!note || note.length > MAX_PURPOSE)
      return formResult(c, 'cash_failed', here, {
        s: `Popis je povinný (nejvýš ${MAX_PURPOSE} znaků).`,
      });
    try {
      const saved = await editCash(scope, c.get('user').id, entry, {
        date,
        amount,
        note,
        categoryId: str(form.kategorie) || null,
        personId: form.osoba === undefined ? undefined : str(form.osoba) || null,
      });
      if (wantsJson(c)) {
        const t = messageOf(saved ? 'cash_updated' : 'cash_unchanged');
        // Autosave pošle další změnu se stavem po této uložené, ne s původním z vykreslení.
        return c.json({
          ok: true,
          kind: t.kind,
          message: t.text,
          fields: { stav: entryState(saved?.entry ?? entry) },
        });
      }
      const target = `${pohyby(scope)}#${encodeURIComponent(id)}`;
      return saved
        ? formResult(c, 'cash_updated', target, { id: saved.changeSetId })
        : formResult(c, 'cash_unchanged', target);
    } catch (error) {
      return failure(c, error, here);
    }
  });

  app.post('/:id/smazat', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const here = `${cashBase(scope)}/${encodeURIComponent(id)}`;
    if (!confirmed(form)) return formResult(c, 'confirm_required', here);
    const entry = await shownEntry(scope, id, form);
    if (entry === null) return c.notFound();
    if (typeof entry === 'string') return formResult(c, 'cash_failed', here, { s: entry });
    try {
      const setId = await deleteCash(scope, c.get('user').id, entry);
      return formResult(c, 'cash_deleted', pohyby(scope), { id: setId });
    } catch (error) {
      return failure(c, error, here);
    }
  });

  return app;
}

/** Stará stránka Hotovost (RFIN-22) i její podstránky vedou na Pohyby. */
export function legacyCashRedirect(c: Context<AppEnv>): Response {
  return c.redirect(pohyby(c.get('tenant')), c.req.method === 'GET' ? 302 : 303);
}

/**
 * Záznam ve stavu, který uživatel viděl (povinný klientský snímek `stav`). Liší-li se od aktuálního, je to chyba;
 * stejný snímek pak hlídá i guard v D1 dávce zápisu, takže neprojde ani změna mezi čtením a zápisem.
 */
async function shownEntry(
  scope: TenantScope,
  id: string,
  form: Record<string, unknown>,
): Promise<CashEntry | string | null> {
  const current = await loadEntry(scope, id);
  if (!current) return null;
  const shown = parseEntryState(id, str(form.stav));
  if (!shown) return 'Formulář je zastaralý nebo neúplný. Obnovte stránku a změnu zopakujte.';
  if (entryState(shown) !== entryState(current)) return STALE;
  return shown;
}

async function failure(
  c: Context<AppEnv>,
  error: unknown,
  back: string,
  duplicate?: () => Promise<boolean>,
): Promise<Response> {
  if (error instanceof CashError) return formResult(c, 'cash_failed', back, { s: error.message });
  if (duplicate && /cash_entry_requests/.test(String(error)) && (await duplicate()))
    return formResult(c, 'cash_duplicate', pohyby(c.get('tenant')));
  if (error instanceof ChangeError) return formResult(c, 'cash_failed', back, { s: STALE });
  const message = cashFailure(error);
  if (message) return formResult(c, 'cash_failed', back, { s: message });
  throw error;
}
