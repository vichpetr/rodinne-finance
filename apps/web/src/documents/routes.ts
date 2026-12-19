import { filterSubmit } from '../filter-panel';
import { documentMemory, MEMORY_BUSY } from './memory';
import { peekFlash, setFlash, wantsJson } from '../flash';
import { UPLOAD_JS_URL } from '../upload-script';
import { button, iconButton, infoTip, linkButton, pageHeader, sectionCard } from '../ui';
import { icon } from '../icons';
import { Hono } from 'hono';
import { escape, page, formatDate, tenantPage } from '../layout';
import { formatMinorAmount } from '../change-routes';
import { addDays } from '../review/coverage';
import { ToolError } from '../mcp/tools';
import type { AppEnv } from '../types';
import { proposeDocuments } from './domain';
import { boundedBody, FILE_LIMIT, hash, PART_SIZE } from './files';
import { createGrant, documentItems, download, listDocuments, missingDocuments } from './read';
import { decimalToMinor, type PaymentKind } from './facts';
import {
  intakeDetail,
  intakeOriginal,
  listIntakes,
  MATCH_FILTERS,
  NEEDS_REVIEW_SQL,
  registerFacts,
  revertAutoLink,
  selectableTransactions,
  STATUS_LABELS,
  suggestTransactions,
  WINDOW_AFTER,
  WINDOW_BEFORE,
} from './matching';
import { finalizeUpload, putPart, startUpload } from './upload';
import { aiConfig, aiEnabled, readRow, requestRead, type AiRead } from './ai';
import {
  aiRoutes,
  aiSettings,
  factsPrefill,
  readStatus,
  readSummary,
  type FactsPrefill,
} from './ai-routes';
import { vatRoutes } from './vat-routes';
import { BASIS_LABELS, ENDING_DAYS, listWarranties } from './warranties';
const safeOffset = (v: string | undefined) => {
  const n = Number(v ?? 0);
  return Number.isInteger(n) && n >= 0 && n <= 10000 ? n : 0;
};
const EXPIRY = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Prague',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function formatDocumentExpiry(value: string): string {
  const t = Date.parse(value);
  if (Number.isNaN(t)) return value;
  const p = Object.fromEntries(EXPIRY.formatToParts(t).map((x) => [x.type, x.value]));
  return `${p.day}. ${p.month}. ${p.year} ${p.hour}:${p.minute}:${p.second}`;
}
const scrollText = (value: string, label: string) =>
  `<div class="document-cell-content" role="region" aria-label="${escape(label)}" tabindex="0">${escape(value)}</div>`;
const KIND_LABELS: Record<string, string> = {
  full: 'Plná úhrada',
  partial: 'Dílčí platba',
  summary: 'Souhrnná platba (zálohy)',
  refund: 'Refundace / opravný doklad',
};
const SOURCE_LABELS: Record<string, string> = {
  isdoc: 'příloha ISDOC',
  spd: 'platební řetězec SPD v textu PDF',
  ui: 'ručně zadané vlastníkem',
  mcp: 'zadané přes MCP',
  email: 'e-mail rodiny',
};
function factsForm(base: string, uploadId: string, prefill?: FactsPrefill | null): string {
  const v = (key: keyof FactsPrefill) => (prefill ? escape(prefill[key]) : '');
  return `<details${prefill ? ' open' : ''}><summary>Zadat údaje k párování</summary>${prefill ? '<p class="muted">Předvyplněno z čtení přes AI. Zkontrolujte údaje s originálem, než je uložíte.</p>' : ''}<form class="stack" method="post" action="${base}/udaje"><input type="hidden" name="uploadId" value="${escape(uploadId)}"><label>Částka k úhradě<input name="amount" inputmode="decimal" required maxlength="20" placeholder="1 234,50" value="${v('amount')}"></label><label>Měna<input name="currency" required maxlength="3" value="${prefill ? v('currency') : 'CZK'}" pattern="[A-Z]{3}"></label><label>Datum dokladu (vystavení či splatnost)<input type="date" name="date" required value="${v('date')}"></label><label>Variabilní symbol (nepovinný)<input name="vs" inputmode="numeric" maxlength="10" pattern="[0-9]{1,10}" value="${v('vs')}"></label><label>Druh platby<select name="paymentKind">${Object.entries(
    KIND_LABELS,
  )
    .map(([k, v]) => `<option value="${k}">${escape(v)}</option>`)
    .join(
      '',
    )}</select></label>${button('Uložit údaje a vyhledat platbu', { icon: 'search' })}</form><p class="muted">Vazba vznikne až po vašem potvrzení konkrétní sady.</p></details>`;
}
const amountText = (amount: unknown, currency: unknown) =>
  typeof amount === 'number' && typeof currency === 'string'
    ? formatMinorAmount(amount, currency)
    : 'neuvedeno';
const ITEM_KINDS: Record<string, string> = {
  item: 'položka',
  discount: 'sleva',
  tip: 'spropitné',
  delivery: 'doprava',
  fee: 'poplatek',
  deposit: 'záloha na obal',
};
/** Tabulka položek dokladu; neznámé DPH je „neuvedeno“, nikdy nula. */
export function itemsTable(
  items: {
    name: string;
    quantity: string | null;
    unit: string | null;
    total: number;
    currency: string;
    vatRate: string | null;
    vatAmount: number | null;
    kind: string;
  }[],
): string {
  const rows = items
    .map(
      (i, n) =>
        `<tr><td>${n + 1}</td><td class="document-text">${escape(i.name)}</td><td>${i.quantity ? escape(`${i.quantity.replace('.', ',')}${i.unit ? ' ' + i.unit : ''}`) : '–'}</td><td>${escape(ITEM_KINDS[i.kind] ?? i.kind)}</td><td>${i.vatRate !== null ? escape(i.vatRate.replace('.', ',') + ' %') : 'neuvedeno'}</td><td class="num">${i.vatAmount !== null ? escape(formatMinorAmount(i.vatAmount, i.currency)) : 'neuvedeno'}</td><td class="num">${escape(formatMinorAmount(i.total, i.currency))}</td></tr>`,
    )
    .join('');
  const sums = new Map<string, number>();
  for (const i of items) sums.set(i.currency, (sums.get(i.currency) ?? 0) + i.total);
  return `<div class="table-wrap" role="region" aria-label="Položky dokladu" tabindex="0"><table><thead><tr><th>#</th><th>Název</th><th>Množství</th><th>Druh</th><th>Sazba DPH</th><th>DPH</th><th>Částka s DPH</th></tr></thead><tbody>${rows}</tbody><tfoot>${[...sums].map(([cur, sum]) => `<tr><th colspan="6">Součet položek</th><td class="num">${escape(formatMinorAmount(sum, cur))}</td></tr>`).join('')}</tfoot></table></div>`;
}
const form = async (c: { req: { raw: Request } }, limit = 4096) =>
  new URLSearchParams(new TextDecoder().decode(await boundedBody(c.req.raw, limit)));
