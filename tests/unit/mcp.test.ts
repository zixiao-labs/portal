import { afterAll, beforeAll, expect, test, vi } from '@lightning-js/lightning'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { decodeJwt, jwtVerify, SignJWT } from 'jose'
import { createHmac } from 'node:crypto'
import {
  deviceGrantType,
  oauthAppsPath,
  oauthConsentPath,
  oauthDeviceVerifyPath,
  type OAuthApp,
  type OAuthAudience,
  type OAuthConsent,
  type OAuthScope,
} from '../../src/oauth-app-info'
import { api } from '../../src/server/api'
import { verifiedEmailUser } from '../../src/server/auth'
import { hash, opaque } from '../../src/server/http'
import { mcpAccess, mcpMetadata } from '../../src/server/mcp-auth'
import { newSession } from '../../src/server/session'
import { canPublish, store } from '../../src/server/store'
import { testDatabase } from '../database'

const origin = 'http://localhost:3000'
const resource = `${origin}/api/mcp`
const oauth = '/api/mcp/oauth'
const callback = 'http://127.0.0.1:57321/callback'
const scope = 'docs:repositories'
const adminEmail = 'mcp-admin@zixiaolabs.com'
const testSecret = 'fake-mcp-test-secret'
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })
const jsonBody = (body: object, cookie = '') => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', origin, cookie },
  body: JSON.stringify(body),
})
const form = (body: Record<string, string>, headers?: HeadersInit) => ({
  method: 'POST',
  headers,
  body: new URLSearchParams(body),
})

let database: Awaited<ReturnType<typeof testDatabase>> | undefined
beforeAll(async () => {
  database = await testDatabase()
  vi.stubEnv('PORTAL_RUNTIME_MODE', 'test')
  vi.stubEnv('PORTAL_ORIGIN', origin)
  vi.stubEnv('PORTAL_ADMIN_EMAILS', adminEmail)
  vi.stubEnv('PORTAL_SECRET', testSecret)
  vi.stubEnv('GITHUB_ORG_ID', '11')
})
afterAll(async () => {
  await database?.[Symbol.asyncDispose]()
  vi.unstubAllEnvs()
})

async function request(input: URL | string | Request, init?: RequestInit) {
  const req = new Request(typeof input === 'string' ? new URL(input, origin) : input, init)
  const url = new URL(req.url)
  expect(url.origin).toBe(origin)
  return mcpMetadata(req, url.pathname, origin) ?? api(req, url.pathname)
}

async function browserSession(email: string, method: 'email' | 'github' = 'email') {
  return (await newSession(new Request(origin), await verifiedEmailUser(email), method)).split(
    ';',
  )[0]
}

function cookieFrom(response: Response) {
  return response.headers.get('set-cookie')!.split(';')[0]
}

async function registerApp(
  cookie: string,
  appScopes: OAuthScope | OAuthScope[] = scope,
  audience?: OAuthAudience,
) {
  const registration = await request(
    oauthAppsPath,
    jsonBody(
      {
        name: 'Handbook client',
        redirectUris: [callback],
        ...(Array.isArray(appScopes) ? { scopes: appScopes } : { scope: appScopes }),
        audience,
      },
      cookie,
    ),
  )
  expect(registration.status).toBe(201)
  return (await registration.json()) as OAuthApp
}

async function startFlow(overrides: Record<string, string> = {}, app?: OAuthApp) {
  app ??= await registerApp(await browserSession(adminEmail))
  const client_id = app.clientId
  const verifier = opaque()
  const pending = await request(
    `${oauth}/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: callback,
      code_challenge_method: 'S256',
      code_challenge: hash(verifier),
      resource,
      state: 'client-state',
      ...overrides,
    })}`,
  )
  return { pending, client_id, verifier }
}

async function approve(pending: Response, sessionCookie: string, decision = 'approve') {
  expect(pending.headers.get('location')).toBe(`${origin}/login?mcp=true`)
  const headers = { cookie: `${sessionCookie}; ${cookieFrom(pending)}`, origin }
  const view = await request(`${oauth}/consent`, { headers })
  const { id } = await view.json()
  expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/)
  const approve = () => request(`${oauth}/consent`, form({ id, decision }, headers))
  const result = await approve()
  expect(result.status).toBe(303)
  const redirect = new URL(result.headers.get('location')!)
  expect(redirect.origin + redirect.pathname).toBe(callback)
  expect(redirect.searchParams.get('state')).toBe('client-state')
  expect((await approve()).status).toBe(409)
  return redirect.searchParams
}

async function startDevice(app: OAuthApp, fields: Record<string, string> = {}) {
  const response = await request(
    `${oauth}/device/code`,
    form({ client_id: app.clientId, ...fields }),
  )
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('pragma')).toBe('no-cache')
  const device: {
    device_code: string
    user_code: string
    verification_uri: string
    expires_in: number
    interval: number
  } = await response.json()
  return {
    ...device,
    poll: (overrides: Record<string, string> = {}) =>
      request(
        `${oauth}/token`,
        form({
          grant_type: deviceGrantType,
          client_id: app.clientId,
          device_code: device.device_code,
          ...overrides,
        }),
      ),
  }
}

async function enterDeviceCode(userCode: string, sessionCookie = '') {
  const response = await request(oauthDeviceVerifyPath, jsonBody({ userCode }))
  expect(response.status).toBe(200)
  return { origin, cookie: [sessionCookie, cookieFrom(response)].filter(Boolean).join('; ') }
}

async function deviceDecision(headers: HeadersInit, decision: 'approve' | 'deny' = 'approve') {
  const view = await request(oauthConsentPath, { headers })
  const consent = (await view.json()) as OAuthConsent
  if (consent.stage !== 'approve') throw new Error(`Device consent is not ready: ${view.status}`)
  return request(oauthConsentPath, form({ id: consent.id, decision }, headers))
}

