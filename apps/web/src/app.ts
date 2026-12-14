import { catalogRoutes } from './catalog/routes';
import { documentRoutes } from './documents/routes';
import { driveRoutes } from './drive/routes';
import { investmentRoutes } from './investments/routes';
import { changeRoutes } from './change-routes';
import { learningRoutes } from './learning-routes';
import { ruleRoutes } from './rule-routes';
import { approvalRoutes } from './approval-routes';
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
import { NAV_JS } from './nav-script';
import { UI_JS } from './ui-script';
import { wantsJson } from './flash';
import { authRoutes, requireUser } from './auth';
import { google, type IdentityProvider } from './google';
import {
  avatarColor,
  escape,
  formatDate,
  page,
  returnPath,
  tenantInitials,
  tenantPage,
  userActions,
} from './layout';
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

  app.get('/assets/nav.js', (c) =>
    c.body(NAV_JS, 200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, immutable',
    }),
  );

  app.get('/assets/ui.js', (c) =>
    c.body(UI_JS, 200, {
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
    const choose = c.req.query('vyber') !== undefined;
    if (!memberships.length)
      return c.html(
        page(
          'Přehled',
          '<h1>Rodiny</h1><p class="muted">Zatím nemáte přístup do žádné rodiny.</p>',
          userActions(user.email),
        ),
      );
    const remembered = memberships.find((m) => m.tenantId === user.defaultTenantId);
    const target = memberships.length === 1 ? memberships[0] : remembered;
    if (target && !choose) return c.redirect(`/t/${encodeURIComponent(target.tenantId)}/`);
    const roles = { owner: 'Vlastník', member: 'Člen', guest: 'Host' } as const;
    const options = memberships
      .map(
        (m) =>
          `<li><button class="pick-item" type="submit" name="tenant" value="${escape(m.tenantId)}">` +
          `<span class="avatar lg av-${avatarColor(m.tenantId)}" aria-hidden="true">${escape(tenantInitials(m.tenantName))}</span>` +
          `<span class="switcher-text"><strong>${escape(m.tenantName)}</strong><small>${roles[m.role]}${m.tenantId === user.defaultTenantId ? ' · otevírá se po přihlášení' : ''}</small></span></button></li>`,
      )
      .join('');
    return c.html(
      page(
        'Vyberte domácnost',
        '<div class="pick"><h1>Vyberte domácnost</h1><p class="muted">Máte přístup do více domácností. Domácnost můžete kdykoli přepnout v horní liště.</p>' +
          `<form method="post" action="/vychozi-domacnost"><ul class="pick-list">${options}</ul>` +
          `<label class="check"><input type="checkbox" name="remember" value="1"${remembered ? ' checked' : ''}> Zapamatovat volbu a příště otevřít rovnou</label></form></div>`,
        userActions(user.email),
      ),
    );
  });

  // Nastavení uživatele, ne data rodiny: stejně jako jméno nebo poslední přihlášení se neaudituje.
  app.post('/vychozi-domacnost', async (c) => {
    const user = c.get('user');
    const form = await c.req.formData();
    const tenantId = String(form.get('tenant') ?? '');
    const membership = (await listMemberships(c.env.DB, user.id)).find(
      (m) => m.tenantId === tenantId,
    );
    if (!membership) return c.notFound();
    if (form.get('remember') === '1') {
      await c.env.DB.prepare(
        `UPDATE users SET default_tenant_id = ?2 WHERE id = ?1
           AND EXISTS (SELECT 1 FROM memberships WHERE tenant_id = ?2 AND user_id = ?1)`,
      )
        .bind(user.id, tenantId)
        .run();
    } else {
      await c.env.DB.prepare('UPDATE users SET default_tenant_id = NULL WHERE id = ?1')
        .bind(user.id)
        .run();
    }
    const back = form.get('back');
    return c.redirect(returnPath(tenantId, typeof back === 'string' ? back : undefined), 303);
  });

  // Fetch z automatického ukládání a dávkového nahrávání: výslovná same-origin kontrola ještě před routou,
  // i když tělo není formulářový typ, který hlídá csrf().
  app.use('/t/:tenantId/*', async (c, next) => {
    if (
      c.req.method === 'POST' &&
      wantsJson(c) &&
      c.req.header('origin') !== new URL(c.req.url).origin
    )
      return c.json({ ok: false, error: 'Neplatný původ požadavku.' }, 403);
    await next();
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
    const n = (v: number | undefined) => (v ?? 0).toLocaleString('cs-CZ');
    return c.html(
      await tenantPage(
        c,
        tenant.membership.tenantName,
        `<h1>${escape(tenant.membership.tenantName)}</h1>` +
          '<div class="table-wrap"><table><tbody>' +
          `<tr><th>Sledované účty</th><td class="num">${n(stats?.accounts)}</td></tr>` +
          `<tr><th>Pohyby</th><td class="num">${n(stats?.transactions)}</td></tr>` +
          `<tr><th>Bez kategorie</th><td class="num">${n(stats?.unclassified)}</td></tr>` +
          `<tr><th>Poslední pohyb</th><td class="num">${escape(stats?.last_booked ? formatDate(stats.last_booked) : '–')}</td></tr>` +
          '</tbody></table></div>',
      ),
    );
  });

  app.route('/t/:tenantId/kategorie', catalogRoutes());
  app.route('/t/:tenantId/doklady', documentRoutes());
  app.route('/t/:tenantId/investice', investmentRoutes());
  app.route('/t/:tenantId/ke-schvaleni', approvalRoutes());
  app.route('/t/:tenantId/zmeny', changeRoutes());
  app.route('/t/:tenantId/vypisy', statementRoutes());
  app.route('/t/:tenantId/ucty', accountRoutes());
  app.route('/t/:tenantId/pravidla', learningRoutes());
  app.route('/t/:tenantId/pravidla', ruleRoutes());
  app.route('/t/:tenantId/pohyby', transactionRoutes());
  app.route('/t/:tenantId/prehledy', reportRoutes());
  app.route('/t/:tenantId/domacnost', householdRoutes());
  app.route('/t/:tenantId/pripojeni', connectionRoutes());
  app.route('/t/:tenantId/zaloha', driveRoutes());

  return app;
}

export const app = createApp();
