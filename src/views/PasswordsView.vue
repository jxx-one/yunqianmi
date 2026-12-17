<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  CircleCheck,
  Close,
  CopyDocument,
  Delete,
  Edit,
  Hide,
  Key,
  Loading,
  MagicStick,
  Plus,
  Refresh,
  Search,
  Timer,
  Upload,
  View,
  Warning,
} from '@element-plus/icons-vue'
import {
  createPassword,
  deletePassword,
  importPasswords,
  listPasswords,
  listTotp,
  previewImportPasswords,
  revealPassword,
  updatePassword,
} from '../api/client.js'
import { useAuth } from '../composables/useAuth.js'
import { copyText, formatDateTime } from '../utils/format.js'
import {
  domainFromUrl,
  generateStrongPassword,
  MASKED_PASSWORD,
  normalizeDomain,
  normalizeUrlInput,
  REVEAL_SECONDS,
} from './passwords/password-utils.js'
import {
  buildImportResultText,
  describeNoAddReason,
  normalizeImportCounts,
} from './passwords/import-utils.js'

const router = useRouter()
const { clearSession } = useAuth()

/* ----------------------------- 列表状态 ----------------------------- */

const status = ref('loading')
const items = ref([])
const errorMessage = ref('')
const refreshError = ref('')
const refreshing = ref(false)
const search = ref('')

/** 关联 2FA 下拉选项：idle | loading | ready | error */
const totpState = ref('idle')
const totpOptions = ref([])

/** 当前临时显示的密码（仅 15 秒），列表其余行始终显示掩码 */
const revealedId = ref('')
const revealedPassword = ref('')
const revealDeadline = ref(0)
const nowTick = ref(Date.now())

/** 行级操作忙碌态：同一时间只允许一个操作 */
const busyId = ref('')
const busyAction = ref('')

/** 批量删除并发上限：同时最多发出 4 个删除请求，避免瞬时压力过大 */
const BATCH_DELETE_CONCURRENCY = 4

/** 批量选择：选中的记录 id 集合（只保留当前列表/搜索过滤后仍存在的项） */
const selectedIds = ref(new Set())
/** 批量删除进行中（含全部请求结束后的列表刷新阶段） */
const batchDeleting = ref(false)
/** 批量删除进度：目标总数与已完成（成功 + 失败）数，仅用于进度提示 */
const batchTotal = ref(0)
const batchDone = ref(0)

/** 导入 Chrome 导出密码 CSV（两步：先预览确认，用户确认后才写入） */
const IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024
const importInputRef = ref(null)
/** 读取文件 + 调用 previewImportPasswords 期间 */
const previewing = ref(false)
/** 用户确认后调用 importPasswords 期间 */
const importing = ref(false)
const previewVisible = ref(false)
const previewData = ref(null)
const importResult = ref(null)
const importError = ref('')
const importErrorTitle = ref('Chrome 密码导入失败')

let alive = true
let requestSeq = 0
let importSeq = 0
/** 预览通过、等待用户确认的 CSV 文本；仅存于内存，取消/关闭/导入完成/卸载即清空，不进入响应式状态 */
let pendingCsv = ''
let revealTimer = null

const isLoading = computed(() => status.value === 'loading')
const isError = computed(() => status.value === 'error')
const hasRefreshError = computed(
  () => status.value === 'success' && Boolean(refreshError.value),
)
const isEmpty = computed(
  () => status.value === 'success' && items.value.length === 0,
)
const hasQuery = computed(() => search.value.trim() !== '')

const filteredItems = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  if (keyword === '') return items.value
  return items.value.filter((item) =>
    [item.site, item.username, item.domain].some((field) =>
      String(field ?? '')
        .toLowerCase()
        .includes(keyword),
    ),
  )
})

const isNoMatch = computed(
  () =>
    status.value === 'success' &&
    items.value.length > 0 &&
    filteredItems.value.length === 0,
)

const showTable = computed(
  () =>
    isLoading.value ||
    (status.value === 'success' && filteredItems.value.length > 0),
)

const revealRemaining = computed(() =>
  revealedId.value
    ? Math.max(0, Math.ceil((revealDeadline.value - nowTick.value) / 1000))
    : 0,
)

const isBusy = computed(() => busyId.value !== '' || batchDeleting.value)

/* ----------------------------- 批量选择派生状态 ----------------------------- */

/** 当前列表中可被选中的 id（与搜索过滤结果一致） */
const selectableIds = computed(() => filteredItems.value.map((item) => item.id))
const selectedCount = computed(() => selectedIds.value.size)
const allSelected = computed(
  () =>
    selectableIds.value.length > 0 &&
    selectableIds.value.every((id) => selectedIds.value.has(id)),
)
const someSelected = computed(() => selectedCount.value > 0 && !allSelected.value)
/** 加载、刷新、行操作或批量删除进行中时，不允许改动选择 */
const selectionLocked = computed(() => isLoading.value || refreshing.value || isBusy.value)

const totpLabelMap = computed(() => {
  const map = new Map()
  for (const option of totpOptions.value || []) {
    if (option && option.value) map.set(option.value, option.label || '已关联 2FA')
  }
  return map
})

const importBusy = computed(() => previewing.value || importing.value)
const importButtonText = computed(() =>
  importing.value ? '正在导入…' : previewing.value ? '正在预览…' : '导入 Chrome 密码',
)
const importDisabled = computed(
  () =>
    importBusy.value ||
    isLoading.value ||
    refreshing.value ||
    isBusy.value ||
    previewVisible.value,
)
const importSuccess = computed(() => (importResult.value?.added || 0) > 0)
const importResultText = computed(() =>
  importResult.value ? buildImportResultText(importResult.value) : '',
)
const previewAddedCount = computed(() => previewData.value?.added || 0)
const previewHasAdded = computed(() => previewAddedCount.value > 0)
const previewTitle = computed(() => (previewHasAdded.value ? '确认导入 Chrome 密码' : '导入预览'))
const previewNoAddReason = computed(() =>
  previewData.value ? describeNoAddReason(previewData.value) : '',
)

/* ----------------------------- 弹窗状态 ----------------------------- */

