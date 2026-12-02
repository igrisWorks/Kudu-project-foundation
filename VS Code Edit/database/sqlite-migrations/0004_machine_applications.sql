CREATE TABLE applications (
  id TEXT PRIMARY KEY NOT NULL,
  machine_asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  application_key TEXT NOT NULL
    CHECK (length(application_key) BETWEEN 1 AND 80 AND application_key GLOB '[A-Za-z0-9]*' AND application_key NOT GLOB '*[^A-Za-z0-9._-]*'),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  description TEXT CHECK (description IS NULL OR length(description) <= 2000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX applications_machine_name_unique
  ON applications (machine_asset_id, lower(name));
CREATE UNIQUE INDEX applications_machine_key_unique
  ON applications (machine_asset_id, lower(application_key));
CREATE INDEX applications_machine_asset_idx
  ON applications (machine_asset_id, name, id);

ALTER TABLE data_sources
  ADD COLUMN application_id TEXT REFERENCES applications(id) ON DELETE RESTRICT;

CREATE INDEX data_sources_application_idx
  ON data_sources (application_id, display_name, id)
  WHERE application_id IS NOT NULL;
