import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { checkDatabase, initializeDatabase } from '../src/server/database.mjs'

// Static identifiers only. Columns are explicit so schema drift cannot shift data.
const tables = {
  users: 'id email employee github_id',
  sessions: 'hash user_id expires',
  cli_credentials: 'session_hash hash expires',
  suspended_users: 'user_id',
  github_flows: 'state_hash verifier_hash expires session_hash',
  employee_github_links: 'github_id',
  email_codes: 'email hash browser_hash expires created attempts',
  login_limits: 'bucket count',
  collections: 'name repository repository_id revision published',
  articles: 'collection slug title summary html format',
  publish_runs: 'jwt_id expires',
  publish_repositories: 'id repository',
  mcp_grants:
    'flow_id credential_hash session_hash client_hash resource redirect_uri code_challenge expires scopes',
  oauth_app_registrations:
    'client_id client_hash owner_id name redirect_uris scopes scope_revision',
  oauth_consumed_flows: 'id expires',
}
const batchSize = 100

async function copyRows(client, source, table, fields, selection) {
  const rows = source.prepare(selection)
  rows.setReadBigInts(true)
  const columns = fields.split(' ')
  let count = 0
  let batch = []
  async function flush() {
    if (!batch.length) return
    const values = batch.flatMap((row) => columns.map((column) => row[column]))
    const placeholders = batch.map(
      (_, index) =>
        `(${columns.map((_, col) => `$${index * columns.length + col + 1}`).join(', ')})`,
    )
    const result = await client.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders.join(', ')}`,
      values,
    )
    if (result.rowCount !== batch.length) throw new Error(`Import count mismatch: ${table}`)
    count += result.rowCount
    batch = []
  }
  for (const row of rows.iterate()) {
    batch.push(row)
    if (batch.length === batchSize) await flush()
  }
  await flush()
  return count
}

export async function importSqlite(pool, path, { allowAlreadyImported = false } = {}) {
  if (!(await lstat(path)).isFile()) throw new Error('SQLite backup must be a regular file.')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = await lstat(path + suffix).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (sidecar) throw new Error('Use a standalone SQLite backup, not a live database file.')
  }
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  const sha256 = digest.digest('hex')
  if (allowAlreadyImported) {
    const existing = await checkDatabase(pool).catch((error) => {
      if (error.code !== '42P01') throw error // no Portal schema yet
    })
    if (existing) {
      if (existing.sqlite_backup_sha256 !== sha256)
        throw new Error('Target was not imported from this SQLite backup.')
      return { sha256, reused: true }
    }
  }

  using source = new DatabaseSync(path, { readOnly: true })
  source.exec('BEGIN')
  if (
    source
      .prepare('PRAGMA quick_check')
      .all()
      .some((row) => row.quick_check !== 'ok')
  )
    throw new Error('SQLite backup failed quick_check.')
  if (source.prepare('PRAGMA foreign_key_check').get())
    throw new Error('SQLite backup contains foreign key violations.')

  const hasTable = (table) =>
    Boolean(source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
  for (const table of ['users', 'sessions', 'collections', 'articles', 'publish_runs']) {
    if (!hasTable(table)) throw new Error(`Not a Portal SQLite backup: missing ${table}.`)
  }

  const counts = {}
  await initializeDatabase(pool, sha256, async (client) => {
    for (const [table, fields] of Object.entries(tables)) {
      const columns = fields.split(' ').join(', ')
      if (table === 'oauth_app_registrations' && hasTable('oauth_apps')) {
        // Legacy single-scope registrations are still valid. Keep their original
        // list order, and fail on conflicts instead of choosing one silently.
        counts[table] = await copyRows(
          client,
          source,
          table,
          fields,
          `
          SELECT client_id, client_hash, owner_id, name, redirect_uris, scope AS scopes,
            0 AS scope_revision FROM oauth_apps ORDER BY rowid
        `,
        )
      }
      if (!hasTable(table)) continue
      if (
        table === 'mcp_grants' &&
        !source
          .prepare('PRAGMA table_info(mcp_grants)')
          .all()
          .some(({ name }) => name === 'scopes')
      )
        continue
      const tail =
        table === 'mcp_grants'
          ? 'WHERE scopes IS NOT NULL'
          : table === 'oauth_app_registrations'
            ? 'ORDER BY rowid'
            : ''
      counts[table] =
        (counts[table] ?? 0) +
        (await copyRows(client, source, table, fields, `SELECT ${columns} FROM ${table} ${tail}`))
    }
    // Reset the bigint identity without rounding or reusing any imported ID.
    await client.query(`SELECT setval(pg_get_serial_sequence('users', 'id'),
      greatest(coalesce(max(id), 1), 1), coalesce(max(id) >= 1, false)) FROM users`)
  })
  return { sha256, counts }
}
