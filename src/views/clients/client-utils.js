/**
 * 客户端管理页的纯数据辅助：名称校验、ClientMeta 归一化、设置草稿与脏检查、
 * 在线/同步状态文案（相对时间、最近同步结果、离线告警）。
 * 不依赖 Vue / DOM，便于在 Node 里单独自检。
 */

import { formatDateTime } from '../../utils/format.js'

export const MAX_NAME_LENGTH = 60
export const REVEAL_SECONDS = 15
/** 客户端列表静默刷新间隔（约 15 秒）。 */
export const CLIENT_POLL_INTERVAL_MS = 15 * 1000

export const DISPLAY_MODES = Object.freeze(['both', 'newtab', 'bar'])

export const DEFAULT_CLIENT_SETTINGS = Object.freeze({
  displayMode: 'both',
  autofillEnabled: true,
  showLocalBookmarks: true,
  bookmarkSource: false,
})

export const EMPTY_DRAFT = DEFAULT_CLIENT_SETTINGS

function charLength(value) {
  return Array.from(value).length
}

/** 与 Worker 的 cleanInlineText 保持一致：压缩所有空白并去掉首尾空白。 */
export function cleanClientName(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/**
 * 校验客户端名称（1-60 个字符，按 Unicode 码点计数）。
 * 返回 { name, error }：error 为空串表示通过；name 为清理后的名称。
 */
export function validateClientName(value) {
  if (typeof value !== 'string') {
    return { name: '', error: '请输入客户端名称' }
  }
  const name = cleanClientName(value)
  if (name === '') {
    return { name: '', error: '请输入客户端名称' }
  }
  if (charLength(name) > MAX_NAME_LENGTH) {
    return { name, error: `客户端名称不能超过 ${MAX_NAME_LENGTH} 个字符` }
  }
  return { name, error: '' }
}

/** 由密钥末四位生成掩码提示（与服务端 clientKeyHint 同格式），用于响应缺少 keyHint 时兜底。 */
export function keyHintFromKey(key) {
  const text = typeof key === 'string' ? key : ''
  return text.length >= 4 ? `yqm_••••${text.slice(-4)}` : 'yqm_••••'
}

export function normalizeDisplayMode(value, fallback = DEFAULT_CLIENT_SETTINGS.displayMode) {
  if (DISPLAY_MODES.includes(value)) return value
  if (DISPLAY_MODES.includes(fallback)) return fallback
  return DEFAULT_CLIENT_SETTINGS.displayMode
}

function normalizeBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function normalizeText(value, fallback) {
  return typeof value === 'string' && value !== '' ? value : fallback
}

/** 可空文本：null / 空串 → null；缺省时沿用 fallback。 */
function normalizeNullableText(value, fallback = null) {
  if (value === null) return null
  if (typeof value === 'string') return value === '' ? null : value
  return fallback === undefined ? null : fallback
}

/** 同步状态只接受 success / error / null；缺省时沿用 fallback。 */
function normalizeSyncStatus(value, fallback = null) {
  if (value === 'success' || value === 'error') return value
  if (value === null) return null
  return fallback === 'success' || fallback === 'error' ? fallback : null
}

/** 同步计数：非负整数或 null；缺省时沿用 fallback。 */
function normalizeOptionalCount(value, fallback = null) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (value === null) return null
  if (typeof fallback === 'number' && Number.isFinite(fallback)) {
    return Math.max(0, Math.trunc(fallback))
  }
  return null
}

function countOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

/**
 * 归一化单条 ClientMeta。缺少 id 时返回 null。
 * fallback 用于局部更新响应不完整时保留旧字段。
 */
