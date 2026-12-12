import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { authRoutes, requireUser } from './auth';
import { google, type IdentityProvider } from './google';
import { escape, page } from './layout';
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

  app.get('/healthz', async (c) => {
    const db = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    return c.json({ status: 'ok', env: c.env.APP_ENV, db: db?.ok === 1 });
  });

  app.route('/auth', authRoutes(provider));

  app.use('*', requireUser);

  app.get('/', (c) => {
    const user = c.get('user');
    return c.html(
      page(
        'Přehled',
        `<h1>Rodinné finance</h1><p>Přihlášen(a): ${escape(user.email)}</p>` +
          '<p>Aplikace se připravuje.</p>' +
          '<form method="post" action="/auth/logout"><button type="submit">Odhlásit</button></form>',
      ),
    );
  });

  return app;
}

export const app = createApp();
