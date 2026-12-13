import { Hono } from 'hono';
import { applyChanges } from './changes';
import { escape, page, userActions } from './layout';
import { MODULES, type Module, type Role, type TenantScope } from './tenancy';
import type { AppEnv } from './types';

const ROLES: Record<Role, string> = {
  owner: 'vlastník (vidí a upravuje vše)',
  member: 'člen (vidí vše, nic neupravuje)',
  guest: 'host (vidí jen vybrané moduly)',
};

const MODULE_NAMES: Record<Module, string> = {
  transactions: 'pohyby a výpisy',
  investments: 'investice',
  subscriptions: 'předplatná',
  documents: 'doklady',
  contracts: 'smlouvy a pojistky',
  networth: 'čisté jmění',
};

interface PersonRow {
  id: string;
  name: string;
  user_id: string | null;
  active: number;
}

interface MemberRow {
  user_id: string;
  email: string;
  name: string | null;
  role: Role;
  modules: string | null;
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

const text = (body: Record<string, unknown>, name: string) => {
  const v = body[name];
  return typeof v === 'string' ? v.trim() : '';
};

function modulesFrom(body: Record<string, unknown>): Module[] {
  const raw = [body.modules].flat();
  return MODULES.filter((m) => raw.includes(m));
}

async function members(tenant: TenantScope): Promise<MemberRow[]> {
  return (
    await tenant
      .prepare(
        `SELECT m.user_id, u.email, u.name, m.role, m.modules FROM memberships m
         JOIN users u ON u.id = m.user_id WHERE m.tenant_id = ?1 ORDER BY m.role, u.email`,
      )
      .all<MemberRow>()
  ).results;
}

export function householdRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/domacnost`;
    const isOwner = tenant.membership.role === 'owner';
    const [persons, memberRows] = await Promise.all([
      tenant
        .prepare(
          'SELECT id, name, user_id, active FROM persons WHERE tenant_id = ?1 ORDER BY active DESC, name',
        )
        .all<PersonRow>(),
      members(tenant),
    ]);
    const emailOf = (userId: string | null) =>
      memberRows.find((m) => m.user_id === userId)?.email ?? '';
    const userOptions = (current: string | null) =>
      `<option value="">– bez přihlášení –</option>` +
      memberRows
        .map(
          (m) =>
            `<option value="${escape(m.user_id)}"${m.user_id === current ? ' selected' : ''}>${escape(m.email)}</option>`,
        )
        .join('');

    const notice = c.req.query('chyba')
      ? `<p class="notice error-text" role="alert">${escape(c.req.query('chyba')!)}</p>`
      : c.req.query('ulozeno') !== undefined
        ? '<p class="notice">Uloženo.</p>'
        : '';

    const nameSection = isOwner
      ? `<form class="inline" method="post" action="${base}/nazev">
           <label>Název <input name="name" value="${escape(tenant.membership.tenantName)}" required maxlength="100"></label>
           <button type="submit">Přejmenovat</button></form>`
      : `<p>${escape(tenant.membership.tenantName)}</p>`;

    const personRows = persons.results
      .map((p) =>
        isOwner
          ? `<tr${p.active ? '' : ' class="muted"'}><td colspan="3"><form class="inline" method="post" action="${base}/osoby/${encodeURIComponent(p.id)}">
               <input name="name" value="${escape(p.name)}" required maxlength="100" aria-label="Jméno">
               <select name="user_id" aria-label="Přihlášení">${userOptions(p.user_id)}</select>
               <label class="check"><input type="checkbox" name="active"${p.active ? ' checked' : ''}> aktivní</label>
               <button class="secondary" type="submit">Uložit</button></form></td></tr>`
          : `<tr${p.active ? '' : ' class="muted"'}><td>${escape(p.name)}</td><td>${escape(emailOf(p.user_id))}</td><td>${p.active ? 'aktivní' : 'neaktivní'}</td></tr>`,
      )
      .join('');
    const personsSection =
      `<div class="table-wrap"><table><tbody>${personRows || '<tr><td class="muted">Zatím žádné osoby.</td></tr>'}</tbody></table></div>` +
      (isOwner
        ? `<form class="inline" method="post" action="${base}/osoby">
             <label>Nová osoba <input name="name" required maxlength="100"></label>
             <button type="submit">Přidat</button></form>
           <p class="muted">Osoby jsou členové domácnosti, ke kterým patří účty a výdaje (i děti bez přihlášení).</p>`
        : '');

    const memberList = memberRows
      .map((m) => {
        const modules = m.modules ? (JSON.parse(m.modules) as string[]) : null;
        if (!isOwner) {
          return `<tr><td>${escape(m.email)}</td><td>${escape(ROLES[m.role])}</td></tr>`;
        }
        const checks = MODULES.map(
          (mod) =>
            `<label class="check"><input type="checkbox" name="modules" value="${mod}"${modules?.includes(mod) ? ' checked' : ''}> ${escape(MODULE_NAMES[mod])}</label>`,
        ).join('');
        return `<tr><td>${escape(m.email)}</td><td>
          <form class="inline" method="post" action="${base}/uzivatele/${encodeURIComponent(m.user_id)}">
            <select name="role" aria-label="Role">${(Object.keys(ROLES) as Role[])
              .map(
                (r) =>
                  `<option value="${r}"${r === m.role ? ' selected' : ''}>${escape(ROLES[r])}</option>`,
              )
              .join('')}</select>
            <span class="modules">${checks}</span>
            <button class="secondary" type="submit">Uložit</button></form>
          <form class="inline" method="post" action="${base}/uzivatele/${encodeURIComponent(m.user_id)}/odebrat">
            <button class="secondary" type="submit">Odebrat přístup</button></form></td></tr>`;
      })
      .join('');
    const membersSection =
      `<div class="table-wrap"><table><thead><tr><th>E-mail</th><th>Role</th></tr></thead><tbody>${memberList}</tbody></table></div>` +
      (isOwner
        ? `<form class="inline" method="post" action="${base}/uzivatele">
             <label>E-mail <input name="email" type="email" required maxlength="200"></label>
             <select name="role" aria-label="Role">${(Object.keys(ROLES) as Role[])
               .map(
                 (r) =>
                   `<option value="${r}"${r === 'member' ? ' selected' : ''}>${escape(ROLES[r])}</option>`,
               )
               .join('')}</select>
             <button type="submit">Přidat přístup</button></form>
           <p class="muted">Přidat jde jen adresu, která má povolené přihlášení do aplikace (to se zatím nastavuje v konfiguraci). Moduly se použijí jen u role host.</p>`
        : '');

    return c.html(
      page(
        'Domácnost',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<h1>Domácnost</h1>${notice}<div class="card">${nameSection}</div>` +
          `<h2>Osoby</h2>${personsSection}<h2>Uživatelé s přístupem</h2>${membersSection}`,
        userActions(c.get('user').email),
      ),
    );
  });

  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && c.get('tenant').membership.role !== 'owner') {
      return c.text('Přístup odepřen', 403);
    }
    await next();
  });

  const back = (tenant: TenantScope, query: string) =>
    `/t/${encodeURIComponent(tenant.tenantId)}/domacnost?${query}`;
  const fail = (tenant: TenantScope, message: string) =>
    back(tenant, new URLSearchParams({ chyba: message }).toString());

  app.post('/nazev', async (c) => {
    const tenant = c.get('tenant');
    const name = text(await c.req.parseBody(), 'name');
    if (!name || name.length > 100)
      return c.redirect(fail(tenant, 'Název je povinný (nejvýš 100 znaků).'), 303);
    if (name !== tenant.membership.tenantName) {
      await tenant.batch([
        // Řádek rodiny samotné: jeho id je tenant_id.
        tenant.prepare('UPDATE tenants SET name = ?2 WHERE id = (SELECT ?1 AS tenant_id)', name),
        audit(
          tenant,
          c.get('user').id,
          'tenants',
          tenant.tenantId,
          'update',
          { name: tenant.membership.tenantName },
          { name },
        ),
      ]);
    }
    return c.redirect(back(tenant, 'ulozeno'), 303);
  });

  app.post('/osoby', async (c) => {
    const tenant = c.get('tenant');
    const name = text(await c.req.parseBody(), 'name');
    if (!name || name.length > 100)
      return c.redirect(fail(tenant, 'Jméno je povinné (nejvýš 100 znaků).'), 303);
    await applyChanges(
      tenant,
      { source: 'ui', userId: c.get('user').id, description: `Nová osoba ${name}` },
      [{ action: 'insert', entity: 'persons', values: { name } }],
    );
    return c.redirect(back(tenant, 'ulozeno'), 303);
  });

  app.post('/osoby/:id', async (c) => {
    const tenant = c.get('tenant');
    const person = await tenant
      .prepare(
        'SELECT id, name, user_id, active FROM persons WHERE tenant_id = ?1 AND id = ?2',
        c.req.param('id'),
      )
      .first<PersonRow>();
    if (!person) return c.notFound();
    const body = await c.req.parseBody();
    const values = {
      name: text(body, 'name'),
      user_id: text(body, 'user_id') || null,
      active: body.active === 'on' ? 1 : 0,
    };
    if (!values.name || values.name.length > 100) {
      return c.redirect(fail(tenant, 'Jméno je povinné (nejvýš 100 znaků).'), 303);
    }
    if (values.user_id && !(await members(tenant)).some((m) => m.user_id === values.user_id)) {
      return c.redirect(
        fail(tenant, 'Přihlášení musí patřit uživateli s přístupem do domácnosti.'),
        303,
      );
    }
    const changed = Object.fromEntries(
      Object.entries(values).filter(([k, v]) => person[k as keyof PersonRow] !== v),
    );
    if (Object.keys(changed).length) {
      await applyChanges(
        tenant,
        { source: 'ui', userId: c.get('user').id, description: `Úprava osoby ${values.name}` },
        [{ action: 'update', entity: 'persons', id: person.id, values: changed }],
      );
    }
    return c.redirect(back(tenant, 'ulozeno'), 303);
  });

  app.post('/uzivatele', async (c) => {
    const tenant = c.get('tenant');
    const body = await c.req.parseBody();
    const email = text(body, 'email');
    const role = text(body, 'role') as Role;
    if (!(role in ROLES)) return c.redirect(fail(tenant, 'Neznámá role.'), 303);
    const user = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?1 AND disabled = 0')
      .bind(email)
      .first<{ id: string }>();
    if (!user) {
      return c.redirect(fail(tenant, 'Tahle adresa nemá povolené přihlášení do aplikace.'), 303);
    }
    if ((await members(tenant)).some((m) => m.user_id === user.id)) {
      return c.redirect(fail(tenant, 'Tento uživatel už přístup má.'), 303);
    }
    const modules = role === 'guest' ? JSON.stringify([]) : null;
    await tenant.batch([
      tenant.prepare(
        'INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES (?1, ?2, ?3, ?4)',
        user.id,
        role,
        modules,
      ),
      audit(tenant, c.get('user').id, 'memberships', user.id, 'insert', null, { role, modules }),
    ]);
    return c.redirect(back(tenant, 'ulozeno'), 303);
  });

  /** Nesmí zmizet poslední vlastník, jinak by rodinu nikdo nespravoval. */
  const lastOwner = (rows: MemberRow[], userId: string) =>
    rows.filter((m) => m.role === 'owner').length === 1 &&
    rows.find((m) => m.user_id === userId)?.role === 'owner';

  app.post('/uzivatele/:userId', async (c) => {
    const tenant = c.get('tenant');
    const userId = c.req.param('userId');
    const rows = await members(tenant);
    const current = rows.find((m) => m.user_id === userId);
    if (!current) return c.notFound();
    const body = await c.req.parseBody({ all: true });
    const role = text(body, 'role') as Role;
    if (!(role in ROLES)) return c.redirect(fail(tenant, 'Neznámá role.'), 303);
    if (role !== 'owner' && lastOwner(rows, userId)) {
      return c.redirect(fail(tenant, 'Domácnost musí mít aspoň jednoho vlastníka.'), 303);
    }
    const modules = role === 'guest' ? JSON.stringify(modulesFrom(body)) : null;
    if (role !== current.role || modules !== current.modules) {
      await tenant.batch([
        tenant.prepare(
          'UPDATE memberships SET role = ?3, modules = ?4 WHERE tenant_id = ?1 AND user_id = ?2',
          userId,
          role,
          modules,
        ),
        audit(
          tenant,
          c.get('user').id,
          'memberships',
          userId,
          'update',
          { role: current.role, modules: current.modules },
          { role, modules },
        ),
      ]);
    }
    return c.redirect(back(tenant, 'ulozeno'), 303);
  });

  app.post('/uzivatele/:userId/odebrat', async (c) => {
    const tenant = c.get('tenant');
    const userId = c.req.param('userId');
    const rows = await members(tenant);
    const current = rows.find((m) => m.user_id === userId);
    if (!current) return c.notFound();
    if (lastOwner(rows, userId)) {
      return c.redirect(fail(tenant, 'Domácnost musí mít aspoň jednoho vlastníka.'), 303);
    }
    await tenant.batch([
      tenant.prepare('DELETE FROM memberships WHERE tenant_id = ?1 AND user_id = ?2', userId),
      audit(
        tenant,
        c.get('user').id,
        'memberships',
        userId,
        'delete',
        { role: current.role, modules: current.modules },
        null,
      ),
    ]);
    if (userId === c.get('user').id) return c.redirect('/', 303);
    return c.redirect(back(tenant, 'ulozeno'), 303);
  });

  return app;
}
