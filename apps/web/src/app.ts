import { catalogRoutes } from './catalog/routes';
import { documentRoutes } from './documents/routes';
import { driveRoutes } from './drive/routes';
import { investmentRoutes } from './investments/routes';
import { changeRoutes } from './change-routes';
import { learningRoutes } from './learning-routes';
import { accountRoutes } from './accounts';
import { householdRoutes } from './household';
import { reportRoutes } from './reports';
import { transactionRoutes } from './transactions';
import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { rateLimit } from './rate-limit';
import { statementRoutes } from './statements/routes';
import { connectionRoutes } from './mcp/connection-routes';
import { consentRoutes } from './mcp/consent';
import { CSS } from './styles';
import { TRANSACTION_JS } from './transaction-script';
import { UPLOAD_JS } from './upload-script';
import { authRoutes, requireUser } from './auth';
import { google, type IdentityProvider } from './google';
import { escape, formatDate, page, userActions } from './layout';
import { listMemberships, requireTenant, TenantAccessError } from './tenancy';
import type { AppEnv } from './types';

export type { Bindings } from './types';

export function createApp(provider: IdentityProvider = google) {
  const app = new Hono<AppEnv>();

  // Registrováno první, takže po odpovědi běží poslední a smí upravit CSP od secureHeaders.
  app.use('*', async (c, next) => {
    await next();
    if (c.req.path.includes('/doklady/stahnout/')) {
      c.res.headers.set(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; frame-ancestors 'none'",
      );
      c.res.headers.set('X-Content-Type-Options', 'nosniff');
    }
    const target = c.get('formAction');
    const csp = c.res.headers.get('content-security-policy');
    if (target && csp) {
      c.res.headers.set(
        'Content-Security-Policy',
        csp.replace("form-action 'self'", `form-action 'self' ${target}`),
      );
      c.res.headers.set('X-Frame-Options', 'DENY');
    }
  });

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
      strictTransportSecurity: 'max-age=63072000; includeSubDomains',
      permissionsPolicy: { camera: [], microphone: [], geolocation: [] },
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof TenantAccessError) return c.text('Přístup odepřen', 403);
    console.error(err);
    return c.text('Interní chyba', 500);
  });

  app.get('/healthz', async (c) => {
    const db = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    return c.json({ status: 'ok', env: c.env.APP_ENV, db: db?.ok === 1 });
  });

  app.get('/assets/app.css', (c) =>
    c.body(CSS, 200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
    }),
  );

  app.get('/assets/transactions.js', (c) =>
    c.body(TRANSACTION_JS, 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
    }),
  );

  app.get('/assets/upload.js', (c) =>
    c.body(UPLOAD_JS, 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
    }),
  );

  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  app.use('*', csrf());
  app.use('/auth/*', rateLimit('AUTH_LIMITER'));
  app.use('*', rateLimit('APP_LIMITER'));

  app.route('/auth', authRoutes(provider));
  app.use('/authorize', rateLimit('AUTH_LIMITER'));
  app.route('/authorize', consentRoutes());

  app.use('*', requireUser);

  app.get('/', async (c) => {
    const user = c.get('user');
    const memberships = await listMemberships(c.env.DB, user.id);
    const list = memberships.length
      ? '<ul class="links">' +
        memberships
          .map(
            (m) =>
              `<li><a href="/t/${encodeURIComponent(m.tenantId)}/">${escape(m.tenantName)}</a></li>`,
          )
          .join('') +
        '</ul>'
      : '<p class="muted">Zatím nemáte přístup do žádné rodiny.</p>';
    return c.html(page('Přehled', `<h1>Rodiny</h1>${list}`, userActions(user.email)));
  });

  app.use('/t/:tenantId/*', requireTenant);

  app.get('/t/:tenantId/', async (c) => {
    const tenant = c.get('tenant');
    if (!tenant.can('transactions', 'read') && tenant.can('documents', 'read'))
      return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/doklady`);
    if (!tenant.can('transactions', 'read') && tenant.can('investments', 'read'))
      return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/investice`, 303);
    tenant.require('transactions', 'read');
    const stats = await tenant
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM accounts WHERE tenant_id = ?1 AND tracked = 1) AS accounts,
           (SELECT COUNT(*) FROM transactions WHERE tenant_id = ?1) AS transactions,
           (SELECT MAX(booked_at) FROM transactions WHERE tenant_id = ?1) AS last_booked,
           (SELECT COUNT(*) FROM transactions WHERE tenant_id = ?1 AND category_id IS NULL) AS unclassified`,
      )
      .first<{
        accounts: number;
        transactions: number;
        last_booked: string | null;
        unclassified: number;
      }>();
    const base = `/t/${encodeURIComponent(tenant.tenantId)}`;
    const n = (v: number | undefined) => (v ?? 0).toLocaleString('cs-CZ');
    return c.html(
      page(
        tenant.membership.tenantName,
        `<h1>${escape(tenant.membership.tenantName)}</h1>` +
          '<div class="table-wrap"><table><tbody>' +
          `<tr><th>Sledované účty</th><td class="num">${n(stats?.accounts)}</td></tr>` +
          `<tr><th>Pohyby</th><td class="num">${n(stats?.transactions)}</td></tr>` +
          `<tr><th>Bez kategorie</th><td class="num">${n(stats?.unclassified)}</td></tr>` +
          `<tr><th>Poslední pohyb</th><td class="num">${escape(stats?.last_booked ? formatDate(stats.last_booked) : '–')}</td></tr>` +
          '</tbody></table></div>' +
          `<p><a href="${base}/zmeny">Schvalované změny</a></p><h2>Moduly</h2><ul class="links">${tenant.membership.role === 'owner' ? `<li><a href="${base}/kategorie">Katalog kategorií</a></li>` : ''}<li><a href="${base}/doklady">Doklady</a></li><li><a href="${base}/investice">Investice</a></li><li><a href="${base}/prehledy">Přehledy</a></li><li><a href="${base}/pohyby">Pohyby</a></li><li><a href="${base}/pravidla/navrhy">Návrhy pravidel</a></li><li><a href="${base}/vypisy">Výpisy</a></li><li><a href="${base}/ucty">Účty</a></li><li><a href="${base}/domacnost">Domácnost a přístupy</a></li><li><a href="${base}/pripojeni">Připojené aplikace</a></li>${tenant.membership.role === 'owner' ? `<li><a href="${base}/zaloha">Záloha na Google Disk</a></li>` : ''}</ul>`,
        userActions(c.get('user').email),
      ),
    );
  });

  app.route('/t/:tenantId/kategorie', catalogRoutes());
  app.route('/t/:tenantId/doklady', documentRoutes());
  app.route('/t/:tenantId/investice', investmentRoutes());
  app.route('/t/:tenantId/zmeny', changeRoutes());
  app.route('/t/:tenantId/vypisy', statementRoutes());
  app.route('/t/:tenantId/ucty', accountRoutes());
  app.route('/t/:tenantId/pravidla', learningRoutes());
  app.route('/t/:tenantId/pohyby', transactionRoutes());
  app.route('/t/:tenantId/prehledy', reportRoutes());
  app.route('/t/:tenantId/domacnost', householdRoutes());
  app.route('/t/:tenantId/pripojeni', connectionRoutes());
  app.route('/t/:tenantId/zaloha', driveRoutes());

  return app;
}

export const app = createApp();
