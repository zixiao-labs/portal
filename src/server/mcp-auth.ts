import { createHmac, randomBytes } from 'node:crypto'
import { jwtVerify, SignJWT } from 'jose'
import { z } from 'zod'
import {
  deviceGrantType,
  oauthConsentPath,
  oauthDeviceVerifyPath,
  oauthScopes,
  type OAuthScope,
} from '../oauth-app-info'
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
  readJson,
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
  type RegisteredApp,
  requiresWorkEmail,
} from './oauth-apps'
import { activeSession, session } from './session'
import { store, type Database, type User } from './store'

export const mcpPath = '/api/mcp'
const oauthPath = `${mcpPath}/oauth`
const metadataPath = '/.well-known/oauth-protected-resource'
const consentAge = 10 * 60
const tokenAge = 30 * 60
const deviceInterval = 5
const userCodeAlphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const userCodeFormat = new RegExp(`^[${userCodeAlphabet}]{5}-[${userCodeAlphabet}]{5}$`)
const now = () => Math.floor(Date.now() / 1000)
const proofFormat = /^[A-Za-z0-9_-]{43}$/
const verifierFormat = /^[A-Za-z0-9._~-]{43,128}$/
const tokenFormat = /^zxm_[A-Za-z0-9_-]{43}$/
const refreshTokenFormat = /^zxr_[A-Za-z0-9_-]{43}$/
// Older versions do not bind the granted subset to the credential. Never let
// them accept these codes/tokens, even when rollback keeps the DB and secret.
const credentialHash = (
  kind: 'code' | 'token' | 'refresh' | 'device' | 'device-user',
  value: string,
) =>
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
            device_authorization_endpoint: endpoint('device/code'),
            token_endpoint: endpoint('token'),
            revocation_endpoint: endpoint('revoke'),
            scopes_supported: oauthScopes,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', deviceGrantType, 'refresh_token'],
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
const oauthErrorResponse = (error: OAuthError) =>
  json({ error: error.code, error_description: error.message }, error.status)

function credentialResponse(data: object) {
  const response = json(data)
  response.headers.set('Pragma', 'no-cache')
  return response
}

// Also keep a pending consent from being approved under the old scope rules.
const consentType = 'portal-oauth-v3-consent+jwt'
function consentKey() {
  return createHmac('sha256', config().secret).update(consentType).digest()
}

const pendingClaims = z.object({
  exp: z.number(),
  client_hash: z.string().regex(proofFormat),
  scopes: oauthScopeSet,
  scope_revision: z.number().int().nonnegative(),
})
const pendingSchema = pendingClaims.extend({
  jti: z.string().regex(proofFormat),
  redirect_uri: z.string(),
  code_challenge: z.string().regex(proofFormat),
  state: z.string().optional(),
})
type Pending = z.infer<typeof pendingSchema>
const deviceConsentSchema = pendingClaims.extend({
  jti: z.string().regex(/^[a-f0-9]{64}$/), // HMAC of the device code, never the code itself.
  user_code: z.string().regex(userCodeFormat),
})
const consentSchema = z.union([pendingSchema, deviceConsentSchema])

type DeviceGrant = {
  device_hash: string
  client_hash: string
  resource: string
  scopes: string
  expires: string
  poll_after: string
  poll_interval: number
  decision: 'approve' | 'deny' | null
  session_hash: string | null
}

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

function requestedScopes(params: URLSearchParams, app: RegisteredApp) {
  const scope = one(params, 'scope')
  const scopes = scope === undefined ? appScopes(app) : parseOAuthScopes(scope)
  if (!scopes || !appAllowsScopes(app, scopes))
    throw new OAuthError('invalid_scope', `This application is registered for ${app.scopes}.`)
  return scopes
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
    scopes = requestedScopes(params, app)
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
  return oauthRedirect(`${origin}/login?mcp=true`, [await consentCookie(pending, origin)])
}

async function consentCookie(pending: z.infer<typeof consentSchema>, origin: string) {
  const flow = await new SignJWT(pending)
    .setProtectedHeader({ alg: 'HS256', typ: consentType })
    .setIssuer(origin)
    .setAudience(origin + mcpPath)
    .sign(consentKey())
  return setCookie(
    origin,
    cookieName(origin, 'mcp_consent'),
    flow,
    Math.max(0, pending.exp - now()),
  )
}

