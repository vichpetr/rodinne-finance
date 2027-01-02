import { cashRoutes, legacyCashRedirect } from './cash/routes';
import { catalogRoutes } from './catalog/routes';
import { tagRoutes } from './tags/routes';
import { splitRoutes, splitTemplateRoutes } from './splits/routes';
import { documentRoutes } from './documents/routes';
import { driveRoutes } from './drive/routes';
import { snapshotRoutes } from './investments/snapshot-routes';
import { candidateRoutes } from './investments/candidate-routes';
import { investmentRoutes } from './investments/routes';
import { investmentDashboardRoutes } from './investments/dashboard-routes';
import { changeRoutes } from './change-routes';
import { learningRoutes } from './learning-routes';
import { ruleRoutes } from './rule-routes';
import { approvalRoutes } from './approval-routes';
import { accountRoutes } from './accounts';
import { householdRoutes } from './household';
import { adminRoutes } from './admin';
import { householdOverview } from './overview';
import { reportRoutes } from './reports';
import { budgetRoutes } from './budget/routes';
import { envelopeRoutes } from './envelopes/routes';
import { netWorthRoutes } from './networth/routes';
import { contractRoutes } from './contracts/routes';
import { guardianshipRoutes } from './guardianship/routes';
import { recurrenceRoutes } from './recurrence/routes';
import { reviewRoutes } from './review/routes';
import { summaryRoutes } from './summary/routes';
import { subscriptionRoutes } from './subscriptions/routes';
import { transactionRoutes } from './transactions';
import { searchRoutes } from './search';
import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import { secureHeaders } from 'hono/secure-headers';
import { BUSY_RETRY_AFTER, errorSummary, isDatabaseBusy } from './log';
import { rateLimit } from './rate-limit';
import { statementRoutes } from './statements/routes';
import { emailSettingsRoutes } from './statements/email-routes';
import {
  ACCOUNT_CONNECTIONS_PATH,
  accountConnectionRoutes,
  connectionRoutes,
} from './mcp/connection-routes';
import { consentRoutes } from './mcp/consent';
import { FAVICON_SVG, faviconIco, touchIcon } from './brand';
import { CSS } from './styles';
import { TRANSACTION_JS } from './transaction-script';
import { UPLOAD_JS } from './upload-script';
import { NAV_JS } from './nav-script';
import { UI_JS } from './ui-script';
import { wantsJson } from './flash';
import { APP_ERROR_HEADER, errorToasts } from './error-toast';
import { authRoutes, requireUser } from './auth';
import { google, type IdentityProvider } from './google';
import {
  adminLink,
  avatarColor,
  escape,
  page,
  returnPath,
  tenantInitials,
  userActions,
} from './layout';
import { listMemberships, requireTenant, TenantAccessError } from './tenancy';
import type { AppEnv } from './types';
import type { Context } from 'hono';

/**
 * Odpověď na neočekávanou chybu: srozumitelná hláška s možností zkusit znovu místo holého textu.
 * Přetížená D1 je dočasná (503 + Retry-After). Kód `ray` páruje hlášení uživatele s logem.
 */
function errorResponse(c: Context<AppEnv>, busy: boolean, ray: string | null): Response {
  const status = busy ? 503 : 500;
  const message = busy
    ? 'Databáze je teď vytížená, požadavek se nestihl zpracovat. Zkuste to prosím za chvíli znovu.'
    : 'Něco se pokazilo a požadavek se nepodařilo dokončit. Zkuste to prosím znovu.';
  const headers: Record<string, string> = { 'Cache-Control': 'no-store', [APP_ERROR_HEADER]: '1' };
  if (busy) headers['Retry-After'] = String(BUSY_RETRY_AFTER);
  if (wantsJson(c)) return c.json({ error: message, retryable: true }, status, headers);
  const method = c.req.method;
  const url = new URL(c.req.url);
  const again =
    method === 'GET' || method === 'HEAD'
      ? `<a class="button" href="${escape(url.pathname + url.search)}">Zkusit znovu</a>`
      : '';
  const formNote =
    method === 'GET' || method === 'HEAD'
      ? ''
      : '<p>Pokud jste odesílali formulář, vraťte se zpět a zkontrolujte, zda se změna uložila, než ji zadáte znovu.</p>';
  const body =
    `<div class="card stack"><h1>${busy ? 'Aplikace je teď vytížená' : 'Něco se pokazilo'}</h1>` +
    `<p>${message}</p>${formNote}` +
    `<p class="inline">${again}<a class="button secondary" href="/">Na úvod</a></p>` +
    (ray ? `<p class="muted">Kód chyby pro správce: ${escape(ray)}</p>` : '') +
    '</div>';
  return c.html(page(busy ? 'Aplikace je vytížená' : 'Chyba', body), status, headers);
}

export type { Bindings } from './types';

