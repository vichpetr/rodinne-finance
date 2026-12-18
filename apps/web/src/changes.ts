import { INVESTMENT_ENTITIES, CHANGE_POLICIES, type ChangePolicy } from './investment-policy';
import { stagedBudgetGuard } from './catalog/budget';
import { CATALOG_POLICY, type CatalogDraft } from './catalog/policy';
import {
  epochGuard,
  stageCatalog,
  stagedCountGuard,
  bulkGuards,
  applyBulk,
  referencePostcondition,
  cleanCatalog,
} from './catalog/bulk';
import { totalsGuard } from './catalog/money';
import {
  isLearningRace,
  planLearning,
  snapshotGuard,
  type Correction,
  type Snapshot,
} from './rule-learning';
import type { Module, TenantScope } from './tenancy';
import { DOCUMENT_ENTITIES } from './document-policy';
import { NETWORTH_ENTITIES } from './networth/policy';
import { CONTRACT_ENTITIES } from './contracts/policy';
import { GUARDIANSHIP_ENTITIES } from './guardianship/policy';
import { SUBSCRIPTION_ENTITIES } from './subscriptions/policy';
import { externalGuards } from './subscriptions/external';
import {
  matchContextGuards,
  onePerRow,
  type MatchContext,
  participantPaymentGuards,
  paymentScheduleGuards,
  paymentTypeGuards,
  scheduleGuards,
  shareGuards,
} from './subscriptions/collections';
import {
  CATEGORY_DIRECTIONS,
  categoryFitsAmount,
  DIRECTION_MISMATCH,
  fitsSql,
  RULE_DIRECTION_MISMATCH,
  ruleCategoryFits,
} from './category-direction';
import type { Conditions } from './rules';
import { kindFitsTypeSql, splitInvalidSql } from './splits/sql';

export type Source = 'ui' | 'mcp' | 'import' | 'system';
export type Row = Record<string, unknown>;
export type ChangeSnapshot = { entity: string; id: string; values: Row | null };
export type ReviewedOperation = {
  action: Operation['action'];
  entity: string;
  id: string;
  before: Row | null;
  after: Row | null;
  context: Row;
};
export type ChangeReview = {
  version: 1;
  policy?: ChangePolicy;
  catalog?: CatalogDraft;
  snapshots: ChangeSnapshot[];
  operations: ReviewedOperation[];
  /** Kontext účtů, nad kterým hromadné párování předplatných vyhodnotilo jednoznačnost (RFIN-32). */
  matchContexts?: MatchContext[];
};
type PlanContext = {
  generated: boolean;
  review?: ChangeReview;
  undo?: boolean;
  /** Schvalovaná klasifikace kontroluje i směr kategorie v pravidlech. */
  ruleDirections?: boolean;
};
const CLASSIFICATION_POLICY = 'mcp_classification_v1';

export type Operation =
  | { action: 'insert'; entity: string; values: Row }
  | { action: 'update'; entity: string; id: string; values: Row }
  | { action: 'delete'; entity: string; id: string };

export type ChangeMeta = {
  source: Source;
  userId: string | null;
  description?: string;
  /** Kanál rozhodnutí; vrácení má source 'system', ale MCP pravidla platí i pro něj. */
  channel?: 'mcp' | 'ui' | undefined;
};

export const MAX_OPERATIONS = 500;

type Action = Operation['action'];
const ALL: readonly Action[] = ['insert', 'update', 'delete'];

const ENTITIES: Record<
  string,
  {
    module: Module;
    columns: readonly string[];
    actions?: readonly Action[];
    /** Odvozené sloupce, které smí měnit jen systém (např. přepočet na Kč). */
    systemColumns?: readonly string[];
    /** Historické sloupce, které smí obnovit jen vrácení dřívější sady. */
    undoColumns?: readonly string[];
    /** Akce, které smí provést jen vrácení dřívější sady (např. smazání nově založeného tagu). */
    undoActions?: readonly Action[];
  }
