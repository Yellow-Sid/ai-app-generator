// src/middleware/auth.middleware.js
//
// Runs before every protected route.
// Reads the token from the Authorization header or X-Api-Key header,
// verifies it, and attaches the user info to req.user.
//
// If verification fails, it sends a 401 immediately and the route never runs.

const jwt  = require('jsonwebtoken')
const bcrypt = require('bcryptjs')
const { queryOne, query } = require('../db')

const JWT_SECRET = process.env.JWT_SECRET || 'change-this-in-production'

// ─── JWT middleware ────────────────────────────────────────────────────────────
// Use this on routes that require a logged-in user

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || ''
  const apiKeyHeader = req.headers['x-api-key'] || req.query.apiKey || ''

  // Try JWT Bearer token first
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7)  // remove "Bearer " prefix

    try {
      // jwt.verify() throws if the token is expired or tampered with
      const decoded = jwt.verify(token, JWT_SECRET)
      req.user = decoded  // attach to request so route handlers can use it
      return next()
    } catch (err) {
      return res.status(401).json(apiError(401, 'Token is invalid or expired'))
    }
  }

  // Try API key (X-Api-Key header or ?apiKey query param)
  if (apiKeyHeader) {
    const appId = req.params.appId
    if (!appId) {
      return res.status(401).json(apiError(401, 'API key auth requires an appId in the URL'))
    }

    const user = await validateApiKey(apiKeyHeader, appId)
    if (!user) {
      return res.status(401).json(apiError(401, 'Invalid or expired API key'))
    }

    req.user = user
    return next()
  }

  return res.status(401).json(apiError(401, 'Provide a Bearer token or X-Api-Key header'))
}

// ─── App member check ──────────────────────────────────────────────────────────
// Use this on routes that need the user to have access to a specific app.
// Run AFTER requireAuth.

async function requireAppAccess(req, res, next) {
  const { appId }  = req.params
  const userId     = req.user.sub

  // App owners always pass
  if (req.user.ownedApps && req.user.ownedApps.includes(appId)) {
    req.user.appRole  = 'admin'
    req.user.isOwner  = true
    return next()
  }

  // Check if user is a member of this app
  const membership = await queryOne(`
    SELECT role FROM app_members WHERE user_id = $1 AND app_id = $2
  `, [userId, appId])

  if (!membership) {
    return res.status(403).json(apiError(403,
      `You don't have access to app "${appId}". Ask the app owner to add you.`
    ))
  }

  req.user.appRole = membership.role
  req.user.isOwner = false
  next()
}

// ─── Read-only guard ───────────────────────────────────────────────────────────
// Blocks write operations (POST/PATCH/PUT/DELETE) for read-only users

function requireWriteAccess(req, res, next) {
  const writeMethods = ['POST', 'PATCH', 'PUT', 'DELETE']
  if (writeMethods.includes(req.method) && req.user.appRole === 'readonly') {
    return res.status(403).json(apiError(403, 'Read-only users cannot modify records'))
  }
  next()
}

// ─── API key validation ────────────────────────────────────────────────────────

async function validateApiKey(rawKey, appId) {
  if (!rawKey.startsWith('mrk_')) return null

  // Load all non-expired keys for this app
  const keys = await query(`
    SELECT k.id, k.key_hash, k.scopes, k.user_id, u.email, u.role
    FROM api_keys k
    JOIN users u ON u.id = k.user_id
    WHERE k.app_id = $1
      AND (k.expires_at IS NULL OR k.expires_at > NOW())
  `, [appId])

  // Compare the raw key against each stored hash
  // (bcrypt is slow by design — that's the security)
  for (const key of keys) {
    const match = await bcrypt.compare(rawKey, key.key_hash)
    if (match) {
      // Update last_used timestamp in background (don't await — don't slow the request)
      query(`UPDATE api_keys SET last_used = NOW() WHERE id = $1`, [key.id]).catch(() => {})

      return {
        sub:      key.user_id,
        email:    key.email,
        role:     key.role,
        appRoles: { [appId]: key.scopes.includes('admin') ? 'admin' : 'member' },
        ownedApps: [],
      }
    }
  }

  return null
}

// ─── Error helper ──────────────────────────────────────────────────────────────

function apiError(status, message) {
  return { ok: false, status, error: require('http').STATUS_CODES[status], message }
}

module.exports = { requireAuth, requireAppAccess, requireWriteAccess }
