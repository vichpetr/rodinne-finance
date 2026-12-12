-- Navržené operace sady změn (JSON), aby šla sada potvrdit později.
ALTER TABLE change_sets ADD COLUMN operations TEXT CHECK (operations IS NULL OR json_valid(operations));
