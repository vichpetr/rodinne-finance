import { filterSubmit } from './filter-panel';
import { Hono, type Context } from 'hono';
import { approvalsHref } from './approval-routes';
import { claimFlash, setFlash, toastOf, type Toast } from './flash';
import { escape, tenantPage } from './layout';
import { pageNumber, pager, PAGE_SIZE } from './listing';
import { requireOwner } from './mcp/approved-changes';
import { RECURRENCES, TYPES } from './mcp/read-common';
import { ToolError } from './mcp/tools';
import {
  createRule,
  describeActions,
  describeConditions,
  formValues,
  listRules,
  loadRule,
  readForm,
  RECURRENCE_LABELS,
  removeRule,
  RuleNotFound,
  ruleNames,
  searchText,
  TEXT_CONDITIONS,
  TYPE_LABELS,
  updateRule,
  type RuleNames,
  type RuleView,
} from './rule-admin';
import { ChangeError, revertChangeSet } from './changes';
import { normalizeRuleText, reapplyRules, REAPPLY_DESCRIPTION } from './rules';
import type { TenantScope } from './tenancy';
import { categoryOptions } from './transactions';
import type { AppEnv } from './types';
import { button, callout, confirmAction, confirmed, iconLink, infoTip, linkButton } from './ui';

const base = (tenantId: string) => `/t/${encodeURIComponent(tenantId)}/pravidla`;
const isWriter = (t: TenantScope) =>
  t.membership.role === 'owner' && t.can('transactions', 'write');

const UNDOABLE = new Set([
  'rules_reapplied',
  'rule_created',
  'rule_updated',
  'rule_deleted',
  'rule_disabled',
]);

/** Po uložení nabídne hláška „Vrátit“ přes existující vrácení sady změn a vrátí se sem. */
function toasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  const tenant = c.get('tenant');
  if (flash.k === 'rules_reapplied' && flash.id && isWriter(tenant))
    toast.action = `<form method="post" action="${escape(base(tenant.tenantId))}/pouzito/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  else if (UNDOABLE.has(flash.k) && flash.id && isWriter(tenant))
    toast.action = `<form method="post" action="/t/${encodeURIComponent(tenant.tenantId)}/zmeny/${encodeURIComponent(flash.id)}/vratit"><input type="hidden" name="zpet" value="pravidla"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

const plural = (n: number, one: string, few: string, many: string) =>
  n === 1 ? one : n >= 2 && n <= 4 ? few : many;

function pendingBar(tenantId: string, n: number): string {
  if (!n) return '';
  const text = `${n.toLocaleString('cs-CZ')} ${plural(n, 'návrh pravidla z vašich oprav čeká', 'návrhy pravidel z vašich oprav čekají', 'návrhů pravidel z vašich oprav čeká')} ve Ke schválení`;
  return `<a class="pending-bar" href="${escape(approvalsHref(tenantId, 'ceka', 'pravidla'))}"><span class="grow">${escape(text)}</span><span>Otevřít →</span></a>`;
}

function row(tenantId: string, rule: RuleView, names: RuleNames, write: boolean): string {
  const href = `${base(tenantId)}/${encodeURIComponent(rule.id)}`;
  const origin = rule.learned
    ? '<span class="chip chip-rule">Naučené</span>'
    : '<span class="chip chip-app">Ruční</span>';
  const actions = write
    ? `<div class="actions">${
        rule.learned ? '' : iconLink('Upravit pravidlo', 'edit', `${href}/upravit`)
      }${confirmAction({
        action: `${href}/smazat`,
        text: 'Smazat',
        question:
          'Pravidlo se přestane používat a zmizí ze seznamu. Pohyby, které už zařadilo, si zařazení ponechají. Změnu půjde vrátit.',
        confirm: 'Smazat pravidlo',
        trigger: 'reject',
      })}</div>`
    : '';
  return `<tr><td class="wrap"><div>${describeConditions(rule.conditions, names)}</div><div class="muted small">${escape(rule.name)} · priorita ${rule.priority.toLocaleString('cs-CZ')}</div></td><td class="wrap">${describeActions(rule.actions, names)}</td><td>${origin}</td><td class="num">${rule.used.toLocaleString('cs-CZ')}×</td>${write ? `<td class="rule-actions">${actions}</td>` : ''}</tr>`;
}

