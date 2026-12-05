import { createHmac } from 'node:crypto'
import { jwtVerify, SignJWT } from 'jose'
import { config } from './config'
import { cookie, cookieName, hash, HttpError, opaque, setCookie } from './http'
import { store, validUserId, type Database, type User } from './store'

const age = 7 * 86400
const algorithm = 'HS256'
const type = 'portal-session+jwt'
const audience = 'portal-web'
const now = () => Math.floor(Date.now() / 1000)
const signingKey = (secret: string) => createHmac('sha256', secret).update(type).digest()

function sessionCookie(request: Request, origin: string) {
  return cookie(request, cookieName(origin, 'session'))
}

export function activeSession(tokenHash: string, userId: string, db: Database = store()) {
  return db.one<User>(
    `SELECT users.* FROM users JOIN sessions ON sessions.user_id=users.id
      WHERE sessions.hash=$1 AND sessions.expires>$2 AND users.id=$3
        AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=users.id)`,
    [tokenHash, now(), userId],
  )
}

export async function session(request: Request) {
  const { origin, secret } = config()
  const token = sessionCookie(request, origin)
  if (!token || token.length > 1024) return
  let subject
  let byEmail
  let issuedAt
  try {
    const { payload } = await jwtVerify(token, signingKey(secret), {
      algorithms: [algorithm],
      issuer: origin,
      audience,
      typ: type,
      maxTokenAge: age,
      requiredClaims: ['sub', 'exp', 'jti'],
    })
    subject = payload.sub
    byEmail = payload.auth_method === 'email'
    issuedAt = payload.iat
  } catch {
    return
  }
  if (!subject || !validUserId(subject) || typeof issuedAt !== 'number') return
  const tokenHash = hash(token)
  const user = await activeSession(tokenHash, subject)
  if (user) return { tokenHash, user, byEmail, issuedAt }
}

export async function removeSession(request: Request) {
  const { origin } = config()
  const token = sessionCookie(request, origin)
  if (token)
    await store().transaction((tx) => tx.query('DELETE FROM sessions WHERE hash=$1', [hash(token)]))
  return setCookie(origin, cookieName(origin, 'session'), '', 0)
}

export async function newSession(
  request: Request,
  user: User,
  method: 'email' | 'github' | 'passkey',
  transaction?: Database,
) {
  const { origin, secret } = config()
  const time = now()
  const expires = time + age
  const token = await new SignJWT({ auth_method: method })
    .setProtectedHeader({ alg: algorithm, typ: type })
    .setIssuer(origin)
    .setAudience(audience)
    .setSubject(String(user.id))
    .setJti(opaque())
    .setIssuedAt(time)
    .setExpirationTime(expires)
    .sign(signingKey(secret))

  const persist = async (tx: Database) => {
    if (await tx.one('SELECT 1 FROM suspended_users WHERE user_id=$1', [user.id]))
      throw new HttpError(403, '此账户已停用，请联系管理员。')
    const previous = sessionCookie(request, origin)
    if (previous) await tx.query('DELETE FROM sessions WHERE hash=$1', [hash(previous)])
    await tx.query('DELETE FROM sessions WHERE expires <= $1', [time])
    await tx.query('INSERT INTO sessions VALUES ($1, $2, $3)', [hash(token), user.id, expires])
  }
  if (transaction) await persist(transaction)
  else await store().transaction(persist)
  return setCookie(origin, cookieName(origin, 'session'), token, age)
}
