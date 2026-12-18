import { escape } from '../layout';
import type { TenantScope } from '../tenancy';

type Tab = 'rozpocet' | 'predplatna';

/** Záložky Rozpočet / Předplatná; jen když čtenář smí obě, jinak by jedna vedla na 403. */
export function budgetTabs(scope: TenantScope, active: Tab): string {
  if (!scope.can('transactions', 'read') || !scope.can('subscriptions', 'read')) return '';
  const base = `/t/${encodeURIComponent(scope.tenantId)}`;
  const tab = (key: Tab, label: string) =>
    `<a class="cat-tab${key === active ? ' active' : ''}" href="${escape(`${base}/${key}`)}"${key === active ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<nav class="cat-tabs page-tabs" aria-label="Rozpočet a předplatná">${tab('rozpocet', 'Rozpočet')}${tab('predplatna', 'Předplatná')}</nav>`;
}
