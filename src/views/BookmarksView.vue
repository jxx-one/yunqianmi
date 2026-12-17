<script setup>
/**
 * 书签管理页：左侧云端文件夹树 + 右侧当前文件夹卡片网格。
 *
 * 全部数据来自 /api/bookmarks（见 docs/contract.md 3.2）：
 * - 新建 / 编辑 / 删除 / 移动 / 排序 / 导入都只写云端，不读写本机 Chrome 书签；
 * - 拖拽排序与拖到左侧文件夹只是 /api/bookmarks/move 的入口，卡片菜单里的
 *   「移动到…」「上移 / 下移」是触屏与键盘的兜底；
 * - 401 统一清登录态并跳回登录页，其余错误保留当前数据并提示重试。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CircleCheckFilled,
  Close,
  Collection,
  Delete,
  EditPen,
  Folder,
  FolderAdd,
  FolderOpened,
  InfoFilled,
  Link,
  Loading,
  MoreFilled,
  Plus,
  Rank,
  Refresh,
  Search,
  Upload,
  Warning,
  WarningFilled,
} from '@element-plus/icons-vue'
import {
  createBookmark,
  deleteBookmark,
  importBookmarks,
  listBookmarks,
  moveBookmark,
  reorderBookmarks,
  updateBookmark,
} from '../api/client.js'
import { useAuth } from '../composables/useAuth.js'

/* ----------------------------- 常量与纯函数 ----------------------------- */

/** 虚拟根节点：树的「全部书签」与拖拽落点都用它，不能与真实 UUID 冲突。 */
const ROOT_KEY = '__root__'
/** 文件夹嵌套与祖先链深度上限，防止脏数据成环导致死循环。 */
const MAX_DEPTH = 200
/** 非 http/https 协议（含 javascript: 等）一律不允许作为书签网址。 */
const BLOCKED_PROTOCOL =
  /^(javascript|data|file|vbscript|blob|about|chrome|chrome-extension|edge|mailto|tel|sms|ftp|ftps|ws|wss):/i
/** 批量删除的并发上限：各根节点互不包含，限流并发避免一次打满请求。 */
const BATCH_DELETE_CONCURRENCY = 4

function sortOrderOf(node) {
  const value = Number(node?.sortOrder)
  return Number.isFinite(value) ? value : 0
}

function compareNodes(a, b) {
  const diff = sortOrderOf(a) - sortOrderOf(b)
  return diff !== 0 ? diff : String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
}

/** 把接口返回的平铺节点归一化（兼容数组与 { nodes } 两种包装）。 */
function normalizeNodes(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.nodes)
      ? payload.nodes
      : []
  return list
    .filter(
      (node) =>
        node && typeof node.id === 'string' && (node.kind === 'folder' || node.kind === 'link'),
    )
    .map((node) => ({
      ...node,
      parentId: node.parentId == null || node.parentId === '' ? null : String(node.parentId),
      title: typeof node.title === 'string' ? node.title : '',
      url: typeof node.url === 'string' && node.url ? node.url : null,
      sortOrder: sortOrderOf(node),
    }))
}

/** 按 parentId 分组，组内按 sortOrder、id 升序。 */
function groupChildren(nodes) {
  const groups = new Map()
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node.id !== 'string') continue
    const parentId = node.parentId == null || node.parentId === '' ? null : node.parentId
    const siblings = groups.get(parentId)
    if (siblings) siblings.push(node)
    else groups.set(parentId, [node])
  }
  for (const [parentId, siblings] of groups) {
    groups.set(parentId, [...siblings].sort(compareNodes))
  }
  return groups
}

function indexNodes(nodes) {
  const index = new Map()
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node && typeof node.id === 'string') index.set(node.id, node)
  }
  return index
}

/** 由分组构建文件夹树（只含 folder 节点，带 childCount 与 children）。 */
function buildFolderTree(groups) {
  const seen = new Set()
  function walk(parentId, depth) {
    if (depth > MAX_DEPTH) return []
    const children = groups.get(parentId) || []
    const result = []
    for (const child of children) {
      if (child.kind !== 'folder' || seen.has(child.id)) continue
      seen.add(child.id)
      result.push({
        ...child,
        childCount: (groups.get(child.id) || []).length,
        children: walk(child.id, depth + 1),
      })
    }
    return result
  }
  return walk(null, 0)
}

/** 把文件夹树拍平成带 depth 的列表，供左侧树与「移动到…」弹窗逐行渲染。 */
function flattenFolders(folders, depth = 0) {
  const result = []
  function walk(list, level) {
    if (level > MAX_DEPTH) return
    for (const folder of Array.isArray(list) ? list : []) {
      result.push({ ...folder, depth: level })
      walk(folder.children, level + 1)
    }
  }
  walk(folders, depth)
  return result
}

/** 当前文件夹下的子项：文件夹在前、链接在后，各自保持 sortOrder。 */
function sortFolderChildren(groups, parentId) {
  const children = groups.get(parentId ?? null) || []
  const folders = []
  const links = []
  for (const child of children) {
    if (child.kind === 'folder') folders.push(child)
    else if (child.kind === 'link') links.push(child)
  }
  return [...folders, ...links]
}

/** 某节点（通常是当前文件夹）的祖先文件夹链（从顶层到直接父级，不含自身）。 */
function ancestorFolders(folderId, index) {
  const result = []
  if (!folderId) return result
  let current = index.get(folderId) || null
  let depth = 0
  while (current && depth < MAX_DEPTH) {
    if (current.kind === 'folder') result.unshift(current)
    if (current.parentId == null) break
    current = index.get(current.parentId) || null
    depth += 1
  }
  return result
}

function folderPathLabel(folderId, index) {
  return ['全部书签', ...ancestorFolders(folderId, index).map(nodeTitle)].join(' / ')
}

/** 某节点的全部后代 id（含自身），用于递归删除、移动禁用与删除数量统计。 */
function collectSubtreeIds(startId, groups) {
  const ids = new Set()
  if (!startId) return ids
  const stack = [startId]
  let guard = 0
  while (stack.length && guard < 200000) {
    const id = stack.pop()
    if (ids.has(id)) continue
    ids.add(id)
    for (const child of groups.get(id) || []) stack.push(child.id)
    guard += 1
  }
  return ids
}

function nodeTitle(node) {
  const title = typeof node?.title === 'string' ? node.title.trim() : ''
  return (
    title ||
    (node?.kind === 'link'
      ? urlHostname(node?.url) || '未命名书签'
      : '未命名文件夹')
  )
}

function urlHostname(url) {
  try {
    return new URL(String(url || '').trim()).hostname
  } catch {
    return ''
  }
}

/**
 * 校验并归一化书签网址：http/https 才允许；没写协议默认补 https://；返回可打开的 href。
 */
function normalizeUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return { ok: false, url: '', message: '请输入书签网址' }
  if (BLOCKED_PROTOCOL.test(text)) {
    return { ok: false, url: '', message: '只支持 http:// 或 https:// 链接' }
  }
  let candidate = text
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) candidate = `https://${candidate}`
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return {
      ok: false,
      url: '',
      message: '请输入有效的网址（仅支持 http:// 或 https://）',
    }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, url: '', message: '只支持 http:// 或 https:// 链接' }
  }
  return parsed.hostname
    ? { ok: true, url: parsed.href, message: '' }
    : { ok: false, url: '', message: '请输入有效的网址（仅支持 http:// 或 https://）' }
}

