/**
 * 认证与会话：账号配置、无状态 HMAC token、Cookie / Bearer 读取、登录/登出/会话接口。
 *
 * - Web 登录（不传 client）：只下发 HttpOnly Cookie yqm_session（8 小时），响应 { user }；
 * - 扩展登录（client: "extension"）：响应带 Bearer token（30 天），不设 Cookie；
 * - 客户端密钥登录（/api/auth/client-login）：每个客户端独立密钥，令牌带 clientId/cv，
 *   删除客户端或重置密钥后旧令牌立即失效；
 * - token 格式 v1.<payload>.<sig>，HMAC-SHA256；claims 含 sub/displayName/role/roleLabel/iat/exp/scope；
 * - 所有需要登录的接口同时接受 Cookie 或 Authorization: Bearer <token>；
 * - 账号和密码先 SHA-256 摘要再常量时间比较；登录失败按 IP 内存限流；
 * - 不记录请求体、密码或 token。
 */

import {
  HttpProblem,
  assertJsonContentTypeIfPresent,
  fail,
  ok,
  readJsonBody,
} from './http.js'
import { ensureSchema } from './schema.js'
import { hashClientKey } from './client-key.js'

const APP_NAME = '云签密'
const DEMO_USERNAME = 'admin'
const DEMO_PASSWORD = 'yunqianmi2026'

/** 仅用于本地开发/未配置 SESSION_SECRET 时的兜底密钥，部署时必须通过 Secret 覆盖。 */
const DEV_SESSION_SECRET = 'yunqianmi-local-dev-session-secret-change-in-deployment'

const SESSION_COOKIE = 'yqm_session'
const SESSION_TTL_SECONDS = 8 * 60 * 60
const EXTENSION_TTL_SECONDS = 30 * 24 * 60 * 60
const TOKEN_VERSION = 'v1'
const MAX_TOKEN_LENGTH = 4096
const MAX_LOGIN_BODY_BYTES = 8 * 1024

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000
const RATE_LIMIT_MAX_FAILURES = 10
const RATE_LIMIT_SOFT_PRUNE_SIZE = 512
const RATE_LIMIT_MAX_ENTRIES = 4096

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * 登录失败计数：key 为客户端 IP，value 为 { count, windowStart }。
 * 仅存在于当前 Worker 实例内存中，实例回收或其他边缘节点不共享。
 */
const loginFailures = new Map()

function isConfigured(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/* ------------------------------------------------------------------ */
/* 账号配置                                                             */
/* ------------------------------------------------------------------ */

/**
 * 读取登录账号配置。env 中单独一项存在时即优先使用该项；两项都未配置时进入演示模式。
 */
export function resolveAuthConfig(env = {}) {
  const hasUsername = isConfigured(env.APP_USERNAME)
  const hasPassword = isConfigured(env.APP_PASSWORD)

  return {
    username: hasUsername ? env.APP_USERNAME : DEMO_USERNAME,
    password: hasPassword ? env.APP_PASSWORD : DEMO_PASSWORD,
    demoMode: !hasUsername && !hasPassword,
  }
}

function resolveSessionSecret(env = {}) {
  return isConfigured(env.SESSION_SECRET) ? env.SESSION_SECRET : DEV_SESSION_SECRET
}

function resolveAppName(env = {}) {
  return isConfigured(env.APP_NAME) ? env.APP_NAME : APP_NAME
}

function displayNameFor(username) {
  return username === DEMO_USERNAME ? '管理员' : username
}

/* ------------------------------------------------------------------ */
/* 密码摘要与常量时间比较                                               */
/* ------------------------------------------------------------------ */

async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
}

/** 等长字节数组的常量时间比较。 */
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index += 1) {
    diff |= a[index] ^ b[index]
  }
  return diff === 0
}

/**
 * 账号和密码都先 SHA-256 摘要，再分别常量时间比较。
 * 两个比较都会执行，避免通过响应耗时判断“账号是否正确”。
 */
async function credentialsMatch(input, expected) {
  const [inputUser, inputPass, expectedUser, expectedPass] = await Promise.all([
    sha256(input.username),
    sha256(input.password),
    sha256(expected.username),
    sha256(expected.password),
  ])

  const usernameMatches = constantTimeEqual(inputUser, expectedUser)
  const passwordMatches = constantTimeEqual(inputPass, expectedPass)
  return usernameMatches && passwordMatches
}

/* ------------------------------------------------------------------ */
/* 无状态会话 token                                                     */
/* ------------------------------------------------------------------ */

