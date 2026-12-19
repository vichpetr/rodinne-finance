import type { Context } from 'hono';
import { icon } from './icons';
import { escape, formatDate, formatDateTime, loadBadges, tenantPage } from './layout';
import { czk, overviewMonth, pragueMonth } from './reports';
import { BANKS } from './statements/routes';
import { callout, linkButton } from './ui';
import { formatAmount } from './transactions';
import { formatMinorAmount } from './change-routes';
import { productPerformance } from './investments/bulk';
import { netWorthOn } from './networth/read';
import { deadlinesOverview, EVENT_LABELS, loadContractData } from './contracts/read';
import { listWarranties } from './documents/warranties';
import { addDays } from './review/coverage';
import { pragueDate } from './recurrence/run';
import type { IconName } from './icons';
import type { TenantScope } from './tenancy';
import type { AppEnv } from './types';

const MONTHS = [
  'Leden',
  'Únor',
  'Březen',
  'Duben',
  'Květen',
  'Červen',
  'Červenec',
  'Srpen',
  'Září',
  'Říjen',
  'Listopad',
  'Prosinec',
];

const SOURCES: Record<string, string> = {
  email: 'e-mailem',
  upload: 'nahráno ručně',
  mcp: 'přes MCP',
};

/** Tvar slova podle počtu: 1 / 2–4 / ostatní. */
export function plural(n: number, one: string, few: string, many: string): string {
  const word = n === 1 ? one : n >= 2 && n <= 4 ? few : many;
  return `${n.toLocaleString('cs-CZ')} ${word}`;
}

interface Stats {
  waiting_account: number;
  amount_changes: number;
  recurrence_conflicts: number;
}

interface ImportRow {
  id: string;
  received_at: string;
  source: string;
  bank: string | null;
  filename: string | null;
  account_name: string | null;
}

function attentionItem(
  tone: 'warn' | 'error' | 'info',
  text: string,
  href: string,
  detail = '',
): string {
  return `<li><a class="attention-item" href="${escape(href)}"><span class="dot dot-${tone}" aria-hidden="true"></span><span class="attention-text"><strong>${escape(text)}</strong>${detail ? ` <span class="muted">${escape(detail)}</span>` : ''}</span><span class="attention-open" aria-hidden="true">→</span></a></li>`;
}

/** Kolik dní dopředu ukazuje přehled termíny smluv a konce záruk. */
const DEADLINE_DAYS = 45;

type Deadline = { date: string; title: string; detail: string; href: string; icon: IconName };

