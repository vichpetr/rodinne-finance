-- Hesla k zamčeným PDF výpisům (ČSOB, Amundi…). Uložená šifrovaně AES-GCM klíčem PDF_PASSWORD_KEY
-- (secret Workeru), tenant_id je součástí ověřovaných dat, takže šifrovaný text nejde přenést do jiné rodiny.
CREATE TABLE pdf_passwords (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, id)
);
CREATE INDEX pdf_passwords_tenant ON pdf_passwords (tenant_id);
