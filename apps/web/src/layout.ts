import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { html, raw } from 'hono/html';
import { CHANGE_POLICIES } from './investment-policy';
import { readFlash, renderToast, toastOf, type Toast } from './flash';
import { icon, type IconName } from './icons';
import { MENU_COOKIE, NAV_JS_URL } from './nav-script';
import { UI_JS_URL } from './ui-script';
import { CSS_URL } from './styles';
import type { Membership, Role, TenantScope } from './tenancy';
import type { AppEnv } from './types';

export function escape(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Datum z ISO (YYYY-MM-DD…) jako DD. MM. YYYY, samotný měsíc (YYYY-MM) jako MM/YYYY. */
export function formatDate(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
  return m ? `${m[3]}. ${m[2]}. ${m[1]}` : formatMonth(iso);
}

/** Měsíc YYYY-MM jako MM/YYYY; jiný text vrátí beze změny. */
export function formatMonth(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})$/.exec(iso ?? '');
  return m ? `${m[2]}/${m[1]}` : (iso ?? '');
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
    `<button class="secondary" type="submit">${icon('logout', 16)}Odhlásit</button></form>`
  );
}

/** Menu uživatele v horní liště stránek rodiny: e-mail, připojené aplikace, správa a odhlášení. */
function userMenu(email: string, isAdmin: boolean): string {
  return (
    `<details class="user-menu"><summary class="icon-btn" aria-label="Můj účet" title="${escape(email)}">${icon('user', 18)}</summary>` +
    `<div class="user-menu-panel"><p class="user-menu-email">${escape(email)}</p>` +
    `<a href="/pripojene-aplikace">${icon('apps', 16)}Připojené aplikace</a>` +
    (isAdmin ? adminLink('') : '') +
    `<form method="post" action="/auth/logout"><button class="secondary" type="submit">${icon('logout', 16)}Odhlásit</button></form></div></details>`
  );
}

/** Odkaz na Správu domácností; volající ho ukazuje jen správci aplikace. */
export function adminLink(className: string): string {
  return `<a class="${className}" href="/sprava/domacnosti">${icon('shield', 16)}Správa domácností</a>`;
}

export type Badges = {
  unclassified: number;
  failed: number;
  /** Součet `pendingChanges` a `pendingRules`; nenulový jen pro vlastníka. */
  pending: number;
  pendingChanges: number;
  pendingRules: number;
  blocked: number;
  /** Výpisy s chybou a e-maily od nepovoleného odesílatele (položka Účty a výpisy). */
  statementIssues: number;
};

type NavTab = {
  label: string;
  href: string;
  show: (t: TenantScope) => boolean;
  badge?: { key: keyof Badges; label: string };
  /** Další prefixy, pod kterými je záložka aktivní. */
  also?: string[];
  /** Skupina ve svislém menu Nastavení. */
  group?: string;
};

type NavItem = {
  label: string;
  icon: IconName;
  /** Cesta za /t/:tenantId; u položky se záložkami bez vlastní stránky je to první viditelná záložka. */
  href?: string;
  /** Prefix, podle kterého je položka aktivní; výchozí je href. */
  match?: string;
  /** Další prefixy, pod kterými je položka aktivní (např. detailní stránky na starší cestě). */
  also?: string[];
  show: (t: TenantScope) => boolean;
  badge?: { key: keyof Badges; label: string };
  /** Samostatné routy zobrazené jako záložky jedné stránky; lišta se ukáže, jen když jsou vidět aspoň dvě. */
  tabs?: NavTab[];
};

const owner = (t: TenantScope) => t.membership.role === 'owner';
const txRead = (t: TenantScope) => t.can('transactions', 'read');
const txWrite = (t: TenantScope) => t.can('transactions', 'write');

/**
 * Viditelnost položek i záložek kopíruje kontroly přístupu jednotlivých rout, aby menu nikdy nevedlo na 403.
 * Poslední skupina (Nastavení) se kreslí dole pod čarou.
 */
