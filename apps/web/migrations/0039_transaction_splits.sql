-- RFIN-62: rozdělení bankovního pohybu na části s vlastní kategorií a šablony rozdělení. Expand only, bez
-- backfillu: nové prázdné tabulky. Bankovní údaje pohybu se nemění. Zápisy jen auditovanými sadami (undo),
-- nastavuje jen aktuální vlastník. Žádné názvy kategorií ani částky v kódu; vše je evidence v D1 (docs/splits.md).

-- Část rozděleného pohybu: podepsaná částka v nejmenších jednotkách měny pohybu, znaménko jako pohyb.
-- Platný rozpad = aspoň 2 části se součtem přesně rovným částce pohybu; hlídá ho dávka sady (součet přes
-- řádky trigger neuhlídá). Po změně částky pohybu je rozpad neplatný a čeká Ke kontrole, nic se nepřepočítá.
CREATE TABLE transaction_splits (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 20),
  amount INTEGER NOT NULL CHECK (amount <> 0),
  category_id TEXT NOT NULL,
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, transaction_id, position),
  FOREIGN KEY (tenant_id, transaction_id) REFERENCES transactions (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id)
);
CREATE INDEX transaction_splits_category ON transaction_splits (tenant_id, category_id);

-- Znaménko části musí odpovídat pohybu (výdaj se dělí jen na výdaje), pro každého zapisovatele včetně undo.
CREATE TRIGGER transaction_splits_sign BEFORE INSERT ON transaction_splits
WHEN NOT EXISTS (
  SELECT 1 FROM transactions t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id
    AND t.amount <> 0 AND (t.amount > 0) = (NEW.amount > 0))
BEGIN SELECT RAISE(ABORT, 'split part sign differs from transaction'); END;

-- Šablona rozdělení: pevné částky, procenta a právě jeden zbytek; platnost od–do (NULL = neomezeno).
CREATE TABLE split_templates (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND name = trim(name)),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  valid_from TEXT CHECK (valid_from IS NULL OR valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  valid_to TEXT CHECK (valid_to IS NULL OR valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id),
  CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to)
);

-- Řádek šablony: fixed = kladná částka v měně šablony, percent = setiny procenta (1 = 0,01 %) z částky po
-- odečtení pevných řádků, remainder = zbytek. Kladné hodnoty; znaménko dodá pohyb.
CREATE TABLE split_template_lines (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 20),
  category_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('fixed', 'percent', 'remainder')),
  amount INTEGER CHECK ((mode = 'fixed') = (amount IS NOT NULL) AND (amount IS NULL OR amount > 0)),
  percent_bp INTEGER CHECK (
    (mode = 'percent') = (percent_bp IS NOT NULL) AND (percent_bp IS NULL OR percent_bp BETWEEN 1 AND 9999)
  ),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, template_id, position),
  FOREIGN KEY (tenant_id, template_id) REFERENCES split_templates (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id)
);
-- Nejvýš jeden zbytek na šablonu; „právě jeden“ a aspoň dva řádky hlídá dávka sady.
CREATE UNIQUE INDEX split_template_lines_remainder ON split_template_lines (tenant_id, template_id)
  WHERE mode = 'remainder';
