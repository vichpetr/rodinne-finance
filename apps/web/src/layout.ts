import { html, raw } from 'hono/html';

export function escape(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** `actions` is trusted HTML shown on the right side of the top bar; `head` trusted HTML in <head>. */
export function page(title: string, body: string, actions = '', head = ''): string {
  return html`<!doctype html>
    <html lang="cs">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} – Rodinné finance</title>
        <link rel="stylesheet" href="/assets/app.css" />
        ${raw(head)}
      </head>
      <body>
        <header class="topbar">
          <div class="topbar-inner">
            <a class="brand" href="/">Rodinné finance</a>
            ${raw(actions)}
          </div>
        </header>
        <main>${raw(body)}</main>
      </body>
    </html>`.toString();
}

export function userActions(email: string): string {
  return (
    `<form class="inline" method="post" action="/auth/logout"><span class="muted">${escape(email)}</span>` +
    '<button class="secondary" type="submit">Odhlásit</button></form>'
  );
}
