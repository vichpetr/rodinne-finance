-- RFIN-22: evidence hotovosti. Předání hotovosti mezi členy (kapesné) je převod mezi osobami, ne výdaj rodiny.
-- Vazba na výběr z bankomatu hlídá měnu, datum a objem výběru triggerem, tedy ve stejné D1 dávce jako audit
-- a pro každého zapisovatele (formulář, vrácení sady i budoucí MCP). Nic se nebackfilluje.
ALTER TABLE cash_entries ADD COLUMN recipient_person_id TEXT REFERENCES persons (id);

CREATE INDEX cash_entries_withdrawal ON cash_entries (tenant_id, withdrawal_transaction_id)
  WHERE withdrawal_transaction_id IS NOT NULL;

-- Potvrzení odeslaného formuláře: opakované odeslání (i po vrácení sady) nevytvoří druhý záznam.
CREATE TABLE cash_entry_requests (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 16 AND 64),
  cash_entry_id TEXT NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, request_id)
);

CREATE TRIGGER cash_entries_valid_insert BEFORE INSERT ON cash_entries
WHEN typeof(NEW.amount) <> 'integer' OR NEW.amount = 0 OR abs(NEW.amount) > 100000000000
  OR length(NEW.currency) <> 3
  OR (NEW.recipient_person_id IS NOT NULL AND (
    NEW.person_id IS NULL OR NEW.recipient_person_id = NEW.person_id OR NEW.amount > 0
    OR NEW.withdrawal_transaction_id IS NOT NULL OR NEW.category_id IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM persons p WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.recipient_person_id)))
BEGIN
  SELECT RAISE(ABORT, 'invalid cash entry');
END;

CREATE TRIGGER cash_entries_valid_update BEFORE UPDATE OF amount, currency, person_id, recipient_person_id,
  withdrawal_transaction_id, category_id ON cash_entries
WHEN typeof(NEW.amount) <> 'integer' OR NEW.amount = 0 OR abs(NEW.amount) > 100000000000
  OR length(NEW.currency) <> 3
  OR (NEW.recipient_person_id IS NOT NULL AND (
    NEW.person_id IS NULL OR NEW.recipient_person_id = NEW.person_id OR NEW.amount > 0
    OR NEW.withdrawal_transaction_id IS NOT NULL OR NEW.category_id IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM persons p WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.recipient_person_id)))
BEGIN
  SELECT RAISE(ABORT, 'invalid cash entry');
END;

-- Útrata z výběru: odchozí pohyb téže rodiny ve stejné měně, nejdřív 3 dny před a nejpozději 60 dní po
-- zaúčtování výběru (LINK_DAYS_BEFORE/AFTER v cash/domain.ts, shodu hlídá test), a součet všech útrat
-- z výběru nepřesáhne jeho částku.
CREATE TRIGGER cash_entries_withdrawal_insert BEFORE INSERT ON cash_entries
WHEN NEW.withdrawal_transaction_id IS NOT NULL AND (
  NEW.amount >= 0 OR NOT EXISTS (
    SELECT 1 FROM transactions t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.withdrawal_transaction_id
      AND t.amount < 0 AND t.currency = NEW.currency
      AND NEW.occurred_at >= date(substr(t.booked_at, 1, 10), '-3 days')
      AND NEW.occurred_at <= date(substr(t.booked_at, 1, 10), '+60 days')
      AND (SELECT coalesce(sum(-c.amount), 0) FROM cash_entries c WHERE c.tenant_id = NEW.tenant_id
        AND c.withdrawal_transaction_id = NEW.withdrawal_transaction_id AND c.id <> NEW.id) - NEW.amount <= -t.amount))
BEGIN
  SELECT RAISE(ABORT, 'cash withdrawal capacity exceeded');
END;

CREATE TRIGGER cash_entries_withdrawal_update BEFORE UPDATE OF amount, currency, occurred_at,
  withdrawal_transaction_id ON cash_entries
WHEN NEW.withdrawal_transaction_id IS NOT NULL AND (
  NEW.amount >= 0 OR NOT EXISTS (
    SELECT 1 FROM transactions t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.withdrawal_transaction_id
      AND t.amount < 0 AND t.currency = NEW.currency
      AND NEW.occurred_at >= date(substr(t.booked_at, 1, 10), '-3 days')
      AND NEW.occurred_at <= date(substr(t.booked_at, 1, 10), '+60 days')
      AND (SELECT coalesce(sum(-c.amount), 0) FROM cash_entries c WHERE c.tenant_id = NEW.tenant_id
        AND c.withdrawal_transaction_id = NEW.withdrawal_transaction_id AND c.id <> NEW.id) - NEW.amount <= -t.amount))
BEGIN
  SELECT RAISE(ABORT, 'cash withdrawal capacity exceeded');
END;
