-- RFIN-53: tagy bankovních pohybů jako volitelné rozšíření hlavní kategorie. Expand only, bez backfillu:
-- dvě nové prázdné tabulky. Tag nemění kategorii, typ ani bankovní údaje pohybu. Zápisy jen auditovanými
-- sadami (source ui, undo), nastavuje jen aktuální vlastník. Žádné názvy tagů v kódu; vše je evidence v D1.
CREATE TABLE tags (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  -- Normalizovaný název: oříznutý, mezery sloučené do jedné (docs/tags.md).
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60 AND name = trim(name) AND instr(name, '  ') = 0),
  -- Klíč jedinečnosti: NFC + toLowerCase v aplikaci; lower() zde hlídá aspoň ASCII část.
  name_key TEXT NOT NULL CHECK (length(name_key) BETWEEN 1 AND 240 AND name_key = lower(name_key)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, name_key)
);

-- Vazba pohyb–tag. Složené cizí klíče drží pohyb i tag ve stejné rodině; jeden tag nejvýš jednou na pohyb.
CREATE TABLE transaction_tags (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, transaction_id, tag_id),
  FOREIGN KEY (tenant_id, transaction_id) REFERENCES transactions (tenant_id, id),
  FOREIGN KEY (tenant_id, tag_id) REFERENCES tags (tenant_id, id)
);
CREATE INDEX transaction_tags_tag ON transaction_tags (tenant_id, tag_id, transaction_id);

-- Nejvýš 20 tagů na pohyb, i pro undo a každého budoucího zapisovatele.
CREATE TRIGGER transaction_tags_limit BEFORE INSERT ON transaction_tags
WHEN (SELECT count(*) FROM transaction_tags WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id) >= 20
BEGIN SELECT RAISE(ABORT, 'too many tags on transaction'); END;
