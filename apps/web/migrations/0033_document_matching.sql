-- RFIN-36: automatické párování dokladů. Expand only, bez backfillu a bez přepisu bankovní historie.
-- Originál přijatý e-mailem je ověřené nahrávání s origin='email' (připsané aktuálnímu vlastníkovi jako příjemci),
-- do kvóty uživatelských nahrávání se nepočítá. document_intakes drží zdroj, hash a údaje s doloženým původem;
-- vazbu vytváří jen sada změn s auditem (automatika jen u e-mailu, ruční a MCP zdroj vždy přes schválení).
ALTER TABLE document_uploads ADD COLUMN origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'email'));

DROP TRIGGER document_upload_quota;
CREATE TRIGGER document_upload_quota BEFORE INSERT ON document_uploads WHEN NEW.origin = 'user' BEGIN
  SELECT CASE WHEN (SELECT count(*) FROM document_uploads WHERE tenant_id=NEW.tenant_id AND user_id=NEW.user_id AND origin='user' AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))>=10 THEN RAISE(ABORT,'document upload quota') END;
END;
CREATE TRIGGER document_email_upload BEFORE INSERT ON document_uploads WHEN NEW.origin = 'email' BEGIN
  SELECT CASE
    WHEN NEW.state <> 'verified' OR NEW.mime IS NULL OR NEW.document_id IS NULL OR NEW.connection_id IS NOT NULL
      THEN RAISE(ABORT, 'email document must be verified')
    WHEN (SELECT count(*) FROM document_uploads WHERE tenant_id=NEW.tenant_id AND origin='email' AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))>=100
      THEN RAISE(ABORT, 'document email quota')
  END;
END;

CREATE TABLE document_intakes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  upload_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('email', 'ui', 'mcp')),
  inbound_email_id TEXT,
  -- Původ údajů: strukturovaná příloha ISDOC, platební řetězec SPD v textu PDF, ručně nebo MCP volající.
  facts_source TEXT CHECK (facts_source IS NULL OR facts_source IN ('isdoc', 'spd', 'ui', 'mcp')),
  facts_ref TEXT CHECK (facts_ref IS NULL OR length(facts_ref) <= 200),
  -- Částka k úhradě v nejmenších jednotkách měny, vždy kladná; znaménko pohybu určuje druh platby.
  amount INTEGER CHECK (amount IS NULL OR (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991)),
  currency TEXT CHECK (currency IS NULL OR (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]')),
  document_date TEXT CHECK (document_date IS NULL OR document_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  -- VS bez úvodních nul (1–10 číslic), porovnává se jen přesně.
  vs TEXT CHECK (vs IS NULL OR (length(vs) BETWEEN 1 AND 10 AND vs GLOB '[1-9]*' AND vs NOT GLOB '*[^0-9]*')),
  payment_kind TEXT NOT NULL DEFAULT 'full' CHECK (payment_kind IN ('full', 'partial', 'summary', 'refund')),
  facts_issue TEXT CHECK (facts_issue IS NULL OR length(facts_issue) <= 300),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'waiting', 'review', 'linked', 'dismissed')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('missing_facts', 'refund', 'partial', 'ambiguous',
    'currency_mismatch', 'vs_mismatch', 'candidate_linked', 'duplicate_facts', 'no_match', 'unique_match', 'decided')),
  candidates TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(candidates) AND json_type(candidates) = 'array'
    AND json_array_length(candidates) <= 20),
  candidate_count INTEGER NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
  decision_note TEXT CHECK (decision_note IS NULL OR length(decision_note) <= 1000),
  received_count INTEGER NOT NULL DEFAULT 1 CHECK (received_count >= 1),
  evaluated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, sha256),
  FOREIGN KEY (tenant_id, upload_id) REFERENCES document_uploads (tenant_id, id)
);
CREATE INDEX document_intakes_status ON document_intakes (tenant_id, status, created_at);
CREATE INDEX document_intakes_facts ON document_intakes (tenant_id, currency, amount);

CREATE TRIGGER document_intake_verified BEFORE INSERT ON document_intakes BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM document_uploads u WHERE u.tenant_id = NEW.tenant_id AND u.id = NEW.upload_id
    AND u.state = 'verified' AND u.expected_hash = NEW.sha256 AND u.document_id = NEW.document_id)
    THEN RAISE(ABORT, 'document intake not verified') END;
END;
CREATE TRIGGER document_intake_source_immutable BEFORE UPDATE OF sha256, upload_id, document_id, origin, inbound_email_id ON document_intakes BEGIN
  SELECT RAISE(ABORT, 'immutable document intake source');
END;
-- Údaje z e-mailu jsou doložené přílohou a nemění se; ruční/MCP údaje lze opravit jen před vazbou.
CREATE TRIGGER document_intake_facts BEFORE UPDATE OF facts_source, facts_ref, amount, currency, document_date, vs, payment_kind, facts_issue ON document_intakes
WHEN OLD.origin = 'email' OR OLD.status = 'linked' BEGIN
  SELECT RAISE(ABORT, 'immutable document intake facts');
END;
