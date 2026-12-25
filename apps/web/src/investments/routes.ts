import { filterSubmit } from '../filter-panel';
import { pragueMonth } from '../reports';
import { infoTip, linkButton } from '../ui';
import { period } from '../mcp/read-common';
import { Hono } from 'hono';
import { ToolError } from '../mcp/tools';
import type { AppEnv } from '../types';
import { escape, formatDate, tenantPage } from '../layout';
import { investmentMoney as formatMinorAmount } from './money';
import { products, snapshots, flows, plans, planComparisons } from './read';
import { productPerformance } from './bulk';
import { productCosts } from './costs';
import { investmentReturns, type TwrResult, type XirrResult } from './returns';
export const STATES: Record<string, string> = {
  valid: 'Platná hodnota',
  missing: 'Hodnota chybí',
  invalid: 'Poškozený údaj',
  closed: 'Snímek uzavření',
  verified: 'Ověřeno',
  unverified: 'Neověřeno',
  disputed: 'Sporné',
  fund: 'Fond',
  stock: 'Akcie',
  bond: 'Dluhopis',
  metal: 'Kov',
  savings: 'Spoření',
  insurance: 'Pojištění',
  receivable: 'Pohledávka',
  other: 'Jiné',
  principal_deposit: 'Vklad vlastní jistiny',
  principal_withdrawal: 'Výběr jistiny',
  dividend: 'Vyplacená dividenda',
  interest: 'Vyplacený úrok',
  coupon: 'Vyplacený kupón',
  reinvestment: 'Reinvestice',
  third_party: 'Příspěvek třetí strany',
  fee: 'Poplatek',
  tax: 'Daň',
  insurance_risk: 'Riziková složka pojistného',
  internal_transfer: 'Přesun mezi produkty',
  purchase_within_account: 'Nákup uvnitř účtu',
  unresolved: 'Nevyřešená částka produktu',
  one_off: 'Jednorázově',
  monthly: 'Měsíčně',
  quarterly: 'Čtvrtletně',
  yearly: 'Ročně',
  entry: 'Vstupní',
  exit: 'Výstupní',
  transaction: 'Obchodní',
  management: 'Správní / úschova',
  ongoing: 'Průběžné náklady fondu (TER/OCF)',
  performance: 'Výkonnostní',
  total: 'Celkem bez daní',
  statement: 'Výpis',
  contract: 'Smlouva',
  kid: 'KID',
  price_list: 'Sazebník',
  deducted_in_portfolio: 'Strženo v portfoliu',
  paid_outside: 'Placeno mimo produkt',
  included_in_price: 'Zahrnuto v ceně (NAV)',
};
const RATE_FREQUENCY: Record<string, string> = {
  one_off: 'jednorázově',
  per_transaction: 'za každý obchod',
  monthly: 'měsíčně',
  quarterly: 'čtvrtletně',
  yearly: 'ročně',
  continuous: 'průběžně',
};
const RATE_BASE: Record<string, string> = {
  invested_amount: 'z investované částky',
  transaction_amount: 'z objemu obchodu',
  redemption_amount: 'z odkupované částky',
  average_assets: 'z průměrného majetku',
  nav: 'z hodnoty (NAV)',
  outperformance: 'z nadvýnosu',
  per_item: 'za položku',
  other: 'jiný základ',
};
const rateTerms = (frequency: unknown, base: unknown) =>
  `<br>${escape(frequency ? (RATE_FREQUENCY[String(frequency)] ?? String(frequency)) : 'frekvence neuvedena')}, ${escape(base ? (RATE_BASE[String(base)] ?? String(base)) : 'základ neuveden')}`;