test('a callback-free client discovers and redeems a device grant exactly once', async () => {
  const metadata = await request('/.well-known/oauth-authorization-server')
  expect(await metadata.json()).toMatchObject({
    device_authorization_endpoint: origin + oauth + '/device/code',
    grant_types_supported: ['authorization_code', deviceGrantType, 'refresh_token'],
  })
  const owner = await browserSession('device-cli-owner@zixiaolabs.com')
  const reader = await browserSession('device-reader@example.org', 'github')
  const registration = await request(
    oauthAppsPath,
    jsonBody(
      {
        name: 'Handbook CLI',
        scopes: ['docs:read', 'oauth:apps'],
        audience: 'all',
      },
      owner,
    ),
  )
  expect(registration.status).toBe(201)
  const app = (await registration.json()) as OAuthApp
  expect(app.redirectUris).toEqual([])
  expect((await startFlow({}, app)).pending.status).toBe(400)
  for (const [fields, error] of [
    [{ scope: scope }, 'invalid_scope'],
    [{ resource: `${origin}/api/account` }, 'invalid_target'],
    [{ client_id: `zxa_${opaque()}` }, 'invalid_client'],
  ] as const) {
    const invalid = await request(
      `${oauth}/device/code`,
      form({ client_id: app.clientId, ...fields }),
    )
    expect(await invalid.json()).toMatchObject({ error })
  }
  const firstTime = Date.now()
  let seconds = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => firstTime + seconds * 1000)
  try {
    const device = await startDevice(app, { scope: 'docs:read', resource })
    expect(device.verification_uri).toBe(`${origin}/login?device=verify`)
    expect(device.user_code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/)
    expect(device.expires_in).toBe(600)
    expect(device.interval).toBe(5)
    expect(await (await device.poll({ client_id: `zxa_${opaque()}` })).json()).toMatchObject({
      error: 'invalid_grant',
    })
    expect(await (await device.poll({ resource: `${origin}/api/account` })).json()).toMatchObject({
      error: 'invalid_target',
    })
    expect(await (await device.poll()).json()).toMatchObject({ error: 'slow_down' })
    seconds += device.interval + 5
    expect(await (await device.poll()).json()).toMatchObject({ error: 'authorization_pending' })
    const headers = await enterDeviceCode(device.user_code.toLowerCase().replace('-', ' '), reader)
    const consent = await (await request(oauthConsentPath, { headers })).json()
    expect(consent).toMatchObject({
      appName: 'Handbook CLI',
      scopes: ['docs:read'],
      email: 'device-reader@example.org',
      userCode: device.user_code,
      stage: 'approve',
    })
    expect(consent.redirectUri).toBeUndefined()
    expect((await deviceDecision(headers)).headers.get('location')).toBe(
      `${origin}/login?device=approved`,
    )
    expect(
      (await request(oauthConsentPath, form({ id: consent.id, decision: 'deny' }, headers))).status,
    ).toBe(409)
    seconds += device.interval
    // The earlier slow_down persists for all subsequent requests.
    expect(await (await device.poll()).json()).toMatchObject({ error: 'slow_down' })
    seconds += device.interval + 10
    const results = await Promise.all([device.poll(), device.poll()])
    expect(results.map(({ status }) => status).sort()).toEqual([200, 400])
    const tokens = (await results.find(({ ok }) => ok)!.json()) as OAuthTokens
    expect(tokens).toMatchObject({
      token_type: 'Bearer',
      scope: 'docs:read',
      expires_in: 1800,
      refresh_token: expect.stringMatching(/^zxr_/),
    })
    expect(await results.find(({ ok }) => !ok)!.json()).toMatchObject({ error: 'expired_token' })
    expect(await mcpAccess(tokens.access_token, resource)).toMatchObject({
      user: { email: 'device-reader@example.org' },
      scopes: ['docs:read'],
    })
    seconds += tokens.expires_in!
    expect(await mcpAccess(tokens.access_token, resource)).toBeUndefined()
    const refreshed = await refreshTokens(app.clientId, tokens.refresh_token!)
    expect(refreshed.status).toBe(200)
    const next = (await refreshed.json()) as OAuthTokens
    expect(await mcpAccess(next.access_token, resource)).toMatchObject({
      user: { email: 'device-reader@example.org' },
      scopes: ['docs:read'],
    })
    expect(
      (
        await request(
          `${oauth}/revoke`,
          form({
            token: next.access_token,
            client_id: app.clientId,
          }),
        )
      ).status,
    ).toBe(200)
    expect(await mcpAccess(next.access_token, resource)).toBeUndefined()
    expect(await (await refreshTokens(app.clientId, next.refresh_token!)).json()).toMatchObject({
      error: 'invalid_grant',
    })
  } finally {
    clock.mockRestore()
  }
})

test('device decisions enforce same-origin, audience, work-email verification and expiry', async () => {
  const owner = await browserSession('device-consent-owner@zixiaolabs.com')
  const githubOwner = await browserSession('device-consent-owner@zixiaolabs.com', 'github')
  const visitor = await browserSession('device-visitor@example.org', 'github')
  const app = await registerApp(owner, ['docs:read', 'oauth:apps'])
  const device = await startDevice(app)
  const untrusted = jsonBody({ userCode: device.user_code })
  untrusted.headers.origin = 'https://untrusted.example'
  expect((await request(oauthDeviceVerifyPath, untrusted)).status).toBe(403)
  const visitorHeaders = await enterDeviceCode(device.user_code, visitor)
  expect((await request(oauthConsentPath, { headers: visitorHeaders })).status).toBe(403)
  const githubHeaders = await enterDeviceCode(device.user_code, githubOwner)
  expect(await (await request(oauthConsentPath, { headers: githubHeaders })).json()).toMatchObject({
    stage: 'work-email',
  })
  expect(
    (await request(oauthConsentPath, form({ id: opaque(), decision: 'approve' }, githubHeaders)))
      .status,
  ).toBe(403)
  const ownerHeaders = await enterDeviceCode(device.user_code, owner)
  const denied = await deviceDecision(ownerHeaders, 'deny')
  expect(denied.headers.get('location')).toBe(`${origin}/login?device=denied`)
  expect(await (await device.poll()).json()).toMatchObject({ error: 'access_denied' })
  expect(
    (await request(oauthDeviceVerifyPath, jsonBody({ userCode: device.user_code }))).status,
  ).toBe(400)

  const expired = await startDevice(app)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + expired.expires_in * 1000)
  try {
    expect(await (await expired.poll()).json()).toMatchObject({ error: 'expired_token' })
    expect(
      (await request(oauthDeviceVerifyPath, jsonBody({ userCode: expired.user_code }))).status,
    ).toBe(400)
  } finally {
    clock.mockRestore()
  }
})

test('device state follows OAuth app changes, token clearing and session revocation', async () => {
  const owner = await browserSession('device-state-owner@zixiaolabs.com')
  const app = await registerApp(owner, 'docs:read')
  const path = `${oauthAppsPath}/${app.clientId}`
  const change = (suffix: string, method = 'DELETE', body?: object) => {
    const init = jsonBody(body ?? {}, owner)
    return request(path + suffix, { ...init, method })
  }
  const approved = await startDevice(app)
  const pending = await startDevice(app)
  const headers = await enterDeviceCode(pending.user_code, owner)
  expect((await deviceDecision(await enterDeviceCode(approved.user_code, owner))).status).toBe(303)
  expect(await (await change('/tokens')).json()).toMatchObject({ revoked: 1 })
  expect(await (await approved.poll()).json()).toMatchObject({ error: 'expired_token' })
  expect(await (await request(oauthConsentPath, { headers })).json()).toMatchObject({
    stage: 'approve',
  })
  expect((await change('', 'PATCH', { audience: 'all', scopes: ['docs:read'] })).status).toBe(200)
  expect((await request(oauthConsentPath, { headers })).status).toBe(409)
  expect(await (await pending.poll()).json()).toMatchObject({ error: 'expired_token' })
  const sessionBound = await startDevice(app)
  const reader = await browserSession('device-logout@example.org', 'github')
  expect((await deviceDecision(await enterDeviceCode(sessionBound.user_code, reader))).status).toBe(
    303,
  )
  expect(
    (await request('/api/auth/logout', { method: 'POST', headers: { origin, cookie: reader } }))
      .status,
  ).toBe(200)
  expect(await (await sessionBound.poll()).json()).toMatchObject({ error: 'expired_token' })
  const unregistered = await startDevice(app)
  expect((await change('')).status).toBe(200)
  expect(await (await unregistered.poll()).json()).toMatchObject({ error: 'expired_token' })
})

