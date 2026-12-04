ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS subscription_billing_tier TEXT;
ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS subscription_allowance_multiplier DOUBLE PRECISION;
