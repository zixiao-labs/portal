import { ArrowRight, BookOpen, Fingerprint, LogoGithub } from '@gravity-ui/icons'
import { Link, getRouteApi } from '@tanstack/react-router'
import { Button, TextField } from '@zixiao-labs/ui-kits-react'
import { useEffect, useState, type FormEvent } from 'react'
import dawn from '../../assets/zixiao-dawn.webp?url'
import {
  oauthConsentPath,
  oauthDeviceVerifyPath,
  oauthScopeLabels,
  type OAuthConsent,
  type OAuthScope,
} from '../oauth-app-info'
import type { DeviceLogin } from '../routes/login'
import { passkeyMessage, signInWithPasskey } from './passkey'
import { requestJson, userMessage } from './request'

const oauthErrors = {
  setup: 'GitHub 登录暂未配置。',
  github: 'GitHub 登录未完成，请重试。',
  email: '请先在 GitHub 验证主邮箱，再回来登录。',
  account: 'GitHub 主邮箱与门户账户有冲突。请用原方式登录，或联系管理员。',
  suspended: '此账户已停用，请联系管理员。',
}

const approveLabels: Record<OAuthScope, string> = {
  'docs:read': '允许读取文档',
  'oauth:apps': '允许管理应用',
  'docs:repositories': '允许管理发布权限',
}

const deviceTitles: Record<DeviceLogin, string> = {
  verify: '输入设备码',
  approved: '设备授权已批准',
  denied: '设备授权已拒绝',
}

const loginRoute = getRouteApi('/login')

export function LoginRoute() {
  const { error, mcp, device, verifyEmail } = loginRoute.useSearch()
  return (
    <LoginPage
      key={device ?? (mcp ? 'mcp' : 'login')}
      oauthError={error}
      mcp={!device && mcp}
      device={device}
      verifyEmail={verifyEmail}
    />
  )
}

function DeviceVerification() {
  const [userCode, setUserCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await requestJson(oauthDeviceVerifyPath, 'POST', { userCode })
      window.location.assign('/login?mcp=true')
    } catch (err) {
      setError(userMessage(err))
      setBusy(false)
    }
  }

  return (
    <form className="form-stack" onSubmit={submit}>
      <TextField
        label="设备码"
        description="只输入你刚刚在自己设备上看到的代码。"
        placeholder="XXXXX-XXXXX"
        isRequired
        value={userCode}
        onChange={(value) => {
          setUserCode(value)
          setError('')
        }}
        isInvalid={Boolean(error)}
        errorMessage={error}
        inputProps={{
          maxLength: 32,
          autoCapitalize: 'characters',
          autoComplete: 'off',
          spellCheck: false,
        }}
      />
      <Button type="submit" variant="solid" disabled={busy}>
        {busy ? '正在验证…' : '继续'}
      </Button>
    </form>
  )
}

