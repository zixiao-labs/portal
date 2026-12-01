import { createHmac } from 'node:crypto'
import { jwtVerify, SignJWT } from 'jose'
import { z } from 'zod'
import { oauthScopes } from '../oauth-app-info'
import { config } from './config'
import {
  checkOrigin,
  cookie,
  cookieName,
  hash,
  HttpError,
  json,
  opaque,
  readBody,
  setCookie,
} from './http'
import {
  appAllowsScopes,
  appScopes,
  availableApp,
  canAuthorizeApp,
  clientIdFormat,
  oauthScopeSet,
  parseOAuthScopes,
  redirectUris,
  requiresWorkEmail,
} from './oauth-apps'
import { activeSession, session } from './session'
import { store, type Database, type User } from './store'

export const mcpPath = '/api/mcp'
const oauthPath = `${mcpPath}/oauth`
const metadataPath = '/.well-known/oauth-protected-resource'
const consentAge = 10 * 60
const tokenAge = 30 * 60
const now = () => Math.floor(Date.now() / 1000)
const proofFormat = /^[A-Za-z0-9_-]{43}$/
const verifierFormat = /^[A-Za-z0-9._~-]{43,128}$/
const tokenFormat = /^zxm_[A-Za-z0-9_-]{43}$/
// Older versions do not bind the granted subset to the credential. Never let
// them accept these codes/tokens, even when rollback keeps the DB and secret.
const credentialHash = (kind: 'code' | 'token', value: string) =>
  createHmac('sha256', config().secret)
    .update(`portal-oauth-v3-${kind}\0`)
    .update(value)
    .digest('hex')

function authHeaders() {
  return new Headers({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex',
    'Referrer-Policy': 'no-referrer',
  })
}

export function mcpMetadata(request: Request, path: string, origin: string) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return
  const endpoint = (name: string) => `${origin}${oauthPath}/${name}`
  const data =
    path === `${metadataPath}${mcpPath}` || path === metadataPath
      ? {
          resource: origin + mcpPath,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
        }
      : path === '/.well-known/oauth-authorization-server'
        ? {
            issuer: origin,
            authorization_endpoint: endpoint('authorize'),
            token_endpoint: endpoint('token'),
            revocation_endpoint: endpoint('revoke'),
            scopes_supported: oauthScopes,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
            revocation_endpoint_auth_methods_supported: ['none'],
          }
        : undefined
  if (data) {
    if (request.method === 'HEAD')
      return new Response(null, {
        headers: { 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex' },
      })
    return json(data)
  }
}

export function mcpChallenge(invalid = false) {
  const { origin } = config()
  const headers = authHeaders()
  headers.set(
    'WWW-Authenticate',
    `Bearer resource_metadata="${origin}${metadataPath}${mcpPath}"${invalid ? ', error="invalid_token"' : ''}`,
  )
  return Response.json(
    { error: invalid ? 'invalid_token' : 'authorization_required' },
    {
      status: 401,
      headers,
    },
  )
}

class OAuthError extends HttpError {
  constructor(
    public code: string,
    message: string,
    status = 400,
  ) {
    super(status, message)
  }
}

const invalidRequest = () => new OAuthError('invalid_request', 'Invalid OAuth request.')
const invalidGrant = () => new OAuthError('invalid_grant', 'Invalid or expired authorization code.')

// Also keep a pending consent from being approved under the old scope rules.
const consentType = 'portal-oauth-v3-consent+jwt'
function consentKey() {
  return createHmac('sha256', config().secret).update(consentType).digest()
}

const pendingSchema = z.object({
  jti: z.string().regex(proofFormat),
  exp: z.number(),
  client_hash: z.string().regex(proofFormat),
  redirect_uri: z.string(),
  code_challenge: z.string().regex(proofFormat),
  scopes: oauthScopeSet,
  scope_revision: z.number().int().nonnegative(),
  state: z.string().optional(),
})
type Pending = z.infer<typeof pendingSchema>

