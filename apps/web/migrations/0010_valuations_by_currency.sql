-- Snímek hodnoty investičního účtu může mít víc měn (Amundi: fondy v CZK a v USD), proto je
-- jednoznačnost i podle měny. SQLite neumí změnit UNIQUE, tabulky se přestaví i s daty.
CREATE TABLE valuations_v2 (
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
  UNIQUE (tenant_id, account_id, as_of, source, currency),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES statements (tenant_id, id)
);
INSERT INTO valuations_v2 (id, tenant_id, account_id, as_of, value, currency, cash, costs, source,
  statement_id, change_set_id, created_at)
SELECT id, tenant_id, account_id, as_of, value, currency, cash, costs, source,
  statement_id, change_set_id, created_at
FROM valuations;

CREATE TABLE valuation_holdings_v2 (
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
  FOREIGN KEY (tenant_id, valuation_id) REFERENCES valuations_v2 (tenant_id, id) ON DELETE CASCADE
);
INSERT INTO valuation_holdings_v2 SELECT tenant_id, valuation_id, position, name, isin, units,
  price, price_date, value FROM valuation_holdings;

DROP TABLE valuation_holdings;
DROP TABLE valuations;
ALTER TABLE valuations_v2 RENAME TO valuations;
ALTER TABLE valuation_holdings_v2 RENAME TO valuation_holdings;
