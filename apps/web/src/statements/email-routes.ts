import { Hono } from 'hono';
import {
  type AttachmentResult,
  importAlertText,
  importAttachments,
  inboxAddress,
  newLocalPart,
  normalizeAddress,
  normalizePattern,
  quarantinePrefix,
  senderAllowed,
} from '../email';
import { escape, page, userActions, formatDate, formatDateTime } from '../layout';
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
import { retryLockedStatements } from './import';
import { parseAlert } from './alerts';
import { encryptPassword, listPasswords } from './passwords';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';

const STATUS: Record<string, string> = {
  processed: 'zpracováno',
  sender_not_allowed: 'nepovolený odesílatel',
  no_pdf: 'bez výpisu',
  error: 'chyba',
};

/** Hodnota filtru stavu: e-maily, u kterých se něco nenahrálo. */
const UNFINISHED = 'nezpracovane';
const UNFINISHED_SQL = `status <> 'processed' OR EXISTS (SELECT 1 FROM json_each(coalesce(result, '[]'))
  WHERE json_extract(value, '$.status') IN ('needs_review', 'failed', 'error'))`;

const RESULT: Record<string, string> = {
  imported: 'nahráno',
  duplicate: 'už nahráno',
  needs_review: 'ke kontrole',
  failed: 'nečitelné',
  error: 'chyba',
};

interface InboundRow {
  id: string;
  attachments: number;
  received_at: string;
  envelope_from: string;
  header_from: string | null;
  subject: string | null;
  status: string;
  result: string | null;
  snippet: string | null;
}

function audit(
  tenant: TenantScope,
  userId: string,
  entity: string,
  entityId: string,
  action: 'insert' | 'update' | 'delete',
  before: unknown,
  after: unknown,
): D1PreparedStatement {
  return tenant.prepare(
    `INSERT INTO audit_log (tenant_id, user_id, source, entity, entity_id, action, before, after)
     VALUES (?1, ?2, 'ui', ?3, ?4, ?5, ?6, ?7)`,
    userId,
    entity,
    entityId,
    action,
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
  );
}

function describeResult(json: string | null, tenantId: string): string {
  if (!json) return '';
  const items = JSON.parse(json) as AttachmentResult[];
  return items
    .map(
      (r) =>
        `<div>${escape(r.filename ?? 'upozornění na pohyb')}: ${escape(RESULT[r.status] ?? r.status)}` +
        (r.status === 'imported' ? ` (${r.imported} nových, ${r.skipped} už evidovaných)` : '') +
        (r.message && r.status !== 'imported'
          ? ` <span class="error-text">${escape(r.message)}</span>`
          : '') +
        (r.transactionId
          ? ` <a href="/t/${encodeURIComponent(tenantId)}/pohyby?id=${encodeURIComponent(r.transactionId)}">Zobrazit pohyb</a>`
          : '') +
        '</div>',
    )
    .join('');
}

