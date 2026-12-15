-- RFIN-39: opatrovnictví – podklad k ročnímu vyúčtování. Expand only, bez backfillu: nové prázdné tabulky
-- a triggery. Zápisy jen schválenými sadami politiky mcp_guardianship_v1 (audit, undo). Neznámé údaje zůstávají
-- NULL, nikdy nula. Žádná jména, účty ani částky v kódu; mapování a texty jsou jen data rodiny.

-- Zapnutí modulu v rodině (jeden řádek s id 'settings') a nepovinné označení pro tisk.
CREATE TABLE guardianship_settings (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL CHECK (id = 'settings'),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  ward_label TEXT CHECK (ward_label IS NULL OR length(ward_label) BETWEEN 1 AND 200),
  case_ref TEXT CHECK (case_ref IS NULL OR length(case_ref) BETWEEN 1 AND 200),
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  PRIMARY KEY (tenant_id, id)
);

-- Řádky výstupu (příjmy/výdaje), které vlastník pojmenuje a na které namapuje kategorie.
CREATE TABLE guardianship_lines (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  sort INTEGER NOT NULL DEFAULT 0 CHECK (typeof(sort) = 'integer' AND sort BETWEEN 0 AND 10000),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  PRIMARY KEY (tenant_id, id)
);

-- Kategorie patří nejvýš jednomu řádku výstupu stejného druhu.
CREATE TABLE guardianship_line_mappings (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  line_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, category_id),
  FOREIGN KEY (tenant_id, line_id) REFERENCES guardianship_lines (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES categories (tenant_id, id)
);

-- Náklad opatrovance zaplacený jinou osobou (opatrovníkem) z vlastních prostředků. Částka je doložená
-- (doklad nebo zdroj); u cestovních náhrad schválená částka se zdrojem, nikdy sazba z tabulky.
CREATE TABLE guardianship_costs (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  incurred_on TEXT NOT NULL CHECK (incurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  purpose TEXT NOT NULL CHECK (length(purpose) BETWEEN 1 AND 500),
  kind TEXT NOT NULL CHECK (kind IN ('cost', 'travel')),
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
  payer TEXT NOT NULL CHECK (length(payer) BETWEEN 1 AND 200),
  payer_person_id TEXT,
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 500),
  document_id TEXT,
  line_id TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payer_person_id) REFERENCES persons (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES documents (tenant_id, id),
  FOREIGN KEY (tenant_id, line_id) REFERENCES guardianship_lines (tenant_id, id)
);

-- Skutečné dorovnání: bankovní pohyb rodiny (odchozí = proplacení opatrovníkovi, příchozí = vrácení přeplatku).
-- Kopie účtu, dne, částky se znaménkem a měny. Jeden pohyb nejvýš jednou.
CREATE TABLE guardianship_settlements (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount <> 0
    AND amount BETWEEN -9007199254740991 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  note TEXT CHECK (note IS NULL OR length(note) <= 1000),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, transaction_id),
  FOREIGN KEY (tenant_id, transaction_id) REFERENCES transactions (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);

-- Část dorovnání přiřazená ke konkrétnímu nákladu (částečné proplacení, jedna platba za víc nákladů).
CREATE TABLE guardianship_allocations (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  settlement_id TEXT NOT NULL,
  cost_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer' AND amount > 0 AND amount <= 9007199254740991),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, settlement_id, cost_id),
  FOREIGN KEY (tenant_id, settlement_id) REFERENCES guardianship_settlements (tenant_id, id),
  FOREIGN KEY (tenant_id, cost_id) REFERENCES guardianship_costs (tenant_id, id)
);
CREATE INDEX guardianship_allocations_cost ON guardianship_allocations (tenant_id, cost_id);

-- Slovní části zprávy za rok; píše je jen vlastník, aplikace je nikdy neodhaduje z pohybů.
CREATE TABLE guardianship_narratives (
  tenant_id TEXT NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (typeof(year) = 'integer' AND year BETWEEN 1900 AND 9999),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  sort INTEGER NOT NULL DEFAULT 0 CHECK (typeof(sort) = 'integer' AND sort BETWEEN 0 AND 10000),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, year, title)
);

