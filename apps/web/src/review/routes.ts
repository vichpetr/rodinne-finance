import { Hono, type Context as HonoContext } from 'hono';
import { ChangeError, revertChangeSet } from '../changes';
import { claimFlash, formResult, toastOf, type Toast } from '../flash';
import { escape, formatDate, page, tenantPage } from '../layout';
import { filterForm, PAGE_SIZE, pageNumber, pager, selectField } from '../listing';
import { pragueDate } from '../recurrence/run';
import { addMonths, lastDay } from '../reports';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, confirmAction, confirmed, infoTip, linkButton } from '../ui';
import {
  FREQUENCIES,
  FREQUENCY_LABELS,
  MAX_GRACE_DAYS,
  MAX_TRACKING,
  MIN_TRACKING,
  type Expectation,
} from './coverage';
import {
  createExpectation,
  deleteExpectation,
  editExpectation,
  ExpectationError,
  expectationFailure,
  expectationState,
  loadExpectations,
  requestSaved,
  REVIEW_DESCRIPTIONS,
  shownExpectation,
  type ExpectationInput,
} from './expectations';
import { Context, GROUPS, type ReviewFilter } from './read';

const UNDOABLE = new Set(['review_saved', 'review_deleted']);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/ke-kontrole`;
const settingsPath = (scope: TenantScope) => `${base(scope)}/ocekavane-vypisy`;

const HELP =
  '<p>Seznam jen čte: nic nepotvrzuje, nepáruje ani neopravuje. Každá položka odkazuje na detail nebo na stávající akci (Pohyby, Výpisy, E-maily, Ke schválení).</p>' +
  '<p>Chybějící výpis se hlásí jen u účtu s výslovně nastaveným očekávaným výpisem (jak často chodí, od kdy se sleduje a lhůta po konci období). Období před začátkem sledování, neukončené období a období ve lhůtě se nehlásí. Pokrytí se počítá jako sjednocení dnů nahraných výpisů, překryvy se nesčítají.</p>' +
  '<p>Nesedící zůstatek je jen odchylka podle samotného výpisu (počáteční zůstatek + pohyby ≠ konečný). Výpis bez zůstatků (CSV, XLSX) je neověřitelný, ne nesedící ani potvrzený. Pohyb navázaný na výpis neznamená, že jsou nahrané všechny výpisy účtu. Platba z oznámení banky je předběžná a není důkazem zaúčtování.</p>';

type Query = { od: string; do: string; ucet: string; osoba: string };

function toasts(c: HonoContext<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  const scope = c.get('tenant');
  if (UNDOABLE.has(flash.k) && flash.id && scope.can('transactions', 'write'))
    toast.action = `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

/** Filtr z adresy: měsíce `od`/`do` (YYYY-MM, volitelné), účet a osoba (vlastník účtu). RangeError = neplatné. */
function parseQuery(c: HonoContext<AppEnv>): { q: Query; filter: ReviewFilter } {
  const v = (name: string) => (c.req.query(name) ?? '').trim();
  const q: Query = { od: v('od'), do: v('do'), ucet: v('ucet'), osoba: v('osoba') };
  if (q.od) addMonths(q.od, 0);
  if (q.do) addMonths(q.do, 0);
  if (q.od && q.do && q.od > q.do) throw new RangeError('Měsíc od nesmí být po měsíci do.');
  return {
    q,
    filter: {
      from: q.od ? `${q.od}-01` : null,
      to: q.do ? lastDay(q.do) : null,
      account: q.ucet,
      person: q.osoba,
    },
  };
}

async function filterLists(scope: TenantScope) {
  const [accounts, persons] = await scope.batch([
    scope.prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1 ORDER BY name, id'),
    scope.prepare('SELECT id, name FROM persons WHERE tenant_id = ?1 ORDER BY name, id'),
  ]);
  return {
    accounts: accounts!.results as { id: string; name: string }[],
    persons: persons!.results as { id: string; name: string }[],
  };
}

const href = (path: string, params: Record<string, string>) => {
  const s = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
  return s ? `${path}?${s}` : path;
};

