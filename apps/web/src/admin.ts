import { Hono, type Context } from 'hono';
import {
  ADMIN_FLASH_SCOPE,
  readFlash,
  renderToast,
  setFlash,
  toastOf,
  type FlashKey,
} from './flash';
import { audit } from './household';
import { escape, formatDateTime, page, userActions } from './layout';
import { TenantScope, type Role } from './tenancy';
import { button, callout, confirmAction, confirmed, linkButton } from './ui';
import { UI_JS_URL } from './ui-script';
import type { AppEnv } from './types';

/**
 * Správa domácností (RFIN-60): jen pro globálního správce aplikace (`users.is_app_admin`).
 * Správce tu vidí jen název, vlastníky a počty; data rodiny čte jen tam, kde je sám členem.
 */
const BASE = '/sprava/domacnosti';

const ROLE_LABELS: Record<Role, string> = { owner: 'vlastník', member: 'člen', guest: 'host' };

interface TenantRow {
  id: string;
  name: string;
  archived_at: string | null;
  owners: string | null;
  members: number;
}

interface MemberRow {
  user_id: string;
  email: string;
  role: Role;
  modules: string | null;
}

interface AllowedUser {
  id: string;
  email: string;
  name: string | null;
}

/** Zápisy a počty jdou přes TenantScope dotčené rodiny; role jen splňuje typ, oprávnění řeší is_app_admin. */
const scopeOf = (db: D1Database, id: string, name = '') =>
  new TenantScope(db, { tenantId: id, tenantName: name, role: 'member', modules: null });

const detailPath = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

function done(c: Context<AppEnv>, key: FlashKey, location: string): Response {
  setFlash(c, key, {}, ADMIN_FLASH_SCOPE);
  return c.redirect(location, 303);
}

function adminPage(c: Context<AppEnv>, title: string, body: string): string {
  const flash = readFlash(c, ADMIN_FLASH_SCOPE).payload;
  const toasts = flash ? renderToast(toastOf(flash)) : '';
  return page(
    title,
    `<section class="toasts" aria-label="Oznámení" data-toasts>${toasts}</section>` +
      `<div class="admin">${body}</div>`,
    userActions(c.get('user').email),
    `<script src="${UI_JS_URL}" defer></script>`,
  );
}

const text = (body: Record<string, unknown>, name: string) => {
  const v = body[name];
  return typeof v === 'string' ? v.trim() : '';
};

const validName = (name: string) => name.length > 0 && name.length <= 100;

async function allowedUsers(db: D1Database): Promise<AllowedUser[]> {
  return (
    await db
      .prepare('SELECT id, email, name FROM users WHERE disabled = 0 ORDER BY email')
      .all<AllowedUser>()
  ).results;
}

function ownerSelect(users: AllowedUser[], selected: string | null): string {
  return (
    `<select name="owner" required aria-label="Vlastník"><option value="">– vyberte –</option>` +
    users
      .map(
        (u) =>
          `<option value="${escape(u.id)}"${u.id === selected ? ' selected' : ''}>${escape(u.name ? `${u.name} (${u.email})` : u.email)}</option>`,
      )
      .join('') +
    '</select>'
  );
}

async function loadTenant(db: D1Database, id: string) {
  return db
    .prepare('SELECT id, name, archived_at FROM tenants WHERE id = ?1')
    .bind(id)
    .first<{ id: string; name: string; archived_at: string | null }>();
}

async function members(scope: TenantScope): Promise<MemberRow[]> {
  return (
    await scope
      .prepare(
        `SELECT m.user_id, u.email, m.role, m.modules FROM memberships m
         JOIN users u ON u.id = m.user_id WHERE m.tenant_id = ?1
         ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, u.email`,
      )
      .all<MemberRow>()
  ).results;
}