/** 导入结果里的计数字段归一化（非数字 / 负数一律记 0）。 */
function toCount(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

/* ----------------------------- 页面状态 ----------------------------- */

const router = useRouter()
const { clearSession } = useAuth()

const status = ref('loading') // loading | success | error
const nodes = ref([])
const errorMessage = ref('')
const refreshError = ref('')
const refreshing = ref(false)
const selectedId = ref(null)
const searchQuery = ref('')
const movingId = ref(null)
const importing = ref(false)
const importResult = ref(null)
const importError = ref('')
const fileInputRef = ref(null)

/* 批量选择与批量删除 */
const selectedIds = ref(new Set())
const batchDeleting = ref(false)
const batchError = ref('')

/* 新建 / 编辑弹窗 */
const formVisible = ref(false)
const formSubmitting = ref(false)
const formError = ref('')
const formContext = reactive({ mode: 'create', kind: 'link', node: null })
const form = reactive({ kind: 'link', title: '', url: '' })
const formRef = ref(null)
const titleInputRef = ref(null)

/* 移动到… 弹窗 */
const moveVisible = ref(false)
const moveNode = ref(null)
const moveError = ref('')
const moveTargetId = ref(null)

/* 拖拽状态：正在拖的节点 + 拖拽来源（卡片 / 左侧文件夹树）+ 当前落点 */
const dragNodeId = ref(null)
const dragSource = ref('')
const dropTarget = ref(null)
const DEFAULT_MOVE_FLAGS = { canMoveUp: false, canMoveDown: false }
/** 本次指针按下是否发生在卡片复选框等控件上：用于阻止从复选框启动卡片拖拽。 */
let dragBlockedByControl = false

let alive = true
let requestSeq = 0

/* ----------------------------- 派生数据 ----------------------------- */

const groups = computed(() => groupChildren(nodes.value))
const nodeIndex = computed(() => indexNodes(nodes.value))
const folderTree = computed(() => buildFolderTree(groups.value))
const flattenedFolders = computed(() => flattenFolders(folderTree.value))

const totalFolderCount = computed(() => nodes.value.filter((node) => node.kind === 'folder').length)
const totalLinkCount = computed(() => nodes.value.filter((node) => node.kind === 'link').length)
const rootCount = computed(() => (groups.value.get(null) || []).length)

const currentFolder = computed(
  () => (selectedId.value && nodeIndex.value.get(selectedId.value)) || null,
)
const currentAncestors = computed(() =>
  currentFolder.value ? ancestorFolders(currentFolder.value.id, nodeIndex.value) : [],
)
const currentPathLabel = computed(() =>
  ['全部书签', ...currentAncestors.value.map((folder) => nodeTitle(folder))].join(' / '),
)
const currentChildren = computed(() => sortFolderChildren(groups.value, selectedId.value))
const currentFolderCount = computed(
  () => currentChildren.value.filter((node) => node.kind === 'folder').length,
)
const currentLinkCount = computed(() => currentChildren.value.length - currentFolderCount.value)

const query = computed(() => searchQuery.value.trim())
const hasQuery = computed(() => query.value.length > 0)

function sortByTitle(list) {
  return [...list].sort((a, b) => nodeTitle(a).localeCompare(nodeTitle(b), 'zh-CN'))
}

/** 搜索范围是「全部云端书签」：标题或网址命中（文件夹 + 链接 + 任意层级后代）。 */
const searchResults = computed(() => {
  if (!hasQuery.value) return []
  const keyword = query.value.toLowerCase()
  const matches = nodes.value.filter((node) => {
    if (nodeTitle(node).toLowerCase().includes(keyword)) return true
    return node.kind === 'link' && String(node.url || '').toLowerCase().includes(keyword)
  })
  return [
    ...sortByTitle(matches.filter((node) => node.kind === 'folder')),
    ...sortByTitle(matches.filter((node) => node.kind === 'link')),
  ]
})

const visibleNodes = computed(() => (hasQuery.value ? searchResults.value : currentChildren.value))
const rootEmpty = computed(() => status.value === 'success' && nodes.value.length === 0)

/* 批量选择派生：只作用于当前可见卡片；切换文件夹 / 搜索 / 重新加载时清空。 */
const selectedCount = computed(() => selectedIds.value.size)
const allVisibleSelected = computed(
  () =>
    visibleNodes.value.length > 0 &&
    visibleNodes.value.every((node) => selectedIds.value.has(node.id)),
)
const someVisibleSelected = computed(
  () =>
    !allVisibleSelected.value &&
    visibleNodes.value.some((node) => selectedIds.value.has(node.id)),
)
const batchSelectLabel = computed(() =>
  hasQuery.value ? '全选搜索结果' : '全选当前文件夹',
)

/** 同类型内上移 / 下移是否可用；搜索态下卡片菜单不提供排序，故标记全部禁用。 */
const moveFlagsMap = computed(() => {
  const map = new Map()
  if (hasQuery.value) return map
  for (const kind of ['folder', 'link']) {
    const sameKind = currentChildren.value.filter((node) => node.kind === kind)
    sameKind.forEach((node, index) => {
      map.set(node.id, {
        canMoveUp: index > 0,
        canMoveDown: index < sameKind.length - 1,
      })
    })
  }
  return map
})

/** 任一写操作（刷新 / 导入 / 提交表单 / 卡片忙碌 / 批量删除）进行中：统一禁用按钮并锁拖拽。 */
const busyAll = computed(
  () =>
    refreshing.value ||
    importing.value ||
    formSubmitting.value ||
    movingId.value !== null ||
    batchDeleting.value,
)
const canDragAll = computed(() => !hasQuery.value && !busyAll.value)
const canDragTree = computed(() => !busyAll.value)

const formParentLabel = computed(() => {
  if (formContext.mode === 'create') return currentPathLabel.value
  return formContext.node
    ? folderPathLabel(formContext.node.parentId, nodeIndex.value)
    : currentPathLabel.value
})

/** 移动弹窗里被禁选的文件夹：被移动文件夹自身及其全部后代（不能移入自己/子文件夹）。 */
const moveDisabledIds = computed(() => {
  const node = moveNode.value
  if (!node || node.kind !== 'folder') return []
  return Array.from(collectSubtreeIds(node.id, groups.value))
})
const moveLoading = computed(
  () => !!moveNode.value && movingId.value === moveNode.value.id,
)
const moveCanConfirm = computed(
  () =>
    !!moveNode.value &&
    !moveLoading.value &&
    moveTargetId.value !== (moveNode.value.parentId ?? null),
)

/** 左侧文件夹树在拖拽文件夹卡片时高亮的落点。 */
const dropTargetFolderId = computed(() =>
  dropTarget.value?.type === 'folder' ? dropTarget.value.targetId : null,
)

const metaText = computed(() => {
  if (hasQuery.value) return `在全部云端书签中找到 ${searchResults.value.length} 项`
  return `${currentFolder.value ? '当前文件夹' : '全部书签'}共 ${currentChildren.value.length} 项（文件夹 ${currentFolderCount.value} · 书签 ${currentLinkCount.value}）`
})

const importResultText = computed(() => {
  const result = importResult.value
  if (!result) return ''
  let text = `新增文件夹 ${result.folders} 个、链接 ${result.links} 条，跳过 ${result.skipped} 项`
  if (result.skipped > 0) text += '（不支持的协议或超出数量 / 嵌套限制）'
  return `${text}。`
})

/* ----------------------------- 401 与错误处理 ----------------------------- */

function handleUnauthorized() {
  clearSession()
  clearSelection()
  refreshing.value = false
  formVisible.value = false
  moveVisible.value = false
  router.replace({ name: 'login', query: { redirect: '/bookmarks' } }).catch(() => {})
}

function showError(error, fallback) {
  if (error?.status === 401) {
    handleUnauthorized()
    return
  }
  ElMessage.error(error?.message || fallback)
}

/* ----------------------------- 加载与刷新 ----------------------------- */

function ensureSelectionValid() {
  if (selectedId.value === null) return
  const current = nodeIndex.value.get(selectedId.value)
  if (!current || current.kind !== 'folder') selectedId.value = null
}

async function loadBookmarks({ background = false } = {}) {
  if (refreshing.value) return
  const seq = requestSeq + 1
  requestSeq = seq
  const isBackground = background && status.value === 'success'
  if (isBackground) {
    refreshing.value = true
  } else {
    status.value = 'loading'
    errorMessage.value = ''
  }
  try {
    const data = await listBookmarks()
    if (!alive || seq !== requestSeq) return
    nodes.value = normalizeNodes(data)
    // 刷新 / 重新加载成功后清空批量选择（批量删除后的重试用例由 batchError 单独维护）。
    clearSelection()
    ensureSelectionValid()
    status.value = 'success'
    errorMessage.value = ''
    refreshError.value = ''
  } catch (error) {
    if (!alive || seq !== requestSeq) return
    if (error?.status === 401) {
      handleUnauthorized()
      return
    }
    const message = error?.message || '书签数据加载失败，请稍后重试。'
    if (isBackground) {
      // 刷新失败：保留上次成功的数据，只在顶部提示条里给出重试。
      refreshError.value = message
    } else {
      errorMessage.value = message
      status.value = 'error'
    }
  } finally {
    if (alive && seq === requestSeq) refreshing.value = false
  }
}

function retryLoad() {
  if (status.value === 'loading' || busyAll.value) return
  loadBookmarks()
}

function refresh() {
  if (status.value !== 'success' || busyAll.value) return
  loadBookmarks({ background: true })
}

function reloadSilently() {
  return loadBookmarks({ background: true })
}

onMounted(() => {
  loadBookmarks()
})

onBeforeUnmount(() => {
  alive = false
})

/* ----------------------------- 批量选择 ----------------------------- */

function replaceSelection(ids) {
  selectedIds.value = new Set(ids)
}

/** 清空选择与批量失败提示：切换文件夹、搜索、刷新 / 重载时调用。 */
function clearSelection() {
  if (selectedIds.value.size) selectedIds.value = new Set()
  if (batchError.value) batchError.value = ''
}

function isNodeSelected(nodeId) {
  return selectedIds.value.has(nodeId)
}

function toggleSelection(nodeId, checked) {
  if (busyAll.value) return
  if (checked && !visibleNodes.value.some((node) => node.id === nodeId)) return
  const next = new Set(selectedIds.value)
  if (checked) next.add(nodeId)
  else next.delete(nodeId)
  selectedIds.value = next
  if (batchError.value) batchError.value = ''
}

/** 全选 / 取消全选当前可见卡片（搜索态为全部搜索结果）。 */
function toggleSelectAllVisible(checked) {
  if (busyAll.value) return
  replaceSelection(checked ? visibleNodes.value.map((node) => node.id) : [])
  if (batchError.value) batchError.value = ''
}

/** 节点被移出当前视图 / 删除后，把已选集合收敛到仍可见的卡片，避免出现隐藏选中。 */
function pruneSelectionToVisible() {
  if (!selectedIds.value.size) return
  const visibleSet = new Set(visibleNodes.value.map((node) => node.id))
  const next = new Set()
  for (const id of selectedIds.value) {
    if (visibleSet.has(id)) next.add(id)
  }
  if (next.size === selectedIds.value.size) return
  selectedIds.value = next
  if (batchError.value) batchError.value = ''
}

function dismissBatchError() {
  if (batchDeleting.value) return
  batchError.value = ''
}

// 搜索词变化会切换可见集合，清空选择避免误删当前看不到的项目。
watch(searchQuery, () => {
  clearSelection()
})

/* ----------------------------- 文件夹选择与打开 ----------------------------- */

function selectFolder(folderId) {
  if (batchDeleting.value) return
  if (folderId !== null) {
    const folder = nodeIndex.value.get(folderId)
    if (!folder || folder.kind !== 'folder') return
  }
  selectedId.value = folderId
  searchQuery.value = ''
  clearSelection()
}

function clearSearch() {
  if (batchDeleting.value) return
  searchQuery.value = ''
  clearSelection()
}

function openNode(node) {
  if (batchDeleting.value) return
  if (node.kind === 'folder') {
    selectFolder(node.id)
    return
  }
  const target = normalizeUrl(node.url || '')
  if (!target.ok) {
    ElMessage.warning('该链接地址不受支持，无法打开。')
    return
  }
  window.open(target.url, '_blank', 'noopener,noreferrer')
}

/* ----------------------------- 新建 / 编辑 ----------------------------- */

function openCreateDialog(kind) {
  if (busyAll.value) return
  formContext.mode = 'create'
  formContext.kind = kind === 'folder' ? 'folder' : 'link'
  formContext.node = null
  formError.value = ''
  formVisible.value = true
}

function openEditDialog(node) {
  if (busyAll.value) return
  formContext.mode = 'edit'
  formContext.kind = node.kind
  formContext.node = node
  formError.value = ''
  formVisible.value = true
}

const isEditMode = computed(() => formContext.mode === 'edit')
const formIsFolder = computed(() => form.kind === 'folder')
const formKindIcon = computed(() => (formIsFolder.value ? Folder : Link))
const formKindLabel = computed(() => (formIsFolder.value ? '文件夹' : '书签'))
const formDialogTitle = computed(
  () => `${isEditMode.value ? '编辑' : '新建'}${formKindLabel.value}`,
)
const formTitleLabel = computed(() => (formIsFolder.value ? '文件夹名称' : '标题'))
const formTitlePlaceholder = computed(() => {
  if (formIsFolder.value) return '例如：工作书签'
  return isEditMode.value ? '请输入书签标题' : '留空则使用网址主机名'
})
const formSubmitLabel = computed(() => {
  if (isEditMode.value) return '保存修改'
  return formIsFolder.value ? '新建文件夹' : '新建书签'
})

const formDialogVisible = computed({
  get: () => formVisible.value,
  set: (value) => {
    if (!value && formSubmitting.value) return
    formVisible.value = value
  },
})

function validateFormTitle(_rule, value, callback) {
  const title = String(value ?? '').trim()
  if (!title && (isEditMode.value || formIsFolder.value)) {
    callback(new Error(formIsFolder.value ? '请输入文件夹名称' : '请输入书签标题'))
    return
  }
  if (title.length > 200) {
    callback(new Error('标题不能超过 200 个字符'))
    return
  }
  callback()
}

function validateFormUrl(_rule, value, callback) {
  if (formIsFolder.value) {
    callback()
    return
  }
  const result = normalizeUrl(value)
  if (!result.ok) {
    callback(new Error(result.message || '请输入有效的网址'))
    return
  }
  callback()
}

const formRules = computed(() => ({
  title: [{ validator: validateFormTitle, trigger: 'blur' }],
  url: formIsFolder.value ? [] : [{ validator: validateFormUrl, trigger: 'blur' }],
}))

function clearFormValidation() {
  nextTick(() => {
    formRef.value?.clearValidate()
  })
}

/** 弹窗打开时把当前上下文（新建的位置 / 编辑的节点）回填进表单。 */
function syncForm() {
  const node = formContext.mode === 'edit' && formContext.node ? formContext.node : null
  if (node) {
    form.kind = node.kind === 'folder' ? 'folder' : 'link'
    form.title = typeof node.title === 'string' ? node.title : ''
    form.url = form.kind === 'link' && typeof node.url === 'string' ? node.url : ''
  } else {
    form.kind = formContext.kind === 'folder' ? 'folder' : 'link'
    form.title = ''
    form.url = ''
  }
  clearFormValidation()
}

function handleKindChange() {
  if (form.kind !== 'link') form.url = ''
  clearFormValidation()
}

function closeForm() {
  if (formSubmitting.value) return
  formVisible.value = false
}

function focusFormTitle() {
  clearFormValidation()
  nextTick(() => {
    titleInputRef.value?.focus?.()
  })
}

/** 表单校验通过后提交：新建走 createBookmark，编辑走 updateBookmark。 */
async function submitForm() {
  if (formSubmitting.value || !formRef.value) return
  const valid = await formRef.value.validate().catch(() => false)
  if (!valid) return

  let title = form.title.trim()
  let url = ''
  if (form.kind === 'link') {
    const normalized = normalizeUrl(form.url)
    if (!normalized.ok) return
    url = normalized.url
    if (!title) title = (urlHostname(url) || '未命名书签').slice(0, 200)
  }
  if (!title) return
  await saveBookmarkForm({ kind: form.kind, title, url })
}

async function saveBookmarkForm(payload) {
  if (formSubmitting.value) return
  formError.value = ''
  formSubmitting.value = true
  const editing = formContext.mode === 'edit' && formContext.node ? formContext.node : null
  try {
    let message = ''
    if (editing) {
      const changes = { title: payload.title }
      if (payload.kind === 'link') changes.url = payload.url
      const data = await updateBookmark(editing.id, changes)
      const updated = data?.node ? normalizeNodes({ nodes: [data.node] })[0] : null
      if (updated) {
        nodes.value = nodes.value.map((node) => (node.id === updated.id ? updated : node))
      } else {
        await reloadSilently()
      }
      message =
        payload.kind === 'folder'
          ? `已保存文件夹「${payload.title}」`
          : `已保存书签「${payload.title}」`
    } else {
      const input = { parentId: selectedId.value ?? null, kind: payload.kind, title: payload.title }
      if (payload.kind === 'link') input.url = payload.url
      const data = await createBookmark(input)
      const created = data?.node ? normalizeNodes({ nodes: [data.node] })[0] : null
      if (created) nodes.value = [...nodes.value, created]
      else await reloadSilently()
      message =
        payload.kind === 'folder'
          ? `已新建文件夹「${payload.title}」`
          : `已新建书签「${payload.title}」`
    }
    formVisible.value = false
    if (hasQuery.value) searchQuery.value = ''
    ensureSelectionValid()
    ElMessage.success(message)
  } catch (error) {
    if (error?.status === 401) {
      handleUnauthorized()
      return
    }
    // 保存失败时不关弹窗，把错误留在表单顶部，便于修改后重试。
    formError.value = error?.message || '保存失败，请稍后再试。'
  } finally {
    formSubmitting.value = false
  }
}

watch(formVisible, (visible) => {
  if (visible) syncForm()
})

onMounted(() => {
  if (formVisible.value) syncForm()
})

/* ----------------------------- 删除 ----------------------------- */

function countSubtree(node, ids) {
  let folders = 0
  let links = 0
  for (const id of ids) {
    if (id === node.id) continue
    const item = nodeIndex.value.get(id)
    if (!item) continue
    if (item.kind === 'folder') folders += 1
    else links += 1
  }
  return { folders, links, total: ids.size - 1 }
}

async function requestDelete(node) {
  if (busyAll.value) return
  const ids = collectSubtreeIds(node.id, groups.value)
  let confirmText
  if (node.kind === 'folder') {
    const counts = countSubtree(node, ids)
    confirmText =
      counts.total > 0
        ? `将删除文件夹「${nodeTitle(node)}」及其全部子项：${counts.folders} 个子文件夹、${counts.links} 个书签，共 ${counts.total} 项。删除后不可恢复。`
        : `将删除空文件夹「${nodeTitle(node)}」。删除后不可恢复。`
  } else {
    confirmText = `将删除书签「${nodeTitle(node)}」。删除后不可恢复。`
  }

  try {
    await ElMessageBox.confirm(
      confirmText,
      node.kind === 'folder' ? '删除文件夹' : '删除书签',
      {
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        type: 'warning',
      },
    )
  } catch {
    return
  }
  if (busyAll.value) return

  movingId.value = node.id
  try {
    await deleteBookmark(node.id)
    const removed = removeSubtreeNodesLocally([node.id])
    pruneSelectionToVisible()
    ElMessage.success(
      node.kind === 'folder' && removed.size > 1
        ? `已删除文件夹及 ${removed.size - 1} 个子项`
        : node.kind === 'folder'
          ? '已删除文件夹'
          : '已删除书签',
    )
  } catch (error) {
    showError(error, '删除失败，请稍后再试。')
  } finally {
    movingId.value = null
  }
}

/* ----------------------------- 批量删除 ----------------------------- */

/** 统计 id 集合中实际存在的文件夹 / 书签数量（忽略已不存在的 id）。 */
function countNodesByIds(ids) {
  let folders = 0
  let links = 0
  for (const id of ids) {
    const node = nodeIndex.value.get(id)
    if (!node) continue
    if (node.kind === 'folder') folders += 1
    else links += 1
  }
  return { folders, links, total: folders + links }
}

function describeNodeCounts(folders, links) {
  const parts = []
  if (folders > 0) parts.push(`文件夹 ${folders} 个`)
  if (links > 0) parts.push(`书签 ${links} 条`)
  return parts.join('、')
}

/**
 * 批量删除去重：若同时选中文件夹及其后代，只保留最上层节点。
 * 后端 DELETE /api/bookmarks/:id 会递归删除后代：重复请求后代既多余，还可能因已被删除而报错。
 */
function resolveBatchDeleteRoots(selected) {
  const chosen = selected instanceof Set ? selected : new Set(selected)
  const ordered = []
  const seen = new Set()
  for (const node of visibleNodes.value) {
    if (chosen.has(node.id) && !seen.has(node.id)) {
      seen.add(node.id)
      ordered.push(node)
    }
  }
  // 防御：正常选择都来自当前可见卡片；若集合里混入不可见节点，也按索引去重纳入。
  for (const id of chosen) {
    if (seen.has(id)) continue
    const node = nodeIndex.value.get(id)
    if (!node) continue
    seen.add(id)
    ordered.push(node)
  }

  return ordered.filter((node) => {
    let parentId = node.parentId ?? null
    let guard = 0
    const visited = new Set([node.id])
    while (parentId && guard < MAX_DEPTH && !visited.has(parentId)) {
      if (chosen.has(parentId)) return false // 祖先文件夹也在选中集合中，会随祖先一并删除
      const parent = nodeIndex.value.get(parentId)
      if (!parent) break
      visited.add(parentId)
      parentId = parent.parentId ?? null
      guard += 1
    }
    return true
  })
}

/** 计算本次批量删除的确认与结果文案所需计数（影响范围含文件夹的未选中后代）。 */
function summarizeBatchDelete(roots, selected) {
  const selectedStats = countNodesByIds(selected)
  const affectedIds = new Set()
  for (const root of roots) {
    for (const id of collectSubtreeIds(root.id, groups.value)) affectedIds.add(id)
  }
  const affectedStats = countNodesByIds(affectedIds)
  const rootStats = countNodesByIds(new Set(roots.map((node) => node.id)))
  return {
    selectedCount: selectedStats.total,
    selectedFolders: selectedStats.folders,
    selectedLinks: selectedStats.links,
    rootCount: roots.length,
    rootFolders: rootStats.folders,
    rootLinks: rootStats.links,
    affectedTotal: affectedStats.total,
    affectedFolders: affectedStats.folders,
    affectedLinks: affectedStats.links,
    redundantSelected: Math.max(0, selectedStats.total - roots.length),
  }
}

function buildBatchDeleteConfirmText(stats) {
  if (stats.affectedFolders === 0) {
    return `已选择 ${stats.selectedCount} 项书签，确认批量删除吗？删除后不可恢复。`
  }
  const parts = [
    `已选择 ${stats.selectedCount} 项（${describeNodeCounts(stats.selectedFolders, stats.selectedLinks)}）`,
  ]
  if (stats.redundantSelected > 0) {
    parts.push(
      `其中 ${stats.redundantSelected} 项位于所选文件夹内，会随文件夹一并删除，无需重复请求`,
    )
  }
  return (
    `${parts.join('；')}。去重后实际执行 ${stats.rootCount} 次删除（${describeNodeCounts(stats.rootFolders, stats.rootLinks)}）；` +
    `删除文件夹会连同其全部子项一起递归删除，共影响 ${stats.affectedTotal} 项（${describeNodeCounts(stats.affectedFolders, stats.affectedLinks)}）。` +
    '删除后不可恢复。'
  )
}

function batchSuccessMessage(stats) {
  if (stats.affectedFolders === 0) return `已删除 ${stats.affectedLinks} 条书签`
  return `已删除 ${stats.affectedTotal} 项（${describeNodeCounts(stats.affectedFolders, stats.affectedLinks)}）`
}

/**
 * 从本地 nodes 移除若干根节点及其整棵子树（删除成功后的即时反馈，随后仍会刷新列表校准）。
 * 若当前所在文件夹被删除，则回退到该根节点的父级；同时把已删节点移出选择集合。
 */
function removeSubtreeNodesLocally(rootIds) {
  const list = (Array.isArray(rootIds) ? rootIds : [rootIds]).filter(
    (id) => typeof id === 'string' && id,
  )
  const removed = new Set()
  for (const rootId of list) {
    for (const id of collectSubtreeIds(rootId, groups.value)) removed.add(id)
  }
  if (!removed.size) return removed

  if (selectedId.value && removed.has(selectedId.value)) {
    let fallbackParentId = null
    for (const rootId of list) {
      if (collectSubtreeIds(rootId, groups.value).has(selectedId.value)) {
        fallbackParentId = nodeIndex.value.get(rootId)?.parentId ?? null
        break
      }
    }
    selectedId.value = fallbackParentId
  }

  nodes.value = nodes.value.filter((node) => !removed.has(node.id))

  if (selectedIds.value.size) {
    const next = new Set()
    for (const id of selectedIds.value) {
      if (!removed.has(id)) next.add(id)
    }
    if (next.size !== selectedIds.value.size) {
      selectedIds.value = next
      if (batchError.value) batchError.value = ''
    }
  }
  ensureSelectionValid()
  return removed
}

async function requestBatchDelete() {
  if (busyAll.value || batchDeleting.value) return
  const snapshot = new Set([...selectedIds.value].filter((id) => nodeIndex.value.has(id)))
  if (!snapshot.size) {
    clearSelection()
    return
  }
  const roots = resolveBatchDeleteRoots(snapshot)
  if (!roots.length) {
    clearSelection()
    return
  }
  const stats = summarizeBatchDelete(roots, snapshot)

  try {
    await ElMessageBox.confirm(buildBatchDeleteConfirmText(stats), '批量删除', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning',
    })
  } catch {
    return
  }
  if (busyAll.value || !alive) return

  batchError.value = ''
  batchDeleting.value = true
  const succeeded = []
  const failed = []
  let unauthorized = false
  try {
    // 各根节点子树互不包含（已去重），因此可安全并发；固定并发上限避免一次打满请求。
    let cursor = 0
    async function deleteNext() {
      while (!unauthorized) {
        const index = cursor
        cursor += 1
        if (index >= roots.length) return
        const node = roots[index]
        try {
          await deleteBookmark(node.id)
          succeeded.push(node)
        } catch (error) {
          // 节点已不存在（例如被其他窗口删除）等价于删除目标已达成，避免重试一直卡在 404。
          if (error?.status === 404) {
            succeeded.push(node)
            continue
          }
          if (error?.status === 401) {
            unauthorized = true
            return
          }
          failed.push(node)
        }
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(BATCH_DELETE_CONCURRENCY, roots.length) },
        () => deleteNext(),
      ),
    )
    if (!alive) return
    if (unauthorized) {
      handleUnauthorized()
      return
    }

    // 失败根节点及其已选后代：这些项目需要保留选中，供「重试失败项」继续删除。
    const failedAffected = new Set()
    for (const node of failed) {
      for (const id of collectSubtreeIds(node.id, groups.value)) failedAffected.add(id)
    }
    const failedSelectedIds = [...snapshot].filter((id) => failedAffected.has(id))
    const succeededSelectedCount = snapshot.size - failedSelectedIds.length

    // 请求全部结束后再统一更新本地列表，避免删除过程中卡片跳动。
    removeSubtreeNodesLocally(succeeded.map((node) => node.id))

    if (!failed.length) {
      clearSelection()
      ElMessage.success(batchSuccessMessage(stats))
      await loadBookmarks({ background: true })
      return
    }

    selectedIds.value = new Set(failedSelectedIds.filter((id) => nodeIndex.value.has(id)))
    batchError.value =
      succeededSelectedCount > 0
        ? `所选项目中已删除 ${succeededSelectedCount} 项，${failedSelectedIds.length} 项删除失败；失败项已保留选中，可点击「重试失败项」再次尝试。`
        : `${failedSelectedIds.length} 项删除失败；失败项已保留选中，可点击「重试失败项」再次尝试。`
    ElMessage.error(
      succeededSelectedCount > 0
        ? `批量删除部分失败：已删除 ${succeededSelectedCount} 项，${failedSelectedIds.length} 项未删除`
        : `批量删除失败：${failedSelectedIds.length} 项未删除`,
    )
  } finally {
    batchDeleting.value = false
  }
}

