-- RFIN-38: smlouvy a pojistky s výročím. Expand only, bez backfillu: nové prázdné tabulky a triggery.
-- Zápisy jen schválenými sadami politiky mcp_contracts_v1 (audit, undo). Neznámé údaje zůstávají NULL,
-- nikdy nula. Žádné názvy poskytovatelů, čísla smluv ani částky v kódu.

CREATE TABLE contracts (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('insurance', 'energy', 'telecom', 'lease', 'service', 'other')),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 200),
  -- Číslo smlouvy nebo pojistky; obecný identifikátor, ne platební účet.
  contract_identifier TEXT CHECK (contract_identifier IS NULL OR length(contract_identifier) BETWEEN 1 AND 100),
  person_id TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
  -- NULL = neznámá frekvence; očekávané platby se pak nepočítají.
  payment_frequency TEXT CHECK (payment_frequency IS NULL
    OR payment_frequency IN ('monthly', 'quarterly', 'semiannual', 'yearly', 'one_off')),
  payment_anchor_on TEXT CHECK (payment_anchor_on IS NULL OR payment_anchor_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- Klíče párování skutečných úhrad; musí sedět všechny vyplněné.
  payment_counterparty_account TEXT CHECK (payment_counterparty_account IS NULL
    OR length(payment_counterparty_account) BETWEEN 1 AND 100),
  payment_counterparty_name TEXT CHECK (payment_counterparty_name IS NULL
    OR length(payment_counterparty_name) BETWEEN 1 AND 200),
  payment_vs TEXT CHECK (payment_vs IS NULL OR (length(payment_vs) BETWEEN 1 AND 10
    AND payment_vs NOT GLOB '*[^0-9]*' AND payment_vs NOT GLOB '0*')),
  valid_from TEXT CHECK (valid_from IS NULL OR valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- fixed = do valid_to, renewing = obnovuje se po období, indefinite = na dobu neurčitou, NULL = neznámé.
  term_kind TEXT CHECK (term_kind IS NULL OR term_kind IN ('fixed', 'renewing', 'indefinite')),
  -- Délka smluvního (pojistného) období v kalendářních měsících a výroční den, od kterého se období počítají.
  period_months INTEGER CHECK (period_months IS NULL OR (typeof(period_months) = 'integer'
    AND period_months BETWEEN 1 AND 120)),
  anniversary_on TEXT CHECK (anniversary_on IS NULL OR anniversary_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- Výpovědní lhůta: dny, týdny nebo kalendářní měsíce; nikdy se nepřevádí měsíc = 30 dní.
  notice_value INTEGER CHECK (notice_value IS NULL OR (typeof(notice_value) = 'integer'
    AND notice_value BETWEEN 1 AND 3650)),
  notice_unit TEXT CHECK (notice_unit IS NULL OR notice_unit IN ('days', 'weeks', 'months')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  document_id TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  PRIMARY KEY (tenant_id, id),
  CHECK ((notice_value IS NULL) = (notice_unit IS NULL)),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from),
  CHECK (term_kind IS NOT 'fixed' OR valid_to IS NOT NULL),
  FOREIGN KEY (tenant_id, person_id) REFERENCES persons (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);

-- Částka jedné platby od data (v měně smlouvy) se zdrojem; platí do další změny. Jedna na smlouvu a den.
CREATE TABLE contract_amounts (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  valid_from TEXT NOT NULL CHECK (valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  document_id TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, contract_id, valid_from),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES contracts (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);

-- Potvrzený přesný termín ze smlouvy či od poskytovatele: konec období a případně poslední den pro výpověď.
-- Má přednost před odhadem z výročí a lhůty.
CREATE TABLE contract_deadlines (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  term_end_on TEXT NOT NULL CHECK (term_end_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  notice_deadline_on TEXT CHECK (notice_deadline_on IS NULL OR notice_deadline_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  document_id TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, contract_id, term_end_on),
  CHECK (notice_deadline_on IS NULL OR notice_deadline_on <= term_end_on),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES contracts (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);

-- Skutečná úhrada splatnosti smlouvy bankovním pohybem rodiny (kopie účtu, dne a absolutní částky). Jeden pohyb
-- nejvýš jednou, jedna úhrada na splatnost.
CREATE TABLE contract_payments (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  contract_id TEXT NOT NULL,
  due_on TEXT NOT NULL CHECK (due_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  transaction_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, transaction_id),
  UNIQUE (tenant_id, contract_id, due_on),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES contracts (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);

-- Částky a úhrady jsou v měně smlouvy; tu nejde změnit, dokud existují.
CREATE TRIGGER contracts_currency BEFORE UPDATE OF currency ON contracts
WHEN NEW.currency IS NOT OLD.currency AND (
  EXISTS (SELECT 1 FROM contract_amounts WHERE tenant_id = NEW.tenant_id AND contract_id = NEW.id)
  OR EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id AND contract_id = NEW.id))
BEGIN SELECT RAISE(ABORT, 'contract currency has evidence'); END;

-- Úhrada musí odpovídat skutečnému odchozímu pohybu rodiny v měně smlouvy (i při vrácení sady).
CREATE TRIGGER contract_payment_matches_insert BEFORE INSERT ON contract_payments
WHEN NOT EXISTS (
  SELECT 1 FROM transactions t JOIN contracts c ON c.tenant_id = t.tenant_id AND c.id = NEW.contract_id
  WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id AND t.account_id = NEW.account_id
    AND substr(t.booked_at, 1, 10) = NEW.paid_on AND t.currency = c.currency AND t.amount = -NEW.amount)
BEGIN SELECT RAISE(ABORT, 'contract payment does not match transaction'); END;

CREATE TRIGGER contract_payment_matches_update BEFORE UPDATE ON contract_payments
WHEN NOT EXISTS (
  SELECT 1 FROM transactions t JOIN contracts c ON c.tenant_id = t.tenant_id AND c.id = NEW.contract_id
  WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id AND t.account_id = NEW.account_id
    AND substr(t.booked_at, 1, 10) = NEW.paid_on AND t.currency = c.currency AND t.amount = -NEW.amount)
BEGIN SELECT RAISE(ABORT, 'contract payment does not match transaction'); END;

-- Jeden pohyb se nezapočte celý dvakrát: ne jako úhrada smlouvy a zároveň splátka úvěru, úhrada předplatného,
-- platba účastníka nebo investiční tok (a naopak).
CREATE TRIGGER contract_payment_claim_insert BEFORE INSERT ON contract_payments
WHEN EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = NEW.tenant_id
    AND (transaction_id = NEW.transaction_id OR pair_transaction_id = NEW.transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER contract_payment_claim_update BEFORE UPDATE OF transaction_id ON contract_payments
WHEN EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = NEW.tenant_id
    AND (transaction_id = NEW.transaction_id OR pair_transaction_id = NEW.transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER subscription_payment_contract_claim BEFORE INSERT ON subscription_payments
WHEN EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.transaction_tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER participant_payment_contract_claim BEFORE INSERT ON subscription_participant_payments
WHEN EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER loan_payment_contract_claim_insert BEFORE INSERT ON loan_payments
WHEN NEW.transaction_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER loan_payment_contract_claim_update BEFORE UPDATE OF transaction_id ON loan_payments
WHEN NEW.transaction_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER investment_flow_contract_claim_insert BEFORE INSERT ON investment_flows
WHEN EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id
  AND transaction_id IN (NEW.transaction_id, NEW.pair_transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER investment_flow_contract_claim_update BEFORE UPDATE OF transaction_id, pair_transaction_id ON investment_flows
WHEN EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id
  AND transaction_id IN (NEW.transaction_id, NEW.pair_transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;
