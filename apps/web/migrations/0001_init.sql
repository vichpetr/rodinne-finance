-- Úvodní migrace: technická tabulka pro sledování verze schématu aplikace.
-- Datový model přidá RFIN-6.
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