test('browser code lookup commits a shared limit even on unsuccessful attempts', async () => {
  const app = await registerApp(
    await browserSession('device-limit-owner@zixiaolabs.com'),
    'docs:read',
  )
  const device = await startDevice(app)
  const current = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(current)
  const bucket = Math.floor(current / 60000)
  try {
    await store().query(
      `INSERT INTO oauth_device_verification_limits VALUES ($1, 299)
       ON CONFLICT (bucket) DO UPDATE SET count=299`,
      [bucket],
    )
    const unknown = device.user_code.replace(/^./, (first) => (first === 'Z' ? 'Y' : 'Z'))
    expect((await request(oauthDeviceVerifyPath, jsonBody({ userCode: unknown }))).status).toBe(400)
    expect(
      (await request(oauthDeviceVerifyPath, jsonBody({ userCode: device.user_code }))).status,
    ).toBe(429)
    clock.mockReturnValue(current + 60000)
    expect(
      (await request(oauthDeviceVerifyPath, jsonBody({ userCode: device.user_code }))).status,
    ).toBe(200)
  } finally {
    clock.mockRestore()
  }
})

test('a real MCP SDK client discovers OAuth and manages the same grants as the admin API', async () => {
  const cookie = await browserSession(adminEmail)
  const scopes = ['docs:read', 'oauth:apps', scope] satisfies OAuthScope[]
  const registered = {
    client_id: (await registerApp(cookie, scopes)).clientId,
    issuer: origin,
  }
  let tokens: OAuthTokens | undefined
  let authorizationUrl: URL | undefined
  let verifier = ''
  const provider: OAuthClientProvider = {
    redirectUrl: callback,
    clientMetadata: { redirect_uris: [callback], token_endpoint_auth_method: 'none' },
    clientInformation: () => registered,
    tokens: () => tokens,
    saveTokens: (value) => {
      tokens = value
    },
    state: () => 'client-state',
    redirectToAuthorization: (url) => {
      authorizationUrl = url
    },
    codeVerifier: () => verifier,
    saveCodeVerifier: (value) => {
      verifier = value
    },
  }
  const client = new Client({ name: 'test-client', version: '1.0' })
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    fetch: request,
    authProvider: provider,
  })
  await expect(client.connect(transport)).rejects.toThrow()
  expect(registered).toBeDefined()
  expect(authorizationUrl?.pathname).toBe(`${oauth}/authorize`)
  expect(authorizationUrl?.searchParams.get('resource')).toBe(resource)
  const params = await approve(await request(authorizationUrl!), cookie)
  await transport.finishAuth(params.get('code')!)
  expect(tokens).toMatchObject({
    access_token: expect.stringMatching(/^zxm_/),
    refresh_token: expect.stringMatching(/^zxr_/),
    scope: scopes.join(' '),
    token_type: 'Bearer',
  })
  expect(tokens!.expires_in).toBeGreaterThan(0)
  expect(tokens!.expires_in).toBeLessThanOrEqual(1800)
  expect(
    await store().one(
      `SELECT g.credential_hash, r.token_hash FROM mcp_grants g
     JOIN oauth_refresh_tokens r ON r.flow_id=g.flow_id
     WHERE g.client_hash=$1 AND NOT r.used`,
      [hash(registered.client_id)],
    ),
  ).toMatchObject({
    credential_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    token_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
  })

  await client.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      fetch: request,
      authProvider: provider,
    }),
  )
  try {
    const initial = tokens!
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + initial.expires_in! * 1000)
    try {
      expect((await client.listTools()).tools).not.toHaveLength(0)
      expect(tokens?.access_token).not.toBe(initial.access_token)
      expect(tokens?.refresh_token).not.toBe(initial.refresh_token)
    } finally {
      clock.mockRestore()
    }
    const register = 'register_publish_repository'
    const unregister = 'unregister_publish_repository'
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      'search_documents',
      'get_document',
      'list_oauth_apps',
      'register_oauth_app',
      'update_oauth_app_scopes',
      'clear_oauth_app_tokens',
      'unregister_oauth_app',
      register,
      unregister,
    ])
    expect(await client.callTool({ name: 'list_oauth_apps' })).toMatchObject({
      structuredContent: {
        apps: expect.arrayContaining([
          expect.objectContaining({ clientId: registered.client_id, scopes, activeTokens: 1 }),
        ]),
      },
    })
    const repository = { id: '123456', repository: 'zixiao-labs/Handbook' }
    expect(
      await client.callTool({
        name: register,
        arguments: { ...repository, repository: 'other/handbook' },
      }),
    ).toMatchObject({ isError: true })
    expect(await client.callTool({ name: register, arguments: repository })).toMatchObject({
      structuredContent: { id: repository.id, repository: 'zixiao-labs/handbook' },
    })
    expect(await canPublish(repository.id, 'zixiao-labs/handbook')).toBe(true)
    expect(await client.callTool({ name: register, arguments: repository })).toMatchObject({
      isError: true,
    })
    const adminList = await request('/api/admin/repositories', { headers: { cookie } })
    expect(await adminList.json()).toMatchObject({ repositories: [{ id: repository.id }] })
    const db = store()
    await db.query('INSERT INTO collections VALUES ($1, $2, $3, $4, $5)', [
      'handbook',
      'zixiao-labs/handbook',
      repository.id,
      'a'.repeat(40),
      1,
    ])
    expect(
      await client.callTool({ name: unregister, arguments: { id: repository.id } }),
    ).toMatchObject({ structuredContent: { id: repository.id, removed: true } })
    expect(await canPublish(repository.id, 'zixiao-labs/handbook')).toBe(false)
    expect(await db.one('SELECT 1 FROM collections WHERE name=$1', ['handbook'])).toBeDefined()
    expect(
      await client.callTool({ name: unregister, arguments: { id: repository.id } }),
    ).toMatchObject({ structuredContent: { id: repository.id, removed: false } })

    const headers = bearer(tokens!.access_token)
    expect((await request('/api/admin/repositories', { headers })).status).toBe(401)
    expect((await request('/api/cli/users', { headers })).status).toBe(401)
    expect((await request('/api/publish', { method: 'POST', headers })).status).toBe(401)
    expect((await request(resource, { headers: { cookie } })).status).toBe(401)
    expect((await request(resource, { headers: bearer(`zxc_${opaque()}`) })).status).toBe(401)
    expect(
      (await request(resource, { headers: { ...headers, origin: 'https://other.example' } }))
        .status,
    ).toBe(403)
    expect((await request(resource, { headers })).status).toBe(405)
    vi.stubEnv('PORTAL_ADMIN_EMAILS', '')
    expect((await request(resource, { headers })).status).toBe(401)
    expect(
      await (await refreshTokens(registered.client_id, tokens!.refresh_token!)).json(),
    ).toMatchObject({ error: 'invalid_grant' })
    vi.stubEnv('PORTAL_ADMIN_EMAILS', adminEmail)
    vi.stubEnv('PORTAL_SECRET', 'rotated-test-secret')
    expect((await request(resource, { headers })).status).toBe(401)
    vi.stubEnv('PORTAL_SECRET', testSecret)
    expect(
      (
        await request(
          `${oauth}/revoke`,
          form({ token: tokens!.access_token, client_id: registered.client_id }),
        )
      ).status,
    ).toBe(200)
    expect((await request(resource, { headers })).status).toBe(401)
  } finally {
    vi.stubEnv('PORTAL_ADMIN_EMAILS', adminEmail)
    vi.stubEnv('PORTAL_SECRET', testSecret)
    await client.close()
  }
})