function optionList(options: [string, string][], current: string | undefined): string {
  return options
    .map(
      ([v, l]) =>
        `<option value="${escape(v)}"${v === (current ?? '') ? ' selected' : ''}>${escape(l)}</option>`,
    )
    .join('');
}

const DIRECTION_LABELS: Record<string, string> = {
  income: 'jen příjem',
  expense: 'jen výdaj',
  both: 'příjem i výdaj',
};
const directionLabel = (d: string) => DIRECTION_LABELS[d] ?? d;

async function formPage(
  c: Context<AppEnv>,
  opts: {
    rule?: RuleView;
    values: Record<string, string>;
    error?: string;
    removePattern?: boolean;
  },
  status: 200 | 400 = 200,
) {
  const tenant = c.get('tenant');
  const [accounts, categories] = await Promise.all([
    tenant
      .prepare(
        'SELECT id, name, closed_at FROM accounts WHERE tenant_id = ?1 AND (closed_at IS NULL OR id = ?2) ORDER BY name',
        opts.values.accountId ?? '',
      )
      .all<{ id: string; name: string; closed_at: string | null }>(),
    categoryOptions(tenant, true),
  ]);
  const v = opts.values;
  // Uzavřený účet nebo archivovaná kategorie, na které pravidlo už odkazuje, musí zůstat vybrané,
  // jinak by uložení nesouvisející změny podmínku či akci tiše odebralo.
  const accountChoices: [string, string][] = accounts.results.map((a) => [
    a.id,
    a.closed_at ? `${a.name} (uzavřený)` : a.name,
  ]);
  const closedAccount = accounts.results.some((a) => a.id === v.accountId && a.closed_at);
  if (v.accountId && !accountChoices.some(([id]) => id === v.accountId))
    accountChoices.push([v.accountId, 'neznámý účet (ponechat)']);
  const categoryChoices: [string, string][] = categories
    .filter((c) => !c.archived || c.id === v.categoryId)
    .map((c) => [c.id, `${c.label} (${directionLabel(c.direction)})`]);
  if (v.categoryId && !categoryChoices.some(([id]) => id === v.categoryId))
    categoryChoices.push([v.categoryId, 'neznámá kategorie (ponechat)']);
  const text = (name: string, label: string, extra = '') =>
    `<label>${escape(label)}<input name="${name}" value="${escape(v[name] ?? '')}" maxlength="1000"${extra}></label>`;
  const pattern = opts.rule?.conditions.pattern;
  const legacyPerson = opts.rule && Object.hasOwn(opts.rule.actions, 'personId');
  const action = opts.rule
    ? `${base(tenant.tenantId)}/${encodeURIComponent(opts.rule.id)}`
    : base(tenant.tenantId);
  const title = opts.rule ? 'Úprava pravidla' : 'Nové pravidlo';
  const body = `<div class="rules"><h1>${title}</h1>${opts.error ? callout('error', `<p>${escape(opts.error)}</p>`, true) : ''}
<form class="stack" method="post" action="${escape(action)}">
<div class="row">${text('name', 'Název', opts.rule ? ' required' : ' placeholder="Ruční pravidlo"')}<label><span>Priorita ${infoTip('priorita', 'Pravidla se zkoušejí od nejnižší priority; použije se první ruční shoda. Naučená pravidla mají přednost a doplní ji.')}</span><input type="number" name="priority" min="-1000000" max="1000000" step="1" value="${escape(v.priority ?? '100')}"></label></div>
<fieldset class="rule-part"><legend>Když (všechny vyplněné podmínky platí zároveň)</legend>
<div class="row"><label>Směr<select name="direction">${optionList(
    [
      ['', 'příjem i výdaj'],
      ['in', 'příjem'],
      ['out', 'výdaj'],
    ],
    v.direction,
  )}</select></label><label>Účet<select name="accountId">${optionList(
    [['', 'kterýkoli'], ...accountChoices],
    v.accountId,
  )}</select></label></div>
${closedAccount ? '<p class="muted small">Vybraný účet je uzavřený. Pravidlo s ním nejde uložit: zvolte jiný účet nebo „kterýkoli“, podmínka se sama neodebere.</p>' : ''}
<div class="row">${TEXT_CONDITIONS.slice(0, 3)
    .map(([key, label]) => text(key, label))
    .join('')}</div>
<div class="row">${TEXT_CONDITIONS.slice(3)
    .map(([key, label]) => text(key, label))
    .join('')}</div>
<div class="row">${text('amountMin', 'Částka od', ' inputmode="decimal" placeholder="např. -5000"')}${text('amountMax', 'Částka do', ' inputmode="decimal"')}</div>
<p class="muted small">Částky jsou v měně pohybu se znaménkem: výdaj je záporný. Text se porovnává bez ohledu na velikost písmen a diakritiku.</p>
${
  typeof pattern === 'string'
    ? `<p>Stávající vzor: <code>${escape(pattern)}</code></p><label class="check"><input type="checkbox" name="odebrat_vzor" value="1"${opts.removePattern ? ' checked' : ''}> Odebrat vzor</label><p class="muted small">Vzor (regulární výraz) v aplikaci nejde zadat ani změnit, jen ponechat nebo odebrat.</p>`
    : ''
}
</fieldset>
<fieldset class="rule-part"><legend>Zařadit do</legend>
<div class="row"><label>Kategorie<select name="categoryId">${optionList(
    [['', 'beze změny kategorie'], ...categoryChoices],
    v.categoryId,
  )}</select></label><label>Typ<select name="type">${optionList(
    [['', 'podle kategorie'], ...TYPES.map((t): [string, string] => [t, TYPE_LABELS[t]])],
    v.type,
  )}</select></label><label>Pravidelnost<select name="recurrence">${optionList(
    [['', 'nenastavovat'], ...RECURRENCES.map((r): [string, string] => [r, RECURRENCE_LABELS[r]])],
    v.recurrence,
  )}</select></label></div>
<p class="muted small">Kategorie musí sedět ke směru, který podmínky připouštějí. Osobu pravidlo nenastavuje: určuje ji vlastník účtu.</p>
${legacyPerson ? '<p class="muted small">Toto starší pravidlo nastavovalo osobu. Při uložení se toto nastavení odebere.</p>' : ''}
</fieldset>
<div class="actions">${button(opts.rule ? 'Uložit pravidlo' : 'Vytvořit pravidlo', { icon: 'save' })}${linkButton('Zpět', base(tenant.tenantId), { variant: 'secondary' })}</div>
</form></div>`;
  return c.html(await tenantPage(c, title, body), status);
}

