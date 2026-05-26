// src/routes/auth.routes.js
//
// POST /auth/register        — create a new account
// POST /auth/login           — login and get a JWT
// POST /auth/apps/:appId/api-keys — create an API key for an app
// POST /auth/apps/:appId/members  — add a user to an app

const express = require('express')
const bcrypt  = require('bcryptjs')
const jwt     = require('jsonwebtoken')
const { query, queryOne } = require('../db')
const { requireAuth }     = require('../middleware/auth.middleware')

const router     = express.Router()
const JWT_SECRET = process.env.JWT_SECRET || 'change-this-in-production'
const JWT_TTL    = process.env.JWT_TTL    || '24h'
const SALT_ROUNDS = 12  // bcrypt cost factor — higher = slower = more secure

// ─── REGISTER ─────────────────────────────────────────────────────────────────

router.post('/register', async (req, res) => {
  const { email, password, name } = req.body || {}

  // Basic input checks
  if (!email || typeof email !== 'string') {
    return res.status(400).json(err('email is required'))
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json(err('Invalid email format'))
  }
  if (!password || password.length < 8) {
    return res.status(400).json(err('Password must be at least 8 characters'))
  }

  // Check if email is already taken
  const existing = await queryOne(`SELECT id FROM users WHERE email = $1`, [email])
  if (existing) {
    return res.status(409).json(err('An account with this email already exists'))
  }

  // Hash the password — NEVER store plaintext passwords
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS)

  const user = await queryOne(`
    INSERT INTO users (email, password, name)
    VALUES ($1, $2, $3)
    RETURNING id, email, name, role
  `, [email.trim().toLowerCase(), passwordHash, name?.trim() || null])

  const token = issueToken(user, [], [])

  res.status(201).json({ ok: true, data: { accessToken: token, user: safeUser(user) } })
})

// ─── LOGIN ────────────────────────────────────────────────────────────────────

router.post('/login', async (req, res) => {
  const { email, password } = req.body || {}

  if (!email || !password) {
    return res.status(400).json(err('email and password are required'))
  }

  const user = await queryOne(`SELECT * FROM users WHERE email = $1`, [email.toLowerCase()])

  // Always run bcrypt.compare even if user doesn't exist
  // This prevents timing attacks (attacker can't tell if email exists by response speed)
  const dummyHash = '$2a$12$dummy.hash.for.timing.attack.prevention.xxxxxxxxx'
  const isValid   = user
    ? await bcrypt.compare(password, user.password)
    : await bcrypt.compare(password, dummyHash)

  if (!user || !isValid) {
    return res.status(401).json(err('Invalid email or password'))
  }

  // Load the user's app memberships and owned apps to embed in the token
  const [memberships, ownedApps] = await Promise.all([
    query(`SELECT app_id, role FROM app_members WHERE user_id = $1`, [user.id]),
    query(`SELECT app_id FROM app_configs WHERE owner_id = $1`, [user.id]),
  ])

  const appRoles  = Object.fromEntries(memberships.map(m => [m.app_id, m.role]))
  const ownedList = ownedApps.map(a => a.app_id)
  const token     = issueToken(user, appRoles, ownedList)

  res.json({ ok: true, data: { accessToken: token, user: safeUser(user) } })
})

// ─── CREATE API KEY ───────────────────────────────────────────────────────────

router.post('/apps/:appId/api-keys', requireAuth, async (req, res) => {
  const { appId }                              = req.params
  const { label, scopes = ['read', 'write'], expiresInDays } = req.body || {}

  if (!label) return res.status(400).json(err('label is required'))

  // Check user has access to this app
  const app = await queryOne(`SELECT owner_id FROM app_configs WHERE app_id = $1`, [appId])
  if (!app) return res.status(404).json(err(`App "${appId}" not found`))

  const isOwner  = app.owner_id === req.user.sub
  const isMember = await queryOne(`SELECT 1 FROM app_members WHERE user_id = $1 AND app_id = $2`, [req.user.sub, appId])

  if (!isOwner && !isMember) {
    return res.status(403).json(err(`You don't have access to app "${appId}"`))
  }

  // Generate a secure random key with "mrk_" prefix so it's identifiable
  const rawKey  = 'mrk_' + require('crypto').randomBytes(32).toString('hex')
  const keyHash = await bcrypt.hash(rawKey, 10)  // lower rounds for API keys — bcrypt is slow

  const expiresAt = expiresInDays
    ? new Date(Date.now() + expiresInDays * 86400000)
    : null

  const apiKey = await queryOne(`
    INSERT INTO api_keys (key_hash, label, app_id, user_id, scopes, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING id, label, scopes, expires_at, created_at
  `, [keyHash, label, appId, req.user.sub, scopes, expiresAt])

  // Return the raw key ONCE — we can never show it again (we only store the hash)
  res.status(201).json({
    ok: true,
    data: {
      key: rawKey,          // show raw key THIS ONCE
      id:  apiKey.id,
      label: apiKey.label,
      scopes: apiKey.scopes,
      expiresAt: apiKey.expires_at,
      warning: 'Save this key now — it cannot be retrieved again',
    },
  })
})

// ─── ADD MEMBER ───────────────────────────────────────────────────────────────

router.post('/apps/:appId/members', requireAuth, async (req, res) => {
  const { appId }        = req.params
  const { email, role = 'member' } = req.body || {}

  if (!email) return res.status(400).json(err('email is required'))

  // Only the app owner can add members
  const app = await queryOne(`SELECT owner_id FROM app_configs WHERE app_id = $1`, [appId])
  if (!app) return res.status(404).json(err(`App "${appId}" not found`))
  if (app.owner_id !== req.user.sub) {
    return res.status(403).json(err('Only the app owner can add members'))
  }

  const targetUser = await queryOne(`SELECT id FROM users WHERE email = $1`, [email.toLowerCase()])
  if (!targetUser) return res.status(404).json(err(`No user found with email "${email}"`))

  // INSERT OR UPDATE if they're already a member (role change)
  await query(`
    INSERT INTO app_members (user_id, app_id, role)
    VALUES ($1, $2, $3)
    ON CONFLICT (user_id, app_id) DO UPDATE SET role = EXCLUDED.role
  `, [targetUser.id, appId, role])

  res.json({ ok: true, data: { message: `${email} added to ${appId} as ${role}` } })
})

// ─── Helpers ───────────────────────────────────────────────────────────────────

function issueToken(user, appRoles, ownedApps) {
  return jwt.sign(
    {
      sub:      user.id,
      email:    user.email,
      role:     user.role,
      appRoles,
      ownedApps,
    },
    JWT_SECRET,
    { expiresIn: JWT_TTL }
  )
}

// Strip sensitive fields before sending user data to client
function safeUser(user) {
  return { id: user.id, email: user.email, name: user.name, role: user.role }
}

function err(message) {
  return { ok: false, message }
}

module.exports = router
