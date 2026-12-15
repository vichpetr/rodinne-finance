import { proposeChanges, type ChangeSnapshot, type Operation, type Row } from '../changes';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { opaqueId, ownData } from '../mcp/write-validation';
import { parseAccount, symbol } from '../statements/common';
import type { MatchContext } from '../subscriptions/collections';
import { TenantAccessError, type TenantScope } from '../tenancy';
import { addDays, dayDiff, dueDates, MATCH_TOLERANCE_DAYS, MAX_WINDOW_DAYS } from './compute';
import { contractMovesFingerprint } from './fingerprint';
import { CONTRACTS_POLICY } from './policy';
import {
  AMOUNT_COLUMNS,
  CONTRACT_COLUMNS,
  DEADLINE_COLUMNS,
  loadContractData,
  PAYMENT_COLUMNS,
} from './read';
import {
  contractProposalSchema,
  MAX_CONTRACT_OPERATIONS,
  type ContractOp,
  type ContractProposal,
} from './schema';
import { reconcile, type Contract } from './compute';

export type ProposalSource = 'mcp' | 'ui';
const fail = (message: string) => new ToolError(message);
const BAD_REF = 'Návrh odkazuje na neexistující, cizí nebo neaktivní záznam.';

export function requireContractOwner(scope: TenantScope): void {
  if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
  scope.require('contracts', 'write');
}

function date(value: string | null | undefined, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (!calendarDate(value)) throw fail(`${label}: neplatné datum, použijte skutečné YYYY-MM-DD.`);
  return value;
}

function text(value: string | null | undefined): string | null {
  const t = value?.trim();
  return t ? t : null;
}

/** Protiúčet jako u importu (předčíslí-číslo/kód banky), jinak velkými písmeny bez mezer. */
export function normalizeAccount(value: string | null | undefined): string | null {
  const raw = text(value)?.replace(/\s/g, '').toUpperCase();
  if (!raw) return null;
  return parseAccount(raw) ?? raw;
}

const TX_SNAPSHOT = [
  'account_id',
  'booked_at',
  'amount',
  'currency',
  'counterparty_name',
  'counterparty_account',
  'vs',
] as const;

type Loaded = Map<string, Row & { id: string }>;

async function byIds(
  scope: TenantScope,
  table: string,
  columns: string,
  ids: string[],
): Promise<Loaded> {
  if (!ids.length) return new Map();
  const rows = await scope
    .prepare(
      `SELECT ${columns} FROM ${table} WHERE tenant_id = ?1 AND id IN (SELECT value FROM json_each(?2))`,
      JSON.stringify([...new Set(ids)]),
    )
    .all<Row & { id: string }>();
  return new Map(rows.results.map((r) => [r.id, r]));
}

function diff(entity: string, id: string, current: Row | undefined, next: Row): Operation | null {
  if (!current) return { action: 'insert', entity, values: { id, ...next } };
  const values = Object.fromEntries(
    Object.entries(next).filter(([k, v]) => (current[k] ?? null) !== v),
  );
  return Object.keys(values).length ? { action: 'update', entity, id, values } : null;
}

/**
 * Sestaví neměnný návrh sady politiky mcp_contracts_v1. Do obchodních tabulek nic nezapisuje; provede se až
 * výslovným schválením konkrétní sady aktuálním vlastníkem.
 */
