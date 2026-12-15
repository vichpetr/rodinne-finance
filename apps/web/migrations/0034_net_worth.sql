-- RFIN-37: čisté jmění, úvěry a pohledávky. Expand only, bez backfillu: nové prázdné tabulky a triggery.
-- Bankovní zůstatky a investice se dál čtou z výpisů a `valuations` (RFIN-30); tady je jen evidence, kterou
-- jinde nemáme: ručně doložené ocenění dalších aktiv a úvěry/pohledávky s doloženou jistinou, sazbou a splátkami.
-- Zápisy jen schválenými sadami politiky mcp_networth_v1 (audit, undo). Žádné názvy, částky ani protistrany v kódu.

CREATE TABLE networth_assets (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('real_estate', 'vehicle', 'other')),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
  -- NULL = společné vlastnictví domácnosti.
  owner_person_id TEXT,
  -- Vazba na pronajímanou nemovitost z rozpočtu (RFIN-27); jen informace, nic se nepřepočítává.
  rental_property_id TEXT,
  acquired_on TEXT CHECK (acquired_on IS NULL OR acquired_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  disposed_on TEXT CHECK (disposed_on IS NULL OR disposed_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  PRIMARY KEY (tenant_id, id),
  CHECK (disposed_on IS NULL OR acquired_on IS NULL OR disposed_on >= acquired_on),
  FOREIGN KEY (tenant_id, owner_person_id) REFERENCES persons (tenant_id, id),
  FOREIGN KEY (tenant_id, rental_property_id) REFERENCES rental_properties (tenant_id, id)
);

-- Ručně potvrzené ocenění aktiva k datu, v měně aktiva, se zdrojem. Jedno ocenění na aktivum a den.
CREATE TABLE networth_asset_values (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  as_of TEXT NOT NULL CHECK (as_of GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  value INTEGER NOT NULL CHECK (typeof(value) = 'integer' AND value >= 0 AND value <= 9007199254740991),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  source_date TEXT NOT NULL CHECK (source_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  verification TEXT NOT NULL CHECK (verification IN ('unverified', 'verified')),
  document_id TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, asset_id, as_of),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES networth_assets (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);

CREATE TABLE loans (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- liability = rodina dluží (úvěr), receivable = rodině je dlužno (pohledávka).
  direction TEXT NOT NULL CHECK (direction IN ('liability', 'receivable')),
  counterparty TEXT NOT NULL CHECK (length(counterparty) BETWEEN 1 AND 200),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
  person_id TEXT,
  -- Úvěrový účet v bance; jeho výpisový zůstatek se do aktiv nepočítá (závazek je tady).
  account_id TEXT,
  -- Jen pohledávka: investiční produkt, který ji už eviduje; jeho snímky se pak do jmění nepřičítají.
  product_id TEXT,
  opened_on TEXT CHECK (opened_on IS NULL OR opened_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  maturity_on TEXT CHECK (maturity_on IS NULL OR maturity_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  fixation_end_on TEXT CHECK (fixation_end_on IS NULL OR fixation_end_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  original_principal INTEGER CHECK (original_principal IS NULL OR (typeof(original_principal) = 'integer'
    AND original_principal > 0 AND original_principal <= 9007199254740991)),
  -- Doložená pravidelná měsíční splátka a den splatnosti; bez nich se kalendář nedopočítává.
  installment_amount INTEGER CHECK (installment_amount IS NULL OR (typeof(installment_amount) = 'integer'
    AND installment_amount > 0 AND installment_amount <= 9007199254740991)),
  installment_day INTEGER CHECK (installment_day IS NULL OR (typeof(installment_day) = 'integer'
    AND installment_day BETWEEN 1 AND 31)),
  installment_source TEXT CHECK (installment_source IS NULL OR length(installment_source) BETWEEN 1 AND 500),
  -- Výslovný podíl úvěru na pronajímané nemovitosti (RFIN-27) s dokladem; nikdy odhad.
  rental_property_id TEXT,
  rental_share_numerator INTEGER,
  rental_share_denominator INTEGER,
  rental_share_evidence TEXT CHECK (rental_share_evidence IS NULL OR length(rental_share_evidence) BETWEEN 1 AND 500),
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  closed_on TEXT CHECK (closed_on IS NULL OR closed_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  PRIMARY KEY (tenant_id, id),
  CHECK (direction = 'receivable' OR product_id IS NULL),
  CHECK ((installment_amount IS NULL) = (installment_day IS NULL)
    AND (installment_amount IS NULL) = (installment_source IS NULL)),
  CHECK ((rental_property_id IS NULL AND rental_share_numerator IS NULL AND rental_share_denominator IS NULL
      AND rental_share_evidence IS NULL)
    OR (rental_property_id IS NOT NULL AND typeof(rental_share_numerator) = 'integer'
      AND typeof(rental_share_denominator) = 'integer' AND rental_share_numerator > 0
      AND rental_share_numerator <= rental_share_denominator AND rental_share_denominator <= 1000000
      AND rental_share_evidence IS NOT NULL)),
  CHECK (closed_on IS NULL OR opened_on IS NULL OR closed_on >= opened_on),
  FOREIGN KEY (tenant_id, person_id) REFERENCES persons (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES investment_products (tenant_id, id),
  FOREIGN KEY (tenant_id, rental_property_id) REFERENCES rental_properties (tenant_id, id)
);

-- Doložená jistina k datu (výpis úvěru, potvrzení věřitele). Splátka sama jistinu nesnižuje.
CREATE TABLE loan_balances (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  loan_id TEXT NOT NULL,
  as_of TEXT NOT NULL CHECK (as_of GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  principal INTEGER NOT NULL CHECK (typeof(principal) = 'integer' AND principal >= 0 AND principal <= 9007199254740991),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  source_date TEXT NOT NULL CHECK (source_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  verification TEXT NOT NULL CHECK (verification IN ('unverified', 'verified')),
  document_id TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, loan_id, as_of),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);

-- Roční úroková sazba v procentech jako přesný desetinný text (např. 4.39) s platností.
CREATE TABLE loan_rates (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  loan_id TEXT NOT NULL,
  valid_from TEXT NOT NULL CHECK (valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  rate TEXT NOT NULL CHECK (length(rate) BETWEEN 1 AND 12 AND rate NOT GLOB '*[^0-9.]*'
    AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '.*' AND rate NOT GLOB '*.'),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  document_id TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, loan_id, valid_from),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);

-- Skutečná splátka (kind regular) nebo mimořádná úhrada (extra). S pohybem: kopie účtu, data a absolutní
-- částky pohybu, kterou hlídá trigger; bez pohybu jen s výslovným zdrojem. Rozpis na jistinu/úrok/poplatky
-- je buď celý doložený (součet = částka, zdroj rozpisu), nebo žádný.
CREATE TABLE loan_payments (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  loan_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('regular', 'extra')),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  transaction_id TEXT,
  account_id TEXT,
  source_ref TEXT CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 500),
  principal INTEGER CHECK (principal IS NULL OR (typeof(principal) = 'integer' AND principal >= 0)),
  interest INTEGER CHECK (interest IS NULL OR (typeof(interest) = 'integer' AND interest >= 0)),
  fees INTEGER CHECK (fees IS NULL OR (typeof(fees) = 'integer' AND fees >= 0)),
  split_source_ref TEXT CHECK (split_source_ref IS NULL OR length(split_source_ref) BETWEEN 1 AND 500),
  document_id TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, transaction_id),
  CHECK ((transaction_id IS NULL) = (account_id IS NULL)),
  CHECK (transaction_id IS NOT NULL OR source_ref IS NOT NULL),
  CHECK ((principal IS NULL AND interest IS NULL AND fees IS NULL AND split_source_ref IS NULL)
    OR (principal IS NOT NULL AND interest IS NOT NULL AND fees IS NOT NULL AND split_source_ref IS NOT NULL
      AND principal + interest + fees = amount)),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);
CREATE INDEX loan_payments_loan ON loan_payments (tenant_id, loan_id, paid_on);

-- Měna ocenění, jistiny a splátek je měna aktiva/úvěru; tu nejde změnit, dokud existuje evidence.
CREATE TRIGGER networth_assets_currency BEFORE UPDATE OF currency ON networth_assets
WHEN NEW.currency IS NOT OLD.currency AND EXISTS (SELECT 1 FROM networth_asset_values
  WHERE tenant_id = NEW.tenant_id AND asset_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'asset currency has values'); END;

CREATE TRIGGER loans_structure BEFORE UPDATE OF currency, direction ON loans
WHEN (NEW.currency IS NOT OLD.currency OR NEW.direction IS NOT OLD.direction) AND (
  EXISTS (SELECT 1 FROM loan_balances WHERE tenant_id = NEW.tenant_id AND loan_id = NEW.id)
  OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id AND loan_id = NEW.id))
BEGIN SELECT RAISE(ABORT, 'loan currency or direction has evidence'); END;

-- Platnosti sazeb jednoho úvěru se nepřekrývají (chybějící konec = trvá). Kontrola návrhu to ověří předem,
-- trigger i při schválení, souběžném schválení a vrácení sady.
CREATE TRIGGER loan_rates_overlap_insert BEFORE INSERT ON loan_rates
WHEN EXISTS (SELECT 1 FROM loan_rates r WHERE r.tenant_id = NEW.tenant_id AND r.loan_id = NEW.loan_id
  AND r.valid_from <= coalesce(NEW.valid_to, '9999-12-31')
  AND NEW.valid_from <= coalesce(r.valid_to, '9999-12-31'))
BEGIN SELECT RAISE(ABORT, 'loan rates overlap'); END;

CREATE TRIGGER loan_rates_overlap_update BEFORE UPDATE OF loan_id, valid_from, valid_to ON loan_rates
WHEN EXISTS (SELECT 1 FROM loan_rates r WHERE r.tenant_id = NEW.tenant_id AND r.loan_id = NEW.loan_id
  AND r.id <> NEW.id
  AND r.valid_from <= coalesce(NEW.valid_to, '9999-12-31')
  AND NEW.valid_from <= coalesce(r.valid_to, '9999-12-31'))
BEGIN SELECT RAISE(ABORT, 'loan rates overlap'); END;

-- Splátka s pohybem musí odpovídat skutečnému pohybu rodiny: účet, den, absolutní částka, měna úvěru
-- a směr (úvěr = odchozí, pohledávka = příchozí). Platí i pro vrácení sady a každého dalšího zapisovatele.
CREATE TRIGGER loan_payment_matches_insert BEFORE INSERT ON loan_payments
WHEN NEW.transaction_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM transactions t JOIN loans l ON l.tenant_id = t.tenant_id AND l.id = NEW.loan_id
  WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id AND t.account_id = NEW.account_id
    AND substr(t.booked_at, 1, 10) = NEW.paid_on AND t.currency = l.currency
    AND ((l.direction = 'liability' AND t.amount = -NEW.amount) OR (l.direction = 'receivable' AND t.amount = NEW.amount)))
BEGIN SELECT RAISE(ABORT, 'loan payment does not match transaction'); END;

CREATE TRIGGER loan_payment_matches_update BEFORE UPDATE OF loan_id, paid_on, amount, transaction_id, account_id ON loan_payments
WHEN NEW.transaction_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM transactions t JOIN loans l ON l.tenant_id = t.tenant_id AND l.id = NEW.loan_id
  WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id AND t.account_id = NEW.account_id
    AND substr(t.booked_at, 1, 10) = NEW.paid_on AND t.currency = l.currency
    AND ((l.direction = 'liability' AND t.amount = -NEW.amount) OR (l.direction = 'receivable' AND t.amount = NEW.amount)))
BEGIN SELECT RAISE(ABORT, 'loan payment does not match transaction'); END;

-- Jeden pohyb se nezapočte celý dvakrát: ne jako splátka a zároveň úhrada předplatného, platba účastníka
-- nebo investiční tok (a naopak).
CREATE TRIGGER loan_payment_claim_insert BEFORE INSERT ON loan_payments
WHEN NEW.transaction_id IS NOT NULL AND (
  EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = NEW.tenant_id
    AND (transaction_id = NEW.transaction_id OR pair_transaction_id = NEW.transaction_id)))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER loan_payment_claim_update BEFORE UPDATE OF transaction_id ON loan_payments
WHEN NEW.transaction_id IS NOT NULL AND (
  EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = NEW.tenant_id
    AND (transaction_id = NEW.transaction_id OR pair_transaction_id = NEW.transaction_id)))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER subscription_payment_loan_claim BEFORE INSERT ON subscription_payments
WHEN EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.transaction_tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER participant_payment_loan_claim BEFORE INSERT ON subscription_participant_payments
WHEN EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER investment_flow_loan_claim_insert BEFORE INSERT ON investment_flows
WHEN EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id
  AND transaction_id IN (NEW.transaction_id, NEW.pair_transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER investment_flow_loan_claim_update BEFORE UPDATE OF transaction_id, pair_transaction_id ON investment_flows
WHEN EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id
  AND transaction_id IN (NEW.transaction_id, NEW.pair_transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;