/* ----------------------------- 移动与排序 ----------------------------- */

/** 菜单里的「上移 / 下移」：同类型内交换，然后把完整子项顺序交给 reorder。 */
async function moveWithinFolder(node, direction) {
  if (busyAll.value || hasQuery.value) return
  const siblings = currentChildren.value
  const sameKind = siblings.filter((item) => item.kind === node.kind)
  const index = sameKind.findIndex((item) => item.id === node.id)
  if (index < 0) return
  const targetIndex = direction === 'up' ? index - 1 : index + 1
  if (targetIndex < 0 || targetIndex >= sameKind.length) return

  const reordered = sameKind.slice()
  const [moved] = reordered.splice(index, 1)
  reordered.splice(targetIndex, 0, moved)
  const others =
    node.kind === 'folder'
      ? siblings.filter((item) => item.kind === 'link')
      : siblings.filter((item) => item.kind === 'folder')
  const orderedIds = (
    node.kind === 'folder' ? [...reordered, ...others] : [...others, ...reordered]
  ).map((item) => item.id)

  movingId.value = node.id
  try {
    const data = await reorderBookmarks(selectedId.value ?? null, orderedIds)
    if (data?.nodes) nodes.value = normalizeNodes(data)
    else await reloadSilently()
    ensureSelectionValid()
    pruneSelectionToVisible()
    ElMessage.success(direction === 'up' ? '已上移' : '已下移')
  } catch (error) {
    showError(error, '调整顺序失败，请稍后再试。')
  } finally {
    movingId.value = null
  }
}

