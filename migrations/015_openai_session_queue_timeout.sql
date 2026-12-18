UPDATE scheduler_pools
SET session_queue_timeout_ms = 300000,
    config_version = config_version + 1,
    updated_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE provider_scope = 'openai' AND session_queue_timeout_ms <> 300000;
