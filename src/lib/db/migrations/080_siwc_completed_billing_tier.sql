-- NULL preserves the request-tier pricing of historical and unconfirmed responses.
ALTER TABLE usage_logs ADD COLUMN completed_billing_tier TEXT;
