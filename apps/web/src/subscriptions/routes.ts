import { Hono, type Context } from 'hono';
import { investmentMoney } from '../investments/money';
import { escape, formatDate, tenantPage } from '../layout';
import { ToolError } from '../mcp/tools';
import { calendarDate } from '../mcp/read-common';
import { shiftMonths } from '../recurrence/detect';
import { pragueDate } from '../recurrence/run';
import { INTERVAL_LABELS } from '../recurrence/routes';
import { budgetTabs } from '../budget/tabs';
import { TenantAccessError, type TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, confirmAction, confirmed, infoTip, linkButton } from '../ui';
import { proposeMatches, proposeParticipantMatches, proposeSubscription } from './domain';
import { monthSummary } from './settlement';
import {
  debtSummary,
  loadIncoming,
  loadSettlement,
  paymentOf,
  subscriptionAccess,
  visibleSubscriptions,
  type SubscriptionAccess,
} from './settlement-read';
import {
  balanceText,
  candidateSection,
  debtTable,
  monthTable,
  personNames,
  settlementSection,
  shareText,
} from './settlement-views';
import {
  loadParticipants,
  loadSubscriptions,
  pausesOf,
  reconcileSubscriptions,
  sourceScope,
  type SubscriptionRow,
  type SubscriptionView,
} from './read';
import { DAY_TOLERANCE } from '../recurrence/detect';
import {
  MAX_PERIODS,
  priceAt,
  ratioAmount,
  type AmountCheck,
  type Move,
  type PeriodResult,
} from './schedule';
import type { SubscriptionOp } from './schema';

const STATUS: Record<string, string> = {
  active: 'Aktivní',
  paused: 'Přerušené',
  ended: 'Ukončené',
};
const PERIOD_STATE: Record<PeriodResult['state'], string> = {
  paid: 'Uhrazeno',
  unique: 'Nalezena jedna platba – čeká na potvrzení',
  ambiguous: 'Více možných plateb – vyberte',
  review: 'Platba v jiné měně – zkontrolujte',
  pending: 'Čeká se na platbu',
  missing: 'Platba nenalezena',
};

const money = (amount: number, currency: string) => escape(investmentMoney(amount, currency));
const base = (tenantId: string) => `/t/${encodeURIComponent(tenantId)}/predplatna`;
const changeUrl = (tenantId: string, id: string) =>
  `/t/${encodeURIComponent(tenantId)}/zmeny/${encodeURIComponent(id)}`;

