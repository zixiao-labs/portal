import { afterEach, beforeEach, expect, test, vi } from '@lightning-js/lightning'
import { passkeyLoginPath, passkeysPath } from '../../src/passkey-info'
import { api } from '../../src/server/api'
import { hash } from '../../src/server/http'
import { newSession } from '../../src/server/session'
import type { User } from '../../src/server/store'
import { testDatabase } from '../database'

const origin = 'http://localhost:3000'
const browserCookie = (response: Response) => response.headers.getSetCookie()[0].split(';')[0]

beforeEach(() => {
  vi.stubEnv('PORTAL_ORIGIN', origin)
  vi.stubEnv('PORTAL_RUNTIME_MODE', 'test')
})
afterEach(() => {
  vi.unstubAllEnvs()
})

function request(path: string, method: string, cookie = '', body?: object, requestOrigin = origin) {
  return api(
    new Request(origin + path, {
      method,
      headers: { origin: requestOrigin, cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    path,
  )
}

test('passkey APIs bind short-lived registration to a recent session and isolate owners', async () => {
  await using target = await testDatabase()
  const { db } = target
  const users = await db.all<User>(
    `INSERT INTO users (email, employee, github_id)
     VALUES ('one@example.org', 0, '1'), ('two@zixiaolabs.com', 1, NULL)
     RETURNING id, email, employee, github_id`,
  )
  const [one, two] = users
  const signIn = (user: User) => newSession(new Request(origin), user, 'github')
  const first = (await signIn(one)).split(';')[0]
  const otherSessionOfFirst = (await signIn(one)).split(';')[0]
  const second = (await signIn(two)).split(';')[0]
  const old = Date.now() - 11 * 60_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(old)
  let stale
  try {
    stale = (await signIn(one)).split(';')[0]
  } finally {
    clock.mockRestore()
  }
  const options = `${passkeysPath}/options`
  const verify = `${passkeysPath}/verify`
  expect((await request(passkeysPath, 'GET')).status).toBe(401)
  expect((await request(options, 'POST')).status).toBe(401)
  expect((await request(options, 'POST', stale)).status).toBe(403)
  expect((await request(options, 'POST', first, undefined, 'https://other.example')).status).toBe(
    403,
  )
  const start = await request(options, 'POST', first)
  expect(start.status).toBe(200)
  expect(await start.json()).toMatchObject({
    rp: { id: 'localhost' },
    user: { name: one.email, id: expect.any(String) },
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  })
  const proof = browserCookie(start)
  const payload = { name: '', credential: {} }
  expect((await request(verify, 'POST', proof, payload)).status).toBe(401)
  for (const login of [otherSessionOfFirst, second]) {
    expect((await request(verify, 'POST', `${proof}; ${login}`, payload)).status).toBe(400)
  }
  const stored = await db.one('SELECT session_hash FROM passkey_flows')
  expect(stored?.session_hash).toBe(hash(first.split('=')[1]))
  await request('/api/auth/logout', 'POST', first)
  expect(await db.one('SELECT browser_hash FROM passkey_flows')).toBeUndefined()
  expect((await request(verify, 'POST', `${proof}; ${first}`, payload)).status).toBe(401)

  const key = await db.one<{ id: string }>(
    `INSERT INTO passkeys (user_id, credential_id, public_key, counter, name, created)
      VALUES ($1, 'key', $2, 0, 'My key', 100) RETURNING id`,
    [one.id, Buffer.from([1])],
  )
  const id = key!.id
  expect(await (await request(passkeysPath, 'GET', otherSessionOfFirst)).json()).toEqual([
    { id, name: 'My key', created: 100 },
  ])
  expect(await (await request(passkeysPath, 'GET', second)).json()).toEqual([])
  expect((await request(passkeysPath, 'DELETE', second, { id })).status).toBe(404)
  expect((await request(passkeysPath, 'DELETE', stale, { id })).status).toBe(403)
  const removed = await request(passkeysPath, 'DELETE', otherSessionOfFirst, { id })
  expect(removed.status).toBe(200)
  expect(await removed.json()).toEqual([])
})

test('sign-in challenges are browser-bound, expiring and consumed even when verification fails', async () => {
  await using target = await testDatabase()
  const { db } = target
  const options = `${passkeyLoginPath}/options`
  const verify = `${passkeyLoginPath}/verify`
  const first = await request(options, 'POST')
  expect(first.status).toBe(200)
  const details = await first.json()
  expect(details).toMatchObject({ rpId: 'localhost', userVerification: 'required' })
  expect(details.allowCredentials ?? []).toEqual([])
  const proof = browserCookie(first)
  expect(first.headers.getSetCookie()[0]).toContain('HttpOnly; SameSite=Lax')
  const body = { credential: { id: 'unknown' } }
  const missing = await request(verify, 'POST', '', body)
  expect(missing.status).toBe(400)
  expect(await db.one('SELECT challenge FROM passkey_flows')).toEqual({
    challenge: details.challenge,
  })
  expect((await request(verify, 'POST', proof, body)).status).toBe(400)
  expect(await db.one('SELECT challenge FROM passkey_flows')).toBeUndefined()
  expect((await request(verify, 'POST', proof, body)).status).toBe(400)
  const second = browserCookie(await request(options, 'POST'))
  await db.query('UPDATE passkey_flows SET expires=0')
  expect((await request(verify, 'POST', second, body)).status).toBe(400)
  await request(options, 'POST', second)
  expect(await db.all('SELECT challenge FROM passkey_flows')).toHaveLength(1)
  expect(await db.all('SELECT hash FROM sessions')).toEqual([])
})
