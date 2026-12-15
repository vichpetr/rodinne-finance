import { Hono, type Context } from 'hono';
import { ChangeError, revertChangeSet } from '../changes';
import { claimFlash, formResult, messageOf, toastOf, wantsJson, type Toast } from '../flash';
import { escape, formatDate, tenantPage } from '../layout';
import { selectField, filterForm } from '../listing';
import { pragueDate } from '../recurrence/run';
import { money } from '../recurrence/routes';
import { categoryFitsAmount, MISMATCH_LABEL } from '../category-direction';
import { categoryOptions, type CategoryOption } from '../transactions';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, confirmAction, confirmed, infoTip, saveState } from '../ui';
import {
  activePersons,
  addDays,
  CASH_DESCRIPTIONS,
  CANDIDATE_LIMIT,
  CashError,
  cashFailure,
  deleteCash,
  editCash,
  entryState,
  fingerprint,
  LINK_DAYS_AFTER,
  LINK_DAYS_BEFORE,
  linkCandidates,
  linkCash,
  loadEntry,
  parseEntryState,
  parseMoneyInput,
  requestSaved,
  saveCash,
  STALE,
  unlinkCash,
  withdrawals,
  type CashEntry,
  type Withdrawal,
} from './domain';
import { MAX_PURPOSE, MAX_SENTENCE, parseCashSentence, validDate } from './parse';

const LIST_LIMIT = 100;
const TRUNCATED = `<p class="muted">Odpovídajících výběrů je víc než ${CANDIDATE_LIMIT}; zobrazeny jsou nejnovější. Starší výběr propojte, až se seznam zkrátí, nebo zvolte užší datum útraty.</p>`;
const UNDOABLE = new Set([
  'cash_saved',
  'cash_updated',
  'cash_linked',
  'cash_unlinked',
  'cash_deleted',
]);
const KIND_LABELS = { expense: 'Výdaj', income: 'Příjem', handover: 'Předání hotovosti' } as const;

const plainAmount = (minor: number) => {
  const abs = Math.abs(minor);
  return `${Math.floor(abs / 100)}${abs % 100 ? ',' + String(abs % 100).padStart(2, '0') : ''}`;
};
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/hotovost`;

const HELP = `<p>Napište jednu větu s částkou, účelem a osobou, např. „Jana 250 Kč zmrzlina“, „včera Petr 1 200 Kč nákup na trhu“, „+500 Kč prodej kola Jana“ nebo „kapesné pro Aničku od Petra 200 Kč“. Před uložením uvidíte, jak aplikace větu pochopila; neznámou nebo nejednoznačnou osobu či částku nehádá.</p><p>Desetinná čárka i tečka fungují (99,90 = 99.90), tisíce oddělte mezerou jen s měnou (1 200 Kč). Tři číslice za tečkou nebo čárkou (1.500) jsou nejednoznačné. Bez měny jde o koruny.</p><p>Útratu zaplacenou z výběru z bankomatu propojte s výběrem: v přehledech se pak výdaj započte jen jednou (podrobnosti v nápovědě níže). Kapesné mezi členy rodiny je předání hotovosti, ne výdaj rodiny.</p>`;

const REPORT_HELP = `<p>Výběr z bankomatu propojený s útratami se v Přehledech nezapočítává dvakrát: propojené útraty se odečtou od výběru a započtou se ve své kategorii a u své osoby. Nevyúčtovaný zbytek výběru zůstává u výběru (jako výdaj, je-li výběr výdajem; jako hotovost v peněžence, je-li výběr vlastním převodem). Předání hotovosti (kapesné) je převod mezi osobami a do příjmů ani výdajů se nepočítá; nákup, který pak dítě z kapesného zaplatí, je výdaj.</p><p>Hotovostní výdaj bez propojení se počítá samostatně. Pokud byl zaplacen z výběru, který je výdajem, propojte ho, jinak se započte dvakrát. Útrata jde propojit s výběrem ve stejné měně zaúčtovaným nejvýš ${LINK_DAYS_BEFORE} dny po útratě a nejdřív ${LINK_DAYS_AFTER} dní před ní; součet útrat nesmí přesáhnout částku výběru.</p>`;

function toasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  const scope = c.get('tenant');
  if (UNDOABLE.has(flash.k) && flash.id && scope.can('transactions', 'write'))
    toast.action = `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

