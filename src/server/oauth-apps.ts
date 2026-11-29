import { z } from 'zod'
import { oauthAppsPath, oauthScopes, type OAuthApp, type OAuthScope } from '../oauth-app-info'
import { isConfiguredAdmin } from './admin'
import { isEmployeeEmail } from './auth'
import { hash, HttpError, json, opaque, readJson } from './http'
import { activeSession, session } from './session'
import { store, type Database, type User } from './store'

export const clientIdFormat = /^zxa_[A-Za-z0-9_-]{43}$/
type Actor = Pick<User, 'id' | 'employee' | 'email'>

export function employee(user: Actor) {
  return user.employee === 1 && isEmployeeEmail(user.email)
}

export function canUseOAuthScope(user: Actor, scope: OAuthScope) {
  return (
    scope === 'docs:read' || (employee(user) && (scope === 'oauth:apps' || isConfiguredAdmin(user)))
  )
}

export const oauthScopeSet = z.array(z.enum(oauthScopes)).min(1).max(oauthScopes.length)
const canonicalScopes = (scopes: OAuthScope[]) =>
  oauthScopes.filter((scope) => scopes.includes(scope))

export function parseOAuthScopes(value: string) {
  const result = oauthScopeSet.safeParse([...new Set(value.split(' '))])
  if (result.success) return canonicalScopes(result.data)
}

export const requiresWorkEmail = (scopes: OAuthScope[]) =>
  scopes.some((scope) => scope !== 'docs:read')

function requireEmployee(user: Actor | undefined): Actor {
  if (!user || !employee(user)) throw new HttpError(403, '仅员工账户可以管理 OAuth 应用。')
  return user
}

function validRedirect(value: string) {
  if (!/^https?:\/\//.test(value) || /[^\x21-\x7e]|[\\#"]/.test(value)) return false
  const url = URL.parse(value)
  return (
    url !== null &&
    !url.username &&
    !url.password &&
    (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) &&
    !['code', 'state', 'error', 'error_description'].some((key) => url.searchParams.has(key))
  )
}

export const appRegistration = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  redirectUris: z.array(z.string().max(512).refine(validRedirect)).min(1).max(5),
  scopes: oauthScopeSet.optional(),
  scope: z.enum(oauthScopes).optional(), // Legacy single-scope registration input.
})
export const appScopeUpdate = z.object({ scopes: oauthScopeSet })

export type RegisteredApp = {
  client_id: string
  client_hash: string
  owner_id: string
  name: string
  redirect_uris: string
  scopes: string
  scope_revision: number
}

async function registeredApp(db: Database, clientId: string) {
  if (!clientIdFormat.test(clientId)) return
  return db.one<RegisteredApp>('SELECT * FROM oauth_app_registrations WHERE client_id=$1', [
    clientId,
  ])
}

export function redirectUris(app: RegisteredApp): string[] {
  return JSON.parse(app.redirect_uris) as string[]
}

export function appScopes(app: RegisteredApp): OAuthScope[] {
  return app.scopes.split(' ') as OAuthScope[]
}

function canUseScopes(user: Actor, scopes: OAuthScope[]) {
  return scopes.every((scope) => canUseOAuthScope(user, scope))
}

export async function availableApp(clientHash: string, db: Database = store()) {
  const app = await db.one<RegisteredApp & Actor>(
    `SELECT a.*, u.id, u.email, u.employee FROM oauth_app_registrations a
    JOIN users u ON u.id=a.owner_id WHERE a.client_hash=$1
      AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=u.id)`,
    [clientHash],
  )
  if (app && employee(app) && canUseScopes(app, appScopes(app))) return app
}

export function appAllowsScopes(app: RegisteredApp, scopes: OAuthScope[]) {
  const allowed = appScopes(app)
  return scopes.every((scope) => allowed.includes(scope))
}

export function canAuthorizeApp(user: Actor, app: RegisteredApp, scopes: OAuthScope[]) {
  return (
    appAllowsScopes(app, scopes) &&
    canUseScopes(user, scopes) &&
    (!requiresWorkEmail(scopes) || user.id === app.owner_id)
  )
}

function describeApp(app: RegisteredApp, activeTokens = 0): OAuthApp {
  return {
    clientId: app.client_id,
    name: app.name,
    redirectUris: redirectUris(app),
    scopes: appScopes(app),
    activeTokens,
  }
}

