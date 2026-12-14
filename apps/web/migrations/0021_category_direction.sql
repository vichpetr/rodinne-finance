-- Použitelnost kategorie podle znaménka částky (RFIN-52). Expand bez backfillu: 'both' nic neomezí,
-- skutečné nastavení dělá vlastník auditovanou sadou změn.
ALTER TABLE categories ADD COLUMN direction TEXT NOT NULL DEFAULT 'both' CHECK (direction IN ('income', 'expense', 'both'));