const dialogVisible = ref(false)
const dialogMode = ref('create')
const editingItem = ref(null)
const editingNotes = ref('')
const saving = ref(false)
const serverError = ref('')

const isEdit = computed(() => dialogMode.value === 'edit')

/** 批量操作阶段：deleting（正在逐个删除）→ refreshing（请求结束，刷新列表） */
const batchPhase = computed(() => {
  if (!batchDeleting.value) return ''
  return batchDone.value < batchTotal.value ? 'deleting' : 'refreshing'
})
const batchButtonText = computed(() => {
  if (batchPhase.value === 'deleting') return '正在删除…'
  if (batchPhase.value === 'refreshing') return '正在刷新…'
  return selectedCount.value > 0 ? `批量删除（${selectedCount.value}）` : '批量删除'
})
const batchDeleteDisabled = computed(
  () =>
    selectedCount.value === 0 ||
    selectionLocked.value ||
    saving.value ||
    importBusy.value ||
    previewVisible.value ||
    dialogVisible.value,
)

const formRef = ref(null)
const passwordInputKey = ref(0)
const form = reactive({
  site: '',
  url: '',
  domain: '',
  username: '',
  password: '',
  notes: '',
  totpId: null,
})

const dialogTotpOptions = computed(() => {
  const options = Array.isArray(totpOptions.value) ? totpOptions.value.slice() : []
  const current = form.totpId
  if (current && !options.some((option) => option.value === current)) {
    options.unshift({
      value: current,
      label: '当前关联的 2FA（列表中暂未找到）',
    })
  }
  return options
})

const passwordHintText = computed(() =>
  isEdit.value
    ? '留空表示不修改当前密码；需要更换时输入新密码，或点「生成强密码」。'
    : '保存后密码不再以明文出现在列表里，需要时请在列表中临时查看或复制。',
)

const totpHintText = computed(() =>
  totpState.value === 'loading'
    ? '正在加载 2FA 条目…'
    : totpState.value === 'error'
      ? '2FA 条目加载失败；可先保存其他修改，关闭后重新打开可重试。'
      : totpOptions.value.length
        ? '关联后，扩展在当前网站自动填充时也会显示对应验证码。'
        : '还没有 2FA 条目，可先到「2FA 管理」页面添加。',
)

/* ----------------------------- 表单校验 ----------------------------- */

function requiredText(label) {
  return (rule, value, callback) => {
    if (typeof value !== 'string' || value.trim() === '') {
      callback(new Error(`请输入${label}`))
      return
    }
    callback()
  }
}

const rules = computed(() => ({
  site: [{ validator: requiredText('站点名称'), trigger: 'blur' }],
  username: [{ validator: requiredText('账号'), trigger: 'blur' }],
  password: [
    {
      validator: (rule, value, callback) => {
        const text = typeof value === 'string' ? value : ''
        if (!isEdit.value && text === '') {
          callback(new Error('请输入密码'))
        } else if (text.length > 1024) {
          callback(new Error('密码不能超过 1024 个字符'))
        } else {
          callback()
        }
      },
      trigger: 'blur',
    },
  ],
  url: [
    {
      validator: (rule, value, callback) => {
        const text = typeof value === 'string' ? value.trim() : ''
        if (text === '') {
          callback()
        } else if (text.length > 4096) {
          callback(new Error('网址不能超过 4096 个字符'))
        } else if (domainFromUrl(text) === '') {
          callback(new Error('请输入有效的 http/https 网址，例如 https://example.com'))
        } else {
          callback()
        }
      },
      trigger: 'blur',
    },
  ],
}))

/* ----------------------------- 通用处理 ----------------------------- */

/** 401 时清空登录态并回登录页；返回 true 表示已处理。 */
function handleUnauthorized(error) {
  if (error?.status !== 401) return false
  clearSession()
  router.replace({ name: 'login', query: { redirect: '/passwords' } }).catch(() => {})
  return true
}

function totpOptionLabel(entry) {
  const issuer = typeof entry?.issuer === 'string' ? entry.issuer.trim() : ''
  const account = typeof entry?.account === 'string' ? entry.account.trim() : ''
  if (issuer && account) return `${issuer} · ${account}`
  return issuer || account || '未命名 2FA'
}

function totpLabel(totpId) {
  return totpLabelMap.value.get(totpId) || '已关联 2FA'
}

function siteInitial(site) {
  const text = String(site || '').trim()
  return text === '' ? '·' : Array.from(text)[0].toUpperCase()
}

function isRevealed(item) {
  return revealedId.value === item.id
}

function isBusyAction(item, action) {
  return busyId.value === item.id && busyAction.value === action
}

/* ----------------------------- 2FA 选项 ----------------------------- */

async function loadTotpOptions() {
  if (totpState.value === 'loading' || totpState.value === 'ready') return
  totpState.value = 'loading'
  try {
    const data = await listTotp()
    if (!alive) return
    const list = Array.isArray(data?.items) ? data.items : []
    totpOptions.value = list
      .filter(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          typeof entry.id === 'string' &&
          entry.id !== '',
      )
      .map((entry) => ({ value: entry.id, label: totpOptionLabel(entry) }))
    totpState.value = 'ready'
  } catch (error) {
    if (!alive || handleUnauthorized(error)) return
    totpState.value = 'error'
  }
}

function ensureTotpOptions() {
  if (totpState.value !== 'loading' && totpState.value !== 'ready') {
    loadTotpOptions()
  }
}

/* ----------------------------- 列表加载 ----------------------------- */

