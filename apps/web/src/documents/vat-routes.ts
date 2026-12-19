import { filterSubmit } from '../filter-panel';
import type { Hono } from 'hono';
import { formatMinorAmount } from '../change-routes';
import { escape, formatDate, tenantPage } from '../layout';
import { ToolError } from '../mcp/tools';
import type { AppEnv } from '../types';
import { button, linkButton, pageHeader } from '../ui';
import { readRow } from './ai';
import { proposeDocuments } from './domain';
import { decimalToMinor } from './facts';
import { boundedBody } from './files';
import { currentAccess } from './upload';
import {
  DIRECTION_LABELS,
  RATE_LABELS,
  REGIME_LABELS,
  requireTaxReader,
  summarize,
  TAX_RATES,
  taxId,
  vatCsv,
  vatDocuments,
  vatZip,
  type TaxDirection,
  type TaxRate,
  type TaxRegime,
} from './vat';

const czk = (minor: number) => formatMinorAmount(minor, 'CZK');
/** Kladné číslo v Kč s čárkou pro předvyplnění formuláře. */
const plain = (minor: number) =>
  `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)},${String(Math.abs(minor) % 100).padStart(2, '0')}`;

/** Výchozí období: předchozí kalendářní čtvrtletí (měsíční plátce si období přepíše). */
function defaultPeriod(today = new Date()) {
  const q = Math.floor(today.getUTCMonth() / 3);
  const year = q === 0 ? today.getUTCFullYear() - 1 : today.getUTCFullYear(),
    start = q === 0 ? 9 : (q - 1) * 3;
  const from = new Date(Date.UTC(year, start, 1)).toISOString().slice(0, 10),
    to = new Date(Date.UTC(year, start + 3, 0)).toISOString().slice(0, 10);
  return { from, to };
}

/** Nejvýš tolik dokladů bez daňových údajů ve výběru; starší se hledají podle názvu. */
const CANDIDATES = 50;