export function normalizeClientMeta(raw, fallback = null) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const base = fallback && typeof fallback === 'object' ? fallback : {}

  const id = normalizeText(source.id, normalizeText(base.id, ''))
  if (id === '') return null

  const name = normalizeText(source.name, normalizeText(base.name, '未命名客户端'))
  const keyHint = normalizeText(source.keyHint, normalizeText(base.keyHint, 'yqm_••••'))

  let lastLoginAt = base.lastLoginAt === undefined ? null : base.lastLoginAt
  if (source.lastLoginAt === null || typeof source.lastLoginAt === 'string') {
    lastLoginAt = source.lastLoginAt
  }

  return {
    id,
    name,
    displayMode: normalizeDisplayMode(source.displayMode, base.displayMode),
    autofillEnabled: normalizeBoolean(
      source.autofillEnabled,
      normalizeBoolean(base.autofillEnabled, DEFAULT_CLIENT_SETTINGS.autofillEnabled),
    ),
    showLocalBookmarks: normalizeBoolean(
      source.showLocalBookmarks,
      normalizeBoolean(base.showLocalBookmarks, DEFAULT_CLIENT_SETTINGS.showLocalBookmarks),
    ),
    bookmarkSource: normalizeBoolean(
      source.bookmarkSource,
      normalizeBoolean(base.bookmarkSource, DEFAULT_CLIENT_SETTINGS.bookmarkSource),
    ),
    keyHint,
    lastLoginAt,
    lastSeenAt: normalizeNullableText(source.lastSeenAt, base.lastSeenAt ?? null),
    online: normalizeBoolean(source.online, normalizeBoolean(base.online, false)),
    lastSyncAt: normalizeNullableText(source.lastSyncAt, base.lastSyncAt ?? null),
    lastSyncStatus: normalizeSyncStatus(source.lastSyncStatus, base.lastSyncStatus ?? null),
    lastSyncError: normalizeNullableText(source.lastSyncError, base.lastSyncError ?? null),
    lastSyncFolders: normalizeOptionalCount(source.lastSyncFolders, base.lastSyncFolders ?? null),
    lastSyncLinks: normalizeOptionalCount(source.lastSyncLinks, base.lastSyncLinks ?? null),
    lastSyncSkipped: normalizeOptionalCount(source.lastSyncSkipped, base.lastSyncSkipped ?? null),
    createdAt: normalizeText(source.createdAt, normalizeText(base.createdAt, '')),
    updatedAt: normalizeText(source.updatedAt, normalizeText(base.updatedAt, '')),
  }
}

/** 归一化客户端列表：过滤非法项，并按 id 去重。 */
export function normalizeClientList(rawItems) {
  if (!Array.isArray(rawItems)) return []
  const seen = new Set()
  const result = []
  for (const raw of rawItems) {
    const item = normalizeClientMeta(raw)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    result.push(item)
  }
  return result
}

/** 从 ClientMeta 派生该客户端的可编辑设置草稿。 */
export function draftFromClient(client) {
  const source = client && typeof client === 'object' ? client : {}
  return {
    displayMode: normalizeDisplayMode(source.displayMode),
    autofillEnabled: normalizeBoolean(
      source.autofillEnabled,
      DEFAULT_CLIENT_SETTINGS.autofillEnabled,
    ),
    showLocalBookmarks: normalizeBoolean(
      source.showLocalBookmarks,
      DEFAULT_CLIENT_SETTINGS.showLocalBookmarks,
    ),
    bookmarkSource: normalizeBoolean(
      source.bookmarkSource,
      DEFAULT_CLIENT_SETTINGS.bookmarkSource,
    ),
  }
}

/** 草稿是否与基线（服务端当前值）不同。 */
export function isDraftDirty(draft, client) {
  if (!draft || !client) return false
  return (
    normalizeDisplayMode(draft.displayMode) !== normalizeDisplayMode(client.displayMode) ||
    Boolean(draft.autofillEnabled) !== Boolean(client.autofillEnabled) ||
    Boolean(draft.showLocalBookmarks) !== Boolean(client.showLocalBookmarks) ||
    Boolean(draft.bookmarkSource) !== Boolean(client.bookmarkSource)
  )
}

/** 构造 PATCH /api/clients/:id 的设置载荷（只含四个可保存设置）。 */
export function buildSettingsPayload(draft) {
  const source = draft && typeof draft === 'object' ? draft : {}
  return {
    displayMode: normalizeDisplayMode(source.displayMode),
    autofillEnabled: Boolean(source.autofillEnabled),
    showLocalBookmarks: Boolean(source.showLocalBookmarks),
    bookmarkSource: Boolean(source.bookmarkSource),
  }
}

/** 对比保存前后的本地书签源状态：enabled | disabled | unchanged。 */
export function sourceTransition(previous, next) {
  if (next && !previous) return 'enabled'
  if (!next && previous) return 'disabled'
  return 'unchanged'
}

/**
 * 相对时间：<10 秒「刚刚」、<1 分钟「N 秒前」、<1 小时「N 分钟前」、
 * <24 小时「N 小时前」、更早则显示具体时间（YYYY-MM-DD HH:mm）。
 * 无效/空值返回空串，由调用方决定兜底文案。
 */
