/**
 * 云端书签导入：服务端解析 Chrome 导出的 Netscape 书签 HTML，以及扩展上传的书签树 JSON。
 *
 * 只产出内存树，不直接接触任何本机 Chrome 书签。
 *
 * Netscape 格式结构：
 *   <DL><p>
 *     <DT><H3>文件夹</H3>
 *     <DL><p>
 *       <DT><A HREF="https://...">标题</A>
 *     </DL><p>
 *     <DT><A HREF="https://...">标题</A>
 *   </DL><p>
 *
 * 防护：
 *   - 深度 > 30 截断（该项及其子树不导入，逐项计入 skipped）；
 *   - 节点总数上限 5000（超出部分逐项计入 skipped）；
 *   - 只保留 http/https 链接，其他协议计入 skipped；
 *   - 用标签扫描 + 栈，不递归解析 HTML，避免恶意嵌套导致爆栈；
 *   - Chrome 导出文件最外层的「书签栏」文件夹（PERSONAL_TOOLBAR_FOLDER="true" 或同名标题）
 *     只作为包装层被去掉，其内容直接作为导入后的顶层节点，不计入文件夹数量。
 */

import {
  MAX_TITLE_LENGTH,
  cleanInlineText,
  rawHostnameFromUrl,
  truncateText,
} from './validate.js'

export const MAX_IMPORT_DEPTH = 30
export const MAX_IMPORT_NODES = 5000
export const MAX_IMPORT_BODY_BYTES = 2 * 1024 * 1024

const DEFAULT_FOLDER_TITLE = '未命名文件夹'

/**
 * Chrome 浏览器默认的「书签栏」根文件夹：导出 HTML 中全部书签通常都在这个一级目录下。
 * 云端书签的根就是全部书签，因此导入时去掉这层包装、直接导入其中的内容。
 * 识别依据：PERSONAL_TOOLBAR_FOLDER="true" 标记，或一级标题为各语言常见的「书签栏」名称。
 */
const BOOKMARKS_BAR_TITLES = new Set([
  '书签栏',
  '書籤列',
  '書籤工具列',
  'bookmarks bar',
  'bookmarks toolbar',
  'favorites bar',
  'favourites bar',
])

function isBookmarksBarFolder(attrs, cleanedTitle) {
  const marker = parseAttribute(attrs, 'personal_toolbar_folder')
  if (marker !== null && marker.trim().toLowerCase() === 'true') return true
  return BOOKMARKS_BAR_TITLES.has(cleanedTitle.toLowerCase())
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

/** 解码 HTML 实体：&amp; &lt; &gt; &quot; &#39;、其他命名实体与十进制/十六进制数字实体。 */
export function decodeEntities(value) {
  if (typeof value !== 'string' || !value.includes('&')) return value
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X'
      const codePoint = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return whole
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return whole
      try {
        return String.fromCodePoint(codePoint)
      } catch {
        return whole
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()]
    return named === undefined ? whole : named
  })
}

function stripTags(value) {
  return String(value).replace(/<[^>]*>/g, ' ')
}

function normalizeImportUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  return trimmed
}

function folderTitleFrom(cleaned) {
  return truncateText(cleaned === '' ? DEFAULT_FOLDER_TITLE : cleaned, MAX_TITLE_LENGTH)
}

function linkTitleFrom(cleaned, url) {
  if (cleaned !== '') return truncateText(cleaned, MAX_TITLE_LENGTH)
  // 标题缺失时用 URL 主机名（与新建接口默认标题规则一致）
  const host = rawHostnameFromUrl(url)
  return truncateText(host !== '' ? host : url, MAX_TITLE_LENGTH)
}

/** 匹配开始/结束标签；属性值里允许出现 `>`（只在引号内）。 */
const TAG_PATTERN = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g

function parseAttribute(attrs, name) {
  if (!attrs) return null
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'<>]+))`,
    'i',
  )
  const match = pattern.exec(attrs)
  if (!match) return null
  return match[1] ?? match[2] ?? match[3] ?? ''
}

/**
 * 读取当前标签（H3/A）与对应结束标签之间的原始文本，并把扫描位置推进到结束标签之后。
 * 找不到结束标签时取剩余内容并结束扫描。
 */
function readTagText(html, tagName) {
  const closingPattern = new RegExp(`</${tagName}\\s*>`, 'ig')
  closingPattern.lastIndex = TAG_PATTERN.lastIndex
  const closing = closingPattern.exec(html)
  if (!closing) {
    const rest = html.slice(TAG_PATTERN.lastIndex)
    TAG_PATTERN.lastIndex = html.length
    return rest
  }
  const text = html.slice(TAG_PATTERN.lastIndex, closing.index)
  TAG_PATTERN.lastIndex = closingPattern.lastIndex
  return text
}

/**
 * 解析 Chrome 导出的 Netscape 书签 HTML。
 * @returns {{ items: Array<object>, skipped: number }} items 为顶层 ImportNode 数组
 */