/** Bez skriptu jde vybrat víc souborů najednou, dohromady do limitu jednoho požadavku. */
const FORM_FILES = 20;
export function documentRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('documents', 'read');
    await next();
  });
  app.onError((e, c) => {
    if (e instanceof ToolError)
      return c.html(
        page(
          'Doklady',
          `<h1>Doklady</h1><p>${escape(e.message)}</p><p><a href="/t/${encodeURIComponent(c.get('tenant').tenantId)}/doklady">Zpět na doklady</a></p>`,
        ),
        409,
      );
    throw e;
  });
  app.get('/', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`,
      owner = scope.membership.role === 'owner',
      txRead = scope.can('transactions', 'read'),
      userId = c.get('user').id;
    const args = {
      limit: 25,
      offset: safeOffset(c.req.query('offset')),
      search: c.req.query('search')?.slice(0, 100),
    };
    const result = await listDocuments(scope, args);
    // Pohyby u spárovaných dokladů jen pro čtenáře pohybů; doklady bez práva pohybů ID pohybu nemají.
    const linkedTx = new Map<
      string,
      { booked_at: string; amount: number; currency: string; counterparty_name: string | null }
    >();
    const txIds = result.items.map((r) => r.transactionId).filter((v) => typeof v === 'string');
    if (txRead && txIds.length) {
      const found = await scope
        .prepare(
          'SELECT t.id,t.booked_at,t.amount,t.currency,CASE WHEN length(t.counterparty_name)<=1000 THEN t.counterparty_name ELSE NULL END AS counterparty_name FROM json_each(?2) j CROSS JOIN transactions t WHERE t.tenant_id=?1 AND t.id=j.value',
          JSON.stringify(txIds),
        )
        .all<{
          id: string;
          booked_at: string;
          amount: number;
          currency: string;
          counterparty_name: string | null;
        }>();
      for (const t of found.results) linkedTx.set(t.id, t);
    }
    const rows = result.items
      .map((row) => {
        const t = typeof row.transactionId === 'string' ? linkedTx.get(row.transactionId) : null;
        const items = Number(row.itemCount);
        return `<tr><td class="document-text">${scrollText(String(row.name), 'Název dokladu')}<span class="muted doc-meta">${escape(String(row.mime))} · ${Number(row.size).toLocaleString('cs-CZ')} B</span></td>${txRead ? `<td>${t ? `<span class="doc-tx-date">${escape(formatDate(t.booked_at))}</span> <strong class="num">${escape(formatMinorAmount(t.amount, t.currency))}</strong><br><span class="muted">${escape(t.counterparty_name ?? 'neuvedená protistrana')}</span>` : '–'}</td>` : ''}<td>${items ? `<a href="${base}/polozky/${encodeURIComponent(String(row.documentId))}">${items} položek</a>` : '<span class="muted">–</span>'}</td><td><div class="doc-actions"><form method="post" action="${base}/odkaz"><input type="hidden" name="linkId" value="${escape(String(row.linkId))}">${iconButton('Získat krátký odkaz ke stažení', 'download')}</form>${owner ? `<form method="post" action="${base}/navrh"><input type="hidden" name="kind" value="unlink_document"><input type="hidden" name="linkId" value="${escape(String(row.linkId))}">${iconButton('Navrhnout odebrání vazby', 'unlink', { variant: 'reject' })}</form>` : ''}</div></td></tr>`;
      })
      .join('');
    const cols = txRead ? 4 : 3;
    const searchForm = `<form class="filter-bar doc-search" method="get" action="${base}" role="search" data-autosubmit><label class="tx-search">${icon('search', 16)}<input id="doc-hledat" type="search" name="search" maxlength="100" placeholder="Hledat podle názvu…" aria-label="Hledat doklad podle názvu" value="${escape(args.search ?? '')}"></label></form>`;
    const list = sectionCard(
      'doc-sparovane',
      'Spárované doklady',
      `${searchForm}<div class="table-wrap doc-list" role="region" aria-label="Schválené přílohy" tabindex="0"><table class="doc-linked"><thead><tr><th>Doklad</th>${txRead ? '<th class="doc-col-tx">Pohyb</th>' : ''}<th class="doc-col-items">Položky</th><th><span class="sr-only">Akce</span></th></tr></thead><tbody>${rows || `<tr><td colspan="${cols}" class="muted">${args.search ? 'Hledání nenašlo žádný doklad.' : 'Zatím žádné schválené přílohy.'}</td></tr>`}</tbody></table></div>${result.nextOffset !== null ? `<p><a href="${base}?${new URLSearchParams({ offset: String(result.nextOffset), search: args.search ?? '' })}">Další doklady</a></p>` : ''}${result.offsetLimitReached ? '<p>Zúžte název a začněte od první stránky.</p>' : ''}`,
      `<span class="muted">${infoTip('doklady', 'Jen schválené aktivní přílohy. Odebrání vazby ponechá originál pro audit a vrácení. Krátký odkaz vyžaduje současný přístup a přihlášení stejného uživatele.', 'Nápověda k dokladům')}</span>`,
    );
    const actions = `${owner ? linkButton('Podklad k DPH', `${base}/dph`, { variant: 'secondary' }) : ''}${owner ? linkButton('Nahrát doklad', '#nahrat', { icon: 'upload' }) : ''}`;
    const header = pageHeader(
      'Doklady',
      'Faktury, účtenky a smlouvy navázané na pohyby · originály se nemažou',
      actions,
    );
    if (!owner) {
      const chips = `<nav class="chip-filter doc-tabs" aria-label="Doklady">${txRead ? `<a href="${base}/chybejici">Platby bez dokladu</a>` : ''}<a href="${base}/zaruky">Záruky</a></nav>`;
      return c.html(
        await tenantPage(c, 'Doklady', `<div class="documents">${header}${chips}${list}</div>`),
      );
    }
    // Vlastní nahrání, která ještě nejsou schváleným dokladem s aktivní vazbou; propadlá nedokončená se nenabízejí.
    const PENDING = `u.tenant_id=?1 AND u.user_id=?2 AND u.connection_id IS NULL AND u.origin='user'
      AND (u.state<>'uploading' OR u.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      AND NOT EXISTS(SELECT 1 FROM documents d JOIN document_links l ON l.tenant_id=d.tenant_id AND l.document_id=d.id AND l.active=1 WHERE d.tenant_id=u.tenant_id AND d.sha256=u.expected_hash)`;
    const recent = await scope
      .prepare(
        `SELECT u.id,u.name,u.state,i.id IS NOT NULL AS intake,i.amount AS intake_amount,i.currency AS intake_currency,i.document_date AS intake_date,i.vs AS intake_vs,r.status AS ai_status,r.result AS ai_result,r.error AS ai_error FROM document_uploads u LEFT JOIN document_intakes i ON i.tenant_id=u.tenant_id AND i.sha256=u.expected_hash LEFT JOIN document_ai_reads r ON r.tenant_id=u.tenant_id AND r.sha256=u.expected_hash AND u.state='verified' WHERE ${PENDING} ORDER BY u.created_at DESC LIMIT 30`,
        userId,
      )
      .all<{
        id: string;
        name: string;
        state: string;
        intake: number;
        intake_amount: number | null;
        intake_currency: string | null;
        intake_date: string | null;
        intake_vs: string | null;
        ai_status: 'pending' | 'running' | 'done' | 'failed' | null;
        ai_result: string | null;
        ai_error: string | null;
      }>();
    const counts = await scope
      .prepare(
        `SELECT (SELECT count(*) FROM document_uploads u WHERE ${PENDING} AND u.state='verified') AS pending,
          (SELECT count(*) FROM document_links l WHERE l.tenant_id=?1 AND l.active=1) AS linked,
          ${txRead ? `(SELECT count(*) FROM document_intakes i WHERE i.tenant_id=?1 AND ${NEEDS_REVIEW_SQL}) AS review,(SELECT count(*) FROM document_intakes i WHERE i.tenant_id=?1 AND i.status IN ('pending','waiting')) AS waiting` : 'NULL AS review,NULL AS waiting'}`,
        userId,
      )
      .first<{ pending: number; linked: number; review: number | null; waiting: number | null }>();
    const aiOn = !!aiConfig(c.env) && (await aiEnabled(scope));
    const aiOf = (u: (typeof recent.results)[number]) =>
      u.ai_status === 'done' && u.ai_result ? (JSON.parse(u.ai_result) as AiRead) : null;
    const tx = await scope
      .prepare(
        'SELECT t.id,t.booked_at,t.amount,t.currency,CASE WHEN length(t.counterparty_name)<=1000 THEN t.counterparty_name ELSE NULL END AS counterparty_name FROM transactions t WHERE t.tenant_id=?1 ORDER BY t.booked_at DESC,t.id LIMIT 50',
      )
      .all<{
        id: string;
        booked_at: string;
        amount: number;
        currency: string;
        counterparty_name: string | null;
      }>();
    const option = (
      t: {
        id: string;
        bookedAt: string;
        amountMinor: number;
        currency: string;
        counterpartyName: string | null;
      },
      selected = false,
    ) =>
      `<option value="${escape(t.id)}"${selected ? ' selected' : ''}>${escape(`${formatDate(t.bookedAt)} · ${formatMinorAmount(t.amountMinor, t.currency)} · ${t.counterpartyName ?? 'neuvedená protistrana'}`)}</option>`;
    const options = tx.results
      .map((t) =>
        option({
          id: t.id,
          bookedAt: t.booked_at,
          amountMinor: t.amount,
          currency: t.currency,
          counterpartyName: t.counterparty_name,
        }),
      )
      .join('');
    // Údaje k nabídce pohybů: uložené údaje dokladu mají přednost před přečtením přes AI.
    const factsOf = (u: (typeof recent.results)[number]) => {
      if (u.intake_amount !== null && u.intake_currency && u.intake_date)
        return {
          amountMinor: u.intake_amount,
          currency: u.intake_currency,
          date: u.intake_date,
          vs: u.intake_vs,
        };
      const a = aiOf(u),
        date = a?.taxableDate ?? a?.issueDate;
      return a?.totalMinor && a.currency && date
        ? { amountMinor: a.totalMinor, currency: a.currency, date, vs: a.vs }
        : null;
    };
    const cards: string[] = [];
    for (const u of recent.results) {
      const facts = u.state === 'verified' ? factsOf(u) : null;
      const read = aiOf(u);
      const state =
        u.state === 'verified'
          ? '<span class="badge">čeká na vazbu</span>'
          : u.state === 'finalizing'
            ? '<span class="badge">ověřuje se</span>'
            : '<span class="badge doc-warn">nedokončeno</span>';
      let body = '';
      if (u.state === 'verified') {
        const found = facts ? await suggestTransactions(scope, facts) : [];
        const select = found.length
          ? `<label>Pohyb<select name="transactionId"><optgroup label="Odpovídá částkou a datem dokladu">${found.map((t, i) => option(t, i === 0)).join('')}</optgroup><optgroup label="Posledních 50 pohybů">${options}</optgroup></select></label>`
          : `${facts ? `<p class="muted">Pohyb se stejnou částkou v ${escape(facts.currency)} od ${escape(formatDate(addDays(facts.date, -WINDOW_BEFORE)))} do ${escape(formatDate(addDays(facts.date, WINDOW_AFTER)))} bez jiného dokladu jsem nenašel.</p>` : ''}<label>Pohyb (posledních 50; jiné ID lze zadat přes MCP)<select name="transactionId">${options}</select></label>`;
        body = `${facts ? `<p class="doc-facts"><strong class="num">${escape(formatMinorAmount(facts.amountMinor, facts.currency))}</strong> · ${escape(formatDate(facts.date))}${facts.vs ? ` · VS ${escape(facts.vs)}` : ''}</p>` : ''}${read ? `<p class="muted">Přečteno přes AI: ${readSummary(read)}</p>` : readStatus(base, u.id, u.ai_status ? { status: u.ai_status, error: u.ai_error } : null, aiOn)}<form class="stack" method="post" action="${base}/navrh"><input type="hidden" name="kind" value="link_document"><input type="hidden" name="uploadId" value="${escape(u.id)}">${select}${button('Navrhnout vazbu', { icon: 'link' })}</form>${u.intake ? '' : factsForm(base, u.id, read ? factsPrefill(read) : null)}`;
      }
      cards.push(
        `<li class="doc-pending"><div class="doc-pending-head"><span class="document-text doc-name">${icon('docs', 16)} ${escape(u.name)}</span>${state}</div>${body}</li>`,
      );
    }
    const n = (v: number | null | undefined) => Number(v ?? 0);
    const chip = (text: string, href: string, count: number | null) =>
      `<a href="${href}">${escape(text)}${count !== null ? ` <span class="chip-count">${count}</span>` : ''}</a>`;
    const chips = `<nav class="chip-filter doc-tabs" aria-label="Doklady">${chip('Ke spárování', '#ke-sparovani', n(counts?.pending))}${chip('Spárované', '#doc-sparovane', n(counts?.linked))}${txRead ? chip('Ke kontrole', `${base}/parovani`, n(counts?.review)) + chip('Čeká na platbu', `${base}/parovani?filtr=ceka`, n(counts?.waiting)) + chip('Platby bez dokladu', `${base}/chybejici`, null) : ''}${chip('Záruky', `${base}/zaruky`, null)}</nav>`;
    const uploadCard = `<section class="card doc-upload" id="nahrat" aria-labelledby="doc-nahrat"><h2 id="doc-nahrat" class="sr-only">Nahrát doklad</h2><form method="post" enctype="multipart/form-data" action="${base}/nahrat" data-upload data-upload-files="1" data-upload-ext="pdf,png,jpg,jpeg" data-upload-continue><label class="dropzone doc-drop">${icon('upload', 20)}<span><strong>Přetáhněte doklady kamkoli na stránku</strong> nebo jich vyberte víc najednou</span><span class="muted">PDF, PNG nebo fotka JPEG do 10 MiB. ${aiOn ? 'Čtení přes AI předvyplní částku a datum, vazba' : 'Vazba'} vznikne až po vašem potvrzení. ${infoTip('doklady-format', 'Na telefonu můžete účtenku rovnou vyfotit; fotku z iPhonu ve formátu HEIC telefon při nahrání sám převede na JPEG. PDF bez anotací, formulářů, příloh a aktivních prvků; PNG bez metadat, 8 bitů, do 4 milionů pixelů; JPEG do 50 milionů pixelů. Soubory se vždy stahují jako příloha. Upload ještě nezveřejní dokument ani vazbu.', 'Podporované soubory')}</span><input type="file" name="file" accept="application/pdf,image/png,image/jpeg" multiple required><span class="muted" data-files></span></label>${button('Nahrát a ověřit', { icon: 'upload' })}</form></section>`;
    const reviewNote =
      txRead && n(counts?.review)
        ? `<p class="doc-review-note">${icon('warning', 16)} Doklady z e-mailu čekají na rozhodnutí: ${n(counts?.review)}. ${linkButton('Otevřít párování', `${base}/parovani`, { variant: 'secondary', icon: 'link' })}</p>`
        : '';
    const pending = sectionCard(
      'ke-sparovani',
      `Ke spárování <span class="chip-count">${n(counts?.pending)}</span>`,
      `${reviewNote}${cards.length ? `<ul class="doc-pending-list">${cards.join('')}</ul>` : '<p class="muted">Všechny vaše nahrané doklady jsou spárované. Nový doklad nahrajete výše.</p>'}`,
      txRead ? `<a href="${base}/parovani">Párování dokladů z e-mailu</a>` : '',
    );
    const more = `<details class="card doc-more"><summary>Očekávané doklady a čtení přes AI</summary><div class="doc-more-grid"><section class="card"><h2>Očekávaný doklad</h2><p>Pouze výslovně označené pohyby se objeví mezi chybějícími doklady.</p><form class="stack" method="post" action="${base}/navrh"><input type="hidden" name="kind" value="expect_document"><label>Pohyb<select name="transactionId">${options}</select></label><label>Očekávání<select name="expected"><option value="1">Doklad je očekáván</option><option value="0">Doklad není očekáván</option></select></label><label>Poznámka<input name="note" maxlength="1000"></label>${button('Navrhnout očekávání', { icon: 'plus' })}</form></section>${aiSettings(base, !!aiConfig(c.env), aiOn)}</div></details>`;
    return c.html(
      await tenantPage(
        c,
        'Doklady',
        `<div class="documents">${header}${chips}${uploadCard}${pending}${list}${more}</div>`,
        `<script src="${UPLOAD_JS_URL}" defer></script>`,
      ),
    );
  });
  app.get('/polozky/:id', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`,
      d = await documentItems(scope, c.req.param('id'));
    const items = d.items.map((i) => ({ ...i, total: i.totalMinor, vatAmount: i.vatAmountMinor }));
    const origin = [...new Set(d.items.map((i) => SOURCE_LABELS[i.source] ?? i.source))].join(', ');
    let aiItems = '';
    if (!d.items.length && scope.membership.role === 'owner') {
      const doc = await scope
        .prepare('SELECT sha256 FROM documents WHERE tenant_id=?1 AND id=?2', c.req.param('id'))
        .first<{ sha256: string }>();
      const read = doc ? (await readRow(scope, doc.sha256))?.result : null;
      if (read?.items.length && read.currency)
        aiItems = `<h3>Položky přečtené přes AI</h3><p class="muted">${read.itemsComplete ? 'Součet položek sedí na celkovou částku dokladu.' : 'Součet položek nesedí na celkovou částku dokladu, zkontrolujte je.'} Uložit je můžete jen jako návrh, který potvrdíte v náhledu změn.</p>${itemsTable(read.items.map((i) => ({ ...i, unit: null, total: i.totalMinor, vatAmount: null, currency: read.currency! })))}<form method="post" action="${base}/ai/polozky"><input type="hidden" name="documentId" value="${escape(c.req.param('id'))}">${button('Navrhnout tyto položky', { icon: 'plus' })}</form>`;
    }
    return c.html(
      await tenantPage(
        c,
        'Položky dokladu',
        `<div class="documents"><h1>Položky dokladu</h1><p><a href="${base}">← Doklady</a></p><section class="card"><h2 class="document-text">${escape(d.name)}</h2>${items.length ? `<p class="muted">Původ položek: ${escape(origin)}. Částky jsou včetně DPH, sleva je záporná.</p>${itemsTable(items)}` : '<p>Doklad zatím nemá položky. Položky z faktury ISDOC se převezmou s potvrzeným párováním, jiné lze navrhnout přes MCP.</p>'}${aiItems}</section></div>`,
      ),
    );
  });
  app.get('/zaruky', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`,
      owner = scope.membership.role === 'owner';
    const filter =
      (['active', 'ending', 'all'] as const).find((f) => f === c.req.query('filtr')) ?? 'active';
    const args = { limit: 50, offset: safeOffset(c.req.query('offset')), filter };
    const result = await listWarranties(scope, args);
    const STATE: Record<string, string> = {
      active: 'platí',
      ending: 'končí brzy',
      expired: 'skončila',
    };
    const rows = result.items
      .map(
        (w) =>
          `<tr><td class="document-text">${escape(w.name)}${w.itemName ? `<br><span class="muted">položka ${w.itemPosition}: ${escape(w.itemName)}</span>` : ''}</td><td class="document-text">${escape(w.documentName)}</td><td>${escape(formatDate(w.startsOn))}</td><td><strong>${escape(formatDate(w.endsOn))}</strong> (${STATE[w.state]})</td><td>${escape(BASIS_LABELS[w.basis])}${w.note ? `<br><span class="muted">${escape(w.note)}</span>` : ''}</td><td>${owner ? `<form method="post" action="${base}/navrh"><input type="hidden" name="kind" value="remove_document_warranty"><input type="hidden" name="warrantyId" value="${escape(w.id)}">${button('Navrhnout odebrání', { variant: 'reject', icon: 'close' })}</form>` : ''}</td></tr>`,
      )
      .join('');
    let form = '';
    if (owner) {
      const search = c.req.query('doklad')?.trim().slice(0, 100) || null;
      // SQLite lower() zná jen ASCII, hledání v názvu proto běží tady nad posledními 1000 doklady.
      const recent = await scope
        .prepare(
          `SELECT d.id AS documentId,d.name FROM documents d WHERE d.tenant_id=?1
            AND EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=d.tenant_id AND l.document_id=d.id AND l.active=1)
           ORDER BY d.rowid DESC LIMIT 1000`,
        )
        .all<{ documentId: string; name: string }>();
      const needle = search?.toLocaleLowerCase('cs');
      const docs = {
        results: recent.results
          .filter((d) => !needle || d.name.toLocaleLowerCase('cs').includes(needle))
          .slice(0, 100),
      };
      const options = docs.results
        .map(
          (d) =>
            `<option value="${escape(String(d.documentId))}">${escape(String(d.name))}</option>`,
        )
        .join('');
      form = options
        ? `<section class="card"><h2>Přidat záruku</h2><form class="filter-bar" data-autosubmit method="get"><input type="hidden" name="filtr" value="${filter}"><label>Najít doklad podle názvu <input type="search" name="doklad" maxlength="100" value="${escape(search ?? '')}"></label>${filterSubmit('Hledat')}</form><p class="muted">Nabízí se 100 naposledy schválených dokladů odpovídajících hledání.</p><p class="muted">U spotřebitelské koupě lze vadu vytknout do dvou let od převzetí (§ 2165 odst. 1 občanského zákoníku, u použité věci lze dobu smluvně zkrátit až na rok). Bez vyplněného konce navrhne aplikace u zákonné doby 24 měsíců od převzetí; konec vždy potvrzujete ve schválení.</p><form class="stack" method="post" action="${base}/navrh"><input type="hidden" name="kind" value="set_document_warranty"><label>Doklad<select name="documentId" required>${options}</select></label><label>Položka dokladu (pořadí, nepovinné)<input name="itemPosition" inputmode="numeric" pattern="[0-9]{1,3}"></label><label>Název věci<input name="name" maxlength="200" required></label><label>Převzato dne<input type="date" name="startsOn" required></label><label>Záruka do (nepovinné)<input type="date" name="endsOn"></label><label>Druh<select name="basis">${(Object.keys(BASIS_LABELS) as (keyof typeof BASIS_LABELS)[]).map((b) => `<option value="${b}">${escape(BASIS_LABELS[b])}</option>`).join('')}</select></label><label>Poznámka<input name="note" maxlength="1000"></label>${button('Navrhnout záruku', { icon: 'plus' })}</form></section>`
        : `<p class="muted">${search ? 'Hledání nenašlo žádný doklad se schválenou vazbou.' : 'Záruku lze přidat jen k dokladu se schválenou vazbou.'}</p>`;
    }
    const tabs = (['active', 'ending', 'all'] as const)
      .map((f) =>
        f === filter
          ? `<strong>${{ active: 'Platné', ending: `Končí do ${ENDING_DAYS} dnů`, all: 'Všechny' }[f]}</strong>`
          : `<a href="${base}/zaruky?filtr=${f}">${{ active: 'Platné', ending: `Končí do ${ENDING_DAYS} dnů`, all: 'Všechny' }[f]}</a>`,
      )
      .join(' · ');
    return c.html(
      await tenantPage(
        c,
        'Záruky',
        `<div class="documents"><h1>Záruky</h1><p><a href="${base}">← Doklady</a></p><p>${tabs}</p><div class="table-wrap" role="region" aria-label="Záruky" tabindex="0"><table><thead><tr><th>Věc</th><th>Doklad</th><th>Od</th><th>Do</th><th>Druh</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">Žádné záruky.</td></tr>'}</tbody></table></div>${result.nextOffset !== null ? `<a href="${base}/zaruky?${new URLSearchParams({ filtr: filter, offset: String(result.nextOffset) })}">Další</a>` : ''}${form}</div>`,
      ),
    );
  });
  app.get('/chybejici', async (c) => {
    const scope = c.get('tenant'),
      args = {
        limit: 25,
        offset: safeOffset(c.req.query('offset')),
        from: c.req.query('from'),
        to: c.req.query('to'),
        accountId: c.req.query('accountId'),
        missingOnly: c.req.query('vse') !== '1',
      };
    const r = await missingDocuments(scope, args),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`;
    return c.html(
      await tenantPage(
        c,
        'Chybějící doklady',
        `<div class="documents"><h1>Očekávané doklady ${infoTip('ocekavane', 'Výslovná očekávání, nikoli odhad z názvu nebo každá platba bez souboru. Vazba nepotvrzuje účetní správnost dokladu.', 'Nápověda k očekávaným dokladům')}</h1><p><a href="${base}">← Doklady</a></p><form class="filter-bar" data-autosubmit method="get"><label>Od <input type="date" name="from" value="${escape(args.from ?? '')}"></label><label>Do <input type="date" name="to" value="${escape(args.to ?? '')}"></label><label class="check"><input type="checkbox" name="vse" value="1" ${args.missingOnly ? '' : 'checked'}><span>I doložené</span></label>${filterSubmit('Filtrovat')}</form><p class="muted">Tabulku lze posouvat vodorovně, také klávesnicí po zaměření.</p><div class="table-wrap" role="region" aria-label="Očekávané doklady" tabindex="0"><table class="document-missing"><thead><tr><th>Pohyb</th><th>Částka</th><th>Očekávání</th><th>Stav</th></tr></thead><tbody>${r.items.map((t) => `<tr><td class="document-text">${scrollText([formatDate(String(t.bookedAt)), String(t.accountName ?? ''), String(t.counterpartyName ?? '')].join('\n'), 'Podklady pohybu')}</td><td class="num">${escape(formatMinorAmount(t.amountMinor as number, String(t.currency)))}</td><td class="document-text">${scrollText(String(t.note), 'Poznámka k očekávání')}</td><td>${t.documentCount ? 'Doloženo' : 'Doklad chybí'}</td></tr>`).join('') || '<tr><td colspan="4">Žádné odpovídající očekávání.</td></tr>'}</tbody></table></div>${r.nextOffset !== null ? `<a href="?${new URLSearchParams({ ...Object.fromEntries(Object.entries(c.req.query()).filter(([k]) => k !== 'offset')), offset: String(r.nextOffset) })}">Další</a>` : ''}${r.offsetLimitReached ? '<p>Zúžte období nebo účet a začněte znovu.</p>' : ''}</div>`,
      ),
    );
  });
  app.post('/nahrat', async (c) => {
    const json = wantsJson(c);
    try {
      return await documentMemory(async (ticket) => {
        const scope = c.get('tenant');
        scope.require('documents', 'write');
        const bytes = await boundedBody(c.req.raw, FILE_LIMIT + 16384);
        let form: FormData;
        try {
          form = await new Request('https://upload.invalid', {
            method: 'POST',
            headers: { 'content-type': c.req.header('content-type') ?? '' },
            body: bytes,
          }).formData();
        } catch {
          throw new ToolError('Neplatný formulář souboru.');
        }
        const files = form.getAll('file');
        if (
          !files.length ||
          files.length > FORM_FILES ||
          files.some((f) => !(f instanceof File)) ||
          [...form.keys()].some((k) => k !== 'file')
        )
          throw new ToolError(`Vyberte 1 až ${FORM_FILES} souborů, dohromady nejvýše 10 MiB.`);
        const actor = { userId: c.get('user').id };
        const rejected: string[] = [];
        let uploaded = 0;
        for (const f of files as File[]) {
          try {
            const data = new Uint8Array(await f.arrayBuffer());
            const u = await startUpload(scope, actor, {
              clientUploadId: crypto.randomUUID(),
              name: f.name,
              size: data.length,
              sha256: await hash(data),
            });
            for (let i = 0; i < Math.ceil(data.length / PART_SIZE); i++) {
              const part = data.slice(i * PART_SIZE, (i + 1) * PART_SIZE);
              await putPart(
                scope,
                c.env.FILES,
                actor,
                { uploadId: u.uploadId, part: i, sha256: await hash(part) },
                part,
              );
            }
            await finalizeUpload(scope, c.env.FILES, actor, u.uploadId, ticket);
            if (aiConfig(c.env) && (await aiEnabled(scope)))
              await requestRead(scope, actor.userId, await hash(data));
            uploaded++;
          } catch (e) {
            // Jediný soubor z formuláře bez skriptu dostane důvod rovnou na chybové stránce.
            if (!(e instanceof ToolError) || (files.length === 1 && !json)) throw e;
            rejected.push(f.name.slice(0, 60));
          }
        }
        const n = { nahrano: uploaded, odmitnuto: rejected.length };
        let names = rejected;
        // Soubory jednoho nahrávání ze skriptu se sčítají do jedné hlášky.
        const previous = c.req.header('x-upload-batch') === 'next' ? peekFlash(c) : null;
        if (json && previous?.k === 'documents_uploaded') {
          n.nahrano += previous.n?.nahrano ?? 0;
          n.odmitnuto += previous.n?.odmitnuto ?? 0;
          names = [...(previous.names ?? []), ...names];
        }
        setFlash(c, 'documents_uploaded', {
          n,
          ...(names.length ? { names: names.slice(0, 5) } : {}),
        });
        if (json) return c.json({ ok: true });
        return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/doklady`, 303);
      });
    } catch (e) {
      if (json && e instanceof ToolError && e.message === MEMORY_BUSY)
        return c.json({ ok: false, retry: true }, 503);
      throw e;
    }
  });
  app.post('/navrh', async (c) => {
    const bytes = await boundedBody(c.req.raw, 8192),
      data = new URLSearchParams(new TextDecoder().decode(bytes));
    let op: object;
    switch (data.get('kind')) {
      case 'link_document':
        op = {
          kind: 'link_document',
          uploadId: data.get('uploadId'),
          transactionId: data.get('transactionId'),
        };
        break;
      case 'unlink_document':
        op = { kind: 'unlink_document', linkId: data.get('linkId') };
        break;
      case 'expect_document':
        op = {
          kind: 'expect_document',
          transactionId: data.get('transactionId'),
          expected: data.get('expected') === '1',
          note: data.get('note') ?? '',
        };
        break;
      case 'set_document_warranty': {
        const position = data.get('itemPosition')?.trim();
        const endsOn = data.get('endsOn')?.trim();
        op = {
          kind: 'set_document_warranty',
          documentId: data.get('documentId'),
          ...(position ? { itemPosition: Number(position) } : {}),
          name: data.get('name') ?? '',
          startsOn: data.get('startsOn') ?? '',
          ...(endsOn ? { endsOn } : {}),
          basis: data.get('basis'),
          ...(data.get('note')?.trim() ? { note: data.get('note')!.trim() } : {}),
        };
        break;
      }
      case 'remove_document_warranty':
        op = { kind: 'remove_document_warranty', warrantyId: data.get('warrantyId') };
        break;
      default:
        throw new ToolError('Neplatná operace.');
    }
    const id = await proposeDocuments(
      c.get('tenant'),
      { userId: c.get('user').id },
      { reason: 'Ruční návrh dokladu', operations: [op] },
      'ui',
    );
    return c.redirect(
      `/t/${encodeURIComponent(c.get('tenant').tenantId)}/zmeny/${encodeURIComponent(id)}`,
      303,
    );
  });
  app.post('/odkaz', async (c) => {
    const bytes = await boundedBody(c.req.raw, 1024),
      id = new URLSearchParams(new TextDecoder().decode(bytes)).get('linkId');
    if (!id) throw new ToolError('Doklad není dostupný.');
    const grant = await createGrant(c.get('tenant'), { userId: c.get('user').id }, id);
    return c.html(
      await tenantPage(
        c,
        'Přístup k dokladu',
        `<div class="documents"><h1>Přístup k dokladu</h1><p>Odkaz platí 5 minut a pouze pro přihlášeného uživatele s aktuálním oprávněním. Originál se stáhne jako příloha; v aplikaci se nespouští.</p><p><a href="${escape(grant.downloadUrl)}">Stáhnout originál</a></p><p>Platnost do <time datetime="${escape(grant.expiresAt)}">${escape(formatDocumentExpiry(grant.expiresAt))}</time> (čas v Praze).</p></div>`,
      ),
    );
  });
  app.get('/stahnout/:token', async (c) =>
    download(c.get('tenant'), c.env.FILES, { userId: c.get('user').id }, c.req.param('token')),
  );
  app.post('/udaje', async (c) => {
    const scope = c.get('tenant'),
      data = await form(c),
      base = `/t/${encodeURIComponent(scope.tenantId)}`;
    const amount = decimalToMinor(data.get('amount') ?? '', true);
    if (amount === null || amount <= 0)
      throw new ToolError('Zadejte kladnou částku, např. 1 234,50.');
    const actor = { userId: c.get('user').id };
    const intake = await registerFacts(
      scope,
      actor,
      {
        uploadId: data.get('uploadId') ?? '',
        amountMinor: amount,
        currency: (data.get('currency') ?? '').trim().toUpperCase(),
        date: data.get('date') ?? '',
        vs: data.get('vs')?.trim() || undefined,
        paymentKind: (data.get('paymentKind') ?? 'full') as PaymentKind,
      },
      'ui',
    );
    if (intake.status === 'review' && intake.reason === 'unique_match') {
      const [candidate] = JSON.parse(intake.candidates) as string[];
      const id = await proposeDocuments(
        scope,
        actor,
        {
          reason: 'Potvrzení jediné shody dokladu',
          operations: [
            { kind: 'confirm_document_match', intakeId: intake.id, transactionId: candidate },
          ],
        },
        'ui',
      );
      return c.redirect(`${base}/zmeny/${encodeURIComponent(id)}`, 303);
    }
    return c.redirect(`${base}/doklady/parovani/${encodeURIComponent(intake.id)}`, 303);
  });
  app.get('/parovani', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`,
      filter = MATCH_FILTERS.includes(c.req.query('filtr') ?? '')
        ? c.req.query('filtr')!
        : 'kontrola',
      offset = safeOffset(c.req.query('offset'));
    const r = await listIntakes(scope, { filter, limit: 25, offset });
    const names: Record<string, string> = {
      kontrola: 'Ke kontrole',
      ceka: 'Čeká na platbu',
      sparovano: 'Spárováno',
      odmitnuto: 'Odmítnuto',
      vse: 'Vše',
    };
    const rows = r.items
      .map(
        (i) =>
          `<tr><td>${escape(formatDate(String(i.receivedAt)))}<br><span class="muted">${escape(SOURCE_LABELS[String(i.origin)] ?? String(i.origin))}</span></td><td class="document-text">${scrollText(String(i.name), 'Název dokladu')}</td><td class="num">${escape(amountText(i.amountMinor, i.currency))}${i.documentDate ? `<br>${escape(formatDate(String(i.documentDate)))}` : ''}${i.vs ? `<br>VS ${escape(String(i.vs))}` : ''}</td><td>${escape(STATUS_LABELS[String(i.status)] ?? String(i.status))}<br><span class="muted">${escape(String(i.reasonText))}</span></td><td><a href="${base}/parovani/${encodeURIComponent(String(i.id))}">Detail</a></td></tr>`,
      )
      .join('');
    return c.html(
      await tenantPage(
        c,
        'Párování dokladů',
        `<div class="documents"><h1>Párování dokladů ${infoTip('parovani', `Doklad se automaticky připojí jen z e-mailu a jen při jediné shodě měny, částky a data (okno −${WINDOW_BEFORE} až +${WINDOW_AFTER} dní), s přesně stejným VS nebo bez VS u platby. Ostatní čeká na vaše rozhodnutí.`, 'Nápověda k párování')}</h1><p><a href="${base}">← Doklady</a></p><form class="filter-bar" data-autosubmit method="get"><label>Stav <select name="filtr">${Object.entries(
          names,
        )
          .map(
            ([k, v]) =>
              `<option value="${k}"${k === filter ? ' selected' : ''}>${escape(v)}</option>`,
          )
          .join(
            '',
          )}</select></label>${filterSubmit('Filtrovat')}</form><div class="table-wrap" role="region" aria-label="Doklady k párování" tabindex="0"><table class="document-list"><thead><tr><th>Přijato</th><th>Doklad</th><th>Údaje</th><th>Stav</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="5">Žádné doklady.</td></tr>'}</tbody></table></div>${r.nextOffset !== null ? `<a href="${base}/parovani?${new URLSearchParams({ filtr: filter, offset: String(r.nextOffset) })}">Další</a>` : ''}</div>`,
      ),
    );
  });
  app.get('/parovani/:id', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`,
      d = await intakeDetail(scope, c.req.param('id')),
      self = `${base}/parovani/${encodeURIComponent(d.id)}`;
    const email = d.source.email as Record<string, string | null> | null;
    const today = new Date().toISOString().slice(0, 10);
    const pickFrom = c.req.query('od') || d.window?.from || addDays(today, -90),
      pickTo = c.req.query('do') || d.window?.to || today,
      pickSearch = c.req.query('hledat')?.slice(0, 100) ?? '';
    const pickable = d.activeLinks.length
      ? null
      : await selectableTransactions(scope, { from: pickFrom, to: pickTo, search: pickSearch });
    const manual = pickable
      ? `<section class="card"><h2>Vybrat jiný pohyb</h2><p class="muted">Pohyby této rodiny bez aktivního dokladu. Vazba vznikne až po potvrzení konkrétní sady.</p><form class="filter-bar" data-autosubmit method="get" action="${self}"><label>Od <input type="date" name="od" value="${escape(pickFrom)}"></label><label>Do <input type="date" name="do" value="${escape(pickTo)}"></label><label>Protistrana nebo VS <input type="search" name="hledat" maxlength="100" value="${escape(pickSearch)}"></label>${filterSubmit('Hledat')}</form>${
          pickable.items.length
            ? `<form class="stack" method="post" action="${self}/navrh"><input type="hidden" name="kind" value="confirm_document_match"><label>Pohyb<select name="transactionId">${pickable.items.map((t) => `<option value="${escape(t.id)}">${escape(`${formatDate(t.bookedAt)} · ${formatMinorAmount(t.amountMinor, t.currency)} · ${t.counterpartyName ?? 'neuvedená protistrana'}${t.vs ? ` · VS ${t.vs}` : ''}`)}</option>`).join('')}</select></label>${button('Navrhnout vazbu', { icon: 'link' })}</form>${pickable.truncated ? '<p class="muted">Zobrazeno 50 nejnovějších; zužte období nebo hledání.</p>' : ''}`
            : '<p>V období nejsou pohyby bez dokladu.</p>'
        }</section>`
      : '';
    const source =
      d.source.origin === 'email'
        ? email
          ? `E-mail přijatý ${escape(formatDate(String(email.received_at)))} od ${escape(String(email.header_from ?? email.envelope_from))}, předmět „${escape(String(email.subject ?? ''))}“. <a href="/t/${encodeURIComponent(scope.tenantId)}/emaily?${new URLSearchParams({ hledat: String(email.subject ?? '') })}#prijate">E-maily</a>`
          : 'E-mail rodiny (záznam zprávy už není dostupný).'
        : escape(SOURCE_LABELS[d.source.origin] ?? d.source.origin);
    const f = d.facts;
    const aiRead =
      scope.membership.role === 'owner' ? (await readRow(scope, d.document.sha256))?.result : null;
    const candidates = d.candidates
      .map(
        (t) =>
          `<tr><td>${escape(formatDate(String(t.bookedAt)))}</td><td class="document-text">${scrollText([String(t.accountName ?? ''), String(t.counterpartyName ?? '')].join('\n'), 'Pohyb')}</td><td class="num">${escape(amountText(t.amountMinor, t.currency))}</td><td>${t.vs ? escape(String(t.vs)) : '–'}</td><td>${t.hasDocument ? 'Má doklad' : `<form method="post" action="${self}/navrh"><input type="hidden" name="kind" value="confirm_document_match"><input type="hidden" name="transactionId" value="${escape(String(t.id))}">${button('Navrhnout vazbu', { icon: 'link' })}</form>`}<a href="/t/${encodeURIComponent(scope.tenantId)}/pohyby?id=${encodeURIComponent(String(t.id))}">Pohyb</a></td></tr>`,
      )
      .join('');
    const actions = [
      d.autoChangeSetId && d.activeLinks.length
        ? `<form method="post" action="${self}/vratit">${button('Vrátit automatické párování', { variant: 'reject', icon: 'undo' })}</form>`
        : '',
      d.status !== 'dismissed' && !d.activeLinks.length
        ? `<form class="stack" method="post" action="${self}/navrh"><input type="hidden" name="kind" value="dismiss_document_match"><label>Poznámka k odmítnutí<input name="note" maxlength="1000"></label>${button('Navrhnout odmítnutí párování', { variant: 'reject', icon: 'close' })}</form>`
        : '',
    ].join('');
    return c.html(
      await tenantPage(
        c,
        'Párování dokladu',
        `<div class="documents"><h1>Párování dokladu</h1><p><a href="${base}/parovani">← Párování dokladů</a></p><section class="card"><h2>${escape(STATUS_LABELS[d.status] ?? d.status)}</h2><p>${escape(d.reasonText)}</p>${d.decisionNote ? `<p>Poznámka: ${escape(d.decisionNote)}</p>` : ''}<p>Spárované pohyby: ${d.activeLinks.length ? d.activeLinks.map((l) => `<a href="/t/${encodeURIComponent(scope.tenantId)}/pohyby?id=${encodeURIComponent(l.transactionId)}">pohyb</a>`).join(', ') : 'žádné'}</p></section><section class="card"><h2>Doklad a zdroj</h2><p class="document-text">${scrollText(d.document.name, 'Název dokladu')}</p><p>${escape(d.document.mime)}, ${d.document.size.toLocaleString('cs-CZ')} B, SHA-256 <code>${escape(d.document.sha256)}</code></p><p>Zdroj: ${source}${d.source.receivedCount > 1 ? ` (přijato ${d.source.receivedCount}×, bez dalšího originálu)` : ''}</p><form method="post" action="${base}/stahnout/prijem/${encodeURIComponent(d.id)}">${button('Stáhnout originál', { variant: 'secondary', icon: 'download' })}</form></section><section class="card"><h2>Údaje dokladu</h2><dl><dt>Původ údajů</dt><dd>${escape(f.source ? (SOURCE_LABELS[f.source] ?? f.source) : 'chybí')}${f.reference ? ` (${escape(f.reference)})` : ''}</dd><dt>Částka k úhradě</dt><dd>${escape(amountText(f.amountMinor, f.currency))}</dd><dt>Datum dokladu</dt><dd>${f.documentDate ? escape(formatDate(f.documentDate)) : 'chybí'}</dd><dt>Variabilní symbol</dt><dd>${f.vs ? escape(f.vs) : 'neuveden'}</dd><dt>Druh platby</dt><dd>${escape(KIND_LABELS[f.paymentKind] ?? f.paymentKind)}</dd>${f.issue ? `<dt>Chybějící údaje</dt><dd>${escape(f.issue)}</dd>` : ''}</dl>${d.window ? `<p class="muted">Hledá se v období ${escape(formatDate(d.window.from))} – ${escape(formatDate(d.window.to))}.</p>` : ''}${aiRead ? `<p>Přečteno přes AI (jen pro kontrolu, k párování se nepoužije): ${readSummary(aiRead)}</p>` : ''}</section>${d.items ? `<section class="card"><h2>Položky z ISDOC (${d.items.length})</h2><p class="muted">S potvrzeným párováním se převezmou k dokladu, pokud ještě žádné položky nemá.</p>${itemsTable(d.items.map((i) => ({ ...i, currency: f.currency ?? '' })))}</section>` : ''}<section class="card"><h2>Kandidáti (${d.candidateCount})</h2>${d.candidateCount > d.candidates.length ? `<p class="muted">Zobrazeno prvních ${d.candidates.length}.</p>` : ''}<div class="table-wrap" role="region" aria-label="Kandidátní pohyby" tabindex="0"><table><thead><tr><th>Datum</th><th>Účet a protistrana</th><th>Částka</th><th>VS</th><th></th></tr></thead><tbody>${candidates || '<tr><td colspan="5">Žádní kandidáti.</td></tr>'}</tbody></table></div><p class="muted">Navržená vazba se uloží až po vašem potvrzení konkrétní sady; dílčí ani souhrnné platby se nerozdělují.</p></section>${manual}${actions}</div>`,
      ),
    );
  });
  app.post('/parovani/:id/navrh', async (c) => {
    const scope = c.get('tenant'),
      data = await form(c),
      intakeId = c.req.param('id');
    const kind = data.get('kind');
    const op =
      kind === 'confirm_document_match'
        ? { kind, intakeId, transactionId: data.get('transactionId') }
        : kind === 'dismiss_document_match'
          ? { kind, intakeId, note: data.get('note') ?? '' }
          : null;
    if (!op) throw new ToolError('Neplatná operace.');
    const id = await proposeDocuments(
      scope,
      { userId: c.get('user').id },
      {
        reason:
          kind === 'confirm_document_match'
            ? 'Ruční potvrzení párování dokladu'
            : 'Ruční odmítnutí párování dokladu',
        operations: [op],
      },
      'ui',
    );
    return c.redirect(
      `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}`,
      303,
    );
  });
  app.post('/parovani/:id/vratit', async (c) => {
    const scope = c.get('tenant');
    await revertAutoLink(scope, c.get('user').id, c.req.param('id'));
    return c.redirect(
      `/t/${encodeURIComponent(scope.tenantId)}/doklady/parovani/${encodeURIComponent(c.req.param('id'))}`,
      303,
    );
  });
  app.post('/stahnout/prijem/:id', async (c) =>
    intakeOriginal(c.get('tenant'), c.env.FILES, c.get('user').id, c.req.param('id')),
  );
  vatRoutes(app);
  aiRoutes(app);
  return app;
}