function withdrawalLabel(
  w: Pick<Withdrawal, 'booked_at' | 'amount' | 'currency' | 'account_name' | 'remaining'>,
): string {
  return `${formatDate(w.booked_at)} · ${w.account_name ?? 'účet'} · výběr ${money(-w.amount, w.currency)} · zbývá ${money(w.remaining, w.currency)}`;
}

function categorySelect(
  options: CategoryOption[],
  amount: number,
  current: string | null,
  name = 'kategorie',
): string {
  const fits = (o: CategoryOption) =>
    o.direction === 'both' || (amount < 0 ? o.direction === 'expense' : o.direction === 'income');
  // Historical assignment stays selectable even if archived or its direction changed since; only new choices are filtered.
  const fitting = options.filter((o) => o.id === current || (!o.archived && fits(o)));
  return `<select name="${name}" required><option value="">– vyberte –</option>${fitting
    .map(
      (o) =>
        `<option value="${escape(o.id)}"${o.id === current ? ' selected' : ''}>${escape(o.label)}${fits(o) ? '' : ` (${MISMATCH_LABEL})`}</option>`,
    )
    .join('')}</select>`;
}

async function previewSection(
  scope: TenantScope,
  sentence: string,
  date: string,
  today: string,
): Promise<string> {
  const persons = await activePersons(scope);
  const result = parseCashSentence(sentence, persons, { today, date });
  if (!result.ok)
    return callout(
      'error',
      `<p><strong>Větu se nepodařilo bezpečně rozložit. Nic se neuložilo.</strong></p><ul>${result.errors.map((e) => `<li>${escape(e)}</li>`).join('')}</ul>`,
      true,
    );
  const p = result.value;
  const names = new Map(persons.map((x) => [x.id, x.name]));
  const signed = p.kind === 'income' ? p.amount : -p.amount;
  const previous = await scope
    .prepare(
      'SELECT category_id FROM cash_entries WHERE tenant_id = ?1 AND lower(note) = lower(?2) AND category_id IS NOT NULL ORDER BY created_at DESC LIMIT 1',
      p.purpose,
    )
    .first<{ category_id: string }>();
  const rows: [string, string][] = [
    ['Typ', KIND_LABELS[p.kind]],
    ['Částka', money(p.amount, p.currency)],
    [p.kind === 'handover' ? 'Předal(a)' : 'Osoba', names.get(p.personId) ?? ''],
    ...(p.recipientId
      ? ([['Dostal(a)', names.get(p.recipientId) ?? '']] as [string, string][])
      : []),
    ['Účel', p.purpose],
    ['Datum', formatDate(p.date)],
  ];
  let link = '';
  if (p.kind === 'expense') {
    const { items: candidates, truncated } = await linkCandidates(scope, {
      amount: p.amount,
      currency: p.currency,
      date: p.date,
    });
    link =
      `<fieldset class="stack"><legend>Zaplaceno z výběru z bankomatu?</legend>` +
      (candidates.length
        ? `<p class="muted">${candidates.length === 1 ? 'Odpovídá jediný výběr; potvrďte ho, nebo zvolte Nepropojovat.' : `Odpovídá ${candidates.length} výběrů. Aplikace nehádá, vyberte ten správný.`}</p>` +
          candidates
            .map(
              (w) =>
                `<label class="check"><input type="radio" name="vyber" value="${escape(w.id)}" required${candidates.length === 1 ? ' checked' : ''}> ${escape(withdrawalLabel(w))}</label>`,
            )
            .join('') +
          `<label class="check"><input type="radio" name="vyber" value="zadny" required> Nepropojovat (hotovost odjinud)</label>` +
          (truncated ? TRUNCATED : '')
        : `<p class="muted">Žádný výběr z bankomatu ve stejné měně s dostatkem nevyúčtované hotovosti v okolí data. Útrata se uloží bez propojení.</p>`) +
      `</fieldset>`;
  }
  const active = await categoryOptions(scope);
  const suggested = active.find(
    (o) => o.id === previous?.category_id && categoryFitsAmount(o.direction, signed),
  );
  const category =
    p.kind === 'handover'
      ? '<p class="muted">Předání hotovosti mezi členy rodiny nemá kategorii a není výdajem rodiny.</p>'
      : `<label>Kategorie ${categorySelect(active, signed, suggested?.id ?? null)}</label>`;
  return (
    `<section class="card stack" aria-labelledby="nahled-nadpis"><h2 id="nahled-nadpis">Náhled před uložením</h2>` +
    `<dl class="cash-preview">${rows.map(([k, v]) => `<dt>${escape(k)}</dt><dd>${escape(v)}</dd>`).join('')}</dl>` +
    `<form method="post" action="${base(scope)}" class="stack">` +
    `<input type="hidden" name="veta" value="${escape(sentence)}"><input type="hidden" name="datum" value="${escape(date)}">` +
    `<input type="hidden" name="ocekavano" value="${escape(fingerprint(p))}"><input type="hidden" name="pozadavek" value="${crypto.randomUUID()}">` +
    category +
    link +
    `<div class="actions">${button('Uložit', { icon: 'save' })}</div></form></section>`
  );
}

