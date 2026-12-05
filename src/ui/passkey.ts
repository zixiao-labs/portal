import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  WebAuthnError,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import { passkeyLoginPath, passkeysPath, type PasskeyInfo } from '../passkey-info'
import { requestJson, userMessage } from './request'

const unsupported = '当前浏览器不支持通行密钥，请使用支持的浏览器或其他登录方式。'

export async function signInWithPasskey() {
  if (!browserSupportsWebAuthn()) throw new Error(unsupported)
  const optionsJSON = await requestJson<PublicKeyCredentialRequestOptionsJSON>(
    `${passkeyLoginPath}/options`,
    'POST',
  )
  const credential = await startAuthentication({ optionsJSON })
  await requestJson(`${passkeyLoginPath}/verify`, 'POST', { credential })
}

export async function addPasskey(name: string) {
  if (!browserSupportsWebAuthn()) throw new Error(unsupported)
  const optionsJSON = await requestJson<PublicKeyCredentialCreationOptionsJSON>(
    `${passkeysPath}/options`,
    'POST',
  )
  const credential = await startRegistration({ optionsJSON })
  return requestJson<PasskeyInfo[]>(`${passkeysPath}/verify`, 'POST', { credential, name })
}

export function passkeyMessage(error: unknown, register = false) {
  if (error instanceof Error && error.message === unsupported) return unsupported
  if (error instanceof WebAuthnError) {
    if (error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return '此通行密钥已绑定。'
    return register
      ? '未完成通行密钥绑定。请重试，或换用支持设备验证的通行密钥。'
      : '未完成通行密钥登录。请选择已绑定的通行密钥，或使用其他登录方式。'
  }
  return userMessage(error)
}
