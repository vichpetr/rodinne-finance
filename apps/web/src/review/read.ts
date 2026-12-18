import { formatAmount } from '../transactions';
import { formatDate } from '../layout';
import { PAGE_SIZE, Where } from '../listing';
import { PAIR_MAX_DAYS } from '../pairing';
import { ownAccountIndex } from '../account-identity';
import { TYPE_LABELS } from '../rule-admin';
import { ALERT_DATE_TOLERANCE_DAYS } from '../statements/alert-matching';
import { loadEmailStatements } from '../statements/email-results';
import { RECONCILIATION_SQL } from '../statements/reconciliation';
import { splitInvalidSql } from '../splits/sql';
import type { TenantScope } from '../tenancy';
import { describe, NEEDS_REVIEW_SQL, type Reason } from '../documents/matching';
import {
  ENDING_DAYS,
  ENDING_SQL as WARRANTY_ENDING_SQL,
  endingBy,
  today as warrantyToday,
} from '../documents/warranties';
import {
  addDays,
  FREQUENCY_LABELS,
  gaps,
  missingPeriods,
  periodLabel,
  type Expectation,
  type Interval,
} from './coverage';

/** Filtr seznamu; období jsou celé dny včetně, null = bez omezení. */
export type ReviewFilter = {
  from: string | null;
  to: string | null;
  account: string;
  /** id osoby (vlastníka účtu), `bez` = účet bez vlastníka, prázdné = všichni. */
  person: string;
};

export type Link = { href: string; label: string };
export type Item = {
  period: string;
  subject: string;
  reason: string;
  state: string;
  links: Link[];
};
export type Tone = 'error' | 'warn' | 'info';
export type Loaded = { total: number; truncated: boolean; rows: Item[] };

export type GroupDef = {
  key: string;
  label: string;
  tone: Tone;
  description: string;
  /** Které filtry se na skupinu vztahují. */
  filters: { period: boolean; account: boolean };
  /** Vidí ji jen ten, kdo smí otevřít cílovou stránku (stejně jako menu). */
  visible: (scope: TenantScope) => boolean;
  /** Odkaz na stávající seznam nebo akci pro celou skupinu. */
  bulk?: (base: string) => Link;
  count: (
    scope: TenantScope,
    f: ReviewFilter,
    ctx: Context,
  ) => Promise<{ total: number; truncated: boolean }>;
  load: (scope: TenantScope, f: ReviewFilter, ctx: Context, offset: number) => Promise<Loaded>;
};

/** Nejvýš tolik zdrojových řádků se vyhodnotí v JavaScriptu (převody, výpisy); víc = neúplný výsledek. */
export const SOURCE_LIMIT = 5000;
export const STATEMENT_LIMIT = 20000;

const PERSON_SQL = (accountCol: string) =>
  `(SELECT owner_person_id FROM accounts WHERE tenant_id = ?1 AND id = ${accountCol})`;

function accountFilters(where: Where, f: ReviewFilter, accountCol: string): void {
  if (f.account) where.add((p) => `${accountCol} = ${p}`, f.account);
  if (f.person === 'bez') where.raw(`${PERSON_SQL(accountCol)} IS NULL`);
  else if (f.person) where.add((p) => `${PERSON_SQL(accountCol)} = ${p}`, f.person);
}

const overlaps = (i: Interval, f: ReviewFilter) =>
  (!f.from || i.to >= f.from) && (!f.to || i.from <= f.to);

