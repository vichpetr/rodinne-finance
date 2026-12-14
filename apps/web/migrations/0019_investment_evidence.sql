CREATE TABLE investment_products (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 name TEXT NOT NULL, platform TEXT NOT NULL, asset_type TEXT NOT NULL,
 person_id TEXT NOT NULL, currency TEXT NOT NULL, isin TEXT, account_id TEXT,
 aliases TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(aliases) AND json_array_length(aliases)<=10),
 closed_at TEXT, UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,person_id) REFERENCES persons(tenant_id,id),
 FOREIGN KEY(tenant_id,account_id) REFERENCES accounts(tenant_id,id)
);
CREATE TABLE valuations_next (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 account_id TEXT, product_id TEXT, as_of TEXT NOT NULL, value INTEGER, currency TEXT NOT NULL,
 cash INTEGER, costs INTEGER, source TEXT NOT NULL CHECK(source IN ('statement','manual','mcp','sheets')),
 statement_id TEXT, change_set_id TEXT,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 state TEXT NOT NULL DEFAULT 'valid' CHECK(state IN ('valid','missing','invalid','closed')),
 source_date TEXT, source_ref TEXT, source_key TEXT,
 verification TEXT NOT NULL DEFAULT 'unverified' CHECK(verification IN ('unverified','verified','disputed')),
 verified_on TEXT CHECK(account_id IS NOT NULL OR verification!='verified' OR verified_on IS NOT NULL), quantity TEXT, price TEXT, price_currency TEXT, unit TEXT, resolved_sources TEXT CHECK(resolved_sources IS NULL OR (json_valid(resolved_sources) AND json_array_length(resolved_sources)<=50)), selected INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0,1)),
 CHECK((account_id IS NOT NULL AND product_id IS NULL AND typeof(value)='integer' AND state='valid' AND source IN ('statement','manual','mcp')) OR
       (account_id IS NULL AND product_id IS NOT NULL AND source_ref IS NOT NULL AND source_date IS NOT NULL AND source_key IS NOT NULL AND
        ((state='valid' AND typeof(value)='integer' AND value>=0 AND value<=9007199254740991) OR (state!='valid' AND value IS NULL)))),
 UNIQUE(tenant_id,id), UNIQUE(tenant_id,account_id,as_of,source,currency),
 UNIQUE(tenant_id,product_id,as_of,currency,source_key),
 FOREIGN KEY(tenant_id,account_id) REFERENCES accounts(tenant_id,id),
 FOREIGN KEY(tenant_id,product_id) REFERENCES investment_products(tenant_id,id),
 FOREIGN KEY(tenant_id,statement_id) REFERENCES statements(tenant_id,id)
);
INSERT INTO valuations_next(id,tenant_id,account_id,as_of,value,currency,cash,costs,source,statement_id,change_set_id,created_at)
 SELECT id,tenant_id,account_id,as_of,value,currency,cash,costs,source,statement_id,change_set_id,created_at FROM valuations;