export async function proposeContracts(
  scope: TenantScope,
  userId: string,
  input: unknown,
  source: ProposalSource = 'mcp',
  contexts: MatchContext[] = [],
): Promise<string> {
  requireContractOwner(scope);
  if (!ownData(input) || !input || typeof input !== 'object') throw fail('Neplatný návrh.');
  const plain: unknown = JSON.parse(JSON.stringify(input));
  const result = await contractProposalSchema['~standard'].validate(plain);
  if (result.issues)
    throw fail(
      `Návrh neodpovídá schématu smluv (nejvýš ${MAX_CONTRACT_OPERATIONS} operací, přesná data a celé částky v nejmenších jednotkách).`,
    );
  const parsed = result.value as ContractProposal;
  const reason = parsed.reason.trim();
  if (!reason) throw fail('Uveďte důvod návrhu.');
  for (const op of parsed.operations)
    for (const [key, value] of Object.entries(op))
      if (key.endsWith('Id') && typeof value === 'string') opaqueId(value);

  const pick = (key: string) =>
    parsed.operations
      .map((op) => (op as Record<string, unknown>)[key])
      .filter((v): v is string => typeof v === 'string');
  const targets = new Set<string>();
  const target = (entity: string, id: string) => {
    if (targets.has(`${entity}:${id}`))
      throw fail('Sada mění stejný záznam víckrát. Každý záznam změňte v sadě jen jednou.');
    targets.add(`${entity}:${id}`);
  };

  const [amounts, deadlines, payments] = await Promise.all([
    byIds(scope, 'contract_amounts', AMOUNT_COLUMNS, pick('amountId')),
    byIds(scope, 'contract_deadlines', DEADLINE_COLUMNS, pick('deadlineId')),
    byIds(scope, 'contract_payments', PAYMENT_COLUMNS, pick('paymentId')),
  ]);
  const parents = [amounts, deadlines, payments].flatMap((m) =>
    [...m.values()].map((row) => String(row.contract_id)),
  );
  const [contracts, persons, documents, transactions] = await Promise.all([
    byIds(scope, 'contracts', CONTRACT_COLUMNS, [...pick('contractId'), ...parents]),
    byIds(scope, 'persons', 'id, name, active', pick('personId')),
    byIds(scope, 'documents', 'id, name', pick('documentId')),
    byIds(scope, 'transactions', `id, ${TX_SNAPSHOT.join(', ')}`, pick('transactionId')),
  ]);

  const expected = new Map<string, ChangeSnapshot>();
  const reference = (entity: string, id: string, values: Row) =>
    expected.set(`${entity}:${id}`, { entity, id, values });
  const documentRef = (id: string | null | undefined, current: unknown) => {
    if (id === null || id === undefined || id === current) return;
    const row = documents.get(id);
    if (!row) throw fail(BAD_REF);
    reference('documents', id, { name: row.name });
  };

  const defs = new Map<string, Contract>();
  const contractOf = (id: string): Contract => {
    const def = defs.get(id);
    if (def) return def;
    const row = contracts.get(id);
    if (!row) throw fail(BAD_REF);
    reference('contracts', id, { currency: row.currency, name: row.name });
    return row as unknown as Contract;
  };

  const ops: Operation[] = [];
  const push = (op: Operation | null) => {
    if (op) ops.push(op);
  };
  const plannedDues = new Set<string>();

  for (const op of parsed.operations) {
    switch (op.kind) {
      case 'set_contract': {
        target('contracts', op.contractId);
        const current = contracts.get(op.contractId);
        const from = date(op.validFrom, 'Platnost od');
        const to = date(op.validTo, 'Platnost do');
        date(op.paymentAnchorOn, 'První splatnost');
        date(op.anniversaryOn, 'Výroční den');
        if (from && to && to < from)
          throw fail('Konec platnosti nemůže předcházet jejímu začátku.');
        if (op.termKind === 'fixed' && !to)
          throw fail('Smlouva na dobu určitou potřebuje datum konce platnosti.');
        if (((op.noticeValue ?? null) === null) !== ((op.noticeUnit ?? null) === null))
          throw fail('Výpovědní lhůta potřebuje počet i jednotku (dny, týdny, kalendářní měsíce).');
        if (op.paymentFrequency && op.paymentFrequency !== 'one_off' && !op.paymentAnchorOn)
          throw fail(
            'Pravidelná platba potřebuje datum první splatnosti; jinak frekvenci nechte neznámou.',
          );
        const vs = op.paymentVs ? symbol(op.paymentVs) : null;
        if (op.paymentVs && !vs) throw fail('Variabilní symbol musí obsahovat nenulové číslo.');
        if (op.personId && op.personId !== current?.person_id) {
          const person = persons.get(op.personId);
          if (!person || person.active !== 1) throw fail(BAD_REF);
          reference('persons', op.personId, { name: person.name, active: person.active });
        }
        documentRef(op.documentId, current?.document_id);
        if (current && current.currency !== op.currency) {
          const has = await scope
            .prepare(
              `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM contract_amounts WHERE tenant_id = ?1 AND contract_id = ?2)
                 OR EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = ?1 AND contract_id = ?2)`,
              op.contractId,
            )
            .first();
          if (has)
            throw fail(
              'Měnu smlouvy s evidovanými částkami nebo úhradami nejde změnit; založte novou smlouvu.',
            );
        }
        const values = {
          name: op.name.trim(),
          kind: op.contractKind,
          provider: op.provider.trim(),
          contract_identifier: text(op.contractIdentifier),
          person_id: op.personId ?? null,
          currency: op.currency,
          payment_frequency: op.paymentFrequency ?? null,
          payment_anchor_on: op.paymentAnchorOn ?? null,
          payment_counterparty_account: normalizeAccount(op.paymentCounterpartyAccount),
          payment_counterparty_name: text(op.paymentCounterpartyName),
          payment_vs: vs,
          valid_from: from,
          valid_to: to,
          term_kind: op.termKind ?? null,
          period_months: op.periodMonths ?? null,
          anniversary_on: op.anniversaryOn ?? null,
          notice_value: op.noticeValue ?? null,
          notice_unit: op.noticeUnit ?? null,
          source_ref: op.sourceRef.trim(),
          document_id: op.documentId ?? null,
          note: text(op.note),
        };
        defs.set(op.contractId, { id: op.contractId, ...values } as Contract);
        push(diff('contracts', op.contractId, current, values));
        break;
      }
      case 'set_contract_amount': {
        target('contract_amounts', op.amountId);
        const current = amounts.get(op.amountId);
        if (current && current.contract_id !== op.contractId)
          throw fail('Částku nelze přesunout k jiné smlouvě; odeberte ji a zadejte novou.');
        contractOf(op.contractId);
        date(op.validFrom, 'Částka platí od');
        const same = await scope
          .prepare(
            'SELECT id FROM contract_amounts WHERE tenant_id = ?1 AND contract_id = ?2 AND valid_from = ?3 AND id <> ?4',
            op.contractId,
            op.validFrom,
            op.amountId,
          )
          .first();
        if (same) throw fail('Částka této smlouvy od tohoto dne už existuje; upravte ji.');
        documentRef(op.documentId, current?.document_id);
        push(
          diff('contract_amounts', op.amountId, current, {
            contract_id: op.contractId,
            valid_from: op.validFrom,
            amount: op.amountMinor,
            source_ref: op.sourceRef.trim(),
            document_id: op.documentId ?? null,
          }),
        );
        break;
      }
      case 'remove_contract_amount':
        target('contract_amounts', op.amountId);
        if (!amounts.has(op.amountId)) throw fail(BAD_REF);
        contractOf(String(amounts.get(op.amountId)!.contract_id));
        ops.push({ action: 'delete', entity: 'contract_amounts', id: op.amountId });
        break;
      case 'set_contract_deadline': {
        target('contract_deadlines', op.deadlineId);
        const current = deadlines.get(op.deadlineId);
        if (current && current.contract_id !== op.contractId)
          throw fail('Termín nelze přesunout k jiné smlouvě; odeberte ho a zadejte nový.');
        contractOf(op.contractId);
        date(op.termEndOn, 'Konec období');
        const notice = date(op.noticeDeadlineOn, 'Termín výpovědi');
        if (notice && notice > op.termEndOn)
          throw fail('Termín výpovědi nemůže být po konci období.');
        const same = await scope
          .prepare(
            'SELECT id FROM contract_deadlines WHERE tenant_id = ?1 AND contract_id = ?2 AND term_end_on = ?3 AND id <> ?4',
            op.contractId,
            op.termEndOn,
            op.deadlineId,
          )
          .first();
        if (same) throw fail('Potvrzený termín k tomuto konci období už existuje; upravte ho.');
        documentRef(op.documentId, current?.document_id);
        push(
          diff('contract_deadlines', op.deadlineId, current, {
            contract_id: op.contractId,
            term_end_on: op.termEndOn,
            notice_deadline_on: notice,
            source_ref: op.sourceRef.trim(),
            document_id: op.documentId ?? null,
          }),
        );
        break;
      }
      case 'remove_contract_deadline':
        target('contract_deadlines', op.deadlineId);
        if (!deadlines.has(op.deadlineId)) throw fail(BAD_REF);
        contractOf(String(deadlines.get(op.deadlineId)!.contract_id));
        ops.push({ action: 'delete', entity: 'contract_deadlines', id: op.deadlineId });
        break;
      case 'link_contract_payment': {
        target('contract_payments', op.paymentId);
        if (payments.has(op.paymentId))
          throw fail('Úhrada s tímto ID už existuje; vazbu nejde měnit, jen odebrat a vytvořit.');
        const contract = contractOf(op.contractId);
        date(op.dueOn, 'Splatnost');
        const tx = transactions.get(op.transactionId);
        if (!tx) throw fail(BAD_REF);
        const signed = Number(tx.amount);
        if (tx.currency !== contract.currency)
          throw fail('Pohyb je v jiné měně než smlouva; kurz se neodhaduje.');
        if (signed >= 0) throw fail('Úhrada smlouvy musí být odchozí pohyb.');
        const paidOn = String(tx.booked_at).slice(0, 10);
        if (Math.abs(dayDiff(op.dueOn, paidOn)) > 366)
          throw fail('Pohyb je od splatnosti dál než rok; vyberte správnou splatnost.');
        const schedule = dueDates(contract, op.dueOn, op.dueOn);
        if (schedule !== null && !schedule.includes(op.dueOn))
          throw fail('Datum není splatností podle frekvence a první splatnosti smlouvy.');
        const due = `${op.contractId}\u0000${op.dueOn}`;
        if (plannedDues.has(due)) throw fail('Jedna splatnost může mít jen jednu úhradu.');
        plannedDues.add(due);
        const claimed = await scope
          .prepare(
            `SELECT
               EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = ?1 AND contract_id = ?3 AND due_on = ?4) AS due,
               (EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = ?1 AND transaction_id = ?2)
                OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = ?1 AND transaction_id = ?2)
                OR EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = ?1 AND transaction_id = ?2)
                OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = ?1 AND transaction_id = ?2)
                OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = ?1 AND (transaction_id = ?2 OR pair_transaction_id = ?2))) AS tx`,
            op.transactionId,
            op.contractId,
            op.dueOn,
          )
          .first<{ due: number; tx: number }>();
        if (claimed?.due)
          throw fail('Tato splatnost už má evidovanou úhradu; nejdřív ji odeberte.');
        if (claimed?.tx)
          throw fail(
            'Pohyb už je započtený jinde (jiná smlouva, splátka, úhrada předplatného nebo investiční tok); jeden pohyb se celý nezapočte dvakrát.',
          );
        reference(
          'transactions',
          op.transactionId,
          Object.fromEntries(TX_SNAPSHOT.map((c) => [c, tx[c] ?? null])),
        );
        ops.push({
          action: 'insert',
          entity: 'contract_payments',
          values: {
            id: op.paymentId,
            contract_id: op.contractId,
            due_on: op.dueOn,
            transaction_id: op.transactionId,
            account_id: String(tx.account_id),
            paid_on: paidOn,
            amount: -signed,
          },
        });
        break;
      }
      case 'unlink_contract_payment':
        target('contract_payments', op.paymentId);
        if (!payments.has(op.paymentId)) throw fail(BAD_REF);
        contractOf(String(payments.get(op.paymentId)!.contract_id));
        ops.push({ action: 'delete', entity: 'contract_payments', id: op.paymentId });
        break;
    }
  }
  if (!ops.length) throw fail('Beze změny: návrh nic nemění.');
  try {
    return await proposeChanges(
      scope,
      { source, userId, description: reason },
      ops,
      [...expected.values()],
      CONTRACTS_POLICY,
      undefined,
      contexts,
    );
  } catch (error) {
    if (error instanceof ToolError || error instanceof TenantAccessError) throw error;
    throw fail(
      'Návrh nelze bezpečně uložit: kontext se mezitím změnil. Obnovte stránku a zkuste to znovu. Obchodní data se nezměnila.',
    );
  }
}