> = {
  ...DOCUMENT_ENTITIES,
  ...INVESTMENT_ENTITIES,
  ...SUBSCRIPTION_ENTITIES,
  ...NETWORTH_ENTITIES,
  ...CONTRACT_ENTITIES,
  ...GUARDIANSHIP_ENTITIES,
  category_roles: { module: 'transactions', columns: ['category_id'] },
  persons: { module: 'transactions', columns: ['name', 'user_id', 'active'] },
  accounts: {
    module: 'transactions',
    columns: [
      'name',
      'bank_code',
      'number',
      'iban',
      'contract_number',
      'kind',
      'currency',
      'owner_person_id',
      'tracked',
      'opened_at',
      'closed_at',
    ],
  },
  categories: {
    module: 'transactions',
    columns: [
      'parent_id',
      'name',
      'kind',
      'sort',
      'archived',
      'direction',
      'recurrence_exempt',
      'optional_cost',
    ],
  },
  rules: {
    module: 'transactions',
    columns: ['name', 'priority', 'conditions', 'actions', 'enabled', 'learned'],
  },
  rule_suggestions: {
    module: 'transactions',
    columns: [
      'conditions',
      'actions',
      'origin_transaction_id',
      'confirmations',
      'status',
      'rule_id',
      'evidence',
      'created_at',
    ],
  },
  transactions: {
    module: 'transactions',
    actions: ['update'],
    columns: ['category_id', 'type', 'recurrence', 'pair_id', 'rule_id', 'classified_by'],
    // recurrence_source: původ pravidelnosti (RFIN-21); jiný zápis pravidelnosti ho označí jako výslovný.
    systemColumns: ['amount_czk', 'recurrence_source'],
    // Osobu bankovního pohybu určuje vlastník účtu (RFIN-51).
    undoColumns: ['person_id'],
  },
  // Pronajímaná nemovitost (RFIN-27): nastavuje jen vlastník, docs/budget.md.
  rental_properties: { module: 'transactions', columns: ['name', 'note', 'archived'] },
  rental_property_mappings: {
    module: 'transactions',
    columns: [
      'property_id',
      'role',
      'category_id',
      'account_id',
      'share_numerator',
      'share_denominator',
      'share_evidence',
      'valid_from',
      'valid_to',
    ],
  },
  // Očekávané výpisy účtu (RFIN-28): nastavuje jen vlastník, docs/review-list.md.
  statement_expectations: {
    module: 'transactions',
    columns: ['account_id', 'frequency', 'tracking_from', 'grace_days'],
  },
  // Obálky (RFIN-34): nastavuje jen vlastník, docs/envelopes.md.
  envelopes: {
    module: 'transactions',
    columns: [
      'kind',
      'name',
      'currency',
      'target_amount',
      'target_date',
      'reserve_months',
      'target_basis',
      'target_basis_note',
      'note',
      'archived',
    ],
  },
  envelope_allocations: {
    module: 'transactions',
    columns: ['envelope_id', 'account_id', 'amount'],
  },
  // Měsíční souhrn e-mailem (RFIN-29): nastavuje jen vlastník, docs/monthly-summary.md.
  monthly_summary_settings: { module: 'transactions', columns: ['enabled', 'wait_days'] },
  monthly_summary_recipients: { module: 'transactions', columns: ['user_id'] },
  // Tagy pohybů (RFIN-53): nikdy se nemažou, smazání smí jen vrácení založení; docs/tags.md.
  tags: {
    module: 'transactions',
    actions: ['insert', 'update'],
    undoActions: ['delete'],
    columns: ['name', 'name_key', 'archived'],
  },
  transaction_tags: {
    module: 'transactions',
    actions: ['insert', 'delete'],
    columns: ['transaction_id', 'tag_id'],
  },
  // Rozdělení pohybu (RFIN-62): části se jen nahrazují (smazat + vložit), docs/splits.md.
  transaction_splits: {
    module: 'transactions',
    actions: ['insert', 'delete'],
    columns: ['transaction_id', 'position', 'category_id', 'amount', 'note'],
  },
  split_templates: {
    module: 'transactions',
    actions: ['insert', 'update'],
    undoActions: ['delete'],
    columns: [
      'name',
      'currency',
      'valid_from',
      'valid_to',
      'archived',
      'match_account',
      'match_vs',
    ],
  },
  split_template_lines: {
    module: 'transactions',
    actions: ['insert', 'delete'],
    columns: ['template_id', 'position', 'category_id', 'mode', 'amount', 'percent_bp', 'note'],
  },
  cash_entries: {
    module: 'transactions',
    columns: [
      'occurred_at',
      'amount',
      'currency',
      'person_id',
      'recipient_person_id',
      'category_id',
      'note',
      'withdrawal_transaction_id',
    ],
  },
};

export class ChangeError extends Error {}
/** Sada mění osobu bankovního pohybu, kterou už určuje jen vlastník účtu. */
export class DerivedPersonError extends ChangeError {
  constructor() {
    super('transactions.person_id is derived from the account owner');
  }
}

/** Nové přiřazení kategorie nesedí ke znaménku částky (RFIN-52). */
export class CategoryDirectionError extends ChangeError {
  constructor(readonly rule = false) {
    super(rule ? RULE_DIRECTION_MISMATCH : DIRECTION_MISMATCH);
  }
}

type AuditRow = {
  id: number;
  entity: string;
  entity_id: string;
  action: Operation['action'];
  before: string | null;
  after: string | null;
};

function planningColumns(entity: string): string {
  return entity === 'transactions'
    ? [
        ...new Set([
          'id',
          ...ENTITIES.transactions!.columns,
          ...(ENTITIES.transactions!.systemColumns ?? []),
          ...(ENTITIES.transactions!.undoColumns ?? []),
          ...TRANSACTION_CONTEXT,
        ]),
      ].join(', ')
    : '*';
}

