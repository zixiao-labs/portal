import { afterAll, beforeAll, expect, test, vi } from '@lightning-js/lightning'
import { mkdir } from 'node:fs/promises'
import { get, type Server } from 'node:http'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import nodemailer, { type SendMailOptions } from 'nodemailer'
import { chromium, type Browser, type Page } from 'playwright'
import { PNG } from 'pngjs'
import { servePortal } from '../../scripts/http.mjs'
import { deviceGrantType } from '../../src/oauth-app-info'
import { passkeyLoginPath } from '../../src/passkey-info'
import { hash, opaque } from '../../src/server/http'
import { renderArticle, replaceCollection } from '../../src/server/publish'
import { newSession } from '../../src/server/session'
import { testDatabase } from '../database'

const origin = 'http://localhost:4178'
const admin = { id: '2', email: 'admin@zixiaolabs.com', employee: 1, github_id: '23456' }
let session: string
let adminSession: string
let githubAdminSession: string
let server: Server | undefined
let browser: Browser | undefined
let database: Awaited<ReturnType<typeof testDatabase>> | undefined

beforeAll(async () => {
  database = await testDatabase()
  process.env.PORTAL_ORIGIN = origin
  process.env.PORTAL_RUNTIME_MODE = 'test'
  process.env.NODE_ENV = 'production'
  process.env.PORTAL_SECRET = 'fake-browser-test-secret-not-used-in-production'
  process.env.GITHUB_CLIENT_ID = 'fake-client-id'
  process.env.GITHUB_CLIENT_SECRET = 'fake-client-secret'
  process.env.PORTAL_ADMIN_EMAILS = admin.email
  const time = Math.floor(Date.now() / 1000)
  {
    const { db } = database
    await db.query('INSERT INTO users VALUES (1, $1, 1, NULL), ($2, $3, $4, $5), (3, $6, 0, $7)', [
      'employee@zixiaolabs.com',
      admin.id,
      admin.email,
      admin.employee,
      admin.github_id,
      'reader@example.org',
      '12345',
    ])
    await db.query("SELECT setval(pg_get_serial_sequence('users', 'id'), 3)")
    await db.query('INSERT INTO employee_github_links VALUES ($1)', [admin.github_id])
    await db.query('INSERT INTO publish_repositories VALUES ($1, $2)', [
      '1',
      'zixiao-labs/handbook',
    ])
    await replaceCollection(
      {
        repository: 'zixiao-labs/handbook',
        repositoryId: '1',
        revision: 'a'.repeat(40),
        jwtId: 'test-jwt',
        expires: time + 600,
      },
      [
        await renderArticle(
          'guide/start.md',
          '# Handbook\n\nThis document is publicly available.\n\n' +
            '## 安装\n\n> Start with the [document library](/docs).\n\n```sh\npnpm install\n```\n\n' +
            '### 配置\n\n| Setting | Value |\n| --- | --- |\n| Environment | Local |\n\n' +
            '## Troubleshooting\n\n```text\n' +
            'A long example command that should scroll inside its code block, not across the entire mobile page.' +
            '\n```\n',
        ),
      ],
      db,
    )
    // Keep the displayed publication date fixed while session expiry still uses real time.
    await db.query('UPDATE collections SET published=$1 WHERE name=$2', [
      Date.parse('2026-01-01T00:00:00Z') / 1000,
      'handbook',
    ])
  }
  session = (
    await newSession(
      new Request(origin),
      {
        id: '1',
        email: 'employee@zixiaolabs.com',
        employee: 1,
        github_id: null,
      },
      'email',
    )
  ).split(';')[0]
  adminSession = (await newSession(new Request(origin), admin, 'email')).split(';')[0]
  githubAdminSession = (await newSession(new Request(origin), admin, 'github')).split(';')[0]
  const { default: handler } = await import(pathToFileURL(resolve('dist/server/server.mjs')).href)
  server = servePortal(handler, { origin, assets: resolve('dist/client') })
  await new Promise<void>((ok, fail) => {
    server!.once('error', fail).listen(4178, '127.0.0.1', ok)
  })
  browser = await chromium.launch()
  await mkdir('artifacts', { recursive: true })
})

afterAll(async () => {
  await browser?.close()
  if (server?.listening) await new Promise<void>((ok) => server!.close(() => ok()))
  await database?.[Symbol.asyncDispose]()
})

async function expectMode(page: Page, mode: 'dark' | 'light') {
  await page.locator(`html[data-zx-color-mode="${mode}"]`).waitFor({ state: 'attached' })
  expect(await page.locator('html').evaluate((html) => getComputedStyle(html).colorScheme)).toBe(
    mode,
  )
}

// Simulate only GitHub's side of the browser redirect. The portal still has to
// issue the authorization URL and handle the callback with its own browser cookie.
async function mockGithubAuthorization(page: Page) {
  const authorize = (url: string) => {
    const authorization = new URL(url)
    expect(authorization.origin + authorization.pathname).toBe(
      'https://github.com/login/oauth/authorize',
    )
    const callback = new URL(authorization.searchParams.get('redirect_uri')!)
    callback.searchParams.set('code', 'test-code')
    callback.searchParams.set('state', authorization.searchParams.get('state')!)
    return callback
  }
  await page.route('https://github.com/login/oauth/authorize**', async (route) => {
    const callback = authorize(route.request().url())
    await route.fulfill({ status: 302, headers: { location: callback.href } })
  })
  // Unlike linking, login starts with a server redirect. Playwright routes the
  // first request in a redirect chain, not the subsequent navigation to GitHub.
  await page.route(
    (url) => url.origin === origin && url.pathname === '/api/auth/github',
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 })
      expect(response.status()).toBe(303)
      const headers = response.headers()
      await route.fulfill({
        response,
        headers: { ...headers, location: authorize(headers.location).href },
      })
    },
  )
}

// Snapshot a downsampled PNG, not the DOM: broad layout and palette changes are
// caught, while tiny platform-dependent CJK glyph and AA differences are ignored.
// Dark snapshots also distinguish the canvas (:) from raised panels (+).
async function screenshot(page: Page, name: string) {
  const image = PNG.sync.read(
    await page.screenshot({
      animations: 'disabled',
      path: `artifacts/${name}.png`,
      fullPage: false,
    }),
  )
  const darkMode = await page.evaluate(() => {
    const scheme = getComputedStyle(document.documentElement).colorScheme
    return (
      scheme === 'dark' ||
      (scheme.includes('dark') && matchMedia('(prefers-color-scheme: dark)').matches)
    )
  })
  const rows = []
  for (let y = 0; y < 18; y++) {
    let row = ''
    for (let x = 0; x < 24; x++) {
      let canvas = 0
      let raised = 0
      let dark = 0
      let purple = 0
      let paper = 0
      let count = 0
      for (
        let py = Math.floor((y * image.height) / 18);
        py < ((y + 1) * image.height) / 18;
        py += 3
      ) {
        for (
          let px = Math.floor((x * image.width) / 24);
          px < ((x + 1) * image.width) / 24;
          px += 3
        ) {
          const offset = 4 * (py * image.width + px)
          const [r, g, b] = image.data.subarray(offset, offset + 3)
          if (darkMode && r < 26 && g < 23 && b < 26) canvas++
          else if (darkMode && r < 42 && g < 40 && b < 44) raised++
          if (r < 125 && g < 100 && b < 160) dark++
          else if (b > g + 45 && b > r + 25) purple++
          else if (r > 245 && g > 245 && b > 245) paper++
          count++
        }
      }
      if (canvas / count > 0.8) row += ':'
      else if (raised / count > 0.8) row += '+'
      else if (dark / count > 0.7) row += '#'
      else if (purple / count > 0.55) row += 'P'
      else if (paper / count > 0.8) row += '.'
      else row += ' '
    }
    rows.push(`|${row}|`)
  }
  expect(rows.join('\n')).toMatchSnapshot()
}

