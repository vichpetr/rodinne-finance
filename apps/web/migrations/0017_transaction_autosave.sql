CREATE TABLE transaction_save_receipts (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  result TEXT NOT NULL CHECK(json_valid(result)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id, request_id)
);
CREATE INDEX transaction_save_receipts_age ON transaction_save_receipts(tenant_id, created_at);
CREATE TRIGGER transaction_save_receipts_quota BEFORE INSERT ON transaction_save_receipts
WHEN (SELECT count(*) FROM transaction_save_receipts WHERE tenant_id=NEW.tenant_id AND user_id=NEW.user_id)>=2000
BEGIN SELECT RAISE(ABORT, 'autosave quota'); END;
