export const GUARDIANSHIP_POLICY = 'mcp_guardianship_v1' as const;
// Data opatrovnictví čte i zapisuje jen aktuální vlastník; modul transactions je jen rámec politiky.
export const GUARDIANSHIP_ENTITIES = {
  guardianship_settings: {
    module: 'transactions' as const,
    columns: ['enabled', 'ward_label', 'case_ref', 'note'],
  },
  guardianship_lines: {
    module: 'transactions' as const,
    columns: ['kind', 'name', 'sort', 'archived'],
  },
  guardianship_line_mappings: {
    module: 'transactions' as const,
    columns: ['line_id', 'category_id'],
  },
  guardianship_costs: {
    module: 'transactions' as const,
    columns: [
      'incurred_on',
      'purpose',
      'kind',
      'amount',
      'currency',
      'payer',
      'payer_person_id',
      'source_ref',
      'document_id',
      'line_id',
      'note',
    ],
  },
  guardianship_settlements: {
    module: 'transactions' as const,
    columns: ['transaction_id', 'account_id', 'paid_on', 'amount', 'currency', 'note'],
    actions: ['insert', 'delete'] as const,
  },
  guardianship_allocations: {
    module: 'transactions' as const,
    columns: ['settlement_id', 'cost_id', 'amount', 'currency'],
    actions: ['insert', 'delete'] as const,
  },
  guardianship_narratives: {
    module: 'transactions' as const,
    columns: ['year', 'title', 'body', 'sort'],
  },
};
