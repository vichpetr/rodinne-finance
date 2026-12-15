import type { Context } from 'hono';
import { icon } from './icons';
import { escape, formatDate, formatDateTime, loadBadges, tenantPage } from './layout';
import { monthTotals, pragueMonth } from './reports';
import { BANKS } from './statements/routes';
import { callout } from './ui';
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
  accounts: number;
  transactions: number;
  last_booked: string | null;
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

const tile = (label: string, value: string) =>
  `<div class="tile"><div class="muted">${escape(label)}</div><div class="hero">${escape(value)}</div></div>`;

function attentionItem(tone: 'warn' | 'error' | 'info', text: string, href: string): string {
  return `<li><a class="attention-item" href="${escape(href)}"><span class="dot dot-${tone}" aria-hidden="true"></span><span class="attention-text">${escape(text)}</span><span class="attention-open">Otevřít</span></a></li>`;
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
  const [badges, stats, imports, totals] = await Promise.all([
    loadBadges(tenant),
    tenant
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM accounts WHERE tenant_id = ?1 AND tracked = 1) AS accounts,
           (SELECT COUNT(*) FROM transactions WHERE tenant_id = ?1) AS transactions,
           (SELECT MAX(booked_at) FROM transactions WHERE tenant_id = ?1) AS last_booked,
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
         ORDER BY s.received_at DESC, s.id LIMIT 3`,
      )
      .all<ImportRow>(),
    monthTotals(tenant, month),
  ]);
  const num = (v: number | undefined) => (v ?? 0).toLocaleString('cs-CZ');
  const unclassified = badges?.unclassified ?? 0;

  const tiles =
    '<div class="tiles overview-tiles">' +
    tile('Sledované účty', num(stats?.accounts)) +
    tile('Pohyby', num(stats?.transactions)) +
    `<a class="tile tile-link${unclassified ? ' tile-warn' : ''}" href="${base}/pohyby?kategorie=bez"><div class="tile-label">Bez kategorie <span aria-hidden="true">→</span></div><div class="hero">${num(unclassified)}</div></a>` +
    tile('Poslední pohyb', stats?.last_booked ? formatDate(stats.last_booked) : '–') +
    '</div>';

  const items: string[] = [];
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
        `${plural(badges.pending, 'položka', 'položky', 'položek')} ke schválení (${parts.join(', ')})`,
        `${base}/ke-schvaleni`,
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
        `${plural(badges.blocked, 'e-mail', 'e-maily', 'e-mailů')} od nepovoleného odesílatele za posledních 30 dní`,
        `${base}/emaily?stav=sender_not_allowed`,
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
    '<section class="card overview-card" aria-labelledby="pozornost"><h2 id="pozornost">Vyžaduje pozornost</h2>' +
    (items.length
      ? `<ul class="attention">${items.join('')}</ul>`
      : `<p class="muted">${icon('check', 16)} Nic nečeká na vaši pozornost.</p>`) +
    (badges ? `<p><a href="${base}/ke-kontrole">Celý seznam ke kontrole</a></p>` : '') +
    '</section>';

  const monthName = `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
  const values = totals
    ? `<div class="tiles overview-month">${tile('Příjmy', totals.income)}${tile('Výdaje', totals.expense)}${tile('Bilance', totals.balance)}</div>` +
      (totals.count ? '' : '<p class="muted">Za tento měsíc zatím nejsou žádné pohyby.</p>')
    : callout(
        'warning',
        '<p>Částky za tento měsíc nejde bezpečně vyčíslit. Podrobnosti najdete ve Finančním přehledu.</p>',
      );
  const importList = imports.results.length
    ? `<ul class="recent-imports">${imports.results
        .map(
          (r) =>
            `<li><a href="${base}/vypisy?id=${encodeURIComponent(r.id)}">${escape(BANKS[r.bank ?? ''] ?? r.bank ?? r.filename ?? 'Výpis')}</a>` +
            `${r.account_name ? ` · ${escape(r.account_name)}` : ''} <span class="muted">· ${escape(SOURCES[r.source] ?? r.source)} · ${escape(formatDateTime(r.received_at))}</span></li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">Zatím žádný nahraný výpis.</p>';
  const monthBlock =
    `<section class="card overview-card" aria-labelledby="mesic"><div class="overview-head"><h2 id="mesic">${escape(monthName)}</h2>` +
    `<a href="${base}/prehledy">Finanční přehled <span aria-hidden="true">→</span></a></div>${values}` +
    `<h3>Poslední importy</h3>${importList}</section>`;

  return c.html(
    await tenantPage(
      c,
      'Domácnost',
      `<div class="overview"><h1>Přehled domácnosti</h1>${tiles}<div class="overview-grid">${attention}${monthBlock}</div></div>`,
      { badges },
    ),
  );
}
