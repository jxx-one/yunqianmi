/**
 * 2FA（TOTP）接口：/api/totp（列表、新建、更新、删除、分享导出）与 /api/totp/codes（当前 + 下一个验证码）。
 *
 * - secret 可为 Base32 或 otpauth://totp/... 链接；入库前用 VAULT_KEY 做 AES-256-GCM 加密；
 * - 列表/详情不返回密钥或密文；
 * - 验证码由服务端按 RFC 6238 计算：currentCode = TOTP(now)，nextCode = TOTP(now + period)；
 * - POST /api/totp/:id/export 仅 Web 管理员可用：解密后返回标准 otpauth://totp/... 分享链接（含 secret，
 *   与 reveal 同级敏感；扩展客户端令牌 403）；
 * - 删除条目时同时把 passwords.totp_id 指向它的记录置 NULL。
 */

import { HttpProblem, assertJsonContentTypeIfPresent, ok, readJsonBody } from './http.js'
import { requireAuth } from './auth.js'
import { ensureSchema } from './schema.js'
import { decryptVaultText, encryptVaultText } from './vault.js'
import {
  MAX_DOMAIN_LENGTH,
  MAX_TITLE_LENGTH,
  hasOwn,
  normalizeDomain,
  optionalText,
} from './validate.js'
import {
  decodeBase32,
  generateTotp,
  normalizeAlgorithm,
  normalizeBase32Secret,
  parseSecretInput,
} from './totp-crypto.js'

const TOTP_COLUMNS =
  'id, issuer, account, secret_enc, algorithm, digits, period, domain, created_at, updated_at'
const MAX_ID_LENGTH = 128
const MAX_TOTP_BODY_BYTES = 16 * 1024
const DEFAULT_ISSUER = '未命名'

function readIdParam(params) {
  const id = Array.isArray(params) && typeof params[0] === 'string' ? params[0] : ''
  if (id === '' || id.length > MAX_ID_LENGTH) {
    throw new HttpProblem(404, 'NOT_FOUND', '2FA 条目不存在。')
  }
  return id
}

function toTotpMeta(row) {
  return {
    id: row.id,
    issuer: row.issuer,
    account: row.account,
    algorithm: row.algorithm,
    digits: row.digits,
    period: row.period,
    domain: row.domain ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function getTotpRow(db, id) {
  const row = await db
    .prepare(`SELECT ${TOTP_COLUMNS} FROM totp_entries WHERE id = ?`)
    .bind(id)
    .first()
  if (!row) throw new HttpProblem(404, 'NOT_FOUND', '2FA 条目不存在。')
  return row
}

/** 显式字段优先，其次 URI/已有值，最后缺省。空字符串视为未提供。 */
function pickField(explicit, uriValue, existing, fallback) {
  if (explicit !== undefined && explicit !== null && explicit !== '') return explicit
  if (uriValue !== undefined && uriValue !== null && uriValue !== '') return uriValue
  if (existing !== undefined && existing !== null && existing !== '') return existing
  return fallback
}

function parseAlgorithmField(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const algorithm = normalizeAlgorithm(value)
  if (!algorithm) {
    throw new HttpProblem(400, 'INVALID_INPUT', '算法只能是 SHA1、SHA256 或 SHA512。')
  }
  return algorithm
}

function parseDigitsField(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  let digits = value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) digits = Number(value.trim())
  if (digits !== 6 && digits !== 8) {
    throw new HttpProblem(400, 'INVALID_INPUT', '验证码位数只能是 6 或 8。')
  }
  return digits
}

function parsePeriodField(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  let period = value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) period = Number(value.trim())
  if (period !== 30 && period !== 60) {
    throw new HttpProblem(400, 'INVALID_INPUT', '刷新周期只能是 30 或 60 秒。')
  }
  return period
}

function normalizeIssuerText(value, label, fallback) {
  const text = optionalText(value, label, MAX_TITLE_LENGTH)
  return text === '' ? fallback : text
}

function normalizeAccountText(value) {
  return optionalText(value, '账号', MAX_TITLE_LENGTH)
}

/** domain 可选：缺失/null/空串 → null；否则小写规范化并限长。 */
function normalizeDomainField(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', `${label}格式不正确。`)
  }
  const trimmed = value.trim()
  if (trimmed === '') return null
  const domain = normalizeDomain(trimmed)
  if (domain === '') {
    throw new HttpProblem(400, 'INVALID_INPUT', `${label}格式不正确。`)
  }
  if (Array.from(domain).length > MAX_DOMAIN_LENGTH) {
    throw new HttpProblem(400, 'INVALID_INPUT', `${label}不能超过 ${MAX_DOMAIN_LENGTH} 个字符。`)
  }
  return domain
}

/* ------------------------------------------------------------------ */
/* 分享导出：标准 otpauth://totp/ 链接（供其他身份验证器扫码或链接添加）       */
/* ------------------------------------------------------------------ */

/**
 * 构造标准 otpauth://totp/... 链接。
 * 标签为 `issuer:account`（两者都有时）；只有 issuer 时标签为 issuer；协议/参数值做 URL 编码，
 * 查询参数固定包含 secret、issuer（非空时）、algorithm、digits、period。
 */
