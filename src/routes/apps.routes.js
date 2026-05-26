// src/routes/apps.routes.js
//
// POST /apps                         — create or update an app from JSON config
// GET  /apps                         — list your apps
// GET  /apps/:appId                  — get app info
// GET  /apps/:appId/schema           — list all entity schemas
// GET  /apps/:appId/schema/:entity   — get one entity's field definitions
// POST /apps/:appId/schema/:entity/diff — preview breaking changes

const express  = require('express')
const { query, queryOne } = require('../db')
const { requireAuth, requireAppAccess } = require('../middleware/auth.middleware')
const { parseAppConfig }    = require('../engine/schema-parser')
const { syncAppConfig, listEntities, getEntity, invalidateCache } = require('../engine/schema-registry')

const router = express.Router()

// ─── CREATE / SYNC APP ─────────────────────────────────────────────────────────

router.post('/', requireAuth, async (req, res) => {
  // Parse and validate the JSON config
  const parsed = parseAppConfig(req.body)

  if (!parsed.ok) {
    return res.status(400).json({
      ok: false,
      message: 'Invalid app configuration',
      errors: parsed.errors,
    })
  }

  // Save to DB — syncAppConfig is idempotent (safe to call multiple times)
  await syncAppConfig(parsed.config, req.user.sub)

  res.status(201).json({
    ok: true,
    data: {
      message:  'App synced successfully',
      appId:    parsed.config.appId,
      name:     parsed.config.name,
      entities: parsed.config.entities.map(e => e.name),
      warnings: parsed.warnings.length > 0 ? parsed.warnings : undefined,
    },
  })
})

// ─── LIST MY APPS ──────────────────────────────────────────────────────────────

router.get('/', requireAuth, async (req, res) => {
  const [owned, memberships] = await Promise.all([
    // Apps this user created
    query(`
      SELECT app_id, name, version, is_active, updated_at
      FROM app_configs WHERE owner_id = $1 ORDER BY updated_at DESC
    `, [req.user.sub]),

    // Apps this user was added to as a member
    query(`
      SELECT a.app_id, a.name, a.version, a.is_active, a.updated_at, m.role
      FROM app_configs a
      JOIN app_members m ON m.app_id = a.app_id
      WHERE m.user_id = $1
      ORDER BY a.updated_at DESC
    `, [req.user.sub]),
  ])

  res.json({ ok: true, data: { owned, member: memberships } })
})

// ─── GET APP ───────────────────────────────────────────────────────────────────

router.get('/:appId', requireAuth, requireAppAccess, async (req, res) => {
  const { appId } = req.params

  const app = await queryOne(`
    SELECT app_id, name, version, is_active, config, owner_id, created_at, updated_at
    FROM app_configs WHERE app_id = $1
  `, [appId])

  if (!app) return res.status(404).json({ ok: false, message: `App "${appId}" not found` })

  const entities = await listEntities(appId)

  res.json({
    ok: true,
    data: {
      appId:    app.app_id,
      name:     app.name,
      version:  app.version,
      isActive: app.is_active,
      entities: entities.map(e => ({
        name:       e.name,
        fieldCount: e.fields.length,
        version:    e.version,
      })),
      // Only return the raw config blob to the owner
      config:    req.user.isOwner ? app.config : undefined,
      createdAt: app.created_at,
      updatedAt: app.updated_at,
    },
  })
})

// ─── LIST ALL ENTITY SCHEMAS ───────────────────────────────────────────────────

router.get('/:appId/schema', requireAuth, requireAppAccess, async (req, res) => {
  const entities = await listEntities(req.params.appId)

  res.json({
    ok: true,
    data: entities.map(e => ({
      name:        e.name,
      displayName: e.displayName,
      fieldCount:  e.fields.length,
      userScoped:  e.userScoped,
      version:     e.version,
    })),
  })
})

// ─── GET ONE ENTITY SCHEMA ─────────────────────────────────────────────────────

router.get('/:appId/schema/:entity', requireAuth, requireAppAccess, async (req, res) => {
  const { appId, entity } = req.params

  const def = await getEntity(appId, entity)
  if (!def) {
    return res.status(404).json({ ok: false, message: `Entity "${entity}" not found in app "${appId}"` })
  }

  res.json({
    ok: true,
    data: {
      entity,
      fields:         def.fields,
      requiredFields: def.fields.filter(f => f.required).map(f => f.name),
      optionalFields: def.fields.filter(f => !f.required).map(f => f.name),
      uniqueFields:   def.fields.filter(f => f.unique).map(f => f.name),
      relations:      def.fields.filter(f => f.type === 'relation').map(f => f.name),
      userScoped:     def.userScoped,
    },
  })
})

// ─── SCHEMA DIFF ───────────────────────────────────────────────────────────────
// Submit proposed field definitions and get back what would change
// and whether any changes are "breaking" (removed fields, type changes, new required fields)

router.post('/:appId/schema/:entity/diff', requireAuth, requireAppAccess, async (req, res) => {
  const { appId, entity } = req.params

  if (!req.user.isOwner && req.user.appRole !== 'admin') {
    return res.status(403).json({ ok: false, message: 'Only the app owner can preview schema changes' })
  }

  const proposedFields = req.body?.fields
  if (!Array.isArray(proposedFields)) {
    return res.status(400).json({ ok: false, message: 'body.fields must be an array of field definitions' })
  }

  const current = await getEntity(appId, entity)
  if (!current) {
    // New entity — everything is "added", nothing breaks
    return res.json({
      ok: true,
      data: {
        added:         proposedFields.map(f => f.name),
        removed:       [],
        typeChanged:   [],
        requiredAdded: [],
        isBreaking:    false,
      },
    })
  }

  const currentMap  = new Map(current.fields.map(f => [f.name, f]))
  const proposedMap = new Map(proposedFields.map(f => [f.name, f]))

  const added         = proposedFields.filter(f => !currentMap.has(f.name)).map(f => f.name)
  const removed       = current.fields.filter(f => !proposedMap.has(f.name)).map(f => f.name)
  const typeChanged   = []
  const requiredAdded = []

  for (const [name, cur] of currentMap) {
    const proposed = proposedMap.get(name)
    if (!proposed) continue
    if (cur.type !== proposed.type) {
      typeChanged.push({ field: name, from: cur.type, to: proposed.type })
    }
    if (!cur.required && proposed.required) {
      requiredAdded.push(name)
    }
  }

  res.json({
    ok: true,
    data: {
      added,
      removed,
      typeChanged,
      requiredAdded,
      // Breaking = anything that could make existing records invalid
      isBreaking: removed.length > 0 || typeChanged.length > 0 || requiredAdded.length > 0,
    },
  })
})

module.exports = router
