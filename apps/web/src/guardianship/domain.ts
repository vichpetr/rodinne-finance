import { proposeChanges, type ChangeSnapshot, type Operation, type Row } from '../changes';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { opaqueId, ownData } from '../mcp/write-validation';
import { TenantAccessError, type TenantScope } from '../tenancy';
import { GUARDIANSHIP_POLICY } from './policy';
import {
  ALLOCATION_COLUMNS,
  COST_COLUMNS,
  requireGuardianshipOwner,
  SETTLEMENT_COLUMNS,
} from './read';
import {
  guardianshipProposalSchema,
  MAX_GUARDIANSHIP_OPERATIONS,
  type GuardianshipOp,
  type GuardianshipProposal,
} from './schema';

export type ProposalSource = 'mcp' | 'ui';
const fail = (message: string) => new ToolError(message);
const BAD_REF = 'Návrh odkazuje na neexistující, cizí nebo neaktivní záznam.';
const TX_SNAPSHOT = ['account_id', 'booked_at', 'amount', 'currency', 'type'] as const;

export function requireGuardianshipWriter(scope: TenantScope): void {
  requireGuardianshipOwner(scope);
  scope.require('transactions', 'write');
}

function text(value: string | null | undefined): string | null {
  const t = value?.trim();
  return t ? t : null;
}

function date(value: string, label: string): string {
  if (!calendarDate(value)) throw fail(`${label}: neplatné datum, použijte skutečné YYYY-MM-DD.`);
  return value;
}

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
 * Sestaví neměnný návrh sady politiky mcp_guardianship_v1. Do obchodních tabulek nic nezapisuje; provede se až
 * výslovným schválením konkrétní sady aktuálním vlastníkem. Invarianty (jeden pohyb jednou, součty přiřazení,
 * měny) drží i triggery v D1, takže platí i pro souběžná schválení a vrácení.
 */