export function buildTotpOtpauthUri({
  issuer = '',
  account = '',
  secret = '',
  algorithm = 'SHA1',
  digits = 6,
  period = 30,
} = {}) {
  const issuerText = typeof issuer === 'string' ? issuer.trim() : ''
  const accountText = typeof account === 'string' ? account.trim() : ''
  const secretText = typeof secret === 'string' ? secret.trim() : ''
  if (secretText === '') {
    throw new HttpProblem(500, 'INVALID_SECRET_DATA', '云端 2FA 密钥数据异常，无法导出分享链接。')
  }

  let label
  if (issuerText !== '' && accountText !== '') {
    label = `${encodeURIComponent(issuerText)}:${encodeURIComponent(accountText)}`
  } else {
    label = encodeURIComponent(issuerText || accountText || '2FA')
  }

  const params = new URLSearchParams()
  params.set('secret', secretText)
  if (issuerText !== '') params.set('issuer', issuerText)
  params.set('algorithm', normalizeAlgorithm(algorithm) || 'SHA1')
  params.set('digits', String(digits === 8 ? 8 : 6))
  params.set('period', String(period === 60 ? 60 : 30))

  // URLSearchParams 把空格编码为 `+`；改为 `%20`，兼容所有身份验证器的 URI 解析。
  const query = params.toString().replace(/\+/g, '%20')
  return `otpauth://totp/${label}?${query}`
}

/* ------------------------------------------------------------------ */
/* 验证码构建（供 /api/totp/codes 与 /api/extension/credentials 复用）   */
/* ------------------------------------------------------------------ */

/**
 * 解密密钥并生成当前/下一个验证码。返回 TotpCodeEntry：
 * { id, issuer, account, domain, digits, period, algorithm, remaining, currentCode, nextCode }
 */
