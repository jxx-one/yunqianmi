export function safeHttpUrl(value) {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.href
  } catch {
    return ''
  }
}

export function linkHost(value) {
  if (typeof value !== 'string') return ''
  try {
    return new URL(value).hostname
  } catch {
    return ''
  }
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

/**
 * 把 GET /api/bookmarks 的平铺节点整理成按 sortOrder 排序的树。
 * 异常数据（父节点缺失、父节点不是文件夹、环）会被降级为顶层，保证输出无环。
 */
export function buildCloudTree(rawNodes) {
  const list = Array.isArray(rawNodes) ? rawNodes : []
  const nodes = []
  const byId = new Map()
  let order = 0

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    if (typeof raw.id !== 'string' || raw.id === '' || byId.has(raw.id)) continue
    const kind = raw.kind === 'folder' ? 'folder' : raw.kind === 'link' ? 'link' : ''
    if (kind === '') continue

    const rawUrl = typeof raw.url === 'string' ? raw.url : ''
    const sortRaw = Number(raw.sortOrder)
    const node = {
      id: raw.id,
      parentId: typeof raw.parentId === 'string' && raw.parentId !== '' ? raw.parentId : null,
      kind,
      title:
        kind === 'folder'
          ? textOr(raw.title, '未命名文件夹')
          : textOr(raw.title, linkHost(rawUrl) || rawUrl || '未命名书签'),
      url: kind === 'link' ? rawUrl : null,
      href: kind === 'link' ? safeHttpUrl(rawUrl) : '',
      sortOrder: Number.isFinite(sortRaw) ? sortRaw : 0,
      children: [],
      _order: order,
    }
    order += 1
    nodes.push(node)
    byId.set(node.id, node)
  }

  const roots = []
  const parent = new Map(nodes.map((node) => [node.id, node.id]))
  const find = (id) => {
    let root = id
    while (parent.get(root) !== root) root = parent.get(root)
    let cursor = id
    while (parent.get(cursor) !== cursor) {
      const next = parent.get(cursor)
      parent.set(cursor, root)
      cursor = next
    }
    return root
  }

  for (const node of nodes) {
    const parentNode = node.parentId === null ? null : byId.get(node.parentId)
    if (
      !parentNode ||
      parentNode.kind !== 'folder' ||
      parentNode.id === node.id ||
      find(node.id) === find(parentNode.id)
    ) {
      roots.push(node)
      continue
    }
    parent.set(find(node.id), find(parentNode.id))
    parentNode.children.push(node)
  }

  const sortByOrder = (listToSort) =>
    listToSort.sort((a, b) => a.sortOrder - b.sortOrder || a._order - b._order)
  for (const node of nodes) sortByOrder(node.children)
  sortByOrder(roots)
  for (const node of nodes) delete node._order
  return roots
}

/**
 * 把本地书签树的只读结果整理成同样的树结构，仅用于展示。
 */
export function buildLocalTree(rawTree) {
  const list = Array.isArray(rawTree) ? rawTree : []
  const wrapper = list[0]
  const top =
    wrapper && typeof wrapper === 'object' && Array.isArray(wrapper.children)
      ? wrapper.children
      : list
  const seen = new Set()

  const normalize = (raw) => {
    if (!raw || typeof raw !== 'object') return null
    const rawId = raw.id
    const id =
      typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : ''
    if (id === '' || seen.has(id)) return null
    seen.add(id)

    const rawUrl = typeof raw.url === 'string' ? raw.url : ''
    const title = textOr(raw.title, '')
    if (rawUrl !== '') {
      return {
        id,
        parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
        kind: 'link',
        title: title || linkHost(rawUrl) || rawUrl || '未命名书签',
        url: rawUrl,
        href: safeHttpUrl(rawUrl),
        children: [],
      }
    }

    const children = []
    if (Array.isArray(raw.children)) {
      for (const child of raw.children) {
        const normalized = normalize(child)
        if (normalized) children.push(normalized)
      }
    }
    return {
      id,
      parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
      kind: 'folder',
      title: title || '未命名文件夹',
      url: null,
      href: '',
      children,
    }
  }

  const result = []
  for (const raw of top) {
    const normalized = normalize(raw)
    if (normalized) result.push(normalized)
  }
  return result
}

export function countLinks(nodes) {
  const stack = Array.isArray(nodes) ? [...nodes] : []
  const seen = new Set()
  let count = 0
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    if (node.kind === 'link') count += 1
    if (Array.isArray(node.children)) {
      for (const child of node.children) stack.push(child)
    }
  }
  return count
}

/**
 * 按关键词过滤书签树，保留匹配节点的祖先；文件夹标题命中时保留全部子项。
 * 返回的 matches 是关键词命中项数量（文件夹或链接）。
 */
