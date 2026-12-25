import { Hono } from 'hono';
import type { AppEnv } from '../types';
import type { TenantScope } from '../tenancy';
import { escape, formatDate, tenantPage } from '../layout';
import { button, callout, infoTip, linkButton } from '../ui';
import { checkField, filterBar, inlineField } from '../filter-panel';
import { period } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { pragueDate } from '../recurrence/run';
import { products, flows, plans, planComparisons } from './read';
import { productCosts } from './costs';
import { investmentReturns } from './returns';
import { loadFxRates } from '../currency';
import {
  investmentsTotalSection,
  savingsAccounts,
  savingsInPrimary,
  savingsSection,
} from './savings';
import {
  composition,
  costSummary,
  latestValue,
  depositBars,
  flowsState,
  primaryAggregate,
  monthGrid,
  portfolioBoundary,
  portfolioTimeline,
  primaryTimeline,
  primaryValued,
  newestPointDate,
  productTimeline,
  toPrimary,
  valueSummary,
  type DashboardFilters,
  type ProductMeta,
} from './dashboard';
import {
  annuitySection,
  cardsSection,
  comparisonTable,
  compositionSection,
  flowsUnknownText,
  money,
  productCount,
  timelineSection,
  unit,
} from './dashboard-view';
import { COVERAGE, STATES } from './routes';
import { holdingsOverview, latestDetails, productDetails } from './positions';
import { holdingsSection, productPositions } from './positions-view';

const DECIMAL_INPUT = /^\d{1,3}([.,]\d{1,6})?$/;
const MAX_META_PAGES = 10;
const SAVINGS_ASSET = 'savings';

async function productMeta(tenant: TenantScope): Promise<ProductMeta[]> {
  const out: ProductMeta[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_META_PAGES; page++) {
    const p = await products(tenant, { limit: 100, offset });
    for (const r of p.items)
      out.push({
        id: String(r.id),
        name: String(r.name),
        platform: String(r.platform),
        assetType: String(r.asset_type),
        personId: String((r as Record<string, unknown>).person_id),
        personName: String(r.person_name),
        currency: String(r.currency),
        closedAt: (r.closed_at as string | null) ?? null,
      });
    if (p.nextOffset === null) break;
    offset = p.nextOffset;
  }
  return out;
}

/** Počet zaznamenaných toků produktu (jakkoli ověřených): bez nich jsou vklady a výnos neznámé. */
async function flowCounts(tenant: TenantScope): Promise<Map<string, number>> {
  const rows = await tenant
    .prepare(
      `SELECT pid, count(DISTINCT id) AS n FROM (
         SELECT f.id, json_extract(j.value,'$.productId') AS pid FROM investment_flows f, json_each(f.allocations) j WHERE f.tenant_id=?1
         UNION ALL
         SELECT f.id, json_extract(j.value,'$.counterProductId') FROM investment_flows f, json_each(f.allocations) j WHERE f.tenant_id=?1 AND json_extract(j.value,'$.counterProductId') IS NOT NULL
       ) GROUP BY pid`,
    )
    .all<{ pid: string; n: number }>();
  return new Map(rows.results.map((r) => [r.pid, r.n]));
}

const option = (value: string, text: string, selected: string | undefined) =>
  `<option value="${escape(value)}"${selected === value ? ' selected' : ''}>${escape(text)}</option>`;
const select = (
  name: string,
  label: string,
  options: [string, string][],
  selected: string | undefined,
  all = 'vše',
) =>
  `<select name="${name}" aria-label="${escape(label)}" title="${escape(label)}">${option('', `${label}: ${all}`, selected ?? '')}${options.map(([v, t]) => option(v, t, selected)).join('')}</select>`;
const unique = (values: [string, string][]) =>
  [...new Map(values).entries()].sort((a, b) => a[1].localeCompare(b[1], 'cs'));

