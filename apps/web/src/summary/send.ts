import { APP_FULL_NAME } from '../brand';
import { currentOwnerGuard } from '../changes';
import { errorSummary } from '../log';
import { pragueDate } from '../recurrence/run';
import { addMonths } from '../reports';
import { TenantScope } from '../tenancy';
import type { Bindings } from '../types';
import {
  buildMonthlySummary,
  finishedMonth,
  statementReadiness,
  SUMMARY_VERSION,
  type MonthlySummary,
  type Readiness,
} from './data';
import { summaryHtml, summaryText } from './render';
import {
  DEFAULT_WAIT_DAYS,
  ineligibility,
  loadMembers,
  loadSettings,
  memberScope,
  type Member,
} from './settings';

export type SummaryEmail = { to: string; subject: string; text: string; html: string };

/** Odchozí služba za rozhraním; v testech jen náhrada, v produkci binding `send_email`. */
export interface SummaryMailer {
  send(message: SummaryEmail): Promise<{ messageId: string | null }>;
}

export type SummaryConfig =
  { active: true; mailer: SummaryMailer; origin: string } | { active: false; reason: string };

/** Pokusy jednoho automatického odeslání (první + opakování v dalších nocích). */
export const MAX_TRIES = 3;
/** Odeslání, které po tuto dobu zůstalo „odesílá se“, má nejistý výsledek a samo se znovu neposílá. */
export const SENDING_TIMEOUT_MINUTES = 30;

const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/**
 * Odesílání je vypnuté, dokud provozovatel výslovně nenastaví binding, odesílatele, adresu aplikace
 * a příznak `MONTHLY_SUMMARY_SENDING = "on"` (docs/monthly-summary.md). Náhled funguje i bez toho.
 */
export function summaryConfig(env: Bindings): SummaryConfig {
  if (env.MONTHLY_SUMMARY_SENDING !== 'on')
    return { active: false, reason: 'Odesílání e-mailů je v konfiguraci aplikace vypnuté.' };
  const binding = env.SUMMARY_EMAIL;
  if (!binding) return { active: false, reason: 'Chybí služba pro odesílání e-mailů.' };
  const from = env.MONTHLY_SUMMARY_FROM ?? '';
  if (!ADDRESS.test(from)) return { active: false, reason: 'Chybí adresa odesílatele.' };
  let origin: string;
  try {
    const url = new URL(env.APP_URL ?? '');
    if (url.protocol !== 'https:') throw new Error('not https');
    origin = url.origin;
  } catch {
    return { active: false, reason: 'Chybí adresa aplikace pro odkazy.' };
  }
  return {
    active: true,
    origin,
    mailer: {
      async send(m) {
        const result = await binding.send({
          from: { email: from, name: APP_FULL_NAME },
          to: m.to,
          subject: m.subject,
          text: m.text,
          html: m.html,
        });
        return { messageId: result?.messageId ?? null };
      },
    },
  };
}

/** Krátký kód chyby bez adres a textu zprávy (ty se neukládají). */
export function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = /^([A-Za-z][A-Za-z0-9_.-]{2,40})(?=[\s:]|$)/.exec(message)?.[1];
  return code && !code.includes('@') ? code.slice(0, 60) : 'send_failed';
}

export type SendRow = {
  id: string;
  month: string;
  user_id: string;
  generation: number;
  recipient: string;
  version: number;
  trigger: 'cron' | 'manual';
  state: 'sending' | 'sent' | 'failed' | 'uncertain';
  tries: number;
  complete: number;
  error: string | null;
  reason: string | null;
  requested_by: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
};

export const SEND_COLUMNS =
  'id, month, user_id, generation, recipient, version, trigger, state, tries, complete, error, reason, requested_by, created_at, updated_at, sent_at';

/** Odeslání, které nedoběhlo (pád po předání službě nebo před zápisem výsledku), je nejisté. */
export async function markUncertain(scope: TenantScope, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - SENDING_TIMEOUT_MINUTES * 60_000).toISOString();
  const r = await scope
    .prepare(
      `UPDATE monthly_summary_sends SET state = 'uncertain', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tenant_id = ?1 AND state = 'sending' AND updated_at < ?2`,
      cutoff,
    )
    .run();
  return r.meta.changes ?? 0;
}

function compose(summary: MonthlySummary, to: string, origin: string): SummaryEmail {
  return {
    to,
    subject: summary.subject,
    text: summaryText(summary, origin),
    html: summaryHtml(summary, origin),
  };
}

