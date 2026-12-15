-- Sparse lookup for sealed request counts from writers predating the pre-header fix.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_usage_logs_preheader_created
ON usage_logs (created_at)
WHERE status IS NULL OR final_state = 'siwc-prewarm' OR (status = 499 AND final_state = 'cancelled');
