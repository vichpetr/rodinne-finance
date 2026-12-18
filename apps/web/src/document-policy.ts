export const DOCUMENT_POLICY = 'mcp_documents_v1';
export const DOCUMENT_ENTITIES = {
  documents: {
    module: 'documents' as const,
    columns: ['upload_id', 'name', 'sha256', 'size', 'mime'],
    actions: ['insert', 'delete'] as const,
  },
  document_links: {
    module: 'documents' as const,
    columns: ['document_id', 'transaction_id', 'active'],
  },
  document_expectations: {
    module: 'documents' as const,
    columns: ['transaction_id', 'expected', 'note'],
  },
  // Položky dokladu (RFIN-77); kategorie položek přiřazuje až rozpad pohybu.
  document_items: {
    module: 'documents' as const,
    columns: [
      'document_id',
      'position',
      'name',
      'quantity',
      'unit',
      'total',
      'currency',
      'vat_rate',
      'vat_amount',
      'kind',
      'source',
    ],
  },
  // Záruky k dokladu nebo položce (RFIN-79).
  document_warranties: {
    module: 'documents' as const,
    columns: ['document_id', 'item_position', 'name', 'starts_on', 'ends_on', 'basis', 'note'],
  },
  // Daňové údaje dokladu pro podklad k DPH (RFIN-80); řádky jsou základ a daň po sazbách v Kč.
  document_tax: {
    module: 'documents' as const,
    columns: [
      'document_id',
      'direction',
      'regime',
      'counterparty_name',
      'counterparty_vat_id',
      'document_number',
      'taxable_on',
      'business_share',
      'note',
    ],
  },
  document_tax_lines: {
    module: 'documents' as const,
    columns: ['tax_id', 'position', 'rate', 'base', 'vat'],
  },
  // Rozhodnutí o párování (RFIN-36); zdroj a údaje příjmu se sadou nemění.
  document_intakes: {
    module: 'documents' as const,
    columns: ['status', 'decision_note'],
    actions: ['update'] as const,
  },
};