export function formatRelativeTime(value, now = Date.now()) {
  if (typeof value !== 'string' || value === '') return ''
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return ''
  const current = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const diff = current - at
  if (diff < 10 * 1000) return '刚刚'
  if (diff < 60 * 1000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`
  const absolute = formatDateTime(value)
  return absolute === '—' ? '' : absolute
}

/**
 * 从一次成功的同步快照中提取「上次成功」信息，供后续失败时保留展示。
 * 非 success 返回 null（调用方应保留之前缓存的成功记录）。
 */
export function syncSuccessSnapshot(client) {
  if (!client || typeof client !== 'object') return null
  if (client.lastSyncStatus !== 'success') return null
  return {
    at:
      typeof client.lastSyncAt === 'string' && client.lastSyncAt !== ''
        ? client.lastSyncAt
        : null,
    folders: countOrZero(client.lastSyncFolders),
    links: countOrZero(client.lastSyncLinks),
    skipped: countOrZero(client.lastSyncSkipped),
  }
}

/**
 * 汇总一个客户端卡片要展示的在线/同步状态文案与分支：
 * - online：在线/离线 + 最近活动时间；
 * - lastSync：最后同步时间（无则「尚未同步」）；
 * - 本地书签源：未开启 / 尚未同步 / 成功（条数、跳过）/ 失败（原因 + 上次成功）；
 * - 源开启但扩展离线：始终给出离线/网络失败告警，不静默。
 *
 * @param {object} client 归一化后的 ClientMeta
 * @param {{ lastSuccess?: { at?: string|null, folders?: number, links?: number, skipped?: number }|null, now?: number }} options
 */
export function describeClientStatus(client, { lastSuccess = null, now = Date.now() } = {}) {
  const source = client && typeof client === 'object' ? client : {}
  const online = source.online === true
  const activityText = formatRelativeTime(source.lastSeenAt, now)
  const activityLabel = activityText || '尚无活动记录'
  const lastSyncText = formatRelativeTime(source.lastSyncAt, now)
  const lastSyncLabel = lastSyncText || '尚未同步'
  const sourceEnabled = source.bookmarkSource === true
  const status =
    source.lastSyncStatus === 'success' || source.lastSyncStatus === 'error'
      ? source.lastSyncStatus
      : null
  const errorText = typeof source.lastSyncError === 'string' ? source.lastSyncError.trim() : ''
  const offlineLead = source.lastSeenAt
    ? `扩展当前离线（最近活动：${activityLabel}）`
    : '扩展当前离线（尚无活动记录）'

  const result = {
    online,
    presenceLabel: online ? '在线' : '离线',
    activityLabel,
    lastSyncLabel,
    sourceEnabled,
    sourceState: 'off',
    tone: 'off',
    sourceText: '未开启本地书签源',
    detailText: '',
    warningText: '',
  }

  if (!sourceEnabled) return result

  if (status === 'success') {
    result.sourceState = 'success'
    result.tone = 'success'
    result.sourceText = `最近同步：${lastSyncText || '时间未知'}，文件夹 ${countOrZero(source.lastSyncFolders)} / 书签 ${countOrZero(source.lastSyncLinks)}，跳过 ${countOrZero(source.lastSyncSkipped)} 项`
    if (!online) {
      result.warningText = `${offlineLead}，新的本地书签变更可能尚未同步（网络失败或扩展离线）；请确认该电脑的浏览器已打开且扩展已登录。`
    }
    return result
  }

  if (status === 'error') {
    result.sourceState = 'error'
    result.tone = 'error'
    const fallbackReason = online ? '服务端未返回失败原因' : '网络失败或扩展离线'
    result.sourceText = `同步失败：${errorText || fallbackReason}`
    const cached = lastSuccess && typeof lastSuccess === 'object' ? lastSuccess : null
    const successAt = cached ? formatRelativeTime(cached.at, now) : ''
    if (cached && successAt) {
      result.detailText = `上次成功：${successAt}，文件夹 ${countOrZero(cached.folders)} / 书签 ${countOrZero(cached.links)}，跳过 ${countOrZero(cached.skipped)} 项`
    } else {
      result.detailText = '上次成功：尚无成功同步记录'
    }
    if (!online) {
      result.warningText = `${offlineLead}，可能因网络失败或扩展离线导致同步中断；请确认该电脑的浏览器已打开且扩展已登录。`
    }
    return result
  }

  // 已开启本地书签源，但从未同步（或同步状态未知）
  result.sourceState = 'never'
  result.tone = 'waiting'
  result.sourceText = '尚未同步'
  if (online) {
    result.detailText = source.lastSyncAt
      ? '最近一次同步未返回明确结果，等待扩展下一次同步。'
      : '已开启本地书签源，等待扩展首次同步；本地书签变化后会自动推送。'
  } else {
    result.warningText = `${offlineLead}，无法同步本地书签（网络失败或扩展离线）；请确认该电脑的浏览器已打开且扩展已登录。`
  }
  return result
}
