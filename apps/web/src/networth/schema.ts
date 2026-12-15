import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import { dateSchema, idSchema } from '../mcp/read-common';

const str = (max = 200): JsonSchemaType => ({ type: 'string', minLength: 1, maxLength: max });
const nullable = (schema: JsonSchemaType): JsonSchemaType => ({
  anyOf: [schema, { type: 'null' }],
});
const obj = (
  properties: NonNullable<JsonSchemaType['properties']>,
  required: string[],
): JsonSchemaType => ({ type: 'object', additionalProperties: false, properties, required });
const currency = { type: 'string', enum: Intl.supportedValuesOf('currency') };
const minorAmount = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const verification = { type: 'string', enum: ['unverified', 'verified'] };

export const MAX_NETWORTH_OPERATIONS = 20;

export type NetWorthOp =
  | {
      kind: 'set_asset';
      assetId: string;
      name: string;
      assetKind: 'real_estate' | 'vehicle' | 'other';
      currency: string;
      ownerPersonId?: string | null;
      rentalPropertyId?: string | null;
      acquiredOn?: string | null;
      disposedOn?: string | null;
      note?: string | null;
      archived?: boolean;
    }
  | {
      kind: 'record_asset_value';
      valueId: string;
      assetId: string;
      asOf: string;
      valueMinor: number;
      sourceRef: string;
      sourceDate: string;
      verification: 'unverified' | 'verified';
      documentId?: string | null;
    }
  | { kind: 'remove_asset_value'; valueId: string }
  | {
      kind: 'set_loan';
      loanId: string;
      name: string;
      direction: 'liability' | 'receivable';
      counterparty: string;
      currency: string;
      personId?: string | null;
      accountId?: string | null;
      productId?: string | null;
      openedOn?: string | null;
      maturityOn?: string | null;
      fixationEndOn?: string | null;
      originalPrincipalMinor?: number | null;
      installmentMinor?: number | null;
      installmentDay?: number | null;
      installmentSource?: string | null;
      rentalPropertyId?: string | null;
      rentalShareNumerator?: number | null;
      rentalShareDenominator?: number | null;
      rentalShareEvidence?: string | null;
      note?: string | null;
      closedOn?: string | null;
    }
  | {
      kind: 'record_loan_balance';
      balanceId: string;
      loanId: string;
      asOf: string;
      principalMinor: number;
      sourceRef: string;
      sourceDate: string;
      verification: 'unverified' | 'verified';
      documentId?: string | null;
    }
  | { kind: 'remove_loan_balance'; balanceId: string }
  | {
      kind: 'set_loan_rate';
      rateId: string;
      loanId: string;
      validFrom: string;
      validTo?: string | null;
      ratePercent: string;
      sourceRef: string;
      documentId?: string | null;
    }
  | { kind: 'remove_loan_rate'; rateId: string }
  | {
      kind: 'record_loan_payment';
      paymentId: string;
      loanId: string;
      paymentKind: 'regular' | 'extra';
      transactionId?: string | null;
      paidOn?: string | null;
      amountMinor?: number | null;
      sourceRef?: string | null;
      principalMinor?: number | null;
      interestMinor?: number | null;
      feesMinor?: number | null;
      splitSourceRef?: string | null;
      documentId?: string | null;
    }
  | { kind: 'remove_loan_payment'; paymentId: string };

export type NetWorthProposal = { reason: string; operations: NetWorthOp[] };