test('OAuth requires explicit email-admin approval, exact bindings and a single-use code', async () => {
  const challenge = await request(resource)
  expect(challenge.status).toBe(401)
  expect(challenge.headers.get('www-authenticate')).toContain(
    `${origin}/.well-known/oauth-protected-resource/api/mcp`,
  )
  const github = await browserSession(adminEmail, 'github')
  const admin = await browserSession(adminEmail)
  const member = await browserSession('member@zixiaolabs.com')
  const { pending, verifier, client_id } = await startFlow()
  const pendingCookie = cookieFrom(pending)
  const consents = (session: string, method = 'GET', source?: string) =>
    request(`${oauth}/consent`, {
      method,
      headers: {
        cookie: `${session}; ${pendingCookie}`,
        ...(source ? { origin: source } : {}),
      },
    })
  expect(await (await consents('')).json()).toMatchObject({ stage: 'work-email' })
  expect(await (await consents(github)).json()).toMatchObject({ stage: 'work-email' })
  expect((await consents(github, 'POST', origin)).status).toBe(403)
  expect((await consents(member)).status).toBe(403)
  expect((await consents(admin, 'POST', 'https://other.example')).status).toBe(403)
  expect(
    (
      await request(`${oauth}/consent`, {
        headers: { cookie: `${admin}; ${pendingCookie}tampered` },
      })
    ).status,
  ).toBe(400)

  const denied = await approve((await startFlow()).pending, admin, 'deny')
  expect(denied.get('error')).toBe('access_denied')
  expect(denied.has('code')).toBe(false)
  const code = (await approve(pending, admin)).get('code')!
  const exchange = (overrides: Record<string, string> = {}) =>
    request(
      `${oauth}/token`,
      form({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri: callback,
        resource,
        code,
        code_verifier: verifier,
        ...overrides,
      }),
    )
  const invalidBindings: Record<string, string>[] = [
    { code_verifier: opaque() },
    { redirect_uri: `${callback}/other` },
    { client_id: 'another-client' },
  ]
  for (const overrides of invalidBindings) {
    expect(await (await exchange(overrides)).json()).toMatchObject({ error: 'invalid_grant' })
  }
  expect(await (await exchange({ resource: `${origin}/api/publish` })).json()).toMatchObject({
    error: 'invalid_target',
  })
  const { access_token, refresh_token } = (await (await exchange()).json()) as OAuthTokens
  expect(access_token).toMatch(/^zxm_/)
  expect(await (await exchange()).json()).toMatchObject({ error: 'invalid_grant' })
  expect((await request(resource, { headers: bearer(access_token) })).status).toBe(405)
  expect(
    (await request(`${oauth}/revoke`, form({ token: access_token, client_id: 'another-client' })))
      .status,
  ).toBe(200)
  expect((await request(resource, { headers: bearer(access_token) })).status).toBe(405)
  const db = store()
  const setExpiry = (expires: number) =>
    db.query(
      `UPDATE mcp_grants SET expires=$1
    WHERE credential_hash IS NOT NULL AND code_challenge IS NULL AND client_hash=$2`,
      [expires, hash(client_id)],
    )
  await setExpiry(1)
  expect((await request(resource, { headers: bearer(access_token) })).status).toBe(401)
  await setExpiry(Math.floor(Date.now() / 1000) + 60)
  expect(
    (await request('/api/auth/logout', { method: 'POST', headers: { origin, cookie: admin } }))
      .status,
  ).toBe(200)
  expect((await request(resource, { headers: bearer(access_token) })).status).toBe(401)
  expect(await (await refreshTokens(client_id, refresh_token!)).json()).toMatchObject({
    error: 'invalid_grant',
  })

  const wrongRedirect = (await startFlow({ redirect_uri: `${callback}/other` })).pending
  expect(wrongRedirect.status).toBe(400)
  expect(wrongRedirect.headers.get('location')).toBeNull()
  for (const [overrides, code] of [
    [{ resource: `${origin}/api/publish` }, 'invalid_target'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ scope: 'admin:users' }, 'invalid_scope'],
  ] as const) {
    const { pending } = await startFlow(overrides)
    expect(new URL(pending.headers.get('location')!).searchParams.get('error')).toBe(code)
    expect(pending.headers.get('set-cookie')).toBeNull()
  }
})

function exchangeCode(flow: Awaited<ReturnType<typeof startFlow>>, code: string, overrides = {}) {
  return request(
    `${oauth}/token`,
    form({
      grant_type: 'authorization_code',
      client_id: flow.client_id,
      redirect_uri: callback,
      code,
      code_verifier: flow.verifier,
      resource,
      ...overrides,
    }),
  )
}

function refreshTokens(clientId: string, token: string, overrides: Record<string, string> = {}) {
  return request(
    `${oauth}/token`,
    form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: token, ...overrides }),
  )
}

async function tokensFor(app: OAuthApp, cookie: string, scope = app.scopes.join(' ')) {
  const flow = await startFlow({ scope }, app)
  const code = (await approve(flow.pending, cookie)).get('code')!
  const issued = await exchangeCode(flow, code)
  expect(issued.status).toBe(200)
  return (await issued.json()) as OAuthTokens & { refresh_token: string; expires_in: number }
}

async function tokenFor(app: OAuthApp, cookie: string) {
  const tokens = await tokensFor(app, cookie)
  expect(tokens.scope).toBe(app.scopes.join(' '))
  return tokens.access_token
}