const NAV: { label: string; items: NavItem[] }[] = [
  {
    label: 'Přehled',
    items: [
      { label: 'Přehled', icon: 'home', href: '/', show: txRead },
      {
        label: 'Úkoly',
        icon: 'review',
        show: txRead,
        badge: { key: 'pending', label: 'čeká na schválení' },
        tabs: [
          { label: 'Ke kontrole', href: '/ke-kontrole', show: txRead },
          {
            label: 'Ke schválení',
            href: '/ke-schvaleni',
            also: ['/zmeny'],
            show: txRead,
            badge: { key: 'pending', label: 'čeká na schválení' },
          },
        ],
      },
    ],
  },
  {
    label: 'Peníze',
    items: [
      {
        label: 'Pohyby',
        icon: 'tx',
        href: '/pohyby',
        show: txRead,
        badge: { key: 'unclassified', label: 'bez kategorie' },
      },
      {
        label: 'Účty a výpisy',
        icon: 'accounts',
        show: txRead,
        badge: { key: 'statementIssues', label: 'k vyřešení' },
        tabs: [
          { label: 'Účty', href: '/ucty', show: txRead },
          {
            label: 'Výpisy',
            href: '/vypisy',
            show: txRead,
            badge: { key: 'failed', label: 's chybou' },
          },
          {
            label: 'E-maily',
            href: '/emaily',
            show: txWrite,
            badge: { key: 'blocked', label: 'čeká na povolení odesílatele' },
          },
        ],
      },
      { label: 'Doklady', icon: 'docs', href: '/doklady', show: (t) => t.can('documents', 'read') },
    ],
  },
  {
    label: 'Plán',
    items: [
      {
        label: 'Rozpočet',
        icon: 'budget',
        show: txRead,
        tabs: [
          { label: 'Rozpočet', href: '/rozpocet', show: txRead },
          { label: 'Pravidelné platby', href: '/pravidelne-platby', show: txRead },
          { label: 'Předplatná', href: '/predplatna', show: (t) => t.can('subscriptions', 'read') },
        ],
      },
      // Kdo smí jen předplatná (host bez pohybů), má je jako samostatnou položku.
      {
        label: 'Předplatná',
        icon: 'subs',
        href: '/predplatna',
        show: (t) => !txRead(t) && t.can('subscriptions', 'read'),
      },
      { label: 'Obálky', icon: 'envelope', href: '/obalky', show: txRead },
      {
        label: 'Smlouvy a pojistky',
        icon: 'contract',
        href: '/smlouvy',
        show: (t) => t.can('contracts', 'read'),
      },
    ],
  },
  {
    label: 'Majetek',
    items: [
      {
        label: 'Investice',
        icon: 'invest',
        match: '/investice',
        show: (t) => t.can('investments', 'read'),
        tabs: [
          { label: 'Přehled', href: '/investice/prehled', show: () => true },
          { label: 'Produkty a snímky', href: '/investice', show: () => true },
          { label: 'Toky a plány', href: '/investice/toky', show: () => true },
          { label: 'Příležitosti', href: '/investice/prilezitosti', show: () => true },
        ],
      },
      {
        label: 'Čisté jmění',
        icon: 'scale',
        href: '/jmeni',
        show: (t) => t.can('networth', 'read'),
      },
    ],
  },
  {
    label: 'Výstupy',
    items: [
      { label: 'Reporty', icon: 'finance', href: '/prehledy', show: txRead },
      { label: 'Měsíční souhrn', icon: 'send', href: '/souhrn', show: txRead },
      { label: 'Podklad k DPH', icon: 'statements', href: '/doklady/dph', show: owner },
      { label: 'Opatrovnictví', icon: 'shield', href: '/opatrovnictvi', show: owner },
    ],
  },
  {
    label: 'Nastavení',
    items: [
      {
        label: 'Nastavení',
        icon: 'sliders',
        show: () => true,
        tabs: [
          { label: 'Kategorie', href: '/kategorie', show: owner, group: 'Data' },
          { label: 'Pravidla', href: '/pravidla', show: txRead, group: 'Data' },
          { label: 'Tagy', href: '/tagy', show: txWrite, group: 'Data' },
          {
            label: 'Šablony rozdělení',
            href: '/pohyby/sablony-rozdeleni',
            show: txWrite,
            group: 'Data',
          },
          { label: 'Členové a přístupy', href: '/domacnost', show: txRead, group: 'Domácnost' },
          {
            label: 'Připojené aplikace',
            href: '/pripojeni',
            show: () => true,
            group: 'Integrace',
          },
          { label: 'Záloha na Google Disk', href: '/zaloha', show: owner, group: 'Integrace' },
        ],
      },
    ],
  },
];

/** Pořadí skupin svislého menu Nastavení (záložky samy jsou seřazené podle výchozí stránky). */
const SETTINGS_GROUPS = ['Domácnost', 'Data', 'Integrace'];

const ROLE_LABELS: Record<Role, string> = { owner: 'Vlastník', member: 'Člen', guest: 'Host' };

/** Část cesty za /t/:tenantId, vždy začíná lomítkem. */
function tenantSubpath(path: string): string {
  return '/' + path.split('/').slice(3).join('/');
}

