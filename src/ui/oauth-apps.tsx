import { ArrowLeft } from '@gravity-ui/icons'
import { Link } from '@tanstack/react-router'
import {
  Button,
  Checkbox,
  CheckboxGroup,
  Radio,
  RadioGroup,
  TextField,
} from '@zixiao-labs/ui-kits-react'
import { useEffect, useLayoutEffect, useRef, useState, type SubmitEvent } from 'react'
import {
  defaultOAuthAudience,
  oauthAppsPath,
  oauthAudienceLabels,
  oauthAudiences,
  oauthScopeLabels,
  type OAuthApp,
  type OAuthApps,
  type OAuthAudience,
  type OAuthScope,
} from '../oauth-app-info'
import { requestJson, RequestError, userMessage } from './request'

function ScopeChoices({
  allowedScopes,
  value,
  onChange,
  disabled,
}: {
  allowedScopes: OAuthScope[]
  value: OAuthScope[]
  onChange: (scopes: OAuthScope[]) => void
  disabled: boolean
}) {
  return (
    <CheckboxGroup
      className="oauth-scope"
      label="权限"
      description="至少选择一项权限。"
      value={value}
      onChange={(selected) => onChange(allowedScopes.filter((scope) => selected.includes(scope)))}
      isDisabled={disabled}
    >
      {allowedScopes.map((scope) => (
        <Checkbox key={scope} value={scope}>
          {oauthScopeLabels[scope]}
        </Checkbox>
      ))}
    </CheckboxGroup>
  )
}

function AudienceChoices({
  value,
  onChange,
  disabled,
}: {
  value: OAuthAudience
  onChange: (audience: OAuthAudience) => void
  disabled: boolean
}) {
  return (
    <RadioGroup
      className="oauth-audience"
      label="授权对象"
      description="Token 代表授权时登录的账户，不会继承应用注册者的权限。"
      value={value}
      onChange={(selected) => {
        const audience = oauthAudiences.find((option) => option === selected)
        if (audience) onChange(audience)
      }}
      isDisabled={disabled}
    >
      {oauthAudiences.map((audience) => (
        <Radio key={audience} value={audience}>
          {oauthAudienceLabels[audience]}
        </Radio>
      ))}
    </RadioGroup>
  )
}

type SettingsUpdate = Pick<OAuthApp, 'clientId' | 'scopes' | 'audience'> & { changed: boolean }

