import { Hono } from 'hono';
import { escape, page } from '../layout';
import type { AppEnv } from '../types';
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
  csas: 'Česká spořitelna',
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
}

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
           s.status, s.error, s.transaction_count, s.imported_count
         FROM statements s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
         WHERE s.tenant_id = ?1 ORDER BY s.received_at DESC LIMIT 100`,
      )
      .all<StatementRow>();
    const result = c.req.query('vysledek');
    const notice =
      result && RESULT_TEXT[result]
        ? `<p role="status">${escape(RESULT_TEXT[result](Number(c.req.query('nove') ?? 0), Number(c.req.query('preskoceno') ?? 0)))}</p>`
        : '';
    const form = tenant.can('transactions', 'write')
      ? `<form method="post" enctype="multipart/form-data">
           <label>Výpis v PDF <input type="file" name="file" accept="application/pdf" required></label>
           <button type="submit">Nahrát</button>
         </form>`
      : '';
    const table = rows.results.length
      ? `<table><thead><tr><th>Nahráno</th><th>Soubor</th><th>Banka</th><th>Účet</th><th>Období</th><th>Stav</th><th>Pohyby</th></tr></thead><tbody>${rows.results
          .map(
            (r) =>
              `<tr><td>${escape(r.received_at.slice(0, 16).replace('T', ' '))}</td><td>${escape(r.filename ?? '')}</td>` +
              `<td>${escape(BANKS[r.bank ?? ''] ?? r.bank ?? '')}</td><td>${escape(r.account_name ?? '')}</td>` +
              `<td>${escape([r.period_from, r.period_to].filter(Boolean).join(' – '))}</td>` +
              `<td>${escape(STATUS[r.status] ?? r.status)}${r.error ? `: ${escape(r.error)}` : ''}</td>` +
              `<td>${r.imported_count ?? '–'} / ${r.transaction_count ?? '–'}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<p>Zatím žádné výpisy.</p>';
    return c.html(
      page(
        'Výpisy',
        `<h1>Výpisy – ${escape(tenant.membership.tenantName)}</h1>${notice}${form}${table}` +
          `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">Zpět</a></p>`,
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

  return app;
}