export const COVERAGE: Record<string, string> = {
  none: 'Žádný doložený skutečný náklad',
  partial: 'Skutečné náklady pokrývají období jen zčásti',
  full: 'Skutečné náklady pokrývají celé období',
  conflict: 'Rozpor zdrojů – vyžaduje kontrolu',
};
export const RETURN_REASONS: Record<string, string> = {
  missing_start_valuation: 'chybí počáteční ocenění',
  missing_end_valuation: 'chybí koncové ocenění',
  zero_length_period: 'nulová délka období',
  snapshot_conflict: 'rozpor zdrojů ocenění na hranici období',
  unverified_or_incomplete_flows: 'neověřené nebo neúplné toky v období',
  unresolved_allocation: 'nevyřešená částka toku',
  flow_currency_mismatch: 'tok v jiné měně než produkt',
  cost_currency_mismatch: 'náklad mimo portfolio v jiné měně',
  cost_possibly_double_counted:
    'poplatek v toku není navázaný na nákladový záznam (hrozí dvojí započtení)',
  product_incomplete: 'některý produkt nemá úplná data',
  missing_fx_rate: 'chybí kurz ČNB',
  percent_only_cost: 'náklad jen v procentech',
  linked_cost_charge_method_conflict:
    'náklady navázané na poplatek v toku uvádějí různý způsob úhrady',
  linked_cost_contradicts_bank: 'způsob úhrady navázaného nákladu odporuje bankovnímu pohybu',
  cost_outside_amount_unknown: 'náklad placený mimo portfolio nemá známou částku',
  cost_outside_not_countable:
    'náklad placený mimo portfolio je v rozporu, ke kontrole nebo jen zčásti v období',
  cost_charge_method_unknown: 'neuvedený způsob úhrady nákladu',
  cost_conflict: 'rozpor nákladových záznamů',
  cost_needs_review: 'nákladové záznamy ke kontrole',
  cost_coverage_incomplete: 'skutečné náklady nepokrývají celé období',
  internal_costs_not_documented: 'vnitřní náklady fondu podle sazby nejsou doložené',
};
const reasonText = (reasons: string[]) =>
  reasons.map((r) => escape(RETURN_REASONS[r] ?? r)).join('; ');
