import { Hono } from 'hono';
import { compactSelect, filterBar, inlineField } from '../filter-panel';
import { searchText } from '../listing';
import { escape, formatDate, tenantPage } from '../layout';
import { FormError } from '../networth/routes';
import { pragueDate } from '../recurrence/run';
import type { AppEnv } from '../types';
import {
  button,
  callout,
  confirmAction,
  confirmed,
  infoTip,
  linkButton,
  pageHeader,
  sectionCard,
} from '../ui';
import {
  candidateFacets,
  candidates,
  CANDIDATE_SORTS,
  type Candidate,
  type CandidateSort,
} from './candidates';
import { timeChart } from './dashboard-view';
import {
  currencyField,
  dateField,
  decimalField,
  investmentBase,
  opt,
  proposeForm,
  requireFormOwner,
  selectOptions,
  str,
  type Form,
} from './forms';
import { multiplyMinor } from './positions';
import { pct } from './routes';
import { CANDIDATE_STATUSES, CANDIDATE_TYPES, DIVIDEND_POLICIES } from './schema';

const TYPE_LABELS: Record<string, string> = {
  fund: 'Fond',
  etf: 'ETF',
  stock: 'Akcie',
  bond: 'Dluhopis',
  metal: 'Kov',
  other: 'Jiné',
};
const STATUS_LABELS: Record<string, string> = {
  watch: 'Sleduji',
  rejected: 'Vyřazeno',
  bought: 'Koupeno',
};
const DIVIDEND_LABELS: Record<string, string> = {
  accumulating: 'Reinvestuje',
  distributing: 'Vyplácí',
  none: 'Bez dividendy',
};
const SORT_LABELS: Record<CandidateSort, string> = {
  name: 'názvu',
  ter: 'nákladů (TER)',
  perf_1y: 'výkonnosti 1 rok',
  perf_3y: 'výkonnosti 3 roky',
  perf_5y: 'výkonnosti 5 let',
  risk: 'rizika (SRI)',
};
const MAX_COMPARE = 5;
const UNKNOWN = '<span class="muted">neznámé</span>';
const num = (text: string) => escape(text.replace('.', ',').replace('-', '−'));
const percent = (text: string | null) => (text === null ? UNKNOWN : `${num(text)} %`);
const text = (value: string | null) => (value === null ? UNKNOWN : escape(value));
const lastPrice = (k: Candidate) => {
  const q = k.quotes.at(-1);
  return q
    ? `${num(q.price)} ${escape(q.currency)} <span class="muted">k ${escape(formatDate(q.date))}</span>`
    : UNKNOWN;
};
const changeText = (k: Candidate) =>
  k.priceChange
    ? `${k.priceChange.change > 0 ? '+' : ''}${escape(pct(k.priceChange.change))} <span class="muted">od ${escape(formatDate(k.priceChange.from))}</span>`
    : UNKNOWN;
const held = (k: Candidate, base: string) =>
  k.heldIn.length
    ? `<strong>Už v portfoliu:</strong> ${k.heldIn.map((h) => `<a href="${base}/prehled?produkt=${encodeURIComponent(h.productId)}">${escape(h.name)}</a>`).join(', ')}`
    : '';

const FACTS: [string, (k: Candidate) => string][] = [
  ['Typ', (k) => escape(TYPE_LABELS[k.assetType] ?? k.assetType)],
  ['ISIN', (k) => text(k.isin)],
  ['Ticker', (k) => text(k.ticker)],
  ['Burza', (k) => text(k.exchange)],
  ['Region', (k) => text(k.region)],
  ['Zaměření', (k) => text(k.focus)],
  ['Měna', (k) => escape(k.currency)],
  ['Náklady ročně (TER)', (k) => percent(k.terPercent)],
  ['Riziko (SRI 1–7)', (k) => (k.riskClass === null ? UNKNOWN : String(k.riskClass))],
  ['Dividendy', (k) => (k.dividendPolicy ? escape(DIVIDEND_LABELS[k.dividendPolicy]!) : UNKNOWN)],
  [
    'Velikost fondu',
    (k) =>
      k.fundSizeMillions
        ? `${num(k.fundSizeMillions)} mil. ${escape(k.fundSizeCurrency!)}`
        : UNKNOWN,
  ],
  ['Výkonnost 1 rok', (k) => percent(k.perf1yPercent)],
  ['Výkonnost 3 roky (ročně)', (k) => percent(k.perf3yPercentPa)],
  ['Výkonnost 5 let (ročně)', (k) => percent(k.perf5yPercentPa)],
  ['Výkonnost k datu', (k) => (k.perfAsOf ? escape(formatDate(k.perfAsOf)) : UNKNOWN)],
  ['Poslední cena', lastPrice],
  ['Změna ceny za sledování', changeText],
  [
    'Zdroj',
    (k) =>
      `${escape(k.sourceRef)} <span class="muted">(${escape(formatDate(k.sourceDate))})</span>`,
  ],
];

