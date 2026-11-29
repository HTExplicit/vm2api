UPDATE scheduler_pools
SET session_queue_timeout_ms = 300000,
    config_version = config_version + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE provider_scope = 'openai' AND session_queue_timeout_ms <> 300000;