type ListRow = {
  id: string;
  occurred_at: string;
  amount: number;
  currency: string;
  person_id: string | null;
  recipient_person_id: string | null;
  category_id: string | null;
  note: string | null;
  withdrawal_transaction_id: string | null;
  w_booked_at: string | null;
  w_amount: number | null;
  w_account: string | null;
};

/** Aktivní osoby a navíc současná osoba záznamu (i neaktivní nebo žádná), aby ji oprava jiného pole nezměnila. */
function personOptions(
  persons: { id: string; name: string; active: number }[],
  current: string | null,
): string {
  const shown = persons.filter((p) => p.active || p.id === current);
  return (
    (current === null || !shown.some((p) => p.id === current)
      ? '<option value="" selected>neuvedena</option>'
      : '') +
    shown
      .map(
        (p) =>
          `<option value="${escape(p.id)}"${p.id === current ? ' selected' : ''}>${escape(p.name)}${p.active ? '' : ' (neaktivní)'}</option>`,
      )
      .join('')
  );
}

async function entryForms(
  scope: TenantScope,
  r: ListRow,
  options: CategoryOption[],
  persons: { id: string; name: string; active: number }[],
): Promise<string> {
  const action = `${base(scope)}/${encodeURIComponent(r.id)}`;
  const state = `<input type="hidden" name="stav" value="${escape(entryState(r))}" data-state-key="hotovost:${escape(r.id)}">`;
  const handover = r.recipient_person_id !== null;
  const edit =
    `<form class="stack" method="post" action="${action}" data-autosave-form>${state}` +
    `<label>Datum <input type="date" name="datum" value="${escape(r.occurred_at)}" required></label>` +
    `<label>Částka <input name="castka" inputmode="decimal" value="${escape(plainAmount(r.amount))}" required></label>` +
    `<label>Účel <input name="ucel" maxlength="${MAX_PURPOSE}" value="${escape(r.note ?? '')}" required></label>` +
    (handover
      ? ''
      : `<label>Kategorie ${categorySelect(options, r.amount, r.category_id)}</label>` +
        `<label>Osoba <select name="osoba">${personOptions(persons, r.person_id)}</select></label>`) +
    `<div class="actions">${button('Uložit opravu', { icon: 'save', attrs: 'data-autosave-submit' })}${saveState()}</div></form>`;
  let link = '';
  if (r.withdrawal_transaction_id)
    link = `<form class="inline" method="post" action="${action}/odpojit">${state}<input type="hidden" name="vyber" value="${escape(r.withdrawal_transaction_id)}">${button('Zrušit propojení s výběrem', { variant: 'reject', icon: 'unlink' })}</form>`;
  else if (r.amount < 0 && !handover) {
    const { items: candidates, truncated } = await linkCandidates(scope, {
      amount: -r.amount,
      currency: r.currency,
      date: r.occurred_at,
      excludeEntry: r.id,
    });
    link = candidates.length
      ? `<form class="stack" method="post" action="${action}/propojit">${truncated ? TRUNCATED : ''}${state}<fieldset><legend>Propojit s výběrem z bankomatu</legend>${candidates
          .map(
            (w) =>
              `<label class="check"><input type="radio" name="vyber" value="${escape(w.id)}" required> ${escape(withdrawalLabel(w))}</label>`,
          )
          .join('')}</fieldset>${button('Propojit', { variant: 'secondary', icon: 'link' })}</form>`
      : '<p class="muted">Žádný odpovídající výběr z bankomatu k propojení.</p>';
  }
  const remove = confirmAction({
    action: `${action}/smazat`,
    hiddenHtml: state,
    text: 'Smazat záznam',
    question: 'Smazat tento záznam hotovosti? Smazání půjde vrátit v hlášce nebo v historii změn.',
    confirm: 'Smazat',
    trigger: 'reject',
  });
  return `<details class="cash-edit"><summary>Upravit</summary><div class="stack">${edit}${link}${remove}</div></details>`;
}

