import { Hono } from 'hono';
import { type AttachmentResult, inboxAddress, newLocalPart, normalizePattern } from '../email';
import { escape, page, userActions } from '../layout';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';

const STATUS: Record<string, string> = {
  processed: 'zpracováno',
  sender_not_allowed: 'nepovolený odesílatel',
  no_pdf: 'bez PDF',
  error: 'chyba',
};

const RESULT: Record<string, string> = {
  imported: 'nahráno',
  duplicate: 'už nahráno',
  needs_review: 'ke kontrole',
  failed: 'nečitelné',
  error: 'chyba',
};

interface InboundRow {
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

function describeResult(json: string | null): string {
  if (!json) return '';
  const items = JSON.parse(json) as AttachmentResult[];
  return items
    .map(
      (r) =>
        `<div>${escape(r.filename ?? 'příloha')}: ${escape(RESULT[r.status] ?? r.status)}` +
        (r.status === 'imported' ? ` (${r.imported} nových, ${r.skipped} už evidovaných)` : '') +
        (r.message && r.status !== 'imported'
          ? ` <span class="error-text">${escape(r.message)}</span>`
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
    const [inbox, senders, inbound] = await Promise.all([
      tenant
        .prepare('SELECT local_part FROM email_inboxes WHERE tenant_id = ?1')
        .first<{ local_part: string }>(),
      tenant
        .prepare('SELECT pattern FROM email_senders WHERE tenant_id = ?1 ORDER BY pattern')
        .all<{ pattern: string }>(),
      tenant
        .prepare(
          `SELECT received_at, envelope_from, header_from, subject, status, result, snippet
           FROM inbound_emails WHERE tenant_id = ?1 ORDER BY received_at DESC LIMIT 30`,
        )
        .all<InboundRow>(),
    ]);

    const address =
      inbox && domain
        ? `<p>Výpisy posílej nebo přeposílej na adresu:</p><p class="address"><code>${escape(inboxAddress(inbox.local_part, domain))}</code></p>
           <p class="muted">Adresu nikomu nedávej. Kdo ji zná a je mezi povolenými odesílateli, může nahrát výpis.</p>
           <form class="inline" method="post" action="${base}/adresa"><button class="secondary" type="submit">Vygenerovat novou adresu</button></form>
           <span class="muted">Stará adresa pak přestane fungovat.</span>`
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
              `<tr><td class="nowrap">${escape(r.received_at.slice(0, 16).replace('T', ' '))}</td>` +
              `<td>${escape(r.header_from ?? r.envelope_from)}</td>` +
              `<td>${escape(r.subject ?? '')}${r.snippet ? `<details><summary>Text zprávy</summary><p class="muted">${escape(r.snippet)}</p></details>` : ''}</td>` +
              `<td><span class="badge ${escape(r.status)}">${escape(STATUS[r.status] ?? r.status)}</span>${describeResult(r.result)}</td></tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">Zatím nepřišel žádný e-mail.</p>';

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
           <p class="muted">Při přeposílání z Gmailu stačí povolit svou Gmail adresu. Ověřovací e-mail od Gmailu najdeš níže v přijatých zprávách.</p></div>` +
          `<h2>Přijaté e-maily</h2>${inboundTable}`,
        userActions(c.get('user').email),
      ),
    );
  });

  app.post('/adresa', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const before = await tenant
      .prepare('SELECT local_part FROM email_inboxes WHERE tenant_id = ?1')
      .first<{ local_part: string }>();
    const localPart = newLocalPart();
    const statements = [
      tenant.prepare(
        `INSERT INTO email_inboxes (tenant_id, local_part) VALUES (?1, ?2)
         ON CONFLICT (tenant_id) DO UPDATE SET local_part = excluded.local_part,
           created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        localPart,
      ),
      audit(
        tenant,
        user.id,
        'email_inboxes',
        tenant.tenantId,
        before ? 'update' : 'insert',
        before,
        { local_part: localPart },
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

  return app;
}
