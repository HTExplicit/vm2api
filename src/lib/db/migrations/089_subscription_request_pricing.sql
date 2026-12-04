-- New subscription bills retain the normalized request tier and its allowance multiplier.
-- Existing SIWC bills use the previously recorded completion tier and multiplier.
ALTER TABLE usage_logs ADD COLUMN subscription_billing_tier TEXT;
ALTER TABLE usage_logs ADD COLUMN subscription_allowance_multiplier REAL;