const visibleTabs = (item: NavItem, t: TenantScope) => (item.tabs ?? []).filter((x) => x.show(t));

/** Cíl položky menu: vlastní stránka, jinak první záložka, kterou uživatel smí otevřít. */
const itemHref = (item: NavItem, t: TenantScope) => item.href ?? visibleTabs(item, t)[0]?.href;

/** Stránky menu, které čtenář smí otevřít (položky i jejich záložky), pro globální hledání (RFIN-88). */
export function navPages(t: TenantScope): { label: string; path: string; context: string }[] {
  const pages: { label: string; path: string; context: string }[] = [];
  for (const group of NAV)
    for (const item of group.items) {
      const href = item.show(t) ? itemHref(item, t) : undefined;
      if (!href) continue;
      const tabs = visibleTabs(item, t);
      if (!tabs.length) pages.push({ label: item.label, path: href, context: group.label });
      for (const tab of tabs)
        pages.push({
          label: tab.label === item.label ? item.label : tab.label,
          path: tab.href,
          context: tab.label === item.label ? group.label : item.label,
        });
    }
  return pages;
}

const prefixHit = (rest: string, prefix: string) =>
  prefix === '/' ? rest === '/' : rest === prefix || rest.startsWith(`${prefix}/`);

type Active = { item: NavItem; group: string; tab: NavTab | undefined };

