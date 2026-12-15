CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_backup_ok_recent
  ON backup_records (created_at DESC, id DESC) WHERE status = 'ok';
