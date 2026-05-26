// src/routes/dynamic.routes.js
//
// This is the most important file in the project.
//
// A single set of Express routes handles ALL entities for ALL apps — dynamically.
// Pattern: /api/:appId/:entity[/:id]
//
// When a request comes in for POST /api/my-crm/Task:
//  1. We look up the "Task" entity schema from the registry
//  2. We validate the request body against those field definitions
//  3. We insert the record into the entity_records table
//  4. We return the result
//
// No code generation. No restart needed. Just schema lookup + CRUD.

const express = require('express')
const { requireAuth, requireAppAccess, requireWriteAccess } = require('../middleware/auth.middleware')
const { getEntity } = require('../engine/schema-registry')
const {
  createRecord, listRecords, getRecord,
  updateRecord, deleteRecord, bulkCreate,
} = require('../engine/crud')

const router = express.Router()

// Apply auth to all /api/:appId/* routes
router.use('/:appId', requireAuth, requireAppAccess, requireWriteAccess)

// ─── LIST records ──────────────────────────────────────────────────────────────
// GET /api/:appId/:entity
// Supports: ?page, ?limit, ?orderBy, ?dir, ?field=value (filters), ?includeDeleted

router.get('/:appId/:entity', async (req, res) => {
  const { appId, entity } = req.params

  // Look up entity schema
  const def = await getEntity(appId, entity)
  if (!def) return notFound(res, entity, appId)

  // Parse query string into options
  const { page, limit, orderBy, dir, includeDeleted, ...filters } = req.query

  // Build field filters from query params
  // e.g. ?status=active&priority=high → { status: 'active', priority: 'high' }
  // Numeric suffixes: ?score__num=85 → score = 85 (number, not string)
  const where = {}
  for (const [key, value] of Object.entries(filters)) {
    if (key.startsWith('_')) continue  // skip internal keys
    if (key.endsWith('__num')) {
      const num = parseFloat(value)
      if (!isNaN(num)) where[key.replace('__num', '')] = num
    } else {
      where[key] = value
    }
  }

  // Enforce user-scoping — regular members only see their own records
  const ownerId = resolveOwnerFilter(def.userScoped, req.user)

  const result = await listRecords(appId, entity, {
    page, limit, where, orderBy, dir,
    ownerId,
    includeDeleted: includeDeleted === 'true',
  })

  if (!result.ok) return sendError(res, result.error)
  res.json({ ok: true, data: result.data })
})

// ─── GET ONE record ────────────────────────────────────────────────────────────
// GET /api/:appId/:entity/:id

router.get('/:appId/:entity/:id', async (req, res) => {
  const { appId, entity, id } = req.params

  const def = await getEntity(appId, entity)
  if (!def) return notFound(res, entity, appId)

  const ownerId = resolveOwnerFilter(def.userScoped, req.user)

  const result = await getRecord(appId, entity, id, ownerId)
  if (!result.ok) return sendError(res, result.error)

  res.json({ ok: true, data: result.data })
})

// ─── CREATE record ─────────────────────────────────────────────────────────────
// POST /api/:appId/:entity

router.post('/:appId/:entity', async (req, res) => {
  const { appId, entity } = req.params

  // Bulk create if body has a "records" array
  if (Array.isArray(req.body?.records)) {
    if (req.body.records.length > 500) {
      return res.status(400).json({ ok: false, message: 'Bulk create is limited to 500 records per request' })
    }

    const def = await getEntity(appId, entity)
    if (!def) return notFound(res, entity, appId)

    const ownerId = req.user.sub  // bulk creates are always owned by the requester
    const result  = await bulkCreate(appId, entity, def.fields, req.body.records, ownerId)

    return res.status(201).json({ ok: true, data: result.data })
  }

  // Single create
  const def = await getEntity(appId, entity)
  if (!def) return notFound(res, entity, appId)

  const ownerId = req.user.sub  // record is owned by whoever created it
  const result  = await createRecord(appId, entity, def.fields, req.body || {}, ownerId)

  if (!result.ok) return sendError(res, result.error)
  res.status(201).json({ ok: true, data: result.data })
})

// ─── PATCH record (partial update) ────────────────────────────────────────────
// PATCH /api/:appId/:entity/:id
// Only the fields you include get updated — others stay unchanged

router.patch('/:appId/:entity/:id', async (req, res) => {
  const { appId, entity, id } = req.params

  const def = await getEntity(appId, entity)
  if (!def) return notFound(res, entity, appId)

  const ownerId = resolveOwnerFilter(def.userScoped, req.user)
  const result  = await updateRecord(appId, entity, id, def.fields, req.body || {}, ownerId, true)

  if (!result.ok) return sendError(res, result.error)
  res.json({ ok: true, data: result.data })
})

// ─── PUT record (full replace) ─────────────────────────────────────────────────
// PUT /api/:appId/:entity/:id
// Replaces the entire record — required fields must all be present

router.put('/:appId/:entity/:id', async (req, res) => {
  const { appId, entity, id } = req.params

  const def = await getEntity(appId, entity)
  if (!def) return notFound(res, entity, appId)

  const ownerId = resolveOwnerFilter(def.userScoped, req.user)
  const result  = await updateRecord(appId, entity, id, def.fields, req.body || {}, ownerId, false)

  if (!result.ok) return sendError(res, result.error)
  res.json({ ok: true, data: result.data })
})

// ─── DELETE record ─────────────────────────────────────────────────────────────
// DELETE /api/:appId/:entity/:id
// Soft delete by default. Hard delete for owners/admins.

router.delete('/:appId/:entity/:id', async (req, res) => {
  const { appId, entity, id } = req.params

  const def = await getEntity(appId, entity)
  if (!def) return notFound(res, entity, appId)

  const ownerId   = resolveOwnerFilter(def.userScoped, req.user)
  const hardDelete = req.user.isOwner || req.user.appRole === 'admin'

  const result = await deleteRecord(appId, entity, id, ownerId, hardDelete)
  if (!result.ok) return sendError(res, result.error)

  res.json({ ok: true, data: result.data })
})

// ─── Helpers ───────────────────────────────────────────────────────────────────

// For user-scoped entities, regular members only see their own records.
// Owners and admins see everything (ownerId = null = no filter).
function resolveOwnerFilter(userScoped, user) {
  if (!userScoped) return null
  if (user.isOwner || user.appRole === 'admin') return null
  return user.sub
}

function notFound(res, entity, appId) {
  return res.status(404).json({
    ok: false,
    message: `Entity "${entity}" does not exist in app "${appId}". Check POST /apps to confirm your config.`,
  })
}

function sendError(res, error) {
  const statusMap = {
    NOT_FOUND:        404,
    VALIDATION_ERROR: 400,
    CONFLICT:         409,
    FORBIDDEN:        403,
    INTERNAL_ERROR:   500,
  }
  const status = statusMap[error.code] || 500
  return res.status(status).json({ ok: false, ...error })
}

module.exports = router
