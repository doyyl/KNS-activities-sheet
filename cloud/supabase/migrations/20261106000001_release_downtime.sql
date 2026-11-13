-- The supervisor chooses which van boxes packers can pick (released = 1).
ALTER TABLE packing_plan ADD COLUMN IF NOT EXISTS released INTEGER NOT NULL DEFAULT 0;

-- Packing stops on an entry: JSON list of {reason, minutes, note}.
ALTER TABLE activities ADD COLUMN IF NOT EXISTS downtime TEXT;