CREATE TABLE valuation_holdings_next (
 tenant_id TEXT NOT NULL, valuation_id TEXT NOT NULL, position INTEGER NOT NULL,
 name TEXT NOT NULL, isin TEXT, units TEXT, price TEXT, price_date TEXT, value INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,valuation_id,position),
 FOREIGN KEY(tenant_id,valuation_id) REFERENCES valuations_next(tenant_id,id) ON DELETE CASCADE
);
INSERT INTO valuation_holdings_next SELECT tenant_id,valuation_id,position,name,isin,units,price,price_date,value FROM valuation_holdings;
DROP TABLE valuation_holdings;
DROP TABLE valuations;
ALTER TABLE valuations_next RENAME TO valuations;
ALTER TABLE valuation_holdings_next RENAME TO valuation_holdings;
CREATE UNIQUE INDEX investment_selected_valuation ON valuations(tenant_id,product_id,as_of,currency) WHERE product_id IS NOT NULL AND selected=1;
CREATE INDEX investment_product_valuations ON valuations(tenant_id,product_id,as_of);
CREATE TABLE investment_flows (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 occurred_at TEXT NOT NULL, currency TEXT NOT NULL, amount INTEGER NOT NULL CHECK(typeof(amount)='integer' AND amount>0 AND amount<=9007199254740991),
 transaction_id TEXT, pair_transaction_id TEXT,
 pair_amount INTEGER CHECK(pair_amount IS NULL OR (typeof(pair_amount)='integer' AND pair_amount>0 AND pair_amount<=9007199254740991)), pair_currency TEXT, pair_occurred_at TEXT,
 source_ref TEXT NOT NULL, source_key TEXT NOT NULL, source_date TEXT NOT NULL,
 verification TEXT NOT NULL CHECK(verification IN ('unverified','verified','disputed')),
 insurance_evidence TEXT CHECK(insurance_evidence IS NULL OR (json_valid(insurance_evidence) AND json_array_length(insurance_evidence)<=20)),
 verified_on TEXT CHECK(verification!='verified' OR verified_on IS NOT NULL), fx_evidence TEXT CHECK(fx_evidence IS NULL OR json_valid(fx_evidence)),
 allocations TEXT NOT NULL CHECK(json_valid(allocations) AND json_type(allocations)='array' AND json_array_length(allocations) BETWEEN 1 AND 20),
 evidence_state TEXT NOT NULL CHECK(evidence_state IN ('complete','incomplete')),
 UNIQUE(tenant_id,id),
 FOREIGN KEY(tenant_id,transaction_id) REFERENCES transactions(tenant_id,id),
 FOREIGN KEY(tenant_id,pair_transaction_id) REFERENCES transactions(tenant_id,id),
 CHECK(pair_transaction_id IS NULL OR (transaction_id IS NOT NULL AND pair_transaction_id!=transaction_id)),
 CHECK((pair_transaction_id IS NULL AND pair_amount IS NULL AND pair_currency IS NULL AND pair_occurred_at IS NULL) OR (pair_transaction_id IS NOT NULL AND pair_amount IS NOT NULL AND pair_currency IS NOT NULL AND pair_occurred_at IS NOT NULL))
);
CREATE UNIQUE INDEX investment_flow_source ON investment_flows(tenant_id,source_key);
CREATE INDEX investment_flow_date ON investment_flows(tenant_id,occurred_at);
CREATE TABLE investment_mapping_rules (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 product_id TEXT NOT NULL, account_id TEXT NOT NULL, counterparty_account TEXT NOT NULL, vs TEXT NOT NULL,
 direction TEXT NOT NULL CHECK(direction IN ('in','out')), valid_from TEXT NOT NULL, valid_to TEXT,
 recurrence TEXT NOT NULL CHECK(recurrence IN ('one_off','monthly','quarterly','yearly','irregular')),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 UNIQUE(tenant_id,id), FOREIGN KEY(tenant_id,product_id) REFERENCES investment_products(tenant_id,id),
 FOREIGN KEY(tenant_id,account_id) REFERENCES accounts(tenant_id,id)
);
CREATE TABLE investment_plans (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 product_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK(typeof(amount)='integer' AND amount>0 AND amount<=9007199254740991),
 currency TEXT NOT NULL, starts_on TEXT NOT NULL, ends_on TEXT,
 recurrence TEXT NOT NULL CHECK(recurrence IN ('one_off','monthly','quarterly','yearly')),
 source_ref TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 UNIQUE(tenant_id,id), FOREIGN KEY(tenant_id,product_id) REFERENCES investment_products(tenant_id,id)
);
CREATE VIEW investment_bank_legs AS
 WITH whitespace AS (
 SELECT t.id,t.tenant_id,t.account_id,t.amount,t.currency,t.booked_at,t.pair_id,
 replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(t.counterparty_account,char(9),''),char(10),''),char(11),''),char(12),''),char(13),''),char(32),''),char(160),''),char(5760),''),char(8192),''),char(8193),''),char(8194),''),char(8195),''),char(8196),''),char(8197),''),char(8198),''),char(8199),''),char(8200),''),char(8201),''),char(8202),''),char(8232),''),char(8233),''),char(8239),''),char(8287),''),char(12288),''),char(65279),'') AS counter_clean,
 replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(coalesce(a.number||'/'||a.bank_code,a.iban),char(9),''),char(10),''),char(11),''),char(12),''),char(13),''),char(32),''),char(160),''),char(5760),''),char(8192),''),char(8193),''),char(8194),''),char(8195),''),char(8196),''),char(8197),''),char(8198),''),char(8199),''),char(8200),''),char(8201),''),char(8202),''),char(8232),''),char(8233),''),char(8239),''),char(8287),''),char(12288),''),char(65279),'') AS own_clean, replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(a.iban,char(9),''),char(10),''),char(11),''),char(12),''),char(13),''),char(32),''),char(160),''),char(5760),''),char(8192),''),char(8193),''),char(8194),''),char(8195),''),char(8196),''),char(8197),''),char(8198),''),char(8199),''),char(8200),''),char(8201),''),char(8202),''),char(8232),''),char(8233),''),char(8239),''),char(8287),''),char(12288),''),char(65279),'') AS iban_clean
 FROM transactions t JOIN accounts a ON a.tenant_id=t.tenant_id AND a.id=t.account_id
 ), prefix AS (
 SELECT *,CASE WHEN instr(counter_clean,'-')>0 AND substr(counter_clean,1,instr(counter_clean,'-')-1) NOT GLOB '*[^0]*' THEN substr(counter_clean,instr(counter_clean,'-')+1) ELSE counter_clean END AS counter_without_prefix,CASE WHEN instr(own_clean,'-')>0 AND substr(own_clean,1,instr(own_clean,'-')-1) NOT GLOB '*[^0]*' THEN substr(own_clean,instr(own_clean,'-')+1) ELSE own_clean END AS own_without_prefix FROM whitespace
 )
 SELECT id,tenant_id,account_id,amount,currency,booked_at,pair_id,
 upper(CASE WHEN instr(counter_without_prefix,'-')>0 AND substr(counter_without_prefix,1,instr(counter_without_prefix,'-')-1) NOT GLOB '*[^0-9]*' THEN substr(counter_without_prefix,1,instr(counter_without_prefix,'-'))||ltrim(substr(counter_without_prefix,instr(counter_without_prefix,'-')+1),'0') ELSE counter_without_prefix END) AS counterparty_key,
 upper(CASE WHEN instr(own_without_prefix,'-')>0 AND substr(own_without_prefix,1,instr(own_without_prefix,'-')-1) NOT GLOB '*[^0-9]*' THEN substr(own_without_prefix,1,instr(own_without_prefix,'-'))||ltrim(substr(own_without_prefix,instr(own_without_prefix,'-')+1),'0') ELSE own_without_prefix END) AS own_key, upper(iban_clean) AS iban_key FROM prefix;
