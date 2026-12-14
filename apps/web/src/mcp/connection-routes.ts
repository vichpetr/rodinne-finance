import { Hono } from 'hono';
import { escape, formatDateTime, page, userActions } from '../layout';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { mcpConfig } from './config';
import { connectionCutoff, revokeConnections } from './connections';

type Row = {
  id: string;
  client_name: string;
  redirect_host: string;
  scopes: string;
  created_at: string;
};

async function connections(tenant: TenantScope, userId: string): Promise<Row[]> {
  const rows = await tenant
    .prepare(
      `SELECT id, client_name, redirect_host, scopes, created_at FROM mcp_connections
       WHERE tenant_id = ?1 AND user_id = ?2 AND revoked_at IS NULL AND created_at > ?3
       ORDER BY created_at DESC`,
      userId,
      connectionCutoff(),
    )
    .all<Row>();
  return rows.results;
}

/** Úklid v KV; přístup už zastavil zápis do D1. */
async function revokeGrants(env: AppEnv['Bindings'], userId: string, connectionId: string) {
  const helpers = env.OAUTH_PROVIDER;
  if (!helpers) return;
  const user = encodeURIComponent(userId);
  let cursor: string | undefined;
  do {
    const list = await helpers.listUserGrants(user, cursor ? { cursor } : {});
    for (const grant of list.items) {
      if ((grant.metadata as { connectionId?: string } | null)?.connectionId === connectionId) {
        await helpers.revokeGrant(grant.id, user);
      }
    }
    cursor = list.cursor;
  } while (cursor);
}

/** Vlastní připojené MCP aplikace přihlášeného uživatele v dané rodině. */
export function connectionRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    const config = mcpConfig(c.env);
    const base = `/t/${encodeURIComponent(tenant.tenantId)}`;
    const rows = (await connections(tenant, c.get('user').id))
      .map(
        (r) =>
          `<tr><td>${escape(r.client_name)}<br><span class="muted">${escape(r.redirect_host)}</span></td>` +
          `<td>${r.scopes.includes('mcp:write') ? 'čtení a zápis' : 'čtení'}</td><td>${escape(formatDateTime(r.created_at))}</td>` +
          `<td><form class="inline" method="post" action="${base}/pripojeni/${encodeURIComponent(r.id)}/zrusit">` +
          '<button class="secondary" type="submit">Zrušit přístup</button></form></td></tr>',
      )
      .join('');
    const address = config
      ? `<p>Adresa MCP serveru pro Claude nebo jiného klienta: <code>${escape(config.resource)}</code></p>`
      : '<p class="muted">MCP zatím není nastavené.</p>';
    return c.html(
      page(
        'Připojené aplikace',
        `<p><a href="${base}/">← ${escape(tenant.membership.tenantName)}</a></p><h1>Připojené aplikace</h1>${address}` +
          '<div class="table-wrap"><table><thead><tr><th>Aplikace</th><th>Rozsah</th><th>Povoleno</th><th></th></tr></thead>' +
          `<tbody>${rows || '<tr><td class="muted" colspan="4">Žádné připojené aplikace.</td></tr>'}</tbody></table></div>`,
        userActions(c.get('user').email),
      ),
    );
  });

  app.post('/:id/zrusit', async (c) => {
    const tenant = c.get('tenant');
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const own = await tenant
      .prepare(
        'SELECT id FROM mcp_connections WHERE tenant_id = ?1 AND id = ?2 AND user_id = ?3 AND revoked_at IS NULL',
        id,
        userId,
      )
      .first();
    if (!own) return c.notFound();
    await tenant.batch(revokeConnections(tenant, userId, 'id', id, 'ui'));
    await revokeGrants(c.env, userId, id);
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/pripojeni`, 303);
  });

  return app;
}