test('refresh is bound to the OAuth client, MCP resource and original consent', async () => {
  const owner = await browserSession('refresh-owner@zixiaolabs.com')
  const app = await registerApp(owner, ['docs:read', 'oauth:apps'])
  const other = await registerApp(owner, 'docs:read')
  const first = await tokensFor(app, owner, 'docs:read')
  expect((await request(resource, { headers: bearer(first.refresh_token) })).status).toBe(401)
  for (const [clientId, token, fields, error] of [
    [app.clientId, '', {}, 'invalid_request'],
    [app.clientId, first.access_token, {}, 'invalid_grant'],
    [other.clientId, first.refresh_token, {}, 'invalid_grant'],
    [app.clientId, first.refresh_token, { resource: `${origin}/api/publish` }, 'invalid_target'],
    [app.clientId, first.refresh_token, { scope: 'docs:read oauth:apps' }, 'invalid_scope'],
  ] as const) {
    const rejected = await refreshTokens(clientId, token, fields)
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ error })
  }
  const renewed = await refreshTokens(app.clientId, first.refresh_token, { resource })
  expect(renewed.status).toBe(200)
  expect(renewed.headers.get('cache-control')).toBe('no-store')
  expect(renewed.headers.get('pragma')).toBe('no-cache')
  const next = (await renewed.json()) as OAuthTokens
  expect(next.scope).toBe('docs:read')
  expect(next.refresh_token).not.toBe(first.refresh_token)
  expect(await mcpAccess(first.access_token, resource)).toBeUndefined()

  const full = await tokensFor(app, owner)
  const narrowed = (await (
    await refreshTokens(app.clientId, full.refresh_token, { scope: 'docs:read' })
  ).json()) as OAuthTokens
  expect(await mcpAccess(narrowed.access_token, resource)).toMatchObject({ scopes: ['docs:read'] })
  const restored = await refreshTokens(app.clientId, narrowed.refresh_token!)
  expect(await restored.json()).toMatchObject({ scope: 'docs:read oauth:apps' })
})

test('concurrent reuse of a refresh token revokes the entire rotation chain', async () => {
  const owner = await browserSession('refresh-replay@zixiaolabs.com')
  const app = await registerApp(owner, 'docs:read')
  const { refresh_token } = await tokensFor(app, owner)
  const results = await Promise.all([
    refreshTokens(app.clientId, refresh_token),
    refreshTokens(app.clientId, refresh_token),
  ])
  expect(results.map(({ status }) => status).sort()).toEqual([200, 400])
  expect(await results.find(({ ok }) => !ok)!.json()).toMatchObject({ error: 'invalid_grant' })
  const rotated = (await results.find(({ ok }) => ok)!.json()) as OAuthTokens
  expect(await mcpAccess(rotated.access_token, resource)).toBeUndefined()
  expect(await (await refreshTokens(app.clientId, rotated.refresh_token!)).json()).toMatchObject({
    error: 'invalid_grant',
  })
})

test('refresh after access expiry remains capped by the original session deadline', async () => {
  const owner = await browserSession('refresh-lifetime@zixiaolabs.com')
  const deadline = decodeJwt(owner.split('=')[1]).exp!
  const app = await registerApp(owner, 'docs:read')
  const first = await tokensFor(app, owner)
  const clock = vi.spyOn(Date, 'now').mockReturnValue((deadline - 10) * 1000)
  try {
    // A new consent prunes expired grants, but must retain refreshable ones.
    const second = await tokensFor(app, owner)
    expect(await mcpAccess(first.access_token, resource)).toBeUndefined()
    expect(
      await (await request(oauthAppsPath, { headers: { cookie: owner } })).json(),
    ).toMatchObject({ apps: [{ clientId: app.clientId, activeTokens: 2 }] })

    const { access_token, refresh_token, expires_in } = (await (
      await refreshTokens(app.clientId, first.refresh_token)
    ).json()) as OAuthTokens
    expect(expires_in).toBe(10)
    expect(await mcpAccess(access_token, resource)).toBeDefined()
    clock.mockReturnValue(deadline * 1000)
    expect(await mcpAccess(access_token, resource)).toBeUndefined()
    for (const token of [refresh_token!, second.refresh_token])
      expect(await (await refreshTokens(app.clientId, token)).json()).toMatchObject({
        error: 'invalid_grant',
      })
  } finally {
    clock.mockRestore()
  }
})

test('revocation and app clearing disable refresh even after the access token expires', async () => {
  const owner = await browserSession('refresh-revoke@zixiaolabs.com')
  const app = await registerApp(owner, 'docs:read')
  const first = await tokensFor(app, owner)
  const second = await tokensFor(app, owner)
  const revoke = () =>
    request(
      `${oauth}/revoke`,
      form({
        client_id: app.clientId,
        token: first.refresh_token,
        token_type_hint: 'refresh_token',
      }),
    )
  expect((await revoke()).status).toBe(200)
  expect((await revoke()).status).toBe(200)
  expect(await mcpAccess(first.access_token, resource)).toBeUndefined()
  expect(await (await refreshTokens(app.clientId, first.refresh_token)).json()).toMatchObject({
    error: 'invalid_grant',
  })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + second.expires_in * 1000)
  try {
    expect(await mcpAccess(second.access_token, resource)).toBeUndefined()
    const cleared = await request(`${oauthAppsPath}/${app.clientId}/tokens`, {
      method: 'DELETE',
      headers: { origin, cookie: owner },
    })
    expect(await cleared.json()).toMatchObject({ revoked: 1 })
    expect(await (await refreshTokens(app.clientId, second.refresh_token)).json()).toMatchObject({
      error: 'invalid_grant',
    })
  } finally {
    clock.mockRestore()
  }
})

async function connect(token: string) {
  const client = new Client({ name: 'test-client', version: '1.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      fetch: request,
      requestInit: { headers: bearer(token) },
    }),
  )
  return client
}

