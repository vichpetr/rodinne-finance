import { filterSubmit } from '../filter-panel';
import { Hono, type Context as HonoContext } from 'hono';
import { ChangeError, revertChangeSet } from '../changes';
import { claimFlash, formResult, toastOf, type Toast } from '../flash';
import { escape, formatDate, formatDateTime, page, tenantPage } from '../layout';
import { pragueDate } from '../recurrence/run';
import { addMonths } from '../reports';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip, pageHeader } from '../ui';
import { buildMonthlySummary, finishedMonth, monthName } from './data';
import { summaryFragment } from './render';
import {
  loadSends,
  MAX_REASON,
  MIN_REASON,
  resendSummary,
  ResendError,
  SENDING_TIMEOUT_MINUTES,
  summaryConfig,
  type SendRow,
} from './send';
import {
  addRecipient,
  DEFAULT_WAIT_DAYS,
  ineligibility,
  loadMembers,
  loadSettings,
  MAX_WAIT_DAYS,
  removeRecipient,
  saveSettings,
  setOptOut,
  settingsState,
  SUMMARY_DESCRIPTIONS,
  SummaryError,
  summaryFailure,
  type Member,
} from './settings';

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/souhrn`;
const UNDOABLE = new Set(['summary_saved', 'summary_recipient_added', 'summary_recipient_removed']);

const HELP =
  '<p>Souhrn se skládá ze stejných výpočtů jako Přehledy, Rozpočet, Pravidelné platby a Ke kontrole, za celý kalendářní měsíc v pražském čase. Chybějící přepočty měn, výpisy a předběžné platby z oznámení banky jsou vždy uvedené; neúplný souhrn je označený a jeho částky jsou jen známý mezisoučet.</p>' +
  '<p>Automaticky se posílá jen za poslední ukončený měsíc, nejdřív když jsou nahrané všechny očekávané výpisy, nejpozději po zvoleném počtu dní od konce měsíce (pak jako neúplný). Starší měsíce se nedoposílají. Každý příjemce dostane jen to, co smí vidět v aplikaci; čísla účtů, VS ani text bankovních zpráv e-mail neobsahuje.</p>';

const STATE_LABELS: Record<SendRow['state'], string> = {
  sending: 'odesílá se',
  sent: 'předáno k doručení',
  failed: 'nepodařilo se',
  uncertain: 'nejisté – mohlo odejít',
};

function toasts(c: HonoContext<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  const scope = c.get('tenant');
  if (UNDOABLE.has(flash.k) && flash.id && scope.can('transactions', 'write'))
    toast.action = `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

function failure(c: HonoContext<AppEnv>, error: unknown, back: string): Response {
  if (error instanceof SummaryError || error instanceof ResendError)
    return formResult(c, 'summary_failed', back, { s: error.message });
  const message = summaryFailure(error);
  if (message) return formResult(c, 'summary_failed', back, { s: message });
  throw error;
}