-- Mapování jen kategorie stejného druhu jako řádek; druh řádku s mapováním nejde změnit.
CREATE TRIGGER guardianship_mapping_kind_insert BEFORE INSERT ON guardianship_line_mappings
WHEN NOT EXISTS (SELECT 1 FROM guardianship_lines l JOIN categories c ON c.tenant_id = l.tenant_id AND c.id = NEW.category_id
  WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.line_id AND c.kind = l.kind)
BEGIN SELECT RAISE(ABORT, 'guardianship mapping kind mismatch'); END;

CREATE TRIGGER guardianship_mapping_kind_update BEFORE UPDATE ON guardianship_line_mappings
WHEN NOT EXISTS (SELECT 1 FROM guardianship_lines l JOIN categories c ON c.tenant_id = l.tenant_id AND c.id = NEW.category_id
  WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.line_id AND c.kind = l.kind)
BEGIN SELECT RAISE(ABORT, 'guardianship mapping kind mismatch'); END;

CREATE TRIGGER guardianship_line_kind BEFORE UPDATE OF kind ON guardianship_lines
WHEN NEW.kind IS NOT OLD.kind AND (
  EXISTS (SELECT 1 FROM guardianship_line_mappings WHERE tenant_id = NEW.tenant_id AND line_id = NEW.id)
  OR EXISTS (SELECT 1 FROM guardianship_costs WHERE tenant_id = NEW.tenant_id AND line_id = NEW.id))
BEGIN SELECT RAISE(ABORT, 'guardianship line has mappings'); END;

-- Náklad opatrovníka je výdaj: řádek výstupu jen výdajový.
CREATE TRIGGER guardianship_cost_line_insert BEFORE INSERT ON guardianship_costs
WHEN NEW.line_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM guardianship_lines
  WHERE tenant_id = NEW.tenant_id AND id = NEW.line_id AND kind = 'expense')
BEGIN SELECT RAISE(ABORT, 'guardianship cost line must be expense'); END;

CREATE TRIGGER guardianship_cost_line_update BEFORE UPDATE OF line_id ON guardianship_costs
WHEN NEW.line_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM guardianship_lines
  WHERE tenant_id = NEW.tenant_id AND id = NEW.line_id AND kind = 'expense')
BEGIN SELECT RAISE(ABORT, 'guardianship cost line must be expense'); END;

-- Měnu nákladu s přiřazeným dorovnáním nejde změnit (ani vrácením sady).
CREATE TRIGGER guardianship_cost_currency BEFORE UPDATE OF currency ON guardianship_costs
WHEN NEW.currency IS NOT OLD.currency
  AND EXISTS (SELECT 1 FROM guardianship_allocations WHERE tenant_id = NEW.tenant_id AND cost_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'guardianship cost currency has allocations'); END;

-- Proplaceno (odchozí minus vrácené) nesmí přesáhnout částku nákladu.
CREATE TRIGGER guardianship_cost_amount AFTER UPDATE OF amount ON guardianship_costs
WHEN (SELECT coalesce(sum(CASE WHEN s.amount < 0 THEN a.amount ELSE -a.amount END), 0)
  FROM guardianship_allocations a JOIN guardianship_settlements s ON s.tenant_id = a.tenant_id AND s.id = a.settlement_id
  WHERE a.tenant_id = NEW.tenant_id AND a.cost_id = NEW.id) NOT BETWEEN 0 AND NEW.amount
BEGIN SELECT RAISE(ABORT, 'guardianship cost over-reimbursed'); END;

-- Dorovnání odpovídá skutečnému pohybu rodiny (účet, den, částka se znaménkem, měna), ne vlastnímu převodu.
CREATE TRIGGER guardianship_settlement_matches_insert BEFORE INSERT ON guardianship_settlements
WHEN NOT EXISTS (SELECT 1 FROM transactions t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id
  AND t.account_id = NEW.account_id AND substr(t.booked_at, 1, 10) = NEW.paid_on AND t.amount = NEW.amount
  AND t.currency = NEW.currency AND coalesce(t.type, '') <> 'internal_transfer')
