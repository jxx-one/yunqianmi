/**
 * 密码接口：/api/passwords（列表、新建、更新、删除、reveal）与扩展取密 /api/extension/credentials。
 *
 * - password、notes 用 VAULT_KEY 做 AES-256-GCM 加密后入库（password_enc / notes_enc）；
 * - 列表与新建/更新响应只返回 PasswordMeta，绝不返回密码明文或密文；
 * - reveal 解密返回 { password, notes }，仅限已登录用户；
 * - 扩展凭据按域名匹配规则（domainMatches）筛选密码与 2FA，返回当前/下一个 TOTP 码。
 */

import {
  HttpProblem,
  assertJsonContentTypeIfPresent,
  ok,
  readJsonBody,
} from './http.js'
import { requireAuth } from './auth.js'
import { ensureSchema } from './schema.js'
import { decryptVaultText, encryptVaultText } from './vault.js'
import {
  MAX_DOMAIN_LENGTH,
  MAX_NOTES_LENGTH,
  MAX_PASSWORD_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_USERNAME_LENGTH,
  charLength,
  deriveDomain,
  domainMatches,
  hasOwn,
  normalizeDomain,
  optionalHttpUrl,
  requireText,
} from './validate.js'
import { buildTotpCodeEntry } from './totp.js'

const PASSWORD_PUBLIC_COLUMNS =
  'id, site, domain, url, username, totp_id, last_used_at, created_at, updated_at'
const PASSWORD_FULL_COLUMNS =
  'id, site, domain, url, username, password_enc, notes_enc, totp_id, last_used_at, created_at, updated_at'
const TOTP_FULL_COLUMNS =
  'id, issuer, account, secret_enc, algorithm, digits, period, domain, created_at, updated_at'

const MAX_ID_LENGTH = 128
const MAX_PASSWORD_BODY_BYTES = 64 * 1024

function toPasswordMeta(row) {
  return {
    id: row.id,
    site: row.site,
    domain: row.domain,
    url: row.url ?? null,
    username: row.username,
    totpId: row.totp_id ?? null,
    lastUsedAt: row.last_used_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function readIdParam(params) {
  const id = Array.isArray(params) && typeof params[0] === 'string' ? params[0] : ''
  if (id === '' || id.length > MAX_ID_LENGTH) {
    throw new HttpProblem(404, 'NOT_FOUND', '密码条目不存在。')
  }
  return id
}

async function getPasswordRow(db, id) {
  const row = await db
    .prepare(`SELECT ${PASSWORD_FULL_COLUMNS} FROM passwords WHERE id = ?`)
    .bind(id)
    .first()
  if (!row) throw new HttpProblem(404, 'NOT_FOUND', '密码条目不存在。')
  return row
}

/** 校验密码字段：必填、字符串、长度上限。 */
function requirePasswordText(value) {
  if (typeof value !== 'string' || value === '') {
    throw new HttpProblem(400, 'INVALID_INPUT', '请输入密码。')
  }
  if (charLength(value) > MAX_PASSWORD_LENGTH) {
    throw new HttpProblem(400, 'INVALID_INPUT', `密码不能超过 ${MAX_PASSWORD_LENGTH} 个字符。`)
  }
  return value
}

/** 备注：undefined/null/空字符串 → null（不存或清空）；其余按原文加密存储。 */
function normalizeNotes(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', '备注格式不正确。')
  }
  if (value === '') return null
  if (charLength(value) > MAX_NOTES_LENGTH) {
    throw new HttpProblem(400, 'INVALID_INPUT', `备注不能超过 ${MAX_NOTES_LENGTH} 个字符。`)
  }
  return value
}

/** 显式域名：返回规范化域名；空串表示未提供。非法类型或超长报错。 */
function explicitDomainField(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', '域名格式不正确。')
  }
  const normalized = normalizeDomain(value)
  if (charLength(normalized) > MAX_DOMAIN_LENGTH) {
    throw new HttpProblem(400, 'INVALID_INPUT', `域名不能超过 ${MAX_DOMAIN_LENGTH} 个字符。`)
  }
  return normalized
}

