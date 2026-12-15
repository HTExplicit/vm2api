-- Receipts imported from another volume can carry arbitrarily long labels.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_backup_archive_name ON backup_records USING hash (file_name) WHERE file_name IS NOT NULL;
