import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import { dateSchema, idSchema } from '../mcp/read-common';
import {
  CONTRACT_KINDS,
  FREQUENCIES,
  NOTICE_UNITS,
  TERM_KINDS,
  type ContractKind,
  type Frequency,
  type NoticeUnit,
  type TermKind,
} from './compute';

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

/** Limit jedné sady; hromadné párování ho nepřekročí (víc shod = další sada). */
export const MAX_CONTRACT_OPERATIONS = 20;

export type ContractOp =
  | {
      kind: 'set_contract';
      contractId: string;
      name: string;
      contractKind: ContractKind;
      provider: string;
      contractIdentifier?: string | null;
      personId?: string | null;
      currency: string;
      paymentFrequency?: Frequency | null;
      paymentAnchorOn?: string | null;
      paymentCounterpartyAccount?: string | null;
      paymentCounterpartyName?: string | null;
      paymentVs?: string | null;
      validFrom?: string | null;
      validTo?: string | null;
      termKind?: TermKind | null;
      periodMonths?: number | null;
      anniversaryOn?: string | null;
      noticeValue?: number | null;
      noticeUnit?: NoticeUnit | null;
      sourceRef: string;
      documentId?: string | null;
      note?: string | null;
    }
  | {
      kind: 'set_contract_amount';
      amountId: string;
      contractId: string;
      validFrom: string;
      amountMinor: number;
      sourceRef: string;
      documentId?: string | null;
    }
  | { kind: 'remove_contract_amount'; amountId: string }
  | {
      kind: 'set_contract_deadline';
      deadlineId: string;
      contractId: string;
      termEndOn: string;
      noticeDeadlineOn?: string | null;
      sourceRef: string;
      documentId?: string | null;
    }
  | { kind: 'remove_contract_deadline'; deadlineId: string }
  | {
      kind: 'link_contract_payment';
      paymentId: string;
      contractId: string;
      transactionId: string;
      dueOn: string;
    }
  | { kind: 'unlink_contract_payment'; paymentId: string };

export type ContractProposal = { reason: string; operations: ContractOp[] };

const operations: JsonSchemaType[] = [
  obj(
    {
      kind: { const: 'set_contract' },
      contractId: idSchema,
      name: str(),
      contractKind: { type: 'string', enum: [...CONTRACT_KINDS] },
      provider: str(),
      contractIdentifier: nullable(str(100)),
      personId: nullable(idSchema),
      currency,
      paymentFrequency: nullable({ type: 'string', enum: [...FREQUENCIES] }),
      paymentAnchorOn: nullable(dateSchema),
      paymentCounterpartyAccount: nullable(str(100)),
      paymentCounterpartyName: nullable(str()),
      paymentVs: nullable({ type: 'string', pattern: '^\\d{1,10}$' }),
      validFrom: nullable(dateSchema),
      validTo: nullable(dateSchema),
      termKind: nullable({ type: 'string', enum: [...TERM_KINDS] }),
      periodMonths: nullable({ type: 'integer', minimum: 1, maximum: 120 }),
      anniversaryOn: nullable(dateSchema),
      noticeValue: nullable({ type: 'integer', minimum: 1, maximum: 3650 }),
      noticeUnit: nullable({ type: 'string', enum: [...NOTICE_UNITS] }),
      sourceRef: str(500),
      documentId: nullable(idSchema),
      note: nullable(str(1000)),
    },
    ['kind', 'contractId', 'name', 'contractKind', 'provider', 'currency', 'sourceRef'],
  ),
  obj(
    {
      kind: { const: 'set_contract_amount' },
      amountId: idSchema,
      contractId: idSchema,
      validFrom: dateSchema,
      amountMinor: positive,
      sourceRef: str(500),
      documentId: nullable(idSchema),
    },
    ['kind', 'amountId', 'contractId', 'validFrom', 'amountMinor', 'sourceRef'],
  ),
  obj({ kind: { const: 'remove_contract_amount' }, amountId: idSchema }, ['kind', 'amountId']),
  obj(
    {
      kind: { const: 'set_contract_deadline' },
      deadlineId: idSchema,
      contractId: idSchema,
      termEndOn: dateSchema,
      noticeDeadlineOn: nullable(dateSchema),
      sourceRef: str(500),
      documentId: nullable(idSchema),
    },
    ['kind', 'deadlineId', 'contractId', 'termEndOn', 'sourceRef'],
  ),
  obj({ kind: { const: 'remove_contract_deadline' }, deadlineId: idSchema }, [
    'kind',
    'deadlineId',
  ]),
  obj(
    {
      kind: { const: 'link_contract_payment' },
      paymentId: idSchema,
      contractId: idSchema,
      transactionId: idSchema,
      dueOn: dateSchema,
    },
    ['kind', 'paymentId', 'contractId', 'transactionId', 'dueOn'],
  ),
  obj({ kind: { const: 'unlink_contract_payment' }, paymentId: idSchema }, ['kind', 'paymentId']),
];

export const contractProposalSchema = fromJsonSchema<ContractProposal>(
  obj(
    {
      reason: str(1000),
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CONTRACT_OPERATIONS,
        items: { oneOf: operations },
      },
    },
    ['reason', 'operations'],
  ),
);
