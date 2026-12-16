/**
 * 总览接口：GET /api/overview（新形状，数据来自 D1 实时统计）。
 *
 * 响应 data：
 *   generatedAt, summary[4], coverage, recent(<=8), system[4]
 *
 * system 固定至少 4 项：
 *   worker   Worker 运行时（operational）
 *   database D1（一次真实 SELECT 1 的耗时；失败 offline 且 latencyMs = null）
 *   vault    VAULT_KEY 是否正式配置（使用本地开发兜底时 degraded）
 *   session  会话认证（operational）
 */

import { ok } from './http.js'
import { requireAuth } from './auth.js'
import { ensureSchema } from './schema.js'
import { isVaultConfigured } from './vault.js'

const RECENT_LIMIT = 8

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function safeHostname(url) {
  if (typeof url !== 'string' || url.trim() === '') return ''
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

function buildRecent(items) {
  const typeOrder = { bookmark: 0, password: 1, totp: 2 }
  items.sort((a, b) => {
    const diff = Date.parse(b.at) - Date.parse(a.at)
    if (Number.isFinite(diff) && diff !== 0) return diff
    if (a.type !== b.type) return typeOrder[a.type] - typeOrder[b.type]
    // 同类型同时间：保持 SQL 查询顺序（updated_at DESC, rowid DESC）
    return 0
  })
  return items.slice(0, RECENT_LIMIT)
}

export async function handleOverview(request, env) {
  await requireAuth(request, env)

  const generatedAt = new Date().toISOString()

  // 默认值：数据库不可用时仍返回结构完整的总览（统计为 0，database 标 offline）。
  let linkCount = 0
  let folderCount = 0
  let passwordCount = 0
  let domainCount = 0
  let totpCount = 0
  let boundCount = 0
  let recent = []

  const databaseItem = {
    key: 'database',
    name: 'D1 数据库',
    status: 'offline',
    latencyMs: null,
    meta: 'D1 数据库暂时不可用',
  }

  try {
    const db = await ensureSchema(env)

    const startedAt = nowMs()
    await db.prepare('SELECT 1 AS ok').first()
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt))

    const bookmarkStats = await db
      .prepare('SELECT kind, COUNT(*) AS count FROM bookmark_nodes GROUP BY kind')
      .all()
    for (const row of bookmarkStats.results || []) {
      if (row.kind === 'link') linkCount = Number(row.count) || 0
      if (row.kind === 'folder') folderCount = Number(row.count) || 0
    }

    const passwordStats = await db
      .prepare('SELECT COUNT(*) AS count, COUNT(DISTINCT domain) AS domains FROM passwords')
      .first()
    passwordCount = Number(passwordStats?.count) || 0
    domainCount = Number(passwordStats?.domains) || 0

    const totpStats = await db.prepare('SELECT COUNT(*) AS count FROM totp_entries').first()
    totpCount = Number(totpStats?.count) || 0

    // 绑定了 2FA 且该 2FA 条目仍存在的密码条数
    const boundStats = await db
      .prepare(
        `SELECT COUNT(*) AS count FROM passwords p
         WHERE p.totp_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM totp_entries t WHERE t.id = p.totp_id)`,
      )
      .first()
    boundCount = Number(boundStats?.count) || 0

    const recentBookmarks = await db
      .prepare(
        `SELECT id, kind, title, url, updated_at FROM bookmark_nodes
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .bind(RECENT_LIMIT)
      .all()
    const recentPasswords = await db
      .prepare(
        `SELECT id, site, domain, updated_at FROM passwords
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .bind(RECENT_LIMIT)
      .all()
    const recentTotp = await db
      .prepare(
        `SELECT id, issuer, account, updated_at FROM totp_entries
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .bind(RECENT_LIMIT)
      .all()

    const merged = []
    for (const row of recentBookmarks.results || []) {
      merged.push({
        id: row.id,
        type: 'bookmark',
        title: row.title,
        detail: row.kind === 'folder' ? '文件夹' : safeHostname(row.url),
        at: row.updated_at,
      })
    }
    for (const row of recentPasswords.results || []) {
      merged.push({
        id: row.id,
        type: 'password',
        title: row.site,
        detail: row.domain,
        at: row.updated_at,
      })
    }
    for (const row of recentTotp.results || []) {
      merged.push({
        id: row.id,
        type: 'totp',
        title: row.issuer,
        detail: row.account,
        at: row.updated_at,
      })
    }
    recent = buildRecent(merged)

    databaseItem.status = 'operational'
    databaseItem.latencyMs = latencyMs
    databaseItem.meta = 'D1 数据库正常'
  } catch (error) {
    // 数据统计失败：不阻塞总览页，database 标 offline，其余项归零。
    console.error('云签密总览统计失败:', error instanceof Error ? error.message : String(error))
    linkCount = 0
    folderCount = 0
    passwordCount = 0
    domainCount = 0
    totpCount = 0
    boundCount = 0
    recent = []
    databaseItem.status = 'offline'
    databaseItem.latencyMs = null
    databaseItem.meta = 'D1 数据库暂时不可用'
  }

  const summary = [
    {
      key: 'bookmarks',
      label: '云端书签',
      value: linkCount,
      unit: '个',
      hint: `共 ${folderCount} 个文件夹`,
    },
    {
      key: 'folders',
      label: '书签文件夹',
      value: folderCount,
      unit: '个',
      hint: '云端书签目录',
    },
    {
      key: 'passwords',
      label: '保存的密码',
      value: passwordCount,
      unit: '条',
      hint: `覆盖 ${domainCount} 个网站`,
    },
    {
      key: 'totp',
      label: '2FA 验证器',
      value: totpCount,
      unit: '个',
      hint: `${boundCount} 条密码已绑定`,
    },
  ]

  const coverage = {
    label: '密码 2FA 覆盖率',
    bound: boundCount,
    total: passwordCount,
    ratio: passwordCount > 0 ? boundCount / passwordCount : 0,
    note: '绑定 2FA 的密码条目占比',
  }

  const vaultConfigured = isVaultConfigured(env)
  const system = [
    {
      key: 'worker',
      name: 'Worker 运行时',
      status: 'operational',
      latencyMs: null,
      meta: 'Cloudflare 边缘',
    },
    databaseItem,
    {
      key: 'vault',
      name: '加密密钥',
      status: vaultConfigured ? 'operational' : 'degraded',
      latencyMs: null,
      meta: vaultConfigured ? '已配置 VAULT_KEY' : '正在使用本地开发兜底密钥，部署前请配置 VAULT_KEY',
    },
    {
      key: 'session',
      name: '会话认证',
      status: 'operational',
      latencyMs: null,
      meta: 'Cookie / Bearer Token',
    },
  ]

  return ok({ generatedAt, summary, coverage, recent, system })
}
