-- MCP připojení patří uživateli; ke kterým domácnostem a jak smí, určuje mcp_connection_households.
-- SQLite neumí odebrat sloupec s cizím klíčem, tabulky se přestaví i s daty.
CREATE TABLE mcp_connections_v2 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_host TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  code_redeemed_at TEXT,
  revoked_at TEXT
);
INSERT INTO mcp_connections_v2 (id, user_id, client_id, client_name, redirect_host, scopes,
  created_at, code_redeemed_at, revoked_at)
SELECT id, user_id, client_id, client_name, redirect_host, scopes, created_at, code_redeemed_at,
  revoked_at
FROM mcp_connections;

CREATE TABLE mcp_households_seed AS SELECT id, tenant_id, user_id, scopes FROM mcp_connections;
DROP TABLE mcp_connections;
ALTER TABLE mcp_connections_v2 RENAME TO mcp_connections;
CREATE INDEX mcp_connections_user ON mcp_connections (user_id, created_at);

-- level: read = čtení, propose = i návrhy sad změn, apply = i jejich schválení a vrácení přes MCP.
-- modules NULL = všechny moduly, které dovolí role; jinak JSON pole zúžení.
CREATE TABLE mcp_connection_households (
  connection_id TEXT NOT NULL REFERENCES mcp_connections (id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('read', 'propose', 'apply')),
  modules TEXT CHECK (modules IS NULL OR json_valid(modules)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (connection_id, tenant_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE INDEX mcp_connection_households_tenant ON mcp_connection_households (tenant_id);

-- Dosavadní připojení: jedna domácnost, zápis = návrhy i schvalování jako dosud.
INSERT INTO mcp_connection_households (connection_id, tenant_id, user_id, level)
SELECT s.id, s.tenant_id, s.user_id,
  CASE WHEN instr(' ' || s.scopes || ' ', ' mcp:write ') > 0 THEN 'apply' ELSE 'read' END
FROM mcp_households_seed s
JOIN memberships m ON m.tenant_id = s.tenant_id AND m.user_id = s.user_id;
DROP TABLE mcp_households_seed;

-- Volání se zapíše dřív, než je známá domácnost (doplní se po jejím ověření).
CREATE TABLE mcp_tool_calls_v2 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT REFERENCES tenants (id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  connection_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  access TEXT CHECK (access IN ('read', 'write')),
  outcome TEXT NOT NULL CHECK (outcome IN ('started', 'ok', 'denied', 'error', 'rejected')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO mcp_tool_calls_v2 SELECT id, tenant_id, user_id, connection_id, client_id, tool, access,
  outcome, created_at FROM mcp_tool_calls;
DROP TABLE mcp_tool_calls;
ALTER TABLE mcp_tool_calls_v2 RENAME TO mcp_tool_calls;
CREATE INDEX mcp_tool_calls_created ON mcp_tool_calls (tenant_id, created_at);
CREATE INDEX mcp_tool_calls_connection ON mcp_tool_calls (connection_id, created_at);