export function reviewRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'read');
    let parsed: ReturnType<typeof parseQuery>;
    try {
      parsed = parseQuery(c);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      return c.html(
        page(
          'Neplatné období',
          `<h1>Neplatné období</h1><p>${escape(e.message)}</p><a href="${base(scope)}">Zpět na seznam ke kontrole</a>`,
        ),
        400,
      );
    }
    const { q, filter } = parsed;
    const ctx = new Context(pragueDate());
    const groups = GROUPS.filter((g) => g.visible(scope));
    const [counts, lists, unset] = await Promise.all([
      Promise.all(groups.map((g) => g.count(scope, filter, ctx))),
      filterLists(scope),
      scope
        .prepare(
          `SELECT count(*) AS n FROM accounts a WHERE a.tenant_id = ?1 AND a.closed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM statement_expectations e WHERE e.tenant_id = ?1 AND e.account_id = a.id)`,
        )
        .first<{ n: number }>(),
    ]);
    const requested = c.req.query('skupina') ?? '';
    const selectedIndex = (() => {
      const i = groups.findIndex((g) => g.key === requested);
      if (i >= 0) return i;
      const first = counts.findIndex((n) => n.total > 0);
      return first;
    })();
    const chip = (g: (typeof groups)[number], i: number) => {
      const n = counts[i]!;
      const current = i === selectedIndex ? ' aria-current="true"' : '';
      const tone = n.total ? ` rv-${g.tone}` : '';
      return `<a class="rv-group${tone}" href="${escape(href(base(scope), { ...q, skupina: g.key }))}"${current}><span class="rv-label">${escape(g.label)}</span> <span class="chip-count rv-count">${n.total}${n.truncated ? '+' : ''}</span></a>`;
    };
    const open = groups.map((g, i) => (counts[i]!.total ? chip(g, i) : '')).join('');
    const empty = groups.filter((_, i) => !counts[i]!.total);
    const emptyCurrent = empty.some((g) => groups.indexOf(g) === selectedIndex);
    const tiles =
      (open
        ? `<nav class="chip-filter rv-groups" aria-label="Skupiny s nálezy">${open}</nav>`
        : '') +
      (empty.length
        ? `<details class="rv-empty"${emptyCurrent || !open ? ' open' : ''}><summary>Bez nálezů (${empty.length})</summary><nav class="chip-filter rv-groups" aria-label="Skupiny bez nálezů">${empty.map((g) => chip(g, groups.indexOf(g))).join('')}</nav></details>`
        : '');
    const filterActive = Object.values(q).some(Boolean);
    const filters = filterForm(
      base(scope),
      [
        `<input type="hidden" name="skupina" value="${escape(groups[selectedIndex]?.key ?? '')}">`,
        `<label>Od <input type="month" name="od" value="${escape(q.od)}" min="2000-01" max="2100-12"></label>`,
        `<label>Do <input type="month" name="do" value="${escape(q.do)}" min="2000-01" max="2100-12"></label>`,
        selectField(
          'ucet',
          'Účet',
          lists.accounts.map((a) => [a.id, a.name]),
          q.ucet,
        ),
        selectField(
          'osoba',
          'Osoba',
          [
            ['bez', 'Vlastník účtu neznámý'],
            ...lists.persons.map((p): [string, string] => [p.id, p.name]),
          ],
          q.osoba,
        ),
      ],
      filterActive,
    );

    let list: string;
    const group = groups[selectedIndex];
    if (group) {
      const total = counts[selectedIndex]!.total;
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const pageNo = Math.min(pageNumber(c.req.query('strana')), pages);
      const loaded = await group.load(scope, filter, ctx, (pageNo - 1) * PAGE_SIZE);
      const notes: string[] = [];
      const ignored = [
        !group.filters.period && (q.od || q.do) ? 'období' : '',
        !group.filters.account && (q.ucet || q.osoba) ? 'účtu a osoby' : '',
      ].filter(Boolean);
      if (ignored.length)
        notes.push(
          callout('info', `<p>Filtr ${ignored.join(' ani ')} se na tuto skupinu nevztahuje.</p>`),
        );
      if (loaded.truncated)
        notes.push(
          callout(
            'warning',
            '<p>Zdrojových záznamů je příliš mnoho, seznam je neúplný. Zužte období nebo účet.</p>',
          ),
        );
      const bulk = group.bulk?.(`/t/${encodeURIComponent(scope.tenantId)}`);
      const rows = loaded.rows.length
        ? `<div class="table-wrap" role="region" tabindex="0" aria-label="${escape(group.label)}"><table><thead><tr><th>Období</th><th>Co</th><th>Důvod</th><th>Aktuální stav</th><th>Odkaz</th></tr></thead><tbody>${loaded.rows
            .map(
              (r) =>
                `<tr><td class="nowrap">${escape(r.period)}</td><td class="wrap">${escape(r.subject)}</td><td class="wrap">${escape(r.reason)}</td><td class="wrap">${escape(r.state)}</td><td><div class="review-links">${r.links
                  .map((l) => `<a href="${escape(l.href)}">${escape(l.label)}</a>`)
                  .join('')}</div></td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : '<p class="muted">V této skupině nic není.</p>';
      list =
        `<section class="card rv-list" aria-labelledby="skupina"><div class="card-head"><div><h2 id="skupina">${escape(group.label)}</h2><p class="muted small">${escape(group.description)}</p></div></div>` +
        (bulk ? `<p>${linkButton(bulk.label, bulk.href, { variant: 'secondary' })}</p>` : '') +
        notes.join('') +
        rows +
        pager(base(scope), { ...q, skupina: group.key }, pageNo, loaded.total) +
        '</section>';
    } else {
      list = '<p class="muted">Nic nečeká na kontrolu.</p>';
    }

    const unsetNote = unset?.n
      ? `<p class="muted">${unset.n} ${unset.n === 1 ? 'účet nemá' : unset.n < 5 ? 'účty nemají' : 'účtů nemá'} nastavené očekávané výpisy; chybějící výpisy se u ${unset.n === 1 ? 'něj' : 'nich'} nehlásí. <a href="${escape(settingsPath(scope))}">Očekávané výpisy</a></p>`
      : `<p class="muted"><a href="${escape(settingsPath(scope))}">Očekávané výpisy</a></p>`;
    return c.html(
      await tenantPage(
        c,
        'Ke kontrole',
        `<div class="page-header"><div><h1>Ke kontrole ${infoTip('ke-kontrole', HELP, 'Jak seznam funguje')}</h1><div class="page-sub">Co čeká na vaši kontrolu. Seznam jen čte, každá položka vede na detail nebo akci.</div></div></div>${tiles}${filters}${list}${unsetNote}`,
        { toasts: toasts(c) },
      ),
    );
  });

  app.get('/ocekavane-vypisy', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'read');
    const owner = scope.can('transactions', 'write');
    const [accounts, expectations] = await Promise.all([
      scope
        .prepare(
          `SELECT a.id, a.name, a.kind, a.closed_at, (SELECT name FROM persons WHERE tenant_id = ?1 AND id = a.owner_person_id) AS owner_name
           FROM accounts a WHERE a.tenant_id = ?1 ORDER BY a.closed_at IS NOT NULL, a.name, a.id`,
        )
        .all<{
          id: string;
          name: string;
          kind: string;
          closed_at: string | null;
          owner_name: string | null;
        }>(),
      loadExpectations(scope),
    ]);
    const byAccount = new Map(expectations.map((e) => [e.account_id, e]));
    const rows = accounts.results
      .filter((a) => !a.closed_at || byAccount.has(a.id))
      .map((a) => {
        const e = byAccount.get(a.id);
        const setting = e
          ? `${FREQUENCY_LABELS[e.frequency]}, sledováno od ${formatDate(e.tracking_from)}, lhůta ${e.grace_days} dní`
          : 'nenastaveno – chybějící výpisy se nehlásí';
        const form =
          owner && !a.closed_at ? (e ? editForm(scope, e) : createForm(scope, a.id)) : '';
        return `<tr><td>${escape(a.name)}${a.closed_at ? ' <span class="muted">(zrušený)</span>' : ''}<div class="muted">${escape(a.owner_name ?? 'vlastník neznámý')}</div></td><td>${escape(setting)}</td>${owner ? `<td>${form}</td>` : ''}</tr>`;
      })
      .join('');
    const table = rows
      ? `<div class="table-wrap" role="region" tabindex="0" aria-label="Očekávané výpisy"><table><thead><tr><th>Účet</th><th>Nastavení</th>${owner ? '<th>Upravit</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>`
      : '<p class="muted">Žádné účty.</p>';
    return c.html(
      await tenantPage(
        c,
        'Očekávané výpisy',
        `<p><a href="${escape(base(scope))}">← Ke kontrole</a></p><h1>Očekávané výpisy</h1>` +
          `<p>Chybějící výpis se hlásí jen u účtu, kde je výslovně nastaveno, jak často výpis chodí (kalendářní měsíc, čtvrtletí nebo rok), od kdy se sleduje a kolik dní po konci období na něj čekat. Nic se nepředpokládá: bez nastavení se u účtu nic nehlásí. Období před začátkem sledování se nekontroluje; období se začátkem sledování uprostřed se kontroluje jen od tohoto dne.</p>` +
          table +
          (owner ? await historySection(scope) : ''),
        { toasts: toasts(c) },
      ),
    );
  });

  app.post('/ocekavane-vypisy', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const back = settingsPath(scope);
    const requestId = str(form.pozadavek);
    if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return c.text('Neplatný formulář', 400);
    if (await requestSaved(scope, requestId)) return formResult(c, 'review_duplicate', back);
    try {
      const saved = await createExpectation(
        scope,
        c.get('user').id,
        str(form.ucet),
        input(form),
        requestId,
      );
      return formResult(c, 'review_saved', back, { id: saved.changeSetId });
    } catch (error) {
      if (!(error instanceof ExpectationError) && (await requestSaved(scope, requestId)))
        return formResult(c, 'review_duplicate', back);
      return failure(c, error, back);
    }
  });

  app.post('/ocekavane-vypisy/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const back = settingsPath(scope);
    const shown = await shownExpectation(scope, c.req.param('id'), str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'review_failed', back, { s: shown });
    try {
      const id = await editExpectation(scope, c.get('user').id, shown, input(form));
      return id
        ? formResult(c, 'review_saved', back, { id })
        : formResult(c, 'review_unchanged', back);
    } catch (error) {
      return failure(c, error, back);
    }
  });

  app.post('/ocekavane-vypisy/:id/zrusit', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const back = settingsPath(scope);
    if (!confirmed(form)) return formResult(c, 'confirm_required', back);
    const shown = await shownExpectation(scope, c.req.param('id'), str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'review_failed', back, { s: shown });
    try {
      const id = await deleteExpectation(scope, c.get('user').id, shown);
      return formResult(c, 'review_deleted', back, { id });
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
    if (!set || !(Object.values(REVIEW_DESCRIPTIONS) as string[]).includes(set.description ?? ''))
      return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch (error) {
      if (error instanceof ChangeError || expectationFailure(error))
        return formResult(c, 'review_failed', settingsPath(scope), {
          s: 'Změnu nejde vrátit: nastavení se mezitím změnilo nebo už je vrácená.',
        });
      throw error;
    }
    return formResult(c, 'review_reverted', settingsPath(scope));
  });

  return app;
}

