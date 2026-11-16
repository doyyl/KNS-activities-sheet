-- Job reference on loading / unloading / preparation entries, and a supervisor tick to close a van box.
ALTER TABLE activities ADD COLUMN IF NOT EXISTS job_type TEXT;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS job_no TEXT;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS pack_type TEXT;
ALTER TABLE packing_plan ADD COLUMN IF NOT EXISTS closed INTEGER NOT NULL DEFAULT 0;
