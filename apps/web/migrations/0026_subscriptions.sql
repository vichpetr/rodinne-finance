-- Předplatná (RFIN-32). Expand only, bez backfillu: nové prázdné tabulky.
-- Zápisy jen přes schvalované sady politiky mcp_subscriptions_v1 (audit, undo). Částky jsou celé nejmenší
-- jednotky uvedené měny. Klíč je (tenant_id, id), takže ID zvolené klientem nekoliduje s jinou rodinou.
CREATE TABLE subscriptions (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  frequency TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  -- První splatnost; další období se počítají kalendářním posunem od ní.
  valid_from TEXT NOT NULL,
  -- Poslední den platnosti; splatnosti po něm se neočekávají.
  valid_to TEXT,
  pauses TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(pauses) AND json_type(pauses) = 'array' AND json_array_length(pauses) <= 50),
  payer_person_id TEXT,
  account_id TEXT,
  -- Účet nebo karta v jiné spravované rodině (výslovná vazba sdíleného předplatného).
  source_tenant_id TEXT REFERENCES tenants (id),
  source_account_id TEXT,
  counterparty_account TEXT,
  counterparty_name TEXT,
  -- Identita protistrany normalizovaná stejně jako recurring_series.counterparty_key.
  counterparty_key TEXT,
  vs TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  PRIMARY KEY (tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (status != 'ended' OR valid_to IS NOT NULL),
  CHECK (
    (source_tenant_id IS NULL AND source_account_id IS NULL)
    OR (source_tenant_id IS NOT NULL AND source_account_id IS NOT NULL AND account_id IS NULL
      AND source_tenant_id != tenant_id)
  ),
  FOREIGN KEY (tenant_id, payer_person_id) REFERENCES persons (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);

-- Cenová historie: řádek se nikdy nepřepisuje, nová cena platí od valid_from.
CREATE TABLE subscription_prices (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  amount INTEGER NOT NULL
    CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, subscription_id, valid_from),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES subscriptions (tenant_id, id)
);

-- Účastníci a podíly (podklad pro vyúčtování RFIN-33). Podíl je přesný zlomek, nebo pevná částka v měně.
CREATE TABLE subscription_participants (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  person_id TEXT,
  share_numerator INTEGER,
  share_denominator INTEGER,
  share_amount INTEGER,
  currency TEXT,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  PRIMARY KEY (tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (
    (typeof(share_numerator) = 'integer' AND typeof(share_denominator) = 'integer'
      AND share_numerator > 0 AND share_numerator <= share_denominator AND share_denominator <= 1000000
      AND share_amount IS NULL AND currency IS NULL)
    OR (share_numerator IS NULL AND share_denominator IS NULL AND typeof(share_amount) = 'integer'
      AND share_amount > 0 AND share_amount <= 9007199254740991 AND length(currency) = 3)
  ),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES subscriptions (tenant_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES persons (tenant_id, id)
);

-- Potvrzená úhrada období skutečným pohybem (případně z jiné spravované rodiny). Údaje pohybu jsou zmrazený
-- podklad; jedna úhrada se globálně započte nejvýš jednou.
CREATE TABLE subscription_payments (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  period TEXT NOT NULL,
  transaction_tenant_id TEXT NOT NULL REFERENCES tenants (id),
  transaction_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  booked_at TEXT NOT NULL,
  amount INTEGER NOT NULL
    CHECK (typeof(amount) = 'integer' AND amount < 0 AND amount >= -9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (transaction_tenant_id, transaction_id),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES subscriptions (tenant_id, id)
);
CREATE INDEX subscription_payments_period ON subscription_payments (tenant_id, subscription_id, period);

-- Vazba musí odpovídat skutečnému pohybu (i při vrácení sady); pohyb jiné rodiny nemá cizí klíč.
CREATE TRIGGER subscription_payment_matches_transaction BEFORE INSERT ON subscription_payments
WHEN NOT EXISTS (
  SELECT 1 FROM transactions t WHERE t.tenant_id = NEW.transaction_tenant_id AND t.id = NEW.transaction_id
    AND t.account_id = NEW.account_id AND t.amount = NEW.amount AND t.currency = NEW.currency
    AND t.booked_at = NEW.booked_at
)
BEGIN
  SELECT RAISE(ABORT, 'subscription payment does not match transaction');
END;