function input(form: Record<string, unknown>): ExpectationInput {
  return { frequency: str(form.frekvence), trackingFrom: str(form.od), graceDays: str(form.lhuta) };
}

function failure(c: HonoContext<AppEnv>, error: unknown, back: string): Response {
  if (error instanceof ExpectationError)
    return formResult(c, 'review_failed', back, { s: error.message });
  const message = expectationFailure(error);
  if (message) return formResult(c, 'review_failed', back, { s: message });
  throw error;
}

function fields(e: Expectation | null): string {
  return (
    `<label>Jak často <select name="frekvence" required>${e ? '' : '<option value="">vyberte</option>'}${FREQUENCIES.map(
      (f) =>
        `<option value="${f}"${e?.frequency === f ? ' selected' : ''}>${FREQUENCY_LABELS[f]}</option>`,
    ).join('')}</select></label>` +
    `<label>Sledovat od <input type="date" name="od" required min="${MIN_TRACKING}" max="${MAX_TRACKING}" value="${escape(e?.tracking_from ?? '')}"></label>` +
    `<label>Lhůta (dní po konci období) <input type="number" name="lhuta" required min="0" max="${MAX_GRACE_DAYS}" step="1" inputmode="numeric" value="${e ? e.grace_days : ''}" placeholder="např. 10"></label>`
  );
}

