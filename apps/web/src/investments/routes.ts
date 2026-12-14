import { pragueMonth } from '../reports';
import { button, infoTip } from '../ui';
import { period } from '../mcp/read-common';
import { Hono } from 'hono';
import { ToolError } from '../mcp/tools';
import type { AppEnv } from '../types';
import { escape, tenantPage } from '../layout';
import { investmentMoney as formatMinorAmount } from './money';
import { products, snapshots, flows, plans, planComparisons } from './read';
const STATES: Record<string, string> = {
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
};
const state = (value: unknown) => escape(STATES[String(value)] ?? String(value));
export function investmentRoutes() {
  const app = new Hono<AppEnv>();
  app.onError((e, c) => {
    if (e instanceof ToolError) return c.text(e.message, 400);
    throw e;
  });
  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('investments', 'read');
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
    const [p, v, f, pl] = await Promise.all([
      products(tenant, query),
      snapshots(tenant, query),
      flows(tenant, query),
      plans(tenant, query),
    ]);
    const table = (headers: string[], rows: string[]) =>
      rows.length
        ? `<p class="muted investment-scroll-hint">Na úzké obrazovce posuňte tabulku vodorovně; oblast lze zaměřit klávesnicí.</p><div class="table-wrap" tabindex="0" role="region" aria-label="${escape(headers[0] ?? 'Investiční evidence')} – vodorovně posuvná tabulka"><table><thead><tr>${headers.map((h) => `<th>${escape(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => row.replaceAll('<td>', '<td><div class="investment-cell">').replaceAll('</td>', '</div></td>')).join('')}</tbody></table></div>`
        : '<p class="muted">Zatím není dostupná evidence pro tento výběr.</p>';
    const planResults = await planComparisons(tenant, pl.items, from, to);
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
            tenant.prepare('SELECT name FROM investment_products WHERE tenant_id=?1 AND id=?2', id),
          ),
        )
      : [];
    [...wanted].forEach((id, i) => {
      const row = names[i]?.results[0] as { name: string } | undefined;
      if (row) named.set(id, row.name);
    });
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/investice`;
    const next = [p.nextOffset, v.nextOffset, f.nextOffset, pl.nextOffset].find((n) => n !== null);
    const offsetReached = [p, v, f, pl].some((page) => page.offsetLimitReached);
    return c.html(
      await tenantPage(
        c,
        'Investice',
        `<div class="investment-evidence"><h1>Investice – evidence ${infoTip('investice', 'Produkty, doložené toky a přesné snímky. Hodnota účtu a jeho pozice se nesčítají. Různé měny ani nesoučasná ocenění netvoří jednu aktuální hodnotu portfolia.', 'Co evidence obsahuje')}</h1><p>Změna hodnoty není výnos. Úplnost historie není potvrzena; neověřené a neúplné záznamy jsou oddělené od doložených částek. Zápisy se navrhují přes MCP ${tenant.membership.role === 'owner' ? `a potvrzují na stránce <a href="/t/${encodeURIComponent(tenant.tenantId)}/ke-schvaleni">Ke schválení</a>` : 'a potvrzuje je pouze vlastník'}.</p>
  <h2>Produkty</h2>${table(
    ['Produkt / platforma', 'Osoba / typ', 'Měna / účet', 'Stav'],
    p.items.map(
      (r) =>
        `<tr><td><a href="${base}?produkt=${encodeURIComponent(String(r.id))}">${escape(String(r.name))}</a><br>${escape(String(r.platform))}</td><td>${escape(String(r.person_name))}<br>${state(r.asset_type)}</td><td>${escape(String(r.currency))}<br>${escape(String(r.account_name ?? (r.accountLinked ? 'Přiřazený účet – bankovní detail není přístupný' : 'Bez vazby na účet')))}</td><td>${r.closed_at ? `Uzavřeno ${escape(String(r.closed_at))}` : 'Aktivní'}</td></tr>`,
    ),
  )}
  <h2>Produktové snímky</h2>${table(
    [
      'Produkt / přesné datum',
      'Hodnota / měna',
      'Volba a kvalita',
      'Množství / cena / jednotka',
      'Zdroj / datum',
    ],
    v.items.map(
      (r) =>
        `<tr><td>${escape(String(r.product_name))}<br>${escape(String(r.as_of))}</td><td>${r.valueMinor === null ? state(r.state) : escape(formatMinorAmount(r.valueMinor, String(r.currency)))}${r.valueChangeMinor !== null ? `<br>Změna hodnoty: ${escape(formatMinorAmount(r.valueChangeMinor, String(r.currency)))} (není výnos)` : ''}</td><td>${r.chosen ? 'Vybraný snímek' : 'Nevybraný zdroj'}${r.openConflict ? '<br>Rozpor zdrojů – vyžaduje kontrolu' : r.sourcesDisagree ? '<br>Rozdílné zdroje, volba výslovně schválena' : ''}<br>${state(r.verification)}${r.verified_on ? ` (${escape(r.verified_on)})` : ''} / ${state(r.state)}</td><td>${escape(String(r.quantityText ?? 'Množství nezjištěno'))}<br>${escape(String(r.priceText ?? 'Cena nezjištěna'))} ${escape(String(r.price_currency ?? ''))}<br>${escape(String(r.unit ?? ''))}</td><td>${escape(String(r.source_ref))}<br>Datum zdroje ${escape(String(r.source_date))}</td></tr>`,
    ),
  )}
  <h2>Skutečné toky a rozpisy</h2>${table(
    ['Datum / zdroj', 'Rozpočet platby', 'Ověření / bankovní vazba', 'Doložené složky'],
    f.items.map(
      (r) =>
        `<tr><td>${escape(String(r.occurred_at))}<br>${escape(String(r.source_ref))}</td><td>${escape(formatMinorAmount(r.amountMinor!, String(r.currency)))}</td><td>${state(r.verification)}${r.verified_on ? ` (${escape(r.verified_on)})` : ''}<br>${r.bankEvidenceNeedsReview ? 'Nový bankovní rozpor – vyžaduje kontrolu' : r.evidence_state === 'complete' ? 'Úplný rozpis' : 'Neúplný rozpis'}<br>${r.bankLinked ? 'Spárováno s bankou' : 'Historický důkaz bez bankovní vazby'}</td><td><ul>${r.allocations.map((a: { productId: string; kind: string; amountMinor: number | null; currency?: string; bankAmountMinor?: number; counterProductId?: string; counterAmountMinor?: number; counterCurrency?: string }) => `<li>${escape(named.get(a.productId) ?? 'Produkt bez dostupného názvu')}: ${state(a.kind)} ${a.amountMinor === null ? 'Nezjištěno' : escape(formatMinorAmount(a.amountMinor, a.currency ?? String(r.currency)))}${a.counterProductId ? ` → ${escape(named.get(a.counterProductId) ?? 'Cílový produkt')}: ${(a.counterAmountMinor ?? a.amountMinor) === null ? 'Nezjištěno' : escape(formatMinorAmount((a.counterAmountMinor ?? a.amountMinor)!, a.counterCurrency ?? a.currency ?? String(r.currency)))}` : ''}${a.bankAmountMinor ? ` (bankovní rozpočet ${escape(formatMinorAmount(a.bankAmountMinor, String(r.currency)))})` : ''}</li>`).join('')}</ul></td></tr>`,
    ),
  )}
      <h2>Očekáváno versus doložené platby plánů</h2><form class="inline filters" method="get"><label>Od <input type="date" name="od" value="${escape(from)}"></label><label>Do <input type="date" name="do" value="${escape(to)}"></label>${button('Porovnat plány', { variant: 'secondary', icon: 'filter' })}</form><p>Období ${escape(from)} až ${escape(to)}. Platba se do plánu počítá pouze při výslovném přiřazení; jednorázový vklad ani třetí strana se nepřiřazuje odhadem.</p>${table(
        ['Produkt / pravidelnost', 'Očekáváno', 'Doložené platby', 'Chybí / odlišná částka'],
        planResults.map(
          (result, i) =>
            `<tr><td>${escape(named.get(String(pl.items[i]!.product_id)) ?? 'Produkt')} / ${state(pl.items[i]!.recurrence)}</td><td>${escape(formatMinorAmount(result.expectedMinor, String(result.currency)))}</td><td>${escape(formatMinorAmount(result.actualMinor, String(result.currency)))}</td><td>${escape(formatMinorAmount(result.differenceMinor, String(result.currency)))}${result.unverifiedOrIncompletePayments ? ' (další neověřené / neúplné platby)' : ''}</td></tr>`,
        ),
      )}
  ${next !== undefined ? `<p><a href="${base}?${new URLSearchParams({ ...(query.productId ? { produkt: query.productId } : {}), offset: String(next), od: from, do: to })}">Další záznamy</a></p>` : ''}${offsetReached ? '<p>Limit výpisu dosažen. Zužte produkt nebo období.</p>' : ''}<p class="muted">Živý výpis, po zápisu začněte znovu na první stránce. Původní ocenění účtů z PDF a jejich pozice zůstávají oddělené od produktových snímků. Plány určují očekávání, ne bankovní platby.</p></div>`,
      ),
    );
  });
  return app;
}
