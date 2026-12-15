-- RFIN-28: očekávané pravidelné výpisy účtu pro seznam Ke kontrole. Expand only, bez backfillu: výchozí stav
-- je „nenastaveno“ a chybějící výpis se pak nehlásí. Zápisy jen auditovanými sadami (source ui, undo),
-- nastavuje jen aktuální vlastník. Období jsou kalendářní (měsíc, čtvrtletí, rok).
CREATE TABLE statement_expectations (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
  tracking_from TEXT NOT NULL CHECK (tracking_from GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
    AND tracking_from BETWEEN '2000-01-01' AND '2100-12-31'),
  grace_days INTEGER NOT NULL CHECK (typeof(grace_days) = 'integer' AND grace_days BETWEEN 0 AND 90),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, account_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);

-- Potvrzení odeslaného formuláře nového nastavení: opakované odeslání (i po vrácení sady) nic dalšího nevytvoří.
CREATE TABLE review_form_requests (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 16 AND 64),
  entity_id TEXT NOT NULL,
  user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, request_id)
);