async function readForm(request: Request) {
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
    'application/x-www-form-urlencoded'
  )
    throw invalidRequest()
  return new URLSearchParams(await readBody(request, 8192))
}

function formatUserCode(code: string) {
  return `${code.slice(0, 5)}-${code.slice(5)}`
}

async function deviceAuthorization(request: Request, origin: string) {
  const form = await readForm(request)
  const clientId = one(form, 'client_id') ?? ''
  const resource = resourceFor(form, origin)
  const invalidClient = () =>
    new OAuthError('invalid_client', 'A registered Client ID is required.')
  if (!clientIdFormat.test(clientId)) throw invalidClient()

  return store().transaction(async (tx) => {
    const app = await availableApp(hash(clientId), tx)
    if (!app) throw invalidClient()
    const scopes = requestedScopes(form, app).join(' ')
    const time = now()
    await tx.query('DELETE FROM oauth_device_grants WHERE expires<=$1', [time])
    const outstanding = await tx.one<{ count: number }>(
      'SELECT count(*)::int FROM oauth_device_grants WHERE client_hash=$1',
      [app.client_hash],
    )
    if (outstanding!.count >= 100)
      throw new OAuthError('temporarily_unavailable', 'Too many outstanding device requests.', 429)

    for (let attempt = 0; attempt < 3; attempt++) {
      const deviceCode = opaque()
      const userCode = formatUserCode(
        Array.from(randomBytes(10), (byte) => userCodeAlphabet[byte & 31]).join(''),
      )
      const inserted = await tx.query(
        `INSERT INTO oauth_device_grants
         (device_hash, user_code_hash, client_hash, resource, scopes, expires, poll_after, poll_interval)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
        [
          credentialHash('device', deviceCode),
          credentialHash('device-user', userCode),
          app.client_hash,
          resource,
          scopes,
          time + consentAge,
          time + deviceInterval,
          deviceInterval,
        ],
      )
      if (inserted.rowCount)
        return credentialResponse({
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${origin}/login?device=verify`,
          expires_in: consentAge,
          interval: deviceInterval,
        })
    }
    throw new OAuthError('temporarily_unavailable', 'Could not create a device request.', 503)
  })
}

