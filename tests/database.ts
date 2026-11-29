import { randomUUID } from 'node:crypto'
import { createPool, initializeDatabase } from '../src/server/database.mjs'
import { closeDocumentCache } from '../src/server/cache'
import { closeStore, openStore } from '../src/server/store'

// Never use DATABASE_URL as the test target. Only our randomly named schema
// will be created and dropped in the explicitly supplied test database.
export async function testDatabase({ empty = false } = {}) {
  const target = process.env.TEST_DATABASE_URL
  if (!target) throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database.')
  const schema = 'portal_test_' + randomUUID().replaceAll('-', '')
  const url = new URL(target)
  url.searchParams.set('options', `-c search_path=${schema}`)
  const admin = createPool(target)
  const pool = createPool(url.href)
  const db = openStore(url.href)
  const original = process.env.DATABASE_URL
  async function dispose() {
    try {
      await closeStore()
      closeDocumentCache()
      if (original === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = original
      await db.close()
      await pool.end()
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    } finally {
      await admin.end()
    }
  }
  try {
    await admin.query(`CREATE SCHEMA ${schema}`)
    if (!empty) await initializeDatabase(pool)
    process.env.DATABASE_URL = url.href
  } catch (error) {
    await dispose()
    throw error
  }
  return { db, pool, [Symbol.asyncDispose]: dispose }
}
