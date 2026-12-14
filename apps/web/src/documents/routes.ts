import { documentMemory } from './memory';
import { button, infoTip } from '../ui';
import { Hono } from 'hono';
import { escape, page, formatDate, tenantPage } from '../layout';
import { formatMinorAmount } from '../change-routes';
import { ToolError } from '../mcp/tools';
import type { AppEnv } from '../types';
import { proposeDocuments } from './domain';
import { boundedBody, FILE_LIMIT, hash, PART_SIZE } from './files';
import { createGrant, download, listDocuments, missingDocuments } from './read';
import { finalizeUpload, putPart, startUpload } from './upload';
const safeOffset = (v: string | undefined) => {
  const n = Number(v ?? 0);
  return Number.isInteger(n) && n >= 0 && n <= 10000 ? n : 0;
};
export function formatDocumentExpiry(value: string): string {
  return new Intl.DateTimeFormat('cs-CZ', {
    dateStyle: 'medium',
    timeStyle: 'long',
    timeZone: 'Europe/Prague',
  }).format(new Date(value));
}
const scrollText = (value: string, label: string) =>
  `<div class="document-cell-content" role="region" aria-label="${escape(label)}" tabindex="0">${escape(value)}</div>`;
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
      owner = scope.membership.role === 'owner';
    const args = {
      limit: 25,
      offset: safeOffset(c.req.query('offset')),
      search: c.req.query('search')?.slice(0, 100),
    };
    const result = await listDocuments(scope, args);
    const rows = result.items
      .map(
        (row) =>
          `<tr><td class="document-text">${scrollText(String(row.name), 'Název dokladu')}</td><td>${escape(String(row.mime))}<br>${Number(row.size).toLocaleString('cs-CZ')} B</td><td><form method="post" action="${base}/odkaz"><input type="hidden" name="linkId" value="${escape(String(row.linkId))}">${button('Získat krátký odkaz', { variant: 'secondary', icon: 'download' })}</form>${owner ? `<form method="post" action="${base}/navrh"><input type="hidden" name="kind" value="unlink_document"><input type="hidden" name="linkId" value="${escape(String(row.linkId))}">${button('Navrhnout odebrání vazby', { variant: 'reject', icon: 'unlink' })}</form>` : ''}</td></tr>`,
      )
      .join('');
    let upload = '';
    if (owner) {
      const recent = await scope
        .prepare(
          'SELECT id,name,state FROM document_uploads WHERE tenant_id=?1 AND user_id=?2 AND connection_id IS NULL ORDER BY created_at DESC LIMIT 10',
          c.get('user').id,
        )
        .all<{ id: string; name: string; state: string }>();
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
      const options = tx.results
        .map(
          (t) =>
            `<option value="${escape(t.id)}">${escape(`${formatDate(t.booked_at)} · ${formatMinorAmount(t.amount, t.currency)} · ${t.counterparty_name ?? 'neuvedená protistrana'}`)}</option>`,
        )
        .join('');
      upload = `<section class="card"><h2>Nahrát originál</h2><p>PDF nebo PNG, nejvýše 10 MiB. PDF bez anotací, formulářů, příloh a aktivních prvků; PNG bez metadat, 8 bitů, do 4 milionů pixelů. Soubory se vždy stahují jako příloha. Upload ještě nezveřejní dokument ani vazbu.</p><form class="stack" method="post" enctype="multipart/form-data" action="${base}/nahrat"><label>Doklad<input type="file" name="file" accept="application/pdf,image/png" required></label>${button('Nahrát a ověřit', { icon: 'upload' })}</form><h3>Vlastní poslední nahrávání</h3><ul>${recent.results.map((u) => `<li><span class="document-text">${escape(u.name)}</span> – ${u.state === 'verified' ? 'Ověřeno, čeká na návrh vazby' : u.state === 'finalizing' ? 'Ověřuje se' : 'Nedokončeno'}${u.state === 'verified' ? `<form class="stack" method="post" action="${base}/navrh"><input type="hidden" name="kind" value="link_document"><input type="hidden" name="uploadId" value="${escape(u.id)}"><label>Pohyb (posledních 50; jiné ID lze zadat přes MCP)<select name="transactionId">${options}</select></label>${button('Navrhnout vazbu', { icon: 'link' })}</form>` : ''}</li>`).join('')}</ul></section><section class="card"><h2>Očekávaný doklad</h2><p>Pouze výslovně označené pohyby se objeví mezi chybějícími doklady.</p><form class="stack" method="post" action="${base}/navrh"><input type="hidden" name="kind" value="expect_document"><label>Pohyb<select name="transactionId">${options}</select></label><label>Očekávání<select name="expected"><option value="1">Doklad je očekáván</option><option value="0">Doklad není očekáván</option></select></label><label>Poznámka<input name="note" maxlength="1000"></label>${button('Navrhnout očekávání', { icon: 'plus' })}</form></section>`;
    }
    return c.html(
      await tenantPage(
        c,
        'Doklady',
        `<div class="documents"><h1>Doklady ${infoTip('doklady', 'Jen schválené aktivní přílohy. Odebrání vazby ponechá originál pro audit a vrácení. Krátký odkaz vyžaduje současný přístup a přihlášení stejného uživatele.', 'Nápověda k dokladům')}</h1>${scope.can('transactions', 'read') ? `<p><a href="${base}/chybejici">Očekávané a chybějící doklady</a></p>` : ''}${owner ? `<p><a href="/t/${encodeURIComponent(scope.tenantId)}/ke-schvaleni">Ke schválení</a></p>` : ''}<form class="filters"><label>Název <input type="search" name="search" maxlength="100" value="${escape(args.search ?? '')}"></label>${button('Hledat', { variant: 'secondary', icon: 'search' })}</form><p class="muted">Širokou tabulku lze posouvat vodorovně, také klávesnicí po zaměření.</p><div class="table-wrap" role="region" aria-label="Schválené přílohy" tabindex="0"><table class="document-list"><thead><tr><th>Doklad</th><th>Formát a velikost</th><th>Přístup a vazba</th></tr></thead><tbody>${rows || '<tr><td colspan="3">Žádné schválené přílohy.</td></tr>'}</tbody></table></div>${result.nextOffset !== null ? `<a href="${base}?${new URLSearchParams({ offset: String(result.nextOffset), search: args.search ?? '' })}">Další</a>` : ''}${result.offsetLimitReached ? '<p>Zúžte název a začněte od první stránky.</p>' : ''}${upload}</div>`,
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
        `<div class="documents"><h1>Očekávané doklady ${infoTip('ocekavane', 'Výslovná očekávání, nikoli odhad z názvu nebo každá platba bez souboru. Vazba nepotvrzuje účetní správnost dokladu.', 'Nápověda k očekávaným dokladům')}</h1><p><a href="${base}">← Doklady</a></p><form class="filters"><label>Od <input type="date" name="from" value="${escape(args.from ?? '')}"></label><label>Do <input type="date" name="to" value="${escape(args.to ?? '')}"></label><label class="check"><input type="checkbox" name="vse" value="1" ${args.missingOnly ? '' : 'checked'}><span>I doložené</span></label>${button('Filtrovat', { variant: 'secondary', icon: 'filter' })}</form><p class="muted">Tabulku lze posouvat vodorovně, také klávesnicí po zaměření.</p><div class="table-wrap" role="region" aria-label="Očekávané doklady" tabindex="0"><table class="document-missing"><thead><tr><th>Pohyb</th><th>Částka</th><th>Očekávání</th><th>Stav</th></tr></thead><tbody>${r.items.map((t) => `<tr><td class="document-text">${scrollText([String(t.bookedAt), String(t.accountName ?? ''), String(t.counterpartyName ?? '')].join('\n'), 'Podklady pohybu')}</td><td class="num">${escape(formatMinorAmount(t.amountMinor as number, String(t.currency)))}</td><td class="document-text">${scrollText(String(t.note), 'Poznámka k očekávání')}</td><td>${t.documentCount ? 'Doloženo' : 'Doklad chybí'}</td></tr>`).join('') || '<tr><td colspan="4">Žádné odpovídající očekávání.</td></tr>'}</tbody></table></div>${r.nextOffset !== null ? `<a href="?${new URLSearchParams({ ...Object.fromEntries(Object.entries(c.req.query()).filter(([k]) => k !== 'offset')), offset: String(r.nextOffset) })}">Další</a>` : ''}${r.offsetLimitReached ? '<p>Zúžte období nebo účet a začněte znovu.</p>' : ''}</div>`,
      ),
    );
  });
  app.post('/nahrat', async (c) =>
    documentMemory(async (ticket) => {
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
      const f = form.get('file');
      if (
        !(f instanceof File) ||
        form.getAll('file').length !== 1 ||
        [...form.keys()].some((k) => k !== 'file')
      )
        throw new ToolError('Vyberte jeden soubor.');
      const data = new Uint8Array(await f.arrayBuffer());
      const actor = { userId: c.get('user').id },
        u = await startUpload(scope, actor, {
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
      return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/doklady`, 303);
    }),
  );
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
  return app;
}
