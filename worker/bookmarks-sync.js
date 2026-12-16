/**
 * 客户端本地书签源同步：POST /api/client/bookmarks/sync
 *
 * - 仅扩展客户端令牌可调用；客户端需在 Web 控制台「客户端管理」中开启「本地书签源」；
 * - 请求体 `{ tree: ImportNode[] }`：扩展从 chrome.bookmarks.getTree() 转换出的本地书签树
 *   （已去掉最外层「书签栏」包装；ImportNode 同 /api/bookmarks/import 的 tree 格式）；
 * - 云端书签按该树整体替换（单向：只读本机书签，只写云端 bookmark_nodes）；
 * - 深度 / 节点数 / http(s) 限制沿用 normalizeImportTree；不合法项计入 skipped；
 * - 同一时间只有一个客户端为源（由 PATCH /api/clients/:id 的 bookmarkSource 保证）。
 */

import { HttpProblem, ok, readJsonBody } from './http.js'
import { requireAuth } from './auth.js'
import { ensureSchema } from './schema.js'
import { normalizeImportTree } from './bookmarks-import.js'
import { truncateText } from './validate.js'

const MAX_SYNC_BODY_BYTES = 4 * 1024 * 1024
const WRITE_CHUNK_SIZE = 100

export async function handleSyncLocalBookmarks(request, env) {
  const claims = await requireAuth(request, env)
  if (typeof claims.clientId !== 'string' || claims.clientId === '') {
    throw new HttpProblem(403, 'FORBIDDEN', '仅扩展客户端可以同步本地书签。')
  }

  const db = await ensureSchema(env)
  const client = await db
    .prepare('SELECT id, bookmark_source FROM clients WHERE id = ?')
    .bind(claims.clientId)
    .first()
  if (!client) {
    throw new HttpProblem(401, 'UNAUTHENTICATED', '客户端不存在或已被删除，请重新配置扩展。')
  }
  if (!client.bookmark_source) {
    throw new HttpProblem(
      403,
      'SYNC_NOT_ENABLED',
      '该客户端未开启本地书签源，请在 Web 控制台「客户端管理」中开启后再同步。',
    )
  }

  // 同步处理失败时记录到客户端上（供 Web 客户端管理显示最近同步失败原因）；
  // 401/403（未登录 / 未开启源）不作为同步失败记录。
  const recordSyncFailure = async (error) => {
    const message =
      error instanceof HttpProblem
        ? error.message
        : '同步处理失败，请检查云端书签数据或稍后重试。'
    try {
      await db
        .prepare(
          `UPDATE clients SET last_sync_at = ?, last_sync_status = 'error', last_sync_error = ?,
             last_sync_folders = NULL, last_sync_links = NULL, last_sync_skipped = NULL, last_seen_at = ?
           WHERE id = ?`,
        )
        .bind(
          new Date().toISOString(),
          truncateText(message, 300),
          new Date().toISOString(),
          claims.clientId,
        )
        .run()
    } catch {
      // 记录失败不覆盖原始错误
    }
  }

  let body
  try {
    body = await readJsonBody(request, { maxBytes: MAX_SYNC_BODY_BYTES })
  } catch (error) {
    await recordSyncFailure(error)
    throw error
  }
  if (!Array.isArray(body.tree)) {
    await recordSyncFailure(new HttpProblem(400, 'INVALID_INPUT', '请提供 tree 书签树数组。'))
    throw new HttpProblem(400, 'INVALID_INPUT', '请提供 tree 书签树数组。')
  }

  const parsed = normalizeImportTree(body.tree)
  const now = new Date().toISOString()
  const rows = []
  const counts = { folders: 0, links: 0 }

  // 递归深度已被 normalizeImportTree 限制在 30 层以内，/ 此展开安全。
  function walk(nodes, parentId, baseSortOrder) {
    nodes.forEach((node, index) => {
      const id = crypto.randomUUID()
      rows.push({
        id,
        parentId,
        kind: node.kind,
        title: node.title,
        url: node.kind === 'link' ? node.url : null,
        sortOrder: baseSortOrder + index,
      })
      if (node.kind === 'folder') {
        counts.folders += 1
        walk(node.children || [], id, 0)
      } else {
        counts.links += 1
      }
    })
  }
  walk(parsed.items, null, 0)

  // 整体替换：先清空，再分批插入（部分失败时下次同步会以同一棵树全量修复）。
  try {
    await db.prepare('DELETE FROM bookmark_nodes').run()
    const insertSql =
      'INSERT INTO bookmark_nodes (id, parent_id, kind, title, url, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    const statements = rows.map((row) =>
      db
        .prepare(insertSql)
        .bind(row.id, row.parentId, row.kind, row.title, row.url, row.sortOrder, now, now),
    )
    for (let index = 0; index < statements.length; index += WRITE_CHUNK_SIZE) {
      await db.batch(statements.slice(index, index + WRITE_CHUNK_SIZE))
    }
  } catch (error) {
    await recordSyncFailure(error)
    throw error
  }

  try {
    await db
      .prepare(
        `UPDATE clients SET last_sync_at = ?, last_sync_status = 'success', last_sync_error = NULL,
           last_sync_folders = ?, last_sync_links = ?, last_sync_skipped = ?, last_seen_at = ?
         WHERE id = ?`,
      )
      .bind(
        now,
        counts.folders,
        counts.links,
        parsed.skipped,
        now,
        claims.clientId,
      )
      .run()
  } catch {
    // 同步已成功写入书签；状态记录失败不影响结果
  }

  return ok({
    synced: true,
    syncedAt: now,
    folders: counts.folders,
    links: counts.links,
    skipped: parsed.skipped,
  })
}