function activeItem(rest: string, tenant: TenantScope): Active | undefined {
  let best: Active | undefined;
  let bestLength = -1;
  for (const group of NAV)
    for (const item of group.items) {
      if (!item.show(tenant) || !itemHref(item, tenant)) continue;
      const own = [item.match ?? item.href, ...(item.also ?? [])].map((p) => ({
        p,
        tab: undefined,
      }));
      const tabs = visibleTabs(item, tenant).flatMap((tab) =>
        [tab.href, ...(tab.also ?? [])].map((p) => ({ p, tab })),
      );
      for (const { p, tab } of [...tabs, ...own] as {
        p: string | undefined;
        tab: NavTab | undefined;
      }[]) {
        if (!p || !prefixHit(rest, p) || p.length <= bestLength) continue;
        best = { item, group: group.label, tab };
        bestLength = p.length;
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

/** Počty pro odznaky menu a blok „Vyžaduje pozornost“ na přehledu domácnosti. */
export async function loadBadges(tenant: TenantScope): Promise<Badges | null> {
  if (!tenant.can('transactions', 'read')) return null;
  const isOwner = owner(tenant) ? 1 : 0;
  const row = await tenant
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM transactions WHERE tenant_id = ?1 AND category_id IS NULL) AS unclassified,
         (SELECT COUNT(*) FROM statements WHERE tenant_id = ?1 AND status = 'failed') AS failed,
         CASE WHEN ?2 = 1 THEN
           (SELECT COUNT(*) FROM change_sets WHERE tenant_id = ?1 AND status = 'proposed'
              AND source IN ('mcp', 'ui') AND json_extract(review, '$.policy') IN (SELECT value FROM json_each(?3)))
         ELSE 0 END AS pendingChanges,
         CASE WHEN ?2 = 1 THEN
           (SELECT COUNT(*) FROM rule_suggestions WHERE tenant_id = ?1 AND status = 'pending')
         ELSE 0 END AS pendingRules,
         CASE WHEN ?2 = 1 THEN
           (SELECT COUNT(*) FROM inbound_emails WHERE tenant_id = ?1 AND status = 'sender_not_allowed'
              AND received_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days'))
         ELSE 0 END AS blocked`,
      isOwner,
      JSON.stringify(Object.keys(CHANGE_POLICIES)),
    )
    .first<Omit<Badges, 'pending' | 'statementIssues'>>();
  return row
    ? {
        ...row,
        pending: row.pendingChanges + row.pendingRules,
        statementIssues: row.failed + row.blocked,
      }
    : null;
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
    ? `<p class="switcher-note">${icon('check', 16)}Tato domácnost se otevírá po přihlášení.</p><input type="hidden" name="remember" value="0"><button class="secondary" type="submit">Neotevírat automaticky</button>`
    : '<input type="hidden" name="remember" value="1"><button class="secondary" type="submit">Otevírat po přihlášení tuto domácnost</button>';
  return (
    `<details class="switcher"><summary aria-label="Domácnost ${escape(current.tenantName)}, přepnout">${avatar(current)}` +
    `<span class="switcher-text"><small>Domácnost</small><strong>${escape(current.tenantName)}</strong></span>${icon('chevron', 14)}</summary>` +
    '<div class="switcher-panel">' +
    `<div class="switcher-current">${avatar(current)}<span class="switcher-text"><strong>${escape(current.tenantName)}</strong><small>${ROLE_LABELS[current.role]}</small></span>${icon('check', 16)}</div>` +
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
  options: string | { head?: string; toasts?: Toast[]; badges?: Badges | null } = {},
): Promise<string> {
  const opts = typeof options === 'string' ? { head: options } : options;
  const head = opts.head ?? '';
  const tenant = c.get('tenant');
  const user = c.get('user');
  const memberships = c.get('memberships') ?? [tenant.membership];
  const base = tenantBase(tenant.tenantId);
  const rest = tenantSubpath(c.req.path);
  const active = activeItem(rest, tenant);
  const collapsed = getCookie(c, MENU_COOKIE) === 'collapsed';
  const badges = opts.badges !== undefined ? opts.badges : await loadBadges(tenant);
  const flash = readFlash(c);
  const toasts = [...(opts.toasts ?? [])];
  if (flash.payload && !flash.claimed) toasts.push(toastOf(flash.payload));

  const badgeHtml = (b: { key: keyof Badges; label: string } | undefined, cls = 'nav-badge') => {
    const count = b ? (badges?.[b.key] ?? 0) : 0;
    return count
      ? `<span class="${cls}"><span class="sr-only">: </span>${count.toLocaleString('cs-CZ')}<span class="sr-only"> ${escape(b!.label)}</span></span>`
      : '';
  };
  const navLink = (item: NavItem) => {
    const href = itemHref(item, tenant)!;
    const label = `<span class="nav-label">${escape(item.label)}</span>`;
    const current = item === active?.item;
    return `<li><a class="nav-item${current ? ' active' : ''}" href="${base}${href}"${current ? ' aria-current="page"' : ''} title="${escape(item.label)}">${icon(item.icon)}${label}${badgeHtml(item.badge)}</a></li>`;
  };
  const visibleGroups = NAV.map((group) => ({
    label: group.label,
    items: group.items.filter((item) => item.show(tenant) && itemHref(item, tenant)),
  })).filter((g) => g.items.length);
  const settings = visibleGroups.at(-1)?.label === 'Nastavení' ? visibleGroups.pop() : undefined;
  const groups =
    visibleGroups
      .map(
        (group) =>
          `<details class="nav-group" open><summary>${escape(group.label)}${icon('chevron', 12)}</summary><ul>${group.items.map(navLink).join('')}</ul></details>`,
      )
      .join('') +
    (settings ? `<ul class="nav-footer">${settings.items.map(navLink).join('')}</ul>` : '');

  const tabs = active ? visibleTabs(active.item, tenant) : [];
  const tabLink = (tab: NavTab) => {
    const current = tab === active!.tab;
    return `<a class="cat-tab${current ? ' active' : ''}" href="${base}${tab.href}"${current ? ' aria-current="page"' : ''}>${escape(tab.label)}${badgeHtml(tab.badge, 'nav-badge tab-badge')}</a>`;
  };
  // Nastavení má svislé menu po skupinách vedle obsahu (RFIN-94), ostatní položky vodorovné záložky.
  const grouped = tabs.length > 1 && tabs.every((t) => t.group);
  const tabBar =
    tabs.length > 1
      ? grouped
        ? `<nav class="cat-tabs page-tabs" data-variant="settings" aria-label="${escape(active!.item.label)}">${SETTINGS_GROUPS.filter(
            (g) => tabs.some((t) => t.group === g),
          )
            .map(
              (g) =>
                `<div class="settings-group">${escape(g)}</div>${tabs
                  .filter((t) => t.group === g)
                  .map(tabLink)
                  .join('')}`,
            )
            .join('')}</nav>`
        : `<nav class="cat-tabs page-tabs" aria-label="${escape(active!.item.label)}">${tabs.map(tabLink).join('')}</nav>`
      : '';

  const pending = badges?.pending ?? 0;
  // Úkoly v horní liště: počet všeho, co čeká (bez kategorie, ke schválení, výpisy k vyřešení). S čekajícími
  // sadami vede rovnou na Ke schválení, jinak na Ke kontrole.
  const taskParts = [
    [badges?.unclassified ?? 0, 'bez kategorie'],
    [pending, 'čeká na schválení'],
    [badges?.statementIssues ?? 0, 'výpisů k vyřešení'],
  ].filter(([n]) => Number(n) > 0) as [number, string][];
  const taskCount = taskParts.reduce((sum, [n]) => sum + n, 0);
  const taskText = taskParts.map(([n, l]) => `${n.toLocaleString('cs-CZ')} ${l}`).join(', ');
  const inbox = txRead(tenant)
    ? `<a class="tasks-btn" href="${base}${pending ? '/ke-schvaleni' : '/ke-kontrole'}" aria-label="Úkoly${taskText ? `: ${taskText}` : ''}"${taskText ? ` title="${taskText}"` : ''}>${icon('tasks', 16)}<span class="tasks-label">Úkoly</span>${taskCount ? `<span class="nav-badge" aria-hidden="true">${taskCount.toLocaleString('cs-CZ')}</span>` : ''}</a>`
    : '';

  const searchValue = c.req.path.endsWith('/hledat') ? (c.req.query('q') ?? '') : '';
  const search = `<form class="topbar-search" role="search" method="get" action="${base}/hledat">${icon('search', 16)}<input type="search" name="q" value="${escape(searchValue)}" maxlength="100" placeholder="Hledat pohyby, účty, kategorie, stránky…" aria-label="Hledat v domácnosti" aria-keyshortcuts="Control+K Meta+K" autocomplete="off" data-global-search><kbd class="kbd-hint" aria-hidden="true">Ctrl+K</kbd></form>`;

  const home = txRead(tenant)
    ? `<a href="${base}/">${escape(tenant.membership.tenantName)}</a>`
    : escape(tenant.membership.tenantName);
  const crumbs = [home];
  let last = '';
  if (active) {
    const item = active.item;
    const page = active.tab ?? { label: item.label, href: itemHref(item, tenant)! };
    if (active.group !== item.label) crumbs.push(escape(active.group));
    if (active.tab && active.tab.label !== item.label)
      crumbs.push(`<a href="${base}${itemHref(item, tenant)}">${escape(item.label)}</a>`);
    crumbs.push(
      rest === page.href
        ? `<span aria-current="page">${escape(page.label)}</span>`
        : `<a href="${base}${page.href}">${escape(page.label)}</a>`,
    );
    last = page.label;
  }
  if (last !== title) crumbs.push(`<span>${escape(title)}</span>`);
  // Hlavní stránka položky menu nebo záložky má jen nadpis; drobečky ukazují cestu až u podstránek a detailů.
  const showCrumbs =
    !active || last !== title || rest !== (active.tab?.href ?? itemHref(active.item, tenant));

  return html`<!doctype html>
    <html lang="cs">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} – ${tenant.membership.tenantName} – Rodinné finance</title>
        <link rel="stylesheet" href="${CSS_URL}" />
        <script src="${NAV_JS_URL}" defer></script>
        <script src="${UI_JS_URL}" defer></script>
        ${raw(head)}
      </head>
      <body class="app${collapsed ? ' rail-collapsed' : ''}">
        <a class="skip-link" href="#obsah">Přeskočit na obsah</a>
        <input type="checkbox" id="menu-open" class="menu-open" aria-label="Zobrazit menu" />
        <header class="topbar app-topbar">
          <label for="menu-open" class="icon-btn menu-burger" title="Menu"
            >${raw(icon('menu', 20))}</label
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
            ${raw(icon('sidebar', 18))}
          </button>
          <a class="brand" href="/"
            ><span class="brand-mark" aria-hidden="true">${raw(icon('invest', 14))}</span>Rodinné
            finance</a
          >
          <span class="nav-divider" aria-hidden="true"></span>
          ${raw(switcher(c, tenant, memberships))}
          <span class="spacer"></span>
          ${raw(search)}
          <span class="spacer"></span>
          ${raw(inbox)} ${raw(userMenu(user.email, user.isAppAdmin))}
        </header>
        <section class="toasts" aria-label="Oznámení" data-toasts>
          ${raw(toasts.map(renderToast).join(''))}
        </section>
        <div class="shell">
          <nav class="sidebar" aria-label="Hlavní menu">${raw(groups)}</nav>
          <label for="menu-open" class="scrim" aria-hidden="true"></label>
          <main id="obsah">
            ${raw(
              showCrumbs
                ? `<nav class="crumbs" aria-label="Drobečková navigace">${crumbs.join(' <span class="sep" aria-hidden="true">/</span> ')}</nav>`
                : '',
            )}
            ${raw(grouped ? `<div class="settings-layout">${tabBar}<div class="settings-body">${body}</div></div>` : `${tabBar} ${body}`)}
          </main>
        </div>
      </body>
    </html>`.toString();
}
