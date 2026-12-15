-- RFIN-27: rozpočet pravidelných plateb a výsledek pronajímané nemovitosti. Expand only, bez backfillu:
-- nové prázdné tabulky. Zápisy jen auditovanými sadami (source ui, undo), nastavuje jen aktuální vlastník.
-- V kódu nejsou žádné názvy nemovitostí, kategorií ani částky; vše je evidence v D1.
CREATE TABLE rental_properties (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  PRIMARY KEY (tenant_id, id)
);

-- Mapování kategorie (volitelně jen z jednoho účtu) na roli v hospodaření nemovitosti s výslovným a doloženým
-- podílem. Bez podílu je mapování „nenastaveno“: pohyby se ukážou jako vyloučené, nic se neodhaduje.
CREATE TABLE rental_property_mappings (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('rent', 'association', 'energy', 'repairs', 'other_cost',
    'loan_payment', 'loan_interest', 'loan_principal')),
  category_id TEXT NOT NULL,
  account_id TEXT,
  share_numerator INTEGER,
  share_denominator INTEGER,
  share_evidence TEXT,
  valid_from TEXT NOT NULL CHECK (valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  PRIMARY KEY (tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((share_numerator IS NULL) = (share_denominator IS NULL)),
  CHECK (share_numerator IS NULL OR (
    typeof(share_numerator) = 'integer' AND typeof(share_denominator) = 'integer'
    AND share_numerator > 0 AND share_numerator <= share_denominator AND share_denominator <= 1000000
    AND share_evidence IS NOT NULL)),
  CHECK (share_evidence IS NULL OR length(share_evidence) BETWEEN 1 AND 500),
  FOREIGN KEY (tenant_id, property_id) REFERENCES rental_properties (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);
CREATE INDEX rental_property_mappings_property ON rental_property_mappings (tenant_id, property_id);

-- Potvrzení odeslaného formuláře nového záznamu: opakované odeslání (i po vrácení sady) nic dalšího nevytvoří.
CREATE TABLE budget_form_requests (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 16 AND 64),
  entity_id TEXT NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, request_id)
);
