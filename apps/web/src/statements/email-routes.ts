import { Hono } from 'hono';
import {
  type AttachmentResult,
  importAlertText,
  importAttachments,
  importDocumentAttachments,
  inboxAddress,
  newLocalPart,
  normalizeAddress,
  normalizePattern,
  quarantinePrefix,
  senderAllowed,
} from '../email';
import { escape, formatDate, formatDateTime, tenantPage } from '../layout';
import { setFlash } from '../flash';
import { errorSummary } from '../log';
import { button, callout, confirmAction, confirmed, iconButton, infoTip } from '../ui';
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
import { retryLockedStatements } from './import';
import { informationalNotice, parseAlert } from './alerts';
import {
  describeEmailResults,
  emailResultBadge,
  loadEmailStatements,
  UNFINISHED_EMAIL_SQL,
} from './email-results';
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
const UNFINISHED_SQL = UNFINISHED_EMAIL_SQL;

interface EmailTextRow {
  envelope_from: string;
  header_from: string | null;
  snippet: string | null;
  status: string;
  result: string | null;
}

/** Kolik e-mailů bez výpisu se znovu přečte jedním kliknutím. */
const REPROCESS_LIMIT = 50;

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

export const emailsPath = (tenant: TenantScope) =>
  `/t/${encodeURIComponent(tenant.tenantId)}/emaily`;

/** Adresa s tlačítkem Kopírovat; tlačítko odkryje až skript, bez JS jde adresu označit. */
function addressLine(value: string, name: string): string {
  return `<div class="address"><code>${escape(value)}</code>${button('Kopírovat', {
    variant: 'secondary',
    icon: 'copy',
    type: 'button',
    attrs: `data-copy="${escape(value)}" aria-label="Kopírovat ${escape(name)}" hidden`,
  })}</div>`;
}

