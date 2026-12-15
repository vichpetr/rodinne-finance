import { proposeChanges, type ChangeSnapshot, type Operation, type Row } from '../changes';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { opaqueId, ownData } from '../mcp/write-validation';
import { TenantAccessError, type TenantScope } from '../tenancy';
import { normalizeRate } from './compute';
import { NETWORTH_POLICY } from './policy';
import {
  ASSET_COLUMNS,
  ASSET_VALUE_COLUMNS,
  BALANCE_COLUMNS,
  LOAN_COLUMNS,
  PAYMENT_COLUMNS,
  RATE_COLUMNS,
} from './read';
import {
  MAX_NETWORTH_OPERATIONS,
  netWorthProposalSchema,
  type NetWorthOp,
  type NetWorthProposal,
} from './schema';

export type ProposalSource = 'mcp' | 'ui';
const fail = (message: string) => new ToolError(message);
const BAD_REF = 'Návrh odkazuje na neexistující, cizí nebo neaktivní záznam.';

export function requireNetWorthOwner(scope: TenantScope): void {
  if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
  scope.require('networth', 'write');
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

/** Vrátí jen změněné sloupce (update) nebo celý řádek (insert); null = beze změny. */
function diff(entity: string, id: string, current: Row | undefined, next: Row): Operation | null {
  if (!current) return { action: 'insert', entity, values: { id, ...next } };
  const values = Object.fromEntries(
    Object.entries(next).filter(([k, v]) => (current[k] ?? null) !== v),
  );
  return Object.keys(values).length ? { action: 'update', entity, id, values } : null;
}

/**
 * Sestaví neměnný návrh sady politiky mcp_networth_v1 (aktiva, úvěry a pohledávky). Do obchodních tabulek
 * nic nezapisuje; provede se až výslovným schválením konkrétní sady aktuálním vlastníkem.
 */
export async function proposeNetWorth(
  scope: TenantScope,
  userId: string,
  input: unknown,
  _source: ProposalSource = 'mcp',
): Promise<string> {
  requireNetWorthOwner(scope);
  if (!ownData(input) || !input || typeof input !== 'object') throw fail('Neplatný návrh.');
  const plain: unknown = JSON.parse(JSON.stringify(input));
  const result = await netWorthProposalSchema['~standard'].validate(plain);
  if (result.issues)
    throw fail(
      `Návrh neodpovídá schématu čistého jmění (nejvýš ${MAX_NETWORTH_OPERATIONS} operací, přesná data a celé částky v nejmenších jednotkách).`,
    );
  const parsed = result.value as NetWorthProposal;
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

  const [values, balances, rates, payments] = await Promise.all([
    byIds(scope, 'networth_asset_values', ASSET_VALUE_COLUMNS, pick('valueId')),
    byIds(scope, 'loan_balances', BALANCE_COLUMNS, pick('balanceId')),
    byIds(scope, 'loan_rates', RATE_COLUMNS, pick('rateId')),
    byIds(scope, 'loan_payments', PAYMENT_COLUMNS, pick('paymentId')),
  ]);
  const parents = (field: string, ...loaded: Loaded[]) =>
    loaded.flatMap((m) => [...m.values()].map((row) => String(row[field])));
  const [assets, loans] = await Promise.all([
    byIds(scope, 'networth_assets', ASSET_COLUMNS, [
      ...pick('assetId'),
      ...parents('asset_id', values),
    ]),
    byIds(scope, 'loans', LOAN_COLUMNS, [
      ...pick('loanId'),
      ...parents('loan_id', balances, rates, payments),
    ]),
  ]);
  const [persons, properties, accounts, products, documents, transactions] = await Promise.all([
    byIds(scope, 'persons', 'id, name, active', [...pick('ownerPersonId'), ...pick('personId')]),
    byIds(scope, 'rental_properties', 'id, name, archived', pick('rentalPropertyId')),
    byIds(scope, 'accounts', 'id, name, currency', pick('accountId')),
    byIds(scope, 'investment_products', 'id, name, asset_type', pick('productId')),
    byIds(scope, 'documents', 'id, name', pick('documentId')),
    byIds(scope, 'transactions', `id, type, ${TX_SNAPSHOT.join(', ')}`, pick('transactionId')),
  ]);

  const expected = new Map<string, ChangeSnapshot>();
  const reference = (entity: string, id: string, values: Row) =>
    expected.set(`${entity}:${id}`, { entity, id, values });
  const ref = (
    loaded: Loaded,
    entity: string,
    id: string | null | undefined,
    current: unknown,
    columns: string[],
    check?: (row: Row) => boolean,
  ) => {
    if (id === null || id === undefined || id === current) return;
    const row = loaded.get(id);
    if (!row || (check && !check(row))) throw fail(BAD_REF);
    reference(entity, id, Object.fromEntries(columns.map((c) => [c, row[c]])));
  };
  const documentRef = (id: string | null | undefined, current: unknown) =>
    ref(documents, 'documents', id, current, ['name']);

  const assetDefs = new Map<string, Row>();
  const loanDefs = new Map<string, Row>();
  for (const op of parsed.operations) {
    if (op.kind === 'set_asset') assetDefs.set(op.assetId, { currency: op.currency });
    if (op.kind === 'set_loan')
      loanDefs.set(op.loanId, { currency: op.currency, direction: op.direction });
  }
  const assetOf = (id: string) => {
    const def = assetDefs.get(id);
    const row = assets.get(id);
    if (!def && !row) throw fail(BAD_REF);
    if (!def) reference('networth_assets', id, { currency: row!.currency, name: row!.name });
    return { currency: String(def?.currency ?? row!.currency) };
  };
  const loanOf = (id: string) => {
    const def = loanDefs.get(id);
    const row = loans.get(id);
    if (!def && !row) throw fail(BAD_REF);
    if (!def)
      reference('loans', id, {
        currency: row!.currency,
        direction: row!.direction,
        name: row!.name,
      });
    return {
      currency: String(def?.currency ?? row!.currency),
      direction: String(def?.direction ?? row!.direction),
    };
  };

  // Ocenění a jistina k témuž dni jsou jen jedno na aktivum/úvěr; sazby se nepřekrývají.
  const sameDay = async (
    table: string,
    parent: string,
    parentId: string,
    day: string,
    own: string,
  ) =>
    scope
      .prepare(
        `SELECT id FROM ${table} WHERE tenant_id = ?1 AND ${parent} = ?2 AND as_of = ?3 AND id <> ?4`,
        parentId,
        day,
        own,
      )
      .first<{ id: string }>();

  const ops: Operation[] = [];
  const push = (op: Operation | null) => {
    if (op) ops.push(op);
  };
  const plannedRates = new Map<
    string,
    { loanId: string; from: string; to: string | null } | null
  >();

  for (const op of parsed.operations) {
    switch (op.kind) {
      case 'set_asset': {
        target('networth_assets', op.assetId);
        const current = assets.get(op.assetId);
        const acquired = date(op.acquiredOn, 'Pořízeno');
        const disposed = date(op.disposedOn, 'Prodáno / vyřazeno');
        if (acquired && disposed && disposed < acquired)
          throw fail('Datum prodeje nemůže předcházet datu pořízení.');
        ref(
          persons,
          'persons',
          op.ownerPersonId,
          current?.owner_person_id,
          ['name', 'active'],
          (r) => r.active === 1,
        );
        ref(
          properties,
          'rental_properties',
          op.rentalPropertyId,
          current?.rental_property_id,
          ['name', 'archived'],
          (r) => r.archived === 0,
        );
        if (current && current.currency !== op.currency) {
          const has = await scope
            .prepare(
              'SELECT 1 AS x FROM networth_asset_values WHERE tenant_id = ?1 AND asset_id = ?2 LIMIT 1',
              op.assetId,
            )
            .first();
          if (has) throw fail('Měnu aktiva s oceněním nejde změnit; založte nové aktivum.');
        }
        push(
          diff('networth_assets', op.assetId, current, {
            name: op.name.trim(),
            kind: op.assetKind,
            currency: op.currency,
            owner_person_id: op.ownerPersonId ?? null,
            rental_property_id: op.rentalPropertyId ?? null,
            acquired_on: acquired,
            disposed_on: disposed,
            note: text(op.note),
            archived: op.archived ? 1 : 0,
          }),
        );
        break;
      }
      case 'record_asset_value': {
        target('networth_asset_values', op.valueId);
        const current = values.get(op.valueId);
        if (current && current.asset_id !== op.assetId)
          throw fail('Ocenění nelze přesunout k jinému aktivu; odeberte ho a zadejte nové.');
        assetOf(op.assetId);
        date(op.asOf, 'Datum ocenění');
        date(op.sourceDate, 'Datum zdroje');
        if (await sameDay('networth_asset_values', 'asset_id', op.assetId, op.asOf, op.valueId))
          throw fail('Ocenění tohoto aktiva k tomuto dni už existuje; upravte ho místo nového.');
        documentRef(op.documentId, current?.document_id);
        push(
          diff('networth_asset_values', op.valueId, current, {
            asset_id: op.assetId,
            as_of: op.asOf,
            value: op.valueMinor,
            source_ref: op.sourceRef.trim(),
            source_date: op.sourceDate,
            verification: op.verification,
            document_id: op.documentId ?? null,
          }),
        );
        break;
      }
      case 'remove_asset_value':
        target('networth_asset_values', op.valueId);
        if (!values.has(op.valueId)) throw fail(BAD_REF);
        assetOf(String(values.get(op.valueId)!.asset_id));
        ops.push({ action: 'delete', entity: 'networth_asset_values', id: op.valueId });
        break;
      case 'set_loan': {
        target('loans', op.loanId);
        const current = loans.get(op.loanId);
        const opened = date(op.openedOn, 'Založeno');
        const closed = date(op.closedOn, 'Splaceno / uzavřeno');
        date(op.maturityOn, 'Splatnost');
        date(op.fixationEndOn, 'Konec fixace');
        if (opened && closed && closed < opened)
          throw fail('Datum uzavření nemůže předcházet datu založení.');
        if (op.productId && op.direction !== 'receivable')
          throw fail('Investiční produkt lze navázat jen na pohledávku.');
        const installment = [op.installmentMinor, op.installmentDay, text(op.installmentSource)];
        if (
          installment.some((v) => v !== null && v !== undefined) &&
          installment.some((v) => v === null || v === undefined)
        )
          throw fail(
            'Pravidelná splátka potřebuje částku, den splatnosti i zdroj (smlouva, splátkový kalendář).',
          );
        const share = [
          op.rentalPropertyId,
          op.rentalShareNumerator,
          op.rentalShareDenominator,
          text(op.rentalShareEvidence),
        ];
        if (
          share.some((v) => v !== null && v !== undefined) &&
          share.some((v) => v === null || v === undefined)
        )
          throw fail(
            'Podíl úvěru na nemovitosti potřebuje nemovitost, čitatel, jmenovatel i doklad.',
          );
        if (
          op.rentalShareNumerator &&
          op.rentalShareDenominator &&
          op.rentalShareNumerator > op.rentalShareDenominator
        )
          throw fail('Podíl na nemovitosti nesmí být větší než celek.');
        ref(
          persons,
          'persons',
          op.personId,
          current?.person_id,
          ['name', 'active'],
          (r) => r.active === 1,
        );
        ref(accounts, 'accounts', op.accountId, current?.account_id, ['name']);
        ref(products, 'investment_products', op.productId, current?.product_id, [
          'name',
          'asset_type',
        ]);
        ref(
          properties,
          'rental_properties',
          op.rentalPropertyId,
          current?.rental_property_id,
          ['name', 'archived'],
          (r) => r.archived === 0,
        );
        if (current && (current.currency !== op.currency || current.direction !== op.direction)) {
          const has = await scope
            .prepare(
              `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM loan_balances WHERE tenant_id = ?1 AND loan_id = ?2)
                 OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = ?1 AND loan_id = ?2)`,
              op.loanId,
            )
            .first();
          if (has)
            throw fail(
              'Měnu ani směr úvěru s doloženou jistinou nebo splátkami nejde změnit; založte nový záznam.',
            );
        }
        push(
          diff('loans', op.loanId, current, {
            name: op.name.trim(),
            direction: op.direction,
            counterparty: op.counterparty.trim(),
            currency: op.currency,
            person_id: op.personId ?? null,
            account_id: op.accountId ?? null,
            product_id: op.productId ?? null,
            opened_on: opened,
            maturity_on: op.maturityOn ?? null,
            fixation_end_on: op.fixationEndOn ?? null,
            original_principal: op.originalPrincipalMinor ?? null,
            installment_amount: op.installmentMinor ?? null,
            installment_day: op.installmentDay ?? null,
            installment_source: text(op.installmentSource),
            rental_property_id: op.rentalPropertyId ?? null,
            rental_share_numerator: op.rentalShareNumerator ?? null,
            rental_share_denominator: op.rentalShareDenominator ?? null,
            rental_share_evidence: text(op.rentalShareEvidence),
            note: text(op.note),
            closed_on: closed,
          }),
        );
        break;
      }
      case 'record_loan_balance': {
        target('loan_balances', op.balanceId);
        const current = balances.get(op.balanceId);
        if (current && current.loan_id !== op.loanId)
          throw fail('Jistinu nelze přesunout k jinému úvěru; odeberte ji a zadejte novou.');
        loanOf(op.loanId);
        date(op.asOf, 'Datum jistiny');
        date(op.sourceDate, 'Datum zdroje');
        if (await sameDay('loan_balances', 'loan_id', op.loanId, op.asOf, op.balanceId))
          throw fail('Jistina tohoto úvěru k tomuto dni už existuje; upravte ji místo nové.');
        documentRef(op.documentId, current?.document_id);
        push(
          diff('loan_balances', op.balanceId, current, {
            loan_id: op.loanId,
            as_of: op.asOf,
            principal: op.principalMinor,
            source_ref: op.sourceRef.trim(),
            source_date: op.sourceDate,
            verification: op.verification,
            document_id: op.documentId ?? null,
          }),
        );
        break;
      }
      case 'remove_loan_balance':
        target('loan_balances', op.balanceId);
        if (!balances.has(op.balanceId)) throw fail(BAD_REF);
        loanOf(String(balances.get(op.balanceId)!.loan_id));
        ops.push({ action: 'delete', entity: 'loan_balances', id: op.balanceId });
        break;
      case 'set_loan_rate': {
        target('loan_rates', op.rateId);
        const current = rates.get(op.rateId);
        if (current && current.loan_id !== op.loanId)
          throw fail('Sazbu nelze přesunout k jinému úvěru; odeberte ji a zadejte novou.');
        loanOf(op.loanId);
        date(op.validFrom, 'Platnost sazby od');
        const to = date(op.validTo, 'Platnost sazby do');
        if (to && to < op.validFrom) throw fail('Konec platnosti sazby předchází jejímu začátku.');
        const rate = normalizeRate(op.ratePercent);
        if (rate === null)
          throw fail('Sazba musí být procento 0–100 s nejvýš 6 desetinnými místy.');
        documentRef(op.documentId, current?.document_id);
        plannedRates.set(op.rateId, { loanId: op.loanId, from: op.validFrom, to });
        push(
          diff('loan_rates', op.rateId, current, {
            loan_id: op.loanId,
            valid_from: op.validFrom,
            valid_to: to,
            rate,
            source_ref: op.sourceRef.trim(),
            document_id: op.documentId ?? null,
          }),
        );
        break;
      }
      case 'remove_loan_rate':
        target('loan_rates', op.rateId);
        if (!rates.has(op.rateId)) throw fail(BAD_REF);
        plannedRates.set(op.rateId, null);
        ops.push({ action: 'delete', entity: 'loan_rates', id: op.rateId });
        break;
      case 'record_loan_payment':
        target('loan_payments', op.paymentId);
        push(
          await paymentOp(
            scope,
            op,
            payments.get(op.paymentId),
            loanOf(op.loanId),
            transactions,
            reference,
            documentRef,
          ),
        );
        break;
      case 'remove_loan_payment':
        target('loan_payments', op.paymentId);
        if (!payments.has(op.paymentId)) throw fail(BAD_REF);
        loanOf(String(payments.get(op.paymentId)!.loan_id));
        ops.push({ action: 'delete', entity: 'loan_payments', id: op.paymentId });
        break;
    }
  }
  await checkRateOverlaps(scope, plannedRates);
  if (!ops.length) throw fail('Beze změny: návrh nic nemění.');
  try {
    return await proposeChanges(
      scope,
      { source: _source, userId, description: reason },
      ops,
      [...expected.values()],
      NETWORTH_POLICY,
    );
  } catch (error) {
    if (error instanceof ToolError || error instanceof TenantAccessError) throw error;
    throw fail(
      'Návrh nelze bezpečně uložit: kontext se mezitím změnil. Obnovte stránku a zkuste to znovu. Obchodní data se nezměnila.',
    );
  }
}

async function paymentOp(
  scope: TenantScope,
  op: Extract<NetWorthOp, { kind: 'record_loan_payment' }>,
  current: (Row & { id: string }) | undefined,
  loan: { currency: string; direction: string },
  transactions: Loaded,
  reference: (entity: string, id: string, values: Row) => void,
  documentRef: (id: string | null | undefined, current: unknown) => void,
): Promise<Operation | null> {
  if (current && current.loan_id !== op.loanId)
    throw fail('Splátku nelze přesunout k jinému úvěru; odeberte ji a zadejte novou.');
  let paidOn: string;
  let amount: number;
  let accountId: string | null = null;
  const txId = op.transactionId ?? null;
  if (txId) {
    const tx = transactions.get(txId);
    if (!tx) throw fail(BAD_REF);
    const signed = Number(tx.amount);
    if (tx.currency !== loan.currency)
      throw fail('Pohyb je v jiné měně než úvěr; kurz se neodhaduje.');
    if (loan.direction === 'liability' ? signed >= 0 : signed <= 0)
      throw fail(
        loan.direction === 'liability'
          ? 'Splátka úvěru musí být odchozí pohyb.'
          : 'Splátka pohledávky musí být příchozí pohyb.',
      );
    paidOn = String(tx.booked_at).slice(0, 10);
    amount = Math.abs(signed);
    accountId = String(tx.account_id);
    if ((op.paidOn && op.paidOn !== paidOn) || (op.amountMinor && op.amountMinor !== amount))
      throw fail('Datum nebo částka splátky nesedí s navázaným pohybem.');
    if (txId !== current?.transaction_id) {
      const claimed = await scope
        .prepare(
          `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = ?1 AND transaction_id = ?2 AND id <> ?3)
             OR EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = ?1 AND transaction_id = ?2)
             OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = ?1 AND transaction_id = ?2)
             OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = ?1 AND (transaction_id = ?2 OR pair_transaction_id = ?2))`,
          txId,
          op.paymentId,
        )
        .first();
      if (claimed)
        throw fail(
          'Pohyb už je započtený jinde (jiná splátka, úhrada předplatného nebo investiční tok); jeden pohyb se celý nezapočte dvakrát.',
        );
    }
    reference('transactions', txId, Object.fromEntries(TX_SNAPSHOT.map((c) => [c, tx[c] ?? null])));
  } else {
    if (!op.paidOn || !op.amountMinor || !text(op.sourceRef))
      throw fail(
        'Splátka bez bankovního pohybu potřebuje datum, částku a zdroj (výpis úvěru, potvrzení).',
      );
    date(op.paidOn, 'Datum splátky');
    paidOn = op.paidOn;
    amount = op.amountMinor;
  }
  const split = [op.principalMinor, op.interestMinor, op.feesMinor];
  const hasSplit =
    split.some((v) => v !== null && v !== undefined) || Boolean(text(op.splitSourceRef));
  if (hasSplit) {
    if (split.some((v) => v === null || v === undefined) || !text(op.splitSourceRef))
      throw fail(
        'Rozpis splátky potřebuje jistinu, úrok, poplatky (i nulové) a doklad rozpisu; jinak ho vynechte. Celá splátka se nepovažuje za snížení jistiny.',
      );
    if (
      BigInt(op.principalMinor!) + BigInt(op.interestMinor!) + BigInt(op.feesMinor!) !==
      BigInt(amount)
    )
      throw fail('Jistina + úrok + poplatky se musí přesně rovnat celé splátce.');
  }
  documentRef(op.documentId, current?.document_id);
  return diff('loan_payments', op.paymentId, current, {
    loan_id: op.loanId,
    kind: op.paymentKind,
    paid_on: paidOn,
    amount,
    transaction_id: txId,
    account_id: accountId,
    source_ref: text(op.sourceRef),
    principal: hasSplit ? op.principalMinor! : null,
    interest: hasSplit ? op.interestMinor! : null,
    fees: hasSplit ? op.feesMinor! : null,
    split_source_ref: hasSplit ? text(op.splitSourceRef) : null,
    document_id: op.documentId ?? null,
  });
}

async function checkRateOverlaps(
  scope: TenantScope,
  planned: Map<string, { loanId: string; from: string; to: string | null } | null>,
): Promise<void> {
  const loanIds = [
    ...new Set([...planned.values()].filter((v) => v !== null).map((v) => v!.loanId)),
  ];
  if (!loanIds.length) return;
  const existing = await scope
    .prepare(
      'SELECT id, loan_id, valid_from, valid_to FROM loan_rates WHERE tenant_id = ?1 AND loan_id IN (SELECT value FROM json_each(?2))',
      JSON.stringify(loanIds),
    )
    .all<{ id: string; loan_id: string; valid_from: string; valid_to: string | null }>();
  const all = new Map(
    existing.results.map((r) => [r.id, { loanId: r.loan_id, from: r.valid_from, to: r.valid_to }]),
  );
  for (const [id, v] of planned) {
    if (v === null) all.delete(id);
    else all.set(id, v);
  }
  for (const loanId of loanIds) {
    const list = [...all.values()]
      .filter((v) => v.loanId === loanId)
      .sort((a, b) => a.from.localeCompare(b.from));
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1]!;
      if (prev.to === null || prev.to >= list[i]!.from)
        throw fail(
          'Platnosti sazeb se překrývají. Nejdřív ukončete předchozí sazbu (platnost do) den před začátkem nové.',
        );
    }
  }
}
