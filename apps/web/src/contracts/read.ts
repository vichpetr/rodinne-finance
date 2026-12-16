import { safeMinor } from '../reports';
import type { TenantScope } from '../tenancy';
import {
  addDays,
  amountAt,
  ATTENTION,
  contractEvents,
  contractGaps,
  dayDiff,
  GAP_TEXT,
  MATCH_TOLERANCE_DAYS,
  noticeText,
  reconcile,
  STATE_TEXT,
  type Contract,
  type ContractAmount,
  type ContractDeadline,
  type ContractEvent,
  type ContractPayment,
  type Reconciled,
  type Tx,
} from './compute';

export const CONTRACT_COLUMNS =
  'id, name, kind, provider, contract_identifier, person_id, currency, payment_frequency, payment_anchor_on, payment_counterparty_account, payment_counterparty_name, payment_vs, valid_from, valid_to, term_kind, period_months, anniversary_on, notice_value, notice_unit, source_ref, document_id, note';
export const AMOUNT_COLUMNS = 'id, contract_id, valid_from, amount, source_ref, document_id';
export const DEADLINE_COLUMNS =
  'id, contract_id, term_end_on, notice_deadline_on, source_ref, document_id';
export const PAYMENT_COLUMNS =
  'id, contract_id, due_on, transaction_id, account_id, paid_on, amount';

export type ContractData = {
  contracts: Contract[];
  amounts: ContractAmount[];
  deadlines: ContractDeadline[];
  payments: ContractPayment[];
  /** Volné odchozí pohyby v okně (jen se čtením pohybů); spárované jinde nebo jinou smlouvou tu nejsou. */
  transactions: Tx[];
  bank: boolean;
  names: {
    persons: Map<string, string>;
    documents: Map<string, string>;
    accounts: Map<string, string>;
  };
  txInfo: Map<string, Tx>;
};

/**
 * Data smluv rodiny. Pohyby (kandidáti i údaje úhrad) jen se čtením pohybů; okno `window` je rozsah splatností,
 * pohyby se načtou s tolerancí okolo.
 */
