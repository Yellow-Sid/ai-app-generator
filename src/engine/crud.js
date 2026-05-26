// src/engine/crud.js
//
// This is the core engine. Every Create / Read / Update / Delete operation
// for every entity in every app goes through here.
//
// All records are stored in ONE table called entity_records.
// The actual field values live inside the "data" JSONB column.
// e.g. { id: "abc", app_id: "my-crm", entity_name: "Task", data: { title: "Buy milk", status: "todo" } }
//
// Every function returns { ok, data, error } — never throws.

const { query, queryOne } = require('../db')
const { validate, formatErrors } = require('./validation')

// ─── CREATE ────────────────────────────────────────────────────────────────────

async function createRecord(appId, entityName, fields, payload, ownerId) {
  try {
    // 1. Validate the payload against the field schema
    const result = validate(payload, fields, { isPartial: false })

    if (!result.valid) {
      return {
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: formatErrors(result.errors), details: result.errors },
      }
    }

    // 2. Check unique constraints for fields marked unique: true
    for (const field of fields.filter(f => f.unique)) {
      if (result.sanitized[field.name] !== undefined) {
        const conflict = await checkUnique(appId, entityName, field.name, result.sanitized[field.name])
        if (conflict) {
          return {
            ok: false,
            error: { code: 'CONFLICT', message: `A record with this "${field.name}" already exists` },
          }
        }
      }
    }

    // 3. Insert the record
    // We store the sanitized data as JSONB in the "data" column
    const row = await queryOne(`
      INSERT INTO entity_records (app_id, entity_name, data, owner_id)
      VALUES ($1, $2, $3, $4)
      RETURNING id, data, owner_id, created_at, updated_at
    `, [appId, entityName, JSON.stringify(result.sanitized), ownerId || null])

    return { ok: true, data: formatRecord(row) }

  } catch (err) {
    return handleError(err, 'create')
  }
}

// ─── LIST ──────────────────────────────────────────────────────────────────────

async function listRecords(appId, entityName, options) {
  try {
    const {
      page    = 1,
      limit   = 50,
      where   = {},   // simple equality filters e.g. { status: 'active' }
      orderBy = 'created_at',
      dir     = 'desc',
      ownerId = null,         // if set, only return records owned by this user
      includeDeleted = false,
    } = options

    // Clamp pagination to safe values
    const safePage  = Math.max(1, parseInt(page) || 1)
    const safeLimit = Math.min(500, Math.max(1, parseInt(limit) || 50))
    const offset    = (safePage - 1) * safeLimit

    // Build the WHERE clause dynamically
    // We always filter by app_id, entity_name, and is_deleted
    const conditions = [
      `app_id = $1`,
      `entity_name = $2`,
      `is_deleted = ${includeDeleted ? 'true' : 'false'}`,
    ]
    const params = [appId, entityName]
    let paramIndex = 3

    // Owner filter — enforced for user-scoped entities
    if (ownerId) {
      conditions.push(`owner_id = $${paramIndex++}`)
      params.push(ownerId)
    }

    // Field filters — use JSONB ->> operator to query inside the data column
    // e.g. data->>'status' = 'active'
    for (const [key, value] of Object.entries(where)) {
      if (value === undefined) continue
      conditions.push(`data->>'${key}' = $${paramIndex++}`)
      params.push(String(value))
    }

    const whereClause = conditions.join(' AND ')

    // Only allow sorting by safe column names to prevent SQL injection
    const safeOrderBy = ['created_at', 'updated_at', 'id'].includes(orderBy) ? orderBy : 'created_at'
    const safeDir     = dir === 'asc' ? 'ASC' : 'DESC'

    // Run both queries in parallel for efficiency
    const [rows, countResult] = await Promise.all([
      query(`
        SELECT id, data, owner_id, created_at, updated_at
        FROM entity_records
        WHERE ${whereClause}
        ORDER BY ${safeOrderBy} ${safeDir}
        LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
      `, [...params, safeLimit, offset]),

      queryOne(`
        SELECT COUNT(*) AS total
        FROM entity_records
        WHERE ${whereClause}
      `, params),
    ])

    const total = parseInt(countResult.total)

    return {
      ok: true,
      data: {
        records:  rows.map(formatRecord),
        total,
        page:    safePage,
        limit:   safeLimit,
        hasNext: offset + safeLimit < total,
      },
    }

  } catch (err) {
    return handleError(err, 'list')
  }
}

// ─── GET ONE ───────────────────────────────────────────────────────────────────