export async function proposeGuardianship(
  scope: TenantScope,
  userId: string,
  input: unknown,
  source: ProposalSource = 'mcp',
): Promise<string> {
  requireGuardianshipWriter(scope);
  if (!ownData(input) || !input || typeof input !== 'object') throw fail('Neplatný návrh.');
  const plain: unknown = JSON.parse(JSON.stringify(input));
  const result = await guardianshipProposalSchema['~standard'].validate(plain);
  if (result.issues)
    throw fail(
      `Návrh neodpovídá schématu opatrovnictví (nejvýš ${MAX_GUARDIANSHIP_OPERATIONS} operací, přesná data a celé částky v nejmenších jednotkách).`,
    );
  const parsed = result.value as GuardianshipProposal;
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

  const settings = await scope
    .prepare(
      'SELECT id, enabled, ward_label, case_ref, note FROM guardianship_settings WHERE tenant_id = ?1',
    )
    .first<Row & { id: string }>();
  const enabling = parsed.operations.some((op) => op.kind === 'set_settings' && op.enabled);
  if (!settings?.enabled && !enabling)
    throw fail('Opatrovnictví není v této domácnosti zapnuté; nejdřív ho zapněte v nastavení.');

  const settlementIds = pick('settlementId');
  const [lines, mappings, costs, settlements, allocations, narratives] = await Promise.all([
    byIds(scope, 'guardianship_lines', 'id, kind, name, sort, archived', pick('lineId')),
    byIds(scope, 'guardianship_line_mappings', 'id, line_id, category_id', pick('mappingId')),
    byIds(scope, 'guardianship_costs', COST_COLUMNS, pick('costId')),
    byIds(scope, 'guardianship_settlements', SETTLEMENT_COLUMNS, settlementIds),
    byIds(scope, 'guardianship_allocations', ALLOCATION_COLUMNS, pick('allocationId')),
    byIds(scope, 'guardianship_narratives', 'id, year, title, body, sort', pick('narrativeId')),
  ]);
  const [categories, persons, documents, transactions, settlementAllocations] = await Promise.all([
    byIds(scope, 'categories', 'id, name, kind, archived', pick('categoryId')),
    byIds(scope, 'persons', 'id, name, active', pick('payerPersonId')),
    byIds(scope, 'documents', 'id, name', pick('documentId')),
    byIds(scope, 'transactions', `id, ${TX_SNAPSHOT.join(', ')}`, pick('transactionId')),
    scope
      .prepare(
        `SELECT ${ALLOCATION_COLUMNS} FROM guardianship_allocations WHERE tenant_id = ?1
         AND (settlement_id IN (SELECT value FROM json_each(?2)) OR cost_id IN (SELECT value FROM json_each(?3)))`,
        JSON.stringify(settlementIds),
        JSON.stringify(pick('costId')),
      )
      .all<Row & { id: string }>()
      .then((r) => r.results),
  ]);

  const expected = new Map<string, ChangeSnapshot>();
  const reference = (entity: string, id: string, values: Row) =>
    expected.set(`${entity}:${id}`, { entity, id, values });

  const lineDefs = new Map<string, { kind: string }>();
  const lineOf = (id: string) => {
    const def = lineDefs.get(id);
    if (def) return def;
    const row = lines.get(id);
    if (!row) throw fail(BAD_REF);
    reference('guardianship_lines', id, { kind: row.kind, name: row.name });
    return { kind: String(row.kind) };
  };
  const costDefs = new Map<string, { currency: string; amount: number }>();
  const costOf = (id: string) => {
    const def = costDefs.get(id);
    if (def) return def;
    const row = costs.get(id);
    if (!row) throw fail(BAD_REF);
    reference('guardianship_costs', id, { currency: row.currency });
    return { currency: String(row.currency), amount: Number(row.amount) };
  };
  const settlementDefs = new Map<string, { currency: string; amount: number }>();
  const settlementOf = (id: string) => {
    const def = settlementDefs.get(id);
    if (def) return def;
    const row = settlements.get(id);
    if (!row) throw fail(BAD_REF);
    reference('guardianship_settlements', id, { currency: row.currency, amount: row.amount });
    return { currency: String(row.currency), amount: Number(row.amount) };
  };
  // Stav přiřazení po operacích sady (předběžná kontrola; závazně ji drží triggery).
  const live = new Map<string, { settlement: string; cost: string; amount: number }>(
    settlementAllocations.map((a) => [
      a.id,
      { settlement: String(a.settlement_id), cost: String(a.cost_id), amount: Number(a.amount) },
    ]),
  );
  for (const [id, a] of allocations)
    live.set(id, {
      settlement: String(a.settlement_id),
      cost: String(a.cost_id),
      amount: Number(a.amount),
    });
  const touchedCosts = [...new Set([...live.values()].map((a) => a.cost))];
  const [costAllocations, touchedCostRows] = await Promise.all([
    scope
      .prepare(
        `SELECT ${ALLOCATION_COLUMNS} FROM guardianship_allocations WHERE tenant_id = ?1
         AND cost_id IN (SELECT value FROM json_each(?2))`,
        JSON.stringify(touchedCosts),
      )
      .all<Row & { id: string }>()
      .then((r) => r.results),
    byIds(scope, 'guardianship_costs', 'id, amount, currency', touchedCosts),
  ]);
  for (const a of costAllocations)
    if (!live.has(a.id))
      live.set(a.id, {
        settlement: String(a.settlement_id),
        cost: String(a.cost_id),
        amount: Number(a.amount),
      });
  const related = await byIds(
    scope,
    'guardianship_settlements',
    'id, amount',
    [...live.values()].map((a) => a.settlement),
  );
  const signedOf = (settlement: string) =>
    settlementDefs.get(settlement)?.amount ??
    Number(related.get(settlement)?.amount ?? settlements.get(settlement)?.amount);
  const costNet = (costId: string) =>
    [...live.values()]
      .filter((a) => a.cost === costId)
      .reduce((sum, a) => sum + (signedOf(a.settlement) < 0 ? a.amount : -a.amount), 0);
  const costAmount = (costId: string) =>
    costDefs.get(costId)?.amount ??
    Number(costs.get(costId)?.amount ?? touchedCostRows.get(costId)?.amount);
  const OVER =
    'Proplaceno by přesáhlo částku nákladu (nebo by vrácení přesáhlo proplacené); upravte částku.';
  // Triggery kontrolují každý řádek zvlášť, proto musí sedět i stav po každé operaci sady.
  const checkCost = (costId: string) => {
    const net = costNet(costId);
    if (net < 0 || net > costAmount(costId)) throw fail(OVER);
  };

  const ops: Operation[] = [];
  const push = (op: Operation | null) => {
    if (op) ops.push(op);
  };

  for (const op of parsed.operations as GuardianshipOp[]) {
    switch (op.kind) {
      case 'set_settings': {
        target('guardianship_settings', 'settings');
        push(
          diff('guardianship_settings', 'settings', settings ?? undefined, {
            enabled: op.enabled ? 1 : 0,
            ward_label: text(op.wardLabel),
            case_ref: text(op.caseRef),
            note: text(op.note),
          }),
        );
        break;
      }
      case 'set_line': {
        target('guardianship_lines', op.lineId);
        const current = lines.get(op.lineId);
        if (current && current.kind !== op.lineKind) {
          const used = await scope
            .prepare(
              `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM guardianship_line_mappings WHERE tenant_id = ?1 AND line_id = ?2)
                 OR EXISTS (SELECT 1 FROM guardianship_costs WHERE tenant_id = ?1 AND line_id = ?2)`,
              op.lineId,
            )
            .first();
          if (used)
            throw fail('Druh řádku s mapováním nebo náklady nejde změnit; založte nový řádek.');
        }
        lineDefs.set(op.lineId, { kind: op.lineKind });
        push(
          diff('guardianship_lines', op.lineId, current, {
            kind: op.lineKind,
            name: op.name.trim(),
            sort: op.sort ?? (current ? Number(current.sort) : 0),
            archived:
              op.archived === undefined
                ? current
                  ? Number(current.archived)
                  : 0
                : op.archived
                  ? 1
                  : 0,
          }),
        );
        break;
      }
      case 'map_category': {
        target('guardianship_line_mappings', op.mappingId);
        const line = lineOf(op.lineId);
        const category = categories.get(op.categoryId);
        if (!category) throw fail(BAD_REF);
        if (category.kind !== line.kind)
          throw fail('Kategorie musí být stejného druhu (příjem/výdaj) jako řádek výstupu.');
        reference('categories', op.categoryId, { name: category.name, kind: category.kind });
        const other = await scope
          .prepare(
            'SELECT id FROM guardianship_line_mappings WHERE tenant_id = ?1 AND category_id = ?2 AND id <> ?3',
            op.categoryId,
            op.mappingId,
          )
          .first();
        if (other)
          throw fail('Kategorie už je namapovaná na jiný řádek; upravte stávající mapování.');
        push(
          diff('guardianship_line_mappings', op.mappingId, mappings.get(op.mappingId), {
            line_id: op.lineId,
            category_id: op.categoryId,
          }),
        );
        break;
      }
      case 'unmap_category':
        target('guardianship_line_mappings', op.mappingId);
        if (!mappings.has(op.mappingId)) throw fail(BAD_REF);
        ops.push({ action: 'delete', entity: 'guardianship_line_mappings', id: op.mappingId });
        break;
      case 'set_cost': {
        target('guardianship_costs', op.costId);
        const current = costs.get(op.costId);
        date(op.incurredOn, 'Datum nákladu');
        if (op.lineId && lineOf(op.lineId).kind !== 'expense')
          throw fail('Náklad patří jen do výdajového řádku výstupu.');
        if (op.payerPersonId && op.payerPersonId !== current?.payer_person_id) {
          const person = persons.get(op.payerPersonId);
          if (!person || person.active !== 1) throw fail(BAD_REF);
          reference('persons', op.payerPersonId, { name: person.name, active: person.active });
        }
        if (op.documentId && op.documentId !== current?.document_id) {
          const doc = documents.get(op.documentId);
          if (!doc) throw fail(BAD_REF);
          reference('documents', op.documentId, { name: doc.name });
        }
        const mine = [...live.values()].filter((a) => a.cost === op.costId);
        if (current && current.currency !== op.currency && mine.length)
          throw fail(
            'Měnu nákladu s přiřazeným dorovnáním nejde změnit; nejdřív přiřazení odeberte.',
          );
        costDefs.set(op.costId, { currency: op.currency, amount: op.amountMinor });
        if (mine.length) checkCost(op.costId);
        push(
          diff('guardianship_costs', op.costId, current, {
            incurred_on: op.incurredOn,
            purpose: op.purpose.trim(),
            kind: op.costKind,
            amount: op.amountMinor,
            currency: op.currency,
            payer: op.payer.trim(),
            payer_person_id: op.payerPersonId ?? null,
            source_ref: op.sourceRef.trim(),
            document_id: op.documentId ?? null,
            line_id: op.lineId ?? null,
            note: text(op.note),
          }),
        );
        break;
      }
      case 'remove_cost':
        target('guardianship_costs', op.costId);
        if (!costs.has(op.costId)) throw fail(BAD_REF);
        if ([...live.values()].some((a) => a.cost === op.costId))
          throw fail('Náklad s přiřazeným dorovnáním nejde odebrat; nejdřív přiřazení odeberte.');
        ops.push({ action: 'delete', entity: 'guardianship_costs', id: op.costId });
        break;
      case 'link_settlement': {
        target('guardianship_settlements', op.settlementId);
        if (settlements.has(op.settlementId))
          throw fail(
            'Dorovnání s tímto ID už existuje; vazbu nejde měnit, jen odebrat a vytvořit.',
          );
        const tx = transactions.get(op.transactionId);
        if (!tx) throw fail(BAD_REF);
        if (tx.type === 'internal_transfer')
          throw fail('Vlastní převod mezi účty rodiny není dorovnání.');
        if (Number(tx.amount) === 0) throw fail('Pohyb s nulovou částkou není dorovnání.');
        const claimed = await scope
          .prepare(
            `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = ?1 AND transaction_id = ?2)
               OR EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = ?1 AND transaction_id = ?2)
               OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = ?1 AND transaction_id = ?2)
               OR EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = ?1 AND transaction_id = ?2)
               OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = ?1 AND transaction_id = ?2)
               OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = ?1 AND (transaction_id = ?2 OR pair_transaction_id = ?2))`,
            op.transactionId,
          )
          .first();
        if (claimed)
          throw fail(
            'Pohyb už je započtený jinde (jiné dorovnání, smlouva, splátka, předplatné nebo investiční tok); jeden pohyb se nezapočte dvakrát.',
          );
        reference(
          'transactions',
          op.transactionId,
          Object.fromEntries(TX_SNAPSHOT.map((c) => [c, tx[c] ?? null])),
        );
        settlementDefs.set(op.settlementId, {
          currency: String(tx.currency),
          amount: Number(tx.amount),
        });
        ops.push({
          action: 'insert',
          entity: 'guardianship_settlements',
          values: {
            id: op.settlementId,
            transaction_id: op.transactionId,
            account_id: String(tx.account_id),
            paid_on: String(tx.booked_at).slice(0, 10),
            amount: Number(tx.amount),
            currency: String(tx.currency),
            note: text(op.note),
          },
        });
        break;
      }
      case 'unlink_settlement': {
        target('guardianship_settlements', op.settlementId);
        if (!settlements.has(op.settlementId)) throw fail(BAD_REF);
        for (const [id, a] of live)
          if (a.settlement === op.settlementId) {
            target('guardianship_allocations', id);
            ops.push({ action: 'delete', entity: 'guardianship_allocations', id });
            live.delete(id);
            checkCost(a.cost);
          }
        ops.push({ action: 'delete', entity: 'guardianship_settlements', id: op.settlementId });
        break;
      }
      case 'allocate': {
        target('guardianship_allocations', op.allocationId);
        if (allocations.has(op.allocationId))
          throw fail('Přiřazení s tímto ID už existuje; nejde měnit, jen odebrat a vytvořit.');
        const s = settlementOf(op.settlementId);
        const c = costOf(op.costId);
        if (s.currency !== c.currency)
          throw fail('Dorovnání je v jiné měně než náklad; kurz se neodhaduje.');
        const onSettlement = [...live.values()]
          .filter((a) => a.settlement === op.settlementId)
          .reduce((sum, a) => sum + a.amount, 0);
        if (onSettlement + op.amountMinor > Math.abs(s.amount))
          throw fail('Přiřazení přesahuje nepřiřazenou část dorovnání.');
        live.set(op.allocationId, {
          settlement: op.settlementId,
          cost: op.costId,
          amount: op.amountMinor,
        });
        checkCost(op.costId);
        ops.push({
          action: 'insert',
          entity: 'guardianship_allocations',
          values: {
            id: op.allocationId,
            settlement_id: op.settlementId,
            cost_id: op.costId,
            amount: op.amountMinor,
            currency: c.currency,
          },
        });
        break;
      }
      case 'unallocate':
        target('guardianship_allocations', op.allocationId);
        if (!allocations.has(op.allocationId)) throw fail(BAD_REF);
        live.delete(op.allocationId);
        checkCost(String(allocations.get(op.allocationId)!.cost_id));
        ops.push({ action: 'delete', entity: 'guardianship_allocations', id: op.allocationId });
        break;
      case 'set_narrative': {
        target('guardianship_narratives', op.narrativeId);
        const same = await scope
          .prepare(
            'SELECT id FROM guardianship_narratives WHERE tenant_id = ?1 AND year = ?2 AND title = ?3 AND id <> ?4',
            op.year,
            op.title.trim(),
            op.narrativeId,
          )
          .first();
        if (same) throw fail('Oddíl se stejným názvem za tento rok už existuje; upravte ho.');
        const current = narratives.get(op.narrativeId);
        push(
          diff('guardianship_narratives', op.narrativeId, current, {
            year: op.year,
            title: op.title.trim(),
            body: op.body.trim(),
            sort: op.sort ?? (current ? Number(current.sort) : 0),
          }),
        );
        break;
      }
      case 'remove_narrative':
        target('guardianship_narratives', op.narrativeId);
        if (!narratives.has(op.narrativeId)) throw fail(BAD_REF);
        ops.push({ action: 'delete', entity: 'guardianship_narratives', id: op.narrativeId });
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
      GUARDIANSHIP_POLICY,
    );
  } catch (error) {
    if (error instanceof ToolError || error instanceof TenantAccessError) throw error;
    throw fail(
      'Návrh nelze bezpečně uložit: kontext se mezitím změnil. Obnovte stránku a zkuste to znovu. Obchodní data se nezměnila.',
    );
  }
}
