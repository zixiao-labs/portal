import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { passkeyNameLimit, type PasskeyInfo } from '../passkey-info'
import { config } from './config'
import { cookie, cookieName, hash, HttpError, json, opaque, readJson, setCookie } from './http'
import { activeSession, newSession, session } from './session'
import { store, validUserId, type Database, type User } from './store'

const flowAge = 300
const recentAge = 600
const maxPasskeys = 10
const browserPattern = /^[A-Za-z0-9_-]{43}$/
const credentialPattern = /^[A-Za-z0-9_-]{1,1364}$/
const now = () => Math.floor(Date.now() / 1000)
type Current = NonNullable<Awaited<ReturnType<typeof session>>>

async function signedIn(request: Request) {
  const current = await session(request)
  if (!current) throw new HttpError(401, '请先登录。')
  return current
}

function requireRecent(current: Current) {
  if (current.issuedAt <= now() - recentAge)
    throw new HttpError(403, '请退出并重新登录，再管理通行密钥。')
}

async function confirmSession(current: Current, tx: Database) {
  requireRecent(current)
  if (!(await activeSession(current.tokenHash, current.user.id, tx)))
    throw new HttpError(401, '登录已失效，请重新登录。')
}

function roomForPasskey(count: number) {
  if (count >= maxPasskeys)
    throw new HttpError(409, '最多可绑定 10 个通行密钥。请先移除不再使用的密钥。')
}

function listPasskeys(userId: string, db: Database = store()) {
  return db.all<PasskeyInfo>(
    'SELECT id, name, created::float8 FROM passkeys WHERE user_id=$1 ORDER BY id DESC',
    [userId],
  )
}

export async function passkeysApi(request: Request) {
  const current = await signedIn(request)
  if (request.method === 'GET') return json(await listPasskeys(current.user.id))
  if (request.method !== 'DELETE') throw new HttpError(405, '不支持此请求方式。')
  const { id } = await readJson(request, 1024)
  if (typeof id !== 'string' || !validUserId(id)) throw new HttpError(400, '无效的通行密钥。')

  return json(
    await store().transaction(async (tx) => {
      await confirmSession(current, tx)
      const result = await tx.query('DELETE FROM passkeys WHERE id=$1 AND user_id=$2', [
        id,
        current.user.id,
      ])
      if (!result.rowCount) throw new HttpError(404, '未找到通行密钥。')
      return listPasskeys(current.user.id, tx)
    }),
  )
}

function relyingParty(register: boolean) {
  const { origin } = config()
  return {
    origin,
    rpID: new URL(origin).hostname,
    cookieKey: cookieName(origin, register ? 'passkey_register' : 'passkey_login'),
  }
}

export async function passkeyOptions(request: Request, register: boolean) {
  const { origin, rpID, cookieKey } = relyingParty(register)
  const current = register ? await signedIn(request) : undefined
  const previous = cookie(request, cookieKey) ?? ''
  const browser = opaque()
  const options = await store().transaction(async (tx) => {
    const time = now()
    let options
    if (current) {
      await confirmSession(current, tx)
      const user = await tx.one<{ passkey_handle: string }>(
        'SELECT passkey_handle FROM users WHERE id=$1',
        [current.user.id],
      )
      const existing = await tx.all<{ id: string; transports: string[] | null }>(
        'SELECT credential_id AS id, transports FROM passkeys WHERE user_id=$1',
        [current.user.id],
      )
      roomForPasskey(existing.length)
      options = await generateRegistrationOptions({
        rpName: 'Zixiao Laboratories',
        rpID,
        userName: current.user.email,
        userDisplayName: current.user.email,
        userID: Buffer.from(user!.passkey_handle),
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: existing.map(({ id, transports }) => ({
          id,
          transports: transports ?? undefined,
        })),
      })
    } else {
      // Discoverable credentials let the authenticator choose an account, without an email lookup.
      options = await generateAuthenticationOptions({ rpID, userVerification: 'required' })
    }
    await tx.query('DELETE FROM passkey_flows WHERE expires<=$1', [time])
    if (browserPattern.test(previous))
      await tx.query('DELETE FROM passkey_flows WHERE browser_hash=$1', [hash(previous)])
    await tx.query(
      'INSERT INTO passkey_flows (browser_hash, challenge, expires, session_hash) VALUES ($1, $2, $3, $4)',
      [hash(browser), options.challenge, time + flowAge, current?.tokenHash ?? null],
    )
    return options
  })
  return json(options, 200, [setCookie(origin, cookieKey, browser, flowAge)])
}

