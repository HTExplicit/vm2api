-- Keep offset, legacy and malformed clock values available for exact range correction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notify_deliv_exception_clock ON notify_deliveries(created_at)
  WHERE created_at COLLATE "C" !~ '^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-5][0-9]:[0-5][0-9][.][0-9][0-9][0-9]Z$'
     OR substr(created_at, 12, 2) > '23';
