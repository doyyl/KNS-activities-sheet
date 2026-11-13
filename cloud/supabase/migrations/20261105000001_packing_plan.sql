-- Packing plan: van box trips from the "Master data" sheet of the Vanbox planning workbook.
CREATE TABLE IF NOT EXISTS packing_plan(
  batch TEXT PRIMARY KEY,
  plan_date TEXT NOT NULL,
  eta TEXT,
  line TEXT NOT NULL DEFAULT '',
  order_no TEXT NOT NULL DEFAULT '',
  material TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  product TEXT NOT NULL DEFAULT '',
  silo TEXT NOT NULL DEFAULT '',
  trip_no INTEGER,
  weight_kg DOUBLE PRECISION,
  vanbox TEXT NOT NULL DEFAULT '',
  cleaning TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  updated TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_plan_date ON packing_plan(plan_date);
ALTER TABLE packing_plan ENABLE ROW LEVEL SECURITY;

-- Packing entries can point at the van box (batch) they came from.
ALTER TABLE activities ADD COLUMN IF NOT EXISTS batch TEXT;
CREATE INDEX IF NOT EXISTS ix_act_batch ON activities(batch);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON packing_plan FROM anon, authenticated;
  END IF;
END $$;