/** 拖拽 / 移动到… 的公共落点：调用 /api/bookmarks/move 后从响应替换整棵节点。 */
async function moveTo(node, parentId, index, successMessage) {
  if (busyAll.value) return
  movingId.value = node.id
  try {
    const data = await moveBookmark(node.id, parentId, index)
    if (data?.nodes) nodes.value = normalizeNodes(data)
    else await reloadSilently()
    ensureSelectionValid()
    pruneSelectionToVisible()
    ElMessage.success(successMessage)
  } catch (error) {
    showError(error, '移动失败，请稍后再试。')
  } finally {
    movingId.value = null
  }
}

function openMoveDialog(node) {
  if (busyAll.value) return
  moveNode.value = node
  moveError.value = ''
  moveVisible.value = true
}

const moveDialogTitle = computed(
  () => `移动${moveNode.value?.kind === 'folder' ? '文件夹' : '书签'}`,
)

const moveDialogVisible = computed({
  get: () => moveVisible.value,
  set: (value) => {
    if (!value && moveLoading.value) return
    moveVisible.value = value
  },
})

watch(moveVisible, (visible) => {
  if (visible) moveTargetId.value = moveNode.value?.parentId ?? null
})

watch(moveNode, (node) => {
  if (moveVisible.value) moveTargetId.value = node?.parentId ?? null
})

function selectMoveTarget(folderId) {
  if (moveLoading.value) return
  if (folderId !== null && moveDisabledIds.value.includes(folderId)) return
  moveTargetId.value = folderId
}

function closeMoveDialog() {
  if (moveLoading.value) return
  moveVisible.value = false
}

/** 「移动到这里」：移动到目标文件夹末尾（不能移到当前父级，故同父级时按钮禁用）。 */
async function confirmMove() {
  const node = moveNode.value
  if (!node || busyAll.value) return
  const targetParentId = moveTargetId.value ?? null
  if (targetParentId === (node.parentId ?? null)) return
  moveError.value = ''
  const targetTitle = targetParentId ? nodeTitle(nodeIndex.value.get(targetParentId)) : ''
  const index = (groups.value.get(targetParentId) || []).filter((item) => item.id !== node.id).length

  movingId.value = node.id
  try {
    const data = await moveBookmark(node.id, targetParentId, index)
    if (data?.nodes) nodes.value = normalizeNodes(data)
    else await reloadSilently()
    ensureSelectionValid()
    pruneSelectionToVisible()
    moveVisible.value = false
    ElMessage.success(
      targetParentId
        ? `已将「${nodeTitle(node)}」移动到「${targetTitle}」`
        : `已将「${nodeTitle(node)}」移动到全部书签`,
    )
  } catch (error) {
    if (error?.status === 401) {
      handleUnauthorized()
      return
    }
    moveError.value = error?.message || '移动失败，请稍后再试。'
  } finally {
    movingId.value = null
  }
}

/** 卡片菜单命令统一入口。 */
function handleCardCommand(node, command) {
  switch (command) {
    case 'edit':
      openEditDialog(node)
      break
    case 'move':
      openMoveDialog(node)
      break
    case 'move-up':
      moveWithinFolder(node, 'up')
      break
    case 'move-down':
      moveWithinFolder(node, 'down')
      break
    case 'delete':
      requestDelete(node)
      break
    default:
      break
  }
}

/* ----------------------------- 导入 Chrome 书签 HTML ----------------------------- */

