ALTER TABLE generation_limits ADD COLUMN prompt_hash TEXT;
CREATE INDEX generation_limits_by_prompt ON generation_limits(prompt_hash, started_at);
