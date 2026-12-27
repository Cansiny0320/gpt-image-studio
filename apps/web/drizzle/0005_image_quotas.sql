ALTER TABLE generation_limits ADD COLUMN image_count INTEGER NOT NULL DEFAULT 1 CHECK (image_count > 0);
ALTER TABLE generation_limits ADD COLUMN reference_batch TEXT;
CREATE UNIQUE INDEX generation_limits_batch ON generation_limits(reference_batch);

CREATE TABLE generation_limit_references (
  batch_id TEXT NOT NULL REFERENCES generation_limits(reference_batch) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (batch_id, sha256)
);
CREATE INDEX generation_limit_reference_lookup ON generation_limit_references(sha256, batch_id);
