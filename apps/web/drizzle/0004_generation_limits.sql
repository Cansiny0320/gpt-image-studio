CREATE TABLE generation_limits (
  token_hash TEXT PRIMARY KEY NOT NULL,
  ip_hash TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  moderated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX generation_limits_by_ip ON generation_limits(ip_hash, started_at);
CREATE INDEX generation_limits_expiry ON generation_limits(started_at);
