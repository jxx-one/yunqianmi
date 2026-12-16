/**
 * 云端书签接口：/api/bookmarks（列表、新建、更新、递归删除、移动、重排、导入）。
 *
 * 数据表 bookmark_nodes；parent_id = NULL 表示顶层，同一父节点下按 sort_order 升序。
 * 所有接口需登录（Cookie 或 Bearer）。云端书签只存在于 D1，不接触本机 Chrome 书签。
 *
 * 错误码约定：
 *   400 INVALID_INPUT / INVALID_URL / INVALID_PARENT / INVALID_MOVE / INVALID_ORDER
 *   404 NOT_FOUND
 */

import { HttpProblem, ok, readJsonBody } from './http.js'
import { requireAuth } from './auth.js'
import { ensureSchema } from './schema.js'
import {
  MAX_TITLE_LENGTH,
  hasOwn,
  rawHostnameFromUrl,
  requireHttpUrl,
  requireText,
  truncateText,
} from './validate.js'
import {
  MAX_IMPORT_BODY_BYTES,
  normalizeImportTree,
  parseNetscapeBookmarks,
} from './bookmarks-import.js'

const NODE_COLUMNS = 'id, parent_id, kind, title, url, sort_order, created_at, updated_at'
const MAX_ID_LENGTH = 128
const DELETE_CHUNK_SIZE = 80
const WRITE_CHUNK_SIZE = 100