CREATE TRIGGER investment_flow_insert BEFORE INSERT ON investment_flows BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.allocations) j WHERE json_extract(j.value,'$.kind')='internal_transfer' AND NEW.transaction_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM transactions t JOIN investment_products src ON src.tenant_id=t.tenant_id AND src.id=json_extract(j.value,'$.productId') JOIN investment_products dst ON dst.tenant_id=t.tenant_id AND dst.id=json_extract(j.value,'$.counterProductId')
 WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transaction_id AND ((t.amount<0 AND src.account_id=t.account_id) OR(t.amount>0 AND dst.account_id=t.account_id))))
 THEN RAISE(ABORT,'investment internal boundary account') END;
 SELECT CASE WHEN NEW.evidence_state='complete' AND EXISTS(
 SELECT 1 FROM json_each(NEW.allocations) j JOIN investment_products p ON p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.productId') WHERE p.asset_type='insurance' AND json_extract(j.value,'$.kind')='principal_deposit'
 AND NOT EXISTS(SELECT 1 FROM json_each(NEW.allocations) other WHERE json_extract(other.value,'$.productId')=p.id AND json_extract(other.value,'$.kind')!='principal_deposit')
 AND NOT EXISTS(SELECT 1 FROM json_each(coalesce(NEW.insurance_evidence,'[]')) proof WHERE json_extract(proof.value,'$.productId')=p.id AND json_extract(proof.value,'$.allInvestment')=1 AND json_type(proof.value,'$.sourceRef')='text' AND length(json_extract(proof.value,'$.sourceRef'))>0 AND json_type(proof.value,'$.sourceDate')='text'))
 THEN RAISE(ABORT,'investment insurance breakdown evidence') END;

 SELECT CASE WHEN (NEW.transaction_id IS NOT NULL AND NEW.pair_transaction_id IS NULL AND EXISTS(SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND a.currency=b.currency AND a.amount!=-b.amount AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3) AND NOT EXISTS(SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND (a.currency!=b.currency OR a.amount=-b.amount) AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3)) THEN RAISE(ABORT,'investment unbalanced bank counterpart') END;
 SELECT CASE WHEN NEW.transaction_id IS NOT NULL AND NEW.pair_transaction_id IS NULL AND EXISTS(SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND (a.currency!=b.currency OR a.amount=-b.amount) AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3) THEN RAISE(ABORT,'investment counterpart must be paired') END;


 SELECT CASE WHEN EXISTS(SELECT 1 FROM investment_flows f WHERE f.tenant_id=NEW.tenant_id AND f.id!=NEW.id AND
   (f.transaction_id IN (NEW.transaction_id,NEW.pair_transaction_id) OR f.pair_transaction_id IN (NEW.transaction_id,NEW.pair_transaction_id)))
 THEN RAISE(ABORT,'investment bank leg already allocated') END;
 SELECT CASE WHEN NEW.transaction_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM transactions t WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transaction_id
   AND abs(t.amount)=NEW.amount AND t.currency=NEW.currency AND substr(t.booked_at,1,10)=NEW.occurred_at)
 THEN RAISE(ABORT,'investment bank budget changed') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM transactions t WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.pair_transaction_id
   AND t.amount=NEW.pair_amount AND t.currency=NEW.pair_currency AND substr(t.booked_at,1,10)=NEW.pair_occurred_at)
 THEN RAISE(ABORT,'investment bank budget changed') END;
 SELECT CASE WHEN EXISTS(
 SELECT 1 FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id JOIN investment_flows claimed ON claimed.tenant_id=a.tenant_id AND (claimed.transaction_id=b.id OR claimed.pair_transaction_id=b.id)
 WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR (a.amount>0 AND b.amount<0)) AND (a.currency!=b.currency OR a.amount=-b.amount) AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3
 AND claimed.id!=NEW.id AND (NEW.pair_transaction_id IS NULL OR claimed.pair_transaction_id IS NULL))
 THEN RAISE(ABORT,'investment reciprocal bank leg already claimed') END;
 SELECT CASE WHEN NEW.transaction_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM transactions t JOIN transactions other ON other.tenant_id=t.tenant_id AND other.pair_id=t.pair_id AND other.id!=t.id
   WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transaction_id AND (NEW.pair_transaction_id IS NULL OR other.id!=NEW.pair_transaction_id))
 THEN RAISE(ABORT,'investment complete pair required') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM investment_flows f JOIN transactions original ON original.tenant_id=f.tenant_id AND original.id=f.transaction_id
   JOIN transactions candidate ON candidate.tenant_id=original.tenant_id AND candidate.pair_id=original.pair_id
   WHERE f.tenant_id=NEW.tenant_id AND f.id!=NEW.id AND candidate.id=NEW.transaction_id AND original.pair_id IS NOT NULL)
 THEN RAISE(ABORT,'investment pair already claimed') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id
   WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id=NEW.pair_transaction_id
   AND abs(a.amount)<=9007199254740991 AND abs(b.amount)<=9007199254740991 AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 AND a.amount<0 AND b.amount>0 AND (a.currency!=b.currency OR b.amount=-a.amount) AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.pair_id IS NULL AND b.pair_id IS NULL) OR a.pair_id=b.pair_id))
 THEN RAISE(ABORT,'investment pair changed') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NEW.evidence_state='complete' AND EXISTS(
 SELECT 1 FROM transactions a JOIN transactions b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id=NEW.pair_transaction_id AND a.currency!=b.currency) AND
 (NEW.fx_evidence IS NULL OR json_type(NEW.fx_evidence,'$.sourceRef') IS NOT 'text' OR json_type(NEW.fx_evidence,'$.sourceDate') IS NOT 'text')
 THEN RAISE(ABORT,'investment paired FX evidence required') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NEW.evidence_state='complete' AND EXISTS(
 SELECT 1 FROM transactions a JOIN transactions b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id=NEW.pair_transaction_id AND a.currency!=b.currency AND
 CASE WHEN
   (SELECT count(*) FROM json_each(NEW.allocations) j JOIN investment_products p ON p.tenant_id=NEW.tenant_id AND p.id=CASE WHEN json_extract(j.value,'$.kind')='internal_transfer' THEN json_extract(j.value,'$.counterProductId') ELSE json_extract(j.value,'$.productId') END
    WHERE p.account_id=b.account_id AND coalesce(CASE WHEN json_extract(j.value,'$.kind')='internal_transfer' THEN json_extract(j.value,'$.counterCurrency') END,json_extract(j.value,'$.currency'),NEW.currency)=b.currency)=json_array_length(NEW.allocations)
   AND (SELECT sum(CASE WHEN json_extract(j.value,'$.kind')='internal_transfer' THEN coalesce(json_extract(j.value,'$.counterAmountMinor'),json_extract(j.value,'$.amountMinor')) ELSE json_extract(j.value,'$.amountMinor') END) FROM json_each(NEW.allocations) j)=b.amount THEN 1
 WHEN
   (SELECT count(*) FROM json_each(NEW.allocations) j JOIN investment_products p ON p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.productId')
    WHERE p.account_id=a.account_id AND coalesce(json_extract(j.value,'$.currency'),NEW.currency)=a.currency AND json_extract(j.value,'$.kind')!='internal_transfer')=json_array_length(NEW.allocations)
   AND (SELECT sum(json_extract(j.value,'$.amountMinor')) FROM json_each(NEW.allocations) j)=-a.amount THEN 1 ELSE 0 END=0)
 THEN RAISE(ABORT,'investment paired native product budget') END;
 SELECT CASE WHEN (SELECT sum(coalesce(json_extract(j.value,'$.bankAmountMinor'),json_extract(j.value,'$.amountMinor'))) FROM json_each(NEW.allocations) j)!=NEW.amount
 THEN RAISE(ABORT,'investment allocation budget') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.allocations) j WHERE
   (json_extract(j.value,'$.kind')!='unresolved' AND json_type(j.value,'$.amountMinor') IS NOT 'integer') OR
   (json_extract(j.value,'$.kind')='unresolved' AND (NEW.evidence_state!='incomplete' OR json_type(j.value,'$.bankAmountMinor') IS NOT 'integer')) OR
   json_type(j.value,'$.productId') IS NOT 'text' OR json_extract(j.value,'$.kind') IS NULL OR json_extract(j.value,'$.kind') NOT IN ('principal_deposit','principal_withdrawal','dividend','interest','coupon','reinvestment','third_party','fee','tax','insurance_risk','internal_transfer','purchase_within_account','unresolved') OR (json_extract(j.value,'$.amountMinor') IS NOT NULL AND json_extract(j.value,'$.amountMinor')<=0) OR
   (json_extract(j.value,'$.bankAmountMinor') IS NOT NULL AND (json_type(j.value,'$.bankAmountMinor') IS NOT 'integer' OR json_extract(j.value,'$.bankAmountMinor')<=0 OR json_extract(j.value,'$.bankAmountMinor')>9007199254740991)) OR
   json_extract(j.value,'$.amountMinor')>9007199254740991 OR
   (coalesce(json_extract(j.value,'$.currency'),NEW.currency)!=NEW.currency AND json_extract(j.value,'$.kind')!='unresolved' AND
    (json_type(j.value,'$.bankAmountMinor') IS NOT 'integer' OR json_type(j.value,'$.fxSourceRef') IS NOT 'text' OR json_type(j.value,'$.fxSourceDate') IS NOT 'text')) OR
   (coalesce(json_extract(j.value,'$.currency'),NEW.currency)=NEW.currency AND json_extract(j.value,'$.kind')!='unresolved' AND json_extract(j.value,'$.bankAmountMinor') IS NOT NULL AND json_extract(j.value,'$.bankAmountMinor') IS NOT json_extract(j.value,'$.amountMinor')) OR
   (json_extract(j.value,'$.kind')='internal_transfer' AND coalesce(json_extract(j.value,'$.counterCurrency'),json_extract(j.value,'$.currency'),NEW.currency)!=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND
    (json_type(j.value,'$.counterAmountMinor') IS NOT 'integer' OR json_extract(j.value,'$.counterAmountMinor')<=0 OR json_extract(j.value,'$.counterAmountMinor')>9007199254740991 OR json_type(j.value,'$.fxSourceRef') IS NOT 'text' OR json_type(j.value,'$.fxSourceDate') IS NOT 'text')) OR
   (json_extract(j.value,'$.kind')='internal_transfer' AND coalesce(json_extract(j.value,'$.counterCurrency'),json_extract(j.value,'$.currency'),NEW.currency)=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND json_extract(j.value,'$.counterAmountMinor') IS NOT NULL AND json_extract(j.value,'$.counterAmountMinor') IS NOT json_extract(j.value,'$.amountMinor')) OR
   (json_extract(j.value,'$.planId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM investment_plans p WHERE p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.planId') AND p.product_id=json_extract(j.value,'$.productId') AND p.currency=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND p.starts_on<=NEW.occurred_at AND (p.ends_on IS NULL OR p.ends_on>=NEW.occurred_at) AND json_extract(j.value,'$.kind')='principal_deposit')) OR
   NOT EXISTS(SELECT 1 FROM investment_products p WHERE p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.productId') AND p.currency=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND (p.closed_at IS NULL OR p.closed_at>=NEW.occurred_at)) OR
   (json_extract(j.value,'$.kind')='internal_transfer' AND NOT EXISTS(SELECT 1 FROM investment_products p WHERE p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.counterProductId') AND p.currency=coalesce(json_extract(j.value,'$.counterCurrency'),json_extract(j.value,'$.currency'),NEW.currency) AND p.id!=json_extract(j.value,'$.productId'))))
 THEN RAISE(ABORT,'investment allocation reference') END;
END;
CREATE TRIGGER investment_flow_update BEFORE UPDATE ON investment_flows BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.allocations) j WHERE json_extract(j.value,'$.kind')='internal_transfer' AND NEW.transaction_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM transactions t JOIN investment_products src ON src.tenant_id=t.tenant_id AND src.id=json_extract(j.value,'$.productId') JOIN investment_products dst ON dst.tenant_id=t.tenant_id AND dst.id=json_extract(j.value,'$.counterProductId')
 WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transaction_id AND ((t.amount<0 AND src.account_id=t.account_id) OR(t.amount>0 AND dst.account_id=t.account_id))))
 THEN RAISE(ABORT,'investment internal boundary account') END;
 SELECT CASE WHEN NEW.evidence_state='complete' AND EXISTS(
 SELECT 1 FROM json_each(NEW.allocations) j JOIN investment_products p ON p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.productId') WHERE p.asset_type='insurance' AND json_extract(j.value,'$.kind')='principal_deposit'
 AND NOT EXISTS(SELECT 1 FROM json_each(NEW.allocations) other WHERE json_extract(other.value,'$.productId')=p.id AND json_extract(other.value,'$.kind')!='principal_deposit')
 AND NOT EXISTS(SELECT 1 FROM json_each(coalesce(NEW.insurance_evidence,'[]')) proof WHERE json_extract(proof.value,'$.productId')=p.id AND json_extract(proof.value,'$.allInvestment')=1 AND json_type(proof.value,'$.sourceRef')='text' AND length(json_extract(proof.value,'$.sourceRef'))>0 AND json_type(proof.value,'$.sourceDate')='text'))
 THEN RAISE(ABORT,'investment insurance breakdown evidence') END;

 SELECT CASE WHEN (NEW.transaction_id IS NOT NULL AND NEW.pair_transaction_id IS NULL AND EXISTS(SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND a.currency=b.currency AND a.amount!=-b.amount AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3) AND NOT EXISTS(SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND (a.currency!=b.currency OR a.amount=-b.amount) AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3)) THEN RAISE(ABORT,'investment unbalanced bank counterpart') END;
 SELECT CASE WHEN NEW.transaction_id IS NOT NULL AND NEW.pair_transaction_id IS NULL AND EXISTS(SELECT b.id FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR(a.amount>0 AND b.amount<0)) AND (a.currency!=b.currency OR a.amount=-b.amount) AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 ORDER BY b.id LIMIT 3) THEN RAISE(ABORT,'investment counterpart must be paired') END;


 SELECT CASE WHEN EXISTS(SELECT 1 FROM investment_flows f WHERE f.tenant_id=NEW.tenant_id AND f.id!=NEW.id AND
   (f.transaction_id IN (NEW.transaction_id,NEW.pair_transaction_id) OR f.pair_transaction_id IN (NEW.transaction_id,NEW.pair_transaction_id)))
 THEN RAISE(ABORT,'investment bank leg already allocated') END;
 SELECT CASE WHEN NEW.transaction_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM transactions t WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transaction_id
   AND abs(t.amount)=NEW.amount AND t.currency=NEW.currency AND substr(t.booked_at,1,10)=NEW.occurred_at)
 THEN RAISE(ABORT,'investment bank budget changed') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM transactions t WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.pair_transaction_id
   AND t.amount=NEW.pair_amount AND t.currency=NEW.pair_currency AND substr(t.booked_at,1,10)=NEW.pair_occurred_at)
 THEN RAISE(ABORT,'investment bank budget changed') END;
 SELECT CASE WHEN EXISTS(
 SELECT 1 FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id JOIN investment_flows claimed ON claimed.tenant_id=a.tenant_id AND (claimed.transaction_id=b.id OR claimed.pair_transaction_id=b.id)
 WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id!=a.id AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.amount<0 AND b.amount>0) OR (a.amount>0 AND b.amount<0)) AND (a.currency!=b.currency OR a.amount=-b.amount) AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3
 AND claimed.id!=NEW.id AND (NEW.pair_transaction_id IS NULL OR claimed.pair_transaction_id IS NULL))
 THEN RAISE(ABORT,'investment reciprocal bank leg already claimed') END;
 SELECT CASE WHEN NEW.transaction_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM transactions t JOIN transactions other ON other.tenant_id=t.tenant_id AND other.pair_id=t.pair_id AND other.id!=t.id
   WHERE t.tenant_id=NEW.tenant_id AND t.id=NEW.transaction_id AND (NEW.pair_transaction_id IS NULL OR other.id!=NEW.pair_transaction_id))
 THEN RAISE(ABORT,'investment complete pair required') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM investment_flows f JOIN transactions original ON original.tenant_id=f.tenant_id AND original.id=f.transaction_id
   JOIN transactions candidate ON candidate.tenant_id=original.tenant_id AND candidate.pair_id=original.pair_id
   WHERE f.tenant_id=NEW.tenant_id AND f.id!=NEW.id AND candidate.id=NEW.transaction_id AND original.pair_id IS NOT NULL)
 THEN RAISE(ABORT,'investment pair already claimed') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM investment_bank_legs a JOIN investment_bank_legs b ON b.tenant_id=a.tenant_id
   WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id=NEW.pair_transaction_id
   AND abs(a.amount)<=9007199254740991 AND abs(b.amount)<=9007199254740991 AND b.booked_at>=coalesce(date(a.booked_at,'-3 days'),'0001-01-01') AND b.booked_at<coalesce(date(a.booked_at,'+4 days'),'9999-12-31'||char(127)) AND abs(julianday(substr(a.booked_at,1,10))-julianday(substr(b.booked_at,1,10)))<=3 AND a.amount<0 AND b.amount>0 AND (a.currency!=b.currency OR b.amount=-a.amount) AND a.account_id!=b.account_id AND (a.counterparty_key=b.own_key OR a.counterparty_key=b.iban_key) AND (b.counterparty_key=a.own_key OR b.counterparty_key=a.iban_key) AND ((a.pair_id IS NULL AND b.pair_id IS NULL) OR a.pair_id=b.pair_id))
 THEN RAISE(ABORT,'investment pair changed') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NEW.evidence_state='complete' AND EXISTS(
 SELECT 1 FROM transactions a JOIN transactions b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id=NEW.pair_transaction_id AND a.currency!=b.currency) AND
 (NEW.fx_evidence IS NULL OR json_type(NEW.fx_evidence,'$.sourceRef') IS NOT 'text' OR json_type(NEW.fx_evidence,'$.sourceDate') IS NOT 'text')
 THEN RAISE(ABORT,'investment paired FX evidence required') END;
 SELECT CASE WHEN NEW.pair_transaction_id IS NOT NULL AND NEW.evidence_state='complete' AND EXISTS(
 SELECT 1 FROM transactions a JOIN transactions b ON b.tenant_id=a.tenant_id WHERE a.tenant_id=NEW.tenant_id AND a.id=NEW.transaction_id AND b.id=NEW.pair_transaction_id AND a.currency!=b.currency AND
 CASE WHEN
   (SELECT count(*) FROM json_each(NEW.allocations) j JOIN investment_products p ON p.tenant_id=NEW.tenant_id AND p.id=CASE WHEN json_extract(j.value,'$.kind')='internal_transfer' THEN json_extract(j.value,'$.counterProductId') ELSE json_extract(j.value,'$.productId') END
    WHERE p.account_id=b.account_id AND coalesce(CASE WHEN json_extract(j.value,'$.kind')='internal_transfer' THEN json_extract(j.value,'$.counterCurrency') END,json_extract(j.value,'$.currency'),NEW.currency)=b.currency)=json_array_length(NEW.allocations)
   AND (SELECT sum(CASE WHEN json_extract(j.value,'$.kind')='internal_transfer' THEN coalesce(json_extract(j.value,'$.counterAmountMinor'),json_extract(j.value,'$.amountMinor')) ELSE json_extract(j.value,'$.amountMinor') END) FROM json_each(NEW.allocations) j)=b.amount THEN 1
 WHEN
   (SELECT count(*) FROM json_each(NEW.allocations) j JOIN investment_products p ON p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.productId')
    WHERE p.account_id=a.account_id AND coalesce(json_extract(j.value,'$.currency'),NEW.currency)=a.currency AND json_extract(j.value,'$.kind')!='internal_transfer')=json_array_length(NEW.allocations)
   AND (SELECT sum(json_extract(j.value,'$.amountMinor')) FROM json_each(NEW.allocations) j)=-a.amount THEN 1 ELSE 0 END=0)
 THEN RAISE(ABORT,'investment paired native product budget') END;
 SELECT CASE WHEN (SELECT sum(coalesce(json_extract(j.value,'$.bankAmountMinor'),json_extract(j.value,'$.amountMinor'))) FROM json_each(NEW.allocations) j)!=NEW.amount
 THEN RAISE(ABORT,'investment allocation budget') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.allocations) j WHERE
   (json_extract(j.value,'$.kind')!='unresolved' AND json_type(j.value,'$.amountMinor') IS NOT 'integer') OR
   (json_extract(j.value,'$.kind')='unresolved' AND (NEW.evidence_state!='incomplete' OR json_type(j.value,'$.bankAmountMinor') IS NOT 'integer')) OR
   json_type(j.value,'$.productId') IS NOT 'text' OR json_extract(j.value,'$.kind') IS NULL OR json_extract(j.value,'$.kind') NOT IN ('principal_deposit','principal_withdrawal','dividend','interest','coupon','reinvestment','third_party','fee','tax','insurance_risk','internal_transfer','purchase_within_account','unresolved') OR (json_extract(j.value,'$.amountMinor') IS NOT NULL AND json_extract(j.value,'$.amountMinor')<=0) OR
   (json_extract(j.value,'$.bankAmountMinor') IS NOT NULL AND (json_type(j.value,'$.bankAmountMinor') IS NOT 'integer' OR json_extract(j.value,'$.bankAmountMinor')<=0 OR json_extract(j.value,'$.bankAmountMinor')>9007199254740991)) OR
   json_extract(j.value,'$.amountMinor')>9007199254740991 OR
   (coalesce(json_extract(j.value,'$.currency'),NEW.currency)!=NEW.currency AND json_extract(j.value,'$.kind')!='unresolved' AND
    (json_type(j.value,'$.bankAmountMinor') IS NOT 'integer' OR json_type(j.value,'$.fxSourceRef') IS NOT 'text' OR json_type(j.value,'$.fxSourceDate') IS NOT 'text')) OR
   (coalesce(json_extract(j.value,'$.currency'),NEW.currency)=NEW.currency AND json_extract(j.value,'$.kind')!='unresolved' AND json_extract(j.value,'$.bankAmountMinor') IS NOT NULL AND json_extract(j.value,'$.bankAmountMinor') IS NOT json_extract(j.value,'$.amountMinor')) OR
   (json_extract(j.value,'$.kind')='internal_transfer' AND coalesce(json_extract(j.value,'$.counterCurrency'),json_extract(j.value,'$.currency'),NEW.currency)!=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND
    (json_type(j.value,'$.counterAmountMinor') IS NOT 'integer' OR json_extract(j.value,'$.counterAmountMinor')<=0 OR json_extract(j.value,'$.counterAmountMinor')>9007199254740991 OR json_type(j.value,'$.fxSourceRef') IS NOT 'text' OR json_type(j.value,'$.fxSourceDate') IS NOT 'text')) OR
   (json_extract(j.value,'$.kind')='internal_transfer' AND coalesce(json_extract(j.value,'$.counterCurrency'),json_extract(j.value,'$.currency'),NEW.currency)=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND json_extract(j.value,'$.counterAmountMinor') IS NOT NULL AND json_extract(j.value,'$.counterAmountMinor') IS NOT json_extract(j.value,'$.amountMinor')) OR
   (json_extract(j.value,'$.planId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM investment_plans p WHERE p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.planId') AND p.product_id=json_extract(j.value,'$.productId') AND p.currency=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND p.starts_on<=NEW.occurred_at AND (p.ends_on IS NULL OR p.ends_on>=NEW.occurred_at) AND json_extract(j.value,'$.kind')='principal_deposit')) OR
   NOT EXISTS(SELECT 1 FROM investment_products p WHERE p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.productId') AND p.currency=coalesce(json_extract(j.value,'$.currency'),NEW.currency) AND (p.closed_at IS NULL OR p.closed_at>=NEW.occurred_at)) OR
   (json_extract(j.value,'$.kind')='internal_transfer' AND NOT EXISTS(SELECT 1 FROM investment_products p WHERE p.tenant_id=NEW.tenant_id AND p.id=json_extract(j.value,'$.counterProductId') AND p.currency=coalesce(json_extract(j.value,'$.counterCurrency'),json_extract(j.value,'$.currency'),NEW.currency) AND p.id!=json_extract(j.value,'$.productId'))))
 THEN RAISE(ABORT,'investment allocation reference') END;