export async function buildTotpCodeEntry(row, nowSeconds, env) {
  const base32 = await decryptVaultText(row.secret_enc, env)
  const secretBytes = decodeBase32(base32)
  if (!secretBytes) {
    throw new HttpProblem(500, 'DECRYPT_FAILED', '云端 2FA 密钥数据异常，无法生成验证码。')
  }

  const algorithm = normalizeAlgorithm(row.algorithm) || 'SHA1'
  const digits = row.digits === 8 ? 8 : 6
  const period = row.period === 60 ? 60 : 30

  const options = { algorithm, digits, period }
  const [currentCode, nextCode] = await Promise.all([
    generateTotp(secretBytes, nowSeconds, options),
    generateTotp(secretBytes, nowSeconds + period, options),
  ])

  // remaining = period - (now % period)，范围 1..period
  const remaining = period - (nowSeconds % period)

  return {
    id: row.id,
    issuer: row.issuer,
    account: row.account,
    domain: row.domain ?? null,
    digits,
    period,
    algorithm,
    remaining,
    currentCode,
    nextCode,
  }
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                             */
/* ------------------------------------------------------------------ */

export async function handleListTotp(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const { results } = await db
    .prepare(
      `SELECT ${TOTP_COLUMNS} FROM totp_entries
       ORDER BY issuer COLLATE NOCASE ASC, account COLLATE NOCASE ASC, created_at ASC, id ASC`,
    )
    .all()
  return ok({ items: (results || []).map(toTotpMeta) })
}

export async function handleCreateTotp(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request, { maxBytes: MAX_TOTP_BODY_BYTES })

  const source = parseSecretInput(body.secret)
  if (!source) {
    throw new HttpProblem(
      400,
      'INVALID_SECRET',
      '密钥格式不正确：请输入 Base32 密钥或 otpauth://totp/ 链接。',
    )
  }
  const uri = source.uri || {}

  const issuerInput =
    hasOwn(body, 'issuer') && body.issuer !== undefined && body.issuer !== null
      ? body.issuer
      : uri.issuer
  const accountInput =
    hasOwn(body, 'account') && body.account !== undefined && body.account !== null
      ? body.account
      : uri.account

  const issuer = normalizeIssuerText(issuerInput, '名称', DEFAULT_ISSUER)
  const account = normalizeAccountText(accountInput)
  const algorithm = parseAlgorithmField(pickField(body.algorithm, uri.algorithm), 'SHA1')
  const digits = parseDigitsField(pickField(body.digits, uri.digits), 6)
  const period = parsePeriodField(pickField(body.period, uri.period), 30)
  const domain = normalizeDomainField(body.domain, '关联域名')

  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  const secretEnc = await encryptVaultText(source.base32, env)

  await db
    .prepare(
      `INSERT INTO totp_entries
        (id, issuer, account, secret_enc, algorithm, digits, period, domain, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, issuer, account, secretEnc, algorithm, digits, period, domain, now, now)
    .run()

  return ok({
    item: { id, issuer, account, algorithm, digits, period, domain, createdAt: now, updatedAt: now },
  })
}

export async function handleUpdateTotp(request, env, params) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const body = await readJsonBody(request, { maxBytes: MAX_TOTP_BODY_BYTES })
  const row = await getTotpRow(db, id)

  // 密码类字段：secret 省略或为空字符串 = 不改；提供时必须能解析。
  let nextSecretEnc = row.secret_enc
  let uri = null
  if (hasOwn(body, 'secret') && body.secret !== undefined && body.secret !== null && body.secret !== '') {
    const source = parseSecretInput(body.secret)
    if (!source) {
      throw new HttpProblem(
        400,
        'INVALID_SECRET',
        '密钥格式不正确：请输入 Base32 密钥或 otpauth://totp/ 链接。',
      )
    }
    nextSecretEnc = await encryptVaultText(source.base32, env)
    uri = source.uri
  }
  const uriDefaults = uri || {}

  // 优先级：显式字段 > URI 缺省 > 已有值；issuer/account 至少一个非空，issuer 缺省「未命名」。
  let issuerInput = row.issuer
  if (typeof uriDefaults.issuer === 'string' && uriDefaults.issuer.trim() !== '') {
    issuerInput = uriDefaults.issuer
  }
  if (hasOwn(body, 'issuer') && body.issuer !== undefined && body.issuer !== null) {
    issuerInput = body.issuer
  }
  let accountInput = row.account
  if (typeof uriDefaults.account === 'string' && uriDefaults.account.trim() !== '') {
    accountInput = uriDefaults.account
  }
  if (hasOwn(body, 'account') && body.account !== undefined && body.account !== null) {
    accountInput = body.account
  }

  const rawIssuer = normalizeIssuerText(issuerInput, '名称', '')
  const account = normalizeAccountText(accountInput)
  // 若 issuer 为空且 account 也为空 → 未命名；issuer 为空时始终补缺省名，保证展示非空。
  const issuer = rawIssuer === '' ? DEFAULT_ISSUER : rawIssuer

  const algorithm = parseAlgorithmField(
    pickField(body.algorithm, uriDefaults.algorithm, row.algorithm),
    'SHA1',
  )
  const digits = parseDigitsField(pickField(body.digits, uriDefaults.digits, row.digits), 6)
  const period = parsePeriodField(pickField(body.period, uriDefaults.period, row.period), 30)

  const domain = hasOwn(body, 'domain') ? normalizeDomainField(body.domain, '关联域名') : (row.domain ?? null)

  const now = new Date().toISOString()
  await db
    .prepare(
      `UPDATE totp_entries
       SET issuer = ?, account = ?, secret_enc = ?, algorithm = ?, digits = ?, period = ?, domain = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(issuer, account, nextSecretEnc, algorithm, digits, period, domain, now, id)
    .run()

  return ok({
    item: { id, issuer, account, algorithm, digits, period, domain, createdAt: row.created_at, updatedAt: now },
  })
}

/**
 * 分享导出：POST /api/totp/:id/export。
 * 仅 Web 管理员会话可用（扩展客户端/旧扩展令牌返回 403）；返回条目元数据与标准
 * otpauth://totp/... 链接（含 secret 明文，敏感程度与密码 reveal 相同）。
 * 响应不缓存；不记录 secret 或链接。
 */
export async function handleExportTotp(request, env, params) {
  const claims = await requireAuth(request, env)
  if (
    claims?.scope === 'extension' ||
    (typeof claims?.clientId === 'string' && claims.clientId !== '')
  ) {
    throw new HttpProblem(403, 'FORBIDDEN', '扩展客户端无权导出 2FA 分享信息，请使用 Web 控制台。')
  }
  assertJsonContentTypeIfPresent(request)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const row = await getTotpRow(db, id)

  const secretRaw = await decryptVaultText(row.secret_enc, env)
  const secret = normalizeBase32Secret(secretRaw)
  if (secret === null) {
    throw new HttpProblem(500, 'INVALID_SECRET_DATA', '云端 2FA 密钥数据异常，无法导出分享链接。')
  }

  const otpauth = buildTotpOtpauthUri({
    issuer: row.issuer,
    account: row.account,
    secret,
    algorithm: row.algorithm,
    digits: row.digits,
    period: row.period,
  })

  return ok({ item: toTotpMeta(row), otpauth })
}

/** 删除 2FA 条目；同时解除密码条目对它的绑定（passwords.totp_id 置 NULL）。 */
export async function handleDeleteTotp(request, env, params) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  await getTotpRow(db, id)

  await db.batch([
    db.prepare('DELETE FROM totp_entries WHERE id = ?').bind(id),
    db.prepare('UPDATE passwords SET totp_id = NULL WHERE totp_id = ?').bind(id),
  ])

  return ok({ success: true })
}

export async function handleTotpCodes(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const { results } = await db
    .prepare(
      `SELECT ${TOTP_COLUMNS} FROM totp_entries
       ORDER BY issuer COLLATE NOCASE ASC, account COLLATE NOCASE ASC, created_at ASC, id ASC`,
    )
    .all()

  const now = Math.floor(Date.now() / 1000)
  const entries = []
  for (const row of results || []) {
    entries.push(await buildTotpCodeEntry(row, now, env))
  }
  return ok({ now, entries })
}
