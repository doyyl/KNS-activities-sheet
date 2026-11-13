-- MDC10 Activity app: same tables as the local SQLite version.
-- Times are stored as Bangkok wall-clock text 'YYYY-MM-DD HH:MM:SS', exactly as before.

CREATE TABLE IF NOT EXISTS employees(
  code TEXT PRIMARY KEY,
  prefix TEXT NOT NULL DEFAULT '',
  name_th TEXT NOT NULL DEFAULT '',
  name_en TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  pin_hash TEXT,                              -- NULL = still on the default PIN
  pin_changed INTEGER NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS shifts(
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL REFERENCES employees(code),
  work_date TEXT NOT NULL,
  shift_name TEXT NOT NULL,
  clock_in TEXT NOT NULL,
  clock_out TEXT,
  normal_hrs DOUBLE PRECISION NOT NULL DEFAULT 0,
  ot15_hrs DOUBLE PRECISION NOT NULL DEFAULT 0,
  ot3_hrs DOUBLE PRECISION NOT NULL DEFAULT 0,
  hours_locked INTEGER NOT NULL DEFAULT 0,
  remark TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open');
CREATE INDEX IF NOT EXISTS ix_shifts_code ON shifts(code, work_date);
CREATE INDEX IF NOT EXISTS ix_shifts_date ON shifts(work_date);

CREATE TABLE IF NOT EXISTS activities(
  id SERIAL PRIMARY KEY,
  shift_id INTEGER NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  activity_key TEXT NOT NULL,
  customer TEXT,
  support_site TEXT,
  eorder INTEGER,
  start_ts TEXT NOT NULL,
  end_ts TEXT,
  qty DOUBLE PRECISION,
  note TEXT NOT NULL DEFAULT '',
  trips INTEGER,
  product TEXT,
  tons DOUBLE PRECISION);
CREATE INDEX IF NOT EXISTS ix_act_shift ON activities(shift_id, start_ts);

CREATE TABLE IF NOT EXISTS shift_reports(
  work_date TEXT NOT NULL,
  shift TEXT NOT NULL,
  data TEXT NOT NULL,
  updated TEXT NOT NULL,
  PRIMARY KEY(work_date, shift));

CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  code TEXT NOT NULL REFERENCES employees(code) ON DELETE CASCADE,
  created TEXT NOT NULL,
  last_seen TEXT NOT NULL);

-- Wrong-PIN counter (the cloud function has no memory between requests).
CREATE TABLE IF NOT EXISTS login_fails(
  code TEXT PRIMARY KEY,
  tries INTEGER NOT NULL DEFAULT 0,
  locked_until DOUBLE PRECISION NOT NULL DEFAULT 0);

-- Only the api Edge Function (database owner) may touch these tables; nothing is readable with the public anon key.
ALTER TABLE employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE shift_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE login_fails ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
  END IF;
END $$;
