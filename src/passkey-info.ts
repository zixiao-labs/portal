export const passkeysPath = '/api/account/passkeys'
export const passkeyLoginPath = '/api/auth/passkey'
export const passkeyNameLimit = 60

export type PasskeyInfo = { id: string; name: string; created: number }
