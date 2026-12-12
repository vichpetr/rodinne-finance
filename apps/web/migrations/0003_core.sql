-- Základní datový model (RFIN-6). Částky jsou v haléřích (INTEGER), data jako ISO-8601 text.
-- Každá tabulka s daty rodiny má tenant_id; vazby uvnitř rodiny jsou složené cizí klíče
-- (tenant_id, id), takže databáze sama nedovolí odkaz do cizí rodiny.

CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'household' CHECK (kind IN ('household', 'guardianship')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- modules: JSON pole modulů pro roli host; NULL = všechny moduly.
CREATE TABLE memberships (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'guest')),
  modules TEXT CHECK (modules IS NULL OR json_valid(modules)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX memberships_user_id ON memberships (user_id);

CREATE TABLE persons (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, id)
);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  bank_code TEXT,
  number TEXT,
  iban TEXT,
  kind TEXT NOT NULL DEFAULT 'current'
    CHECK (kind IN ('current', 'savings', 'credit_card', 'investment', 'loan', 'cash', 'other')),
  currency TEXT NOT NULL DEFAULT 'CZK',
  owner_person_id TEXT,
  tracked INTEGER NOT NULL DEFAULT 1 CHECK (tracked IN (0, 1)),
  opened_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, bank_code, number),
  FOREIGN KEY (tenant_id, owner_person_id) REFERENCES persons (tenant_id, id)
);

CREATE TABLE statements (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  account_id TEXT,
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('email', 'upload', 'mcp')),
  format TEXT,
  period_from TEXT,
  period_to TEXT,
  opening_balance INTEGER,
  closing_balance INTEGER,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'parsed', 'needs_review', 'imported', 'failed', 'quarantined')),
  error TEXT,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  processed_at TEXT,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, sha256),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);
CREATE INDEX statements_status ON statements (tenant_id, status);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  parent_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('income', 'expense', 'transfer', 'investment')),
  sort INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, parent_id, name),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES categories (tenant_id, id)
);

-- conditions/actions: JSON (protistrana, protiúčet, VS, klíčové slovo, rozsah částky, účet →
-- kategorie, typ, osoba, pravidelnost).
CREATE TABLE rules (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  conditions TEXT NOT NULL CHECK (json_valid(conditions)),
  actions TEXT NOT NULL CHECK (json_valid(actions)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  hits INTEGER NOT NULL DEFAULT 0,
  last_matched_at TEXT,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, id)
);
CREATE INDEX rules_priority ON rules (tenant_id, enabled, priority);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  statement_id TEXT,
  bank_tx_id TEXT,
  dedup_key TEXT NOT NULL,
  booked_at TEXT NOT NULL,
  value_at TEXT,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CZK',
  amount_czk INTEGER,
  counterparty_name TEXT,
  counterparty_account TEXT,
  vs TEXT,
  ks TEXT,
  ss TEXT,
  message TEXT,
  raw TEXT CHECK (raw IS NULL OR json_valid(raw)),
  category_id TEXT,
  type TEXT CHECK (
    type IN ('income', 'expense', 'internal_transfer', 'investment', 'extraordinary', 'tenant_transfer')
  ),
  person_id TEXT,
  recurrence TEXT CHECK (
    recurrence IN ('one_off', 'monthly', 'quarterly', 'yearly', 'irregular')
  ),
  pair_id TEXT,
  rule_id TEXT,
  classified_by TEXT CHECK (classified_by IN ('rule', 'user', 'mcp', 'import')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, dedup_key),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES statements (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES persons (tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES rules (tenant_id, id)
);
CREATE INDEX transactions_booked ON transactions (tenant_id, booked_at);
CREATE INDEX transactions_account ON transactions (tenant_id, account_id, booked_at);
CREATE INDEX transactions_category ON transactions (tenant_id, category_id);
CREATE INDEX transactions_unclassified ON transactions (tenant_id) WHERE category_id IS NULL;
CREATE INDEX transactions_pair ON transactions (pair_id) WHERE pair_id IS NOT NULL;

CREATE TABLE cash_entries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  occurred_at TEXT NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CZK',
  person_id TEXT,
  category_id TEXT,
  note TEXT,
  withdrawal_transaction_id TEXT,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (tenant_id, person_id) REFERENCES persons (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id),
  FOREIGN KEY (tenant_id, withdrawal_transaction_id) REFERENCES transactions (tenant_id, id)
);
CREATE INDEX cash_entries_occurred ON cash_entries (tenant_id, occurred_at);

CREATE TABLE rule_suggestions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  conditions TEXT NOT NULL CHECK (json_valid(conditions)),
  actions TEXT NOT NULL CHECK (json_valid(actions)),
  origin_transaction_id TEXT,
  confirmations INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  rule_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (tenant_id, origin_transaction_id) REFERENCES transactions (tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES rules (tenant_id, id)
);
CREATE INDEX rule_suggestions_status ON rule_suggestions (tenant_id, status);

CREATE TABLE change_sets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  author_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('ui', 'mcp', 'import', 'system')),
  description TEXT,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'applied', 'rejected', 'reverted')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  applied_at TEXT,
  reverted_at TEXT,
  UNIQUE (tenant_id, id)
);
CREATE INDEX change_sets_status ON change_sets (tenant_id, status);

-- Jen přidávání; řádky se nemění ani nemažou (kromě smazání celé rodiny).
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  change_set_id TEXT,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('ui', 'mcp', 'import', 'system')),
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('insert', 'update', 'delete')),
  before TEXT CHECK (before IS NULL OR json_valid(before)),
  after TEXT CHECK (after IS NULL OR json_valid(after)),
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (tenant_id, change_set_id) REFERENCES change_sets (tenant_id, id)
);
CREATE INDEX audit_log_entity ON audit_log (tenant_id, entity, entity_id);
CREATE INDEX audit_log_change_set ON audit_log (change_set_id) WHERE change_set_id IS NOT NULL;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
