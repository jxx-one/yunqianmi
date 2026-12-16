/**
 * 密码管理页专属纯函数：强密码生成、域名/网址归一化。
 * 与构建产物中的实现保持一致（安全随机数用 crypto.getRandomValues + 拒绝采样）。
 */

export const MASKED_PASSWORD = '••••••••'
export const REVEAL_SECONDS = 15

const LOWERCASE = 'abcdefghijklmnopqrstuvwxyz'
const UPPERCASE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const DIGITS = '0123456789'
const SYMBOLS = '!@#$%^&*-_=+?'

/**
 * 取 [0, max) 内的安全随机整数（拒绝采样，避免取模偏差）。
 * 浏览器不支持 WebCrypto 时抛错，由调用方给出中文提示。
 */
export function secureRandomInt(max) {
  const cryptoObj = globalThis.crypto
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('浏览器不支持安全随机数')
  }
  const limit = Math.floor(4294967296 / max) * max
  const buffer = new Uint32Array(1)
  let value = 0
  do {
    cryptoObj.getRandomValues(buffer)
    value = buffer[0]
  } while (value >= limit)
  return value % max
}

/**
 * 生成强密码：默认长度 16（整数时收敛到 8–128）。
 * 保证至少包含小写、大写、数字、符号各一个，再整体洗牌。
 */
export function generateStrongPassword(length = 16) {
  const numeric = Number(length)
  const size = Number.isInteger(numeric) ? Math.max(8, Math.min(128, numeric)) : 16
  const groups = [LOWERCASE, UPPERCASE, DIGITS, SYMBOLS]
  const all = groups.join('')
  const chars = groups.map((group) => group[secureRandomInt(group.length)])
  while (chars.length < size) chars.push(all[secureRandomInt(all.length)])
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = secureRandomInt(i + 1)
    const temp = chars[i]
    chars[i] = chars[j]
    chars[j] = temp
  }
  return chars.join('')
}

/**
 * 归一化域名：转小写、去协议、去路径/查询/锚点、去端口、去 www.、去首尾点。
 */
export function normalizeDomain(value) {
  let text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (text === '') return ''
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  text = text.split(/[/?#]/, 1)[0] || ''
  text = text.replace(/:\d+$/, '')
  text = text.replace(/^www\./, '')
  text = text.replace(/^\.+/, '').replace(/\.+$/, '')
  return text
}

/**
 * 从用户输入的网址中解析域名；仅接受 http/https，无法解析返回空字符串。
 */
export function domainFromUrl(value) {
  const text = String(value ?? '').trim()
  if (text === '') return ''
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return normalizeDomain(parsed.hostname)
  } catch {
    return ''
  }
}

/**
 * 提交/失焦时补全网址：可解析的主机名且缺协议时补 https://；其余原样返回。
 */
export function normalizeUrlInput(value) {
  const text = String(value ?? '').trim()
  if (text === '') return ''
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || domainFromUrl(text) === ''
    ? text
    : `https://${text}`
}