const tenantBase = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}`;
const txLink = (scope: TenantScope, id: string): Link => ({
  href: `${tenantBase(scope)}/pohyby?id=${encodeURIComponent(id)}`,
  label: 'Zobrazit pohyb',
});
const statementLink = (scope: TenantScope, id: string, label = 'Zobrazit výpis'): Link => ({
  href: `${tenantBase(scope)}/vypisy?id=${encodeURIComponent(id)}`,
  label,
});
const range = (i: Interval) =>
  i.from === i.to ? formatDate(i.from) : `${formatDate(i.from)} – ${formatDate(i.to)}`;

/** Intervaly výpisů rodiny po účtech, načtené jednou na požadavek. */
type StatementInterval = Interval & { id: string; status: string };
export class Context {
  private intervals?: Promise<{ byAccount: Map<string, StatementInterval[]>; truncated: boolean }>;
  private computed = new Map<string, Promise<{ items: Item[]; truncated: boolean }>>();
  constructor(readonly today: string) {}

  statements(scope: TenantScope) {
    this.intervals ??= (async () => {
      const rows = await scope
        .prepare(
          `SELECT id, account_id, substr(period_from, 1, 10) AS "from", substr(period_to, 1, 10) AS "to", status
           FROM statements WHERE tenant_id = ?1 AND account_id IS NOT NULL
             AND period_from IS NOT NULL AND period_to IS NOT NULL
           ORDER BY period_from LIMIT ${STATEMENT_LIMIT + 1}`,
        )
        .all<StatementInterval & { account_id: string }>();
      const byAccount = new Map<string, StatementInterval[]>();
      for (const r of rows.results.slice(0, STATEMENT_LIMIT)) {
        const list = byAccount.get(r.account_id) ?? [];
        list.push(r);
        byAccount.set(r.account_id, list);
      }
      return { byAccount, truncated: rows.results.length > STATEMENT_LIMIT };
    })();
    return this.intervals;
  }

  memo(key: string, run: () => Promise<{ items: Item[]; truncated: boolean }>) {
    let p = this.computed.get(key);
    if (!p) this.computed.set(key, (p = run()));
    return p;
  }
}

const imported = (list: StatementInterval[] | undefined) =>
  (list ?? []).filter((s) => s.status === 'imported');

// --- Pohyby (SQL) ---------------------------------------------------------------------------------

type TxRow = {
  id: string;
  booked_at: string;
  amount: number;
  currency: string;
  counterparty_name: string | null;
  account_name: string;
  type: string | null;
  category_id: string | null;
  statement_id: string | null;
};

function txGroup(opts: {
  key: string;
  label: string;
  tone: Tone;
  description: string;
  condition: string;
  bulk?: (base: string) => Link;
  reason: string;
  state: (r: TxRow) => string;
  extraLinks?: (scope: TenantScope, r: TxRow) => Link[];
}): GroupDef {
  const where = (f: ReviewFilter) => {
    const w = new Where();
    w.raw(opts.condition);
    if (f.from) w.add((p) => `t.booked_at >= ${p}`, f.from);
    if (f.to) w.add((p) => `substr(t.booked_at, 1, 10) <= ${p}`, f.to);
    accountFilters(w, f, 't.account_id');
    return w;
  };
  return {
    key: opts.key,
    label: opts.label,
    tone: opts.tone,
    description: opts.description,
    filters: { period: true, account: true },
    visible: () => true,
    ...(opts.bulk ? { bulk: opts.bulk } : {}),
    count: async (scope, f) => {
      const w = where(f);
      const row = await scope
        .prepare(
          `SELECT count(*) AS n FROM transactions t WHERE t.tenant_id = ?1${w.sql()}`,
          ...w.params,
        )
        .first<{ n: number }>();
      return { total: row?.n ?? 0, truncated: false };
    },
    load: async (scope, f, ctx, offset) => {
      const w = where(f);
      const [rows, total] = await scope.batch([
        scope.prepare(
          `SELECT t.id, t.booked_at, t.amount, t.currency, t.counterparty_name, a.name AS account_name, t.type,
             t.category_id, t.statement_id
           FROM transactions t JOIN accounts a ON a.tenant_id = t.tenant_id AND a.id = t.account_id
           WHERE t.tenant_id = ?1${w.sql()} ORDER BY t.booked_at DESC, t.id LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
          ...w.params,
        ),
        scope.prepare(
          `SELECT count(*) AS n FROM transactions t WHERE t.tenant_id = ?1${w.sql()}`,
          ...w.params,
        ),
      ]);
      return {
        total: (total!.results[0] as { n: number }).n,
        truncated: false,
        rows: (rows!.results as TxRow[]).map((r) => ({
          period: formatDate(r.booked_at),
          subject: `${r.account_name} · ${r.counterparty_name ?? 'bez protistrany'} · ${formatAmount(r.amount, r.currency)}`,
          reason: opts.reason,
          state: opts.state(r),
          links: [txLink(scope, r.id), ...(opts.extraLinks?.(scope, r) ?? [])],
        })),
      };
    },
  };
}

const typeName = (type: string | null) =>
  type ? (TYPE_LABELS[type as keyof typeof TYPE_LABELS] ?? type) : null;

// --- Výpisy (SQL) ---------------------------------------------------------------------------------

type StatementRow = {
  id: string;
  account_id: string | null;
  account_name: string | null;
  filename: string | null;
  period_from: string | null;
  period_to: string | null;
  received_at: string;
  status: string;
  error: string | null;
  balance_difference: number | null;
  currency: string | null;
};

const PERIOD_FROM = 'coalesce(substr(s.period_from, 1, 10), substr(s.received_at, 1, 10))';
const PERIOD_TO = 'coalesce(substr(s.period_to, 1, 10), substr(s.received_at, 1, 10))';
export const MISSING_ACCOUNT_SQL =
  "s.status = 'needs_review' AND s.account_id IS NULL AND s.error LIKE 'Účet % není v této rodině evidovaný'";
export const BALANCE_SQL =
  "s.status = 'needs_review' AND s.opening_balance IS NOT NULL AND s.closing_balance IS NOT NULL AND coalesce(s.balance_difference, 0) <> 0";