// Call mutations inside the caller's transaction after validating its session or bearer.
export async function registerOAuthApp(db: Database, actor: Actor, input: unknown) {
  requireEmployee(actor)
  const parsed = appRegistration.safeParse(input)
  const legacy = parsed.data?.scope
  const requested = parsed.data?.scopes ?? (legacy ? [legacy] : undefined)
  if (!parsed.success || !requested || (legacy && parsed.data.scopes))
    throw new HttpError(
      400,
      '请填写有效的应用名称、权限和回调地址（1 至 5 个 HTTPS 或本地回环地址）。',
    )
  const { name, redirectUris: uris } = parsed.data
  const scopes = canonicalScopes(requested)
  if (!canUseScopes(actor, scopes)) throw new HttpError(403, '当前账户不能注册其中的某项权限。')
  const total = await db.one<{ total: number }>(
    'SELECT count(*)::int AS total FROM oauth_app_registrations WHERE owner_id=$1',
    [actor.id],
  )
  if (total!.total >= 20)
    throw new HttpError(409, '已达到 20 个 OAuth 应用的上限，请先取消不再使用的注册。')
  const clientId = `zxa_${opaque()}`
  const app = await db.one<RegisteredApp>(
    `INSERT INTO oauth_app_registrations (client_id, client_hash, owner_id, name, redirect_uris, scopes)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [
      clientId,
      hash(clientId),
      actor.id,
      name,
      JSON.stringify([...new Set(uris)]),
      scopes.join(' '),
    ],
  )
  return describeApp(app!)
}

export async function listOAuthApps(actor: Actor) {
  requireEmployee(actor)
  const time = Math.floor(Date.now() / 1000)
  const apps = await store().all<RegisteredApp & { active_tokens: number }>(
    `SELECT a.*, (
    SELECT count(*)::int FROM mcp_grants g JOIN sessions s ON s.hash=g.session_hash
    WHERE g.client_hash=a.client_hash AND g.credential_hash IS NOT NULL
      AND g.code_challenge IS NULL AND g.expires>$1 AND s.expires>$1
      AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=s.user_id)
  ) AS active_tokens FROM oauth_app_registrations a WHERE a.owner_id=$2 ORDER BY a.registration_order DESC`,
    [time, actor.id],
  )
  return {
    apps: apps.map((app) =>
      describeApp(app, canUseScopes(actor, appScopes(app)) ? app.active_tokens : 0),
    ),
    allowedScopes: oauthScopes.filter((scope) => canUseOAuthScope(actor, scope)),
  }
}

export async function updateOAuthAppScopes(
  db: Database,
  actor: Actor,
  clientId: string,
  input: unknown,
) {
  const app = await ownedApp(db, actor, clientId)
  const parsed = appScopeUpdate.safeParse(input)
  if (!parsed.success) throw new HttpError(400, '请选择至少一项有效权限。')
  const scopes = canonicalScopes(parsed.data.scopes)
  if (!canUseScopes(actor, scopes)) throw new HttpError(403, '当前账户不能设置其中的某项权限。')
  const scopeText = scopes.join(' ')
  const changed = scopeText !== app.scopes
  if (changed) {
    await db.query(
      'UPDATE oauth_app_registrations SET scopes=$1, scope_revision=scope_revision+1 WHERE client_id=$2',
      [scopeText, app.client_id],
    )
    await db.query('DELETE FROM mcp_grants WHERE client_hash=$1', [app.client_hash])
  }
  return { clientId, scopes, changed }
}

export async function clearOAuthTokens(db: Database, actor: Actor, clientId: string) {
  const app = await ownedApp(db, actor, clientId)
  const result = await db.query(
    `DELETE FROM mcp_grants
    WHERE client_hash=$1 AND credential_hash IS NOT NULL AND expires>$2`,
    [app.client_hash, Math.floor(Date.now() / 1000)],
  )
  return { clientId, revoked: result.rowCount ?? 0 }
}

export async function unregisterOAuthApp(db: Database, actor: Actor, clientId: string) {
  const app = await ownedApp(db, actor, clientId)
  await db.query('DELETE FROM mcp_grants WHERE client_hash=$1', [app.client_hash])
  await db.query('DELETE FROM oauth_app_registrations WHERE client_id=$1', [app.client_id])
  return { clientId, removed: true }
}

async function ownedApp(db: Database, actor: Actor, clientId: string) {
  requireEmployee(actor)
  const app = await registeredApp(db, clientId)
  if (!app || app.owner_id !== actor.id) throw new HttpError(404, '未找到 OAuth 应用。')
  return app
}

export async function oauthAppsApi(request: Request, path: string) {
  const current = await session(request)
  if (!current) throw new HttpError(401, '请先登录。')
  const actor = requireEmployee(current.user)
  const write = async (operation: (db: Database, user: Actor) => Promise<unknown>, status = 200) =>
    json(
      await store().transaction(async (tx) =>
        operation(tx, requireEmployee(await activeSession(current.tokenHash, actor.id, tx))),
      ),
      status,
    )
  if (path === oauthAppsPath && request.method === 'GET') return json(await listOAuthApps(actor))
  if (path === oauthAppsPath && request.method === 'POST') {
    const input = await readJson(request, 4096)
    return write((tx, user) => registerOAuthApp(tx, user, input), 201)
  }
  const [clientId, suffix, ...rest] = path.slice(oauthAppsPath.length + 1).split('/')
  if (request.method === 'PATCH' && clientIdFormat.test(clientId) && suffix === undefined) {
    const input = await readJson(request, 4096)
    return write((tx, user) => updateOAuthAppScopes(tx, user, clientId, input))
  }
  if (request.method === 'DELETE' && clientIdFormat.test(clientId) && !rest.length) {
    if (suffix === 'tokens') return write((tx, user) => clearOAuthTokens(tx, user, clientId))
    if (suffix === undefined) return write((tx, user) => unregisterOAuthApp(tx, user, clientId))
  }
  throw new HttpError(404, '未找到接口。')
}
