-- RFIN-75: fotky účtenek. Originál smí být i JPEG; CHECK v SQLite nejde změnit, obě tabulky se přestaví i s daty.
-- Na řádky odkazují další tabulky (části, vazby, příjem e-mailem, úvěry, smlouvy, opatrovnictví). defer_foreign_keys
-- odloží kontrolu do konce migrace; DROP je dočasně osiří a vložení řádků do nové tabulky téhož jména je zase spáruje.
-- Proto se data nejdřív odloží stranou a vracejí se až do nové tabulky s konečným jménem (bez přejmenování).
PRAGMA defer_foreign_keys = ON;

CREATE TABLE document_uploads_hold AS SELECT * FROM document_uploads;
CREATE TABLE documents_hold AS SELECT * FROM documents;
DROP TABLE documents;
DROP TABLE document_uploads;

CREATE TABLE document_uploads (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
  expected_hash TEXT NOT NULL CHECK(length(expected_hash)=64),
  size INTEGER NOT NULL CHECK(typeof(size)='integer' AND size BETWEEN 1 AND 10485760),
  next_part INTEGER NOT NULL DEFAULT 0 CHECK(next_part BETWEEN 0 AND 40),
  state TEXT NOT NULL DEFAULT 'uploading' CHECK(state IN ('uploading','finalizing','verified')),
  lease TEXT,
  lease_until TEXT,
  mime TEXT CHECK(mime IN ('application/pdf','image/png','image/jpeg')),
  document_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'email')),
  UNIQUE(tenant_id,id), UNIQUE(tenant_id,user_id,client_id)
);
INSERT INTO document_uploads (id, tenant_id, user_id, connection_id, client_id, name, expected_hash, size,
  next_part, state, lease, lease_until, mime, document_id, expires_at, created_at, origin)
SELECT id, tenant_id, user_id, connection_id, client_id, name, expected_hash, size,
  next_part, state, lease, lease_until, mime, document_id, expires_at, created_at, origin
FROM document_uploads_hold;

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  upload_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  size INTEGER NOT NULL CHECK(typeof(size)='integer' AND size BETWEEN 1 AND 10485760),
  mime TEXT NOT NULL CHECK(mime IN ('application/pdf','image/png','image/jpeg')),
  UNIQUE(tenant_id,id), UNIQUE(tenant_id,sha256),
  FOREIGN KEY(tenant_id,upload_id) REFERENCES document_uploads(tenant_id,id)
);
INSERT INTO documents (id, tenant_id, upload_id, name, sha256, size, mime)
SELECT id, tenant_id, upload_id, name, sha256, size, mime FROM documents_hold;

DROP TABLE documents_hold;
DROP TABLE document_uploads_hold;

CREATE INDEX document_uploads_quota ON document_uploads(tenant_id,user_id,created_at);
CREATE TRIGGER document_upload_quota BEFORE INSERT ON document_uploads WHEN NEW.origin = 'user' BEGIN
  SELECT CASE WHEN (SELECT count(*) FROM document_uploads WHERE tenant_id=NEW.tenant_id AND user_id=NEW.user_id AND origin='user' AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))>=10 THEN RAISE(ABORT,'document upload quota') END;
END;
CREATE TRIGGER document_email_upload BEFORE INSERT ON document_uploads WHEN NEW.origin = 'email' BEGIN
  SELECT CASE
    WHEN NEW.state <> 'verified' OR NEW.mime IS NULL OR NEW.document_id IS NULL OR NEW.connection_id IS NOT NULL
      THEN RAISE(ABORT, 'email document must be verified')
    WHEN (SELECT count(*) FROM document_uploads WHERE tenant_id=NEW.tenant_id AND origin='email' AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))>=100
      THEN RAISE(ABORT, 'document email quota')
  END;
END;
CREATE TRIGGER document_verified BEFORE INSERT ON documents BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM document_uploads u WHERE u.tenant_id=NEW.tenant_id AND u.id=NEW.upload_id AND u.state='verified' AND u.document_id=NEW.id AND u.expected_hash=NEW.sha256 AND u.size=NEW.size AND u.mime=NEW.mime AND u.name=NEW.name) THEN RAISE(ABORT,'document not verified') END;
END;
CREATE TRIGGER document_immutable BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT,'immutable document'); END;