/** Předá zprávu službě a zapíše výsledek; nejistý výsledek nechá ve stavu `sending`. */
async function deliver(
  scope: TenantScope,
  sendId: string,
  mailer: SummaryMailer,
  message: SummaryEmail,
): Promise<'sent' | 'failed'> {
  let result: { messageId: string | null };
  try {
    result = await mailer.send(message);
  } catch (error) {
    console.error('monthly summary send failed', errorCode(error));
    await scope
      .prepare(
        `UPDATE monthly_summary_sends SET state = 'failed', error = ?3,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE tenant_id = ?1 AND id = ?2 AND state = 'sending'`,
        sendId,
        errorCode(error),
      )
      .run();
    return 'failed';
  }
  await scope
    .prepare(
      `UPDATE monthly_summary_sends SET state = 'sent', error = NULL, message_id = ?3,
         sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tenant_id = ?1 AND id = ?2`,
      sendId,
      result.messageId ? result.messageId.slice(0, 200) : null,
    )
    .run();
  return 'sent';
}

export async function eligibleRecipients(db: D1Database, scope: TenantScope): Promise<Member[]> {
  return (await loadMembers(scope)).filter((m) => m.recipient_id && !ineligibility(db, scope, m));
}

export type TenantRun =
  | { state: 'disabled' | 'waiting' | 'no_recipients' }
  | { state: 'done'; sent: number; failed: number; skipped: number; uncertain: number }
  | { error: string };

/** Automatické odeslání za poslední ukončený měsíc jedné rodině; starší měsíce nikdy nedoposílá. */
export async function runTenantSummary(
  db: D1Database,
  scope: TenantScope,
  config: Extract<SummaryConfig, { active: true }>,
  now: Date,
): Promise<TenantRun> {
  const uncertain = await markUncertain(scope, now);
  const settings = await loadSettings(scope);
  if (!settings?.enabled) return { state: 'disabled' };
  const today = pragueDate(now);
  const month = finishedMonth(today);
  const readiness = await statementReadiness(scope, month, today, settings.wait_days);
  if (readiness.state === 'waiting') return { state: 'waiting' };
  const recipients = await eligibleRecipients(db, scope);
  if (!recipients.length) return { state: 'no_recipients' };
  let sent = 0,
    failed = 0,
    skipped = 0;
  for (const r of recipients) {
    const outcome = await sendAutomatic(
      db,
      scope,
      config,
      r,
      month,
      today,
      settings.wait_days,
      readiness,
    );
    if (outcome === 'sent') sent++;
    else if (outcome === 'failed') failed++;
    else skipped++;
  }
  return { state: 'done', sent, failed, skipped, uncertain };
}

async function sendAutomatic(
  db: D1Database,
  scope: TenantScope,
  config: Extract<SummaryConfig, { active: true }>,
  r: Member,
  month: string,
  today: string,
  waitDays: number,
  readiness: Readiness,
): Promise<'sent' | 'failed' | 'skipped'> {
  const existing = await scope
    .prepare(
      `SELECT id, state, tries FROM monthly_summary_sends
       WHERE tenant_id = ?1 AND month = ?2 AND user_id = ?3 AND generation = 0`,
      month,
      r.user_id,
    )
    .first<{ id: string; state: string; tries: number }>();
  if (existing && (existing.state !== 'failed' || existing.tries >= MAX_TRIES)) return 'skipped';
  const summary = await buildMonthlySummary(memberScope(db, scope, r), month, {
    today,
    waitDays,
    readiness,
  });
  let id: string;
  if (existing) {
    const claim = await scope
      .prepare(
        `UPDATE monthly_summary_sends SET state = 'sending', tries = tries + 1, error = NULL, recipient = ?3,
           version = ?4, complete = ?5, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE tenant_id = ?1 AND id = ?2 AND state = 'failed' AND tries < ?6`,
        existing.id,
        r.email,
        SUMMARY_VERSION,
        summary.complete ? 1 : 0,
        MAX_TRIES,
      )
      .run();
    if (!claim.meta.changes) return 'skipped';
    id = existing.id;
  } else {
    id = crypto.randomUUID();
    const claim = await scope
      .prepare(
        `INSERT INTO monthly_summary_sends (tenant_id, id, month, user_id, generation, recipient, version, trigger, state, complete)
         VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, 'cron', 'sending', ?7) ON CONFLICT DO NOTHING`,
        id,
        month,
        r.user_id,
        r.email,
        SUMMARY_VERSION,
        summary.complete ? 1 : 0,
      )
      .run();
    if (!claim.meta.changes) return 'skipped';
  }
  return deliver(scope, id, config.mailer, compose(summary, r.email, config.origin));
}

