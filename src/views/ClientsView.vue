<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Check,
  CircleCheck,
  Clock,
  Collection,
  Connection,
  CopyDocument,
  Delete,
  Document,
  Edit,
  Hide,
  InfoFilled,
  Key,
  Lock,
  MagicStick,
  Menu,
  Monitor,
  Plus,
  Refresh,
  RefreshRight,
  Setting,
  Timer,
  View,
  Warning,
} from '@element-plus/icons-vue'
import {
  createClient,
  deleteClient,
  listClients,
  revealClientKey,
  rotateClientKey,
  updateClient,
} from '../api/client.js'
import { useAuth } from '../composables/useAuth.js'
import { copyText, firstChar, formatDateTime } from '../utils/format.js'
import {
  CLIENT_POLL_INTERVAL_MS,
  DISPLAY_MODES,
  EMPTY_DRAFT,
  REVEAL_SECONDS,
  buildSettingsPayload,
  describeClientStatus,
  draftFromClient,
  isDraftDirty,
  keyHintFromKey,
  normalizeClientList,
  normalizeClientMeta,
  sourceTransition,
  syncSuccessSnapshot,
  validateClientName,
} from './clients/client-utils.js'

const MODE_OPTIONS = [
  {
    value: 'both',
    title: '新标签页 + 页面顶部书签栏',
    description: '接管新标签页展示云端书签，同时在普通网页顶部显示书签栏。',
    icon: Monitor,
  },
  {
    value: 'newtab',
    title: '仅新标签页',
    description: '只在接管的新标签页展示书签，不在普通网页顶部注入书签栏。',
    icon: Document,
  },
  {
    value: 'bar',
    title: '仅页面顶部书签栏',
    description: '只在普通网页顶部显示书签栏，新标签页不再展示云端书签。',
    icon: Menu,
  },
]

const router = useRouter()
const { clearSession } = useAuth()

/* ----------------------------- 列表状态 ----------------------------- */

const status = ref('loading')
const items = ref([])
/** 每个客户端未保存的设置草稿：id -> { displayMode, autofillEnabled, showLocalBookmarks, bookmarkSource } */
const drafts = reactive({})
const errorMessage = ref('')
const refreshError = ref('')
const refreshing = ref(false)

/* ----------------------------- 在线 / 同步状态（自动轮询） ----------------------------- */

/** 相对时间（最近活动/最后同步/同步时间）的刷新时钟；随轮询与页面可见性变化更新 */
const clockNow = ref(Date.now())
/** 最近一次成功同步快照：id -> { at, folders, links, skipped }；失败时保留用于「上次成功」 */
const syncSuccessByClient = reactive({})
/** 自动轮询请求进行中：不锁卡片交互、不显示 loading（只读刷新） */
const autoRefreshing = ref(false)
/** 重置/删除确认框打开中：暂停自动轮询 */
const confirming = ref(false)

/* ----------------------------- 密钥明文状态 ----------------------------- */

/** 同一时间只展示一个客户端的密钥明文；离开页面/隐藏标签页/切换目标时立即清除 */
const revealedId = ref('')
const revealedKey = ref('')
/** view（手动查看/复制失败回退） | created（新建后） | rotated（重置后） */
const revealedSource = ref('')
const revealedKeyHint = ref('')
const revealDeadline = ref(0)
const nowTick = ref(Date.now())
const revealAnnouncement = ref('')

/* ----------------------------- 行级操作状态 ----------------------------- */

const busyId = ref('')
const busyAction = ref('')

/* ----------------------------- 新建 / 编辑名称弹窗 ----------------------------- */

const dialogVisible = ref(false)
const dialogMode = ref('create')
const editingClient = ref(null)
const saving = ref(false)
const serverError = ref('')
const form = reactive({ name: '' })
const formRef = ref(null)
const nameInputRef = ref(null)

let alive = true
let requestSeq = 0
let revealTimer = null
let pollTimer = null
/** 本地数据版本：任何本地变更（新建/改名/保存/轮换/删除）都会自增，用于丢弃过期的自动轮询结果 */
let stateEpoch = 0
const revealRefs = new Map()

const isLoading = computed(() => status.value === 'loading')
const isError = computed(() => status.value === 'error')
const hasRefreshError = computed(
  () => status.value === 'success' && refreshError.value !== '',
)
const isEmpty = computed(
  () => status.value === 'success' && items.value.length === 0,
)
const isBusy = computed(() => busyId.value !== '')
/** 行内操作或列表刷新进行中时，卡片上的所有操作暂时禁用，避免请求互相覆盖。 */
const isLocked = computed(() => isBusy.value || refreshing.value)
const isPageBusy = computed(
  () => isLoading.value || refreshing.value || isBusy.value || saving.value,
)
const isEditDialog = computed(() => dialogMode.value === 'edit')
const siteOrigin = computed(() =>
  typeof window !== 'undefined' && window.location ? window.location.origin : '',
)
const revealRemaining = computed(() => {
  if (!revealedId.value) return 0
  return Math.max(0, Math.ceil((revealDeadline.value - nowTick.value) / 1000))
})
/** 是否有未保存的设置草稿：有草稿时暂停自动轮询，避免打断/覆盖用户编辑 */
const hasDirtyDrafts = computed(() => items.value.some((item) => isDirty(item)))
/** 每个客户端卡片的在线/同步状态文案（依赖数据、成功快照缓存与相对时间时钟） */
const statusMap = computed(() => {
  const map = {}
  for (const item of items.value) {
    map[item.id] = describeClientStatus(item, {
      lastSuccess: syncSuccessByClient[item.id] || null,
      now: clockNow.value,
    })
  }
  return map
})

/* ----------------------------- 表单校验 ----------------------------- */

const rules = {
  name: [
    {
      validator: (rule, value, callback) => {
        const { error } = validateClientName(value)
        if (error) {
          callback(new Error(error))
          return
        }
        callback()
      },
      trigger: 'blur',
    },
  ],
}

/* ----------------------------- 通用小工具 ----------------------------- */

/** 401 时清空登录态并回到登录页（带 redirect）；返回 true 表示已处理。 */
function handleUnauthorized(error) {
  if (error?.status !== 401) return false
  clearRevealedKey()
  clearSession()
  router.replace({ name: 'login', query: { redirect: '/clients' } }).catch(() => {})
  return true
}

