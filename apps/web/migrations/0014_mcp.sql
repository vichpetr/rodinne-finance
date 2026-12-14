-- Připojení MCP klientů (jeden souhlas = jeden klient, uživatel a rodina), jednorázovost souhlasu
-- a kódu, hodinová kvóta a metadata volání nástrojů.
-- Vazba na memberships s CASCADE: odebrání přístupu do rodiny připojení trvale zruší.
CREATE TABLE mcp_connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_host TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  code_redeemed_at TEXT,
  revoked_at TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE INDEX mcp_connections_user ON mcp_connections (tenant_id, user_id);

-- Rozhodnuté souhlasové formuláře (SHA-256 handle). Atomický zápis, KV to neumí.
CREATE TABLE mcp_consent_claims (
  handle_hash TEXT PRIMARY KEY,
  claimed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX mcp_consent_claims_claimed ON mcp_consent_claims (claimed_at);

-- Jeden řádek na uživatele: požadavky v běžící hodině.
CREATE TABLE mcp_usage (
  user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  hour TEXT NOT NULL,
  requests INTEGER NOT NULL
);

-- Jen metadata: žádné argumenty, výsledky ani tokeny. Bez FK na připojení, aby záznam přežil jeho smazání.
-- 'started' bez dalšího přechodu znamená neznámý výsledek; 'rejected' se k nástroji vůbec nedostalo.
CREATE TABLE mcp_tool_calls (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  connection_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  access TEXT CHECK (access IN ('read', 'write')),
  outcome TEXT NOT NULL CHECK (outcome IN ('started', 'ok', 'denied', 'error', 'rejected')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX mcp_tool_calls_created ON mcp_tool_calls (tenant_id, created_at);