/** Částka z formuláře („199,90“) na nejmenší jednotky měny, přesně bez floating-point. */
export function parseMoney(raw: string, currency: string): number | null {
  const digits =
    new Intl.NumberFormat('cs-CZ', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2;
  const m = /^(\d{1,13})(?:[.,](\d+))?$/.exec(raw.replace(/\s/g, ''));
  if (!m || (m[2] ?? '').length > digits) return null;
  const value =
    BigInt(m[1]!) * 10n ** BigInt(digits) + BigInt((m[2] ?? '').padEnd(digits, '0') || '0');
  return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function checkText(check: AmountCheck): string {
  switch (check.state) {
    case 'differs':
      return `<strong class="error-text">Částka se liší</strong>: očekáváno ${money(check.expectedMinor!, check.currency!)}, zaplaceno ${money(check.actualMinor!, check.currency!)} (rozdíl ${money(check.differenceMinor!, check.currency!)})`;
    case 'fx_unknown':
      return `Zaplaceno v jiné měně${check.actualMinor !== null ? ` (${money(check.actualMinor, check.actualCurrency!)})` : ''}; kurz se neodhaduje, nejde o změnu ceny`;
    case 'no_price':
      return 'Pro toto období není zadaná cena';
    case 'ok':
      return 'Částka odpovídá';
    default:
      return '';
  }
}

async function errorPage(c: Context<AppEnv>, message: string, back: string) {
  return c.html(
    await tenantPage(
      c,
      'Předplatná',
      `<h1>Návrh nelze vytvořit</h1>${callout('error', `<p>${escape(message)}</p>`, true)}<p><a href="${escape(back)}">← Zpět</a></p>`,
    ),
    400,
  );
}

type AccountChoice = { value: string; label: string };

/** Vlastní účty a pro vlastníka účty dalších domácností, které také vlastní (jen přes jejich TenantScope). */
async function accountChoices(
  scope: TenantScope,
  userId: string,
  memberships: { tenantId: string; tenantName: string; role: string }[],
): Promise<AccountChoice[]> {
  const own = await scope
    .prepare(
      'SELECT id, name, closed_at FROM accounts WHERE tenant_id = ?1 ORDER BY closed_at IS NOT NULL, name, id',
    )
    .all<{ id: string; name: string; closed_at: string | null }>();
  const out = own.results.map((a) => ({
    value: `own:${a.id}`,
    label: `${a.name}${a.closed_at ? ' (zrušený)' : ''}`,
  }));
  if (scope.membership.role !== 'owner') return out;
  for (const m of memberships) {
    if (m.tenantId === scope.tenantId || m.role !== 'owner') continue;
    const other = await scope.forMembership(userId, m.tenantId);
    if (!other || other.membership.role !== 'owner') continue;
    const rows = await other
      .prepare(
        'SELECT id, name FROM accounts WHERE tenant_id = ?1 AND closed_at IS NULL ORDER BY name, id',
      )
      .all<{ id: string; name: string }>();
    for (const a of rows.results)
      out.push({
        value: `ext:${encodeURIComponent(m.tenantId)}:${encodeURIComponent(a.id)}`,
        label: `${m.tenantName} – ${a.name} (jiná domácnost)`,
      });
  }
  return out;
}

function accountValue(row: Partial<SubscriptionRow>): string {
  if (row.source_tenant_id && row.source_account_id)
    return `ext:${encodeURIComponent(row.source_tenant_id)}:${encodeURIComponent(row.source_account_id)}`;
  return row.account_id ? `own:${row.account_id}` : '';
}

function parseAccountValue(value: string): {
  accountId: string | null;
  sourceTenantId: string | null;
  sourceAccountId: string | null;
} {
  if (value.startsWith('own:'))
    return { accountId: value.slice(4), sourceTenantId: null, sourceAccountId: null };
  const m = /^ext:([^:]+):([^:]+)$/.exec(value);
  if (m)
    return {
      accountId: null,
      sourceTenantId: decodeURIComponent(m[1]!),
      sourceAccountId: decodeURIComponent(m[2]!),
    };
  return { accountId: null, sourceTenantId: null, sourceAccountId: null };
}

async function persons(scope: TenantScope) {
  return (
    await scope
      .prepare('SELECT id, name FROM persons WHERE tenant_id = ?1 AND active = 1 ORDER BY name, id')
      .all<{ id: string; name: string }>()
  ).results;
}

const option = (value: string, label: string, current: string | null | undefined) =>
  `<option value="${escape(value)}"${value === (current ?? '') ? ' selected' : ''}>${escape(label)}</option>`;

function definitionForm(
  action: string,
  v: Partial<SubscriptionRow>,
  accounts: AccountChoice[],
  people: { id: string; name: string }[],
  price: { amount: string; currency: string } | null,
  submit: string,
): string {
  const field = (name: string, label: string, value: string | null | undefined, extra = '') =>
    `<label>${label}<input name="${name}" value="${escape(value ?? '')}" ${extra}></label>`;
  return `<form class="card stack" method="post" action="${escape(action)}">
    ${field('name', 'Služba', v.name, 'required maxlength="200"')}
    <div class="row">
      <label>Frekvence<select name="frequency">${Object.entries(INTERVAL_LABELS)
        .map(([k, l]) => option(k, l, v.frequency ?? 'monthly'))
        .join('')}</select></label>
      ${field('valid_from', 'První splatnost', v.valid_from, 'type="date" required')}
      ${field('valid_to', 'Platí do (poslední den, nepovinné)', v.valid_to, 'type="date"')}
    </div>
    ${
      price
        ? `<div class="row">${field('price', 'Cena za období', price.amount, 'inputmode="decimal" placeholder="199,90"')}${field('currency', 'Měna', price.currency, 'maxlength="3" size="4" pattern="[A-Z]{3}"')}</div>`
        : ''
    }
    <div class="row">
      <label>Platí z účtu nebo karty<select name="account">${option('', '– nezadáno –', accountValue(v))}${accounts
        .map((a) => option(a.value, a.label, accountValue(v)))
        .join('')}</select></label>
      <label>Plátce<select name="payer_person_id">${option('', '–', v.payer_person_id)}${people
        .map((p) => option(p.id, p.name, v.payer_person_id))
        .join('')}</select></label>
    </div>
    <div class="row">
      ${field('counterparty_name', 'Protistrana (název z výpisu)', v.counterparty_name, 'maxlength="200"')}
      ${field('counterparty_account', 'Protiúčet', v.counterparty_account, 'maxlength="100" placeholder="předčíslí-číslo/kód banky"')}
      ${field('vs', 'Variabilní symbol', v.vs, 'maxlength="10" pattern="[0-9]{1,10}"')}
    </div>
    ${field('note', 'Poznámka', v.note, 'maxlength="1000"')}
    <p class="muted">Platby se párují jen podle spolehlivé protistrany (protiúčet, jinak název aspoň se třemi písmeny), účtu, měny a splatnosti. Platba z účtu jiné domácnosti je výslovná vazba sdíleného předplatného a vyžaduje, abyste byli vlastníkem obou domácností. Uložení vytvoří návrh změny, který potvrdíte v náhledu.</p>
    <div class="actions">${button(submit, { icon: 'check' })}</div>
  </form>`;
}

function definitionOp(
  id: string,
  form: Record<string, unknown>,
): Extract<SubscriptionOp, { kind: 'set_subscription' }> {
  const str = (k: string) => (typeof form[k] === 'string' ? (form[k] as string).trim() : '');
  const account = parseAccountValue(str('account'));
  const frequency = str('frequency');
  return {
    kind: 'set_subscription',
    subscriptionId: id,
    name: str('name'),
    frequency: (['monthly', 'quarterly', 'yearly'].includes(frequency)
      ? frequency
      : 'monthly') as 'monthly',
    validFrom: str('valid_from'),
    validTo: str('valid_to') || null,
    payerPersonId: str('payer_person_id') || null,
    accountId: account.accountId,
    sourceTenantId: account.sourceTenantId,
    sourceAccountId: account.sourceAccountId,
    counterpartyName: str('counterparty_name') || null,
    counterpartyAccount: str('counterparty_account') || null,
    vs: str('vs') || null,
    note: str('note') || null,
  };
}

function period(c: Context<AppEnv>, today: string): { from: string; to: string } | null {
  return checkedPeriod(c.req.query('od'), c.req.query('do'), today);
}

function checkedPeriod(
  od: string | undefined,
  dateTo: string | undefined,
  today: string,
): { from: string; to: string } | null {
  const to = dateTo ?? today;
  const from = od ?? shiftMonths(to, -12);
  if (!calendarDate(from) || !calendarDate(to) || from > to || shiftMonths(from, 120) < to)
    return null;
  return { from, to };
}

function sourceLabel(
  row: SubscriptionRow,
  names: Map<string, string>,
  memberships: { tenantId: string; tenantName: string }[],
): string {
  if (row.source_tenant_id) {
    const household = memberships.find((m) => m.tenantId === row.source_tenant_id);
    return `${household ? `${escape(household.tenantName)} – ${escape(names.get(`${row.source_tenant_id}:${row.source_account_id}`) ?? 'účet')}` : 'Účet jiné domácnosti'} <span class="muted">(jiná domácnost)</span>`;
  }
  return row.account_id ? escape(names.get(`own:${row.account_id}`) ?? 'Účet') : '–';
}

async function accountNames(
  scope: TenantScope,
  userId: string,
  rows: SubscriptionRow[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const own = await scope
    .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1')
    .all<{ id: string; name: string }>();
  for (const a of own.results) names.set(`own:${a.id}`, a.name);
  for (const tenantId of new Set(rows.map((r) => r.source_tenant_id).filter(Boolean))) {
    const other = await sourceScope(
      scope,
      { source_tenant_id: tenantId },
      { userId, allowOther: true },
    );
    if (!other) continue;
    const rowsB = await other
      .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1')
      .all<{ id: string; name: string }>();
    for (const a of rowsB.results) names.set(`${tenantId}:${a.id}`, a.name);
  }
  return names;
}

function candidateList(moves: Move[], owner: boolean, action: string, periodDate: string): string {
  return `<ul class="plain">${moves
    .map(
      (m) =>
        `<li>${escape(formatDate(m.bookedAt))} · <strong>${money(m.amount, m.currency)}</strong> · ${escape(m.counterpartyName ?? m.counterpartyAccount ?? 'protistrana neuvedena')}${m.vs ? ` · VS ${escape(m.vs)}` : ''}${m.seriesId ? ' · <span class="muted">v rozpoznané pravidelné řadě</span>' : ''}${
          owner
            ? `<form class="inline" method="post" action="${escape(action)}"><input type="hidden" name="transaction" value="${escape(m.id)}"><input type="hidden" name="period" value="${escape(periodDate)}">${button('Spárovat s tímto obdobím', { variant: 'secondary', icon: 'link' })}</form>`
            : ''
        }</li>`,
    )
    .join('')}</ul>`;
}

const IDENTITY_FIELDS = (p: {
  counterparty_name?: string | null;
  counterparty_account?: string | null;
  vs?: string | null;
}) =>
  `<div class="row"><label>Platí z protiúčtu<input name="counterparty_account" value="${escape(p.counterparty_account ?? '')}" maxlength="100" placeholder="předčíslí-číslo/kód banky"></label><label>nebo jméno z výpisu<input name="counterparty_name" value="${escape(p.counterparty_name ?? '')}" maxlength="200"></label><label>VS (nepovinný)<input name="vs" value="${escape(p.vs ?? '')}" maxlength="10" pattern="[0-9]{1,10}"></label></div>`;

function identityForm(
  action: string,
  p: { counterparty_name: string | null; counterparty_account: string | null; vs: string | null },
): string {
  return `<details><summary>Upravit</summary><form class="stack" method="post" action="${escape(action)}">${IDENTITY_FIELDS(p)}${button('Navrhnout změnu', { variant: 'secondary', icon: 'check' })}</form></details>`;
}

async function guestList(c: Context<AppEnv>, access: SubscriptionAccess, today: string) {
  const scope = c.get('tenant');
  const b = base(scope.tenantId);
  const settlements = await loadSettlement(
    scope,
    await visibleSubscriptions(scope, access),
    access,
    today,
  );
  const names = await personNames(scope);
  const rows = settlements
    .flatMap((s) =>
      s.participants.map((p) => {
        const price = priceAt(s.terms.prices, today);
        return `<tr><td><a href="${b}/${encodeURIComponent(s.subscription.id)}">${escape(s.subscription.name)}</a></td><td>${escape(INTERVAL_LABELS[s.subscription.frequency] ?? s.subscription.frequency)}</td><td class="num nowrap">${price ? money(price.amount, price.currency) : '<span class="muted">bez ceny</span>'}</td><td>${shareText(p, s, today)}</td><td>${escape(s.subscription.payer_person_id ? (names.get(s.subscription.payer_person_id) ?? '–') : '–')}</td><td>${p.payer ? '<span class="muted">jste plátce</span>' : p.balances.map((x) => balanceText(x.balance, x.currency)).join('<br>') || 'vyrovnáno'}</td></tr>`;
      }),
    )
    .join('');
  return c.html(
    await tenantPage(
      c,
      'Předplatná',
      `${budgetTabs(c.get('tenant'), 'predplatna')}<h1>Předplatná</h1><p class="muted">Vidíte jen předplatná, kterých jste účastníkem, a jen své vlastní vyúčtování.</p><div class="actions">${linkButton('Vyúčtování', `${b}/vyuctovani`, { variant: 'secondary', icon: 'finance' })}</div>${
        rows
          ? `<div class="table-wrap" role="region" tabindex="0" aria-label="Předplatná"><table><thead><tr><th>Služba</th><th>Frekvence</th><th class="num">Aktuální cena</th><th>Váš podíl</th><th>Plátce</th><th>Zůstatek</th></tr></thead><tbody>${rows}</tbody></table></div>`
          : '<p class="muted">Nejste účastníkem žádného předplatného této domácnosti.</p>'
      }`,
    ),
  );
}

async function guestDetail(c: Context<AppEnv>, access: SubscriptionAccess) {
  const scope = c.get('tenant');
  const today = pragueDate();
  const [row] = await visibleSubscriptions(scope, access, [c.req.param('id')!]);
  if (!row) return c.notFound();
  const [[s], names] = await Promise.all([
    loadSettlement(scope, [row], access, today),
    personNames(scope),
  ]);
  const price = priceAt(s!.terms.prices, today);
  const own = s!.participants
    .map((p) => {
      const items = p.items
        .slice(-MAX_PERIODS)
        .map(
          (i) =>
            `<tr><td class="nowrap">${escape(formatDate(i.period))}</td><td class="num nowrap">${i.amount !== null ? money(i.amount, i.currency!) : '<span class="muted">bez ceny</span>'}</td></tr>`,
        )
        .reverse()
        .join('');
      const payments = p.payments
        .map(
          (x) =>
            `<tr><td class="nowrap">${escape(formatDate(x.booked_at))}</td><td class="num nowrap">${money(x.amount, x.currency)}</td></tr>`,
        )
        .reverse()
        .join('');
      return `<div class="card"><h3>${escape(p.row.name)}</h3><dl><dt>Podíl</dt><dd>${shareText(p, s!, today)}</dd><dt>Účast</dt><dd>od ${escape(formatDate(p.row.valid_from))}${p.row.valid_to ? ` do ${escape(formatDate(p.row.valid_to))}` : ''}</dd><dt>Zůstatek</dt><dd>${p.payer ? 'jste plátce, nic nedlužíte' : p.balances.map((x) => `${escape(x.currency)}: podíly ${money(x.owed, x.currency)}, zaplaceno ${money(x.paid, x.currency)}, ${balanceText(x.balance, x.currency)}`).join('<br>') || 'zatím nic splatného'}</dd></dl>${items ? `<h4>Splatné podíly</h4><div class="table-wrap"><table><thead><tr><th>Splatnost</th><th class="num">Podíl</th></tr></thead><tbody>${items}</tbody></table></div>` : ''}${payments ? `<h4>Započtené platby</h4><div class="table-wrap"><table><thead><tr><th>Datum</th><th class="num">Částka</th></tr></thead><tbody>${payments}</tbody></table></div>` : ''}</div>`;
    })
    .join('');
  return c.html(
    await tenantPage(
      c,
      row.name,
      `<p><a href="${base(scope.tenantId)}">← Předplatná</a></p><h1>${escape(row.name)}</h1><div class="card"><dl><dt>Stav</dt><dd>${STATUS[row.status]}</dd><dt>Frekvence</dt><dd>${escape(INTERVAL_LABELS[row.frequency] ?? row.frequency)}</dd><dt>Platnost</dt><dd>od ${escape(formatDate(row.valid_from))}${row.valid_to ? ` do ${escape(formatDate(row.valid_to))}` : ''}</dd><dt>Aktuální cena</dt><dd>${price ? money(price.amount, price.currency) : 'nezadaná'}</dd><dt>Plátce</dt><dd>${escape(row.payer_person_id ? (names.get(row.payer_person_id) ?? '–') : '–')}</dd></dl></div><h2>Vaše vyúčtování</h2><p class="muted">Podíl je splatný se splatností předplatného z ceny platné k té splatnosti. Zaplaceno je jen to, co vlastník domácnosti spároval s vaší skutečnou platbou. Částky v různých měnách se nesčítají.</p>${own}`,
    ),
  );
}

export function subscriptionRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('subscriptions', 'read');
    await next();
  });
  app.onError((e, c) => {
    if (e instanceof TenantAccessError) return c.text('Přístup odepřen', 403);
    throw e;
  });

  const propose = async (
    c: Context<AppEnv>,
    input: { reason: string; operations: SubscriptionOp[] },
    back: string,
  ) => {
    const scope = c.get('tenant');
    try {
      const id = await proposeSubscription(scope, c.get('user').id, input, 'ui');
      return c.redirect(changeUrl(scope.tenantId, id), 303);
    } catch (error) {
      if (error instanceof ToolError) return errorPage(c, error.message, back);
      throw error;
    }
  };
  const owner = (c: Context<AppEnv>) => {
    const scope = c.get('tenant');
    if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
    return scope;
  };

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const user = c.get('user');
    const today = pragueDate();
    const access = await subscriptionAccess(scope, user.id);
    if (!access.full) return guestList(c, access, today);
    const rows = await loadSubscriptions(scope);
    const views = await reconcileSubscriptions(scope, rows, {
      from: shiftMonths(today, -12),
      to: today,
      today,
      userId: user.id,
      allowOther: true,
    });
    const memberships = c.get('memberships') ?? [];
    const names = await accountNames(scope, user.id, rows);
    const b = base(scope.tenantId);
    const isOwner = scope.membership.role === 'owner';
    const body = views
      .map((v) => {
        const price = priceAt(v.terms.prices, today) ?? v.terms.prices[0];
        const paid = v.periods.filter((p) => p.state === 'paid').length;
        const review = v.periods.filter(
          (p) => p.state === 'ambiguous' || p.state === 'review' || p.state === 'unique',
        ).length;
        const missing = v.periods.filter((p) => p.state === 'missing').length;
        const differs = v.periods.filter((p) => p.check.state === 'differs').length;
        return (
          `<tr${differs || missing ? ' class="row-warn"' : ''}><td><a href="${b}/${encodeURIComponent(v.row.id)}">${escape(v.row.name)}</a></td>` +
          `<td>${escape(INTERVAL_LABELS[v.row.frequency] ?? v.row.frequency)}</td>` +
          `<td class="num nowrap">${price ? money(price.amount, price.currency) : '<span class="muted">bez ceny</span>'}</td>` +
          `<td>${sourceLabel(v.row, names, memberships)}</td>` +
          `<td>${STATUS[v.row.status]}${v.next ? `<div class="muted">další ${escape(formatDate(v.next.period))}</div>` : ''}</td>` +
          `<td>${paid}/${v.periods.length} uhrazeno${review ? `<div>${review} ke kontrole</div>` : ''}${missing ? `<div class="error-text">${missing} nenalezeno</div>` : ''}${differs ? `<div class="error-text">${differs} s jinou částkou</div>` : ''}${v.sourceReadable ? '' : '<div class="muted">pohyby účtu nejsou přístupné</div>'}</td></tr>`
        );
      })
      .join('');
    const table = rows.length
      ? `<div class="table-wrap" role="region" tabindex="0" aria-label="Předplatná"><table><thead><tr><th>Služba</th><th>Frekvence</th><th class="num">Aktuální cena</th><th>Platí z</th><th>Stav</th><th>Posledních 12 měsíců</th></tr></thead><tbody>${body}</tbody></table></div>`
      : `<p class="muted">Zatím není evidované žádné předplatné.</p>`;
    const series = await scope
      .prepare(
        `SELECT s.id, s.counterparty_name, s.counterparty_account, s.recurrence, s.typical_amount, s.currency, a.name AS account_name
         FROM recurring_series s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
         WHERE s.tenant_id = ?1 AND s.status = 'active' AND s.direction = 'out'
           AND NOT EXISTS (SELECT 1 FROM subscriptions x WHERE x.tenant_id = s.tenant_id AND x.account_id = s.account_id
             AND x.counterparty_key = s.counterparty_key AND (x.vs IS s.vs OR s.vs IS NULL))
         ORDER BY s.last_booked_at DESC, s.id LIMIT 50`,
      )
      .all<{
        id: string;
        counterparty_name: string | null;
        counterparty_account: string | null;
        recurrence: string;
        typical_amount: number;
        currency: string;
        account_name: string | null;
      }>();
    const suggestions = series.results.length
      ? `<h2>Pravidelné platby bez evidovaného předplatného</h2><p class="muted">Rozpoznané odchozí pravidelné řady (stránka Pravidelné platby). Nejsou to očekávané platby, dokud z nich nezaložíte předplatné.</p><div class="table-wrap" role="region" tabindex="0" aria-label="Pravidelné platby bez předplatného"><table><thead><tr><th>Protistrana</th><th>Účet</th><th>Interval</th><th class="num">Obvyklá částka</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${series.results
          .map(
            (s) =>
              `<tr><td>${escape(s.counterparty_name ?? s.counterparty_account ?? 'Neznámá protistrana')}</td><td>${escape(s.account_name ?? '')}</td><td>${escape(INTERVAL_LABELS[s.recurrence] ?? s.recurrence)}</td><td class="num nowrap">${money(s.typical_amount, s.currency)}</td>${isOwner ? `<td>${linkButton('Založit předplatné', `${b}/nove?rada=${encodeURIComponent(s.id)}`, { variant: 'secondary', icon: 'plus' })}</td>` : ''}</tr>`,
          )
          .join('')}</tbody></table></div>`
      : '';
    const actions = `<div class="actions">${isOwner ? `${linkButton('Nové předplatné', `${b}/nove`, { icon: 'plus' })}<form class="inline" method="post" action="${b}/parovani">${button('Navrhnout párování jednoznačných plateb', { variant: 'secondary', icon: 'link' })}</form>` : ''}${linkButton('Vyúčtování mezi účastníky', `${b}/vyuctovani`, { variant: 'secondary', icon: 'finance' })}</div>`;
    return c.html(
      await tenantPage(
        c,
        'Předplatná',
        `${budgetTabs(scope, 'predplatna')}<h1>Předplatná ${infoTip('predplatna', `<p>Očekávaná platba se počítá z frekvence, platnosti a cenové historie; není to zaplacený pohyb. Přerušené a ukončené předplatné další platby neočekává. Úhrada je vždy skutečný pohyb, který vlastník výslovně potvrdí; jedna platba se započte jen jednou. Párování hledá odchozí platbu z platícího účtu se stejnou protistranou, měnou a splatností ±${DAY_TOLERANCE.monthly} (měsíčně), ±${DAY_TOLERANCE.quarterly} (čtvrtletně) nebo ±${DAY_TOLERANCE.yearly} (ročně) dní. Více možných plateb nabídne ke kontrole, nikdy nepřiřadí samo.</p>`, 'Jak předplatná fungují')}</h1>` +
          `<p class="muted">Evidence služeb, cen, plátců a účastníků. Změny se ukládají jako návrhy, které vlastník potvrdí na stránce náhledu a může je vrátit.</p>` +
          actions +
          table +
          suggestions,
      ),
    );
  });

  app.get('/vyuctovani', async (c) => {
    const scope = c.get('tenant');
    const user = c.get('user');
    const today = pragueDate();
    const access = await subscriptionAccess(scope, user.id);
    const month = c.req.query('mesic') ?? today.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7))
      return c.text('Neplatný měsíc.', 400);
    const b = base(scope.tenantId);
    const [settlements, names] = await Promise.all([
      visibleSubscriptions(scope, access).then((rows) =>
        loadSettlement(scope, rows, access, today),
      ),
      personNames(scope),
    ]);
    const months = settlements.flatMap((s) =>
      s.participants
        .filter((p) => !p.payer)
        .map((p) => ({
          subscription: s,
          participant: p,
          lines: monthSummary(p.items, p.payments.map(paymentOf), month),
        })),
    );
    const isOwner = scope.membership.role === 'owner';
    let incoming = '';
    if (access.full && scope.can('transactions', 'read')) {
      const range = checkedPeriod(c.req.query('od'), c.req.query('do'), today) ?? {
        from: shiftMonths(today, -3),
        to: today,
      };
      const view = await loadIncoming(scope, range);
      const participantNames = new Map(
        settlements.flatMap((s) =>
          s.participants.map((p) => [p.row.id, `${p.row.name} (${s.subscription.name})`] as const),
        ),
      );
      const bySubscription = new Map(
        settlements.flatMap((s) =>
          s.participants.map((p) => [p.row.id, s.subscription.id] as const),
        ),
      );
      incoming =
        `<h2>Příchozí platby účastníků</h2><form class="inline filters" method="get"><input type="hidden" name="mesic" value="${escape(month)}"><label>Od<input type="date" name="od" value="${escape(range.from)}"></label><label>Do<input type="date" name="do" value="${escape(range.to)}"></label>${button('Zobrazit', { variant: 'secondary', icon: 'filter' })}</form>` +
        (candidateSection(view.candidates, participantNames, {
          owner: isOwner,
          actionFor: (id) =>
            `${b}/${encodeURIComponent(bySubscription.get(id) ?? '')}/ucastnici/${encodeURIComponent(id)}/platby`,
          truncated: view.truncated,
        }) ||
          '<p class="muted">V období není žádná nespárovaná příchozí platba, která by seděla účastníkovi.</p>') +
        (isOwner && view.candidates.some((x) => x.state === 'unique')
          ? `<form method="post" action="${b}/vyuctovani/parovani"><input type="hidden" name="od" value="${escape(range.from)}"><input type="hidden" name="do" value="${escape(range.to)}">${button('Navrhnout započtení jednoznačných plateb', { variant: 'secondary', icon: 'link' })}</form>`
          : '');
    }
    return c.html(
      await tenantPage(
        c,
        'Vyúčtování předplatných',
        `<p><a href="${b}">← Předplatná</a></p><h1>Vyúčtování předplatných</h1>` +
          `<p class="muted">${access.full ? 'Podíly účastníků se počítají z ceny a frekvence předplatného; zaplaceno je jen to, co vlastník spároval se skutečnou příchozí platbou.' : 'Vidíte jen svá předplatná a své vlastní vyúčtování.'} Částky v různých měnách se nesčítají.</p>` +
          `<h2>Kdo komu dluží</h2>${debtTable(debtSummary(settlements), names)}` +
          `<h2>Měsíční přehled</h2><form class="inline filters" method="get"><label>Měsíc<input type="month" name="mesic" value="${escape(month)}" max="${escape(today.slice(0, 7))}"></label>${button('Zobrazit', { variant: 'secondary', icon: 'filter' })}</form>${monthTable(months, b)}` +
          incoming,
      ),
    );
  });

  app.post('/vyuctovani/parovani', async (c) => {
    const scope = owner(c);
    const today = pragueDate();
    const body = await c.req.parseBody();
    const field = (name: string) => (typeof body[name] === 'string' ? body[name] : undefined);
    const back = `${base(scope.tenantId)}/vyuctovani`;
    const range = checkedPeriod(field('od') ?? '', field('do') ?? '', today);
    if (!range) return errorPage(c, 'Neplatné období párování.', back);
    try {
      const id = await proposeParticipantMatches(scope, c.get('user').id, range, 'ui');
      return c.redirect(changeUrl(scope.tenantId, id), 303);
    } catch (error) {
      if (error instanceof ToolError) return errorPage(c, error.message, back);
      throw error;
    }
  });

  app.post('/parovani', async (c) => {
    const scope = owner(c);
    const today = pragueDate();
    const body = await c.req.parseBody();
    const field = (name: string) => (typeof body[name] === 'string' ? body[name] : undefined);
    // Z detailu jen zobrazené předplatné a období; ze seznamu všechna za posledních 12 měsíců.
    const subscriptionId = field('predplatne');
    const range = subscriptionId
      ? checkedPeriod(field('od') ?? '', field('do') ?? '', today)
      : { from: shiftMonths(today, -12), to: today };
    if (!range || subscriptionId === '')
      return errorPage(c, 'Neplatné období párování.', base(scope.tenantId));
    try {
      const id = await proposeMatches(
        scope,
        c.get('user').id,
        { ...range, today, ...(subscriptionId ? { subscriptionIds: [subscriptionId] } : {}) },
        'ui',
      );
      return c.redirect(changeUrl(scope.tenantId, id), 303);
    } catch (error) {
      if (error instanceof ToolError) return errorPage(c, error.message, base(scope.tenantId));
      throw error;
    }
  });

  app.get('/nove', async (c) => {
    const scope = owner(c);
    const user = c.get('user');
    const seriesId = c.req.query('rada');
    let prefill: Partial<SubscriptionRow> = {};
    let price = { amount: '', currency: 'CZK' };
    if (seriesId) {
      const s = await scope
        .prepare(
          `SELECT account_id, counterparty_name, counterparty_account, vs, recurrence, typical_amount, currency, first_booked_at
           FROM recurring_series WHERE tenant_id = ?1 AND id = ?2 AND direction = 'out'`,
          seriesId,
        )
        .first<{
          account_id: string;
          counterparty_name: string | null;
          counterparty_account: string | null;
          vs: string | null;
          recurrence: 'monthly';
          typical_amount: number;
          currency: string;
          first_booked_at: string;
        }>();
      if (s) {
        prefill = {
          name: s.counterparty_name ?? '',
          frequency: s.recurrence,
          valid_from: s.first_booked_at.slice(0, 10),
          account_id: s.account_id,
          counterparty_name: s.counterparty_name,
          counterparty_account: s.counterparty_account,
          vs: s.vs,
        };
        price = {
          amount: investmentMoney(-s.typical_amount, s.currency)
            .replace(/\s[A-Z]{3}$/, '')
            .replace(/\s/g, ''),
          currency: s.currency,
        };
      }
    }
    const [accounts, people] = await Promise.all([
      accountChoices(scope, user.id, c.get('memberships') ?? []),
      persons(scope),
    ]);
    return c.html(
      await tenantPage(
        c,
        'Nové předplatné',
        `<p><a href="${base(scope.tenantId)}">← Předplatná</a></p><h1>Nové předplatné</h1>${definitionForm(`${base(scope.tenantId)}/nove`, prefill, accounts, people, price, 'Vytvořit návrh')}`,
      ),
    );
  });

  app.post('/nove', async (c) => {
    const scope = owner(c);
    const form = await c.req.parseBody();
    const id = crypto.randomUUID();
    const operations: SubscriptionOp[] = [definitionOp(id, form)];
    const rawPrice = String(form.price ?? '').trim();
    if (rawPrice) {
      const currency = String(form.currency ?? '')
        .trim()
        .toUpperCase();
      const amount = /^[A-Z]{3}$/.test(currency) ? parseMoney(rawPrice, currency) : null;
      if (amount === null)
        return errorPage(c, 'Neplatná cena nebo měna.', `${base(scope.tenantId)}/nove`);
      operations.push({
        kind: 'set_price',
        subscriptionId: id,
        priceId: crypto.randomUUID(),
        validFrom: String(form.valid_from ?? ''),
        amountMinor: amount,
        currency,
      });
    }
    return propose(
      c,
      { reason: `Nové předplatné ${String(form.name ?? '').trim()}`, operations },
      `${base(scope.tenantId)}/nove`,
    );
  });

  const load = async (c: Context<AppEnv>) => {
    const [row] = await loadSubscriptions(c.get('tenant'), [c.req.param('id')!]);
    return row;
  };

  app.get('/:id', async (c) => {
    const scope = c.get('tenant');
    const user = c.get('user');
    const access = await subscriptionAccess(scope, user.id);
    if (!access.full) return guestDetail(c, access);
    const row = await load(c);
    if (!row) return c.notFound();
    const today = pragueDate();
    const range = period(c, today);
    if (!range) return c.text('Neplatné období (nejvýš 10 let).', 400);
    const [view] = (await reconcileSubscriptions(scope, [row], {
      ...range,
      today,
      userId: user.id,
      allowOther: true,
    })) as [SubscriptionView];
    const [participants, people, names, [settlement]] = await Promise.all([
      loadParticipants(scope, [row.id]),
      persons(scope),
      accountNames(scope, user.id, [row]),
      loadSettlement(scope, [row], access, today),
    ]);
    const incoming = scope.can('transactions', 'read') ? await loadIncoming(scope, range) : null;
    const ownIds = new Set(participants.map((p) => p.id));
    const memberships = c.get('memberships') ?? [];
    const isOwner = scope.membership.role === 'owner';
    const own = `${base(scope.tenantId)}/${encodeURIComponent(row.id)}`;
    const personName = (id: string | null) =>
      id ? escape(people.find((p) => p.id === id)?.name ?? 'Neaktivní osoba') : '–';
    const current = priceAt(view.terms.prices, today);
    const pauses = pausesOf(row);
    const header = `<div class="card"><dl>
      <dt>Stav</dt><dd>${STATUS[row.status]}${pauses.length ? `<div class="muted">Přerušení: ${pauses.map((p) => `${escape(formatDate(p.from))} – ${p.to ? escape(formatDate(p.to)) : 'dosud'}`).join('; ')}</div>` : ''}</dd>
      <dt>Frekvence</dt><dd>${escape(INTERVAL_LABELS[row.frequency] ?? row.frequency)}</dd>
      <dt>Platnost</dt><dd>od ${escape(formatDate(row.valid_from))}${row.valid_to ? ` do ${escape(formatDate(row.valid_to))}` : ''}</dd>
      <dt>Aktuální cena</dt><dd>${current ? money(current.amount, current.currency) : 'nezadaná'}</dd>
      <dt>Další očekávaná platba</dt><dd>${view.next ? `${escape(formatDate(view.next.period))}${view.next.amount !== null ? `, ${money(view.next.amount, view.next.currency!)}` : ''}` : 'žádná'}</dd>
      <dt>Platí z</dt><dd>${sourceLabel(row, names, memberships)}</dd>
      <dt>Plátce</dt><dd>${personName(row.payer_person_id)}</dd>
      <dt>Protistrana</dt><dd>${escape(row.counterparty_name ?? '–')}${row.counterparty_account ? ` · ${escape(row.counterparty_account)}` : ''}${row.vs ? ` · VS ${escape(row.vs)}` : ''}${row.counterparty_key ? '' : '<div class="error-text">Bez spolehlivé protistrany se platby nepárují automaticky.</div>'}</dd>
      ${row.note ? `<dt>Poznámka</dt><dd>${escape(row.note)}</dd>` : ''}
    </dl>${isOwner ? `<div class="actions">${linkButton('Upravit definici', `${own}/upravit`, { variant: 'secondary', icon: 'edit' })}</div>` : ''}</div>`;
    const statusForm = isOwner
      ? `<form class="inline filters" method="post" action="${own}/stav"><label>Změnit stav<select name="status">${(row.status === 'active' ? ['paused', 'ended'] : row.status === 'paused' ? ['active', 'ended'] : ['active']).map((s) => option(s, s === 'active' ? 'Obnovit' : s === 'paused' ? 'Přerušit' : 'Ukončit', '')).join('')}</select></label><label>Ke dni<input type="date" name="on" value="${escape(today)}" required></label>${button('Navrhnout změnu stavu', { variant: 'secondary', icon: 'check' })}</form><p class="muted">Přerušené předplatné od daného dne neočekává platby, ukončené po posledním dni platnosti také ne.</p>`
      : '';
    const priceRows = view.terms.prices
      .map(
        (p) =>
          `<tr><td>${escape(formatDate(p.validFrom))}</td><td class="num nowrap">${money(p.amount, p.currency)}</td>${isOwner ? `<td><form class="inline" method="post" action="${own}/cena/${encodeURIComponent(p.id)}/odebrat">${button('Odebrat (oprava chyby)', { variant: 'reject', icon: 'trash' })}</form></td>` : ''}</tr>`,
      )
      .join('');
    const prices = `<h2>Cenová historie</h2><p class="muted">Cena platí od data až do další ceny. Nová cena nepřepočítá dřívější období.</p>${view.terms.prices.length ? `<div class="table-wrap"><table><thead><tr><th>Platí od</th><th class="num">Cena za období</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${priceRows}</tbody></table></div>` : '<p class="muted">Cena zatím není zadaná.</p>'}${
      isOwner
        ? `<form class="inline filters" method="post" action="${own}/cena"><label>Nová cena<input name="price" inputmode="decimal" required placeholder="199,90"></label><label>Měna<input name="currency" value="${escape(current?.currency ?? 'CZK')}" maxlength="3" size="4" pattern="[A-Z]{3}" required></label><label>Platí od<input type="date" name="valid_from" value="${escape(view.next?.period ?? today)}" required></label>${button('Navrhnout novou cenu', { variant: 'secondary', icon: 'plus' })}</form>`
        : ''
    }`;
    const participantShare = (p: (typeof participants)[number]) => {
      if (p.share_numerator !== null) {
        const part = current
          ? ratioAmount(current.amount, p.share_numerator, p.share_denominator!)
          : null;
        return `${p.share_numerator}/${p.share_denominator}${part && current ? ` <span class="muted">(${part.exact ? '' : 'přibližně '}${money(part.minor, current.currency)} z aktuální ceny)</span>` : ''}`;
      }
      return money(p.share_amount!, p.currency!);
    };
    const participantRows = participants
      .map(
        (p) =>
          `<tr><td>${escape(p.name)}${p.person_id ? `<div class="muted">${personName(p.person_id)}</div>` : ''}</td><td>${participantShare(p)}</td><td>${escape(formatDate(p.valid_from))}${p.valid_to ? ` – ${escape(formatDate(p.valid_to))}` : ''}</td><td>${p.counterparty_key ? `${escape(p.counterparty_name ?? '')}${p.counterparty_account ? ` · ${escape(p.counterparty_account)}` : ''}${p.vs ? ` · VS ${escape(p.vs)}` : ''}` : '<span class="muted">nezadáno</span>'}${isOwner ? identityForm(`${own}/ucastnici/${encodeURIComponent(p.id)}/identita`, p) : ''}</td>${isOwner ? `<td><form class="inline" method="post" action="${own}/ucastnici/${encodeURIComponent(p.id)}/odebrat">${button('Odebrat', { variant: 'reject', icon: 'trash' })}</form></td>` : ''}</tr>`,
      )
      .join('');
    const participantSection = `<h2>Účastníci a podíly</h2><p class="muted">Podíl je přesný zlomek ceny, nebo pevná částka. Účastník nemusí patřit do domácnosti; host domácnosti propojený s osobou účastníka vidí jen své vyúčtování. Protiúčet nebo jméno a VS slouží k rozpoznání jeho příchozích plateb.</p>${participants.length ? `<div class="table-wrap"><table><thead><tr><th>Účastník</th><th>Podíl</th><th>Platnost</th><th>Platí z</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${participantRows}</tbody></table></div>` : '<p class="muted">Bez účastníků.</p>'}${
      isOwner
        ? `<form class="card stack" method="post" action="${own}/ucastnici"><div class="row"><label>Jméno<input name="name" required maxlength="200"></label><label>Osoba v domácnosti<select name="person_id">${option('', '–', '')}${people.map((p) => option(p.id, p.name, '')).join('')}</select></label></div><div class="row"><label>Podíl – čitatel<input name="numerator" inputmode="numeric" pattern="[0-9]{1,7}"></label><label>jmenovatel<input name="denominator" inputmode="numeric" pattern="[0-9]{1,7}"></label><label>nebo pevná částka<input name="amount" inputmode="decimal"></label><label>Měna<input name="currency" maxlength="3" size="4" pattern="[A-Z]{3}"></label></div><div class="row"><label>Od<input type="date" name="valid_from" value="${escape(row.valid_from)}" required></label><label>Do (nepovinné)<input type="date" name="valid_to"></label></div>${IDENTITY_FIELDS({})}<div class="actions">${button('Navrhnout účastníka', { variant: 'secondary', icon: 'plus' })}</div></form>`
        : ''
    }`;
    const periodRows = [...view.periods]
      .reverse()
      .map((p) => {
        const paid = p.payments
          .map(
            (pay) =>
              `<div>${escape(formatDate(pay.bookedAt))} · ${money(pay.amount, pay.currency)}${isOwner ? `<form class="inline" method="post" action="${own}/platby/${encodeURIComponent(pay.id)}/odebrat">${button('Odebrat párování', { variant: 'reject', icon: 'unlink' })}</form>` : ''}</div>`,
          )
          .join('');
        const candidates =
          p.candidates.length || p.otherCurrency.length
            ? candidateList(
                [...p.candidates, ...p.otherCurrency],
                isOwner,
                `${own}/parovat`,
                p.period,
              )
            : '';
        const warn = p.state === 'missing' || p.check.state === 'differs';
        return `<tr${warn ? ' class="row-warn"' : ''}><td class="nowrap">${escape(formatDate(p.period))}</td><td class="num nowrap">${p.expected.amount !== null ? money(p.expected.amount, p.expected.currency!) : '<span class="muted">bez ceny</span>'}</td><td>${paid || '–'}</td><td>${PERIOD_STATE[p.state]}${candidates}</td><td>${checkText(p.check)}</td></tr>`;
      })
      .join('');
    const periods = `<h2>Očekávané a uhrazené platby</h2><form class="inline filters" method="get"><label>Od<input type="date" name="od" value="${escape(range.from)}"></label><label>Do<input type="date" name="do" value="${escape(range.to)}"></label>${button('Zobrazit', { variant: 'secondary', icon: 'filter' })}</form>${view.sourceReadable ? '' : callout('info', '<p>Pohyby platícího účtu nejsou pro vás přístupné nebo účet není zadaný, proto se kandidátní platby nehledají.</p>')}${view.truncated ? callout('warning', '<p>Účet má v období příliš mnoho pohybů; jednoznačnost se nehlásí, zužte období.</p>') : ''}${view.periods.length ? `<div class="table-wrap" role="region" tabindex="0" aria-label="Období předplatného"><table><thead><tr><th>Splatnost</th><th class="num">Očekáváno</th><th>Uhrazeno</th><th>Stav</th><th>Kontrola částky</th></tr></thead><tbody>${periodRows}</tbody></table></div>` : '<p class="muted">V tomto období se žádná platba neočekává.</p>'}${isOwner && view.periods.some((p) => p.state === 'unique') ? `<form method="post" action="${base(scope.tenantId)}/parovani"><input type="hidden" name="predplatne" value="${escape(row.id)}"><input type="hidden" name="od" value="${escape(range.from)}"><input type="hidden" name="do" value="${escape(range.to)}">${button('Navrhnout párování jednoznačných plateb', { variant: 'secondary', icon: 'link' })}</form>` : ''}`;
    const seriesSection = view.series.length
      ? `<h2>Rozpoznaná pravidelná řada</h2><ul>${view.series
          .map(
            (s) =>
              `<li>${escape(INTERVAL_LABELS[s.recurrence] ?? s.recurrence)}, obvykle ${money(-s.typical_amount, s.currency)}, poslední ${escape(formatDate(s.last_booked_at))} (${money(-s.last_amount, s.currency)})${s.status === 'active' ? `, další kolem ${escape(formatDate(s.next_expected_at))}` : ', řada skončila'}${s.previous_amount !== null && s.amount_changed_at ? `<div${s.amount_changed ? ' class="error-text"' : ''}>Změna částky od ${escape(formatDate(s.amount_changed_at))}: ${money(-s.previous_amount, s.currency)} → ${money(-(s.amount_changed ? s.last_amount : s.typical_amount), s.currency)}</div>` : ''}</li>`,
          )
          .join('')}</ul>`
      : '';
    const danger = isOwner
      ? `<h2>Odstranění</h2>${confirmAction({ action: `${own}/odstranit`, text: 'Navrhnout odstranění předplatného', question: 'Odstraní se předplatné, jeho cenová historie, účastníci a párování plateb. Pohyby se nemění. Návrh ještě potvrdíte v náhledu a lze ho vrátit.', confirm: 'Vytvořit návrh odstranění', trigger: 'reject' })}`
      : '';
    return c.html(
      await tenantPage(
        c,
        row.name,
        `<p><a href="${base(scope.tenantId)}">← Předplatná</a></p><h1>${escape(row.name)}</h1>${header}${statusForm}${periods}${prices}${participantSection}${settlement ? settlementSection(settlement, { owner: isOwner, action: `${own}/ucastnici`, today, unmatched: participants.some((p) => !p.counterparty_key) }) : ''}${
          incoming
            ? candidateSection(
                incoming.candidates.filter((x) => x.participantIds.some((id) => ownIds.has(id))),
                new Map(participants.map((p) => [p.id, p.name])),
                {
                  owner: isOwner,
                  actionFor: (id) => `${own}/ucastnici/${encodeURIComponent(id)}/platby`,
                  truncated: incoming.truncated,
                },
              )
            : ''
        }${seriesSection}${danger}`,
      ),
    );
  });

  app.get('/:id/upravit', async (c) => {
    const scope = owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const [accounts, people] = await Promise.all([
      accountChoices(scope, c.get('user').id, c.get('memberships') ?? []),
      persons(scope),
    ]);
    const own = `${base(scope.tenantId)}/${encodeURIComponent(row.id)}`;
    return c.html(
      await tenantPage(
        c,
        'Upravit předplatné',
        `<p><a href="${own}">← ${escape(row.name)}</a></p><h1>Upravit předplatné</h1>${definitionForm(`${own}/upravit`, row, accounts, people, null, 'Vytvořit návrh úpravy')}`,
      ),
    );
  });

  app.post('/:id/upravit', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const form = await c.req.parseBody();
    return propose(
      c,
      { reason: `Úprava předplatného ${row.name}`, operations: [definitionOp(row.id, form)] },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}/upravit`,
    );
  });

  app.post('/:id/cena', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const form = await c.req.parseBody();
    const back = `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`;
    const currency = String(form.currency ?? '')
      .trim()
      .toUpperCase();
    const amount = /^[A-Z]{3}$/.test(currency)
      ? parseMoney(String(form.price ?? ''), currency)
      : null;
    if (amount === null) return errorPage(c, 'Neplatná cena nebo měna.', back);
    return propose(
      c,
      {
        reason: `Nová cena předplatného ${row.name}`,
        operations: [
          {
            kind: 'set_price',
            subscriptionId: row.id,
            priceId: crypto.randomUUID(),
            validFrom: String(form.valid_from ?? ''),
            amountMinor: amount,
            currency,
          },
        ],
      },
      back,
    );
  });

  app.post('/:id/cena/:priceId/odebrat', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    return propose(
      c,
      {
        reason: `Odebrání ceny předplatného ${row.name}`,
        operations: [{ kind: 'remove_price', priceId: c.req.param('priceId') }],
      },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`,
    );
  });

  app.post('/:id/ucastnici', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const form = await c.req.parseBody();
    const back = `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`;
    const s = (k: string) => String(form[k] ?? '').trim();
    const op: Extract<SubscriptionOp, { kind: 'set_participant' }> = {
      kind: 'set_participant',
      participantId: crypto.randomUUID(),
      subscriptionId: row.id,
      name: s('name'),
      personId: s('person_id') || null,
      validFrom: s('valid_from'),
      validTo: s('valid_to') || null,
      counterpartyAccount: s('counterparty_account') || null,
      counterpartyName: s('counterparty_name') || null,
      vs: s('vs') || null,
    };
    if (s('numerator') || s('denominator')) {
      if (!/^\d{1,7}$/.test(s('numerator')) || !/^\d{1,7}$/.test(s('denominator')))
        return errorPage(c, 'Zlomek podílu zadejte celými čísly.', back);
      op.shareNumerator = Number(s('numerator'));
      op.shareDenominator = Number(s('denominator'));
    }
    if (s('amount') || s('currency')) {
      const currency = s('currency').toUpperCase();
      const amount = /^[A-Z]{3}$/.test(currency) ? parseMoney(s('amount'), currency) : null;
      if (amount === null) return errorPage(c, 'Neplatná částka nebo měna podílu.', back);
      op.shareAmountMinor = amount;
      op.currency = currency;
    }
    return propose(c, { reason: `Účastník předplatného ${row.name}`, operations: [op] }, back);
  });

  app.post('/:id/ucastnici/:pid/odebrat', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    return propose(
      c,
      {
        reason: `Odebrání účastníka předplatného ${row.name}`,
        operations: [{ kind: 'remove_participant', participantId: c.req.param('pid') }],
      },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`,
    );
  });

  app.post('/:id/ucastnici/:pid/identita', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const back = `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`;
    const p = (await loadParticipants(c.get('tenant'), [row.id])).find(
      (x) => x.id === c.req.param('pid'),
    );
    if (!p) return c.notFound();
    const form = await c.req.parseBody();
    const s = (k: string) => String(form[k] ?? '').trim();
    return propose(
      c,
      {
        reason: `Platby účastníka ${p.name} (${row.name})`,
        operations: [
          {
            kind: 'set_participant',
            participantId: p.id,
            subscriptionId: row.id,
            name: p.name,
            personId: p.person_id,
            ...(p.share_numerator !== null
              ? { shareNumerator: p.share_numerator, shareDenominator: p.share_denominator! }
              : { shareAmountMinor: p.share_amount!, currency: p.currency! }),
            validFrom: p.valid_from,
            validTo: p.valid_to,
            counterpartyAccount: s('counterparty_account') || null,
            counterpartyName: s('counterparty_name') || null,
            vs: s('vs') || null,
          },
        ],
      },
      back,
    );
  });

  app.post('/:id/ucastnici/:pid/platby', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const form = await c.req.parseBody();
    return propose(
      c,
      {
        reason: `Platba účastníka předplatného ${row.name}`,
        operations: [
          {
            kind: 'link_participant_payment',
            participantId: c.req.param('pid'),
            transactionId: String(form.transaction ?? ''),
          },
        ],
      },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`,
    );
  });

  app.post('/:id/ucastnici/platby/:ppid/odebrat', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    return propose(
      c,
      {
        reason: `Odebrání platby účastníka předplatného ${row.name}`,
        operations: [
          { kind: 'unlink_participant_payment', participantPaymentId: c.req.param('ppid') },
        ],
      },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`,
    );
  });

  app.post('/:id/stav', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const form = await c.req.parseBody();
    const status = String(form.status ?? '');
    if (!['active', 'paused', 'ended'].includes(status)) return c.text('Neplatný stav', 400);
    return propose(
      c,
      {
        reason: `Změna stavu předplatného ${row.name}`,
        operations: [
          {
            kind: 'set_status',
            subscriptionId: row.id,
            status: status as 'active',
            on: String(form.on ?? ''),
          },
        ],
      },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`,
    );
  });

  app.post('/:id/parovat', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const form = await c.req.parseBody();
    return propose(
      c,
      {
        reason: `Párování úhrady předplatného ${row.name}`,
        operations: [
          {
            kind: 'link_payment',
            subscriptionId: row.id,
            transactionId: String(form.transaction ?? ''),
            period: String(form.period ?? ''),
          },
        ],
      },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`,
    );
  });

  app.post('/:id/platby/:pid/odebrat', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    return propose(
      c,
      {
        reason: `Odebrání párování úhrady předplatného ${row.name}`,
        operations: [{ kind: 'unlink_payment', paymentId: c.req.param('pid') }],
      },
      `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`,
    );
  });

  app.post('/:id/odstranit', async (c) => {
    owner(c);
    const row = await load(c);
    if (!row) return c.notFound();
    const back = `${base(c.get('tenant').tenantId)}/${encodeURIComponent(row.id)}`;
    if (!confirmed(await c.req.parseBody())) return c.redirect(back, 303);
    return propose(
      c,
      {
        reason: `Odstranění předplatného ${row.name}`,
        operations: [{ kind: 'remove_subscription', subscriptionId: row.id }],
      },
      back,
    );
  });

  return app;
}
