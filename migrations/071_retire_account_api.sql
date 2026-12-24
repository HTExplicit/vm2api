-- Run with the previous control plane drained and stopped. The migration
-- runner commits cleanup and the migration ledger as one transaction.
LOCK TABLE api_keys, api_key_pool_bindings, api_endpoints, api_endpoint_keys,
    api_endpoint_models, scheduler_pool_members, request_quota_holds,
    image_billing_holds, openai_api_accounts, openai_api_orgs,
    slot_browser_profiles IN SHARE ROW EXCLUSIVE MODE;

-- Only an exact (account, slot, key) match establishes managed ownership.
-- Refuse partial bindings, mixed endpoints and references from other keys.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM openai_api_accounts WHERE claim_status = 'pending') THEN
        RAISE EXCEPTION 'Account credit delivery still pending';
    END IF;
    IF EXISTS (
        SELECT 1 FROM api_endpoint_keys k
        WHERE (k.source_vm_id <> '' OR k.source_account_id <> '')
          AND (k.source_vm_id = '' OR k.source_account_id = '' OR NOT EXISTS (
              SELECT 1 FROM openai_api_accounts a
              WHERE a.key_id = k.id AND a.vm_id = k.source_vm_id AND a.account_id = k.source_account_id
          ))
    ) OR EXISTS (
        SELECT 1 FROM openai_api_accounts a
        WHERE a.key_id <> '' AND NOT EXISTS (
            SELECT 1 FROM api_endpoint_keys k
            WHERE k.id = a.key_id AND k.source_vm_id = a.vm_id AND k.source_account_id = a.account_id
              AND k.source_vm_id <> '' AND k.source_account_id <> ''
        )
    ) THEN
        RAISE EXCEPTION 'Account key ownership mismatch';
    END IF;
    IF EXISTS (
        SELECT 1 FROM openai_api_orgs o
        WHERE o.endpoint_id <> '' AND NOT EXISTS (
            SELECT 1 FROM api_endpoint_keys k JOIN openai_api_accounts a ON a.key_id = k.id
            WHERE k.endpoint_id = o.endpoint_id AND a.organization_id = o.organization_id
        )
    ) THEN
        RAISE EXCEPTION 'Unverified account endpoint';
    END IF;
    IF EXISTS (
        SELECT 1 FROM api_endpoint_keys k
        WHERE k.source_vm_id <> '' AND (
            NOT EXISTS (SELECT 1 FROM api_endpoints e WHERE e.id = k.endpoint_id)
            OR EXISTS (SELECT 1 FROM api_endpoint_keys other
                       WHERE other.endpoint_id = k.endpoint_id AND other.source_vm_id = '')
            OR EXISTS (SELECT 1 FROM scheduler_pool_members p
                       WHERE p.node_type = 'api_endpoint' AND p.node_id = k.endpoint_id)
            OR EXISTS (SELECT 1 FROM api_keys a
                       WHERE lower(btrim(a.group_type)) IS DISTINCT FROM 'openai_apikey'
                         AND (a.api_endpoint_id = k.endpoint_id OR
                              a.allowed_endpoints::jsonb ? k.endpoint_id OR
                              a.allowed_endpoints::jsonb ? ('api_endpoint:' || k.endpoint_id)))
        )
    ) THEN
        RAISE EXCEPTION 'Shared or referenced account endpoint';
    END IF;
    IF EXISTS (
        SELECT 1 FROM api_keys a WHERE lower(btrim(a.group_type)) = 'openai_apikey' AND (
            a.category IS DISTINCT FROM 'api' OR a.key_mode IS DISTINCT FROM 'standard'
            OR a.access_mode IS NOT NULL OR a.vm_pool_id IS NOT NULL
            OR EXISTS (SELECT 1 FROM api_key_pool_bindings b WHERE b.api_key_id = a.id)
            OR EXISTS (SELECT 1 FROM request_quota_holds h WHERE h.api_key_id = a.id)
            OR EXISTS (SELECT 1 FROM image_billing_holds h WHERE h.api_key_id = a.id)
        )
    ) THEN
        RAISE EXCEPTION 'Account key has an outstanding reservation or unrelated binding';
    END IF;
END $$;

-- Keep the key ID, owner, usage and audit linkage. The tombstone excludes
-- these keys from all ordinary key CRUD and lookup paths.
UPDATE api_keys
SET status = 'disabled', deleted_at = COALESCE(NULLIF(deleted_at, ''), to_char(
    now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    allowed_vms = '[]', allowed_endpoints = '[]', api_endpoint_id = NULL
WHERE lower(btrim(group_type)) = 'openai_apikey';

ALTER TABLE api_keys ADD CONSTRAINT api_keys_retired_account_scope CHECK (
    lower(btrim(group_type)) IS DISTINCT FROM 'openai_apikey'
    OR (status IS NOT DISTINCT FROM 'disabled' AND deleted_at IS NOT NULL)
);

DELETE FROM api_endpoint_models m USING api_endpoint_keys k
WHERE m.endpoint_id = k.endpoint_id AND k.source_vm_id <> '';
WITH removed AS (
    DELETE FROM api_endpoint_keys WHERE source_vm_id <> '' RETURNING endpoint_id
)
DELETE FROM api_endpoints e USING removed WHERE e.id = removed.endpoint_id;

ALTER TABLE api_endpoint_keys DROP COLUMN source_vm_id, DROP COLUMN source_account_id;
ALTER TABLE slot_browser_profiles DROP COLUMN billing_session_enc;
DROP TABLE openai_api_accounts, openai_api_orgs;

-- Shared browser sessions and historical request source columns stay intact.
SELECT pg_notify('vm2api_cache_invalidate', '{"prefixes":["apikey:"],"bypass_all_l2":true}');
