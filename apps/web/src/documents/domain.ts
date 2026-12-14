import { fromJsonSchema } from '@modelcontextprotocol/server';
import { proposeChanges, type ChangeSnapshot, type Operation, type Row } from '../changes';
import { sha256Hex } from '../crypto';
import { DOCUMENT_POLICY } from '../document-policy';
import { ToolError } from '../mcp/tools';
import { idSchema, minor } from '../mcp/read-common';
import { opaqueId } from '../mcp/write-validation';
import type { TenantScope } from '../tenancy';
import { currentAccess, upload, type Actor } from './upload';
export const documentProposalSchema = fromJsonSchema<{
  reason: string;
  operations: (
    | { kind: 'link_document'; uploadId: string; transactionId: string }
    | { kind: 'unlink_document'; linkId: string }
    | { kind: 'expect_document'; transactionId: string; expected: boolean; note: string }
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
    throw new ToolError('Neplatný návrh dokladů. Povoleno 1–20 operací.');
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
  };
  async function read(entity: string, id: string): Promise<Row | null> {
    opaqueId(id);
    const key = entity + ':' + id;
    if (virtual.has(key)) return virtual.get(key)!;
    const fields = columns[entity]!.split(',');
    const numeric = new Set(['amount', 'size', 'expected', 'active']);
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
  for (const op of parsed.value.operations) {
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
      let doc = await read('documents', u.document_id);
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
      const id =
          'link-' +
          (await sha256Hex(scope.tenantId + ':' + u.document_id + ':' + op.transactionId)),
        old = await read('document_links', id);
      if (old) {
        ops.push({ action: 'update', entity: 'document_links', id, values: { active: 1 } });
        virtual.set('document_links:' + id, { ...old, active: 1 });
      } else {
        const values = {
          id,
          document_id: u.document_id,
          transaction_id: op.transactionId,
          active: 1,
        };
        ops.push({ action: 'insert', entity: 'document_links', values });
        virtual.set('document_links:' + id, values);
      }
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
  // Uploaded bytes stay private until the reviewed metadata and link commit together.
  return proposeChanges(
    scope,
    { source, userId: actor.userId, description: parsed.value.reason },
    ops,
    expected,
    DOCUMENT_POLICY,
  );
}