/** totpId：缺失/null/空串 → null；给出则必须存在于 totp_entries。 */
async function resolveTotpId(db, value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', '关联的 2FA 条目不正确。')
  }
  const totpId = value.trim()
  if (totpId === '') return null
  if (totpId.length > MAX_ID_LENGTH) {
    throw new HttpProblem(400, 'INVALID_TOTP', '关联的 2FA 条目不存在。')
  }
  const row = await db.prepare('SELECT id FROM totp_entries WHERE id = ?').bind(totpId).first()
  if (!row) {
    throw new HttpProblem(400, 'INVALID_TOTP', '关联的 2FA 条目不存在。')
  }
  return totpId
}

function derivePasswordDomain({ domain, url, site }) {
  const derived = deriveDomain({ domain, url, site })
  return derived === '' ? site.trim().toLowerCase() : derived
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                             */
/* ------------------------------------------------------------------ */

export async function handleListPasswords(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const { results } = await db
    .prepare(
      `SELECT ${PASSWORD_PUBLIC_COLUMNS} FROM passwords
       ORDER BY updated_at DESC, rowid DESC`,
    )
    .all()
  return ok({ items: (results || []).map(toPasswordMeta) })
}

export async function handleCreatePassword(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request, { maxBytes: MAX_PASSWORD_BODY_BYTES })

  const site = requireText(body.site, '站点名称', MAX_TITLE_LENGTH)
  const username = requireText(body.username, '账号', MAX_USERNAME_LENGTH)
  const password = requirePasswordText(body.password)
  const url = optionalHttpUrl(body.url)

  const explicitDomain = explicitDomainField(body.domain)
  const domain = derivePasswordDomain({ domain: explicitDomain, url, site })

  const notes = normalizeNotes(body.notes)
  const totpId = await resolveTotpId(db, body.totpId)

  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  const passwordEnc = await encryptVaultText(password, env)
  const notesEnc = notes === null ? null : await encryptVaultText(notes, env)

  await db
    .prepare(
      `INSERT INTO passwords
        (id, site, domain, url, username, password_enc, notes_enc, totp_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, site, domain, url, username, passwordEnc, notesEnc, totpId, now, now)
    .run()

  return ok({
    item: { id, site, domain, url, username, totpId, lastUsedAt: null, createdAt: now, updatedAt: now },
  })
}

export async function handleUpdatePassword(request, env, params) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const body = await readJsonBody(request, { maxBytes: MAX_PASSWORD_BODY_BYTES })
  const row = await getPasswordRow(db, id)
  const has = (key) => hasOwn(body, key)

  let site = row.site
  let username = row.username
  let url = row.url ?? null
  let domain = row.domain
  let passwordEnc = row.password_enc
  let notesEnc = row.notes_enc
  let totpId = row.totp_id ?? null

  if (has('site')) site = requireText(body.site, '站点名称', MAX_TITLE_LENGTH)
  if (has('username')) username = requireText(body.username, '账号', MAX_USERNAME_LENGTH)

  let urlChanged = false
  if (has('url')) {
    url = optionalHttpUrl(body.url)
    urlChanged = true
  }

  // domain 规则：显式非空 → 用它；显式为空或 url 变化 → 按新 url/site 重新推导；只改 site 不动已有 domain。
  const explicitDomain = has('domain') ? explicitDomainField(body.domain) : ''
  if (explicitDomain !== '') {
    domain = explicitDomain
  } else if (has('domain') || urlChanged) {
    domain = derivePasswordDomain({ domain: '', url, site })
  }

  // password 省略 / null / 空字符串 = 不改
  if (has('password') && body.password !== undefined && body.password !== null && body.password !== '') {
    if (typeof body.password !== 'string') {
      throw new HttpProblem(400, 'INVALID_INPUT', '密码格式不正确。')
    }
    passwordEnc = await encryptVaultText(requirePasswordText(body.password), env)
  }

  // notes 空字符串 = 清空
  if (has('notes')) {
    const notes = normalizeNotes(body.notes)
    notesEnc = notes === null ? null : await encryptVaultText(notes, env)
  }

  // totpId null = 解除绑定
  if (has('totpId')) {
    totpId = await resolveTotpId(db, body.totpId)
  }

  const now = new Date().toISOString()
  await db
    .prepare(
      `UPDATE passwords
       SET site = ?, domain = ?, url = ?, username = ?, password_enc = ?, notes_enc = ?, totp_id = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(site, domain, url, username, passwordEnc, notesEnc, totpId, now, id)
    .run()

  return ok({
    item: {
      id,
      site,
      domain,
      url,
      username,
      totpId,
      lastUsedAt: row.last_used_at ?? null,
      createdAt: row.created_at,
      updatedAt: now,
    },
  })
}

export async function handleDeletePassword(request, env, params) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const result = await db.prepare('DELETE FROM passwords WHERE id = ?').bind(id).run()
  const changes = result?.meta?.changes
  if (typeof changes === 'number' && changes === 0) {
    throw new HttpProblem(404, 'NOT_FOUND', '密码条目不存在。')
  }
  return ok({ success: true })
}