export function emailSettingsRoutes() {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.get('tenant').require('transactions', 'write');
    await next();
  });

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    const base = emailsPath(tenant);
    const domain = c.env.EMAIL_DOMAIN;
    const from = searchText(c.req.query('od'), 'Od');
    const search = searchText(c.req.query('hledat'), 'Předmět nebo text');
    const searchErrors = [from.error, search.error].filter((e) => e !== null);
    const filter = {
      stav: c.req.query('stav') ?? '',
      od: from.value,
      hledat: search.value,
    };
    const pageNo = pageNumber(c.req.query('strana'));
    const where = new Where();
    if (filter.stav === UNFINISHED) where.raw(UNFINISHED_SQL);
    else if (filter.stav) where.add((p) => `status = ${p}`, filter.stav);
    if (searchErrors.length) where.raw('0');
    else {
      if (filter.od) where.add((p) => containsSql(['header_from', 'envelope_from'], p), filter.od);
      if (filter.hledat) where.add((p) => containsSql(['subject', 'snippet'], p), filter.hledat);
    }
    const [inbox, senders, inbound, total, passwords, noPdf] = await Promise.all([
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
      tenant
        .prepare(
          `SELECT count(*) AS n FROM inbound_emails WHERE tenant_id = ?1 AND attachments = 0 AND status = 'no_pdf'`,
        )
        .first<{ n: number }>(),
    ]);
    const statementResults = await loadEmailStatements(
      tenant,
      inbound.results.map((r) => r.result),
    );
    const passwordList = passwords.length
      ? `<ul>${passwords
          .map(
            (p) =>
              `<li class="actions">${escape(p.label)} <span class="muted">(${escape(formatDate(p.created_at))})</span> ` +
              confirmAction({
                action: `${base}/hesla/smazat`,
                text: 'Smazat heslo',
                question: `Smazat uložené heslo „${p.label}“? Aplikace ho nemá v čitelné podobě, pro další zamčené výpisy ho bude potřeba zadat znovu.`,
                confirm: 'Ano, smazat heslo',
                hidden: { id: p.id },
              }) +
              '</li>',
          )
          .join('')}</ul>`
      : '<p class="muted">Zatím žádná.</p>';
    const passwordForm = c.env.PDF_PASSWORD_KEY
      ? `<form class="inline" method="post" action="${base}/hesla" autocomplete="off">
           <label>Popis <input name="label" placeholder="ČSOB výpisy" required maxlength="100"></label>
           <label>Heslo <input name="password" type="password" required maxlength="200" autocomplete="new-password"></label>
           ${button('Uložit heslo', { icon: 'save' })}
         </form>`
      : callout('warning', '<p>Ukládání hesel není zapnuté (chybí klíč PDF_PASSWORD_KEY).</p>');

    const address =
      inbox && domain
        ? `<p class="muted">Adresa domácnosti pro výpisy ${infoTip('adresa', 'Výpisy posílejte nebo přeposílejte na tuto adresu. Kratší adresa bez „+“ je pro banky, které delší adresu nepřijmou; obě vedou do stejné schránky.', 'Nápověda k adrese')}</p>
           ${addressLine(inboxAddress(inbox.local_part, domain), 'adresu domácnosti')}
           ${inbox.short_local_part ? `<p class="muted">Kratší adresa bez „+“</p>${addressLine(`${inbox.short_local_part}@${domain}`, 'kratší adresu')}` : ''}
           <p class="muted">Adresu nikomu nedávejte. Kdo ji zná a je mezi povolenými odesílateli, může nahrát výpis.</p>
           ${confirmAction({
             action: `${base}/adresa`,
             text: 'Vygenerovat novou adresu',
             icon: 'refresh',
             trigger: 'reject',
             question:
               'Vygenerovat novou adresu? Stará adresa (i ta kratší) hned přestane fungovat a vrátit ji nejde.',
             confirm: 'Ano, nová adresa',
           })}`
        : inbox
          ? '<p class="muted">Adresa je připravená, ale příjem e-mailů ještě není zapnutý.</p>'
          : `<form method="post" action="${base}/adresa">${button('Vytvořit adresu pro výpisy', { icon: 'plus' })}</form>`;

    const senderList = senders.results.length
      ? `<ul>${senders.results
          .map(
            (s) =>
              `<li class="actions"><code>${escape(s.pattern)}</code> <form class="inline" method="post" action="${base}/odesilatele/smazat">` +
              `<input type="hidden" name="pattern" value="${escape(s.pattern)}">${iconButton(`Odebrat ${s.pattern}`, 'close', { variant: 'reject' })}</form></li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">Zatím žádní. Bez povoleného odesílatele se nic nenahraje.</p>';

    const inboundTable = inbound.results.length
      ? `<div class="table-wrap"><table><thead><tr><th>Přijato</th><th>Od</th><th>Předmět</th><th>Stav</th></tr></thead><tbody>${inbound.results
          .map((r) => {
            const badge = emailResultBadge(r.status, r.result, statementResults) ?? {
              status: r.status,
              label: STATUS[r.status] ?? r.status,
            };
            return (
              `<tr><td class="nowrap">${escape(formatDateTime(r.received_at))}</td>` +
              `<td>${escape(r.header_from ?? r.envelope_from)}</td>` +
              `<td>${escape(r.subject ?? '')}${r.snippet ? `<details><summary>Text zprávy</summary><p class="muted message-text">${escape(r.snippet)}</p></details>` : ''}</td>` +
              `<td><span class="badge ${escape(badge.status)}">${escape(badge.label)}</span>${describeEmailResults(r.result, tenant.tenantId, statementResults)}` +
              (r.status === 'sender_not_allowed'
                ? `<form method="post" action="${base}/prijate/${encodeURIComponent(r.id)}/povolit">${button(`Povolit ${normalizeAddress(r.header_from ?? r.envelope_from) ?? ''} a nahrát`, { icon: 'check' })}</form>`
                : '') +
              (r.attachments === 0 &&
              ['no_pdf', 'processed'].includes(r.status) &&
              parseAlert(r.snippet)
                ? `<form method="post" action="${base}/prijate/${encodeURIComponent(r.id)}/zpracovat">${button('Zpracovat oznámení', { variant: 'secondary', icon: 'refresh' })}</form>`
                : '') +
              '</td></tr>'
            );
          })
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
        textField('od', 'Odesílatel', filter.od),
        textField('hledat', 'Předmět nebo text', filter.hledat),
      ],
      Object.values(filter).some((v) => v !== ''),
    );
    const pages = pager(base, filter, pageNo, total?.n ?? 0, '#prijate');

    return c.html(
      await tenantPage(
        c,
        'E-maily',
        `<h1>E-maily</h1><div class="card">${address}</div>` +
          `<h2 id="prijate">Přijaté e-maily</h2>${
            (noPdf?.n ?? 0) > 0
              ? `<form method="post" action="${base}/prijate/zpracovat-bez-vypisu">${button(`Znovu přečíst e-maily bez výpisu (${noPdf!.n})`, { variant: 'secondary', icon: 'refresh' })}</form>`
              : ''
          }${filters}${searchErrors.map((e) => callout('error', `<p>${escape(e)}</p>`, true)).join('')}${inboundTable}${pages}` +
          `<h2 id="odesilatele">Povolení odesílatelé</h2><div class="card">${senderList}
           <form class="inline" method="post" action="${base}/odesilatele">
             <label>Adresa nebo doména <input name="pattern" placeholder="jan@example.com nebo @banka.cz" required></label>
             ${button('Přidat', { icon: 'plus' })}
           </form>
           <p class="muted">Adresu můžete zadat přímo v internetovém bankovnictví. Když přijde výpis od odesílatele, který tu ještě není, najdete ho v přijatých e-mailech a povolíte ho jedním klikem.</p></div>` +
          `<h2 id="hesla">Hesla k zamčeným PDF ${infoTip('hesla', 'Některé banky posílají výpisy zamčené heslem. Aplikace uloženými hesly zkusí otevřít každé zamčené PDF a po uložení hesla znovu zpracuje výpisy, které dřív otevřít nešly.', 'Nápověda k heslům')}</h2><div class="card">${passwordList}${passwordForm}
           <p class="muted">Hesla se ukládají zašifrovaně a už se nezobrazí.</p></div>`,
      ),
      searchErrors.length ? 400 : 200,
    );
  });

  /** Znovu přečte text e-mailu bez příloh; null, když odesílatel není povolený nebo text nic nerozpoznal. */
  async function reprocessText(
    tenant: TenantScope,
    userId: string,
    patterns: string[],
    emailId: string,
    row: EmailTextRow,
  ): Promise<AttachmentResult | null> {
    if (!senderAllowed(patterns, [row.envelope_from, row.header_from])) return null;
    const alert = await importAlertText(tenant, row.snippet, userId);
    if (!alert) return null;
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
        userId,
        'inbound_emails',
        emailId,
        'update',
        { status: row.status, result: row.result },
        after,
      ),
    ]);
    return alert;
  }

  const senderPatterns = async (tenant: TenantScope) =>
    (
      await tenant
        .prepare('SELECT pattern FROM email_senders WHERE tenant_id = ?1')
        .all<{ pattern: string }>()
    ).results.map((s) => s.pattern);

  app.post('/prijate/zpracovat-bez-vypisu', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const rows = await tenant
      .prepare(
        `SELECT id, envelope_from, header_from, snippet, status, result FROM inbound_emails
         WHERE tenant_id = ?1 AND attachments = 0 AND status = 'no_pdf'
         ORDER BY received_at, id`,
      )
      .all<EmailTextRow & { id: string }>();
    const patterns = await senderPatterns(tenant);
    // Nerozpoznané zprávy se vyřadí dřív, než se uplatní limit, aby neblokovaly novější e-maily.
    const recognized = rows.results
      .filter(
        (r) =>
          senderAllowed(patterns, [r.envelope_from, r.header_from]) &&
          (parseAlert(r.snippet) || informationalNotice(r.snippet)),
      )
      .slice(0, REPROCESS_LIMIT);
    let done = 0;
    try {
      for (const row of recognized) {
        if (await reprocessText(tenant, user.id, patterns, row.id, row)) done++;
      }
    } catch (error) {
      // Každý e-mail se ukládá samostatně, takže zpracované zůstanou a další kliknutí naváže.
      console.error('bulk email reprocessing stopped', errorSummary(error));
      setFlash(c, 'emails_reprocess_interrupted', { n: { zpracovano: done } });
      return c.redirect(`${emailsPath(tenant)}#prijate`, 303);
    }
    setFlash(c, 'emails_reprocessed', { n: { zpracovano: done, celkem: rows.results.length } });
    return c.redirect(`${emailsPath(tenant)}#prijate`, 303);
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
      .first<EmailTextRow>();
    if (!row) return c.notFound();
    const patterns = await senderPatterns(tenant);
    if (!senderAllowed(patterns, [row.envelope_from, row.header_from])) {
      return c.text('Odesílatel není povolený', 400);
    }
    const alert = await reprocessText(tenant, user.id, patterns, emailId, row);
    if (!alert) return c.text('Text zprávy není podporované platební oznámení', 400);
    setFlash(c, 'email_processed');
    return c.redirect(`${emailsPath(tenant)}#prijate`, 303);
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
    type Held = { filename: string | null; data: Uint8Array };
    const attachments: Held[] = [];
    const originals: Held[] = [];
    const isdocs: Held[] = [];
    for (const object of listed.objects.sort((a, b) => a.key.localeCompare(b.key))) {
      const body = await c.env.FILES.get(object.key);
      if (!body) continue;
      const name = object.customMetadata?.filename;
      const item = {
        filename: name ? decodeURIComponent(name) : null,
        data: new Uint8Array(await body.arrayBuffer()),
      };
      const kind = object.customMetadata?.kind;
      (kind === 'original' ? originals : kind === 'isdoc' ? isdocs : attachments).push(item);
    }
    const results = [
      ...(await importAttachments(
        tenant,
        c.env.FILES,
        attachments,
        user.id,
        c.env.PDF_PASSWORD_KEY,
      )),
      ...(await importDocumentAttachments(tenant, c.env.FILES, { emailId, originals, isdocs })),
    ];
    if (listed.objects.length === 0) {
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
    setFlash(c, 'email_processed');
    return c.redirect(emailsPath(tenant), 303);
  });

  app.post('/adresa', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const before = await tenant
      .prepare('SELECT local_part, short_local_part FROM email_inboxes WHERE tenant_id = ?1')
      .first<{ local_part: string; short_local_part: string | null }>();
    if (before && !confirmed(await c.req.parseBody())) {
      setFlash(c, 'confirm_required');
      return c.redirect(emailsPath(tenant), 303);
    }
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
    setFlash(c, before ? 'address_regenerated' : 'address_created');
    return c.redirect(emailsPath(tenant), 303);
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
    setFlash(c, 'sender_added');
    return c.redirect(emailsPath(tenant), 303);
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
    setFlash(c, 'sender_removed');
    return c.redirect(emailsPath(tenant), 303);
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
    setFlash(c, 'password_saved', { n: { zamcenych: locked, otevreno: opened } });
    return c.redirect(emailsPath(tenant), 303);
  });

  app.post('/hesla/smazat', async (c) => {
    const tenant = c.get('tenant');
    const body = await c.req.parseBody();
    if (!confirmed(body)) {
      setFlash(c, 'confirm_required');
      return c.redirect(emailsPath(tenant), 303);
    }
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
    setFlash(c, 'password_removed');
    return c.redirect(emailsPath(tenant), 303);
  });

  return app;
}
