import { expect, test, vi } from '@lightning-js/lightning'
import { createClient } from '@redis/client'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { cachedDocument, closeDocumentCache } from '../../src/server/cache'
import { renderArticle, replaceCollection } from '../../src/server/publish'
import { findCollection, findDocument, listDocuments } from '../../src/server/store'
import { testDatabase } from '../database'

test('Redis caches only public documents and the PostgreSQL version invalidates a replaced snapshot', async () => {
  const url = process.env.TEST_REDIS_URL
  if (!url) throw new Error('Set TEST_REDIS_URL to a disposable Redis server.')
  await using database = await testDatabase()
  const { db } = database
  const redis = createClient({ url })
  redis.on('error', () => {})
  await redis.connect()
  vi.stubEnv('REDIS_URL', url)
  const keys = new Set<string>()
  const version = async () =>
    (await db.one('SELECT document_version FROM portal_database'))!.document_version as string
  try {
    await db.query('INSERT INTO publish_repositories VALUES ($1, $2)', ['1', 'zixiao-labs/cache'])
    const identity = {
      repository: 'zixiao-labs/cache',
      repositoryId: '1',
      revision: 'a'.repeat(40),
      jwtId: 'first',
      expires: Math.floor(Date.now() / 1000) + 300,
    }
    const oldPage = await renderArticle('start.md', '# First')
    await replaceCollection(identity, [oldPage], db)
    const first = await version()
    const key = `portal:docs:v1:${first}:article:cache:start`
    keys.add(key)
    for (let i = 0; i < 30 && !(await redis.exists(key)); i++) {
      expect((await findDocument('cache', 'start', db))?.title).toBe('First')
      await delay(20)
    }
    expect(await redis.ttl(key)).toBeGreaterThan(0)
    expect(await redis.ttl(key)).toBeLessThanOrEqual(300)
    const query = vi.spyOn(db, 'query')
    expect((await findDocument('cache', 'start', db))?.title).toBe('First')
    expect(query).toHaveBeenCalledTimes(1) // version lookup, not document query
    query.mockRestore()
    await redis.set(key, '{broken')
    expect((await findDocument('cache', 'start', db))?.title).toBe('First')

    const nextPage = await renderArticle('next.md', '# Next')
    await expect(
      replaceCollection({ ...identity, jwtId: 'next' }, [nextPage, nextPage], db),
    ).rejects.toThrow()
    expect(await version()).toBe(first)
    await replaceCollection({ ...identity, jwtId: 'next' }, [nextPage], db)
    const next = await version()
    expect(next).not.toBe(first)
    for (const key of ['article:cache:start', 'article:cache:next', 'catalog', 'collection:cache'])
      keys.add(`portal:docs:v1:${next}:${key}`)
    expect(await redis.exists(key)).toBe(1) // still present but no longer reachable by readers
    expect(await findDocument('cache', 'start', db)).toBeUndefined()
    expect((await findCollection('cache', db))?.articles.map(({ slug }) => slug)).toEqual(['next'])
    expect((await listDocuments(db)).articles.map(({ slug }) => slug)).toEqual(['next'])
  } finally {
    closeDocumentCache()
    await redis.del([...keys])
    redis.destroy()
    vi.unstubAllEnvs()
  }
})

test('documents remain available when Redis is unreachable', async () => {
  await using database = await testDatabase()
  const socket = createServer()
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve))
  const address = socket.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${address.port}`)
  try {
    expect(await listDocuments(database.db)).toEqual({ collections: [], articles: [] })
  } finally {
    closeDocumentCache()
    vi.unstubAllEnvs()
  }
})

test(
  'public documents still use Redis after the connection has been idle',
  { timeout: 10_000 },
  async () => {
    const url = process.env.TEST_REDIS_URL
    if (!url) throw new Error('Set TEST_REDIS_URL to a disposable Redis server.')
    const redis = createClient({ url })
    redis.on('error', () => {})
    await redis.connect()
    vi.stubEnv('REDIS_URL', url)
    const version = randomUUID()
    const key = `portal:docs:v1:${version}:catalog`
    const load = vi.fn(async () => ['public document'])
    try {
      for (let i = 0; i < 30 && !(await redis.exists(key)); i++) {
        await cachedDocument(version, 'catalog', load)
        await delay(20)
      }
      expect(await redis.exists(key)).toBe(1)
      // The production client used to close this idle connection after 5 s
      // without reconnecting, silently bypassing Redis from then on.
      await delay(5_250)
      load.mockClear()
      expect(await cachedDocument(version, 'catalog', load)).toEqual(['public document'])
      expect(load).not.toHaveBeenCalled()
    } finally {
      closeDocumentCache()
      await redis.del(key)
      redis.destroy()
      vi.unstubAllEnvs()
    }
  },
)
