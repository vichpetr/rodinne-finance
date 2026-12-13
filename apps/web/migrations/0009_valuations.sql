-- RFIN-30: hodnota investičních účtů k datu (snímky). Zatím z výpisů investičních společností,
-- později i ručně nebo přes MCP. Částky v haléřích v měně účtu.
CREATE TABLE valuations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  value INTEGER NOT NULL,
  currency TEXT NOT NULL,
  cash INTEGER,
  costs INTEGER,
  source TEXT NOT NULL CHECK (source IN ('statement', 'manual', 'mcp')),
  statement_id TEXT,
  change_set_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, account_id, as_of, source),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES statements (tenant_id, id)
);

CREATE TABLE valuation_holdings (
  tenant_id TEXT NOT NULL,
  valuation_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  isin TEXT,
  units TEXT,
  price TEXT,
  price_date TEXT,
  value INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, valuation_id, position),
  FOREIGN KEY (tenant_id, valuation_id) REFERENCES valuations (tenant_id, id) ON DELETE CASCADE
);