function verificationFailed() {
  return new HttpError(400, '无法验证通行密钥。请重试，或使用其他登录方式。')
}

async function verify<T>(operation: () => Promise<{ verified: boolean } & T>) {
  try {
    const result = await operation()
    if (result.verified) return result
  } catch {
    // Don't expose authenticator details, credential existence or signature errors.
  }
  throw verificationFailed()
}

export async function passkeyVerify(request: Request, register: boolean) {
  const { origin, rpID, cookieKey } = relyingParty(register)
  const current = register ? await signedIn(request) : undefined
  if (current) requireRecent(current)
  const body = await readJson(request, 32 * 1024)
  const browser = cookie(request, cookieKey) ?? ''
  if (!browserPattern.test(browser)) throw verificationFailed()
  // Commit consumption even if verification fails. A concurrent attempt cannot reuse the challenge.
  const flow = await store().transaction((tx) =>
    tx.one<{ challenge: string }>(
      `DELETE FROM passkey_flows WHERE browser_hash=$1 AND expires>$2
        AND session_hash IS NOT DISTINCT FROM $3 RETURNING challenge`,
      [hash(browser), now(), current?.tokenHash ?? null],
    ),
  )
  if (!flow) throw verificationFailed()

  const clear = setCookie(origin, cookieKey, '', 0)
  const expected = {
    expectedChallenge: flow.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  }
  if (current) {
    if (
      typeof body.name !== 'string' ||
      body.name.length > passkeyNameLimit ||
      body.name.includes('\0')
    )
      throw new HttpError(400, '无效的通行密钥名称。')
    const name = body.name.trim() || '通行密钥'
    const result = await verify(() =>
      verifyRegistrationResponse({
        ...expected,
        response: body.credential as RegistrationResponseJSON,
      }),
    )
    if (!result.registrationInfo) throw verificationFailed()
    const { credential } = result.registrationInfo
    return json(
      await store().transaction(async (tx) => {
        await confirmSession(current, tx)
        roomForPasskey((await listPasskeys(current.user.id, tx)).length)
        const inserted = await tx.query(
          `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, name, created)
            VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (credential_id) DO NOTHING`,
          [
            current.user.id,
            credential.id,
            Buffer.from(credential.publicKey),
            credential.counter,
            credential.transports ?? null,
            name,
            now(),
          ],
        )
        if (!inserted.rowCount) throw new HttpError(409, '此通行密钥已绑定，无法重复添加。')
        return listPasskeys(current.user.id, tx)
      }),
      200,
      [clear],
    )
  }

  const response = body.credential as AuthenticationResponseJSON | undefined
  if (typeof response?.id !== 'string' || !credentialPattern.test(response.id))
    throw verificationFailed()
  const passkey = await store().one<
    User & { key_id: string; public_key: Buffer; counter: string; passkey_handle: string }
  >(
    `SELECT users.*, passkeys.id AS key_id, public_key, counter
      FROM passkeys JOIN users ON users.id=passkeys.user_id WHERE credential_id=$1`,
    [response.id],
  )
  if (
    !passkey ||
    response.response?.userHandle !== Buffer.from(passkey.passkey_handle).toString('base64url')
  )
    throw verificationFailed()
  const { authenticationInfo } = await verify(() =>
    verifyAuthenticationResponse({
      ...expected,
      response,
      credential: {
        id: response.id,
        publicKey: new Uint8Array(passkey.public_key),
        counter: Number(passkey.counter),
      },
    }),
  )
  const issued = await store().transaction(async (tx) => {
    // Refuse a credential revoked or advanced while signature verification was running.
    const updated = await tx.query('UPDATE passkeys SET counter=$1 WHERE id=$2 AND counter=$3', [
      authenticationInfo.newCounter,
      passkey.key_id,
      passkey.counter,
    ])
    if (!updated.rowCount) throw verificationFailed()
    return newSession(request, passkey, 'passkey', tx)
  })
  return json({ ok: true }, 200, [issued, clear])
}
