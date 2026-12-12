import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { authRoutes, requireUser } from './auth';
import { google, type IdentityProvider } from './google';
import { escape, page } from './layout';
import { listMemberships, requireTenant, TenantAccessError } from './tenancy';
import type { AppEnv } from './types';

export type { Bindings } from './types';

export function createApp(provider: IdentityProvider = google) {
  const app = new Hono<AppEnv>();

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
      },
      referrerPolicy: 'no-referrer',
    }),
  );

  app.onError((err, c) => {
    if (err instanceof TenantAccessError) return c.text('Přístup odepřen', 403);
    console.error(err);
    return c.text('Interní chyba', 500);
  });

  app.get('/healthz', async (c) => {
    const db = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    return c.json({ status: 'ok', env: c.env.APP_ENV, db: db?.ok === 1 });
  });

  app.route('/auth', authRoutes(provider));

  app.use('*', requireUser);

  app.get('/', async (c) => {
    const user = c.get('user');
    const memberships = await listMemberships(c.env.DB, user.id);
    const list = memberships.length
      ? '<ul>' +
        memberships
          .map(
            (m) =>
              `<li><a href="/t/${encodeURIComponent(m.tenantId)}/">${escape(m.tenantName)}</a></li>`,
          )
          .join('') +
        '</ul>'
      : '<p>Zatím nemáte přístup do žádné rodiny.</p>';
    return c.html(
      page(
        'Přehled',
        `<h1>Rodinné finance</h1><p>Přihlášen(a): ${escape(user.email)}</p>` +
          list +
          '<form method="post" action="/auth/logout"><button type="submit">Odhlásit</button></form>',
      ),
    );
  });

  app.use('/t/:tenantId/*', requireTenant);

  app.get('/t/:tenantId/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const accounts = await tenant
      .prepare('SELECT COUNT(*) AS n FROM accounts WHERE tenant_id = ?1')
      .first<{ n: number }>();
    return c.html(
      page(
        tenant.membership.tenantName,
        `<h1>${escape(tenant.membership.tenantName)}</h1><p>Účty: ${accounts?.n ?? 0}</p>` +
          '<p><a href="/">Zpět</a></p>',
      ),
    );
  });

  return app;
}

export const app = createApp();
