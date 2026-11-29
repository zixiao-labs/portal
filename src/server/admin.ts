import { createHmac } from 'node:crypto'
import type { AccountInfo } from '../account-info'
import { adminEmails, validNumericId } from '../deployment.mjs'
import { config } from './config'
import { HttpError, json, opaque, readJson } from './http'
import { registerRepository, unregisterRepository } from './repositories'
import { activeSession, session } from './session'
import { store, validUserId, type Database, type User } from './store'

type Session = NonNullable<Awaited<ReturnType<typeof session>>>

export function isConfiguredAdmin(user: Pick<User, 'email' | 'employee'>) {
  return Boolean(user.employee) && adminEmails(process.env.PORTAL_ADMIN_EMAILS).has(user.email)
}

export function adminAccess(current: Session): AccountInfo['adminAccess'] {
  if (isConfiguredAdmin(current.user)) return current.byEmail ? 'granted' : 'email-required'
}

const cliTokenAge = 30 * 60
const now = () => Math.floor(Date.now() / 1000)
const cliHash = (token: string) => createHmac('sha256', config().secret).update(token).digest('hex')

type Write = (operation: (db: Database) => Promise<unknown>) => Promise<Response>

function guardedWrite(actor: (db: Database) => Promise<User | undefined>): Write {
  return async (operation) =>
    json(
      await store().transaction(async (tx) => {
        const user = await actor(tx)
        if (!user || !isConfiguredAdmin(user)) throw new HttpError(403, '管理会话已失效。')
        return (await operation(tx)) ?? { ok: true }
      }),
    )
}

async function userApi(request: Request, path: string, write: Write) {
  const db = store()
  const { method } = request
  if (path === '/users' && method === 'GET') {
    const search = new URL(request.url).searchParams
    const query = (search.get('q') ?? '').trim().toLowerCase()
    const after = search.get('after')
    if (query.length > 254 || query.includes('\0') || (after !== null && !validUserId(after)))
      throw new HttpError(400, '搜索条件无效。')
    const users = await db.all<User & { suspended: string | null }>(
      `SELECT users.*, suspended_users.user_id AS suspended
        FROM users LEFT JOIN suspended_users ON suspended_users.user_id=users.id
        WHERE users.id>$1 AND strpos(users.email, $2) > 0 ORDER BY users.id LIMIT 51`,
      [after ?? '0', query],
    )
    return json({
      users: users.slice(0, 50).map((user) => ({
        id: user.id,
        email: user.email,
        employee: Boolean(user.employee),
        github: Boolean(user.github_id),
        suspended: Boolean(user.suspended),
        admin: isConfiguredAdmin(user),
      })),
      next: users.length === 51 ? users[49].id : null,
    })
  }

  const target =
    method === 'POST' &&
    /^\/users\/([1-9][0-9]{0,19})\/(suspend|restore|revoke-sessions)$/.exec(path)
  if (target) {
    const [, id, action] = target
    if (!validUserId(id)) throw new HttpError(404, '未找到用户。')
    return write(async (tx) => {
      const user = await tx.one<User>('SELECT * FROM users WHERE id=$1', [id])
      if (!user) throw new HttpError(404, '未找到用户。')
      if (isConfiguredAdmin(user))
        throw new HttpError(409, '请先在部署配置中移除该账户的管理员权限。')
      if (action === 'restore') {
        await tx.query('DELETE FROM suspended_users WHERE user_id=$1', [id])
      } else {
        if (action === 'suspend') {
          await tx.query('INSERT INTO suspended_users VALUES ($1) ON CONFLICT DO NOTHING', [id])
          await tx.query('DELETE FROM email_codes WHERE email=$1', [user.email])
        }
        await tx.query('DELETE FROM sessions WHERE user_id=$1', [id])
      }
    })
  }
  throw new HttpError(404, '未找到接口。')
}

// These routes never consult a browser cookie or accept a GitHub credential.
export async function cliApi(request: Request, path: string) {
  const token = request.headers
    .get('authorization')
    ?.match(/^Bearer (zxc_[A-Za-z0-9_-]{43})$/i)?.[1]
  if (!token) throw new HttpError(401, '需要有效的门户 CLI Token。')
  const hash = cliHash(token)
  const actor = (db: Database) =>
    db.one<User>(
      `SELECT users.* FROM cli_credentials
      JOIN sessions ON sessions.hash=cli_credentials.session_hash
      JOIN users ON users.id=sessions.user_id
      WHERE cli_credentials.hash=$1 AND cli_credentials.expires>$2 AND sessions.expires>$2
        AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=users.id)`,
      [hash, now()],
    )
  const current = await actor(store())
  if (!current) throw new HttpError(401, 'CLI Token 已失效。')
  if (!isConfiguredAdmin(current)) throw new HttpError(403, '当前账户没有管理权限。')
  const write = guardedWrite(actor)
  if (path === '/api/cli/token' && request.method === 'DELETE') {
    return write(async (tx) => {
      await tx.query('DELETE FROM cli_credentials WHERE hash=$1', [hash])
    })
  }
  return userApi(request, path.slice('/api/cli'.length), write)
}

export async function adminApi(request: Request, path: string) {
  const current = await session(request)
  if (!current) throw new HttpError(401, '请先登录。')
  const access = adminAccess(current)
  if (access === 'email-required') throw new HttpError(403, '请先使用工作邮箱验证码验证身份。')
  if (access !== 'granted') throw new HttpError(403, '当前账户没有管理权限。')

  const db = store()
  const write = guardedWrite((tx) => activeSession(current.tokenHash, current.user.id, tx))
  const { method } = request

  if (path === '/api/admin/cli-token' && method === 'POST') {
    return write(async (tx) => {
      const token = `zxc_${opaque()}`
      const expires = now() + cliTokenAge
      await tx.query(
        `INSERT INTO cli_credentials (session_hash, hash, expires) VALUES ($1, $2, $3)
        ON CONFLICT(session_hash) DO UPDATE SET hash=excluded.hash, expires=excluded.expires`,
        [current.tokenHash, cliHash(token), expires],
      )
      return { token, expiresAt: new Date(expires * 1000).toISOString() }
    })
  }
  if (path === '/api/admin/cli-token' && method === 'DELETE') {
    return write(async (tx) => {
      await tx.query('DELETE FROM cli_credentials WHERE session_hash=$1', [current.tokenHash])
    })
  }
  if (path === '/api/admin/users' || path.startsWith('/api/admin/users/'))
    return userApi(request, path.slice('/api/admin'.length), write)

  if (path === '/api/admin/repositories' && method === 'GET') {
    return json({
      repositories: await db.all(
        'SELECT id, repository FROM publish_repositories ORDER BY repository',
      ),
    })
  }
  if (path === '/api/admin/repositories' && method === 'POST') {
    const body = await readJson(request, 4096)
    return write(async (tx) => {
      await registerRepository(tx, body)
    })
  }

  const repositoryId = method === 'DELETE' && /^\/api\/admin\/repositories\/(\d+)$/.exec(path)?.[1]
  if (validNumericId(repositoryId)) {
    return write(async (tx) => {
      await unregisterRepository(tx, repositoryId)
    })
  }
  throw new HttpError(404, '未找到接口。')
}
