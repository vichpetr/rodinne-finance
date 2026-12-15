import {
  applyChanges,
  changeSnapshotGuard,
  currentOwnerGuard,
  type ChangeSnapshot,
} from '../changes';
import { audit } from '../household';
import { parseModules, TenantScope, type Role } from '../tenancy';

/** Popisy sad změn nastavení souhrnu; vrácení na stránce souhrnu přijme jen tyto. */
export const SUMMARY_DESCRIPTIONS = {
  settings: 'Měsíční souhrn: nastavení',
  addRecipient: 'Měsíční souhrn: nový příjemce',
  removeRecipient: 'Měsíční souhrn: odebrání příjemce',
} as const;

export const DEFAULT_WAIT_DAYS = 10;
export const MAX_WAIT_DAYS = 20;

export class SummaryError extends Error {}

export const STALE =
  'Nastavení se mezitím změnilo, třeba v jiné kartě, nebo uživatel už není členem domácnosti. Nic se neuložilo; obnovte stránku a změnu zopakujte.';

export function summaryFailure(error: unknown): string | null {
  return /constraint|NOT NULL/i.test(String(error)) ? STALE : null;
}

export type Settings = { id: string; enabled: number; wait_days: number };

export async function loadSettings(scope: TenantScope): Promise<Settings | null> {
  return scope
    .prepare('SELECT id, enabled, wait_days FROM monthly_summary_settings WHERE tenant_id = ?1')
    .first<Settings>();
}

/** Stav nastavení, jak ho formulář zobrazil (CAS); `new` = zatím žádné nastavení. */
export const settingsState = (s: Settings | null) =>
  s ? JSON.stringify([s.id, s.enabled, s.wait_days]) : 'new';

export async function saveSettings(
  scope: TenantScope,
  userId: string,
  shownState: string,
  input: { enabled: boolean; waitDays: string },
): Promise<string | null> {
  scope.require('transactions', 'write');
  const wait = input.waitDays.trim();
  if (!/^\d{1,2}$/.test(wait) || Number(wait) > MAX_WAIT_DAYS)
    throw new SummaryError(`Čekání na výpisy je celý počet dní od 0 do ${MAX_WAIT_DAYS}.`);
  const values = { enabled: input.enabled ? 1 : 0, wait_days: Number(wait) };
  const current = await loadSettings(scope);
  if (settingsState(current) !== shownState) throw new SummaryError(STALE);
  const meta = { source: 'ui' as const, userId, description: SUMMARY_DESCRIPTIONS.settings };
  if (!current)
    return applyChanges(
      scope,
      meta,
      [
        {
          action: 'insert',
          entity: 'monthly_summary_settings',
          values: { id: crypto.randomUUID(), ...values },
        },
      ],
      [],
      [currentOwnerGuard(scope, userId)],
    );
  const changed = Object.fromEntries(
    Object.entries(values).filter(([k, v]) => current[k as keyof Settings] !== v),
  );
  if (!Object.keys(changed).length) return null;
  const snapshot: ChangeSnapshot = {
    entity: 'monthly_summary_settings',
    id: current.id,
    values: { enabled: current.enabled, wait_days: current.wait_days },
  };
  return applyChanges(
    scope,
    meta,
    [{ action: 'update', entity: 'monthly_summary_settings', id: current.id, values: changed }],
    [],
    [currentOwnerGuard(scope, userId), changeSnapshotGuard(scope, snapshot)],
  );
}

export type Member = {
  user_id: string;
  email: string;
  name: string | null;
  role: Role;
  modules: string | null;
  disabled: number;
  recipient_id: string | null;
  opted_out: number;
};

/** Aktuální členové domácnosti s tím, zda jsou příjemci a zda se odhlásili. */
export async function loadMembers(scope: TenantScope): Promise<Member[]> {
  return (
    await scope
      .prepare(
        `SELECT m.user_id, u.email, u.name, m.role, m.modules, u.disabled, r.id AS recipient_id,
           EXISTS (SELECT 1 FROM monthly_summary_optouts o WHERE o.tenant_id = ?1 AND o.user_id = m.user_id) AS opted_out
         FROM memberships m JOIN users u ON u.id = m.user_id
         LEFT JOIN monthly_summary_recipients r ON r.tenant_id = ?1 AND r.user_id = m.user_id
         WHERE m.tenant_id = ?1 ORDER BY u.email`,
      )
      .all<Member>()
  ).results;
}