export function investmentDashboardRoutes() {
  const app = new Hono<AppEnv>();
  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('investments', 'read');
    const q = (name: string) => c.req.query(name)?.trim() || undefined;
    const today = pragueDate();
    const year = Number(today.slice(0, 4));
    const filters: DashboardFilters = {
      from: q('od') ?? `${year - 2}-01-01`,
      to: q('do') ?? today,
      personId: q('osoba'),
      productId: q('produkt'),
      platform: q('platforma'),
      assetType: q('typ'),
      currency: q('mena'),
      includeClosed: q('archiv') === '1',
    };
    try {
      period(filters.from, filters.to);
    } catch {
      return c.text('Neplatné období.', 400);
    }
    const rawRent = q('renta'),
      rawWithholding = q('srazka');
    const rent = rawRent && DECIMAL_INPUT.test(rawRent) ? rawRent.replace(',', '.') : undefined;
    const withholding =
      rent && rawWithholding && DECIMAL_INPUT.test(rawWithholding)
        ? rawWithholding.replace(',', '.')
        : undefined;

    const [allMeta, counts] = await Promise.all([productMeta(tenant), flowCounts(tenant)]);
    // Spoření z tabulek nahrazuje součet skutečných spořicích účtů (sekce Spořicí účty).
    const meta = allMeta.filter((m) => m.assetType !== SAVINGS_ASSET);
    const metaById = new Map(meta.map((m) => [m.id, m]));
    if (filters.productId && !metaById.has(filters.productId)) return c.notFound();
    const boundary = portfolioBoundary(meta, filters, meta.length !== allMeta.length);
    const savingsList =
      !filters.productId && tenant.can('transactions', 'read')
        ? await savingsAccounts(tenant, filters.to)
        : [];
    const savings = savingsSection(
      savingsList,
      (id) => `/t/${encodeURIComponent(tenant.tenantId)}/ucty/${encodeURIComponent(id)}`,
    );
    // Celek s úsporami jen pro celé portfolio; filtr osoby, platformy, typu či měny by účty nesedly.
    const wholeFamily =
      !filters.productId &&
      !filters.personId &&
      !filters.platform &&
      !filters.assetType &&
      !filters.currency;

    let returns: Awaited<ReturnType<typeof investmentReturns>> | null = null;
    let limitError: string | null = null;
    if (boundary.selected.length)
      returns = await investmentReturns(tenant, {
        productIds: boundary.productIds,
        from: filters.from,
        to: filters.to,
        annuityPercent: rent,
        annuityWithholdingPercent: withholding,
        includeSeries: true,
      }).catch((error: unknown) => {
        if (error instanceof ToolError) {
          limitError = error.message;
          return null;
        }
        throw error;
      });

    const base = `/t/${encodeURIComponent(tenant.tenantId)}/investice`;
    const self = `${base}/prehled`;
    const keep = (extra: Record<string, string | undefined>) => {
      const params = new URLSearchParams();
      const all = {
        od: filters.from,
        do: filters.to,
        osoba: filters.personId,
        platforma: filters.platform,
        typ: filters.assetType,
        mena: filters.currency,
        archiv: filters.includeClosed ? '1' : undefined,
        ...extra,
      };
      for (const [k, v] of Object.entries(all)) if (v) params.set(k, v);
      return `${self}?${params}`;
    };
    const productLink = (id: string) => keep({ produkt: id });
    const names = new Map(meta.map((m) => [m.id, m.name]));
    const holdsValue = new Set(meta.filter((m) => m.assetType === 'bond').map((m) => m.id));
    const selectedProduct = filters.productId ? metaById.get(filters.productId)! : null;

    const filterForm = filterBar({
      action: self,
      active: !!(
        q('od') ||
        q('do') ||
        filters.personId ||
        filters.productId ||
        filters.platform ||
        filters.assetType ||
        filters.currency ||
        filters.includeClosed
      ),
      fields: [
        inlineField('Od', `<input type="date" name="od" value="${escape(filters.from)}">`),
        inlineField('Do', `<input type="date" name="do" value="${escape(filters.to)}">`),
        select(
          'produkt',
          'Produkt',
          meta.map((m) => [m.id, `${m.name}${m.closedAt ? ' (uzavřený)' : ''}`]),
          filters.productId,
          'celé portfolio',
        ),
        select(
          'osoba',
          'Osoba',
          unique(meta.map((m) => [m.personId, m.personName])),
          filters.personId,
        ),
        select(
          'platforma',
          'Platforma',
          unique(meta.map((m) => [m.platform, m.platform])),
          filters.platform,
        ),
        select(
          'typ',
          'Typ aktiva',
          unique(meta.map((m) => [m.assetType, STATES[m.assetType] ?? m.assetType])),
          filters.assetType,
        ),
        select('mena', 'Měna', unique(meta.map((m) => [m.currency, m.currency])), filters.currency),
        checkField('archiv', 'Včetně ukončených', !!filters.includeClosed),
        rent ? `<input type="hidden" name="renta" value="${escape(rawRent!)}">` : '',
        withholding ? `<input type="hidden" name="srazka" value="${escape(rawWithholding!)}">` : '',
      ],
    });

    const productsHref = `${base}?od=${encodeURIComponent(filters.from)}&do=${encodeURIComponent(filters.to)}${filters.productId ? `&produkt=${encodeURIComponent(filters.productId)}` : ''}`;
    const header = (sub: string) =>
      `<div class="page-header"><div><h1>Investice ${infoTip('investice-prehled', 'Grafy a karty jen skládají výsledky výpočtu výnosu (RFIN-31) a nákladů (RFIN-41). Body grafu jsou skutečné snímky, čáry je jen spojují. Vklady a výnos jsou známé jen z ověřených zaznamenaných plateb; bez nich se neukazují (nejsou nula). Hodnoty v primární měně domácnosti jsou přepočtené kurzem ČNB ke dni každého snímku; bez kurzu jsou neznámé, ne nula.', 'Jak přehled číst')}</h1>${sub ? `<div class="page-sub">${sub}</div>` : ''}</div>` +
      `<div class="header-controls">${linkButton('Produkty a snímky za stejné období', productsHref, { variant: 'secondary' })}</div></div>`;
    const archiveHtml =
      selectedProduct || !boundary.archived.length
        ? ''
        : `<details class="iv-table iv-archive"><summary><h2>Archiv – ukončené investice (${boundary.archived.length})</h2></summary><p>${
            filters.includeClosed
              ? `Ukončené produkty jsou teď započtené v grafech, kartách i výnosu. <a href="${escape(keep({ archiv: undefined }))}">Skrýt je z přehledu</a>.`
              : `Produkty ukončené do konce období nejsou v grafech, kartách ani výnosu portfolia. Jejich data zůstávají v evidenci. <a href="${escape(keep({ archiv: '1' }))}">Zahrnout je do přehledu</a>.`
          }</p><div class="table-wrap" tabindex="0" role="region" aria-label="Archiv ukončených investic"><table><thead><tr><th>Produkt</th><th>Platforma / osoba</th><th>Ukončeno</th></tr></thead><tbody>${[
            ...boundary.archived,
          ]
            .sort(
              (a, b) =>
                b.closedAt!.localeCompare(a.closedAt!) || a.name.localeCompare(b.name, 'cs'),
            )
            .map(
              (m) =>
                `<tr><td><a href="${escape(productLink(m.id))}">${escape(m.name)}</a><br>${escape(m.currency)}</td><td>${escape(m.platform)}<br>${escape(m.personName)}</td><td>${escape(formatDate(m.closedAt!))}</td></tr>`,
            )
            .join('')}</tbody></table></div></details>`;
    if (!meta.length || !boundary.selected.length || !returns) {
      const message = limitError
        ? `Přehled teď nelze spočítat: ${escape(limitError)}`
        : meta.length
          ? filters.includeClosed
            ? 'Filtru neodpovídá žádný produkt neuzavřený před začátkem období.'
            : 'Filtru neodpovídá žádný aktivní produkt. Ukončené produkty jsou v archivu.'
          : 'Zatím není evidovaný žádný investiční produkt.';
      return c.html(
        await tenantPage(
          c,
          'Investice – přehled',
          `<div class="investment-dashboard">${header('')}${filterForm}${callout('info', message)}${savings}${archiveHtml}</div>`,
        ),
      );
    }

    const results = returns.products;
    const currencies = [...new Set(results.map((p) => p.currency))].sort();
    const groups = currencies.map((currency) => {
      const group = results.filter((p) => p.currency === currency);
      return {
        currency,
        group,
        aggregate: returns.portfolio.byCurrency.find((a) => a.currency === currency),
        flows: flowsState(group, counts),
      };
    });

    // Primární měna domácnosti (RFIN-71): hodnoty každého snímku kurzem ČNB k jeho dni.
    const primaryCurrency = returns.primaryCurrency;
    const fxRates =
      currencies.length > 1 || currencies[0] !== primaryCurrency
        ? await loadFxRates(
            tenant,
            [...currencies, primaryCurrency],
            results.flatMap((p) => [
              ...(p.series?.points ?? []).map((pt) => pt.date),
              ...(p.series?.flows ?? []).map((f) => f.date),
            ]),
          )
        : null;
    const primary = fxRates ? toPrimary(results, primaryCurrency, fxRates) : null;

    // Sloupce vklady + přírůstek: produkty se známými vklady (aspoň jedna platba a úplný výpočet RFIN-31)
    // se počítají samostatným výpočtem jen nad nimi, aby převody k ostatním produktům byly hraniční toky.
    const knownIds = results
      .filter((p) => counts.get(p.productId) && p.status === 'known')
      .map((p) => p.productId);
    const mixed = !selectedProduct && knownIds.length > 0 && knownIds.length < results.length;
    const knownReturns = mixed
      ? await investmentReturns(tenant, {
          productIds: knownIds,
          from: filters.from,
          to: filters.to,
          includeSeries: true,
        }).catch((error: unknown) => {
          if (error instanceof ToolError) return null;
          throw error;
        })
      : null;
    const knownSet = new Set(knownIds);
    const barsFor = (
      full: ReturnType<typeof portfolioTimeline>,
      group: typeof results,
      known: (grid: Map<string, string>) => ReturnType<typeof portfolioTimeline> | null,
      other: (
        products: typeof results,
        grid: Map<string, string>,
      ) => ReturnType<typeof portfolioTimeline>,
    ) => {
      if (full.flowsKnown) return depositBars(full, full, null);
      const grid = monthGrid(group);
      if (!mixed || !knownReturns) return depositBars(full, null, other(group, grid));
      const rest = group.filter((p) => !knownSet.has(p.productId));
      return depositBars(full, known(grid), rest.length ? other(rest, grid) : null);
    };

    // V primární měně je portfolio jeden celek: jeden graf, jedny karty, jedna tabulka.
    const primaryFlows = primary ? flowsState(results, counts) : null;

    // Plány: značky očekávaných vkladů (ne platby).
    const planRows = (
      await plans(tenant, {
        limit: 100,
        ...(filters.productId ? { productId: filters.productId } : {}),
      })
    ).items.filter((p) => results.some((r) => r.productId === p.product_id));
    const plannedFor = planRows.slice(0, 25);
    const planResults = plannedFor.length
      ? await planComparisons(tenant, plannedFor, filters.from, filters.to).catch(
          (error: unknown) => {
            if (error instanceof ToolError) return [];
            throw error;
          },
        )
      : [];
    const planMarkers = (currency: string) =>
      planResults.flatMap((r, i) =>
        r.currency !== currency
          ? []
          : r.expectedDates.map((date) => ({
              date,
              label: `plán ${names.get(String(plannedFor[i]?.product_id)) ?? ''}: ${money(Number(plannedFor[i]?.amountMinor ?? 0), r.currency as string)}`,
            })),
      );

    const charts = selectedProduct
      ? timelineSection({
          id: 'iv-p',
          timeline: productTimeline(results[0]!, !!counts.get(selectedProduct.id)),
          heading: selectedProduct.name,
          unknownFlows: flowsUnknownText(groups[0]!.flows),
          plans: planMarkers(selectedProduct.currency),
          names,
        })
      : primary
        ? (() => {
            const timeline = primaryTimeline(
              primary,
              returns.portfolio.combinedPrimary ?? undefined,
              primaryFlows!,
              holdsValue,
            );
            const noFlows = { state: 'no_flows' as const, productIds: [] as string[] };
            const view = (products: typeof results) => ({
              ...primary,
              products: primary.products.filter((p) =>
                products.some((x) => x.productId === p.productId),
              ),
            });
            const bars = barsFor(
              timeline,
              primary.products,
              (grid) => {
                const kp = toPrimary(knownReturns!.products, primaryCurrency, fxRates!);
                return primaryTimeline(
                  kp,
                  primaryAggregate(knownReturns!.portfolio, primaryCurrency),
                  flowsState(knownReturns!.products, counts),
                  holdsValue,
                  grid,
                );
              },
              (products, grid) =>
                primaryTimeline(view(products), undefined, noFlows, holdsValue, grid),
            );
            return timelineSection({
              id: 'iv-primary',
              timeline,
              heading: `Portfolio celkem v ${unit(primaryCurrency)}`,
              unknownFlows: flowsUnknownText(primaryFlows!, results.length),
              plans: currencies.flatMap(planMarkers),
              names,
              bars,
            });
          })()
        : groups
            .map((g, i) => {
              const timeline = portfolioTimeline(g.group, g.aggregate, g.flows, holdsValue);
              const noFlows = { state: 'no_flows' as const, productIds: [] as string[] };
              const bars = barsFor(
                timeline,
                g.group,
                (grid) => {
                  const kg = knownReturns!.products.filter((p) => p.currency === g.currency);
                  return kg.length
                    ? portfolioTimeline(
                        kg,
                        knownReturns!.portfolio.byCurrency.find((a) => a.currency === g.currency),
                        flowsState(kg, counts),
                        holdsValue,
                        grid,
                      )
                    : null;
                },
                (products, grid) =>
                  portfolioTimeline(products, undefined, noFlows, holdsValue, grid),
              );
              return timelineSection({
                id: `iv-c${i}`,
                timeline,
                heading: `Portfolio v ${g.currency}`,
                unknownFlows: flowsUnknownText(g.flows, g.group.length),
                plans: planMarkers(g.currency),
                names,
                bars,
              });
            })
            .join('');
    const noFlowsNotice = groups.some((g) => g.flows.state === 'no_flows')
      ? callout(
          'info',
          `<strong>Platby zatím nejsou spárované.</strong> U ${groups.reduce((n, g) => n + (g.flows.state === 'no_flows' ? g.flows.productIds.length : 0), 0)} produktů není zaznamenaná žádná platba, proto vklady, výběry, výplaty a výnos ukazujeme jako neznámé (ne nulu). Hodnota v čase je ze skutečných snímků. Platby lze navrhnout párováním přes MCP (<code>propose_investment_matches</code>) a potvrdit Ke schválení.`,
        )
      : '';

    const values = valueSummary(results, undefined, holdsValue);
    const primarySummary = primary
      ? valueSummary(primaryValued(primary), newestPointDate(primary.products), holdsValue)[0]
      : undefined;
    let total = '';
    if (wholeFamily && savingsList.length) {
      const portfolioValue = primary
        ? primarySummary
        : values.find((v) => v.currency === primaryCurrency);
      const savingsRates = await loadFxRates(
        tenant,
        [...savingsList.map((a) => a.currency), primaryCurrency],
        savingsList.flatMap((a) => (a.asOf ? [a.asOf] : [])),
      );
      total = investmentsTotalSection(
        {
          valueMinor: portfolioValue?.valuedProducts ? portfolioValue.valueMinor : null,
          incomplete: !!(primary?.missing.length || portfolioValue?.withoutValuation.length),
        },
        savingsInPrimary(savingsList, primaryCurrency, savingsRates),
      );
    }
    const cards = cardsSection({
      values: primary ? (primarySummary ? [primarySummary] : []) : values,
      groups: primary
        ? [
            {
              currency: primaryCurrency,
              aggregate: returns.portfolio.combinedPrimary ?? undefined,
              flows: primaryFlows!,
              products: results.length,
            },
          ]
        : groups.map((g) => ({
            currency: g.currency,
            aggregate: g.aggregate,
            flows: g.flows,
            products: g.group.length,
          })),
      primary: primary ? { view: primary, summary: primarySummary } : undefined,
      costs: costSummary(results),
      names,
      single: !!selectedProduct,
    });

    let detail = '';
    if (selectedProduct) {
      const [flowPage, costs, latest, history] = await Promise.all([
        flows(tenant, {
          productId: selectedProduct.id,
          from: filters.from,
          to: filters.to,
          limit: 25,
        }),
        productCosts(tenant, { productId: selectedProduct.id, from: filters.from, to: filters.to }),
        latestDetails(tenant, [selectedProduct.id], filters.to),
        productDetails(tenant, selectedProduct.id, filters.to),
      ]);
      const flowRows = flowPage.items
        .map((f) => {
          const parts = (
            f.allocations as {
              productId: string;
              counterProductId?: string;
              kind: string;
              amountMinor: number | null;
              currency?: string;
              counterAmountMinor?: number;
              counterCurrency?: string;
            }[]
          )
            .filter(
              (a) =>
                a.productId === selectedProduct.id || a.counterProductId === selectedProduct.id,
            )
            .map((a) => {
              const incoming = a.counterProductId === selectedProduct.id;
              const amount = incoming ? (a.counterAmountMinor ?? a.amountMinor) : a.amountMinor;
              const currency = incoming
                ? (a.counterCurrency ?? a.currency ?? String(f.currency))
                : (a.currency ?? String(f.currency));
              return `${escape(STATES[a.kind] ?? a.kind)}${a.kind === 'internal_transfer' ? (incoming ? ' (dovnitř)' : ' (ven)') : ''}: ${amount === null ? 'nezjištěno' : escape(money(amount, currency))}`;
            });
          return `<tr><td>${escape(formatDate(String(f.occurred_at)))}</td><td>${parts.join('<br>')}</td><td>${escape(STATES[String(f.verification)] ?? String(f.verification))}${f.eligibleForConfirmedTotals ? '' : '<br><span class="muted">nezapočteno (neověřené, neúplné nebo sporné)</span>'}</td><td>${f.bankLinked ? 'Spárováno s bankou' : 'Historický doklad bez bankovní vazby'}${tenant.can('transactions', 'read') && 'transactionId' in f && f.transactionId ? `<br><a href="/t/${encodeURIComponent(tenant.tenantId)}/pohyby?id=${encodeURIComponent(String(f.transactionId))}">Bankovní pohyb</a>` : ''}</td></tr>`;
        })
        .join('');
      const costRows = costs.records
        .map(
          (r) =>
            `<tr><td>${escape(STATES[r.feeType] ?? r.feeType)}</td><td>${escape(formatDate(r.periodFrom))} – ${escape(formatDate(r.periodTo))}</td><td>${r.amountMinor !== null ? escape(money(r.amountMinor, r.currency)) : r.percent !== null ? `${escape(r.percent)} %` : 'Neznámá (není nula)'}</td><td>${r.certainty === 'actual' ? 'Skutečný' : r.certainty === 'estimate' ? 'Odhad' : 'Neznámý'}; ${escape(COST_STATUS[r.status] ?? r.status)}</td><td>${escape(STATES[r.sourceKind] ?? r.sourceKind)}${r.origin === 'valuation' ? ' (souhrn z výpisu)' : ''}${r.chargeMethod ? `<br>${escape(STATES[r.chargeMethod] ?? r.chargeMethod)}` : '<br><span class="muted">způsob úhrady neuveden</span>'}</td></tr>`,
        )
        .join('');
      const table = (caption: string, headers: string[], body: string, empty: string) =>
        body
          ? `<details class="iv-data"><summary>Zobrazit tabulku</summary><div class="table-wrap" tabindex="0" role="region" aria-label="${escape(caption)}"><table><caption class="sr-only">${escape(caption)}</caption><thead><tr>${headers.map((h) => `<th scope="col">${escape(h)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div></details>`
          : `<p class="muted">${escape(empty)}</p>`;
      detail = `<h2>Detail produktu</h2><p>${escape(selectedProduct.platform)} · ${escape(selectedProduct.personName)} · ${escape(STATES[selectedProduct.assetType] ?? selectedProduct.assetType)} · ${escape(selectedProduct.currency)}${selectedProduct.closedAt ? ` · uzavřeno ${escape(formatDate(selectedProduct.closedAt))}` : ''}. Snímky jsou v tabulce dat grafu výše.</p>${productPositions(
        latest.get(selectedProduct.id),
        history,
        tenant.membership.role === 'owner'
          ? ` <a href="${escape(`${base}?produkt=${encodeURIComponent(selectedProduct.id)}`)}">Doplnit u snímku</a>`
          : '',
      )}<h3>Toky v období</h3>${table(
        'Toky produktu v období',
        ['Datum', 'Složky pro tento produkt', 'Ověření', 'Doklad'],
        flowRows,
        'V období není zaznamenaný žádný tok.',
      )}${flowPage.nextOffset !== null ? `<p><a href="${escape(`${base}?produkt=${encodeURIComponent(selectedProduct.id)}&od=${filters.from}&do=${filters.to}`)}">Další toky v evidenci</a></p>` : ''}<h3>Nákladové zdroje</h3><p>${escape(COVERAGE[costs.coverage.state] ?? costs.coverage.state)}${costs.coverage.hasUnknown ? '; některé náklady jsou neznámé' : ''}.</p>${table(
        'Nákladové záznamy produktu',
        ['Druh', 'Období', 'Částka / sazba', 'Jistota a stav', 'Zdroj a úhrada'],
        costRows,
        'Žádný nákladový záznam v období – náklady jsou neznámé, ne nulové.',
      )}`;
    }

    let holdings = '';
    if (!selectedProduct) {
      const details = await latestDetails(
        tenant,
        results.map((p) => p.productId),
        filters.to,
      );
      if (details.size) {
        const latestOf = results.map((p) => {
          const last = latestValue(p);
          return {
            productId: p.productId,
            name: p.name,
            currency: p.currency,
            valueMinor: last?.valueMinor ?? null,
            date: last?.date ?? null,
          };
        });
        const rates = await loadFxRates(
          tenant,
          [
            primaryCurrency,
            ...latestOf.map((p) => p.currency),
            ...[...details.values()].flatMap((d) => [
              d.currency,
              ...d.positions.flatMap((p) => [p.currency, p.priceCurrency].filter((x) => x != null)),
            ]),
          ],
          [
            ...latestOf.flatMap((p) => (p.date ? [p.date] : [])),
            ...[...details.values()].map((d) => d.asOf),
          ],
        );
        holdings = holdingsSection(
          holdingsOverview(latestOf, details, primaryCurrency, rates),
          productLink,
          names,
        );
      }
    }

    const comparison = selectedProduct
      ? ''
      : `<section class="card iv-card iv-products"><div class="card-head"><div><h2 class="card-title">Porovnání produktů</h2><div class="card-sub">hodnota z posledního snímku, vklady a výnos jen ze spárovaných ověřených plateb</div></div></div>${comparisonTable(results, counts, productLink, primary ?? undefined, primary ? { value: primarySummary, incomplete: !!(primary.missing.length || primarySummary?.withoutValuation.length) } : values.length === 1 ? { value: values[0], incomplete: !!values[0]!.withoutValuation.length } : undefined)}</section>`;
    const compositionHtml = selectedProduct
      ? ''
      : `<section class="card iv-card iv-composition"><div class="card-head"><div><h2 class="card-title">Rozložení</h2><div class="card-sub">podle typu aktiva, další pohledy níže</div></div></div>${compositionSection(
          (['assetType', 'platform', 'person', 'currency', 'product'] as const).map((d) => [
            d,
            composition(primary ? primaryValued(primary) : results, metaById, d),
          ]),
          primary ?? undefined,
          names,
        )}</section>`;
    const rentForm = `<form class="inline filters" method="get" action="${escape(self)}">${Object.entries(
      {
        od: filters.from,
        do: filters.to,
        osoba: filters.personId,
        produkt: filters.productId,
        platforma: filters.platform,
        typ: filters.assetType,
        mena: filters.currency,
        archiv: filters.includeClosed ? '1' : undefined,
      },
    )
      .filter(([, v]) => v)
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${escape(v!)}">`)
      .join(
        '',
      )}<label>Renta % ročně <input type="text" inputmode="decimal" name="renta" size="6" value="${escape(rawRent ?? '')}"></label><label>Srážka % <input type="text" inputmode="decimal" name="srazka" size="6" value="${escape(rawWithholding ?? '')}"></label>${button('Spočítat scénář', { variant: 'secondary' })}</form>`;

    const scope = selectedProduct
      ? `Produkt <strong>${escape(selectedProduct.name)}</strong> – <a href="${escape(keep({}))}">zpět na portfolio</a>`
      : `${productCount(results.length)} v hranici portfolia${boundary.productIds ? ' podle filtru (toky mezi nimi jsou interní, ostatní externí)' : ' (všechny neuzavřené před začátkem období)'}${filters.includeClosed ? ', včetně ukončených' : boundary.archived.length ? ', bez ukončených produktů z archivu' : ''}`;
    return c.html(
      await tenantPage(
        c,
        'Investice – přehled',
        `<div class="investment-dashboard">${header(`${scope}. Období ${escape(formatDate(filters.from))} – ${escape(formatDate(filters.to))}; počáteční ocenění může být až 31 dní před začátkem. Úplnost historie plateb není ověřena.`)}${filterForm}${noFlowsNotice}${total}${cards}${savings}<div class="iv-main${compositionHtml ? '' : ' iv-main-single'}"><section class="card iv-card iv-time"><div class="card-head"><div><h2 class="card-title">Vývoj v čase</h2><div class="card-sub">body jen ve dnech skutečných snímků, chybějící data jsou mezera</div></div></div>${charts}</section>${compositionHtml}</div>${holdings}${comparison}${detail}<section class="iv-annuity">${annuitySection(returns.annuityScenario, rentForm, 'investice-prehled-renta')}</section>${archiveHtml}</div>`,
      ),
    );
  });
  return app;
}

const COST_STATUS: Record<string, string> = {
  counted: 'započteno',
  within_summary: 'rozpis souhrnu (nepřičítá se)',
  conflict: 'rozpor zdrojů',
  superseded_by_actual: 'nahrazeno skutečným nákladem',
  replaced_by_record: 'nahrazeno výslovným souhrnem',
  needs_review: 'ke kontrole',
  excluded: 'nezapočteno (účet s více produkty nebo bez období)',
  unknown: 'neznámý',
  partial_period: 'jen zčásti v období (nepoměruje se)',
};
