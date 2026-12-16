/**
 * 客户端管理接口（仅 Web 管理员登录态可用；带 clientId 的扩展客户端令牌返回 403）：
 *
 *   GET    /api/clients                    全部客户端（含各自设置，不含密钥明文）
 *   POST   /api/clients                    { name } → 创建客户端并返回一次性展示的原始密钥
 *   PATCH  /api/clients/:id                改名称 / displayMode / autofillEnabled / showLocalBookmarks
 *   DELETE /api/clients/:id                删除客户端（其令牌立即失效）
 *   POST   /api/clients/:id/reveal-key     返回该客户端的原始密钥（与密码 reveal 同级的敏感接口）
 *   POST   /api/clients/:id/rotate-key     重置密钥（旧密钥与已签发令牌立即失效），返回新密钥
 *
 * 每个客户端独立保存扩展设置，扩展用「网站地址 + 客户端密钥」登录后，
 * GET /api/settings 返回该客户端自己的设置。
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
import { charLength, cleanInlineText, hasOwn } from './validate.js'
import { clientKeyHint, generateClientKey, hashClientKey } from './client-key.js'

const MAX_BODY_BYTES = 8 * 1024
const MAX_NAME_LENGTH = 60
const MAX_ID_LENGTH = 128
const DISPLAY_MODES = ['both', 'newtab', 'bar']
const CLIENT_COLUMNS =
  'id, name, display_mode, autofill_enabled, show_local_bookmarks, bookmark_source, key_hint, key_version, last_login_at, last_seen_at, last_sync_at, last_sync_status, last_sync_error, last_sync_folders, last_sync_links, last_sync_skipped, created_at, updated_at'

/** 最近 N 秒内有客户端请求/心跳视为在线。 */
const ONLINE_WINDOW_MS = 90 * 1000

function clientOnline(lastSeenAt) {
  if (typeof lastSeenAt !== 'string' || lastSeenAt === '') return false
  const at = Date.parse(lastSeenAt)
  return Number.isFinite(at) && Date.now() - at <= ONLINE_WINDOW_MS
}