/** Rozsah čtenáře: souhrn obsahuje jen to, co by člen viděl v aplikaci. */
export function memberScope(
  db: D1Database,
  scope: TenantScope,
  m: Pick<Member, 'role' | 'modules'>,
) {
  return new TenantScope(db, {
    tenantId: scope.tenantId,
    tenantName: scope.membership.tenantName,
    role: m.role,
    modules: parseModules(m.modules),
  });
}

/** Proč člen souhrn nedostane (null = může ho dostat). */
export function ineligibility(db: D1Database, scope: TenantScope, m: Member): string | null {
  if (m.disabled) return 'Uživatel má zakázané přihlášení.';
  if (m.opted_out) return 'Uživatel se z odběru odhlásil.';
  if (!memberScope(db, scope, m).can('transactions', 'read'))
    return 'Host bez přístupu k pohybům souhrn nedostává.';
  return null;
}

const memberGuard = (scope: TenantScope, userId: string) =>
  scope.prepare(
    `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE NOT EXISTS (
      SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = ?1 AND m.user_id = ?3 AND u.disabled = 0)`,
    crypto.randomUUID(),
    userId,
  );

export async function addRecipient(
  scope: TenantScope,
  ownerId: string,
  db: D1Database,
  recipientUserId: string,
): Promise<string> {
  scope.require('transactions', 'write');
  const member = (await loadMembers(scope)).find((m) => m.user_id === recipientUserId);
  if (!member) throw new SummaryError('Příjemce musí být aktuálním členem domácnosti.');
  if (member.recipient_id) throw new SummaryError('Tento člen už souhrn dostává.');
  const why = ineligibility(db, scope, member);
  if (why) throw new SummaryError(why);
  return applyChanges(
    scope,
    { source: 'ui', userId: ownerId, description: SUMMARY_DESCRIPTIONS.addRecipient },
    [
      {
        action: 'insert',
        entity: 'monthly_summary_recipients',
        values: { id: crypto.randomUUID(), user_id: recipientUserId },
      },
    ],
    [],
    [currentOwnerGuard(scope, ownerId), memberGuard(scope, recipientUserId)],
  );
}

export async function removeRecipient(
  scope: TenantScope,
  ownerId: string,
  recipientId: string,
): Promise<string | null> {
  scope.require('transactions', 'write');
  const row = await scope
    .prepare(
      'SELECT user_id FROM monthly_summary_recipients WHERE tenant_id = ?1 AND id = ?2',
      recipientId,
    )
    .first<{ user_id: string }>();
  if (!row) return null;
  return applyChanges(
    scope,
    { source: 'ui', userId: ownerId, description: SUMMARY_DESCRIPTIONS.removeRecipient },
    [{ action: 'delete', entity: 'monthly_summary_recipients', id: recipientId }],
    [],
    [
      currentOwnerGuard(scope, ownerId),
      changeSnapshotGuard(scope, {
        entity: 'monthly_summary_recipients',
        id: recipientId,
        values: { user_id: row.user_id },
      }),
    ],
  );
}

/**
 * Odhlášení či opětovné přihlášení odběru rozhoduje sám uživatel (i člen a host), proto nejde přes sadu
 * vlastníka; záznam je v audit_log rodiny stejně jako změny přístupů.
 */
export async function setOptOut(
  scope: TenantScope,
  userId: string,
  optOut: boolean,
): Promise<void> {
  const exists = await scope
    .prepare(
      'SELECT 1 AS x FROM monthly_summary_optouts WHERE tenant_id = ?1 AND user_id = ?2',
      userId,
    )
    .first();
  if (Boolean(exists) === optOut) return;
  await scope.batch(
    optOut
      ? [
          scope.prepare(
            'INSERT INTO monthly_summary_optouts (tenant_id, user_id) VALUES (?1, ?2)',
            userId,
          ),
          audit(scope, userId, 'monthly_summary_optouts', userId, 'insert', null, { optOut: true }),
        ]
      : [
          scope.prepare(
            'DELETE FROM monthly_summary_optouts WHERE tenant_id = ?1 AND user_id = ?2',
            userId,
          ),
          audit(scope, userId, 'monthly_summary_optouts', userId, 'delete', { optOut: true }, null),
        ],
  );
}
