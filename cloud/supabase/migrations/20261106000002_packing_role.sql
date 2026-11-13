-- Packing entries: who did it, the packer ('pack') or the forklift driver ('fl'). NULL on older entries = packer.
ALTER TABLE activities ADD COLUMN IF NOT EXISTS role TEXT;