export function filterBookmarkTree(nodes, query) {
  const list = Array.isArray(nodes) ? nodes : []
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (needle === '') return { nodes: list, matches: 0 }

  let matches = 0
  const seen = new Set()

  const visit = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return null
    seen.add(node)

    if (node.kind === 'link') {
      const title = typeof node.title === 'string' ? node.title.toLowerCase() : ''
      const url = typeof node.url === 'string' ? node.url.toLowerCase() : ''
      if (title.includes(needle) || url.includes(needle)) {
        matches += 1
        return node
      }
      return null
    }

    const children = Array.isArray(node.children) ? node.children : []
    const keptChildren = []
    for (const child of children) {
      const kept = visit(child)
      if (kept) keptChildren.push(kept)
    }

    const title = typeof node.title === 'string' ? node.title.toLowerCase() : ''
    if (title.includes(needle)) {
      matches += 1
      return { ...node, children }
    }
    if (keptChildren.length > 0) {
      return { ...node, children: keptChildren }
    }
    return null
  }

  const keptRoots = []
  for (const node of list) {
    const kept = visit(node)
    if (kept) keptRoots.push(kept)
  }
  return { nodes: keptRoots, matches }
}

/* ------------------------------------------------------------------ */
/* 本地书签源：把 Chrome 本地书签树转成服务端 ImportNode[]（只读转换）      */
/* ------------------------------------------------------------------ */

export const IMPORT_MAX_DEPTH = 30
export const IMPORT_MAX_NODES = 5000

/** Chrome 各语言「书签栏」默认名称（与 worker/bookmarks-import.js 保持一致）。 */
const BOOKMARKS_BAR_TITLES = new Set([
  '书签栏',
  '書籤列',
  '書籤工具列',
  'bookmarks bar',
  'bookmarks toolbar',
  'favorites bar',
  'favourites bar',
])

function isBookmarksBarFolder(node) {
  if (!node || typeof node !== 'object') return false
  if (node.id === '1' || node.id === 1) return true
  if (node.folderType === 'bookmarks-bar') return true
  if (typeof node.title !== 'string') return false
  const title = node.title.trim()
  if (title === '') return false
  return BOOKMARKS_BAR_TITLES.has(title.toLowerCase())
}

/**
 * 把 `chrome.bookmarks.getTree()` 的只读结果转成服务端 `POST /api/client/bookmarks/sync` 的
 * ImportNode[]：`{ kind: 'folder', title, children } | { kind: 'link', title, url }`。
 *
 * - 根节点（Chrome 的 id 0 容器）不作为文件夹上传：取它的 children 作为顶层候选；
 * - 顶层「书签栏」文件夹（id 1 / folderType / 常见标题）只作为包装层去掉，children 直接成为顶层；
 * - 其他顶层文件夹（如「其他书签」）保留为普通文件夹；
 * - 只保留 http/https 链接（其他协议跳过），顺序与 Chrome 返回一致；
 * - 深度与节点数上限与服务端导入校验一致（30 / 5000），超出部分跳过；
 * - 不修改任何本地书签，只做纯转换。
 */
export function buildImportTree(rawTree) {
  const list = Array.isArray(rawTree) ? rawTree : []
  let topNodes = list
  if (list.length === 1) {
    const root = list[0]
    if (root && typeof root === 'object' && Array.isArray(root.children)) {
      topNodes = root.children
    }
  }

  let nodeCount = 0

  function convert(raw, depth, out) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    if (nodeCount >= IMPORT_MAX_NODES || depth > IMPORT_MAX_DEPTH) return

    const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : ''
    if (rawUrl !== '') {
      if (safeHttpUrl(rawUrl) === '') return
      const title =
        typeof raw.title === 'string' && raw.title.trim() !== ''
          ? raw.title.trim()
          : linkHost(rawUrl) || rawUrl || '未命名书签'
      nodeCount += 1
      out.push({ kind: 'link', title, url: rawUrl })
      return
    }

    const title =
      typeof raw.title === 'string' && raw.title.trim() !== ''
        ? raw.title.trim()
        : '未命名文件夹'
    const children = Array.isArray(raw.children) ? raw.children : []
    const folder = { kind: 'folder', title, children: [] }
    nodeCount += 1
    out.push(folder)
    for (const child of children) convert(child, depth + 1, folder.children)
  }

  const result = []
  for (const node of topNodes) {
    if (!node || typeof node !== 'object') continue
    if (isBookmarksBarFolder(node)) {
      if (Array.isArray(node.children)) {
        for (const child of node.children) convert(child, 1, result)
      }
      continue
    }
    convert(node, 1, result)
  }
  return result
}
