import { escape } from '../layout';
import type { TenantScope } from '../tenancy';

type Tab = 'rozpocet' | 'pravidelne-platby' | 'predplatna';

const TABS: { key: Tab; label: string; show: (scope: TenantScope) => boolean }[] = [
  { key: 'rozpocet', label: 'Rozpočet', show: (s) => s.can('transactions', 'read') },
  {
    key: 'pravidelne-platby',
    label: 'Pravidelné platby',
    show: (s) => s.can('transactions', 'read'),
  },
  { key: 'predplatna', label: 'Předplatná', show: (s) => s.can('subscriptions', 'read') },
];

/** Záložky stránky Rozpočet; jen ty, které čtenář smí (jinak by vedly na 403), a jen když jsou aspoň dvě. */
export function budgetTabs(scope: TenantScope, active: Tab): string {
  const visible = TABS.filter((t) => t.show(scope));
  if (visible.length < 2) return '';
  const base = `/t/${encodeURIComponent(scope.tenantId)}`;
  const tab = ({ key, label }: (typeof TABS)[number]) =>
    `<a class="cat-tab${key === active ? ' active' : ''}" href="${escape(`${base}/${key}`)}"${key === active ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<nav class="cat-tabs page-tabs" aria-label="Rozpočet">${visible.map(tab).join('')}</nav>`;
}
