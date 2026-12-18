-- RFIN-76: originály dokladů v týdenní šifrované záloze rodiny na Google Disk. Jen provozní stav kopií
-- (který originál už leží v které složce a pod kterým klíčem), ne data rodiny; nový klíč nebo nová složka
-- znamenají nové kopie. Soubory na Disku se nikdy nemažou.
CREATE TABLE drive_document_copies (
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  folder_id TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  file_id TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (typeof(size) = 'integer' AND size > 0),
  copied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, folder_id, key_fingerprint, sha256)
);