function toClientMeta(row) {
  const syncStatus =
    row.last_sync_status === 'success' || row.last_sync_status === 'error'
      ? row.last_sync_status
      : null
  return {
    id: row.id,
    name: row.name,
    displayMode: DISPLAY_MODES.includes(row.display_mode) ? row.display_mode : 'both',
    autofillEnabled: Boolean(row.autofill_enabled),
    showLocalBookmarks: Boolean(row.show_local_bookmarks),
    bookmarkSource: Boolean(row.bookmark_source),
    keyHint: row.key_hint || 'yqm_••••',
    lastLoginAt: row.last_login_at ?? null,
    lastSeenAt: row.last_seen_at ?? null,
    online: clientOnline(row.last_seen_at),
    lastSyncAt: row.last_sync_at ?? null,
    lastSyncStatus: syncStatus,
    lastSyncError: row.last_sync_error ?? null,
    lastSyncFolders: row.last_sync_folders ?? null,
    lastSyncLinks: row.last_sync_links ?? null,
    lastSyncSkipped: row.last_sync_skipped ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function requireAdminAuth(request, env) {
  const claims = await requireAuth(request, env)
  if (typeof claims.clientId === 'string' && claims.clientId !== '') {
    throw new HttpProblem(403, 'FORBIDDEN', '扩展客户端无权管理客户端，请使用 Web 控制台登录。')
  }
  return claims
}

function readIdParam(params) {
  const id = Array.isArray(params) && typeof params[0] === 'string' ? params[0] : ''
  if (id === '' || id.length > MAX_ID_LENGTH) {
    throw new HttpProblem(404, 'NOT_FOUND', '客户端不存在。')
  }
  return id
}

async function getClientRow(db, id) {
  const row = await db
    .prepare(`SELECT ${CLIENT_COLUMNS}, key_hash, key_enc FROM clients WHERE id = ?`)
    .bind(id)
    .first()
  if (!row) throw new HttpProblem(404, 'NOT_FOUND', '客户端不存在。')
  return row
}

function normalizeClientName(value) {
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', '请输入客户端名称。')
  }
  const name = cleanInlineText(value)
  if (name === '') throw new HttpProblem(400, 'INVALID_INPUT', '请输入客户端名称。')
  if (charLength(name) > MAX_NAME_LENGTH) {
    throw new HttpProblem(400, 'INVALID_INPUT', `客户端名称不能超过 ${MAX_NAME_LENGTH} 个字符。`)
  }
  return name
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                             */
/* ------------------------------------------------------------------ */

export async function handleListClients(request, env) {
  await requireAdminAuth(request, env)
  const db = await ensureSchema(env)
  const { results } = await db
    .prepare(`SELECT ${CLIENT_COLUMNS} FROM clients ORDER BY updated_at DESC, rowid DESC`)
    .all()
  return ok({ items: (results || []).map(toClientMeta) })
}

export async function handleCreateClient(request, env) {
  await requireAdminAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES })
  const name = normalizeClientName(body.name)

  const id = crypto.randomUUID()
  const key = generateClientKey()
  const keyHash = await hashClientKey(key)
  const keyEnc = await encryptVaultText(key, env)
  const keyHint = clientKeyHint(key)
  const now = new Date().toISOString()

  await db
    .prepare(
      `INSERT INTO clients
        (id, name, key_hash, key_enc, key_hint, key_version, display_mode, autofill_enabled, show_local_bookmarks, bookmark_source, last_login_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 'both', 1, 1, 0, NULL, ?, ?)`,
    )
    .bind(id, name, keyHash, keyEnc, keyHint, now, now)
    .run()

  return ok({
    item: {
      id,
      name,
      displayMode: 'both',
      autofillEnabled: true,
      showLocalBookmarks: true,
      bookmarkSource: false,
      keyHint,
      lastLoginAt: null,
      lastSeenAt: null,
      online: false,
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
      lastSyncFolders: null,
      lastSyncLinks: null,
      lastSyncSkipped: null,
      createdAt: now,
      updatedAt: now,
    },
    key,
  })
}