async function loadPasswords({ silent = false } = {}) {
  const seq = requestSeq + 1
  requestSeq = seq
  const isSilent = silent && status.value === 'success'

  if (isSilent) {
    refreshing.value = true
  } else {
    status.value = 'loading'
    errorMessage.value = ''
  }
  refreshError.value = ''

  try {
    const data = await listPasswords()
    if (!alive || seq !== requestSeq) return
    items.value = Array.isArray(data?.items)
      ? data.items.filter(
          (entry) => entry && typeof entry === 'object' && typeof entry.id === 'string',
        )
      : []
    status.value = 'success'
    errorMessage.value = ''
    refreshError.value = ''
    clearReveal()
  } catch (error) {
    if (!alive || seq !== requestSeq || handleUnauthorized(error)) return
    const message = error?.message || '密码列表加载失败，请稍后重试。'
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
  if (isLoading.value || refreshing.value || batchDeleting.value) return
  loadPasswords({ silent: status.value === 'success' })
}

function retryLoad() {
  if (isLoading.value || refreshing.value || batchDeleting.value) return
  loadPasswords()
}

function clearSearch() {
  search.value = ''
}

/* ----------------------------- 批量选择 ----------------------------- */

function isSelected(id) {
  return selectedIds.value.has(id)
}

function commitSelection(next) {
  selectedIds.value = next
}

function toggleSelect(id, checked) {
  if (selectionLocked.value) return
  const next = new Set(selectedIds.value)
  if (checked) next.add(id)
  else next.delete(id)
  commitSelection(next)
}

/** 全选当前列表（搜索过滤后的可见记录）/ 取消全选 */
function toggleSelectAll(checked) {
  if (selectionLocked.value) return
  commitSelection(checked ? new Set(selectableIds.value) : new Set())
}

function clearSelection() {
  if (selectedIds.value.size > 0) commitSelection(new Set())
}

/** 列表刷新或搜索条件变化后，移除已不在当前列表中的选中项，保证「已选 N 项」与实际一致。 */
function pruneSelection() {
  if (selectedIds.value.size === 0) return
  const visible = new Set(selectableIds.value)
  const next = new Set()
  for (const id of selectedIds.value) {
    if (visible.has(id)) next.add(id)
  }
  if (next.size !== selectedIds.value.size) commitSelection(next)
}

watch(selectableIds, pruneSelection)

/* ----------------------------- 显示/隐藏密码（15 秒） ----------------------------- */

function clearRevealTimer() {
  if (revealTimer !== null) {
    window.clearInterval(revealTimer)
    revealTimer = null
  }
}

function clearReveal() {
  clearRevealTimer()
  revealedId.value = ''
  revealedPassword.value = ''
  revealDeadline.value = 0
}

function startReveal(item, password) {
  clearReveal()
  nowTick.value = Date.now()
  revealedId.value = item.id
  revealedPassword.value = password
  revealDeadline.value = nowTick.value + REVEAL_SECONDS * 1000
  revealTimer = window.setInterval(() => {
    nowTick.value = Date.now()
    if (nowTick.value >= revealDeadline.value) clearReveal()
  }, 500)
}

async function toggleReveal(item) {
  if (busyId.value || batchDeleting.value) return
  if (revealedId.value === item.id) {
    clearReveal()
    return
  }
  busyId.value = item.id
  busyAction.value = 'reveal'
  try {
    const data = await revealPassword(item.id)
    if (!alive) return
    const password = typeof data?.password === 'string' ? data.password : ''
    if (password === '') {
      ElMessage.warning('未读取到密码内容，请稍后重试')
      return
    }
    startReveal(item, password)
  } catch (error) {
    if (handleUnauthorized(error)) return
    ElMessage.error(error?.message || '读取密码失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

function clearBusy() {
  busyId.value = ''
  busyAction.value = ''
}

/* ----------------------------- 复制 ----------------------------- */

async function copyUsername(item) {
  if (busyId.value || batchDeleting.value) return
  busyId.value = item.id
  busyAction.value = 'copy-username'
  try {
    const ok = await copyText(item.username)
    if (ok) {
      ElMessage.success({ message: '账号已复制', duration: 1500 })
    } else {
      ElMessage.warning('复制失败，请手动选择账号复制')
    }
  } finally {
    clearBusy()
  }
}

async function copyPassword(item) {
  if (busyId.value || batchDeleting.value) return
  busyId.value = item.id
  busyAction.value = 'copy-password'
  try {
    const data = await revealPassword(item.id)
    if (!alive) return
    const password = typeof data?.password === 'string' ? data.password : ''
    if (password === '') {
      ElMessage.warning('未读取到密码内容，请稍后重试')
      return
    }
    const ok = await copyText(password)
    if (ok) {
      ElMessage.success({ message: '密码已复制到剪贴板', duration: 1500 })
    } else {
      startReveal(item, password)
      ElMessage.warning('复制失败，已临时显示密码，请手动选择复制')
    }
  } catch (error) {
    if (handleUnauthorized(error)) return
    ElMessage.error(error?.message || '读取密码失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

/* ----------------------------- 导入 Chrome 密码 CSV ----------------------------- */

function triggerImport() {
  if (importDisabled.value || saving.value) return
  importError.value = ''
  importInputRef.value?.click()
}

/** 取消 / 关闭预览弹窗：只关闭，不写库，也不保留 CSV。 */
function cancelPreview() {
  if (importing.value) return
  pendingCsv = ''
  previewVisible.value = false
}

/** 弹窗完全关闭后清掉预览数据（若已重新打开新一轮预览则保留）。 */
function handlePreviewClosed() {
  if (previewVisible.value) return
  pendingCsv = ''
  previewData.value = null
}

async function handleImportFile(event) {
  const input = event?.target
  const file = input?.files?.[0] || null
  if (input) input.value = ''

  if (!file || importBusy.value || previewVisible.value || batchDeleting.value) return
  importError.value = ''
  importErrorTitle.value = 'Chrome 密码导入失败'
  importResult.value = null
  pendingCsv = ''

  if (!/\.csv$/i.test(file.name || '')) {
    importError.value = '请选择 Chrome 导出的 .csv 密码文件。'
    return
  }
  if (file.size <= 0) {
    importError.value = '所选 CSV 文件为空，请重新从 Chrome 导出密码。'
    return
  }
  if (file.size > IMPORT_MAX_FILE_BYTES) {
    importError.value = '文件过大，最大支持 5 MB 的 Chrome 密码 CSV 文件。'
    return
  }

  const seq = importSeq + 1
  importSeq = seq
  previewing.value = true
  try {
    let csv = ''
    try {
      csv = await file.text()
    } catch {
      importError.value = '读取文件失败，请确认文件可访问且为 CSV 文本。'
      return
    }
    if (!alive || seq !== importSeq) return
    if (csv.trim() === '') {
      importError.value = 'CSV 文件内容为空，请重新从 Chrome 导出密码。'
      return
    }

    // 第一步：只预览（不写库）；预览成功后才弹出确认，不会在这里调用导入接口。
    let data
    try {
      data = await previewImportPasswords(csv)
    } catch (error) {
      if (!alive || seq !== importSeq || handleUnauthorized(error)) return
      importErrorTitle.value = 'Chrome 密码预览失败'
      importError.value = error?.message || '预览导入内容失败，请稍后重试。'
      return
    }
    if (!alive || seq !== importSeq) return

    const counts = normalizeImportCounts(data)
    previewData.value = counts

    if (counts.added <= 0) {
      // 没有可新增的密码：不进入确认导入，不调用 importPasswords；用告警结果条说明原因。
      importResult.value = { ...counts }
      previewVisible.value = true
      return
    }

    pendingCsv = csv
    previewVisible.value = true
  } finally {
    if (alive && seq === importSeq) previewing.value = false
  }
}

/** 用户点击「确认导入」后才真正写入；取消/关闭不会走到这里。 */
async function confirmImport() {
  if (importing.value || previewing.value) return
  const csv = pendingCsv
  if (!csv) {
    // 极少数情况（例如预览内容已被清理）：不发起写入，提示重新选择文件。
    previewVisible.value = false
    importErrorTitle.value = 'Chrome 密码导入失败'
    importError.value = '导入内容已失效，请重新选择 CSV 文件。'
    return
  }

  const seq = importSeq + 1
  importSeq = seq
  importing.value = true
  importError.value = ''
  try {
    const data = await importPasswords(csv)
    if (!alive || seq !== importSeq) return
    const result = normalizeImportCounts(data)
    pendingCsv = ''
    previewVisible.value = false
    importResult.value = result
    if (result.added > 0) {
      search.value = ''
      await loadPasswords({ silent: status.value === 'success' })
    }
  } catch (error) {
    if (!alive || seq !== importSeq) return
    pendingCsv = ''
    previewVisible.value = false
    if (handleUnauthorized(error)) return
    importErrorTitle.value = 'Chrome 密码导入失败'
    importError.value = error?.message || '导入失败，请稍后重试。'
  } finally {
    if (alive && seq === importSeq) importing.value = false
  }
}

/* ----------------------------- 新建 / 编辑 ----------------------------- */

function openCreate() {
  if (busyId.value || saving.value || batchDeleting.value) return
  ensureTotpOptions()
  editingItem.value = null
  editingNotes.value = ''
  dialogMode.value = 'create'
  serverError.value = ''
  dialogVisible.value = true
}

async function openEdit(item) {
  if (busyId.value || batchDeleting.value) return
  busyId.value = item.id
  busyAction.value = 'edit'
  ensureTotpOptions()
  try {
    const data = await revealPassword(item.id)
    if (!alive) return
    editingNotes.value = typeof data?.notes === 'string' ? data.notes : ''
    editingItem.value = item
    dialogMode.value = 'edit'
    serverError.value = ''
    dialogVisible.value = true
  } catch (error) {
    if (handleUnauthorized(error)) return
    ElMessage.error(error?.message || '读取备注失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

function resetFormFromItem() {
  const item = editingItem.value || {}
  form.site = typeof item.site === 'string' ? item.site : ''
  form.url = typeof item.url === 'string' ? item.url : ''
  form.domain = typeof item.domain === 'string' ? item.domain : ''
  form.username = typeof item.username === 'string' ? item.username : ''
  form.password = ''
  form.notes = isEdit.value ? String(editingNotes.value ?? '') : ''
  form.totpId = item.totpId || null
}

function handleUrlInput(value) {
  const parsed = domainFromUrl(value)
  if (parsed !== '') form.domain = parsed
}

function normalizeUrlOnBlur() {
  const normalized = normalizeUrlInput(form.url)
  if (normalized !== form.url) form.url = normalized
}

function normalizeDomainOnBlur() {
  if (form.domain) form.domain = normalizeDomain(form.domain)
}

function generatePassword() {
  if (saving.value) return
  try {
    form.password = generateStrongPassword(16)
    formRef.value?.clearValidate('password')
    ElMessage.success('已生成 16 位强密码，点输入框右侧的眼睛图标可查看')
  } catch (error) {
    ElMessage.error(error?.message || '生成密码失败，请稍后重试')
  }
}

function buildPayload() {
  const site = form.site.trim()
  const url = normalizeUrlInput(form.url)
  const username = form.username.trim()
  let domain = normalizeDomain(form.domain)
  if (domain === '') domain = domainFromUrl(url) || normalizeDomain(site)

  const payload = {
    site,
    domain,
    url,
    username,
    notes: form.notes,
    totpId: form.totpId ? String(form.totpId) : null,
  }
  if (isEdit.value) {
    if (form.password !== '') payload.password = form.password
  } else {
    payload.password = form.password
  }
  return payload
}

async function handleDialogSubmit() {
  if (saving.value) return
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  await handleSubmit(buildPayload())
}

async function handleSubmit(payload) {
  if (saving.value) return
  saving.value = true
  serverError.value = ''
  const isEditing = dialogMode.value === 'edit' && Boolean(editingItem.value)
  try {
    if (isEditing) {
      await updatePassword(editingItem.value.id, payload)
    } else {
      await createPassword(payload)
    }
    ElMessage.success(isEditing ? '密码已更新' : '密码已保存')
    dialogVisible.value = false
    await loadPasswords({ silent: status.value === 'success' })
  } catch (error) {
    if (handleUnauthorized(error)) {
      dialogVisible.value = false
      return
    }
    serverError.value = error?.message || '保存失败，请稍后重试'
  } finally {
    saving.value = false
  }
}

function closeDialog() {
  if (saving.value) return
  dialogVisible.value = false
}

function resetDialogFields() {
  form.password = ''
  form.notes = ''
  formRef.value?.clearValidate()
}

/* ----------------------------- 删除 ----------------------------- */

async function confirmDelete(item) {
  if (busyId.value || batchDeleting.value) return
  try {
    await ElMessageBox.confirm(
      `删除后，站点「${item.site}」的密码与备注将无法恢复；已关联的 2FA 条目本身不会被删除。`,
      '删除密码',
      {
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        type: 'warning',
        confirmButtonClass: 'el-button--danger',
      },
    )
  } catch {
    return
  }

  busyId.value = item.id
  busyAction.value = 'delete'
  try {
    await deletePassword(item.id)
    if (revealedId.value === item.id) clearReveal()
    ElMessage.success('密码已删除')
    await loadPasswords({ silent: status.value === 'success' })
  } catch (error) {
    if (handleUnauthorized(error)) return
    ElMessage.error(error?.message || '删除失败，请稍后重试')
  } finally {
    clearBusy()
  }
}

/* ----------------------------- 批量删除 ----------------------------- */

/**
 * 以并发上限执行批量删除：返回成功条数、失败明细与是否遇到 401。
 * 单条失败不会中断其余条目；遇到 401 会立即停止继续发起新请求。
 */
async function runBatchDelete(targets) {
  let nextIndex = 0
  let deleted = 0
  let unauthorized = false
  const failed = []
  const workerCount = Math.min(BATCH_DELETE_CONCURRENCY, targets.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (!unauthorized) {
      const index = nextIndex
      nextIndex += 1
      if (index >= targets.length) return
      const item = targets[index]
      try {
        await deletePassword(item.id)
        if (!alive) return
        deleted += 1
        if (revealedId.value === item.id) clearReveal()
      } catch (error) {
        if (!alive) return
        if (error?.status === 401) {
          if (!unauthorized) {
            unauthorized = true
            handleUnauthorized(error)
          }
          return
        }
        failed.push({ item, message: error?.message || '' })
      } finally {
        if (alive) batchDone.value += 1
      }
    }
  })
  await Promise.all(workers)
  return { deleted, failed, unauthorized }
}

/** 批量删除部分/全部失败时的中文提示：包含成功数、失败数与失败条目名称。 */
function batchFailureMessage(deleted, failed) {
  const names = failed
    .slice(0, 3)
    .map(({ item }) => `「${item.site || '未命名站点'}」`)
    .join('、')
  const more = failed.length > 3 ? ' 等' : ''
  const reason = failed[0]?.message ? `失败原因：${failed[0].message}。` : ''
  if (deleted > 0) {
    return `批量删除完成：成功 ${deleted} 条，失败 ${failed.length} 条（${names}${more}）。${reason}失败的条目仍保留在列表中，可重新选择后重试。`
  }
  return `批量删除失败：${failed.length} 条均未删除（${names}${more}）。${reason}请稍后重试。`
}

async function confirmBatchDelete() {
  if (batchDeleting.value || selectionLocked.value) return
  const targets = filteredItems.value.filter((item) => selectedIds.value.has(item.id))
  const count = targets.length
  if (count === 0) {
    ElMessage.info('请先勾选要删除的密码')
    return
  }
  try {
    await ElMessageBox.confirm(
      `将删除已选中的 ${count} 条密码。删除后站点密码与备注将无法恢复；已关联的 2FA 条目本身不会被删除。`,
      `批量删除 ${count} 条密码`,
      {
        confirmButtonText: `删除 ${count} 条`,
        cancelButtonText: '取消',
        type: 'warning',
        confirmButtonClass: 'el-button--danger',
      },
    )
  } catch {
    return
  }

  batchDeleting.value = true
  batchTotal.value = count
  batchDone.value = 0
  try {
    const result = await runBatchDelete(targets)
    if (!alive || result.unauthorized) return
    // 全部请求结束后统一清空选择并刷新列表：成功项消失，失败项以服务端最新列表为准。
    clearSelection()
    await loadPasswords({ silent: status.value === 'success' })
    if (!alive) return
    if (result.failed.length === 0) {
      ElMessage.success({ message: `已批量删除 ${result.deleted} 条密码`, duration: 2000 })
      return
    }
    ElMessage.error({
      message: batchFailureMessage(result.deleted, result.failed),
      duration: 8000,
      showClose: true,
    })
  } finally {
    batchDeleting.value = false
    batchTotal.value = 0
    batchDone.value = 0
  }
}

/* ----------------------------- 生命周期 ----------------------------- */

function handleVisibilityChange() {
  if (document.hidden) clearReveal()
}

watch(dialogVisible, (visible) => {
  if (visible) {
    resetFormFromItem()
    passwordInputKey.value += 1
    nextTick(() => formRef.value?.clearValidate())
  } else {
    editingItem.value = null
    editingNotes.value = ''
    serverError.value = ''
  }
})

// 预览弹窗一旦关闭（取消、右上角、Esc、导入成功或失败），立即丢弃待确认的 CSV。
watch(previewVisible, (visible) => {
  if (!visible) pendingCsv = ''
})

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange)
  loadPasswords()
  loadTotpOptions()
})

onBeforeUnmount(() => {
  alive = false
  requestSeq += 1
  importSeq += 1
  pendingCsv = ''
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  clearReveal()
})
</script>

<template>
  <div class="passwords-view" :aria-busy="isLoading || refreshing || importBusy || batchDeleting">
    <header class="page-head">
      <div class="page-heading">
        <h1>密码管理</h1>
        <p>密码与备注在服务端加密保存；列表接口不返回明文，只在需要时临时查看或复制。</p>
      </div>
      <div class="page-actions">
        <el-input
          v-model="search"
          class="search-input"
          placeholder="搜索站点 / 账号 / 域名"
          aria-label="搜索密码"
          :prefix-icon="Search"
          clearable
        />
        <span v-if="status === 'success'" class="count-chip">
          共 <strong class="num">{{ items.length }}</strong> 条<template v-if="hasQuery">
            · 匹配 {{ filteredItems.length }} 条</template>
        </span>
        <el-tooltip content="刷新密码列表" placement="bottom" :show-after="300">
          <button
            type="button"
            class="icon-button"
            aria-label="刷新密码列表"
            :disabled="isLoading || refreshing || batchDeleting"
            @click="handleRefresh"
          >
            <el-icon :class="{ 'is-spinning': refreshing }" aria-hidden="true">
              <Refresh />
            </el-icon>
          </button>
        </el-tooltip>
        <el-button
          :icon="Upload"
          :loading="importBusy"
          :disabled="importDisabled || saving"
          title="导入 Chrome 密码管理器导出的 CSV 文件（先预览确认，再写入；密码与备注加密保存）"
          @click="triggerImport"
        >
          {{ importButtonText }}
        </el-button>
        <el-button
          type="primary"
          :icon="Plus"
          :disabled="saving || importBusy || previewVisible || batchDeleting"
          @click="openCreate"
        >
          新建密码
        </el-button>
      </div>
    </header>

    <input
      ref="importInputRef"
      class="sr-only"
      type="file"
      accept=".csv,text/csv"
      tabindex="-1"
      aria-hidden="true"
      @change="handleImportFile"
    />

    <div
      v-if="status === 'success' && filteredItems.length > 0"
      class="batch-bar"
      :class="{ 'is-active': selectedCount > 0 }"
      role="group"
      aria-label="批量操作"
    >
      <div class="batch-bar-info">
        <el-checkbox
          :model-value="allSelected"
          :indeterminate="someSelected"
          :disabled="selectionLocked"
          @change="toggleSelectAll"
        >
          全选当前列表
        </el-checkbox>
        <span class="batch-count" role="status" aria-live="polite">
          <template v-if="batchPhase === 'deleting'">
            正在删除 <strong class="num">{{ batchDone }}</strong
            >/<strong class="num">{{ batchTotal }}</strong>…
          </template>
          <template v-else-if="batchPhase === 'refreshing'">正在刷新列表…</template>
          <template v-else>
            已选 <strong class="num">{{ selectedCount }}</strong> 项
          </template>
        </span>
        <span v-if="!batchDeleting && hasQuery" class="batch-hint">
          当前筛选出 <strong class="num">{{ filteredItems.length }}</strong> 条
        </span>
      </div>
      <div class="batch-bar-actions">
        <el-button text :disabled="selectionLocked || selectedCount === 0" @click="clearSelection">
          取消选择
        </el-button>
        <el-button
          class="batch-delete"
          type="danger"
          plain
          :icon="Delete"
          :loading="batchPhase === 'deleting'"
          :disabled="batchDeleteDisabled"
          @click="confirmBatchDelete"
        >
          {{ batchButtonText }}
        </el-button>
      </div>
    </div>

    <div
      v-if="importResult"
      class="state-bar"
      :class="importSuccess ? 'state-bar--success' : 'state-bar--warn'"
      role="status"
    >
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon>
          <CircleCheck v-if="importSuccess" />
          <Warning v-else />
        </el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>{{ importSuccess ? 'Chrome 密码导入完成' : '没有新增密码' }}</strong>
        <span>{{ importResultText }}</span>
      </div>
      <button
        type="button"
        class="icon-button state-bar-dismiss"
        aria-label="关闭导入结果"
        title="关闭"
        @click="importResult = null"
      >
        <el-icon aria-hidden="true"><Close /></el-icon>
      </button>
    </div>

    <div v-if="importError" class="state-bar state-bar--error" role="alert">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>{{ importErrorTitle }}</strong>
        <span>{{ importError }}</span>
      </div>
      <button
        type="button"
        class="icon-button state-bar-dismiss"
        aria-label="关闭导入错误提示"
        title="关闭"
        @click="importError = ''"
      >
        <el-icon aria-hidden="true"><Close /></el-icon>
      </button>
    </div>

    <div v-if="hasRefreshError" class="state-bar state-bar--warn" role="status">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>刷新失败，当前显示的是上次加载的数据</strong>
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
        <strong>密码列表加载失败</strong>
        <span>{{ errorMessage || '服务暂时不可用，请稍后重试。' }}</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="Refresh"
        :loading="isLoading || refreshing"
        :disabled="isLoading || refreshing"
        @click="retryLoad"
      >
        重试
      </el-button>
    </div>

    <section v-if="showTable" class="pw-panel" :aria-busy="isLoading">
      <div v-if="isLoading" class="pw-skeleton" role="status" aria-live="polite">
        <span class="sr-only">正在加载密码列表</span>
        <div v-for="n in 5" :key="`sk-${n}`" class="sk-row" aria-hidden="true">
          <span class="sk sk-check"></span>
          <span class="sk sk-avatar"></span>
          <span class="sk-cell sk-cell--wide">
            <span class="sk sk-line"></span>
            <span class="sk sk-line sk-line--short"></span>
          </span>
          <span class="sk-cell"><span class="sk sk-line"></span></span>
          <span class="sk-cell"><span class="sk sk-line"></span></span>
          <span class="sk sk-time"></span>
          <span class="sk sk-actions"></span>
        </div>
      </div>

      <table v-else class="pw-table" aria-label="已保存的密码">
        <caption class="sr-only">
          密码列表：选择、站点、账号、密码（默认隐藏）、关联 2FA、更新时间、最近登录成功时间与操作。
        </caption>
        <colgroup>
          <col />
          <col class="col-account" />
          <col class="col-password" />
          <col class="col-totp" />
          <col class="col-time" />
          <col class="col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col" class="th-site">
              <span class="th-site-inner">
                <el-checkbox
                  class="head-select"
                  :model-value="allSelected"
                  :indeterminate="someSelected"
                  :disabled="selectionLocked"
                  @change="toggleSelectAll"
                >
                  <span class="sr-only">全选当前列表</span>
                </el-checkbox>
                <span>站点</span>
              </span>
            </th>
            <th scope="col">账号</th>
            <th scope="col">密码</th>
            <th scope="col">关联 2FA</th>
            <th scope="col">更新时间</th>
            <th scope="col" class="th-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="item in filteredItems"
            :key="item.id"
            class="pw-row"
            :class="{ 'is-selected': isSelected(item.id) }"
          >
            <td class="cell-site" data-label="站点">
              <div class="site-cell">
                <el-checkbox
                  class="row-select"
                  :model-value="isSelected(item.id)"
                  :disabled="selectionLocked"
                  @change="(checked) => toggleSelect(item.id, checked)"
                >
                  <span class="sr-only">选择 {{ item.site }}</span>
                </el-checkbox>
                <span class="site-avatar" aria-hidden="true">{{ siteInitial(item.site) }}</span>
                <div class="site-text">
                  <strong :title="item.site">{{ item.site }}</strong>
                  <span class="site-domain" :title="item.domain">{{ item.domain || '—' }}</span>
                </div>
              </div>
            </td>
            <td class="cell-account" data-label="账号">
              <span class="ellipsis" :title="item.username">{{ item.username || '—' }}</span>
            </td>
            <td class="cell-password" data-label="密码">
              <div class="password-cell">
                <code
                  class="pw-value mono"
                  :class="{ 'is-revealed': isRevealed(item) }"
                  :aria-label="isRevealed(item) ? '密码明文' : '密码已隐藏'"
                >
                  {{ isRevealed(item) ? revealedPassword : MASKED_PASSWORD }}
                </code>
                <span v-if="isRevealed(item)" class="reveal-timer">
                  <el-icon aria-hidden="true"><Timer /></el-icon>
                  <span class="num">{{ revealRemaining }} 秒后隐藏</span>
                </span>
              </div>
            </td>
            <td class="cell-totp" data-label="关联 2FA">
              <el-tooltip
                v-if="item.totpId"
                :content="totpLabel(item.totpId)"
                placement="top"
                :show-after="300"
              >
                <span class="totp-tag">
                  <el-icon aria-hidden="true"><Timer /></el-icon>
                  <span class="ellipsis">{{ totpLabel(item.totpId) }}</span>
                </span>
              </el-tooltip>
              <span v-else class="muted">未关联</span>
            </td>
            <td class="cell-time" data-label="更新时间">
              <div class="time-cell">
                <span class="num pw-time">{{ formatDateTime(item.updatedAt) }}</span>
                <span
                  class="pw-last-used"
                  :title="item.lastUsedAt ? `最近登录成功：${formatDateTime(item.lastUsedAt)}` : '最近登录成功：暂无记录'"
                >
                  <span class="pw-last-used-label">最近登录</span>
                  <span class="num pw-last-used-value" :class="{ 'is-empty': !item.lastUsedAt }">
                    {{ item.lastUsedAt ? formatDateTime(item.lastUsedAt) : '暂无记录' }}
                  </span>
                </span>
              </div>
            </td>
            <td class="cell-actions" data-label="操作">
              <div class="action-bar">
                <el-tooltip content="复制账号" placement="top" :show-after="300">
                  <button
                    type="button"
                    class="icon-button"
                    :disabled="isBusy"
                    :aria-label="`复制 ${item.site} 的账号`"
                    @click="copyUsername(item)"
                  >
                    <el-icon aria-hidden="true">
                      <Loading v-if="isBusyAction(item, 'copy-username')" class="spin" />
                      <CopyDocument v-else />
                    </el-icon>
                  </button>
                </el-tooltip>
                <el-tooltip content="复制密码" placement="top" :show-after="300">
                  <button
                    type="button"
                    class="icon-button"
                    :disabled="isBusy"
                    :aria-label="`复制 ${item.site} 的密码`"
                    @click="copyPassword(item)"
                  >
                    <el-icon aria-hidden="true">
                      <Loading v-if="isBusyAction(item, 'copy-password')" class="spin" />
                      <Key v-else />
                    </el-icon>
                  </button>
                </el-tooltip>
                <el-tooltip
                  :content="isRevealed(item) ? '隐藏密码' : '显示密码（15 秒后自动隐藏）'"
                  placement="top"
                  :show-after="300"
                >
                  <button
                    type="button"
                    class="icon-button"
                    :class="{ 'is-active': isRevealed(item) }"
                    :disabled="isBusy"
                    :aria-label="isRevealed(item) ? `隐藏 ${item.site} 的密码` : `显示 ${item.site} 的密码`"
                    :aria-pressed="isRevealed(item)"
                    @click="toggleReveal(item)"
                  >
                    <el-icon aria-hidden="true">
                      <Loading v-if="isBusyAction(item, 'reveal')" class="spin" />
                      <Hide v-else-if="isRevealed(item)" />
                      <View v-else />
                    </el-icon>
                  </button>
                </el-tooltip>
                <el-tooltip content="编辑" placement="top" :show-after="300">
                  <button
                    type="button"
                    class="icon-button"
                    :disabled="isBusy"
                    :aria-label="`编辑 ${item.site}`"
                    @click="openEdit(item)"
                  >
                    <el-icon aria-hidden="true">
                      <Loading v-if="isBusyAction(item, 'edit')" class="spin" />
                      <Edit v-else />
                    </el-icon>
                  </button>
                </el-tooltip>
                <el-tooltip content="删除" placement="top" :show-after="300">
                  <button
                    type="button"
                    class="icon-button is-danger"
                    :disabled="isBusy"
                    :aria-label="`删除 ${item.site}`"
                    @click="confirmDelete(item)"
                  >
                    <el-icon aria-hidden="true">
                      <Loading v-if="isBusyAction(item, 'delete')" class="spin" />
                      <Delete v-else />
                    </el-icon>
                  </button>
                </el-tooltip>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <div v-else-if="isEmpty" class="page-empty">
      <span class="page-empty-icon" aria-hidden="true">
        <el-icon><Key /></el-icon>
      </span>
      <h3>还没有保存的密码</h3>
      <p>
        把常用站点的账号和密码存进来，服务端加密保存；需要时再临时查看或复制。也可以直接导入
        Chrome 密码管理器导出的 CSV 文件（先预览确认，再写入）。
      </p>
      <div class="empty-actions">
        <el-button
          :icon="Upload"
          :loading="importBusy"
          :disabled="saving || importBusy"
          @click="triggerImport"
        >
          {{ importButtonText }}
        </el-button>
        <el-button type="primary" :icon="Plus" :disabled="saving || importBusy" @click="openCreate">
          新建密码
        </el-button>
      </div>
    </div>

    <div v-else-if="isNoMatch" class="page-empty">
      <span class="page-empty-icon" aria-hidden="true">
        <el-icon><Search /></el-icon>
      </span>
      <h3>没有匹配的密码</h3>
      <p>没有找到包含「{{ search.trim() }}」的站点、账号或域名，换个关键词再试试。</p>
      <div class="empty-actions">
        <el-button :icon="Refresh" @click="clearSearch">清空搜索</el-button>
      </div>
    </div>

    <el-dialog
      v-model="previewVisible"
      :title="previewTitle"
      width="min(540px, calc(100vw - 32px))"
      append-to-body
      class="import-preview-dialog"
      :close-on-click-modal="false"
      :close-on-press-escape="!importing"
      :show-close="!importing"
      @closed="handlePreviewClosed"
    >
      <div v-if="previewData" class="import-preview">
        <p class="import-preview-lead">
          {{
            previewHasAdded
              ? '已读取所选 CSV 文件；确认前不会写入任何数据。'
              : '已读取所选 CSV 文件；本次未写入任何数据。'
          }}
        </p>
        <div class="import-metrics" role="group" aria-label="导入预览统计">
          <div class="import-metric">
            <span class="import-metric-label">共读取</span>
            <span class="import-metric-value"><strong class="num">{{ previewData.total }}</strong> 条</span>
          </div>
          <div class="import-metric import-metric--add">
            <span class="import-metric-label">将导入</span>
            <span class="import-metric-value"><strong class="num">{{ previewData.added }}</strong> 条</span>
          </div>
          <div class="import-metric">
            <span class="import-metric-label">跳过</span>
            <span class="import-metric-value"><strong class="num">{{ previewData.skipped }}</strong> 条</span>
          </div>
        </div>
        <p class="import-skip-detail">
          跳过明细：重复 <strong class="num">{{ previewData.duplicates }}</strong> 条、无效
          <strong class="num">{{ previewData.invalid }}</strong> 条。
        </p>
        <p v-if="previewHasAdded" class="import-note">
          将导入的密码与备注会在服务端加密保存；确认后才会写入，取消或关闭不会写入任何数据。
        </p>
        <div v-else class="import-note import-note--warn" role="status">
          <strong>没有可新增的密码</strong>
          <span>{{ previewNoAddReason }}</span>
        </div>
      </div>

      <template #footer>
        <div class="dialog-actions">
          <template v-if="previewHasAdded">
            <el-button :disabled="importing" @click="cancelPreview">取消</el-button>
            <el-button
              type="primary"
              :loading="importing"
              :disabled="importing"
              @click="confirmImport"
            >
              {{ importing ? '正在导入…' : `确认导入 ${previewAddedCount} 条` }}
            </el-button>
          </template>
          <el-button v-else type="primary" :disabled="importing" @click="cancelPreview">
            知道了
          </el-button>
        </div>
      </template>
    </el-dialog>

    <el-dialog
      v-model="dialogVisible"
      :title="isEdit ? '编辑密码' : '新建密码'"
      width="min(640px, calc(100vw - 32px))"
      append-to-body
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
      :show-close="!saving"
      class="password-dialog"
      @closed="resetDialogFields"
    >
      <div class="dialog-body">
        <div v-if="serverError" class="form-alert" role="alert">
          <el-icon aria-hidden="true"><Warning /></el-icon>
          <span>{{ serverError }}</span>
        </div>
        <el-form
          ref="formRef"
          class="password-form"
          :model="form"
          :rules="rules"
          label-position="top"
          hide-required-asterisk
          :disabled="saving"
          @submit.prevent
        >
          <div class="form-grid">
            <el-form-item label="站点名称" prop="site">
              <el-input
                v-model="form.site"
                name="site"
                placeholder="例如：GitHub"
                maxlength="200"
                autocomplete="off"
              />
            </el-form-item>
            <el-form-item label="网址（可选）" prop="url">
              <el-input
                v-model="form.url"
                name="url"
                placeholder="https://example.com"
                maxlength="4096"
                autocomplete="off"
                @input="handleUrlInput"
                @blur="normalizeUrlOnBlur"
              />
              <p class="field-hint">填写后自动解析域名，也可以手动改下面的域名。</p>
            </el-form-item>
            <el-form-item label="域名" prop="domain">
              <el-input
                v-model="form.domain"
                name="domain"
                placeholder="例如：github.com"
                maxlength="255"
                autocomplete="off"
                @blur="normalizeDomainOnBlur"
              />
            </el-form-item>
            <el-form-item label="账号" prop="username">
              <el-input
                v-model="form.username"
                name="username"
                placeholder="登录账号或邮箱"
                maxlength="200"
                autocomplete="off"
              />
            </el-form-item>
            <el-form-item class="span-2" label="密码" prop="password">
              <div class="field-with-action">
                <el-input
                  :key="`password-input-${passwordInputKey}`"
                  v-model="form.password"
                  name="password"
                  type="password"
                  show-password
                  autocomplete="new-password"
                  maxlength="1024"
                  :placeholder="isEdit ? '留空表示不修改当前密码' : '输入密码，或点右侧生成强密码'"
                />
                <el-button :icon="MagicStick" :disabled="saving" @click="generatePassword">
                  生成强密码
                </el-button>
              </div>
              <p class="field-hint">{{ passwordHintText }}</p>
            </el-form-item>
            <el-form-item class="span-2" label="备注（可选）" prop="notes">
              <el-input
                v-model="form.notes"
                name="notes"
                type="textarea"
                :rows="3"
                maxlength="10000"
                placeholder="例如：安全问题提示、恢复码存放位置（建议不要写明文密码）"
              />
            </el-form-item>
            <el-form-item class="span-2" label="关联 2FA（可选）" prop="totpId">
              <el-select
                v-model="form.totpId"
                class="field-control"
                placeholder="不关联 2FA"
                clearable
                filterable
                :loading="totpState === 'loading'"
                :disabled="saving"
                no-data-text="暂无 2FA 条目"
              >
                <el-option
                  v-for="option in dialogTotpOptions"
                  :key="option.value"
                  :label="option.label"
                  :value="option.value"
                />
              </el-select>
              <p class="field-hint">
                {{ totpHintText }}
                <router-link
                  v-if="totpState === 'ready' && !totpOptions.length"
                  class="hint-link"
                  :to="{ name: 'totp' }"
                >
                  去添加 2FA
                </router-link>
              </p>
            </el-form-item>
          </div>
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
            {{ isEdit ? '保存修改' : '保存密码' }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="../styles/views/passwords.css"></style>