/** Ověří operace a vrátí příkazy zápisu včetně auditu; nic nespouští. */
async function plan(
  scope: TenantScope,
  changeSetId: string,
  meta: ChangeMeta,
  ops: Operation[],
  reason: string | null,
  context: PlanContext = { generated: false },
  learn = true,
): Promise<D1PreparedStatement[]> {
  if (ops.length === 0) throw new ChangeError('empty change set');
  // The limit bounds user input; derived learning and undo remain in the same atomic batch.
  if (learn && ops.length > MAX_OPERATIONS)
    throw new ChangeError(`max ${MAX_OPERATIONS} operations`);
  const statements: D1PreparedStatement[] = [];
  const corrections = new Map<string, Correction>();
  for (const op of ops) {
    const spec = ENTITIES[op.entity];
    if (!spec) throw new ChangeError(`unknown entity ${op.entity}`);
    if (
      !(spec.actions ?? ALL).includes(op.action) &&
      !(context.undo && spec.undoActions?.includes(op.action))
    ) {
      throw new ChangeError(`${op.action} ${op.entity} is not allowed`);
    }
    scope.require(spec.module, 'write');
  }
  const requested = new Map(
    ops.filter((op) => op.action !== 'insert').map((op) => [`${op.entity}:${op.id}`, op]),
  );
  const reads = requested.size
    ? await scope.batch(
        [...requested.values()].map((op) =>
          scope.prepare(
            `SELECT ${planningColumns(op.entity)} FROM ${op.entity} WHERE tenant_id = ?1 AND id = ?2`,
            op.id,
          ),
        ),
      )
    : [];
  const currentRows = new Map(
    [...requested.keys()].map((key, index) => [key, reads[index]!.results[0] as Row | undefined]),
  );
  if (context.review) {
    for (const [key, op] of requested) {
      const current = currentRows.get(key);
      if (!current) {
        if (
          ops.some(
            (candidate) =>
              candidate.action === 'insert' &&
              candidate.entity === op.entity &&
              candidate.values.id === op.id,
          )
        )
          continue;
        throw new ChangeError('record not found');
      }
      context.review.snapshots.push({
        entity: op.entity,
        id: op.id!,
        values: reviewValues(op.entity, current),
      });
    }
  }
  const directions = await categoryDirections(scope, ops, currentRows, context);
  onePerRow(ops);
  statements.push(...(await externalGuards(scope, meta, ops, currentRows)));
  statements.push(...(await shareGuards(scope, ops, currentRows)));
  statements.push(...(await scheduleGuards(scope, ops, currentRows)));
  statements.push(...paymentTypeGuards(scope, ops));
  statements.push(...(await paymentScheduleGuards(scope, ops)));
  statements.push(...(await participantPaymentGuards(scope, ops)));
  const matchGuards = context.undo ? [] : documentMatchGuards(scope, ops, currentRows);
  const postSplit = splitGuards(scope, ops, currentRows, Boolean(context.undo));
  const postSnapshot = selectedSnapshotGuards(scope, ops, currentRows);
  for (const op of ops) {
    const spec = ENTITIES[op.entity]!;
    let id: string;
    let before: Row | null = null;
    let after: Row | null = null;
    if (op.entity === 'rules' && op.action !== 'delete' && context.ruleDirections) {
      const current = op.action === 'update' ? currentRows.get(`rules:${op.id}`) : undefined;
      const next = { ...current, ...op.values };
      const category = ruleCategory(next.actions);
      if (
        category &&
        (op.action === 'insert' ||
          category !== ruleCategory(current?.actions) ||
          next.conditions !== current?.conditions)
      ) {
        const conditions = JSON.parse(String(next.conditions)) as Conditions;
        if (!ruleCategoryFits(conditions, directions.get(category)))
          throw new CategoryDirectionError(true);
        // Fails the batch when the direction changed between planning and the write.
        statements.push(
          scope.prepare(
            `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE EXISTS (
              SELECT 1 FROM categories WHERE tenant_id = ?1 AND id = ?3
              AND direction NOT IN (SELECT value FROM json_each(?4)))`,
            crypto.randomUUID(),
            category,
            JSON.stringify(CATEGORY_DIRECTIONS.filter((d) => ruleCategoryFits(conditions, d))),
          ),
        );
      }
    }
    if (op.action === 'insert') {
      checkColumns(op.entity, op.values, spec.columns, true);
      id = typeof op.values.id === 'string' ? op.values.id : crypto.randomUUID();
      after = { ...op.values, id };
      const cols = Object.keys(after);
      statements.push(
        scope.prepare(
          `INSERT INTO ${op.entity} (tenant_id, ${cols.join(', ')}) VALUES (?1, ${cols.map((_, i) => `?${i + 2}`).join(', ')})`,
          ...cols.map((c) => after![c]),
        ),
      );
    } else {
      id = op.id;
      const current = currentRows.get(`${op.entity}:${id}`);
      if (!current) throw new ChangeError(`${op.entity} ${id} not found`);
      if (op.action === 'update') {
        checkColumns(
          op.entity,
          op.values,
          [
            ...spec.columns,
            ...(meta.source === 'system' ? (spec.systemColumns ?? []) : []),
            ...(context.undo ? (spec.undoColumns ?? []) : []),
          ],
          false,
        );
        if (
          learn &&
          op.entity === 'transactions' &&
          meta.userId !== null &&
          (meta.source === 'ui' || meta.source === 'mcp')
        ) {
          const previous = corrections.get(id);
          corrections.set(id, {
            before: previous?.before ?? current,
            values: { ...previous?.values, ...op.values },
          });
        }
        const category = op.values.category_id;
        if (
          op.entity === 'transactions' &&
          !context.undo &&
          typeof category === 'string' &&
          category !== current.category_id
        ) {
          if (!categoryFitsAmount(directions.get(category), Number(current.amount)))
            throw new CategoryDirectionError();
          // Fails the batch when the direction changed between planning and the write.
          statements.push(
            scope.prepare(
              `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE EXISTS (
                SELECT 1 FROM transactions t JOIN categories c ON c.tenant_id = t.tenant_id AND c.id = ?4
                WHERE t.tenant_id = ?1 AND t.id = ?3 AND NOT ${fitsSql('c', 't.amount')})`,
              crypto.randomUUID(),
              id,
              category,
            ),
          );
        }
        const values =
          op.entity === 'transactions' &&
          !context.undo &&
          Object.hasOwn(op.values, 'recurrence') &&
          !Object.hasOwn(op.values, 'recurrence_source')
            ? { ...op.values, recurrence_source: 'explicit' }
            : op.values;
        const cols = Object.keys(values);
        before = Object.fromEntries(cols.map((c) => [c, current[c] ?? null]));
        after = { ...values };
        const touch =
          op.entity === 'transactions'
            ? ", updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
            : '';
        statements.push(
          scope.prepare(
            `UPDATE ${op.entity} SET ${cols.map((c, i) => `${c} = ?${i + 3}`).join(', ')}${touch} WHERE tenant_id = ?1 AND id = ?2`,
            id,
            ...cols.map((c) => values[c]),
          ),
        );
      } else {
        before = current;
        statements.push(
          scope.prepare(`DELETE FROM ${op.entity} WHERE tenant_id = ?1 AND id = ?2`, id),
        );
      }
    }
    if (context.review) {
      if (op.action === 'insert')
        context.review.snapshots.push({ entity: op.entity, id, values: null });
      context.review.operations.push({
        action: op.action,
        entity: op.entity,
        id,
        before,
        after,
        context: reviewValues(op.entity, currentRows.get(`${op.entity}:${id}`) ?? after ?? {}),
      });
    }
    if (op.action === 'delete') currentRows.delete(`${op.entity}:${id}`);
    else
      currentRows.set(`${op.entity}:${id}`, {
        ...(currentRows.get(`${op.entity}:${id}`) ?? {}),
        ...after,
        id,
      });
    statements.push(
      scope.prepare(
        `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, before, after, reason)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        changeSetId,
        meta.userId,
        meta.source,
        op.entity,
        id,
        op.action,
        before && JSON.stringify(before),
        after && JSON.stringify(after),
        reason,
      ),
    );
  }
  // Postcondition after this set's own link writes, so two targets in one set also conflict.
  statements.push(...matchGuards, ...postSplit, ...postSnapshot);
  if (corrections.size) {
    const learning = await planLearning(scope, [...corrections.values()]);
    if (learning.operations.length) {
      context.generated = true;
      statements.unshift(...learning.snapshots.map((expected) => snapshotGuard(scope, expected)));
      statements.push(
        ...(await plan(scope, changeSetId, meta, learning.operations, reason, context, false)),
      );
    }
  }
  return statements;
}

/** Guard dávky: řádek `change_sets` s NULL source selže na NOT NULL a vrátí celou dávku. */
function failWhen(scope: TenantScope, condition: string, ...params: unknown[]) {
  return scope.prepare(
    `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE ${condition}`,
    crypto.randomUUID(),
    ...params,
  );
}

/**
 * Postcondition rozdělení pohybů (RFIN-62) pro každého zapisovatele včetně undo: dotčený pohyb má po sadě
 * buď žádné části, nebo platný rozpad; pohyb s rozpadem nemění kategorii ani typ; šablona má po sadě 2–20
 * řádků s právě jedním zbytkem a procenty pod 100 %. Druh a směr kategorií částí se kontroluje mimo undo,
 * které vrací historický stav. Čte se stav na začátku sady (`rows`).
 */
function splitGuards(
  scope: TenantScope,
  ops: Operation[],
  rows: Map<string, Row | undefined>,
  undo: boolean,
): D1PreparedStatement[] {
  const parent = (op: Operation, key: string) =>
    String(op.action === 'insert' ? op.values[key] : rows.get(`${op.entity}:${op.id}`)?.[key]);
  const splits = new Set<string>();
  const templates = new Set<string>();
  const recategorized = new Set<string>();
  for (const op of ops) {
    if (op.entity === 'transaction_splits') splits.add(parent(op, 'transaction_id'));
    if (op.entity === 'split_template_lines') templates.add(parent(op, 'template_id'));
    if (op.entity === 'split_templates' && op.action !== 'delete')
      templates.add(op.action === 'insert' ? String(op.values.id) : op.id);
    if (op.entity === 'transactions' && op.action === 'update') {
      const current = rows.get(`transactions:${op.id}`);
      if (
        (['category_id', 'type'] as const).some(
          (k) => Object.hasOwn(op.values, k) && (op.values[k] ?? null) !== (current?.[k] ?? null),
        )
      )
        recategorized.add(op.id);
    }
  }
  return [
    ...[...splits].flatMap((id) => [
      failWhen(
        scope,
        `EXISTS (SELECT 1 FROM transactions t WHERE t.tenant_id = ?1 AND t.id = ?3 AND ${splitInvalidSql('t')})`,
        id,
      ),
      ...(undo
        ? []
        : [
            failWhen(
              scope,
              `EXISTS (SELECT 1 FROM transaction_splits p
                JOIN transactions t ON t.tenant_id = p.tenant_id AND t.id = p.transaction_id
                JOIN categories c ON c.tenant_id = p.tenant_id AND c.id = p.category_id
                WHERE p.tenant_id = ?1 AND p.transaction_id = ?3
                  AND (NOT ${kindFitsTypeSql('c.kind', 't.type')} OR NOT ${fitsSql('c', 'p.amount')}))`,
              id,
            ),
          ]),
    ]),
    ...[...recategorized].map((id) =>
      failWhen(
        scope,
        'EXISTS (SELECT 1 FROM transaction_splits WHERE tenant_id = ?1 AND transaction_id = ?3)',
        id,
      ),
    ),
    ...[...templates].map((id) =>
      failWhen(
        scope,
        `EXISTS (SELECT 1 FROM split_templates WHERE tenant_id = ?1 AND id = ?3) AND NOT EXISTS (
          SELECT 1 FROM split_template_lines l WHERE l.tenant_id = ?1 AND l.template_id = ?3
          GROUP BY l.template_id HAVING count(*) BETWEEN 2 AND 20
            AND sum(l.mode = 'remainder') = 1 AND coalesce(sum(l.percent_bp), 0) < 10000)`,
        id,
      ),
    ),
  ];
}

/**
 * Postcondition produktových snímků pro každého zapisovatele včetně undo: den a měna produktu, kterých se sada
 * dotkla, mají po sadě buď žádný snímek, nebo jeden vybraný. Jinak by výnos a graf ten den vynechaly.
 */
function selectedSnapshotGuards(
  scope: TenantScope,
  ops: Operation[],
  rows: Map<string, Row | undefined>,
): D1PreparedStatement[] {
  const buckets = new Map<string, unknown[]>();
  for (const op of ops) {
    if (op.entity !== 'valuations') continue;
    const row = op.action === 'insert' ? op.values : rows.get(`valuations:${op.id}`);
    if (!row?.product_id) continue;
    const key = [row.product_id, row.as_of, row.currency];
    buckets.set(JSON.stringify(key), key);
  }
  return [...buckets.values()].map(([product, asOf, currency]) =>
    failWhen(
      scope,
      `EXISTS (SELECT 1 FROM valuations WHERE tenant_id = ?1 AND product_id = ?3 AND as_of = ?4 AND currency = ?5)
        AND NOT EXISTS (SELECT 1 FROM valuations WHERE tenant_id = ?1 AND product_id = ?3 AND as_of = ?4
          AND currency = ?5 AND selected = 1)`,
      product,
      asOf,
      currency,
    ),
  );
}

/** Potvrzené párování (RFIN-36) nesmí připojit doklad k pohybu, který už má aktivní jiný doklad. */
function documentMatchGuards(
  scope: TenantScope,
  ops: Operation[],
  rows: Map<string, Row | undefined>,
): D1PreparedStatement[] {
  if (
    !ops.some(
      (op) =>
        op.entity === 'document_intakes' && op.action === 'update' && op.values.status === 'linked',
    )
  )
    return [];
  const targets = new Map<string, unknown>();
  for (const op of ops) {
    if (op.entity !== 'document_links' || op.action === 'delete' || op.values.active !== 1)
      continue;
    const row = op.action === 'insert' ? op.values : rows.get(`document_links:${op.id}`);
    const transaction = String(row?.transaction_id);
    if (targets.has(transaction) && targets.get(transaction) !== row?.document_id)
      throw new ChangeError('one transaction cannot receive two matched documents');
    targets.set(transaction, row?.document_id);
  }
  return ops.flatMap((op) => {
    if (op.entity !== 'document_links' || op.action === 'delete' || op.values.active !== 1)
      return [];
    return [
      op.action === 'insert'
        ? scope.prepare(
            `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE EXISTS (
              SELECT 1 FROM document_links WHERE tenant_id = ?1 AND active = 1 AND transaction_id = ?3 AND document_id <> ?4)`,
            crypto.randomUUID(),
            op.values.transaction_id,
            op.values.document_id,
          )
        : scope.prepare(
            `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?2, NULL WHERE EXISTS (
              SELECT 1 FROM document_links n JOIN document_links o ON o.tenant_id = n.tenant_id
                AND o.transaction_id = n.transaction_id AND o.document_id <> n.document_id AND o.active = 1
              WHERE n.tenant_id = ?1 AND n.id = ?3)`,
            crypto.randomUUID(),
            op.id,
          ),
    ];
  });
}

function ruleCategory(actions: unknown): string | null {
  if (typeof actions !== 'string') return null;
  const parsed: unknown = JSON.parse(actions);
  const id =
    parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).categoryId : null;
  return typeof id === 'string' ? id : null;
}

async function categoryDirections(
  scope: TenantScope,
  ops: Operation[],
  rows: Map<string, Row | undefined>,
  context: PlanContext,
): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const op of ops) {
    if (op.action === 'delete') continue;
    if (op.entity === 'transactions' && !context.undo && typeof op.values.category_id === 'string')
      ids.add(op.values.category_id);
    if (op.entity === 'rules' && context.ruleDirections) {
      const id = ruleCategory(
        op.values.actions ??
          (op.action === 'update' ? rows.get(`rules:${op.id}`)?.actions : undefined),
      );
      if (id) ids.add(id);
    }
  }
  if (!ids.size) return new Map();
  const found = await scope
    .prepare(
      'SELECT id, direction FROM categories WHERE tenant_id = ?1 AND id IN (SELECT value FROM json_each(?2))',
      JSON.stringify([...ids]),
    )
    .all<{ id: string; direction: string }>();
  return new Map(found.results.map((r) => [r.id, r.direction]));
}

function checkColumns(
  entity: string,
  values: Row,
  allowed: readonly string[],
  insert: boolean,
): void {
  const keys = Object.keys(values).filter((k) => !(insert && k === 'id'));
  if (keys.length === 0) throw new ChangeError('no values');
  for (const k of keys) {
    if (allowed.includes(k)) continue;
    if (entity === 'transactions' && k === 'person_id') throw new DerivedPersonError();
    throw new ChangeError(`column ${k} cannot be changed`);
  }
}

/** Provede změny hned jako jednu sadu (jedna transakce D1). */
export async function applyChanges(
  scope: TenantScope,
  meta: ChangeMeta,
  ops: Operation[],
  expected: Snapshot[] = [],
  guards: D1PreparedStatement[] = [],
): Promise<string> {
  const id = crypto.randomUUID();
  for (let attempt = 0; ; attempt++) {
    const context = { generated: false };
    const writes = await plan(scope, id, meta, ops, meta.description ?? null, context);
    try {
      await scope.batch([
        ...guards,
        ...expected.map((snapshot) => snapshotGuard(scope, snapshot)),
        scope.prepare(
          `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at, operations)
           VALUES (?2, ?1, ?3, ?4, ?5, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?6)`,
          id,
          meta.userId,
          meta.source,
          meta.description ?? null,
          JSON.stringify(ops),
        ),
        ...writes,
      ]);
      return id;
    } catch (error) {
      if (
        attempt > 0 ||
        !context.generated ||
        expected.length ||
        guards.length ||
        !ops.every((op) => op.entity === 'transactions') ||
        !isLearningRace(error)
      )
        throw error;
    }
  }
}

export async function applyTransactionSave(
  scope: TenantScope,
  userId: string,
  ops: Operation[],
  expected: ChangeSnapshot[],
  receipt: {
    requestId: string;
    transactionId: string;
    hash: string;
    result: Row;
    requestedAt: number;
  },
): Promise<void> {
  scope.require('transactions', 'write');
  if (
    ops.length > 1 ||
    ops.some(
      (op) =>
        op.entity !== 'transactions' || op.action !== 'update' || op.id !== receipt.transactionId,
    )
  )
    throw new ChangeError('invalid autosave operation');
  const id = ops.length ? crypto.randomUUID() : null;
  const meta: ChangeMeta = {
    source: 'ui',
    userId,
    description: 'Ruční změna kategorie nebo osoby pohybu',
  };
  for (let attempt = 0; ; attempt++) {
    const context = { generated: false };
    const writes = id ? await plan(scope, id, meta, ops, meta.description!, context) : [];
    try {
      await transactionSaveBatch(scope, userId, ops, expected, receipt, id, meta, writes);
      return;
    } catch (error) {
      if (attempt > 0 || !context.generated || !isLearningRace(error)) throw error;
    }
  }
}

type SaveReceipt = {
  requestId: string;
  transactionId: string;
  hash: string;
  result: Row;
  requestedAt: number;
};

/**
 * Autosave tagů pohybu (RFIN-53): vazby přidá/odebere jedna sada s auditem a receiptem ve stejné dávce
 * jako aktuální vlastník a CAS celé množiny tagů pohybu.
 */
export async function applyTagSave(
  scope: TenantScope,
  userId: string,
  ops: Operation[],
  expected: ChangeSnapshot[],
  guards: D1PreparedStatement[],
  receipt: SaveReceipt,
): Promise<void> {
  scope.require('transactions', 'write');
  if (
    ops.some(
      (op) =>
        op.entity !== 'transaction_tags' ||
        (op.action === 'insert'
          ? op.values.transaction_id !== receipt.transactionId
          : op.action !== 'delete'),
    )
  )
    throw new ChangeError('invalid tag autosave operation');
  const id = ops.length ? crypto.randomUUID() : null;
  const meta: ChangeMeta = { source: 'ui', userId, description: TAG_SAVE_DESCRIPTION };
  const writes = id ? await plan(scope, id, meta, ops, meta.description!, undefined, false) : [];
  await transactionSaveBatch(scope, userId, ops, expected, receipt, id, meta, writes, guards);
}
export const TAG_SAVE_DESCRIPTION = 'Úprava tagů pohybu';

function transactionSaveBatch(
  scope: TenantScope,
  userId: string,
  ops: Operation[],
  expected: ChangeSnapshot[],
  receipt: SaveReceipt,
  id: string | null,
  meta: ChangeMeta,
  writes: D1PreparedStatement[],
  guards: D1PreparedStatement[] = [],
) {
  return scope.batch([
    currentOwnerGuard(scope, userId),
    ...expected.map((snapshot) => changeSnapshotGuard(scope, snapshot)),
    ...guards,
    scope.prepare(
      `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?2,NULL
      WHERE ?3 < (julianday('now')-2440587.5)*86400000-3600000
      OR ?3 > (julianday('now')-2440587.5)*86400000+60000`,
      crypto.randomUUID(),
      receipt.requestedAt,
    ),
    scope.prepare(
      "DELETE FROM transaction_save_receipts WHERE tenant_id=?1 AND created_at < (julianday('now')-2440587.5)*86400000-86400000",
    ),
    ...(id
      ? [
          scope.prepare(
            `INSERT INTO change_sets(id,tenant_id,author_user_id,source,description,status,applied_at,operations)
      VALUES(?2,?1,?3,'ui',?4,'applied',strftime('%Y-%m-%dT%H:%M:%fZ','now'),?5)`,
            id,
            userId,
            meta.description!,
            JSON.stringify(ops),
          ),
        ]
      : []),
    ...writes,
    scope.prepare(
      `INSERT INTO transaction_save_receipts(tenant_id,user_id,request_id,transaction_id,payload_hash,result,created_at)
      VALUES(?1,?2,?3,?4,?5,?6,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))`,
      userId,
      receipt.requestId,
      receipt.transactionId,
      receipt.hash,
      JSON.stringify({ ...receipt.result, changeSetId: id }),
    ),
  ]);
}

export async function guardTransactionSaveOwner(scope: TenantScope, userId: string): Promise<void> {
  scope.require('transactions', 'write');
  await scope.batch([currentOwnerGuard(scope, userId)]);
}

const TRANSACTION_CONTEXT = [
  'booked_at',
  'currency',
  'account_id',
  'amount',
  'vs',
  'counterparty_name',
  'counterparty_account',
  'message',
  'kind',
  'bank_category',
];
function reviewValues(entity: string, row: Row): Row {
  const spec = ENTITIES[entity]!;
  return Object.fromEntries(
    [
      ...new Set([
        ...spec.columns,
        ...(spec.systemColumns ?? []),
        ...(entity === 'transactions' ? TRANSACTION_CONTEXT : []),
      ]),
    ].map((key) => [key, row[key] ?? null]),
  );
}

export function changeSnapshotGuard(
  scope: TenantScope,
  snapshot: ChangeSnapshot,
): D1PreparedStatement {
  if (
    !Object.hasOwn(ENTITIES, snapshot.entity) &&
    snapshot.entity !== 'change_sets' &&
    snapshot.entity !== 'document_uploads'
  )
    throw new ChangeError('invalid review entity');
  const entries = snapshot.values === null ? [] : Object.entries(snapshot.values);
  if (entries.some(([key]) => !/^[a-z_][a-z0-9_]*$/.test(key)))
    throw new ChangeError('invalid review field');
  // The NOT NULL constraint aborts the whole batch; a lost CAS must never leave business writes.
  return scope.prepare(
    `INSERT INTO change_sets (tenant_id, id, source)
    SELECT ?1, ?2, NULL WHERE ${snapshot.values === null ? '' : 'NOT '}EXISTS (
      SELECT 1 FROM ${snapshot.entity} WHERE tenant_id = ?1 AND id = ?3
      ${entries.map(([key], i) => `AND ${key} IS ?${i + 4}`).join(' ')}
    )`,
    crypto.randomUUID(),
    snapshot.id,
    ...entries.map(([, value]) => value),
  );
}

export function currentOwnerGuard(scope: TenantScope, userId: string): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?2,NULL WHERE NOT EXISTS (
    SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=?1 AND m.user_id=?3 AND m.role='owner' AND u.disabled=0
  )`,
    crypto.randomUUID(),
    userId,
  );
}