BEGIN SELECT RAISE(ABORT, 'guardianship settlement does not match transaction'); END;

CREATE TRIGGER guardianship_settlement_matches_update BEFORE UPDATE ON guardianship_settlements
WHEN NOT EXISTS (SELECT 1 FROM transactions t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.transaction_id
  AND t.account_id = NEW.account_id AND substr(t.booked_at, 1, 10) = NEW.paid_on AND t.amount = NEW.amount
  AND t.currency = NEW.currency AND coalesce(t.type, '') <> 'internal_transfer')
BEGIN SELECT RAISE(ABORT, 'guardianship settlement does not match transaction'); END;

-- Pohyb s dorovnáním nejde změnit tak, aby mu dorovnání přestalo odpovídat (vlastní převod, účet, den, částka, měna).
CREATE TRIGGER transaction_guardianship_settlement BEFORE UPDATE OF type, account_id, booked_at, amount, currency ON transactions
WHEN EXISTS (SELECT 1 FROM guardianship_settlements s WHERE s.tenant_id = OLD.tenant_id AND s.transaction_id = OLD.id
  AND NOT (NEW.account_id = s.account_id AND substr(NEW.booked_at, 1, 10) = s.paid_on AND NEW.amount = s.amount
    AND NEW.currency = s.currency AND coalesce(NEW.type, '') <> 'internal_transfer'))
BEGIN SELECT RAISE(ABORT, 'transaction has guardianship settlement'); END;