function one(params: URLSearchParams, name: string) {
  const values = params.getAll(name)
  if (values.length > 1) throw invalidRequest()
  return values[0]
}

function resourceFor(params: URLSearchParams, origin: string) {
  const resource = origin + mcpPath
  const requested = one(params, 'resource')
  // Older clients may omit RFC 8707's parameter. There is only one resource;
  // in both versions the issued credential is bound to its exact URL.
  if (requested !== undefined && requested !== resource)
    throw new OAuthError('invalid_target', 'Resource must be the Portal MCP endpoint.')
  return resource
}

function oauthRedirect(target: string, cookies: string[] = []) {
  const headers = authHeaders()
  headers.set('Location', target)
  for (const value of cookies) headers.append('Set-Cookie', value)
  return new Response(null, { status: 303, headers })
}

async function authorize(request: Request, origin: string) {
  const params = new URL(request.url).searchParams
  const clientId = one(params, 'client_id') ?? ''
  const redirectUri = one(params, 'redirect_uri') ?? ''
  const app = clientIdFormat.test(clientId) ? await availableApp(hash(clientId)) : undefined
  if (!app || !redirectUris(app).includes(redirectUri)) throw invalidRequest()

  const state = one(params, 'state')
  if (state !== undefined && state.length > 256) throw invalidRequest()
  const reply = new URL(redirectUri)
  if (state !== undefined) reply.searchParams.set('state', state)
  const challenge = one(params, 'code_challenge') ?? ''
  let scopes
  try {
    if (one(params, 'response_type') !== 'code')
      throw new OAuthError('unsupported_response_type', 'Use response_type=code.')
    const scope = one(params, 'scope')
    scopes = scope === undefined ? appScopes(app) : parseOAuthScopes(scope)
    if (!scopes || !appAllowsScopes(app, scopes))
      throw new OAuthError('invalid_scope', `This application is registered for ${app.scopes}.`)
    resourceFor(params, origin)
    if (one(params, 'code_challenge_method') !== 'S256' || !proofFormat.test(challenge))
      throw new OAuthError('invalid_request', 'S256 PKCE is required.')
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error
    reply.searchParams.set('error', error.code)
    reply.searchParams.set('error_description', error.message)
    return oauthRedirect(reply.href)
  }
  const pending: Pending = {
    jti: opaque(),
    exp: now() + consentAge,
    client_hash: app.client_hash,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    scopes,
    scope_revision: app.scope_revision,
    state,
  }
  const flow = await new SignJWT(pending)
    .setProtectedHeader({ alg: 'HS256', typ: consentType })
    .setIssuer(origin)
    .setAudience(origin + mcpPath)
    .sign(consentKey())
  return oauthRedirect(`${origin}/login?mcp=true`, [
    setCookie(origin, cookieName(origin, 'mcp_consent'), flow, consentAge),
  ])
}

async function readForm(request: Request) {
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
    'application/x-www-form-urlencoded'
  )
    throw invalidRequest()
  return new URLSearchParams(await readBody(request, 8192))
}

async function readConsent(flow: string | undefined, origin: string) {
  if (!flow || flow.length > 4096) return
  try {
    return (
      await jwtVerify(flow, consentKey(), {
        algorithms: ['HS256'],
        typ: consentType,
        issuer: origin,
        audience: origin + mcpPath,
      })
    ).payload
  } catch {
    return
  }
}

