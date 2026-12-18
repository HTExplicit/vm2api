// Materialize the complete, ordered row-lock acquisition before UPDATE chooses a join plan.
// The same byte order is used by INSERT ... ON CONFLICT for these accounts.
export const LOCKED_WINDOW_ACCOUNT_IDS = `ARRAY(
  SELECT id FROM accounts WHERE id = ANY($1::text[]) ORDER BY id COLLATE "C" FOR NO KEY UPDATE
)`

// Both callers bind the account IDs first, the VM IDs second and the update
// times last. Publish the window and runtime binding in one statement. The
// left join retains runtime-only rows when a snapshot has not arrived yet.
export function writeAccountWindows(pgPool, update, params) {
  const vmIds = params[1]
  if (!vmIds.some(Boolean)) return pgPool.query(update, params)
  const bindings = vmIds.map((id) => (id ? String(id) : null))
  return pgPool.query(
    `WITH written AS (${update} RETURNING a.id)
     INSERT INTO account_runtime (account_id, vm_id, status, model_states_json, credential_generation, updated_at)
     SELECT COALESCE(w.id, v.id), v.vm_id, 'unknown', '{}', 0, v.updated_at
     FROM UNNEST($1::text[], $${params.length + 1}::text[], $${params.length}::text[]) AS v(id, vm_id, updated_at)
     LEFT JOIN written w ON w.id = v.id
     WHERE v.vm_id IS NOT NULL
     ORDER BY v.id COLLATE "C"
     ON CONFLICT (account_id) DO UPDATE SET
       vm_id = EXCLUDED.vm_id,
       updated_at = EXCLUDED.updated_at`,
    [...params, bindings],
  )
}