-- Jeden pohyb se nezapočte dvakrát: ne jako dorovnání a zároveň úhrada smlouvy, splátka, úhrada předplatného,
-- platba účastníka nebo investiční tok (a naopak).
CREATE TRIGGER guardianship_settlement_claim_insert BEFORE INSERT ON guardianship_settlements
WHEN EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = NEW.tenant_id
    AND (transaction_id = NEW.transaction_id OR pair_transaction_id = NEW.transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER guardianship_settlement_claim_update BEFORE UPDATE OF transaction_id ON guardianship_settlements
WHEN EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
  OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = NEW.tenant_id
    AND (transaction_id = NEW.transaction_id OR pair_transaction_id = NEW.transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER contract_payment_guardianship_claim_insert BEFORE INSERT ON contract_payments
WHEN EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER contract_payment_guardianship_claim_update BEFORE UPDATE OF transaction_id ON contract_payments
WHEN EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER subscription_payment_guardianship_claim BEFORE INSERT ON subscription_payments
WHEN EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.transaction_tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER participant_payment_guardianship_claim BEFORE INSERT ON subscription_participant_payments
WHEN EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER loan_payment_guardianship_claim_insert BEFORE INSERT ON loan_payments
WHEN NEW.transaction_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER loan_payment_guardianship_claim_update BEFORE UPDATE OF transaction_id ON loan_payments
WHEN NEW.transaction_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.transaction_id)
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER investment_flow_guardianship_claim_insert BEFORE INSERT ON investment_flows
WHEN EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id
  AND transaction_id IN (NEW.transaction_id, NEW.pair_transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

CREATE TRIGGER investment_flow_guardianship_claim_update BEFORE UPDATE OF transaction_id, pair_transaction_id ON investment_flows
WHEN EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id
  AND transaction_id IN (NEW.transaction_id, NEW.pair_transaction_id))
BEGIN SELECT RAISE(ABORT, 'transaction already claimed'); END;

-- Přiřazení je v měně nákladu i dorovnání (kurz se neodhaduje).
CREATE TRIGGER guardianship_allocation_currency_insert BEFORE INSERT ON guardianship_allocations
WHEN NOT EXISTS (SELECT 1 FROM guardianship_costs c JOIN guardianship_settlements s ON s.tenant_id = c.tenant_id
  AND s.id = NEW.settlement_id WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.cost_id
  AND c.currency = NEW.currency AND s.currency = NEW.currency)
BEGIN SELECT RAISE(ABORT, 'guardianship allocation currency mismatch'); END;

CREATE TRIGGER guardianship_allocation_currency_update BEFORE UPDATE ON guardianship_allocations
WHEN NOT EXISTS (SELECT 1 FROM guardianship_costs c JOIN guardianship_settlements s ON s.tenant_id = c.tenant_id
  AND s.id = NEW.settlement_id WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.cost_id
  AND c.currency = NEW.currency AND s.currency = NEW.currency)
BEGIN SELECT RAISE(ABORT, 'guardianship allocation currency mismatch'); END;

-- Součet přiřazení nepřesáhne částku pohybu; proplaceno u nákladu zůstane mezi nulou a jeho částkou.
-- Kontrola po zápisu, takže platí i pro souběžně schválené sady a vrácení.
CREATE TRIGGER guardianship_allocation_settlement_sum AFTER INSERT ON guardianship_allocations
WHEN (SELECT sum(amount) FROM guardianship_allocations WHERE tenant_id = NEW.tenant_id AND settlement_id = NEW.settlement_id)
  > (SELECT abs(amount) FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id AND id = NEW.settlement_id)
BEGIN SELECT RAISE(ABORT, 'guardianship settlement over-allocated'); END;

CREATE TRIGGER guardianship_allocation_settlement_sum_update AFTER UPDATE ON guardianship_allocations
WHEN (SELECT sum(amount) FROM guardianship_allocations WHERE tenant_id = NEW.tenant_id AND settlement_id = NEW.settlement_id)
  > (SELECT abs(amount) FROM guardianship_settlements WHERE tenant_id = NEW.tenant_id AND id = NEW.settlement_id)
BEGIN SELECT RAISE(ABORT, 'guardianship settlement over-allocated'); END;

CREATE TRIGGER guardianship_allocation_cost_insert AFTER INSERT ON guardianship_allocations
WHEN EXISTS (SELECT 1 FROM guardianship_costs c WHERE c.tenant_id = NEW.tenant_id AND c.id IN (NEW.cost_id)
  AND (SELECT coalesce(sum(CASE WHEN s.amount < 0 THEN a.amount ELSE -a.amount END), 0)
    FROM guardianship_allocations a
    JOIN guardianship_settlements s ON s.tenant_id = a.tenant_id AND s.id = a.settlement_id
    WHERE a.tenant_id = c.tenant_id AND a.cost_id = c.id) NOT BETWEEN 0 AND c.amount)
BEGIN SELECT RAISE(ABORT, 'guardianship cost over-reimbursed'); END;

CREATE TRIGGER guardianship_allocation_cost_update AFTER UPDATE ON guardianship_allocations
WHEN EXISTS (SELECT 1 FROM guardianship_costs c WHERE c.tenant_id = NEW.tenant_id AND c.id IN (NEW.cost_id, OLD.cost_id)
  AND (SELECT coalesce(sum(CASE WHEN s.amount < 0 THEN a.amount ELSE -a.amount END), 0)
    FROM guardianship_allocations a
    JOIN guardianship_settlements s ON s.tenant_id = a.tenant_id AND s.id = a.settlement_id
    WHERE a.tenant_id = c.tenant_id AND a.cost_id = c.id) NOT BETWEEN 0 AND c.amount)
BEGIN SELECT RAISE(ABORT, 'guardianship cost over-reimbursed'); END;

CREATE TRIGGER guardianship_allocation_cost_delete AFTER DELETE ON guardianship_allocations
WHEN EXISTS (SELECT 1 FROM guardianship_costs c WHERE c.tenant_id = OLD.tenant_id AND c.id IN (OLD.cost_id)
  AND (SELECT coalesce(sum(CASE WHEN s.amount < 0 THEN a.amount ELSE -a.amount END), 0)
    FROM guardianship_allocations a
    JOIN guardianship_settlements s ON s.tenant_id = a.tenant_id AND s.id = a.settlement_id
    WHERE a.tenant_id = c.tenant_id AND a.cost_id = c.id) NOT BETWEEN 0 AND c.amount)
BEGIN SELECT RAISE(ABORT, 'guardianship cost over-reimbursed'); END;