export function summaryRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('transactions', 'read');
    await next();
  });

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const today = pragueDate();
    const latest = finishedMonth(today);
    const requested = (c.req.query('mesic') ?? '').trim() || latest;
    try {
      addMonths(requested, 0);
      if (requested > today.slice(0, 7)) throw new RangeError('Měsíc je v budoucnosti.');
    } catch (e) {
      return c.html(
        page(
          'Neplatný měsíc',
          `<h1>Neplatný měsíc</h1><p>${escape((e as Error).message)}</p><a href="${base(scope)}">Zpět na měsíční souhrn</a>`,
        ),
        400,
      );
    }
    const owner = scope.can('transactions', 'write');
    const [settings, members] = await Promise.all([loadSettings(scope), loadMembers(scope)]);
    const summary = await buildMonthlySummary(scope, requested, {
      today,
      waitDays: settings?.wait_days ?? DEFAULT_WAIT_DAYS,
    });
    const me = members.find((m) => m.user_id === c.get('user').id);
    const own = me
      ? me.opted_out
        ? `<p>Odběr jste zrušili; souhrn vám nechodí, ani když vás vlastník vybral.</p><form method="post" action="${base(scope)}/prihlasit">${button('Znovu odebírat', { variant: 'secondary', icon: 'check' })}</form>`
        : `<p>${me.recipient_id ? 'Jste mezi příjemci souhrnu.' : 'Mezi příjemci zatím nejste; příjemce vybírá vlastník.'} Odběr můžete kdykoli zrušit; pak vám souhrn nepřijde, ani když vás vlastník vybere.</p><form method="post" action="${base(scope)}/odhlasit">${button('Zrušit odběr', { variant: 'reject', icon: 'close' })}</form>`
      : '';
    const monthForm = `<form class="filter-bar" data-autosubmit method="get" action="${escape(base(scope))}"><label>Měsíc <input type="month" name="mesic" value="${escape(requested)}" max="${escape(today.slice(0, 7))}"></label>${filterSubmit('Zobrazit')}</form>`;
    const preview =
      `<h2>Náhled ${requested === latest ? '(poslední ukončený měsíc)' : `za ${escape(monthName(requested))}`}</h2>` +
      `<p class="muted">Náhled podle vašeho přístupu a dnešních dat. Každý příjemce dostane verzi podle svého přístupu.${requested > latest ? ' Měsíc ještě neskončil, data nejsou konečná.' : ''}</p>` +
      `<div class="card summary-preview">${summaryFragment(summary)}</div>`;
    const ownerPart = owner ? await ownerSection(c, scope, members, settings) : '';
    return c.html(
      await tenantPage(
        c,
        'Měsíční souhrn',
        `${pageHeader(`Měsíční souhrn ${infoTip('souhrn', HELP, 'Jak souhrn funguje')}`, 'E-mail se souhrnem posledního ukončeného měsíce pro vybrané členy domácnosti.', monthForm)}${preview}${own}${ownerPart}`,
        { toasts: toasts(c) },
      ),
    );
  });

  app.post('/odhlasit', async (c) => {
    const scope = c.get('tenant');
    await setOptOut(scope, c.get('user').id, true);
    return formResult(c, 'summary_opted_out', base(scope));
  });

  app.post('/prihlasit', async (c) => {
    const scope = c.get('tenant');
    await setOptOut(scope, c.get('user').id, false);
    return formResult(c, 'summary_opted_in', base(scope));
  });

  app.post('/nastaveni', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    try {
      const id = await saveSettings(scope, c.get('user').id, str(form.stav), {
        enabled: form.zapnuto === '1',
        waitDays: str(form.cekani),
      });
      return id
        ? formResult(c, 'summary_saved', base(scope), { id })
        : formResult(c, 'summary_unchanged', base(scope));
    } catch (error) {
      return failure(c, error, base(scope));
    }
  });

  app.post('/prijemci', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    try {
      const id = await addRecipient(scope, c.get('user').id, c.env.DB, str(form.uzivatel));
      return formResult(c, 'summary_recipient_added', base(scope), { id });
    } catch (error) {
      return failure(c, error, base(scope));
    }
  });

  app.post('/prijemci/:id/odebrat', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    try {
      const id = await removeRecipient(scope, c.get('user').id, c.req.param('id'));
      if (!id) return c.notFound();
      return formResult(c, 'summary_recipient_removed', base(scope), { id });
    } catch (error) {
      return failure(c, error, base(scope));
    }
  });

  app.post('/odeslat-znovu', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const generation = Number(str(form.dalsi));
    if (!Number.isSafeInteger(generation) || generation < 1)
      return c.text('Neplatný formulář', 400);
    try {
      const result = await resendSummary(c.env.DB, scope, c.get('user').id, summaryConfig(c.env), {
        month: str(form.mesic),
        userId: str(form.uzivatel),
        generation,
        reason: str(form.duvod),
      });
      return formResult(
        c,
        result === 'sent'
          ? 'summary_sent'
          : result === 'failed'
            ? 'summary_send_failed'
            : 'summary_duplicate',
        `${base(scope)}#historie`,
      );
    } catch (error) {
      return failure(c, error, `${base(scope)}#historie`);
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
    if (!set || !(Object.values(SUMMARY_DESCRIPTIONS) as string[]).includes(set.description ?? ''))
      return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch (error) {
      if (error instanceof ChangeError || summaryFailure(error))
        return formResult(c, 'summary_failed', base(scope), {
          s: 'Změnu nejde vrátit: nastavení se mezitím změnilo nebo už je vrácená.',
        });
      throw error;
    }
    return formResult(c, 'summary_reverted', base(scope));
  });

  return app;
}

