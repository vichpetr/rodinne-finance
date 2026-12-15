-- Detekce pravidelných plateb (RFIN-21). Expand bez backfillu.
-- Původ pravidelnosti pohybu: 'detected' = doplnil ji detektor (smí ji upravit), 'explicit' = zapsalo ji pravidlo,
-- učení, MCP nebo ruční úprava (detektor ji nikdy nemění), NULL = starší hodnota bez známého původu.
ALTER TABLE transactions ADD COLUMN recurrence_source TEXT CHECK (recurrence_source IN ('detected', 'explicit'));

-- Výjimka z pravidla „méně než 3 platby za rok = jednorázová“ (např. potraviny, restaurace, doprava).
-- Nastavuje jen vlastník auditovanou sadou; bez nastavení se nic nevyjímá.
ALTER TABLE categories ADD COLUMN recurrence_exempt INTEGER NOT NULL DEFAULT 0 CHECK (recurrence_exempt IN (0, 1));

-- Odvozený přehled detekovaných pravidelných řad. Přepočítává ho detektor z pohybů; nenese žádné rozhodnutí
-- uživatele, proto se nezapisuje přes sady změn (stejně jako rules.hits). Částky jsou podepsané nejmenší jednotky.
CREATE TABLE recurring_series (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  currency TEXT NOT NULL,
  counterparty_key TEXT NOT NULL,
  counterparty_name TEXT,
  counterparty_account TEXT,
  vs TEXT,
  recurrence TEXT NOT NULL CHECK (recurrence IN ('monthly', 'quarterly', 'yearly')),
  payments INTEGER NOT NULL,
  first_booked_at TEXT NOT NULL,
  last_booked_at TEXT NOT NULL,
  next_expected_at TEXT NOT NULL,
  typical_amount INTEGER NOT NULL,
  last_amount INTEGER NOT NULL,
  previous_amount INTEGER,
  amount_changed_at TEXT,
  amount_changed INTEGER NOT NULL DEFAULT 0 CHECK (amount_changed IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('active', 'ended')),
  conflicts INTEGER NOT NULL DEFAULT 0,
  transaction_ids TEXT NOT NULL CHECK (json_valid(transaction_ids) AND json_type(transaction_ids) = 'array'),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX recurring_series_status ON recurring_series (tenant_id, status, last_booked_at);