END;
PRAGMA foreign_key_check;
CREATE TRIGGER investment_product_currency BEFORE UPDATE OF currency ON investment_products WHEN OLD.currency!=NEW.currency AND
 (EXISTS(SELECT 1 FROM investment_plans p WHERE p.tenant_id=OLD.tenant_id AND p.product_id=OLD.id) OR EXISTS(SELECT 1 FROM valuations v WHERE v.tenant_id=OLD.tenant_id AND v.product_id=OLD.id) OR
 EXISTS(SELECT 1 FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=OLD.tenant_id AND (json_extract(j.value,'$.productId')=OLD.id OR json_extract(j.value,'$.counterProductId')=OLD.id)))
 BEGIN SELECT RAISE(ABORT,'investment product currency has history'); END;
CREATE TRIGGER investment_product_delete BEFORE DELETE ON investment_products WHEN EXISTS(
 SELECT 1 FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=OLD.tenant_id AND (json_extract(j.value,'$.productId')=OLD.id OR json_extract(j.value,'$.counterProductId')=OLD.id))
 BEGIN SELECT RAISE(ABORT,'investment product has flow history'); END;

CREATE TRIGGER investment_product_structure BEFORE UPDATE OF account_id,person_id,asset_type,closed_at ON investment_products WHEN
 ((OLD.account_id IS NOT NEW.account_id OR OLD.person_id IS NOT NEW.person_id OR OLD.asset_type IS NOT NEW.asset_type) AND
 (EXISTS(SELECT 1 FROM valuations v WHERE v.tenant_id=OLD.tenant_id AND v.product_id=OLD.id) OR EXISTS(SELECT 1 FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=OLD.tenant_id AND (json_extract(j.value,'$.productId')=OLD.id OR json_extract(j.value,'$.counterProductId')=OLD.id)))) OR
 (NEW.closed_at IS NOT NULL AND (EXISTS(SELECT 1 FROM valuations v WHERE v.tenant_id=OLD.tenant_id AND v.product_id=OLD.id AND v.as_of>NEW.closed_at) OR EXISTS(SELECT 1 FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=OLD.tenant_id AND f.occurred_at>NEW.closed_at AND (json_extract(j.value,'$.productId')=OLD.id OR json_extract(j.value,'$.counterProductId')=OLD.id))))
 BEGIN SELECT RAISE(ABORT,'investment structural history conflict'); END;