async function getRecord(appId, entityName, id, ownerId) {
  try {
    // Build query — add owner filter if provided
    let sql    = `SELECT id, data, owner_id, created_at, updated_at FROM entity_records WHERE id = $1 AND app_id = $2 AND entity_name = $3 AND is_deleted = false`
    let params = [id, appId, entityName]

    if (ownerId) {
      sql += ` AND owner_id = $4`
      params.push(ownerId)
    }

    const row = await queryOne(sql, params)

    if (!row) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: `${entityName} with id "${id}" not found` },
      }
    }

    return { ok: true, data: formatRecord(row) }

  } catch (err) {
    return handleError(err, 'getOne')
  }
}

// ─── UPDATE ────────────────────────────────────────────────────────────────────

async function updateRecord(appId, entityName, id, fields, payload, ownerId, isPartial = true) {
  try {
    // First check the record exists (and belongs to this owner if scoped)
    const existing = await getRecord(appId, entityName, id, ownerId)
    if (!existing.ok) return existing

    // Validate the incoming payload
    const result = validate(payload, fields, { isPartial })

    if (!result.valid) {
      return {
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: formatErrors(result.errors), details: result.errors },
      }
    }

    // For PATCH: merge new values on top of existing data
    // For PUT:   replace entirely with new data
    const updatedData = isPartial
      ? { ...existing.data.data, ...result.sanitized }
      : result.sanitized

    // Check unique constraints on fields that changed
    for (const field of fields.filter(f => f.unique)) {
      const newValue = result.sanitized[field.name]
      if (newValue !== undefined && newValue !== existing.data.data[field.name]) {
        const conflict = await checkUnique(appId, entityName, field.name, newValue, id)
        if (conflict) {
          return {
            ok: false,
            error: { code: 'CONFLICT', message: `A record with this "${field.name}" already exists` },
          }
        }
      }
    }

    const row = await queryOne(`
      UPDATE entity_records
      SET data = $1, updated_at = NOW()
      WHERE id = $2
      RETURNING id, data, owner_id, created_at, updated_at
    `, [JSON.stringify(updatedData), id])

    return { ok: true, data: formatRecord(row) }

  } catch (err) {
    return handleError(err, 'update')
  }
}

// ─── DELETE ────────────────────────────────────────────────────────────────────

async function deleteRecord(appId, entityName, id, ownerId, hardDelete = false) {
  try {
    const existing = await getRecord(appId, entityName, id, ownerId)
    if (!existing.ok) return existing

    if (hardDelete) {
      // Permanently delete — only for app owners / admins
      await query(`DELETE FROM entity_records WHERE id = $1`, [id])
    } else {
      // Soft delete — just marks the record, data is preserved
      await query(`UPDATE entity_records SET is_deleted = true, updated_at = NOW() WHERE id = $1`, [id])
    }

    return { ok: true, data: { id, deleted: true } }

  } catch (err) {
    return handleError(err, 'delete')
  }
}

// ─── BULK CREATE ───────────────────────────────────────────────────────────────

async function bulkCreate(appId, entityName, fields, records, ownerId) {
  const succeeded = []
  const failed    = []

  // Process records one by one — not all at once to avoid overwhelming the DB
  for (let i = 0; i < records.length; i++) {
    const result = await createRecord(appId, entityName, fields, records[i], ownerId)
    if (result.ok) {
      succeeded.push(result.data)
    } else {
      failed.push({ index: i, error: result.error })
    }
  }

  return { ok: true, data: { succeeded, failed, total: records.length } }
}

// ─── Unique check ──────────────────────────────────────────────────────────────

// Check if a value already exists for a unique field
// excludeId is the current record's id when doing an update (skip self)
async function checkUnique(appId, entityName, fieldName, value, excludeId) {
  let sql = `
    SELECT 1 FROM entity_records
    WHERE app_id = $1
      AND entity_name = $2
      AND is_deleted = false
      AND data->>'${fieldName}' = $3
  `
  const params = [appId, entityName, String(value)]

  if (excludeId) {
    sql += ` AND id != $4`
    params.push(excludeId)
  }

  const row = await queryOne(sql, params)
  return !!row  // true if a duplicate exists
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

// Flatten the DB row into a clean response shape
// Instead of { id, data: { title: "..." }, created_at }
// We return  { id, title: "...", _meta: { createdAt, updatedAt } }
function formatRecord(row) {
  return {
    id: row.id,
    ...row.data,           // spread the JSONB fields to the top level
    _meta: {
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.owner_id ? { ownerId: row.owner_id } : {}),
    },
  }
}

// Catch anything unexpected and return a safe error object
function handleError(err, operation) {
  console.error(`CRUD ${operation} error:`, err.message)
  return {
    ok: false,
    error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
  }
}

module.exports = { createRecord, listRecords, getRecord, updateRecord, deleteRecord, bulkCreate }
