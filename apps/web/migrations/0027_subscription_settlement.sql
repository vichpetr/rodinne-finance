-- RFIN-33: vyúčtování podílů předplatných. Identita účastníka pro párování příchozích plateb a vazba skutečné
-- příchozí platby účastníka na jeho podíl. Nic se nebackfilluje.
ALTER TABLE subscription_participants ADD COLUMN counterparty_account TEXT
  CHECK (counterparty_account IS NULL OR length(counterparty_account) BETWEEN 1 AND 100);
ALTER TABLE subscription_participants ADD COLUMN counterparty_name TEXT
  CHECK (counterparty_name IS NULL OR length(counterparty_name) BETWEEN 1 AND 200);
ALTER TABLE subscription_participants ADD COLUMN counterparty_key TEXT;
ALTER TABLE subscription_participants ADD COLUMN vs TEXT
  CHECK (vs IS NULL OR (length(vs) BETWEEN 1 AND 10 AND vs NOT GLOB '*[^0-9]*'));

-- Příchozí platba účastníka (jen pohyb této rodiny). Údaje pohybu jsou zmrazený podklad; jeden pohyb se
-- započte nejvýš jednou.
CREATE TABLE subscription_participant_payments (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  booked_at TEXT NOT NULL,
  amount INTEGER NOT NULL
    CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, transaction_id),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES subscriptions (tenant_id, id),
  FOREIGN KEY (tenant_id, participant_id) REFERENCES subscription_participants (tenant_id, id)
);
CREATE INDEX subscription_participant_payments_participant
  ON subscription_participant_payments (tenant_id, participant_id);

-- Vazba musí odpovídat skutečnému příchozímu pohybu a účastníkovi téhož předplatného (i při vrácení sady).
CREATE TRIGGER subscription_participant_payment_matches BEFORE INSERT ON subscription_participant_payments
WHEN NOT EXISTS (
  SELECT 1 FROM transactions t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id
    AND t.account_id = NEW.account_id AND t.amount = NEW.amount AND t.currency = NEW.currency
    AND t.booked_at = NEW.booked_at
) OR NOT EXISTS (
  SELECT 1 FROM subscription_participants p WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.participant_id
    AND p.subscription_id = NEW.subscription_id
)
BEGIN
  SELECT RAISE(ABORT, 'participant payment does not match transaction or participant');
END;
