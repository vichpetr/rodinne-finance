-- RFIN-80: daňové údaje dokladu pro podklad k DPH plátce (OSVČ). Jen data schválená sadou změn (politika dokladů).
-- Jeden záznam na doklad; existence záznamu = doklad patří k podnikání, business_share je výslovný podíl v procentech.
-- Částky řádků jsou v Kč (haléře): daň se na daňovém dokladu uvádí v české měně (§ 29 odst. 1 písm. l) ZDPH).
-- direction: received = přijaté plnění (odpočet), issued = uskutečněné plnění.
-- regime: domestic = tuzemsko, reverse_charge = přenesená daňová povinnost v tuzemsku, foreign_service = služba z/do ciziny.
CREATE TABLE document_tax (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  document_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('received', 'issued')),
  regime TEXT NOT NULL CHECK (regime IN ('domestic', 'reverse_charge', 'foreign_service')),
  counterparty_name TEXT CHECK (counterparty_name IS NULL OR length(counterparty_name) BETWEEN 1 AND 200),
  counterparty_vat_id TEXT CHECK (counterparty_vat_id IS NULL OR (length(counterparty_vat_id) BETWEEN 4 AND 14 AND counterparty_vat_id GLOB '[A-Z][A-Z]*' AND NOT counterparty_vat_id GLOB '*[^A-Z0-9]*')),
  document_number TEXT CHECK (document_number IS NULL OR length(document_number) BETWEEN 1 AND 100),
  taxable_on TEXT NOT NULL CHECK (taxable_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' AND date(taxable_on) = taxable_on),
  business_share INTEGER NOT NULL CHECK (typeof(business_share) = 'integer' AND business_share BETWEEN 1 AND 100),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 1000),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, document_id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id)
);
CREATE INDEX document_tax_taxable ON document_tax (tenant_id, taxable_on);
-- Základ a daň po sazbách; rate '0' = plnění bez daně (osvobozené nebo mimo předmět), daň pak 0.
CREATE TABLE document_tax_lines (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  tax_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position BETWEEN 1 AND 10),
  rate TEXT NOT NULL CHECK (rate IN ('21', '12', '0')),
  base INTEGER NOT NULL CHECK (typeof(base) = 'integer' AND abs(base) <= 100000000000000),
  vat INTEGER NOT NULL CHECK (typeof(vat) = 'integer' AND abs(vat) <= 100000000000000),
  CHECK (rate <> '0' OR vat = 0),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, tax_id, position),
  FOREIGN KEY (tenant_id, tax_id) REFERENCES document_tax (tenant_id, id)
);
