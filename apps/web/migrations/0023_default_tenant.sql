-- Domácnost, která se uživateli otevře po přihlášení (RFIN-55). Nastavení uživatele, ne data rodiny;
-- platí jen, dokud je uživatel v domácnosti členem (ověřuje aplikace při čtení).
ALTER TABLE users ADD COLUMN default_tenant_id TEXT REFERENCES tenants (id) ON DELETE SET NULL;