export function createApp(provider: IdentityProvider = google) {
  const app = new Hono<AppEnv>();

  // Registrováno první, takže po odpovědi běží poslední a smí upravit CSP od secureHeaders.
  app.use('*', async (c, next) => {
    await next();
    c.res.headers.set('X-Robots-Tag', 'noindex, nofollow');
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
      // Referer jen v rámci aplikace: chybová hláška formuláře se vrací na stránku, odkud přišel.
      referrerPolicy: 'same-origin',
      strictTransportSecurity: 'max-age=63072000; includeSubDomains',
      permissionsPolicy: { camera: [], microphone: [], geolocation: [] },
    }),
  );

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof TenantAccessError) return c.text('Přístup odepřen', 403);
    const ray = c.req.header('cf-ray') ?? null;
    console.error('request failed', c.req.method, routePath(c, -1), ray, errorSummary(err));
    return errorResponse(c, isDatabaseBusy(err), ray);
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

  // Ikony mají pevnou adresu bez otisku obsahu, proto jen denní cache.
  const iconHeaders = (type: string) => ({
    'Content-Type': type,
    'Cache-Control': 'public, max-age=86400',
  });
  app.get('/favicon.svg', (c) => c.body(FAVICON_SVG, 200, iconHeaders('image/svg+xml')));
  app.get('/favicon.ico', (c) => c.body(faviconIco(), 200, iconHeaders('image/x-icon')));
  app.get('/apple-touch-icon.png', (c) => c.body(touchIcon(), 200, iconHeaders('image/png')));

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
  app.use('*', errorToasts);

  app.get('/', async (c) => {
    const user = c.get('user');
    const memberships = await listMemberships(c.env.DB, user.id);
    const choose = c.req.query('vyber') !== undefined;
    const admin = user.isAppAdmin ? `<p>${adminLink('switcher-all')}</p>` : '';
    if (!memberships.length)
      return c.html(
        page(
          'Přehled',
          '<h1>Rodiny</h1><p class="muted">Zatím nemáte přístup do žádné rodiny.</p>' + admin,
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
          `<label class="check"><input type="checkbox" name="remember" value="1"${remembered ? ' checked' : ''}> Zapamatovat volbu a příště otevřít rovnou</label></form>${admin}</div>`,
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

  app.route('/sprava', adminRoutes());
  app.route(ACCOUNT_CONNECTIONS_PATH, accountConnectionRoutes());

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

  app.get('/t/:tenantId/', householdOverview);

  app.route('/t/:tenantId/kategorie', catalogRoutes());
  app.route('/t/:tenantId/tagy', tagRoutes());
  app.route('/t/:tenantId/doklady', documentRoutes());
  app.route('/t/:tenantId/investice/prehled', investmentDashboardRoutes());
  app.route('/t/:tenantId/investice/snimek', snapshotRoutes());
  app.route('/t/:tenantId/investice/prilezitosti', candidateRoutes());
  app.route('/t/:tenantId/investice', investmentRoutes());
  app.route('/t/:tenantId/predplatna', subscriptionRoutes());
  app.route('/t/:tenantId/ke-schvaleni', approvalRoutes());
  app.route('/t/:tenantId/zmeny', changeRoutes());
  app.route('/t/:tenantId/vypisy', statementRoutes());
  app.route('/t/:tenantId/emaily', emailSettingsRoutes());
  app.route('/t/:tenantId/ucty', accountRoutes());
  app.route('/t/:tenantId/pravidla', learningRoutes());
  app.route('/t/:tenantId/pravidla', ruleRoutes());
  app.route('/t/:tenantId/pohyby/hotovost', cashRoutes());
  app.route('/t/:tenantId/pohyby/sablony-rozdeleni', splitTemplateRoutes());
  app.route('/t/:tenantId/hledat', searchRoutes());
  app.route('/t/:tenantId/pohyby', splitRoutes());
  app.route('/t/:tenantId/pohyby', transactionRoutes());
  app.route('/t/:tenantId/ke-kontrole', reviewRoutes());
  app.all('/t/:tenantId/hotovost', legacyCashRedirect);
  app.all('/t/:tenantId/hotovost/*', legacyCashRedirect);
  app.route('/t/:tenantId/prehledy', reportRoutes());
  app.route('/t/:tenantId/rozpocet', budgetRoutes());
  app.route('/t/:tenantId/obalky', envelopeRoutes());
  app.route('/t/:tenantId/jmeni', netWorthRoutes());
  app.route('/t/:tenantId/smlouvy', contractRoutes());
  app.route('/t/:tenantId/opatrovnictvi', guardianshipRoutes());
  app.route('/t/:tenantId/souhrn', summaryRoutes());
  app.route('/t/:tenantId/pravidelne-platby', recurrenceRoutes());
  app.route('/t/:tenantId/domacnost', householdRoutes());
  app.route('/t/:tenantId/pripojeni', connectionRoutes());
  app.route('/t/:tenantId/zaloha', driveRoutes());

  return app;
}

export const app = createApp();
