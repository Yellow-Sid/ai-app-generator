-- =============================================================
-- meta-runtime database setup
-- Run once: node src/db/setup.js
-- =============================================================

-- Users table (people who create and manage apps)
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  email       TEXT UNIQUE NOT NULL,
  password    TEXT NOT NULL,           -- bcrypt hash, never plaintext
  name        TEXT,
  role        TEXT DEFAULT 'developer',
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- App configs table (one row per app the user creates)
CREATE TABLE IF NOT EXISTS app_configs (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  app_id      TEXT UNIQUE NOT NULL,   -- slug like "my-crm"
  name        TEXT NOT NULL,
  config      JSONB NOT NULL,          -- the full JSON config the user posted
  version     INT DEFAULT 1,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_active   BOOLEAN DEFAULT TRUE,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

-- Entity definitions (one row per entity in an app, e.g. "Task", "Invoice")
-- We store the field schema here, not as actual columns
CREATE TABLE IF NOT EXISTS entity_definitions (
  id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  app_id       TEXT NOT NULL REFERENCES app_configs(app_id) ON DELETE CASCADE,
  name         TEXT NOT NULL,         -- e.g. "Task"
  display_name TEXT,
  schema       JSONB NOT NULL,        -- array of field definitions
  user_scoped  BOOLEAN DEFAULT FALSE, -- if true, users only see their own records
  version      INT DEFAULT 1,
  created_at   TIMESTAMPTZ DEFAULT NOW(),
  updated_at   TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(app_id, name)               -- one "Task" per app
);

-- Entity records (the actual data — stored as JSONB)
-- This is the core table. Every record from every entity in every app lives here.
-- The actual field values are inside the "data" JSONB column.
CREATE TABLE IF NOT EXISTS entity_records (
  id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  app_id       TEXT NOT NULL,
  entity_name  TEXT NOT NULL,
  data         JSONB NOT NULL DEFAULT '{}',  -- { title: "Buy milk", status: "todo" }
  owner_id     TEXT REFERENCES users(id),    -- set when entity is user_scoped
  is_deleted   BOOLEAN DEFAULT FALSE,         -- soft delete
  created_at   TIMESTAMPTZ DEFAULT NOW(),
  updated_at   TIMESTAMPTZ DEFAULT NOW(),

  FOREIGN KEY (app_id, entity_name) 
    REFERENCES entity_definitions(app_id, name)
);

-- Indexes for fast lookups
CREATE INDEX IF NOT EXISTS idx_records_app_entity 
  ON entity_records(app_id, entity_name);

CREATE INDEX IF NOT EXISTS idx_records_owner 
  ON entity_records(owner_id);

CREATE INDEX IF NOT EXISTS idx_records_deleted 
  ON entity_records(app_id, entity_name, is_deleted);

-- GIN index on the data column — allows fast JSONB field queries
CREATE INDEX IF NOT EXISTS idx_records_data 
  ON entity_records USING GIN(data);

-- App members (controls who can access which app)
CREATE TABLE IF NOT EXISTS app_members (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app_id     TEXT NOT NULL REFERENCES app_configs(app_id) ON DELETE CASCADE,
  role       TEXT DEFAULT 'member',  -- admin | member | readonly
  joined_at  TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (user_id, app_id)
);

-- API keys (hashed — so even we can't read them)
CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  key_hash    TEXT NOT NULL,          -- bcrypt hash of the actual key
  label       TEXT NOT NULL,
  app_id      TEXT NOT NULL REFERENCES app_configs(app_id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id),
  scopes      TEXT[] DEFAULT ARRAY['read', 'write'],
  expires_at  TIMESTAMPTZ,
  last_used   TIMESTAMPTZ,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);