test('desktop and mobile login keep all sign-in options visible and themed', async () => {
  for (const [name, viewport] of [
    ['login-desktop', { width: 1440, height: 900 }],
    ['login-mobile', { width: 390, height: 844 }],
  ] as const) {
    const page = await browser!.newPage({ viewport, colorScheme: 'light', reducedMotion: 'reduce' })
    try {
      await page.goto(`${origin}/login`)
      for (const action of [
        page.getByRole('link', { name: '使用 GitHub 登录' }),
        page.getByRole('button', { name: '使用通行密钥登录' }),
        page.getByRole('button', { name: '发送验证码' }),
        page.getByRole('link', { name: '浏览公开文档' }),
      ]) {
        const bounds = (await action.boundingBox())!
        expect(bounds.height).toBeGreaterThanOrEqual(44)
        expect(bounds.y + bounds.height).toBeLessThan(viewport.height)
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width)
      expect(await page.locator('html').getAttribute('lang')).toBe('zh-CN')
      await screenshot(page, name)
      await page.getByLabel('工作邮箱').fill('visitor@example.org')
      await page.getByRole('button', { name: '发送验证码' }).click()
      expect(await page.getByRole('alert').textContent()).toContain('仅限 @zixiaolabs.com')
      await page.getByRole('button', { name: '外观' }).click()
      await page.getByRole('button', { name: /组件风格/ }).click()
      const options = page.getByRole('listbox').getByRole('option')
      await options.first().waitFor()
      expect(await options.count()).toBe(7)
      await page.getByRole('option', { name: 'Endfield' }).click()
      await page.getByRole('button', { name: /明暗/ }).click()
      await page.getByRole('option', { name: '深色' }).click()
      await page.reload()
      await page.locator('[data-zx-style="endfield"][data-zx-color-mode="dark"]').waitFor()
    } finally {
      await page.close()
    }
  }
})

test('the appearance picker supports keyboard selection, dismissal and focus restoration', async () => {
  const page = await browser!.newPage({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  })
  try {
    await page.goto(`${origin}/login`)
    const trigger = page.getByRole('button', { name: '外观', exact: true })
    await trigger.press('Enter')
    const panel = page.getByRole('dialog', { name: '外观设置' })
    const palette = panel.getByRole('button', { name: /配色/ })
    await palette.press('Enter')
    const menu = page.getByRole('listbox')
    await menu.getByRole('option', { name: '紫霄', selected: true }).waitFor()
    expect(await menu.getByRole('option').count()).toBe(10)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await screenshot(page, 'appearance-palette-mobile')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.locator('html[data-portal-palette="pine"]').waitFor({ state: 'attached' })
    await palette.press('Enter')
    await menu.getByRole('option', { name: '松林', selected: true }).waitFor()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    await palette.and(page.locator(':focus')).waitFor()
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
    await trigger.and(page.locator(':focus')).waitFor()
    await page.reload()
    expect(await page.locator('html').getAttribute('data-portal-palette')).toBe('pine')
  } finally {
    await page.close()
  }
})

test('system dark login keeps the form usable on desktop and mobile', async () => {
  for (const [name, viewport] of [
    ['login-desktop-dark', { width: 1440, height: 900 }],
    ['login-mobile-dark', { width: 390, height: 844 }],
  ] as const) {
    const page = await browser!.newPage({ viewport, colorScheme: 'dark', reducedMotion: 'reduce' })
    try {
      await page.goto(`${origin}/login`)
      await expectMode(page, 'dark')
      const action = await page.getByRole('link', { name: '使用 GitHub 登录' }).boundingBox()
      expect(action!.y + action!.height).toBeLessThan(viewport.height)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width)
      await page.getByLabel('工作邮箱').fill('visitor@example.org')
      await page.getByRole('button', { name: '发送验证码' }).click()
      expect(await page.getByRole('alert').textContent()).toContain('仅限 @zixiaolabs.com')
      await screenshot(page, name)
    } finally {
      await page.close()
    }
  }
})

