import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { html, raw } from 'hono/html';
import { CHANGE_POLICIES } from './investment-policy';
import { MENU_COOKIE, NAV_JS_URL } from './nav-script';
import { CSS_URL } from './styles';
import type { Membership, Role, TenantScope } from './tenancy';
import type { AppEnv } from './types';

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

/** Jednoduchý layout bez menu (přihlášení, výběr domácnosti, souhlas MCP, chyby). `actions` a `head` jsou důvěryhodné HTML. */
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
    `<form class="inline user-actions" method="post" action="/auth/logout"><span class="muted">${escape(email)}</span>` +
    `<button class="secondary" type="submit">${icon(ICONS.logout, 16)}Odhlásit</button></form>`
  );
}

const ICONS = {
  home: 'M3 11l9-8 9 8M5 10v10h14V10',
  finance: 'M4 20V10M10 20V4M16 20v-7M2 20h20',
  invest: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  subs: 'M17 2l4 4-4 4M3 11V9a3 3 0 013-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 01-3 3H3',
  budget: 'M12 3v9h9M21 12a9 9 0 11-9-9',
  tx: 'M7 7h13l-3-3M17 17H4l3 3',
  cat: 'M3 12V3h9l9 9-9 9-9-9zM8 8h.01',
  rules: 'M4 5h16l-6 8v6l-4 2v-8L4 5',
  docs: 'M14 3H6v18h12V7l-4-4zM14 3v4h4M9 13h6M9 17h6',
  statements: 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h4',
  emails: 'M3 6h18v12H3zM3 6l9 7 9-7',
  accounts: 'M3 10l9-6 9 6M5 10v8M10 10v8M14 10v8M19 10v8M3 20h18',
  inbox: 'M22 12h-6l-2 3h-4l-2-3H2M5.5 5h13L22 12v7H2v-7z',
  members:
    'M9 11a4 4 0 100-8 4 4 0 000 8zM2 21v-1a6 6 0 0112 0v1M16 3.5a4 4 0 010 7.5M22 21v-1a6 6 0 00-4-5.6',
  apps: 'M9 2v6M15 2v6M6 8h12v4a6 6 0 01-12 0zM12 18v4',
  backup: 'M7 18a5 5 0 01-.6-10A7 7 0 0119 9a4.5 4.5 0 01-1 9H7zM12 10v7M9 14l3 3 3-3',
  menu: 'M4 6h16M4 12h16M4 18h16',
  chevron: 'M6 9l6 6 6-6',
  check: 'M5 12l5 5 9-10',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11',
} as const;

function icon(d: string, size = 18): string {
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${d}"></path></svg>`;
}

type Badges = { unclassified: number; failed: number; pending: number; blocked: number };

type NavItem = {
  label: string;
  icon: keyof typeof ICONS;
  /** Cesta za /t/:tenantId; bez ní je položka zatím neaktivní („připravujeme“). */
  href?: string;
  /** Prefix, podle kterého je položka aktivní; výchozí je href. */
  match?: string;
  show: (t: TenantScope) => boolean;
  badge?: { key: keyof Badges; label: string };
};

const owner = (t: TenantScope) => t.membership.role === 'owner';
const txRead = (t: TenantScope) => t.can('transactions', 'read');

/** Viditelnost kopíruje kontroly přístupu jednotlivých rout, aby menu nikdy nevedlo na 403. */
const NAV: { label: string; items: NavItem[] }[] = [
  {
    label: 'Přehledy',
    items: [
      { label: 'Domácnost', icon: 'home', href: '/', show: txRead },
      { label: 'Finance', icon: 'finance', href: '/prehledy', show: txRead },
      {
        label: 'Investice',
        icon: 'invest',
        href: '/investice',
        show: (t) => t.can('investments', 'read'),
      },
      { label: 'Předplatná', icon: 'subs', show: (t) => t.can('subscriptions', 'read') },
      { label: 'Rozpočet', icon: 'budget', show: txRead },
    ],
  },
  {
    label: 'Transakce',
    items: [
      {
        label: 'Pohyby',
        icon: 'tx',
        href: '/pohyby',
        show: txRead,
        badge: { key: 'unclassified', label: 'bez kategorie' },
      },
      { label: 'Kategorie', icon: 'cat', href: '/kategorie', show: owner },
      {
        label: 'Pravidla',
        icon: 'rules',
        href: '/pravidla/navrhy',
        match: '/pravidla',
        show: txRead,
      },
      { label: 'Doklady', icon: 'docs', href: '/doklady', show: (t) => t.can('documents', 'read') },
      {
        label: 'Výpisy',
        icon: 'statements',
        href: '/vypisy',
        show: txRead,
        badge: { key: 'failed', label: 's chybou' },
      },
      {
        label: 'E-maily',
        icon: 'emails',
        href: '/vypisy/email',
        show: (t) => t.can('transactions', 'write'),
        badge: { key: 'blocked', label: 'čeká na povolení odesílatele' },
      },
      { label: 'Účty', icon: 'accounts', href: '/ucty', show: txRead },
    ],
  },
  {
    label: 'Domácnost',
    items: [
      {
        label: 'Ke schválení',
        icon: 'inbox',
        href: '/zmeny',
        show: owner,
        badge: { key: 'pending', label: 'čeká na schválení' },
      },
      { label: 'Členové a přístupy', icon: 'members', href: '/domacnost', show: txRead },
      { label: 'Připojené aplikace', icon: 'apps', href: '/pripojeni', show: () => true },
      { label: 'Záloha na Google Disk', icon: 'backup', href: '/zaloha', show: owner },
    ],
  },
];

