-- RFIN-41: doložené sazby nákladů a skutečné nákladové položky investičních produktů. Expand only, bez backfillu:
-- dvě nové prázdné tabulky, indexy a triggery. Zápisy jen schválenými sadami politiky mcp_investments_v1 (audit,
-- undo). Neznámá sazba či částka je NULL a value_state/certainty 'unknown', nikdy nula. Kontrakt v docs/investments.md.

-- Sazba z výpisu, smlouvy, KID nebo sazebníku. Změna sazby je nový řádek s valid_from; starý řádek se nepřepisuje.
CREATE TABLE investment_fee_rates (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  fee_type TEXT NOT NULL CHECK (fee_type IN ('entry', 'exit', 'transaction', 'management', 'ongoing', 'performance', 'tax')),
  value_state TEXT NOT NULL CHECK (value_state IN ('known', 'unknown')),
  -- Procenta jako přesný desetinný text („1.5“ = 1,5 %), nebo pevná částka v nejmenších jednotkách měny.
  percent TEXT CHECK (percent IS NULL OR (length(percent) BETWEEN 1 AND 40 AND percent NOT GLOB '*[^0-9.]*')),
  amount INTEGER CHECK (amount IS NULL OR (typeof(amount) = 'integer' AND amount >= 0 AND amount <= 9007199254740991)),
  currency TEXT CHECK (currency IS NULL OR (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]')),
  calculation_base TEXT CHECK (calculation_base IS NULL OR calculation_base IN
    ('invested_amount', 'transaction_amount', 'redemption_amount', 'average_assets', 'nav', 'outperformance', 'per_item', 'other')),
  frequency TEXT CHECK (frequency IS NULL OR frequency IN
    ('one_off', 'per_transaction', 'monthly', 'quarterly', 'yearly', 'continuous')),
  charge_method TEXT CHECK (charge_method IS NULL OR charge_method IN ('deducted_in_portfolio', 'paid_outside', 'included_in_price')),
  discount_percent TEXT CHECK (discount_percent IS NULL OR (length(discount_percent) BETWEEN 1 AND 40 AND discount_percent NOT GLOB '*[^0-9.]*')),
  discount_note TEXT CHECK (discount_note IS NULL OR length(discount_note) BETWEEN 1 AND 500),
  valid_from TEXT NOT NULL CHECK (valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  found_on TEXT NOT NULL CHECK (found_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('statement', 'contract', 'kid', 'price_list', 'other')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 1000),
  source_locator TEXT CHECK (source_locator IS NULL OR length(source_locator) BETWEEN 1 AND 200),
  source_date TEXT NOT NULL CHECK (source_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  isin TEXT CHECK (isin IS NULL OR length(isin) BETWEEN 1 AND 40),
  share_class TEXT CHECK (share_class IS NULL OR length(share_class) BETWEEN 1 AND 100),
  verification TEXT NOT NULL CHECK (verification IN ('unverified', 'verified', 'disputed')),
  verified_on TEXT CHECK (verification != 'verified' OR verified_on IS NOT NULL),
  -- Nejednoznačný vstup: záznam zůstává ke kontrole a do výpočtu nevstupuje.
  review_note TEXT CHECK (review_note IS NULL OR length(review_note) BETWEEN 1 AND 1000),
  source_key TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CHECK ((value_state = 'unknown' AND percent IS NULL AND amount IS NULL)
    OR (value_state = 'known' AND (percent IS NULL) != (amount IS NULL))),
  CHECK (amount IS NULL OR currency IS NOT NULL),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (source_kind != 'kid' OR isin IS NOT NULL),
  FOREIGN KEY (tenant_id, product_id) REFERENCES investment_products (tenant_id, id)
);
CREATE UNIQUE INDEX investment_fee_rate_source ON investment_fee_rates (tenant_id, source_key);
CREATE INDEX investment_fee_rate_product ON investment_fee_rates (tenant_id, product_id, fee_type, valid_from);

-- Skutečná, odhadnutá nebo neznámá nákladová položka (item) či souhrn za období (summary). Souhrn typu 'total'
-- pokrývá všechny náklady kromě daní. Vazba na účetní snímek (valuations.costs) nebo na tok je volitelná.
CREATE TABLE investment_costs (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  fee_type TEXT NOT NULL CHECK (fee_type IN ('entry', 'exit', 'transaction', 'management', 'ongoing', 'performance', 'tax', 'total')),
  granularity TEXT NOT NULL CHECK (granularity IN ('item', 'summary')),
  certainty TEXT NOT NULL CHECK (certainty IN ('actual', 'estimate', 'unknown')),
  amount INTEGER CHECK (amount IS NULL OR (typeof(amount) = 'integer' AND amount >= 0 AND amount <= 9007199254740991)),
  percent TEXT CHECK (percent IS NULL OR (length(percent) BETWEEN 1 AND 40 AND percent NOT GLOB '*[^0-9.]*')),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
  calculation_base TEXT CHECK (calculation_base IS NULL OR calculation_base IN
    ('invested_amount', 'transaction_amount', 'redemption_amount', 'average_assets', 'nav', 'outperformance', 'per_item', 'other')),
  charge_method TEXT CHECK (charge_method IS NULL OR charge_method IN ('deducted_in_portfolio', 'paid_outside', 'included_in_price')),
  discount_amount INTEGER CHECK (discount_amount IS NULL OR (typeof(discount_amount) = 'integer' AND discount_amount >= 0 AND discount_amount <= 9007199254740991)),
  period_from TEXT NOT NULL CHECK (period_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  period_to TEXT NOT NULL CHECK (period_to GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  found_on TEXT NOT NULL CHECK (found_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('statement', 'contract', 'kid', 'price_list', 'other')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 1000),
  source_locator TEXT CHECK (source_locator IS NULL OR length(source_locator) BETWEEN 1 AND 200),
  source_date TEXT NOT NULL CHECK (source_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  verification TEXT NOT NULL CHECK (verification IN ('unverified', 'verified', 'disputed')),
  verified_on TEXT CHECK (verification != 'verified' OR verified_on IS NOT NULL),
  valuation_id TEXT,
  flow_id TEXT,
  review_note TEXT CHECK (review_note IS NULL OR length(review_note) BETWEEN 1 AND 1000),
  source_key TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CHECK (period_to >= period_from),
  CHECK (fee_type != 'total' OR granularity = 'summary'),
  CHECK ((certainty = 'unknown' AND amount IS NULL AND percent IS NULL)
    OR (certainty != 'unknown' AND (amount IS NOT NULL OR percent IS NOT NULL))),
  CHECK (valuation_id IS NULL OR (granularity = 'summary' AND certainty = 'actual')),
  CHECK (flow_id IS NULL OR (granularity = 'item' AND certainty = 'actual')),
  FOREIGN KEY (tenant_id, product_id) REFERENCES investment_products (tenant_id, id),
  FOREIGN KEY (tenant_id, valuation_id) REFERENCES valuations (tenant_id, id),
  FOREIGN KEY (tenant_id, flow_id) REFERENCES investment_flows (tenant_id, id)
);
CREATE UNIQUE INDEX investment_cost_source ON investment_costs (tenant_id, source_key);
CREATE INDEX investment_cost_product ON investment_costs (tenant_id, product_id, period_to);
-- Souhrn nákladů účetního snímku smí nahradit jen jeden výslovný záznam, jinak by se započetl dvakrát.
CREATE UNIQUE INDEX investment_cost_valuation ON investment_costs (tenant_id, valuation_id) WHERE valuation_id IS NOT NULL;
-- Alokace toku nese nejvýš jeden náklad: poplatkové druhy sdílí alokaci 'fee', daň alokaci 'tax'.
CREATE UNIQUE INDEX investment_cost_flow ON investment_costs
  (tenant_id, flow_id, product_id, (CASE WHEN fee_type = 'tax' THEN 'tax' ELSE 'fee' END)) WHERE flow_id IS NOT NULL;

-- Souhrn účetního snímku nahradí jen celkový souhrn (total) produktu na stejném účtu, ve stejné měně a za celé
-- období výpisu (bez období výpisu k datu snímku); užší souhrn zůstává rozpisem.
CREATE TRIGGER investment_cost_valuation_insert BEFORE INSERT ON investment_costs WHEN NEW.valuation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM valuations v JOIN investment_products p ON p.tenant_id = v.tenant_id AND p.account_id = v.account_id
  WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.valuation_id AND v.product_id IS NULL AND v.costs IS NOT NULL
    AND v.currency = NEW.currency AND p.id = NEW.product_id AND NEW.fee_type = 'total'
    AND NEW.period_from = coalesce((SELECT CASE WHEN s.period_from IS NOT NULL AND s.period_to IS NOT NULL THEN s.period_from END FROM statements s
      WHERE s.tenant_id = v.tenant_id AND s.id = v.statement_id), v.as_of)
    AND NEW.period_to = coalesce((SELECT CASE WHEN s.period_from IS NOT NULL AND s.period_to IS NOT NULL THEN s.period_to END FROM statements s
      WHERE s.tenant_id = v.tenant_id AND s.id = v.statement_id), v.as_of))
BEGIN SELECT RAISE(ABORT, 'investment cost valuation mismatch'); END;
CREATE TRIGGER investment_cost_valuation_update BEFORE UPDATE OF valuation_id, product_id, currency, fee_type, period_from, period_to ON investment_costs
WHEN NEW.valuation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM valuations v JOIN investment_products p ON p.tenant_id = v.tenant_id AND p.account_id = v.account_id
  WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.valuation_id AND v.product_id IS NULL AND v.costs IS NOT NULL
    AND v.currency = NEW.currency AND p.id = NEW.product_id AND NEW.fee_type = 'total'
    AND NEW.period_from = coalesce((SELECT CASE WHEN s.period_from IS NOT NULL AND s.period_to IS NOT NULL THEN s.period_from END FROM statements s
      WHERE s.tenant_id = v.tenant_id AND s.id = v.statement_id), v.as_of)
    AND NEW.period_to = coalesce((SELECT CASE WHEN s.period_from IS NOT NULL AND s.period_to IS NOT NULL THEN s.period_to END FROM statements s
      WHERE s.tenant_id = v.tenant_id AND s.id = v.statement_id), v.as_of))
BEGIN SELECT RAISE(ABORT, 'investment cost valuation mismatch'); END;
-- Nákladová položka navázaná na tok musí přesně odpovídat jeho nákladové alokaci téhož produktu: druh, částka
-- i měna (alokace bez vlastní měny přebírá měnu toku). Hlídá se i při pozdějším přepisu toku.
CREATE TRIGGER investment_cost_flow_insert BEFORE INSERT ON investment_costs WHEN NEW.flow_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM investment_flows f, json_each(f.allocations) j
  WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.flow_id AND json_extract(j.value, '$.productId') = NEW.product_id
    AND json_extract(j.value, '$.kind') = CASE WHEN NEW.fee_type = 'tax' THEN 'tax' ELSE 'fee' END
    AND json_extract(j.value, '$.amountMinor') = NEW.amount
    AND coalesce(json_extract(j.value, '$.currency'), f.currency) = NEW.currency)
BEGIN SELECT RAISE(ABORT, 'investment cost flow mismatch'); END;
CREATE TRIGGER investment_cost_flow_update BEFORE UPDATE OF flow_id, product_id, fee_type, amount, currency ON investment_costs
WHEN NEW.flow_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM investment_flows f, json_each(f.allocations) j
  WHERE f.tenant_id = NEW.tenant_id AND f.id = NEW.flow_id AND json_extract(j.value, '$.productId') = NEW.product_id
    AND json_extract(j.value, '$.kind') = CASE WHEN NEW.fee_type = 'tax' THEN 'tax' ELSE 'fee' END
    AND json_extract(j.value, '$.amountMinor') = NEW.amount
    AND coalesce(json_extract(j.value, '$.currency'), f.currency) = NEW.currency)
BEGIN SELECT RAISE(ABORT, 'investment cost flow mismatch'); END;
CREATE TRIGGER investment_flow_cost_allocations BEFORE UPDATE OF allocations, currency ON investment_flows WHEN EXISTS (
  SELECT 1 FROM investment_costs c WHERE c.tenant_id = NEW.tenant_id AND c.flow_id = NEW.id AND NOT EXISTS (
    SELECT 1 FROM json_each(NEW.allocations) j WHERE json_extract(j.value, '$.productId') = c.product_id
      AND json_extract(j.value, '$.kind') = CASE WHEN c.fee_type = 'tax' THEN 'tax' ELSE 'fee' END
      AND json_extract(j.value, '$.amountMinor') = c.amount
      AND coalesce(json_extract(j.value, '$.currency'), NEW.currency) = c.currency))
BEGIN SELECT RAISE(ABORT, 'investment flow has linked cost'); END;
