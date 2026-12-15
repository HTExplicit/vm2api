-- Locate only rows whose historical space-only trim could have hidden the model.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_usage_logs_fable_fallback_created
ON usage_logs (created_at)
WHERE btrim(upstream_model) <> ''
  AND btrim(upstream_model, U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff') = ''
  AND LOWER(model) LIKE '%fable%';
