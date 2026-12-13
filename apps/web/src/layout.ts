import { html, raw } from 'hono/html';
import { CSS_URL } from './styles';

export function escape(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Datum z ISO (YYYY-MM-DD…) jako DD. MM. YYYY. */
export function formatDate(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}. ${m[2]}. ${m[1]}` : (iso ?? '');
}

const PRAGUE = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Prague',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Okamžik v UTC (ISO) jako HH:mm DD. MM. YYYY v pražském čase. */
export function formatDateTime(iso: string | null | undefined): string {
  const t = Date.parse(iso ?? '');
  if (Number.isNaN(t)) return iso ?? '';
  const p = Object.fromEntries(PRAGUE.formatToParts(t).map((x) => [x.type, x.value]));
  return `${p.hour}:${p.minute} ${p.day}. ${p.month}. ${p.year}`;
}

/** `actions` is trusted HTML shown on the right side of the top bar; `head` trusted HTML in <head>. */
export function page(title: string, body: string, actions = '', head = ''): string {
  return html`<!doctype html>
    <html lang="cs">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} – Rodinné finance</title>
        <link rel="stylesheet" href="${CSS_URL}" />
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
