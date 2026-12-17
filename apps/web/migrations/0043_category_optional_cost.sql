-- Kategorie mimo nutné náklady (stránka Pravidelné platby): platby v takové kategorii (a jejích podkategoriích)
-- se počítají jen do součtu „včetně spoření a darů“, ne do nutných nákladů. Expand only, výchozí 0 = beze změny
-- chování; starý Worker sloupec nečte. Nastavuje jen vlastník auditovanou sadou, bez backfillu.
ALTER TABLE categories ADD COLUMN optional_cost INTEGER NOT NULL DEFAULT 0 CHECK (optional_cost IN (0, 1));