function triggerImport() {
  if (importing.value || busyAll.value) return
  importError.value = ''
  const input = fileInputRef.value
  if (input) {
    input.value = ''
    input.click()
  }
}

async function handleFileChange(event) {
  const input = event.target
  const file = input?.files?.[0] || null
  if (input) input.value = ''
  if (!file || importing.value) return

  importResult.value = null
  importError.value = ''
  const name = typeof file.name === 'string' ? file.name : ''
  if (!/\.html?$/i.test(name) && file.type !== 'text/html') {
    importError.value = '请选择 Chrome 导出的书签 HTML 文件（.html 或 .htm）。'
    return
  }
  if (file.size > 2 * 1024 * 1024) {
    importError.value = '文件超过 2MB，无法导入。请先在浏览器书签管理器里精简后再导出。'
    return
  }

  importing.value = true
  try {
    let html
    try {
      html = await file.text()
    } catch {
      importError.value = '读取文件失败，请重新选择书签 HTML 文件。'
      return
    }
    if (!html.trim()) {
      importError.value = '文件内容为空，无法导入。'
      return
    }
    let data
    try {
      // 只把 HTML 文本交给服务端解析；不读取、不修改本机 Chrome 书签。
      data = await importBookmarks(html)
    } catch (error) {
      if (error?.status === 401) {
        handleUnauthorized()
        return
      }
      importError.value = error?.message || '导入失败，请稍后再试。'
      return
    }
    nodes.value = normalizeNodes(data)
    selectedId.value = null
    searchQuery.value = ''
    clearSelection()
    ensureSelectionValid()
    refreshError.value = ''
    const added = data?.added && typeof data.added === 'object' ? data.added : {}
    importResult.value = {
      folders: toCount(added.folders),
      links: toCount(added.links),
      skipped: toCount(data?.skipped),
    }
    ElMessage.success('书签导入完成')
  } finally {
    importing.value = false
  }
}

/* ----------------------------- 拖拽排序 / 拖到左侧文件夹 ----------------------------- */

function elementFromTarget(event) {
  return event.target instanceof Element ? event.target : null
}

function clearDragState() {
  dragNodeId.value = null
  dragSource.value = ''
  dropTarget.value = null
}

function sameDropTarget(a, b) {
  if (!a || !b || a.type !== b.type) return false
  if (a.type === 'card' || a.type === 'tree') {
    return a.targetId === b.targetId && a.position === b.position
  }
  return a.targetId === b.targetId
}

/** 本次指针按下是否来自卡片复选框等控件：从控件上按下时不启动卡片拖拽，避免勾选与拖拽冲突。 */
function handleMouseDownCapture(event) {
  const target = event.target instanceof Element ? event.target : null
  dragBlockedByControl = !!target?.closest('.card-select-wrap')
}

function handleDragStart(event) {
  if (dragBlockedByControl) {
    dragBlockedByControl = false
    event.preventDefault()
    return
  }
  const startTarget = elementFromTarget(event)

  // 左侧文件夹树：拖拽同级文件夹调整顺序（不改变父级）。
  const treeRow = startTarget?.closest('[data-tree-folder-id]')
  if (treeRow) {
    if (busyAll.value) {
      event.preventDefault()
      return
    }
    const treeId = treeRow.getAttribute('data-tree-folder-id')
    const treeNode = treeId ? nodeIndex.value.get(treeId) : null
    if (!treeNode || treeNode.kind !== 'folder') {
      event.preventDefault()
      return
    }
    dragNodeId.value = treeNode.id
    dragSource.value = 'tree'
    dropTarget.value = null
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('application/x-yqm-tree-folder', treeNode.id)
      event.dataTransfer.setData('text/plain', treeNode.id)
    }
    return
  }

  const card = startTarget?.closest('[data-node-id]')
  if (!card) return
  if (busyAll.value || hasQuery.value) {
    event.preventDefault()
    return
  }
  const id = card.getAttribute('data-node-id')
  const node = id ? nodeIndex.value.get(id) : null
  if (!node || (node.parentId ?? null) !== (selectedId.value ?? null)) {
    event.preventDefault()
    return
  }
  dragNodeId.value = node.id
  dragSource.value = 'card'
  dropTarget.value = null
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-yqm-bookmark', node.id)
    event.dataTransfer.setData('text/plain', node.id)
  }
}

/**
 * 解析当前指针位置对应的落点：
 * 1. 左侧文件夹树 / 移动弹窗里的 [data-drop-folder] 优先（拖到文件夹 = 移到末尾）；
 * 2. 否则命中当前文件夹卡片：按指针落在卡片左/右半边决定 before / after。
 * 搜索态下只允许拖到文件夹，不参与卡片排序。
 */
function resolveDropTarget(event) {
  const draggedId = dragNodeId.value
  if (!draggedId) return null
  const dragged = nodeIndex.value.get(draggedId)
  if (!dragged) return null
  const target = elementFromTarget(event)
  if (!target) return null

  // 拖拽左侧文件夹：只在同级文件夹之间按上下位置排序，不改变父级。
  if (dragSource.value === 'tree') {
    const treeRow = target.closest('[data-tree-folder-id]')
    if (!treeRow) return null
    const targetId = treeRow.getAttribute('data-tree-folder-id')
    if (!targetId || targetId === draggedId) return null
    const targetNode = nodeIndex.value.get(targetId)
    if (!targetNode || targetNode.kind !== 'folder') return null
    if ((targetNode.parentId ?? null) !== (dragged.parentId ?? null)) return null
    const siblingFolderIds = (groups.value.get(dragged.parentId ?? null) || [])
      .filter((item) => item.kind === 'folder')
      .map((item) => item.id)
    const fromIndex = siblingFolderIds.indexOf(draggedId)
    const targetIndex = siblingFolderIds.indexOf(targetId)
    if (fromIndex < 0 || targetIndex < 0) return null
    const rect = treeRow.getBoundingClientRect()
    const position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    const insertion = targetIndex + (position === 'after' ? 1 : 0)
    const adjusted = insertion > fromIndex ? insertion - 1 : insertion
    if (adjusted === fromIndex) return null
    return { type: 'tree', targetId, position }
  }

  const folderEl = target.closest('[data-drop-folder]')
  if (folderEl) {
    const raw = folderEl.getAttribute('data-drop-folder')
    if (!raw) return null
    const folderId = raw === ROOT_KEY ? null : raw
    if (folderId !== null) {
      const folder = nodeIndex.value.get(folderId)
      if (
        !folder ||
        folder.kind !== 'folder' ||
        folderId === dragged.id ||
        (dragged.kind === 'folder' &&
          collectSubtreeIds(dragged.id, groups.value).has(folderId))
      ) {
        return null
      }
    }
    return (dragged.parentId ?? null) === folderId ? null : { type: 'folder', targetId: raw }
  }

  if (hasQuery.value) return null
  const cardEl = target.closest('[data-node-id]')
  if (!cardEl) return null
  const targetId = cardEl.getAttribute('data-node-id')
  if (!targetId || targetId === draggedId || (dragged.parentId ?? null) !== (selectedId.value ?? null)) {
    return null
  }
  const targetNode = nodeIndex.value.get(targetId)
  if (
    !targetNode ||
    targetNode.kind !== dragged.kind ||
    (targetNode.parentId ?? null) !== (dragged.parentId ?? null)
  ) {
    return null
  }
  const rect = cardEl.getBoundingClientRect()
  const position = event.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
  const sameKind = currentChildren.value.filter((item) => item.kind === dragged.kind)
  const fromIndex = sameKind.findIndex((item) => item.id === dragged.id)
  const targetIndex = sameKind.findIndex((item) => item.id === targetId)
  if (fromIndex < 0 || targetIndex < 0) return null
  const insertion = position === 'before' ? targetIndex : targetIndex + 1
  // 还原到「移除被拖节点之后」的位置：若落点就在原位则不显示提示线，也不触发移动。
  return (insertion > fromIndex ? insertion - 1 : insertion) === fromIndex
    ? null
    : { type: 'card', targetId, position }
}

function handleDragEnterOrOver(event) {
  if (!dragNodeId.value) return
  const next = resolveDropTarget(event)
  if (!next) {
    if (dropTarget.value) dropTarget.value = null
    return
  }
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  if (!sameDropTarget(dropTarget.value, next)) dropTarget.value = next
}

function handleDragLeave(event) {
  if (!dragNodeId.value) return
  const current = event.currentTarget
  const related = event.relatedTarget
  if (related instanceof Node && current.contains(related)) return
  dropTarget.value = null
}

async function reorderTreeFolder(dragged, target) {
  if (busyAll.value) return
  const parentId = dragged.parentId ?? null
  const siblings = (groups.value.get(parentId) || []).slice()
  const folderSiblings = siblings.filter((item) => item.kind === 'folder')
  const fromIndex = folderSiblings.findIndex((item) => item.id === dragged.id)
  const targetIndex = folderSiblings.findIndex((item) => item.id === target.targetId)
  if (fromIndex < 0 || targetIndex < 0) return

  const insertAt = targetIndex + (target.position === 'after' ? 1 : 0)
  const targetFolderOrder = folderSiblings.slice()
  const [moved] = targetFolderOrder.splice(fromIndex, 1)
  targetFolderOrder.splice(insertAt > fromIndex ? insertAt - 1 : insertAt, 0, moved)
  const orderedIds = [
    ...targetFolderOrder.map((item) => item.id),
    ...siblings.filter((item) => item.kind === 'link').map((item) => item.id),
  ]

  movingId.value = dragged.id
  try {
    const data = await reorderBookmarks(parentId, orderedIds)
    if (data?.nodes) nodes.value = normalizeNodes(data)
    else await reloadSilently()
    ensureSelectionValid()
    pruneSelectionToVisible()
    ElMessage.success('已调整文件夹顺序')
  } catch (error) {
    showError(error, '调整顺序失败，请稍后再试。')
  } finally {
    movingId.value = null
  }
}