test('rollback with the same database and secret cannot treat new read-only grants as admin writes', async () => {
  const admin = await browserSession(adminEmail)
  const app = await registerApp(admin, 'docs:read')
  const flow = await startFlow({}, app)
  const pending = cookieFrom(flow.pending).split('=')[1]

  // Freeze the previous release's type/key and DB predicates (f85340b).
  // That release authorized all recognized administrator bearers to write
  // repository grants and never consulted oauth_apps or its scope.
  const legacyType = 'portal-mcp-consent+jwt'
  const legacyKey = createHmac('sha256', testSecret).update(legacyType).digest()
  const verifyLegacyConsent = (value: string) =>
    jwtVerify(value, legacyKey, {
      algorithms: ['HS256'],
      typ: legacyType,
      issuer: origin,
      audience: resource,
    })
  const legacyConsent = await new SignJWT(decodeJwt(pending))
    .setProtectedHeader({ alg: 'HS256', typ: legacyType })
    .sign(legacyKey)
  await expect(verifyLegacyConsent(legacyConsent)).resolves.toMatchObject({
    payload: { client_hash: hash(app.clientId) },
  })
  await expect(verifyLegacyConsent(pending)).rejects.toThrow()
  expect(
    (
      await request(`${oauth}/consent`, {
        headers: { cookie: `${admin}; portal_mcp_consent=${legacyConsent}` },
      })
    ).status,
  ).toBe(400)

  const legacyDigest = (value: string) =>
    createHmac('sha256', testSecret).update('portal-mcp-credential\0').update(value).digest('hex')
  const db = store()
  const time = Math.floor(Date.now() / 1000)
  const adminGrant = `SELECT g.flow_id FROM mcp_grants g
    JOIN sessions s ON s.hash=g.session_hash JOIN users u ON u.id=s.user_id
    WHERE g.credential_hash=$1 AND g.resource=$2 AND g.expires>$3 AND s.expires>$3
      AND u.employee=1 AND u.email=$4
      AND NOT EXISTS (SELECT 1 FROM suspended_users WHERE user_id=u.id)`
  const legacyFindCode = (value: string) =>
    db.one(`${adminGrant} AND g.client_hash=$5 AND g.redirect_uri=$6 AND g.code_challenge=$7`, [
      legacyDigest(value),
      resource,
      time,
      adminEmail,
      hash(app.clientId),
      callback,
      hash(flow.verifier),
    ])
  const legacyFindToken = (value: string) =>
    db.one(`${adminGrant} AND g.code_challenge IS NULL`, [
      legacyDigest(value),
      resource,
      time,
      adminEmail,
    ])

  // Positive controls: even with otherwise valid session, client, redirect,
  // PKCE, expiry and admin role, the two releases only accept their own digests.
  const legacyCode = opaque()
  const legacyToken = `zxm_${opaque()}`
  for (const [value, challenge] of [
    [legacyCode, hash(flow.verifier)],
    [legacyToken, null],
  ] as const) {
    await db.query(
      `INSERT INTO mcp_grants
      (flow_id, credential_hash, session_hash, client_hash, resource, redirect_uri, code_challenge, expires, scopes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'docs:read')`,
      [
        opaque(),
        legacyDigest(value),
        hash(admin.split('=')[1]),
        hash(app.clientId),
        resource,
        callback,
        challenge,
        time + 60,
      ],
    )
  }
  expect(await legacyFindCode(legacyCode)).toBeDefined()
  expect(await legacyFindToken(legacyToken)).toBeDefined()
  expect(await (await exchangeCode(flow, legacyCode)).json()).toMatchObject({
    error: 'invalid_grant',
  })
  expect((await request(resource, { headers: bearer(legacyToken) })).status).toBe(401)

  const code = (await approve(flow.pending, admin)).get('code')!
  expect(await legacyFindCode(code)).toBeUndefined()
  const issued = await exchangeCode(flow, code)
  expect(issued.status).toBe(200)
  const { access_token, scope } = await issued.json()
  expect(scope).toBe('docs:read')
  expect(await legacyFindToken(access_token)).toBeUndefined()
  // The immediately preceding release used v2 credentials but likewise could
  // not distinguish a granted subset from the registered app's full scope.
  const v2Type = 'portal-oauth-v2-consent+jwt'
  const v2Key = createHmac('sha256', testSecret).update(v2Type).digest()
  await expect(jwtVerify(pending, v2Key, { typ: v2Type })).rejects.toThrow()
  const v2Digest = createHmac('sha256', testSecret)
    .update('portal-oauth-v2-token\0')
    .update(access_token)
    .digest('hex')
  expect(
    await db.one('SELECT 1 FROM mcp_grants WHERE credential_hash=$1', [v2Digest]),
  ).toBeUndefined()
  expect((await request(resource, { headers: bearer(access_token) })).status).toBe(405)
})

test('employee apps share one lifecycle between the account API and MCP; visitors can only read', async () => {
  const owner = await browserSession('app-owner@zixiaolabs.com')
  const colleague = await browserSession('app-colleague@zixiaolabs.com')
  const visitor = await browserSession('reader@example.org', 'github')
  const registration = {
    name: 'Docs reader',
    redirectUris: [callback],
    scope: 'docs:read',
  } as const
  expect((await request(oauthAppsPath, jsonBody(registration))).status).toBe(401)
  expect((await request(oauthAppsPath, jsonBody(registration, visitor))).status).toBe(403)
  expect((await request(oauthAppsPath, { headers: { cookie: visitor } })).status).toBe(403)
  expect((await request(`${oauth}/register`, jsonBody(registration, owner))).status).toBe(404)
  const metadata = await request('/.well-known/oauth-authorization-server')
  expect(await metadata.json()).not.toHaveProperty('registration_endpoint')
  expect((await request(oauthAppsPath, jsonBody({ ...registration, scope }, owner))).status).toBe(
    403,
  )
  for (const redirect of [
    'http://example.org/callback',
    `${callback}#fragment`,
    `${callback}?error_description=x`,
  ]) {
    expect(
      (await request(oauthAppsPath, jsonBody({ ...registration, redirectUris: [redirect] }, owner)))
        .status,
    ).toBe(400)
  }

  expect(
    (await request(oauthAppsPath, jsonBody({ ...registration, audience: 'unknown' }, owner)))
      .status,
  ).toBe(400)
  const app = await registerApp(owner, 'docs:read', 'all')
  expect(app.audience).toBe('all')
  const path = `${oauthAppsPath}/${app.clientId}`
  const flow = await startFlow({}, app)
  expect(
    await (
      await request(`${oauth}/consent`, { headers: { cookie: cookieFrom(flow.pending) } })
    ).json(),
  ).toMatchObject({ stage: 'sign-in', appName: app.name, scopes: ['docs:read'] })
  const first = await tokenFor(app, visitor)
  const second = await tokenFor(app, colleague)
  expect(await mcpAccess(first, resource)).toMatchObject({ user: { email: 'reader@example.org' } })
  const client = await connect(first)
  try {
    const db = store()
    await db.query('INSERT INTO collections VALUES ($1, $2, $3, $4, $5)', [
      'mcp-docs',
      'zixiao-labs/mcp-docs',
      '999',
      'a'.repeat(40),
      1,
    ])
    await db.query('INSERT INTO articles VALUES ($1, $2, $3, $4, $5, $6)', [
      'mcp-docs',
      'guide/install',
      'Install Portal',
      'Public setup',
      '<p>Public setup</p>',
      'markdown',
    ])
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      'search_documents',
      'get_document',
    ])
    expect(
      await client.callTool({
        name: 'search_documents',
        arguments: { query: 'INSTALL', collection: 'mcp-docs' },
      }),
    ).toMatchObject({
      structuredContent: {
        documents: [{ slug: 'guide/install', url: `${origin}/docs/mcp-docs/guide/install` }],
        nextOffset: null,
      },
    })
    expect(
      await client.callTool({
        name: 'get_document',
        arguments: { collection: 'mcp-docs', slug: 'guide/install' },
      }),
    ).toMatchObject({ structuredContent: { html: '<p>Public setup</p>' } })
    expect(
      await client.callTool({
        name: 'get_document',
        arguments: { collection: 'mcp-docs', slug: 'missing' },
      }),
    ).toMatchObject({ isError: true })
    for (const name of ['register_oauth_app', 'register_publish_repository']) {
      expect(await client.callTool({ name, arguments: {} })).toMatchObject({ isError: true })
    }
    expect((await request(oauthAppsPath, { headers: bearer(first) })).status).toBe(401)
  } finally {
    await client.close()
  }
  expect(
    (await request(path, { method: 'DELETE', headers: { origin, cookie: colleague } })).status,
  ).toBe(404)
  expect(
    (await request(`${path}/tokens`, { method: 'DELETE', headers: { cookie: owner } })).status,
  ).toBe(403)
  expect(await (await request(oauthAppsPath, { headers: { cookie: owner } })).json()).toMatchObject(
    { apps: [{ clientId: app.clientId, activeTokens: 2 }] },
  )
  const approved = (await approve(flow.pending, visitor)).get('code')!

  const manager = await registerApp(owner, 'oauth:apps')
  const managerFlow = await startFlow({}, manager)
  const managerConsent = `${oauth}/consent`
  const managerHeaders = (cookie: string) => ({
    cookie: `${cookie}; ${cookieFrom(managerFlow.pending)}`,
    origin,
  })
  expect((await request(managerConsent, { headers: managerHeaders(colleague) })).status).toBe(403)
  const { id } = await (await request(managerConsent, { headers: managerHeaders(owner) })).json()
  const anotherOwnerSession = await browserSession('app-owner@zixiaolabs.com')
  expect(
    (
      await request(
        managerConsent,
        form({ id, decision: 'approve' }, managerHeaders(anotherOwnerSession)),
      )
    ).status,
  ).toBe(400)
  const control = await connect(await tokenFor(manager, owner))
  try {
    expect(await control.callTool({ name: 'list_oauth_apps' })).toMatchObject({
      structuredContent: {
        apps: expect.arrayContaining([expect.objectContaining({ clientId: app.clientId })]),
      },
    })
    expect(
      await control.callTool({ name: 'register_oauth_app', arguments: { ...registration, scope } }),
    ).toMatchObject({ isError: true })
    expect(
      await control.callTool({ name: 'register_oauth_app', arguments: registration }),
    ).toMatchObject({
      structuredContent: { scopes: ['docs:read'], audience: 'owner', activeTokens: 0 },
    })
    const other = await registerApp(colleague, 'docs:read')
    expect(
      await control.callTool({
        name: 'unregister_oauth_app',
        arguments: { clientId: other.clientId },
      }),
    ).toMatchObject({ isError: true })
    expect(
      await control.callTool({
        name: 'clear_oauth_app_tokens',
        arguments: { clientId: app.clientId },
      }),
    ).toMatchObject({ structuredContent: { revoked: 3 } })
    expect(await (await exchangeCode(flow, approved)).json()).toMatchObject({
      error: 'invalid_grant',
    })
    const consentHeaders = { origin, cookie: `${visitor}; ${cookieFrom(flow.pending)}` }
    const { id: consumed } = await (
      await request(`${oauth}/consent`, { headers: consentHeaders })
    ).json()
    expect(
      (
        await request(
          `${oauth}/consent`,
          form({ id: consumed, decision: 'approve' }, consentHeaders),
        )
      ).status,
    ).toBe(409)
    for (const token of [first, second])
      expect((await request(resource, { headers: bearer(token) })).status).toBe(401)
    const replaced = await tokenFor(app, visitor)
    expect((await request(resource, { headers: bearer(replaced) })).status).toBe(405)
    const pending = await startFlow({}, app)
    expect(
      await control.callTool({
        name: 'unregister_oauth_app',
        arguments: { clientId: app.clientId },
      }),
    ).toMatchObject({ structuredContent: { removed: true } })
    expect(
      (
        await request(`${oauth}/consent`, {
          headers: { cookie: `${visitor}; ${cookieFrom(pending.pending)}` },
        })
      ).status,
    ).toBe(403)
    expect((await startFlow({}, app)).pending.status).toBe(400)
    expect((await request(resource, { headers: bearer(replaced) })).status).toBe(401)
  } finally {
    await control.close()
  }
})

