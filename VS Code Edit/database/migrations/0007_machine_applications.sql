CREATE TABLE kudu.applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_asset_id uuid NOT NULL REFERENCES kudu.assets(id) ON DELETE RESTRICT,
  application_key text NOT NULL CHECK (application_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR length(description) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX applications_machine_name_unique
  ON kudu.applications (machine_asset_id, lower(name));
CREATE UNIQUE INDEX applications_machine_key_unique
  ON kudu.applications (machine_asset_id, lower(application_key));
CREATE INDEX applications_machine_asset_idx
  ON kudu.applications (machine_asset_id, name, id);

ALTER TABLE kudu.data_sources
  ADD COLUMN application_id uuid REFERENCES kudu.applications(id) ON DELETE RESTRICT;

CREATE INDEX data_sources_application_idx
  ON kudu.data_sources (application_id, display_name, id)
  WHERE application_id IS NOT NULL;
