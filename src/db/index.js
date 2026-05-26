// src/db/index.js
// 
// Creates a single PostgreSQL connection pool shared across the whole app.
// A "pool" means instead of opening a new DB connection on every request
// (slow), we keep a bunch of connections open and reuse them.

require('dotenv').config()
const { Pool } = require('pg')

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Keep up to 10 connections open at once
  max: 10,
  // If a connection sits idle for 30s, close it
  idleTimeoutMillis: 30000,
  // If we wait more than 5s for a connection, throw an error
  connectionTimeoutMillis: 5000,
})

// Test the connection on startup
pool.on('connect', () => {
  console.log('✅ PostgreSQL connected')
})

pool.on('error', (err) => {
  console.error('❌ Unexpected PostgreSQL error:', err.message)
})

// Convenience wrapper — runs a SQL query and returns the rows
// Usage: const rows = await query('SELECT * FROM users WHERE id = $1', [userId])
async function query(sql, params = []) {
  const result = await pool.query(sql, params)
  return result.rows
}

// For getting a single row (returns null if not found)
async function queryOne(sql, params = []) {
  const rows = await query(sql, params)
  return rows[0] || null
}

module.exports = { pool, query, queryOne }
