-- Měnový podúčet se stejným číslem (např. EUR podúčet českého účtu) je samostatný účet: jedinečnost čísla účtu
-- je nově v rámci měny. Constraint v SQLite nejde změnit, tabulka se přestaví i s daty postupem z 0044:
-- defer_foreign_keys odloží kontrolu odkazů do konce migrace a data se vracejí do tabulky s konečným jménem.
-- DROP by kaskádou smazal odvozené řady pravidelných plateb, proto se odloží stranou i ony.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE accounts_hold AS SELECT * FROM accounts;
CREATE TABLE recurring_series_hold AS SELECT * FROM recurring_series;
DROP TABLE accounts;

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  bank_code TEXT,
  number TEXT,
  iban TEXT,
  kind TEXT NOT NULL DEFAULT 'current'
    CHECK (kind IN ('current', 'savings', 'credit_card', 'investment', 'loan', 'cash', 'other')),
  currency TEXT NOT NULL DEFAULT 'CZK',
  owner_person_id TEXT,
  tracked INTEGER NOT NULL DEFAULT 1 CHECK (tracked IN (0, 1)),
  opened_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  contract_number TEXT,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, bank_code, number, currency),
  FOREIGN KEY (tenant_id, owner_person_id) REFERENCES persons (tenant_id, id)
);
INSERT INTO accounts (id, tenant_id, name, bank_code, number, iban, kind, currency, owner_person_id, tracked,
  opened_at, closed_at, created_at, contract_number)
SELECT id, tenant_id, name, bank_code, number, iban, kind, currency, owner_person_id, tracked,
  opened_at, closed_at, created_at, contract_number
FROM accounts_hold;

DELETE FROM recurring_series;
INSERT INTO recurring_series SELECT * FROM recurring_series_hold;

DROP TABLE recurring_series_hold;
DROP TABLE accounts_hold;

-- Měnu účtu s přidělením nejde změnit (ani úpravou účtu, ani vrácením sady); jinak by přidělení bylo v cizí měně.
CREATE TRIGGER accounts_currency_envelopes BEFORE UPDATE OF currency ON accounts
WHEN NEW.currency IS NOT OLD.currency AND EXISTS (SELECT 1 FROM envelope_allocations
  WHERE tenant_id = NEW.tenant_id AND account_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'account currency has envelope allocations'); END;
