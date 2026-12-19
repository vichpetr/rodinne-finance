import { filterSubmit } from '../filter-panel';
import { Hono, type Context } from 'hono';
import { investmentMoney } from '../investments/money';
import { escape, formatDate, tenantPage } from '../layout';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { pragueDate } from '../recurrence/run';
import { TenantAccessError, type TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip, pageHeader, sectionCard } from '../ui';
import {
  ASSET_KINDS,
  closedLoanInterest,
  netWorthAt,
  normalizeRate,
  rateOn,
  seriesDates,
  type AssetKind,
  type LoanInput,
  type LoanPayment,
} from './compute';
import { proposeNetWorth } from './domain';
import {
  loadNetWorthData,
  loanDetailView,
  netWorthView,
  type Asset,
  type ItemView,
  type NetWorthData,
} from './read';
import type { NetWorthOp } from './schema';

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const opt = (v: unknown) => str(v) || null;
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/jmeni`;
const changeUrl = (scope: TenantScope, id: string) =>
  `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}`;
/** „Kč“ u koruny, jinak kód měny (primární měna domácnosti, RFIN-71). */
const unitName = (currency: string) => (currency === 'CZK' ? 'Kč' : currency);
const money = (amount: number | bigint | null, currency: string) =>
  amount === null ? 'neznámé' : escape(investmentMoney(Number(amount), currency));

export const KIND_LABELS: Record<AssetKind, string> = {
  real_estate: 'Nemovitost',
  vehicle: 'Vozidlo',
  other: 'Ostatní',
};
const CLASS_LABELS: Record<ItemView['class'], string> = {
  bank: 'Bankovní účet',
  investment: 'Investice',
  asset: 'Majetek',
  receivable: 'Pohledávka',
  liability: 'Úvěr',
};
const STOP_TEXT: Record<string, string> = {
  repaid: 'Kalendář končí splacením jistiny.',
  no_balance: 'Kalendář nejde dopočítat: chybí doložená jistina.',
  no_installment:
    'Kalendář nejde dopočítat: chybí evidovaná pravidelná splátka (částka, den, zdroj).',
  no_rate: 'Výpočet se zastavil: pro další splatnost není evidovaná sazba.',
  negative_amortization: 'Výpočet se zastavil: splátka nepokryje úrok.',
  maturity: 'Ke splatnosti zůstává nesplacená jistina (jednorázové doplacení).',
  limit: 'Kalendář je delší než 600 splátek; zobrazen jen začátek.',
};

const HELP = `<p>Čisté jmění k přesnému datu = doložená aktiva minus doložené závazky. Aktiva jsou konečné zůstatky posledních výpisů bankovních účtů, vybrané snímky investičních produktů (účetní ocenění jen u účtů bez produktů), ručně potvrzená ocenění dalšího majetku a doložená jistina pohledávek. Závazky jsou doložená jistina úvěrů.</p><p>Každá položka má datum a stáří. Chybí-li k datu údaj, je neznámý – nikdy nula ani dnešní hodnota zpětně – a výsledek je jen známý mezisoučet. Měny se sčítají jen kurzem ČNB k datu. Úvěrové a investiční účty se ze zůstatků výpisů nepočítají a obálky se nepřičítají znovu.</p><p>Změny se navrhují a provedou až po výslovném potvrzení v náhledu sady (lze je vrátit).</p>`;

/** Úrok za celý uzavřený úvěr: doložený z rozpisů, jinak označený odhad, jinak neznámý (nikdy nula). */
function closedInterestHtml(loan: LoanInput, payments: LoanPayment[]): string {
  const label = loan.direction === 'liability' ? 'Zaplacené úroky celkem' : 'Přijaté úroky celkem';
  const r = closedLoanInterest(loan, payments);
  const value =
    r.kind === 'documented'
      ? `${money(r.amount, loan.currency)} <span class="muted">(součet úroků z doložených rozpisů všech ${r.payments} plateb)</span>`
      : r.kind === 'estimate'
        ? `${money(r.amount, loan.currency)} <span class="muted">(odhad: součet splátek − původní jistina, včetně poplatků; ${r.payments} evidovaných plateb)</span>`
        : `neznámé <span class="muted">(${r.reason === 'no_payments' ? 'žádná evidovaná platba' : r.reason === 'no_principal' ? 'rozpis nemají všechny platby a původní jistina není uvedena' : 'evidované platby nepokrývají původní jistinu – evidence je neúplná'})</span>`;
  return `<dt>${label}</dt><dd>${value}</dd>`;
}

export class FormError extends Error {}

/** Částka z formuláře („1 250 000,50“) na nejmenší jednotky; povolí nulu. */
export function parseMinor(raw: string, currency: string, label: string): number {
  const digits =
    new Intl.NumberFormat('cs-CZ', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2;
  const m = /^(\d{1,13})(?:[.,](\d+))?$/.exec(raw.replace(/\s/g, ''));
  if (!m || (m[2] ?? '').length > digits)
    throw new FormError(`${label}: zadejte částku, např. 1 250 000,50.`);
  const value =
    BigInt(m[1]!) * 10n ** BigInt(digits) + BigInt((m[2] ?? '').padEnd(digits, '0') || '0');
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new FormError(`${label}: příliš velká částka.`);
  return Number(value);
}
const optMinor = (raw: unknown, currency: string, label: string) =>
  str(raw) ? parseMinor(str(raw), currency, label) : null;
const optInt = (raw: unknown, label: string) => {
  if (!str(raw)) return null;
  const n = Number(str(raw));
  if (!Number.isInteger(n)) throw new FormError(`${label}: zadejte celé číslo.`);
  return n;
};
const inputMinor = (amount: number | null, currency: string) => {
  if (amount === null) return '';
  const text = investmentMoney(amount, currency);
  return text.slice(0, text.lastIndexOf(' ')).replace(/\s/g, '');
};

async function errorPage(c: Context<AppEnv>, message: string, back: string) {
  return c.html(
    await tenantPage(
      c,
      'Čisté jmění',
      `<h1>Návrh nelze vytvořit</h1>${callout('error', `<p>${escape(message)}</p>`, true)}<p><a href="${escape(back)}">← Zpět</a></p>`,
    ),
    400,
  );
}

function stateText(i: ItemView): string {
  const parts: string[] = [];
  if (i.state === 'missing') parts.push('<span class="error-text">k datu nedoloženo</span>');
  else if (i.state === 'conflict')
    parts.push('<span class="error-text">rozdílné zdroje, nerozhodnuto</span>');
  else parts.push(i.verification === 'verified' ? 'ověřeno' : 'neověřeno');
  if (i.stale) parts.push('<span class="error-text">starý údaj</span>');
  if (i.itemCount > 1) parts.push(`${i.itemCount} položek`);
  if (i.laterPayments?.count)
    parts.push(
      `po datu jistiny ${i.laterPayments.count} splátek (jistinu nesnižují${i.laterPayments.documentedPrincipalMinor ? `; doložená jistina v nich ${money(i.laterPayments.documentedPrincipalMinor, i.currency)}` : ''})`,
    );
  return parts.join(', ');
}

function itemRows(scope: TenantScope, items: ItemView[]): string {
  if (!items.length) return '<p class="muted">Nic.</p>';
  const link = (i: ItemView) =>
    i.source === 'asset_value' && i.refId
      ? `<a href="${base(scope)}/aktiva/${encodeURIComponent(i.refId)}">${escape(i.name)}</a>`
      : i.source === 'loan_balance' && i.refId
        ? `<a href="${base(scope)}/uvery/${encodeURIComponent(i.refId)}">${escape(i.name)}</a>`
        : escape(i.name);
  return `<div class="table-wrap"><table><thead><tr><th>Položka</th><th>Druh</th><th class="num">Hodnota</th><th>K datu</th><th class="num">Stáří (dní)</th><th>Stav</th></tr></thead><tbody>${items
    .map(
      (i) =>
        `<tr><td>${link(i)}</td><td>${escape(CLASS_LABELS[i.class])}</td><td class="num">${money(i.amountMinor, i.currency)}</td><td>${i.asOf ? escape(formatDate(i.asOf)) : '–'}</td><td class="num">${i.ageDays ?? '–'}</td><td>${stateText(i)}</td></tr>`,
    )
    .join('')}</tbody></table></div>`;
}

function personOptions(data: NetWorthData, selected: string | null, empty: string): string {
  return `<option value="">${escape(empty)}</option>${[...data.names.persons.entries()]
    .map(
      ([id, name]) =>
        `<option value="${escape(id)}"${id === selected ? ' selected' : ''}>${escape(name)}</option>`,
    )
    .join('')}`;
}
function propertyOptions(data: NetWorthData, selected: string | null): string {
  return `<option value="">bez vazby</option>${[...data.names.properties.entries()]
    .map(
      ([id, name]) =>
        `<option value="${escape(id)}"${id === selected ? ' selected' : ''}>${escape(name)}</option>`,
    )
    .join('')}`;
}
function documentField(data: NetWorthData, selected: string | null = null): string {
  const docs = [...data.names.documents.entries()].slice(0, 300);
  if (!docs.length) return '';
  return `<label>Doklad (volitelně) <select name="doklad"><option value="">bez dokladu</option>${docs
    .map(
      ([id, name]) =>
        `<option value="${escape(id)}"${id === selected ? ' selected' : ''}>${escape(name)}</option>`,
    )
    .join('')}</select></label>`;
}
const verificationField = (value = 'unverified') =>
  `<label>Ověření <select name="overeni"><option value="unverified"${value === 'unverified' ? ' selected' : ''}>neověřeno</option><option value="verified"${value === 'verified' ? ' selected' : ''}>ověřeno proti dokladu</option></select></label>`;
const reasonField = (value: string) =>
  `<label>Důvod změny <input name="duvod" required maxlength="1000" value="${escape(value)}"></label>`;

function assetFields(data: NetWorthData, a: Asset | null): string {
  return (
    `<label>Název <input name="nazev" required maxlength="200" value="${escape(a?.name ?? '')}"></label>` +
    `<label>Druh <select name="druh">${ASSET_KINDS.map((k) => `<option value="${k}"${a?.kind === k ? ' selected' : ''}>${escape(KIND_LABELS[k])}</option>`).join('')}</select></label>` +
    `<label>Měna <input name="mena" required pattern="[A-Z]{3}" maxlength="3" value="${escape(a?.currency ?? 'CZK')}"></label>` +
    `<label>Vlastník <select name="vlastnik">${personOptions(data, a?.owner_person_id ?? null, 'společné')}</select></label>` +
    (data.names.properties.size
      ? `<label>Pronajímaná nemovitost z Rozpočtu <select name="nemovitost">${propertyOptions(data, a?.rental_property_id ?? null)}</select></label>`
      : '') +
    `<label>Pořízeno <input type="date" name="porizeno" value="${escape(a?.acquired_on ?? '')}"></label>` +
    `<label>Prodáno / vyřazeno <input type="date" name="vyrazeno" value="${escape(a?.disposed_on ?? '')}"></label>` +
    `<label>Poznámka <input name="poznamka" maxlength="1000" value="${escape(a?.note ?? '')}"></label>` +
    (a
      ? `<label class="check"><input type="checkbox" name="archivovano" value="1"${a.archived ? ' checked' : ''}> Archivované (jen skryje z nabídek; historie zůstává)</label>`
      : '')
  );
}

function loanFields(scope: TenantScope, data: NetWorthData, l: LoanInput | null): string {
  const currency = l?.currency ?? 'CZK';
  const accounts = scope.can('transactions', 'read')
    ? `<label>Bankovní účet úvěru (volitelně) <select name="ucet"><option value="">bez účtu</option>${data.accounts.map((a) => `<option value="${escape(a.id)}"${a.id === l?.account_id ? ' selected' : ''}>${escape(a.name)}</option>`).join('')}</select></label>`
    : '';
  const products = scope.can('investments', 'read')
    ? `<label>Investiční produkt, který pohledávku eviduje (jen pohledávka) <select name="produkt"><option value="">bez produktu</option>${data.products.map((p) => `<option value="${escape(p.id)}"${p.id === l?.product_id ? ' selected' : ''}>${escape(p.name)}</option>`).join('')}</select></label>`
    : '';
  return (
    `<label>Název <input name="nazev" required maxlength="200" value="${escape(l?.name ?? '')}"></label>` +
    `<label>Směr <select name="smer"><option value="liability"${l?.direction !== 'receivable' ? ' selected' : ''}>úvěr (dlužíme)</option><option value="receivable"${l?.direction === 'receivable' ? ' selected' : ''}>pohledávka (dluží nám)</option></select></label>` +
    `<label>Protistrana <input name="protistrana" required maxlength="200" value="${escape(l?.counterparty ?? '')}"></label>` +
    `<label>Měna <input name="mena" required pattern="[A-Z]{3}" maxlength="3" value="${escape(currency)}"></label>` +
    `<label>Osoba v domácnosti <select name="osoba">${personOptions(data, l?.person_id ?? null, 'neuvedeno')}</select></label>` +
    accounts +
    products +
    `<label>Založeno <input type="date" name="zalozeno" value="${escape(l?.opened_on ?? '')}"></label>` +
    `<label>Splatnost <input type="date" name="splatnost" value="${escape(l?.maturity_on ?? '')}"></label>` +
    `<label>Konec fixace <input type="date" name="fixace" value="${escape(l?.fixation_end_on ?? '')}"></label>` +
    `<label>Původní jistina <input name="puvodni" inputmode="decimal" value="${escape(inputMinor(l?.original_principal ?? null, currency))}"></label>` +
    `<fieldset><legend>Pravidelná měsíční splátka (jen doložená)</legend><label>Částka <input name="splatka" inputmode="decimal" value="${escape(inputMinor(l?.installment_amount ?? null, currency))}"></label><label>Den splatnosti <input name="den" type="number" min="1" max="31" value="${l?.installment_day ?? ''}"></label><label>Zdroj (smlouva, kalendář) <input name="splatka_zdroj" maxlength="500" value="${escape(l?.installment_source ?? '')}"></label></fieldset>` +
    (data.names.properties.size
      ? `<fieldset><legend>Podíl úvěru na pronajímané nemovitosti (výslovně, s dokladem)</legend><label>Nemovitost <select name="nemovitost">${propertyOptions(data, l?.rental_property_id ?? null)}</select></label><label>Čitatel <input name="podil_c" type="number" min="1" max="1000000" value="${l?.rental_share_numerator ?? ''}"></label><label>Jmenovatel <input name="podil_j" type="number" min="1" max="1000000" value="${l?.rental_share_denominator ?? ''}"></label><label>Doklad podílu <input name="podil_doklad" maxlength="500" value="${escape(l?.rental_share_evidence ?? '')}"></label></fieldset>`
      : '') +
    `<label>Poznámka <input name="poznamka" maxlength="1000" value="${escape(l?.note ?? '')}"></label>` +
    `<label>Splaceno / uzavřeno <input type="date" name="uzavreno" value="${escape(l?.closed_on ?? '')}"></label>`
  );
}

type Form = Record<string, unknown>;

function assetOp(form: Form, id: string): NetWorthOp {
  const kind = str(form.druh);
  if (!(ASSET_KINDS as readonly string[]).includes(kind)) throw new FormError('Neplatný druh.');
  return {
    kind: 'set_asset',
    assetId: id,
    name: str(form.nazev),
    assetKind: kind as AssetKind,
    currency: str(form.mena).toUpperCase(),
    ownerPersonId: opt(form.vlastnik),
    rentalPropertyId: opt(form.nemovitost),
    acquiredOn: opt(form.porizeno),
    disposedOn: opt(form.vyrazeno),
    note: opt(form.poznamka),
    archived: str(form.archivovano) === '1',
  };
}

function loanOp(form: Form, id: string, current: LoanInput | null): NetWorthOp {
  const currency = str(form.mena).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new FormError('Měna musí být třípísmenný kód.');
  const direction = str(form.smer) === 'receivable' ? 'receivable' : 'liability';
  const keep = <T>(field: string, value: T, previous: T) => (field in form ? value : previous);
  return {
    kind: 'set_loan',
    loanId: id,
    name: str(form.nazev),
    direction,
    counterparty: str(form.protistrana),
    currency,
    personId: opt(form.osoba),
    accountId: keep('ucet', opt(form.ucet), current?.account_id ?? null),
    productId: keep('produkt', opt(form.produkt), current?.product_id ?? null),
    openedOn: opt(form.zalozeno),
    maturityOn: opt(form.splatnost),
    fixationEndOn: opt(form.fixace),
    originalPrincipalMinor: optMinor(form.puvodni, currency, 'Původní jistina'),
    installmentMinor: optMinor(form.splatka, currency, 'Splátka'),
    installmentDay: optInt(form.den, 'Den splatnosti'),
    installmentSource: opt(form.splatka_zdroj),
    rentalPropertyId: keep('nemovitost', opt(form.nemovitost), current?.rental_property_id ?? null),
    rentalShareNumerator: keep(
      'podil_c',
      optInt(form.podil_c, 'Čitatel'),
      current?.rental_share_numerator ?? null,
    ),
    rentalShareDenominator: keep(
      'podil_j',
      optInt(form.podil_j, 'Jmenovatel'),
      current?.rental_share_denominator ?? null,
    ),
    rentalShareEvidence: keep(
      'podil_doklad',
      opt(form.podil_doklad),
      current?.rental_share_evidence ?? null,
    ),
    note: opt(form.poznamka),
    closedOn: opt(form.uzavreno),
  };
}

/** Nespárované pohyby ve směru a měně úvěru, které ještě nic nezapočítává (jen pro vlastníka). */
async function paymentCandidates(scope: TenantScope, loan: LoanInput, today: string) {
  const rows = await scope
    .prepare(
      `SELECT t.id, t.booked_at, t.amount, t.counterparty_name, a.name AS account_name FROM transactions t
       JOIN accounts a ON a.tenant_id = t.tenant_id AND a.id = t.account_id
       WHERE t.tenant_id = ?1 AND t.currency = ?2 AND t.booked_at >= ?3
         AND ${loan.direction === 'liability' ? 't.amount < 0' : 't.amount > 0'}
         AND NOT EXISTS (SELECT 1 FROM loan_payments p WHERE p.tenant_id = ?1 AND p.transaction_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM subscription_payments p WHERE p.transaction_tenant_id = ?1 AND p.transaction_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM subscription_participant_payments p WHERE p.tenant_id = ?1 AND p.transaction_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM investment_flows f WHERE f.tenant_id = ?1 AND (f.transaction_id = t.id OR f.pair_transaction_id = t.id))
       ORDER BY (?4 IS NOT NULL AND abs(t.amount) = ?4) DESC, t.booked_at DESC, t.id LIMIT 60`,
      loan.currency,
      `${Number(today.slice(0, 4)) - 2}${today.slice(4)}`,
      loan.installment_amount,
    )
    .all<{
      id: string;
      booked_at: string;
      amount: number;
      counterparty_name: string | null;
      account_name: string;
    }>();
  return rows.results;
}

export function netWorthRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('networth', 'read');
    await next();
  });
  app.onError((e, c) => {
    if (e instanceof TenantAccessError) return c.text('Přístup odepřen', 403);
    if (e instanceof RangeError)
      return c.html(
        '<h1>Čisté jmění nelze bezpečně vyčíslit</h1><p>Některé částky nelze bezpečně zobrazit v celých nejmenších jednotkách. Ověřte zdrojová data.</p>',
        422,
      );
    throw e;
  });

  const owner = (c: Context<AppEnv>) => {
    const scope = c.get('tenant');
    if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
    scope.require('networth', 'write');
    return scope;
  };
  const propose = async (
    c: Context<AppEnv>,
    build: () => NetWorthOp[],
    reason: string,
    back: string,
  ) => {
    const scope = owner(c);
    try {
      const operations = build();
      const id = await proposeNetWorth(
        scope,
        c.get('user').id,
        { reason: reason || 'Úprava čistého jmění', operations },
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
    const requested = c.req.query('k');
    const date = requested && calendarDate(requested) ? requested : today;
    const dates = [...new Set([...seriesDates(today, 12), date])];
    const data = await loadNetWorthData(scope, dates);
    const view = netWorthView(scope, netWorthAt(data, date));
    const isOwner = scope.membership.role === 'owner';
    const totals = view.byCurrency.length
      ? `<div class="table-wrap"><table><thead><tr><th>Měna</th><th class="num">Aktiva</th><th class="num">Závazky</th><th class="num">Čisté jmění</th><th>Úplnost</th></tr></thead><tbody>${view.byCurrency
          .map(
            (t) =>
              `<tr><td>${escape(t.currency)}</td><td class="num">${money(t.assetsMinor, t.currency)}</td><td class="num">${money(t.liabilitiesMinor, t.currency)}</td><td class="num"><strong>${money(t.netMinor, t.currency)}</strong></td><td>${t.complete ? 'úplné' : '<span class="error-text">známý mezisoučet</span>'}</td></tr>`,
          )
          .join('')}</tbody></table></div>` +
        `<p>V ${escape(unitName(view.primary.currency))} kurzem ČNB k ${escape(formatDate(date))}: <strong>${money(view.primary.netMinor, view.primary.currency)}</strong>${view.primary.complete ? '' : ' <span class="error-text">(jen známý mezisoučet)</span>'}${view.primary.rates.length ? ` <span class="muted">· kurzy: ${view.primary.rates.map((r) => `${escape(r.currency)} ${escape(String(r.czkPerUnit).replace('.', ','))} Kč (${escape(formatDate(r.rateDate))})`).join(', ')}</span>` : ''}${view.primary.missingRates.length ? ` <span class="error-text">· bez kurzu k datu: ${escape(view.primary.missingRates.join(', '))}</span>` : ''}</p>`
      : '<p class="muted">Zatím není co sečíst.</p>';
    const completeness = view.complete
      ? callout('info', '<p>Všechny položky mají k datu doloženou hodnotu.</p>')
      : callout(
          'warning',
          `<p>Neúplné: ${view.missingItems} položek bez doloženého údaje k datu${view.conflictItems ? `, ${view.conflictItems} s nerozhodnutými rozdílnými zdroji` : ''}. Neznámé hodnoty se nepočítají jako nula; součty jsou známý mezisoučet.</p>`,
        );
    const series = seriesDates(today, 12).map((d) => ({ d, nw: netWorthAt(data, d) }));
    const seriesTable = `<div class="table-wrap"><table><thead><tr><th>Ke dni</th><th class="num">Čisté jmění po měnách</th><th class="num">V ${escape(unitName(view.primary.currency))}</th><th>Úplnost</th></tr></thead><tbody>${series
      .map(
        ({ d, nw }) =>
          `<tr><td><a href="${base(scope)}?k=${d}">${escape(formatDate(d))}</a></td><td class="num">${nw.currencies.map((t) => money(t.net, t.currency)).join('<br>') || '–'}</td><td class="num">${money(nw.primary.net, nw.primary.currency)}</td><td>${nw.complete && nw.primary.complete ? 'úplné' : `<span class="error-text">neúplné (${nw.missing + nw.conflicts})</span>`}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;
    const assets = view.items.filter((i) => i.class !== 'liability');
    const liabilities = view.items.filter((i) => i.class === 'liability');
    const excluded = view.excluded.length
      ? `<details><summary>Nezapočteno (${view.excluded.length})</summary><ul class="plain">${view.excluded.map((e) => `<li>${escape(e.name)} – ${escape(e.reasonText)}</li>`).join('')}</ul></details>`
      : '';
    const loansBody =
      (data.loans.length
        ? `<ul class="plain">${data.loans.map((l) => `<li><a href="${base(scope)}/uvery/${encodeURIComponent(l.id)}">${escape(l.name)}</a> <span class="muted">(${l.direction === 'liability' ? 'úvěr' : 'pohledávka'}, ${escape(l.counterparty)}, ${escape(l.currency)}${l.closed_on ? `, uzavřeno ${escape(formatDate(l.closed_on))}` : ''})</span></li>`).join('')}</ul>`
        : '<p class="muted">Žádný úvěr ani pohledávka.</p>') +
      (isOwner
        ? `<details class="card"><summary>Nový úvěr nebo pohledávka</summary><form method="post" action="${base(scope)}/uvery" class="stack">${loanFields(scope, data, null)}${reasonField('Nový úvěr nebo pohledávka')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>`
        : '');
    const assetsBody =
      (data.assets.length
        ? `<ul class="plain">${data.assets.map((a) => `<li><a href="${base(scope)}/aktiva/${encodeURIComponent(a.id)}">${escape(a.name)}</a> <span class="muted">(${escape(KIND_LABELS[a.kind])}, ${escape(a.currency)}${a.archived ? ', archivované' : ''})</span></li>`).join('')}</ul>`
        : '<p class="muted">Žádný ručně evidovaný majetek.</p>') +
      (isOwner
        ? `<details class="card"><summary>Nový majetek</summary><form method="post" action="${base(scope)}/aktiva" class="stack">${assetFields(data, null)}${reasonField('Nový majetek')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>`
        : '');
    const records =
      sectionCard('sekce-uvery', 'Úvěry a pohledávky', loansBody) +
      sectionCard('sekce-majetek', 'Další majetek', assetsBody);
    const body =
      `<div class="networth reports">` +
      pageHeader(
        `Čisté jmění ${infoTip('jmeni', HELP, 'Jak se čisté jmění počítá')}`,
        'Jen doložené údaje k datu: zůstatky výpisů, snímky produktů, ocenění a jistiny. Chybějící je neznámé, ne nula.',
        `<form class="filter-bar" data-autosubmit method="get"><label>K datu <input type="date" name="k" value="${escape(date)}" max="${escape(today)}"></label>${filterSubmit('Zobrazit')}</form>`,
      ) +
      sectionCard('sekce-souhrn', `Souhrn k ${escape(formatDate(date))}`, totals) +
      completeness +
      sectionCard('sekce-aktiva', 'Aktiva', itemRows(scope, assets)) +
      sectionCard(
        'sekce-zavazky',
        'Závazky',
        itemRows(scope, liabilities) +
          excluded +
          '<p class="muted">Obálky jsou jen vyčlenění zůstatků účtů a do čistého jmění se znovu nepřičítají.</p>',
      ) +
      sectionCard('sekce-vyvoj', 'Vývoj ke konci měsíců', seriesTable) +
      records +
      '</div>';
    return c.html(await tenantPage(c, 'Čisté jmění', body));
  });

  app.post('/aktiva', async (c) => {
    const form = await c.req.parseBody();
    return propose(
      c,
      () => [assetOp(form, crypto.randomUUID())],
      str(form.duvod),
      base(c.get('tenant')),
    );
  });

  app.get('/aktiva/:id', async (c) => {
    const scope = c.get('tenant');
    const today = pragueDate();
    const data = await loadNetWorthData(scope, [today]);
    const asset = data.assets.find((a) => a.id === c.req.param('id'));
    if (!asset) return c.notFound();
    const isOwner = scope.membership.role === 'owner';
    const back = `${base(scope)}/aktiva/${encodeURIComponent(asset.id)}`;
    const values = data.assetValues.filter((v) => v.asset_id === asset.id).reverse();
    const docs = scope.can('documents', 'read');
    const rows = values
      .map(
        (v) =>
          `<tr><td>${escape(formatDate(v.as_of))}</td><td class="num">${money(v.value, asset.currency)}</td><td>${escape(v.source_ref)} <span class="muted">(${escape(formatDate(v.source_date))})</span>${docs && v.document_id ? ` · doklad ${escape(data.names.documents.get(v.document_id) ?? v.document_id)}` : ''}</td><td>${v.verification === 'verified' ? 'ověřeno' : 'neověřeno'}</td>${isOwner ? `<td><form method="post" action="${back}/oceneni/${encodeURIComponent(v.id)}/odebrat">${button('Odebrat', { variant: 'secondary', icon: 'trash' })}</form></td>` : ''}</tr>`,
      )
      .join('');
    const body =
      `<div class="networth reports"><p><a href="${base(scope)}">← Čisté jmění</a></p>` +
      `<h1>${escape(asset.name)}${asset.archived ? ' <span class="muted">(archivované)</span>' : ''}</h1>` +
      `<dl class="budget-summary"><dt>Druh</dt><dd>${escape(KIND_LABELS[asset.kind])}</dd><dt>Měna</dt><dd>${escape(asset.currency)}</dd><dt>Vlastník</dt><dd>${escape(asset.owner_person_id ? (data.names.persons.get(asset.owner_person_id) ?? asset.owner_person_id) : 'společné')}</dd>` +
      (asset.rental_property_id && scope.can('transactions', 'read')
        ? `<dt>Pronajímaná nemovitost</dt><dd>${escape(data.names.properties.get(asset.rental_property_id) ?? '')}</dd>`
        : '') +
      `<dt>Pořízeno / vyřazeno</dt><dd>${escape(formatDate(asset.acquired_on) || 'neuvedeno')} / ${escape(formatDate(asset.disposed_on) || '–')}</dd></dl>` +
      (asset.note ? `<p>${escape(asset.note)}</p>` : '') +
      `<h2>Ocenění</h2>` +
      (rows
        ? `<div class="table-wrap"><table><thead><tr><th>K datu</th><th class="num">Hodnota</th><th>Zdroj</th><th>Ověření</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>`
        : '<p class="muted">Bez ocenění – v čistém jmění je hodnota neznámá.</p>') +
      (isOwner
        ? `<details class="card" open><summary>Nové ocenění</summary><form method="post" action="${back}/oceneni" class="stack"><label>K datu <input type="date" name="datum" required max="${escape(today)}"></label><label>Hodnota (${escape(asset.currency)}) <input name="castka" required inputmode="decimal"></label><label>Zdroj (znalecký posudek, odhad banky…) <input name="zdroj" required maxlength="500"></label><label>Datum zdroje <input type="date" name="zdroj_datum" required></label>${verificationField()}${documentField(data)}${reasonField('Ocenění majetku')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>` +
          `<details class="card"><summary>Upravit majetek</summary><form method="post" action="${back}" class="stack">${assetFields(data, asset)}${reasonField('Úprava majetku')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>`
        : '') +
      '</div>';
    return c.html(await tenantPage(c, 'Majetek', body));
  });

  app.post('/aktiva/:id', async (c) => {
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    return propose(
      c,
      () => [assetOp(form, id)],
      str(form.duvod),
      `${base(c.get('tenant'))}/aktiva/${encodeURIComponent(id)}`,
    );
  });

  app.post('/aktiva/:id/oceneni', async (c) => {
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const scope = c.get('tenant');
    const asset = await scope
      .prepare('SELECT currency FROM networth_assets WHERE tenant_id = ?1 AND id = ?2', id)
      .first<{ currency: string }>();
    if (!asset) return c.notFound();
    return propose(
      c,
      () => [
        {
          kind: 'record_asset_value',
          valueId: crypto.randomUUID(),
          assetId: id,
          asOf: str(form.datum),
          valueMinor: parseMinor(str(form.castka), asset.currency, 'Hodnota'),
          sourceRef: str(form.zdroj),
          sourceDate: str(form.zdroj_datum),
          verification: str(form.overeni) === 'verified' ? 'verified' : 'unverified',
          documentId: opt(form.doklad),
        },
      ],
      str(form.duvod),
      `${base(scope)}/aktiva/${encodeURIComponent(id)}`,
    );
  });

  app.post('/aktiva/:id/oceneni/:valueId/odebrat', async (c) => {
    const id = c.req.param('id');
    return propose(
      c,
      () => [{ kind: 'remove_asset_value', valueId: c.req.param('valueId') }],
      'Odebrání chybného ocenění',
      `${base(c.get('tenant'))}/aktiva/${encodeURIComponent(id)}`,
    );
  });

  app.post('/uvery', async (c) => {
    const form = await c.req.parseBody();
    return propose(
      c,
      () => [loanOp(form, crypto.randomUUID(), null)],
      str(form.duvod),
      base(c.get('tenant')),
    );
  });

  app.get('/uvery/:id', async (c) => {
    const scope = c.get('tenant');
    const today = pragueDate();
    const data = await loadNetWorthData(scope, [today]);
    const detail = loanDetailView(scope, data, c.req.param('id'), today);
    if (!detail) return c.notFound();
    const loan = data.loans.find((l) => l.id === detail.loan.id)!;
    const cur = loan.currency;
    const isOwner = scope.membership.role === 'owner';
    const back = `${base(scope)}/uvery/${encodeURIComponent(loan.id)}`;
    const removeButton = (path: string) =>
      isOwner
        ? `<td><form method="post" action="${back}/${path}/odebrat">${button('Odebrat', { variant: 'secondary', icon: 'trash' })}</form></td>`
        : '';
    const docName = (d: { documentName?: string | null; documentId?: string }) =>
      d.documentId ? ` · doklad ${escape(d.documentName ?? d.documentId)}` : '';
    const r = detail.refinancing;
    const refinancing =
      `<dl class="budget-summary"><dt>Zbývající jistina</dt><dd>${r.remainingPrincipalMinor === null ? 'nedoložena' : `${money(r.remainingPrincipalMinor, cur)} k ${escape(formatDate(r.principalAsOf))} <span class="muted">(stáří ${r.principalAgeDays} dní, ${r.principalVerification === 'verified' ? 'ověřeno' : 'neověřeno'})</span>`}</dd>` +
      `<dt>Aktuální sazba</dt><dd>${r.currentRatePercent === null ? 'neevidována' : `${escape(r.currentRatePercent.replace('.', ','))} % p. a. <span class="muted">(od ${escape(formatDate(r.currentRateValidFrom))}${r.currentRateValidTo ? ` do ${escape(formatDate(r.currentRateValidTo))}` : ''})</span>`}</dd>` +
      `<dt>Konec fixace</dt><dd>${r.fixationEndOn ? `${escape(formatDate(r.fixationEndOn))} <span class="muted">(za ${r.daysToFixationEnd} dní)</span>` : 'neuveden'}</dd>` +
      `<dt>Splatnost</dt><dd>${escape(formatDate(r.maturityOn) || 'neuvedena')}</dd>` +
      `<dt>Splátky za posledních 12 měsíců</dt><dd>${r.paymentsLast12Months.count}× celkem ${money(r.paymentsLast12Months.totalMinor, cur)}${r.paymentsLast12Months.withDocumentedSplit ? `; s doloženým rozpisem ${r.paymentsLast12Months.withDocumentedSplit}×: jistina ${money(r.paymentsLast12Months.principalMinor, cur)}, úrok ${money(r.paymentsLast12Months.interestMinor, cur)}, poplatky ${money(r.paymentsLast12Months.feesMinor, cur)}` : ''}</dd>` +
      (r.rentalShare
        ? `<dt>Podíl na pronajímané nemovitosti</dt><dd>${r.rentalShare.numerator}/${r.rentalShare.denominator}${r.rentalShare.propertyName ? ` (${escape(r.rentalShare.propertyName)})` : ''} – doklad: ${escape(r.rentalShare.evidence ?? '')}${r.rentalShare.principalPartMinor !== null ? `; z doložené jistiny připadá ${money(r.rentalShare.principalPartMinor, cur)}` : ''}</dd>`
        : '') +
      `</dl><p class="muted">${escape(r.note)}</p>`;
    const balances = detail.balances
      .slice()
      .reverse()
      .map(
        (b) =>
          `<tr><td>${escape(formatDate(b.asOf))}</td><td class="num">${money(b.principalMinor, cur)}</td><td>${escape(b.sourceRef)} <span class="muted">(${escape(formatDate(b.sourceDate))})</span>${docName(b)}</td><td>${b.verification === 'verified' ? 'ověřeno' : 'neověřeno'}</td>${removeButton(`jistina/${encodeURIComponent(b.id)}`)}</tr>`,
      )
      .join('');
    const rates = detail.rates
      .map(
        (x) =>
          `<tr><td>${escape(formatDate(x.validFrom))} – ${escape(formatDate(x.validTo) || 'dosud')}</td><td class="num">${escape(x.ratePercent.replace('.', ','))} %</td><td>${escape(x.sourceRef)}${docName(x)}</td>${removeButton(`sazby/${encodeURIComponent(x.id)}`)}</tr>`,
      )
      .join('');
    const payments = detail.payments
      .slice()
      .reverse()
      .map(
        (p) =>
          `<tr><td>${escape(formatDate(p.paidOn))}</td><td>${p.kind === 'extra' ? 'mimořádná úhrada' : 'splátka'}</td><td class="num">${money(p.amountMinor, cur)}</td><td>${p.split ? `jistina ${money(p.split.principalMinor, cur)}, úrok ${money(p.split.interestMinor, cur)}, poplatky ${money(p.split.feesMinor, cur)} <span class="muted">(${escape(p.split.sourceRef ?? '')})</span>` : '<span class="muted">bez doloženého rozpisu – jistinu nesnižuje</span>'}</td><td>${p.bankLinked ? 'bankovní pohyb' : escape(p.sourceRef ?? '')}${docName(p)}</td>${removeButton(`splatky/${encodeURIComponent(p.id)}`)}</tr>`,
      )
      .join('');
    const s = detail.schedule;
    const scheduleRows = s.rows
      .map(
        (x) =>
          `<tr><td>${escape(formatDate(x.due))}</td><td class="num">${escape(x.ratePercent.replace('.', ','))} %</td><td class="num">${money(x.paymentMinor, cur)}</td><td class="num">${money(x.interestMinor, cur)}</td><td class="num">${money(x.principalMinor, cur)}${x.extraPrincipalMinor ? ` <span class="muted">(+ mimořádně ${money(x.extraPrincipalMinor, cur)})</span>` : ''}</td><td class="num">${money(x.remainingMinor, cur)}</td><td>${x.status === 'paid' ? `zaplaceno ${money(x.paidAmountMinor, cur)}` : x.status === 'unmatched' ? '<span class="error-text">bez evidované splátky</span>' : 'plán'}${x.last ? ' · poslední' : ''}</td></tr>`,
      )
      .join('');
    const schedule =
      `<h2>Dopočtený splátkový kalendář <span class="muted">(neověřený)</span></h2>` +
      `<ul class="muted">${s.assumptions.map((a) => `<li>${escape(a)}</li>`).join('')}${s.anchor ? `<li>Výchozí doložená jistina ${money(s.anchor.principalMinor, cur)} k ${escape(formatDate(s.anchor.asOf))}.</li>` : ''}${s.ignoredExtrasWithoutSplit ? `<li>${s.ignoredExtrasWithoutSplit} mimořádných úhrad bez doloženého rozpisu se nezapočítává.</li>` : ''}</ul>` +
      `<p>${escape(STOP_TEXT[s.stop] ?? '')}${s.stoppedAt ? ` (${escape(formatDate(s.stoppedAt))})` : ''}${s.balloonMinor !== null ? ` Zbývá ${money(s.balloonMinor, cur)}.` : ''}</p>` +
      (scheduleRows
        ? `<details${s.rows.length <= 24 ? ' open' : ''}><summary>Splátky (${s.rows.length})</summary><div class="table-wrap"><table><thead><tr><th>Splatnost</th><th class="num">Sazba</th><th class="num">Splátka</th><th class="num">Úrok</th><th class="num">Jistina</th><th class="num">Zbývá</th><th>Stav</th></tr></thead><tbody>${scheduleRows}</tbody></table></div></details>`
        : '');
    let forms = '';
    if (isOwner) {
      const candidates = scope.can('transactions', 'read')
        ? await paymentCandidates(scope, loan, today)
        : [];
      const currentRate = rateOn(
        data.loanRates.filter((x) => x.loan_id === loan.id),
        today,
      );
      forms =
        `<details class="card"><summary>Doložená jistina k datu</summary><form method="post" action="${back}/jistina" class="stack"><label>K datu <input type="date" name="datum" required max="${escape(today)}"></label><label>Jistina (${escape(cur)}) <input name="castka" required inputmode="decimal"></label><label>Zdroj (výpis úvěru, potvrzení) <input name="zdroj" required maxlength="500"></label><label>Datum zdroje <input type="date" name="zdroj_datum" required></label>${verificationField()}${documentField(data)}${reasonField('Doložená jistina')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>` +
        `<details class="card"><summary>Nová sazba</summary><form method="post" action="${back}/sazby" class="stack"><label>Platí od <input type="date" name="od" required></label><label>Platí do (volitelně) <input type="date" name="do"></label><label>Sazba % p. a. <input name="sazba" required inputmode="decimal" placeholder="4,39"></label><label>Zdroj (smlouva, dodatek) <input name="zdroj" required maxlength="500"></label>${documentField(data)}${currentRate && currentRate.valid_to === null ? `<p class="muted">Dosavadní sazba (od ${escape(formatDate(currentRate.valid_from))}) se ukončí den před začátkem nové.</p>` : ''}${reasonField('Změna sazby')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>` +
        `<details class="card"><summary>Splátka nebo mimořádná úhrada</summary><form method="post" action="${back}/splatky" class="stack"><label>Druh <select name="druh"><option value="regular">pravidelná splátka</option><option value="extra">mimořádná úhrada</option></select></label>` +
        (candidates.length
          ? `<label>Bankovní pohyb <select name="pohyb"><option value="">bez bankovního pohybu (vyplňte níže)</option>${candidates.map((t) => `<option value="${escape(t.id)}">${escape(formatDate(t.booked_at))} · ${money(Math.abs(t.amount), cur)} · ${escape(t.account_name)}${t.counterparty_name ? ` · ${escape(t.counterparty_name)}` : ''}</option>`).join('')}</select></label>`
          : '<p class="muted">Žádný volný bankovní pohyb ve směru a měně úvěru; splátku lze zadat podle dokladu.</p>') +
        `<fieldset><legend>Bez bankovního pohybu</legend><label>Datum <input type="date" name="datum"></label><label>Částka <input name="castka" inputmode="decimal"></label><label>Zdroj <input name="zdroj" maxlength="500"></label></fieldset>` +
        `<fieldset><legend>Rozpis podle dokladu (všechna pole, nebo žádné)</legend><label>Jistina <input name="jistina" inputmode="decimal"></label><label>Úrok <input name="urok" inputmode="decimal"></label><label>Poplatky <input name="poplatky" inputmode="decimal"></label><label>Doklad rozpisu <input name="rozpis_zdroj" maxlength="500"></label></fieldset>${documentField(data)}${reasonField('Splátka úvěru')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>` +
        `<details class="card"><summary>Upravit úvěr</summary><form method="post" action="${back}" class="stack">${loanFields(scope, data, loan)}${reasonField('Úprava úvěru')}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details>`;
    }
    const l = detail.loan;
    const body =
      `<div class="networth reports"><p><a href="${base(scope)}">← Čisté jmění</a></p>` +
      `<h1>${escape(l.name)}${l.closedOn ? ' <span class="muted">(uzavřeno)</span>' : ''}</h1>` +
      `<dl class="budget-summary"><dt>Směr</dt><dd>${l.direction === 'liability' ? 'úvěr (dlužíme)' : 'pohledávka (dluží nám)'}</dd><dt>Protistrana</dt><dd>${escape(l.counterparty)}</dd><dt>Měna</dt><dd>${escape(cur)}</dd>` +
      (l.personName ? `<dt>Osoba</dt><dd>${escape(l.personName)}</dd>` : '') +
      `<dt>Založeno</dt><dd>${escape(formatDate(l.openedOn) || 'neuvedeno')}</dd><dt>Původní jistina</dt><dd>${l.originalPrincipalMinor === null ? 'neuvedena' : money(l.originalPrincipalMinor, cur)}</dd>` +
      `<dt>Pravidelná splátka</dt><dd>${l.installmentMinor === null ? 'neevidována' : `${money(l.installmentMinor, cur)}, ${l.installmentDay}. den v měsíci <span class="muted">(${escape(l.installmentSource ?? '')})</span>`}</dd>` +
      (l.closedOn
        ? closedInterestHtml(
            loan,
            data.payments.filter((p) => p.loan_id === loan.id),
          )
        : '') +
      `</dl>` +
      (l.note ? `<p>${escape(l.note)}</p>` : '') +
      `<h2>Refinanční podklad</h2>${refinancing}` +
      `<h2>Doložená jistina</h2>${balances ? `<div class="table-wrap"><table><thead><tr><th>K datu</th><th class="num">Jistina</th><th>Zdroj</th><th>Ověření</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${balances}</tbody></table></div>` : '<p class="muted">Zatím nedoložena – v čistém jmění je závazek neznámý.</p>'}` +
      `<h2>Sazby</h2>${rates ? `<div class="table-wrap"><table><thead><tr><th>Platnost</th><th class="num">Sazba</th><th>Zdroj</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${rates}</tbody></table></div>` : '<p class="muted">Bez evidované sazby.</p>'}` +
      `<h2>Zaplacené splátky</h2>${payments ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Druh</th><th class="num">Částka</th><th>Rozpis</th><th>Podklad</th>${isOwner ? '<th></th>' : ''}</tr></thead><tbody>${payments}</tbody></table></div>` : '<p class="muted">Žádná evidovaná splátka.</p>'}` +
      schedule +
      forms +
      '</div>';
    return c.html(await tenantPage(c, 'Úvěr', body));
  });

  const loanFor = async (c: Context<AppEnv>) => {
    const scope = c.get('tenant');
    return scope
      .prepare(
        'SELECT id, currency, direction, account_id, installment_amount FROM loans WHERE tenant_id = ?1 AND id = ?2',
        c.req.param('id'),
      )
      .first<{ id: string; currency: string }>();
  };
  const loanBack = (c: Context<AppEnv>) =>
    `${base(c.get('tenant'))}/uvery/${encodeURIComponent(c.req.param('id') ?? '')}`;

  app.post('/uvery/:id', async (c) => {
    const form = await c.req.parseBody();
    const scope = c.get('tenant');
    const current = await scope
      .prepare(
        `SELECT id, account_id, product_id, rental_property_id, rental_share_numerator, rental_share_denominator, rental_share_evidence FROM loans WHERE tenant_id = ?1 AND id = ?2`,
        c.req.param('id'),
      )
      .first<LoanInput>();
    if (!current) return c.notFound();
    return propose(c, () => [loanOp(form, current.id, current)], str(form.duvod), loanBack(c));
  });

  app.post('/uvery/:id/jistina', async (c) => {
    const form = await c.req.parseBody();
    const loan = await loanFor(c);
    if (!loan) return c.notFound();
    return propose(
      c,
      () => [
        {
          kind: 'record_loan_balance',
          balanceId: crypto.randomUUID(),
          loanId: loan.id,
          asOf: str(form.datum),
          principalMinor: parseMinor(str(form.castka), loan.currency, 'Jistina'),
          sourceRef: str(form.zdroj),
          sourceDate: str(form.zdroj_datum),
          verification: str(form.overeni) === 'verified' ? 'verified' : 'unverified',
          documentId: opt(form.doklad),
        },
      ],
      str(form.duvod),
      loanBack(c),
    );
  });

  app.post('/uvery/:id/sazby', async (c) => {
    const form = await c.req.parseBody();
    const loan = await loanFor(c);
    if (!loan) return c.notFound();
    const scope = c.get('tenant');
    const from = str(form.od);
    const open = await scope
      .prepare(
        `SELECT id, valid_from, rate, source_ref, document_id FROM loan_rates
         WHERE tenant_id = ?1 AND loan_id = ?2 AND valid_to IS NULL AND valid_from < ?3`,
        loan.id,
        from,
      )
      .first<{
        id: string;
        valid_from: string;
        rate: string;
        source_ref: string;
        document_id: string | null;
      }>();
    return propose(
      c,
      () => {
        if (!calendarDate(from)) throw new FormError('Platnost od: neplatné datum.');
        if (normalizeRate(str(form.sazba)) === null)
          throw new FormError('Sazba musí být procento 0–100 s nejvýš 6 desetinnými místy.');
        const ops: NetWorthOp[] = [];
        if (open) {
          const dayBefore = new Date(Date.parse(`${from}T00:00:00Z`) - 86400000)
            .toISOString()
            .slice(0, 10);
          ops.push({
            kind: 'set_loan_rate',
            rateId: open.id,
            loanId: loan.id,
            validFrom: open.valid_from,
            validTo: dayBefore,
            ratePercent: open.rate,
            sourceRef: open.source_ref,
            documentId: open.document_id,
          });
        }
        ops.push({
          kind: 'set_loan_rate',
          rateId: crypto.randomUUID(),
          loanId: loan.id,
          validFrom: from,
          validTo: opt(form.do),
          ratePercent: str(form.sazba),
          sourceRef: str(form.zdroj),
          documentId: opt(form.doklad),
        });
        return ops;
      },
      str(form.duvod),
      loanBack(c),
    );
  });

  app.post('/uvery/:id/splatky', async (c) => {
    const form = await c.req.parseBody();
    const loan = await loanFor(c);
    if (!loan) return c.notFound();
    return propose(
      c,
      () => {
        const tx = opt(form.pohyb);
        return [
          {
            kind: 'record_loan_payment',
            paymentId: crypto.randomUUID(),
            loanId: loan.id,
            paymentKind: str(form.druh) === 'extra' ? 'extra' : 'regular',
            transactionId: tx,
            paidOn: tx ? null : opt(form.datum),
            amountMinor: tx ? null : optMinor(form.castka, loan.currency, 'Částka'),
            sourceRef: opt(form.zdroj),
            principalMinor: optMinor(form.jistina, loan.currency, 'Jistina'),
            interestMinor: optMinor(form.urok, loan.currency, 'Úrok'),
            feesMinor: optMinor(form.poplatky, loan.currency, 'Poplatky'),
            splitSourceRef: opt(form.rozpis_zdroj),
            documentId: opt(form.doklad),
          },
        ];
      },
      str(form.duvod),
      loanBack(c),
    );
  });

  for (const [path, kind, key, reason] of [
    ['jistina', 'remove_loan_balance', 'balanceId', 'Odebrání chybně doložené jistiny'],
    ['sazby', 'remove_loan_rate', 'rateId', 'Odebrání chybné sazby'],
    ['splatky', 'remove_loan_payment', 'paymentId', 'Odebrání chybně evidované splátky'],
  ] as const)
    app.post(`/uvery/:id/${path}/:rowId/odebrat`, async (c) =>
      propose(c, () => [{ kind, [key]: c.req.param('rowId') } as NetWorthOp], reason, loanBack(c)),
    );

  return app;
}
