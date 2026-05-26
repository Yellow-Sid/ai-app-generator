# Meta-Runtime — Node.js + Express

> POST a JSON config → get a working CRUD API. No code generation. No restarts.

**Stack:** Node.js · Express · PostgreSQL · plain JavaScript

---

## How it works (explain this to the panel)

```
POST /apps  ← you send a JSON config describing your app's entities and fields
     ↓
Schema Registry stores the entity field definitions in PostgreSQL
     ↓
POST /api/my-crm/Task  ← now this route works automatically
     ↓
Dynamic route reads the "Task" schema → validates your payload → saves to DB
```

There is **no code generation**. No new files are created. No server restart.
One Express route handles every entity in every app — it just looks up the schema
at request time and does the CRUD operation against a JSONB column.

---

## Setup

```bash
npm install
cp .env.example .env          # fill in DATABASE_URL and JWT_SECRET
node src/db/setup.js           # creates tables in PostgreSQL
npm run dev                    # starts server with nodemon
```

---

## Project Structure

```
src/
├── server.js                  # Entry point — Express setup, routes, error handler
├── db/
│   ├── index.js               # PostgreSQL pool (shared connection across app)
│   └── setup.js               # Runs setup.sql to create tables
├── engine/
│   ├── schema-parser.js       # Validates JSON config (lenient — never hard crashes)
│   ├── schema-registry.js     # Loads/caches entity definitions from DB
│   ├── validation.js          # Validates record payloads against field schemas
│   └── crud.js                # All DB operations (create/list/get/update/delete)
├── middleware/
│   └── auth.middleware.js     # JWT + API key verification, app access check
└── routes/
    ├── auth.routes.js         # /auth/register, /login, /api-keys, /members
    ├── apps.routes.js         # /apps — config management + schema introspection
    └── dynamic.routes.js      # /api/:appId/:entity/:id — the core CRUD routes

sql/
└── setup.sql                  # All table definitions
```

---

## API Reference

### Auth

```
POST /auth/register
Body: { email, password, name? }
→ { accessToken, user }

POST /auth/login
Body: { email, password }
→ { accessToken, user }

POST /auth/apps/:appId/api-keys   [auth required]
Body: { label, scopes?, expiresInDays? }
→ { key: "mrk_xxx", id, warning: "Save this now" }

POST /auth/apps/:appId/members    [auth required, owner only]
Body: { email, role }   role = admin | member | readonly
→ { message }
```

### App Config

```
POST /apps                        [auth required]
Body: <your JSON config>
→ { appId, name, entities[], warnings? }

GET  /apps                        [auth required]
→ { owned: [...], member: [...] }

GET  /apps/:appId                 [auth required]
→ { appId, name, version, entities[] }

GET  /apps/:appId/schema          [auth required]
→ list of entity schemas

GET  /apps/:appId/schema/:entity  [auth required]
→ { entity, fields[], requiredFields[], relations[] }

POST /apps/:appId/schema/:entity/diff  [auth required, owner only]
Body: { fields: [...proposed field definitions] }
→ { added[], removed[], typeChanged[], requiredAdded[], isBreaking }
```

### Dynamic Entity API

```
GET    /api/:appId/:entity             list records
GET    /api/:appId/:entity/:id         get one record
POST   /api/:appId/:entity             create record
POST   /api/:appId/:entity             bulk create  (body.records = [...])
PATCH  /api/:appId/:entity/:id         partial update
PUT    /api/:appId/:entity/:id         full replace
DELETE /api/:appId/:entity/:id         delete (soft by default)
```

#### Query parameters for list

```
?page=2
?limit=25
?orderBy=created_at&dir=asc
?status=active              ← field filter (string equality)
?score__num=85              ← numeric field filter (__num suffix)
?includeDeleted=true
```

---

## JSON Config Format

```json
{
  "appId": "my-crm",
  "name": "My CRM",
  "entities": [
    {
      "name": "Contact",
      "userScoped": true,
      "fields": [
        { "name": "name",   "type": "string",  "required": true },
        { "name": "email",  "type": "email",   "required": true, "unique": true },
        { "name": "status", "type": "enum",    "values": ["lead", "active", "churned"], "default": "lead" },
        { "name": "score",  "type": "integer", "validation": { "min": 0, "max": 100 } }
      ]
    }
  ],
  "auth": { "userScoped": true }
}
```

### Supported field types

| type | what it accepts |
|---|---|
| string | short text |
| text | long text |
| integer | whole numbers |
| float / number | decimals |
| boolean | true / false |
| email | validated email address |
| url | http/https URL |
| date / datetime | ISO 8601 string |
| enum | one of the values listed in "values" |
| relation | an ID string pointing to another entity's record |
| json | any JSON object or array |
| phone | phone number string |

### What happens with bad config

The parser is **lenient by design**:

| Problem | What happens |
|---|---|
| Unknown field type `"colour"` | Treated as `"string"`, warning returned |
| Enum field with no values | Field skipped, warning returned |
| Entity with no fields | Entity skipped, warning returned |
| Extra unknown keys in config | Silently ignored |
| Relation pointing to nonexistent entity | Warning returned, field kept |

The response always includes a `warnings` array so you know what was fixed.

---

## Error Response Shape

All errors follow the same shape:

```json
{
  "ok": false,
  "code": "VALIDATION_ERROR",
  "message": "[email] \"email\" must be a valid email address; [score] \"score\" must be <= 100",
  "details": [
    { "field": "email", "code": "INVALID_EMAIL", "message": "..." },
    { "field": "score", "code": "MAX_VALUE",      "message": "..." }
  ]
}
```

---

## Authentication

**JWT** — include in every request:
```
Authorization: Bearer <token from /auth/login>
```

**API Key** — alternative to JWT:
```
X-Api-Key: mrk_abc123...
```
API keys are bcrypt-hashed — the raw key is shown once on creation and never stored in plaintext.

---

## Why this design

**One table for all records (JSONB)**
Instead of creating a new PostgreSQL table for every entity (which requires migrations and restarts), every record from every entity lives in `entity_records`. The actual field values are in a JSONB column called `data`. This means adding a new entity is instant — just update the schema registry.

**Lenient config parsing**
The system should never break because of a slightly wrong config. Unknown types become strings. Missing optional fields get defaults. Bad fields are skipped with warnings. This makes the system robust to real-world messy configs.

**Cache**
Entity schemas are cached in memory for 30 seconds. Without this, every single API request would hit the DB just to look up what fields "Task" has. The cache makes it fast.

**Soft delete**
Records are never deleted immediately — just marked `is_deleted = true`. This prevents accidents and makes data recovery possible. Hard delete only happens for owners/admins.