/** Systémový průchod všemi nearchivovanými rodinami (noční cron). Chyba jedné rodiny nezastaví ostatní. */
export async function runMonthlySummaries(
  env: Bindings,
  opts: { now?: Date; config?: SummaryConfig } = {},
): Promise<Record<string, TenantRun> | { disabled: string }> {
  const config = opts.config ?? summaryConfig(env);
  if (!config.active) return { disabled: config.reason };
  const now = opts.now ?? new Date();
  const tenants = await env.DB.prepare(
    'SELECT id, name FROM tenants WHERE archived_at IS NULL ORDER BY id',
  ).all<{ id: string; name: string }>();
  const result: Record<string, TenantRun> = {};
  for (const t of tenants.results) {
    const scope = new TenantScope(env.DB, {
      tenantId: t.id,
      tenantName: t.name,
      role: 'owner',
      modules: null,
    });
    try {
      result[t.id] = await runTenantSummary(env.DB, scope, config, now);
    } catch (error) {
      result[t.id] = { error: errorSummary(error) };
    }
  }
  return result;
}

export class ResendError extends Error {}

export const MIN_REASON = 5;
export const MAX_REASON = 300;

/**
 * Ruční opětovné odeslání vlastníkem: nový záznam s další `generation` (dvojí odeslání formuláře nic dalšího
 * nepošle), vysvětlení se ukládá, dřívější záznamy zůstávají. Respektuje členství a odhlášení.
 */
export async function resendSummary(
  db: D1Database,
  scope: TenantScope,
  ownerId: string,
  config: SummaryConfig,
  input: { month: string; userId: string; generation: number; reason: string },
  now = new Date(),
): Promise<'sent' | 'failed' | 'duplicate'> {
  scope.require('transactions', 'write');
  if (!config.active) throw new ResendError(config.reason);
  const reason = input.reason.trim().replace(/\s+/g, ' ');
  if (reason.length < MIN_REASON || reason.length > MAX_REASON)
    throw new ResendError(`Vysvětlení je povinné (${MIN_REASON}–${MAX_REASON} znaků).`);
  const today = pragueDate(now);
  try {
    addMonths(input.month, 0);
  } catch {
    throw new ResendError('Neplatný měsíc.');
  }
  if (input.month > finishedMonth(today)) throw new ResendError('Měsíc ještě neskončil.');
  const last = await scope
    .prepare(
      `SELECT max(generation) AS g FROM monthly_summary_sends WHERE tenant_id = ?1 AND month = ?2 AND user_id = ?3`,
      input.month,
      input.userId,
    )
    .first<{ g: number | null }>();
  if (last?.g === null || last?.g === undefined)
    throw new ResendError('Za tento měsíc tomuto příjemci nic odesláno nebylo.');
  if (input.generation !== last.g + 1) return 'duplicate';
  const member = (await loadMembers(scope)).find((m) => m.user_id === input.userId);
  if (!member?.recipient_id) throw new ResendError('Uživatel není příjemcem souhrnu.');
  const why = ineligibility(db, scope, member);
  if (why) throw new ResendError(why);
  const settings = await loadSettings(scope);
  const summary = await buildMonthlySummary(memberScope(db, scope, member), input.month, {
    today,
    waitDays: settings?.wait_days ?? DEFAULT_WAIT_DAYS,
  });
  const id = crypto.randomUUID();
  const [, claim] = await scope.batch([
    currentOwnerGuard(scope, ownerId),
    scope.prepare(
      `INSERT INTO monthly_summary_sends (tenant_id, id, month, user_id, generation, recipient, version, trigger,
         state, complete, reason, requested_by)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'manual', 'sending', ?8, ?9, ?10) ON CONFLICT DO NOTHING`,
      id,
      input.month,
      input.userId,
      input.generation,
      member.email,
      SUMMARY_VERSION,
      summary.complete ? 1 : 0,
      reason,
      ownerId,
    ),
  ]);
  if (!claim!.meta.changes) return 'duplicate';
  return deliver(scope, id, config.mailer, compose(summary, member.email, config.origin));
}

export async function loadSends(scope: TenantScope, limit = 50): Promise<SendRow[]> {
  return (
    await scope
      .prepare(
        `SELECT ${SEND_COLUMNS} FROM monthly_summary_sends WHERE tenant_id = ?1
         ORDER BY month DESC, created_at DESC, id LIMIT ?2`,
        limit,
      )
      .all<SendRow>()
  ).results;
}
