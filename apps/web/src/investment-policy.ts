import { CATALOG_ENTITIES, CATALOG_POLICY } from './catalog/policy';
import { DOCUMENT_ENTITIES, DOCUMENT_POLICY } from './document-policy';
import { NETWORTH_ENTITIES, NETWORTH_POLICY } from './networth/policy';
import { CONTRACT_ENTITIES, CONTRACTS_POLICY } from './contracts/policy';
import { GUARDIANSHIP_ENTITIES, GUARDIANSHIP_POLICY } from './guardianship/policy';
import { SUBSCRIPTION_ENTITIES, SUBSCRIPTION_POLICY } from './subscriptions/policy';
export const INVESTMENT_POLICY = 'mcp_investments_v1' as const;
export const INVESTMENT_ENTITIES = {
  investment_products: {
    module: 'investments' as const,
    columns: [
      'name',
      'platform',
      'asset_type',
      'person_id',
      'currency',
      'isin',
      'account_id',
      'aliases',
      'closed_at',
    ],
  },
  valuations: {
    module: 'investments' as const,
    columns: [
      'account_id',
      'product_id',
      'as_of',
      'value',
      'currency',
      'cash',
      'costs',
      'source',
      'statement_id',
      'source_date',
      'source_ref',
      'source_key',
      'verification',
      'verified_on',
      'quantity',
      'price',
      'price_currency',
      'unit',
      'state',
      'selected',
      'resolved_sources',
    ],
  },
  investment_flows: {
    module: 'investments' as const,
    columns: [
      'occurred_at',
      'currency',
      'amount',
      'transaction_id',
      'pair_transaction_id',
      'pair_amount',
      'pair_currency',
      'pair_occurred_at',
      'source_ref',
      'source_key',
      'source_date',
      'verification',
      'verified_on',
      'allocations',
      'evidence_state',
      'fx_evidence',
      'insurance_evidence',
    ],
  },
  investment_mapping_rules: {
    module: 'investments' as const,
    columns: [
      'product_id',
      'account_id',
      'counterparty_account',
      'vs',
      'direction',
      'valid_from',
      'valid_to',
      'recurrence',
      'enabled',
    ],
  },
  investment_plans: {
    module: 'investments' as const,
    columns: [
      'product_id',
      'amount',
      'currency',
      'starts_on',
      'ends_on',
      'recurrence',
      'source_ref',
      'enabled',
    ],
  },
};
export const CHANGE_POLICIES = {
  mcp_classification_v1: { module: 'transactions' as const, entities: ['transactions', 'rules'] },
  [DOCUMENT_POLICY]: { module: 'documents' as const, entities: Object.keys(DOCUMENT_ENTITIES) },
  [INVESTMENT_POLICY]: {
    module: 'investments' as const,
    entities: Object.keys(INVESTMENT_ENTITIES),
  },
  [SUBSCRIPTION_POLICY]: {
    module: 'subscriptions' as const,
    entities: Object.keys(SUBSCRIPTION_ENTITIES),
  },
  [CATALOG_POLICY]: {
    module: 'transactions' as const,
    entities: [...CATALOG_ENTITIES] as string[],
  },
  [NETWORTH_POLICY]: {
    module: 'networth' as const,
    entities: Object.keys(NETWORTH_ENTITIES),
  },
  [CONTRACTS_POLICY]: {
    module: 'contracts' as const,
    entities: Object.keys(CONTRACT_ENTITIES),
  },
  [GUARDIANSHIP_POLICY]: {
    module: 'transactions' as const,
    entities: Object.keys(GUARDIANSHIP_ENTITIES),
  },
};
export type ChangePolicy = keyof typeof CHANGE_POLICIES;
