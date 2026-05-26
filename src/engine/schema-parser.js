// src/engine/schema-parser.js
//
// This file answers: "Is this JSON config valid enough to use?"
//
// The key design decision: we are LENIENT.
// - Unknown field types → we downgrade to "string" instead of rejecting
// - Missing optional fields → we fill in defaults
// - Extra unknown keys → we ignore them
// - One broken entity → we skip it and still process the rest
//
// We return { ok, config, errors, warnings } — never throw.

// All the field types we support
const VALID_FIELD_TYPES = [
  'string', 'text', 'number', 'integer', 'float',
  'boolean', 'date', 'datetime', 'email', 'url',
  'enum', 'relation', 'json', 'phone',
]

// ─── Parse the whole config ────────────────────────────────────────────────────

function parseAppConfig(raw) {
  const errors   = []
  const warnings = []

  // Must be a plain object — not an array, not a string
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      config: null,
      errors: [{ path: '$', message: 'Config must be a JSON object' }],
      warnings,
    }
  }

  // Required top-level fields
  if (!raw.appId || typeof raw.appId !== 'string') {
    errors.push({ path: 'appId', message: 'appId is required and must be a string' })
  } else if (!/^[a-z0-9-]+$/.test(raw.appId)) {
    errors.push({ path: 'appId', message: 'appId must be lowercase letters, numbers, and hyphens only' })
  }

  if (!raw.name || typeof raw.name !== 'string') {
    errors.push({ path: 'name', message: 'name is required' })
  }

  if (!Array.isArray(raw.entities) || raw.entities.length === 0) {
    errors.push({ path: 'entities', message: 'entities must be a non-empty array' })
  }

  // Stop early if the basics are wrong
  if (errors.length > 0) {
    return { ok: false, config: null, errors, warnings }
  }

  // Parse each entity — skip broken ones instead of crashing
  const entities = []
  for (const rawEntity of raw.entities) {
    const { entity, entityErrors, entityWarnings } = parseEntity(rawEntity)

    if (entityErrors.length > 0) {
      warnings.push(`Entity "${rawEntity?.name ?? '?'}" skipped: ${entityErrors.map(e => e.message).join(', ')}`)
    } else {
      entities.push(entity)
      entityWarnings.forEach(w => warnings.push(w))
    }
  }

  if (entities.length === 0) {
    return {
      ok: false,
      config: null,
      errors: [{ path: 'entities', message: 'No valid entities found in config' }],
      warnings,
    }
  }

  // Check that relation fields point to real entities
  const entityNames = new Set(entities.map(e => e.name))
  for (const entity of entities) {
    for (const field of entity.fields) {
      if (field.type === 'relation' && field.relation?.entity) {
        if (!entityNames.has(field.relation.entity)) {
          warnings.push(
            `Field "${entity.name}.${field.name}" points to unknown entity "${field.relation.entity}" — field kept but relation won't resolve`
          )
        }
      }
    }
  }

  const config = {
    appId:    raw.appId.trim(),
    name:     raw.name.trim(),
    entities,
    // Auth settings with safe defaults
    auth: {
      userScoped:  raw.auth?.userScoped  ?? true,
      allowSignup: raw.auth?.allowSignup ?? true,
    },
    // Misc settings with safe defaults
    settings: {
      rateLimitPerMinute:  raw.settings?.rateLimitPerMinute  ?? 100,
      maxRecordsPerEntity: raw.settings?.maxRecordsPerEntity ?? 100000,
    },
  }

  return { ok: true, config, errors: [], warnings }
}

// ─── Parse a single entity ─────────────────────────────────────────────────────

function parseEntity(raw) {
  const entityErrors   = []
  const entityWarnings = []

  if (!raw || typeof raw !== 'object') {
    entityErrors.push({ message: 'Entity must be an object' })
    return { entity: null, entityErrors, entityWarnings }
  }

  if (!raw.name || typeof raw.name !== 'string') {
    entityErrors.push({ message: 'Entity name is required' })
    return { entity: null, entityErrors, entityWarnings }
  }

  // Entity names should be PascalCase like "Task" or "InvoiceItem"
  if (!/^[A-Z][a-zA-Z0-9]*$/.test(raw.name)) {
    entityErrors.push({ message: `Entity name "${raw.name}" must start with a capital letter (e.g. Task, Invoice)` })
    return { entity: null, entityErrors, entityWarnings }
  }

  if (!Array.isArray(raw.fields) || raw.fields.length === 0) {
    entityErrors.push({ message: `Entity "${raw.name}" must have at least one field` })
    return { entity: null, entityErrors, entityWarnings }
  }

  // Parse each field
  const fields = []
  for (const rawField of raw.fields) {
    const { field, fieldWarning } = parseField(rawField, raw.name)
    if (field) {
      fields.push(field)
    }
    if (fieldWarning) {
      entityWarnings.push(fieldWarning)
    }
  }

  const entity = {
    name:        raw.name,
    displayName: raw.displayName || raw.name,
    fields,
    userScoped:  raw.userScoped  ?? false,
    softDelete:  raw.softDelete  ?? true,
  }

  return { entity, entityErrors, entityWarnings }
}

// ─── Parse a single field ──────────────────────────────────────────────────────

function parseField(raw, entityName) {
  // If the field is completely broken, return a warning and skip it
  if (!raw || typeof raw !== 'object' || !raw.name) {
    return {
      field: null,
      fieldWarning: `Skipped a field in "${entityName}" — missing or invalid field definition`,
    }
  }

  // Field name must be a valid JS identifier
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(raw.name)) {
    return {
      field: null,
      fieldWarning: `Skipped field "${raw.name}" in "${entityName}" — name must be letters, numbers, underscores only`,
    }
  }

  // If the type is unknown, downgrade to "string" instead of rejecting
  let type = (raw.type || 'string').toLowerCase()
  let typeWarning = null
  if (!VALID_FIELD_TYPES.includes(type)) {
    typeWarning = `Field "${entityName}.${raw.name}" has unknown type "${raw.type}" — treating as "string"`
    type = 'string'
  }

  // Enum fields must have values listed
  if (type === 'enum') {
    if (!Array.isArray(raw.values) || raw.values.length === 0) {
      return {
        field: null,
        fieldWarning: `Skipped field "${raw.name}" in "${entityName}" — enum fields must have a "values" array`,
      }
    }
  }

  const field = {
    name:        raw.name,
    type,
    displayName: raw.displayName || raw.name,
    required:    raw.required  ?? false,
    unique:      raw.unique    ?? false,
    default:     raw.default   ?? undefined,
    // For enum fields
    values:      raw.values    || [],
    // For relation fields
    relation:    raw.relation  || null,
    // Validation rules (min, max, minLength, maxLength, pattern)
    validation:  raw.validation || {},
  }

  return { field, fieldWarning: typeWarning }
}

module.exports = { parseAppConfig }
