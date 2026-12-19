import { Hono } from 'hono';
import { escape, formatDate, navPages, tenantPage } from './layout';
import { containsSql, searchText } from './listing';
import { categoryOptions, formatAmount } from './transactions';
import type { TenantScope } from './tenancy';
import type { AppEnv } from './types';

/** Kolik výsledků se ukáže v jedné skupině; zbytek je v seznamu, na který skupina odkazuje. */
const LIMIT = 10;

/** Porovnání bez ohledu na velikost písmen a diakritiku (jen pro krátké seznamy v paměti). */
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

type Hit = {
  href: string;
  title: string;
  detail?: string | undefined;
  amount?: string;
  negative?: boolean;
};
type Group = { label: string; hits: Hit[]; more?: { href: string; label: string } | undefined };

async function transactionHits(tenant: TenantScope, base: string, q: string): Promise<Group> {
  const rows = await tenant
    .prepare(
      `SELECT id, booked_at, amount, currency, name, account_name FROM (
         SELECT t.id, t.booked_at, t.amount, t.currency,
           coalesce(nullif(t.counterparty_name, ''), nullif(t.message, ''), 'Bez protistrany') AS name,
           a.name AS account_name
         FROM transactions t JOIN accounts a ON a.tenant_id = t.tenant_id AND a.id = t.account_id
         WHERE t.tenant_id = ?1 AND (${containsSql(['t.counterparty_name', 't.counterparty_account', 't.message', 't.vs'], '?2')})
         UNION ALL
         SELECT ce.id, ce.occurred_at, ce.amount, ce.currency, coalesce(nullif(ce.note, ''), 'Hotovost'), 'Hotovost'
         FROM cash_entries ce WHERE ce.tenant_id = ?1 AND (${containsSql(['ce.note'], '?2')}))
       ORDER BY booked_at DESC, id LIMIT ${LIMIT + 1}`,
      q,
    )
    .all<{
      id: string;
      booked_at: string;
      amount: number;
      currency: string;
      name: string;
      account_name: string;
    }>();
  const hits = rows.results.slice(0, LIMIT).map((r) => {
    const params = new URLSearchParams({ id: r.id, detail: r.id });
    return {
      href: `${base}/pohyby?${params}#detail`,
      title: r.name,
      detail: `${formatDate(r.booked_at.slice(0, 10))} · ${r.account_name}`,
      amount: formatAmount(r.amount, r.currency),
      negative: r.amount < 0,
    };
  });
  return {
    label: 'Pohyby',
    hits,
    more:
      rows.results.length > LIMIT
        ? {
            href: `${base}/pohyby?${new URLSearchParams({ hledat: q })}`,
            label: 'Všechny nalezené pohyby',
          }
        : undefined,
  };
}

async function accountHits(tenant: TenantScope, base: string, q: string): Promise<Group> {
  const rows = await tenant
    .prepare(
      `SELECT id, name, closed_at FROM accounts
       WHERE tenant_id = ?1 AND (${containsSql(['name', 'number', 'iban'], '?2')})
       ORDER BY name LIMIT ${LIMIT}`,
      q,
    )
    .all<{ id: string; name: string; closed_at: string | null }>();
  return {
    label: 'Účty',
    hits: rows.results.map((r) => ({
      href: `${base}/ucty/${encodeURIComponent(r.id)}`,
      title: r.name,
      detail: r.closed_at ? `Zrušený ${formatDate(r.closed_at)}` : undefined,
    })),
  };
}

async function productHits(tenant: TenantScope, base: string, q: string): Promise<Group> {
  const rows = await tenant
    .prepare(
      `SELECT id, name, platform, currency, closed_at FROM investment_products
       WHERE tenant_id = ?1 AND (${containsSql(['name', 'platform'], '?2')})
       ORDER BY closed_at IS NOT NULL, name LIMIT ${LIMIT}`,
      q,
    )
    .all<{
      id: string;
      name: string;
      platform: string;
      currency: string;
      closed_at: string | null;
    }>();
  return {
    label: 'Investice',
    hits: rows.results.map((r) => ({
      href: `${base}/investice?${new URLSearchParams({ produkt: r.id })}`,
      title: r.name,
      detail: [r.platform, r.currency, r.closed_at ? `ukončeno ${formatDate(r.closed_at)}` : '']
        .filter(Boolean)
        .join(' · '),
    })),
  };
}

function renderGroup(group: Group): string {
  if (!group.hits.length) return '';
  return `<section class="search-group card"><h2>${escape(group.label)}</h2><ul class="search-hits">${group.hits
    .map(
      (h) =>
        `<li><a href="${escape(h.href)}"><span class="search-title">${escape(h.title)}</span>${h.detail ? `<span class="muted">${escape(h.detail)}</span>` : ''}</a>${h.amount ? `<span class="num ${h.negative ? 'neg' : 'pos'}">${escape(h.amount)}</span>` : ''}</li>`,
    )
    .join(
      '',
    )}</ul>${group.more ? `<p><a href="${escape(group.more.href)}">${escape(group.more.label)}</a></p>` : ''}</section>`;
}

/** Globální hledání (RFIN-88): stránky menu, pohyby, účty, kategorie a investiční produkty, jen co čtenář smí. */
export function searchRoutes() {
  const app = new Hono<AppEnv>();
  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}`;
    const search = searchText(c.req.query('q'), 'Hledat');
    const q = search.value;
    let body: string;
    if (search.error) body = `<p class="error-text">${escape(search.error)}</p>`;
    else if (!q)
      body =
        '<p class="muted">Napište, co hledáte: protistranu, zprávu nebo VS pohybu, název účtu, kategorie, investice či stránky. Hledání otevřete odkudkoli klávesami Ctrl+K (na Macu Cmd+K).</p>';
    else {
      const needle = fold(q);
      const txRead = tenant.can('transactions', 'read');
      const pages: Group = {
        label: 'Stránky',
        hits: navPages(tenant)
          .filter((p) => fold(`${p.label} ${p.context}`).includes(needle))
          .slice(0, LIMIT)
          .map((p) => ({ href: `${base}${p.path}`, title: p.label, detail: p.context })),
      };
      const [transactions, accounts, categories, products] = await Promise.all([
        txRead ? transactionHits(tenant, base, q) : null,
        txRead ? accountHits(tenant, base, q) : null,
        txRead ? categoryOptions(tenant) : null,
        tenant.can('investments', 'read') ? productHits(tenant, base, q) : null,
      ]);
      const categoryGroup: Group | null = categories && {
        label: 'Kategorie',
        hits: categories
          .filter((k) => fold(k.label).includes(needle))
          .slice(0, LIMIT)
          .map((k) => ({
            href: `${base}/pohyby?${new URLSearchParams({ kategorie: k.id, podkategorie: '1' })}`,
            title: k.label,
            detail: 'Pohyby v kategorii',
          })),
      };
      const groups = [pages, transactions, accounts, categoryGroup, products].filter(
        (g): g is Group => g !== null,
      );
      const found = groups.reduce((n, g) => n + g.hits.length, 0);
      body = found
        ? groups.map(renderGroup).join('')
        : `<p class="muted">Pro „${escape(q)}“ jsme nic nenašli.</p>`;
    }
    return c.html(
      await tenantPage(
        c,
        'Hledat',
        `<h1>${q && !search.error ? `Hledání: ${escape(q)}` : 'Hledat'}</h1><div class="search-results">${body}</div>`,
      ),
    );
  });
  return app;
}