function handleDrop(event) {
  if (!dragNodeId.value) return
  const dragged = nodeIndex.value.get(dragNodeId.value)
  const fromTree = dragSource.value === 'tree'
  const target = resolveDropTarget(event)
  clearDragState()
  if (!dragged || !target) return
  event.preventDefault()
  if (busyAll.value) return

  if (fromTree) {
    if (target.type === 'tree') reorderTreeFolder(dragged, target)
    return
  }

  if (target.type === 'folder') {
    const targetParentId = target.targetId === ROOT_KEY ? null : target.targetId
    const targetTitle = targetParentId ? nodeTitle(nodeIndex.value.get(targetParentId)) : ''
    const index = (groups.value.get(targetParentId) || []).filter(
      (item) => item.id !== dragged.id,
    ).length
    moveTo(
      dragged,
      targetParentId,
      index,
      targetParentId
        ? `已将「${nodeTitle(dragged)}」移动到「${targetTitle}」`
        : `已将「${nodeTitle(dragged)}」移动到全部书签`,
    )
    return
  }

  // 同文件夹卡片间排序：位置以「移除被拖节点后的兄弟列表」为准，与 /move 的 index 语义一致。
  const parentId = dragged.parentId ?? null
  const targetIndex = (groups.value.get(parentId) || [])
    .filter((item) => item.id !== dragged.id)
    .findIndex((item) => item.id === target.targetId)
  if (targetIndex < 0) return
  const index = targetIndex + (target.position === 'after' ? 1 : 0)
  moveTo(dragged, parentId, index, '已调整顺序')
}

function handleDragEnd() {
  clearDragState()
}

/* ----------------------------- 卡片展示辅助 ----------------------------- */

function moveFlags(nodeId) {
  return moveFlagsMap.value.get(nodeId) || DEFAULT_MOVE_FLAGS
}

function cardClass(node) {
  const isFolder = node.kind === 'folder'
  const busy = movingId.value === node.id
  return {
    'is-folder': isFolder,
    'is-link': !isFolder,
    'is-selected': selectedIds.value.has(node.id),
    'is-draggable': canDragAll.value,
    'is-dragging': dragNodeId.value === node.id,
    'is-busy': busy,
    'is-locked': busyAll.value && !busy,
    'drop-before': dropPositionOf(node.id) === 'before',
    'drop-after': dropPositionOf(node.id) === 'after',
  }
}

function dropPositionOf(nodeId) {
  const target = dropTarget.value
  return target && target.type === 'card' && target.targetId === nodeId ? target.position : ''
}

function treeDropPosition(folderId) {
  const target = dropTarget.value
  return target && target.type === 'tree' && target.targetId === folderId ? target.position : ''
}

function isTreeDragging(folderId) {
  return dragSource.value === 'tree' && dragNodeId.value === folderId
}

function cardSubtitle(node) {
  if (node.kind === 'folder') return `${(groups.value.get(node.id) || []).length} 个子项`
  return node.url || '未填写网址'
}

function cardSafeHref(node) {
  if (node.kind === 'folder') return ''
  const result = normalizeUrl(node.url || '')
  return result.ok ? result.url : ''
}

function cardLocationLabel(node) {
  return hasQuery.value ? folderPathLabel(node.parentId, nodeIndex.value) : ''
}
</script>

