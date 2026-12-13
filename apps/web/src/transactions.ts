import { Hono } from 'hono';
import { applyChanges } from './changes';
import { escape, formatDate, page, userActions } from './layout';
import {
  filterForm,
  likePattern,
  PAGE_SIZE,
  pageNumber,
  pager,
  selectField,
  textField,
  Where,
} from './listing';
import type { TenantScope } from './tenancy';
import type { AppEnv } from './types';

/** Hodnota filtru kategorie: pohyby bez kategorie. */
const NONE = 'bez';

interface TxRow {
  id: string;
  booked_at: string;
  amount: number;
  currency: string;
  amount_czk: number | null;
  counterparty_name: string | null;
  counterparty_account: string | null;
  message: string | null;
  vs: string | null;
  kind: string | null;
  category_id: string | null;
  classified_by: string | null;
  account_name: string;
}

export interface CategoryOption {
  id: string;
  label: string;
}

/** Kategorie jako „Nadřazená › Podkategorie“, seřazené podle názvu. */
export async function categoryOptions(tenant: TenantScope): Promise<CategoryOption[]> {
  const rows = (
    await tenant
      .prepare(
        `SELECT c.id, c.name, p.name AS parent FROM categories c
         LEFT JOIN categories p ON p.tenant_id = c.tenant_id AND p.id = c.parent_id
         WHERE c.tenant_id = ?1 AND c.archived = 0`,
      )
      .all<{ id: string; name: string; parent: string | null }>()
  ).results;
  return rows
    .map((r) => ({ id: r.id, label: r.parent ? `${r.parent} › ${r.name}` : r.name }))
    .sort((a, b) => a.label.localeCompare(b.label, 'cs'));
}