const percentFormat = new Intl.NumberFormat('cs-CZ', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
export const pct = (rate: number) => `${percentFormat.format(rate * 100)} %`;
export const XIRR_STATES: Record<string, string> = {
  insufficient_data: 'nedostatek dat',
  zero_length: 'nulová délka období',
  undefined: 'nedefinováno (toky jen jednoho znaménka)',
  no_convergence: 'výpočet nekonvergoval',
  ambiguous: 'nejednoznačné (více řešení)',
  uniqueness_unproven: 'jednoznačnost řešení nelze prokázat',
  incomplete_data: 'neúplná data',
};
const xirrText = (x: XirrResult) =>
  x.status === 'ok'
    ? `${pct(x.annualRate)} p.a.`
    : `Nedostupné – ${escape(XIRR_STATES[x.status] ?? x.status)}`;
export const TWR_STATES: Record<string, string> = {
  missing_valuations: 'chybí ocenění ke dni toků (nepravidelné snímky)',
  zero_base_value: 'nulová výchozí hodnota',
  negative_value: 'záporná hodnota',
  zero_length: 'nulová délka období',
  incomplete_data: 'neúplná data',
  valuations_not_simultaneous: 'ocenění produktů nejsou ze stejných dnů',
};
const twrText = (t: TwrResult) =>
  t.status === 'ok'
    ? `${pct(t.cumulative)} za období${t.annualized !== null ? `<br>${pct(t.annualized)} p.a.` : ''}`
    : `Nedostupné – ${escape(TWR_STATES[t.reason] ?? t.reason)}`;
const DECIMAL_INPUT = /^\d{1,3}([.,]\d{1,6})?$/;
const state = (value: unknown) => escape(STATES[String(value)] ?? String(value));
export function investmentRoutes() {
  const app = new Hono<AppEnv>();
  app.onError((e, c) => {
    if (e instanceof ToolError) return c.text(e.message, 400);
    throw e;
  });
  for (const [path, view] of [
    ['/', 'produkty'],
    ['/toky', 'toky'],
  ] as const)
    app.get(path, async (c) => {
      const tenant = c.get('tenant');
      tenant.require('investments', 'read');
      const isOwner = tenant.membership.role === 'owner';
      const isFlows = view === 'toky';
      const query = {
        productId: c.req.query('produkt'),
        limit: 25,
        offset: Number(c.req.query('offset') ?? 0),
      };
      const year = pragueMonth().slice(0, 4);
      const from = c.req.query('od') ?? `${year}-01-01`,
        to = c.req.query('do') ?? `${year}-12-31`;
      try {
        period(from, to);
      } catch {
        return c.text('Neplatné období plánu.', 400);
      }
      const [p, v, f, pl, perf] = await Promise.all([
        products(tenant, query),
        snapshots(tenant, query),
        flows(tenant, query),
        plans(tenant, query),
        // Souhrn přírůstku nad limitem čtení nesmí znepřístupnit zbytek evidence.
        (isFlows ? Promise.resolve(null) : productPerformance(tenant)).catch((error: unknown) => {
          if (error instanceof ToolError) return null;
          throw error;
        }),
      ]);
      const table = (headers: string[], rows: string[]) =>
        rows.length
          ? `<p class="muted investment-scroll-hint">Na úzké obrazovce posuňte tabulku vodorovně; oblast lze zaměřit klávesnicí.</p><div class="table-wrap" tabindex="0" role="region" aria-label="${escape(headers[0] ?? 'Investiční evidence')} – vodorovně posuvná tabulka"><table><thead><tr>${headers.map((h) => `<th>${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => row.replaceAll('<td>', '<td><div class="investment-cell">').replaceAll('</td>', '</div></td>')).join('')}</tbody></table></div>`
          : '<p class="muted">Zatím není dostupná evidence pro tento výběr.</p>';
      const planResults = await planComparisons(tenant, pl.items, from, to);
      const rawRent = c.req.query('renta')?.trim(),
        rawWithholding = c.req.query('srazka')?.trim();
      const rent = rawRent && DECIMAL_INPUT.test(rawRent) ? rawRent.replace(',', '.') : undefined;
      const withholding =
        rent && rawWithholding && DECIMAL_INPUT.test(rawWithholding)
          ? rawWithholding.replace(',', '.')
          : undefined;
      const returns = isFlows
        ? null
        : await investmentReturns(tenant, {
            productIds: query.productId ? [query.productId] : undefined,
            from,
            to,
            annuityPercent: rent,
            annuityWithholdingPercent: withholding,
          }).catch((error: unknown) => {
            if (error instanceof ToolError) return null;
            throw error;
          });
      const costs =
        query.productId && !isFlows
          ? await productCosts(tenant, { productId: query.productId, from, to }).catch(
              (error: unknown) => {
                if (error instanceof ToolError) return null;
                throw error;
              },
            )
          : null;
      const costTotals = (rows: NonNullable<typeof costs>['actual'], empty: string) =>
        rows.length
          ? `<ul>${rows.map((t) => `<li>${escape(formatMinorAmount(t.totalExTaxMinor, t.currency))} bez daní${t.taxMinor ? `, daně ${escape(formatMinorAmount(t.taxMinor, t.currency))}` : ''}; už v hodnotě ${escape(formatMinorAmount(t.alreadyInValueMinor, t.currency))}, placeno mimo produkt ${escape(formatMinorAmount(t.paidOutsideMinor, t.currency))}${t.chargeMethodUnknownMinor ? `, způsob úhrady neuveden ${escape(formatMinorAmount(t.chargeMethodUnknownMinor, t.currency))}` : ''}${t.amountsComplete ? '' : ' (součet neúplný)'}</li>`).join('')}</ul>`
          : `<p class="muted">${empty}</p>`;
      const fixedRate = (
        amount: number,
        effective: number | null,
        discount: string | null,
        currency: string,
      ) =>
        discount === null
          ? escape(formatMinorAmount(amount, currency))
          : effective === null
            ? `Nelze přesně vyčíslit: sleva ${escape(discount)} % z ${escape(formatMinorAmount(amount, currency))} nevychází na celé haléře`
            : `${escape(formatMinorAmount(effective, currency))}<br>po slevě ${escape(discount)} % z ${escape(formatMinorAmount(amount, currency))}`;
      const costSection = costs
        ? `<h2>Náklady produktu ${escape(costs.productName)} ${infoTip('investice-naklady', 'Souhrn za období je rozhodující, položky uvnitř jsou jen jeho rozpis a nepřičítají se. Odhad nahradí doložený skutečný náklad. Neznámý náklad není nula. Náklady stržené v portfoliu nebo zahrnuté v ceně fondu už jsou v hodnotě.', 'Jak se náklady počítají')}</h2><p>Období ${escape(formatDate(from))} až ${escape(formatDate(to))}. ${escape(COVERAGE[costs.coverage.state] ?? costs.coverage.state)}${costs.coverage.hasUnknown ? '; některé náklady jsou neznámé' : ''}${costs.coverage.needsReview ? '; některé záznamy čekají na kontrolu' : ''}.</p><h3>Skutečné náklady</h3>${costTotals(costs.actual, 'Bez doložených skutečných nákladů.')}<h3>Odhady</h3>${costTotals(costs.estimates, 'Bez platných odhadů.')}${table(
            ['Druh nákladu', 'Období', 'Sazba', 'Zdroj / platnost'],
            costs.rates.flatMap((r) =>
              r.segments.map(
                (seg) =>
                  `<tr><td>${state(r.feeType)}</td><td>${escape(formatDate(seg.from))} – ${escape(formatDate(seg.to))}</td><td>${seg.state === 'known' ? (seg.effectivePercent !== null && seg.effectivePercent !== undefined ? `${escape(seg.effectivePercent)} %${seg.discountPercent ? `<br>po slevě ${escape(seg.discountPercent)} % z ${escape(String(seg.percent))} %` : ''}` : seg.amountMinor !== null && seg.amountMinor !== undefined ? fixedRate(seg.amountMinor, seg.effectiveAmountMinor ?? null, seg.discountPercent ?? null, String(seg.currency)) : '') : seg.state === 'unknown' ? 'Neznámá (není nula)' : seg.state === 'conflict' ? 'Rozpor zdrojů' : 'Nedoloženo'}${seg.state === 'known' ? rateTerms(seg.frequency, seg.calculationBase) : ''}${seg.chargeMethod ? `<br>${state(seg.chargeMethod)}` : ''}</td><td>${seg.sourceKind ? state(seg.sourceKind) : ''}${seg.validFrom ? `<br>od ${escape(formatDate(String(seg.validFrom)))}` : ''}</td></tr>`,
              ),
            ),
          )}`
        : '';
      const returnsSection = `<h2>Výnos za období ${infoTip('investice-vynos', 'Přírůstek = koncová hodnota − počáteční hodnota − vlastní vklady − příspěvky třetích stran + výběry + výplaty − náklady placené mimo portfolio. XIRR je roční vnitřní výnos (ACT/365). TWR se počítá jen tam, kde je ocenění ke dni každého vkladu či výběru. Před poplatky se přičítají jen doložené skutečné poplatky; odhady se nepřimíchávají. Chybějící ocenění nebo neověřený tok znamená neúplná data, nikoli nulový výnos.', 'Jak se výnos počítá')}</h2><form class="filter-bar" data-autosubmit method="get">${query.productId ? `<input type="hidden" name="produkt" value="${escape(query.productId)}">` : ''}<label>Od <input type="date" name="od" value="${escape(from)}"></label><label>Do <input type="date" name="do" value="${escape(to)}"></label><label>Renta % ročně <input type="text" inputmode="decimal" name="renta" size="6" value="${escape(rawRent ?? '')}"></label><label>Srážka % <input type="text" inputmode="decimal" name="srazka" size="6" value="${escape(rawWithholding ?? '')}"></label>${filterSubmit('Spočítat výnos')}</form>${
        !returns
          ? '<p class="muted">Výnos teď nelze spočítat – výběr nebo období přesahuje limit. Vyberte produkt nebo zkraťte období.</p>'
          : `<p>Požadované období ${escape(formatDate(from))} až ${escape(formatDate(to))}${query.productId ? ', vybraný produkt' : ', všechny produkty neuzavřené před začátkem období'}. Skutečná data ocenění jsou u každého produktu; úplnost historie plateb není ověřena.</p>${table(
              [
                'Produkt',
                'Ocenění (skutečná data)',
                'Toky v období',
                'Po poplatcích',
                'Před poplatky',
              ],
              returns.products.map(
                (r) =>
                  `<tr><td>${escape(r.name)}<br>${escape(r.currency)}</td><td>${r.values.startMinor !== null ? `${escape(formatMinorAmount(r.values.startMinor, r.currency))} k ${escape(formatDate(String(r.period.valuationFrom)))}` : 'Počátek neznámý'}<br>${r.values.endMinor !== null ? `${escape(formatMinorAmount(r.values.endMinor, r.currency))} k ${escape(formatDate(String(r.period.valuationTo)))}` : 'Konec neznámý'}${r.values.valueChangeMinor !== null ? `<br>Změna hodnoty ${escape(formatMinorAmount(r.values.valueChangeMinor, r.currency))} (není výnos)` : ''}</td><td>Vklady ${escape(formatMinorAmount(r.flows.ownContributionsMinor, r.currency))}${r.flows.thirdPartyContributionsMinor ? `<br>Třetí strany ${escape(formatMinorAmount(r.flows.thirdPartyContributionsMinor, r.currency))}` : ''}<br>Výběry ${escape(formatMinorAmount(r.flows.withdrawalsMinor, r.currency))}${r.flows.internalInMinor || r.flows.internalOutMinor ? `<br>Přesuny dovnitř / ven ${escape(formatMinorAmount(r.flows.internalInMinor, r.currency))} / ${escape(formatMinorAmount(r.flows.internalOutMinor, r.currency))}` : ''}${r.flows.payoutsMinor ? `<br>Výplaty ${escape(formatMinorAmount(r.flows.payoutsMinor, r.currency))}` : ''}${r.flows.costsOutsideMinor ? `<br>Náklady mimo ${escape(formatMinorAmount(r.flows.costsOutsideMinor, r.currency))}` : ''}<br>${r.sources.recordedFlowCount} toků</td><td>${r.status === 'known' ? `<strong>${escape(formatMinorAmount(r.afterFees.gainMinor!, r.currency))}</strong><br>XIRR ${xirrText(r.afterFees.xirr)}<br>TWR ${twrText(r.afterFees.twr)}` : `Neúplná data – ${reasonText(r.reasons)}`}</td><td>${r.beforeFees.reconstruction === 'unavailable' ? 'Nedostupné' : `${escape(formatMinorAmount(r.beforeFees.gainMinor!, r.currency))}<br>XIRR ${xirrText(r.beforeFees.xirr)}${r.beforeFees.reconstruction === 'partial' ? `<br>Částečná rekonstrukce – ${reasonText(r.beforeFees.reasons)}` : ''}`}</td></tr>`,
              ),
            )}${[
              ...returns.portfolio.byCurrency,
              ...(returns.portfolio.combinedPrimary
                ? [{ ...returns.portfolio.combinedPrimary, combined: true }]
                : []),
            ]
              .map(
                (g) =>
                  `<p><strong>Portfolio ${'combined' in g ? `přepočtené na ${g.currency === 'CZK' ? 'Kč' : escape(g.currency)} kurzem ČNB` : escape(g.currency)}</strong> (${g.productIds.length} produktů): ${
                    g.status === 'known'
                      ? `přírůstek po poplatcích ${escape(formatMinorAmount(g.afterFees.gainMinor!, g.currency))}, XIRR ${xirrText(g.afterFees.xirr)}, TWR ${twrText(g.afterFees.twr)}${g.beforeFees.gainMinor !== null ? `; před poplatky ${escape(formatMinorAmount(g.beforeFees.gainMinor, g.currency))}${g.beforeFees.reconstruction === 'partial' ? ' (částečná rekonstrukce)' : ''}` : ''}${g.valuationsSimultaneous ? '' : '. Ocenění produktů nejsou ze stejných dnů.'}`
                      : `neúplná data – ${reasonText(g.reasons)}`
                  }</p>`,
              )
              .join('')}${(returns.annuityScenario ?? [])
              .map(
                (a) =>
                  `<p><strong>Scénář renty (není výnos ani předpověď)</strong>: z hodnoty ${escape(formatMinorAmount(a.valueMinor, a.currency))} při ${escape(a.annualPercent)} % ročně a srážce ${escape(a.withholdingPercent)} % ${a.yearlyMinor === null ? 'nelze spočítat' : `ročně ${escape(formatMinorAmount(a.yearlyMinor, a.currency))}, měsíčně ${escape(formatMinorAmount(a.monthlyMinor!, a.currency))}`}.</p>`,
              )
              .join('')}`
      }`;
      const named = new Map(p.items.map((row) => [row.id, row.name]));
      const wanted = new Set<string>();
      for (const flow of f.items)
        for (const a of flow.allocations) {
          wanted.add(a.productId);
          if (a.counterProductId) wanted.add(a.counterProductId);
        }
      for (const plan of pl.items) wanted.add(String(plan.product_id));
      const names = wanted.size
        ? await tenant.batch(
            [...wanted].map((id) =>
              tenant.prepare(
                'SELECT name FROM investment_products WHERE tenant_id=?1 AND id=?2',
                id,
              ),
            ),
          )
        : [];
      [...wanted].forEach((id, i) => {
        const row = names[i]?.results[0] as { name: string } | undefined;
        if (row) named.set(id, row.name);
      });
      const base = `/t/${encodeURIComponent(tenant.tenantId)}/investice`;
      const next = [p.nextOffset, v.nextOffset, f.nextOffset, pl.nextOffset].find(
        (n) => n !== null,
      );
      const offsetReached = [p, v, f, pl].some((page) => page.offsetLimitReached);
      return c.html(
        await tenantPage(
          c,
          'Investice',
          `<div class="investment-evidence"><h1>${isFlows ? 'Investice – toky a plány' : 'Investice – produkty a snímky'} ${infoTip('investice', 'Produkty, doložené toky a přesné snímky. Hodnota účtu a jeho pozice se nesčítají. Různé měny ani nesoučasná ocenění netvoří jednu aktuální hodnotu portfolia.', 'Co evidence obsahuje')}</h1><p>Změna hodnoty není výnos. Úplnost historie není potvrzena; neověřené a neúplné záznamy jsou oddělené od doložených částek. Zápisy se navrhují přes MCP, snímky a kusy i tady ve formuláři, ${tenant.membership.role === 'owner' ? `a potvrzují na stránce <a href="/t/${encodeURIComponent(tenant.tenantId)}/ke-schvaleni">Ke schválení</a>` : 'a potvrzuje je pouze vlastník'}.</p>
  ${
    isFlows
      ? ''
      : `<h2>Čistý přírůstek podle zaznamenaných plateb ${infoTip('investice-prirustek', 'Poslední vybraný snímek hodnoty plus výběry jistiny a výplaty, minus vlastní vklady, příspěvky třetích stran a náklady placené mimo produkt. Počítá jen ověřené úplné platby do data snímku. Chybějící starší vklady přírůstek nadhodnotí. Nejde o XIRR ani TWR.', 'Jak se přírůstek počítá')}</h2>${!perf ? '<p class="muted">Souhrn přírůstku teď není k dispozici, evidence má víc záznamů, než souhrn zpracuje.</p>' : ''}${perf?.byCurrency.length ? `<p>${perf.byCurrency.map((t) => `Produkty se známým přírůstkem (${t.productsWithKnownGain}): hodnota ${escape(formatMinorAmount(t.valueMinor, t.currency))}, čistě vloženo ${escape(formatMinorAmount(t.netContributedMinor, t.currency))}, čistý přírůstek <strong>${escape(formatMinorAmount(t.netGainMinor, t.currency))}</strong>`).join('<br>')}. Snímky produktů nejsou ze stejného dne.</p>` : perf ? '<p class="muted">Zatím žádný produkt nemá zaznamenané ověřené platby, přírůstek je neznámý.</p>' : ''}${table(
          [
            'Produkt / osoba',
            'Poslední hodnota',
            'Vloženo / vybráno',
            'Čistý přírůstek',
            'Podklady',
          ],
          (perf?.items ?? []).map(
            (r) =>
              `<tr><td><a href="${base}?produkt=${encodeURIComponent(r.productId)}">${escape(r.name)}</a><br>${escape(r.personName)}</td><td>${r.valueMinor === null ? 'Bez platného snímku' : `${escape(formatMinorAmount(r.valueMinor, r.currency))}<br>k ${escape(formatDate(String(r.valueAsOf)))}`}</td><td>${escape(formatMinorAmount(r.contributionsMinor, r.currency))}<br>${escape(formatMinorAmount(r.withdrawalsMinor, r.currency))}${r.payoutsMinor ? `<br>Výplaty ${escape(formatMinorAmount(r.payoutsMinor, r.currency))}` : ''}</td><td>${r.netGainMinor === null ? (r.netGainState === 'no_valuation' ? 'Neznámý – chybí snímek' : r.netGainState === 'snapshot_conflict' ? 'Neznámý – rozpor zdrojů posledního snímku' : 'Neznámý – chybí zaznamenané platby') : `<strong>${escape(formatMinorAmount(r.netGainMinor, r.currency))}</strong>`}</td><td>${r.recordedFlowCount} plateb${r.firstRecordedFlowAt ? ` od ${escape(formatDate(r.firstRecordedFlowAt))}` : ''}${r.unverifiedOrIncompleteFlows ? `<br>${r.unverifiedOrIncompleteFlows} neověřených / neúplných` : ''}${r.flowsAfterValuation ? `<br>${r.flowsAfterValuation} po datu snímku` : ''}</td></tr>`,
          ),
        )}
  ${returnsSection}<h2>Produkty</h2>${table(
    ['Produkt / platforma', 'Osoba / typ', 'Měna / účet', 'Stav'],
    p.items.map(
      (r) =>
        `<tr><td><a href="${base}?produkt=${encodeURIComponent(String(r.id))}">${escape(String(r.name))}</a><br>${escape([r.platform, r.ticker, r.isin].filter((x) => x).join(' · '))}</td><td>${escape(String(r.person_name))}<br>${state(r.asset_type)}</td><td>${escape(String(r.currency))}<br>${escape(String(r.account_name ?? (r.accountLinked ? 'Přiřazený účet – bankovní detail není přístupný' : 'Bez vazby na účet')))}</td><td>${r.closed_at ? `Uzavřeno ${escape(formatDate(String(r.closed_at)))}` : 'Aktivní'}</td></tr>`,
    ),
  )}
  <h2>Produktové snímky</h2>${isOwner && query.productId ? `<p>${linkButton('Nový snímek', `${base}/snimek/novy/${encodeURIComponent(query.productId)}`, { icon: 'plus', variant: 'secondary' })}</p>` : ''}${table(
    [
      'Produkt / přesné datum',
      'Hodnota / měna',
      'Volba a kvalita',
      'Množství / cena / jednotka',
      'Zdroj / datum',
    ],
    v.items.map(
      (r) =>
        `<tr><td>${escape(String(r.product_name))}<br>${escape(formatDate(String(r.as_of)))}</td><td>${r.valueMinor === null ? state(r.state) : escape(formatMinorAmount(r.valueMinor, String(r.currency)))}${r.valueChangeMinor !== null ? `<br>Změna hodnoty: ${escape(formatMinorAmount(r.valueChangeMinor, String(r.currency)))} (není výnos)` : ''}</td><td>${r.chosen ? 'Vybraný snímek' : 'Nevybraný zdroj'}${r.openConflict ? '<br>Rozpor zdrojů – vyžaduje kontrolu' : r.sourcesDisagree ? '<br>Rozdílné zdroje, volba výslovně schválena' : ''}<br>${state(r.verification)}${r.verified_on ? ` (${escape(formatDate(r.verified_on))})` : ''} / ${state(r.state)}</td><td>${escape(String(r.quantityText ?? 'Množství nezjištěno'))}<br>${escape(String(r.priceText ?? 'Cena nezjištěna'))} ${escape(String(r.price_currency ?? ''))}<br>${escape(String(r.unit ?? ''))}${r.positions ? `<br>Rozpis: ${r.positions.length} titulů` : ''}${isOwner ? `<br><a href="${base}/snimek/${encodeURIComponent(r.id)}">${r.positions || r.quantityText ? 'Upravit kusy a ceny' : 'Doplnit kusy a ceny'}</a>` : ''}</td><td>${escape(String(r.source_ref))}<br>Datum zdroje ${escape(formatDate(String(r.source_date)))}</td></tr>`,
    ),
  )}`
  }${
    isFlows
      ? `<h2>Skutečné toky a rozpisy</h2>${table(
          ['Datum / zdroj', 'Rozpočet platby', 'Ověření / bankovní vazba', 'Doložené složky'],
          f.items.map(
            (r) =>
              `<tr><td>${escape(formatDate(String(r.occurred_at)))}<br>${escape(String(r.source_ref))}</td><td>${escape(formatMinorAmount(r.amountMinor!, String(r.currency)))}</td><td>${state(r.verification)}${r.verified_on ? ` (${escape(formatDate(r.verified_on))})` : ''}<br>${r.bankEvidenceNeedsReview ? 'Nový bankovní rozpor – vyžaduje kontrolu' : r.evidence_state === 'complete' ? 'Úplný rozpis' : 'Neúplný rozpis'}<br>${r.bankLinked ? 'Spárováno s bankou' : 'Historický důkaz bez bankovní vazby'}</td><td><ul>${r.allocations.map((a: { productId: string; kind: string; amountMinor: number | null; currency?: string; bankAmountMinor?: number; counterProductId?: string; counterAmountMinor?: number; counterCurrency?: string }) => `<li>${escape(named.get(a.productId) ?? 'Produkt bez dostupného názvu')}: ${state(a.kind)} ${a.amountMinor === null ? 'Nezjištěno' : escape(formatMinorAmount(a.amountMinor, a.currency ?? String(r.currency)))}${a.counterProductId ? ` → ${escape(named.get(a.counterProductId) ?? 'Cílový produkt')}: ${(a.counterAmountMinor ?? a.amountMinor) === null ? 'Nezjištěno' : escape(formatMinorAmount((a.counterAmountMinor ?? a.amountMinor)!, a.counterCurrency ?? a.currency ?? String(r.currency)))}` : ''}${a.bankAmountMinor ? ` (bankovní rozpočet ${escape(formatMinorAmount(a.bankAmountMinor, String(r.currency)))})` : ''}</li>`).join('')}</ul></td></tr>`,
          ),
        )}`
      : costSection
  }${
    isFlows
      ? `<h2>Očekáváno versus doložené platby plánů</h2><form class="filter-bar" data-autosubmit method="get">${query.productId ? `<input type="hidden" name="produkt" value="${escape(query.productId)}">` : ''}<label>Od <input type="date" name="od" value="${escape(from)}"></label><label>Do <input type="date" name="do" value="${escape(to)}"></label>${filterSubmit('Porovnat plány')}</form><p>Období ${escape(formatDate(from))} až ${escape(formatDate(to))}. Platba se do plánu počítá pouze při výslovném přiřazení; jednorázový vklad ani třetí strana se nepřiřazuje odhadem.</p>${table(
          ['Produkt / pravidelnost', 'Očekáváno', 'Doložené platby', 'Chybí / odlišná částka'],
          planResults.map(
            (result, i) =>
              `<tr><td>${escape(named.get(String(pl.items[i]!.product_id)) ?? 'Produkt')} / ${state(pl.items[i]!.recurrence)}</td><td>${escape(formatMinorAmount(result.expectedMinor, String(result.currency)))}</td><td>${escape(formatMinorAmount(result.actualMinor, String(result.currency)))}</td><td>${escape(formatMinorAmount(result.differenceMinor, String(result.currency)))}${result.unverifiedOrIncompletePayments ? ' (další neověřené / neúplné platby)' : ''}</td></tr>`,
          ),
        )}`
      : ''
  }
  ${next !== undefined ? `<p><a href="${base}${isFlows ? '/toky' : ''}?${new URLSearchParams({ ...(query.productId ? { produkt: query.productId } : {}), offset: String(next), od: from, do: to })}">Další záznamy</a></p>` : ''}${offsetReached ? '<p>Limit výpisu dosažen. Zužte produkt nebo období.</p>' : ''}<p class="muted">Živý výpis, po zápisu začněte znovu na první stránce. Původní ocenění účtů z PDF a jejich pozice zůstávají oddělené od produktových snímků. Plány určují očekávání, ne bankovní platby.</p></div>`,
        ),
      );
    });
  return app;
}