CREATE TRIGGER investment_plan_structure BEFORE UPDATE OF product_id,currency ON investment_plans WHEN
 (OLD.product_id IS NOT NEW.product_id OR OLD.currency IS NOT NEW.currency) AND EXISTS(
 SELECT 1 FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=OLD.tenant_id AND json_extract(j.value,'$.planId')=OLD.id)
 BEGIN SELECT RAISE(ABORT,'investment plan already used'); END;
CREATE TRIGGER investment_plan_delete BEFORE DELETE ON investment_plans WHEN EXISTS(
 SELECT 1 FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=OLD.tenant_id AND json_extract(j.value,'$.planId')=OLD.id)
 BEGIN SELECT RAISE(ABORT,'investment plan has history'); END;

CREATE TRIGGER investment_plan_dates BEFORE UPDATE OF starts_on,ends_on ON investment_plans WHEN EXISTS(
 SELECT 1 FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=OLD.tenant_id AND json_extract(j.value,'$.planId')=OLD.id AND
 (f.occurred_at<NEW.starts_on OR (NEW.ends_on IS NOT NULL AND f.occurred_at>NEW.ends_on)))
 BEGIN SELECT RAISE(ABORT,'investment plan excludes actual history'); END;
CREATE TRIGGER investment_snapshot_insert BEFORE INSERT ON valuations WHEN NEW.product_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM investment_products p WHERE p.tenant_id=NEW.tenant_id AND p.id=NEW.product_id AND (p.closed_at IS NULL OR p.closed_at>=NEW.as_of))
 BEGIN SELECT RAISE(ABORT,'investment snapshot beyond closure'); END;
CREATE TRIGGER investment_snapshot_update BEFORE UPDATE ON valuations WHEN NEW.product_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM investment_products p WHERE p.tenant_id=NEW.tenant_id AND p.id=NEW.product_id AND (p.closed_at IS NULL OR p.closed_at>=NEW.as_of))
 BEGIN SELECT RAISE(ABORT,'investment snapshot beyond closure'); END;