async function consent(request: Request, origin: string) {
  const name = cookieName(origin, 'mcp_consent')
  const parsed = pendingSchema.safeParse(await readConsent(cookie(request, name), origin))
  if (!parsed.success) throw new HttpError(400, '授权请求已过期。请返回客户端重新连接。')
  const pending = parsed.data
  const scopes = pending.scopes
  const pendingApp = async (db?: Database) => {
    const app = await availableApp(pending.client_hash, db)
    if (!app) throw new HttpError(403, '此 OAuth 应用已不可用。')
    if (app.scope_revision !== pending.scope_revision)
      throw new HttpError(409, '应用授权设置已更改。请返回客户端重新发起授权。')
    return app
  }
  const current = await session(request)
  const app = await pendingApp()
  const emailRequired = requiresWorkEmail(scopes)
  if (current && !canAuthorizeApp(current.user, app, scopes)) {
    if (app.audience === 'owner' && current.user.id !== app.owner_id)
      throw new HttpError(403, '此应用仅注册者可授权。请切换到注册此应用的账户后重试。')
    throw new HttpError(403, '当前账户不能授权此应用。')
  }
  const approval =
    current && (!emailRequired || current.byEmail)
      ? {
          stage: 'approve',
          id: hash(`${pending.jti}:${current.tokenHash}`),
          email: current.user.email,
        }
      : undefined
  if (request.method === 'GET') {
    return json({
      appName: app.name,
      scopes,
      redirectUri: pending.redirect_uri,
      ...(approval ?? { stage: emailRequired ? 'work-email' : 'sign-in' }),
    })
  }
  if (!current || !approval) throw new HttpError(403, '请先使用符合此应用权限要求的账户登录。')
  const form = await readForm(request)
  const decision = one(form, 'decision')
  if (one(form, 'id') !== approval.id || (decision !== 'approve' && decision !== 'deny'))
    throw new HttpError(400, '授权请求已更改。请返回 MCP 客户端重新连接。')

  const code = decision === 'approve' ? opaque() : undefined
  await store().transaction(async (tx) => {
    const registered = await pendingApp(tx)
    const user = await activeSession(current.tokenHash, current.user.id, tx)
    if (!user || !canAuthorizeApp(user, registered, scopes))
      throw new HttpError(403, '授权会话已失效。')
    const time = now()
    if (pending.exp <= time) throw new HttpError(400, '授权请求已过期。')
    await tx.query('DELETE FROM oauth_consumed_flows WHERE expires<=$1', [time])
    const consumed = await tx.query(
      'INSERT INTO oauth_consumed_flows VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [pending.jti, pending.exp],
    )
    if (!consumed.rowCount) throw new HttpError(409, '授权请求已处理。')
    if (!code) return
    await tx.query('DELETE FROM mcp_grants WHERE expires<=$1', [time])
    await tx.query(
      `INSERT INTO mcp_grants
      (flow_id, credential_hash, session_hash, client_hash, resource, redirect_uri, code_challenge, expires, scopes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        pending.jti,
        credentialHash('code', code),
        current.tokenHash,
        pending.client_hash,
        origin + mcpPath,
        pending.redirect_uri,
        pending.code_challenge,
        pending.exp,
        scopes.join(' '),
      ],
    )
  })
  const redirect = new URL(pending.redirect_uri)
  if (pending.state !== undefined) redirect.searchParams.set('state', pending.state)
  if (code) redirect.searchParams.set('code', code)
  else redirect.searchParams.set('error', 'access_denied')
  return oauthRedirect(redirect.href, [setCookie(origin, name, '', 0)])
}

async function exchange(request: Request, origin: string) {
  const form = await readForm(request)
  if (one(form, 'grant_type') !== 'authorization_code')
    throw new OAuthError('unsupported_grant_type', 'Only authorization_code is supported.')
  const resource = resourceFor(form, origin)
  const code = one(form, 'code') ?? ''
  const clientId = one(form, 'client_id') ?? ''
  const redirect = one(form, 'redirect_uri') ?? ''
  const verifier = one(form, 'code_verifier') ?? ''
  if (
    !proofFormat.test(code) ||
    !verifierFormat.test(verifier) ||
    !clientIdFormat.test(clientId) ||
    !redirect ||
    redirect.includes('\0')
  )
    throw invalidGrant()

  return store().transaction(async (tx) => {
    const time = now()
    const app = await availableApp(hash(clientId), tx)
    if (!app) throw invalidGrant()
    const grant = await tx.one<
      Pick<User, 'id' | 'email' | 'employee'> & {
        flow_id: string
        scopes: string
        session_expires: string
      }
    >(
      `SELECT g.flow_id, g.scopes, s.expires AS session_expires, u.id, u.email, u.employee
      FROM mcp_grants g JOIN sessions s ON s.hash=g.session_hash JOIN users u ON u.id=s.user_id
      WHERE g.credential_hash=$1 AND g.client_hash=$2 AND g.resource=$3 AND g.redirect_uri=$4
        AND g.code_challenge=$5 AND g.expires>$6 AND s.expires>$6
        AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=u.id)`,
      [credentialHash('code', code), app.client_hash, resource, redirect, hash(verifier), time],
    )
    const scopes = grant?.scopes && parseOAuthScopes(grant.scopes)
    if (!grant || !scopes || !canAuthorizeApp(grant, app, scopes)) throw invalidGrant()
    const token = `zxm_${opaque()}`
    const expires = Math.min(time + tokenAge, Number(grant.session_expires))
    await tx.query(
      `UPDATE mcp_grants SET credential_hash=$1, code_challenge=NULL, expires=$2
      WHERE flow_id=$3`,
      [credentialHash('token', token), expires, grant.flow_id],
    )
    return json({
      access_token: token,
      token_type: 'Bearer',
      expires_in: expires - time,
      scope: scopes.join(' '),
    })
  })
}

async function revoke(request: Request, origin: string) {
  const form = await readForm(request)
  const token = one(form, 'token') ?? ''
  const clientId = one(form, 'client_id') ?? ''
  if (!token || !clientId) throw invalidRequest()
  if (tokenFormat.test(token)) {
    await store().transaction((tx) =>
      tx.query(
        `DELETE FROM mcp_grants
      WHERE credential_hash=$1 AND client_hash=$2 AND resource=$3 AND code_challenge IS NULL`,
        [credentialHash('token', token), hash(clientId), origin + mcpPath],
      ),
    )
  }
  return new Response(null, { headers: authHeaders() })
}

export async function mcpAccess(token: string, resource: string, db: Database = store()) {
  if (!tokenFormat.test(token)) return
  const time = now()
  const grant = await db.one<
    Pick<User, 'id' | 'email' | 'employee'> & { client_hash: string; scopes: string }
  >(
    `SELECT g.client_hash, g.scopes, u.id, u.email, u.employee
    FROM mcp_grants g JOIN sessions s ON s.hash=g.session_hash JOIN users u ON u.id=s.user_id
    WHERE g.credential_hash=$1 AND g.resource=$2 AND g.code_challenge IS NULL
      AND g.expires>$3 AND s.expires>$3
      AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=u.id)`,
    [credentialHash('token', token), resource, time],
  )
  const app = grant && (await availableApp(grant.client_hash, db))
  const scopes = grant?.scopes && parseOAuthScopes(grant.scopes)
  if (grant && app && scopes && canAuthorizeApp(grant, app, scopes)) return { user: grant, scopes }
}

export async function mcpOAuth(request: Request, path: string, origin: string) {
  const { method } = request
  try {
    if (path === `${oauthPath}/consent`) {
      if (method === 'POST') checkOrigin(request, origin)
      if (method === 'GET' || method === 'POST') return await consent(request, origin)
    }
    if (path === `${oauthPath}/authorize` && method === 'GET')
      return await authorize(request, origin)
    if (path === `${oauthPath}/token` && method === 'POST') return await exchange(request, origin)
    if (path === `${oauthPath}/revoke` && method === 'POST') return await revoke(request, origin)
    throw new HttpError(404, '未找到接口。')
  } catch (error) {
    if (error instanceof OAuthError)
      return json({ error: error.code, error_description: error.message }, error.status)
    if (error instanceof HttpError && path !== `${oauthPath}/consent` && error.status !== 404)
      return json({ error: 'invalid_request', error_description: error.message }, error.status)
    throw error
  }
}
