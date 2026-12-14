-- Správa domácností (RFIN-60).
-- Globální role správce aplikace. Nastavuje se jen přímo v D1 (konzole, MCP), nikdy z aplikace;
-- bez backfillu, všichni zůstávají nesprávci. Správce nevidí data rodiny, pokud v ní není členem.
ALTER TABLE users ADD COLUMN is_app_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_app_admin IN (0, 1));

-- Archivovaná domácnost se nikomu nenabízí ani neotevře, data zůstávají beze změny.
-- NULL = aktivní; obnovení archivace vrací NULL.
ALTER TABLE tenants ADD COLUMN archived_at TEXT;
