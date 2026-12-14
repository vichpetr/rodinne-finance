import { Hono } from 'hono';
import { escape, formatDate, formatDateTime, page, userActions } from '../layout';
import {
  filterForm,
  likePattern,
  PAGE_SIZE,
  pageNumber,
  pager,
  selectField,
  textField,
  Where,
} from '../listing';
import type { AppEnv } from '../types';
import { UPLOAD_BATCH_FILES, UPLOAD_JS_URL } from '../upload-script';
import { emailSettingsRoutes } from './email-routes';
import {
  type ImportResult,
  importStatement,
  missingAccountOf,
  reprocessStatements,
  StatementInputError,
} from './import';

const STATUS: Record<string, string> = {
  received: 'přijato',
  parsed: 'přečteno',
  needs_review: 'ke kontrole',
  imported: 'nahráno',
  failed: 'chyba',
  quarantined: 'v karanténě',
};

/** Hodnota filtru stavu: všechno, co ještě není nahrané. */
const UNFINISHED = 'nezpracovane';

export const BANKS: Record<string, string> = {
  airbank: 'Air Bank',
  amundi: 'Amundi',
  conseq: 'Conseq',
  creditas: 'Creditas',
  csas: 'Česká spořitelna',
  csob: 'ČSOB',
  fio: 'Fio',
  jt: 'J&T Banka',
  kb: 'Komerční banka',
  mintos: 'Mintos',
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

export const MAX_UPLOAD_FILES = UPLOAD_BATCH_FILES;

/** Souhrn nahrávání více souborů z parametrů adresy po přesměrování. */
function uploadNotice(q: (name: string) => string | undefined): string {
  const n = (name: string) => Number(q(name) ?? 0);
  if (q('souboru') === undefined) return '';
  const parts = [`Zpracováno souborů: ${n('souboru')}.`];
  if (n('nahrano')) {
    parts.push(
      `Nahráno ${n('nahrano')} (${n('nove')} nových pohybů, ${n('preskoceno')} už evidovaných).`,
    );
  }
  if (n('duplicit')) parts.push(`Už nahrané dřív: ${n('duplicit')}.`);
  if (n('kontrola')) parts.push(`Ke kontrole: ${n('kontrola')}.`);
  if (n('chyba')) parts.push(`Nepřečtené: ${n('chyba')} (viz seznam).`);
  const rejected = q('odmitnuto');
  if (rejected) parts.push(`Odmítnuté (nepodporovaný formát nebo velikost): ${rejected}.`);
  return `<p class="notice" role="status">${escape(parts.join(' '))}</p>`;
}

function tally(counts: Record<string, number>, result: ImportResult) {
  if (result.status === 'imported') counts.nahrano!++;
  else if (result.status === 'duplicate') counts.duplicit!++;
  else if (result.status === 'needs_review') counts.kontrola!++;
  else counts.chyba!++;
  counts.nove! += result.imported;
  counts.preskoceno! += result.skipped;
}

const emptyCounts = () => ({
  nahrano: 0,
  duplicit: 0,
  kontrola: 0,
  chyba: 0,
  nove: 0,
  preskoceno: 0,
});

function summaryQuery(files: number, counts: Record<string, number>): URLSearchParams {
  const q = new URLSearchParams({ souboru: String(files) });
  for (const [k, v] of Object.entries(counts)) if (v) q.set(k, String(v));
  return q;
}

/** Parametry souhrnu na stránce výpisů po opakovaném zpracování. */
export function resultsQuery(results: ImportResult[]): URLSearchParams {
  const counts = emptyCounts();
  for (const result of results) tally(counts, result);
  return summaryQuery(results.length, counts);
}

export function statementRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/vypisy`;
    const filter = {
      id: c.req.query('id') ?? '',
      stav: c.req.query('stav') ?? '',
      banka: c.req.query('banka') ?? '',
      ucet: c.req.query('ucet') ?? '',
      hledat: (c.req.query('hledat') ?? '').trim(),
    };
    const pageNo = pageNumber(c.req.query('strana'));
    const where = new Where();
    if (filter.id) where.add((p) => `s.id = ${p}`, filter.id);
    if (filter.stav === UNFINISHED) where.raw("s.status <> 'imported'");
    else if (filter.stav) where.add((p) => `s.status = ${p}`, filter.stav);
    if (filter.banka) where.add((p) => `s.bank = ${p}`, filter.banka);
    if (filter.ucet) where.add((p) => `s.account_id = ${p}`, filter.ucet);
    if (filter.hledat) {
      where.add((p) => `s.filename LIKE ${p} ESCAPE '\\'`, likePattern(filter.hledat));
    }
    const [rows, total, accounts, unfinishedCount] = await Promise.all([
      tenant
        .prepare(
          `SELECT s.id, s.received_at, s.filename, s.bank, a.name AS account_name, s.period_from, s.period_to,
             s.status, s.error, s.transaction_count, s.imported_count,
             (SELECT json_group_array(json_object('value', v.value, 'currency', v.currency)) FROM valuations v
               WHERE v.tenant_id = s.tenant_id AND v.statement_id = s.id) AS valuations
           FROM statements s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
           WHERE s.tenant_id = ?1${where.sql()}
           ORDER BY s.status = 'imported', s.received_at DESC, s.id
           LIMIT ${PAGE_SIZE} OFFSET ${(pageNo - 1) * PAGE_SIZE}`,
          ...where.params,
        )
        .all<StatementRow>(),
      tenant
        .prepare(
          `SELECT count(*) AS n FROM statements s WHERE s.tenant_id = ?1${where.sql()}`,
          ...where.params,
        )
        .first<{ n: number }>(),
      tenant
        .prepare(
          `SELECT DISTINCT a.id, a.name FROM statements s
           JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
           WHERE s.tenant_id = ?1 ORDER BY a.name`,
        )
        .all<{ id: string; name: string }>(),
      tenant
        .prepare(
          `SELECT count(*) AS n FROM statements
           WHERE tenant_id = ?1 AND status IN ('failed', 'needs_review')`,
        )
        .first<{ n: number }>(),
    ]);
    const filters = filterForm(
      base,
      [
        selectField(
          'stav',
          'Stav',
          [[UNFINISHED, 'nezpracované'], ...Object.entries(STATUS)],
          filter.stav,
        ),
        selectField('banka', 'Banka', Object.entries(BANKS), filter.banka),
        selectField(
          'ucet',
          'Účet',
          accounts.results.map((a) => [a.id, a.name]),
          filter.ucet,
        ),
        textField('hledat', 'Soubor', filter.hledat),
      ],
      Object.values(filter).some((v) => v !== ''),
    );
    const pages = pager(base, filter, pageNo, total?.n ?? 0);
    const notice = uploadNotice((name) => c.req.query(name));
    const form = tenant.can('transactions', 'write')
      ? `<div class="card"><form method="post" enctype="multipart/form-data" data-upload>
           <label class="dropzone">
             <span>Přetáhni výpisy v PDF, CSV nebo XLSX kamkoli na stránku nebo je vyber</span>
             <input type="file" name="file" accept=".pdf,.csv,.xlsx,application/pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" multiple required>
             <span class="muted" data-files></span>
           </label>
           <button type="submit">Nahrát</button>
         </form>
         <p class="muted">Větší výběr se nahraje po dávkách po ${MAX_UPLOAD_FILES} souborech.</p><p class="muted">PDF – podporované banky: ${Object.values(BANKS).join(', ')}.</p>
         <p class="muted">CSV: Air Bank (původní název airbank_čísloúčtu_…), Raiffeisenbank a ČSOB. XLSX: George. CSV a XLSX exporty neobsahují zůstatky, proto u nich nelze ověřit úplnost podle zůstatku. Air Bank a RB CSV s nenulovým poplatkem použij ve formátu PDF.</p>
         <p><a href="/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email">Příjem výpisů e-mailem</a></p></div>`
      : '';
    const unfinished = unfinishedCount?.n ?? 0;
    const retry =
      unfinished && tenant.can('transactions', 'write')
        ? `<form method="post" action="/t/${encodeURIComponent(tenant.tenantId)}/vypisy/znovu" class="inline">
             <button type="submit">Zpracovat znovu výpisy s chybou nebo ke kontrole</button>
             <span class="muted">Hodí se po opravě čtečky nebo doplnění účtu.</span></form>`
        : '';
    const canWrite = tenant.can('transactions', 'write');
    const approve = (r: StatementRow) =>
      canWrite && r.status === 'needs_review' && missingAccountOf(r.error)
        ? `<div><a href="/t/${encodeURIComponent(tenant.tenantId)}/ucty/novy?vypis=${encodeURIComponent(r.id)}">Schválit účet a nahrát</a></div>`
        : '';
    const table = rows.results.length
      ? `<div class="table-wrap"><table><thead><tr><th>Nahráno</th><th>Soubor</th><th>Banka</th><th>Účet</th><th>Období</th><th>Stav</th><th class="num">Nové / ve výpisu</th></tr></thead><tbody>${rows.results
          .map(
            (r) =>
              `<tr id="${escape(r.id)}"><td class="nowrap">${escape(formatDateTime(r.received_at))}</td><td class="wrap">${escape(r.filename ?? '')}</td>` +
              `<td>${escape(BANKS[r.bank ?? ''] ?? r.bank ?? '')}</td><td>${escape(r.account_name ?? '')}</td>` +
              `<td class="nowrap">${escape(
                [r.period_from, r.period_to]
                  .filter(Boolean)
                  .map((d) => formatDate(d))
                  .join(' – '),
              )}</td>` +
              `<td><span class="badge ${escape(r.status)}">${escape(STATUS[r.status] ?? r.status)}</span>` +
              `${r.error ? `<div class="error-text">${escape(r.error)}</div>` : ''}${approve(r)}` +
              `${valuationText(r.valuations)}</td>` +
              `<td class="num">${r.imported_count ?? '–'} / ${r.transaction_count ?? '–'}</td></tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">Žádné výpisy.</p>';
    return c.html(
      page(
        'Výpisy',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<h1>Výpisy</h1>${notice}${form}${retry}${filters}${table}${pages}`,
        userActions(c.get('user').email),
        `<script src="${UPLOAD_JS_URL}" defer></script>`,
      ),
    );
  });

  app.post('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const body = await c.req.parseBody({ all: true });
    const files = [body.file].flat().filter((f): f is File => f instanceof File && f.size > 0);
    if (files.length === 0) return c.text('Chybí soubor', 400);
    if (files.length > MAX_UPLOAD_FILES) {
      return c.text(
        `Najednou jde nahrát nejvýš ${MAX_UPLOAD_FILES} souborů. Bez JavaScriptu vyber soubory po částech.`,
        400,
      );
    }
    const counts = emptyCounts();
    const rejected: string[] = [];
    for (const file of files) {
      try {
        const result = await importStatement(tenant, c.env.FILES, {
          data: new Uint8Array(await file.arrayBuffer()),
          filename: file.name.slice(0, 200),
          source: 'upload',
          userId: c.get('user').id,
          passwordKey: c.env.PDF_PASSWORD_KEY,
        });
        tally(counts, result);
      } catch (err) {
        if (!(err instanceof StatementInputError)) throw err;
        rejected.push(file.name.slice(0, 60));
      }
    }
    const q = summaryQuery(files.length, counts);
    if (rejected.length) q.set('odmitnuto', rejected.slice(0, 5).join(', '));
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy?${q}`, 303);
  });

  app.post('/znovu', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const results = await reprocessStatements(
      tenant,
      c.env.FILES,
      c.env.PDF_PASSWORD_KEY,
      c.get('user').id,
      'unfinished',
    );
    return c.redirect(
      `/t/${encodeURIComponent(tenant.tenantId)}/vypisy?${resultsQuery(results)}`,
      303,
    );
  });

  app.route('/email', emailSettingsRoutes());

  return app;
}
