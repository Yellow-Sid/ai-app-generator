// src/server.js
//
// Main entry point. Wires together:
// - Express app setup (CORS, Helmet, JSON body parsing)
// - All routes
// - Global error handler
// - Server startup

require('dotenv').config()

const express = require('express')
const helmet  = require('helmet')
const cors    = require('cors')

const authRoutes    = require('./routes/auth.routes')
const appsRoutes    = require('./routes/apps.routes')
const dynamicRoutes = require('./routes/dynamic.routes')

const app  = express()
const PORT = process.env.PORT || 3000

// ─── Security & Middleware ─────────────────────────────────────────────────────

// Helmet sets secure HTTP headers automatically (XSS protection, etc.)
app.use(helmet())

// Allow cross-origin requests (from your frontend)
app.use(cors({
  origin: process.env.CORS_ORIGIN?.split(',') || '*',
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Api-Key'],
}))

// Parse incoming JSON request bodies
app.use(express.json({ limit: '2mb' }))

// ─── Routes ───────────────────────────────────────────────────────────────────

// Health check — no auth required
app.get('/health', async (req, res) => {
  const { pool } = require('./db')
  let dbOk = false
  try {
    await pool.query('SELECT 1')
    dbOk = true
  } catch {}

  res.json({
    ok:      dbOk,
    status:  dbOk ? 'healthy' : 'degraded',
    db:      dbOk ? 'connected' : 'unavailable',
    uptime:  Math.floor(process.uptime()) + 's',
    version: require('../package.json').version,
  })
})

app.get('/', (req, res) => {
  res.json({
    name:    'Meta-Runtime API',
    version: require('../package.json').version,
    docs: {
      auth:    'POST /auth/register  |  POST /auth/login',
      apps:    'POST /apps  |  GET /apps  |  GET /apps/:appId',
      schema:  'GET /apps/:appId/schema/:entity',
      records: 'CRUD /api/:appId/:entity[/:id]',
    },
  })
})

// Authentication routes (register, login, API keys, members)
app.use('/auth', authRoutes)

// App configuration routes
app.use('/apps', appsRoutes)

// Dynamic entity CRUD — the core of the system
// Pattern: /api/:appId/:entity[/:id]
app.use('/api', dynamicRoutes)

// ─── 404 Handler ──────────────────────────────────────────────────────────────

app.use((req, res) => {
  res.status(404).json({
    ok:      false,
    message: `Route ${req.method} ${req.path} not found`,
  })
})

// ─── Global Error Handler ──────────────────────────────────────────────────────
// This catches any error that gets passed via next(err) or thrown in async routes
// Express requires 4 parameters (err, req, res, next) to recognise this as an error handler

app.use((err, req, res, next) => {
  console.error(`[ERROR] ${req.method} ${req.path}:`, err.message)

  // Handle JSON parse errors (malformed request body)
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({
      ok:      false,
      message: 'Invalid JSON in request body',
    })
  }

  // PostgreSQL errors
  if (err.code && err.code.startsWith('2') || err.code === '23505') {
    return res.status(409).json({
      ok:      false,
      message: 'Database constraint violation',
      detail:  err.detail,
    })
  }

  // Default 500
  res.status(500).json({
    ok:      false,
    message: 'Internal server error',
    // Only show error details in development
    detail: process.env.NODE_ENV !== 'production' ? err.message : undefined,
  })
})

// ─── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n🚀 Meta-Runtime API running at http://localhost:${PORT}`)
  console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`)
  console.log(`   Health:      http://localhost:${PORT}/health`)
  console.log(`\n   Quick start:`)
  console.log(`   1. POST /auth/register   → create account`)
  console.log(`   2. POST /auth/login      → get JWT`)
  console.log(`   3. POST /apps            → post your JSON config`)
  console.log(`   4. POST /api/:appId/:entity → create records\n`)
})

module.exports = app  // exported for testing