test('an existing visitor binds, uses and removes a passkey without email or GitHub at sign-in', async () => {
  const { db } = database!
  const email = 'passkey-test@example.org'
  const user = (await db.one<{
    id: string
    email: string
    employee: number
    github_id: string | null
  }>('INSERT INTO users (email, employee, github_id) VALUES ($1, 0, $2) RETURNING *', [
    email,
    '900001',
  ]))!
  const portalSession = (await newSession(new Request(origin), user, 'github')).split(';')[0]
  const [name, value] = portalSession.split('=')
  const page = await browser!.newPage({
    viewport: { width: 390, height: 844 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  try {
    page.setDefaultTimeout(8000)
    await page.context().addCookies([{ name, value, url: origin }])
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    await page.goto(`${origin}/account`)
    await page.getByRole('textbox', { name: '密钥名称（可选）' }).fill('测试设备')
    await page.getByRole('button', { name: '添加通行密钥' }).click()
    await page.getByText('通行密钥已绑定，下次可以直接用它登录。').waitFor()
    const key = await db.one('SELECT counter FROM passkeys WHERE user_id=$1', [user.id])
    expect(key).toBeDefined()
    await db.query('UPDATE passkeys SET created=$1 WHERE user_id=$2', [1767225600, user.id])
    await page.reload()
    await page.getByRole('list', { name: '已绑定的通行密钥' }).getByText('测试设备').waitFor()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await screenshot(page, 'account-passkey-mobile-dark')

    await page.getByRole('button', { name: '退出登录' }).click()
    await page.waitForURL(`${origin}/login`)
    const verifyRequest = page.waitForRequest(
      (request) => request.url() === `${origin}${passkeyLoginPath}/verify`,
    )
    await page.getByRole('button', { name: '使用通行密钥登录' }).click()
    const assertion = await verifyRequest
    await page.waitForURL(`${origin}/account`)
    await page.getByText(email, { exact: true }).waitFor()
    const account = await page.request.get(`${origin}/api/account`)
    expect(await account.json()).toEqual({ email, employee: false, github: true })
    expect(
      Number((await db.one('SELECT counter FROM passkeys WHERE user_id=$1', [user.id]))?.counter),
    ).toBeGreaterThan(Number(key!.counter))

    const replay = await fetch(assertion.url(), {
      method: 'POST',
      headers: await assertion.allHeaders(),
      body: assertion.postData(),
    })
    expect(replay.status).toBe(400)
    expect(replay.headers.getSetCookie()).toEqual([])

    page.once('dialog', (dialog) => void dialog.accept())
    await page.getByRole('button', { name: '移除通行密钥：测试设备' }).click()
    await page.getByText('通行密钥已移除。').waitFor()
    await page.getByRole('button', { name: '退出登录' }).click()
    await page.waitForURL(`${origin}/login`)
    await page.getByRole('button', { name: '使用通行密钥登录' }).click()
    await page.getByRole('alert').filter({ hasText: '无法验证通行密钥' }).waitFor()
    expect((await page.request.get(`${origin}/api/account`)).status()).toBe(401)
  } finally {
    await page.close()
    await db.query('DELETE FROM users WHERE id=$1', [user.id])
  }
})

test('a GitHub error leaves the work email form and public docs usable on a narrow screen', async () => {
  const page = await browser!.newPage({ viewport: { width: 320, height: 640 } })
  try {
    await page.goto(`${origin}/login?error=github`)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
    const github = page.getByRole('link', { name: '使用 GitHub 登录' })
    const form = page.getByRole('form', { name: '员工邮箱登录' })
    expect(await github.getAttribute('href')).toBe('/api/auth/github')
    expect(await page.getByRole('alert').textContent()).toContain('GitHub 登录未完成')
    expect(await form.getByRole('alert').count()).toBe(0)

    await github.focus()
    await page.keyboard.press('Tab')
    const passkey = page.getByRole('button', { name: '使用通行密钥登录' })
    expect(await passkey.evaluate((button) => button === document.activeElement)).toBe(true)
    await page.keyboard.press('Tab')
    const email = form.getByLabel('工作邮箱')
    expect(await email.evaluate((input) => input === document.activeElement)).toBe(true)
    await email.fill('visitor@example.org')
    await email.press('Enter')
    await form.getByRole('alert').waitFor()
    expect(await form.getByRole('alert').textContent()).toContain('仅限 @zixiaolabs.com')

    await page.getByRole('link', { name: '浏览公开文档' }).press('Enter')
    await page.waitForURL(`${origin}/docs`)
  } finally {
    await page.close()
  }
})

test('appearance follows live system changes unless explicitly overridden', async () => {
  const page = await browser!.newPage({ colorScheme: 'light' })
  try {
    await page.goto(`${origin}/login`)
    await expectMode(page, 'light')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectMode(page, 'dark')
    const trigger = page.getByRole('button', { name: '外观' })
    const mode = page.getByRole('button', { name: /明暗/ })
    await trigger.click()
    await mode.click()
    await page.getByRole('option', { name: '跟随系统', selected: true }).waitFor()
    await page.getByRole('option', { name: '浅色' }).click()
    await expectMode(page, 'light')
    await page.reload()
    await expectMode(page, 'light')
    await trigger.click()
    await mode.click()
    await page.getByRole('option', { name: '浅色', selected: true }).waitFor()
    await page.getByRole('option', { name: '跟随系统' }).click()
    await expectMode(page, 'dark')
    await page.emulateMedia({ colorScheme: 'light' })
    await expectMode(page, 'light')
  } finally {
    await page.close()
  }
})

test('the initial document uses the system or saved appearance before hydration', async () => {
  const page = await browser!.newPage({ colorScheme: 'dark' })
  try {
    await page.route('**/assets/*.js', (route) => route.abort())
    await page.goto(`${origin}/login`)
    await expectMode(page, 'dark')
    const canvas = () =>
      page.locator('html').evaluate((html) => getComputedStyle(html).backgroundColor)
    expect(await canvas()).toBe('rgb(22, 18, 23)')
    await page.evaluate(() =>
      localStorage.setItem(
        'zixiao-portal-appearance',
        JSON.stringify({ palette: 'native', style: 'endfield', dark: false }),
      ),
    )
    await page.reload()
    await expectMode(page, 'light')
    expect(await page.locator('html').getAttribute('data-zx-style')).toBe('endfield')
    expect(await canvas()).toBe('rgb(242, 242, 240)')
  } finally {
    await page.close()
  }
})

test('the site root redirects permanently to the canonical login page', async () => {
  const root = await fetch(`${origin}/`, { redirect: 'manual' })
  expect(root.status).toBe(301)
  expect(new URL(root.headers.get('location')!, origin).pathname).toBe('/login')
  const login = await fetch(`${origin}/login`)
  expect(login.status).toBe(200)
  expect(await login.text()).toContain('href="https://zixiaolabs.com/login"')
})

test('the production build serves the install manifest and actual app icons', async () => {
  const login = await fetch(`${origin}/login`)
  const html = await login.text()
  expect(html).toContain('rel="manifest" href="/manifest.webmanifest"')
  expect(html).toContain('href="/pwa/icon-192.png"')
  const response = await fetch(`${origin}/manifest.webmanifest`)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('application/manifest+json')
  expect(response.headers.get('cache-control')).toBe('no-cache')
  const manifest = await response.json()
  expect(manifest).toMatchObject({
    id: '/',
    start_url: '/login',
    scope: '/',
    display: 'standalone',
  })
  expect(manifest.icons).toEqual([
    { src: '/pwa/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/pwa/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/pwa/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ])
  for (const { src, sizes } of manifest.icons) {
    const icon = await fetch(`${origin}${src}`)
    expect(icon.status).toBe(200)
    expect(icon.headers.get('content-type')).toBe('image/png')
    const { width, height } = PNG.sync.read(Buffer.from(await icon.arrayBuffer()))
    expect(`${width}x${height}`).toBe(sizes)
  }
  const worker = await fetch(`${origin}/sw.js`)
  expect(worker.status).toBe(200)
  expect(worker.headers.get('content-type')).toMatch(/javascript/)
  expect(worker.headers.get('cache-control')).toBe('no-cache')
})

test('the installed worker preserves online routing and shows a retry page without caching account data', async () => {
  const page = await browser!.newPage({
    viewport: { width: 390, height: 844 },
    colorScheme: 'dark',
  })
  const context = page.context()
  try {
    await page.goto(`${origin}/login`)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(
      `${origin}/sw.js`,
    )
    const cdp = await context.newCDPSession(page)
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors')
    expect(installabilityErrors).toEqual([])

    const missing = await page.goto(`${origin}/docs/missing`)
    expect(missing?.fromServiceWorker()).toBe(true)
    expect(missing?.status()).toBe(404)
    await page.goto(origin)
    expect(page.url()).toBe(`${origin}/login`)

    await context.addCookies([
      { name: 'portal_session', value: session.split('=')[1], url: origin, httpOnly: true },
    ])
    await page.goto(`${origin}/account`)
    await page.getByText('employee@zixiaolabs.com', { exact: true }).waitFor()
    expect(await page.evaluate(() => caches.keys())).toEqual([])

    await context.setOffline(true)
    const fallback = await page.reload()
    expect(fallback?.fromServiceWorker()).toBe(true)
    expect(fallback?.status()).toBe(503)
    expect(fallback?.headers()['cache-control']).toBe('no-store')
    await page.getByRole('heading', { name: '暂时无法连接门户' }).waitFor()
    expect(await page.getByText('employee@zixiaolabs.com').count()).toBe(0)
    expect(await page.evaluate(() => fetch('/api/account').catch(() => 'offline'))).toBe('offline')
    const retry = page.getByRole('link', { name: '重新加载页面' })
    expect((await retry.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await screenshot(page, 'pwa-offline-mobile')

    await context.setOffline(false)
    await retry.click()
    await page.getByText('employee@zixiaolabs.com', { exact: true }).waitFor()
    expect(page.url()).toBe(`${origin}/account`)
  } finally {
    await page.close()
  }
})

test('the login route redirects active sessions before rendering', async () => {
  for (const [path, cookie] of [
    ['/login', githubAdminSession],
    ['/login?error=github', githubAdminSession],
    ['/login?verifyEmail=true', adminSession],
  ]) {
    const response = await fetch(`${origin}${path}`, { redirect: 'manual', headers: { cookie } })
    expect(response.status).toBe(302)
    expect(new URL(response.headers.get('location')!, origin).href).toBe(`${origin}/account`)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  }

  const guest = await fetch(`${origin}/login`, { headers: { cookie: 'portal_session=invalid' } })
  expect(guest.status).toBe(200)
  expect(guest.headers.get('cache-control')).toBe('private, no-store')
  expect(await guest.text()).toContain('登录门户')
})

test('the login route rechecks the session on client-side navigation', async () => {
  const page = await browser!.newPage()
  try {
    await page.goto(`${origin}/login`)
    const timeOrigin = await page.evaluate(() => performance.timeOrigin)
    await page.getByRole('link', { name: '浏览公开文档' }).click()
    await page.waitForURL(`${origin}/docs`)
    await page.context().addCookies([
      {
        name: 'portal_session',
        value: githubAdminSession.split('=')[1],
        url: origin,
        httpOnly: true,
      },
    ])
    await page.goBack()
    await page.waitForURL(`${origin}/account`)
    await page.getByText(admin.email, { exact: true }).waitFor()
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
  } finally {
    await page.close()
  }
})

test('the header logo opens login for guests and the account for signed-in users', async () => {
  const page = await browser!.newPage()
  const logo = page.getByRole('banner').getByRole('link', { name: /紫霄实验室/ })
  try {
    await page.goto(`${origin}/docs`)
    await logo.click()
    await page.waitForURL(`${origin}/login`)
    await page.getByRole('heading', { name: '登录门户' }).waitFor()

    const readerSession = await newSession(
      new Request(origin),
      { id: '3', email: 'reader@example.org', employee: 0, github_id: '12345' },
      'github',
    )
    await page.context().addCookies([
      {
        name: 'portal_session',
        value: readerSession.split(';')[0].split('=')[1],
        url: origin,
        httpOnly: true,
      },
    ])
    await page.goto(`${origin}/docs`)
    await logo.click()
    await page.waitForURL(`${origin}/account`)
    await page.getByText('reader@example.org', { exact: true }).waitFor()
  } finally {
    await page.close()
  }
})

test('public documents render with SEO, route to an article, and can be searched', async () => {
  const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    const index = await fetch(`${origin}/docs`)
    expect(index.status).toBe(200)
    expect(await index.text()).toContain('href="/docs/handbook"')
    const collection = await fetch(`${origin}/docs/handbook`)
    expect(collection.status).toBe(200)
    const collectionHtml = await collection.text()
    expect(collectionHtml).toContain('href="https://zixiaolabs.com/docs/handbook"')
    expect(collectionHtml).toContain('href="/docs/handbook/guide/start"')
    const llms = await fetch(`${origin}/docs/handbook/llms.txt`)
    expect(llms.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(await llms.text()).toContain(`[Handbook](${origin}/docs/handbook/guide/start)`)
    expect((await fetch(`${origin}/docs/missing/llms.txt`)).status).toBe(404)
    expect((await fetch(`${origin}/docs/missing`)).status).toBe(404)
    const direct = await fetch(`${origin}/docs/handbook/guide/start`)
    expect(direct.status).toBe(200)
    const articleHtml = await direct.text()
    expect(articleHtml).toContain('This document is publicly available.')
    expect(articleHtml).toContain('id="section-安装"')
    expect(articleHtml).toContain('href="#section-%E5%AE%89%E8%A3%85"')
    const missing = await fetch(`${origin}/docs/handbook/unknown`)
    expect(missing.status).toBe(404)
    await page.goto(`${origin}/docs`)
    await screenshot(page, 'docs-desktop')
    const search = page.getByRole('searchbox', { name: '搜索文档' })
    await search.fill('does not exist')
    await page.getByRole('heading', { name: '没有匹配的文档' }).waitFor()
    expect(await page.getByRole('status').textContent()).toBe('找到 0 篇文档')
    await page.getByRole('button', { name: '清除搜索' }).click()
    expect(await search.inputValue()).toBe('')
    await search.fill('  HANDBOOK  guide/start.md  ')
    expect(await page.getByRole('status').textContent()).toBe('找到 1 篇文档')
    await page.getByRole('link', { name: /Handbook.*guide\/start\.md/ }).waitFor()
    await search.fill('handbook guide/start.md')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectMode(page, 'dark')
    await screenshot(page, 'docs-desktop-dark')
    await page.getByRole('link', { name: 'handbook', exact: true }).click()
    await page.waitForURL('**/docs/handbook')
    await page.getByRole('heading', { name: 'handbook', exact: true }).waitFor()
    expect(await page.getByRole('link', { name: 'llms.txt' }).getAttribute('href')).toBe(
      '/docs/handbook/llms.txt',
    )
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await screenshot(page, 'collection-mobile-dark')
    const collectionSearch = page.getByRole('searchbox', { name: '搜索仓库文档' })
    await collectionSearch.fill('missing')
    await page.getByRole('heading', { name: '没有匹配的文档' }).waitFor()
    await collectionSearch.press('Escape')
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('link', { name: /Handbook/ }).click()
    await page.getByRole('heading', { name: 'Handbook', exact: true }).waitFor()
    await expectMode(page, 'dark')
    await page
      .getByRole('navigation', { name: '本页目录' })
      .getByRole('link', { name: '配置' })
      .waitFor()
    await screenshot(page, 'article-desktop-dark')
    expect(await page.locator('link[rel="canonical"]').getAttribute('href')).toBe(
      'https://zixiaolabs.com/docs/handbook/guide/start',
    )
    const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text()
    expect(sitemap).toContain(`${origin}/docs/handbook</loc>`)
    expect(sitemap).toContain(`${origin}/docs/handbook/guide/start</loc>`)
  } finally {
    await page.close()
  }
})

for (const style of ['clean', 'soft']) {
  test(`${style} uses container corners rather than pills for multiline document content`, async () => {
    const page = await browser!.newPage({ viewport: { width: 375, height: 812 } })
    try {
      await page.addInitScript((style) => {
        localStorage.setItem('zixiao-portal-appearance', JSON.stringify({ style }))
      }, style)
      await page.goto(`${origin}/docs`)
      expect(await page.locator('html').getAttribute('data-zx-style')).toBe(style)

      const radius = (element: Element) => getComputedStyle(element).borderRadius
      const containerRadius = await page
        .locator('html')
        .evaluate((html) => getComputedStyle(html).getPropertyValue('--zx-radius-md').trim())
      const row = page.locator('.doc-list a')
      await row.hover()
      expect(await row.evaluate(radius)).toBe(containerRadius)
      await row.click()
      await page.locator('.doc-toc-mobile summary').click()
      expect(await page.locator('.doc-toc-mobile').evaluate(radius)).toBe(containerRadius)
      expect(await page.locator('.doc-prose pre').first().evaluate(radius)).toBe(containerRadius)
    } finally {
      await page.close()
    }
  })
}

test('HTML preloads the hydration dependencies without eagerly loading other routes', async () => {
  const response = await fetch(`${origin}/login`)
  const links = response.headers.get('link') ?? ''
  const scripts = Array.from(links.matchAll(/<([^>]+)>; rel=modulepreload/g), (match) => match[1])
  expect(scripts.length).toBeGreaterThan(0)
  expect(new Set(scripts).size).toBe(scripts.length)
  for (const script of scripts) {
    expect(script).toMatch(/^\/assets\/[^/]+\.js$/)
    expect(script).not.toMatch(
      /\/(account|admin|oauth-apps|document-catalog|gpu-shadow|glass-optics)/,
    )
    const asset = await fetch(origin + script)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-type')).toMatch(/javascript/)
    expect(asset.headers.get('link')).toBeNull()
  }
  expect((await fetch(`${origin}/api/account`)).headers.get('link')).toBeNull()
})

test('public documents serve build assets compressed when the browser accepts gzip', async () => {
  const html = await (await fetch(`${origin}/docs`)).text()
  const asset = html.match(/rel="stylesheet" href="(\/assets\/[^"]+\.css)"/)?.[1]
  expect(asset).toBeDefined()
  const gzip = await fetch(`${origin}${asset}`, { headers: { 'Accept-Encoding': 'gzip' } })
  const identity = await fetch(`${origin}${asset}`, { headers: { 'Accept-Encoding': 'identity' } })
  expect(gzip.headers.get('Content-Encoding')).toBe('gzip')
  expect(gzip.headers.get('Vary')).toBe('Accept-Encoding')
  expect(identity.headers.get('Content-Encoding')).toBeNull()
  expect(Number(gzip.headers.get('Content-Length'))).toBeLessThan(
    Number(identity.headers.get('Content-Length')),
  )
  expect(await gzip.text()).toBe(await identity.text())
})

test('the keyboard skip link reveals itself and focuses the article without JavaScript', async () => {
  const page = await browser!.newPage({ javaScriptEnabled: false })
  try {
    await page.goto(`${origin}/docs/handbook/guide/start`)
    const skip = page.getByRole('link', { name: '跳到主内容' })
    const hidden = (await skip.boundingBox())!
    expect(hidden.y + hidden.height).toBeLessThan(0)
    await page.keyboard.press('Tab')
    await page.locator('.skip-link:focus').waitFor()
    expect((await skip.boundingBox())!.y).toBeGreaterThanOrEqual(0)
    await skip.press('Enter')
    await page.locator('main:focus').waitFor()
  } finally {
    await page.close()
  }
})

test('a public article can be read and navigated on mobile without JavaScript', async () => {
  const page = await browser!.newPage({
    viewport: { width: 375, height: 812 },
    javaScriptEnabled: false,
    reducedMotion: 'reduce',
  })
  try {
    await page.goto(`${origin}/docs/handbook/guide/start`)
    await page.getByRole('heading', { name: 'Handbook', exact: true }).waitFor()
    const disclosure = page.locator('.doc-toc-mobile summary')
    expect(
      await disclosure.evaluate((summary) => summary.parentElement!.hasAttribute('open')),
    ).toBe(false)
    await disclosure.press('Enter')
    await screenshot(page, 'article-mobile-outline')
    const toc = page.getByRole('navigation', { name: '本页目录' })
    await toc.getByRole('link', { name: 'Troubleshooting' }).press('Enter')
    await page.locator('#section-troubleshooting:target:focus').waitFor()
    await page.getByRole('table').waitFor()
    const wideCode = page.locator('.doc-prose pre').last()
    expect(await wideCode.evaluate((pre) => pre.scrollWidth > pre.clientWidth)).toBe(true)
    await wideCode.scrollIntoViewIfNeeded()
    await wideCode.focus()
    await page.keyboard.press('ArrowRight')
    // Poll from Node: requestAnimationFrame in the page is disabled in this context.
    let scrollLeft = 0
    for (let attempt = 0; attempt < 30 && !scrollLeft; attempt++) {
      scrollLeft = await wideCode.evaluate((pre) => pre.scrollLeft)
      if (!scrollLeft) await delay(100)
    }
    expect(scrollLeft).toBeGreaterThan(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
    await page.setViewportSize({ width: 812, height: 375 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(812)
    await page.getByRole('link', { name: '返回仓库文档' }).click()
    await page.waitForURL('**/docs/handbook')
  } finally {
    await page.close()
  }
})

test('the client-only account gates its data, links GitHub and invalidates the JWT on logout', async () => {
  const account = await fetch(`${origin}/account`)
  expect(account.headers.get('x-robots-tag')).toBe('noindex')
  expect(await account.text()).not.toContain('employee@')
  expect((await fetch(`${origin}/api/account`)).status).toBe(401)
  const wrongHost = await new Promise<number | undefined>((ok, fail) => {
    get(`${origin}/login`, { headers: { host: 'example.org' } }, (response) => {
      response.resume()
      ok(response.statusCode)
    }).on('error', fail)
  })
  expect(wrongHost).toBe(421)
  const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } })
  const fetchHttp = globalThis.fetch
  vi.stubGlobal('fetch', (url: string, options?: RequestInit) => {
    if (url === 'https://github.com/login/oauth/access_token')
      return Promise.resolve(Response.json({ access_token: 'fake-access-token' }))
    if (url === 'https://api.github.com/user') return Promise.resolve(Response.json({ id: 56789 }))
    return fetchHttp(url, options)
  })
  try {
    await page
      .context()
      .addCookies([
        { name: 'portal_session', value: session.split('=')[1], url: origin, httpOnly: true },
      ])
    await mockGithubAuthorization(page)
    await page.goto(`${origin}/account`)
    await page.getByText('employee@zixiaolabs.com').waitFor()
    await page.getByRole('button', { name: '添加通行密钥' }).waitFor()
    await screenshot(page, 'account-desktop')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectMode(page, 'dark')
    await screenshot(page, 'account-desktop-dark')
    await page.setViewportSize({ width: 390, height: 844 })
    const link = page.getByRole('button', { name: '绑定 GitHub' })
    const bounds = (await link.boundingBox())!
    expect(bounds.height).toBeGreaterThanOrEqual(44)
    expect(bounds.y + bounds.height).toBeLessThan(844)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await screenshot(page, 'account-mobile-dark')
    await link.click()
    await page.getByRole('status').filter({ hasText: 'GitHub 已绑定' }).waitFor()
    await page.goto(`${origin}/account`)
    await page.getByText('已关联', { exact: true }).waitFor()
    expect(await link.count()).toBe(0)
    await page.getByRole('button', { name: '退出登录' }).click()
    await page.waitForURL('**/login')
    expect((await fetch(`${origin}/api/account`, { headers: { cookie: session } })).status).toBe(
      401,
    )
    await page.getByRole('link', { name: '使用 GitHub 登录' }).click()
    await page.waitForURL(`${origin}/account`)
    await page.getByText('employee@zixiaolabs.com', { exact: true }).waitFor()
    await page.getByText('员工', { exact: true }).waitFor()
  } finally {
    vi.unstubAllGlobals()
    await page.close()
  }
})

test('a GitHub-signed-in admin keeps the role and can verify their work email without logout', async () => {
  const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } })
  let code: string | undefined
  const mail = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
    async sendMail(message: SendMailOptions) {
      expect(message.to).toBe(admin.email)
      code = String(message.text).match(/\d{6}/)?.[0]
    },
  })
  vi.stubEnv('SMTP_HOST', 'smtp.example.org')
  vi.stubEnv('SMTP_USER', 'portal@example.org')
  vi.stubEnv('SMTP_PASSWORD', 'fake-browser-test-password')
  try {
    await page.context().addCookies([
      {
        name: 'portal_session',
        value: githubAdminSession.split('=')[1],
        url: origin,
        httpOnly: true,
      },
    ])
    await page.goto(`${origin}/admin`)
    const verify = page.getByRole('link', { name: '验证工作邮箱' })
    await verify.waitFor()
    expect(await page.getByRole('navigation', { name: '后台模块' }).count()).toBe(0)
    await page.getByRole('link', { name: '返回个人中心' }).click()
    await page.getByText('管理员', { exact: true }).waitFor()
    await verify.waitFor()
    const adminLink = page.getByRole('link', { name: '管理后台' })
    expect(await adminLink.count()).toBe(0)
    await page.getByRole('button', { name: '添加通行密钥' }).waitFor()
    await screenshot(page, 'account-admin-verification-desktop')

    await verify.click()
    await page.waitForURL(`${origin}/login?verifyEmail=true#work-email`)
    await page.getByLabel('工作邮箱').fill(admin.email)
    await page.getByRole('button', { name: '发送验证码' }).click()
    const input = page.getByLabel('验证码')
    await input.waitFor()
    expect(code).toMatch(/^\d{6}$/)
    await input.fill(code!)
    await page.getByRole('button', { name: '验证并登录' }).click()
    await page.waitForURL('**/account')
    await adminLink.click()
    await page.getByText('reader@example.org').waitFor()
    expect(
      (await fetch(`${origin}/api/account`, { headers: { cookie: githubAdminSession } })).status,
    ).toBe(401)
  } finally {
    await page.close()
    mail.mockRestore()
    vi.unstubAllEnvs()
  }
})

test('MCP authorization returns to the client after work-email verification and consent', async () => {
  const page = await browser!.newPage({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  })
  const oauth = `${origin}/api/mcp/oauth`
  const callback = `${origin}/docs`
  let code: string | undefined
  const mail = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
    async sendMail(message: SendMailOptions) {
      expect(message.to).toBe(admin.email)
      code = String(message.text).match(/\d{6}/)?.[0]
    },
  })
  vi.stubEnv('SMTP_HOST', 'smtp.example.org')
  vi.stubEnv('SMTP_USER', 'portal@example.org')
  vi.stubEnv('SMTP_PASSWORD', 'fake-browser-test-password')
  try {
    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/api/mcp`)
    expect(await metadata.json()).toMatchObject({
      resource: `${origin}/api/mcp`,
      authorization_servers: [origin],
    })
    const registration = await fetch(`${origin}/api/account/oauth-apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: adminSession },
      body: JSON.stringify({
        name: 'Portal publishing client',
        redirectUris: [callback],
        scopes: ['docs:read', 'oauth:apps', 'docs:repositories'],
      }),
    })
    expect(registration.status).toBe(201)
    const { clientId: client_id } = await registration.json()
    const verifier = opaque()
    const state = opaque()
    const login = await page.goto(
      `${oauth}/authorize?${new URLSearchParams({
        client_id,
        redirect_uri: callback,
        response_type: 'code',
        code_challenge: hash(verifier),
        code_challenge_method: 'S256',
        resource: `${origin}/api/mcp`,
        state,
      })}`,
    )
    expect(login?.headers()['x-robots-tag']).toBe('noindex')
    const email = page.getByLabel('工作邮箱')
    await email.fill(admin.email)
    await page.getByRole('button', { name: '发送验证码' }).click()
    const input = page.getByLabel('验证码')
    await input.waitFor()
    expect(code).toMatch(/^\d{6}$/)
    await input.fill(code!)
    await page.getByRole('button', { name: '验证并登录' }).click()

    const approve = page.getByRole('button', { name: '批准授权' })
    await approve.waitFor()
    expect(page.url()).toBe(`${origin}/login?mcp=true`)
    expect(await page.getByText(callback, { exact: true }).count()).toBe(1)
    for (const label of ['搜索和读取公开文档', '管理自己的 OAuth 应用', '管理仓库文档发布权限']) {
      expect(await page.getByText(label, { exact: true }).count()).toBe(1)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await screenshot(page, 'mcp-consent-mobile')
    await approve.click()
    await page.waitForURL((url) => url.pathname === '/docs' && url.searchParams.has('code'))
    const returned = new URL(page.url())
    expect(returned.searchParams.get('state')).toBe(state)
    const exchange = await fetch(`${oauth}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id,
        redirect_uri: callback,
        code: returned.searchParams.get('code')!,
        code_verifier: verifier,
        resource: `${origin}/api/mcp`,
      }),
    })
    expect(exchange.status).toBe(200)
    expect(await exchange.json()).toMatchObject({ scope: 'docs:read oauth:apps docs:repositories' })
  } finally {
    await page.close()
    mail.mockRestore()
    vi.unstubAllEnvs()
  }
})

test('OAuth Device Flow registers without a callback and authorizes a CLI from a mobile browser', async () => {
  const page = await browser!.newPage({
    viewport: { width: 375, height: 812 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  })
  const oauth = `${origin}/api/mcp/oauth`
  const appsApi = `${origin}/api/account/oauth-apps`
  let emailCode: string | undefined
  const mail = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
    async sendMail(message: SendMailOptions) {
      expect(message.to).toBe(admin.email)
      emailCode = String(message.text).match(/\d{6}/)?.[0]
    },
  })
  vi.stubEnv('SMTP_HOST', 'smtp.example.org')
  vi.stubEnv('SMTP_USER', 'portal@example.org')
  vi.stubEnv('SMTP_PASSWORD', 'fake-browser-test-password')
  try {
    const ownerSession = await newSession(new Request(origin), admin, 'email')
    await page.context().addCookies([
      {
        name: 'portal_session',
        value: ownerSession.split(';')[0].split('=')[1],
        url: origin,
        httpOnly: true,
      },
    ])
    await page.goto(`${origin}/account/oauth-apps`)
    await page.getByRole('button', { name: '注册应用' }).click()
    await page.getByLabel('应用名称').fill('Handbook CLI')
    const registration = page.waitForResponse(
      (response) => response.url() === appsApi && response.status() === 201,
    )
    await page.getByRole('button', { name: '确认注册' }).click()
    const { clientId, redirectUris } = await (await registration).json()
    expect(redirectUris).toEqual([])
    await page
      .getByRole('listitem')
      .filter({ hasText: 'Handbook CLI' })
      .getByText('无（仅设备码授权）')
      .waitFor()

    const start = await fetch(`${oauth}/device/code`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId }),
    })
    expect(start.status).toBe(200)
    const { device_code, user_code, verification_uri, interval } = await start.json()
    const earliestPoll = Date.now() + interval * 1000
    await page.context().clearCookies()
    const verify = await page.goto(verification_uri)
    expect(verify?.headers()['x-robots-tag']).toBe('noindex')
    expect(verify?.headers()['content-security-policy']).toContain("frame-ancestors 'none'")
    const code = page.getByLabel('设备码', { exact: true })
    await code.waitFor()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
    await screenshot(page, 'oauth-device-verify-mobile')
    await code.fill('wrong')
    await code.press('Enter')
    await page.getByText('设备码无效或已过期。', { exact: false }).waitFor()
    await code.fill(user_code)
    await code.press('Enter')
    await page.getByText(user_code, { exact: true }).waitFor()
    await page.getByLabel('工作邮箱').fill(admin.email)
    await page.getByRole('button', { name: '发送验证码' }).click()
    const emailInput = page.getByLabel('验证码')
    await emailInput.waitFor()
    expect(emailCode).toMatch(/^\d{6}$/)
    await emailInput.fill(emailCode!)
    await page.getByRole('button', { name: '验证并登录' }).click()
    const approve = page.getByRole('button', { name: '允许读取文档' })
    await approve.waitFor()
    const displayedCode = page.getByText(user_code, { exact: true })
    await displayedCode.waitFor()
    expect(await page.getByText('回调地址', { exact: true }).count()).toBe(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
    // The real code was checked above. Keep random glyphs out of the pixel baseline.
    await displayedCode.evaluate((value) => {
      value.textContent = '75D3E-ZW78Q'
    })
    await screenshot(page, 'oauth-device-consent-mobile')
    await approve.click()
    await page.getByRole('heading', { name: '设备授权已批准' }).waitFor()
    expect(page.url()).toBe(`${origin}/login?device=approved`)

    await delay(Math.max(0, earliestPoll - Date.now()))
    const token = await fetch(`${oauth}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: deviceGrantType,
        client_id: clientId,
        device_code,
      }),
    })
    expect(token.status).toBe(200)
    const { access_token, scope } = await token.json()
    expect(scope).toBe('docs:read')
    expect(
      (
        await fetch(`${origin}/api/mcp`, {
          headers: { Authorization: `Bearer ${access_token}` },
        })
      ).status,
    ).toBe(405) // Authenticated non-streaming GET; anonymous returns 401.
  } finally {
    await page.close()
    mail.mockRestore()
    vi.unstubAllEnvs()
  }
})

