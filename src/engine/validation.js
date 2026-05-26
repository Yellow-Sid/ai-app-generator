// src/engine/validation.js
//
// Takes a record payload (what the user POSTed) and a list of field definitions
// (from the entity schema), and checks if the data is valid.
//
// Returns { valid, errors, sanitized, unknownFields }
// - valid:         true/false
// - errors:        array of { field, code, message }
// - sanitized:     the cleaned + coerced data (use this, not the raw payload)
// - unknownFields: fields in the payload that aren't in the schema (stripped)

const EMAIL_REGEX   = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const URL_REGEX     = /^https?:\/\/.+/
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}.*)?$/

// ─── Main validate function ────────────────────────────────────────────────────

function validate(payload, fields, options = {}) {
  const {
    isPartial = false, // true for PATCH — only validate fields that are present
  } = options

  const errors        = []
  const sanitized     = {}
  const unknownFields = []
  const knownNames    = new Set(fields.map(f => f.name))

  // Guard: payload must be a plain object
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return {
      valid: false,
      errors: [{ field: '$', code: 'WRONG_TYPE', message: 'Request body must be a JSON object' }],
      sanitized: {},
      unknownFields: [],
    }
  }

  // Check each field defined in the schema
  for (const field of fields) {
    const rawValue = payload[field.name]
    const isMissing = rawValue === undefined || rawValue === null || rawValue === ''

    // For PATCH requests, skip fields not in the payload
    if (isPartial && rawValue === undefined) continue

    // Check required fields (skip for PATCH)
    if (!isPartial && field.required && isMissing) {
      // If there's a default value, use it instead of erroring
      if (field.default !== undefined) {
        sanitized[field.name] = field.default
        continue
      }
      errors.push({
        field: field.name,
        code: 'REQUIRED',
        message: `"${field.name}" is required`,
      })
      continue
    }

    // If the field is absent and optional, apply default if exists
    if (isMissing) {
      if (field.default !== undefined && !isPartial) {
        sanitized[field.name] = field.default
      }
      continue
    }

    // Coerce the value to the expected type (e.g. "25" → 25 for numbers)
    const coerced = coerce(rawValue, field.type)

    // Run type-specific validation rules
    const fieldErrors = validateField(field, coerced)

    if (fieldErrors.length > 0) {
      errors.push(...fieldErrors)
    } else {
      sanitized[field.name] = coerced
    }
  }

  // Track fields in the payload that don't exist in the schema
  // We strip them from sanitized (don't save unknown garbage to DB)
  for (const key of Object.keys(payload)) {
    if (!knownNames.has(key)) {
      unknownFields.push(key)
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    sanitized,
    unknownFields,
  }
}

// ─── Type coercion ─────────────────────────────────────────────────────────────
// We try to convert values to the expected type instead of immediately rejecting.
// e.g. If a field is "number" and we get "25" (string), we convert it to 25.

function coerce(value, type) {
  if (value === null || value === undefined) return value

  switch (type) {
    case 'string':
    case 'text':
    case 'email':
    case 'url':
    case 'phone':
      // Convert to string if it's not already
      return typeof value === 'string' ? value : String(value)

    case 'number':
    case 'float':
      if (typeof value === 'number') return value
      const float = parseFloat(value)
      return isNaN(float) ? value : float  // return original if unconvertible

    case 'integer':
      if (typeof value === 'number' && Number.isInteger(value)) return value
      const int = parseInt(value, 10)
      return isNaN(int) ? value : int

    case 'boolean':
      if (typeof value === 'boolean') return value
      if (value === 'true'  || value === '1' || value === 1) return true
      if (value === 'false' || value === '0' || value === 0) return false
      return value  // return original — validateField will catch it

    case 'date':
    case 'datetime':
      // Convert Date objects or timestamps to ISO string
      if (value instanceof Date) return value.toISOString()
      if (typeof value === 'number') return new Date(value).toISOString()
      return value  // assume it's already an ISO string

    case 'json':
      // If it came in as a JSON string, parse it
      if (typeof value === 'string') {
        try { return JSON.parse(value) } catch { return value }
      }
      return value

    default:
      return value
  }
}

