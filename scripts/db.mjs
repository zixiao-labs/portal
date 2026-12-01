import {
  checkDatabase,
  createPool,
  initializeDatabase,
  migrateDatabase,
} from '../src/server/database.mjs'

const [command, path, ...rest] = process.argv.slice(2)
let pool
try {
  if (
    rest.length ||
    (['setup', 'migrate', 'check', 'check-import'].includes(command)
      ? path !== undefined
      : !['import-sqlite', 'cutover'].includes(command) || !path)
  ) {
    throw new Error(
      'Usage: node scripts/db.mjs setup|migrate|check|check-import|import-sqlite <backup>|cutover <backup>',
    )
  }
  pool = createPool()
  if (command === 'setup') {
    await initializeDatabase(pool)
    console.log('Initialized empty PostgreSQL schema.')
  } else if (command === 'migrate') {
    const changed = await migrateDatabase(pool)
    console.log(
      changed
        ? 'Upgraded Portal PostgreSQL schema.'
        : 'Portal PostgreSQL schema is already current.',
    )
  } else if (command === 'check' || command === 'check-import') {
    const status = await checkDatabase(pool)
    if (command === 'check-import' && !status.sqlite_backup_sha256)
      throw new Error('Legacy SQLite volume exists, but the target has no import record.')
    console.log('Portal PostgreSQL schema is ready.')
  } else {
    const { importSqlite } = await import('./import-sqlite.mjs')
    const result = await importSqlite(pool, path, { allowAlreadyImported: command === 'cutover' })
    console.log(JSON.stringify(result))
  }
} catch (error) {
  // Driver diagnostics may contain DB credentials or data copied from SQLite.
  if (error?.code) console.error('Portal database operation failed:', error.code)
  else
    console.error(
      'Portal database operation failed:',
      error instanceof Error ? error.message : 'unknown',
    )
  process.exitCode = 1
} finally {
  await pool?.end()
}