async function verifyDeviceCode(request: Request, origin: string) {
  const input = await readJson(request, 1024)
  const invalidCode = () =>
    new HttpError(400, '设备码无效或已过期。请核对设备上的代码，或重新发起授权。')
  if (typeof input.userCode !== 'string' || input.userCode.length > 64) throw invalidCode()
  const userCode = formatUserCode(input.userCode.toUpperCase().replace(/[ -]/g, ''))
  if (!userCodeFormat.test(userCode)) throw invalidCode()
  const pending = await store().transaction(async (tx) => {
    const time = now()
    // Shared across browsers/processes: rotating cookies cannot reset the guess budget.
    const bucket = Math.floor(time / 60)
    await tx.query('DELETE FROM oauth_device_verification_limits WHERE bucket<$1', [bucket])
    const attempt = await tx.query(
      `INSERT INTO oauth_device_verification_limits VALUES ($1, 1)
       ON CONFLICT (bucket) DO UPDATE SET count=oauth_device_verification_limits.count+1
       WHERE oauth_device_verification_limits.count<$2`,
      [bucket, 300],
    )
    if (!attempt.rowCount) throw new HttpError(429, '验证设备码的请求过多，请稍后再试。')
    const device = await tx.one<DeviceGrant>(
      `SELECT * FROM oauth_device_grants
       WHERE user_code_hash=$1 AND resource=$2 AND expires>$3 AND decision IS NULL`,
      [credentialHash('device-user', userCode), origin + mcpPath, time],
    )
    const app = device && (await availableApp(device.client_hash, tx))
    const scopes = device && parseOAuthScopes(device.scopes)
    if (device && app && scopes && appAllowsScopes(app, scopes))
      return {
        jti: device.device_hash,
        user_code: userCode,
        exp: Number(device.expires),
        client_hash: device.client_hash,
        scope_revision: app.scope_revision,
        scopes,
      }
  })
  if (!pending) throw invalidCode()
  return json({ ok: true }, 200, [await consentCookie(pending, origin)])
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
  const parsed = consentSchema.safeParse(await readConsent(cookie(request, name), origin))
  if (!parsed.success) throw new HttpError(400, '授权请求已过期。请返回客户端重新连接。')
  const pending = parsed.data
  const scopes = pending.scopes
  const pendingApp = async (db: Database = store()) => {
    const app = await availableApp(pending.client_hash, db)
    if (!app) throw new HttpError(403, '此 OAuth 应用已不可用。')
    if (app.scope_revision !== pending.scope_revision)
      throw new HttpError(409, '应用授权设置已更改。请返回客户端重新发起授权。')
    if ('user_code' in pending) {
      const device = await db.one<Pick<DeviceGrant, 'decision'>>(
        'SELECT decision FROM oauth_device_grants WHERE device_hash=$1 AND expires>$2',
        [pending.jti, now()],
      )
      if (!device) throw new HttpError(400, '设备授权已失效。请返回设备重新发起授权。')
      if (device.decision) throw new HttpError(409, '授权请求已处理。')
    }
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
      ...('user_code' in pending
        ? { userCode: pending.user_code }
        : { redirectUri: pending.redirect_uri }),
      ...(approval ?? { stage: emailRequired ? 'work-email' : 'sign-in' }),
    })
  }
  if (!current || !approval) throw new HttpError(403, '请先使用符合此应用权限要求的账户登录。')
  const form = await readForm(request)
  const decision = one(form, 'decision')
  if (one(form, 'id') !== approval.id || (decision !== 'approve' && decision !== 'deny'))
    throw new HttpError(400, '授权请求已更改。请返回 MCP 客户端重新连接。')

  const code = !('user_code' in pending) && decision === 'approve' ? opaque() : undefined
  await store().transaction(async (tx) => {
    const registered = await pendingApp(tx)
    const user = await activeSession(current.tokenHash, current.user.id, tx)
    if (!user || !canAuthorizeApp(user, registered, scopes))
      throw new HttpError(403, '授权会话已失效。')
    const time = now()
    if (pending.exp <= time) throw new HttpError(400, '授权请求已过期。')
    if ('user_code' in pending) {
      await tx.query(
        'UPDATE oauth_device_grants SET decision=$1, session_hash=$2 WHERE device_hash=$3',
        [decision, decision === 'approve' ? current.tokenHash : null, pending.jti],
      )
      return
    }
    await tx.query('DELETE FROM oauth_consumed_flows WHERE expires<=$1', [time])
    const consumed = await tx.query(
      'INSERT INTO oauth_consumed_flows VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [pending.jti, pending.exp],
    )
    if (!consumed.rowCount) throw new HttpError(409, '授权请求已处理。')
    if (!code) return
    await pruneGrants(tx, time)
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
  if ('user_code' in pending)
    return oauthRedirect(
      `${origin}/login?device=${decision === 'approve' ? 'approved' : 'denied'}`,
      [setCookie(origin, name, '', 0)],
    )
  const redirect = new URL(pending.redirect_uri)
  if (pending.state !== undefined) redirect.searchParams.set('state', pending.state)
  if (code) redirect.searchParams.set('code', code)
  else redirect.searchParams.set('error', 'access_denied')
  return oauthRedirect(redirect.href, [setCookie(origin, name, '', 0)])
}

function pruneGrants(db: Database, time: number) {
  return db.query(
    'DELETE FROM mcp_grants WHERE expires<=$1 AND (refresh_expires IS NULL OR refresh_expires<=$1)',
    [time],
  )
}

function mintTokens(time: number, limit: number, scopes: OAuthScope[]) {
  const access = `zxm_${opaque()}`
  const refresh = `zxr_${opaque()}`
  const expires = Math.min(time + tokenAge, limit)
  return {
    accessHash: credentialHash('token', access),
    refreshHash: credentialHash('refresh', refresh),
    expires,
    response: {
      access_token: access,
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: expires - time,
      scope: scopes.join(' '),
    },
  }
}

function saveRefreshToken(db: Database, flowId: string, tokenHash: string) {
  return db.query('INSERT INTO oauth_refresh_tokens (token_hash, flow_id) VALUES ($1, $2)', [
    tokenHash,
    flowId,
  ])
}

async function exchangeDevice(form: URLSearchParams, origin: string) {
  const resource = resourceFor(form, origin)
  const clientId = one(form, 'client_id') ?? ''
  const code = one(form, 'device_code') ?? ''
  const invalidDevice = () => new OAuthError('invalid_grant', 'Invalid device grant.')
  if (!proofFormat.test(code) || !clientIdFormat.test(clientId)) throw invalidDevice()

  return store().transaction(async (tx) => {
    const time = now()
    const device = await tx.one<DeviceGrant>(
      'SELECT * FROM oauth_device_grants WHERE device_hash=$1',
      [credentialHash('device', code)],
    )
    if (!device || Number(device.expires) <= time)
      throw new OAuthError('expired_token', 'The device request is no longer active.')
    if (device.client_hash !== hash(clientId) || device.resource !== resource) throw invalidDevice()
    if (device.decision === 'deny')
      throw new OAuthError('access_denied', 'The user denied the device request.')
    const app = await availableApp(device.client_hash, tx)
    const scopes = parseOAuthScopes(device.scopes)
    if (!app || !scopes || !appAllowsScopes(app, scopes)) throw invalidDevice()

    const early = time < Number(device.poll_after)
    if (early || !device.session_hash) {
      const interval = device.poll_interval + (early ? 5 : 0)
      await tx.query(
        'UPDATE oauth_device_grants SET poll_after=$1, poll_interval=$2 WHERE device_hash=$3',
        [time + interval, interval, device.device_hash],
      )
      const error = early
        ? new OAuthError('slow_down', 'Increase the polling interval by 5 seconds.')
        : new OAuthError('authorization_pending', 'The user has not completed authorization.')
      // Return, rather than throw, so the new polling deadline is committed.
      return oauthErrorResponse(error)
    }

    const actor = await tx.one<Pick<User, 'id' | 'email' | 'employee'> & { expires: string }>(
      `SELECT u.id, u.email, u.employee, s.expires FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.hash=$1 AND s.expires>$2
         AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=u.id)`,
      [device.session_hash, time],
    )
    if (!actor || !canAuthorizeApp(actor, app, scopes)) throw invalidDevice()
    const tokens = mintTokens(time, Number(actor.expires), scopes)
    await pruneGrants(tx, time)
    await tx.query(
      `INSERT INTO mcp_grants
       (flow_id, credential_hash, session_hash, client_hash, resource, redirect_uri,
        expires, scopes, refresh_expires, refresh_scopes)
       VALUES ($1, $2, $3, $4, $5, '', $6, $7, $8, $7)`,
      [
        device.device_hash,
        tokens.accessHash,
        device.session_hash,
        app.client_hash,
        resource,
        tokens.expires,
        tokens.response.scope,
        actor.expires,
      ],
    )
    await saveRefreshToken(tx, device.device_hash, tokens.refreshHash)
    await tx.query('DELETE FROM oauth_device_grants WHERE device_hash=$1', [device.device_hash])
    return credentialResponse(tokens.response)
  })
}

async function exchangeRefresh(form: URLSearchParams, origin: string) {
  const resource = resourceFor(form, origin)
  const clientId = one(form, 'client_id') ?? ''
  const refresh = one(form, 'refresh_token')
  const requested = one(form, 'scope')
  const invalidRefresh = () => new OAuthError('invalid_grant', 'Invalid or expired refresh token.')
  if (!refresh || !clientId) throw invalidRequest()
  if (!refreshTokenFormat.test(refresh) || !clientIdFormat.test(clientId)) throw invalidRefresh()

  return store().transaction(async (tx) => {
    const time = now()
    const app = await availableApp(hash(clientId), tx)
    if (!app) throw invalidRefresh()
    const tokenHash = credentialHash('refresh', refresh)
    const grant = await tx.one<
      Pick<User, 'id' | 'email' | 'employee'> & {
        flow_id: string
        refresh_scopes: string
        refresh_expires: string
        session_expires: string
        used: boolean
      }
    >(
      `SELECT g.flow_id, g.refresh_scopes, g.refresh_expires, s.expires AS session_expires,
        r.used, u.id, u.email, u.employee
      FROM oauth_refresh_tokens r JOIN mcp_grants g ON g.flow_id=r.flow_id
        JOIN sessions s ON s.hash=g.session_hash JOIN users u ON u.id=s.user_id
      WHERE r.token_hash=$1 AND g.client_hash=$2 AND g.resource=$3
        AND g.refresh_expires>$4 AND s.expires>$4
        AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=u.id)`,
      [tokenHash, app.client_hash, resource, time],
    )
    const approved = grant && parseOAuthScopes(grant.refresh_scopes)
    if (!grant || !approved || !canAuthorizeApp(grant, app, approved)) throw invalidRefresh()
    if (grant.used) {
      // Reuse indicates a possible leak. Commit revocation of the entire grant before returning.
      await tx.query('DELETE FROM mcp_grants WHERE flow_id=$1', [grant.flow_id])
      return oauthErrorResponse(invalidRefresh())
    }
    const scopes = requested === undefined ? approved : parseOAuthScopes(requested)
    if (!scopes || !scopes.every((scope) => approved.includes(scope)))
      throw new OAuthError('invalid_scope', 'Request a subset of the originally approved scopes.')

    const limit = Math.min(Number(grant.refresh_expires), Number(grant.session_expires))
    const tokens = mintTokens(time, limit, scopes)
    await tx.query('UPDATE oauth_refresh_tokens SET used=true WHERE token_hash=$1', [tokenHash])
    await tx.query(
      'UPDATE mcp_grants SET credential_hash=$1, expires=$2, scopes=$3 WHERE flow_id=$4',
      [tokens.accessHash, tokens.expires, tokens.response.scope, grant.flow_id],
    )
    await saveRefreshToken(tx, grant.flow_id, tokens.refreshHash)
    return credentialResponse(tokens.response)
  })
}

async function exchange(request: Request, origin: string) {
  const form = await readForm(request)
  const grantType = one(form, 'grant_type')
  if (grantType === deviceGrantType) return exchangeDevice(form, origin)
  if (grantType === 'refresh_token') return exchangeRefresh(form, origin)
  if (grantType !== 'authorization_code')
    throw new OAuthError('unsupported_grant_type', 'Unsupported OAuth grant type.')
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
    const tokens = mintTokens(time, Number(grant.session_expires), scopes)
    await tx.query(
      `UPDATE mcp_grants SET credential_hash=$1, code_challenge=NULL, expires=$2,
        refresh_expires=$3, refresh_scopes=scopes
      WHERE flow_id=$4`,
      [tokens.accessHash, tokens.expires, grant.session_expires, grant.flow_id],
    )
    await saveRefreshToken(tx, grant.flow_id, tokens.refreshHash)
    return credentialResponse(tokens.response)
  })
}