function statementGroup(opts: {
  key: string;
  label: string;
  tone: Tone;
  description: string;
  condition: string;
  bulk?: (base: string) => Link;
  reason: (r: StatementRow) => string;
  state: (r: StatementRow) => string;
  /** U neúplných výpisů ukáže, že období už pokrývá jiný nahraný výpis (nic se tím neoznačí za vyřešené). */
  coveredNote?: boolean;
}): GroupDef {
  const where = (f: ReviewFilter) => {
    const w = new Where();
    w.raw(opts.condition);
    if (f.from) w.add((p) => `${PERIOD_TO} >= ${p}`, f.from);
    if (f.to) w.add((p) => `${PERIOD_FROM} <= ${p}`, f.to);
    accountFilters(w, f, 's.account_id');
    return w;
  };
  return {
    key: opts.key,
    label: opts.label,
    tone: opts.tone,
    description: opts.description,
    filters: { period: true, account: true },
    visible: () => true,
    ...(opts.bulk ? { bulk: opts.bulk } : {}),
    count: async (scope, f) => {
      const w = where(f);
      const row = await scope
        .prepare(
          `SELECT count(*) AS n FROM statements s WHERE s.tenant_id = ?1${w.sql()}`,
          ...w.params,
        )
        .first<{ n: number }>();
      return { total: row?.n ?? 0, truncated: false };
    },
    load: async (scope, f, ctx, offset) => {
      const w = where(f);
      const [rows, total] = await scope.batch([
        scope.prepare(
          `SELECT s.id, s.account_id, a.name AS account_name, s.filename, s.period_from, s.period_to, s.received_at,
             s.status, s.error, s.balance_difference, a.currency
           FROM statements s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
           WHERE s.tenant_id = ?1${w.sql()} ORDER BY s.received_at DESC, s.id LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
          ...w.params,
        ),
        scope.prepare(
          `SELECT count(*) AS n FROM statements s WHERE s.tenant_id = ?1${w.sql()}`,
          ...w.params,
        ),
      ]);
      const list = rows!.results as StatementRow[];
      const intervals = opts.coveredNote ? (await ctx.statements(scope)).byAccount : null;
      return {
        total: (total!.results[0] as { n: number }).n,
        truncated: false,
        rows: list.map((r) => {
          const period =
            r.period_from && r.period_to
              ? { from: r.period_from.slice(0, 10), to: r.period_to.slice(0, 10) }
              : null;
          let state = opts.state(r);
          if (intervals && r.account_id && period) {
            const others = imported(intervals.get(r.account_id)).filter((s) => s.id !== r.id);
            if (!gaps(period, others).length)
              state +=
                ' Období tohoto výpisu už celé pokrývá jiný nahraný výpis; ověřte, zda jde o stejný výpis, a případně ho nahraďte.';
          }
          return {
            period: period ? range(period) : `přijato ${formatDate(r.received_at)}`,
            subject: `${r.account_name ?? 'účet neurčen'} · ${r.filename ?? 'výpis'}`,
            reason: opts.reason(r),
            state,
            links: [statementLink(scope, r.id)],
          };
        }),
      };
    },
  };
}

// --- Chybějící výpisy (výpočet) -------------------------------------------------------------------

type ExpectationRow = Expectation & {
  account_name: string;
  closed_at: string | null;
};

async function missingItems(scope: TenantScope, f: ReviewFilter, ctx: Context) {
  return ctx.memo('missing', async () => {
    const w = new Where();
    accountFilters(w, f, 'e.account_id');
    const rows = await scope
      .prepare(
        `SELECT e.id, e.account_id, e.frequency, e.tracking_from, e.grace_days, a.name AS account_name, a.closed_at
         FROM statement_expectations e JOIN accounts a ON a.tenant_id = e.tenant_id AND a.id = e.account_id
         WHERE e.tenant_id = ?1${w.sql()} ORDER BY a.name, e.account_id`,
        ...w.params,
      )
      .all<ExpectationRow>();
    const { byAccount, truncated: cut } = await ctx.statements(scope);
    let truncated = cut;
    const out: { from: string; account: string; item: Item }[] = [];
    for (const e of rows.results) {
      const statements = byAccount.get(e.account_id) ?? [];
      const result = missingPeriods(e, imported(statements), ctx.today, e.closed_at);
      truncated ||= result.truncated;
      for (const m of result.missing) {
        if (!overlaps(m.period, f)) continue;
        const pending = statements.filter(
          (s) => s.status !== 'imported' && s.from <= m.required.to && s.to >= m.required.from,
        );
        const whole =
          m.gaps.length === 1 &&
          m.gaps[0]!.from === m.required.from &&
          m.gaps[0]!.to === m.required.to;
        out.push({
          from: m.period.from,
          account: e.account_name,
          item: {
            period: periodLabel(m.period, e.frequency),
            subject: e.account_name,
            reason: whole
              ? `Chybí výpis za ${range(m.required)} (očekávaný ${FREQUENCY_LABELS[e.frequency]}, lhůta ${e.grace_days} dní uplynula).`
              : `Nahrané výpisy období nepokrývají celé, chybí ${m.gaps.map(range).join(', ')}.`,
            state: pending.length
              ? 'Výpis za toto období je nahraný, ale není zpracovaný (ke kontrole nebo s chybou).'
              : 'Žádný nahraný výpis toto období nepokrývá.',
            links: [
              ...pending.slice(0, 3).map((s) => statementLink(scope, s.id, 'Nezpracovaný výpis')),
              {
                href: `${tenantBase(scope)}/vypisy?ucet=${encodeURIComponent(e.account_id)}`,
                label: 'Výpisy účtu',
              },
            ],
          },
        });
      }
    }
    out.sort((a, b) =>
      a.from < b.from ? 1 : a.from > b.from ? -1 : a.account.localeCompare(b.account, 'cs'),
    );
    return { items: out.map((o) => o.item), truncated };
  });
}

// --- Nespárované vlastní převody (výpočet) --------------------------------------------------------

type TransferRow = TxRow & { account_id: string; counterparty_account: string };

async function transferItems(scope: TenantScope, f: ReviewFilter, ctx: Context) {
  return ctx.memo('transfers', async () => {
    const w = new Where();
    if (f.from) w.add((p) => `t.booked_at >= ${p}`, f.from);
    if (f.to) w.add((p) => `substr(t.booked_at, 1, 10) <= ${p}`, f.to);
    accountFilters(w, f, 't.account_id');
    const [accounts, txs] = await scope.batch([
      scope.prepare(
        `SELECT id, name, number, bank_code, iban, currency, tracked FROM accounts
         WHERE tenant_id = ?1 AND ((number IS NOT NULL AND bank_code IS NOT NULL) OR iban IS NOT NULL)`,
      ),
      scope.prepare(
        `SELECT t.id, t.account_id, t.booked_at, t.amount, t.currency, t.counterparty_name, t.counterparty_account,
           a.name AS account_name, t.type, t.category_id, t.statement_id
         FROM transactions t JOIN accounts a ON a.tenant_id = t.tenant_id AND a.id = t.account_id
         WHERE t.tenant_id = ?1 AND t.type = 'internal_transfer' AND t.pair_id IS NULL AND t.amount <> 0
           AND t.counterparty_account IS NOT NULL${w.sql()}
         ORDER BY t.booked_at DESC, t.id LIMIT ${SOURCE_LIMIT + 1}`,
        ...w.params,
      ),
    ]);
    const own = ownAccountIndex(
      accounts!.results as {
        id: string;
        name: string;
        number: string | null;
        bank_code: string | null;
        iban: string | null;
        currency: string;
        tracked: number;
      }[],
    );
    const list = txs!.results as TransferRow[];
    const { byAccount } = await ctx.statements(scope);
    const items: Item[] = [];
    for (const t of list.slice(0, SOURCE_LIMIT)) {
      const target = own
        .find(t.counterparty_account, t.currency)
        .find((a) => a.id !== t.account_id && a.tracked);
      // Převod na nesledovaný vlastní účet protějšek nemá; jiný protiúčet není vlastní převod mezi účty rodiny.
      if (!target) continue;
      const day = t.booked_at.slice(0, 10);
      const window = { from: addDays(day, -PAIR_MAX_DAYS), to: addDays(day, PAIR_MAX_DAYS) };
      const covered = !gaps(window, imported(byAccount.get(target.id))).length;
      items.push({
        period: formatDate(t.booked_at),
        subject: `${t.account_name} → ${target.name} · ${formatAmount(t.amount, t.currency)}`,
        reason: `Protějšek na účtu ${target.name} s opačnou částkou do ${PAIR_MAX_DAYS} dnů nebyl nalezen.`,
        state: covered
          ? 'Nahrané výpisy cílového účtu okolí data pokrývají, protějšek přesto chybí: ověřte částku, datum nebo protiúčet.'
          : 'Výpis cílového účtu pro okolí data chybí; po jeho nahrání se převod spáruje automaticky.',
        links: [
          txLink(scope, t.id),
          {
            href: `${tenantBase(scope)}/vypisy?ucet=${encodeURIComponent(target.id)}`,
            label: 'Výpisy cílového účtu',
          },
        ],
      });
    }
    return { items, truncated: list.length > SOURCE_LIMIT };
  });
}

function computedGroup(
  def: Omit<GroupDef, 'count' | 'load' | 'visible'>,
  run: (
    scope: TenantScope,
    f: ReviewFilter,
    ctx: Context,
  ) => Promise<{ items: Item[]; truncated: boolean }>,
): GroupDef {
  return {
    ...def,
    visible: () => true,
    count: async (scope, f, ctx) => {
      const r = await run(scope, f, ctx);
      return { total: r.items.length, truncated: r.truncated };
    },
    load: async (scope, f, ctx, offset) => {
      const r = await run(scope, f, ctx);
      return {
        total: r.items.length,
        truncated: r.truncated,
        rows: r.items.slice(offset, offset + PAGE_SIZE),
      };
    },
  };
}

// --- Návrhy pravidel a příjem e-mailem ------------------------------------------------------------

const rulesGroup: GroupDef = {
  key: 'navrhy-pravidel',
  label: 'Návrhy pravidel z oprav',
  tone: 'warn',
  description: 'Čekají na rozhodnutí vlastníka ve Ke schválení; tento seznam je nepotvrzuje.',
  filters: { period: false, account: false },
  visible: () => true,
  bulk: (base) => ({ href: `${base}/ke-schvaleni?typ=pravidla`, label: 'Otevřít Ke schválení' }),
  count: async (scope) => {
    const row = await scope
      .prepare(
        "SELECT count(*) AS n FROM rule_suggestions WHERE tenant_id = ?1 AND status = 'pending'",
      )
      .first<{ n: number }>();
    return { total: row?.n ?? 0, truncated: false };
  },
  load: async (scope, _f, _ctx, offset) => {
    const [rows, total] = await scope.batch([
      scope.prepare(
        `SELECT id, created_at, confirmations FROM rule_suggestions WHERE tenant_id = ?1 AND status = 'pending'
         ORDER BY created_at DESC, id LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
      ),
      scope.prepare(
        "SELECT count(*) AS n FROM rule_suggestions WHERE tenant_id = ?1 AND status = 'pending'",
      ),
    ]);
    return {
      total: (total!.results[0] as { n: number }).n,
      truncated: false,
      rows: (rows!.results as { id: string; created_at: string; confirmations: number }[]).map(
        (r) => ({
          period: `navrženo ${formatDate(r.created_at)}`,
          subject: 'Návrh pravidla z ručních oprav',
          reason: `Opakovaná oprava zařazení (potvrzeno ${r.confirmations}×).`,
          state: 'Čeká na rozhodnutí vlastníka.',
          links: [
            { href: `${tenantBase(scope)}/ke-schvaleni?typ=pravidla`, label: 'Ke schválení' },
          ],
        }),
      ),
    };
  },
};

/**
 * Aktuálně nevyřešený příjem e-mailem: stejná logika jako stav „ke kontrole“ na stránce E-maily (RFIN-48). Přílohy
 * se posuzují podle aktuálního výpisu se stejným otiskem, takže chyba vyřešená pozdějším reimportem se nehlásí;
 * starší výsledek bez otisku souboru je jen historie. Nepovolený odesílatel za posledních 30 dní jako odznak E-mailů.
 */
export const INTAKE_SQL = `(ie.status IN ('error', 'no_pdf')
  OR (ie.status = 'sender_not_allowed' AND ie.received_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days'))
  OR (ie.status = 'processed' AND EXISTS (SELECT 1 FROM json_each(coalesce(ie.result, '[]')) r
    WHERE (json_extract(r.value, '$.sha256') IS NOT NULL OR json_extract(r.value, '$.filename') IS NULL)
      AND coalesce((SELECT s.status FROM statements s WHERE s.tenant_id = ?1 AND s.sha256 = json_extract(r.value, '$.sha256')),
        json_extract(r.value, '$.status')) IN ('needs_review', 'failed', 'error'))))`;

const INTAKE_REASONS: Record<string, string> = {
  error: 'E-mail se nepodařilo zpracovat.',
  no_pdf: 'E-mail od povoleného odesílatele bez výpisu a bez rozpoznaného oznámení.',
  sender_not_allowed: 'Karanténa: odesílatel není mezi povolenými, nic se nenahrálo.',
  processed: 'Příloha nebo oznámení e-mailu je aktuálně ke kontrole nebo s chybou.',
};

const intakeGroup: GroupDef = {
  key: 'prijem',
  label: 'Chyby a karanténa příjmu e-mailem',
  tone: 'warn',
  description:
    'Jen nevyřešené: stav příloh podle aktuálního výpisu, takže chyba opravená pozdějším nahráním se nehlásí.',
  filters: { period: true, account: false },
  visible: (scope) => scope.can('transactions', 'write'),
  bulk: (base) => ({ href: `${base}/emaily?stav=nezpracovane#prijate`, label: 'Otevřít E-maily' }),
  count: async (scope, f) => {
    const w = intakeWhere(f);
    const row = await scope
      .prepare(
        `SELECT count(*) AS n FROM inbound_emails ie WHERE ie.tenant_id = ?1 AND ${INTAKE_SQL}${w.sql()}`,
        ...w.params,
      )
      .first<{ n: number }>();
    return { total: row?.n ?? 0, truncated: false };
  },
  load: async (scope, f, _ctx, offset) => {
    const w = intakeWhere(f);
    const [rows, total] = await scope.batch([
      scope.prepare(
        `SELECT ie.id, ie.received_at, ie.envelope_from, ie.header_from, ie.status, ie.result FROM inbound_emails ie
         WHERE ie.tenant_id = ?1 AND ${INTAKE_SQL}${w.sql()} ORDER BY ie.received_at DESC, ie.id
         LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
        ...w.params,
      ),
      scope.prepare(
        `SELECT count(*) AS n FROM inbound_emails ie WHERE ie.tenant_id = ?1 AND ${INTAKE_SQL}${w.sql()}`,
        ...w.params,
      ),
    ]);
    type R = {
      id: string;
      received_at: string;
      envelope_from: string;
      header_from: string | null;
      status: string;
      result: string | null;
    };
    const list = rows!.results as R[];
    const current = await loadEmailStatements(
      scope,
      list.map((r) => r.result),
    );
    return {
      total: (total!.results[0] as { n: number }).n,
      truncated: false,
      rows: list.map((r) => {
        const links: Link[] = [
          {
            href: `${tenantBase(scope)}/emaily?stav=${encodeURIComponent(r.status === 'processed' ? 'nezpracovane' : r.status)}#prijate`,
            label: 'E-maily',
          },
        ];
        const items = r.result
          ? (JSON.parse(r.result) as {
              sha256?: string;
              filename: string | null;
              status: string;
              message: string | null;
            }[])
          : [];
        const issues: string[] = [];
        for (const a of items) {
          const s = a.sha256 ? current.get(a.sha256) : undefined;
          const status = s?.status ?? a.status;
          if (!['needs_review', 'failed', 'error'].includes(status) || (a.filename && !a.sha256))
            continue;
          issues.push(`${a.filename ?? 'oznámení'}: ${s?.error ?? a.message ?? status}`);
          if (s) links.push(statementLink(scope, s.id));
        }
        return {
          period: formatDate(r.received_at),
          subject: `Od ${r.header_from ?? r.envelope_from}`,
          reason: INTAKE_REASONS[r.status] ?? r.status,
          state: issues.length
            ? issues.join('; ')
            : r.status === 'sender_not_allowed'
              ? 'Čeká na povolení odesílatele.'
              : 'Nevyřešeno.',
          links,
        };
      }),
    };
  },
};

