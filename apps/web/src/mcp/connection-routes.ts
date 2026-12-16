import { Hono, type Context } from 'hono';
import { setFlash } from '../flash';
import { confirmAction, confirmed, button, callout } from '../ui';
import { escape, formatDateTime, page, tenantPage, userActions } from '../layout';
import { MODULE_NAMES } from '../household';
import { listMemberships, parseModules, TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { mcpConfig, SCOPE_WRITE } from './config';
import {
  connectionCutoff,
  grantStatements,
  isLevel,
  LEVEL_LABELS,
  mayConnect,
  revokeConnections,
  type Grant,
} from './connections';
import { grantsTable, parseGrants } from './grants-form';

export const ACCOUNT_CONNECTIONS_PATH = '/pripojene-aplikace';

type ConnectionRow = {
  id: string;
  client_name: string;
  redirect_host: string;
  scopes: string;
  created_at: string;
};

type GrantRow = { connection_id: string; tenant_id: string; level: string; modules: string | null };

const toGrant = (row: GrantRow): Grant | null =>
  isLevel(row.level) ? { level: row.level, modules: parseModules(row.modules) } : null;

/** Aktivní připojení uživatele; patří uživateli, ne domácnosti. */
async function ownConnections(db: D1Database, userId: string): Promise<ConnectionRow[]> {
  const rows = await db
    .prepare(
      `SELECT id, client_name, redirect_host, scopes, created_at FROM mcp_connections
       WHERE user_id = ?1 AND revoked_at IS NULL AND created_at > ?2 ORDER BY created_at DESC`,
    )
    .bind(userId, connectionCutoff())
    .all<ConnectionRow>();
  return rows.results;
}

async function ownGrants(db: D1Database, userId: string): Promise<GrantRow[]> {
  const rows = await db
    .prepare(
      'SELECT connection_id, tenant_id, level, modules FROM mcp_connection_households WHERE user_id = ?1',
    )
    .bind(userId)
    .all<GrantRow>();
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

const address = (c: Context<AppEnv>) => {
  const config = mcpConfig(c.env);
  return config
    ? `<p>Adresa MCP serveru pro Claude nebo jiného klienta: <code>${escape(config.resource)}</code></p>`
    : '<p class="muted">MCP zatím není nastavené.</p>';
};

const STATUS: Record<string, string> = {
  ulozeno: 'Přístup připojení je uložený.',
  zruseno: 'Připojení je zrušené.',
};

/** Můj účet › Připojené aplikace: připojení uživatele a jeho přístup k jednotlivým domácnostem. */
export function accountConnectionRoutes() {
  const app = new Hono<AppEnv>();

  const render = async (c: Context<AppEnv>, error = '', status: 200 | 400 = 200) => {
    const user = c.get('user');
    const db = c.env.DB;
    const memberships = (await listMemberships(db, user.id)).filter(mayConnect);
    const grants = await ownGrants(db, user.id);
    const cards = (await ownConnections(db, user.id)).map((r) => {
      const current = new Map<string, Grant>();
      for (const g of grants) {
        const grant = g.connection_id === r.id ? toGrant(g) : null;
        if (grant) current.set(g.tenant_id, grant);
      }
      const action = `${ACCOUNT_CONNECTIONS_PATH}/${encodeURIComponent(r.id)}`;
      return (
        `<section class="card"><h2>${escape(r.client_name)}</h2>` +
        `<p class="muted">${escape(r.redirect_host)} · povoleno ${escape(formatDateTime(r.created_at))}${r.scopes.includes(SCOPE_WRITE) ? '' : ' · aplikace žádala jen o čtení'}</p>` +
        `<form method="post" action="${escape(action)}">${grantsTable(memberships, r.scopes.split(' '), current)}` +
        `<p class="actions">${button('Uložit přístup', { icon: 'check' })}</p></form>` +
        confirmAction({
          action: `${action}/zrusit`,
          text: 'Zrušit připojení',
          icon: 'unlink',
          question: `Zrušit připojení aplikace ${r.client_name} ke všem domácnostem? Pro další použití ji bude potřeba připojit znovu.`,
          confirm: 'Ano, zrušit připojení',
        }) +
        '</section>'
      );
    });
    const note = STATUS[c.req.query('stav') ?? ''];
    return c.html(
      page(
        'Připojené aplikace',
        '<h1>Připojené aplikace</h1>' +
          (error ? callout('error', `<p>${escape(error)}</p>`) : '') +
          (note ? callout('info', `<p>${escape(note)}</p>`) : '') +
          address(c) +
          '<p>Jedno připojení může pracovat s víc domácnostmi; u každé určíte úroveň a moduly. Domácnost, do které získáte přístup později, je bez přístupu, dokud ji tu nepovolíte.</p>' +
          (cards.join('') || '<p class="muted">Žádné připojené aplikace.</p>'),
        userActions(user.email),
      ),
      status,
    );
  };

  app.get('/', (c) => render(c));

  app.post('/:id', async (c) => {
    const user = c.get('user');
    const db = c.env.DB;
    const id = c.req.param('id');
    const connection = (await ownConnections(db, user.id)).find((r) => r.id === id);
    if (!connection) return c.notFound();
    const memberships = (await listMemberships(db, user.id)).filter(mayConnect);
    const parsed = parseGrants(
      (await c.req.parseBody({ all: true })) as Record<string, unknown>,
      memberships,
      connection.scopes.split(' '),
    );
    if (typeof parsed === 'string') return render(c, parsed, 400);
    const before = new Map(
      (await ownGrants(db, user.id))
        .filter((g) => g.connection_id === id)
        .map((g) => [g.tenant_id, toGrant(g)]),
    );
    const statements = memberships.flatMap((m) =>
      parsed.has(m.tenantId)
        ? grantStatements(
            new TenantScope(db, m),
            user.id,
            id,
            user.id,
            before.get(m.tenantId) ?? null,
            parsed.get(m.tenantId) ?? null,
          )
        : [],
    );
    if (statements.length) await db.batch(statements);
    return c.redirect(`${ACCOUNT_CONNECTIONS_PATH}?stav=ulozeno`, 303);
  });

  app.post('/:id/zrusit', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    if (!(await ownConnections(c.env.DB, userId)).some((r) => r.id === id)) return c.notFound();
    if (!confirmed(await c.req.parseBody())) {
      return render(c, 'Akci je potřeba výslovně potvrdit. Nic se nezměnilo.', 400);
    }
    await c.env.DB.batch(revokeConnections(c.env.DB, userId, 'id', id, 'ui'));
    await revokeGrants(c.env, userId, id);
    return c.redirect(`${ACCOUNT_CONNECTIONS_PATH}?stav=zruseno`, 303);
  });

  return app;
}

type HouseholdRow = GrantRow & {
  client_name: string;
  redirect_host: string;
  created_at: string;
  user_id: string;
  email: string;
  name: string | null;
};

/**
 * Připojené aplikace v domácnosti: vlastník vidí připojení všech členů k této domácnosti, ostatní
 * jen svá. Přístup jde tady jen odebrat, nikdy zvýšit.
 */
async function householdGrants(tenant: TenantScope, userId: string): Promise<HouseholdRow[]> {
  const owner = tenant.membership.role === 'owner';
  const rows = await tenant
    .prepare(
      `SELECT h.connection_id, h.tenant_id, h.level, h.modules, c.client_name, c.redirect_host,
         c.created_at, c.user_id, u.email, u.name
       FROM mcp_connection_households h
       JOIN mcp_connections c ON c.id = h.connection_id
       JOIN users u ON u.id = c.user_id
       WHERE h.tenant_id = ?1 AND c.revoked_at IS NULL AND c.created_at > ?2
         AND (?3 = 1 OR c.user_id = ?4)
       ORDER BY u.email, c.created_at DESC`,
      connectionCutoff(),
      owner ? 1 : 0,
      userId,
    )
    .all<HouseholdRow>();
  return rows.results;
}

export function connectionRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    const user = c.get('user');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}`;
    const owner = tenant.membership.role === 'owner';
    const rows = (await householdGrants(tenant, user.id))
      .map((r) => {
        const grant = toGrant(r);
        const modules = grant?.modules
          ? grant.modules.map((m) => MODULE_NAMES[m]).join(', ')
          : 'vše, co dovolí role';
        return (
          `<tr>${owner ? `<td>${escape(r.name ?? r.email)}</td>` : ''}` +
          `<td>${escape(r.client_name)}<br><span class="muted">${escape(r.redirect_host)}</span></td>` +
          `<td>${grant ? LEVEL_LABELS[grant.level] : ''}<br><span class="muted">${escape(modules)}</span></td>` +
          `<td>${escape(formatDateTime(r.created_at))}</td>` +
          `<td>${confirmAction({
            action: `${base}/pripojeni/${encodeURIComponent(r.connection_id)}/odebrat`,
            text: 'Odebrat přístup',
            icon: 'unlink',
            question: `Odebrat aplikaci ${r.client_name} přístup k domácnosti ${tenant.membership.tenantName}? Ostatní domácnosti připojení se nemění.`,
            confirm: 'Ano, odebrat přístup',
          })}</td></tr>`
        );
      })
      .join('');
    const cols = owner ? 5 : 4;
    return c.html(
      await tenantPage(
        c,
        'Připojené aplikace',
        `<h1>Připojené aplikace</h1>${address(c)}` +
          `<p>${owner ? 'Připojení všech členů k této domácnosti. Jako vlastník můžete přístup odebrat, zvýšit ho může jen sám člen.' : 'Vaše připojení k této domácnosti.'} ` +
          `Úrovně a další domácnosti spravujete v <a href="${ACCOUNT_CONNECTIONS_PATH}">Můj účet › Připojené aplikace</a>.</p>` +
          `<div class="table-wrap"><table><thead><tr>${owner ? '<th>Uživatel</th>' : ''}<th>Aplikace</th><th>Přístup</th><th>Povoleno</th><th></th></tr></thead>` +
          `<tbody>${rows || `<tr><td class="muted" colspan="${cols}">Žádné připojené aplikace.</td></tr>`}</tbody></table></div>`,
      ),
    );
  });

  app.post('/:id/odebrat', async (c) => {
    const tenant = c.get('tenant');
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = (await householdGrants(tenant, userId)).find((r) => r.connection_id === id);
    if (!row) return c.notFound();
    const back = `/t/${encodeURIComponent(tenant.tenantId)}/pripojeni`;
    if (!confirmed(await c.req.parseBody())) {
      setFlash(c, 'confirm_required');
      return c.redirect(back, 303);
    }
    const statements = grantStatements(tenant, userId, id, row.user_id, toGrant(row), null);
    if (statements.length) await tenant.batch(statements);
    setFlash(c, 'connection_revoked');
    return c.redirect(back, 303);
  });

  return app;
}