/** Uloží neměnný konkrétní návrh; audit a učení vzniknou až při schválení. */
export async function proposeChanges(
  scope: TenantScope,
  meta: ChangeMeta,
  requested: Operation[],
  expected: ChangeSnapshot[] = [],
  policy?: ChangePolicy,
  catalog?: CatalogDraft,
  matchContexts: MatchContext[] = [],
): Promise<string> {
  if (!requested.length || requested.length > MAX_OPERATIONS)
    throw new ChangeError(`1–${MAX_OPERATIONS} operations required`);
  if (policy) {
    scope.require(CHANGE_POLICIES[policy].module, 'write');
    if (requested.some((op) => !CHANGE_POLICIES[policy].entities.includes(op.entity)))
      throw new ChangeError('operation outside approval policy');
  }
  const ops = requested.map((op) =>
    op.action === 'insert'
      ? { ...op, values: { ...op.values, id: op.values.id ?? crypto.randomUUID() } }
      : op,
  );
  if ((policy === CATALOG_POLICY) !== Boolean(catalog))
    throw new ChangeError('catalog review required');
  const id = crypto.randomUUID();
  const review: ChangeReview = {
    version: 1,
    snapshots: [...expected],
    operations: [],
    ...(policy ? { policy } : {}),
    ...(catalog ? { catalog } : {}),
    ...(matchContexts.length ? { matchContexts } : {}),
  };
  await plan(
    scope,
    id,
    meta,
    ops,
    meta.description ?? null,
    { generated: false, review, ruleDirections: policy === CLASSIFICATION_POLICY },
    false,
  );
  const operations = JSON.stringify(ops);
  const serializedReview = JSON.stringify(review);
  if (new TextEncoder().encode(operations + serializedReview).length > 1500000)
    throw new ChangeError('proposal review too large');
  await scope.batch([
    ...(meta.userId ? [currentOwnerGuard(scope, meta.userId)] : []),
    ...(catalog ? [epochGuard(scope, catalog.revision)] : []),
    ...review.snapshots.map((snapshot) => changeSnapshotGuard(scope, snapshot)),
    ...(await matchContextGuards(scope, meta.userId, matchContexts)),
    scope.prepare(
      `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, operations, review)
      VALUES (?2, ?1, ?3, ?4, ?5, 'proposed', ?6, ?7)`,
      id,
      meta.userId,
      meta.source,
      meta.description ?? null,
      operations,
      serializedReview,
    ),
    ...(catalog
      ? [
          ...stageCatalog(scope, id, catalog),
          stagedCountGuard(scope, id, catalog.bulkCount, false),
          stagedBudgetGuard(scope, id, catalog.contextBytes),
          scope.prepare(
            'INSERT INTO category_catalog_seals(tenant_id,change_set_id) VALUES(?1,?2)',
            id,
          ),
          ...bulkGuards(scope, id),
        ]
      : []),
  ]);
  return id;
}

