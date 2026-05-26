// src/engine/schema-registry.js
//
// Manages entity definitions in the database.
// When a user posts a new app config, we store each entity's field schema here.
// When a request comes in for /api/my-crm/Task, we look up the "Task" schema here.
//
// We also cache schemas in memory for 30 seconds so we're not hitting the DB
// on every single API request.

const { query, queryOne } = require('../db')

// ─── In-memory cache ───────────────────────────────────────────────────────────
// Structure: { [appId]: { entities: { [entityName]: schema }, expiresAt: timestamp } }
const cache = {}

const CACHE_TTL_MS = 30 * 1000  // 30 seconds

// ─── Sync app config to DB ─────────────────────────────────────────────────────

// Called when a user posts a new app config.
// Creates or updates the app + all its entity definitions.
async function syncAppConfig(config, ownerId) {
  // Upsert the app config row
  await query(`
    INSERT INTO app_configs (app_id, name, config, owner_id, version)
    VALUES ($1, $2, $3, $4, 1)
    ON CONFLICT (app_id) DO UPDATE SET
      name       = EXCLUDED.name,
      config     = EXCLUDED.config,
      version    = app_configs.version + 1,
      updated_at = NOW()
  `, [config.appId, config.name, JSON.stringify(config), ownerId])

  // Sync each entity definition
  for (const entity of config.entities) {
    await query(`
      INSERT INTO entity_definitions (app_id, name, display_name, schema, user_scoped)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (app_id, name) DO UPDATE SET
        display_name = EXCLUDED.display_name,
        schema       = EXCLUDED.schema,
        user_scoped  = EXCLUDED.user_scoped,
        version      = entity_definitions.version + 1,
        updated_at   = NOW()
    `, [
      config.appId,
      entity.name,
      entity.displayName,
      JSON.stringify(entity.fields),  // store the field array as JSONB
      entity.userScoped,
    ])
  }

  // Bust the cache so the next request gets fresh data
  delete cache[config.appId]
}

// ─── Get a single entity definition ───────────────────────────────────────────

async function getEntity(appId, entityName) {
  // Check cache first
  const cached = getFromCache(appId, entityName)
  if (cached) return cached

  // Cache miss — load all entities for this app from DB at once
  await warmCache(appId)

  return getFromCache(appId, entityName) || null
}

// ─── List all entities in an app ──────────────────────────────────────────────

async function listEntities(appId) {
  const rows = await query(`
    SELECT name, display_name, schema, user_scoped, version, updated_at
    FROM entity_definitions
    WHERE app_id = $1
    ORDER BY name
  `, [appId])

  return rows.map(row => ({
    name:        row.name,
    displayName: row.display_name,
    fields:      row.schema,         // already parsed as JS object by pg driver
    userScoped:  row.user_scoped,
    version:     row.version,
    updatedAt:   row.updated_at,
  }))
}

// ─── Cache helpers ─────────────────────────────────────────────────────────────

// Load all entities for an app into the cache
async function warmCache(appId) {
  const rows = await query(`
    SELECT name, schema, user_scoped
    FROM entity_definitions
    WHERE app_id = $1
  `, [appId])

  const entities = {}
  for (const row of rows) {
    entities[row.name] = {
      fields:     row.schema,        // pg driver parses JSONB to JS automatically
      userScoped: row.user_scoped,
    }
  }

  cache[appId] = {
    entities,
    expiresAt: Date.now() + CACHE_TTL_MS,
  }
}

function getFromCache(appId, entityName) {
  const entry = cache[appId]
  if (!entry) return null

  // Check if cache expired
  if (Date.now() > entry.expiresAt) {
    delete cache[appId]
    return null
  }

  return entry.entities[entityName] || null
}

function invalidateCache(appId) {
  delete cache[appId]
}

module.exports = { syncAppConfig, getEntity, listEntities, invalidateCache }