// ─── Per-field validation rules ────────────────────────────────────────────────

function validateField(field, value) {
  const errors = []
  const rules  = field.validation || {}

  switch (field.type) {
    case 'string':
    case 'text': {
      if (typeof value !== 'string') {
        errors.push(err(field.name, 'WRONG_TYPE', `"${field.name}" must be a string`))
        break
      }
      if (rules.minLength && value.length < rules.minLength) {
        errors.push(err(field.name, 'MIN_LENGTH', `"${field.name}" must be at least ${rules.minLength} characters`))
      }
      if (rules.maxLength && value.length > rules.maxLength) {
        errors.push(err(field.name, 'MAX_LENGTH', `"${field.name}" cannot exceed ${rules.maxLength} characters`))
      }
      if (rules.pattern) {
        try {
          if (!new RegExp(rules.pattern).test(value)) {
            errors.push(err(field.name, 'PATTERN', `"${field.name}" does not match the required format`))
          }
        } catch {
          // Bad regex in schema — skip the check
        }
      }
      break
    }

    case 'email': {
      if (typeof value !== 'string' || !EMAIL_REGEX.test(value)) {
        errors.push(err(field.name, 'INVALID_EMAIL', `"${field.name}" must be a valid email address`))
      }
      break
    }

    case 'url': {
      if (typeof value !== 'string' || !URL_REGEX.test(value)) {
        errors.push(err(field.name, 'INVALID_URL', `"${field.name}" must be a valid URL (http or https)`))
      }
      break
    }

    case 'number':
    case 'float':
    case 'integer': {
      if (typeof value !== 'number' || isNaN(value)) {
        errors.push(err(field.name, 'WRONG_TYPE', `"${field.name}" must be a number`))
        break
      }
      if (field.type === 'integer' && !Number.isInteger(value)) {
        errors.push(err(field.name, 'WRONG_TYPE', `"${field.name}" must be a whole number (integer)`))
      }
      if (rules.min !== undefined && value < rules.min) {
        errors.push(err(field.name, 'MIN_VALUE', `"${field.name}" must be at least ${rules.min}`))
      }
      if (rules.max !== undefined && value > rules.max) {
        errors.push(err(field.name, 'MAX_VALUE', `"${field.name}" cannot exceed ${rules.max}`))
      }
      break
    }

    case 'boolean': {
      if (typeof value !== 'boolean') {
        errors.push(err(field.name, 'WRONG_TYPE', `"${field.name}" must be true or false`))
      }
      break
    }

    case 'date':
    case 'datetime': {
      if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value)) {
        errors.push(err(field.name, 'INVALID_DATE', `"${field.name}" must be a valid date (e.g. 2024-01-25 or 2024-01-25T10:30:00Z)`))
      }
      break
    }

    case 'enum': {
      const allowed = field.values || []
      if (!allowed.includes(String(value))) {
        errors.push(err(field.name, 'INVALID_ENUM', `"${field.name}" must be one of: ${allowed.join(', ')}`))
      }
      break
    }

    case 'json': {
      // Any object or array is valid
      if (typeof value !== 'object') {
        errors.push(err(field.name, 'WRONG_TYPE', `"${field.name}" must be a JSON object or array`))
      }
      break
    }

    case 'relation': {
      // A relation just needs to be a non-empty string ID referencing another record
      if (typeof value !== 'string' || value.trim() === '') {
        errors.push(err(field.name, 'WRONG_TYPE', `"${field.name}" must be a valid record ID`))
      }
      break
    }
  }

  return errors
}

// Shorthand to build an error object
function err(field, code, message) {
  return { field, code, message }
}

// Format errors as a readable string for quick logging/response messages
function formatErrors(errors) {
  return errors.map(e => `[${e.field}] ${e.message}`).join('; ')
}

module.exports = { validate, formatErrors }