test('OAuth apps register, share read-only consent with a GitHub visitor and revoke from the GUI', async () => {
  const page = await browser!.newPage({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  })
  const visitor = await browser!.newPage({
    viewport: { width: 375, height: 812 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  })
  const fetchHttp = globalThis.fetch
  vi.stubGlobal('fetch', (input: string, options?: RequestInit) => {
    if (input === 'https://github.com/login/oauth/access_token')
      return Promise.resolve(Response.json({ access_token: 'fake-access-token' }))
    if (input === 'https://api.github.com/user')
      return Promise.resolve(Response.json({ id: 12345 }))
    if (input === 'https://api.github.com/user/emails?per_page=100')
      return Promise.resolve(
        Response.json([{ email: 'reader@example.org', primary: true, verified: true }]),
      )
    return fetchHttp(input, options)
  })
  try {
    const appsApi = `${origin}/api/account/oauth-apps`
    const appsPage = `${origin}/account/oauth-apps`
    const oauth = `${origin}/api/mcp/oauth`
    const callback = `${origin}/docs`
    const privateResponse = await fetchHttp(appsPage)
    expect(privateResponse.headers.get('x-robots-tag')).toBe('noindex')
    expect(privateResponse.headers.get('content-security-policy')).toContain(
      "frame-ancestors 'none'",
    )
    const ownerSession = await newSession(
      new Request(origin),
      {
        id: '1',
        email: 'employee@zixiaolabs.com',
        employee: 1,
        github_id: null,
      },
      'email',
    )
    await page.context().addCookies([
      {
        name: 'portal_session',
        value: ownerSession.split(';')[0].split('=')[1],
        url: origin,
        httpOnly: true,
      },
    ])
    await page.goto(`${origin}/account`)
    await page.getByRole('link', { name: 'OAuth 应用' }).click()
    await page.getByRole('button', { name: '注册应用' }).click()
    const readLabel = '搜索和读取公开文档'
    const manageLabel = '管理自己的 OAuth 应用'
    const privateLabel = '仅自己可用'
    const sharingLabel = '所有账户可授权'
    const ownerOnly = page.getByRole('radio', { name: privateLabel })
    expect(await ownerOnly.isChecked()).toBe(true)
    await ownerOnly.press('ArrowDown')
    expect(await page.getByRole('radio', { name: sharingLabel }).isChecked()).toBe(true)
    expect(await page.getByRole('checkbox', { name: readLabel }).isChecked()).toBe(true)
    await page.getByText(manageLabel, { exact: true }).click()
    await screenshot(page, 'oauth-registration-desktop')
    await page.getByLabel('应用名称').fill('Handbook reader')
    const redirect = page.getByLabel('回调地址')
    await redirect.fill('http://example.org/callback')
    await page.getByRole('button', { name: '确认注册' }).click()
    await page.getByRole('alert').filter({ hasText: '回调地址' }).waitFor()
    expect(await page.getByLabel('应用名称').inputValue()).toBe('Handbook reader')
    expect(await page.getByRole('radio', { name: sharingLabel }).isChecked()).toBe(true)
    await redirect.fill(callback)
    const registration = page.waitForResponse(
      (response) => response.url() === appsApi && response.status() === 201,
    )
    await page.getByRole('button', { name: '确认注册' }).click()
    const { clientId, audience } = await (await registration).json()
    expect(audience).toBe('all')
    const row = page.getByRole('listitem').filter({ hasText: 'Handbook reader' })
    await row.getByText(clientId, { exact: true }).waitFor()
    await row.getByText(sharingLabel, { exact: true }).waitFor()
    expect(await row.getByText(manageLabel, { exact: true }).count()).toBe(1)

    await mockGithubAuthorization(visitor)
    const verifier = opaque()
    const authorize = (codeVerifier: string) =>
      `${oauth}/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: callback,
        response_type: 'code',
        code_challenge: hash(codeVerifier),
        code_challenge_method: 'S256',
        scope: 'docs:read',
      })}`
    await visitor.goto(authorize(verifier))
    await visitor.getByRole('link', { name: '使用 GitHub 登录' }).click()
    const approve = visitor.getByRole('button', { name: '允许读取文档' })
    await approve.waitFor()
    expect(await visitor.getByText('Handbook reader', { exact: true }).count()).toBe(1)
    expect(await visitor.getByText('reader@example.org', { exact: true }).count()).toBe(1)
    expect(await visitor.getByText(manageLabel, { exact: true }).count()).toBe(0)
    expect(await visitor.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
    await screenshot(visitor, 'oauth-read-consent-mobile')
    await approve.click()
    await visitor.waitForURL((url) => url.pathname === '/docs' && url.searchParams.has('code'))
    const tokenResponse = await fetchHttp(`${oauth}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: callback,
        grant_type: 'authorization_code',
        code: new URL(visitor.url()).searchParams.get('code')!,
        code_verifier: verifier,
      }),
    })
    expect(tokenResponse.status).toBe(200)
    const { access_token } = await tokenResponse.json()
    const auth = () =>
      fetchHttp(`${origin}/api/mcp`, { headers: { Authorization: `Bearer ${access_token}` } })
    expect((await auth()).status).toBe(405)
    await visitor.goto(appsPage)
    await visitor.getByRole('alert').filter({ hasText: '仅员工账户' }).waitFor()
    expect(await visitor.getByRole('button', { name: '注册应用' }).count()).toBe(0)

    await page.reload()
    await row.getByText('1 个有效 Token').waitFor()
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectMode(page, 'dark')
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    // The real ID was checked above. Use a fixed display value for pixel snapshots:
    // random glyphs near the wrapping point otherwise change the sampled cells.
    await row.getByText(clientId, { exact: true }).evaluate((code) => {
      code.textContent = 'zxa_JsUYwThWqS5r2VSe5mACQx9lsGw9qhXDG6zDKSlSFdc'
    })
    await screenshot(page, 'oauth-app-mobile-dark')
    const clear = row.getByRole('button', { name: '清除 Token' })
    await clear.press('Enter')
    const confirmation = page.getByRole('dialog', { name: '清除授权 Token' })
    await confirmation.waitFor()
    await screenshot(page, 'oauth-clear-confirmation-mobile-dark')
    await page.keyboard.press('Escape')
    await confirmation.waitFor({ state: 'hidden' })
    expect(await clear.evaluate((button) => document.activeElement === button)).toBe(true)
    await clear.click()
    await confirmation.getByRole('button', { name: '返回' }).click()
    await confirmation.waitFor({ state: 'hidden' })
    expect((await auth()).status).toBe(405)
    await clear.click()
    await confirmation.getByRole('button', { name: '确认清除' }).click()
    await row.getByText('0 个有效 Token').waitFor()
    expect((await auth()).status).toBe(401)

    // Closing the reused confirmation with Escape must not repeat the last confirmation.
    const unregister = row.getByRole('button', { name: '取消注册' })
    await unregister.click()
    const unregisterDialog = page.getByRole('dialog', { name: '取消应用注册' })
    await unregisterDialog.waitFor()
    await page.keyboard.press('Escape')
    await unregisterDialog.waitFor({ state: 'hidden' })
    expect(await unregister.evaluate((button) => document.activeElement === button)).toBe(true)

    const edit = row.getByRole('button', { name: '修改授权设置' })
    await edit.click()
    const editor = page.getByRole('dialog', { name: '修改授权设置' })
    const save = editor.getByRole('button', { name: '保存设置' })
    const read = editor.getByRole('checkbox', { name: readLabel })
    const manage = editor.getByRole('checkbox', { name: manageLabel })
    await manage.press('Space')
    expect(await save.isEnabled()).toBe(true)
    await editor.getByRole('button', { name: '返回' }).click()
    await editor.waitFor({ state: 'hidden' })
    expect(await edit.evaluate((button) => document.activeElement === button)).toBe(true)
    await edit.click()
    expect(await save.isDisabled()).toBe(true)
    expect(await read.isChecked()).toBe(true)
    expect(await manage.isChecked()).toBe(true)
    await manage.press('Space')
    await read.press('Space')
    expect(await save.isDisabled()).toBe(true)
    await read.press('Space')
    const shared = editor.getByRole('radio', { name: sharingLabel })
    expect(await shared.isChecked()).toBe(true)
    await shared.press('ArrowUp')
    expect(await editor.getByRole('radio', { name: privateLabel }).isChecked()).toBe(true)
    await screenshot(page, 'oauth-edit-permissions-mobile-dark')
    await save.click()
    await page.getByRole('status').filter({ hasText: '已保存授权设置' }).waitFor()
    await editor.waitFor({ state: 'hidden' })
    expect(await edit.evaluate((button) => document.activeElement === button)).toBe(true)
    expect(await row.getByText(manageLabel, { exact: true }).count()).toBe(0)
    await page.reload()
    await row.getByText(clientId, { exact: true }).waitFor()
    await row.getByText(privateLabel, { exact: true }).waitFor()
    expect(await row.getByText(manageLabel, { exact: true }).count()).toBe(0)

    await visitor.goto(authorize(opaque()))
    await visitor.getByRole('alert').filter({ hasText: '仅注册者可授权' }).waitFor()
    expect(await approve.count()).toBe(0)

    await unregister.click()
    await unregisterDialog.getByRole('button', { name: '确认取消注册' }).click()
    await row.waitFor({ state: 'detached' })
    await page.reload()
    await page.getByRole('heading', { name: '还没有注册应用' }).waitFor()
  } finally {
    await visitor.close()
    await page.close()
    vi.unstubAllGlobals()
  }
})

test('the admin console manages users and multiple repository authorizations', async () => {
  const unauthenticated = await fetch(`${origin}/admin`)
  expect(unauthenticated.headers.get('x-robots-tag')).toBe('noindex')
  expect(await unauthenticated.text()).not.toContain('reader@example.org')
  const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    await page.goto(`${origin}/admin`)
    await page.waitForURL('**/login')
    await page
      .context()
      .addCookies([
        { name: 'portal_session', value: adminSession.split('=')[1], url: origin, httpOnly: true },
      ])
    await page.goto(`${origin}/account`)
    await page.getByRole('link', { name: '管理后台' }).click()
    await page.getByText('reader@example.org').waitFor()
    await screenshot(page, 'admin-users-desktop')
    await page.getByLabel('按邮箱搜索').fill('reader')
    await page.getByRole('button', { name: '搜索' }).click()
    const rows = page.getByRole('list', { name: '用户' }).getByRole('listitem')
    await rows.filter({ hasText: 'admin@' }).waitFor({ state: 'detached' })
    const reader = rows.filter({ hasText: 'reader@example.org' })
    page.once('dialog', (dialog) => void dialog.accept())
    await reader.getByRole('button', { name: '停用', exact: true }).click()
    await reader.getByText(/已停用/).waitFor()
    await page.reload()
    await reader.getByText(/已停用/).waitFor()
    page.once('dialog', (dialog) => void dialog.accept())
    await reader.getByRole('button', { name: '恢复', exact: true }).click()
    await reader.getByText(/正常/).waitFor()

    await page.getByRole('link', { name: 'CLI 凭据' }).click()
    const issue = page.getByRole('button', { name: '签发 CLI Token' })
    await issue.waitFor()
    await screenshot(page, 'admin-cli-desktop')
    await issue.click()
    const token = page.getByLabel('CLI Token（仅本次显示）')
    await token.waitFor()
    const headers = { Authorization: `Bearer ${await token.inputValue()}` }
    expect((await fetch(`${origin}/api/cli/users`, { headers })).status).toBe(200)
    await page.getByRole('button', { name: '撤销 CLI Token' }).click()
    await token.waitFor({ state: 'detached' })
    expect((await fetch(`${origin}/api/cli/users`, { headers })).status).toBe(401)

    await page.getByRole('link', { name: '可发布仓库' }).click()
    await page.getByText('zixiao-labs/handbook', { exact: true }).waitFor()
    const repositoryField = page.getByLabel('仓库全名')
    const idField = page.getByLabel('仓库数字 ID')
    const grant = async (repository: string, id: string) => {
      await repositoryField.fill(repository)
      await idField.fill(id)
      page.once('dialog', (dialog) => void dialog.accept())
      await page.getByRole('button', { name: '授权发布' }).click()
    }
    let grantRequests = 0
    let failRefresh = true
    await page.route('**/api/admin/repositories', (route) => {
      if (route.request().method() === 'POST') grantRequests++
      else if (grantRequests === 1 && failRefresh) {
        failRefresh = false
        return route.fulfill({ status: 503, json: { error: 'Test refresh failure' } })
      }
      return route.continue()
    })
    await grant('zixiao-labs/guide', '456')
    const added = page.getByRole('listitem').filter({ hasText: 'zixiao-labs/guide' })
    await page.getByRole('status').filter({ hasText: '仓库已获发布授权' }).waitFor()
    await page.getByRole('alert').filter({ hasText: '授权列表刷新失败' }).waitFor()
    await page.getByRole('button', { name: '重新读取' }).click()
    await added.waitFor()
    expect(grantRequests).toBe(1)
    await grant('zixiao-labs/guide', '457')
    await page.getByRole('alert').filter({ hasText: '已获授权' }).waitFor()
    await page.reload()
    await added.waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await expectMode(page, 'dark')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await screenshot(page, 'admin-repositories-mobile-dark')
    page.once('dialog', (dialog) => void dialog.accept())
    await added.getByRole('button', { name: '撤销授权' }).click()
    await added.waitFor({ state: 'detached' })
    await page.getByText('zixiao-labs/handbook', { exact: true }).waitFor()
  } finally {
    await page.close()
  }
})

test('a new visitor can retry GitHub login after verifying their primary email', async () => {
  const page = await browser!.newPage({ viewport: { width: 390, height: 844 } })
  const email = 'new-reader@example.org'
  let verified = false
  const fetchHttp = globalThis.fetch
  vi.stubGlobal('fetch', (input: string, options?: RequestInit) => {
    if (input === 'https://github.com/login/oauth/access_token')
      return Promise.resolve(Response.json({ access_token: 'fake-access-token' }))
    if (input === 'https://api.github.com/user')
      return Promise.resolve(Response.json({ id: 67890 }))
    if (input === 'https://api.github.com/user/emails?per_page=100')
      return Promise.resolve(Response.json([{ email, primary: true, verified }]))
    return fetchHttp(input, options)
  })
  try {
    await mockGithubAuthorization(page)
    await page.goto(`${origin}/login`)
    const github = page.getByRole('link', { name: '使用 GitHub 登录' })
    await github.click()
    await page.waitForURL(`${origin}/login?error=email`)
    await page.getByRole('alert').filter({ hasText: '请先在 GitHub 验证主邮箱' }).waitFor()
    expect((await page.request.get(`${origin}/api/account`)).status()).toBe(401)

    verified = true
    await github.click()
    await page.waitForURL(`${origin}/account`)
    await page.getByText(email, { exact: true }).waitFor()
    await page.getByText('访客', { exact: true }).waitFor()
    await page.reload()
    await page.getByText(email, { exact: true }).waitFor()
    await page.getByRole('button', { name: '退出登录' }).click()
    await page.waitForURL(`${origin}/login`)
    expect((await page.request.get(`${origin}/api/account`)).status()).toBe(401)
  } finally {
    vi.unstubAllGlobals()
    await page.close()
  }
})
