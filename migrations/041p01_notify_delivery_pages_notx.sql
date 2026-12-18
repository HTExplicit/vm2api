CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notify_deliv_page
  ON notify_deliveries(created_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notify_deliv_decision_page
  ON notify_deliveries(decision, created_at DESC, id DESC);
