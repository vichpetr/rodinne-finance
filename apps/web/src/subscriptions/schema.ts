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
const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

export type SubscriptionOp =
  | {
      kind: 'set_subscription';
      subscriptionId: string;
      name: string;
      frequency: 'monthly' | 'quarterly' | 'yearly';
      validFrom: string;
      validTo?: string | null;
      payerPersonId?: string | null;
      accountId?: string | null;
      /** Jen z vlastnického UI: účet nebo karta v jiné spravované rodině. */
      sourceTenantId?: string | null;
      sourceAccountId?: string | null;
      counterpartyAccount?: string | null;
      counterpartyName?: string | null;
      vs?: string | null;
      note?: string | null;
    }
  | {
      kind: 'set_price';
      subscriptionId: string;
      priceId: string;
      validFrom: string;
      amountMinor: number;
      currency: string;
    }
  | { kind: 'remove_price'; priceId: string }
  | {
      kind: 'set_participant';
      participantId: string;
      subscriptionId: string;
      name: string;
      personId?: string | null;
      shareNumerator?: number;
      shareDenominator?: number;
      shareAmountMinor?: number;
      currency?: string;
      validFrom: string;
      validTo?: string | null;
      /** Identita účastníka v příchozích platbách (RFIN-33). */
      counterpartyAccount?: string | null;
      counterpartyName?: string | null;
      vs?: string | null;
    }
  | { kind: 'remove_participant'; participantId: string }
  | {
      kind: 'set_status';
      subscriptionId: string;
      status: 'active' | 'paused' | 'ended';
      on: string;
    }
  | { kind: 'link_payment'; subscriptionId: string; transactionId: string; period: string }
  | { kind: 'unlink_payment'; paymentId: string }
  | { kind: 'remove_subscription'; subscriptionId: string }
  | { kind: 'link_participant_payment'; participantId: string; transactionId: string }
  | { kind: 'unlink_participant_payment'; participantPaymentId: string };
export type SubscriptionInput = { reason: string; operations: SubscriptionOp[] };

export const MAX_INPUT_OPERATIONS = 50;

const operations: JsonSchemaType[] = [
  obj(
    {
      kind: { const: 'set_subscription' },
      subscriptionId: idSchema,
      name: str(),
      frequency: { type: 'string', enum: ['monthly', 'quarterly', 'yearly'] },
      validFrom: dateSchema,
      validTo: nullable(dateSchema),
      payerPersonId: nullable(idSchema),
      accountId: nullable(idSchema),
      counterpartyAccount: nullable(str(100)),
      counterpartyName: nullable(str()),
      vs: nullable({ type: 'string', pattern: '^[0-9]{1,10}$' }),
      note: nullable(str(1000)),
    },
    ['kind', 'subscriptionId', 'name', 'frequency', 'validFrom'],
  ),
  obj(
    {
      kind: { const: 'set_price' },
      subscriptionId: idSchema,
      priceId: idSchema,
      validFrom: dateSchema,
      amountMinor: positive,
      currency,
    },
    ['kind', 'subscriptionId', 'priceId', 'validFrom', 'amountMinor', 'currency'],
  ),
  obj({ kind: { const: 'remove_price' }, priceId: idSchema }, ['kind', 'priceId']),
  obj(
    {
      kind: { const: 'set_participant' },
      participantId: idSchema,
      subscriptionId: idSchema,
      name: str(),
      personId: nullable(idSchema),
      shareNumerator: { type: 'integer', minimum: 1, maximum: 1000000 },
      shareDenominator: { type: 'integer', minimum: 1, maximum: 1000000 },
      shareAmountMinor: positive,
      currency,
      validFrom: dateSchema,
      validTo: nullable(dateSchema),
      counterpartyAccount: nullable(str(100)),
      counterpartyName: nullable(str()),
      vs: nullable({ type: 'string', pattern: '^[0-9]{1,10}$' }),
    },
    ['kind', 'participantId', 'subscriptionId', 'name', 'validFrom'],
  ),
  obj({ kind: { const: 'remove_participant' }, participantId: idSchema }, [
    'kind',
    'participantId',
  ]),
  obj(
    {
      kind: { const: 'set_status' },
      subscriptionId: idSchema,
      status: { type: 'string', enum: ['active', 'paused', 'ended'] },
      on: dateSchema,
    },
    ['kind', 'subscriptionId', 'status', 'on'],
  ),
  obj(
    {
      kind: { const: 'link_payment' },
      subscriptionId: idSchema,
      transactionId: idSchema,
      period: dateSchema,
    },
    ['kind', 'subscriptionId', 'transactionId', 'period'],
  ),
  obj({ kind: { const: 'unlink_payment' }, paymentId: idSchema }, ['kind', 'paymentId']),
  obj({ kind: { const: 'remove_subscription' }, subscriptionId: idSchema }, [
    'kind',
    'subscriptionId',
  ]),
  obj(
    {
      kind: { const: 'link_participant_payment' },
      participantId: idSchema,
      transactionId: idSchema,
    },
    ['kind', 'participantId', 'transactionId'],
  ),
  obj({ kind: { const: 'unlink_participant_payment' }, participantPaymentId: idSchema }, [
    'kind',
    'participantPaymentId',
  ]),
];

export const subscriptionProposalSchema = fromJsonSchema<SubscriptionInput>(
  obj(
    {
      reason: str(1000),
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_INPUT_OPERATIONS,
        items: { oneOf: operations },
      },
    },
    ['reason', 'operations'],
  ),
);
