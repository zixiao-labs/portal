import type { Pool, QueryResultRow } from 'pg'
import { cachedDocument } from './cache'
import { createPool, writeTransaction } from './database.mjs'

export type User = { id: string; email: string; employee: number; github_id: string | null }
export type Article = { slug: string; title: string; summary: string; html: string; format: string }
export type Collection = {
  name: string
  repository: string
  revision: string
  published: number
}
export type DocumentPage = Article & { collection: string; repository: string; published: number }
export type DocumentEntry = Omit<DocumentPage, 'repository' | 'published' | 'html'>

export class Database {
  constructor(private readonly connection: Pick<Pool, 'query'>) {}

  query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) {
    return this.connection.query<T>(sql, values)
  }

  async all<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) {
    return (await this.query<T>(sql, values)).rows
  }

  async one<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) {
    return (await this.all<T>(sql, values))[0] as T | undefined
  }
}

export class Store extends Database {
  constructor(private readonly pool: Pool) {
    super(pool)
  }

  transaction<T>(operation: (db: Database) => Promise<T>) {
    return writeTransaction(this.pool, (client) => operation(new Database(client)))
  }

  close() {
    return this.pool.end()
  }
}

let current: Store | undefined
export const validUserId = (id: string) =>
  /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n

export function store() {
  return (current ??= openStore())
}

export function openStore(url?: string) {
  return new Store(createPool(url))
}

export async function closeStore() {
  const db = current
  current = undefined
  await db?.close()
}

// PostgreSQL owns cache validity, even across Redis outages and multiple app
// processes. Publishing changes this key in the same transaction as content.
async function documents<T>(db: Database, key: string, load: () => Promise<T>) {
  if (!process.env.REDIS_URL) return load()
  const version = await db.one<{ document_version: string }>(
    'SELECT document_version FROM portal_database WHERE singleton',
  )
  return version ? cachedDocument(version.document_version, key, load) : load()
}

const articleColumns = 'collection, slug, title, summary, format'
const collectionColumns = 'name, repository, revision, published::float8 AS published'

export function listDocuments(db = store()) {
  return documents(db, 'catalog', async () => {
    // One statement gives both lists the same PostgreSQL snapshot.
    const index = await db.one<{ collections: Collection[]; articles: DocumentEntry[] }>(`
      SELECT
        COALESCE((SELECT jsonb_agg(c ORDER BY c.name) FROM
          (SELECT ${collectionColumns} FROM collections) c), '[]') AS collections,
        COALESCE((SELECT jsonb_agg(a ORDER BY a.collection, a.slug) FROM
          (SELECT ${articleColumns} FROM articles) a), '[]') AS articles
    `)
    return index!
  })
}

export function searchDocuments(
  query: string,
  collection: string | undefined,
  offset: number,
  db = store(),
) {
  return db.all<DocumentEntry>(
    `SELECT ${articleColumns} FROM articles
    WHERE ($1::text IS NULL OR collection=$1) AND (
      $2='' OR strpos(lower(title), $2)>0 OR strpos(lower(summary), $2)>0 OR strpos(lower(slug), $2)>0
    ) ORDER BY collection, slug LIMIT 21 OFFSET $3`,
    [collection ?? null, query.toLowerCase(), offset],
  )
}

export function findCollection(name: string, db = store()) {
  return documents(db, `collection:${name}`, async () => {
    const snapshot = await db.one<Collection & { articles: DocumentEntry[] }>(
      `SELECT ${collectionColumns}, COALESCE((
        SELECT jsonb_agg(a ORDER BY a.slug)
        FROM (SELECT ${articleColumns} FROM articles WHERE collection=$1) a
      ), '[]') AS articles
      FROM collections WHERE name=$1`,
      [name],
    )
    if (!snapshot) return
    const { articles, ...collection } = snapshot
    return { collection, articles }
  })
}

export function findDocument(collection: string, slug: string, db = store()) {
  return documents(db, `article:${collection}:${slug}`, () =>
    db.one<DocumentPage>(
      `SELECT articles.*, repository, published::float8 AS published FROM articles JOIN collections
       ON articles.collection=collections.name WHERE collection=$1 AND slug=$2`,
      [collection, slug],
    ),
  )
}

export async function canPublish(id: string, repository: string, db: Database = store()) {
  return Boolean(
    await db.one('SELECT 1 FROM publish_repositories WHERE id=$1 AND repository=$2', [
      id,
      repository,
    ]),
  )
}
