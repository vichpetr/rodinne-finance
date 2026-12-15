export const CONTRACTS_POLICY = 'mcp_contracts_v1' as const;
export const CONTRACT_ENTITIES = {
  // Smlouva se nemaže (konec je valid_to); smazání vzniká jen vrácením založení.
  contracts: {
    module: 'contracts' as const,
    columns: [
      'name',
      'kind',
      'provider',
      'contract_identifier',
      'person_id',
      'currency',
      'payment_frequency',
      'payment_anchor_on',
      'payment_counterparty_account',
      'payment_counterparty_name',
      'payment_vs',
      'valid_from',
      'valid_to',
      'term_kind',
      'period_months',
      'anniversary_on',
      'notice_value',
      'notice_unit',
      'source_ref',
      'document_id',
      'note',
    ],
  },
  contract_amounts: {
    module: 'contracts' as const,
    columns: ['contract_id', 'valid_from', 'amount', 'source_ref', 'document_id'],
  },
  contract_deadlines: {
    module: 'contracts' as const,
    columns: ['contract_id', 'term_end_on', 'notice_deadline_on', 'source_ref', 'document_id'],
  },
  contract_payments: {
    module: 'contracts' as const,
    columns: ['contract_id', 'due_on', 'transaction_id', 'account_id', 'paid_on', 'amount'],
    actions: ['insert', 'delete'] as const,
  },
};