function AppSettingsEditor({
  app,
  allowedScopes,
  onSave,
  onClose,
}: {
  app: OAuthApp
  allowedScopes: OAuthScope[]
  onSave: (result: SettingsUpdate) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [scopes, setScopes] = useState(() =>
    app.scopes.filter((scope) => allowedScopes.includes(scope)),
  )
  const [audience, setAudience] = useState(app.audience)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const changed =
    audience !== app.audience ||
    scopes.length !== app.scopes.length ||
    scopes.some((scope) => !app.scopes.includes(scope))

  useLayoutEffect(() => {
    dialog.current?.showModal()
  }, [])

  async function save(event: SubmitEvent<HTMLFormElement>) {
    const { submitter } = event.nativeEvent
    // The Return button submits with method="dialog"; let the browser dismiss it.
    if (submitter instanceof HTMLButtonElement && submitter.formMethod === 'dialog') return
    event.preventDefault()
    if (busy || !changed || scopes.length === 0) return
    setBusy(true)
    setError('')
    try {
      const result = await requestJson<SettingsUpdate>(
        `${oauthAppsPath}/${app.clientId}`,
        'PATCH',
        {
          scopes,
          audience,
        },
      )
      dialog.current?.close()
      onSave(result)
    } catch (err) {
      if (err instanceof RequestError && err.status === 401) window.location.replace('/login')
      else setError(userMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="sheet oauth-dialog"
      aria-labelledby="oauth-edit-title"
      aria-describedby="oauth-edit-description"
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault()
      }}
    >
      <h2 id="oauth-edit-title">修改授权设置</h2>
      <p className="oauth-confirm-copy" id="oauth-edit-description">
        <bdi>{app.name}</bdi> 的 Client ID 保持不变。修改后，现有
        Token、授权码和待批准的授权请求将失效，客户端需要重新授权。
      </p>
      <form className="form-stack" onSubmit={save}>
        <AudienceChoices value={audience} onChange={setAudience} disabled={busy} />
        <ScopeChoices
          allowedScopes={allowedScopes}
          value={scopes}
          onChange={setScopes}
          disabled={busy}
        />
        {error && (
          <p className="error oauth-feedback" role="alert">
            {error}
          </p>
        )}
        <div className="oauth-actions">
          <Button
            type="submit"
            formMethod="dialog"
            formNoValidate
            variant="outline"
            disabled={busy}
            autoFocus
          >
            返回
          </Button>
          <Button type="submit" variant="solid" disabled={busy || !changed || scopes.length === 0}>
            {busy ? '正在保存…' : '保存设置'}
          </Button>
        </div>
      </form>
    </dialog>
  )
}

export function OAuthAppsPage() {
  const [data, setData] = useState<OAuthApps>()
  const [reload, setReload] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [name, setName] = useState('')
  const [redirectUri, setRedirectUri] = useState('')
  const [scopes, setScopes] = useState<OAuthScope[]>(['docs:read'])
  const [audience, setAudience] = useState<OAuthAudience>(defaultOAuthAudience)
  const [editing, setEditing] = useState<OAuthApp>()
  const [confirmation, setConfirmation] = useState<{ app: OAuthApp; remove: boolean }>()
  const registerButton = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    void requestJson<OAuthApps>(oauthAppsPath, 'GET', undefined, controller.signal)
      .then(setData)
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        if (err instanceof RequestError && err.status === 401) window.location.replace('/login')
        else setLoadError(userMessage(err))
      })
    return () => controller.abort()
  }, [reload])

  useLayoutEffect(() => {
    if (confirmation) dialog.current?.showModal()
  }, [confirmation])

  async function act(operation: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    setStatus('')
    try {
      await operation()
    } catch (err) {
      if (err instanceof RequestError && err.status === 401) window.location.replace('/login')
      else setError(userMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function register(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (scopes.length === 0) return
    await act(async () => {
      const app = await requestJson<OAuthApp>(oauthAppsPath, 'POST', {
        name,
        redirectUris: redirectUri.trim() ? [redirectUri.trim()] : [],
        scopes,
        audience,
      })
      setData((current) => current && { ...current, apps: [app, ...current.apps] })
      setName('')
      setRedirectUri('')
      setScopes(['docs:read'])
      setAudience(defaultOAuthAudience)
      setShowForm(false)
      registerButton.current?.focus()
      setStatus(`已注册 ${app.name}。请将 Client ID 填入客户端，再发起授权。`)
    })
  }

  function confirmRevocation(app: OAuthApp, remove: boolean) {
    // Keep the chosen app until the dialog's asynchronous close event is handled.
    setConfirmation((pending) => pending ?? { app, remove })
  }

  async function revoke(app: OAuthApp, remove: boolean) {
    return act(async () => {
      const path = `${oauthAppsPath}/${app.clientId}`
      await requestJson(remove ? path : `${path}/tokens`, 'DELETE')
      setData(
        (current) =>
          current && {
            ...current,
            apps: remove
              ? current.apps.filter(({ clientId }) => clientId !== app.clientId)
              : current.apps.map((item) =>
                  item.clientId === app.clientId ? { ...item, activeTokens: 0 } : item,
                ),
          },
      )
      if (remove) registerButton.current?.focus()
      setStatus(remove ? `已取消 ${app.name} 的注册。` : `已清除 ${app.name} 的授权 Token。`)
    })
  }

  return (
    <main className="workspace oauth-workspace" id="main">
      <Link className="quiet-link oauth-back" to="/account">
        <ArrowLeft width={16} height={16} aria-hidden /> 个人中心
      </Link>
      <header className="workspace-head">
        <h1>OAuth 应用</h1>
        {data && (
          <Button
            ref={registerButton}
            variant={showForm ? 'outline' : 'solid'}
            aria-disabled={busy}
            aria-expanded={showForm}
            onClick={() => {
              if (!busy) setShowForm(!showForm)
            }}
          >
            {showForm ? '关闭注册表单' : '注册应用'}
          </Button>
        )}
      </header>
      {loadError ? (
        <>
          <p className="error" role="alert">
            {loadError}
          </p>
          <Button
            variant="outline"
            onClick={() => {
              setLoadError('')
              setReload(reload + 1)
            }}
          >
            重新读取
          </Button>
        </>
      ) : !data ? (
        <p role="status">正在读取应用…</p>
      ) : (
        <>
          {showForm && (
            <form
              className="sheet form-stack oauth-form"
              onSubmit={register}
              aria-label="注册 OAuth 应用"
            >
              <TextField
                label="应用名称"
                isRequired
                value={name}
                onChange={setName}
                inputProps={{ maxLength: 80 }}
              />
              <TextField
                label="回调地址（可选）"
                type="url"
                value={redirectUri}
                onChange={setRedirectUri}
                description="仅使用设备码授权时留空；否则填写完整的 HTTPS 或本地回环地址。"
                inputProps={{ maxLength: 512, autoCapitalize: 'none', spellCheck: false }}
              />
              <AudienceChoices value={audience} onChange={setAudience} disabled={busy} />
              <ScopeChoices
                allowedScopes={data.allowedScopes}
                value={scopes}
                onChange={setScopes}
                disabled={busy}
              />
              <Button type="submit" variant="solid" disabled={busy || scopes.length === 0}>
                {busy ? '正在注册…' : '确认注册'}
              </Button>
            </form>
          )}
          {error && (
            <p className="error oauth-feedback" role="alert">
              {error}
            </p>
          )}
          {status && (
            <p className="oauth-feedback" role="status">
              {status}
            </p>
          )}
          {data.apps.length === 0 ? (
            !showForm && (
              <section className="sheet" aria-labelledby="oauth-empty">
                <h2 id="oauth-empty">还没有注册应用</h2>
                <p className="muted oauth-feedback">
                  注册后，用 Client ID 连接 MCP 或其他支持 OAuth 的客户端。
                </p>
              </section>
            )
          ) : (
            <ul className="sheet oauth-list" aria-label="我的 OAuth 应用">
              {data.apps.map((app) => (
                <li key={app.clientId} className="oauth-row">
                  <div className="oauth-row-head">
                    <h2>
                      <bdi>{app.name}</bdi>
                    </h2>
                    <span className="muted oauth-count">{app.activeTokens} 个有效 Token</span>
                  </div>
                  <dl>
                    <div>
                      <dt>授权对象</dt>
                      <dd>{oauthAudienceLabels[app.audience]}</dd>
                    </div>
                    <div>
                      <dt>权限</dt>
                      {app.scopes.map((scope) => (
                        <dd key={scope}>{oauthScopeLabels[scope]}</dd>
                      ))}
                    </div>
                    <div>
                      <dt>Client ID</dt>
                      <dd>
                        <code className="oauth-code">{app.clientId}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>{app.redirectUris.length > 1 ? '回调地址列表' : '回调地址'}</dt>
                      {app.redirectUris.map((uri) => (
                        <dd key={uri}>
                          <bdi className="oauth-code">{uri}</bdi>
                        </dd>
                      ))}
                      {app.redirectUris.length === 0 && <dd>无（仅设备码授权）</dd>}
                    </div>
                  </dl>
                  <div className="oauth-actions">
                    <Button
                      variant="outline"
                      aria-haspopup="dialog"
                      disabled={busy}
                      onClick={() => {
                        setError('')
                        setStatus('')
                        setEditing(app)
                      }}
                    >
                      修改授权设置
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => confirmRevocation(app, false)}
                    >
                      清除 Token
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() => confirmRevocation(app, true)}
                    >
                      取消注册
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {editing && (
            <AppSettingsEditor
              app={editing}
              allowedScopes={data.allowedScopes}
              onClose={() => setEditing(undefined)}
              onSave={({ clientId, scopes, audience, changed }) => {
                setData(
                  (current) =>
                    current && {
                      ...current,
                      apps: current.apps.map((app) =>
                        app.clientId === clientId
                          ? {
                              ...app,
                              scopes,
                              audience,
                              activeTokens: changed ? 0 : app.activeTokens,
                            }
                          : app,
                      ),
                    },
                )
                setStatus(changed ? '已保存授权设置。客户端需要重新授权。' : '授权设置未更改。')
              }}
            />
          )}
          <dialog
            ref={dialog}
            className="sheet oauth-dialog"
            aria-labelledby="oauth-dialog-title"
            aria-describedby="oauth-dialog-description"
            onClose={({ currentTarget }) => {
              const confirmed = currentTarget.returnValue === 'confirm'
              // Escape may preserve the previous return value on this reused dialog.
              currentTarget.returnValue = ''
              setConfirmation(undefined)
              if (confirmed && confirmation) void revoke(confirmation.app, confirmation.remove)
            }}
          >
            {confirmation && (
              <>
                <h2 id="oauth-dialog-title">
                  {confirmation.remove ? '取消应用注册' : '清除授权 Token'}
                </h2>
                <p className="oauth-confirm-copy" id="oauth-dialog-description">
                  <bdi>{confirmation.app.name}</bdi> 的现有 Token 和已批准的授权请求将立即失效。
                  {confirmation.remove
                    ? '此 Client ID 也将失效。'
                    : 'Client ID 保持不变，可以再次授权。'}
                </p>
                <form method="dialog" className="oauth-actions">
                  <Button variant="outline" type="submit" value="cancel" autoFocus>
                    返回
                  </Button>
                  <Button variant="solid" type="submit" value="confirm">
                    {confirmation.remove ? '确认取消注册' : '确认清除'}
                  </Button>
                </form>
              </>
            )}
          </dialog>
          <Link
            to="/docs/$collection/$"
            params={{ collection: 'portal', _splat: 'mcp' }}
            className="quiet-link oauth-guide"
          >
            查看 OAuth 和 MCP 接入指南
          </Link>
        </>
      )}
    </main>
  )
}
