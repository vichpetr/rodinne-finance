-- Primární měna domácnosti (RFIN-71): měna souhrnů investic a čistého jmění. Produkty a snímky zůstávají
-- ve své měně, přepočet jde kurzem ČNB k datu. Expand only: starý Worker sloupec nečte, všechny rodiny
-- dostanou výchozí CZK (chování beze změny). Bez backfillu, měnu mění jen vlastník z aplikace.
ALTER TABLE tenants ADD COLUMN primary_currency TEXT NOT NULL DEFAULT 'CZK'
  CHECK (length(primary_currency) = 3 AND primary_currency NOT GLOB '*[^A-Z]*');
