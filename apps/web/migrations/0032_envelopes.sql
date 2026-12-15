-- RFIN-34: obálky (rezerva a plánované velké akce). Expand only, bez backfillu: nové prázdné tabulky.
-- Obálka je virtuální vyčlenění peněz na skutečném účtu rodiny: nevytváří bankovní převod ani pohyb a nic se
-- z ní nezapočítává do příjmů, výdajů ani čistého jmění. Zápisy jen auditovanými sadami (source ui, undo),
-- nastavuje jen aktuální vlastník. Žádné názvy, částky ani účty v kódu; vše je evidence v D1.
CREATE TABLE envelopes (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reserve', 'goal')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
  -- Cílová částka v haléřích (nejmenší jednotce měny); NULL = cíl zatím nepotvrzený.
  target_amount INTEGER CHECK (target_amount IS NULL OR (typeof(target_amount) = 'integer'
    AND target_amount >= 0 AND target_amount <= 9007199254740991)),
  target_date TEXT CHECK (target_date IS NULL OR target_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- Násobek měsíčních výdajů rezervy, který vlastník zvolil (3–5).
  reserve_months INTEGER CHECK (reserve_months IS NULL OR (typeof(reserve_months) = 'integer'
    AND reserve_months BETWEEN 3 AND 5)),
  -- Jak vznikla cílová částka: ručně zadaná, nebo vlastníkem potvrzený výpočet z výdajů (jen rezerva).
  target_basis TEXT CHECK (target_basis IS NULL OR target_basis IN ('manual', 'computed')),
  target_basis_note TEXT CHECK (target_basis_note IS NULL OR length(target_basis_note) BETWEEN 1 AND 500),
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  PRIMARY KEY (tenant_id, id),
  CHECK ((kind = 'reserve') = (reserve_months IS NOT NULL)),
  CHECK (kind = 'reserve' OR (target_amount IS NOT NULL AND target_date IS NOT NULL)),
  CHECK ((target_amount IS NULL) = (target_basis IS NULL)),
  CHECK (target_basis IS NOT 'computed' OR (kind = 'reserve' AND target_basis_note IS NOT NULL))
);

-- Přidělení části zůstatku účtu obálce, v měně účtu (= měně obálky). Jeden účet může krýt více obálek;
-- součet přidělení na účtu se porovnává s doloženým zůstatkem, nikdy se z něj nic neodečítá.
CREATE TABLE envelope_allocations (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  envelope_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, envelope_id, account_id),
  FOREIGN KEY (tenant_id, envelope_id) REFERENCES envelopes (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);
CREATE INDEX envelope_allocations_account ON envelope_allocations (tenant_id, account_id);

-- Měna přidělení = měna obálky = měna účtu, i pro undo a každého budoucího zapisovatele (žádný skrytý přepočet).
CREATE TRIGGER envelope_allocations_currency_insert BEFORE INSERT ON envelope_allocations
WHEN NOT EXISTS (SELECT 1 FROM envelopes e JOIN accounts a ON a.tenant_id = e.tenant_id AND a.id = NEW.account_id
  WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.envelope_id AND e.currency = a.currency)
BEGIN SELECT RAISE(ABORT, 'envelope allocation currency mismatch'); END;

CREATE TRIGGER envelope_allocations_currency_update BEFORE UPDATE OF envelope_id, account_id ON envelope_allocations
WHEN NOT EXISTS (SELECT 1 FROM envelopes e JOIN accounts a ON a.tenant_id = e.tenant_id AND a.id = NEW.account_id
  WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.envelope_id AND e.currency = a.currency)
BEGIN SELECT RAISE(ABORT, 'envelope allocation currency mismatch'); END;

CREATE TRIGGER envelopes_currency_update BEFORE UPDATE OF currency ON envelopes
WHEN NEW.currency IS NOT OLD.currency AND EXISTS (SELECT 1 FROM envelope_allocations
  WHERE tenant_id = NEW.tenant_id AND envelope_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'envelope currency has allocations'); END;

-- Měnu účtu s přidělením nejde změnit (ani úpravou účtu, ani vrácením sady); jinak by přidělení bylo v cizí měně.
CREATE TRIGGER accounts_currency_envelopes BEFORE UPDATE OF currency ON accounts
WHEN NEW.currency IS NOT OLD.currency AND EXISTS (SELECT 1 FROM envelope_allocations
  WHERE tenant_id = NEW.tenant_id AND account_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'account currency has envelope allocations'); END;

-- Archivovaná obálka nedrží žádné přidělení (nejdřív se uvolní); jinak by blokovala zůstatek neviditelně.
CREATE TRIGGER envelopes_archive BEFORE UPDATE OF archived ON envelopes
WHEN NEW.archived = 1 AND EXISTS (SELECT 1 FROM envelope_allocations
  WHERE tenant_id = NEW.tenant_id AND envelope_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'envelope archived with allocations'); END;

CREATE TRIGGER envelope_allocations_archived BEFORE INSERT ON envelope_allocations
WHEN EXISTS (SELECT 1 FROM envelopes WHERE tenant_id = NEW.tenant_id AND id = NEW.envelope_id AND archived = 1)
BEGIN SELECT RAISE(ABORT, 'envelope is archived'); END;

-- Potvrzení odeslaného formuláře nové obálky: opakované odeslání (i po vrácení sady) nic dalšího nevytvoří.
CREATE TABLE envelope_form_requests (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 16 AND 64),
  entity_id TEXT NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, request_id)
);
