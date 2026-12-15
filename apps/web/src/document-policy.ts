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
  // Rozhodnutí o párování (RFIN-36); zdroj a údaje příjmu se sadou nemění.
  document_intakes: {
    module: 'documents' as const,
    columns: ['status', 'decision_note'],
    actions: ['update'] as const,
  },
};