function draftOf(item) {
  return drafts[item.id] || EMPTY_DRAFT
}

function isDirty(item) {
  return isDraftDirty(drafts[item.id], item)
}

function isPendingSource(item) {
  const draft = drafts[item.id]
  return Boolean(draft && draft.bookmarkSource && !item.bookmarkSource)
}

const EMPTY_CLIENT_STATUS = Object.freeze({
  online: false,
  presenceLabel: '离线',
  activityLabel: '尚无活动记录',
  lastSyncLabel: '尚未同步',
  sourceEnabled: false,
  sourceState: 'off',
  tone: 'off',
  sourceText: '未开启本地书签源',
  detailText: '',
  warningText: '',
})

function statusOf(item) {
  return statusMap.value[item.id] || EMPTY_CLIENT_STATUS
}

function lastLoginText(item) {
  if (!item || !item.lastLoginAt) return '尚未登录'
  const text = formatDateTime(item.lastLoginAt)
  return text === '—' ? '尚未登录' : text
}

function isBusyAction(item, action) {
  return busyId.value === item.id && busyAction.value === action
}

function clearBusy() {
  busyId.value = ''
  busyAction.value = ''
}

function setDraftFlag(item, key, value) {
  const draft = drafts[item.id]
  if (!draft) return
  if (key === 'autofillEnabled' || key === 'showLocalBookmarks' || key === 'bookmarkSource') {
    draft[key] = Boolean(value)
  }
}

function setDisplayMode(item, value) {
  const draft = drafts[item.id]
  if (!draft || !DISPLAY_MODES.includes(value)) return
  draft.displayMode = value
}

function resetDraft(item) {
  if (isLocked.value) return
  const draft = drafts[item.id]
  if (!draft) return
  Object.assign(draft, draftFromClient(item))
}

/* ----------------------------- 密钥明文：显示 / 自动隐藏 ----------------------------- */

function stopRevealTimer() {
  if (revealTimer !== null) {
    window.clearInterval(revealTimer)
    revealTimer = null
  }
}

function isRevealed(item) {
  if (!item) return false
  return revealedKey.value !== '' && revealedId.value === item.id
}

function isFreshReveal(item) {
  if (!isRevealed(item)) return false
  return revealedSource.value === 'created' || revealedSource.value === 'rotated'
}

function revealTitle(item) {
  if (!isRevealed(item)) return ''
  if (revealedSource.value === 'created') return '新客户端已创建，请保存客户端密钥'
  if (revealedSource.value === 'rotated') return '密钥已重置，请保存新的客户端密钥'
  return '客户端密钥（临时显示）'
}

function revealHint(item) {
  if (!isRevealed(item)) return ''
  if (revealedSource.value === 'created') {
    return '请复制并填入扩展首次配置（网站地址 + 客户端密钥）。密钥会自动隐藏，之后可随时点击「查看密钥」重新查看。'
  }
  if (revealedSource.value === 'rotated') {
    return '旧密钥与已登录的扩展令牌已立即失效，请在扩展中重新填写新的客户端密钥。请复制并填入扩展首次配置（网站地址 + 客户端密钥）。'
  }
  return '密钥仅临时显示，到期后自动隐藏；离开页面、切换标签页或隐藏浏览器时也会立即清除。'
}

/** 清除明文与定时器；notify=true 用于到期自动隐藏时的轻提示（不含密钥内容）。 */
function clearRevealedKey({ notify = false } = {}) {
  stopRevealTimer()
  const hadKey = revealedKey.value !== ''
  revealedId.value = ''
  revealedKey.value = ''
  revealedSource.value = ''
  revealedKeyHint.value = ''
  revealDeadline.value = 0
  if (hadKey) revealAnnouncement.value = '客户端密钥已隐藏。'
  if (notify && hadKey) {
    ElMessage.info({ message: '密钥已自动隐藏，可随时重新查看', duration: 2000 })
  }
}

function hideKey() {
  if (isBusy.value) return
  clearRevealedKey()
}

function startReveal(item, key, source) {
  stopRevealTimer()
  const now = Date.now()
  nowTick.value = now
  revealedId.value = item.id
  revealedKey.value = key
  revealedSource.value = source
  revealedKeyHint.value = item.keyHint || ''
  revealDeadline.value = now + REVEAL_SECONDS * 1000
  revealAnnouncement.value = `已显示客户端「${item.name}」的密钥，${REVEAL_SECONDS} 秒后自动隐藏。`
  revealTimer = window.setInterval(() => {
    nowTick.value = Date.now()
    if (nowTick.value >= revealDeadline.value) {
      clearRevealedKey({ notify: true })
    }
  }, 250)
}

function setRevealRef(id, el) {
  if (el) revealRefs.set(id, el)
  else revealRefs.delete(id)
}

/** 明文区块出现后滚动到可见位置（卡片较高时，查看按钮在底部、密钥在顶部）。 */
function scrollRevealIntoView(id) {
  nextTick(() => {
    if (!alive) return
    const el = revealRefs.get(id)
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  })
}

function handleVisibilityChange() {
  if (document.hidden) {
    // 隐藏时暂停轮询并立即清除密钥明文
    stopPolling()
    clearRevealedKey()
    return
  }
  if (!alive) return
  clockNow.value = Date.now()
  startPolling()
  // 回到页面时立即刷新一次在线/同步状态（仍受 dirty/操作/弹窗限制）
  pollClients()
}

/* ----------------------------- 查看 / 复制密钥 ----------------------------- */