<template>
  <div
    class="bookmarks"
    :aria-busy="status === 'loading' || busyAll"
    @mousedown.capture="handleMouseDownCapture"
    @dragstart="handleDragStart"
    @dragenter="handleDragEnterOrOver"
    @dragover="handleDragEnterOrOver"
    @dragleave="handleDragLeave"
    @drop="handleDrop"
    @dragend="handleDragEnd"
  >
    <header class="page-head">
      <div class="head-copy">
        <h1>书签管理</h1>
        <p>
          管理保存在云端的书签文件夹与链接。这里的增删改和导入只写入云端，不会修改本机 Chrome
          书签。
        </p>
      </div>
      <div v-if="status === 'success'" class="head-stats" aria-label="云端书签统计">
        <span class="stat-chip">
          <el-icon aria-hidden="true"><Folder /></el-icon>
          {{ totalFolderCount }} 个文件夹
        </span>
        <span class="stat-chip">
          <el-icon aria-hidden="true"><Link /></el-icon>
          {{ totalLinkCount }} 个书签
        </span>
      </div>
    </header>

    <input
      ref="fileInputRef"
      class="sr-only"
      type="file"
      accept=".html,.htm,text/html"
      tabindex="-1"
      aria-hidden="true"
      @change="handleFileChange"
    />

    <!-- 首次加载骨架 -->
    <div v-if="status === 'loading'" class="sk-layout" aria-busy="true">
      <div class="sk-side" aria-hidden="true">
        <div class="sk-side-head">
          <span class="sk sk-side-title"></span>
          <span class="sk sk-side-count"></span>
        </div>
        <div
          v-for="(width, index) in [72, 56, 82, 64, 76, 52]"
          :key="index"
          class="sk-side-row"
        >
          <span class="sk sk-dot"></span>
          <span class="sk sk-side-bar" :style="{ width: `${width}%` }"></span>
        </div>
        <span class="sk sk-side-foot"></span>
      </div>
      <div class="sk-main" aria-hidden="true">
        <div class="sk-toolbar">
          <div class="sk-toolbar-top">
            <span class="sk sk-crumb"></span>
            <span class="sk sk-crumb-short"></span>
          </div>
          <div class="sk-toolbar-bottom">
            <span class="sk sk-search"></span>
            <span class="sk sk-button"></span>
            <span class="sk sk-button"></span>
            <span class="sk sk-button-wide"></span>
          </div>
        </div>
        <div class="sk-grid">
          <div v-for="index in 6" :key="index" class="sk-card">
            <div class="sk-card-head">
              <span class="sk sk-icon"></span>
              <div class="sk-card-lines">
                <span class="sk sk-title"></span>
                <span class="sk sk-title is-short"></span>
              </div>
            </div>
            <span class="sk sk-sub"></span>
          </div>
        </div>
      </div>
      <span class="sr-only">正在加载云端书签</span>
    </div>

    <!-- 首次加载失败 -->
    <div v-else-if="status === 'error'" class="b-empty is-danger">
      <span class="b-empty-icon" aria-hidden="true">
        <el-icon><WarningFilled /></el-icon>
      </span>
      <h3>书签加载失败</h3>
      <p>{{ errorMessage || '服务暂时不可用，请稍后重试。' }}</p>
      <div class="b-empty-actions">
        <div class="state-actions">
          <el-button type="primary" :icon="Refresh" @click="retryLoad">重试</el-button>
        </div>
      </div>
    </div>

    <template v-else>
      <!-- 刷新失败：保留旧数据，只提示并允许重试 -->
      <div v-if="refreshError" class="notice notice--warn" role="status">
        <el-icon class="notice-icon" aria-hidden="true"><Warning /></el-icon>
        <div class="notice-copy">
          <strong>刷新失败，当前显示的是上次加载的数据。</strong>
          <span>{{ refreshError }}</span>
        </div>
        <el-button
          class="notice-action"
          size="small"
          :icon="Refresh"
          :loading="refreshing"
          :disabled="busyAll"
          @click="refresh"
        >
          重试
        </el-button>
        <button
          type="button"
          class="icon-button notice-close"
          aria-label="关闭刷新失败提示"
          title="关闭"
          @click="refreshError = ''"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <!-- 导入结果 -->
      <div v-if="importResult" class="notice notice--success" role="status">
        <el-icon class="notice-icon" aria-hidden="true"><CircleCheckFilled /></el-icon>
        <div class="notice-copy">
          <strong>导入完成</strong>
          <span>{{ importResultText }}</span>
        </div>
        <button
          type="button"
          class="icon-button notice-close"
          aria-label="关闭导入结果"
          title="关闭"
          @click="importResult = null"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <!-- 导入失败 -->
      <div v-if="importError" class="notice notice--error" role="alert">
        <el-icon class="notice-icon" aria-hidden="true"><WarningFilled /></el-icon>
        <div class="notice-copy">
          <strong>导入失败</strong>
          <span>{{ importError }}</span>
        </div>
        <el-button
          class="notice-action"
          size="small"
          :icon="Upload"
          :loading="importing"
          :disabled="importing"
          @click="triggerImport"
        >
          重新选择文件
        </el-button>
        <button
          type="button"
          class="icon-button notice-close"
          aria-label="关闭导入失败提示"
          title="关闭"
          @click="importError = ''"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <!-- 批量删除部分失败：失败项保留选中，可重试 -->
      <div v-if="batchError" class="notice notice--error" role="alert">
        <el-icon class="notice-icon" aria-hidden="true"><WarningFilled /></el-icon>
        <div class="notice-copy">
          <strong>批量删除未全部完成</strong>
          <span>{{ batchError }}</span>
        </div>
        <el-button
          class="notice-action"
          size="small"
          :icon="Delete"
          :loading="batchDeleting"
          :disabled="busyAll || selectedCount === 0"
          @click="requestBatchDelete"
        >
          重试失败项
        </el-button>
        <button
          type="button"
          class="icon-button notice-close"
          aria-label="关闭批量删除失败提示"
          title="关闭"
          :disabled="batchDeleting"
          @click="dismissBatchError"
        >
          <el-icon><Close /></el-icon>
        </button>
      </div>

      <div class="layout">
        <!-- 左侧：云端文件夹树 -->
        <aside class="side-panel" aria-label="云端文件夹">
          <header class="side-head">
            <div class="side-title">
              <el-icon aria-hidden="true"><FolderOpened /></el-icon>
              <h2>云端文件夹</h2>
            </div>
            <span class="side-count">共 {{ totalFolderCount }} 个</span>
          </header>
          <div class="side-scroll">
            <nav class="folder-tree" aria-label="文件夹树">
              <ul class="tree-list">
                <li class="tree-root-item">
                  <button
                    type="button"
                    class="tree-row tree-root"
                    :class="{
                      'is-selected': selectedId === null,
                      'is-drop-target': dropTargetFolderId === ROOT_KEY,
                    }"
                    :aria-current="selectedId === null ? 'true' : undefined"
                    :data-drop-folder="ROOT_KEY"
                    :disabled="batchDeleting"
                    @click="selectFolder(null)"
                  >
                    <el-icon class="tree-icon" aria-hidden="true"><Collection /></el-icon>
                    <span class="tree-label">全部书签</span>
                    <span class="tree-count">{{ rootCount }}</span>
                  </button>
                </li>
                <li v-for="folder in flattenedFolders" :key="folder.id">
                  <button
                    type="button"
                    class="tree-row"
                    :class="{
                      'is-selected': selectedId === folder.id,
                      'is-drop-target': dropTargetFolderId === folder.id,
                      'is-dragging': isTreeDragging(folder.id),
                      'drop-before': treeDropPosition(folder.id) === 'before',
                      'drop-after': treeDropPosition(folder.id) === 'after',
                    }"
                    :style="{ '--tree-depth': String(folder.depth) }"
                    :aria-current="selectedId === folder.id ? 'true' : undefined"
                    :data-drop-folder="folder.id"
                    :data-tree-folder-id="folder.id"
                    :draggable="canDragTree"
                    :disabled="batchDeleting"
                    :title="nodeTitle(folder)"
                    @click="selectFolder(folder.id)"
                  >
                    <el-icon class="tree-icon" aria-hidden="true"><Folder /></el-icon>
                    <span class="tree-label">{{ nodeTitle(folder) }}</span>
                    <span class="tree-count">{{ folder.childCount ?? 0 }}</span>
                  </button>
                </li>
              </ul>
            </nav>
            <p v-if="totalFolderCount === 0" class="side-empty">
              还没有子文件夹，点「新建文件夹」来整理书签。
            </p>
          </div>
          <footer class="side-foot">
            <el-icon aria-hidden="true"><Rank /></el-icon>
            <span>拖拽左侧文件夹可调整同级顺序；拖拽卡片可排序、拖到文件夹可移动；卡片菜单里有「上移 / 下移 / 移动到…」。</span>
          </footer>
        </aside>

        <div class="main-col">
          <section class="toolbar" aria-label="书签工具栏">
            <div class="toolbar-top">
              <nav class="crumbs" aria-label="当前位置">
                <template v-if="hasQuery">
                  <span class="crumb-current">全部书签</span>
                  <el-icon class="crumb-sep" aria-hidden="true"><ArrowRight /></el-icon>
                  <span class="crumb-current">搜索结果</span>
                </template>
                <template v-else>
                  <button
                    v-if="currentAncestors.length"
                    type="button"
                    class="crumb-link"
                    :disabled="batchDeleting"
                    @click="selectFolder(null)"
                  >
                    全部书签
                  </button>
                  <span v-else class="crumb-current">全部书签</span>
                  <template v-for="(folder, index) in currentAncestors" :key="folder.id">
                    <el-icon class="crumb-sep" aria-hidden="true"><ArrowRight /></el-icon>
                    <button
                      v-if="index < currentAncestors.length - 1"
                      type="button"
                      class="crumb-link"
                      :disabled="batchDeleting"
                      :title="nodeTitle(folder)"
                      @click="selectFolder(folder.id)"
                    >
                      {{ nodeTitle(folder) }}
                    </button>
                    <span v-else class="crumb-current" :title="nodeTitle(folder)">
                      {{ nodeTitle(folder) }}
                    </span>
                  </template>
                </template>
              </nav>
              <el-tooltip content="刷新书签列表" placement="top" :show-after="300">
                <button
                  type="button"
                  class="icon-button refresh-button"
                  :class="{ 'is-spinning': refreshing }"
                  :disabled="busyAll"
                  aria-label="刷新书签列表"
                  @click="refresh"
                >
                  <el-icon><Refresh /></el-icon>
                </button>
              </el-tooltip>
            </div>

            <div class="toolbar-main">
              <el-input
                v-model="searchQuery"
                class="toolbar-search"
                :prefix-icon="Search"
                placeholder="搜索全部云端书签（标题或网址）"
                clearable
                :disabled="batchDeleting"
                aria-label="搜索全部云端书签"
              />
              <div class="toolbar-actions">
                <el-button
                  type="primary"
                  :icon="Plus"
                  :disabled="busyAll"
                  @click="openCreateDialog('link')"
                >
                  新建书签
                </el-button>
                <el-button :icon="FolderAdd" :disabled="busyAll" @click="openCreateDialog('folder')">
                  新建文件夹
                </el-button>
                <el-button
                  :icon="Upload"
                  :loading="importing"
                  :disabled="busyAll"
                  @click="triggerImport"
                >
                  导入 Chrome 书签 HTML
                </el-button>
              </div>
            </div>

            <!-- 批量操作条：与上方操作按钮组同区，选中数 > 0 时高亮 -->
            <div
              v-if="visibleNodes.length > 0 || selectedCount > 0"
              class="batch-bar"
              :class="{ 'is-active': selectedCount > 0 }"
              role="group"
              aria-label="批量操作"
            >
              <el-checkbox
                class="batch-select-all"
                :model-value="allVisibleSelected"
                :indeterminate="someVisibleSelected"
                :disabled="busyAll || visibleNodes.length === 0"
                @change="toggleSelectAllVisible"
              >
                {{ batchSelectLabel }}
              </el-checkbox>
              <span v-if="selectedCount > 0" class="batch-count" role="status">
                已选 {{ selectedCount }} 项
              </span>
              <span v-else class="batch-tip">勾选卡片上的复选框，可批量删除</span>
              <div class="batch-buttons">
                <el-button
                  v-if="selectedCount > 0"
                  :icon="Close"
                  :disabled="busyAll"
                  @click="clearSelection"
                >
                  取消选择
                </el-button>
                <el-button
                  type="danger"
                  plain
                  :icon="Delete"
                  :loading="batchDeleting"
                  :disabled="busyAll || selectedCount === 0"
                  :title="selectedCount === 0 ? '请先勾选要删除的项目' : '批量删除已选项目'"
                  @click="requestBatchDelete"
                >
                  批量删除{{ selectedCount > 0 ? `（${selectedCount}）` : '' }}
                </el-button>
              </div>
            </div>

            <div class="toolbar-meta">
              <span class="meta-main">{{ metaText }}</span>
              <span v-if="hasQuery" class="meta-hint">
                <el-icon aria-hidden="true"><Close /></el-icon>
                <button
                  type="button"
                  class="meta-link"
                  :disabled="batchDeleting"
                  @click="clearSearch"
                >
                  清除搜索
                </button>
              </span>
              <span v-else-if="currentChildren.length > 0" class="meta-hint">
                <el-icon aria-hidden="true"><Rank /></el-icon>
                拖拽卡片排序，拖到左侧文件夹移动
              </span>
            </div>
          </section>

          <section class="grid-area" aria-label="书签列表">
            <!-- 根空态：一条云端书签都没有 -->
            <div v-if="rootEmpty" class="b-empty is-default">
              <span class="b-empty-icon" aria-hidden="true">
                <el-icon><Collection /></el-icon>
              </span>
              <h3>还没有云端书签</h3>
              <p>
                导入 Chrome 导出的书签 HTML 文件，或手动新建第一个书签。在 Chrome 地址栏打开
                chrome://bookmarks，右上角菜单里选择「导出书签」即可得到 HTML 文件。
              </p>
              <div class="b-empty-actions">
                <div class="state-actions">
                  <el-button
                    type="primary"
                    :icon="Upload"
                    :loading="importing"
                    :disabled="busyAll"
                    @click="triggerImport"
                  >
                    导入 Chrome 书签 HTML
                  </el-button>
                  <el-button :icon="Plus" :disabled="busyAll" @click="openCreateDialog('link')">
                    新建书签
                  </el-button>
                  <el-button
                    :icon="FolderAdd"
                    :disabled="busyAll"
                    @click="openCreateDialog('folder')"
                  >
                    新建文件夹
                  </el-button>
                </div>
              </div>
            </div>

            <!-- 搜索无结果 -->
            <div v-else-if="hasQuery && !searchResults.length" class="b-empty is-default">
              <span class="b-empty-icon" aria-hidden="true">
                <el-icon><Search /></el-icon>
              </span>
              <h3>没有找到匹配项</h3>
              <p>没有标题或网址包含「{{ query }}」的云端书签，换个关键词试试。</p>
              <div class="b-empty-actions">
                <div class="state-actions">
                  <el-button :icon="Close" @click="clearSearch">清除搜索</el-button>
                </div>
              </div>
            </div>

            <!-- 当前文件夹为空 -->
            <div v-else-if="!hasQuery && !currentChildren.length" class="b-empty is-default">
              <span class="b-empty-icon" aria-hidden="true">
                <el-icon><FolderOpened /></el-icon>
              </span>
              <h3>这个文件夹还是空的</h3>
              <p>
                可以在这里新建书签或文件夹，也可以把其他文件夹里的卡片拖进来，或用卡片菜单「移动到…」。
              </p>
              <div class="b-empty-actions">
                <div class="state-actions">
                  <el-button
                    type="primary"
                    :icon="Plus"
                    :disabled="busyAll"
                    @click="openCreateDialog('link')"
                  >
                    新建书签
                  </el-button>
                  <el-button
                    :icon="FolderAdd"
                    :disabled="busyAll"
                    @click="openCreateDialog('folder')"
                  >
                    新建文件夹
                  </el-button>
                  <el-button
                    v-if="selectedId !== null"
                    link
                    type="primary"
                    @click="selectFolder(null)"
                  >
                    返回全部书签
                  </el-button>
                </div>
              </div>
            </div>

            <!-- 卡片网格 -->
            <div v-else class="card-grid">
              <article
                v-for="node in visibleNodes"
                :key="node.id"
                class="b-card"
                :class="cardClass(node)"
                :data-node-id="node.id"
                :draggable="canDragAll"
                :aria-busy="movingId === node.id || undefined"
                @click="openNode(node)"
              >
                <div class="card-head">
                  <!-- 复选框独立于卡片点击/拖拽：点击只切换选择，不打开文件夹/链接 -->
                  <span
                    class="card-select-wrap"
                    @click.stop
                    @mousedown.stop
                    @dblclick.stop
                  >
                    <el-checkbox
                      class="card-select"
                      :model-value="isNodeSelected(node.id)"
                      :disabled="busyAll"
                      :aria-label="`选择${node.kind === 'folder' ? '文件夹' : '书签'}：${nodeTitle(node)}`"
                      :title="`选择${node.kind === 'folder' ? '文件夹' : '书签'}`"
                      @change="(checked) => toggleSelection(node.id, checked)"
                    />
                  </span>
                  <span
                    class="card-icon"
                    :class="node.kind === 'folder' ? 'is-folder' : 'is-link'"
                    aria-hidden="true"
                  >
                    <el-icon v-if="movingId === node.id" class="spin"><Loading /></el-icon>
                    <el-icon v-else-if="node.kind === 'folder'"><Folder /></el-icon>
                    <el-icon v-else><Link /></el-icon>
                  </span>
                  <h3 class="card-title">
                    <a
                      v-if="node.kind === 'link' && cardSafeHref(node)"
                      class="title-link"
                      :href="cardSafeHref(node)"
                      target="_blank"
                      rel="noopener noreferrer"
                      draggable="false"
                      :title="nodeTitle(node)"
                      @click.stop
                    >
                      <span class="title-text">{{ nodeTitle(node) }}</span>
                    </a>
                    <button
                      v-else
                      type="button"
                      class="title-button"
                      :title="nodeTitle(node)"
                      @click.stop="openNode(node)"
                    >
                      <span class="title-text">{{ nodeTitle(node) }}</span>
                    </button>
                  </h3>
                  <div class="more-wrap" @click.stop>
                    <el-dropdown
                      trigger="click"
                      placement="bottom-end"
                      :disabled="busyAll"
                      @command="(command) => handleCardCommand(node, command)"
                    >
                      <template #dropdown>
                        <el-dropdown-menu>
                          <el-dropdown-item command="edit" :icon="EditPen">编辑</el-dropdown-item>
                          <el-dropdown-item command="move" :icon="Rank">移动到…</el-dropdown-item>
                          <el-dropdown-item
                            command="move-up"
                            :icon="ArrowUp"
                            :disabled="!moveFlags(node.id).canMoveUp"
                          >
                            上移
                          </el-dropdown-item>
                          <el-dropdown-item
                            command="move-down"
                            :icon="ArrowDown"
                            :disabled="!moveFlags(node.id).canMoveDown"
                          >
                            下移
                          </el-dropdown-item>
                          <el-dropdown-item
                            command="delete"
                            :icon="Delete"
                            divided
                            :style="{ color: 'var(--danger-text)' }"
                          >
                            删除
                          </el-dropdown-item>
                        </el-dropdown-menu>
                      </template>
                      <button
                        type="button"
                        class="icon-button card-more"
                        :disabled="busyAll"
                        :aria-label="`更多操作：${nodeTitle(node)}`"
                        title="更多操作"
                      >
                        <el-icon><MoreFilled /></el-icon>
                      </button>
                    </el-dropdown>
                  </div>
                </div>

                <p
                  class="card-sub"
                  :class="{ 'is-url': node.kind !== 'folder' }"
                  :title="cardSubtitle(node)"
                >
                  {{ cardSubtitle(node) }}
                </p>

                <p
                  v-if="cardLocationLabel(node)"
                  class="card-location"
                  :title="cardLocationLabel(node)"
                >
                  <el-icon aria-hidden="true"><FolderOpened /></el-icon>
                  <span>{{ cardLocationLabel(node) }}</span>
                </p>

                <div class="card-actions" @click.stop>
                  <button
                    type="button"
                    class="icon-button"
                    :disabled="busyAll"
                    :aria-label="`编辑${node.kind === 'folder' ? '文件夹' : '书签'}：${nodeTitle(node)}`"
                    :title="`编辑${node.kind === 'folder' ? '文件夹' : '书签'}`"
                    @click="handleCardCommand(node, 'edit')"
                  >
                    <el-icon><EditPen /></el-icon>
                  </button>
                  <button
                    type="button"
                    class="icon-button"
                    :disabled="busyAll"
                    :aria-label="`移动${node.kind === 'folder' ? '文件夹' : '书签'}：${nodeTitle(node)}`"
                    :title="`移动${node.kind === 'folder' ? '文件夹' : '书签'}`"
                    @click="handleCardCommand(node, 'move')"
                  >
                    <el-icon><Rank /></el-icon>
                  </button>
                  <button
                    type="button"
                    class="icon-button action-danger"
                    :disabled="busyAll"
                    :aria-label="`删除${node.kind === 'folder' ? '文件夹' : '书签'}：${nodeTitle(node)}`"
                    :title="`删除${node.kind === 'folder' ? '文件夹' : '书签'}`"
                    @click="handleCardCommand(node, 'delete')"
                  >
                    <el-icon><Delete /></el-icon>
                  </button>
                </div>
              </article>
            </div>
          </section>
        </div>
      </div>
    </template>

    <!-- 新建 / 编辑弹窗 -->
    <el-dialog
      v-model="formDialogVisible"
      class="bookmark-dialog"
      :title="formDialogTitle"
      width="min(480px, calc(100vw - 32px))"
      append-to-body
      destroy-on-close
      :close-on-click-modal="!formSubmitting"
      :close-on-press-escape="!formSubmitting"
      :show-close="!formSubmitting"
      @opened="focusFormTitle"
    >
      <div class="form-context">
        <div class="context-row">
          <span class="context-label">类型</span>
          <div class="context-value">
            <span v-if="isEditMode" class="type-chip">
              <el-icon aria-hidden="true"><component :is="formKindIcon" /></el-icon>
              {{ formKindLabel }}
            </span>
            <el-radio-group
              v-else
              v-model="form.kind"
              :disabled="formSubmitting"
              @change="handleKindChange"
            >
              <el-radio-button value="link">书签</el-radio-button>
              <el-radio-button value="folder">文件夹</el-radio-button>
            </el-radio-group>
          </div>
        </div>
        <div class="context-row">
          <span class="context-label">{{ isEditMode ? '位置' : '保存到' }}</span>
          <span class="context-path" :title="formParentLabel">{{ formParentLabel }}</span>
        </div>
      </div>

      <div v-if="formError" class="form-error" role="alert">
        <el-icon aria-hidden="true"><WarningFilled /></el-icon>
        <span>{{ formError }}</span>
      </div>

      <el-form
        ref="formRef"
        class="form"
        :model="form"
        :rules="formRules"
        label-position="top"
        hide-required-asterisk
        @submit.prevent
      >
        <el-form-item :label="formTitleLabel" prop="title">
          <el-input
            ref="titleInputRef"
            v-model="form.title"
            :maxlength="200"
            show-word-limit
            clearable
            :placeholder="formTitlePlaceholder"
            :disabled="formSubmitting"
            @keyup.enter="submitForm"
          />
          <p v-if="!formIsFolder && !isEditMode" class="field-hint">
            标题留空时，会自动使用网址的主机名。
          </p>
        </el-form-item>
        <el-form-item v-if="!formIsFolder" label="网址" prop="url">
          <el-input
            v-model="form.url"
            placeholder="https://example.com"
            clearable
            :disabled="formSubmitting"
            @keyup.enter="submitForm"
          />
          <p class="field-hint">
            仅支持 http:// 或 https:// 链接；没写协议时默认按 https 处理。
          </p>
        </el-form-item>
      </el-form>

      <p class="form-note">
        <el-icon aria-hidden="true"><InfoFilled /></el-icon>
        <span>只保存到云端，不会修改本机 Chrome 书签。</span>
      </p>

      <template #footer>
        <el-button :disabled="formSubmitting" @click="closeForm">取消</el-button>
        <el-button
          type="primary"
          :loading="formSubmitting"
          :disabled="formSubmitting"
          @click="submitForm"
        >
          {{ formSubmitLabel }}
        </el-button>
      </template>
    </el-dialog>

    <!-- 移动到… 弹窗 -->
    <el-dialog
      v-model="moveDialogVisible"
      class="bookmark-dialog"
      :title="moveDialogTitle"
      width="min(420px, calc(100vw - 32px))"
      append-to-body
      destroy-on-close
      :close-on-click-modal="!moveLoading"
      :close-on-press-escape="!moveLoading"
      :show-close="!moveLoading"
    >
      <p class="move-lead">
        将「<strong>{{ moveNode ? nodeTitle(moveNode) : '' }}</strong>」移动到目标文件夹的末尾。不能移动到它自己或它的子文件夹。
      </p>
      <div class="move-tree" :class="{ 'is-loading': moveLoading }" :aria-busy="moveLoading || undefined">
        <nav class="folder-tree" aria-label="文件夹树">
          <ul class="tree-list">
            <li class="tree-root-item">
              <button
                type="button"
                class="tree-row tree-root"
                :class="{ 'is-selected': moveTargetId === null }"
                :aria-current="moveTargetId === null ? 'true' : undefined"
                :data-drop-folder="ROOT_KEY"
                @click="selectMoveTarget(null)"
              >
                <el-icon class="tree-icon" aria-hidden="true"><Collection /></el-icon>
                <span class="tree-label">全部书签</span>
              </button>
            </li>
            <li v-for="folder in flattenedFolders" :key="folder.id">
              <button
                type="button"
                class="tree-row"
                :class="{
                  'is-selected': moveTargetId === folder.id,
                  'is-disabled': moveDisabledIds.includes(folder.id),
                }"
                :style="{ '--tree-depth': String(folder.depth) }"
                :disabled="moveDisabledIds.includes(folder.id)"
                :aria-current="moveTargetId === folder.id ? 'true' : undefined"
                :data-drop-folder="folder.id"
                :title="nodeTitle(folder)"
                @click="selectMoveTarget(folder.id)"
              >
                <el-icon class="tree-icon" aria-hidden="true"><Folder /></el-icon>
                <span class="tree-label">{{ nodeTitle(folder) }}</span>
                <span class="tree-count">{{ folder.childCount ?? 0 }}</span>
              </button>
            </li>
          </ul>
        </nav>
      </div>
      <div v-if="moveError" class="move-error" role="alert">
        <el-icon aria-hidden="true"><WarningFilled /></el-icon>
        <span>{{ moveError }}</span>
      </div>

      <template #footer>
        <el-button :disabled="moveLoading" @click="closeMoveDialog">取消</el-button>
        <el-button
          type="primary"
          :loading="moveLoading"
          :disabled="!moveCanConfirm"
          @click="confirmMove"
        >
          移动到这里
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="../styles/views/bookmarks.css"></style>

<style>
/* 原产物里这条规则是全局的（el-dialog 会被 append-to-body 传送到 body，作用域样式打不到根节点）。 */
.el-dialog.bookmark-dialog {
  --el-dialog-border-radius: var(--radius-lg);
  --el-dialog-box-shadow: var(--shadow-3);
  --el-dialog-padding-primary: 20px;
}
</style>
