-- Čtení dokladů přes AI (RFIN-82). Expand only: starý Worker sloupec ani tabulku nečte.
-- document_ai = výslovný souhlas vlastníka s odesíláním originálů dokladů rodiny poskytovateli modelu;
-- výchozí 0 pro všechny rodiny, mění ho jen vlastník z aplikace s auditem.
ALTER TABLE tenants ADD COLUMN document_ai INTEGER NOT NULL DEFAULT 0 CHECK (document_ai IN (0, 1));

-- Odvozený výsledek čtení jednoho originálu (podle SHA-256). Nic z něj se samo nezapíše do dokladů,
-- párování ani DPH: jen předvyplní formuláře, které vlastník odešle jako běžný návrh ke schválení.
CREATE TABLE document_ai_reads (
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  lease_until TEXT,
  model TEXT CHECK (model IS NULL OR length(model) <= 100),
  result TEXT CHECK (result IS NULL OR (json_valid(result) AND length(result) <= 131072)),
  error TEXT CHECK (error IS NULL OR length(error) <= 300),
  requested_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, sha256),
  CHECK ((status = 'done') = (result IS NOT NULL))
);
CREATE INDEX document_ai_reads_queue ON document_ai_reads (status, updated_at)
  WHERE status IN ('pending', 'running');
