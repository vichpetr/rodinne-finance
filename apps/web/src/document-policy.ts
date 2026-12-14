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
};
export function policyAllows(policy: string, entity: string): boolean {
  return policy === DOCUMENT_POLICY
    ? Object.hasOwn(DOCUMENT_ENTITIES, entity)
    : policy === 'mcp_classification_v1' && ['transactions', 'rules'].includes(entity);
}