export function adminRoutes() {
  const app = new Hono<AppEnv>();

  // Aktuální hodnota z D1 při každém požadavku (getSessionUser); nesprávce nemá poznat, že stránka existuje.
  app.use('*', async (c, next) => {
    if (!c.get('user').isAppAdmin) return c.notFound();
    await next();
  });

  app.get('/', (c) => c.redirect(BASE));

  app.get('/domacnosti', async (c) => {
    const db = c.env.DB;
    const tenants = (
      await db
        .prepare(
          `SELECT t.id, t.name, t.archived_at,
             (SELECT group_concat(u.email, ', ') FROM memberships m JOIN users u ON u.id = m.user_id
                WHERE m.tenant_id = t.id AND m.role = 'owner') AS owners,
             (SELECT COUNT(*) FROM memberships m WHERE m.tenant_id = t.id) AS members
           FROM tenants t ORDER BY t.archived_at IS NOT NULL, t.name`,
        )
        .all<TenantRow>()
    ).results;
    const accountCounts = tenants.length
      ? await db.batch<{ n: number }>(
          tenants.map((t) =>
            scopeOf(db, t.id).prepare(
              'SELECT COUNT(*) AS n FROM accounts WHERE tenant_id = ?1 AND closed_at IS NULL',
            ),
          ),
        )
      : [];
    const rows = tenants
      .map((t, i) => {
        const archived = t.archived_at !== null;
        const action = archived
          ? `<form class="inline" method="post" action="${detailPath(t.id)}/obnovit">${button('Obnovit', { variant: 'secondary', icon: 'undo' })}</form>`
          : confirmAction({
              action: `${detailPath(t.id)}/archivovat`,
              text: 'Archivovat',
              icon: 'archive',
              trigger: 'reject',
              question: `Archivovat domácnost ${t.name}? Nikomu se pak nenabídne ani neotevře, připojené aplikace a záloha na Disk se zastaví. Data se nemažou a domácnost jde obnovit.`,
              confirm: 'Ano, archivovat',
            });
        return (
          `<tr${archived ? ' class="muted"' : ''}><td><strong>${escape(t.name)}</strong>` +
          (archived
            ? `<br><small>Archivováno ${escape(formatDateTime(t.archived_at))}</small>`
            : '') +
          `</td><td>${t.owners ? escape(t.owners) : '<span class="error-text">bez vlastníka</span>'}</td>` +
          `<td>${t.members}</td><td>${accountCounts[i]?.results[0]?.n ?? 0}</td>` +
          `<td><div class="actions">${linkButton('Upravit', detailPath(t.id), { variant: 'secondary', icon: 'edit' })}${action}</div></td></tr>`
        );
      })
      .join('');
    return c.html(
      adminPage(
        c,
        'Správa domácností',
        `<div class="admin-head"><h1>Správa domácností</h1>${linkButton('Nová domácnost', `${BASE}/nova`, { icon: 'plus' })}</div>` +
          '<p class="muted">Jen pro správce aplikace. Členy a přístupy uvnitř domácnosti spravuje její vlastník v menu Domácnost / Členové a přístupy.</p>' +
          `<div class="table-wrap"><table><thead><tr><th scope="col">Domácnost</th><th scope="col">Vlastník</th><th scope="col">Členů</th><th scope="col">Účtů</th><th scope="col">Akce</th></tr></thead>` +
          `<tbody>${rows || '<tr><td colspan="5" class="muted">Zatím žádné domácnosti.</td></tr>'}</tbody></table></div>` +
          '<p><a href="/">← Zpět do aplikace</a></p>',
      ),
    );
  });

  app.get('/domacnosti/nova', async (c) => {
    const users = await allowedUsers(c.env.DB);
    return c.html(
      adminPage(
        c,
        'Nová domácnost',
        `<p><a href="${BASE}">← Správa domácností</a></p><h1>Nová domácnost</h1>` +
          `<form class="card stack" method="post" action="${BASE}">` +
          '<label>Název <input name="name" required maxlength="100"></label>' +
          `<label>Vlastník ${ownerSelect(users, null)}</label>` +
          '<p class="muted">Vlastníkem může být jen uživatel s povoleným přihlášením do aplikace. Další členy přidá vlastník sám.</p>' +
          `${button('Založit domácnost', { icon: 'plus' })}</form>`,
      ),
    );
  });

  app.post('/domacnosti', async (c) => {
    const body = await c.req.parseBody();
    const name = text(body, 'name');
    const ownerId = text(body, 'owner');
    if (!validName(name)) return done(c, 'household_name_invalid', `${BASE}/nova`);
    if (!(await allowedUsers(c.env.DB)).some((u) => u.id === ownerId))
      return done(c, 'owner_invalid', `${BASE}/nova`);
    const scope = scopeOf(c.env.DB, crypto.randomUUID(), name);
    const adminId = c.get('user').id;
    await scope.batch([
      scope.prepare('INSERT INTO tenants (id, name) SELECT ?1 AS tenant_id, ?2', name),
      scope.prepare(
        "INSERT INTO memberships (tenant_id, user_id, role) VALUES (?1, ?2, 'owner')",
        ownerId,
      ),
      audit(scope, adminId, 'tenants', scope.tenantId, 'insert', null, { name }),
      audit(scope, adminId, 'memberships', ownerId, 'insert', null, {
        role: 'owner',
        modules: null,
      }),
    ]);
    return done(c, 'household_created', BASE);
  });

  app.get('/domacnosti/:id', async (c) => {
    const tenant = await loadTenant(c.env.DB, c.req.param('id'));
    if (!tenant) return c.notFound();
    const [rows, users] = await Promise.all([
      members(scopeOf(c.env.DB, tenant.id)),
      allowedUsers(c.env.DB),
    ]);
    const owners = rows.filter((m) => m.role === 'owner');
    const path = detailPath(tenant.id);
    const memberList = rows
      .map((m) => `<tr><td>${escape(m.email)}</td><td>${ROLE_LABELS[m.role]}</td></tr>`)
      .join('');
    const status = tenant.archived_at
      ? callout(
          'warning',
          `Domácnost je archivovaná od ${escape(formatDateTime(tenant.archived_at))}. Nikomu se nenabízí ani neotevře.` +
            `<form class="inline" method="post" action="${path}/obnovit">${button('Obnovit', { variant: 'secondary', icon: 'undo' })}</form>`,
        )
      : confirmAction({
          action: `${path}/archivovat`,
          text: 'Archivovat domácnost',
          icon: 'archive',
          trigger: 'reject',
          question: `Archivovat domácnost ${tenant.name}? Nikomu se pak nenabídne ani neotevře, připojené aplikace a záloha na Disk se zastaví. Data se nemažou a domácnost jde obnovit.`,
          confirm: 'Ano, archivovat',
        });
    return c.html(
      adminPage(
        c,
        tenant.name,
        `<p><a href="${BASE}">← Správa domácností</a></p><h1>${escape(tenant.name)}</h1>` +
          `<div class="card"><form class="inline" method="post" action="${path}/nazev">` +
          `<label>Název <input name="name" value="${escape(tenant.name)}" required maxlength="100"></label>` +
          `${button('Přejmenovat', { icon: 'save' })}</form></div>` +
          `<h2>Vlastník</h2><div class="card"><form class="inline" method="post" action="${path}/vlastnik">` +
          `<label>Vlastník ${ownerSelect(users, owners.length === 1 ? owners[0]!.user_id : null)}</label>` +
          `${button('Nastavit vlastníka', { icon: 'save' })}</form>` +
          '<p class="muted">Vybraný uživatel se stane vlastníkem; dosavadní vlastníci zůstanou v domácnosti jako členové.</p></div>' +
          `<h2>Uživatelé s přístupem</h2><div class="table-wrap"><table><thead><tr><th scope="col">E-mail</th><th scope="col">Role</th></tr></thead>` +
          `<tbody>${memberList || '<tr><td colspan="2" class="muted">Nikdo.</td></tr>'}</tbody></table></div>` +
          `<h2>Archivace</h2>${status}`,
      ),
    );
  });

  app.post('/domacnosti/:id/nazev', async (c) => {
    const tenant = await loadTenant(c.env.DB, c.req.param('id'));
    if (!tenant) return c.notFound();
    const name = text(await c.req.parseBody(), 'name');
    const path = detailPath(tenant.id);
    if (!validName(name)) return done(c, 'household_name_invalid', path);
    if (name !== tenant.name) {
      const scope = scopeOf(c.env.DB, tenant.id, tenant.name);
      await scope.batch([
        scope.prepare('UPDATE tenants SET name = ?2 WHERE id = (SELECT ?1 AS tenant_id)', name),
        audit(
          scope,
          c.get('user').id,
          'tenants',
          tenant.id,
          'update',
          { name: tenant.name },
          { name },
        ),
      ]);
    }
    return done(c, 'saved', path);
  });

  app.post('/domacnosti/:id/vlastnik', async (c) => {
    const tenant = await loadTenant(c.env.DB, c.req.param('id'));
    if (!tenant) return c.notFound();
    const ownerId = text(await c.req.parseBody(), 'owner');
    const path = detailPath(tenant.id);
    if (!(await allowedUsers(c.env.DB)).some((u) => u.id === ownerId))
      return done(c, 'owner_invalid', path);
    const scope = scopeOf(c.env.DB, tenant.id, tenant.name);
    const adminId = c.get('user').id;
    const rows = await members(scope);
    const target = rows.find((m) => m.user_id === ownerId);
    const others = rows.filter((m) => m.role === 'owner' && m.user_id !== ownerId);
    if (target?.role === 'owner' && !others.length) return done(c, 'saved', path);
    const statements: D1PreparedStatement[] = [];
    if (!target) {
      statements.push(
        scope.prepare(
          "INSERT INTO memberships (tenant_id, user_id, role) VALUES (?1, ?2, 'owner')",
          ownerId,
        ),
        audit(scope, adminId, 'memberships', ownerId, 'insert', null, {
          role: 'owner',
          modules: null,
        }),
      );
    } else if (target.role !== 'owner') {
      statements.push(
        scope.prepare(
          "UPDATE memberships SET role = 'owner', modules = NULL WHERE tenant_id = ?1 AND user_id = ?2",
          ownerId,
        ),
        audit(
          scope,
          adminId,
          'memberships',
          ownerId,
          'update',
          { role: target.role, modules: target.modules },
          { role: 'owner', modules: null },
        ),
      );
    }
    for (const o of others) {
      statements.push(
        scope.prepare(
          "UPDATE memberships SET role = 'member', modules = NULL WHERE tenant_id = ?1 AND user_id = ?2 AND role = 'owner'",
          o.user_id,
        ),
        audit(
          scope,
          adminId,
          'memberships',
          o.user_id,
          'update',
          { role: 'owner', modules: o.modules },
          { role: 'member', modules: null },
        ),
      );
    }
    await scope.batch(statements);
    return done(c, 'owner_changed', path);
  });

  app.post('/domacnosti/:id/archivovat', async (c) => {
    const tenant = await loadTenant(c.env.DB, c.req.param('id'));
    if (!tenant) return c.notFound();
    if (!confirmed(await c.req.parseBody())) return done(c, 'confirm_required', BASE);
    if (!tenant.archived_at) {
      const scope = scopeOf(c.env.DB, tenant.id, tenant.name);
      const now = new Date().toISOString();
      await scope.batch([
        scope.prepare(
          'UPDATE tenants SET archived_at = ?2 WHERE id = (SELECT ?1 AS tenant_id) AND archived_at IS NULL',
          now,
        ),
        audit(
          scope,
          c.get('user').id,
          'tenants',
          tenant.id,
          'update',
          { archived_at: null },
          { archived_at: now },
        ),
      ]);
    }
    return done(c, 'household_archived', BASE);
  });

  app.post('/domacnosti/:id/obnovit', async (c) => {
    const tenant = await loadTenant(c.env.DB, c.req.param('id'));
    if (!tenant) return c.notFound();
    if (tenant.archived_at) {
      const scope = scopeOf(c.env.DB, tenant.id, tenant.name);
      await scope.batch([
        scope.prepare(
          'UPDATE tenants SET archived_at = NULL WHERE id = (SELECT ?1 AS tenant_id) AND archived_at IS NOT NULL',
        ),
        audit(
          scope,
          c.get('user').id,
          'tenants',
          tenant.id,
          'update',
          { archived_at: tenant.archived_at },
          { archived_at: null },
        ),
      ]);
    }
    return done(c, 'household_restored', BASE);
  });

  return app;
}
