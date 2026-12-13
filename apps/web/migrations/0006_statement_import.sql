-- Výsledek zpracování výpisu (RFIN-16); jen nové nullable sloupce.
ALTER TABLE statements ADD COLUMN bank TEXT;
ALTER TABLE statements ADD COLUMN statement_no TEXT;
ALTER TABLE statements ADD COLUMN filename TEXT;
ALTER TABLE statements ADD COLUMN transaction_count INTEGER;
ALTER TABLE statements ADD COLUMN imported_count INTEGER;
ALTER TABLE statements ADD COLUMN balance_difference INTEGER;
ALTER TABLE statements ADD COLUMN change_set_id TEXT;
