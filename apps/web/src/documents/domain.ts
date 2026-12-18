import { fromJsonSchema } from '@modelcontextprotocol/server';
import {
  MAX_OPERATIONS,
  proposeChanges,
  type ChangeSnapshot,
  type Operation,
  type Row,
} from '../changes';
import { sha256Hex } from '../crypto';
import { DOCUMENT_POLICY } from '../document-policy';
import { ToolError } from '../mcp/tools';
import { calendarDate, dateSchema, idSchema, minor } from '../mcp/read-common';
import { addMonths } from '../contracts/compute';
import { STATUTORY_MONTHS, type WarrantyBasis } from './warranties';
import {
  TAX_COLUMNS,
  TAX_LINE_COLUMNS,
  TAX_RATES,
  taxId,
  VAT_ID,
  type TaxDirection,
  type TaxRate,
  type TaxRegime,
} from './vat';
import { opaqueId } from '../mcp/write-validation';
import type { TenantScope } from '../tenancy';
import { MAX_ITEMS, type ItemKind } from './facts';
import { intakeItemOps, linkId } from './matching';
import { currentAccess, upload, type Actor } from './upload';
const DECIMAL = '^\\d{1,12}(\\.\\d{1,6})?$';
const RATE = '^(100(\\.0{1,2})?|\\d{1,2}(\\.\\d{1,2})?)$';
const ITEM_KINDS = ['item', 'discount', 'tip', 'delivery', 'fee', 'deposit'] as const;
const ITEM_COLUMNS =
  'id,document_id,position,name,quantity,unit,total,currency,vat_rate,vat_amount,kind,source';
