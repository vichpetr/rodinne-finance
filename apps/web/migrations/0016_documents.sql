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
  mime TEXT CHECK(mime IN ('application/pdf','image/png')),
  document_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(tenant_id,id), UNIQUE(tenant_id,user_id,client_id)
);
CREATE INDEX document_uploads_quota ON document_uploads(tenant_id,user_id,created_at);
CREATE TRIGGER document_upload_quota BEFORE INSERT ON document_uploads BEGIN
  SELECT CASE WHEN (SELECT count(*) FROM document_uploads WHERE tenant_id=NEW.tenant_id AND user_id=NEW.user_id AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))>=10 THEN RAISE(ABORT,'document upload quota') END;
END;
CREATE TABLE document_parts (
  tenant_id TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  part INTEGER NOT NULL CHECK(typeof(part)='integer' AND part BETWEEN 0 AND 39),
  hash TEXT NOT NULL CHECK(length(hash)=64),
  size INTEGER NOT NULL CHECK(typeof(size)='integer' AND size BETWEEN 1 AND 262144),
  PRIMARY KEY(tenant_id,upload_id,part),
  FOREIGN KEY(tenant_id,upload_id) REFERENCES document_uploads(tenant_id,id)
);
CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  upload_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  size INTEGER NOT NULL CHECK(typeof(size)='integer' AND size BETWEEN 1 AND 10485760),
  mime TEXT NOT NULL CHECK(mime IN ('application/pdf','image/png')),
  UNIQUE(tenant_id,id), UNIQUE(tenant_id,sha256),
  FOREIGN KEY(tenant_id,upload_id) REFERENCES document_uploads(tenant_id,id)
);
CREATE TRIGGER document_verified BEFORE INSERT ON documents BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM document_uploads u WHERE u.tenant_id=NEW.tenant_id AND u.id=NEW.upload_id AND u.state='verified' AND u.document_id=NEW.id AND u.expected_hash=NEW.sha256 AND u.size=NEW.size AND u.mime=NEW.mime AND u.name=NEW.name) THEN RAISE(ABORT,'document not verified') END;
END;
CREATE TRIGGER document_immutable BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT,'immutable document'); END;
CREATE TABLE document_links (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  document_id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  UNIQUE(tenant_id,id), UNIQUE(tenant_id,document_id,transaction_id),
  FOREIGN KEY(tenant_id,document_id) REFERENCES documents(tenant_id,id),
  FOREIGN KEY(tenant_id,transaction_id) REFERENCES transactions(tenant_id,id)
);
CREATE INDEX document_links_transaction ON document_links(tenant_id,transaction_id,active);
CREATE TABLE document_expectations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  transaction_id TEXT NOT NULL,
  expected INTEGER NOT NULL CHECK(expected IN (0,1)),
  note TEXT NOT NULL CHECK(length(note)<=1000),
  UNIQUE(tenant_id,id), UNIQUE(tenant_id,transaction_id),
  FOREIGN KEY(tenant_id,transaction_id) REFERENCES transactions(tenant_id,id)
);
CREATE TABLE document_grants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  connection_id TEXT,
  expires_at TEXT NOT NULL,
  FOREIGN KEY(tenant_id,link_id) REFERENCES document_links(tenant_id,id)
);
CREATE INDEX document_grants_link ON document_grants(tenant_id,link_id);
CREATE TRIGGER document_revoke_update AFTER UPDATE ON document_links BEGIN DELETE FROM document_grants WHERE tenant_id=OLD.tenant_id AND link_id=OLD.id; END;
CREATE TRIGGER document_revoke_delete BEFORE DELETE ON document_links BEGIN DELETE FROM document_grants WHERE tenant_id=OLD.tenant_id AND link_id=OLD.id; END;

CREATE TRIGGER document_grant_quota BEFORE INSERT ON document_grants BEGIN
  SELECT CASE WHEN (SELECT count(*) FROM document_grants WHERE tenant_id=NEW.tenant_id AND user_id=NEW.user_id AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))>=50 THEN RAISE(ABORT,'document grant quota') END;
END;