async function toggleReveal(item) {
  if (isBusy.value) return
  if (isRevealed(item)) {
    clearRevealedKey()
    return
  }
  busyId.value = item.id
  busyAction.value = 'reveal'
  try {
    const data = await revealClientKey(item.id)
    if (!alive) return
    const key = typeof data?.key === 'string' ? data.key : ''
    if (key === '') {
      ElMessage.warning('未读取到客户端密钥，请稍后重试')
      return
    }
    startReveal(item, key, 'view')
    scrollRevealIntoView(item.id)
  } catch (error) {
    if (handleUnauthorized(error)) return
    if (!alive) return
    ElMessage.error(error?.message || '读取密钥失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

async function copyKey(item) {
  if (isBusy.value) return
  const wasRevealed = isRevealed(item)
  busyId.value = item.id
  busyAction.value = 'copy'
  try {
    let key = ''
    if (wasRevealed) {
      key = revealedKey.value
    } else {
      const data = await revealClientKey(item.id)
      if (!alive) return
      key = typeof data?.key === 'string' ? data.key : ''
    }
    if (key === '') {
      ElMessage.warning('未读取到客户端密钥，请稍后重试')
      return
    }
    const copied = await copyText(key)
    if (!alive) return
    if (copied) {
      ElMessage.success({ message: '客户端密钥已复制到剪贴板', duration: 1600 })
      return
    }
    if (isRevealed(item)) {
      ElMessage.warning('复制失败，请手动选择上方显示的密钥复制')
    } else {
      startReveal(item, key, 'view')
      scrollRevealIntoView(item.id)
      ElMessage.warning('复制失败，已临时显示密钥，请手动选择复制')
    }
  } catch (error) {
    if (handleUnauthorized(error)) return
    if (!alive) return
    ElMessage.error(error?.message || '读取密钥失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

/* ----------------------------- 重置密钥 / 删除客户端 ----------------------------- */

async function confirmRotate(item) {
  if (isLocked.value) return
  confirming.value = true
  try {
    await ElMessageBox.confirm(
      `重置后，客户端「${item.name}」的旧密钥与已登录的扩展令牌会立即失效，需要在扩展中重新填写新的客户端密钥；此操作无法撤销。`,
      '重置客户端密钥',
      {
        confirmButtonText: '重置密钥',
        cancelButtonText: '取消',
        type: 'warning',
        confirmButtonClass: 'el-button--danger',
      },
    )
  } catch {
    return
  } finally {
    confirming.value = false
  }
  if (!alive || isLocked.value) return

  busyId.value = item.id
  busyAction.value = 'rotate'
  // 确认后先移除旧明文，避免旧密钥在轮换期间继续停留
  if (revealedId.value === item.id) clearRevealedKey()
  try {
    const data = await rotateClientKey(item.id)
    if (!alive) return
    const key = typeof data?.key === 'string' ? data.key : ''
    const fallback = key !== '' ? { ...item, keyHint: keyHintFromKey(key) } : item
    const fresh = normalizeClientMeta(data?.item, fallback) || fallback
    replaceItemLocally(item.id, fresh)
    if (key === '') {
      ElMessage.warning('密钥已重置，但未读取到新密钥，请点击「查看密钥」查看')
      return
    }
    const current = items.value.find((entry) => entry.id === item.id) || fresh
    startReveal(current, key, 'rotated')
    scrollRevealIntoView(item.id)
    ElMessage.success({
      message: '客户端密钥已重置，旧密钥与已登录的扩展令牌已失效',
      duration: 3000,
    })
  } catch (error) {
    if (handleUnauthorized(error)) return
    if (!alive) return
    ElMessage.error(error?.message || '重置密钥失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

async function confirmDelete(item) {
  if (isLocked.value) return
  confirming.value = true
  try {
    await ElMessageBox.confirm(
      `删除后，客户端「${item.name}」的密钥与已登录的扩展令牌会立即失效，扩展需要重新配置；此操作无法恢复。`,
      '删除客户端',
      {
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        type: 'warning',
        confirmButtonClass: 'el-button--danger',
      },
    )
  } catch {
    return
  } finally {
    confirming.value = false
  }
  if (!alive || isLocked.value) return

  busyId.value = item.id
  busyAction.value = 'delete'
  // 确认删除后先移除该客户端的明文，再等待服务端删除
  if (revealedId.value === item.id) clearRevealedKey()
  try {
    await deleteClient(item.id)
    if (!alive) return
    removeItemLocally(item.id)
    ElMessage.success({
      message: '客户端已删除，其密钥与已登录的扩展令牌已失效',
      duration: 2400,
    })
    await loadClients({ silent: status.value === 'success' })
  } catch (error) {
    if (handleUnauthorized(error)) return
    if (!alive) return
    ElMessage.error(error?.message || '删除失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

/* ----------------------------- 本地设置保存 ----------------------------- */

async function saveSettings(item) {
  if (isLocked.value) return
  const draft = drafts[item.id]
  if (!draft || !isDraftDirty(draft, item)) return

  busyId.value = item.id
  busyAction.value = 'save'
  try {
    const payload = buildSettingsPayload(draft)
    const data = await updateClient(item.id, payload)
    if (!alive) return
    const fresh = normalizeClientMeta(data?.item, { ...item, ...payload })
    if (!fresh) {
      ElMessage.error('保存失败：服务端返回的数据不完整，请重试')
      return
    }
    replaceItemLocally(item.id, fresh)
    const currentDraft = drafts[item.id]
    if (currentDraft) Object.assign(currentDraft, draftFromClient(fresh))

    // 服务端同一时间只允许一个本地书签源：开启成功时，其他客户端的源已被自动关闭
    if (fresh.bookmarkSource) {
      const otherSourceIds = items.value
        .filter((entry) => entry.id !== item.id && entry.bookmarkSource)
        .map((entry) => entry.id)
      for (const otherId of otherSourceIds) {
        const other = items.value.find((entry) => entry.id === otherId)
        if (!other) continue
        replaceItemLocally(otherId, { ...other, bookmarkSource: false })
        const otherDraft = drafts[otherId]
        if (otherDraft) otherDraft.bookmarkSource = false
      }
    }

    const transition = sourceTransition(
      Boolean(item.bookmarkSource),
      Boolean(fresh.bookmarkSource),
    )
    if (transition === 'enabled') {
      ElMessage.success({
        message: '设置已保存，已开启本地书签源；其他客户端的本地书签源已自动关闭',
        duration: 3200,
      })
    } else if (transition === 'disabled') {
      ElMessage.success({ message: '设置已保存，已关闭本地书签源', duration: 2200 })
    } else if (fresh.bookmarkSource) {
      ElMessage.success({ message: '设置已保存，本地书签源保持开启', duration: 2200 })
    } else {
      ElMessage.success({ message: '设置已保存，扩展下次同步设置时生效', duration: 2200 })
    }
  } catch (error) {
    if (handleUnauthorized(error)) return
    if (!alive) return
    ElMessage.error(error?.message || '保存设置失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

/**
 * 「本地书签源」开关的 before-change：开启前确认，关闭直接放行。
 * 返回 true 后 ElSwitch 才触发 update:modelValue，草稿随之变为未保存状态。
 */
async function beforeBookmarkSourceChange(item) {
  if (isLocked.value) return false
  const draft = drafts[item.id]
  if (!draft) return false
  if (draft.bookmarkSource) return true

  busyId.value = item.id
  busyAction.value = 'source'
  let confirmed = false
  try {
    await ElMessageBox.confirm(
      `开启后，客户端「${item.name}」所在电脑的 Chrome 本地书签将成为云端书签来源：本地新增、修改、移动、删除会同步覆盖云端书签；其他客户端的「本地书签源」会自动关闭。Web 端手动修改书签可能被下一次同步覆盖。`,
      '开启本地书签源',
      {
        confirmButtonText: '确认开启',
        cancelButtonText: '取消',
        type: 'warning',
      },
    )
    confirmed = alive
  } catch {
    confirmed = false
  } finally {
    clearBusy()
  }
  if (!confirmed) return false

  // 其他客户端尚未保存的“开启本地书签源”草稿让位；已保存的源在保存时由服务端关闭。
  for (const other of items.value) {
    if (other.id === item.id) continue
    const otherDraft = drafts[other.id]
    if (otherDraft && otherDraft.bookmarkSource && !other.bookmarkSource) {
      otherDraft.bookmarkSource = false
    }
  }
  return true
}

/* ----------------------------- 在线 / 同步状态与静默轮询 ----------------------------- */

/** 记录一次成功的同步（用于后续失败时保留展示「上次成功」）。非 success 不覆盖旧快照。 */
function trackSyncSuccess(item) {
  const snapshot = syncSuccessSnapshot(item)
  if (!snapshot) return
  syncSuccessByClient[item.id] = snapshot
}

function bumpStateEpoch() {
  stateEpoch += 1
}

/** 自动轮询 tick：刷新相对时间；页面隐藏时不发请求。 */
function pollTick() {
  if (!alive) return
  clockNow.value = Date.now()
  if (document.hidden) return
  pollClients()
}

/**
 * 静默轮询客户端列表（只更新在线/同步等只读状态）：
 * - 仅页面可见、已成功加载、无 dirty 草稿、无行内操作/手动刷新、无弹窗/确认框时执行；
 * - 不设置 refreshing、不锁卡片按钮；失败保持静默（不覆盖已展示数据与刷新错误条）；
 * - 请求期间若发生本地变更（stateEpoch 变化）、打开弹窗、产生草稿或开始操作，则丢弃本次结果；
 * - 成功时会保留未保存草稿（本来也受上面条件保护）与未变化密钥的明文（applyLoadedClients 负责）。
 */
async function pollClients() {
  if (!alive || document.hidden) return
  if (status.value !== 'success' || autoRefreshing.value) return
  if (
    isBusy.value ||
    isLocked.value ||
    dialogVisible.value ||
    saving.value ||
    confirming.value
  ) {
    return
  }
  if (hasDirtyDrafts.value) return

  const seq = requestSeq + 1
  requestSeq = seq
  const epoch = stateEpoch
  autoRefreshing.value = true
  try {
    const data = await listClients()
    if (!alive || seq !== requestSeq) return
    if (epoch !== stateEpoch) return
    if (
      status.value !== 'success' ||
      isBusy.value ||
      isLocked.value ||
      dialogVisible.value ||
      saving.value ||
      confirming.value ||
      hasDirtyDrafts.value
    ) {
      return
    }
    if (!data || !Array.isArray(data.items)) return
    applyLoadedClients(data.items)
    clockNow.value = Date.now()
    // 自动轮询成功时顺手清掉之前手动刷新失败留下的提示条
    refreshError.value = ''
  } catch (error) {
    if (handleUnauthorized(error)) return
    // 自动轮询失败保持静默：保留当前数据，下一次轮询或手动刷新时重试
  } finally {
    if (alive) autoRefreshing.value = false
  }
}

function startPolling() {
  if (pollTimer !== null) return
  pollTimer = window.setInterval(pollTick, CLIENT_POLL_INTERVAL_MS)
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

/* ----------------------------- 列表加载与本地同步 ----------------------------- */

function applyLoadedClients(rawItems) {
  const next = normalizeClientList(rawItems)
  const previousById = new Map(items.value.map((entry) => [entry.id, entry]))
  const nextIds = new Set(next.map((entry) => entry.id))

  for (const id of Object.keys(drafts)) {
    if (!nextIds.has(id)) delete drafts[id]
  }
  // 已不存在的客户端：一并清理「上次成功同步」缓存
  for (const id of Object.keys(syncSuccessByClient)) {
    if (!nextIds.has(id)) delete syncSuccessByClient[id]
  }
  for (const item of next) {
    const previous = previousById.get(item.id)
    const currentDraft = drafts[item.id]
    if (!currentDraft) {
      drafts[item.id] = draftFromClient(item)
    } else if (!previous || !isDraftDirty(currentDraft, previous)) {
      // 没有未保存修改时跟随服务端最新值；有未保存修改则保留用户草稿
      Object.assign(currentDraft, draftFromClient(item))
    }
    // 成功快照：成功则更新；失败/未同步则保留之前记录，供「上次成功」展示
    trackSyncSuccess(item)
  }

  items.value = next

  // 明文只在对应客户端仍存在且密钥未变化时保留；否则立即清除
  if (revealedId.value) {
    const target = next.find((entry) => entry.id === revealedId.value)
    if (!target || target.keyHint !== revealedKeyHint.value) clearRevealedKey()
  }
}

async function loadClients({ silent = false } = {}) {
  if (!alive) return
  const seq = requestSeq + 1
  requestSeq = seq
  const isSilent = silent && status.value === 'success'

  if (isSilent) {
    refreshing.value = true
  } else {
    status.value = 'loading'
    errorMessage.value = ''
    refreshing.value = false
  }
  refreshError.value = ''

  try {
    const data = await listClients()
    if (!alive || seq !== requestSeq) return
    if (!data || !Array.isArray(data.items)) {
      throw new Error('客户端列表数据格式异常，请稍后重试。')
    }
    applyLoadedClients(data.items)
    clockNow.value = Date.now()
    status.value = 'success'
    errorMessage.value = ''
    refreshError.value = ''
  } catch (error) {
    if (!alive || seq !== requestSeq || handleUnauthorized(error)) return
    const message = error?.message || '客户端列表加载失败，请稍后重试。'
    if (isSilent) {
      refreshError.value = message
    } else {
      errorMessage.value = message
      status.value = 'error'
    }
  } finally {
    if (alive && seq === requestSeq) refreshing.value = false
  }
}

function handleRefresh() {
  if (isLoading.value || isLocked.value) return
  loadClients({ silent: status.value === 'success' })
}

function retryLoad() {
  if (isLoading.value || isLocked.value) return
  loadClients()
}

function replaceItemLocally(id, next) {
  const index = items.value.findIndex((entry) => entry.id === id)
  if (index === -1) return
  const previous = items.value[index]
  bumpStateEpoch()
  if (previous.keyHint !== next.keyHint && revealedId.value === id) {
    clearRevealedKey()
  }
  const nextItems = items.value.slice()
  nextItems[index] = next
  items.value = nextItems
  trackSyncSuccess(next)
}

function insertClientAtTop(item) {
  const rest = items.value.filter((entry) => entry.id !== item.id)
  bumpStateEpoch()
  drafts[item.id] = draftFromClient(item)
  items.value = [item, ...rest]
  trackSyncSuccess(item)
}

function removeItemLocally(id) {
  bumpStateEpoch()
  if (revealedId.value === id) clearRevealedKey()
  items.value = items.value.filter((entry) => entry.id !== id)
  delete drafts[id]
  delete syncSuccessByClient[id]
  revealRefs.delete(id)
}

/* ----------------------------- 新建 / 编辑名称 ----------------------------- */

function openCreate() {
  if (isLocked.value || status.value !== 'success') return
  dialogMode.value = 'create'
  editingClient.value = null
  form.name = ''
  serverError.value = ''
  dialogVisible.value = true
}

function openEdit(item) {
  if (isLocked.value) return
  dialogMode.value = 'edit'
  editingClient.value = item
  form.name = item.name || ''
  serverError.value = ''
  dialogVisible.value = true
}

function closeDialog() {
  if (saving.value) return
  dialogVisible.value = false
}

function handleDialogOpened() {
  formRef.value?.clearValidate()
  nameInputRef.value?.focus?.()
}

function handleDialogClosed() {
  dialogMode.value = 'create'
  editingClient.value = null
  form.name = ''
  serverError.value = ''
  formRef.value?.clearValidate()
}

function handleNameInput() {
  if (serverError.value) serverError.value = ''
}

async function handleDialogSubmit() {
  if (saving.value) return
  let valid = false
  try {
    valid = await formRef.value?.validate()
  } catch {
    valid = false
  }
  if (!valid || !alive) return
  const { name, error } = validateClientName(form.name)
  if (error) return
  await submitDialog(name)
}

async function submitDialog(name) {
  if (saving.value) return
  saving.value = true
  serverError.value = ''
  const editing = dialogMode.value === 'edit' ? editingClient.value : null
  try {
    if (editing) {
      const data = await updateClient(editing.id, { name })
      if (!alive) return
      const fresh = normalizeClientMeta(data?.item, { ...editing, name })
      if (fresh) replaceItemLocally(editing.id, fresh)
      dialogVisible.value = false
      ElMessage.success({ message: '客户端名称已更新', duration: 1800 })
      return
    }

    const data = await createClient(name)
    if (!alive) return
    const key = typeof data?.key === 'string' ? data.key : ''
    const item = normalizeClientMeta(data?.item)
    dialogVisible.value = false

    if (!item) {
      ElMessage.warning('客户端已创建，但未读取到完整信息；正在刷新列表')
      await loadClients({ silent: status.value === 'success' })
      return
    }

    insertClientAtTop(item)
    if (key === '') {
      ElMessage.warning('客户端已创建，但未读取到新密钥；请点击该客户端的「查看密钥」查看')
    } else {
      startReveal(item, key, 'created')
      scrollRevealIntoView(item.id)
      ElMessage.success({ message: '客户端已创建，请复制并保存新密钥', duration: 2400 })
    }
    await loadClients({ silent: true })
  } catch (error) {
    if (handleUnauthorized(error)) {
      dialogVisible.value = false
      return
    }
    serverError.value =
      error?.message ||
      (editing ? '保存名称失败，请稍后重试' : '创建客户端失败，请稍后重试')
  } finally {
    saving.value = false
  }
}

/* ----------------------------- 生命周期 ----------------------------- */

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange)
  startPolling()
  loadClients()
})

onBeforeUnmount(() => {
  alive = false
  requestSeq += 1
  stopPolling()
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  clearRevealedKey()
  revealRefs.clear()
})
</script>

<template>
  <div class="clients-view" :aria-busy="isPageBusy">
    <header class="page-head">
      <div class="page-heading">
        <h1>客户端管理</h1>
        <p>
          每个浏览器扩展客户端使用独立的「网站地址 + 客户端密钥」登录，并可在下方分别设置该客户端的书签显示方式、自动填充、本地书签区与本地书签源；密钥只在创建/重置时及手动查看时展示。
        </p>
      </div>
      <div class="page-actions">
        <span v-if="status === 'success'" class="count-chip">
          共 <strong class="num">{{ items.length }}</strong> 个客户端
        </span>
        <el-tooltip content="刷新客户端列表" placement="bottom" :show-after="300">
          <button
            type="button"
            class="icon-button"
            aria-label="刷新客户端列表"
            :disabled="isLoading || isLocked"
            @click="handleRefresh"
          >
            <el-icon :class="{ 'is-spinning': refreshing }" aria-hidden="true">
              <Refresh />
            </el-icon>
          </button>
        </el-tooltip>
        <el-button
          type="primary"
          :icon="Plus"
          :disabled="status !== 'success' || isLocked"
          @click="openCreate"
        >
          新建客户端
        </el-button>
      </div>
    </header>

    <div v-if="hasRefreshError" class="state-bar state-bar--warn" role="status">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>刷新失败，当前显示的是上次成功加载的数据</strong>
        <span>{{ refreshError }}</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="Refresh"
        :loading="refreshing"
        :disabled="refreshing"
        @click="handleRefresh"
      >
        重试
      </el-button>
    </div>

    <div v-if="isError" class="state-bar state-bar--error" role="alert">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>客户端列表加载失败</strong>
        <span>{{ errorMessage || '服务暂时不可用，请稍后重试。' }}</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="Refresh"
        :loading="isLoading"
        :disabled="isLoading"
        @click="retryLoad"
      >
        重试
      </el-button>
    </div>

    <div class="client-tips" role="note" aria-label="使用说明">
      <div class="tip-row">
        <span class="tip-icon tip-icon--warn" aria-hidden="true">
          <el-icon><InfoFilled /></el-icon>
        </span>
        <p class="tip-text">
          <strong>本地书签源：</strong>同一时间仅一个客户端生效，开启后该客户端电脑的 Chrome 本地书签会同步覆盖云端书签；Web 端手动修改书签可能被下一次同步覆盖。
        </p>
      </div>
      <div class="tip-row">
        <span class="tip-icon tip-icon--info" aria-hidden="true">
          <el-icon><Lock /></el-icon>
        </span>
        <p class="tip-text">
          本机 Chrome 已保存的密码无法由扩展读取，密码请在 Web
          <router-link class="tip-link" :to="{ name: 'passwords' }">密码管理</router-link>页用「导入 Chrome 密码」导入。
        </p>
      </div>
    </div>

    <div
      v-if="isLoading"
      class="client-skeleton"
      role="status"
      aria-live="polite"
    >
      <span class="sr-only">正在加载客户端列表</span>
      <div
        v-for="n in 2"
        :key="`client-skeleton-${n}`"
        class="client-card skeleton-card"
        aria-hidden="true"
      >
        <div class="sk-head">
          <span class="sk sk-avatar"></span>
          <span class="sk-col">
            <span class="sk sk-line sk-line--title"></span>
            <span class="sk sk-line sk-line--short"></span>
          </span>
        </div>
        <div class="sk-modes">
          <span class="sk sk-mode"></span>
          <span class="sk sk-mode"></span>
          <span class="sk sk-mode"></span>
        </div>
        <div class="sk-switches">
          <span class="sk sk-switch-row"></span>
          <span class="sk sk-switch-row"></span>
        </div>
        <div class="sk-foot">
          <span class="sk sk-btn"></span>
          <span class="sk sk-btn sk-btn--short"></span>
        </div>
      </div>
    </div>

    <ul
      v-else-if="status === 'success' && items.length > 0"
      class="client-list"
      aria-label="扩展客户端列表"
    >
      <li v-for="item in items" :key="item.id" class="client-item">
        <article
          class="client-card"
          :class="{ 'is-source': item.bookmarkSource, 'is-key-shown': isRevealed(item) }"
          :aria-labelledby="`client-name-${item.id}`"
        >
          <header class="client-head">
            <span class="client-avatar" aria-hidden="true">{{ firstChar(item.name) }}</span>
            <div class="client-heading">
              <div class="client-name-row">
                <h2 :id="`client-name-${item.id}`" class="client-name" :title="item.name">
                  {{ item.name }}
                </h2>
                <el-tooltip content="编辑客户端名称" placement="top" :show-after="300">
                  <button
                    type="button"
                    class="icon-button client-edit"
                    :disabled="isLocked"
                    :aria-label="`编辑客户端名称：${item.name}`"
                    @click="openEdit(item)"
                  >
                    <el-icon aria-hidden="true"><Edit /></el-icon>
                  </button>
                </el-tooltip>
                <span v-if="item.bookmarkSource" class="source-badge">
                  <el-icon aria-hidden="true"><Collection /></el-icon>
                  本地书签源
                </span>
                <span
                  v-else-if="isPendingSource(item)"
                  class="source-badge source-badge--pending"
                >
                  <el-icon aria-hidden="true"><Collection /></el-icon>
                  本地书签源 · 待保存
                </span>
              </div>
              <dl class="client-meta">
                <div class="meta-item">
                  <dt>
                    <el-icon aria-hidden="true"><Key /></el-icon>
                    <span>密钥</span>
                  </dt>
                  <dd><code class="key-hint mono">{{ item.keyHint }}</code></dd>
                </div>
                <div class="meta-item">
                  <dt>
                    <el-icon aria-hidden="true"><Clock /></el-icon>
                    <span>最后登录</span>
                  </dt>
                  <dd :class="{ 'is-muted': !item.lastLoginAt }">
                    <span class="num">{{ lastLoginText(item) }}</span>
                  </dd>
                </div>
                <div class="meta-item">
                  <dt>
                    <el-icon aria-hidden="true"><RefreshRight /></el-icon>
                    <span>更新于</span>
                  </dt>
                  <dd>
                    <span class="num">{{ formatDateTime(item.updatedAt) }}</span>
                  </dd>
                </div>
              </dl>
            </div>
          </header>

          <div
            v-if="isRevealed(item)"
            :ref="(el) => setRevealRef(item.id, el)"
            class="key-reveal"
            :class="{ 'key-reveal--fresh': isFreshReveal(item) }"
            role="group"
            :aria-label="isFreshReveal(item) ? '新的客户端密钥' : '客户端密钥明文'"
          >
            <span class="key-reveal-icon" aria-hidden="true">
              <el-icon><Key /></el-icon>
            </span>
            <div class="key-reveal-main">
              <div class="key-reveal-head">
                <strong class="key-reveal-title">{{ revealTitle(item) }}</strong>
                <span class="key-reveal-timer">
                  <el-icon aria-hidden="true"><Timer /></el-icon>
                  <span class="num">{{ revealRemaining }} 秒后自动隐藏</span>
                </span>
              </div>
              <code class="key-value mono" tabindex="0">{{ revealedKey }}</code>
              <p class="key-reveal-hint">{{ revealHint(item) }}</p>
              <p v-if="isFreshReveal(item) && siteOrigin" class="key-reveal-origin">
                网站地址：<code class="origin-value mono">{{ siteOrigin }}</code>
              </p>
            </div>
            <div class="key-reveal-actions">
              <el-button
                size="small"
                type="primary"
                :icon="CopyDocument"
                :loading="isBusyAction(item, 'copy')"
                :disabled="isBusy"
                @click="copyKey(item)"
              >
                复制密钥
              </el-button>
              <el-button size="small" :disabled="isBusy" @click="hideKey">
                隐藏
              </el-button>
            </div>
          </div>

          <div
            class="client-status"
            :class="{ 'has-warning': Boolean(statusOf(item).warningText) }"
            role="group"
            :aria-label="`${item.name} 的运行状态`"
          >
            <div class="status-line">
              <span
                class="presence"
                :class="statusOf(item).online ? 'is-online' : 'is-offline'"
              >
                <span class="presence-dot" aria-hidden="true"></span>
                <span class="presence-label">{{ statusOf(item).presenceLabel }}</span>
                <span
                  class="presence-activity"
                  :title="item.lastSeenAt ? formatDateTime(item.lastSeenAt) : undefined"
                >
                  <el-icon aria-hidden="true"><Clock /></el-icon>
                  最近活动：{{ statusOf(item).activityLabel }}
                </span>
              </span>
              <span
                class="last-sync"
                :title="item.lastSyncAt ? formatDateTime(item.lastSyncAt) : undefined"
              >
                <el-icon aria-hidden="true"><RefreshRight /></el-icon>
                最后同步：{{ statusOf(item).lastSyncLabel }}
              </span>
            </div>

            <div class="sync-result" :class="`sync-result--${statusOf(item).tone}`">
              <span class="sync-result-icon" aria-hidden="true">
                <el-icon>
                  <CircleCheck v-if="statusOf(item).sourceState === 'success'" />
                  <Warning v-else-if="statusOf(item).sourceState === 'error'" />
                  <Timer v-else-if="statusOf(item).sourceState === 'never'" />
                  <InfoFilled v-else />
                </el-icon>
              </span>
              <div class="sync-result-copy">
                <p class="sync-result-main">{{ statusOf(item).sourceText }}</p>
                <p v-if="statusOf(item).detailText" class="sync-result-detail">
                  {{ statusOf(item).detailText }}
                </p>
              </div>
            </div>

            <p v-if="statusOf(item).warningText" class="sync-warning" role="note">
              <span class="sync-warning-icon" aria-hidden="true">
                <el-icon><Warning /></el-icon>
              </span>
              <span class="sync-warning-text">{{ statusOf(item).warningText }}</span>
            </p>
          </div>

          <section class="client-settings" :aria-label="`${item.name} 的扩展设置`">
            <div class="settings-head">
              <span class="settings-icon" aria-hidden="true">
                <el-icon><Setting /></el-icon>
              </span>
              <div class="settings-copy">
                <h3>该客户端独立设置</h3>
                <p>
                  以下设置只作用于使用该客户端密钥登录的扩展；本地书签源同一时间仅一个客户端生效。
                </p>
              </div>
            </div>

            <div class="setting-block">
              <div class="block-head">
                <h4 :id="`mode-label-${item.id}`" class="block-title">显示方式</h4>
                <span class="block-hint">扩展在浏览器里展示云端书签的位置</span>
              </div>
              <div
                class="mode-grid"
                role="radiogroup"
                :aria-labelledby="`mode-label-${item.id}`"
              >
                <label
                  v-for="option in MODE_OPTIONS"
                  :key="option.value"
                  class="mode-card"
                  :class="{
                    'is-selected': draftOf(item).displayMode === option.value,
                    'is-disabled': isLocked,
                  }"
                >
                  <input
                    class="sr-only mode-input"
                    type="radio"
                    :name="`client-mode-${item.id}`"
                    :value="option.value"
                    :checked="draftOf(item).displayMode === option.value"
                    :disabled="isLocked"
                    @change="setDisplayMode(item, option.value)"
                  />
                  <span class="mode-inner">
                    <span class="mode-icon" aria-hidden="true">
                      <el-icon><component :is="option.icon" /></el-icon>
                    </span>
                    <span class="mode-text">
                      <span class="mode-title">{{ option.title }}</span>
                      <span class="mode-desc">{{ option.description }}</span>
                    </span>
                    <span class="mode-check" aria-hidden="true">
                      <el-icon><Check /></el-icon>
                    </span>
                  </span>
                </label>
              </div>
            </div>

            <div class="switch-grid">
              <section
                class="switch-item"
                :class="{
                  'is-on': draftOf(item).autofillEnabled,
                  'is-disabled': isLocked,
                }"
              >
                <span class="switch-icon" aria-hidden="true">
                  <el-icon><MagicStick /></el-icon>
                </span>
                <div class="switch-copy">
                  <h4>自动填充</h4>
                  <p>
                    网页账号 / 密码输入框聚焦时显示匹配的账号与验证码浮窗；关闭后不展示浮窗，已保存的数据不受影响。
                  </p>
                </div>
                <el-switch
                  :model-value="draftOf(item).autofillEnabled"
                  :disabled="isLocked"
                  :aria-label="`${item.name} 的自动填充开关`"
                  @update:model-value="(value) => setDraftFlag(item, 'autofillEnabled', value)"
                />
              </section>

              <section
                class="switch-item"
                :class="{
                  'is-on': draftOf(item).showLocalBookmarks,
                  'is-disabled': isLocked,
                }"
              >
                <span class="switch-icon" aria-hidden="true">
                  <el-icon><Collection /></el-icon>
                </span>
                <div class="switch-copy">
                  <h4>本地书签区</h4>
                  <p>
                    新标签页与页面顶部书签栏面板里是否展示「本地书签（只读）」区；扩展不会修改本机 Chrome 书签。
                  </p>
                </div>
                <el-switch
                  :model-value="draftOf(item).showLocalBookmarks"
                  :disabled="isLocked"
                  :aria-label="`${item.name} 的本地书签区开关`"
                  @update:model-value="
                    (value) => setDraftFlag(item, 'showLocalBookmarks', value)
                  "
                />
              </section>

              <section
                class="switch-item switch-item--wide switch-item--source"
                :class="{
                  'is-on': draftOf(item).bookmarkSource,
                  'is-disabled': isLocked,
                }"
              >
                <span class="switch-icon" aria-hidden="true">
                  <el-icon><Collection /></el-icon>
                </span>
                <div class="switch-copy">
                  <h4>
                    本地书签源
                    <span v-if="item.bookmarkSource" class="switch-tag">当前源</span>
                    <span
                      v-else-if="isPendingSource(item)"
                      class="switch-tag switch-tag--pending"
                    >
                      待保存
                    </span>
                  </h4>
                  <p>
                    开启后，该客户端所在电脑的 Chrome 本地书签将作为云端书签来源：本地新增、修改、移动、删除会实时同步覆盖云端书签（单向，不会修改本机书签）；同一时间仅一个客户端可作为源；Web
                    端手动修改书签可能被下一次同步覆盖。
                  </p>
                </div>
                <el-switch
                  :model-value="draftOf(item).bookmarkSource"
                  :disabled="isLocked"
                  :loading="isBusyAction(item, 'source')"
                  :aria-label="`${item.name} 的本地书签源开关`"
                  :before-change="() => beforeBookmarkSourceChange(item)"
                  @update:model-value="(value) => setDraftFlag(item, 'bookmarkSource', value)"
                />
              </section>
            </div>
          </section>

          <footer class="client-foot">
            <div class="key-actions" role="group" :aria-label="`${item.name} 的密钥操作`">
              <el-button
                :icon="isRevealed(item) ? Hide : View"
                :loading="isBusyAction(item, 'reveal')"
                :disabled="isBusy"
                @click="toggleReveal(item)"
              >
                {{ isRevealed(item) ? '隐藏密钥' : '查看密钥' }}
              </el-button>
              <el-button
                :icon="CopyDocument"
                :loading="isBusyAction(item, 'copy')"
                :disabled="isBusy"
                @click="copyKey(item)"
              >
                复制密钥
              </el-button>
              <el-button
                :icon="RefreshRight"
                :loading="isBusyAction(item, 'rotate')"
                :disabled="isLocked"
                @click="confirmRotate(item)"
              >
                重置密钥
              </el-button>
              <el-button
                class="danger-button"
                :icon="Delete"
                :loading="isBusyAction(item, 'delete')"
                :disabled="isLocked"
                @click="confirmDelete(item)"
              >
                删除客户端
              </el-button>
            </div>

            <div class="save-actions">
              <span v-if="isDirty(item)" class="dirty-hint" role="status">
                <span class="dirty-dot" aria-hidden="true"></span>
                有未保存的修改
              </span>
              <el-button :disabled="isLocked || !isDirty(item)" @click="resetDraft(item)">
                撤销修改
              </el-button>
              <el-button
                type="primary"
                :icon="Check"
                :loading="isBusyAction(item, 'save')"
                :disabled="isLocked || !isDirty(item)"
                @click="saveSettings(item)"
              >
                保存设置
              </el-button>
            </div>
          </footer>
        </article>
      </li>
    </ul>

    <div v-else-if="isEmpty" class="page-empty">
      <span class="page-empty-icon" aria-hidden="true">
        <el-icon><Connection /></el-icon>
      </span>
      <h3>还没有扩展客户端</h3>
      <p>
        创建客户端后，在浏览器扩展里填入当前网站地址与该客户端的密钥即可登录；每个客户端可以单独设置书签显示方式、自动填充、本地书签区和本地书签源。
      </p>
      <div class="empty-actions">
        <el-button
          type="primary"
          :icon="Plus"
          :disabled="isLocked"
          @click="openCreate"
        >
          新建客户端
        </el-button>
      </div>
    </div>

    <span class="sr-only" role="status">{{ revealAnnouncement }}</span>

    <el-dialog
      v-model="dialogVisible"
      :title="isEditDialog ? '编辑客户端名称' : '新建客户端'"
      width="min(460px, calc(100vw - 32px))"
      append-to-body
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
      :show-close="!saving"
      class="client-dialog"
      @opened="handleDialogOpened"
      @closed="handleDialogClosed"
    >
      <div class="dialog-body">
        <div v-if="serverError" class="form-alert" role="alert">
          <el-icon aria-hidden="true"><Warning /></el-icon>
          <span>{{ serverError }}</span>
        </div>
        <div v-if="!isEditDialog" class="dialog-intro">
          <span class="dialog-intro-icon" aria-hidden="true">
            <el-icon><Key /></el-icon>
          </span>
          <p>
            创建成功后会生成一个新的客户端密钥，密钥只在创建、重置和手动查看时展示；新客户端默认使用「新标签页 +
            页面顶部书签栏」、开启自动填充与本地书签区，不作为本地书签源。
          </p>
        </div>
        <el-form
          ref="formRef"
          class="client-form"
          :model="form"
          :rules="rules"
          label-position="top"
          hide-required-asterisk
          :disabled="saving"
          @submit.prevent="handleDialogSubmit"
        >
          <el-form-item label="客户端名称" prop="name">
            <el-input
              ref="nameInputRef"
              v-model="form.name"
              name="client-name"
              placeholder="例如：家里电脑 Chrome、公司笔记本"
              maxlength="60"
              show-word-limit
              autocomplete="off"
              @input="handleNameInput"
            />
            <p class="field-hint">
              {{
                isEditDialog
                  ? '修改后只影响控制台里的显示名称，不会改变客户端密钥与扩展设置。'
                  : '用于在控制台区分不同浏览器客户端，创建后仍可修改；名称为 1-60 个字符。'
              }}
            </p>
          </el-form-item>
          <button type="submit" class="sr-only" tabindex="-1" aria-hidden="true">
            提交
          </button>
        </el-form>
      </div>

      <template #footer>
        <div class="dialog-actions">
          <el-button :disabled="saving" @click="closeDialog">取消</el-button>
          <el-button
            type="primary"
            :loading="saving"
            :disabled="saving"
            @click="handleDialogSubmit"
          >
            {{ isEditDialog ? '保存名称' : '创建客户端' }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="../styles/views/clients.css"></style>
