/**
 * 用户输入校验与域名/网址规范化。
 * 所有错误都是 HttpProblem（中文提示），由入口统一转成失败响应。
 */

import { HttpProblem } from './http.js'

/** 书签标题、站点名、账号等短文本上限（按 Unicode 码点计数）。 */
export const MAX_TITLE_LENGTH = 200
export const MAX_USERNAME_LENGTH = 200
export const MAX_URL_LENGTH = 4096
export const MAX_DOMAIN_LENGTH = 255
export const MAX_PASSWORD_LENGTH = 1024
export const MAX_NOTES_LENGTH = 10000

export function charLength(value) {
  return Array.from(value).length
}

export function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key)
}

/** 按码点截断，避免把 emoji 等代理对切成半个。 */
export function truncateText(value, maxLength) {
  const chars = Array.from(value)
  if (chars.length <= maxLength) return value
  return chars.slice(0, maxLength).join('')
}

/** 压缩空白（含换行、制表符）并去掉首尾空格，用于标题展示。 */
export function cleanInlineText(value) {
  return value.replace(/\s+/g, ' ').trim()
}

/** 必填非空短文本：返回 trim 后的值；类型/空值/超长分别给出中文提示。 */
export function requireText(value, label, maxLength) {
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', `${label}格式不正确。`)
  }
  const trimmed = value.trim()
  if (trimmed === '') {
    throw new HttpProblem(400, 'INVALID_INPUT', `请输入${label}。`)
  }
  if (charLength(trimmed) > maxLength) {
    throw new HttpProblem(400, 'INVALID_INPUT', `${label}不能超过 ${maxLength} 个字符。`)
  }
  return trimmed
}

/** 可选短文本：缺失/null 返回空串；类型不对或超长报错。 */
export function optionalText(value, label, maxLength) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', `${label}格式不正确。`)
  }
  const trimmed = value.trim()
  if (charLength(trimmed) > maxLength) {
    throw new HttpProblem(400, 'INVALID_INPUT', `${label}不能超过 ${maxLength} 个字符。`)
  }
  return trimmed
}

/** 校验并返回 http/https 网址；缺失/非法返回 null（不抛错，供需要区分错误码的场景用）。 */
export function tryNormalizeHttpUrl(value, { maxLength = MAX_URL_LENGTH } = {}) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (charLength(trimmed) > maxLength) return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  return trimmed
}

/** 必填网址：只允许 http/https。 */
export function requireHttpUrl(value, { maxLength = MAX_URL_LENGTH } = {}) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    throw new HttpProblem(400, 'INVALID_URL', '请输入有效的 http/https 网址。')
  }
  return normalizeHttpUrlField(value, { maxLength })
}

/** 可选网址：undefined/null/空串 → null；其余必须是 http/https。 */
export function optionalHttpUrl(value, { maxLength = MAX_URL_LENGTH } = {}) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' && value.trim() === '') return null
  return normalizeHttpUrlField(value, { maxLength })
}

function normalizeHttpUrlField(value, { maxLength }) {
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_URL', '网址格式不正确。')
  }
  const trimmed = value.trim()
  if (charLength(trimmed) > maxLength) {
    throw new HttpProblem(400, 'INVALID_URL', '网址过长。')
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpProblem(400, 'INVALID_URL', '网址格式不正确，仅支持 http/https 链接。')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpProblem(400, 'INVALID_URL', '网址仅支持 http/https 链接。')
  }
  return trimmed
}

/** 取 URL 主机名（小写、去掉开头的 www.）；解析失败返回空串。 */
export function hostnameFromUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return ''
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** 原样主机名（不删 www.），用于链接标题默认值。 */
export function rawHostnameFromUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return ''
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * 域名规范化：小写、去首尾空白/点、去端口；若误传完整网址则取 hostname。
 * 用于存储与匹配（匹配时两侧都会先走这里）。
 */
export function normalizeDomain(value) {
  if (typeof value !== 'string') return ''
  let domain = value.trim().toLowerCase()
  if (domain === '') return ''
  if (domain.includes('://')) {
    try {
      domain = new URL(domain).hostname.toLowerCase()
    } catch {
      return ''
    }
  }
  domain = domain.replace(/:\d+$/, '')
  domain = domain.replace(/^\.+/, '').replace(/\.+$/, '')
  return domain
}

/**
 * 密码/2FA 条目 domain 推导：
 * 显式 domain > url 的 hostname（去 www.）> site 小写。
 */
export function deriveDomain({ domain, url, site }) {
  const explicit = normalizeDomain(typeof domain === 'string' ? domain : '')
  if (explicit !== '') return explicit
  const fromUrl = url ? hostnameFromUrl(url) : ''
  if (fromUrl !== '') return fromUrl
  const rawSite = typeof site === 'string' ? site.trim().toLowerCase() : ''
  const normalized = normalizeDomain(rawSite)
  return normalized !== '' ? normalized : rawSite
}

/**
 * 域名匹配规则（前后端/扩展统一）：
 * 两侧先小写、去掉首尾点和端口；a === b 或 a 是 b 的子域 或 b 是 a 的子域。
 * 必须带点号边界，避免 notexample.com 命中 example.com。
 */
export function domainMatches(a, b) {
  const left = normalizeDomain(typeof a === 'string' ? a : '')
  const right = normalizeDomain(typeof b === 'string' ? b : '')
  if (left === '' || right === '') return false
  return left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`)
}