function intakeWhere(f: ReviewFilter): Where {
  const w = new Where();
  if (f.from) w.add((p) => `substr(ie.received_at, 1, 10) >= ${p}`, f.from);
  if (f.to) w.add((p) => `substr(ie.received_at, 1, 10) <= ${p}`, f.to);
  return w;
}

// --- Doklady k párování (RFIN-36) ---------------------------------------------------------------

function documentWhere(f: ReviewFilter): Where {
  const w = new Where();
  if (f.from) w.add((p) => `substr(i.created_at, 1, 10) >= ${p}`, f.from);
  if (f.to) w.add((p) => `substr(i.created_at, 1, 10) <= ${p}`, f.to);
  return w;
}

const documentGroup: GroupDef = {
  key: 'doklady',
  label: 'Doklady k párování',
  tone: 'warn',
  description:
    'Doklady z e-mailu, ručního nebo MCP nahrání, které se nedají bezpečně připojit samy: chybí údaje, víc shod, jiná měna, dílčí platba, opakovaný import nebo odebraná vazba.',
  filters: { period: true, account: false },
  visible: (scope) =>
    scope.membership.role === 'owner' &&
    scope.can('documents', 'read') &&
    scope.can('transactions', 'read'),
  bulk: (base) => ({ href: `${base}/doklady/parovani`, label: 'Otevřít Párování dokladů' }),
  count: async (scope, f) => {
    const w = documentWhere(f);
    const row = await scope
      .prepare(
        `SELECT count(*) AS n FROM document_intakes i WHERE i.tenant_id = ?1 AND ${NEEDS_REVIEW_SQL}${w.sql()}`,
        ...w.params,
      )
      .first<{ n: number }>();
    return { total: row?.n ?? 0, truncated: false };
  },
  load: async (scope, f, _ctx, offset) => {
    const w = documentWhere(f);
    const [rows, total] = await scope.batch([
      scope.prepare(
        `SELECT i.id, i.created_at, i.status, i.reason, i.amount, i.currency, u.name FROM document_intakes i
         JOIN document_uploads u ON u.tenant_id = i.tenant_id AND u.id = i.upload_id
         WHERE i.tenant_id = ?1 AND ${NEEDS_REVIEW_SQL}${w.sql()} ORDER BY i.created_at DESC, i.id
         LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
        ...w.params,
      ),
      scope.prepare(
        `SELECT count(*) AS n FROM document_intakes i WHERE i.tenant_id = ?1 AND ${NEEDS_REVIEW_SQL}${w.sql()}`,
        ...w.params,
      ),
    ]);
    type R = {
      id: string;
      created_at: string;
      status: string;
      reason: Reason | null;
      amount: number | null;
      currency: string | null;
      name: string;
    };
    return {
      total: (total!.results[0] as { n: number }).n,
      truncated: false,
      rows: (rows!.results as R[]).map((r) => ({
        period: formatDate(r.created_at),
        subject: `${r.name}${r.amount !== null && r.currency ? ` · ${formatAmount(r.amount, r.currency)}` : ''}`,
        reason: describe(r.status, r.reason, r.status === 'linked'),
        state:
          r.status === 'linked'
            ? 'Originál zůstává, vazba chybí.'
            : 'Čeká na rozhodnutí vlastníka.',
        links: [
          {
            href: `${tenantBase(scope)}/doklady/parovani/${encodeURIComponent(r.id)}`,
            label: 'Párování dokladu',
          },
        ],
      })),
    };
  },
};

// --- Záruky končící brzy (RFIN-79) ---------------------------------------------------------------

const warrantyGroup: GroupDef = {
  key: 'zaruky',
  label: `Záruky končící do ${ENDING_DAYS} dnů`,
  tone: 'info',
  description:
    'Záruky k dokladům, kterým brzy končí doba pro uplatnění vady. Je to podklad, ne právní posouzení: konec zadává a potvrzuje vlastník.',
  filters: { period: false, account: false },
  visible: (scope) => scope.can('documents', 'read'),
  bulk: (base) => ({ href: `${base}/doklady/zaruky?filtr=ending`, label: 'Otevřít Záruky' }),
  count: async (scope) => {
    const on = warrantyToday();
    const row = await scope
      .prepare(
        `SELECT count(*) AS n FROM document_warranties w WHERE w.tenant_id = ?1 AND ${WARRANTY_ENDING_SQL}`,
        on,
        endingBy(on),
      )
      .first<{ n: number }>();
    return { total: row?.n ?? 0, truncated: false };
  },
  load: async (scope, _f, _ctx, offset) => {
    const on = warrantyToday();
    const [rows, total] = await scope.batch([
      scope.prepare(
        `SELECT w.name, w.ends_on, d.name AS document FROM document_warranties w
         JOIN documents d ON d.tenant_id = w.tenant_id AND d.id = w.document_id
         WHERE w.tenant_id = ?1 AND ${WARRANTY_ENDING_SQL} ORDER BY w.ends_on, w.id
         LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
        on,
        endingBy(on),
      ),
      scope.prepare(
        `SELECT count(*) AS n FROM document_warranties w WHERE w.tenant_id = ?1 AND ${WARRANTY_ENDING_SQL}`,
        on,
        endingBy(on),
      ),
    ]);
    type R = { name: string; ends_on: string; document: string };
    return {
      total: (total!.results[0] as { n: number }).n,
      truncated: false,
      rows: (rows!.results as R[]).map((r) => ({
        period: formatDate(r.ends_on),
        subject: `${r.name} · ${r.document}`,
        reason: `Záruka končí ${formatDate(r.ends_on)}.`,
        state: 'Případnou vadu je třeba uplatnit u prodávajícího do tohoto dne.',
        links: [{ href: `${tenantBase(scope)}/doklady/zaruky?filtr=ending`, label: 'Záruky' }],
      })),
    };
  },
};

