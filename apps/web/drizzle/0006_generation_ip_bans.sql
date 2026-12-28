CREATE TABLE generation_hourly_rejections (
  token_hash TEXT PRIMARY KEY NOT NULL,
  ip_hash TEXT NOT NULL,
  rejected_at INTEGER NOT NULL,
  banned_until INTEGER
);
CREATE INDEX generation_rejections_by_ip ON generation_hourly_rejections(ip_hash, rejected_at);
CREATE INDEX generation_rejections_expiry ON generation_hourly_rejections(rejected_at);