export async function applyProposed(
  scope: TenantScope,
  changeSetId: string,
  userId: string,
  channel?: 'mcp' | 'ui',
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const set = await scope
      .prepare(
        'SELECT status, source, operations, description, review FROM change_sets WHERE tenant_id = ?1 AND id = ?2',
        changeSetId,
      )
      .first<{
        status: string;
        source: Source;
        operations: string;
        description: string | null;
        review: string | null;
      }>();
    if (!set) throw new ChangeError('change set not found');
    if (set.status !== 'proposed') throw new ChangeError(`change set is ${set.status}`);
    if (!set.review) throw new ChangeError('legacy proposal has no review; create a new proposal');
    const review = JSON.parse(set.review) as ChangeReview;
    if (review.version !== 1 || !Array.isArray(review.snapshots))
      throw new ChangeError('invalid review');
    const ops = JSON.parse(set.operations) as Operation[];
    if (review.policy) {
      const spec = CHANGE_POLICIES[review.policy];
      if (!spec || ops.some((op) => !spec.entities.includes(op.entity)))
        throw new ChangeError('invalid approval policy');
      scope.require(spec.module, 'write');
    }
    const context = { generated: false, ruleDirections: review.policy === CLASSIFICATION_POLICY };
    const writes = await plan(
      scope,
      changeSetId,
      { source: set.source, userId, channel },
      ops,
      set.description,
      context,
      review.policy !== CATALOG_POLICY,
    );
    let catalogWrites: D1PreparedStatement[] | undefined;
    if (review.policy === CATALOG_POLICY) {
      const draft = review.catalog;
      if (!draft || draft.bulkCount > 50000) throw new ChangeError('invalid catalog review');
      const control = writes;
      if (control.length !== ops.length * 2) throw new ChangeError('invalid catalog review');
      catalogWrites = [
        ...control.slice(0, draft.preCount * 2),
        ...applyBulk(scope, changeSetId, userId, set.source),
        ...control.slice(draft.preCount * 2),
      ];
    }
    try {
      await scope.batch([
        currentOwnerGuard(scope, userId),
        ...(review.catalog
          ? [
              epochGuard(scope, review.catalog.revision),
              stagedCountGuard(scope, changeSetId, review.catalog.bulkCount),
              stagedBudgetGuard(scope, changeSetId, review.catalog.contextBytes),
              ...bulkGuards(scope, changeSetId),
            ]
          : []),
        changeSnapshotGuard(scope, {
          entity: 'change_sets',
          id: changeSetId,
          values: { status: 'proposed', operations: set.operations, review: set.review },
        }),
        ...review.snapshots.map((snapshot) => changeSnapshotGuard(scope, snapshot)),
        ...(await matchContextGuards(scope, userId, review.matchContexts ?? [])),
        scope.prepare(
          `UPDATE change_sets SET status = 'applied', applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), decided_by = ?3, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE tenant_id = ?1 AND id = ?2 AND status = 'proposed'`,
          changeSetId,
          userId,
        ),
        ...(review.catalog?.undoOf
          ? [
              changeSnapshotGuard(scope, {
                entity: 'change_sets',
                id: review.catalog.undoOf,
                values: { status: 'applied' },
              }),
              scope.prepare(
                "UPDATE change_sets SET status='reverted',reverted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE tenant_id=?1 AND id=?2",
                review.catalog.undoOf,
              ),
            ]
          : []),
        ...(review.catalog
          ? [
              scope.prepare(
                'INSERT INTO category_catalog_execution(tenant_id,change_set_id) VALUES(?1,?2)',
                changeSetId,
              ),
            ]
          : []),
        ...(catalogWrites ?? writes),
        ...(review.catalog
          ? [
              scope.prepare(
                'DELETE FROM category_catalog_execution WHERE tenant_id=?1 AND change_set_id=?2',
                changeSetId,
              ),
            ]
          : []),
        ...(review.catalog
          ? [
              totalsGuard(scope, review.catalog.expected),
              referencePostcondition(scope, changeSetId),
              cleanCatalog(scope, changeSetId),
            ]
          : []),
      ]);
      return;
    } catch (error) {
      if (
        attempt > 0 ||
        !context.generated ||
        !ops.every((op) => op.entity === 'transactions') ||
        !isLearningRace(error)
      )
        throw error;
    }
  }
}