function createForm(scope: TenantScope, accountId: string): string {
  return `<details><summary>Nastavit</summary><form method="post" action="${escape(settingsPath(scope))}" class="stack"><input type="hidden" name="pozadavek" value="${crypto.randomUUID()}"><input type="hidden" name="ucet" value="${escape(accountId)}">${fields(null)}<div class="actions">${button('Nastavit', { icon: 'plus' })}</div></form></details>`;
}

function editForm(scope: TenantScope, e: Expectation): string {
  const action = `${settingsPath(scope)}/${encodeURIComponent(e.id)}`;
  const state = expectationState(e);
  return (
    `<details><summary>Upravit</summary><form method="post" action="${escape(action)}" class="stack"><input type="hidden" name="stav" value="${escape(state)}">${fields(e)}<div class="actions">${button('Uložit', { icon: 'save' })}</div></form></details>` +
    confirmAction({
      action: `${action}/zrusit`,
      text: 'Zrušit sledování',
      icon: 'close',
      trigger: 'reject',
      question:
        'Zrušit očekávané výpisy tohoto účtu? Chybějící výpisy se u něj přestanou hlásit. Změnu lze vrátit.',
      confirm: 'Ano, zrušit',
      hidden: { stav: state },
    })
  );
}

async function historySection(scope: TenantScope): Promise<string> {
  const sets = await scope
    .prepare(
      `SELECT id, description, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui'
       AND description IN (SELECT value FROM json_each(?2)) ORDER BY applied_at DESC, id LIMIT 10`,
      JSON.stringify(Object.values(REVIEW_DESCRIPTIONS)),
    )
    .all<{ id: string; description: string; status: string; applied_at: string | null }>();
  if (!sets.results.length) return '';
  return `<h2>Poslední změny nastavení</h2><ul class="plain">${sets.results
    .map(
      (s) =>
        `<li>${escape(formatDate(s.applied_at))} – ${escape(s.description.replace('Ke kontrole: ', ''))} – ${s.status === 'reverted' ? 'vráceno' : 'provedeno'}${s.status === 'applied' ? `<form method="post" action="${escape(base(scope))}/sady/${encodeURIComponent(s.id)}/vratit" class="inline">${button('Vrátit', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
    )
    .join('')}</ul>`;
}