/**
 * 记录「最近登录成功」：扩展在网页登录提交使用已保存凭据（或通过保存提示新建密码成功）后调用。
 * 只更新 last_used_at，不修改 updated_at（避免列表排序变化）。
 */
export async function handleTouchPassword(request, env, params) {
  await requireAuth(request, env)
  assertJsonContentTypeIfPresent(request)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  await getPasswordRow(db, id)
  const now = new Date().toISOString()
  await db.prepare('UPDATE passwords SET last_used_at = ? WHERE id = ?').bind(now, id).run()
  return ok({ success: true, lastUsedAt: now })
}

/** 解密返回密码与备注，供 Web 端显示/复制/编辑回填。 */
export async function handleRevealPassword(request, env, params) {
  await requireAuth(request, env)
  assertJsonContentTypeIfPresent(request)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const row = await getPasswordRow(db, id)

  const password = await decryptVaultText(row.password_enc, env)
  const notes = row.notes_enc === null || row.notes_enc === undefined
    ? ''
    : await decryptVaultText(row.notes_enc, env)

  return ok({ password, notes })
}

/**
 * GET /api/extension/credentials?domain=<hostname>
 * 返回域名匹配（含子域关系）的密码条目及对应 2FA 当前/下一个验证码。
 */
export async function handleExtensionCredentials(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)

  const url = new URL(request.url)
  const rawDomain = url.searchParams.get('domain')
  if (rawDomain === null || rawDomain.trim() === '') {
    throw new HttpProblem(400, 'INVALID_INPUT', '缺少 domain 参数。')
  }
  const queryDomain = normalizeDomain(rawDomain)
  if (queryDomain === '') {
    throw new HttpProblem(400, 'INVALID_INPUT', 'domain 参数格式不正确。')
  }

  const { results: passwordRows } = await db
    .prepare(
      `SELECT ${PASSWORD_FULL_COLUMNS} FROM passwords
       ORDER BY updated_at DESC, rowid DESC`,
    )
    .all()

  const credentials = []
  for (const row of passwordRows || []) {
    if (!domainMatches(row.domain, queryDomain)) continue
    credentials.push({
      id: row.id,
      site: row.site,
      username: row.username,
      password: await decryptVaultText(row.password_enc, env),
      url: row.url ?? null,
      totpId: row.totp_id ?? null,
    })
  }

  const { results: totpRows } = await db
    .prepare(
      `SELECT ${TOTP_FULL_COLUMNS} FROM totp_entries
       ORDER BY issuer COLLATE NOCASE ASC, account COLLATE NOCASE ASC, created_at ASC, id ASC`,
    )
    .all()

  const allTotp = totpRows || []
  const totpById = new Map(allTotp.map((row) => [row.id, row]))
  const selected = new Map()

  // 1) 域名匹配的 2FA 条目
  for (const row of allTotp) {
    if (row.domain && domainMatches(row.domain, queryDomain)) selected.set(row.id, row)
  }
  // 2) 这些密码条目绑定的 2FA 条目（去重）
  for (const credential of credentials) {
    if (credential.totpId && totpById.has(credential.totpId)) {
      selected.set(credential.totpId, totpById.get(credential.totpId))
    }
  }

  const now = Math.floor(Date.now() / 1000)
  const totp = []
  for (const row of selected.values()) {
    totp.push(await buildTotpCodeEntry(row, now, env))
  }
  totp.sort(
    (a, b) =>
      a.issuer.localeCompare(b.issuer) ||
      a.account.localeCompare(b.account) ||
      a.id.localeCompare(b.id),
  )

  return ok({ credentials, totp })
}