export const formatAmount = (cents: number, currency = 'CZK') =>
  `${(cents / 100).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

const CLASSIFIED: Record<string, string> = {
  rule: 'pravidlem',
  user: 'ručně',
  mcp: 'přes Clauda',
  import: 'z importu',
};

/** Typ pohybu podle druhu kategorie, aby ruční změna kategorie seděla i v přehledech. */
export function typeForCategory(kind: string, current: string | null): string | null {
  switch (kind) {
    case 'income':
      return 'income';
    case 'expense':
      return current === 'extraordinary' ? current : 'expense';
    case 'investment':
      return 'investment';
    case 'transfer':
      return current === 'tenant_transfer' ? current : 'internal_transfer';
    default:
      return current;
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function transactionRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/pohyby`;
    const q = (name: string) => (c.req.query(name) ?? '').trim();
    const filter = {
      ucet: q('ucet'),
      kategorie: q('kategorie'),
      smer: q('smer'),
      od: DATE.test(q('od')) ? q('od') : '',
      do: DATE.test(q('do')) ? q('do') : '',
      hledat: q('hledat'),
    };
    const pageNo = pageNumber(c.req.query('strana'));
    const where = new Where();
    if (filter.ucet) where.add((p) => `t.account_id = ${p}`, filter.ucet);
    if (filter.kategorie === NONE) where.raw('t.category_id IS NULL');
    else if (filter.kategorie) where.add((p) => `t.category_id = ${p}`, filter.kategorie);
    if (filter.smer === 'prijem') where.raw('t.amount > 0');
    if (filter.smer === 'vydaj') where.raw('t.amount < 0');
    if (filter.od) where.add((p) => `t.booked_at >= ${p}`, filter.od);
    if (filter.do) where.add((p) => `t.booked_at <= ${p}`, filter.do);
    if (filter.hledat) {
      where.add(
        (p) =>
          ['t.counterparty_name', 't.counterparty_account', 't.message', 't.vs']
            .map((col) => `coalesce(${col}, '') LIKE ${p} ESCAPE '\\'`)
            .join(' OR '),
        likePattern(filter.hledat),
      );
    }
    const [rows, totals, accounts, categories] = await Promise.all([
      tenant
        .prepare(
          `SELECT t.id, t.booked_at, t.amount, t.currency, t.amount_czk, t.counterparty_name, t.counterparty_account,
             t.message, t.vs, t.kind, t.category_id, t.classified_by, a.name AS account_name
           FROM transactions t JOIN accounts a ON a.tenant_id = t.tenant_id AND a.id = t.account_id
           WHERE t.tenant_id = ?1${where.sql()}
           ORDER BY t.booked_at DESC, t.id
           LIMIT ${PAGE_SIZE} OFFSET ${(pageNo - 1) * PAGE_SIZE}`,
          ...where.params,
        )
        .all<TxRow>(),
      tenant
        .prepare(
          `SELECT count(*) AS n,
             coalesce(sum(CASE WHEN t.amount > 0 THEN coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END) END), 0) AS income,
             coalesce(sum(CASE WHEN t.amount < 0 THEN coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END) END), 0) AS expense
           FROM transactions t WHERE t.tenant_id = ?1${where.sql()}`,
          ...where.params,
        )
        .first<{ n: number; income: number; expense: number }>(),
      tenant
        .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1 ORDER BY name')
        .all<{ id: string; name: string }>(),
      categoryOptions(tenant),
    ]);
    const canEdit = tenant.can('transactions', 'write');
    const label = new Map(categories.map((k) => [k.id, k.label]));
    const back = new URLSearchParams(
      Object.entries({ ...filter, strana: pageNo > 1 ? String(pageNo) : '' }).filter(([, v]) => v),
    ).toString();

    const categoryCell = (t: TxRow) => {
      const by = t.classified_by ? CLASSIFIED[t.classified_by] : null;
      if (!canEdit) {
        return `${escape(t.category_id ? (label.get(t.category_id) ?? '?') : '–')}${by ? `<div class="muted">${escape(by)}</div>` : ''}`;
      }
      const options =
        `<option value="">– bez kategorie –</option>` +
        categories
          .map(
            (k) =>
              `<option value="${escape(k.id)}"${k.id === t.category_id ? ' selected' : ''}>${escape(k.label)}</option>`,
          )
          .join('');
      return `<form class="inline" method="post" action="${base}/${encodeURIComponent(t.id)}/kategorie">
          <input type="hidden" name="zpet" value="${escape(back)}">
          <select name="category_id" aria-label="Kategorie">${options}</select>
          <button class="secondary" type="submit">Uložit</button></form>${by ? `<div class="muted">${escape(by)}</div>` : ''}`;
    };

    const table = rows.results.length
      ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Účet</th><th>Protistrana</th><th>Zpráva</th><th class="num">Částka</th><th>Kategorie</th></tr></thead><tbody>${rows.results
          .map(
            (t) =>
              `<tr id="${escape(t.id)}"><td class="nowrap">${escape(formatDate(t.booked_at))}</td><td>${escape(t.account_name)}</td>` +
              `<td class="wrap">${escape(t.counterparty_name ?? '')}${t.counterparty_account ? `<div class="muted">${escape(t.counterparty_account)}</div>` : ''}</td>` +
              `<td class="wrap">${escape(t.message ?? '')}${t.vs ? `<div class="muted">VS ${escape(t.vs)}</div>` : ''}${t.kind ? `<div class="muted">${escape(t.kind)}</div>` : ''}</td>` +
              `<td class="num ${t.amount < 0 ? 'neg' : 'pos'}">${escape(formatAmount(t.amount, t.currency))}${t.currency !== 'CZK' && t.amount_czk !== null ? `<div class="muted">≈ ${escape(formatAmount(t.amount_czk))}</div>` : ''}</td>` +
              `<td>${categoryCell(t)}</td></tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">Žádné pohyby.</p>';

    const filters = filterForm(
      base,
      [
        selectField(
          'ucet',
          'Účet',
          accounts.results.map((a) => [a.id, a.name]),
          filter.ucet,
        ),
        selectField(
          'kategorie',
          'Kategorie',
          [
            [NONE, '– bez kategorie –'],
            ...categories.map((k): [string, string] => [k.id, k.label]),
          ],
          filter.kategorie,
        ),
        selectField(
          'smer',
          'Směr',
          [
            ['prijem', 'příjmy'],
            ['vydaj', 'výdaje'],
          ],
          filter.smer,
        ),
        `<label>Od <input type="date" name="od" value="${escape(filter.od)}"></label>`,
        `<label>Do <input type="date" name="do" value="${escape(filter.do)}"></label>`,
        textField('hledat', 'Hledat', filter.hledat),
      ],
      Object.values(filter).some((v) => v !== ''),
    );
    const summary = totals
      ? `<p class="muted">Příjmy ${escape(formatAmount(totals.income))}, výdaje ${escape(formatAmount(totals.expense))}, rozdíl ${escape(formatAmount(totals.income + totals.expense))} (v CZK).</p>`
      : '';
    const saved =
      c.req.query('ulozeno') !== undefined ? '<p class="notice">Kategorie uložena.</p>' : '';

    return c.html(
      page(
        'Pohyby',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<h1>Pohyby</h1>${saved}${filters}${summary}${table}${pager(base, filter, pageNo, totals?.n ?? 0)}` +
          '<p class="muted">Údaje pohybů pocházejí z výpisů a nejdou měnit. Upravit jde jen kategorie.</p>',
        userActions(c.get('user').email),
      ),
    );
  });

  app.post('/:id/kategorie', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/pohyby`;
    const tx = await tenant
      .prepare(
        'SELECT id, category_id, type FROM transactions WHERE tenant_id = ?1 AND id = ?2',
        c.req.param('id'),
      )
      .first<{ id: string; category_id: string | null; type: string | null }>();
    if (!tx) return c.notFound();
    const body = await c.req.parseBody();
    const categoryId =
      typeof body.category_id === 'string' && body.category_id ? body.category_id : null;
    const category = categoryId
      ? await tenant
          .prepare(
            'SELECT kind FROM categories WHERE tenant_id = ?1 AND id = ?2 AND archived = 0',
            categoryId,
          )
          .first<{ kind: string }>()
      : null;
    if (categoryId && !category) return c.text('Neznámá kategorie', 400);
    if (categoryId !== tx.category_id) {
      await applyChanges(
        tenant,
        { source: 'ui', userId: c.get('user').id, description: 'Ruční změna kategorie pohybu' },
        [
          {
            action: 'update',
            entity: 'transactions',
            id: tx.id,
            values: {
              category_id: categoryId,
              classified_by: categoryId ? 'user' : null,
              rule_id: null,
              ...(category ? { type: typeForCategory(category.kind, tx.type) } : {}),
            },
          },
        ],
      );
    }
    const back = new URLSearchParams(typeof body.zpet === 'string' ? body.zpet : '');
    back.set('ulozeno', '');
    return c.redirect(`${base}?${back.toString()}#${encodeURIComponent(tx.id)}`, 303);
  });

  return app;
}
