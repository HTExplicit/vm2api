-- NULL retains the existing billing policy for rows written before this migration.
ALTER TABLE usage_logs ADD COLUMN siwc_allowance_multiplier INTEGER;
ALTER TABLE usage_logs ADD COLUMN cache_write_12h_tokens INTEGER;
