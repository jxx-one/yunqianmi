/**
 * 系统设置接口：/api/settings（GET / PATCH）。
 *
 * 默认 { displayMode: "both", autofillEnabled: true, showLocalBookmarks: true }，
 * 以 JSON 存 settings 表 key = 'app'。
 */

import { HttpProblem, ok, readJsonBody } from './http.js'
import { requireAuth } from './auth.js'
import { ensureSchema } from './schema.js'
import { hasOwn } from './validate.js'

const SETTINGS_KEY = 'app'
const MAX_SETTINGS_BODY_BYTES = 8 * 1024
const DISPLAY_MODES = ['both', 'newtab', 'bar']

export const DEFAULT_SETTINGS = Object.freeze({
  displayMode: 'both',
  autofillEnabled: true,
  showLocalBookmarks: true,
})

function sanitizeStoredSettings(raw) {
  const settings = { ...DEFAULT_SETTINGS }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (DISPLAY_MODES.includes(raw.displayMode)) settings.displayMode = raw.displayMode
    if (typeof raw.autofillEnabled === 'boolean') settings.autofillEnabled = raw.autofillEnabled
    if (typeof raw.showLocalBookmarks === 'boolean') settings.showLocalBookmarks = raw.showLocalBookmarks
  }
  return settings
}

async function loadSettings(db) {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind(SETTINGS_KEY)
    .first()
  if (!row) return { ...DEFAULT_SETTINGS }

  let parsed = null
  try {
    parsed = JSON.parse(row.value)
  } catch {
    parsed = null
  }
  return sanitizeStoredSettings(parsed)
}

/**
 * 读取当前身份对应的设置：
 * - 带 clientId 的客户端令牌（扩展用网站地址 + 客户端密钥登录）：返回该客户端独立设置；
 * - Web 管理员 Cookie / 旧版账号密码扩展令牌：返回全局设置（settings 表 key='app'）。
 */
async function loadClientSettings(db, clientId) {
  const row = await db
    .prepare(
      'SELECT display_mode, autofill_enabled, show_local_bookmarks, bookmark_source FROM clients WHERE id = ?',
    )
    .bind(clientId)
    .first()
  if (!row) return { ...DEFAULT_SETTINGS, bookmarkSource: false }
  return {
    displayMode: DISPLAY_MODES.includes(row.display_mode) ? row.display_mode : DEFAULT_SETTINGS.displayMode,
    autofillEnabled: Boolean(row.autofill_enabled),
    showLocalBookmarks: Boolean(row.show_local_bookmarks),
    bookmarkSource: Boolean(row.bookmark_source),
  }
}

export async function handleGetSettings(request, env) {
  const claims = await requireAuth(request, env)
  const db = await ensureSchema(env)
  if (typeof claims.clientId === 'string' && claims.clientId !== '') {
    return ok({ settings: await loadClientSettings(db, claims.clientId) })
  }
  return ok({ settings: await loadSettings(db) })
}

export async function handleUpdateSettings(request, env) {
  const claims = await requireAuth(request, env)
  if (typeof claims.clientId === 'string' && claims.clientId !== '') {
    throw new HttpProblem(
      403,
      'FORBIDDEN',
      '扩展客户端无权修改设置，请在 Web 控制台的「客户端管理」中分别设置。',
    )
  }
  const db = await ensureSchema(env)
  const body = await readJsonBody(request, { maxBytes: MAX_SETTINGS_BODY_BYTES })

  const next = await loadSettings(db)

  if (hasOwn(body, 'displayMode')) {
    if (typeof body.displayMode !== 'string' || !DISPLAY_MODES.includes(body.displayMode)) {
      throw new HttpProblem(400, 'INVALID_INPUT', '显示方式只能是 both、newtab 或 bar。')
    }
    next.displayMode = body.displayMode
  }

  if (hasOwn(body, 'autofillEnabled')) {
    if (typeof body.autofillEnabled !== 'boolean') {
      throw new HttpProblem(400, 'INVALID_INPUT', '自动填充开关必须是布尔值。')
    }
    next.autofillEnabled = body.autofillEnabled
  }

  if (hasOwn(body, 'showLocalBookmarks')) {
    if (typeof body.showLocalBookmarks !== 'boolean') {
      throw new HttpProblem(400, 'INVALID_INPUT', '本地书签区开关必须是布尔值。')
    }
    next.showLocalBookmarks = body.showLocalBookmarks
  }

  const now = new Date().toISOString()
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(SETTINGS_KEY, JSON.stringify(next), now)
    .run()

  return ok({ settings: next })
}