// --- Seznam skupin --------------------------------------------------------------------------------

const txBase = (filter: string) => (base: string) => ({
  href: `${base}/pohyby?${filter}`,
  label: 'Otevřít v Pohybech',
});

export const GROUPS: GroupDef[] = [
  txGroup({
    key: 'bez-typu',
    label: 'Pohyby bez typu',
    tone: 'warn',
    description:
      'Typ (příjem, výdaj, převod…) chybí, pohyb nevstupuje do typových součtů Přehledů.',
    condition: 't.type IS NULL',
    bulk: txBase('typ=bez'),
    reason: 'Typ pohybu není určen.',
    state: (r) =>
      r.category_id ? 'Kategorie je zadaná, chybí jen typ.' : 'Chybí typ i kategorie.',
  }),
  txGroup({
    key: 'bez-kategorie',
    label: 'Pohyby bez kategorie',
    tone: 'warn',
    description: 'Určený typ bez kategorie v součtech zůstává; chybí jen zařazení.',
    condition: 't.category_id IS NULL',
    bulk: txBase('kategorie=bez'),
    reason: 'Kategorie není přiřazená.',
    state: (r) =>
      r.type ? `Typ je určen (${typeName(r.type)}), chybí kategorie.` : 'Chybí kategorie i typ.',
  }),
  computedGroup(
    {
      key: 'prevody',
      label: 'Nespárované vlastní převody',
      tone: 'warn',
      description: `Převod na vlastní sledovaný účet bez protějšku (opačná částka do ${PAIR_MAX_DAYS} dnů). Párování běží samo po nahrání výpisu a v noci, seznam ho nespouští.`,
      filters: { period: true, account: true },
    },
    transferItems,
  ),
  txGroup({
    key: 'oznameni-nesparovana',
    label: 'Oznámení nespárovaná s výpisem',
    tone: 'error',
    description: `Platba z e-mailového oznámení, jejíž okolí data (±${ALERT_DATE_TOLERANCE_DAYS} dny) už souvisle pokrývají výpisy se zkontrolovaným zůstatkem, a přesto v nich není.`,
    condition: `(${RECONCILIATION_SQL}) = 'missing'`,
    bulk: txBase('kontrola=missing'),
    reason: 'Ověřené výpisy okolí data pokrývají, pohyb v nich nebyl nalezen.',
    state: () => 'Předběžná platba, není důkazem zaúčtování.',
  }),
  txGroup({
    key: 'oznameni-ceka',
    label: 'Oznámení čekající na výpis',
    tone: 'info',
    description:
      'Předběžné platby z oznámení; výpis s ověřeným zůstatkem za jejich období zatím není celý.',
    condition: `(${RECONCILIATION_SQL}) = 'waiting'`,
    bulk: txBase('kontrola=waiting'),
    reason: 'Platba je zatím jen z oznámení banky.',
    state: () => 'Čeká na výpis; předběžná platba není důkazem zaúčtování.',
  }),
  computedGroup(
    {
      key: 'chybejici-vypisy',
      label: 'Chybějící výpisy',
      tone: 'error',
      description:
        'Jen účty s výslovně nastaveným očekávaným výpisem, období od začátku sledování a po uplynutí lhůty.',
      filters: { period: true, account: true },
    },
    missingItems,
  ),
  statementGroup({
    key: 'zustatek',
    label: 'Výpisy s nesedícím zůstatkem',
    tone: 'error',
    description:
      'Počáteční zůstatek + pohyby ≠ konečný zůstatek podle samotného výpisu; pohyby se nenahrály.',
    condition: BALANCE_SQL,
    reason: (r) =>
      `Bilanční odchylka ${formatAmount(r.balance_difference ?? 0, r.currency ?? 'CZK')} mezi pohyby a zůstatky výpisu.`,
    state: () => 'Pohyby z výpisu nejsou nahrané.',
    coveredNote: true,
  }),
  statementGroup({
    key: 'chybi-ucet',
    label: 'Výpisy čekající na účet',
    tone: 'warn',
    description: 'Chybějící podklad: účet z výpisu v rodině není evidovaný.',
    condition: MISSING_ACCOUNT_SQL,
    bulk: (base) => ({ href: `${base}/vypisy?stav=needs_review`, label: 'Otevřít Výpisy' }),
    reason: (r) => r.error ?? 'Účet výpisu není evidovaný.',
    state: () => 'Pohyby nejsou nahrané; v detailu výpisu lze účet schválit a výpis nahrát.',
  }),
  statementGroup({
    key: 'jina-kontrola',
    label: 'Ostatní výpisy ke kontrole',
    tone: 'warn',
    description: 'Výpis ke kontrole z jiného důvodu (např. hodnota portfolia nesedí s pozicemi).',
    condition: `s.status = 'needs_review' AND NOT (${MISSING_ACCOUNT_SQL}) AND NOT (${BALANCE_SQL})`,
    reason: (r) => r.error ?? 'Výpis je ke kontrole.',
    state: () => 'Pohyby nejsou nahrané.',
    coveredNote: true,
  }),
  statementGroup({
    key: 'necitelne',
    label: 'Nepřečtené výpisy',
    tone: 'error',
    description:
      'Chyba čtení (formát, poškozený soubor) nebo chybějící heslo k PDF; zpracování nedokončeno.',
    condition: "s.status IN ('failed', 'received', 'parsed', 'quarantined')",
    bulk: (base) => ({ href: `${base}/vypisy?stav=nezpracovane`, label: 'Otevřít Výpisy' }),
    reason: (r) =>
      r.status === 'failed'
        ? r.error === 'PDF je chráněné heslem'
          ? 'Chybějící podklad: PDF je zamčené a žádné uložené heslo nepasuje.'
          : `Chyba čtení: ${r.error ?? 'výpis se nepodařilo přečíst'}.`
        : 'Zpracování výpisu nebylo dokončeno.',
    state: () => 'Nic z výpisu není nahrané.',
  }),
  statementGroup({
    key: 'neoveritelne',
    label: 'Neověřitelné výpisy',
    tone: 'info',
    description:
      'Nahrané výpisy bez nezávislého počátečního a konečného zůstatku (typicky CSV a XLSX); nejsou nesedící ani potvrzené.',
    condition: "s.status = 'imported' AND (s.opening_balance IS NULL OR s.closing_balance IS NULL)",
    reason: () => 'Soubor neobsahuje počáteční a konečný zůstatek, úplnost pohybů nejde ověřit.',
    state: () => 'Pohyby jsou nahrané, ale neověřené zůstatkem.',
  }),
  txGroup({
    key: 'kurz',
    label: 'Pohyby bez přepočtu do Kč',
    tone: 'info',
    description:
      'Neúplné FX: pohyb v cizí měně bez uloženého přepočtu; součty v Kč jsou jen známý mezisoučet.',
    condition: "t.currency <> 'CZK' AND t.amount_czk IS NULL",
    reason: 'Chybí přepočet do Kč (kurz ČNB k datu pohybu).',
    state: () => 'Přepočet doplní hodinová úloha kurzů, jakmile ČNB kurz zná.',
  }),
  txGroup({
    key: 'rozdeleni',
    label: 'Rozdělené platby, které nesedí',
    tone: 'error',
    description:
      'Uložené rozdělení pohybu nesedí na jeho částku (typicky po opravě výpisu). Nic se nepřepočítává: dokud ho vlastník neupraví nebo nezruší, počítá se pohyb celý ve své kategorii.',
    condition: splitInvalidSql('t'),
    bulk: txBase('rozdeleni=nesedi'),
    reason: 'Součet částí se neshoduje s částkou pohybu nebo části nemají jeho znaménko.',
    state: () => 'V součtech se pohyb počítá celý v kategorii pohybu.',
    extraLinks: (scope, r) => [
      {
        href: `${tenantBase(scope)}/pohyby/${encodeURIComponent(r.id)}/rozdeleni`,
        label: 'Upravit rozdělení',
      },
    ],
  }),
  rulesGroup,
  intakeGroup,
  documentGroup,
  warrantyGroup,
];
