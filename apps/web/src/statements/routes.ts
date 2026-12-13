import { Hono } from 'hono';
import { escape, page, userActions } from '../layout';
import type { AppEnv } from '../types';
import { emailSettingsRoutes } from './email-routes';
import { importStatement, StatementInputError } from './import';

const STATUS: Record<string, string> = {
  received: 'přijato',
  parsed: 'přečteno',
  needs_review: 'ke kontrole',
  imported: 'nahráno',
  failed: 'chyba',
  quarantined: 'v karanténě',
};

const BANKS: Record<string, string> = {
  airbank: 'Air Bank',
  amundi: 'Amundi',
  conseq: 'Conseq',
  creditas: 'Creditas',
  csas: 'Česká spořitelna',
  csob: 'ČSOB',
  fio: 'Fio',
  kb: 'Komerční banka',
  moneta: 'Moneta',
  partners: 'Partners',
  rb: 'Raiffeisenbank',
};

interface StatementRow {
  id: string;
  received_at: string;
  filename: string | null;
  bank: string | null;
  account_name: string | null;
  period_from: string | null;
  period_to: string | null;
  status: string;
  error: string | null;
  transaction_count: number | null;
  imported_count: number | null;
  /** JSON pole {value, currency} snímků hodnoty z výpisu. */
  valuations: string;
}

function valuationText(json: string): string {
  const items = JSON.parse(json) as { value: number; currency: string }[];
  return items.length
    ? `<div class="muted">Hodnota ${escape(items.map((v) => formatMoney(v.value, v.currency)).join(' + '))}</div>`
    : '';
}

const formatMoney = (cents: number, currency: string) =>
  `${(cents / 100).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

const RESULT_TEXT: Record<string, (imported: number, skipped: number) => string> = {
  imported: (i, s) => `Výpis nahrán: ${i} nových pohybů, ${s} už evidovaných.`,
  duplicate: () => 'Tento soubor už byl nahrán.',
  needs_review: () => 'Výpis je uložený, ale potřebuje kontrolu (viz seznam).',
  failed: () => 'Výpis se nepodařilo přečíst (viz seznam).',
};

export function statementRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const rows = await tenant
      .prepare(
        `SELECT s.id, s.received_at, s.filename, s.bank, a.name AS account_name, s.period_from, s.period_to,
           s.status, s.error, s.transaction_count, s.imported_count,
           (SELECT json_group_array(json_object('value', v.value, 'currency', v.currency)) FROM valuations v
             WHERE v.tenant_id = s.tenant_id AND v.statement_id = s.id) AS valuations
         FROM statements s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
         WHERE s.tenant_id = ?1 ORDER BY s.received_at DESC LIMIT 100`,
      )
      .all<StatementRow>();
    const result = c.req.query('vysledek');
    const notice =
      result && RESULT_TEXT[result]
        ? `<p class="notice" role="status">${escape(RESULT_TEXT[result](Number(c.req.query('nove') ?? 0), Number(c.req.query('preskoceno') ?? 0)))}</p>`
        : '';
    const form = tenant.can('transactions', 'write')
      ? `<div class="card"><form class="inline" method="post" enctype="multipart/form-data">
           <label>Výpis v PDF <input type="file" name="file" accept="application/pdf" required></label>
           <button type="submit">Nahrát</button>
         </form><p class="muted">Podporované banky: ${Object.values(BANKS).join(', ')}.</p>
         <p><a href="/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email">Příjem výpisů e-mailem</a></p></div>`
      : '';
    const table = rows.results.length
      ? `<div class="table-wrap"><table><thead><tr><th>Nahráno</th><th>Soubor</th><th>Banka</th><th>Účet</th><th>Období</th><th>Stav</th><th class="num">Nové / ve výpisu</th></tr></thead><tbody>${rows.results
          .map(
            (r) =>
              `<tr><td class="nowrap">${escape(r.received_at.slice(0, 16).replace('T', ' '))}</td><td>${escape(r.filename ?? '')}</td>` +
              `<td>${escape(BANKS[r.bank ?? ''] ?? r.bank ?? '')}</td><td>${escape(r.account_name ?? '')}</td>` +
              `<td class="nowrap">${escape([r.period_from, r.period_to].filter(Boolean).join(' – '))}</td>` +
              `<td><span class="badge ${escape(r.status)}">${escape(STATUS[r.status] ?? r.status)}</span>` +
              `${r.error ? `<div class="error-text">${escape(r.error)}</div>` : ''}` +
              `${valuationText(r.valuations)}</td>` +
              `<td class="num">${r.imported_count ?? '–'} / ${r.transaction_count ?? '–'}</td></tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">Zatím žádné výpisy.</p>';
    return c.html(
      page(
        'Výpisy',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<h1>Výpisy</h1>${notice}${form}${table}`,
        userActions(c.get('user').email),
      ),
    );
  });

  app.post('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) return c.text('Chybí soubor', 400);
    try {
      const result = await importStatement(tenant, c.env.FILES, {
        data: new Uint8Array(await file.arrayBuffer()),
        filename: file.name.slice(0, 200),
        source: 'upload',
        userId: c.get('user').id,
        passwordKey: c.env.PDF_PASSWORD_KEY,
      });
      const q = new URLSearchParams({
        vysledek: result.status,
        nove: String(result.imported),
        preskoceno: String(result.skipped),
      });
      return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy?${q}`, 303);
    } catch (err) {
      if (err instanceof StatementInputError) return c.text(err.message, 400);
      throw err;
    }
  });

  app.route('/email', emailSettingsRoutes());

  return app;
}