async function revoke(request: Request, origin: string) {
  const form = await readForm(request)
  const token = one(form, 'token') ?? ''
  const clientId = one(form, 'client_id') ?? ''
  if (!token || !clientId) throw invalidRequest()
  const kind = tokenFormat.test(token) ? 'token' : refreshTokenFormat.test(token) ? 'refresh' : null
  if (kind) {
    const match =
      kind === 'token'
        ? 'credential_hash=$1'
        : 'flow_id=(SELECT flow_id FROM oauth_refresh_tokens WHERE token_hash=$1)'
    await store().transaction((tx) =>
      tx.query(
        `DELETE FROM mcp_grants
      WHERE ${match} AND client_hash=$2 AND resource=$3 AND code_challenge IS NULL`,
        [credentialHash(kind, token), hash(clientId), origin + mcpPath],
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
    if (path === oauthConsentPath) {
      if (method === 'POST') checkOrigin(request, origin)
      if (method === 'GET' || method === 'POST') return await consent(request, origin)
    }
    if (path === oauthDeviceVerifyPath && method === 'POST') {
      checkOrigin(request, origin)
      return await verifyDeviceCode(request, origin)
    }
    if (path === `${oauthPath}/device/code` && method === 'POST')
      return await deviceAuthorization(request, origin)
    if (path === `${oauthPath}/authorize` && method === 'GET')
      return await authorize(request, origin)
    if (path === `${oauthPath}/token` && method === 'POST') return await exchange(request, origin)
    if (path === `${oauthPath}/revoke` && method === 'POST') return await revoke(request, origin)
    throw new HttpError(404, '未找到接口。')
  } catch (error) {
    if (error instanceof OAuthError) return oauthErrorResponse(error)
    if (
      error instanceof HttpError &&
      path !== oauthConsentPath &&
      path !== oauthDeviceVerifyPath &&
      error.status !== 404
    )
      return oauthErrorResponse(new OAuthError('invalid_request', error.message, error.status))
    throw error
  }
}