/** Nejbližší termíny smluv a konce záruk, jen z modulů, které čtenář smí. Chyba jednoho zdroje přehled neshodí. */
async function upcoming(tenant: TenantScope, base: string, today: string): Promise<Deadline[]> {
  const to = addDays(today, DEADLINE_DAYS);
  const out: Deadline[] = [];
  if (tenant.can('contracts', 'read')) {
    try {
      const data = await loadContractData(tenant, null);
      for (const e of deadlinesOverview(data, today, to).events)
        out.push({
          date: e.date,
          title: `${EVENT_LABELS[e.kind]}: ${e.contractName}`,
          detail: e.provider,
          href: `${base}/smlouvy/${encodeURIComponent(e.contractId)}`,
          icon: 'contract',
        });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  if (tenant.can('documents', 'read')) {
    const ending = await listWarranties(tenant, { filter: 'ending', limit: 10 }, today);
    for (const w of ending.items)
      out.push({
        date: w.endsOn,
        title: `Končí záruka: ${w.itemName ?? w.name}`,
        detail: w.documentName,
        href: `${base}/doklady/polozky/${encodeURIComponent(w.documentId)}`,
        icon: 'shield',
      });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Přehled domácnosti na /t/:tenantId/. Jen čte; každý blok ukazuje jen to, co role a moduly dovolí. */
export async function householdOverview(c: Context<AppEnv>) {
  const tenant = c.get('tenant');
  const base = `/t/${encodeURIComponent(tenant.tenantId)}`;
  if (!tenant.can('transactions', 'read')) {
    if (tenant.can('documents', 'read')) return c.redirect(`${base}/doklady`);
    if (tenant.can('investments', 'read')) return c.redirect(`${base}/investice`, 303);
    if (tenant.can('networth', 'read')) return c.redirect(`${base}/jmeni`, 303);
    if (tenant.can('contracts', 'read')) return c.redirect(`${base}/smlouvy`, 303);
    return c.html(
      await tenantPage(
        c,
        'Domácnost',
        `<h1>${escape(tenant.membership.tenantName)}</h1>` +
          callout(
            'info',
            '<p>Váš přístup do této domácnosti zatím nezahrnuje žádnou stránku s přehledem. O rozšíření přístupu požádejte vlastníka domácnosti.</p>',
          ),
      ),
    );
  }

  const month = pragueMonth();
  const today = pragueDate();
  const [badges, stats, imported, figures, worth, invest, recentRows, deadlines] =
    await Promise.all([
      loadBadges(tenant),
      tenant
        .prepare(
          `SELECT
           (SELECT COUNT(*) FROM statements WHERE tenant_id = ?1 AND status = 'needs_review'
              AND error LIKE 'Účet % není v této rodině evidovaný') AS waiting_account,
           (SELECT COUNT(*) FROM recurring_series WHERE tenant_id = ?1 AND status = 'active'
              AND amount_changed = 1) AS amount_changes,
           (SELECT COUNT(*) FROM recurring_series WHERE tenant_id = ?1 AND conflicts > 0) AS recurrence_conflicts`,
        )
        .first<Stats>(),
      tenant
        .prepare(
          `SELECT s.id, s.received_at, s.source, s.bank, s.filename, a.name AS account_name
         FROM statements s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
         WHERE s.tenant_id = ?1 AND s.status = 'imported'
         ORDER BY s.received_at DESC, s.id LIMIT 1`,
        )
        .all<ImportRow>(),
      overviewMonth(tenant, month),
      tenant.can('networth', 'read')
        ? netWorthOn(tenant, today).then(
            (r) => r.view,
            (error: unknown) => {
              if (error instanceof RangeError) return null;
              throw error;
            },
          )
        : null,
      tenant.can('investments', 'read') ? productPerformance(tenant).catch(() => null) : null,
      tenant
        .prepare(
          `SELECT id, booked_at, amount, currency, name, category FROM (
           SELECT t.id, t.booked_at, t.amount, t.currency,
             coalesce(nullif(t.counterparty_name, ''), nullif(t.message, ''), 'Bez protistrany') AS name,
             (SELECT name FROM categories WHERE tenant_id = ?1 AND id = t.category_id) AS category
           FROM transactions t WHERE t.tenant_id = ?1
           UNION ALL
           SELECT ce.id, ce.occurred_at, ce.amount, ce.currency, coalesce(nullif(ce.note, ''), 'Hotovost'),
             (SELECT name FROM categories WHERE tenant_id = ?1 AND id = ce.category_id)
           FROM cash_entries ce WHERE ce.tenant_id = ?1)
         ORDER BY booked_at DESC, id LIMIT 8`,
        )
        .all<{
          id: string;
          booked_at: string;
          amount: number;
          currency: string;
          name: string;
          category: string | null;
        }>(),
      upcoming(tenant, base, today),
    ]);
  const recent = recentRows.results;
  const unclassified = badges?.unclassified ?? 0;

  const items: string[] = [];
  if (unclassified)
    items.push(
      attentionItem(
        'warn',
        `${plural(unclassified, 'pohyb', 'pohyby', 'pohybů')} bez kategorie`,
        `${base}/pohyby?kategorie=bez`,
        'Zařadit v Pohybech',
      ),
    );
  if (badges?.pending) {
    const parts = [
      badges.pendingChanges
        ? plural(badges.pendingChanges, 'sada změn', 'sady změn', 'sad změn')
        : '',
      badges.pendingRules
        ? plural(badges.pendingRules, 'pravidlo z oprav', 'pravidla z oprav', 'pravidel z oprav')
        : '',
    ].filter(Boolean);
    items.push(
      attentionItem(
        'warn',
        `${plural(badges.pending, 'položka', 'položky', 'položek')} ke schválení`,
        `${base}/ke-schvaleni`,
        parts.join(', '),
      ),
    );
  }
  if (badges?.failed)
    items.push(
      attentionItem(
        'error',
        `${plural(badges.failed, 'výpis', 'výpisy', 'výpisů')} se nepodařilo zpracovat`,
        `${base}/vypisy?stav=failed`,
      ),
    );
  if (stats?.waiting_account)
    items.push(
      attentionItem(
        'warn',
        `${plural(stats.waiting_account, 'výpis čeká', 'výpisy čekají', 'výpisů čeká')} na schválení účtu`,
        `${base}/vypisy?stav=needs_review`,
      ),
    );
  if (badges?.blocked && tenant.can('transactions', 'write'))
    items.push(
      attentionItem(
        'info',
        `${plural(badges.blocked, 'e-mail', 'e-maily', 'e-mailů')} od nepovoleného odesílatele`,
        `${base}/emaily?stav=sender_not_allowed`,
        'posledních 30 dní',
      ),
    );
  if (stats?.amount_changes)
    items.push(
      attentionItem(
        'warn',
        `${plural(stats.amount_changes, 'pravidelná platba má', 'pravidelné platby mají', 'pravidelných plateb má')} novou částku`,
        `${base}/pravidelne-platby?stav=zmena`,
      ),
    );
  if (stats?.recurrence_conflicts)
    items.push(
      attentionItem(
        'info',
        `${plural(stats.recurrence_conflicts, 'pravidelná řada nesouhlasí', 'pravidelné řady nesouhlasí', 'pravidelných řad nesouhlasí')} s nastavenou pravidelností`,
        `${base}/pravidelne-platby?stav=spor`,
      ),
    );
  const attention =
    '<section class="card ov-attention" aria-labelledby="pozornost"><h2 id="pozornost" class="sr-only">Vyžaduje pozornost</h2>' +
    (items.length
      ? `<ul class="attention">${items.join('')}</ul>`
      : `<p class="ov-calm">${icon('check', 16)} Nic nečeká na vaši pozornost.</p>`) +
    '</section>';

  const monthName = `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
  const delta = (cur: number, prev: number, goodUp: boolean) => {
    if (!prev || !cur) return '';
    const pct = Math.round(((cur - prev) / Math.abs(prev)) * 100);
    if (!pct) return '';
    const good = goodUp ? pct > 0 : pct < 0;
    return `<span class="chip ${good ? 'chip-ok' : 'chip-error'}" title="Proti minulému měsíci">${pct > 0 ? '↑' : '↓'} ${Math.abs(pct).toLocaleString('cs-CZ')} %</span>`;
  };
  const kpi = (label: string, value: string, foot: string, extra = '', href = '', cls = '') =>
    `<${href ? `a href="${escape(href)}"` : 'article'} class="kpi-card${href ? ' kpi-link' : ''}"><div class="kpi-title">${escape(label)}</div><div class="kpi-value${cls ? ` ${cls}` : ''}">${escape(value)}</div><div class="kpi-foot"><span>${escape(foot)}</span>${extra}</div></${href ? 'a' : 'article'}>`;
  const sub = (incomplete: boolean) => (incomplete ? ' (známý mezisoučet)' : '');
  const worthCard = worth
    ? kpi(
        'Čisté jmění',
        `${worth.primary.netMinor === null ? '–' : formatMinorAmount(worth.primary.netMinor, worth.primary.currency)}`,
        worth.primary.complete ? `k ${formatDate(worth.date)}` : 'známý mezisoučet',
        worth.missingItems
          ? `<span class="chip chip-neutral">${plural(worth.missingItems, 'položka', 'položky', 'položek')} bez ocenění</span>`
          : '',
        `${base}/jmeni`,
      )
    : '';
  const kpis = figures
    ? '<div class="kpi-row">' +
      worthCard +
      kpi(
        'Příjmy',
        czk(figures.current.income) + sub(figures.current.incomplete),
        monthName,
        delta(figures.current.income, figures.previous.income, true),
        `${base}/pohyby?smer=prijem&preset=tento-mesic`,
      ) +
      kpi(
        'Výdaje',
        czk(figures.current.expense) + sub(figures.current.incomplete),
        monthName,
        delta(figures.current.expense, figures.previous.expense, false),
        `${base}/pohyby?smer=vydaj&preset=tento-mesic`,
      ) +
      kpi(
        'Bilance',
        `${figures.current.balance > 0 ? '+' : ''}${czk(figures.current.balance)}`,
        'příjmy − výdaje',
        '',
        `${base}/prehledy`,
        figures.current.balance > 0 ? 'pos' : figures.current.balance < 0 ? 'neg' : '',
      ) +
      '</div>'
    : callout(
        'warning',
        '<p>Částky za tento měsíc nejde bezpečně vyčíslit. Podrobnosti najdete v Reportech.</p>',
      );

  const maxCat = Math.max(
    1,
    ...(figures?.categories ?? []).map((c) => Math.max(c.expense, c.previous)),
  );
  const spending = figures
    ? `<section class="card ov-card" aria-labelledby="vydaje-kategorie"><div class="card-head"><div><h2 id="vydaje-kategorie" class="card-title">Výdaje měsíce</h2><div class="card-sub">${escape(monthName)} · hlavní kategorie, čárka = minulý měsíc</div></div><a class="card-link" href="${base}/rozpocet">Rozpočet ${icon('chevron', 12)}</a></div>${
        figures.categories.length
          ? `<ul class="ov-bars">${figures.categories
              .slice(0, 6)
              .map(
                (k) =>
                  `<li><a href="${base}/pohyby?${new URLSearchParams({ kategorie: k.id, podkategorie: '1', preset: 'tento-mesic' })}"><span class="ov-bar-name">${escape(k.name)}</span><span class="ov-bar-value">${escape(czk(k.expense))}${k.incomplete ? '*' : ''}<span class="muted"> / ${escape(czk(k.previous))}</span></span></a><span class="ov-bar" aria-hidden="true"><i class="w${Math.round((k.expense / maxCat) * 20) * 5}"></i><b class="m${Math.round((k.previous / maxCat) * 20) * 5}"></b></span></li>`,
              )
              .join('')}</ul>`
          : '<p class="muted">Za tento měsíc zatím nejsou žádné výdaje v kategoriích.</p>'
      }</section>`
    : '';

  const investCard = invest
    ? `<section class="card ov-card" aria-labelledby="ov-investice"><div class="card-head"><div><h2 id="ov-investice" class="card-title">Investice</h2><div class="card-sub">${plural(invest.items.length, 'produkt', 'produkty', 'produktů')} · poslední snímky</div></div><a class="card-link" href="${base}/investice/prehled">Portfolio ${icon('chevron', 12)}</a></div>${
        invest.byCurrency.length
          ? `<div class="ov-invest">${invest.byCurrency
              .map(
                (t) =>
                  `<div><div class="kpi-title">Hodnota (${escape(t.currency)})</div><div class="kpi-value">${escape(formatMinorAmount(t.valueMinor, t.currency))}</div></div><div><div class="kpi-title">Čistý přírůstek</div><div class="kpi-value ${t.netGainMinor >= 0 ? 'pos' : 'neg'}">${t.netGainMinor > 0 ? '+' : ''}${escape(formatMinorAmount(t.netGainMinor, t.currency))}</div></div>`,
              )
              .join(
                '',
              )}</div><p class="muted">Jen produkty se známým přírůstkem; přírůstek není výnos. Graf a výnos jsou v přehledu investic.</p>`
          : '<p class="muted">Zatím žádný produkt nemá zaznamenané ověřené platby, přírůstek je neznámý.</p>'
      }</section>`
    : '';

  const recentTable = recent.length
    ? `<div class="table-wrap"><table class="ov-recent"><thead><tr><th>Pohyb</th><th>Datum</th><th>Kategorie</th><th class="num">Částka</th></tr></thead><tbody>${recent
        .map(
          (r) =>
            `<tr><td><a href="${base}/pohyby?${new URLSearchParams({ id: r.id, detail: r.id })}#detail">${escape(r.name)}</a></td><td class="nowrap">${escape(formatDate(r.booked_at.slice(0, 10)))}</td><td class="muted">${escape(r.category ?? 'bez kategorie')}</td><td class="num ${r.amount < 0 ? 'neg' : 'pos'}">${r.amount > 0 ? '+' : ''}${escape(formatAmount(r.amount, r.currency))}</td></tr>`,
        )
        .join('')}</tbody></table></div>`
    : '<p class="muted">Zatím žádné pohyby.</p>';
  const recentCard = `<section class="card ov-card" aria-labelledby="ov-pohyby"><div class="card-head"><h2 id="ov-pohyby" class="card-title">Posledních ${recent.length || 8} pohybů</h2><a class="card-link" href="${base}/pohyby">Všechny pohyby ${icon('chevron', 12)}</a></div>${recentTable}</section>`;

  const deadlineCard = `<section class="card ov-card" aria-labelledby="ov-terminy"><div class="card-head"><h2 id="ov-terminy" class="card-title">Nejbližší termíny</h2>${tenant.can('contracts', 'read') ? `<a class="card-link" href="${base}/smlouvy">Smlouvy ${icon('chevron', 12)}</a>` : ''}</div>${
    deadlines.length
      ? `<ul class="ov-deadlines">${deadlines
          .slice(0, 6)
          .map(
            (d) =>
              `<li><a href="${escape(d.href)}"><span class="ov-dl-icon">${icon(d.icon, 15)}</span><span><strong>${escape(d.title)}</strong><span class="muted">${escape(formatDate(d.date))} · ${escape(d.detail)}</span></span></a></li>`,
          )
          .join('')}</ul>`
      : `<p class="muted">V příštích ${DEADLINE_DAYS} dnech nic nekončí ani nevyprší.</p>`
  }</section>`;

  const imports = imported.results.length
    ? `<p class="muted ov-imports">Poslední import: ${imported.results
        .map(
          (r) =>
            `<a href="${base}/vypisy?id=${encodeURIComponent(r.id)}">${escape(BANKS[r.bank ?? ''] ?? r.bank ?? r.filename ?? 'Výpis')}</a>${r.account_name ? ` · ${escape(r.account_name)}` : ''} · ${escape(SOURCES[r.source] ?? r.source)} · ${escape(formatDateTime(r.received_at))}`,
        )
        .join('; ')}</p>`
    : '';

  const actions = tenant.can('transactions', 'write')
    ? linkButton('Hotovostní pohyb', `${base}/pohyby/hotovost/novy`, {
        icon: 'plus',
        variant: 'secondary',
      })
    : '';
  return c.html(
    await tenantPage(
      c,
      'Přehled',
      `<div class="overview"><div class="page-header"><h1>Přehled domácnosti</h1><div class="header-controls"><a class="button secondary" href="${base}/prehledy">${icon('calendar', 16)}${escape(monthName)}</a>${actions}</div></div>${kpis}${attention}<div class="ov-grid">${spending}${investCard}</div><div class="ov-grid ov-grid-wide">${recentCard}${deadlineCard}</div>${imports}</div>`,
      { badges },
    ),
  );
}