function stringValues(body: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(body).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
}

async function ruleOr404(c: Context<AppEnv>): Promise<RuleView | null> {
  try {
    return await loadRule(c.get('tenant'), c.req.param('id')!);
  } catch (error) {
    if (error instanceof RuleNotFound) return null;
    throw error;
  }
}

export function ruleRoutes() {
  const app = new Hono<AppEnv>();
  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const write = isWriter(tenant);
    const query = (c.req.query('hledat') ?? '').trim().slice(0, 100);
    const page = pageNumber(c.req.query('strana'));
    const [rules, names, pending] = await Promise.all([
      listRules(tenant),
      ruleNames(tenant),
      tenant
        .prepare(
          "SELECT COUNT(*) AS n FROM rule_suggestions WHERE tenant_id = ?1 AND status = 'pending'",
        )
        .first<{ n: number }>(),
    ]);
    const needle = normalizeRuleText(query);
    const found = needle ? rules.filter((r) => searchText(r, names).includes(needle)) : rules;
    const shown = found.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const head = `<div class="rules-head"><h1>Pravidla ${infoTip('pravidla', 'Pravidla zařazují nové nezařazené pohyby podle podmínek. Ruční pravidla zakládáte zde nebo přes MCP (např. Clauda), naučená vznikají z vašich oprav. Každá změna je sada změn v historii a jde vrátit.', 'Jak pravidla fungují')}</h1>${write ? `<div class="inline">${linkButton('Nové pravidlo', `${base(tenant.tenantId)}/nove`, { icon: 'plus' })}<form method="post" action="${escape(base(tenant.tenantId))}/pouzit">${button('Použít pravidla znovu', { variant: 'secondary' })}</form>${infoTip('pouzit-znovu', 'Projde nezařazené pohyby a pohyby, které dřív zařadilo pravidlo, a zařadí je podle aktuálních pravidel. Ručně zařazené a spárované převody nemění. Změny jdou vrátit.')}</div>` : ''}</div>`;
    const search = `<form class="filter-bar" data-autosubmit method="get" action="${escape(base(tenant.tenantId))}" role="search"><label>Hledat <input type="search" name="hledat" value="${escape(query)}" maxlength="100"></label>${filterSubmit('Hledat')}${query ? `<a href="${escape(base(tenant.tenantId))}">Zrušit</a>` : ''}</form>`;
    const table = shown.length
      ? `<div class="table-wrap rules-table" role="region" tabindex="0" aria-label="Pravidla"><table><thead><tr><th scope="col">Když</th><th scope="col">Zařadit do</th><th scope="col">Původ</th><th scope="col" class="num">Použito ${infoTip('pouzito', 'Počet pohybů, které pravidlo zařadilo a nikdo je od té doby ručně nepřeřadil.')}</th>${write ? '<th scope="col" class="num">Akce</th>' : ''}</tr></thead><tbody>${shown
          .map((r) => row(tenant.tenantId, r, names, write))
          .join('')}</tbody></table></div>`
      : `<p class="muted">${query ? 'Hledání nic nenašlo.' : 'Zatím žádná pravidla.'}</p>`;
    const note = write
      ? ''
      : callout('info', '<p>Pravidla zakládá, upravuje a maže vlastník domácnosti.</p>');
    return c.html(
      await tenantPage(
        c,
        'Pravidla',
        `<div class="rules">${head}${pendingBar(tenant.tenantId, pending?.n ?? 0)}${note}${search}${table}${pager(base(tenant.tenantId), query ? { hledat: query } : {}, page, found.length)}</div>`,
        { toasts: toasts(c) },
      ),
    );
  });

  app.get('/nove', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    // Předvyplnění z pohybu (odkaz „Pravidlo z pohybu“); nic se neukládá, vlastník formulář potvrdí.
    const prefill = [
      'name',
      'direction',
      'accountId',
      'categoryId',
      'counterpartyExact',
      'counterpartyAccount',
    ];
    const values = Object.fromEntries(
      prefill
        .map((key) => [key, (c.req.query(key) ?? '').trim().slice(0, 200)])
        .filter(([, v]) => v),
    );
    return formPage(c, { values });
  });

  app.post('/', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    const body = await c.req.parseBody();
    try {
      const id = await createRule(
        tenant,
        c.get('user').id,
        readForm(body),
        await ruleNames(tenant),
      );
      setFlash(c, 'rule_created', { id });
    } catch (error) {
      if (error instanceof ToolError)
        return formPage(c, { values: stringValues(body), error: error.message }, 400);
      throw error;
    }
    return c.redirect(base(tenant.tenantId), 303);
  });

  app.get('/:id/upravit', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    const rule = await ruleOr404(c);
    if (!rule) return c.notFound();
    if (rule.learned)
      return c.html(
        await tenantPage(
          c,
          'Úprava pravidla',
          `<div class="rules"><h1>Úprava pravidla</h1>${callout('info', `<p>Naučené pravidlo nejde upravit, jen smazat. Opravte místo toho zařazení pohybu, aplikace se naučí nové.</p><p><a href="${escape(base(tenant.tenantId))}">Zpět na pravidla</a></p>`)}</div>`,
        ),
        409,
      );
    return formPage(c, { rule, values: formValues(rule) });
  });

  app.post('/pouzit', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    const result = await reapplyRules(tenant, c.get('user').id);
    setFlash(c, 'rules_reapplied', {
      n: {
        zmeneno: result.classified,
        prohlednuto: result.examined,
        sad: result.changeSetIds.length,
      },
      ...(result.changeSetIds.length ? { id: result.changeSetIds[0] } : {}),
    });
    return c.redirect(base(tenant.tenantId), 303);
  });

  /** Vrátí jedno použití pravidel: danou sadu a další sady téhož běhu (stejný autor, do dvou minut). */
  app.post('/pouzito/:id/vratit', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    const first = await tenant
      .prepare(
        "SELECT author_user_id, created_at FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'system' AND description = ?3",
        c.req.param('id'),
        REAPPLY_DESCRIPTION,
      )
      .first<{ author_user_id: string | null; created_at: string }>();
    if (!first) return c.notFound();
    const sets = await tenant
      .prepare(
        `SELECT id FROM change_sets WHERE tenant_id = ?1 AND source = 'system' AND description = ?2
           AND status = 'applied' AND author_user_id IS ?3 AND created_at >= ?4
           AND created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?4, '+2 minutes')
         ORDER BY created_at DESC, id DESC`,
        REAPPLY_DESCRIPTION,
        first.author_user_id,
        first.created_at,
      )
      .all<{ id: string }>();
    try {
      for (const set of sets.results) await revertChangeSet(tenant, set.id, c.get('user').id);
    } catch (error) {
      if (!(error instanceof ChangeError)) throw error;
      setFlash(c, 'rule_failed', {
        s: 'Část změn nejde vrátit: pohyby se mezitím změnily jinak. Zbytek vraťte v Historii.',
      });
      return c.redirect(base(tenant.tenantId), 303);
    }
    setFlash(c, sets.results.length ? 'change_reverted' : 'rule_unchanged');
    return c.redirect(base(tenant.tenantId), 303);
  });

  app.post('/:id', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    const rule = await ruleOr404(c);
    if (!rule) return c.notFound();
    const body = await c.req.parseBody();
    try {
      const id = await updateRule(
        tenant,
        c.get('user').id,
        rule,
        readForm(body),
        await ruleNames(tenant),
      );
      if (id) setFlash(c, 'rule_updated', { id });
      else setFlash(c, 'rule_unchanged');
    } catch (error) {
      if (error instanceof ToolError)
        return formPage(
          c,
          {
            rule,
            values: stringValues(body),
            error: error.message,
            removePattern: body.odebrat_vzor === '1',
          },
          400,
        );
      throw error;
    }
    return c.redirect(base(tenant.tenantId), 303);
  });

  app.post('/:id/smazat', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    const rule = await ruleOr404(c);
    if (!rule) return c.notFound();
    if (!confirmed(await c.req.parseBody())) {
      setFlash(c, 'confirm_required');
      return c.redirect(base(tenant.tenantId), 303);
    }
    try {
      const result = await removeRule(tenant, c.get('user').id, rule, await ruleNames(tenant));
      setFlash(c, result.disabled ? 'rule_disabled' : 'rule_deleted', {
        id: result.changeSetId,
      });
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      setFlash(c, 'rule_failed', { s: error.message });
    }
    return c.redirect(base(tenant.tenantId), 303);
  });
  return app;
}