export async function handleUpdateClient(request, env, params) {
  await requireAdminAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const body = await readJsonBody(request, { maxBytes: MAX_BODY_BYTES })
  const row = await getClientRow(db, id)

  let name = row.name
  let displayMode = DISPLAY_MODES.includes(row.display_mode) ? row.display_mode : 'both'
  let autofillEnabled = Boolean(row.autofill_enabled)
  let showLocalBookmarks = Boolean(row.show_local_bookmarks)
  let bookmarkSource = Boolean(row.bookmark_source)

  if (hasOwn(body, 'name')) name = normalizeClientName(body.name)
  if (hasOwn(body, 'displayMode')) {
    if (typeof body.displayMode !== 'string' || !DISPLAY_MODES.includes(body.displayMode)) {
      throw new HttpProblem(400, 'INVALID_INPUT', '显示方式只能是 both、newtab 或 bar。')
    }
    displayMode = body.displayMode
  }
  if (hasOwn(body, 'autofillEnabled')) {
    if (typeof body.autofillEnabled !== 'boolean') {
      throw new HttpProblem(400, 'INVALID_INPUT', '自动填充开关必须是布尔值。')
    }
    autofillEnabled = body.autofillEnabled
  }
  if (hasOwn(body, 'showLocalBookmarks')) {
    if (typeof body.showLocalBookmarks !== 'boolean') {
      throw new HttpProblem(400, 'INVALID_INPUT', '本地书签区开关必须是布尔值。')
    }
    showLocalBookmarks = body.showLocalBookmarks
  }
  if (hasOwn(body, 'bookmarkSource')) {
    if (typeof body.bookmarkSource !== 'boolean') {
      throw new HttpProblem(400, 'INVALID_INPUT', '本地书签源开关必须是布尔值。')
    }
    bookmarkSource = body.bookmarkSource
  }

  const now = new Date().toISOString()
  const statements = [
    db
      .prepare(
        `UPDATE clients
         SET name = ?, display_mode = ?, autofill_enabled = ?, show_local_bookmarks = ?, bookmark_source = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        name,
        displayMode,
        autofillEnabled ? 1 : 0,
        showLocalBookmarks ? 1 : 0,
        bookmarkSource ? 1 : 0,
        now,
        id,
      ),
  ]
  // 同一时间只允许一个客户端作为本地书签源：开启时自动关闭其他客户端。
  if (bookmarkSource) {
    statements.push(
      db.prepare('UPDATE clients SET bookmark_source = 0 WHERE id <> ?').bind(id),
    )
  }
  await db.batch(statements)

  return ok({
    item: {
      id: row.id,
      name,
      displayMode,
      autofillEnabled,
      showLocalBookmarks,
      bookmarkSource,
      keyHint: row.key_hint || 'yqm_••••',
      lastLoginAt: row.last_login_at ?? null,
      lastSeenAt: row.last_seen_at ?? null,
      online: clientOnline(row.last_seen_at),
      lastSyncAt: row.last_sync_at ?? null,
      lastSyncStatus:
        row.last_sync_status === 'success' || row.last_sync_status === 'error'
          ? row.last_sync_status
          : null,
      lastSyncError: row.last_sync_error ?? null,
      lastSyncFolders: row.last_sync_folders ?? null,
      lastSyncLinks: row.last_sync_links ?? null,
      lastSyncSkipped: row.last_sync_skipped ?? null,
      createdAt: row.created_at,
      updatedAt: now,
    },
  })
}

export async function handleDeleteClient(request, env, params) {
  await requireAdminAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  await getClientRow(db, id)
  await db.prepare('DELETE FROM clients WHERE id = ?').bind(id).run()
  return ok({ success: true })
}

export async function handleRevealClientKey(request, env, params) {
  await requireAdminAuth(request, env)
  assertJsonContentTypeIfPresent(request)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const row = await getClientRow(db, id)
  const key = await decryptVaultText(row.key_enc, env)
  return ok({ key })
}

export async function handleRotateClientKey(request, env, params) {
  await requireAdminAuth(request, env)
  assertJsonContentTypeIfPresent(request)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const row = await getClientRow(db, id)

  const key = generateClientKey()
  const keyHash = await hashClientKey(key)
  const keyEnc = await encryptVaultText(key, env)
  const keyHint = clientKeyHint(key)
  const nextVersion = (Number(row.key_version) || 1) + 1
  const now = new Date().toISOString()

  await db
    .prepare(
      `UPDATE clients
       SET key_hash = ?, key_enc = ?, key_hint = ?, key_version = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(keyHash, keyEnc, keyHint, nextVersion, now, id)
    .run()

  return ok({
    item: {
      id: row.id,
      name: row.name,
      displayMode: DISPLAY_MODES.includes(row.display_mode) ? row.display_mode : 'both',
      autofillEnabled: Boolean(row.autofill_enabled),
      showLocalBookmarks: Boolean(row.show_local_bookmarks),
      bookmarkSource: Boolean(row.bookmark_source),
      keyHint,
      lastLoginAt: row.last_login_at ?? null,
      lastSeenAt: row.last_seen_at ?? null,
      online: clientOnline(row.last_seen_at),
      lastSyncAt: row.last_sync_at ?? null,
      lastSyncStatus:
        row.last_sync_status === 'success' || row.last_sync_status === 'error'
          ? row.last_sync_status
          : null,
      lastSyncError: row.last_sync_error ?? null,
      lastSyncFolders: row.last_sync_folders ?? null,
      lastSyncLinks: row.last_sync_links ?? null,
      lastSyncSkipped: row.last_sync_skipped ?? null,
      createdAt: row.created_at,
      updatedAt: now,
    },
    key,
  })
}