const operations: JsonSchemaType[] = [
  obj(
    {
      kind: { const: 'set_asset' },
      assetId: idSchema,
      name: str(),
      assetKind: { type: 'string', enum: ['real_estate', 'vehicle', 'other'] },
      currency,
      ownerPersonId: nullable(idSchema),
      rentalPropertyId: nullable(idSchema),
      acquiredOn: nullable(dateSchema),
      disposedOn: nullable(dateSchema),
      note: nullable(str(1000)),
      archived: { type: 'boolean' },
    },
    ['kind', 'assetId', 'name', 'assetKind', 'currency'],
  ),
  obj(
    {
      kind: { const: 'record_asset_value' },
      valueId: idSchema,
      assetId: idSchema,
      asOf: dateSchema,
      valueMinor: minorAmount,
      sourceRef: str(500),
      sourceDate: dateSchema,
      verification,
      documentId: nullable(idSchema),
    },
    ['kind', 'valueId', 'assetId', 'asOf', 'valueMinor', 'sourceRef', 'sourceDate', 'verification'],
  ),
  obj({ kind: { const: 'remove_asset_value' }, valueId: idSchema }, ['kind', 'valueId']),
  obj(
    {
      kind: { const: 'set_loan' },
      loanId: idSchema,
      name: str(),
      direction: { type: 'string', enum: ['liability', 'receivable'] },
      counterparty: str(),
      currency,
      personId: nullable(idSchema),
      accountId: nullable(idSchema),
      productId: nullable(idSchema),
      openedOn: nullable(dateSchema),
      maturityOn: nullable(dateSchema),
      fixationEndOn: nullable(dateSchema),
      originalPrincipalMinor: nullable(positive),
      installmentMinor: nullable(positive),
      installmentDay: nullable({ type: 'integer', minimum: 1, maximum: 31 }),
      installmentSource: nullable(str(500)),
      rentalPropertyId: nullable(idSchema),
      rentalShareNumerator: nullable({ type: 'integer', minimum: 1, maximum: 1000000 }),
      rentalShareDenominator: nullable({ type: 'integer', minimum: 1, maximum: 1000000 }),
      rentalShareEvidence: nullable(str(500)),
      note: nullable(str(1000)),
      closedOn: nullable(dateSchema),
    },
    ['kind', 'loanId', 'name', 'direction', 'counterparty', 'currency'],
  ),
  obj(
    {
      kind: { const: 'record_loan_balance' },
      balanceId: idSchema,
      loanId: idSchema,
      asOf: dateSchema,
      principalMinor: minorAmount,
      sourceRef: str(500),
      sourceDate: dateSchema,
      verification,
      documentId: nullable(idSchema),
    },
    [
      'kind',
      'balanceId',
      'loanId',
      'asOf',
      'principalMinor',
      'sourceRef',
      'sourceDate',
      'verification',
    ],
  ),
  obj({ kind: { const: 'remove_loan_balance' }, balanceId: idSchema }, ['kind', 'balanceId']),
  obj(
    {
      kind: { const: 'set_loan_rate' },
      rateId: idSchema,
      loanId: idSchema,
      validFrom: dateSchema,
      validTo: nullable(dateSchema),
      ratePercent: { type: 'string', pattern: '^\\d{1,3}([.,]\\d{1,6})?$' },
      sourceRef: str(500),
      documentId: nullable(idSchema),
    },
    ['kind', 'rateId', 'loanId', 'validFrom', 'ratePercent', 'sourceRef'],
  ),
  obj({ kind: { const: 'remove_loan_rate' }, rateId: idSchema }, ['kind', 'rateId']),
  obj(
    {
      kind: { const: 'record_loan_payment' },
      paymentId: idSchema,
      loanId: idSchema,
      paymentKind: { type: 'string', enum: ['regular', 'extra'] },
      transactionId: nullable(idSchema),
      paidOn: nullable(dateSchema),
      amountMinor: nullable(positive),
      sourceRef: nullable(str(500)),
      principalMinor: nullable(minorAmount),
      interestMinor: nullable(minorAmount),
      feesMinor: nullable(minorAmount),
      splitSourceRef: nullable(str(500)),
      documentId: nullable(idSchema),
    },
    ['kind', 'paymentId', 'loanId', 'paymentKind'],
  ),
  obj({ kind: { const: 'remove_loan_payment' }, paymentId: idSchema }, ['kind', 'paymentId']),
];

export const netWorthProposalSchema = fromJsonSchema<NetWorthProposal>(
  obj(
    {
      reason: str(1000),
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_NETWORTH_OPERATIONS,
        items: { oneOf: operations },
      },
    },
    ['reason', 'operations'],
  ),
);
