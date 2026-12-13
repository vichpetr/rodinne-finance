-- Kurzy ČNB (veřejná data, společná pro všechny rodiny): kolik Kč za 1 jednotku měny v daný den.
CREATE TABLE fx_rates (
  currency TEXT NOT NULL,
  rate_date TEXT NOT NULL,
  czk_per_unit REAL NOT NULL CHECK (czk_per_unit > 0),
  PRIMARY KEY (currency, rate_date)
);

-- Kdy se naposledy stáhl roční soubor kurzů; uzavřený rok se už znovu nestahuje.
CREATE TABLE fx_years (
  year INTEGER PRIMARY KEY,
  fetched_at TEXT NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1))
);