test('authorization and MCP tools use the approved subset, not the app allowlist', async () => {
  const owner = await browserSession(adminEmail)
  const githubOwner = await browserSession(adminEmail, 'github')
  const visitor = await browserSession('subset-reader@example.org', 'github')
  const app = await registerApp(owner, ['oauth:apps', 'docs:read'], 'all')
  expect(app.scopes).toEqual(['docs:read', 'oauth:apps'])

  for (const scope of ['', 'docs:read docs:repositories']) {
    const { pending } = await startFlow({ scope }, app)
    expect(new URL(pending.headers.get('location')!).searchParams.get('error')).toBe(
      'invalid_scope',
    )
  }
  const full = await startFlow({ scope: 'oauth:apps docs:read' }, app)
  const fullHeaders = (session: string) => ({
    cookie: `${session}; ${cookieFrom(full.pending)}`,
    origin,
  })
  expect((await request(`${oauth}/consent`, { headers: fullHeaders(visitor) })).status).toBe(403)
  expect(
    await (await request(`${oauth}/consent`, { headers: fullHeaders(githubOwner) })).json(),
  ).toMatchObject({ stage: 'work-email', scopes: app.scopes })

  const flow = await startFlow({ scope: 'docs:read' }, app)
  const view = await request(`${oauth}/consent`, {
    headers: { cookie: `${visitor}; ${cookieFrom(flow.pending)}` },
  })
  expect(await view.json()).toMatchObject({ stage: 'approve', scopes: ['docs:read'] })
  const code = (await approve(flow.pending, visitor)).get('code')!
  const { access_token, scope: issued } = await (
    await exchangeCode(flow, code, { scope: 'docs:read oauth:apps' })
  ).json()
  expect(issued).toBe('docs:read')
  const client = await connect(access_token)
  try {
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      'search_documents',
      'get_document',
    ])
    expect(await client.callTool({ name: 'list_oauth_apps' })).toMatchObject({ isError: true })
  } finally {
    await client.close()
  }
})