export function cashRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'read');
    const owner = scope.can('transactions', 'write');
    const today = pragueDate();
    const sentence = (c.req.query('veta') ?? '').slice(0, MAX_SENTENCE * 2);
    const date = (c.req.query('datum') ?? '').trim();
    const personFilter = (c.req.query('osoba') ?? '').trim();
    const allPersons = (
      await scope
        .prepare('SELECT id, name, active FROM persons WHERE tenant_id = ?1 ORDER BY name, id')
        .all<{ id: string; name: string; active: number }>()
    ).results;
    const names = new Map(allPersons.map((p) => [p.id, p.name]));
    const options = await categoryOptions(scope, true);
    const categoryNames = new Map(options.map((o) => [o.id, o.label]));
    const preview =
      owner && c.req.query('veta') !== undefined
        ? await previewSection(scope, sentence, date, today)
        : '';
    const form = owner
      ? `<section class="card stack" aria-labelledby="zapis-nadpis"><h2 id="zapis-nadpis">Zapsat hotovost ${infoTip('hotovost-veta', HELP, 'Jak psát větu')}</h2>` +
        `<form method="get" action="${base(scope)}" class="stack cash-form">` +
        `<label>Věta <input name="veta" value="${escape(sentence)}" maxlength="${MAX_SENTENCE}" required autocomplete="off" enterkeyhint="go" placeholder="Jana 250 Kč zmrzlina"></label>` +
        `<label>Datum <input type="date" name="datum" value="${escape(validDate(date) ? date : '')}" max="${today}"></label>` +
        `<p class="muted">Bez data se použije datum z věty (dnes, včera, 12. 3.), jinak dnešek.</p>` +
        `<div class="actions">${button('Zobrazit náhled', { variant: 'secondary', icon: 'eye' })}</div></form></section>` +
        preview
      : '';

    const recent = await withdrawals(scope, { from: addDays(today, -90), to: today, limit: 500 });
    const w = recent.items;
    const withdrawalTable =
      (w.length
        ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Účet</th><th class="num">Výběr</th><th class="num">Vyúčtováno útratami</th><th class="num">Zbývá</th></tr></thead><tbody>${w
            .map(
              (x) =>
                `<tr><td>${escape(formatDate(x.booked_at))}</td><td>${escape(x.account_name ?? '')}</td><td class="num">${escape(money(-x.amount, x.currency))}</td><td class="num">${escape(money(x.consumed, x.currency))}</td><td class="num">${escape(money(x.remaining, x.currency))}${x.remaining > 0 ? ' <span class="muted">nevyúčtováno</span>' : ''}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : '<p class="muted">Za posledních 90 dní není žádný výběr z bankomatu rozpoznaný z bankovních pohybů.</p>') +
      (recent.truncated
        ? '<p class="muted">Výběrů je víc než 500; zobrazeny jsou nejnovější.</p>'
        : '');

    const where = personFilter ? ' AND (c.person_id = ?2 OR c.recipient_person_id = ?2)' : '';
    const list = await scope
      .prepare(
        `SELECT c.id, c.occurred_at, c.amount, c.currency, c.person_id, c.recipient_person_id, c.category_id, c.note,
          c.withdrawal_transaction_id, t.booked_at AS w_booked_at, t.amount AS w_amount, a.name AS w_account
         FROM cash_entries c
         LEFT JOIN transactions t ON t.tenant_id = ?1 AND t.id = c.withdrawal_transaction_id
         LEFT JOIN accounts a ON a.tenant_id = ?1 AND a.id = t.account_id
         WHERE c.tenant_id = ?1${where} ORDER BY c.occurred_at DESC, c.created_at DESC, c.id LIMIT ${LIST_LIMIT + 1}`,
        ...(personFilter ? [personFilter] : []),
      )
      .all<ListRow>();
    const unlinked = await scope
      .prepare(
        `SELECT currency, count(*) AS n, sum(-amount) AS total FROM cash_entries
         WHERE tenant_id = ?1 AND amount < 0 AND recipient_person_id IS NULL AND withdrawal_transaction_id IS NULL GROUP BY currency ORDER BY currency`,
      )
      .all<{ currency: string; n: number; total: number }>();
    const rows = await Promise.all(
      list.results.slice(0, LIST_LIMIT).map(async (r) => {
        const kind = r.recipient_person_id ? 'handover' : r.amount < 0 ? 'expense' : 'income';
        const person = r.recipient_person_id
          ? `${names.get(r.person_id ?? '') ?? '?'} → ${names.get(r.recipient_person_id) ?? '?'}`
          : (names.get(r.person_id ?? '') ?? 'neuvedena');
        const source = r.withdrawal_transaction_id
          ? `Výběr ${formatDate(r.w_booked_at)}${r.w_account ? `, ${r.w_account}` : ''}`
          : kind === 'expense'
            ? 'bez propojení'
            : '';
        return `<tr><td>${escape(formatDate(r.occurred_at))}</td><td>${escape(KIND_LABELS[kind])}</td><td>${escape(person)}</td><td>${escape(r.note ?? '')}</td><td>${escape(r.category_id ? (categoryNames.get(r.category_id) ?? '') : '')}</td><td class="num">${escape(money(r.amount, r.currency))}</td><td>${escape(source)}</td>${owner ? `<td>${await entryForms(scope, r, options, allPersons)}</td>` : ''}</tr>`;
      }),
    );
    const table = rows.length
      ? `<div class="table-wrap"><table class="cash-table"><thead><tr><th>Datum</th><th>Typ</th><th>Osoba</th><th>Účel</th><th>Kategorie</th><th class="num">Částka</th><th>Zdroj hotovosti</th>${owner ? '<th>Akce</th>' : ''}</tr></thead><tbody>${rows.join('')}</tbody></table></div>${list.results.length > LIST_LIMIT ? `<p class="muted">Zobrazeno posledních ${LIST_LIMIT} záznamů.</p>` : ''}`
      : `<p class="muted">${personFilter ? 'Pro tuto osobu není žádný záznam.' : 'Zatím žádná hotovost.'}</p>`;
    const coverage = unlinked.results.length
      ? callout(
          'info',
          `<p>Hotovostní výdaje bez propojení s výběrem: ${unlinked.results.map((u) => `${u.n} (${escape(money(u.total, u.currency))})`).join(', ')}. Pokud byly zaplacené z výběru z bankomatu, propojte je, jinak se v přehledech výdaj započte u výběru i u útraty.</p>`,
        )
      : '';
    const history = owner ? await historySection(scope) : '';
    return c.html(
      await tenantPage(
        c,
        'Hotovost',
        `<div class="cash"><h1>Hotovost</h1>${form}` +
          `<h2>Výběry z bankomatu za 90 dní ${infoTip('hotovost-prehledy', REPORT_HELP, 'Jak se hotovost počítá v přehledech')}</h2>${withdrawalTable}` +
          `<h2>Záznamy hotovosti</h2>${coverage}${filterForm(
            base(scope),
            [
              selectField(
                'osoba',
                'Osoba',
                allPersons.map((p) => [p.id, p.name]),
                personFilter,
              ),
            ],
            Boolean(personFilter),
          )}${table}${history}</div>`,
        { toasts: toasts(c) },
      ),
    );
  });

  app.post('/', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const userId = c.get('user').id;
    const form = await c.req.parseBody();
    const sentence = str(form.veta);
    const date = str(form.datum);
    const requestId = str(form.pozadavek);
    if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return c.text('Neplatný formulář', 400);
    const back = `${base(scope)}?${new URLSearchParams({ veta: sentence, datum: date })}`;
    if (await requestSaved(scope, requestId)) return formResult(c, 'cash_duplicate', base(scope));
    const persons = await activePersons(scope);
    const parsed = parseCashSentence(sentence, persons, { today: pragueDate(), date });
    if (!parsed.ok) return formResult(c, 'cash_failed', back, { s: parsed.errors.join(' ') });
    if (fingerprint(parsed.value) !== str(form.ocekavano))
      return formResult(c, 'cash_failed', back, {
        s: 'Výsledek rozkladu se od náhledu liší (mezitím se změnily osoby nebo datum). Zkontrolujte náhled a uložte znovu.',
      });
    const choice = str(form.vyber);
    if (parsed.value.kind === 'expense' && !choice) {
      const candidates = await linkCandidates(scope, parsed.value);
      if (candidates.items.length || candidates.truncated)
        return formResult(c, 'cash_failed', back, {
          s: 'Zvolte výběr z bankomatu, ze kterého byla útrata zaplacena, nebo možnost Nepropojovat.',
        });
    }
    try {
      const saved = await saveCash(scope, {
        parsed: parsed.value,
        categoryId: str(form.kategorie) || null,
        withdrawalId: choice && choice !== 'zadny' ? choice : null,
        requestId,
        userId,
      });
      return formResult(c, 'cash_saved', base(scope), { id: saved.changeSetId });
    } catch (error) {
      return failure(c, error, back, () => requestSaved(scope, requestId));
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
        return formResult(c, 'cash_failed', base(scope), {
          s: 'Změnu nejde vrátit: záznam se mezitím změnil nebo už je vrácená.',
        });
      return failure(c, error, base(scope));
    }
    return formResult(c, 'cash_reverted', base(scope));
  });

  app.post('/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const entry = await shownEntry(scope, c.req.param('id'), form);
    if (entry === null) return c.notFound();
    if (typeof entry === 'string') return formResult(c, 'cash_failed', base(scope), { s: entry });
    const date = str(form.datum).trim();
    const today = pragueDate();
    if (!validDate(date) || date > today || date < '2000-01-01')
      return formResult(c, 'cash_failed', base(scope), {
        s: 'Datum musí být platné, nejdřív 1. 1. 2000 a ne v budoucnu.',
      });
    const amount = parseMoneyInput(str(form.castka), entry.currency);
    if (typeof amount === 'string') return formResult(c, 'cash_failed', base(scope), { s: amount });
    const note = str(form.ucel).replace(/\s+/g, ' ').trim();
    if (!note || note.length > MAX_PURPOSE)
      return formResult(c, 'cash_failed', base(scope), {
        s: `Účel je povinný (nejvýš ${MAX_PURPOSE} znaků).`,
      });
    try {
      const saved = await editCash(scope, c.get('user').id, entry, {
        date,
        amount,
        note,
        categoryId: str(form.kategorie) || null,
        personId: str(form.osoba) || null,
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
      return saved
        ? formResult(c, 'cash_updated', base(scope), { id: saved.changeSetId })
        : formResult(c, 'cash_unchanged', base(scope));
    } catch (error) {
      return failure(c, error, base(scope));
    }
  });

  app.post('/:id/propojit', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const entry = await shownEntry(scope, c.req.param('id'), form);
    if (entry === null) return c.notFound();
    if (typeof entry === 'string') return formResult(c, 'cash_failed', base(scope), { s: entry });
    const choice = str(form.vyber);
    if (!choice)
      return formResult(c, 'cash_failed', base(scope), { s: 'Vyberte výběr z bankomatu.' });
    try {
      const id = await linkCash(scope, c.get('user').id, entry, choice);
      return formResult(c, 'cash_linked', base(scope), { id });
    } catch (error) {
      return failure(c, error, base(scope));
    }
  });

  app.post('/:id/odpojit', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const entry = await shownEntry(scope, c.req.param('id'), form);
    if (entry === null) return c.notFound();
    if (typeof entry === 'string') return formResult(c, 'cash_failed', base(scope), { s: entry });
    try {
      const id = await unlinkCash(scope, c.get('user').id, entry, str(form.vyber));
      return formResult(c, 'cash_unlinked', base(scope), { id });
    } catch (error) {
      return failure(c, error, base(scope));
    }
  });

  app.post('/:id/smazat', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    if (!confirmed(form)) return formResult(c, 'confirm_required', base(scope));
    const entry = await shownEntry(scope, c.req.param('id'), form);
    if (entry === null) return c.notFound();
    if (typeof entry === 'string') return formResult(c, 'cash_failed', base(scope), { s: entry });
    try {
      const id = await deleteCash(scope, c.get('user').id, entry);
      return formResult(c, 'cash_deleted', base(scope), { id });
    } catch (error) {
      return failure(c, error, base(scope));
    }
  });

  return app;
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
    return formResult(c, 'cash_duplicate', base(c.get('tenant')));
  if (error instanceof ChangeError) return formResult(c, 'cash_failed', back, { s: STALE });
  const message = cashFailure(error);
  if (message) return formResult(c, 'cash_failed', back, { s: message });
  throw error;
}

async function historySection(scope: TenantScope): Promise<string> {
  const sets = await scope
    .prepare(
      `SELECT id, description, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui'
       AND description IN (SELECT value FROM json_each(?2)) ORDER BY applied_at DESC, id LIMIT 10`,
      JSON.stringify(Object.values(CASH_DESCRIPTIONS)),
    )
    .all<{ id: string; description: string; status: string; applied_at: string | null }>();
  if (!sets.results.length) return '';
  return `<h2>Poslední změny hotovosti</h2><ul class="plain">${sets.results
    .map(
      (s) =>
        `<li>${escape(formatDate(s.applied_at))} – ${escape(s.description.replace('Hotovost: ', ''))} – ${s.status === 'reverted' ? 'vráceno' : 'provedeno'}${s.status === 'applied' ? `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(s.id)}/vratit" class="inline">${button('Vrátit', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
    )
    .join('')}</ul>`;
}
