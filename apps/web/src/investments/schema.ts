import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import { dateSchema, idSchema } from '../mcp/read-common';

const str = { type: 'string', minLength: 1, maxLength: 1000 };
const money = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const positive = { ...money, minimum: 1 };
const currency = { type: 'string', enum: Intl.supportedValuesOf('currency') };
const nullable = (schema: JsonSchemaType): JsonSchemaType => ({
  anyOf: [schema, { type: 'null' }],
});
const obj = (
  properties: NonNullable<JsonSchemaType['properties']>,
  required: string[],
): JsonSchemaType => ({ type: 'object', additionalProperties: false, properties, required });
export const ASSET_TYPES = [
  'fund',
  'stock',
  'bond',
  'metal',
  'savings',
  'insurance',
  'receivable',
  'other',
] as const;
const status = { type: 'string', enum: ['unverified', 'verified', 'disputed'] };
const recurrence = { type: 'string', enum: ['one_off', 'monthly', 'quarterly', 'yearly'] };
export const FLOW_KINDS = [
  'principal_deposit',
  'principal_withdrawal',
  'dividend',
  'interest',
  'coupon',
  'reinvestment',
  'third_party',
  'fee',
  'tax',
  'insurance_risk',
  'internal_transfer',
  'purchase_within_account',
  'unresolved',
] as const;
export type Allocation = {
  productId: string;
  counterProductId?: string;
  counterAmountMinor?: number;
  counterCurrency?: string;
  amountMinor: number | null;
  bankAmountMinor?: number;
  currency?: string;
  fxSourceRef?: string;
  fxSourceDate?: string;
  kind: (typeof FLOW_KINDS)[number];
  planId?: string;
};
export type InvestmentInput = { reason: string; operations: Record<string, unknown>[] };
const ticker = { type: 'string', minLength: 1, maxLength: 40 };
const isin = { type: 'string', pattern: '^[A-Z]{2}[A-Z0-9]{9}[0-9]$' };
const positions = nullable({
  type: 'array',
  minItems: 1,
  maxItems: 100,
  items: obj(
    {
      name: { type: 'string', minLength: 1, maxLength: 200 },
      ticker: nullable(ticker),
      isin: nullable(isin),
      quantity: nullable(str),
      unit: nullable({ type: 'string', minLength: 1, maxLength: 40 }),
      price: nullable(str),
      priceCurrency: nullable(currency),
      valueMinor: nullable(money),
      currency: nullable(currency),
    },
    ['name'],
  ),
});
export const CANDIDATE_TYPES = ['fund', 'etf', 'stock', 'bond', 'metal', 'other'] as const;
export const CANDIDATE_STATUSES = ['watch', 'rejected', 'bought'] as const;
export const DIVIDEND_POLICIES = ['accumulating', 'distributing', 'none'] as const;
const shortText = (maxLength: number) => nullable({ type: 'string', minLength: 1, maxLength });
const signedPercent = nullable({ type: 'string', pattern: '^-?\\d{1,5}(\\.\\d{1,6})?$' });
const unsignedDecimal = nullable({ type: 'string', pattern: '^\\d{1,12}(\\.\\d{1,6})?$' });
const candidate = obj(
  {
    kind: { const: 'set_candidate' },
    candidateId: idSchema,
    name: { type: 'string', minLength: 1, maxLength: 200 },
    assetType: { type: 'string', enum: CANDIDATE_TYPES },
    isin: nullable(isin),
    ticker: nullable(ticker),
    exchange: shortText(100),
    region: shortText(100),
    focus: shortText(200),
    currency,
    ter: unsignedDecimal,
    dividendPolicy: nullable({ type: 'string', enum: DIVIDEND_POLICIES }),
    fundSizeMillions: unsignedDecimal,
    fundSizeCurrency: nullable(currency),
    riskClass: nullable({ type: 'integer', minimum: 1, maximum: 7 }),
    perf1y: signedPercent,
    perf3y: signedPercent,
    perf5y: signedPercent,
    perfAsOf: nullable(dateSchema),
    status: { type: 'string', enum: CANDIDATE_STATUSES },
    note: shortText(1000),
    sourceRef: str,
    sourceDate: dateSchema,
  },
  ['kind', 'candidateId', 'name', 'assetType', 'currency', 'status', 'sourceRef', 'sourceDate'],
);
const candidateQuote = obj(
  {
    kind: { const: 'record_candidate_quote' },
    candidateId: idSchema,
    asOf: dateSchema,
    price: str,
    currency,
    sourceRef: str,
    correction: { type: 'boolean' },
  },
  ['kind', 'candidateId', 'asOf', 'price', 'currency', 'sourceRef'],
);
const product = obj(
  {
    kind: { const: 'set_product' },
    productId: idSchema,
    name: str,
    platform: str,
    assetType: { type: 'string', enum: ASSET_TYPES },
    personId: idSchema,
    currency,
    isin: nullable(str),
    ticker: nullable(ticker),
    accountId: nullable(idSchema),
    closedAt: nullable(dateSchema),
    aliases: {
      type: 'array',
      maxItems: 10,
      items: obj({ name: str, from: dateSchema, to: nullable(dateSchema) }, ['name', 'from']),
    },
  },
  ['kind', 'productId', 'name', 'platform', 'assetType', 'personId', 'currency'],
);
const snapshot = obj(
  {
    kind: { const: 'record_snapshot' },
    productId: idSchema,
    asOf: dateSchema,
    currency,
    priceCurrency: nullable(currency),
    valueMinor: nullable(money),
    state: { type: 'string', enum: ['valid', 'missing', 'invalid', 'closed'] },
    sourceRef: str,
    sourceDate: dateSchema,
    origin: { type: 'string', enum: ['statement', 'manual', 'mcp', 'sheets'] },
    verification: status,
    verifiedOn: nullable(dateSchema),
    quantity: nullable(str),
    price: nullable(str),
    unit: nullable(str),
    positions,
  },
  [
    'kind',
    'productId',
    'asOf',
    'currency',
    'valueMinor',
    'state',
    'sourceRef',
    'sourceDate',
    'origin',
    'verification',
  ],
);
const flow = obj(
  {
    kind: { const: 'record_flow' },
    flowId: idSchema,
    occurredAt: dateSchema,
    currency,
    amountMinor: positive,
    transactionId: idSchema,
    pairTransactionId: idSchema,
    sourceRef: str,
    sourceDate: dateSchema,
    verification: status,
    verifiedOn: nullable(dateSchema),
    evidenceState: { type: 'string', enum: ['complete', 'incomplete'] },
    insuranceBreakdowns: {
      type: 'array',
      maxItems: 20,
      items: obj(
        {
          productId: idSchema,
          sourceRef: str,
          sourceDate: dateSchema,
          allInvestment: { const: true },
        },
        ['productId', 'sourceRef', 'sourceDate', 'allInvestment'],
      ),
    },
    fxEvidence: obj({ sourceRef: str, sourceDate: dateSchema }, ['sourceRef', 'sourceDate']),
    allocations: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: obj(
        {
          productId: idSchema,
          counterProductId: idSchema,
          counterAmountMinor: positive,
          counterCurrency: currency,
          amountMinor: nullable(positive),
          bankAmountMinor: positive,
          currency,
          fxSourceRef: str,
          fxSourceDate: dateSchema,
          kind: { type: 'string', enum: FLOW_KINDS },
          planId: idSchema,
        },
        ['productId', 'amountMinor', 'kind'],
      ),
    },
  },
  [
    'kind',
    'flowId',
    'occurredAt',
    'currency',
    'amountMinor',
    'sourceRef',
    'sourceDate',
    'verification',
    'evidenceState',
    'allocations',
  ],
);
const mapping = obj(
  {
    kind: { const: 'set_mapping' },
    mappingId: idSchema,
    productId: idSchema,
    accountId: idSchema,
    counterpartyAccount: str,
    vs: { type: 'string', maxLength: 100 },
    direction: { type: 'string', enum: ['in', 'out'] },
    validFrom: dateSchema,
    validTo: nullable(dateSchema),
    recurrence: { type: 'string', enum: [...recurrence.enum, 'irregular'] },
    enabled: { type: 'boolean' },
  },
  [
    'kind',
    'mappingId',
    'productId',
    'accountId',
    'counterpartyAccount',
    'vs',
    'direction',
    'validFrom',
    'recurrence',
    'enabled',
  ],
);
const plan = obj(
  {
    kind: { const: 'set_plan' },
    planId: idSchema,
    productId: idSchema,
    amountMinor: positive,
    currency,
    startsOn: dateSchema,
    endsOn: nullable(dateSchema),
    recurrence,
    sourceRef: str,
    enabled: { type: 'boolean' },
  },
  [
    'kind',
    'planId',
    'productId',
    'amountMinor',
    'currency',
    'startsOn',
    'recurrence',
    'sourceRef',
    'enabled',
  ],
);
export const FEE_TYPES = [
  'entry',
  'exit',
  'transaction',
  'management',
  'ongoing',
  'performance',
  'tax',
] as const;
export const COST_SOURCE_KINDS = ['statement', 'contract', 'kid', 'price_list', 'other'] as const;
export const CHARGE_METHODS = [
  'deducted_in_portfolio',
  'paid_outside',
  'included_in_price',
] as const;
const CALCULATION_BASES = [
  'invested_amount',
  'transaction_amount',
  'redemption_amount',
  'average_assets',
  'nav',
  'outperformance',
  'per_item',
  'other',
];
const decimalText = { type: 'string', minLength: 1, maxLength: 40, pattern: '^\\d+(\\.\\d+)?$' };
const costSource = {
  foundOn: dateSchema,
  sourceKind: { type: 'string', enum: COST_SOURCE_KINDS },
  sourceRef: str,
  sourceLocator: nullable({ type: 'string', minLength: 1, maxLength: 200 }),
  sourceDate: dateSchema,
  verification: status,
  verifiedOn: nullable(dateSchema),
  reviewNote: nullable(str),
  correction: { type: 'boolean' },
};
const feeRate = obj(
  {
    kind: { const: 'set_fee_rate' },
    rateId: idSchema,
    productId: idSchema,
    feeType: { type: 'string', enum: FEE_TYPES },
    valueState: { type: 'string', enum: ['known', 'unknown'] },
    percent: nullable(decimalText),
    amountMinor: nullable(money),
    currency: nullable(currency),
    calculationBase: nullable({ type: 'string', enum: CALCULATION_BASES }),
    frequency: nullable({
      type: 'string',
      enum: ['one_off', 'per_transaction', 'monthly', 'quarterly', 'yearly', 'continuous'],
    }),
    chargeMethod: nullable({ type: 'string', enum: CHARGE_METHODS }),
    discountPercent: nullable(decimalText),
    discountNote: nullable({ type: 'string', minLength: 1, maxLength: 500 }),
    validFrom: dateSchema,
    validTo: nullable(dateSchema),
    isin: nullable({ type: 'string', minLength: 1, maxLength: 40 }),
    shareClass: nullable({ type: 'string', minLength: 1, maxLength: 100 }),
    ...costSource,
  },
  [
    'kind',
    'rateId',
    'productId',
    'feeType',
    'valueState',
    'validFrom',
    'foundOn',
    'sourceKind',
    'sourceRef',
    'sourceDate',
    'verification',
  ],
);
const cost = obj(
  {
    kind: { const: 'record_cost' },
    costId: idSchema,
    productId: idSchema,
    feeType: { type: 'string', enum: [...FEE_TYPES, 'total'] },
    granularity: { type: 'string', enum: ['item', 'summary'] },
    certainty: { type: 'string', enum: ['actual', 'estimate', 'unknown'] },
    amountMinor: nullable(money),
    percent: nullable(decimalText),
    currency,
    calculationBase: nullable({ type: 'string', enum: CALCULATION_BASES }),
    chargeMethod: nullable({ type: 'string', enum: CHARGE_METHODS }),
    discountAmountMinor: nullable(money),
    periodFrom: dateSchema,
    periodTo: dateSchema,
    valuationId: nullable(idSchema),
    flowId: nullable(idSchema),
    ...costSource,
  },
  [
    'kind',
    'costId',
    'productId',
    'feeType',
    'granularity',
    'certainty',
    'currency',
    'periodFrom',
    'periodTo',
    'foundOn',
    'sourceKind',
    'sourceRef',
    'sourceDate',
    'verification',
  ],
);
export const investmentProposalSchema = fromJsonSchema<InvestmentInput>(
  obj(
    {
      reason: str,
      operations: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          oneOf: [
            product,
            obj({ kind: { const: 'remove_flow' }, flowId: idSchema }, ['kind', 'flowId']),
            snapshot,
            obj(
              {
                kind: { const: 'set_snapshot_detail' },
                valuationId: idSchema,
                quantity: nullable(str),
                unit: nullable(str),
                price: nullable(str),
                priceCurrency: nullable(currency),
                positions,
                sourceRef: str,
              },
              ['kind', 'valuationId', 'sourceRef'],
            ),
            candidate,
            candidateQuote,
            obj({ kind: { const: 'remove_candidate' }, candidateId: idSchema }, [
              'kind',
              'candidateId',
            ]),
            obj({ kind: { const: 'remove_candidate_quote' }, quoteId: idSchema }, [
              'kind',
              'quoteId',
            ]),
            flow,
            mapping,
            plan,
            feeRate,
            cost,
            obj({ kind: { const: 'remove_cost' }, costId: idSchema }, ['kind', 'costId']),
            obj({ kind: { const: 'remove_fee_rate' }, rateId: idSchema }, ['kind', 'rateId']),
            obj({ kind: { const: 'remove_snapshot' }, valuationId: idSchema }, [
              'kind',
              'valuationId',
            ]),
            obj({ kind: { const: 'remove_product' }, productId: idSchema }, ['kind', 'productId']),
            obj({ kind: { const: 'select_snapshot' }, valuationId: idSchema }, [
              'kind',
              'valuationId',
            ]),
            obj(
              {
                kind: { const: 'link_flow' },
                flowId: idSchema,
                transactionId: idSchema,
                pairTransactionId: idSchema,
              },
              ['kind', 'flowId', 'transactionId'],
            ),
          ],
        },
      },
    },
    ['reason', 'operations'],
  ),
);