test('owners can replace app scopes without replacing the client ID or reusing old consent', async () => {
  const owner = await browserSession('scope-owner@zixiaolabs.com')
  const other = await browserSession('scope-colleague@zixiaolabs.com')
  const app = await registerApp(owner, ['docs:read', 'oauth:apps'])
  const { clientId } = app
  const path = `${oauthAppsPath}/${clientId}`
  const update = (scopes: string[], cookie = owner, source = origin) => {
    const input = jsonBody({ scopes }, cookie)
    return request(path, {
      ...input,
      method: 'PATCH',
      headers: { ...input.headers, origin: source },
    })
  }

  const { access_token: token, refresh_token } = await tokensFor(app, owner)
  const approved = await startFlow({}, app)
  const code = (await approve(approved.pending, owner)).get('code')!
  const pending = await startFlow({}, app)
  const headers = { cookie: `${owner}; ${cookieFrom(pending.pending)}`, origin }
  const { id } = await (await request(`${oauth}/consent`, { headers })).json()
  expect(id).toBeDefined()
  expect((await update(['docs:read'], '')).status).toBe(401)
  expect((await update(['docs:read'], owner, 'https://elsewhere.example')).status).toBe(403)
  expect((await update(['docs:read'], other)).status).toBe(404)
  expect((await update([])).status).toBe(400)
  expect((await update(['docs:read', 'unknown'])).status).toBe(400)
  expect((await update(['docs:read', 'docs:repositories'])).status).toBe(403)
  expect(await (await update(['oauth:apps', 'docs:read'])).json()).toEqual({
    clientId,
    scopes: app.scopes,
    audience: app.audience,
    changed: false,
  })
  expect((await request(resource, { headers: bearer(token) })).status).toBe(405)

  const updated = ['oauth:apps'] satisfies OAuthScope[]
  expect(await (await update(updated)).json()).toEqual({
    clientId,
    scopes: updated,
    audience: app.audience,
    changed: true,
  })
  expect((await request(resource, { headers: bearer(token) })).status).toBe(401)
  expect(await (await refreshTokens(clientId, refresh_token)).json()).toMatchObject({
    error: 'invalid_grant',
  })
  expect(await (await exchangeCode(approved, code)).json()).toMatchObject({
    error: 'invalid_grant',
  })
  expect((await request(`${oauth}/consent`, { headers })).status).toBe(409)
  expect(await (await request(oauthAppsPath, { headers: { cookie: owner } })).json()).toMatchObject(
    {
      apps: [{ clientId, scopes: updated, redirectUris: [callback], activeTokens: 0 }],
    },
  )

  const current = await tokenFor({ ...app, scopes: updated }, owner)
  const control = await connect(current)
  try {
    const edit = (clientId: string, scopes: OAuthScope[]) =>
      control.callTool({ name: 'update_oauth_app_scopes', arguments: { clientId, scopes } })
    expect(await edit((await registerApp(other, 'docs:read')).clientId, updated)).toMatchObject({
      isError: true,
    })
    expect(await edit(clientId, ['oauth:apps', 'docs:repositories'])).toMatchObject({
      isError: true,
    })
    expect(await edit(clientId, app.scopes)).toMatchObject({
      structuredContent: { clientId, scopes: app.scopes, changed: true },
    })
    expect((await request(resource, { headers: bearer(current) })).status).toBe(401)
    expect(
      (await request(`${oauth}/consent`, form({ id, decision: 'approve' }, headers))).status,
    ).toBe(409)
  } finally {
    await control.close()
  }
})

test('an all-accounts app authorizes a non-owner employee only as their own account', async () => {
  const owner = await browserSession('sharing-owner@zixiaolabs.com')
  const colleagueEmail = 'sharing-colleague@zixiaolabs.com'
  const colleague = await browserSession(colleagueEmail)
  const githubColleague = await browserSession(colleagueEmail, 'github')
  const app = await registerApp(owner, 'oauth:apps', 'all')
  const ownApp = await registerApp(colleague, 'docs:read')
  const flow = await startFlow({}, app)
  const headers = (cookie: string) => ({
    cookie: `${cookie}; ${cookieFrom(flow.pending)}`,
    origin,
  })
  expect(
    await (await request(`${oauth}/consent`, { headers: headers(githubColleague) })).json(),
  ).toMatchObject({ stage: 'work-email' })
  expect(
    (await request(`${oauth}/consent`, form({ decision: 'approve' }, headers(githubColleague))))
      .status,
  ).toBe(403)
  expect(
    await (await request(`${oauth}/consent`, { headers: headers(colleague) })).json(),
  ).toMatchObject({
    stage: 'approve',
    email: colleagueEmail,
  })

  const control = await connect(await tokenFor(app, colleague))
  try {
    expect(await control.callTool({ name: 'list_oauth_apps' })).toMatchObject({
      structuredContent: { apps: [{ clientId: ownApp.clientId }] },
    })
    const edit = (clientId: string, audience: OAuthAudience) =>
      control.callTool({
        name: 'update_oauth_app_scopes',
        arguments: { clientId, scopes: ['docs:read'], audience },
      })
    expect(await edit(app.clientId, 'owner')).toMatchObject({ isError: true })
    expect(await edit(ownApp.clientId, 'all')).toMatchObject({
      structuredContent: { clientId: ownApp.clientId, audience: 'all', changed: true },
    })
  } finally {
    await control.close()
  }

  const adminApp = await registerApp(await browserSession(adminEmail), scope, 'all')
  const adminFlow = await startFlow({}, adminApp)
  expect(
    (
      await request(`${oauth}/consent`, {
        headers: { cookie: `${colleague}; ${cookieFrom(adminFlow.pending)}` },
      })
    ).status,
  ).toBe(403)
})

test('switching an app to owner-only invalidates existing authorization and blocks other accounts', async () => {
  const owner = await browserSession('private-owner@zixiaolabs.com')
  const visitor = await browserSession('private-reader@example.org', 'github')
  const colleague = await browserSession('private-colleague@zixiaolabs.com')
  const app = await registerApp(owner, 'docs:read', 'all')
  const { clientId, scopes } = app
  const token = await tokenFor(app, visitor)
  const approved = await startFlow({}, app)
  const code = (await approve(approved.pending, visitor)).get('code')!
  const pending = await startFlow({}, app)
  const headersFor = (pending: Response, cookie: string) => ({
    cookie: `${cookie}; ${cookieFrom(pending)}`,
    origin,
  })
  const pendingHeaders = headersFor(pending.pending, visitor)
  const { id } = await (await request(`${oauth}/consent`, { headers: pendingHeaders })).json()
  expect(id).toBeDefined()

  const update = (body: object, actor = owner) =>
    request(`${oauthAppsPath}/${clientId}`, {
      ...jsonBody({ scopes, ...body }, actor),
      method: 'PATCH',
    })
  expect((await update({ audience: 'unknown' })).status).toBe(400)
  expect((await update({ audience: 'owner' }, colleague)).status).toBe(404)
  expect(await (await update({})).json()).toEqual({
    clientId,
    scopes,
    audience: 'all',
    changed: false,
  })
  expect((await request(resource, { headers: bearer(token) })).status).toBe(405)
  expect(await (await update({ audience: 'owner' })).json()).toEqual({
    clientId,
    scopes,
    audience: 'owner',
    changed: true,
  })
  expect((await request(resource, { headers: bearer(token) })).status).toBe(401)
  expect(await (await exchangeCode(approved, code)).json()).toMatchObject({
    error: 'invalid_grant',
  })
  expect(
    (await request(`${oauth}/consent`, form({ id, decision: 'approve' }, pendingHeaders))).status,
  ).toBe(409)
  expect(await (await request(oauthAppsPath, { headers: { cookie: owner } })).json()).toMatchObject(
    {
      apps: [{ clientId, scopes, redirectUris: [callback], audience: 'owner', activeTokens: 0 }],
    },
  )

  const privateFlow = await startFlow({}, app)
  const { id: ownerApproval } = await (
    await request(`${oauth}/consent`, { headers: headersFor(privateFlow.pending, owner) })
  ).json()
  expect(ownerApproval).toBeDefined()
  for (const cookie of [visitor, colleague]) {
    const headers = headersFor(privateFlow.pending, cookie)
    expect((await request(`${oauth}/consent`, { headers })).status).toBe(403)
    expect(
      (await request(`${oauth}/consent`, form({ id: ownerApproval, decision: 'approve' }, headers)))
        .status,
    ).toBe(403)
  }
  const ownerToken = await tokenFor(app, owner)
  expect(await mcpAccess(ownerToken, resource)).toMatchObject({
    user: { email: 'private-owner@zixiaolabs.com' },
  })
})
