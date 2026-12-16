-- Kontrola „pohyb už je investičním tokem“ hledá tok podle transaction_id i pair_transaction_id. Bez indexů
-- prochází pro každý pohyb všechny toky rodiny a na delších seznamech přetěžuje D1. Dotazy kladou obě
-- podmínky jako samostatné EXISTS, aby plánovač použil každý index zvlášť. Expand only, data se nemění.
CREATE INDEX investment_flow_transaction ON investment_flows (tenant_id, transaction_id);
CREATE INDEX investment_flow_pair_transaction ON investment_flows (tenant_id, pair_transaction_id);
