import { createClient } from '@redis/client'

const ttlSeconds = 300
const deadlineMs = 100
const maxPayloadBytes = 1024 * 1024
let connection: ReturnType<typeof createClient<{}, {}, {}, 3, {}>> | undefined

function cache() {
  if (!process.env.REDIS_URL) return
  if (!connection) {
    let client
    try {
      client = createClient({
        url: process.env.REDIS_URL,
        disableOfflineQueue: true,
        commandsQueueMaxLength: 128,
        socket: { connectTimeout: 1000, socketTimeout: 5000 },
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

// AbortSignal only cancels commands not yet written to the socket. Also bound
// how long the request waits for replies from an unresponsive Redis server.
async function attempt<T>(operation: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve(undefined)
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
  const raw = await attempt((signal) => client.withAbortSignal(signal).get(redisKey))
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
      void attempt((signal) =>
        client
          .withAbortSignal(signal)
          .set(redisKey, payload, { expiration: { type: 'EX', value: ttlSeconds } }),
      )
  }
  return result
}

export function closeDocumentCache() {
  if (connection?.isOpen) connection.destroy()
  connection = undefined
}
