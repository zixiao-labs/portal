import type { AccountInfo } from '../account-info'
import { oauthAppsPath } from '../oauth-app-info'
import { passkeyLoginPath, passkeysPath } from '../passkey-info'
import { adminAccess, adminApi, cliApi } from './admin'
import { checkCode, finishGithub, sendCode, startGithub } from './auth'
import { config } from './config'
import { checkOrigin, HttpError, json, readJson } from './http'
import { mcp } from './mcp'
import { mcpOAuth, mcpPath } from './mcp-auth'
import { oauthAppsApi } from './oauth-apps'
import { passkeyOptions, passkeyVerify, passkeysApi } from './passkeys'
import { publish } from './publish'
import { removeSession, session } from './session'

export async function api(request: Request, path: string) {
  const { method } = request
  const { origin } = config()
  try {
    if (path === '/api/auth/entry' && (method === 'GET' || method === 'HEAD')) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: (await session(request)) ? '/account' : '/login',
          'Cache-Control': 'private, no-store',
          'X-Robots-Tag': 'noindex',
        },
      })
    }
    if (path === '/api/auth/github' && method === 'GET') return await startGithub(request)
    if (path === '/api/auth/github/callback' && method === 'GET') return await finishGithub(request)
    if (path === '/api/publish' && method === 'POST') return json(await publish(request))
    if (path === mcpPath) return await mcp(request, origin)
    if (path.startsWith(`${mcpPath}/oauth/`)) return await mcpOAuth(request, path, origin)
    if (path.startsWith('/api/cli/')) return await cliApi(request, path)
    if (method === 'POST' || method === 'PATCH' || method === 'DELETE') checkOrigin(request, origin)
    if (path === passkeysPath) return await passkeysApi(request)
    if (method === 'POST') {
      if (path === `${passkeysPath}/options`) return await passkeyOptions(request, true)
      if (path === `${passkeysPath}/verify`) return await passkeyVerify(request, true)
      if (path === `${passkeyLoginPath}/options`) return await passkeyOptions(request, false)
      if (path === `${passkeyLoginPath}/verify`) return await passkeyVerify(request, false)
    }
    if (path === oauthAppsPath || path.startsWith(`${oauthAppsPath}/`))
      return await oauthAppsApi(request, path)
    if (path.startsWith('/api/admin/')) return await adminApi(request, path)
    if (path === '/api/auth/github/link' && method === 'POST')
      return await startGithub(request, true)
    if (path === '/api/auth/email/send' && method === 'POST')
      return await sendCode(await readJson(request, 4096))
    if (path === '/api/auth/email/verify' && method === 'POST')
      return await checkCode(request, await readJson(request, 4096))
    if (path === '/api/auth/logout' && method === 'POST')
      return json({ ok: true }, 200, [await removeSession(request)])

    if (path === '/api/account' && method === 'GET') {
      const current = await session(request)
      if (!current) throw new HttpError(401, '请先登录。')
      const { user } = current
      const access = adminAccess(current)
      const account: AccountInfo = {
        email: user.email,
        employee: Boolean(user.employee),
        github: Boolean(user.github_id),
        adminAccess: access,
        ...(access === 'granted' ? { admin: true } : {}),
      }
      return json(account)
    }
    throw new HttpError(404, '未找到接口。')
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status)
    console.error('Portal API error:', error instanceof Error ? error.name : 'unknown')
    return json({ error: '服务暂时不可用，请稍后再试。' }, 500)
  }
}