export function parseNetscapeBookmarks(html) {
  // 去掉 HTML 注释，避免注释里的伪标签被当成书签内容。
  const source = (typeof html === 'string' ? html : '').replace(/<!--[\s\S]*?-->/g, ' ')
  const root = []
  // 栈帧：children 为当前容器子节点数组，depth 为容器深度（0 = 根，子项深度 = depth + 1）
  const stack = [{ children: root, depth: 0, dropped: false }]
  let pending = null
  let nodeCount = 0
  let skipped = 0

  const current = () => stack[stack.length - 1]

  TAG_PATTERN.lastIndex = 0
  let match

  while ((match = TAG_PATTERN.exec(source)) !== null) {
    const isClosing = match[1] === '/'
    const name = match[2].toUpperCase()
    const attrs = match[3] || ''

    if (name === 'DL') {
      if (!isClosing) {
        if (pending !== null) {
          stack.push({ children: pending.children, depth: pending.depth, dropped: pending.dropped })
          pending = null
        } else {
          // 没有前置 H3 的 DL（导出文件的根层、或缺失文件夹标题的分组）：沿用当前容器
          const frame = current()
          stack.push({ children: frame.children, depth: frame.depth, dropped: frame.dropped })
        }
      } else {
        pending = null
        if (stack.length > 1) stack.pop()
      }
      continue
    }

    if (name === 'H3') {
      if (isClosing) continue
      const rawTitle = readTagText(source, 'H3')
      const frame = current()
      const itemDepth = frame.depth + 1

      if (frame.dropped || itemDepth > MAX_IMPORT_DEPTH || nodeCount >= MAX_IMPORT_NODES) {
        skipped += 1
        pending = { children: null, depth: itemDepth, dropped: true }
        continue
      }

      const cleaned = cleanInlineText(decodeEntities(stripTags(rawTitle)))
      const folder = { kind: 'folder', title: folderTitleFrom(cleaned), children: [] }

      // Chrome 导出 HTML 最外层通常有一个「书签栏」文件夹包住全部书签：
      // 这一层去掉，把它里面的书签/文件夹直接放到导入结果的最顶层。
      if (frame.depth === 0 && isBookmarksBarFolder(attrs, cleaned)) {
        pending = { children: frame.children, depth: frame.depth, dropped: frame.dropped }
        continue
      }

      frame.children.push(folder)
      nodeCount += 1
      pending = { children: folder.children, depth: itemDepth, dropped: false }
      continue
    }

    if (name === 'A') {
      if (isClosing) continue
      const rawText = readTagText(source, 'A')
      const frame = current()
      const itemDepth = frame.depth + 1
      const hrefRaw = parseAttribute(attrs, 'href')
      const url = hrefRaw === null ? null : normalizeImportUrl(decodeEntities(hrefRaw))

      if (
        frame.dropped ||
        itemDepth > MAX_IMPORT_DEPTH ||
        nodeCount >= MAX_IMPORT_NODES ||
        url === null
      ) {
        skipped += 1
        continue
      }

      const cleaned = cleanInlineText(decodeEntities(stripTags(rawText)))
      frame.children.push({ kind: 'link', title: linkTitleFrom(cleaned, url), url })
      nodeCount += 1
      continue
    }
  }

  return { items: root, skipped }
}

/**
 * 校验并规范化扩展上传的书签树（ImportNode[]）。
 * 每项：{ kind:"folder", title, children: ImportNode[] } 或 { kind:"link", title, url }。
 * 丢弃非法项/非 http(s) 链接/超深/超量节点，逐项计入 skipped。
 */
export function normalizeImportTree(tree) {
  const root = []
  let nodeCount = 0
  let skipped = 0

  // 迭代统计子树节点数（不递归，恶意超深树也安全）
  function countSubtree(raw) {
    if (raw === null || typeof raw !== 'object') return 1
    let count = 0
    const pending = [raw]
    while (pending.length > 0) {
      const item = pending.pop()
      if (item === null || typeof item !== 'object') {
        count += 1
        continue
      }
      count += 1
      if (Array.isArray(item.children)) {
        for (const child of item.children) pending.push(child)
      }
    }
    return count
  }

  // 递归深度受 MAX_IMPORT_DEPTH 限制（超限先统计整棵子树为 skipped，不再下探）
  function walk(nodes, depth, container) {
    if (!Array.isArray(nodes)) return
    for (const raw of nodes) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        skipped += 1
        continue
      }

      const kind = raw.kind
      if (kind !== 'folder' && kind !== 'link') {
        skipped += countSubtree(raw)
        continue
      }

      if (depth > MAX_IMPORT_DEPTH || nodeCount >= MAX_IMPORT_NODES) {
        skipped += countSubtree(raw)
        continue
      }

      if (kind === 'folder') {
        const rawTitle = typeof raw.title === 'string' ? raw.title : ''
        const cleaned = cleanInlineText(rawTitle)
        const folder = { kind: 'folder', title: folderTitleFrom(cleaned), children: [] }
        container.push(folder)
        nodeCount += 1
        if (Array.isArray(raw.children)) walk(raw.children, depth + 1, folder.children)
      } else {
        const url = typeof raw.url === 'string' ? normalizeImportUrl(raw.url) : null
        if (url === null) {
          skipped += countSubtree(raw)
          continue
        }
        const rawTitle = typeof raw.title === 'string' ? raw.title : ''
        const cleaned = cleanInlineText(rawTitle)
        container.push({ kind: 'link', title: linkTitleFrom(cleaned, url), url })
        nodeCount += 1
      }
    }
  }

  walk(tree, 1, root)
  return { items: root, skipped }
}
