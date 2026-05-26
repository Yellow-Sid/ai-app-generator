// src/db/setup.js
//
// Run this once to create all tables: node src/db/setup.js

require('dotenv').config()
const fs   = require('fs')
const path = require('path')
const { pool } = require('./index')

async function setup() {
  console.log('Setting up database tables...')

  const sql = fs.readFileSync(
    path.join(__dirname, '../../sql/setup.sql'),
    'utf8'
  )

  await pool.query(sql)
  console.log('✅ Tables created successfully')
  await pool.end()
}

setup().catch((err) => {
  console.error('❌ Setup failed:', err.message)
  process.exit(1)
})