function bytesToBase64Url(bytes) {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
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

async function signToken(claims, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )

  const payloadPart = bytesToBase64Url(encoder.encode(JSON.stringify(claims)))
  const signedPart = `${TOKEN_VERSION}.${payloadPart}`
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signedPart)))
  return `${signedPart}.${bytesToBase64Url(signature)}`
}

function isPlausibleClaims(claims) {
  if (claims === null || typeof claims !== 'object' || Array.isArray(claims)) return false

  const { sub, displayName, role, roleLabel, iat, exp } = claims
  if (typeof sub !== 'string' || sub === '') return false
  if (typeof displayName !== 'string' || displayName === '') return false
  if (typeof role !== 'string' || role === '') return false
  if (typeof roleLabel !== 'string' || roleLabel === '') return false
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return false
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return false
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return false

  // scope 可缺省（兼容旧 token，按 Web 处理），出现时必须是两种已知值之一。
  if ('scope' in claims && claims.scope !== 'web' && claims.scope !== 'extension') return false

  // 客户端密钥登录签发的扩展令牌：必须携带 clientId 与密钥版本 cv。
  if ('clientId' in claims) {
    if (
      typeof claims.clientId !== 'string' ||
      claims.clientId === '' ||
      claims.clientId.length > 128
    ) {
      return false
    }
    if (!Number.isInteger(claims.cv) || claims.cv < 1) return false
    if (claims.scope !== 'extension') return false
  } else if ('cv' in claims) {
    return false
  }

  const nowSeconds = Math.floor(Date.now() / 1000)
  if (exp <= nowSeconds) return false
  if (iat > nowSeconds + 300) return false
  if (exp <= iat) return false
  // 最长有效期是扩展 token 的 30 天，留 300 秒时钟容差。
  if (exp - iat > EXTENSION_TTL_SECONDS + 300) return false

  return true
}

/**
 * 校验 token：格式 → HMAC 签名 → 载荷类型与时间。任何一步失败都返回 null。
 */
async function verifyToken(token, secret) {
  if (typeof token !== 'string' || token === '' || token.length > MAX_TOKEN_LENGTH) return null

  const parts = token.split('.')
  if (parts.length !== 3) return null

  const [version, payloadPart, signaturePart] = parts
  if (version !== TOKEN_VERSION || payloadPart === '' || signaturePart === '') return null

  let signature
  let payloadBytes
  try {
    signature = base64UrlToBytes(signaturePart)
    payloadBytes = base64UrlToBytes(payloadPart)
  } catch {
    return null
  }

  // 先验签，再解析不可信的 JSON 内容。
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )

  const signatureValid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    encoder.encode(`${version}.${payloadPart}`),
  )
  if (!signatureValid) return null

  let claims
  try {
    claims = JSON.parse(decoder.decode(payloadBytes))
  } catch {
    return null
  }

  return isPlausibleClaims(claims) ? claims : null
}

/**
 * 校验令牌并确认客户端仍然有效：
 * - 带 clientId 的扩展令牌要求 clients 表仍存在该记录且 key_version 未变（删除/重置密钥后立即失效）；
 * - 其他令牌（Web Cookie、旧版账号密码扩展令牌）沿用原有的无状态校验。
 */
async function verifySessionToken(token, env) {
  const claims = await verifyToken(token, resolveSessionSecret(env))
  if (!claims) return null
  if (typeof claims.clientId === 'string' && claims.clientId !== '') {
    try {
      const db = await ensureSchema(env)
      const row = await db
        .prepare('SELECT key_version, last_seen_at FROM clients WHERE id = ?')
        .bind(claims.clientId)
        .first()
      if (!row || Number(row.key_version) !== claims.cv) return null

      // 客户端在线状态：任意带客户端令牌的请求都算一次活动；最多每 20 秒写一次库。
      const nowMs = Date.now()
      const seenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0
      if (!Number.isFinite(seenMs) || nowMs - seenMs >= 20 * 1000) {
        try {
          await db
            .prepare('UPDATE clients SET last_seen_at = ? WHERE id = ?')
            .bind(new Date(nowMs).toISOString(), claims.clientId)
            .run()
        } catch {
          // 活动时间写入失败不影响本次请求
        }
      }
    } catch {
      return null
    }
  }
  return claims
}

function toPublicUser(claims) {
  return {
    username: claims.sub,
    displayName: claims.displayName,
    role: claims.role,
    roleLabel: claims.roleLabel,
    loginAt: new Date(claims.iat * 1000).toISOString(),
  }
}

/* ------------------------------------------------------------------ */
/* Cookie                                                              */
/* ------------------------------------------------------------------ */

function isSecureRequest(request) {
  return new URL(request.url).protocol === 'https:'
}

function readCookie(header, name) {
  if (typeof header !== 'string' || header === '') return ''
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== name) continue
    let value = part.slice(separator + 1).trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1)
    }
    return value
  }
  return ''
}