function toNode(row) {
  return {
    id: row.id,
    parentId: row.parent_id ?? null,
    kind: row.kind,
    title: row.title,
    url: row.url ?? null,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function readIdParam(params) {
  const id = Array.isArray(params) && typeof params[0] === 'string' ? params[0] : ''
  if (id === '' || id.length > MAX_ID_LENGTH) {
    throw new HttpProblem(404, 'NOT_FOUND', '书签不存在。')
  }
  return id
}

function normalizeParentId(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', '父文件夹参数不正确。')
  }
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (trimmed.length > MAX_ID_LENGTH) {
    throw new HttpProblem(400, 'INVALID_PARENT', '父文件夹不存在或不是文件夹。')
  }
  return trimmed
}

async function getBookmarkRow(db, id) {
  const row = await db
    .prepare(`SELECT ${NODE_COLUMNS} FROM bookmark_nodes WHERE id = ?`)
    .bind(id)
    .first()
  if (!row) throw new HttpProblem(404, 'NOT_FOUND', '书签不存在。')
  return row
}

/** 父节点必须存在且 kind = folder。 */
async function assertFolderParent(db, parentId) {
  const row = await db
    .prepare('SELECT id, kind FROM bookmark_nodes WHERE id = ?')
    .bind(parentId)
    .first()
  if (!row || row.kind !== 'folder') {
    throw new HttpProblem(400, 'INVALID_PARENT', '父文件夹不存在或不是文件夹。')
  }
}

async function nextSortOrder(db, parentId) {
  const sql =
    parentId === null
      ? 'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM bookmark_nodes WHERE parent_id IS NULL'
      : 'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM bookmark_nodes WHERE parent_id = ?'
  const statement = parentId === null ? db.prepare(sql) : db.prepare(sql).bind(parentId)
  const row = await statement.first()
  const next = Number(row?.next_order ?? 0)
  return Number.isFinite(next) ? next : 0
}

/** 按 parentId 分组（顶层在前），组内 sort_order 升序返回全部节点。 */
async function fetchAllNodes(db) {
  const { results } = await db
    .prepare(
      `SELECT ${NODE_COLUMNS} FROM bookmark_nodes
       ORDER BY (parent_id IS NOT NULL) ASC, parent_id ASC, sort_order ASC, created_at ASC, id ASC`,
    )
    .all()
  return (results || []).map(toNode)
}

/** 某父节点下的直接子节点（可按 id 排除一个），按 sort_order 升序。 */
async function getChildRows(db, parentId, excludeId = null) {
  const bindings = []
  let sql = 'SELECT id, sort_order FROM bookmark_nodes WHERE '
  if (parentId === null) {
    sql += 'parent_id IS NULL'
  } else {
    sql += 'parent_id = ?'
    bindings.push(parentId)
  }
  if (excludeId !== null) {
    sql += ' AND id <> ?'
    bindings.push(excludeId)
  }
  sql += ' ORDER BY sort_order ASC, created_at ASC, id ASC'
  const { results } = await db.prepare(sql).bind(...bindings).all()
  return results || []
}

/** 分块执行写入语句；单条 D1 查询绑定参数不超过 100 个。 */
async function runStatements(db, statements, chunkSize = WRITE_CHUNK_SIZE) {
  for (let index = 0; index < statements.length; index += chunkSize) {
    await db.batch(statements.slice(index, index + chunkSize))
  }
}

/** 广度优先收集节点及其全部后代 ID（带 visited 防护，避免脏数据成环时死循环）。 */
async function collectSubtreeIds(db, rootId) {
  const seen = new Set([rootId])
  let frontier = [rootId]

  while (frontier.length > 0) {
    const next = []
    for (let index = 0; index < frontier.length; index += 50) {
      const chunk = frontier.slice(index, index + 50)
      const placeholders = chunk.map(() => '?').join(', ')
      const { results } = await db
        .prepare(`SELECT id FROM bookmark_nodes WHERE parent_id IN (${placeholders})`)
        .bind(...chunk)
        .all()
      for (const row of results || []) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        next.push(row.id)
      }
    }
    frontier = next
  }

  return seen
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                             */
/* ------------------------------------------------------------------ */

export async function handleListBookmarks(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  return ok({ nodes: await fetchAllNodes(db) })
}

export async function handleCreateBookmark(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request)

  const kind = body.kind
  if (kind !== 'folder' && kind !== 'link') {
    throw new HttpProblem(400, 'INVALID_INPUT', '类型只能是 folder（文件夹）或 link（书签）。')
  }

  const parentId = normalizeParentId(body.parentId)

  let title
  let url = null
  if (kind === 'folder') {
    title = requireText(body.title, '名称', MAX_TITLE_LENGTH)
    if (body.url !== undefined && body.url !== null) {
      if (typeof body.url !== 'string' || body.url.trim() !== '') {
        throw new HttpProblem(400, 'INVALID_INPUT', '文件夹不能设置网址。')
      }
    }
  } else {
    if (
      body.url === undefined ||
      body.url === null ||
      (typeof body.url === 'string' && body.url.trim() === '')
    ) {
      throw new HttpProblem(400, 'INVALID_URL', '请输入有效的 http/https 网址。')
    }
    url = requireHttpUrl(body.url)
    if (
      body.title === undefined ||
      body.title === null ||
      (typeof body.title === 'string' && body.title.trim() === '')
    ) {
      const fallback = rawHostnameFromUrl(url) || url
      title = truncateText(fallback, MAX_TITLE_LENGTH)
    } else {
      title = requireText(body.title, '名称', MAX_TITLE_LENGTH)
    }
  }

  if (parentId !== null) await assertFolderParent(db, parentId)

  const sortOrder = await nextSortOrder(db, parentId)
  const id = crypto.randomUUID()
  const now = new Date().toISOString()
  await db
    .prepare(
      'INSERT INTO bookmark_nodes (id, parent_id, kind, title, url, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(id, parentId, kind, title, url, sortOrder, now, now)
    .run()

  return ok({
    node: { id, parentId, kind, title, url, sortOrder, createdAt: now, updatedAt: now },
  })
}

export async function handleUpdateBookmark(request, env, params) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  const body = await readJsonBody(request)
  const row = await getBookmarkRow(db, id)

  let title = row.title
  let url = row.url ?? null
  let changed = false

  if (hasOwn(body, 'title')) {
    title = requireText(body.title, '名称', MAX_TITLE_LENGTH)
    changed = true
  }

  if (hasOwn(body, 'url')) {
    if (row.kind === 'folder') {
      if (body.url !== null && body.url !== undefined) {
        if (typeof body.url !== 'string' || body.url.trim() !== '') {
          throw new HttpProblem(400, 'INVALID_INPUT', '文件夹不能设置网址。')
        }
      }
    } else {
      if (
        body.url === null ||
        body.url === undefined ||
        (typeof body.url === 'string' && body.url.trim() === '')
      ) {
        throw new HttpProblem(400, 'INVALID_URL', '书签链接需要有效的 http/https 网址。')
      }
      url = requireHttpUrl(body.url)
      changed = true
    }
  }

  if (!changed) return ok({ node: toNode(row) })

  const now = new Date().toISOString()
  await db
    .prepare('UPDATE bookmark_nodes SET title = ?, url = ?, updated_at = ? WHERE id = ?')
    .bind(title, url, now, id)
    .run()

  return ok({ node: { ...toNode(row), title, url, updatedAt: now } })
}

