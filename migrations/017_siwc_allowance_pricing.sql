ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS siwc_allowance_multiplier INTEGER;
ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS cache_write_12h_tokens BIGINT;