export const documentProposalSchema = fromJsonSchema<{
  reason: string;
  operations: (
    | { kind: 'link_document'; uploadId: string; transactionId: string }
    | { kind: 'unlink_document'; linkId: string }
    | { kind: 'expect_document'; transactionId: string; expected: boolean; note: string }
    | { kind: 'confirm_document_match'; intakeId: string; transactionId: string }
    | { kind: 'dismiss_document_match'; intakeId: string; note: string }
    | {
        kind: 'set_document_items';
        documentId: string;
        currency: string;
        items: {
          name: string;
          quantity?: string | null;
          unit?: string | null;
          totalMinor: number;
          vatRate?: string | null;
          vatAmountMinor?: number | null;
          kind?: ItemKind;
        }[];
      }
    | {
        kind: 'set_document_warranty';
        documentId: string;
        warrantyId?: string;
        itemPosition?: number | null;
        name: string;
        startsOn: string;
        endsOn?: string;
        months?: number;
        basis: WarrantyBasis;
        note?: string;
      }
    | { kind: 'remove_document_warranty'; warrantyId: string }
    | {
        kind: 'set_document_tax';
        documentId: string;
        direction: TaxDirection;
        regime: TaxRegime;
        counterpartyName?: string | null;
        counterpartyVatId?: string | null;
        documentNumber?: string | null;
        taxableOn: string;
        businessShare: number;
        note?: string | null;
        lines: { rate: TaxRate; baseMinor: number; vatMinor: number }[];
      }
    | { kind: 'remove_document_tax'; documentId: string }
  )[];
}>({
  type: 'object',
  additionalProperties: false,
  properties: {
    reason: { type: 'string', minLength: 1, maxLength: 1000 },
    operations: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { const: 'link_document' },
              uploadId: idSchema,
              transactionId: idSchema,
            },
            required: ['kind', 'uploadId', 'transactionId'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: { kind: { const: 'unlink_document' }, linkId: idSchema },
            required: ['kind', 'linkId'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { const: 'expect_document' },
              transactionId: idSchema,
              expected: { type: 'boolean' },
              note: { type: 'string', maxLength: 1000 },
            },
            required: ['kind', 'transactionId', 'expected', 'note'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { const: 'confirm_document_match' },
              intakeId: idSchema,
              transactionId: idSchema,
            },
            required: ['kind', 'intakeId', 'transactionId'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { const: 'dismiss_document_match' },
              intakeId: idSchema,
              note: { type: 'string', maxLength: 1000 },
            },
            required: ['kind', 'intakeId', 'note'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { const: 'set_document_items' },
              documentId: idSchema,
              currency: { type: 'string', pattern: '^[A-Z]{3}$' },
              items: {
                type: 'array',
                maxItems: MAX_ITEMS,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string', minLength: 1, maxLength: 200 },
                    quantity: { type: ['string', 'null'], pattern: DECIMAL },
                    unit: { type: ['string', 'null'], minLength: 1, maxLength: 20 },
                    totalMinor: { type: 'integer' },
                    vatRate: { type: ['string', 'null'], pattern: RATE },
                    vatAmountMinor: { type: ['integer', 'null'] },
                    kind: { enum: [...ITEM_KINDS] },
                  },
                  required: ['name', 'totalMinor'],
                },
              },
            },
            required: ['kind', 'documentId', 'currency', 'items'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { const: 'set_document_warranty' },
              documentId: idSchema,
              warrantyId: idSchema,
              itemPosition: { type: ['integer', 'null'], minimum: 1, maximum: 400 },
              name: { type: 'string', minLength: 1, maxLength: 200 },
              startsOn: dateSchema,
              endsOn: dateSchema,
              months: { type: 'integer', minimum: 1, maximum: 240 },
              basis: { enum: ['statutory', 'extended', 'document'] },
              note: { type: 'string', maxLength: 1000 },
            },
            required: ['kind', 'documentId', 'name', 'startsOn', 'basis'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: { kind: { const: 'remove_document_warranty' }, warrantyId: idSchema },
            required: ['kind', 'warrantyId'],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { const: 'set_document_tax' },
              documentId: idSchema,
              direction: { enum: ['received', 'issued'] },
              regime: { enum: ['domestic', 'reverse_charge', 'foreign_service'] },
              counterpartyName: { type: ['string', 'null'], minLength: 1, maxLength: 200 },
              counterpartyVatId: { type: ['string', 'null'], pattern: VAT_ID },
              documentNumber: { type: ['string', 'null'], minLength: 1, maxLength: 100 },
              taxableOn: dateSchema,
              businessShare: { type: 'integer', minimum: 1, maximum: 100 },
              note: { type: ['string', 'null'], maxLength: 1000 },
              lines: {
                type: 'array',
                minItems: 1,
                maxItems: 10,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    rate: { enum: [...TAX_RATES] },
                    baseMinor: { type: 'integer' },
                    vatMinor: { type: 'integer' },
                  },
                  required: ['rate', 'baseMinor', 'vatMinor'],
                },
              },
            },
            required: [
              'kind',
              'documentId',
              'direction',
              'regime',
              'taxableOn',
              'businessShare',
              'lines',
            ],
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: { kind: { const: 'remove_document_tax' }, documentId: idSchema },
            required: ['kind', 'documentId'],
          },
        ],
      },
    },
  },
  required: ['reason', 'operations'],
});
function own(value: unknown): boolean {
  return (
    value === null ||
    typeof value !== 'object' ||
    ((Array.isArray(value) ||
      Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null) &&
      Object.entries(value).every(
        ([k, v]) => !['__proto__', 'constructor', 'prototype'].includes(k) && own(v),
      ))
  );
}
const bad = () =>
  new ToolError('Dokument nebo pohyb není dostupný, schválený či ve stejné rodině.');
