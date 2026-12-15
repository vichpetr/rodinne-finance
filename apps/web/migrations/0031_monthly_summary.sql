-- RFIN-29: měsíční souhrn e-mailem. Expand only, bez backfillu: bez řádku nastavení je souhrn vypnutý a nikomu
-- nic nechodí. Nastavení a příjemce mění jen aktuální vlastník auditovanými sadami (source ui, undo).
CREATE TABLE monthly_summary_settings (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  -- Kolik dní po konci měsíce se čeká na očekávané výpisy; potom se souhrn pošle jako neúplný.
  wait_days INTEGER NOT NULL DEFAULT 10 CHECK (typeof(wait_days) = 'integer' AND wait_days BETWEEN 0 AND 20),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id)
);

CREATE TABLE monthly_summary_recipients (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id)
);

-- Odhlášení příjemce samotným uživatelem; má přednost před nastavením vlastníka.
CREATE TABLE monthly_summary_optouts (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, user_id)
);

-- Záznam odeslání bez těla zprávy. Řádky se nemažou. generation 0 = automatické odeslání (cron),
-- 1… = ruční opětovná odeslání vlastníkem; unikátní klíč je atomický claim pro souběžné běhy.
CREATE TABLE monthly_summary_sends (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  user_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation >= 0),
  recipient TEXT NOT NULL,
  version INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('cron', 'manual')),
  state TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'failed', 'uncertain')),
  tries INTEGER NOT NULL DEFAULT 1 CHECK (tries BETWEEN 1 AND 3),
  complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
  error TEXT CHECK (error IS NULL OR length(error) <= 80),
  message_id TEXT CHECK (message_id IS NULL OR length(message_id) <= 200),
  reason TEXT CHECK (reason IS NULL OR length(reason) <= 300),
  requested_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  sent_at TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, month, user_id, generation),
  CHECK ((trigger = 'cron') = (generation = 0)),
  CHECK (trigger = 'cron' OR reason IS NOT NULL)
);
CREATE INDEX monthly_summary_sends_state ON monthly_summary_sends (state, updated_at);
