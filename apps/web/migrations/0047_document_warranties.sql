-- RFIN-79: záruky k dokladům (celý doklad nebo jedna položka). Jen data schválená sadou změn (politika dokladů).
-- Konec záruky je vždy výslovné datum potvrzené vlastníkem; výchozí návrh 24 měsíců od převzetí je jen předvyplnění.
-- basis: statutory = zákonná doba pro vytknutí vady, extended = prodloužená záruka, document = podle dokladu.
CREATE TABLE document_warranties (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  document_id TEXT NOT NULL,
  item_position INTEGER CHECK (item_position IS NULL OR (typeof(item_position) = 'integer' AND item_position BETWEEN 1 AND 400)),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  starts_on TEXT NOT NULL CHECK (starts_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND date(starts_on) = starts_on),
  ends_on TEXT NOT NULL CHECK (ends_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND date(ends_on) = ends_on),
  basis TEXT NOT NULL CHECK (basis IN ('statutory', 'extended', 'document')),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 1000),
  CHECK (ends_on > starts_on),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);
CREATE INDEX document_warranties_ends ON document_warranties (tenant_id, ends_on);