export async function handleDeleteBookmark(request, env, params) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const id = readIdParam(params)
  await getBookmarkRow(db, id)

  const subtree = await collectSubtreeIds(db, id)
  const list = [...subtree]
  let deleted = 0

  for (let index = 0; index < list.length; index += DELETE_CHUNK_SIZE) {
    const chunk = list.slice(index, index + DELETE_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const result = await db
      .prepare(`DELETE FROM bookmark_nodes WHERE id IN (${placeholders})`)
      .bind(...chunk)
      .run()
    const changes = result?.meta?.changes
    deleted += typeof changes === 'number' ? changes : chunk.length
  }

  return ok({ deleted })
}

/**
 * 把节点移动到 parentId 下第 index 位（0 起，越界收敛到末尾/开头）。
 * 源与目标兄弟节点都重新编号 sort_order；不允许移入自身或自己的后代。
 */
export async function handleMoveBookmark(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request)

  const id = typeof body.id === 'string' ? body.id.trim() : ''
  if (id === '' || id.length > MAX_ID_LENGTH) {
    throw new HttpProblem(400, 'INVALID_INPUT', '缺少要移动的书签 id。')
  }
  if (!Number.isInteger(body.index)) {
    throw new HttpProblem(400, 'INVALID_INPUT', '移动位置 index 必须是整数。')
  }
  const parentId = normalizeParentId(body.parentId)
  const node = await getBookmarkRow(db, id)

  if (parentId !== null) {
    if (parentId === id) {
      throw new HttpProblem(400, 'INVALID_MOVE', '不能把文件夹移动到自身或其子文件夹中。')
    }
    await assertFolderParent(db, parentId)
    if (node.kind === 'folder') {
      const descendants = await collectSubtreeIds(db, id)
      if (descendants.has(parentId)) {
        throw new HttpProblem(400, 'INVALID_MOVE', '不能把文件夹移动到自身或其子文件夹中。')
      }
    }
  }

  const oldParentId = node.parent_id ?? null
  const now = new Date().toISOString()

  // 目标父节点下除移动节点外的兄弟，按 sort_order 排好；计算插入位置（越界收敛到末尾）。
  const targetSiblings = await getChildRows(db, parentId, id)
  const position = Math.max(0, Math.min(body.index, targetSiblings.length))
  const targetOrder = [
    ...targetSiblings.slice(0, position).map((row) => row.id),
    id,
    ...targetSiblings.slice(position).map((row) => row.id),
  ]
  const existingOrder = new Map(targetSiblings.map((row) => [row.id, row.sort_order]))

  const statements = []
  targetOrder.forEach((childId, index) => {
    if (childId === id) {
      statements.push(
        db
          .prepare('UPDATE bookmark_nodes SET parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?')
          .bind(parentId, index, now, id),
      )
    } else if (existingOrder.get(childId) !== index) {
      statements.push(
        db.prepare('UPDATE bookmark_nodes SET sort_order = ? WHERE id = ?').bind(index, childId),
      )
    }
  })

  if (oldParentId !== parentId) {
    const sourceSiblings = await getChildRows(db, oldParentId, id)
    sourceSiblings.forEach((row, index) => {
      if (row.sort_order !== index) {
        statements.push(
          db.prepare('UPDATE bookmark_nodes SET sort_order = ? WHERE id = ?').bind(index, row.id),
        )
      }
    })
  }

  await runStatements(db, statements)
  return ok({ nodes: await fetchAllNodes(db) })
}