function buildSessionCookie(token, secure) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function buildClearedSessionCookie(secure) {
  const parts = [
    `${SESSION_COOKIE}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

/**
 * 读取当前请求的会话：优先 Authorization: Bearer <token>（扩展），否则读 yqm_session Cookie。
 * 带了 Bearer 头但验签失败时不回退 Cookie，避免歧义。
 */
export async function readAuthSession(request, env = {}) {
  const authorization = request.headers.get('Authorization')
  if (typeof authorization === 'string' && authorization.trim() !== '') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization.trim())
    if (!match) return null
    return verifySessionToken(match[1], env)
  }

  const token = readCookie(request.headers.get('Cookie'), SESSION_COOKIE)
  if (token === '') return null
  return verifySessionToken(token, env)
}

/** 所有数据接口的统一登录校验；失败抛 401（由入口转成失败响应）。 */
export async function requireAuth(request, env) {
  const claims = await readAuthSession(request, env)
  if (!claims) {
    throw new HttpProblem(401, 'UNAUTHENTICATED', '登录状态已失效，请重新登录。')
  }
  return claims
}

/* ------------------------------------------------------------------ */
/* 登录失败限流（内存级）                                               */
/* ------------------------------------------------------------------ */

function clientIp(request) {
  const connectingIp = request.headers.get('CF-Connecting-IP')
  if (isConfigured(connectingIp)) return connectingIp.trim()

  const forwarded = request.headers.get('X-Forwarded-For')
  if (isConfigured(forwarded)) {
    const first = forwarded.split(',')[0].trim()
    if (first !== '') return first
  }

  return 'unknown'
}

function checkRateLimit(ip, now) {
  const entry = loginFailures.get(ip)
  if (!entry) return { limited: false }

  if (now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    loginFailures.delete(ip)
    return { limited: false }
  }

  if (entry.count >= RATE_LIMIT_MAX_FAILURES) {
    const remainingMs = entry.windowStart + RATE_LIMIT_WINDOW_MS - now
    return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) }
  }

  return { limited: false }
}

function pruneRateLimit(now) {
  if (loginFailures.size <= RATE_LIMIT_SOFT_PRUNE_SIZE) return

  for (const [key, entry] of loginFailures) {
    if (now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) loginFailures.delete(key)
  }

  // 防止极端情况下 Map 无限增长：淘汰最早插入的条目。
  while (loginFailures.size > RATE_LIMIT_MAX_ENTRIES) {
    const oldestKey = loginFailures.keys().next().value
    if (oldestKey === undefined) break
    loginFailures.delete(oldestKey)
  }
}

function recordLoginFailure(ip, now) {
  const entry = loginFailures.get(ip)
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    loginFailures.set(ip, { count: 1, windowStart: now })
  } else {
    entry.count += 1
  }
  pruneRateLimit(now)
}

function clearLoginFailures(ip) {
  loginFailures.delete(ip)
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                             */
/* ------------------------------------------------------------------ */

export function handleConfig(env) {
  const auth = resolveAuthConfig(env)
  const data = {
    appName: resolveAppName(env),
    demoMode: auth.demoMode,
  }

  // 只有完全未配置 APP_USERNAME / APP_PASSWORD 时才暴露演示账号。
  if (auth.demoMode) {
    data.demoUsername = DEMO_USERNAME
    data.demoPassword = DEMO_PASSWORD
  }

  return ok(data)
}

export async function handleLogin(request, env) {
  const ip = clientIp(request)
  const now = Date.now()

  const gate = checkRateLimit(ip, now)
  if (gate.limited) {
    return fail(429, 'RATE_LIMITED', '登录尝试过于频繁，请稍后再试。', {
      'Retry-After': String(gate.retryAfterSeconds),
    })
  }

  const body = await readJsonBody(request, { maxBytes: MAX_LOGIN_BODY_BYTES })
  const { username, password, client } = body

  if (client !== undefined && client !== null && client !== 'extension') {
    return fail(400, 'INVALID_INPUT', 'client 参数不正确。')
  }

  if (
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    username.trim() === '' ||
    password === ''
  ) {
    return fail(400, 'INVALID_INPUT', '请输入账号和密码。')
  }

  if (username.length > 128 || password.length > 512) {
    return fail(400, 'INVALID_INPUT', '账号或密码格式不正确。')
  }

  const auth = resolveAuthConfig(env)

  if (!(await credentialsMatch({ username, password }, auth))) {
    recordLoginFailure(clientIp(request), Date.now())
    return fail(401, 'INVALID_CREDENTIALS', '账号或密码不正确。')
  }

  clearLoginFailures(ip)

  const isExtension = client === 'extension'
  const ttlSeconds = isExtension ? EXTENSION_TTL_SECONDS : SESSION_TTL_SECONDS
  const issuedAt = Math.floor(Date.now() / 1000)
  const claims = {
    sub: auth.username,
    displayName: displayNameFor(auth.username),
    role: 'admin',
    roleLabel: '系统管理员',
    iat: issuedAt,
    exp: issuedAt + ttlSeconds,
    scope: isExtension ? 'extension' : 'web',
  }

  const token = await signToken(claims, resolveSessionSecret(env))

  // 扩展登录：返回 Bearer token（30 天），不设 Cookie。
  if (isExtension) {
    return ok({
      user: toPublicUser(claims),
      token,
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    })
  }

  return ok(
    { user: toPublicUser(claims) },
    { headers: { 'Set-Cookie': buildSessionCookie(token, isSecureRequest(request)) } },
  )
}

/**
 * 扩展客户端密钥登录：POST /api/auth/client-login { key }
 *
 * 每个客户端使用 Web 控制台「客户端管理」里生成的独立密钥登录，签发的扩展令牌
 * 携带 clientId 与密钥版本 cv；管理员重置密钥或删除客户端后，旧令牌立即失效。
 * 返回与扩展登录相同的 token / expiresAt / user，另附 client { id, name }。
 */
export async function handleClientLogin(request, env) {
  const ip = clientIp(request)
  const now = Date.now()

  const gate = checkRateLimit(ip, now)
  if (gate.limited) {
    return fail(429, 'RATE_LIMITED', '登录尝试过于频繁，请稍后再试。', {
      'Retry-After': String(gate.retryAfterSeconds),
    })
  }

  const body = await readJsonBody(request, { maxBytes: MAX_LOGIN_BODY_BYTES })
  const rawKey = hasOwnValue(body, 'key') ? body.key : body.clientKey
  if (typeof rawKey !== 'string' || rawKey.trim() === '') {
    return fail(400, 'INVALID_INPUT', '请输入客户端密钥。')
  }
  const key = rawKey.trim()
  if (key.length > 512) {
    return fail(400, 'INVALID_INPUT', '客户端密钥格式不正确。')
  }

  const db = await ensureSchema(env)
  const keyHash = await hashClientKey(key)
  const client = await db
    .prepare('SELECT id, name, key_version FROM clients WHERE key_hash = ?')
    .bind(keyHash)
    .first()

  if (!client) {
    recordLoginFailure(ip, Date.now())
    return fail(401, 'INVALID_CLIENT_KEY', '客户端密钥不正确或已失效。')
  }

  clearLoginFailures(ip)

  const issuedAt = Math.floor(Date.now() / 1000)
  const claims = {
    sub: client.name,
    displayName: client.name,
    role: 'client',
    roleLabel: '扩展客户端',
    iat: issuedAt,
    exp: issuedAt + EXTENSION_TTL_SECONDS,
    scope: 'extension',
    clientId: client.id,
    cv: Number(client.key_version) || 1,
  }
  const token = await signToken(claims, resolveSessionSecret(env))

  const nowIso = new Date().toISOString()
  await db
    .prepare('UPDATE clients SET last_login_at = ?, last_seen_at = ? WHERE id = ?')
    .bind(nowIso, nowIso, client.id)
    .run()

  return ok({
    token,
    expiresAt: new Date(claims.exp * 1000).toISOString(),
    user: toPublicUser(claims),
    client: { id: client.id, name: client.name },
  })
}

function hasOwnValue(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key) && target[key] !== undefined
}

export async function handleMe(request, env) {
  const claims = await readAuthSession(request, env)
  if (!claims) {
    return fail(401, 'UNAUTHENTICATED', '登录状态已失效，请重新登录。')
  }
  return ok({ user: toPublicUser(claims) })
}

/**
 * 会话探测接口：无论是否登录都返回 200，未登录时 user 为 null。
 * 前端用它判断登录态，避免浏览器控制台出现 401 网络日志。
 */
export async function handleSession(request, env) {
  const claims = await readAuthSession(request, env)
  return ok({ user: claims ? toPublicUser(claims) : null })
}

export async function handleLogout(request) {
  // 退出登录按约定没有请求体，前端（src/api/client.js）也不会带 Content-Type。
  // 因此这里只在显式携带了非 JSON 的 Content-Type 时按 415 处理，空 POST 正常退出。
  assertJsonContentTypeIfPresent(request)

  return ok(
    { success: true },
    { headers: { 'Set-Cookie': buildClearedSessionCookie(isSecureRequest(request)) } },
  )
}