export async function loadContractData(
  scope: TenantScope,
  window: { from: string; to: string } | null,
): Promise<ContractData> {
  scope.require('contracts', 'read');
  const bank = scope.can('transactions', 'read');
  const reach = Math.max(...Object.values(MATCH_TOLERANCE_DAYS));
  const [contracts, amounts, deadlines, payments, persons, documents, accounts] = await scope.batch(
    [
      scope.prepare(
        `SELECT ${CONTRACT_COLUMNS} FROM contracts WHERE tenant_id = ?1 ORDER BY name, id`,
      ),
      scope.prepare(
        `SELECT ${AMOUNT_COLUMNS} FROM contract_amounts WHERE tenant_id = ?1 ORDER BY valid_from, id`,
      ),
      scope.prepare(
        `SELECT ${DEADLINE_COLUMNS} FROM contract_deadlines WHERE tenant_id = ?1 ORDER BY term_end_on, id`,
      ),
      scope.prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM contract_payments WHERE tenant_id = ?1 ORDER BY due_on, id`,
      ),
      scope.prepare('SELECT id, name FROM persons WHERE tenant_id = ?1'),
      scope.prepare('SELECT id, name FROM documents WHERE tenant_id = ?1'),
      scope.prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1'),
    ],
  );
  const names = (rows: D1Result | undefined) =>
    new Map((rows!.results as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  const payRows = payments!.results as ContractPayment[];
  let transactions: Tx[] = [];
  const txInfo = new Map<string, Tx>();
  if (bank) {
    const linked = payRows.map((p) => p.transaction_id);
    const [free, used] = await scope.batch([
      window
        ? scope.prepare(
            `SELECT t.id, t.account_id, t.booked_at, t.amount, t.currency, t.counterparty_account, t.counterparty_name, t.vs
             FROM transactions t WHERE t.tenant_id = ?1 AND t.amount < 0 AND t.booked_at >= ?2 AND t.booked_at < ?3
               AND NOT EXISTS (SELECT 1 FROM contract_payments x WHERE x.tenant_id = ?1 AND x.transaction_id = t.id)
               AND NOT EXISTS (SELECT 1 FROM loan_payments x WHERE x.tenant_id = ?1 AND x.transaction_id = t.id)
               AND NOT EXISTS (SELECT 1 FROM subscription_payments x WHERE x.transaction_tenant_id = ?1 AND x.transaction_id = t.id)
               AND NOT EXISTS (SELECT 1 FROM subscription_participant_payments x WHERE x.tenant_id = ?1 AND x.transaction_id = t.id)
               AND NOT EXISTS (SELECT 1 FROM investment_flows x WHERE x.tenant_id = ?1 AND x.transaction_id = t.id)
               AND NOT EXISTS (SELECT 1 FROM investment_flows x WHERE x.tenant_id = ?1 AND x.pair_transaction_id = t.id)
             ORDER BY t.booked_at, t.id`,
            addDays(window.from, -reach),
            addDays(window.to, reach + 1),
          )
        : scope.prepare('SELECT id FROM transactions WHERE tenant_id = ?1 AND 0'),
      scope.prepare(
        `SELECT id, account_id, booked_at, amount, currency, counterparty_account, counterparty_name, vs
         FROM transactions WHERE tenant_id = ?1 AND id IN (SELECT value FROM json_each(?2))`,
        JSON.stringify(linked),
      ),
    ]);
    transactions = window ? (free!.results as Tx[]) : [];
    for (const t of [...transactions, ...(used!.results as Tx[])]) {
      safeMinor(t.amount);
      txInfo.set(t.id, t);
    }
  }
  const data = {
    contracts: contracts!.results as Contract[],
    amounts: amounts!.results as ContractAmount[],
    deadlines: deadlines!.results as ContractDeadline[],
    payments: payRows,
  };
  for (const a of data.amounts) safeMinor(a.amount);
  for (const p of data.payments) safeMinor(p.amount);
  return {
    ...data,
    transactions,
    bank,
    names: { persons: names(persons), documents: names(documents), accounts: names(accounts) },
    txInfo,
  };
}

export const KIND_LABELS: Record<Contract['kind'], string> = {
  insurance: 'Pojištění',
  energy: 'Energie',
  telecom: 'Telefon a internet',
  lease: 'Nájem',
  service: 'Služba',
  other: 'Ostatní',
};
export const FREQUENCY_LABELS: Record<NonNullable<Contract['payment_frequency']>, string> = {
  monthly: 'měsíčně',
  quarterly: 'čtvrtletně',
  semiannual: 'pololetně',
  yearly: 'ročně',
  one_off: 'jednorázově',
};
export const TERM_LABELS: Record<NonNullable<Contract['term_kind']>, string> = {
  fixed: 'na dobu určitou',
  renewing: 's automatickou obnovou',
  indefinite: 'na dobu neurčitou',
};
export const EVENT_LABELS: Record<ContractEvent['kind'], string> = {
  anniversary: 'Výročí',
  term_end: 'Konec období',
  notice_deadline: 'Poslední den pro výpověď',
  end: 'Konec platnosti',
};
export const BASIS_LABELS: Record<ContractEvent['basis'], string> = {
  confirmed: 'potvrzeno',
  contract: 'ze smlouvy',
  computed: 'dopočteno',
  estimate: 'odhad',
};

const docRef = (scope: TenantScope, data: ContractData, id: string | null) =>
  id && scope.can('documents', 'read')
    ? { documentId: id, documentName: data.names.documents.get(id) ?? null }
    : {};

/**
 * Smlouva pro čtenáře. Identifikátor smlouvy je obecné číslo (nemaskuje se jako účet). Klíče plateb (protiúčet,
 * VS, název příjemce) jen se čtením pohybů, doklad jen se čtením dokladů.
 */
export function contractView(scope: TenantScope, data: ContractData, c: Contract, today: string) {
  const amounts = data.amounts.filter((a) => a.contract_id === c.id);
  const current = amountAt(amounts, today);
  const gaps = contractGaps(c, amounts);
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    provider: c.provider,
    contractIdentifier: c.contract_identifier,
    personId: c.person_id,
    personName: c.person_id ? (data.names.persons.get(c.person_id) ?? null) : null,
    currency: c.currency,
    paymentFrequency: c.payment_frequency,
    paymentAnchorOn: c.payment_anchor_on,
    validFrom: c.valid_from,
    validTo: c.valid_to,
    ended: c.valid_to !== null && c.valid_to < today,
    termKind: c.term_kind,
    periodMonths: c.period_months,
    anniversaryOn: c.anniversary_on,
    notice:
      c.notice_value && c.notice_unit
        ? {
            value: c.notice_value,
            unit: c.notice_unit,
            text: noticeText(c.notice_value, c.notice_unit),
          }
        : null,
    sourceRef: c.source_ref,
    ...docRef(scope, data, c.document_id),
    note: c.note,
    currentAmount: current
      ? {
          amountMinor: current.amount,
          validFrom: current.valid_from,
          sourceRef: current.source_ref,
        }
      : null,
    amounts: amounts.map((a) => ({
      id: a.id,
      validFrom: a.valid_from,
      amountMinor: a.amount,
      sourceRef: a.source_ref,
      ...docRef(scope, data, a.document_id),
    })),
    confirmedDeadlines: data.deadlines
      .filter((d) => d.contract_id === c.id)
      .map((d) => ({
        id: d.id,
        termEndOn: d.term_end_on,
        noticeDeadlineOn: d.notice_deadline_on,
        sourceRef: d.source_ref,
        ...docRef(scope, data, d.document_id),
      })),
    complete: gaps.length === 0,
    gaps: gaps.map((code) => ({ code, text: GAP_TEXT[code] })),
    ...(data.bank
      ? {
          paymentCounterpartyAccount: c.payment_counterparty_account,
          paymentCounterpartyName: c.payment_counterparty_name,
          paymentVs: c.payment_vs,
        }
      : {}),
  };
}

export type DeadlineItem = ContractEvent & {
  contractName: string;
  provider: string;
  daysUntil: number;
};

/** Přehled termínů všech platných smluv v období; neúplné smlouvy jsou výslovně uvedené. */
export function deadlinesOverview(data: ContractData, from: string, to: string) {
  const events: DeadlineItem[] = [];
  const incomplete: { contractId: string; name: string; gaps: { code: string; text: string }[] }[] =
    [];
  for (const c of data.contracts) {
    if (c.valid_to !== null && c.valid_to < from) continue;
    for (const e of contractEvents(c, data.deadlines, from, to))
      events.push({
        ...e,
        contractName: c.name,
        provider: c.provider,
        daysUntil: dayDiff(from, e.date),
      });
    const gaps = contractGaps(
      c,
      data.amounts.filter((a) => a.contract_id === c.id),
    ).filter((g) =>
      ['term_kind_unknown', 'period_unknown', 'anniversary_unknown', 'notice_unknown'].includes(g),
    );
    if (gaps.length)
      incomplete.push({
        contractId: c.id,
        name: c.name,
        gaps: gaps.map((code) => ({ code, text: GAP_TEXT[code] })),
      });
  }
  events.sort(
    (a, b) => a.date.localeCompare(b.date) || a.contractName.localeCompare(b.contractName),
  );
  return {
    period: { from, to },
    events,
    complete: incomplete.length === 0,
    incomplete,
    note: 'Termíny jsou podklad z evidence, ne právní závěr. Potvrzené termíny mají přednost před dopočtenými a odhady; o platnosti výpovědi rozhoduje smlouva. Aplikace nic neodesílá.',
  };
}

/** Stav úhrad po splatnostech (jen se čtením pohybů). */
export function paymentsView(data: ContractData, r: Reconciled, currency: string) {
  const tx = (id: string) => {
    const t = data.txInfo.get(id);
    return t
      ? {
          transactionId: id,
          bookedAt: t.booked_at.slice(0, 10),
          amountMinor: t.amount,
          counterpartyName: t.counterparty_name,
          accountName: data.names.accounts.get(t.account_id) ?? null,
        }
      : { transactionId: id };
  };
  return {
    currency,
    scheduleKnown: r.scheduleKnown,
    periods: r.periods.map((p) => ({
      dueOn: p.dueOn,
      expectedMinor: p.expectedMinor,
      state: p.state,
      stateText: STATE_TEXT[p.state],
      needsReview: ATTENTION.includes(p.state),
      offSchedule: p.offSchedule,
      differenceMinor: p.differenceMinor,
      payment: p.payment
        ? {
            paymentId: p.payment.id,
            paidOn: p.payment.paid_on,
            amountMinor: p.payment.amount,
            ...tx(p.payment.transaction_id),
          }
        : null,
      candidates: p.candidates.map((c) => ({
        ...tx(c.id),
        exactAmount: c.exact,
        alsoFitsElsewhere: c.shared,
      })),
    })),
  };
}

export function reconcileAll(data: ContractData, from: string, to: string, today: string) {
  return reconcile(data.contracts, data.amounts, data.payments, data.transactions, from, to, today);
}