async function ownerSection(
  c: HonoContext<AppEnv>,
  scope: TenantScope,
  members: Member[],
  settings: Awaited<ReturnType<typeof loadSettings>>,
): Promise<string> {
  const config = summaryConfig(c.env);
  const status = config.active
    ? callout(
        'info',
        '<p>Odesílání je v aplikaci aktivní. E-mail dojde jen na adresy, které provozovatel ověřil ve službě pro odesílání.</p>',
      )
    : callout(
        'warning',
        `<p>${escape(config.reason)} Souhrn nikomu neodchází; náhled funguje. Zapnutí provádí provozovatel aplikace.</p>`,
      );
  const enabled = Boolean(settings?.enabled);
  const settingsForm =
    `<form method="post" action="${escape(base(scope))}/nastaveni" class="stack"><input type="hidden" name="stav" value="${escape(settingsState(settings))}">` +
    `<label class="check"><input type="checkbox" name="zapnuto" value="1"${enabled ? ' checked' : ''}> Posílat souhrn této domácnosti</label>` +
    `<label>Čekat na očekávané výpisy nejvýš (dní po konci měsíce) <input type="number" name="cekani" min="0" max="${MAX_WAIT_DAYS}" step="1" required inputmode="numeric" value="${settings?.wait_days ?? DEFAULT_WAIT_DAYS}"></label>` +
    `<div class="actions">${button('Uložit', { icon: 'save' })}</div></form>`;
  const rows = members
    .map((m) => {
      const why = ineligibility(c.env.DB, scope, m);
      const stateText = m.recipient_id
        ? why
          ? `příjemce, ale nedostává: ${why}`
          : 'dostává souhrn'
        : why
          ? why
          : 'nedostává';
      const action = m.recipient_id
        ? `<form method="post" action="${escape(base(scope))}/prijemci/${encodeURIComponent(m.recipient_id)}/odebrat" class="inline">${button('Odebrat', { variant: 'reject', icon: 'close' })}</form>`
        : why
          ? ''
          : `<form method="post" action="${escape(base(scope))}/prijemci" class="inline"><input type="hidden" name="uzivatel" value="${escape(m.user_id)}">${button('Přidat', { variant: 'secondary', icon: 'plus' })}</form>`;
      return `<tr><td>${escape(m.email)}</td><td>${escape(stateText)}</td><td>${action}</td></tr>`;
    })
    .join('');
  const recipients = `<div class="table-wrap" role="region" tabindex="0" aria-label="Příjemci"><table><thead><tr><th>Člen</th><th>Stav</th><th>Akce</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  return (
    `<h2>Nastavení</h2>${status}${settingsForm}` +
    `<h2>Příjemci</h2><p class="muted">Jen aktuální členové domácnosti s přístupem k pohybům. Člen, který odběr zrušil, souhrn nedostane.</p>${recipients}` +
    (await history(scope, config.active)) +
    (await recentChanges(scope))
  );
}

async function history(scope: TenantScope, active: boolean): Promise<string> {
  const sends = await loadSends(scope);
  if (!sends.length)
    return '<h2 id="historie">Historie odeslání</h2><p class="muted">Zatím nic neodešlo.</p>';
  const latest = new Map<string, SendRow>();
  for (const s of sends) {
    const key = `${s.month}:${s.user_id}`;
    const seen = latest.get(key);
    if (!seen || s.generation > seen.generation) latest.set(key, s);
  }
  const rows = sends
    .map((s) => {
      const state =
        s.state === 'sending' &&
        Date.parse(s.updated_at) < Date.now() - SENDING_TIMEOUT_MINUTES * 60_000
          ? STATE_LABELS.uncertain
          : STATE_LABELS[s.state];
      const last = latest.get(`${s.month}:${s.user_id}`) === s;
      const resend =
        active && last
          ? `<details><summary>Poslat znovu</summary><form method="post" action="${escape(base(scope))}/odeslat-znovu" class="stack"><input type="hidden" name="mesic" value="${escape(s.month)}"><input type="hidden" name="uzivatel" value="${escape(s.user_id)}"><input type="hidden" name="dalsi" value="${s.generation + 1}"><label>Proč posíláte znovu <textarea name="duvod" required minlength="${MIN_REASON}" maxlength="${MAX_REASON}"></textarea></label><p class="muted">Souhrn se sestaví z dnešních dat. ${s.state === 'uncertain' || s.state === 'sending' ? 'Předchozí odeslání mohlo odejít; příjemce pak dostane souhrn dvakrát.' : ''}</p>${button('Poslat znovu', { icon: 'send' })}</form></details>`
          : '';
      return `<tr><td class="nowrap">${escape(monthName(s.month))}</td><td>${escape(s.recipient)}</td><td>${s.trigger === 'cron' ? 'automaticky' : `ručně: ${escape(s.reason ?? '')}`}</td><td>${escape(state)}${s.error ? `<div class="muted">${escape(s.error)}</div>` : ''}${s.tries > 1 ? `<div class="muted">pokusů ${s.tries}</div>` : ''}</td><td>${s.complete ? 'úplný' : 'neúplný'}</td><td class="nowrap">${escape(formatDateTime(s.sent_at ?? s.updated_at))}</td><td>${resend}</td></tr>`;
    })
    .join('');
  return `<h2 id="historie">Historie odeslání</h2><p class="muted">Záznamy se nemažou a neobsahují text e-mailu. „Nejisté“ znamená, že odeslání nedoběhlo a e-mail mohl odejít; automaticky se znovu neposílá.</p><div class="table-wrap" role="region" tabindex="0" aria-label="Historie odeslání"><table><thead><tr><th>Měsíc</th><th>Příjemce</th><th>Spuštění</th><th>Stav</th><th>Data</th><th>Kdy</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

async function recentChanges(scope: TenantScope): Promise<string> {
  const sets = await scope
    .prepare(
      `SELECT id, description, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui'
       AND description IN (SELECT value FROM json_each(?2)) ORDER BY applied_at DESC, id LIMIT 10`,
      JSON.stringify(Object.values(SUMMARY_DESCRIPTIONS)),
    )
    .all<{ id: string; description: string; status: string; applied_at: string | null }>();
  if (!sets.results.length) return '';
  return `<h2>Poslední změny nastavení</h2><ul class="plain">${sets.results
    .map(
      (s) =>
        `<li>${escape(formatDate(s.applied_at))} – ${escape(s.description.replace('Měsíční souhrn: ', ''))} – ${s.status === 'reverted' ? 'vráceno' : 'provedeno'}${s.status === 'applied' ? `<form method="post" action="${escape(base(scope))}/sady/${encodeURIComponent(s.id)}/vratit" class="inline">${button('Vrátit', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
    )
    .join('')}</ul>`;
}
