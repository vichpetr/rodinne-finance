CREATE TABLE category_catalog_state (
 tenant_id TEXT NOT NULL PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=0)
);
CREATE TABLE category_roles (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 id TEXT NOT NULL CHECK(id IN ('tracked','untracked')),
 category_id TEXT,
 PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,category_id) REFERENCES categories(tenant_id,id)
);
-- Set only by an operator while restoring a backup, so historical archived assignments load as exported.
CREATE TABLE category_catalog_restore (
 tenant_id TEXT NOT NULL PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE
);
CREATE TABLE category_catalog_execution (
 tenant_id TEXT NOT NULL PRIMARY KEY,
 change_set_id TEXT NOT NULL,
 FOREIGN KEY(tenant_id,change_set_id) REFERENCES change_sets(tenant_id,id) ON DELETE CASCADE
);
CREATE TRIGGER catalog_execution_valid BEFORE INSERT ON category_catalog_execution WHEN NOT EXISTS(SELECT 1 FROM change_sets WHERE tenant_id=NEW.tenant_id AND id=NEW.change_set_id AND status='applied' AND json_extract(review,'$.policy')='mcp_category_catalog_v1') BEGIN SELECT RAISE(ABORT,'invalid catalog execution'); END;
CREATE TABLE category_catalog_rows (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 change_set_id TEXT NOT NULL,
 entity TEXT NOT NULL CHECK(entity IN ('transactions','cash_entries')),
 entity_id TEXT NOT NULL,
 before_id TEXT,
 after_id TEXT,
 context TEXT NOT NULL CHECK(json_valid(context)),
 PRIMARY KEY(tenant_id,change_set_id,entity,entity_id),
 FOREIGN KEY(tenant_id,change_set_id) REFERENCES change_sets(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE category_catalog_seals (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 change_set_id TEXT NOT NULL,
 PRIMARY KEY(tenant_id,change_set_id),
 FOREIGN KEY(tenant_id,change_set_id) REFERENCES change_sets(tenant_id,id) ON DELETE CASCADE
);
CREATE TRIGGER catalog_rows_insert_guard BEFORE INSERT ON category_catalog_rows WHEN EXISTS(SELECT 1 FROM category_catalog_seals WHERE tenant_id=NEW.tenant_id AND change_set_id=NEW.change_set_id) OR NOT EXISTS(SELECT 1 FROM change_sets WHERE tenant_id=NEW.tenant_id AND id=NEW.change_set_id AND status='proposed' AND json_extract(review,'$.policy')='mcp_category_catalog_v1') BEGIN SELECT RAISE(ABORT,'catalog references are closed'); END;
CREATE TRIGGER catalog_seal_immutable_update BEFORE UPDATE ON category_catalog_seals BEGIN SELECT RAISE(ABORT,'immutable catalog seal'); END;
CREATE TRIGGER catalog_seal_immutable_delete BEFORE DELETE ON category_catalog_seals WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN SELECT RAISE(ABORT,'immutable catalog seal'); END;
CREATE TRIGGER catalog_rows_immutable_update BEFORE UPDATE ON category_catalog_rows BEGIN SELECT RAISE(ABORT,'immutable catalog references'); END;
CREATE TRIGGER catalog_rows_immutable_delete BEFORE DELETE ON category_catalog_rows WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) AND EXISTS(SELECT 1 FROM change_sets WHERE tenant_id=OLD.tenant_id AND id=OLD.change_set_id AND status='proposed') BEGIN SELECT RAISE(ABORT,'immutable catalog references'); END;
CREATE TRIGGER catalog_revision_categories_insert AFTER INSERT ON categories BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_categories_update AFTER UPDATE ON categories BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_categories_delete AFTER DELETE ON categories WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_category_roles_insert AFTER INSERT ON category_roles BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_category_roles_update AFTER UPDATE ON category_roles BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_category_roles_delete AFTER DELETE ON category_roles WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_transactions_insert AFTER INSERT ON transactions BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_transactions_update AFTER UPDATE ON transactions BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_transactions_delete AFTER DELETE ON transactions WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_cash_entries_insert AFTER INSERT ON cash_entries BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_cash_entries_update AFTER UPDATE ON cash_entries BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_cash_entries_delete AFTER DELETE ON cash_entries WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_rules_insert AFTER INSERT ON rules BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_rules_update AFTER UPDATE ON rules BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_rules_delete AFTER DELETE ON rules WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_rule_suggestions_insert AFTER INSERT ON rule_suggestions BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_rule_suggestions_update AFTER UPDATE ON rule_suggestions BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_revision_rule_suggestions_delete AFTER DELETE ON rule_suggestions WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) BEGIN INSERT INTO category_catalog_state(tenant_id,revision) VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER catalog_active_transactions_insert BEFORE INSERT ON transactions WHEN NEW.category_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=NEW.category_id AND archived=1) BEGIN SELECT RAISE(ABORT,'new category assignment must be active'); END;
CREATE TRIGGER catalog_active_transactions_update BEFORE UPDATE ON transactions WHEN NEW.category_id IS NOT OLD.category_id AND NEW.category_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=NEW.category_id AND archived=1) BEGIN SELECT RAISE(ABORT,'new category assignment must be active'); END;
CREATE TRIGGER catalog_active_cash_entries_insert BEFORE INSERT ON cash_entries WHEN NEW.category_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=NEW.category_id AND archived=1) BEGIN SELECT RAISE(ABORT,'new category assignment must be active'); END;
CREATE TRIGGER catalog_active_cash_entries_update BEFORE UPDATE ON cash_entries WHEN NEW.category_id IS NOT OLD.category_id AND NEW.category_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=NEW.category_id AND archived=1) BEGIN SELECT RAISE(ABORT,'new category assignment must be active'); END;
CREATE TRIGGER catalog_active_rules_insert BEFORE INSERT ON rules WHEN json_extract(NEW.actions,'$.categoryId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=json_extract(NEW.actions,'$.categoryId') AND archived=0) BEGIN SELECT RAISE(ABORT,'new rule category must be active'); END;
CREATE TRIGGER catalog_active_rules_update BEFORE UPDATE ON rules WHEN json_extract(NEW.actions,'$.categoryId') IS NOT json_extract(OLD.actions,'$.categoryId') AND json_extract(NEW.actions,'$.categoryId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=json_extract(NEW.actions,'$.categoryId') AND archived=0) BEGIN SELECT RAISE(ABORT,'new rule category must be active'); END;
CREATE TRIGGER catalog_active_rule_suggestions_insert BEFORE INSERT ON rule_suggestions WHEN json_extract(NEW.actions,'$.categoryId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=json_extract(NEW.actions,'$.categoryId') AND archived=0) BEGIN SELECT RAISE(ABORT,'new rule category must be active'); END;
CREATE TRIGGER catalog_active_rule_suggestions_update BEFORE UPDATE ON rule_suggestions WHEN json_extract(NEW.actions,'$.categoryId') IS NOT json_extract(OLD.actions,'$.categoryId') AND json_extract(NEW.actions,'$.categoryId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND id=json_extract(NEW.actions,'$.categoryId') AND archived=0) BEGIN SELECT RAISE(ABORT,'new rule category must be active'); END;
CREATE TRIGGER catalog_archive_references BEFORE UPDATE OF archived ON categories
WHEN OLD.archived=0 AND NEW.archived=1 AND NOT EXISTS(SELECT 1 FROM category_catalog_execution WHERE tenant_id=NEW.tenant_id) AND NOT EXISTS(SELECT 1 FROM category_catalog_restore WHERE tenant_id=NEW.tenant_id) AND (
 EXISTS(SELECT 1 FROM transactions WHERE tenant_id=NEW.tenant_id AND category_id=NEW.id) OR
 EXISTS(SELECT 1 FROM cash_entries WHERE tenant_id=NEW.tenant_id AND category_id=NEW.id) OR
 EXISTS(SELECT 1 FROM rules WHERE tenant_id=NEW.tenant_id AND json_extract(actions,'$.categoryId')=NEW.id) OR
 EXISTS(SELECT 1 FROM rule_suggestions WHERE tenant_id=NEW.tenant_id AND json_extract(actions,'$.categoryId')=NEW.id) OR
 EXISTS(SELECT 1 FROM categories WHERE tenant_id=NEW.tenant_id AND parent_id=NEW.id) OR
 EXISTS(SELECT 1 FROM category_roles WHERE tenant_id=NEW.tenant_id AND category_id=NEW.id)
) BEGIN SELECT RAISE(ABORT,'catalog has unresolved references'); END;

CREATE TRIGGER catalog_delete_json_references BEFORE DELETE ON categories WHEN EXISTS(SELECT 1 FROM tenants WHERE id=OLD.tenant_id) AND (EXISTS(SELECT 1 FROM rules WHERE tenant_id=OLD.tenant_id AND json_extract(actions,'$.categoryId')=OLD.id) OR EXISTS(SELECT 1 FROM rule_suggestions WHERE tenant_id=OLD.tenant_id AND json_extract(actions,'$.categoryId')=OLD.id)) BEGIN SELECT RAISE(ABORT,'category still has rule references'); END;

CREATE TRIGGER catalog_one_pending BEFORE INSERT ON change_sets WHEN json_extract(NEW.review,'$.policy')='mcp_category_catalog_v1' AND EXISTS(SELECT 1 FROM change_sets WHERE tenant_id=NEW.tenant_id AND status='proposed' AND json_extract(review,'$.policy')='mcp_category_catalog_v1') BEGIN SELECT RAISE(ABORT,'one pending catalog at a time'); END;
CREATE TRIGGER catalog_rejected_cleanup AFTER UPDATE OF status ON change_sets WHEN OLD.status='proposed' AND NEW.status='rejected' AND json_extract(NEW.review,'$.policy')='mcp_category_catalog_v1' BEGIN DELETE FROM category_catalog_rows WHERE tenant_id=NEW.tenant_id AND change_set_id=NEW.id; END;