export function vatRoutes(app: Hono<AppEnv>) {
  const period = (c: { req: { query: (k: string) => string | undefined } }) => {
    const d = defaultPeriod();
    return { from: c.req.query('od') || d.from, to: c.req.query('do') || d.to };
  };
  app.get('/dph', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`,
      p = period(c);
    const docs = await vatDocuments(scope, p);
    const summary = summarize(docs);
    const q = new URLSearchParams({ od: p.from, do: p.to });
    const sumRows = summary
      .map(
        (r) =>
          `<tr><td>${escape(DIRECTION_LABELS[r.direction])}</td><td>${escape(REGIME_LABELS[r.regime])}</td><td>${escape(RATE_LABELS[r.rate])}</td><td class="num">${czk(r.base)}</td><td class="num">${czk(r.vat)}</td><td class="num">${r.deductible === null ? '–' : czk(r.deductible)}</td></tr>`,
      )
      .join('');
    const docRows = docs
      .map(
        (d) =>
          `<tr><td>${escape(formatDate(d.taxableOn))}</td><td class="document-text">${escape(d.name)}<br><span class="muted">${escape(d.counterpartyName ?? 'protistrana neuvedena')}${d.documentNumber ? ` · č. ${escape(d.documentNumber)}` : ''}</span></td><td>${escape(DIRECTION_LABELS[d.direction])}<br><span class="muted">${escape(REGIME_LABELS[d.regime])}</span></td><td>${d.section ?? '<span class="muted">posoudí účetní</span>'}</td><td class="num">${czk(d.base)}</td><td class="num">${czk(d.vat)}</td><td class="num">${d.businessShare} %</td><td>${d.issues.length ? `<span class="tone-warn">${escape(d.issues.join(', '))}</span>` : 'v pořádku'}</td><td><a href="${base}/dph/doklad/${encodeURIComponent(d.documentId)}">Upravit</a></td></tr>`,
      )
      .join('');
    const search = (c.req.query('hledat') ?? '').trim().slice(0, 100);
    const candidates = await scope
      .prepare(
        `SELECT d.id,d.name FROM documents d WHERE d.tenant_id=?1
          AND EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=d.tenant_id AND l.document_id=d.id AND l.active=1)
          AND NOT EXISTS(SELECT 1 FROM document_tax t WHERE t.tenant_id=d.tenant_id AND t.document_id=d.id)
          AND (?2 = '' OR d.name LIKE '%' || ?2 || '%' ESCAPE '\\')
         ORDER BY d.rowid DESC LIMIT ${CANDIDATES + 1}`,
        search.replace(/[\\%_]/g, (ch) => `\\${ch}`),
      )
      .all<{ id: string; name: string }>();
    const more = candidates.results.length > CANDIDATES;
    const options = candidates.results
      .slice(0, CANDIDATES)
      .map((d) => `<option value="${escape(d.id)}">${escape(d.name)}</option>`)
      .join('');
    const picker = `<section class="card"><h2>Doplnit daňové údaje</h2>
<form class="filter-bar" data-autosubmit method="get" action="${base}/dph"><input type="hidden" name="od" value="${escape(p.from)}"><input type="hidden" name="do" value="${escape(p.to)}"><label>Hledat doklad podle názvu<input type="search" name="hledat" maxlength="100" value="${escape(search)}"></label>${filterSubmit('Hledat')}</form>
${options ? `<form method="get" action="${base}/dph/doklad"><label>Doklad bez daňových údajů<select name="id">${options}</select></label>${button('Pokračovat', { icon: 'plus' })}</form>${more ? `<p class="muted">Zobrazeno ${CANDIDATES} nejnovějších dokladů; starší najdete hledáním podle názvu.</p>` : ''}` : `<p class="muted">${search ? 'Žádný propojený doklad bez daňových údajů neodpovídá hledání.' : 'Všechny propojené doklady už daňové údaje mají.'}</p>`}</section>`;
    return c.html(
      await tenantPage(
        c,
        'Podklad k DPH',
        `<div class="documents">${pageHeader('Podklad k DPH', 'Podklad pro účetního z dokladů se schválenými daňovými údaji, podle DUZP.', linkButton('Stáhnout CSV', `${base}/dph.csv?${q}`, { variant: 'secondary', icon: 'download' }) + linkButton('Originály (ZIP)', `${base}/dph.zip?${q}`, { variant: 'secondary', icon: 'download' }) + linkButton('Doklady', base, { variant: 'secondary', icon: 'docs' }))}
<p class="muted">Podklad pro účetního, ne daňové přiznání ani kontrolní hlášení. Zahrnuje jen doklady, u kterých jsou schválené daňové údaje, podle data uskutečnění plnění (DUZP). Částky jsou v Kč, jak je obsahuje daňový doklad; DPH k odpočtu je daň krát zadaný podíl podnikání. Oddíl kontrolního hlášení je orientační podle hranice 10 000 Kč včetně daně z pokynů Finanční správy.</p>
<form class="filter-bar" data-autosubmit method="get"><label>Od <input type="date" name="od" value="${escape(p.from)}" required></label><label>Do <input type="date" name="do" value="${escape(p.to)}" required></label>${filterSubmit('Zobrazit')}</form>

<section class="card"><h2>Souhrn podle sazeb</h2><div class="table-wrap" role="region" aria-label="Souhrn DPH" tabindex="0"><table><thead><tr><th>Směr</th><th>Režim</th><th>Sazba</th><th>Základ</th><th>DPH</th><th>DPH k odpočtu</th></tr></thead><tbody>${sumRows || '<tr><td colspan="6">V období nejsou doklady s daňovými údaji.</td></tr>'}</tbody></table></div></section>
<section class="card"><h2>Doklady</h2><div class="table-wrap" role="region" aria-label="Doklady k DPH" tabindex="0"><table><thead><tr><th>DUZP</th><th>Doklad</th><th>Plnění</th><th>Oddíl KH</th><th>Základ</th><th>DPH</th><th>Podnikání</th><th>Kontrola</th><th></th></tr></thead><tbody>${docRows || '<tr><td colspan="9">Žádné doklady.</td></tr>'}</tbody></table></div></section>
${picker}</div>`,
      ),
    );
  });
  app.get('/dph.csv', async (c) => {
    const scope = c.get('tenant'),
      p = period(c);
    const csv = vatCsv(await vatDocuments(scope, p));
    return new Response(csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="dph-${p.from}-${p.to}.csv"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });
  app.get('/dph.zip', async (c) => {
    const scope = c.get('tenant'),
      p = period(c);
    await currentAccess(scope, { userId: c.get('user').id }, false);
    const body = await vatZip(scope, c.env.FILES, await vatDocuments(scope, p));
    await currentAccess(scope, { userId: c.get('user').id }, false);
    return new Response(body, {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="doklady-dph-${p.from}-${p.to}.zip"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });
  app.get('/dph/doklad', (c) =>
    c.redirect(
      `/t/${encodeURIComponent(c.get('tenant').tenantId)}/doklady/dph/doklad/${encodeURIComponent(c.req.query('id') ?? '')}`,
      303,
    ),
  );
  app.get('/dph/doklad/:id', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/doklady`,
      documentId = c.req.param('id');
    requireTaxReader(scope);
    const doc = await scope
      .prepare(
        `SELECT d.name FROM documents d WHERE d.tenant_id=?1 AND d.id=?2
          AND EXISTS(SELECT 1 FROM document_links l WHERE l.tenant_id=d.tenant_id AND l.document_id=d.id AND l.active=1)`,
        documentId,
      )
      .first<{ name: string }>();
    if (!doc) return c.text('Doklad nebyl nalezen.', 404);
    const id = await taxId(scope, documentId);
    const tax = await scope
      .prepare(
        `SELECT direction,regime,counterparty_name,counterparty_vat_id,document_number,taxable_on,business_share,note
         FROM document_tax WHERE tenant_id=?1 AND id=?2`,
        id,
      )
      .first<{
        direction: TaxDirection;
        regime: TaxRegime;
        counterparty_name: string | null;
        counterparty_vat_id: string | null;
        document_number: string | null;
        taxable_on: string;
        business_share: number;
        note: string | null;
      }>();
    const lines = new Map<TaxRate, { base: number; vat: number }>();
    if (tax) {
      const rows = await scope
        .prepare(
          'SELECT rate,base,vat FROM document_tax_lines WHERE tenant_id=?1 AND tax_id=?2 ORDER BY position',
          id,
        )
        .all<{ rate: TaxRate; base: number; vat: number }>();
      for (const r of rows.results) {
        const old = lines.get(r.rate) ?? { base: 0, vat: 0 };
        lines.set(r.rate, { base: old.base + r.base, vat: old.vat + r.vat });
      }
    } else {
      // Předvyplnění z položek dokladu jen tam, kde položky v Kč mají sazbu i částku DPH.
      const items = await scope
        .prepare(
          `SELECT vat_rate AS rate,sum(total) AS total,sum(vat_amount) AS vat,count(*) AS n,count(vat_amount) AS known
           FROM document_items WHERE tenant_id=?1 AND document_id=?2 AND currency='CZK' GROUP BY vat_rate`,
          documentId,
        )
        .all<{
          rate: string | null;
          total: number;
          vat: number | null;
          n: number;
          known: number;
        }>();
      if (
        items.results.length &&
        items.results.every(
          (r) =>
            r.n === r.known &&
            r.rate !== null &&
            TAX_RATES.some((t) => Number(t) === Number(r.rate)),
        )
      )
        for (const r of items.results) {
          const rate = TAX_RATES.find((t) => Number(t) === Number(r.rate))!;
          const old = lines.get(rate) ?? { base: 0, vat: 0 };
          lines.set(rate, {
            base: old.base + r.total - (r.vat ?? 0),
            vat: old.vat + (r.vat ?? 0),
          });
        }
    }
    // Bez uložených údajů předvyplní hotové čtení přes AI; rekapitulaci DPH jen z dokladu v Kč.
    const aiDoc = tax
      ? null
      : await scope
          .prepare('SELECT sha256 FROM documents WHERE tenant_id=?1 AND id=?2', documentId)
          .first<{ sha256: string }>();
    const ai = aiDoc ? ((await readRow(scope, aiDoc.sha256))?.result ?? null) : null;
    if (ai && !lines.size && ai.currency === 'CZK')
      for (const l of ai.vatLines) lines.set(l.rate, { base: l.baseMinor, vat: l.vatMinor });
    const selected = <T extends string>(v: T, current: T | undefined) =>
      `value="${v}"${v === current ? ' selected' : ''}`;
    const lineFields = TAX_RATES.map(
      (rate) =>
        `<fieldset><legend>${escape(RATE_LABELS[rate])}</legend><label>Základ (Kč)<input name="base_${rate}" inputmode="decimal" value="${lines.has(rate) ? plain(lines.get(rate)!.base) : ''}"></label>${rate === '0' ? '' : `<label>DPH (Kč)<input name="vat_${rate}" inputmode="decimal" value="${lines.has(rate) ? plain(lines.get(rate)!.vat) : ''}"></label>`}</fieldset>`,
    ).join('');
    return c.html(
      await tenantPage(
        c,
        'Daňové údaje dokladu',
        `<div class="documents"><h1>Daňové údaje dokladu</h1><p><a href="${base}/dph">← Podklad k DPH</a></p><section class="card"><h2 class="document-text">${escape(doc.name)}</h2>
<p class="muted">Údaje z daňového dokladu (§ 29 zákona o DPH). Uložení vytvoří návrh, který potvrdíte v náhledu změn. Prázdná sazba se neuloží.</p>${ai ? '<p class="muted">Předvyplněno z čtení přes AI. Zkontrolujte údaje s originálem dokladu.</p>' : ''}
<form class="stack" method="post" action="${base}/dph/navrh"><input type="hidden" name="documentId" value="${escape(documentId)}">
<label>Plnění<select name="direction"><option ${selected('received', tax?.direction)}>přijaté (nákup, odpočet)</option><option ${selected('issued', tax?.direction)}>uskutečněné (vystavená faktura)</option></select></label>
<label>Režim<select name="regime"><option ${selected('domestic', tax?.regime)}>tuzemsko</option><option ${selected('reverse_charge', tax?.regime)}>přenesená daňová povinnost</option><option ${selected('foreign_service', tax?.regime)}>služba se zahraničím</option></select></label>
<label>Protistrana<input name="counterpartyName" maxlength="200" value="${escape(tax?.counterparty_name ?? ai?.supplierName ?? '')}"></label>
<label>DIČ protistrany<input name="counterpartyVatId" maxlength="14" pattern="[A-Za-z]{2}[0-9A-Za-z]{2,12}" value="${escape(tax?.counterparty_vat_id ?? ai?.supplierVatId ?? '')}"></label>
<label>Evidenční číslo dokladu<input name="documentNumber" maxlength="100" value="${escape(tax?.document_number ?? ai?.documentNumber ?? '')}"></label>
<label>Datum uskutečnění plnění (DUZP)<input type="date" name="taxableOn" required value="${escape(tax?.taxable_on ?? ai?.taxableDate ?? '')}"></label>
<label>Podíl podnikání (%)<input name="businessShare" type="number" min="1" max="100" required value="${tax?.business_share ?? 100}"></label>
${lineFields}
<label>Poznámka<input name="note" maxlength="1000" value="${escape(tax?.note ?? '')}"></label>
${button('Navrhnout daňové údaje', { icon: 'plus' })}</form>
${tax ? `<form method="post" action="${base}/dph/navrh"><input type="hidden" name="documentId" value="${escape(documentId)}"><input type="hidden" name="remove" value="1">${button('Navrhnout odebrání daňových údajů', { variant: 'reject', icon: 'close' })}</form>` : ''}</section></div>`,
      ),
    );
  });
  app.post('/dph/navrh', async (c) => {
    const scope = c.get('tenant'),
      data = new URLSearchParams(new TextDecoder().decode(await boundedBody(c.req.raw, 8192)));
    requireTaxReader(scope);
    const documentId = data.get('documentId') ?? '';
    let op: object;
    if (data.get('remove') === '1') op = { kind: 'remove_document_tax', documentId };
    else {
      const lines = [];
      for (const rate of TAX_RATES) {
        const rawBase = data.get(`base_${rate}`)?.trim() ?? '',
          rawVat = rate === '0' ? '0' : (data.get(`vat_${rate}`)?.trim() ?? '');
        if (!rawBase && (!rawVat || rate === '0')) continue;
        const base = decimalToMinor(rawBase, true),
          vat = decimalToMinor(rawVat, true);
        if (base === null || vat === null)
          throw new ToolError(`U sazby ${RATE_LABELS[rate]} zadejte základ i daň, např. 1 234,50.`);
        lines.push({ rate, baseMinor: base, vatMinor: vat });
      }
      if (!lines.length) throw new ToolError('Zadejte základ alespoň u jedné sazby.');
      const text = (k: string) => data.get(k)?.trim() || null;
      op = {
        kind: 'set_document_tax',
        documentId,
        direction: data.get('direction'),
        regime: data.get('regime'),
        counterpartyName: text('counterpartyName'),
        counterpartyVatId: text('counterpartyVatId')?.toUpperCase().replace(/\s/g, '') ?? null,
        documentNumber: text('documentNumber'),
        taxableOn: data.get('taxableOn') ?? '',
        businessShare: Number(data.get('businessShare')),
        note: text('note'),
        lines,
      };
    }
    const id = await proposeDocuments(
      scope,
      { userId: c.get('user').id },
      { reason: 'Daňové údaje dokladu', operations: [op] },
      'ui',
    );
    return c.redirect(
      `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}`,
      303,
    );
  });
}