export function emailSettingsRoutes() {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.get('tenant').require('transactions', 'write');
    await next();
  });

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email`;
    const domain = c.env.EMAIL_DOMAIN;
    const filter = {
      stav: c.req.query('stav') ?? '',
      od: (c.req.query('od') ?? '').trim(),
      hledat: (c.req.query('hledat') ?? '').trim(),
    };
    const pageNo = pageNumber(c.req.query('strana'));
    const where = new Where();
    if (filter.stav === UNFINISHED) where.raw(UNFINISHED_SQL);
    else if (filter.stav) where.add((p) => `status = ${p}`, filter.stav);
    if (filter.od) {
      where.add(
        (p) =>
          `coalesce(header_from, '') LIKE ${p} ESCAPE '\\' OR envelope_from LIKE ${p} ESCAPE '\\'`,
        likePattern(filter.od),
      );
    }
    if (filter.hledat) {
      where.add(
        (p) =>
          `coalesce(subject, '') LIKE ${p} ESCAPE '\\' OR coalesce(snippet, '') LIKE ${p} ESCAPE '\\'`,
        likePattern(filter.hledat),
      );
    }
    const [inbox, senders, inbound, total, passwords] = await Promise.all([
      tenant
        .prepare('SELECT local_part, short_local_part FROM email_inboxes WHERE tenant_id = ?1')
        .first<{ local_part: string; short_local_part: string | null }>(),
      tenant
        .prepare('SELECT pattern FROM email_senders WHERE tenant_id = ?1 ORDER BY pattern')
        .all<{ pattern: string }>(),
      tenant
        .prepare(
          `SELECT id, attachments, received_at, envelope_from, header_from, subject, status, result, snippet
           FROM inbound_emails WHERE tenant_id = ?1${where.sql()}
           ORDER BY NOT (${UNFINISHED_SQL}), received_at DESC, id
           LIMIT ${PAGE_SIZE} OFFSET ${(pageNo - 1) * PAGE_SIZE}`,
          ...where.params,
        )
        .all<InboundRow>(),
      tenant
        .prepare(
          `SELECT count(*) AS n FROM inbound_emails WHERE tenant_id = ?1${where.sql()}`,
          ...where.params,
        )
        .first<{ n: number }>(),
      listPasswords(tenant),
    ]);
    const opened = c.req.query('otevreno');
    const passwordNotice =
      opened !== undefined
        ? `<p class="notice">Heslo uloženo. Zamčených výpisů: ${escape(c.req.query('zamcenych') ?? '0')}, z toho otevřeno: ${escape(opened)}.</p>`
        : '';
    const passwordList = passwords.length
      ? `<ul>${passwords
          .map(
            (p) =>
              `<li>${escape(p.label)} <span class="muted">(${escape(formatDate(p.created_at))})</span> <form class="inline" method="post" action="${base}/hesla/smazat">` +
              `<input type="hidden" name="id" value="${escape(p.id)}"><button class="secondary" type="submit">Odebrat</button></form></li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">Zatím žádná.</p>';
    const passwordForm = c.env.PDF_PASSWORD_KEY
      ? `<form class="inline" method="post" action="${base}/hesla" autocomplete="off">
           <label>Popis <input name="label" placeholder="ČSOB výpisy" required maxlength="100"></label>
           <label>Heslo <input name="password" type="password" required maxlength="200" autocomplete="new-password"></label>
           <button type="submit">Uložit heslo</button>
         </form>`
      : '<p class="error-text">Ukládání hesel není zapnuté (chybí klíč PDF_PASSWORD_KEY).</p>';

    const address =
      inbox && domain
        ? `<p>Výpisy posílej nebo přeposílej na adresu:</p><p class="address"><code>${escape(inboxAddress(inbox.local_part, domain))}</code></p>
           ${inbox.short_local_part ? `<p>Kratší adresa bez „+“ pro banky, které tu delší nepřijmou:</p><p class="address"><code>${escape(`${inbox.short_local_part}@${domain}`)}</code></p>` : ''}
           <p class="muted">Adresu nikomu nedávej. Kdo ji zná a je mezi povolenými odesílateli, může nahrát výpis.</p>
           <form class="inline" method="post" action="${base}/adresa"><button class="secondary" type="submit">Vygenerovat novou adresu</button></form>
           <span class="muted">Stará adresa (i ta kratší) pak přestane fungovat.</span>`
        : inbox
          ? '<p class="muted">Adresa je připravená, ale příjem e-mailů ještě není zapnutý.</p>'
          : `<form method="post" action="${base}/adresa"><button type="submit">Vytvořit adresu pro výpisy</button></form>`;

    const senderList = senders.results.length
      ? `<ul>${senders.results
          .map(
            (s) =>
              `<li><code>${escape(s.pattern)}</code> <form class="inline" method="post" action="${base}/odesilatele/smazat">` +
              `<input type="hidden" name="pattern" value="${escape(s.pattern)}"><button class="secondary" type="submit">Odebrat</button></form></li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">Zatím žádní. Bez povoleného odesílatele se nic nenahraje.</p>';

    const inboundTable = inbound.results.length
      ? `<div class="table-wrap"><table><thead><tr><th>Přijato</th><th>Od</th><th>Předmět</th><th>Stav</th></tr></thead><tbody>${inbound.results
          .map(
            (r) =>
              `<tr><td class="nowrap">${escape(formatDateTime(r.received_at))}</td>` +
              `<td>${escape(r.header_from ?? r.envelope_from)}</td>` +
              `<td>${escape(r.subject ?? '')}${r.snippet ? `<details><summary>Text zprávy</summary><p class="muted message-text">${escape(r.snippet)}</p></details>` : ''}</td>` +
              `<td><span class="badge ${escape(r.status)}">${escape(STATUS[r.status] ?? r.status)}</span>${describeResult(r.result, tenant.tenantId)}` +
              (r.status === 'sender_not_allowed'
                ? `<form method="post" action="${base}/prijate/${encodeURIComponent(r.id)}/povolit">` +
                  `<button type="submit">Povolit ${escape(normalizeAddress(r.header_from ?? r.envelope_from) ?? '')} a nahrát</button></form>`
                : '') +
              (r.attachments === 0 &&
              ['no_pdf', 'processed'].includes(r.status) &&
              parseAlert(r.snippet)
                ? `<form method="post" action="${base}/prijate/${encodeURIComponent(r.id)}/zpracovat"><button class="secondary" type="submit">Zpracovat oznámení</button></form>`
                : '') +
              '</td></tr>',
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">Žádné e-maily.</p>';
    const filters = filterForm(
      `${base}#prijate`,
      [
        selectField(
          'stav',
          'Stav',
          [[UNFINISHED, 'nezpracované'], ...Object.entries(STATUS)],
          filter.stav,
        ),
        textField('od', 'Od', filter.od),
        textField('hledat', 'Předmět nebo text', filter.hledat),
      ],
      Object.values(filter).some((v) => v !== ''),
    );
    const pages = pager(base, filter, pageNo, total?.n ?? 0, '#prijate');

    return c.html(
      page(
        'Výpisy e-mailem',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/vypisy">← Výpisy</a></p>` +
          `<h1>Výpisy e-mailem</h1><div class="card">${address}</div>` +
          `<h2>Povolení odesílatelé</h2><div class="card">${senderList}
           <form class="inline" method="post" action="${base}/odesilatele">
             <label>Adresa nebo doména <input name="pattern" placeholder="jan@example.com nebo @banka.cz" required></label>
             <button type="submit">Přidat</button>
           </form>
           <p class="muted">Adresu můžeš zadat přímo v internetovém bankovnictví. Když přijde výpis od odesílatele, který tu ještě není, najdeš ho níže v přijatých e-mailech a povolíš ho jedním klikem.</p></div>` +
          `<h2>Hesla k zamčeným PDF</h2><div class="card">${passwordNotice}${passwordList}${passwordForm}
           <p class="muted">Některé banky posílají výpisy zamčené heslem. Hesla se ukládají zašifrovaně a už se nezobrazí. Aplikace jimi zkusí otevřít každé zamčené PDF a po uložení hesla znovu zpracuje výpisy, které dřív otevřít nešly.</p></div>` +
          `<h2 id="prijate">Přijaté e-maily</h2>${filters}${inboundTable}${pages}`,
        userActions(c.get('user').email),
      ),
    );
  });

  app.post('/prijate/:emailId/zpracovat', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const emailId = c.req.param('emailId');
    const row = await tenant
      .prepare(
        `SELECT envelope_from, header_from, snippet, status, result FROM inbound_emails
       WHERE tenant_id = ?1 AND id = ?2 AND attachments = 0 AND status IN ('no_pdf', 'processed')`,
        emailId,
      )
      .first<{
        envelope_from: string;
        header_from: string | null;
        snippet: string | null;
        status: string;
        result: string | null;
      }>();
    if (!row) return c.notFound();
    const senders = await tenant
      .prepare('SELECT pattern FROM email_senders WHERE tenant_id = ?1')
      .all<{ pattern: string }>();
    if (
      !senderAllowed(
        senders.results.map((s) => s.pattern),
        [row.envelope_from, row.header_from],
      )
    ) {
      return c.text('Odesílatel není povolený', 400);
    }
    const alert = await importAlertText(tenant, row.snippet, user.id);
    if (!alert) return c.text('Text zprávy není podporované platební oznámení', 400);
    const after = { status: 'processed', result: JSON.stringify([alert]) };
    await tenant.batch([
      tenant.prepare(
        `UPDATE inbound_emails SET status = ?3, result = ?4 WHERE tenant_id = ?1 AND id = ?2`,
        emailId,
        after.status,
        after.result,
      ),
      audit(
        tenant,
        user.id,
        'inbound_emails',
        emailId,
        'update',
        { status: row.status, result: row.result },
        after,
      ),
    ]);
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email#prijate`, 303);
  });

  app.post('/prijate/:emailId/povolit', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const emailId = c.req.param('emailId');
    const row = await tenant
      .prepare(
        `SELECT envelope_from, header_from, snippet FROM inbound_emails
         WHERE tenant_id = ?1 AND id = ?2 AND status = 'sender_not_allowed'`,
        emailId,
      )
      .first<{ envelope_from: string; header_from: string | null; snippet: string | null }>();
    if (!row) return c.notFound();
    const pattern = normalizeAddress(row.header_from ?? row.envelope_from);
    if (!pattern) return c.text('Odesílatel nemá platnou adresu', 400);
    await tenant.batch([
      tenant.prepare(
        'INSERT INTO email_senders (tenant_id, pattern) VALUES (?1, ?2) ON CONFLICT DO NOTHING',
        pattern,
      ),
      audit(tenant, user.id, 'email_senders', pattern, 'insert', null, { pattern }),
    ]);

    const prefix = quarantinePrefix(tenant.tenantId, emailId);
    const listed = await c.env.FILES.list({ prefix, include: ['customMetadata'] });
    const attachments = [];
    for (const object of listed.objects.sort((a, b) => a.key.localeCompare(b.key))) {
      const body = await c.env.FILES.get(object.key);
      if (!body) continue;
      const name = object.customMetadata?.filename;
      attachments.push({
        filename: name ? decodeURIComponent(name) : null,
        data: new Uint8Array(await body.arrayBuffer()),
      });
    }
    const results = await importAttachments(
      tenant,
      c.env.FILES,
      attachments,
      user.id,
      c.env.PDF_PASSWORD_KEY,
    );
    if (attachments.length === 0) {
      const alert = await importAlertText(tenant, row.snippet, user.id);
      if (alert) results.push(alert);
    }
    await tenant
      .prepare(
        `UPDATE inbound_emails SET status = 'processed', result = ?3 WHERE tenant_id = ?1 AND id = ?2`,
        emailId,
        JSON.stringify(results),
      )
      .run();
    if (listed.objects.length) await c.env.FILES.delete(listed.objects.map((o) => o.key));
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email`, 303);
  });

  app.post('/adresa', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const before = await tenant
      .prepare('SELECT local_part, short_local_part FROM email_inboxes WHERE tenant_id = ?1')
      .first<{ local_part: string; short_local_part: string | null }>();
    const localPart = newLocalPart();
    const statements = [
      tenant.prepare(
        `INSERT INTO email_inboxes (tenant_id, local_part) VALUES (?1, ?2)
         ON CONFLICT (tenant_id) DO UPDATE SET local_part = excluded.local_part,
           short_local_part = NULL, created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        localPart,
      ),
      audit(
        tenant,
        user.id,
        'email_inboxes',
        tenant.tenantId,
        before ? 'update' : 'insert',
        before,
        { local_part: localPart, short_local_part: null },
      ),
    ];
    if (!before) {
      const pattern = normalizePattern(user.email);
      if (pattern) {
        statements.push(
          tenant.prepare(
            'INSERT INTO email_senders (tenant_id, pattern) VALUES (?1, ?2) ON CONFLICT DO NOTHING',
            pattern,
          ),
          audit(tenant, user.id, 'email_senders', pattern, 'insert', null, { pattern }),
        );
      }
    }
    await tenant.batch(statements);
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email`, 303);
  });

  app.post('/odesilatele', async (c) => {
    const tenant = c.get('tenant');
    const body = await c.req.parseBody();
    const pattern = typeof body.pattern === 'string' ? normalizePattern(body.pattern) : null;
    if (!pattern) return c.text('Zadej e-mailovou adresu nebo doménu ve tvaru @banka.cz', 400);
    await tenant.batch([
      tenant.prepare(
        'INSERT INTO email_senders (tenant_id, pattern) VALUES (?1, ?2) ON CONFLICT DO NOTHING',
        pattern,
      ),
      audit(tenant, c.get('user').id, 'email_senders', pattern, 'insert', null, { pattern }),
    ]);
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email`, 303);
  });

  app.post('/odesilatele/smazat', async (c) => {
    const tenant = c.get('tenant');
    const body = await c.req.parseBody();
    const pattern = typeof body.pattern === 'string' ? body.pattern : '';
    const deleted = await tenant
      .prepare(
        'DELETE FROM email_senders WHERE tenant_id = ?1 AND pattern = ?2 RETURNING pattern',
        pattern,
      )
      .first();
    if (deleted) {
      await audit(
        tenant,
        c.get('user').id,
        'email_senders',
        pattern,
        'delete',
        { pattern },
        null,
      ).run();
    }
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email`, 303);
  });

  app.post('/hesla', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const key = c.env.PDF_PASSWORD_KEY;
    if (!key) return c.text('Ukládání hesel není zapnuté', 503);
    const body = await c.req.parseBody();
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 100) : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!label || !password || password.length > 200) return c.text('Vyplň popis a heslo', 400);
    const id = crypto.randomUUID();
    const sealed = await encryptPassword(key, tenant.tenantId, password);
    await tenant.batch([
      tenant.prepare(
        'INSERT INTO pdf_passwords (id, tenant_id, label, iv, ciphertext) VALUES (?2, ?1, ?3, ?4, ?5)',
        id,
        label,
        sealed.iv,
        sealed.ciphertext,
      ),
      audit(tenant, user.id, 'pdf_passwords', id, 'insert', null, { label }),
    ]);
    const { locked, opened } = await retryLockedStatements(tenant, c.env.FILES, key, user.id);
    const q = new URLSearchParams({ zamcenych: String(locked), otevreno: String(opened) });
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email?${q}`, 303);
  });

  app.post('/hesla/smazat', async (c) => {
    const tenant = c.get('tenant');
    const body = await c.req.parseBody();
    const id = typeof body.id === 'string' ? body.id : '';
    const deleted = await tenant
      .prepare('DELETE FROM pdf_passwords WHERE tenant_id = ?1 AND id = ?2 RETURNING label', id)
      .first<{ label: string }>();
    if (deleted) {
      await audit(
        tenant,
        c.get('user').id,
        'pdf_passwords',
        id,
        'delete',
        { label: deleted.label },
        null,
      ).run();
    }
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy/email`, 303);
  });

  return app;
}