/**
 * Navrhne spárování jen jednoznačných úhrad v [from, to] (nejvýš MAX_CONTRACT_OPERATIONS v sadě). Nejednoznačné,
 * odlišné a neověřitelné splatnosti zůstávají ke kontrole. Otisk pohybů a smluv v okně se ověří při návrhu
 * i schválení ve stejné dávce.
 */
export async function proposeContractMatches(
  scope: TenantScope,
  userId: string,
  args: { contractIds?: string[]; from: string; to: string; today: string },
  source: ProposalSource = 'mcp',
): Promise<string> {
  requireContractOwner(scope);
  if (
    !calendarDate(args.from) ||
    !calendarDate(args.to) ||
    args.from > args.to ||
    dayDiff(args.from, args.to) > MAX_WINDOW_DAYS
  )
    throw fail(`Neplatné období párování (nejvýš ${MAX_WINDOW_DAYS} dní).`);
  const data = await loadContractData(scope, { from: args.from, to: args.to });
  const wanted = args.contractIds ? new Set(args.contractIds) : null;
  const rows = reconcile(
    data.contracts,
    data.amounts,
    data.payments,
    data.transactions,
    args.from,
    args.to,
    args.today,
  ).filter((r) => !wanted || wanted.has(r.contractId));
  const operations: ContractOp[] = rows
    .flatMap((r) =>
      r.periods
        .filter((p) => p.state === 'unique')
        .map((p) => ({
          kind: 'link_contract_payment' as const,
          paymentId: crypto.randomUUID(),
          contractId: r.contractId,
          transactionId: p.candidates.find((c) => c.exact)!.id,
          dueOn: p.dueOn,
        })),
    )
    .slice(0, MAX_CONTRACT_OPERATIONS);
  if (!operations.length)
    throw fail(
      'Žádná jednoznačná shoda k navržení; nejednoznačné a odlišné platby zkontrolujte v detailu smlouvy.',
    );
  const reach = Math.max(...Object.values(MATCH_TOLERANCE_DAYS));
  const window = { from: addDays(args.from, -reach), to: addDays(args.to, reach + 1) };
  const fp = await scope
    .prepare(contractMovesFingerprint('?2', '?3'), window.from, window.to)
    .first<{ fp: string }>();
  return proposeContracts(
    scope,
    userId,
    { reason: 'Párování jednoznačných úhrad smluv', operations },
    source,
    [{ kind: 'contract_moves', ...window, fingerprint: fp!.fp }],
  );
}
