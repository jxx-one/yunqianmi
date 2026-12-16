/**
 * TOTP 核心算法（RFC 6238）与密钥解析，原生实现不依赖第三方库。
 *
 * - Base32：A-Z 2-7，允许空格、小写、= 填充；解码时校验尾部位为 0；
 * - otpauth://totp/... URI：issuer/account 来自标签与 issuer 参数，algorithm/digits/period 来自查询参数；
 * - 验证码计算用 WebCrypto HMAC-SHA1/SHA256/SHA512 + 动态截断，计数器为 floor(time / period)。
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_LOOKUP = new Map(Array.from(BASE32_ALPHABET, (char, index) => [char, index]))

const ALGORITHM_HASH = {
  SHA1: 'SHA-1',
  SHA256: 'SHA-256',
  SHA512: 'SHA-512',
}

/** 把算法名规范成 SHA1 | SHA256 | SHA512（容忍大小写与连字符）；非法返回 null。 */
export function normalizeAlgorithm(value) {
  if (typeof value !== 'string') return null
  const compact = value.trim().toUpperCase().replace(/-/g, '')
  return Object.prototype.hasOwnProperty.call(ALGORITHM_HASH, compact) ? compact : null
}

/**
 * 规范化 Base32 密钥：去掉所有空白、转大写、校验字符与填充。
 * 返回不带填充的规范密钥（如 `JBSWY3DPEHPK3PXP`）；格式非法返回 null。
 */
export function normalizeBase32Secret(input) {
  if (typeof input !== 'string') return null
  const compact = input.replace(/\s+/g, '').toUpperCase()
  if (compact === '') return null
  // 只允许 [A-Z2-7] 以及末尾 0~6 个 = 填充
  if (!/^[A-Z2-7]+={0,6}$/.test(compact)) return null
  if (compact.includes('=')) {
    // 带填充时总长度必须是 8 的倍数（RFC 4648）
    if (compact.length % 8 !== 0) return null
  }
  const body = compact.replace(/=+$/, '')
  if (body === '') return null
  return body
}

/**
 * Base32 解码为字节；格式非法或未使用尾部位不为 0 时返回 null。
 */
export function decodeBase32(normalized) {
  if (typeof normalized !== 'string' || normalized === '') return null
  const bytes = []
  let bits = 0
  let value = 0

  for (const char of normalized) {
    const index = BASE32_LOOKUP.get(char)
    if (index === undefined) return null
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }

  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null
  if (bytes.length === 0) return null
  return new Uint8Array(bytes)
}

function parseOtpAuthUri(rawUri) {
  let parsed
  try {
    parsed = new URL(rawUri)
  } catch {
    return null
  }
  if (parsed.protocol !== 'otpauth:') return null
  if (parsed.host.toLowerCase() !== 'totp') return null

  let label = parsed.pathname.replace(/^\/+/, '')
  // 少数生成器会写成 otpauth://totp/totp/xxx，容错去掉多余前缀
  if (/^totp\//i.test(label)) label = label.slice(5)
  try {
    label = decodeURIComponent(label)
  } catch {
    // 保留原始标签
  }

  let labelIssuer = ''
  let labelAccount = ''
  const separator = label.indexOf(':')
  if (separator === -1) {
    labelAccount = label.trim()
  } else {
    labelIssuer = label.slice(0, separator).trim()
    labelAccount = label.slice(separator + 1).trim()
  }

  const params = parsed.searchParams
  const get = (name) => {
    const value = params.get(name)
    return typeof value === 'string' ? value.trim() : ''
  }

  const paramIssuer = get('issuer')
  return {
    secret: get('secret'),
    issuer: paramIssuer !== '' ? paramIssuer : labelIssuer,
    account: labelAccount,
    algorithm: get('algorithm'),
    digits: get('digits'),
    period: get('period'),
  }
}

/**
 * 解析用户输入的密钥：Base32 字符串或 otpauth://totp/... 链接。
 * 成功返回 { base32, uri }（uri 为链接中携带的缺省字段，Base32 输入时为 null）；
 * 密钥或链接格式非法返回 null。
 */
export function parseSecretInput(rawSecret) {
  if (typeof rawSecret !== 'string') return null
  const trimmed = rawSecret.trim()
  if (trimmed === '') return null

  if (/^otpauth:\/\//i.test(trimmed)) {
    const parsed = parseOtpAuthUri(trimmed)
    if (!parsed) return null
    const base32 = normalizeBase32Secret(parsed.secret)
    if (base32 === null) return null
    return {
      base32,
      uri: {
        issuer: parsed.issuer,
        account: parsed.account,
        algorithm: parsed.algorithm,
        digits: parsed.digits,
        period: parsed.period,
      },
    }
  }

  const base32 = normalizeBase32Secret(trimmed)
  if (base32 === null) return null
  return { base32, uri: null }
}

/** 8 字节大端计数器。用除法产生字节，避免 32 位位运算截断大数。 */
function counterBytes(counter) {
  const bytes = new Uint8Array(8)
  let value = Math.max(0, Math.floor(counter))
  for (let index = 7; index >= 0; index -= 1) {
    bytes[index] = value % 256
    value = Math.floor(value / 256)
  }
  return bytes
}

/** HOTP：HMAC + 动态截断，返回指定位数的十进制字符串。 */
export async function generateHotp(secretBytes, counter, { algorithm = 'SHA1', digits = 6 } = {}) {
  const hash = ALGORITHM_HASH[algorithm] || ALGORITHM_HASH.SHA1
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBytes(counter)))
  const offset = mac[mac.length - 1] & 0x0f
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff)
  const code = binary % 10 ** digits
  return String(code).padStart(digits, '0')
}

/** TOTP：以 timeSeconds 所在时间步生成验证码。 */
export async function generateTotp(secretBytes, timeSeconds, { algorithm = 'SHA1', digits = 6, period = 30 } = {}) {
  const counter = Math.floor(timeSeconds / period)
  return generateHotp(secretBytes, counter, { algorithm, digits })
}