const DISCLAIMER =
  '<p class="muted">Jen přehled doložených údajů, ne investiční doporučení. Minulá výkonnost nezaručuje budoucí výnos. Neznámý údaj není nula.</p>';

function candidateForm(k: Candidate | null, action: string): string {
  const v = (value: string | number | null | undefined) => escape(String(value ?? ''));
  const d = (value: string | null | undefined) => v((value ?? '').replace('.', ','));
  const today = pragueDate();
  return `<form method="post" action="${escape(action)}" class="stack"><label>Název <input name="nazev" required maxlength="200" value="${v(k?.name)}"></label><div class="row"><label>Typ <select name="typ" required>${selectOptions(CANDIDATE_TYPES, TYPE_LABELS, k?.assetType ?? 'etf')}</select></label><label>Měna <input name="mena" required maxlength="3" value="${v(k?.currency ?? 'EUR')}"></label><label>Stav <select name="stav">${selectOptions(CANDIDATE_STATUSES, STATUS_LABELS, k?.status ?? 'watch')}</select></label></div><div class="row"><label>ISIN <input name="isin" maxlength="12" value="${v(k?.isin)}"></label><label>Ticker <input name="ticker" maxlength="40" value="${v(k?.ticker)}"></label><label>Burza <input name="burza" maxlength="100" value="${v(k?.exchange)}"></label></div><div class="row"><label>Region <input name="region" maxlength="100" placeholder="např. Svět, USA, Evropa" value="${v(k?.region)}"></label><label>Zaměření <input name="zamereni" maxlength="200" placeholder="např. index MSCI World" value="${v(k?.focus)}"></label></div><div class="row"><label>Náklady ročně (TER) % <input name="ter" inputmode="decimal" maxlength="12" value="${d(k?.terPercent)}"></label><label>Riziko SRI (1–7) <input type="number" name="riziko" min="1" max="7" value="${v(k?.riskClass)}"></label><label>Dividendy <select name="dividendy">${selectOptions(DIVIDEND_POLICIES, DIVIDEND_LABELS, k?.dividendPolicy, 'neznámé')}</select></label></div><div class="row"><label>Velikost fondu (miliony) <input name="velikost" inputmode="decimal" maxlength="20" value="${d(k?.fundSizeMillions)}"></label><label>Měna velikosti <input name="velikost_mena" maxlength="3" value="${v(k?.fundSizeCurrency)}"></label></div><div class="row"><label>Výkonnost 1 rok % <input name="v1" inputmode="decimal" maxlength="13" value="${d(k?.perf1yPercent)}"></label><label>3 roky % ročně <input name="v3" inputmode="decimal" maxlength="13" value="${d(k?.perf3yPercentPa)}"></label><label>5 let % ročně <input name="v5" inputmode="decimal" maxlength="13" value="${d(k?.perf5yPercentPa)}"></label><label>Výkonnost k datu <input type="date" name="v_datum" value="${v(k?.perfAsOf)}"></label></div><label>Poznámka <input name="poznamka" maxlength="1000" value="${v(k?.note)}"></label><div class="row"><label>Zdroj <input name="zdroj" required maxlength="500" placeholder="např. KID správce" value="${v(k?.sourceRef)}"></label><label>Datum zdroje <input type="date" name="datum_zdroje" required value="${v(k?.sourceDate ?? today)}"></label></div><div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form>`;
}
function candidateOp(form: Form, id: string) {
  const currency = currencyField(form.mena, 'Měna');
  if (!currency) throw new FormError('Měna: zadejte kód měny, např. EUR.');
  if (!str(form.nazev)) throw new FormError('Název: vyplňte název titulu.');
  if (!str(form.zdroj)) throw new FormError('Zdroj: uveďte, odkud údaje jsou.');
  const isin = str(form.isin).toUpperCase().replace(/\s/g, '');
  if (isin && !/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin))
    throw new FormError('ISIN: zadejte 12 znaků, např. ve tvaru z KID.');
  const risk = str(form.riziko);
  if (risk && !/^[1-7]$/.test(risk)) throw new FormError('Riziko: zadejte číslo 1 až 7.');
  const size = decimalField(form.velikost, 'Velikost fondu');
  return {
    kind: 'set_candidate',
    candidateId: id,
    name: str(form.nazev),
    assetType: str(form.typ),
    isin: isin || null,
    ticker: opt(form.ticker),
    exchange: opt(form.burza),
    region: opt(form.region),
    focus: opt(form.zamereni),
    currency,
    ter: decimalField(form.ter, 'TER'),
    dividendPolicy: opt(form.dividendy),
    fundSizeMillions: size,
    fundSizeCurrency:
      size === null ? null : (currencyField(form.velikost_mena, 'Měna velikosti') ?? currency),
    riskClass: risk ? Number(risk) : null,
    perf1y: decimalField(form.v1, 'Výkonnost 1 rok', true),
    perf3y: decimalField(form.v3, 'Výkonnost 3 roky', true),
    perf5y: decimalField(form.v5, 'Výkonnost 5 let', true),
    perfAsOf: str(form.v_datum) ? dateField(form.v_datum, 'Výkonnost k datu') : null,
    status: str(form.stav) || 'watch',
    note: opt(form.poznamka),
    sourceRef: str(form.zdroj),
    sourceDate: dateField(form.datum_zdroje, 'Datum zdroje'),
  };
}

