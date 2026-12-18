-- Historical measurements are display-only. Existing rows have no separate sample.
ALTER TABLE codex_slot_runtime ADD COLUMN quota_sample_json TEXT;