function LoginPage({
  oauthError,
  mcp,
  device,
  verifyEmail,
}: {
  oauthError?: string
  mcp?: boolean
  device?: DeviceLogin
  verifyEmail?: boolean
}) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [passkeyBusy, setPasskeyBusy] = useState(false)
  const [passkeyError, setPasskeyError] = useState('')
  const [consent, setConsent] = useState<OAuthConsent>()
  const [consentError, setConsentError] = useState('')
  useEffect(() => {
    if (!mcp) return
    const controller = new AbortController()
    void requestJson<OAuthConsent>(oauthConsentPath, 'GET', undefined, controller.signal)
      .then(setConsent)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setConsentError(userMessage(err))
      })
    return () => controller.abort()
  }, [mcp])

  const githubError =
    oauthError && Object.hasOwn(oauthErrors, oauthError)
      ? oauthErrors[oauthError as keyof typeof oauthErrors]
      : ''

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || passkeyBusy) return
    setBusy(true)
    setError('')
    try {
      if (sent) {
        await requestJson('/api/auth/email/verify', 'POST', { email, code })
        window.location.assign(mcp ? '/login?mcp=true' : '/account')
      } else {
        await requestJson('/api/auth/email/send', 'POST', { email })
        setSent(true)
      }
    } catch (err) {
      setError(userMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function signIn() {
    if (busy || passkeyBusy) return
    setPasskeyBusy(true)
    setPasskeyError('')
    try {
      await signInWithPasskey()
      window.location.assign(mcp ? '/login?mcp=true' : '/account')
    } catch (err) {
      setPasskeyError(passkeyMessage(err))
      setPasskeyBusy(false)
    }
  }

  return (
    <main className="login-stage" id="main">
      <div className="login-frame">
        <img className="login-art" src={dawn} alt="" width="864" height="1080" />
        <section className="login-surface" aria-labelledby="login-title">
          <div className="login-content">
            <h1 id="login-title">
              {device ? deviceTitles[device] : mcp ? '授权 OAuth 应用' : '登录门户'}
            </h1>
            {device === 'verify' ? (
              <DeviceVerification />
            ) : device ? (
              <p className="login-lede">
                {device === 'approved'
                  ? '返回设备，客户端会自动完成连接。'
                  : '返回设备。如需连接，请在客户端重新发起授权。'}
              </p>
            ) : mcp ? (
              <>
                {consentError ? (
                  <p className="error" role="alert">
                    {consentError}
                  </p>
                ) : !consent ? (
                  <p className="muted" role="status">
                    正在检查授权请求…
                  </p>
                ) : (
                  <>
                    <dl className="oauth-consent-details">
                      <div>
                        <dt>应用</dt>
                        <dd>
                          <bdi>{consent.appName}</bdi>
                        </dd>
                      </div>
                      {consent.stage === 'approve' && (
                        <div>
                          <dt>授权账户</dt>
                          <dd>
                            <bdi>{consent.email}</bdi>
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt>请求权限</dt>
                        {consent.scopes.map((scope) => (
                          <dd key={scope}>{oauthScopeLabels[scope]}</dd>
                        ))}
                      </div>
                      <div>
                        <dt>{consent.userCode ? '设备码' : '回调地址'}</dt>
                        <dd>
                          <bdi className="oauth-code">
                            {consent.userCode ?? consent.redirectUri}
                          </bdi>
                        </dd>
                      </div>
                    </dl>
                    {consent.stage === 'approve' ? (
                      <form method="post" action={oauthConsentPath} className="form-stack">
                        <input type="hidden" name="id" value={consent.id} />
                        <p className="muted oauth-consent-hint">
                          {consent.userCode
                            ? '核对设备上显示的代码，只批准你刚刚发起的连接。'
                            : '核对回调地址，只批准你刚刚发起的连接。'}
                        </p>
                        <Button type="submit" name="decision" value="approve" variant="solid">
                          {consent.scopes.length === 1
                            ? approveLabels[consent.scopes[0]]
                            : '批准授权'}
                        </Button>
                        <Button type="submit" name="decision" value="deny" variant="ghost">
                          拒绝
                        </Button>
                      </form>
                    ) : consent.stage === 'sign-in' ? (
                      <a className="github-button" href="/api/auth/github?mcp=true">
                        <LogoGithub aria-hidden width={18} height={18} /> 使用 GitHub 登录
                      </a>
                    ) : null}
                  </>
                )}
                {githubError && (
                  <p className="error github-error" role="alert">
                    {githubError}
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="login-lede" id="github-description">
                  首次使用 GitHub 登录会自动创建账户。
                </p>
                <a
                  className="github-button"
                  href="/api/auth/github"
                  aria-describedby="github-description"
                >
                  <LogoGithub aria-hidden width={20} height={20} /> 使用 GitHub 登录
                </a>
                {githubError && (
                  <p className="error github-error" role="alert">
                    {githubError}
                  </p>
                )}
              </>
            )}
            {!device && !verifyEmail && (!mcp || consent?.stage === 'sign-in') && (
              <div className="form-stack passkey-sign-in">
                <Button
                  variant="outline"
                  disabled={busy || passkeyBusy}
                  onClick={() => void signIn()}
                >
                  <Fingerprint aria-hidden width={20} height={20} />
                  {passkeyBusy ? '等待设备验证…' : '使用通行密钥登录'}
                </Button>
                {passkeyError && (
                  <p className="error" role="alert">
                    {passkeyError}
                  </p>
                )}
              </div>
            )}
            {!device && (!mcp || (consent && consent.stage !== 'approve')) && (
              <form
                id="work-email"
                onSubmit={submit}
                className="form-stack login-form"
                aria-labelledby="work-email-title"
              >
                <h2 id="work-email-title">员工邮箱登录</h2>
                {sent ? (
                  <>
                    <p className="code-sent" role="status">
                      验证码已发送到 <b>{email}</b>，10 分钟内有效。
                    </p>
                    <TextField
                      label="验证码"
                      value={code}
                      onChange={setCode}
                      isRequired
                      autoFocus
                      placeholder="输入 6 位数字"
                      autoComplete="one-time-code"
                      inputProps={{ inputMode: 'numeric', pattern: '[0-9]{6}', maxLength: 6 }}
                    />
                  </>
                ) : (
                  <TextField
                    label="工作邮箱"
                    name="email"
                    type="email"
                    autoComplete="email"
                    isRequired
                    value={email}
                    onChange={setEmail}
                    placeholder="name@zixiaolabs.com"
                    description="仅限 @zixiaolabs.com 邮箱"
                  />
                )}
                {error && (
                  <p className="error" role="alert">
                    {error}
                  </p>
                )}
                <Button
                  type="submit"
                  variant={sent ? 'solid' : 'outline'}
                  disabled={busy || passkeyBusy}
                >
                  {sent ? (busy ? '正在验证…' : '验证并登录') : busy ? '正在发送…' : '发送验证码'}
                </Button>
                {sent && (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setSent(false)
                      setCode('')
                      setError('')
                    }}
                  >
                    返回邮箱输入
                  </Button>
                )}
              </form>
            )}
            <Link to="/docs" className="quiet-link login-docs">
              <BookOpen aria-hidden width={16} height={16} />
              浏览公开文档 <ArrowRight aria-hidden width={16} height={16} />
            </Link>
          </div>
        </section>
      </div>
    </main>
  )
}
