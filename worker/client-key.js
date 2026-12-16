/**
 * 扩展客户端密钥的生成、摘要与提示。
 *
 * - 格式：`yqm_` + 32 字节随机数的 base64url（43 字符），共 47 字符；
 * - 数据库保存 key_hash（SHA-256 十六进制，供登录查找）与 key_enc（AES-256-GCM，供管理员查看/复制）；
 * - 列表/日志只展示 key_hint（末尾 4 位），不输出原始密钥。
 */

const encoder = new TextEncoder()
const KEY_PREFIX = 'yqm_'

function bytesToBase64Url(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function bytesToHex(bytes) {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

/** 生成一个新的客户端密钥（高熵随机）。 */
export function generateClientKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `${KEY_PREFIX}${bytesToBase64Url(bytes)}`
}

/** 客户端密钥摘要：SHA-256 十六进制，供数据库按哈希查找与比对。 */
export async function hashClientKey(key) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(String(key))))
  return bytesToHex(digest)
}

/** 列表展示用的掩码提示（只保留末尾 4 位，不暴露完整密钥）。 */
export function clientKeyHint(key) {
  const text = typeof key === 'string' ? key : ''
  return text.length >= 4 ? `yqm_••••${text.slice(-4)}` : 'yqm_••••'
}
