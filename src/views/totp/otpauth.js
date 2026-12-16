/**
 * 2FA 表单的纯函数：Base32 密钥校验、otpauth:// URI 解析与算法/位数/周期归一化。
 *
 * - 不依赖 DOM，可在 Node 中直接导入测试；
 * - Base32 规则与 worker/totp-crypto.js 对齐（忽略空白、大小写、= 填充，并检查尾部位）；
 * - otpauth URI 支持 URL 编码的标签 / issuer / account，兼容大小写协议、主机、算法与
 *   Base32 密钥；只接受 TOTP，解析失败时返回可直接展示的中文错误。
 */

export const DEFAULT_ALGORITHM = 'SHA1'
export const DEFAULT_DIGITS = 6
export const DEFAULT_PERIOD = 30
export const MAX_SECRET_LENGTH = 8192
export const MAX_TITLE_LENGTH = 200

const ALGORITHMS = new Set(['SHA1', 'SHA256', 'SHA512'])
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_LOOKUP = new Map(Array.from(BASE32_ALPHABET, (char, index) => [char, index]))

/** 把算法名规范成 SHA1 | SHA256 | SHA512（容忍大小写与连字符）；非法返回 null。 */
export function normalizeAlgorithm(value) {
  if (typeof value !== 'string') return null
  const compact = value.trim().toUpperCase().replace(/-/g, '')
  return ALGORITHMS.has(compact) ? compact : null
}

/** 位数只允许 6 或 8；其余返回 null。 */
export function normalizeDigits(value) {
  if (typeof value === 'number') return value === 6 || value === 8 ? value : null
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!/^\d+$/.test(text)) return null
  const number = Number(text)
  return number === 6 || number === 8 ? number : null
}

/** 周期只允许 30 或 60 秒；其余返回 null。 */
export function normalizePeriod(value) {
  if (typeof value === 'number') return value === 30 || value === 60 ? value : null
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!/^\d+$/.test(text)) return null
  const number = Number(text)
  return number === 30 || number === 60 ? number : null
}

/**
 * 把（已规范化的）Base32 文本解码成字节，用来确认尾部位为 0。
 * 规则与 worker/totp-crypto.js 的 decodeBase32 一致；非法返回 null。
 */