const ROLE_LABELS: Record<Role, string> = { owner: 'Vlastník', member: 'Člen', guest: 'Host' };

/** Část cesty za /t/:tenantId, vždy začíná lomítkem. */
function tenantSubpath(path: string): string {
  return '/' + path.split('/').slice(3).join('/');
}

function activeItem(rest: string): NavItem | undefined {
  let best: NavItem | undefined;
  let bestLength = -1;
  for (const group of NAV)
    for (const item of group.items) {
      const prefix = item.match ?? item.href;
      if (!prefix) continue;
      const hit = prefix === '/' ? rest === '/' : rest === prefix || rest.startsWith(`${prefix}/`);
      if (hit && prefix.length > bestLength) {
        best = item;
        bestLength = prefix.length;
      }
    }
  return best;
}

export function tenantInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  const letters =
    words.length > 1
      ? [words[0]!, words[1]!].map((w) => [...w][0])
      : [...(words[0] ?? '?')].slice(0, 2);
  return letters.join('').toLocaleUpperCase('cs-CZ');
}

/** Index barvy avataru odvozený jen z id domácnosti, aby se při přejmenování neměnil. */
export function avatarColor(tenantId: string): number {
  let h = 2166136261;
  for (let i = 0; i < tenantId.length; i++) h = Math.imul(h ^ tenantId.charCodeAt(i), 16777619);
  return (h >>> 0) % 8;
}

function avatar(m: Membership, large = false): string {
  return `<span class="avatar av-${avatarColor(m.tenantId)}${large ? ' lg' : ''}" aria-hidden="true">${escape(tenantInitials(m.tenantName))}</span>`;
}

const tenantBase = (tenantId: string) => `/t/${encodeURIComponent(tenantId)}`;

