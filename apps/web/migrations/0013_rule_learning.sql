ALTER TABLE rule_suggestions ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(evidence) AND json_type(evidence) = 'array');
ALTER TABLE rules ADD COLUMN learned INTEGER NOT NULL DEFAULT 0 CHECK (learned IN (0, 1));
CREATE INDEX rule_suggestions_rule ON rule_suggestions (tenant_id, rule_id) WHERE rule_id IS NOT NULL;