export function decodeBase32Bytes(value) {
  if (typeof value !== 'string' || value === '') return null
  const bytes = []
  let bits = 0
  let buffer = 0
  for (const char of value) {
    const index = BASE32_LOOKUP.get(char)
    if (index === undefined) return null
    buffer = (buffer << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null
  if (bytes.length === 0) return null
  return new Uint8Array(bytes)
}

/**
 * 规范化 Base32 密钥：去掉所有空白、转大写、校验字符与填充，返回不含填充的规范密钥。
 * 非法返回 null。
 */
export function normalizeBase32Secret(input) {
  if (typeof input !== 'string') return null
  const compact = input.replace(/\s+/g, '').toUpperCase()
  if (compact === '') return null
  if (!/^[A-Z2-7]+={0,6}$/.test(compact)) return null
  if (compact.includes('=') && compact.length % 8 !== 0) return null
  const body = compact.replace(/=+$/, '')
  if (body === '' || decodeBase32Bytes(body) === null) return null
  return body
}

/** 校验手动输入的 Base32 密钥；合法返回空字符串，否则返回中文提示。 */
export function validateBase32Secret(input) {
  const compact = String(input ?? '')
    .replace(/\s+/g, '')
    .toUpperCase()
  if (compact === '') return '请输入 Base32 密钥'
  if (!/^[A-Z2-7]+={0,6}$/.test(compact)) {
    return 'Base32 密钥只能包含字母 A-Z 与数字 2-7，可含空格和 = 填充'
  }
  if (compact.includes('=') && compact.length % 8 !== 0) {
    return 'Base32 密钥格式不正确：带 = 填充时总长度需为 8 的倍数'
  }
  const body = compact.replace(/=+$/, '')
  if (body === '' || decodeBase32Bytes(body) === null) {
    return 'Base32 密钥无效，请检查是否复制完整或包含多余字符'
  }
  return ''
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 截断来自链接的原始值，避免错误提示过长。 */
function shortText(value, max = 24) {
  const text = String(value ?? '').trim()
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

function charLength(value) {
  return Array.from(String(value ?? '')).length
}

/**
 * 解析 otpauth 标签（`issuer:account` / `account`）。
 * 支持标签整体被 URL 编码（`GitHub%3Aalice`）的生成器；优先按未编码的冒号切分，
 * 这样账号里被编码的冒号（`alice%3Awork`）不会被误当作分隔符。
 */
function splitLabel(rawLabel, paramIssuer) {
  let raw = rawLabel
  // 少数生成器会写成 otpauth://totp/totp/xxx，与后端解析保持一致，容错去掉多余前缀
  if (/^totp\//i.test(raw)) raw = raw.slice(5)
  if (raw === '') return { issuer: '', account: '' }

  if (raw.includes(':')) {
    const index = raw.indexOf(':')
    return {
      issuer: safeDecode(raw.slice(0, index)).trim(),
      account: safeDecode(raw.slice(index + 1)).trim(),
    }
  }

  const decoded = safeDecode(raw).trim()
  const index = decoded.indexOf(':')
  if (index === -1) return { issuer: '', account: decoded }

  if (paramIssuer) {
    // 已经通过 issuer 参数给出名称：若标签解码后以「名称:」开头，则剩余部分是账号，
    // 否则把冒号视为账号自身的一部分。
    if (decoded.startsWith(`${paramIssuer}:`)) {
      return { issuer: paramIssuer, account: decoded.slice(paramIssuer.length + 1).trim() }
    }
    return { issuer: '', account: decoded }
  }
  return {
    issuer: decoded.slice(0, index).trim(),
    account: decoded.slice(index + 1).trim(),
  }
}

/**
 * 解析 otpauth://totp/... 链接。
 *
 * 成功：`{ ok: true, uri, secret, issuer, account, algorithm, digits, period, defaults }`
 *   - `uri` 为去首尾空白后的原始链接；
 *   - `secret` 为规范化后的 Base32（已去空白 / 填充并转大写）；
 *   - `issuer` / `account` 未提供时为空字符串；
 *   - `algorithm` / `digits` / `period` 未在链接中指定时为 null；
 *   - `defaults` 为生效的默认值（SHA1 / 6 / 30，未指定时取默认）。
 * 失败：`{ ok: false, error }`，error 为中文提示，可直接展示。
 */
export function parseOtpauthUri(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { ok: false, error: '请输入 otpauth://totp/… 链接' }
  if (text.length > MAX_SECRET_LENGTH) {
    return { ok: false, error: '链接内容不能超过 8192 个字符' }
  }
  if (!/^otpauth:\/\//i.test(text)) {
    return { ok: false, error: '仅支持 otpauth://totp/… 链接' }
  }
  if (/^otpauth:\/\//i.test(text) && !/^otpauth:\/\/[^/?#]+/i.test(text)) {
    return { ok: false, error: '链接格式不正确：缺少 otpauth://totp/ 类型' }
  }

  let url
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: '链接格式不正确，无法解析为 otpauth:// 链接' }
  }
  if (url.protocol.toLowerCase() !== 'otpauth:') {
    return { ok: false, error: '仅支持 otpauth://totp/… 链接' }
  }

  const host = url.host.toLowerCase()
  if (host !== 'totp') {
    if (host === 'hotp') {
      return { ok: false, error: '仅支持 TOTP 类型（otpauth://totp/…），不支持 hotp 链接' }
    }
    if (host === '') {
      return { ok: false, error: '链接格式不正确：缺少 otpauth://totp/ 类型' }
    }
    return { ok: false, error: `不支持的验证器类型「${shortText(host)}」，仅支持 otpauth://totp/… 链接` }
  }

  const params = url.searchParams
  const rawSecret = params.get('secret')
  if (rawSecret === null || rawSecret.trim() === '') {
    return { ok: false, error: '链接中缺少 secret 参数，请重新获取 2FA 链接或二维码' }
  }
  const secret = normalizeBase32Secret(rawSecret)
  if (secret === null) {
    return {
      ok: false,
      error:
        '链接中的 secret 不是有效的 Base32 密钥（只能包含 A-Z、2-7，可含空格和 = 填充），请检查是否复制完整',
    }
  }

  let algorithm = null
  const rawAlgorithm = params.get('algorithm')
  if (rawAlgorithm !== null && rawAlgorithm.trim() !== '') {
    algorithm = normalizeAlgorithm(rawAlgorithm)
    if (algorithm === null) {
      return {
        ok: false,
        error: `链接中的算法「${shortText(rawAlgorithm)}」不受支持，仅支持 SHA1、SHA256 或 SHA512`,
      }
    }
  }

  let digits = null
  const rawDigits = params.get('digits')
  if (rawDigits !== null && rawDigits.trim() !== '') {
    digits = normalizeDigits(rawDigits)
    if (digits === null) {
      return {
        ok: false,
        error: `链接中的位数「${shortText(rawDigits)}」不受支持，仅支持 6 或 8`,
      }
    }
  }

  let period = null
  const rawPeriod = params.get('period')
  if (rawPeriod !== null && rawPeriod.trim() !== '') {
    period = normalizePeriod(rawPeriod)
    if (period === null) {
      return {
        ok: false,
        error: `链接中的周期「${shortText(rawPeriod)}」不受支持，仅支持 30 或 60 秒`,
      }
    }
  }

  const paramIssuer = (params.get('issuer') ?? '').trim()
  const rawLabel = url.pathname.replace(/^\/+/, '')
  const label = splitLabel(rawLabel, paramIssuer)
  const issuer = (paramIssuer || label.issuer || '').trim()
  const account = ((params.get('account') ?? '').trim() || label.account || '').trim()

  if (charLength(issuer) > MAX_TITLE_LENGTH) {
    return { ok: false, error: `链接中的名称过长，不能超过 ${MAX_TITLE_LENGTH} 个字符` }
  }
  if (charLength(account) > MAX_TITLE_LENGTH) {
    return { ok: false, error: `链接中的账号过长，不能超过 ${MAX_TITLE_LENGTH} 个字符` }
  }

  return {
    ok: true,
    uri: text,
    secret,
    issuer,
    account,
    algorithm,
    digits,
    period,
    defaults: {
      algorithm: DEFAULT_ALGORITHM,
      digits: DEFAULT_DIGITS,
      period: DEFAULT_PERIOD,
    },
  }
}

/**
 * 解析链接后，结合已有值（编辑时）得到最终算法 / 位数 / 周期。
 * 链接未指定的字段：编辑时沿用已有值，新建时用默认值。
 */
export function resolveTotpOptions(parsed, { existing = null } = {}) {
  const fallback = existing || {}
  return {
    algorithm:
      parsed?.algorithm || normalizeAlgorithm(fallback.algorithm) || DEFAULT_ALGORITHM,
    digits: parsed?.digits || normalizeDigits(fallback.digits) || DEFAULT_DIGITS,
    period: parsed?.period || normalizePeriod(fallback.period) || DEFAULT_PERIOD,
  }
}

/**
 * 校验「密钥 / otpauth:// 链接」输入。
 * 合法返回空字符串，否则返回中文提示；编辑时留空表示不修改，直接通过。
 */
export function validateSecretValue(value, { edit = false } = {}) {
  const text = String(value ?? '').trim()
  if (text === '') {
    if (edit) return ''
    return '请先扫码或粘贴 otpauth:// 链接，也可在「高级选项」中填写 Base32 密钥'
  }
  if (text.length > MAX_SECRET_LENGTH) return '密钥内容不能超过 8192 个字符'
  if (/^otpauth:\/\//i.test(text)) {
    const parsed = parseOtpauthUri(text)
    return parsed.ok ? '' : parsed.error
  }
  if (/^otpauth:/i.test(text)) return '链接格式不正确：仅支持 otpauth://totp/… 链接'
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return '仅支持 Base32 密钥或 otpauth://totp/ 链接'
  }
  return validateBase32Secret(text)
}
