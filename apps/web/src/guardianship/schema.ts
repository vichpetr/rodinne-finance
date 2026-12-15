import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import { dateSchema, idSchema } from '../mcp/read-common';
import { COST_KINDS, LINE_KINDS, type CostKind, type LineKind } from './compute';

const str = (max = 200): JsonSchemaType => ({ type: 'string', minLength: 1, maxLength: max });
const nullable = (schema: JsonSchemaType): JsonSchemaType => ({
  anyOf: [schema, { type: 'null' }],
});
const obj = (
  properties: NonNullable<JsonSchemaType['properties']>,
  required: string[],
): JsonSchemaType => ({ type: 'object', additionalProperties: false, properties, required });
const currency = { type: 'string', enum: Intl.supportedValuesOf('currency') };
const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const sort = { type: 'integer', minimum: 0, maximum: 10000 };

export const MAX_GUARDIANSHIP_OPERATIONS = 50;

export type GuardianshipOp =
  | {
      kind: 'set_settings';
      enabled: boolean;
      wardLabel?: string | null;
      caseRef?: string | null;
      note?: string | null;
    }
  | {
      kind: 'set_line';
      lineId: string;
      lineKind: LineKind;
      name: string;
      sort?: number;
      archived?: boolean;
    }
  | { kind: 'map_category'; mappingId: string; lineId: string; categoryId: string }
  | { kind: 'unmap_category'; mappingId: string }
  | {
      kind: 'set_cost';
      costId: string;
      incurredOn: string;
      purpose: string;
      costKind: CostKind;
      amountMinor: number;
      currency: string;
      payer: string;
      payerPersonId?: string | null;
      sourceRef: string;
      documentId?: string | null;
      lineId?: string | null;
      note?: string | null;
    }
  | { kind: 'remove_cost'; costId: string }
  | { kind: 'link_settlement'; settlementId: string; transactionId: string; note?: string | null }
  | { kind: 'unlink_settlement'; settlementId: string }
  | {
      kind: 'allocate';
      allocationId: string;
      settlementId: string;
      costId: string;
      amountMinor: number;
    }
  | { kind: 'unallocate'; allocationId: string }
  | {
      kind: 'set_narrative';
      narrativeId: string;
      year: number;
      title: string;
      body: string;
      sort?: number;
    }
  | { kind: 'remove_narrative'; narrativeId: string };

export type GuardianshipProposal = { reason: string; operations: GuardianshipOp[] };

const operations: JsonSchemaType[] = [
  obj(
    {
      kind: { const: 'set_settings' },
      enabled: { type: 'boolean' },
      wardLabel: nullable(str()),
      caseRef: nullable(str()),
      note: nullable(str(1000)),
    },
    ['kind', 'enabled'],
  ),
  obj(
    {
      kind: { const: 'set_line' },
      lineId: idSchema,
      lineKind: { type: 'string', enum: [...LINE_KINDS] },
      name: str(),
      sort,
      archived: { type: 'boolean' },
    },
    ['kind', 'lineId', 'lineKind', 'name'],
  ),
  obj(
    {
      kind: { const: 'map_category' },
      mappingId: idSchema,
      lineId: idSchema,
      categoryId: idSchema,
    },
    ['kind', 'mappingId', 'lineId', 'categoryId'],
  ),
  obj({ kind: { const: 'unmap_category' }, mappingId: idSchema }, ['kind', 'mappingId']),
  obj(
    {
      kind: { const: 'set_cost' },
      costId: idSchema,
      incurredOn: dateSchema,
      purpose: str(500),
      costKind: { type: 'string', enum: [...COST_KINDS] },
      amountMinor: positive,
      currency,
      payer: str(),
      payerPersonId: nullable(idSchema),
      sourceRef: str(500),
      documentId: nullable(idSchema),
      lineId: nullable(idSchema),
      note: nullable(str(1000)),
    },
    [
      'kind',
      'costId',
      'incurredOn',
      'purpose',
      'costKind',
      'amountMinor',
      'currency',
      'payer',
      'sourceRef',
    ],
  ),
  obj({ kind: { const: 'remove_cost' }, costId: idSchema }, ['kind', 'costId']),
  obj(
    {
      kind: { const: 'link_settlement' },
      settlementId: idSchema,
      transactionId: idSchema,
      note: nullable(str(1000)),
    },
    ['kind', 'settlementId', 'transactionId'],
  ),
  obj({ kind: { const: 'unlink_settlement' }, settlementId: idSchema }, ['kind', 'settlementId']),
  obj(
    {
      kind: { const: 'allocate' },
      allocationId: idSchema,
      settlementId: idSchema,
      costId: idSchema,
      amountMinor: positive,
    },
    ['kind', 'allocationId', 'settlementId', 'costId', 'amountMinor'],
  ),
  obj({ kind: { const: 'unallocate' }, allocationId: idSchema }, ['kind', 'allocationId']),
  obj(
    {
      kind: { const: 'set_narrative' },
      narrativeId: idSchema,
      year: { type: 'integer', minimum: 1900, maximum: 9999 },
      title: str(),
      body: str(20000),
      sort,
    },
    ['kind', 'narrativeId', 'year', 'title', 'body'],
  ),
  obj({ kind: { const: 'remove_narrative' }, narrativeId: idSchema }, ['kind', 'narrativeId']),
];

export const guardianshipProposalSchema = fromJsonSchema<GuardianshipProposal>(
  obj(
    {
      reason: str(1000),
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_GUARDIANSHIP_OPERATIONS,
        items: { oneOf: operations },
      },
    },
    ['reason', 'operations'],
  ),
);
