-- RFIN-81: šablona rozdělení může mít pravidlo, podle kterého noční údržba navrhne rozpad platby (např. předpis záloh SVJ).
-- match_account = protiúčet v normalizovaném tvaru (normAccount), match_vs = variabilní symbol bez úvodních nul.
-- Hodnoty patří jen do D1 (nastavuje vlastník sadou změn), nikdy do kódu.
ALTER TABLE split_templates ADD COLUMN match_account TEXT CHECK (match_account IS NULL OR length(match_account) BETWEEN 1 AND 60);
ALTER TABLE split_templates ADD COLUMN match_vs TEXT CHECK (
  match_vs IS NULL OR (length(match_vs) BETWEEN 1 AND 10 AND match_vs NOT GLOB '*[^0-9]*' AND match_vs NOT GLOB '0*')
);

-- Pohyb, ke kterému už automatika návrh vytvořila; podruhé se nenavrhuje (ani po zamítnutí návrhu). Jen provozní záznam bez obchodních dat; rozpad sám vzniká až schválenou sadou.
CREATE TABLE split_rule_proposals (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  transaction_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  change_set_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, transaction_id)
);