async function loadBadges(tenant: TenantScope): Promise<Badges | null> {
  if (!tenant.can('transactions', 'read')) return null;
  const isOwner = owner(tenant) ? 1 : 0;
  return tenant
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM transactions WHERE tenant_id = ?1 AND category_id IS NULL) AS unclassified,
         (SELECT COUNT(*) FROM statements WHERE tenant_id = ?1 AND status = 'failed') AS failed,
         CASE WHEN ?2 = 1 THEN
           (SELECT COUNT(*) FROM change_sets WHERE tenant_id = ?1 AND status = 'proposed'
              AND source IN ('mcp', 'ui') AND json_extract(review, '$.policy') IN (SELECT value FROM json_each(?3)))
           + (SELECT COUNT(*) FROM rule_suggestions WHERE tenant_id = ?1 AND status = 'pending')
         ELSE 0 END AS pending,
         CASE WHEN ?2 = 1 THEN
           (SELECT COUNT(*) FROM inbound_emails WHERE tenant_id = ?1 AND status = 'sender_not_allowed'
              AND received_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days'))
         ELSE 0 END AS blocked`,
      isOwner,
      JSON.stringify(Object.keys(CHANGE_POLICIES)),
    )
    .first<Badges>();
}

/** Bezpečný návrat po uložení výchozí domácnosti: jen cesta uvnitř téže domácnosti. */
export function returnPath(tenantId: string, value: string | undefined): string {
  const base = `${tenantBase(tenantId)}/`;
  return value && value.startsWith(base) && !/[\\\s]/.test(value) ? value : base;
}

function switcher(c: Context<AppEnv>, tenant: TenantScope, memberships: Membership[]): string {
  const current = tenant.membership;
  const isDefault = c.get('user').defaultTenantId === current.tenantId;
  const others = memberships
    .filter((m) => m.tenantId !== current.tenantId)
    .map(
      (m) =>
        `<li><a class="switcher-item" href="${tenantBase(m.tenantId)}/">${avatar(m)}<span class="switcher-text"><strong>${escape(m.tenantName)}</strong><small>${ROLE_LABELS[m.role]}</small></span></a></li>`,
    )
    .join('');
  const back = escape(returnPath(current.tenantId, c.req.path));
  const remember = isDefault
    ? `<p class="switcher-note">${icon(ICONS.check, 16)}Tato domácnost se otevírá po přihlášení.</p><input type="hidden" name="remember" value="0"><button class="secondary" type="submit">Neotevírat automaticky</button>`
    : '<input type="hidden" name="remember" value="1"><button class="secondary" type="submit">Otevírat po přihlášení tuto domácnost</button>';
  return (
    `<details class="switcher"><summary aria-label="Domácnost ${escape(current.tenantName)}, přepnout">${avatar(current)}` +
    `<span class="switcher-text"><small>Domácnost</small><strong>${escape(current.tenantName)}</strong></span>${icon(ICONS.chevron, 14)}</summary>` +
    '<div class="switcher-panel">' +
    `<div class="switcher-current">${avatar(current)}<span class="switcher-text"><strong>${escape(current.tenantName)}</strong><small>${ROLE_LABELS[current.role]}</small></span>${icon(ICONS.check, 16)}</div>` +
    (others ? `<p class="switcher-head">Přepnout domácnost</p><ul>${others}</ul>` : '') +
    `<form class="switcher-default" method="post" action="/vychozi-domacnost"><input type="hidden" name="tenant" value="${escape(current.tenantId)}"><input type="hidden" name="back" value="${back}">${remember}</form>` +
    (others ? '<a class="switcher-all" href="/?vyber=1">Všechny domácnosti</a>' : '') +
    '</div></details>'
  );
}

/** Layout stránek pod /t/:tenantId/: horní lišta s přepínačem domácnosti, levé menu a drobečková navigace. */
export async function tenantPage(
  c: Context<AppEnv>,
  title: string,
  body: string,
  head = '',
): Promise<string> {
  const tenant = c.get('tenant');
  const user = c.get('user');
  const memberships = c.get('memberships') ?? [tenant.membership];
  const base = tenantBase(tenant.tenantId);
  const rest = tenantSubpath(c.req.path);
  const active = activeItem(rest);
  const collapsed = getCookie(c, MENU_COOKIE) === 'collapsed';
  const badges = await loadBadges(tenant);

  let crumbGroup = '';
  const groups = NAV.map((group) => {
    const items = group.items.filter((item) => item.show(tenant));
    if (!items.length) return '';
    const links = items
      .map((item) => {
        const label = `<span class="nav-label">${escape(item.label)}</span>`;
        if (!item.href)
          return `<li><span class="nav-item disabled" aria-disabled="true" title="${escape(item.label)} – připravujeme">${icon(ICONS[item.icon])}${label}<span class="nav-soon">připravujeme</span></span></li>`;
        const count = item.badge ? (badges?.[item.badge.key] ?? 0) : 0;
        const badge = count
          ? `<span class="nav-badge"><span class="sr-only">: </span>${count.toLocaleString('cs-CZ')}<span class="sr-only"> ${escape(item.badge!.label)}</span></span>`
          : '';
        const current = item === active;
        if (current) crumbGroup = group.label;
        return `<li><a class="nav-item${current ? ' active' : ''}" href="${base}${item.href}"${current ? ' aria-current="page"' : ''} title="${escape(item.label)}">${icon(ICONS[item.icon])}${label}${badge}</a></li>`;
      })
      .join('');
    return `<details class="nav-group" open><summary>${escape(group.label)}${icon(ICONS.chevron, 12)}</summary><ul>${links}</ul></details>`;
  }).join('');

  const home = txRead(tenant)
    ? `<a href="${base}/">${escape(tenant.membership.tenantName)}</a>`
    : escape(tenant.membership.tenantName);
  const crumbs = [home];
  if (active && crumbGroup) {
    crumbs.push(escape(crumbGroup));
    crumbs.push(
      rest === (active.href ?? '')
        ? `<span aria-current="page">${escape(active.label)}</span>`
        : `<a href="${base}${active.href}">${escape(active.label)}</a>`,
    );
  }
  if (!active || active.label !== title) crumbs.push(`<span>${escape(title)}</span>`);

  return html`<!doctype html>
    <html lang="cs">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} – ${tenant.membership.tenantName} – Rodinné finance</title>
        <link rel="stylesheet" href="${CSS_URL}" />
        <script src="${NAV_JS_URL}" defer></script>
        ${raw(head)}
      </head>
      <body class="app${collapsed ? ' rail-collapsed' : ''}">
        <a class="skip-link" href="#obsah">Přeskočit na obsah</a>
        <input type="checkbox" id="menu-open" class="menu-open" aria-label="Zobrazit menu" />
        <header class="topbar app-topbar">
          <label for="menu-open" class="icon-btn menu-burger" title="Menu"
            >${raw(icon(ICONS.menu, 20))}</label
          >
          <button
            type="button"
            class="icon-btn rail-toggle"
            data-rail-toggle
            hidden
            aria-pressed="${collapsed ? 'true' : 'false'}"
            aria-label="Sbalit nebo rozbalit menu"
            title="Sbalit / rozbalit menu"
          >
            ${raw(icon(ICONS.menu, 20))}
          </button>
          <a class="brand" href="/">Rodinné finance</a>
          ${raw(switcher(c, tenant, memberships))}
          <span class="spacer"></span>
          ${raw(userActions(user.email))}
        </header>
        <div class="shell">
          <nav class="sidebar" aria-label="Hlavní menu">${raw(groups)}</nav>
          <label for="menu-open" class="scrim" aria-hidden="true"></label>
          <main id="obsah">
            <nav class="crumbs" aria-label="Drobečková navigace">
              ${raw(crumbs.join(' <span class="sep" aria-hidden="true">/</span> '))}
            </nav>
            ${raw(body)}
          </main>
        </div>
      </body>
    </html>`.toString();
}
