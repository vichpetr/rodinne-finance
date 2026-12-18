-- RFIN-77: položky dokladu (účtenka, faktura). Jen data schválená sadou změn (politika dokladů), audit a undo.
-- Částka položky je včetně DPH v nejmenších jednotkách měny dokladu; sleva je záporná. Neznámá sazba či DPH je NULL,
-- nikdy nula. kind odlišuje zboží od spropitného, dopravy, poplatku, slevy a zálohy na obal. Kategorie položky
-- tu není: přiřazuje ji až rozpad pohybu (RFIN-78), aby katalog kategorií nezískal další vazbu.
CREATE TABLE document_items (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  document_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position BETWEEN 1 AND 400),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  quantity TEXT CHECK (quantity IS NULL OR (length(quantity) <= 20 AND quantity GLOB '[0-9]*' AND quantity NOT GLOB '*[^0-9.]*')),
  unit TEXT CHECK (unit IS NULL OR length(unit) BETWEEN 1 AND 20),
  total INTEGER NOT NULL CHECK (typeof(total) = 'integer' AND abs(total) <= 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
  vat_rate TEXT CHECK (vat_rate IS NULL OR (length(vat_rate) <= 6 AND vat_rate GLOB '[0-9]*' AND vat_rate NOT GLOB '*[^0-9.]*')),
  vat_amount INTEGER CHECK (vat_amount IS NULL OR (typeof(vat_amount) = 'integer' AND abs(vat_amount) <= 9007199254740991)),
  kind TEXT NOT NULL DEFAULT 'item' CHECK (kind IN ('item', 'discount', 'tip', 'delivery', 'fee', 'deposit')),
  source TEXT NOT NULL CHECK (source IN ('isdoc', 'ui', 'mcp')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, document_id, position),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);

-- Položky z přílohy ISDOC e-mailového dokladu; do document_items je přenese až schválená vazba.
ALTER TABLE document_intakes ADD COLUMN items TEXT CHECK (items IS NULL OR (json_valid(items) AND json_type(items) = 'array' AND json_array_length(items) BETWEEN 1 AND 400));
CREATE TRIGGER document_intake_items BEFORE UPDATE OF items ON document_intakes BEGIN
  SELECT RAISE(ABORT, 'immutable document intake items');
END;
