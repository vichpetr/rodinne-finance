import { Hono } from 'hono';
import { TRANSACTION_JS_URL } from './transaction-script';
import { boundedBody } from './documents/files';
import { parseSave, saveTransaction, SaveError, SAVE_FIELDS } from './transaction-save';
import { applyChanges } from './changes';
import {
  COVERING_STATEMENT_SQL,
  RECONCILIATION_SQL,
  RECONCILIATION_LABELS,
} from './statements/reconciliation';
import { escape, formatDate, tenantPage } from './layout';
import { setFlash } from './flash';
import { callout, infoTip, label as withIcon } from './ui';
import {
  containsSql,
  filterForm,
  PAGE_SIZE,
  pageNumber,
  pager,
  searchText,
  selectField,
  textField,
  Where,
} from './listing';
import type { TenantScope } from './tenancy';
import {
  categoryFitsAmount,
  DIRECTION_MISMATCH,
  fitsSql,
  MISMATCH_LABEL,
} from './category-direction';
import type { AppEnv } from './types';

/**
 * Osoba bankovního pohybu je vždy aktuální vlastník účtu; `transactions.person_id` je jen historický
 * sloupec. NULL znamená neznámého vlastníka. Používá alias `t` a ?1 = tenant.
 */
export const PERSON_SQL =
  '(SELECT owner_person_id FROM accounts WHERE tenant_id = ?1 AND id = t.account_id)';

export const UNKNOWN_OWNER = 'vlastník účtu neznámý';
export const PERSON_DERIVED =
  'Osobu bankovního pohybu nelze měnit: určuje ji vlastník účtu. Změňte vlastníka v nastavení účtu.';

export async function personOptions(tenant: TenantScope) {
  return (
    await tenant
      .prepare('SELECT id, name FROM persons WHERE tenant_id = ?1 AND active = 1 ORDER BY name')
      .all<{ id: string; name: string }>()
  ).results;
}

/** Hodnota filtru kategorie: pohyby bez kategorie. */
const NONE = 'bez';
/** Hodnota filtru kategorie: přiřazená kategorie nesedí ke znaménku částky. */
const MISMATCH = 'nesedi';
export const MISMATCH_SQL = `(t.category_id IS NOT NULL AND EXISTS (SELECT 1 FROM categories c WHERE c.tenant_id = ?1 AND c.id = t.category_id AND NOT ${fitsSql('c', 't.amount')}))`;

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
  type: string | null;
  rule_id: string | null;
  recurrence: string | null;
  current_category_name: string | null;
  person_id: string | null;
  owner_person_id: string | null;
  owner_name: string | null;
  account_name: string;
  account_id: string;
  statement_id: string | null;
  covering_statement_id: string | null;
  reconciliation_state: string;
}

export interface CategoryOption {
  id: string;
  label: string;
  direction: string;
  archived?: boolean;
}

export function categoryPath(id: string, byId: Map<string, Record<string, unknown>>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (let at: string | null = id; at && !seen.has(at) && parts.length < 10;) {
    seen.add(at);
    const row = byId.get(at);
    if (!row) break;
    parts.unshift(String(row.name));
    at = typeof row.parent_id === 'string' ? row.parent_id : null;
  }
  return parts.join(' › ');
}

