-- Null keeps the original client tier. Do not copy model aliases into keys.
ALTER TABLE api_keys
  ADD COLUMN openai_speed_policy JSONB,
  ADD CONSTRAINT api_keys_openai_speed_policy_ck CHECK (
    openai_speed_policy IS NULL OR COALESCE((
      jsonb_typeof(openai_speed_policy) = 'object'
      AND openai_speed_policy - ARRAY['fast_only','ultrafast_capable'] = '{}'::jsonb
      AND openai_speed_policy->>'fast_only' IN ('inherit','fast')
      AND openai_speed_policy->>'ultrafast_capable' IN ('inherit','fast','ultrafast')
    ), FALSE)
  );

ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS openai_speed_trace TEXT;
