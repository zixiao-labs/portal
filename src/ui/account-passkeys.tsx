import { Button, TextField } from '@zixiao-labs/ui-kits-react'
import { useEffect, useState, type FormEvent } from 'react'
import { passkeyNameLimit, passkeysPath, type PasskeyInfo } from '../passkey-info'
import { addPasskey, passkeyMessage } from './passkey'
import { RequestError, requestJson } from './request'

const addedDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })

export function AccountPasskeys() {
  const [keys, setKeys] = useState<PasskeyInfo[]>()
  const [name, setName] = useState('')
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void requestJson<PasskeyInfo[]>(passkeysPath, 'GET', undefined, controller.signal)
      .then(setKeys)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) showError(err)
      })
    return () => controller.abort()
  }, [attempt])

  function showError(err: unknown, register = false) {
    if (err instanceof RequestError && err.status === 401) window.location.replace('/login')
    else setError(passkeyMessage(err, register))
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setPending('add')
    setError('')
    setStatus('')
    try {
      setKeys(await addPasskey(name.trim()))
      setName('')
      setStatus('通行密钥已绑定，下次可以直接用它登录。')
    } catch (err) {
      showError(err, true)
    } finally {
      setPending('')
    }
  }

  async function remove(key: PasskeyInfo) {
    if (pending || !window.confirm(`移除「${key.name}」？移除后不能再使用该密钥登录。`)) return
    setPending(key.id)
    setError('')
    setStatus('')
    try {
      setKeys(await requestJson<PasskeyInfo[]>(passkeysPath, 'DELETE', { id: key.id }))
      setStatus('通行密钥已移除。')
    } catch (err) {
      showError(err)
    } finally {
      setPending('')
    }
  }

  return (
    <section className="account-link account-passkeys" aria-labelledby="passkeys-title">
      <h3 id="passkeys-title">通行密钥（Passkey）</h3>
      <p className="muted">绑定后，可以用设备解锁或安全密钥登录，无需邮箱验证码或 GitHub。</p>
      {keys ? (
        <>
          {keys.length > 0 && (
            <ul className="passkey-list" aria-label="已绑定的通行密钥">
              {keys.map((key) => (
                <li key={key.id}>
                  <div>
                    <bdi>{key.name}</bdi>
                    <small>添加于 {addedDate.format(key.created * 1000)}</small>
                  </div>
                  <Button
                    variant="outline"
                    aria-label={`移除通行密钥：${key.name}`}
                    disabled={Boolean(pending)}
                    onClick={() => void remove(key)}
                  >
                    {pending === key.id ? '正在移除…' : '移除'}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <form className="form-stack" onSubmit={save}>
            <TextField
              label="密钥名称（可选）"
              placeholder="例如：我的电脑"
              value={name}
              onChange={setName}
              isDisabled={Boolean(pending)}
              inputProps={{ maxLength: passkeyNameLimit }}
            />
            <Button type="submit" variant="outline" disabled={Boolean(pending)}>
              {pending === 'add' ? '等待设备验证…' : '添加通行密钥'}
            </Button>
          </form>
        </>
      ) : error ? (
        <Button
          variant="outline"
          onClick={() => {
            setError('')
            setAttempt((value) => value + 1)
          }}
        >
          重试读取
        </Button>
      ) : (
        <p className="muted" role="status">
          正在读取通行密钥…
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {status && <p role="status">{status}</p>}
    </section>
  )
}