export function candidateRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('investments', 'read');
    await next();
  });

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const base = investmentBase(scope);
    const self = `${base}/prilezitosti`;
    const pick = <T extends string>(name: string, allowed: readonly T[]): T | undefined => {
      const v = c.req.query(name)?.trim();
      return allowed.find((a) => a === v);
    };
    const free = (name: string) => c.req.query(name)?.trim().slice(0, 100) || undefined;
    const search = searchText(c.req.query('hledat'), 'Hledání');
    // Bez výslovné volby se vyřazené neukazují; stav „vse“ je ukáže také.
    const rawStatus = c.req.query('stav');
    const status = pick('stav', CANDIDATE_STATUSES);
    const rawTer = free('ter')?.replace(',', '.');
    const terOk = rawTer === undefined || /^\d{1,3}(\.\d{1,6})?$/.test(rawTer);
    const risk = /^[1-7]$/.test(c.req.query('riziko') ?? '')
      ? Number(c.req.query('riziko'))
      : undefined;
    const sort = pick('razeni', CANDIDATE_SORTS);
    const offset = Math.min(10000, Math.max(0, Math.trunc(Number(c.req.query('offset')) || 0)));
    const args = {
      assetType: pick('typ', CANDIDATE_TYPES),
      status,
      region: free('region'),
      currency: free('mena'),
      dividendPolicy: pick('dividendy', DIVIDEND_POLICIES),
      maxTer: terOk ? rawTer : undefined,
      maxRisk: risk,
      search: search.value || undefined,
      sort,
    };
    const error = search.error ?? (terOk ? null : 'TER do: zadejte číslo, např. 0,3.');
    const [page, facets] = await Promise.all([
      error
        ? null
        : candidates(scope, {
            ...args,
            excludeRejected: !status && rawStatus !== 'vse',
            limit: 50,
            offset,
          }),
      candidateFacets(scope),
    ]);
    const isOwner = scope.membership.role === 'owner';
    const active = [...new URL(c.req.url).searchParams].some(([k, v]) => v && k !== 'offset');
    const opts = (values: string[]) => values.map((v): [string, string] => [v, v]);
    const labels = (values: readonly string[], map: Record<string, string>) =>
      values.map((v): [string, string] => [v, map[v]!]);
    const filters = filterBar({
      action: self,
      active,
      fields: [
        `<input type="search" name="hledat" maxlength="100" placeholder="Název, ISIN, ticker" aria-label="Hledat titul" value="${escape(c.req.query('hledat') ?? '')}">`,
        compactSelect('typ', 'Typ', labels(CANDIDATE_TYPES, TYPE_LABELS), args.assetType),
        compactSelect('region', 'Region', opts(facets.regions), args.region),
        compactSelect('mena', 'Měna', opts(facets.currencies), args.currency),
        compactSelect(
          'dividendy',
          'Dividendy',
          labels(DIVIDEND_POLICIES, DIVIDEND_LABELS),
          args.dividendPolicy,
        ),
        inlineField(
          'TER do %',
          `<input type="text" inputmode="decimal" name="ter" size="5" maxlength="10" value="${escape(c.req.query('ter') ?? '')}">`,
        ),
        compactSelect(
          'riziko',
          'Riziko do',
          opts(['1', '2', '3', '4', '5', '6', '7']),
          risk ? String(risk) : undefined,
        ),
        compactSelect(
          'stav',
          'Stav',
          [...labels(CANDIDATE_STATUSES, STATUS_LABELS), ['vse', 'Všechny']],
          rawStatus === 'vse' ? 'vse' : status,
          'bez vyřazených',
        ),
        compactSelect(
          'razeni',
          'Řadit podle',
          labels(
            CANDIDATE_SORTS.filter((s) => s !== 'name'),
            SORT_LABELS,
          ),
          sort === 'name' ? undefined : sort,
          'názvu',
        ),
      ],
    });
    const items = page?.items ?? [];
    const list = items.length
      ? `<form method="get" action="${escape(`${self}/porovnani`)}"><div class="table-wrap" tabindex="0" role="region" aria-label="Sledované tituly – vodorovně posuvná tabulka"><table><thead><tr>${['Porovnat', 'Titul', 'Region / zaměření', 'TER', 'SRI', 'Dividendy', '1 rok', '3 roky ročně', '5 let ročně', 'Poslední cena', 'Změna ceny'].map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${items
          .map(
            (k) =>
              `<tr><td><input type="checkbox" name="id" value="${escape(k.id)}" aria-label="${escape(`Porovnat ${k.name}`)}"></td><th scope="row"><a href="${escape(`${self}/${encodeURIComponent(k.id)}`)}">${escape(k.name)}</a><br><span class="muted">${escape([TYPE_LABELS[k.assetType], k.ticker, k.isin, k.currency, k.status === 'watch' ? null : STATUS_LABELS[k.status]].filter(Boolean).join(' · '))}</span>${k.heldIn.length ? `<br>${held(k, base)}` : ''}</th><td>${text(k.region)}${k.focus ? `<br>${escape(k.focus)}` : ''}</td><td>${percent(k.terPercent)}</td><td>${k.riskClass ?? UNKNOWN}</td><td>${k.dividendPolicy ? escape(DIVIDEND_LABELS[k.dividendPolicy]!) : UNKNOWN}</td><td>${percent(k.perf1yPercent)}</td><td>${percent(k.perf3yPercentPa)}</td><td>${percent(k.perf5yPercentPa)}${k.perfAsOf ? `<br><span class="muted">k ${escape(formatDate(k.perfAsOf))}</span>` : ''}</td><td>${lastPrice(k)}</td><td>${changeText(k)}</td></tr>`,
          )
          .join(
            '',
          )}</tbody></table></div><div class="actions">${button(`Porovnat vybrané (2–${MAX_COMPARE})`, { variant: 'secondary' })}</div></form>${
          page!.nextOffset !== null
            ? `<p><a href="${escape(`${self}?${new URLSearchParams({ ...Object.fromEntries(new URL(c.req.url).searchParams), offset: String(page!.nextOffset) })}`)}">Další tituly</a></p>`
            : ''
        }`
      : `<p class="muted">${active ? 'Filtru neodpovídá žádný titul. Tituly s neznámým TER nebo rizikem se při filtru podle nich neukazují.' : 'Zatím nesledujete žádný titul. Přidejte ho níže, nebo požádejte Claude, ať podle veřejných zdrojů (KID, stránky správce) připraví návrh ke schválení.'}</p>`;
    return c.html(
      await tenantPage(
        c,
        'Investiční příležitosti',
        `<div class="investment-dashboard">${pageHeader(
          `Příležitosti ${infoTip('prilezitosti', 'Tituly, které v portfoliu ještě nejsou a mohly by tam být. Údaje jsou opsané z uvedeného zdroje k jeho datu, aplikace nic nestahuje. Výkonnost za 1 rok je celková, za 3 a 5 let roční průměr. Změna ceny nezahrnuje dividendy.', 'Co stránka ukazuje')}`,
          'Fondy, ETF, akcie a další tituly, které zvažujete.',
          isOwner ? linkButton('Přidat titul', '#novy-titul', { icon: 'plus' }) : '',
        )}${filters}${error ? callout('error', escape(error), true) : list}${DISCLAIMER}${
          isOwner
            ? `<details class="card" id="novy-titul"><summary>Přidat titul</summary>${candidateForm(null, self)}</details>`
            : ''
        }</div>`,
      ),
    );
  });

  app.post('/', async (c) => {
    const form = (await c.req.parseBody()) as Form;
    return proposeForm(
      c,
      () => {
        const op = candidateOp(form, crypto.randomUUID());
        return { reason: `Sledovaný titul ${op.name}`, operations: [op] };
      },
      `${investmentBase(c.get('tenant'))}/prilezitosti`,
    );
  });

  app.get('/porovnani', async (c) => {
    const scope = c.get('tenant');
    const base = investmentBase(scope);
    const ids = [...new Set(c.req.queries('id') ?? [])];
    if (ids.length < 2 || ids.length > MAX_COMPARE)
      return c.text(`K porovnání vyberte 2 až ${MAX_COMPARE} titulů.`, 400);
    const items = (await candidates(scope, { candidateIds: ids, limit: MAX_COMPARE })).items;
    if (items.length < 2) return c.notFound();
    const rows = [
      ...FACTS,
      ['V portfoliu', (k: Candidate) => held(k, base) || 'Ne podle ISIN'] as (typeof FACTS)[number],
    ]
      .map(
        ([label, cell]) =>
          `<tr><th scope="row">${escape(label)}</th>${items.map((k) => `<td>${cell(k)}</td>`).join('')}</tr>`,
      )
      .join('');
    return c.html(
      await tenantPage(
        c,
        'Porovnání titulů',
        `<div class="investment-dashboard">${pageHeader('Porovnání titulů', 'Údaje mohou být z různých dnů, viz řádky s datem a zdrojem.', linkButton('Zpět na příležitosti', `${base}/prilezitosti`, { variant: 'secondary' }))}<div class="table-wrap" tabindex="0" role="region" aria-label="Porovnání titulů vedle sebe"><table class="iv-compare"><thead><tr><th scope="col">Údaj</th>${items.map((k) => `<th scope="col"><a href="${escape(`${base}/prilezitosti/${encodeURIComponent(k.id)}`)}">${escape(k.name)}</a></th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>${DISCLAIMER}</div>`,
      ),
    );
  });

  app.get('/:id', async (c) => {
    const scope = c.get('tenant');
    const k = (await candidates(scope, { candidateId: c.req.param('id'), limit: 1 })).items[0];
    if (!k) return c.notFound();
    const base = investmentBase(scope);
    const self = `${base}/prilezitosti/${encodeURIComponent(k.id)}`;
    const isOwner = scope.membership.role === 'owner';
    const currency = k.quotes.at(-1)?.currency;
    const points = k.quotes
      .filter((q) => q.currency === currency)
      .map((q) => ({ date: q.date, value: multiplyMinor('1', q.price, q.currency) }));
    const chart =
      points.length > 1
        ? timeChart({
            id: 'iv-candidate',
            title: `Cena za kus v ${currency}`,
            desc: `Zapsané ceny titulu ${k.name} od ${formatDate(points[0]!.date)} do ${formatDate(points.at(-1)!.date)}.`,
            currency: currency!,
            series: [{ name: 'Cena', cls: 'iv-value', points }],
            includeZero: false,
          })
        : '';
    const quotes = k.quotes.length
      ? `${chart}<details class="iv-data"><summary>Zapsané ceny (${k.quotes.length})</summary><div class="table-wrap"><table><thead><tr><th scope="col">Datum</th><th scope="col">Cena</th><th scope="col">Zdroj</th>${isOwner ? '<th scope="col">Oprava</th>' : ''}</tr></thead><tbody>${[
          ...k.quotes,
        ]
          .reverse()
          .map(
            (q) =>
              `<tr><td>${escape(formatDate(q.date))}</td><td>${num(q.price)} ${escape(q.currency)}</td><td>${escape(q.source)}</td>${isOwner ? `<td>${confirmAction({ action: `${self}/cena/smazat`, text: 'Odebrat', question: 'Navrhnout odebrání této ceny?', confirm: 'Navrhnout odebrání', hidden: { cena: q.id }, trigger: 'reject' })}</td>` : ''}</tr>`,
          )
          .join('')}</tbody></table></div></details>`
      : '<p class="muted">Zatím není zapsaná žádná cena.</p>';
    const owner = isOwner
      ? `<details class="card"><summary>Zapsat cenu</summary><form method="post" action="${escape(`${self}/cena`)}" class="stack"><div class="row"><label>K datu <input type="date" name="datum" required max="${pragueDate()}" value="${pragueDate()}"></label><label>Cena za kus <input name="cena" required inputmode="decimal" maxlength="60"></label><label>Měna <input name="mena" required maxlength="3" value="${escape(k.currency)}"></label></div><label>Zdroj <input name="zdroj" required maxlength="500"></label><label class="check"><input type="checkbox" name="oprava" value="1"> Oprava už zapsané ceny k tomuto dni</label><div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></details><details class="card"><summary>Upravit údaje</summary>${candidateForm(k, self)}</details>`
      : '';
    return c.html(
      await tenantPage(
        c,
        k.name,
        `<div class="investment-dashboard">${pageHeader(escape(k.name), `${escape(STATUS_LABELS[k.status] ?? k.status)}${k.heldIn.length ? ` · ${held(k, base)}` : ''}`, linkButton('Zpět na příležitosti', `${base}/prilezitosti`, { variant: 'secondary' }))}${sectionCard('iv-k-udaje', 'Údaje', `<dl class="iv-facts">${FACTS.map(([label, cell]) => `<dt>${escape(label)}</dt><dd>${cell(k)}</dd>`).join('')}${k.note ? `<dt>Poznámka</dt><dd>${escape(k.note)}</dd>` : ''}</dl>`)}${sectionCard('iv-k-cena', 'Vývoj ceny', quotes)}${DISCLAIMER}${owner}</div>`,
      ),
    );
  });
  app.post('/:id', async (c) => {
    const id = c.req.param('id');
    const form = (await c.req.parseBody()) as Form;
    const back = `${investmentBase(c.get('tenant'))}/prilezitosti/${encodeURIComponent(id)}`;
    if (!(await candidates(c.get('tenant'), { candidateId: id, limit: 1 })).items.length)
      return c.notFound();
    return proposeForm(
      c,
      () => {
        const op = candidateOp(form, id);
        return { reason: `Úprava sledovaného titulu ${op.name}`, operations: [op] };
      },
      back,
    );
  });
  app.post('/:id/cena', async (c) => {
    const id = c.req.param('id');
    const form = (await c.req.parseBody()) as Form;
    return proposeForm(
      c,
      () => {
        const price = decimalField(form.cena, 'Cena za kus');
        const currency = currencyField(form.mena, 'Měna');
        if (!price || !currency) throw new FormError('Vyplňte cenu i měnu.');
        if (!str(form.zdroj)) throw new FormError('Zdroj: uveďte, odkud cena je.');
        return {
          reason: 'Cena sledovaného titulu',
          operations: [
            {
              kind: 'record_candidate_quote',
              candidateId: id,
              asOf: dateField(form.datum, 'K datu'),
              price,
              currency,
              sourceRef: str(form.zdroj),
              correction: str(form.oprava) === '1',
            },
          ],
        };
      },
      `${investmentBase(c.get('tenant'))}/prilezitosti/${encodeURIComponent(id)}`,
    );
  });
  app.post('/:id/cena/smazat', async (c) => {
    const id = c.req.param('id');
    const form = (await c.req.parseBody()) as Form;
    requireFormOwner(c.get('tenant'));
    if (!confirmed(form)) return c.text('Odebrání ceny je potřeba potvrdit.', 400);
    return proposeForm(
      c,
      () => ({
        reason: 'Odebrání ceny sledovaného titulu',
        operations: [{ kind: 'remove_candidate_quote', quoteId: str(form.cena) }],
      }),
      `${investmentBase(c.get('tenant'))}/prilezitosti/${encodeURIComponent(id)}`,
    );
  });
  return app;
}
