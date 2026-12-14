import { ALERT_DATE_TOLERANCE_DAYS } from './alert-matching';

const CHECKED_STATEMENT_SQL = `s.tenant_id = ?1 AND s.account_id = t.account_id AND s.status = 'imported'
  AND s.opening_balance IS NOT NULL AND s.closing_balance IS NOT NULL AND s.balance_difference = 0`;
const DAYS_SQL = JSON.stringify(
  Array.from(
    { length: ALERT_DATE_TOLERANCE_DAYS * 2 + 1 },
    (_, i) => i - ALERT_DATE_TOLERANCE_DAYS,
  ),
);

export const COVERING_STATEMENT_SQL = `(SELECT s.id FROM statements s WHERE ${CHECKED_STATEMENT_SQL}
  AND s.period_from <= t.booked_at AND s.period_to >= t.booked_at
  ORDER BY s.processed_at DESC, s.id LIMIT 1)`;

const FULL_COVERAGE_SQL = `NOT EXISTS (SELECT 1 FROM json_each('${DAYS_SQL}') days WHERE NOT EXISTS (
  SELECT 1 FROM statements s WHERE ${CHECKED_STATEMENT_SQL}
  AND date(t.booked_at, printf('%+d days', days.value)) BETWEEN s.period_from AND s.period_to))`;

export const RECONCILIATION_SQL = `CASE WHEN t.statement_id IS NOT NULL THEN 'confirmed'
  WHEN t.dedup_key LIKE 'alert:%' THEN CASE WHEN ${FULL_COVERAGE_SQL} THEN 'missing' ELSE 'waiting' END
  ELSE '' END`;

export const RECONCILIATION_LABELS: Record<string, string> = {
  waiting: 'Čeká na výpis',
  missing: 'Nespárováno s výpisem',
  confirmed: 'Potvrzeno výpisem',
};
