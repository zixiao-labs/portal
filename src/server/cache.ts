import { createClient } from '@redis/client'

const ttlSeconds = 300
const deadlineMs = 100
const maxPayloadBytes = 1024 * 1024
type CacheClient = ReturnType<typeof createClient<{}, {}, {}, 3, {}>>
let connection: CacheClient | undefined

function cache() {
  if (!process.env.REDIS_URL) return
  if (!connection) {
    let client
    try {
      client = createClient({
        url: process.env.REDIS_URL,
        disableOfflineQueue: true,
        commandsQueueMaxLength: 128,
        socket: { connectTimeout: 1000 },
      })
    } catch {
      return
    }
    // The client reconnects in the background; transient failures never block PostgreSQL reads.
    client.on('error', () => {})
    connection = client
    void client.connect().catch(() => {
      if (connection === client) connection = undefined
    })
  }
  return connection.isReady ? connection : undefined
}

// Bound the command itself not the idle socket. If an already sent command
// stalls, discard the connection so it cannot accumulate unanswered commands.
async function attempt<T>(client: CacheClient, operation: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(undefined)
          if (connection === client) closeDocumentCache()
        }, deadlineMs)
      }),
    ])
  } catch {
    return
  } finally {
    clearTimeout(timer)
  }
}

export async function cachedDocument<T>(version: string, key: string, load: () => Promise<T>) {
  const client = cache()
  if (!client) return load()
  const redisKey = `portal:docs:v1:${version}:${key}`
  const raw = await attempt(client, () => client.get(redisKey))
  if (raw && Buffer.byteLength(raw) <= maxPayloadBytes) {
    try {
      return JSON.parse(raw) as T
    } catch {
      // Treat malformed cache entries as misses.
    }
  }
  const result = await load()
  if (result !== undefined) {
    const payload = JSON.stringify(result)
    if (Buffer.byteLength(payload) <= maxPayloadBytes)
      void attempt(client, () =>
        client.set(redisKey, payload, { expiration: { type: 'EX', value: ttlSeconds } }),
      )
  }
  return result
}

export function closeDocumentCache() {
  const client = connection
  connection = undefined
  if (client?.isOpen) client.destroy()
}
