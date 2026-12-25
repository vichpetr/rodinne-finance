-- RFIN-96: ticker produktu, rozpis titulů snímku a zdroj doplněných kusů a cen. RFIN-97: sledované investiční
-- možnosti mimo portfolio. Neznámý údaj je NULL, ne nula; kontrakt v docs/investments.md.
ALTER TABLE investment_products ADD COLUMN ticker TEXT CHECK (ticker IS NULL OR length(ticker) BETWEEN 1 AND 40);
ALTER TABLE valuations ADD COLUMN positions TEXT CHECK (positions IS NULL OR (product_id IS NOT NULL AND json_valid(positions)
  AND json_type(positions) = 'array' AND json_array_length(positions) BETWEEN 1 AND 100));
ALTER TABLE valuations ADD COLUMN detail_source TEXT CHECK (detail_source IS NULL OR product_id IS NOT NULL);

CREATE TABLE investment_candidates (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 1000),
  asset_type TEXT NOT NULL CHECK (asset_type IN ('fund', 'etf', 'stock', 'bond', 'metal', 'other')),
  isin TEXT CHECK (isin IS NULL OR length(isin) = 12),
  ticker TEXT CHECK (ticker IS NULL OR length(ticker) BETWEEN 1 AND 40),
  exchange TEXT,
  region TEXT,
  focus TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  ter TEXT,
  dividend_policy TEXT CHECK (dividend_policy IS NULL OR dividend_policy IN ('accumulating', 'distributing', 'none')),
  fund_size_millions TEXT,
  fund_size_currency TEXT CHECK (fund_size_millions IS NULL OR length(fund_size_currency) = 3),
  risk_class INTEGER CHECK (risk_class IS NULL OR (typeof(risk_class) = 'integer' AND risk_class BETWEEN 1 AND 7)),
  -- Výkonnost v procentech: 1 rok kumulativně, 3 a 5 let ročně (p. a.), vždy k perf_as_of.
  perf_1y TEXT,
  perf_3y TEXT,
  perf_5y TEXT,
  perf_as_of TEXT CHECK (perf_as_of IS NOT NULL OR (perf_1y IS NULL AND perf_3y IS NULL AND perf_5y IS NULL)),
  status TEXT NOT NULL CHECK (status IN ('watch', 'rejected', 'bought')),
  note TEXT,
  source_ref TEXT NOT NULL,
  source_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX investment_candidate_isin ON investment_candidates (tenant_id, isin, currency) WHERE isin IS NOT NULL;

CREATE TABLE investment_candidate_quotes (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  price TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  source_ref TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, candidate_id, as_of, currency),
  FOREIGN KEY (tenant_id, candidate_id) REFERENCES investment_candidates (tenant_id, id)
);