export async function rejectProposed(
  scope: TenantScope,
  changeSetId: string,
  userId: string | null = null,
): Promise<void> {
  const set = await scope
    .prepare('SELECT review FROM change_sets WHERE tenant_id=?1 AND id=?2', changeSetId)
    .first<{ review: string | null }>();
  const policy = set?.review ? (JSON.parse(set.review) as ChangeReview).policy : undefined;
  scope.require(policy ? CHANGE_POLICIES[policy].module : 'transactions', 'write');
  const results = await scope.batch([
    ...(userId ? [currentOwnerGuard(scope, userId)] : []),
    changeSnapshotGuard(scope, {
      entity: 'change_sets',
      id: changeSetId,
      values: { status: 'proposed' },
    }),
    scope.prepare(
      "UPDATE change_sets SET status = 'rejected', decided_by = ?3, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE tenant_id = ?1 AND id = ?2 AND status = 'proposed'",
      changeSetId,
      userId,
    ),
  ]);
  if (results.at(-1)!.meta.changes === 0) throw new ChangeError('change set is not proposed');
}

/**
 * Vrátí provedenou sadu jako novou sadu opačných operací. Odmítne, pokud se dotčená
 * data mezitím změnila jinak.
 */
export async function revertChangeSet(
  scope: TenantScope,
  changeSetId: string,
  userId: string,
  expected: ChangeSnapshot[] = [],
  guards: D1PreparedStatement[] = [],
  channel?: 'mcp' | 'ui',
): Promise<string> {
  const set = await scope
    .prepare('SELECT status,review FROM change_sets WHERE tenant_id = ?1 AND id = ?2', changeSetId)
    .first<{ status: string; review: string | null }>();
  if (!set) throw new ChangeError('change set not found');
  if (set.review && JSON.parse(set.review).policy === CATALOG_POLICY)
    throw new ChangeError('catalog requires a fresh inverse preview');
  if (set.status !== 'applied') throw new ChangeError(`change set is ${set.status}`);
  const audit = await scope
    .prepare(
      'SELECT id, entity, entity_id, action, before, after FROM audit_log WHERE tenant_id = ?1 AND change_set_id = ?2 ORDER BY id DESC',
      changeSetId,
    )
    .all<AuditRow>();

  const ops: Operation[] = [];
  for (const a of audit.results)
    if (!ENTITIES[a.entity]) throw new ChangeError(`unknown entity ${a.entity}`);
  const currentRows = audit.results.length
    ? await scope.batch(
        audit.results.map((a) =>
          scope.prepare(
            `SELECT ${planningColumns(a.entity)} FROM ${a.entity} WHERE tenant_id = ?1 AND id = ?2`,
            a.entity_id,
          ),
        ),
      )
    : [];
  const virtualRows = new Map(
    audit.results.map((a, index) => [
      `${a.entity}:${a.entity_id}`,
      currentRows[index]?.results[0] as Row | undefined,
    ]),
  );
  const expectedRows = [...virtualRows.entries()].map(([key, current]) => {
    const separator = key.indexOf(':');
    const entity = key.slice(0, separator);
    return {
      entity,
      id: key.slice(separator + 1),
      values: current ? reviewValues(entity, current) : null,
    };
  });
  for (const a of audit.results) {
    const before = a.before ? (JSON.parse(a.before) as Row) : null;
    const after = a.after ? (JSON.parse(a.after) as Row) : null;
    const current = virtualRows.get(`${a.entity}:${a.entity_id}`);
    const conflict = () => new ChangeError(`${a.entity} ${a.entity_id} changed since`);
    if (a.action === 'insert') {
      if (!current || !matches(current, after!)) throw conflict();
      ops.push({ action: 'delete', entity: a.entity, id: a.entity_id });
      virtualRows.delete(`${a.entity}:${a.entity_id}`);
    } else if (a.action === 'update') {
      if (!current || !matches(current, after!)) throw conflict();
      ops.push({ action: 'update', entity: a.entity, id: a.entity_id, values: before! });
      virtualRows.set(`${a.entity}:${a.entity_id}`, { ...current, ...before });
    } else {
      if (current) throw conflict();
      ops.push({ action: 'insert', entity: a.entity, values: pick(before!, a.entity) });
      virtualRows.set(`${a.entity}:${a.entity_id}`, before!);
    }
  }

  const revertId = crypto.randomUUID();
  const meta: ChangeMeta = { source: 'system', userId, channel };
  const writes = await plan(
    scope,
    revertId,
    meta,
    ops,
    `Vrácení sady ${changeSetId}`,
    { generated: false, undo: true },
    false,
  );
  await scope.batch([
    currentOwnerGuard(scope, userId),
    ...guards,
    ...expected.map((snapshot) => changeSnapshotGuard(scope, snapshot)),
    changeSnapshotGuard(scope, {
      entity: 'change_sets',
      id: changeSetId,
      values: { status: 'applied' },
    }),
    ...expectedRows.map((snapshot) => changeSnapshotGuard(scope, snapshot)),
    scope.prepare(
      `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at, operations)
       VALUES (?2, ?1, ?3, 'system', ?4, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?5)`,
      revertId,
      userId,
      `Vrácení sady ${changeSetId}`,
      JSON.stringify(ops),
    ),
    scope.prepare(
      `UPDATE change_sets SET status = 'reverted', reverted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tenant_id = ?1 AND id = ?2 AND status = 'applied'`,
      changeSetId,
    ),
    ...writes,
  ]);
  return revertId;
}

function matches(current: Row, expected: Row): boolean {
  return Object.entries(expected).every(([k, v]) => (current[k] ?? null) === (v ?? null));
}

function pick(values: Row, entity: string): Row {
  const allowed = ENTITIES[entity]!.columns;
  return Object.fromEntries(
    Object.entries(values).filter(([k]) => k === 'id' || allowed.includes(k)),
  );
}
