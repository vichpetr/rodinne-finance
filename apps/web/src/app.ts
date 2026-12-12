import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';

export type Bindings = {
  DB: D1Database;
  FILES: R2Bucket;
  APP_ENV: string;
};

export const app = new Hono<{ Bindings: Bindings }>();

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

app.get('/', (c) =>
  c.html(
    '<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>Rodinné finance</title></head>' +
      '<body><h1>Rodinné finance</h1><p>Aplikace se připravuje.</p></body></html>',
  ),
);
