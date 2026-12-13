-- Příjem výpisů e-mailem (RFIN-12): tajná adresa rodiny, povolení odesílatelé a evidence přijatých zpráv.
CREATE TABLE email_inboxes (
  tenant_id TEXT NOT NULL PRIMARY KEY REFERENCES tenants (id) ON DELETE CASCADE,
  local_part TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- pattern: celá adresa (jan@example.com) nebo doména (@example.com), malými písmeny.
CREATE TABLE email_senders (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  pattern TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, pattern)
);

CREATE TABLE inbound_emails (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  envelope_from TEXT NOT NULL,
  header_from TEXT,
  subject TEXT,
  status TEXT NOT NULL CHECK (status IN ('processed', 'sender_not_allowed', 'no_pdf', 'error')),
  attachments INTEGER NOT NULL DEFAULT 0,
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  snippet TEXT
);
CREATE INDEX inbound_emails_tenant ON inbound_emails (tenant_id, received_at);