export async function proposeDocuments(
  scope: TenantScope,
  actor: Actor,
  input: unknown,
  source: 'ui' | 'mcp' = 'mcp',
): Promise<string> {
  await currentAccess(scope, actor);
  scope.require('transactions', 'read');
  if (!own(input)) throw bad();
  const parsed = await documentProposalSchema['~standard'].validate(input);
  if (parsed.issues || !parsed.value.reason.trim())
    throw new ToolError(
      `Neplatný návrh dokladů. Povoleno 1–20 operací, u položek nejvýš ${MAX_ITEMS} na doklad.`,
    );
  const ops: Operation[] = [],
    expected: ChangeSnapshot[] = [],
    virtual = new Map<string, Row | null>();
  const columns: Record<string, string> = {
    documents: 'id,upload_id,name,sha256,size,mime',
    document_links: 'id,document_id,transaction_id,active',
    document_expectations: 'id,transaction_id,expected,note',
    transactions:
      'id,account_id,booked_at,amount,currency,counterparty_name,counterparty_account,vs',
    accounts: 'id,name',
    document_warranties: 'id,document_id,item_position,name,starts_on,ends_on,basis,note',
    document_tax: TAX_COLUMNS,
    document_intakes:
      'id,upload_id,document_id,sha256,origin,amount,currency,document_date,vs,payment_kind,status,decision_note',
  };
  async function read(entity: string, id: string): Promise<Row | null> {
    opaqueId(id);
    const key = entity + ':' + id;
    if (virtual.has(key)) return virtual.get(key)!;
    const fields = columns[entity]!.split(',');
    const numeric = new Set(['amount', 'size', 'expected', 'active', 'business_share']);
    const texts = fields.filter((c) => !numeric.has(c));
    const max = (c: string) => (c === 'id' || c.endsWith('_id') ? 160 : 1000);
    const projection = fields
      .map((c) =>
        numeric.has(c) ? c : `CASE WHEN length(${c})>${max(c)} THEN NULL ELSE ${c} END AS ${c}`,
      )
      .join(',');
    const loaded = await scope
      .prepare(
        `SELECT ${projection}, max(${texts.map((c) => `coalesce(length(${c})>${max(c)},0)`).join(',')},0) AS oversized FROM ${entity} WHERE tenant_id=?1 AND id=?2`,
        id,
      )
      .first<Row>();
    if (loaded?.oversized) throw new ToolError('Kontext dokumentu přesahuje bezpečný limit.');
    const row = loaded
      ? Object.fromEntries(Object.entries(loaded).filter(([k]) => k !== 'oversized'))
      : null;
    if (row && Object.values(row).some((v) => typeof v === 'string' && v.length > 1000))
      throw new ToolError('Kontext dokumentu přesahuje bezpečný limit.');
    virtual.set(key, row);
    expected.push({
      entity,
      id,
      values: row ? Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'id')) : null,
    });
    return row;
  }
  async function tx(id: string) {
    const row = await read('transactions', id);
    if (!row) throw bad();
    minor(row.amount as number);
    const account = await read('accounts', String(row.account_id));
    if (!account) throw bad();
  }
  async function linkUpload(
    u: {
      id: string;
      document_id: string | null;
      expected_hash: string;
      size: number;
      mime: string | null;
      name: string;
    },
    transactionId: string,
  ) {
    let doc = await read('documents', u.document_id!);
    if (!doc) {
      doc = {
        id: u.document_id,
        upload_id: u.id,
        name: u.name,
        sha256: u.expected_hash,
        size: u.size,
        mime: u.mime,
      };
      ops.push({ action: 'insert', entity: 'documents', values: doc });
      virtual.set('documents:' + u.document_id, doc);
    }
    const id = await linkId(scope, u.document_id!, transactionId),
      old = await read('document_links', id);
    if (old) {
      ops.push({ action: 'update', entity: 'document_links', id, values: { active: 1 } });
      virtual.set('document_links:' + id, { ...old, active: 1 });
    } else {
      const values = { id, document_id: u.document_id, transaction_id: transactionId, active: 1 };
      ops.push({ action: 'insert', entity: 'document_links', values });
      virtual.set('document_links:' + id, values);
    }
  }
  async function intake(id: string) {
    const row = await read('document_intakes', id);
    if (!row) throw bad();
    const up = await scope
      .prepare(
        `SELECT id,state,document_id,expected_hash,size,mime,name FROM document_uploads WHERE tenant_id=?1 AND id=?2 AND state='verified' AND document_id=?3`,
        String(row.upload_id),
        String(row.document_id),
      )
      .first<{
        id: string;
        state: string;
        document_id: string;
        expected_hash: string;
        size: number;
        mime: string;
        name: string;
      }>();
    if (!up) throw bad();
    expected.push({
      entity: 'document_uploads',
      id: up.id,
      values: { state: 'verified', document_id: up.document_id, expected_hash: up.expected_hash },
    });
    return { row, up };
  }
  function decideIntake(id: string, row: Row, values: Row) {
    const current = virtual.get('document_intakes:' + id) ?? row;
    ops.push({ action: 'update', entity: 'document_intakes', id, values });
    virtual.set('document_intakes:' + id, { ...current, ...values });
  }
  const confirmed = new Set<string>(),
    itemsSet = new Set<string>(),
    taxSet = new Set<string>();
  async function replaceTaxLines(id: string) {
    const old = await scope
      .prepare(
        `SELECT ${TAX_LINE_COLUMNS} FROM document_tax_lines WHERE tenant_id=?1 AND tax_id=?2 ORDER BY position`,
        id,
      )
      .all<Row>();
    for (const line of old.results) {
      const { id: lineId, ...values } = line;
      expected.push({ entity: 'document_tax_lines', id: String(lineId), values });
      ops.push({ action: 'delete', entity: 'document_tax_lines', id: String(lineId) });
    }
  }
  for (const op of parsed.value.operations) {
    if (op.kind === 'confirm_document_match') {
      const { row, up } = await intake(op.intakeId);
      await tx(op.transactionId);
      const taken = await scope
        .prepare(
          'SELECT 1 FROM document_links WHERE tenant_id=?1 AND transaction_id=?2 AND active=1 AND document_id<>?3',
          op.transactionId,
          up.document_id,
        )
        .first();
      if (taken || confirmed.has(op.transactionId))
        throw new ToolError('Pohyb už má aktivní jiný doklad; párování nelze potvrdit.');
      confirmed.add(op.transactionId);
      await linkUpload(up, op.transactionId);
      if (!itemsSet.has(up.document_id)) {
        const items = await intakeItemOps(scope, {
          items: await scope
            .prepare('SELECT items FROM document_intakes WHERE tenant_id=?1 AND id=?2', op.intakeId)
            .first<string | null>('items'),
          currency: (row.currency as string | null) ?? null,
          document_id: up.document_id,
        });
        if (items.length) itemsSet.add(up.document_id);
        ops.push(...items);
      }
      decideIntake(op.intakeId, row, { status: 'linked' });
      continue;
    }
    if (op.kind === 'remove_document_warranty') {
      const old = await read('document_warranties', op.warrantyId);
      if (!old) throw bad();
      ops.push({ action: 'delete', entity: 'document_warranties', id: op.warrantyId });
      virtual.set('document_warranties:' + op.warrantyId, null);
      continue;
    }
    if (op.kind === 'set_document_warranty') {
      if (!(await read('documents', op.documentId))) throw bad();
      const position = op.itemPosition ?? null;
      if (position !== null) {
        const item = await scope
          .prepare(
            'SELECT id,name,total,currency FROM document_items WHERE tenant_id=?1 AND document_id=?2 AND position=?3',
            op.documentId,
            position,
          )
          .first<Row>();
        if (!item) throw new ToolError(`Doklad nemá položku ${position}.`);
        const { id, ...values } = item;
        expected.push({ entity: 'document_items', id: String(id), values });
      }
      if (!calendarDate(op.startsOn) || (op.endsOn !== undefined && !calendarDate(op.endsOn)))
        throw new ToolError('Neplatné datum záruky.');
      if (op.endsOn !== undefined && op.months !== undefined)
        throw new ToolError('Konec záruky zadejte datem, nebo počtem měsíců, ne obojím.');
      const months = op.months ?? (op.basis === 'statutory' ? STATUTORY_MONTHS : undefined);
      const endsOn = op.endsOn ?? (months !== undefined ? addMonths(op.startsOn, months) : null);
      if (!endsOn)
        throw new ToolError(
          'U prodloužené záruky nebo záruky podle dokladu zadejte konec nebo počet měsíců.',
        );
      if (endsOn <= op.startsOn) throw new ToolError('Konec záruky musí být po jejím začátku.');
      const values = {
        document_id: op.documentId,
        item_position: position,
        name: op.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || '-',
        starts_on: op.startsOn,
        ends_on: endsOn,
        basis: op.basis,
        note: op.note?.trim() || null,
      };
      if (op.warrantyId) {
        const old = await read('document_warranties', op.warrantyId);
        if (!old || old.document_id !== op.documentId) throw bad();
        ops.push({ action: 'update', entity: 'document_warranties', id: op.warrantyId, values });
      } else
        ops.push({
          action: 'insert',
          entity: 'document_warranties',
          values: { id: crypto.randomUUID(), ...values },
        });
      continue;
    }
    if (op.kind === 'set_document_tax' || op.kind === 'remove_document_tax') {
      if (taxSet.has(op.documentId))
        throw new ToolError('Daňové údaje jednoho dokladu lze v návrhu změnit jen jednou.');
      taxSet.add(op.documentId);
      if (!(await read('documents', op.documentId))) throw bad();
      const id = await taxId(scope, op.documentId),
        old = await read('document_tax', id);
      if (op.kind === 'remove_document_tax') {
        if (!old) throw bad();
        await replaceTaxLines(id);
        ops.push({ action: 'delete', entity: 'document_tax', id });
        continue;
      }
      if (!calendarDate(op.taxableOn)) throw new ToolError('Neplatné datum uskutečnění plnění.');
      const text = (v: string | null | undefined) =>
        v?.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || null;
      const values = {
        document_id: op.documentId,
        direction: op.direction,
        regime: op.regime,
        counterparty_name: text(op.counterpartyName),
        counterparty_vat_id: op.counterpartyVatId ?? null,
        document_number: text(op.documentNumber),
        taxable_on: op.taxableOn,
        business_share: op.businessShare,
        note: text(op.note),
      };
      if (old) {
        await replaceTaxLines(id);
        ops.push({ action: 'update', entity: 'document_tax', id, values });
      } else ops.push({ action: 'insert', entity: 'document_tax', values: { id, ...values } });
      op.lines.forEach((line, i) => {
        minor(line.baseMinor);
        minor(line.vatMinor);
        if (line.rate === '0' && line.vatMinor !== 0)
          throw new ToolError('Řádek bez daně (sazba 0) musí mít daň 0.');
        ops.push({
          action: 'insert',
          entity: 'document_tax_lines',
          values: {
            id: crypto.randomUUID(),
            tax_id: id,
            position: i + 1,
            rate: line.rate,
            base: line.baseMinor,
            vat: line.vatMinor,
          },
        });
      });
      continue;
    }
    if (op.kind === 'set_document_items') {
      if (itemsSet.has(op.documentId))
        throw new ToolError('Položky jednoho dokladu lze v návrhu nastavit jen jednou.');
      itemsSet.add(op.documentId);
      const doc = await read('documents', op.documentId);
      if (!doc) throw bad();
      const old = await scope
        .prepare(
          `SELECT ${ITEM_COLUMNS} FROM document_items WHERE tenant_id=?1 AND document_id=?2 ORDER BY position`,
          op.documentId,
        )
        .all<Row>();
      if (!old.results.length && !op.items.length) throw bad();
      // Záruka vázaná na položku drží pořadí; nový seznam musí mít na tom místě tutéž položku (stejný název).
      const bound = await scope
        .prepare(
          `SELECT ${columns.document_warranties} FROM document_warranties WHERE tenant_id=?1 AND document_id=?2 AND item_position IS NOT NULL`,
          op.documentId,
        )
        .all<Row>();
      for (const w of bound.results) {
        const position = Number(w.item_position),
          before = old.results.find((i) => Number(i.position) === position),
          after = op.items[position - 1];
        const name = (v: string) => v.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || '-';
        if (!before || !after || name(after.name) !== before.name)
          throw new ToolError(
            `Na položku ${position} je navázaná záruka „${String(w.name)}“; nový seznam ji musí mít na stejném místě se stejným názvem, nebo záruku nejdřív upravte.`,
          );
        const { id, ...values } = w;
        expected.push({ entity: 'document_warranties', id: String(id), values });
      }
      for (const item of old.results) {
        const { id, ...values } = item;
        expected.push({ entity: 'document_items', id: String(id), values });
        ops.push({ action: 'delete', entity: 'document_items', id: String(id) });
      }
      op.items.forEach((item, i) => {
        minor(item.totalMinor);
        if (item.vatAmountMinor != null) minor(item.vatAmountMinor);
        ops.push({
          action: 'insert',
          entity: 'document_items',
          values: {
            id: crypto.randomUUID(),
            document_id: op.documentId,
            position: i + 1,
            name: item.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || '-',
            quantity: item.quantity ?? null,
            unit: item.unit?.trim() || null,
            total: item.totalMinor,
            currency: op.currency,
            vat_rate: item.vatRate ?? null,
            vat_amount: item.vatAmountMinor ?? null,
            kind: item.kind ?? (item.totalMinor < 0 ? 'discount' : 'item'),
            source,
          },
        });
      });
      continue;
    }
    if (op.kind === 'dismiss_document_match') {
      const { row } = await intake(op.intakeId);
      const linked = await scope
        .prepare(
          'SELECT 1 FROM document_links WHERE tenant_id=?1 AND document_id=?2 AND active=1',
          String(row.document_id),
        )
        .first();
      if (row.status === 'dismissed' || linked) throw bad();
      decideIntake(op.intakeId, row, { status: 'dismissed', decision_note: op.note || null });
      continue;
    }
    if (op.kind === 'link_document') {
      const u = await upload(scope, actor, op.uploadId);
      if (u.state !== 'verified' || !u.document_id || !u.mime) throw bad();
      await tx(op.transactionId);
      expected.push({
        entity: 'document_uploads',
        id: u.id,
        values: {
          state: 'verified',
          document_id: u.document_id,
          expected_hash: u.expected_hash,
          size: u.size,
          mime: u.mime,
          name: u.name,
        },
      });
      await linkUpload(u, op.transactionId);
    } else if (op.kind === 'unlink_document') {
      const old = await read('document_links', op.linkId);
      if (!old || old.active !== 1) throw bad();
      await tx(String(old.transaction_id));
      await read('documents', String(old.document_id));
      ops.push({
        action: 'update',
        entity: 'document_links',
        id: op.linkId,
        values: { active: 0 },
      });
      virtual.set('document_links:' + op.linkId, { ...old, active: 0 });
    } else {
      await tx(op.transactionId);
      const id = 'expect-' + (await sha256Hex(scope.tenantId + ':' + op.transactionId)),
        old = await read('document_expectations', id),
        values = { transaction_id: op.transactionId, expected: Number(op.expected), note: op.note };
      ops.push(
        old
          ? { action: 'update', entity: 'document_expectations', id, values }
          : { action: 'insert', entity: 'document_expectations', values: { id, ...values } },
      );
      virtual.set('document_expectations:' + id, { id, ...values });
    }
  }
  if (ops.length > MAX_OPERATIONS)
    throw new ToolError(`Návrh má víc než ${MAX_OPERATIONS} změn; rozdělte ho.`);
  // Uploaded bytes stay private until the reviewed metadata and link commit together.
  return proposeChanges(
    scope,
    { source, userId: actor.userId, description: parsed.value.reason },
    ops,
    expected,
    DOCUMENT_POLICY,
  );
}
