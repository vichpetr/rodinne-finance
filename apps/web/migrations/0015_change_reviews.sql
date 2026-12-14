ALTER TABLE change_sets ADD COLUMN review TEXT CHECK (review IS NULL OR json_valid(review));
ALTER TABLE change_sets ADD COLUMN decided_by TEXT REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE change_sets ADD COLUMN decided_at TEXT;

CREATE TRIGGER change_sets_review_immutable
BEFORE UPDATE OF operations, review, source, description ON change_sets
WHEN OLD.review IS NOT NULL AND (
  OLD.operations IS NOT NEW.operations OR OLD.review IS NOT NEW.review OR
  OLD.source IS NOT NEW.source OR
  OLD.description IS NOT NEW.description
)
BEGIN
  SELECT RAISE(ABORT, 'change set review is immutable');
END;
