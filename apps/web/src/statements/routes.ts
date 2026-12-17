import { Hono, type Context } from 'hono';
import { peekFlash, setFlash, wantsJson } from '../flash';
import { button, callout, confirmed, infoTip } from '../ui';
import { escape, formatDate, formatDateTime, tenantPage } from '../layout';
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
} from '../listing';
import type { AppEnv } from '../types';
import { deleteUnprocessedStatement } from './delete';
import { UPLOAD_BATCH_FILES, UPLOAD_JS_URL } from '../upload-script';
import {
  acceptStatementDifference,
  type ImportResult,
  importStatement,
  MISMATCH_PREFIX,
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

const BULK_FORM = 'smazat-vybrane';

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
  patria: 'Patria',
  rb: 'Raiffeisenbank',
  rentea: 'Rentea',
  revolut: 'Revolut',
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
  balance_difference: number | null;
  account_id: string | null;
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

function summaryCounts(files: number, counts: Record<string, number>): Record<string, number> {
  const n: Record<string, number> = { souboru: files };
  for (const [k, v] of Object.entries(counts)) if (v) n[k] = v;
  return n;
}

/** Souhrn opakovaného zpracování jako hláška na stránce výpisů. */
export function flashResults(c: Context<AppEnv>, results: ImportResult[]): void {
  const counts = emptyCounts();
  for (const result of results) tally(counts, result);
  setFlash(c, 'upload_summary', { n: summaryCounts(results.length, counts) });
}

export function statementRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/vypisy`;
    const search = searchText(c.req.query('hledat'), 'Soubor');
    const filter = {
      id: c.req.query('id') ?? '',
      stav: c.req.query('stav') ?? '',
      banka: c.req.query('banka') ?? '',
      ucet: c.req.query('ucet') ?? '',
      hledat: search.value,
    };
    const pageNo = pageNumber(c.req.query('strana'));
    const where = new Where();
    if (filter.id) where.add((p) => `s.id = ${p}`, filter.id);
    if (filter.stav === UNFINISHED) where.raw("s.status <> 'imported'");
    else if (filter.stav) where.add((p) => `s.status = ${p}`, filter.stav);
    if (filter.banka) where.add((p) => `s.bank = ${p}`, filter.banka);
    if (filter.ucet) where.add((p) => `s.account_id = ${p}`, filter.ucet);
    if (search.error) where.raw('0');
    else if (filter.hledat) where.add((p) => containsSql(['s.filename'], p), filter.hledat);
    const [rows, total, accounts, unfinishedCount] = await Promise.all([
      tenant
        .prepare(
          // Stránka se vybere dřív než ocenění: korelovaný poddotaz by jinak běžel pro všechny výpisy rodiny.
          `SELECT s.id, s.received_at, s.filename, s.bank, a.name AS account_name, s.period_from, s.period_to,
             s.status, s.error, s.balance_difference, s.account_id, s.transaction_count, s.imported_count,
             (SELECT json_group_array(json_object('value', v.value, 'currency', v.currency)) FROM valuations v
               WHERE v.tenant_id = s.tenant_id AND v.statement_id = s.id) AS valuations
           FROM (SELECT * FROM statements s
                 WHERE s.tenant_id = ?1${where.sql()}
                 ORDER BY s.status = 'imported', s.received_at DESC, s.id
                 LIMIT ${PAGE_SIZE} OFFSET ${(pageNo - 1) * PAGE_SIZE}) s
           LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
           ORDER BY s.status = 'imported', s.received_at DESC, s.id`,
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
    const form = tenant.can('transactions', 'write')
      ? `<div class="card"><form method="post" enctype="multipart/form-data" data-upload>
           <label class="dropzone">
             <span>Přetáhni výpisy v PDF, CSV nebo XLSX kamkoli na stránku nebo je vyber</span>
             <input type="file" name="file" accept=".pdf,.csv,.xlsx,application/pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" multiple required>
             <span class="muted" data-files></span>
           </label>
           ${button('Nahrát', { icon: 'upload' })}
         </form>
         <p class="muted">Větší výběr se nahraje po dávkách po ${MAX_UPLOAD_FILES} souborech. PDF – podporované banky: ${Object.values(BANKS).join(', ')}. ${infoTip('csv', 'CSV: Air Bank (původní název airbank_čísloúčtu_…), Raiffeisenbank a ČSOB. XLSX: George. CSV a XLSX exporty neobsahují zůstatky, proto u nich nelze ověřit úplnost podle zůstatku. Air Bank a RB CSV s nenulovým poplatkem použij ve formátu PDF.', 'Podporované CSV a XLSX')}</p>
         <p class="muted">Výpisy můžete do aplikace posílat i e-mailem, adresu najdete v sekci <a href="/t/${encodeURIComponent(tenant.tenantId)}/emaily">E-maily</a>.</p></div>`
      : '';
    const unfinished = unfinishedCount?.n ?? 0;
    const retry =
      unfinished && tenant.can('transactions', 'write')
        ? `<form method="post" action="/t/${encodeURIComponent(tenant.tenantId)}/vypisy/znovu" class="inline">
             ${button('Zpracovat znovu výpisy s chybou nebo ke kontrole', { variant: 'secondary', icon: 'refresh' })}
             <span class="muted">Hodí se po opravě čtečky nebo doplnění účtu.</span></form>`
        : '';
    const canWrite = tenant.can('transactions', 'write');
    const approve = (r: StatementRow) =>
      canWrite && r.status === 'needs_review' && missingAccountOf(r.error)
        ? `<div><a href="/t/${encodeURIComponent(tenant.tenantId)}/ucty/novy?vypis=${encodeURIComponent(r.id)}">Schválit účet a nahrát</a></div>`
        : canWrite &&
            r.status === 'needs_review' &&
            r.account_id &&
            r.balance_difference &&
            r.error?.startsWith(`${MISMATCH_PREFIX} (`)
          ? `<form method="post" action="/t/${encodeURIComponent(tenant.tenantId)}/vypisy/${encodeURIComponent(r.id)}/rozdil" class="inline">
               <input type="hidden" name="rozdil" value="${r.balance_difference}">
               ${button('Nahrát i přes rozdíl', { variant: 'secondary' })}
               ${infoTip(`rozdil-${r.id}`, 'Pohyby se nahrají a rozdíl zůstane u výpisu. Zůstatek z tohoto výpisu se pak nebere jako ověřený (obálky, čisté jmění, kontrola úplnosti).', 'Nahrát i přes rozdíl')}</form>`
          : '';
    const deletable = (r: StatementRow) => canWrite && r.status !== 'imported';
    const selectable = rows.results.some(deletable);
    const remove = (r: StatementRow) =>
      deletable(r)
        ? `<div class="actions">${button('Smazat výpis', {
            variant: 'reject',
            icon: 'trash',
            type: 'button',
            attrs: `data-dialog-open="smazat-vypisy" data-select-only="${escape(r.id)}" aria-haspopup="dialog"`,
          })}</div>`
        : '';
    const check = (r: StatementRow) =>
      selectable
        ? `<td class="select">${
            deletable(r)
              ? `<input type="checkbox" name="id" value="${escape(r.id)}" form="${BULK_FORM}" aria-label="Vybrat výpis ${escape(r.filename ?? r.id)}">`
              : ''
          }</td>`
        : '';
    const bulk = selectable
      ? `<div class="actions bulk-bar">${button('Smazat vybrané', {
          variant: 'reject',
          icon: 'trash',
          type: 'button',
          attrs: `data-dialog-open="smazat-vypisy" data-requires-selection="${BULK_FORM}" aria-haspopup="dialog" disabled`,
        })}<span class="muted">Vybrané: <span data-selection-count="${BULK_FORM}">0</span>. Smazat jde jen výpis, který není nahraný.</span></div>
        <dialog id="smazat-vypisy" class="modal" aria-labelledby="smazat-vypisy-title">
          <h2 id="smazat-vypisy-title">Smazat výpisy</h2>
          <p>Smazat vybrané nezpracované výpisy (<span data-selection-count="${BULK_FORM}">0</span>) i jejich uložené soubory? Nic se z nich nezapsalo, pohyby ani zůstatky se nemění. Výpisy jde později nahrát znovu.</p>
          <form id="${BULK_FORM}" method="post" action="/t/${encodeURIComponent(tenant.tenantId)}/vypisy/smazat">
            <input type="hidden" name="potvrzeno" value="1">
            <div class="actions">${button('Smazat výpisy', { variant: 'danger', icon: 'trash' })}
              ${button('Zrušit', { variant: 'secondary', attrs: 'formmethod="dialog" formnovalidate' })}</div>
          </form>
        </dialog>`
      : '';
    const table = rows.results.length
      ? `<div class="table-wrap"><table><thead><tr>${selectable ? `<th class="select"><input type="checkbox" data-select-all="${BULK_FORM}" aria-label="Vybrat všechny výpisy, které jde smazat"></th>` : ''}<th>Nahráno</th><th>Soubor</th><th>Banka</th><th>Účet</th><th>Období</th><th>Stav</th><th class="num">Nové / ve výpisu</th></tr></thead><tbody>${rows.results
          .map(
            (r) =>
              `<tr id="${escape(r.id)}">${check(r)}<td class="nowrap">${escape(formatDateTime(r.received_at))}</td><td class="wrap">${escape(r.filename ?? '')}</td>` +
              `<td>${escape(BANKS[r.bank ?? ''] ?? r.bank ?? '')}</td><td>${escape(r.account_name ?? '')}</td>` +
              `<td class="nowrap">${escape(
                [r.period_from, r.period_to]
                  .filter(Boolean)
                  .map((d) => formatDate(d))
                  .join(' – '),
              )}</td>` +
              `<td><span class="badge ${escape(r.status)}">${escape(STATUS[r.status] ?? r.status)}</span>` +
              `${r.error ? `<div class="${r.status === 'imported' ? 'muted' : 'error-text'}">${escape(r.error)}</div>` : ''}${approve(r)}${remove(r)}` +
              `${valuationText(r.valuations)}</td>` +
              `<td class="num">${r.imported_count ?? '–'} / ${r.transaction_count ?? '–'}</td></tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">Žádné výpisy.</p>';
    return c.html(
      await tenantPage(
        c,
        'Výpisy',
        `<h1>Výpisy</h1>${form}${retry}${filters}${search.error ? callout('error', `<p>${escape(search.error)}</p>`, true) : ''}${bulk}${table}${pages}`,
        `<script src="${UPLOAD_JS_URL}" defer></script>`,
      ),
      search.error ? 400 : 200,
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
    let n = summaryCounts(files.length, counts);
    let names = rejected.slice(0, 5);
    // Dávky jednoho nahrávání ze skriptu se sčítají do jedné hlášky.
    const previous = c.req.header('x-upload-batch') === 'next' ? peekFlash(c) : null;
    if (wantsJson(c) && previous?.k === 'upload_summary') {
      for (const [k, v] of Object.entries(previous.n ?? {})) n[k] = (n[k] ?? 0) + v;
      names = [...(previous.names ?? []), ...names].slice(0, 5);
    }
    n = Object.fromEntries(Object.entries(n).filter(([, v]) => v));
    setFlash(c, 'upload_summary', { n, ...(names.length ? { names } : {}) });
    if (wantsJson(c)) return c.json({ ok: true });
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy`, 303);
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
    flashResults(c, results);
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy`, 303);
  });

  app.post('/:id/rozdil', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const body = await c.req.parseBody();
    const difference = Number(body.rozdil);
    if (!Number.isSafeInteger(difference) || difference === 0) return c.text('Chybí rozdíl', 400);
    const result = await acceptStatementDifference(
      tenant,
      c.env.FILES,
      c.env.PDF_PASSWORD_KEY,
      c.get('user').id,
      c.req.param('id'),
      difference,
    );
    if (!result) {
      return c.text(
        'Výpis už nečeká na kontrolu zůstatků nebo se jeho rozdíl změnil. Načti stránku znovu.',
        409,
      );
    }
    flashResults(c, [result]);
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy`, 303);
  });

  app.post('/smazat', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/vypisy`;
    const body = await c.req.parseBody({ all: true });
    if (!confirmed(body)) {
      setFlash(c, 'confirm_required');
      return c.redirect(base, 303);
    }
    const ids = [...new Set([body.id].flat().filter((v): v is string => typeof v === 'string'))];
    if (!ids.length || ids.length > PAGE_SIZE)
      return c.text('Vyberte 1 až ' + PAGE_SIZE + ' výpisů', 400);
    const n = { smazano: 0, zpracovane: 0, nenalezene: 0 };
    for (const id of ids) {
      const result = await deleteUnprocessedStatement(tenant, c.env.FILES, c.get('user').id, id);
      if (result === 'deleted') n.smazano++;
      else if (result === 'processed') n.zpracovane++;
      else n.nenalezene++;
    }
    setFlash(c, 'statements_deleted', { n });
    return c.redirect(base, 303);
  });

  app.post('/:id/smazat', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/vypisy`;
    if (!confirmed(await c.req.parseBody())) {
      setFlash(c, 'confirm_required');
      return c.redirect(base, 303);
    }
    const result = await deleteUnprocessedStatement(
      tenant,
      c.env.FILES,
      c.get('user').id,
      c.req.param('id'),
    );
    setFlash(
      c,
      result === 'deleted'
        ? 'statement_deleted'
        : result === 'processed'
          ? 'statement_processed'
          : 'statement_not_found',
    );
    return c.redirect(base, 303);
  });

  // Příjem e-mailem se přestěhoval na /emaily (RFIN-59): GET přesměruje s dotazem, POST ze starého
  // otevřeného formuláře zachová metodu i tělo (307), oprávnění ověří cílová routa.
  const moved = (c: Context<AppEnv>) => {
    const url = new URL(c.req.url);
    const rest = url.pathname.replace(/^\/t\/[^/]+\/vypisy\/email/, '');
    const target = `/t/${encodeURIComponent(c.get('tenant').tenantId)}/emaily${rest}${url.search}`;
    return c.redirect(target, ['GET', 'HEAD'].includes(c.req.method) ? 303 : 307);
  };
  app.all('/email', moved);
  app.all('/email/*', moved);

  return app;
}
