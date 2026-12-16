/**
 * VAULT_KEY 与 AES-256-GCM 加解密。
 *
 * - 每次加密生成随机 12 字节 IV，密文格式：`v1.<base64url(iv)>.<base64url(ciphertext+tag)>`；
 * - VAULT_KEY 任意长度字符串，先做 SHA-256 摘要得到 256 位 AES 密钥；
 * - 未配置 VAULT_KEY 时使用写死的本地开发兜底（仅限本地开发，部署前必须配置真实值），
 *   overview 的 system.vault 会标记 degraded；
 * - 解密失败统一抛 HttpProblem(500, DECRYPT_FAILED)，不把密文或密钥写进日志/响应。
 */

import { HttpProblem } from './http.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const ALGORITHM = 'AES-GCM'
const IV_BYTES = 12
const ENVELOPE_VERSION = 'v1'

/** 仅用于本地开发的兜底密钥；部署时必须通过 Secret 配置 VAULT_KEY。 */
const DEV_VAULT_KEY = 'yunqianmi-local-dev-vault-key-not-for-production'

export function resolveVaultConfig(env = {}) {
  const configured = typeof env.VAULT_KEY === 'string' && env.VAULT_KEY.trim() !== ''
  return {
    key: configured ? env.VAULT_KEY : DEV_VAULT_KEY,
    configured,
  }
}

export function isVaultConfigured(env = {}) {
  return resolveVaultConfig(env).configured
}

// rawKey -> Promise<CryptoKey>，小容量缓存减少重复摘要/导入。
const keyCache = new Map()

function importAesKey(rawKey) {
  let cached = keyCache.get(rawKey)
  if (!cached) {
    cached = (async () => {
      const digest = await crypto.subtle.digest('SHA-256', encoder.encode(rawKey))
      return crypto.subtle.importKey('raw', digest, { name: ALGORITHM }, false, ['encrypt', 'decrypt'])
    })()
    keyCache.set(rawKey, cached)
    if (keyCache.size > 8) {
      const oldest = keyCache.keys().next().value
      if (oldest !== undefined) keyCache.delete(oldest)
    }
    cached.catch(() => {
      keyCache.delete(rawKey)
    })
  }
  return cached
}

function bytesToBase64Url(bytes) {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('invalid base64url')
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** 用 VAULT_KEY 加密明文字符串，返回可入库的密文信封字符串。 */
export async function encryptVaultText(plainText, env = {}) {
  const { key } = resolveVaultConfig(env)
  const aesKey = await importAesKey(key)
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const cipherBuffer = await crypto.subtle.encrypt({ name: ALGORITHM, iv }, aesKey, encoder.encode(plainText))
  return `${ENVELOPE_VERSION}.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(cipherBuffer))}`
}

/**
 * 解密并返回明文。任何格式/密钥/认证标签错误都转为 500 DECRYPT_FAILED，
 * 不泄漏底层异常信息。
 */
export async function decryptVaultText(envelope, env = {}) {
  const parts = typeof envelope === 'string' ? envelope.split('.') : []
  if (parts.length !== 3 || parts[0] !== ENVELOPE_VERSION) {
    throw decryptionFailed()
  }

  let iv
  let cipher
  try {
    iv = base64UrlToBytes(parts[1])
    cipher = base64UrlToBytes(parts[2])
  } catch {
    throw decryptionFailed()
  }
  if (iv.length !== IV_BYTES || cipher.length <= 16) {
    throw decryptionFailed()
  }

  try {
    const aesKey = await importAesKey(resolveVaultConfig(env).key)
    const plainBuffer = await crypto.subtle.decrypt({ name: ALGORITHM, iv }, aesKey, cipher)
    return decoder.decode(plainBuffer)
  } catch {
    throw decryptionFailed()
  }
}

function decryptionFailed() {
  return new HttpProblem(
    500,
    'DECRYPT_FAILED',
    '云端加密数据无法解密，请检查 VAULT_KEY 配置是否变更。',
  )
}