/** 按 ids 数组重写该父节点下全部子节点的 sort_order；ids 必须是当前子节点的一个排列。 */
export async function handleReorderBookmarks(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request)

  const parentId = normalizeParentId(body.parentId)
  if (parentId !== null) await assertFolderParent(db, parentId)
  if (!Array.isArray(body.ids)) {
    throw new HttpProblem(400, 'INVALID_INPUT', 'ids 必须是数组。')
  }
  if (body.ids.some((value) => typeof value !== 'string')) {
    throw new HttpProblem(400, 'INVALID_INPUT', 'ids 只能包含字符串。')
  }

  const children = await getChildRows(db, parentId, null)
  const existing = new Map(children.map((row) => [row.id, row.sort_order]))
  const seen = new Set()
  const invalidMessage = '排序列表与当前文件夹的子项不一致，请刷新后重试。'

  for (const childId of body.ids) {
    if (!existing.has(childId) || seen.has(childId)) {
      throw new HttpProblem(400, 'INVALID_ORDER', invalidMessage)
    }
    seen.add(childId)
  }
  if (body.ids.length !== children.length) {
    throw new HttpProblem(400, 'INVALID_ORDER', invalidMessage)
  }

  const statements = []
  body.ids.forEach((childId, index) => {
    if (existing.get(childId) !== index) {
      statements.push(
        db.prepare('UPDATE bookmark_nodes SET sort_order = ? WHERE id = ?').bind(index, childId),
      )
    }
  })
  await runStatements(db, statements)

  return ok({ nodes: await fetchAllNodes(db) })
}

/**
 * 导入云端书签：
 *   { html: "Chrome 导出的 Netscape HTML" } 或 { tree: ImportNode[] }
 * 顶层项追加到 parentId = null 末尾；保留嵌套文件夹；限制 2MB 请求体、深度 30、节点 5000。
 */
export async function handleImportBookmarks(request, env) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request, { maxBytes: MAX_IMPORT_BODY_BYTES })

  const hasHtml = hasOwn(body, 'html') && body.html !== undefined
  const hasTree = hasOwn(body, 'tree') && body.tree !== undefined
  if (hasHtml && hasTree) {
    throw new HttpProblem(400, 'INVALID_INPUT', '请只提供 html 或 tree 中的一种数据。')
  }
  if (!hasHtml && !hasTree) {
    throw new HttpProblem(400, 'INVALID_INPUT', '请提供 html 或 tree 数据。')
  }

  let parsed
  if (hasHtml) {
    if (typeof body.html !== 'string') {
      throw new HttpProblem(400, 'INVALID_INPUT', 'html 必须是字符串。')
    }
    parsed = parseNetscapeBookmarks(body.html)
  } else {
    if (!Array.isArray(body.tree)) {
      throw new HttpProblem(400, 'INVALID_INPUT', 'tree 必须是节点数组。')
    }
    parsed = normalizeImportTree(body.tree)
  }

  const baseSortOrder = await nextSortOrder(db, null)
  const now = new Date().toISOString()
  const rows = []
  let folders = 0
  let links = 0

  // 解析器已把嵌套深度限制在 30 以内，这里递归展开是安全的。
  function collect(nodes, parentId, sortBase) {
    nodes.forEach((node, index) => {
      const id = crypto.randomUUID()
      rows.push({
        id,
        parentId,
        kind: node.kind,
        title: node.title,
        url: node.kind === 'link' ? node.url : null,
        sortOrder: sortBase + index,
      })
      if (node.kind === 'folder') {
        folders += 1
        collect(node.children, id, 0)
      } else {
        links += 1
      }
    })
  }
  collect(parsed.items, null, baseSortOrder)

  const insertSql =
    'INSERT INTO bookmark_nodes (id, parent_id, kind, title, url, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  const statements = rows.map((row) =>
    db
      .prepare(insertSql)
      .bind(row.id, row.parentId, row.kind, row.title, row.url, row.sortOrder, now, now),
  )
  await runStatements(db, statements, WRITE_CHUNK_SIZE)

  return ok({
    nodes: await fetchAllNodes(db),
    added: { folders, links },
    skipped: parsed.skipped,
  })
}