/** Kategorie s celou cestou „Nadřazená › … › Podkategorie“, seřazené podle ní. */
export async function categoryOptions(
  tenant: TenantScope,
  includeArchived = false,
): Promise<CategoryOption[]> {
  const rows = (
    await tenant
      .prepare(
        'SELECT id, name, parent_id, archived, direction FROM categories WHERE tenant_id = ?1',
      )
      .all<{
        id: string;
        name: string;
        parent_id: string | null;
        archived: number;
        direction: string;
      }>()
  ).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return rows
    .filter((r) => includeArchived || r.archived === 0)
    .map((r) => ({
      id: r.id,
      label: categoryPath(r.id, byId) + (includeArchived && r.archived ? ' (archivovaná)' : ''),
      direction: r.direction,
      ...(includeArchived ? { archived: r.archived === 1 } : {}),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, 'cs'));
}

export const formatAmount = (cents: number, currency = 'CZK') =>
  `${(cents / 100).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

const CLASSIFIED: Record<string, string> = {
  rule: 'pravidlem',
  user: 'ručně',
  mcp: 'přes MCP',
  import: 'z importu',
};

/**
 * Typ pohybu podle druhu kategorie, aby ruční změna kategorie seděla i v přehledech. Nezávisí na
 * znaménku ani na `direction`: vratka v kategorii výdaje zůstává výdajem.
 */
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
    const search = searchText(c.req.query('hledat'), 'Hledat');
    const filter = {
      id: q('id'),
      kontrola: q('kontrola'),
      ucet: q('ucet'),
      kategorie: q('kategorie'),
      osoba: q('osoba'),
      smer: q('smer'),
      typ: q('typ'),
      od: DATE.test(q('od')) ? q('od') : '',
      do: DATE.test(q('do')) ? q('do') : '',
      hledat: search.value,
    };
    const pageNo = pageNumber(c.req.query('strana'));
    const where = new Where();
    if (filter.id) where.add((p) => `t.id = ${p}`, filter.id);
    if (Object.hasOwn(RECONCILIATION_LABELS, filter.kontrola))
      where.add((p) => `(${RECONCILIATION_SQL}) = ${p}`, filter.kontrola);
    if (filter.ucet) where.add((p) => `t.account_id = ${p}`, filter.ucet);
    if (filter.kategorie === NONE) where.raw('t.category_id IS NULL');
    else if (filter.kategorie === MISMATCH) where.raw(MISMATCH_SQL);
    else if (filter.kategorie) where.add((p) => `t.category_id = ${p}`, filter.kategorie);
    if (filter.osoba === NONE) where.raw(`${PERSON_SQL} IS NULL`);
    else if (filter.osoba) where.add((p) => `${PERSON_SQL} = ${p}`, filter.osoba);
    if (filter.typ === 'bez') where.raw('t.type IS NULL');
    else if (
      [
        'income',
        'expense',
        'investment',
        'extraordinary',
        'internal_transfer',
        'tenant_transfer',
      ].includes(filter.typ)
    )
      where.add((p) => `t.type = ${p}`, filter.typ);
    if (filter.smer === 'prijem') where.raw('t.amount > 0');
    if (filter.smer === 'vydaj') where.raw('t.amount < 0');
    if (filter.od) where.add((p) => `t.booked_at >= ${p}`, filter.od);
    if (filter.do) where.add((p) => `substr(t.booked_at, 1, 10) <= ${p}`, filter.do);
    if (search.error) where.raw('0');
    else if (filter.hledat) {
      where.add(
        (p) =>
          containsSql(['t.counterparty_name', 't.counterparty_account', 't.message', 't.vs'], p),
        filter.hledat,
      );
    }
    const [rows, totals, accounts, categories, persons] = await Promise.all([
      tenant
        .prepare(
          `SELECT t.id, t.booked_at, t.amount, t.currency, t.amount_czk, t.counterparty_name, t.counterparty_account,
             t.message, t.vs, t.kind, t.category_id, t.classified_by, t.person_id, t.type, t.rule_id, t.recurrence,
             (SELECT name FROM categories WHERE tenant_id=?1 AND id=t.category_id) AS current_category_name,
             a.owner_person_id, (SELECT name FROM persons WHERE tenant_id=?1 AND id=a.owner_person_id) AS owner_name, a.name AS account_name, t.account_id, t.statement_id,
             ${COVERING_STATEMENT_SQL} AS covering_statement_id, (${RECONCILIATION_SQL}) AS reconciliation_state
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
      categoryOptions(tenant, true),
      personOptions(tenant),
    ]);
    const canEdit = tenant.can('transactions', 'write');
    const label = new Map(categories.map((k) => [k.id, k.label]));
    const back = new URLSearchParams(
      Object.entries({ ...filter, strana: pageNo > 1 ? String(pageNo) : '' }).filter(([, v]) => v),
    ).toString();

    const categoryCell = (t: TxRow) => {
      const by = t.classified_by ? CLASSIFIED[t.classified_by] : null;
      const byNote = by ? `<div class="muted">${escape(by)}</div>` : '';
      const current = t.category_id ? categories.find((k) => k.id === t.category_id) : undefined;
      const mismatch =
        current && !categoryFitsAmount(current.direction, t.amount)
          ? `<div class="error-text" data-direction-mismatch>Kategorie ${MISMATCH_LABEL} pohybu</div>`
          : '';
      if (!canEdit) {
        return `${escape(t.category_id ? (label.get(t.category_id) ?? '?') : '–')}${mismatch}${byNote}`;
      }
      const rowCategories = [...categories];
      if (t.category_id && !rowCategories.some((k) => k.id === t.category_id))
        rowCategories.push({
          id: t.category_id,
          label: `${t.current_category_name ?? 'Historická kategorie'} (archivovaná)`,
          direction: 'both',
        });
      const options =
        `<option value="">– bez kategorie –</option>` +
        rowCategories
          .filter((k) =>
            k.id === t.category_id
              ? true
              : !k.archived && categoryFitsAmount(k.direction, t.amount),
          )
          .map(
            (k) =>
              `<option value="${escape(k.id)}"${k.id === t.category_id ? ' selected' : ''}>${escape(k.label + (categoryFitsAmount(k.direction, t.amount) ? '' : ` (${MISMATCH_LABEL})`))}</option>`,
          )
          .join('');
      const snapshot = Object.fromEntries(SAVE_FIELDS.map((k) => [k, t[k]]));
      return `<form class="tx-edit" data-save-row data-snapshot="${escape(JSON.stringify(snapshot))}" autocomplete="off" method="post" action="${base}/${encodeURIComponent(t.id)}/ulozit">
          <select disabled name="category_id" aria-label="Kategorie">${options}</select>
          <span data-save-status class="save-state" data-state="idle" hidden></span>
          <button hidden data-save-retry class="secondary" type="button">${withIcon('Zkusit znovu', 'refresh')}</button>
          <a hidden data-save-refresh href="${escape(`${base}?${back}#${encodeURIComponent(t.id)}`)}">Obnovit a porovnat</a>
          <noscript>Pro automatické ukládání zapněte JavaScript.</noscript></form>${mismatch}<div class="muted" data-classified-note>${escape(by ?? '')}</div>`;
    };

    const reconciliation = (t: TxRow) => {
      const label = RECONCILIATION_LABELS[t.reconciliation_state];
      if (!label) return '';
      const statementId = t.statement_id ?? t.covering_statement_id;
      const link = statementId
        ? `<div><a href="/t/${encodeURIComponent(tenant.tenantId)}/vypisy?id=${encodeURIComponent(statementId)}">Zobrazit výpis</a></div>`
        : '';
      return `<div class="${t.reconciliation_state === 'missing' ? 'error-text' : 'muted'}">${escape(label)}</div>${link}`;
    };

    const table = rows.results.length
      ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Účet</th><th>Protistrana</th><th>Zpráva</th><th class="num">Částka</th><th>Kategorie</th><th class="col-person">Osoba</th></tr></thead><tbody>${rows.results
          .map(
            (t) =>
              `<tr id="${escape(t.id)}"><td class="nowrap">${escape(formatDate(t.booked_at))}${reconciliation(t)}</td><td>${escape(t.account_name)}</td>` +
              `<td class="wrap">${escape(t.counterparty_name ?? '')}${t.counterparty_account ? `<div class="muted">${escape(t.counterparty_account)}</div>` : ''}</td>` +
              `<td class="wrap">${escape(t.message ?? '')}${t.vs ? `<div class="muted">VS ${escape(t.vs)}</div>` : ''}${t.kind ? `<div class="muted">${escape(t.kind)}</div>` : ''}</td>` +
              `<td class="num ${t.amount < 0 ? 'neg' : 'pos'}">${escape(formatAmount(t.amount, t.currency))}${t.currency !== 'CZK' && t.amount_czk !== null ? `<div class="muted">≈ ${escape(formatAmount(t.amount_czk))}</div>` : ''}</td>` +
              `<td>${categoryCell(t)}</td><td class="col-person" data-owner>${escape(t.owner_person_id ? (t.owner_name ?? '?') : UNKNOWN_OWNER)}</td></tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">Žádné pohyby.</p>';

    const filters = filterForm(
      base,
      [
        selectField(
          'kontrola',
          'Kontrola výpisu',
          Object.entries(RECONCILIATION_LABELS),
          filter.kontrola,
        ),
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
            [MISMATCH, `– kategorie ${MISMATCH_LABEL} –`],
            ...categories.map((k): [string, string] => [k.id, k.label]),
          ],
          filter.kategorie,
        ),
        selectField(
          'osoba',
          'Osoba',
          [[NONE, `– ${UNKNOWN_OWNER} –`], ...persons.map((p): [string, string] => [p.id, p.name])],
          filter.osoba,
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
        selectField(
          'typ',
          'Typ',
          [
            ['bez', 'Bez typu'],
            ['income', 'Příjem'],
            ['expense', 'Výdaj'],
            ['investment', 'Investice'],
            ['extraordinary', 'Mimořádný'],
            ['internal_transfer', 'Vlastní převod'],
            ['tenant_transfer', 'Převod mezi rodinami'],
          ],
          filter.typ,
        ),
        `<label>Od <input type="date" name="od" value="${escape(filter.od)}"></label>`,
        `<label>Do <input type="date" name="do" value="${escape(filter.do)}"></label>`,
        textField('hledat', 'Hledat', filter.hledat),
        ...(filter.id ? [`<input type="hidden" name="id" value="${escape(filter.id)}">`] : []),
      ],
      Object.values(filter).some((v) => v !== ''),
    );
    const summary = totals
      ? `<p class="muted">Příjmy ${escape(formatAmount(totals.income))}, výdaje ${escape(formatAmount(totals.expense))}, rozdíl ${escape(formatAmount(totals.income + totals.expense))} (v CZK).</p>`
      : '';

    const searchError = search.error
      ? callout('error', `<p>${escape(search.error)}</p>`, true)
      : '';

    return c.html(
      await tenantPage(
        c,
        'Pohyby',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<section data-autosave data-user="${escape(c.get('user').id)}" data-server-time="${Date.now()}"><h1>Pohyby ${infoTip('pohyby', 'Pohyby čekající na výpis jsou předběžné a jsou zahrnuté do součtů. Nespárované pohyby už pokrývá výpis se zkontrolovanými zůstatky, včetně třídenní tolerance data. Upravit jde jen kategorie; nabízejí se jen kategorie použitelné pro příjem, nebo výdaj podle znaménka částky. Osoba pohybu je vždy vlastník účtu a mění se jen u účtu.', 'Nápověda k pohybům')}</h1><p><a href="/t/${encodeURIComponent(tenant.tenantId)}/ke-schvaleni?typ=pravidla">Návrhy pravidel z oprav</a></p>${filters}${searchError}${summary}${table}${pager(base, filter, pageNo, totals?.n ?? 0)}` +
          '<p class="muted">Výběr kategorie se ukládá automaticky; upravený řádek zůstane do obnovení i při změně filtru.</p></section>',
        canEdit ? `<script defer src="${TRANSACTION_JS_URL}"></script>` : '',
      ),
      search.error ? 400 : 200,
    );
  });

  app.post('/:id/ulozit', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    if (c.req.header('origin') !== new URL(c.req.url).origin)
      return c.json({ error: 'Neplatný původ požadavku.' }, 403);
    if (!c.req.header('content-type')?.startsWith('application/json'))
      return c.json({ error: 'Očekáván JSON požadavek.' }, 400);
    try {
      const bytes = await boundedBody(c.req.raw, 8192);
      const input = parseSave(JSON.parse(new TextDecoder().decode(bytes)));
      const result = await saveTransaction(tenant, c.get('user').id, c.req.param('id'), input);
      return c.json({ ok: true, requestId: input.requestId, ...result });
    } catch (error) {
      if (error instanceof SaveError)
        return c.json(
          { error: error.message, ...(error.current ? { current: error.current } : {}) },
          error.status,
        );
      if (error instanceof SyntaxError) return c.json({ error: 'Neplatný JSON.' }, 400);
      return c.json({ error: 'Uložení se nepodařilo potvrdit. Zkuste znovu.' }, 500);
    }
  });

  app.post('/:id/kategorie', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/pohyby`;
    const tx = await tenant
      .prepare(
        'SELECT id, category_id, type, amount FROM transactions WHERE tenant_id = ?1 AND id = ?2',
        c.req.param('id'),
      )
      .first<{ id: string; category_id: string | null; type: string | null; amount: number }>();
    if (!tx) return c.notFound();
    const body = await c.req.parseBody();
    if (body.person_id !== undefined) return c.text(PERSON_DERIVED, 400);
    const categoryId =
      body.category_id === undefined
        ? tx.category_id
        : typeof body.category_id === 'string' && body.category_id
          ? body.category_id
          : null;
    const category = categoryId
      ? await tenant
          .prepare(
            'SELECT kind, direction FROM categories WHERE tenant_id = ?1 AND id = ?2 AND archived = 0',
            categoryId,
          )
          .first<{ kind: string; direction: string }>()
      : null;
    if (categoryId && !category && categoryId !== tx.category_id)
      return c.text('Neznámá nebo archivovaná kategorie', 400);
    if (
      category &&
      categoryId !== tx.category_id &&
      !categoryFitsAmount(category.direction, tx.amount)
    )
      return c.text(DIRECTION_MISMATCH, 400);
    const values: Record<string, unknown> = {};
    if (categoryId !== tx.category_id) {
      Object.assign(values, {
        category_id: categoryId,
        classified_by: categoryId ? 'user' : null,
        rule_id: null,
        ...(category ? { type: typeForCategory(category.kind, tx.type) } : {}),
      });
    }
    if (Object.keys(values).length > 0) {
      await applyChanges(
        tenant,
        {
          source: 'ui',
          userId: c.get('user').id,
          description: 'Ruční změna kategorie pohybu',
        },
        [{ action: 'update', entity: 'transactions', id: tx.id, values }],
      );
    }
    const back = new URLSearchParams(typeof body.zpet === 'string' ? body.zpet : '');
    back.delete('ulozeno');
    const query = back.toString();
    setFlash(c, 'category_saved');
    return c.redirect(`${base}${query ? `?${query}` : ''}#${encodeURIComponent(tx.id)}`, 303);
  });

  return app;
}
