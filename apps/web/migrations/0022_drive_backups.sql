-- Týdenní šifrovaná záloha rodiny na Google Disk vlastníka (RFIN-9).
-- Refresh token je šifrovaný AES-GCM klíčem DRIVE_TOKEN_KEY (secret Workeru) s tenant_id jako AAD.
-- NULL token = nepřipojeno (např. po invalid_grant); veřejný klíč a stav posledního běhu zůstávají.
-- Soukromý klíč k zálohám aplikace nikdy neukládá. google_account je `sub` Google účtu, který token vydal:
-- odvolání u Googlu ruší autorizaci celého účtu, takže se volá jen u jeho posledního připojení.
CREATE TABLE drive_backups (
  tenant_id TEXT NOT NULL PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  connected_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  connected_at TEXT,
  google_account TEXT,
  refresh_token_iv TEXT,
  refresh_token_enc TEXT,
  folder_id TEXT,
  public_key TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  key_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_file_id TEXT,
  last_file_name TEXT,
  last_size INTEGER,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  CHECK ((refresh_token_iv IS NULL) = (refresh_token_enc IS NULL))
);
