<script setup>
/**
 * 2FA 管理页：从构建产物还原。
 * 卡片列表 + 新建/编辑弹窗；验证码完全由服务端计算，页面只负责展示、复制与倒计时。
 * 倒计时以 /api/totp/codes 返回的 now 校准本机时钟；到期自动重新拉取；页面隐藏时暂停定时器。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  ArrowDown,
  Camera,
  Check,
  CircleClose,
  Close,
  CopyDocument,
  Delete,
  Download,
  Edit,
  InfoFilled,
  Link as LinkIcon,
  Loading,
  Plus,
  Refresh,
  Share,
  Timer,
  Upload,
  Warning,
} from '@element-plus/icons-vue'
import {
  createTotp,
  deleteTotp,
  exportTotp,
  listTotp,
  listTotpCodes,
  updateTotp,
} from '../api/client.js'
import { useAuth } from '../composables/useAuth.js'
import { copyText, firstChar, groupCode } from '../utils/format.js'
import {
  MAX_SECRET_LENGTH,
  normalizeAlgorithm,
  normalizeDigits,
  normalizePeriod,
  parseOtpauthUri,
  resolveTotpOptions,
  validateSecretValue,
} from './totp/otpauth.js'
import { decodeQrFromImageFile, scanVideoFrame } from './totp/qr-code.js'
import { renderQrToCanvas } from './totp/qr-encode.js'
import {
  pickDroppedImage,
  planClipboardPaste,
  transferHasFiles,
  validateImageFileSize,
} from './totp/qr-input.js'

/* ----------------------------- 常量与纯函数 ----------------------------- */

const REFRESH_THROTTLE = 4000
const RING_RADIUS = 20
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

/** 批量删除并发上限：同时最多发出 4 个删除请求，避免瞬时压力过大 */
const BATCH_DELETE_CONCURRENCY = 4

/** 摄像头扫码抽帧间隔（毫秒）。 */
const CAMERA_SCAN_INTERVAL = 250

/** 验证码按位数分组展示；空值显示占位符。 */
function formatCode(code, digits = 6) {
  const text = String(code ?? '').trim()
  if (text === '') return '—'
  return groupCode(text, digits) || '—'
}

/** 把用户输入的域名归一化：去协议、路径、端口、www 与首尾点，并转小写。 */
function normalizeDomainInput(value) {
  let text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (text === '') return ''
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  text = text.split(/[/?#]/, 1)[0] || ''
  text = text.replace(/:\d+$/, '')
  text = text.replace(/^www\./, '')
  return text.replace(/^\.+/, '').replace(/\.+$/, '')
}

/* ----------------------------- 页面状态 ----------------------------- */

const router = useRouter()
const { clearSession } = useAuth()

const status = ref('loading') // loading | error | success
const list = ref([]) // GET /api/totp 的 items（不含密钥）
const entries = ref([]) // 合并 list 与 codes 后的条目（含 deadline）
const loadError = ref('')
const refreshError = ref('')
const refreshing = ref(false)
const skewMs = ref(0) // 服务端时间 - 本机时间（毫秒）
const clockMs = ref(Date.now())

const dialogVisible = ref(false)
const dialogMode = ref('create')
const dialogItem = ref(null)
const saving = ref(false)
const saveError = ref('')
const deletingId = ref('')

/** 批量选择：选中的条目 id 集合（只保留当前列表仍存在的项） */
const selectedIds = ref(new Set())
/** 批量删除进行中（含全部请求结束后的列表刷新阶段） */
const batchDeleting = ref(false)
/** 批量删除进度：目标总数与已完成（成功 + 失败）数，仅用于进度提示 */
const batchTotal = ref(0)
const batchDone = ref(0)

/* 分享导出（otpauth 链接 / 二维码）：otpauth 含密钥明文，只在弹窗打开期间保存在内存中 */
const shareVisible = ref(false)
const shareLoading = ref(false)
const shareError = ref('')
const shareOtpauth = ref('')
const shareQrError = ref('')
const shareItem = ref(null)
const shareQrCanvas = ref(null)
let shareSeq = 0

let alive = true
let requestSeq = 0
let timer = null
let lastRefreshFailAt = 0

const isLoading = computed(() => status.value === 'loading')
const isError = computed(() => status.value === 'error')
const hasRefreshError = computed(() => status.value === 'success' && !!refreshError.value)
const isEmpty = computed(() => status.value === 'success' && entries.value.length === 0)

/** 本机时间换算出的服务端“当前秒”。 */
const nowSeconds = computed(() => Math.floor(clockMs.value / 1000) + skewMs.value)

/** 下一次需要重新拉取验证码的服务端秒（取所有条目的最早截止时间）。 */
const nextDeadline = computed(() => {
  let earliest = null
  for (const entry of entries.value) {
    const deadline = Number(entry.deadline)
    if (entry.deadline === null || !Number.isFinite(deadline)) continue
    if (earliest === null || deadline < earliest) earliest = deadline
  }
  return earliest
})

/** 卡片渲染所需的派生字段。 */
const cards = computed(() =>
  entries.value.map((entry) => {
    const deadline = Number(entry.deadline)
    const rawRemaining =
      entry.deadline !== null && Number.isFinite(deadline)
        ? Math.max(0, Math.min(entry.period, deadline - nowSeconds.value))
        : 0
    const remaining = Math.min(entry.period, Math.max(0, Math.floor(rawRemaining)))
    const expired = remaining <= 0
    const urgent = !expired && remaining <= 5
    const progress = Math.min(1, Math.max(0, remaining / entry.period))
    const issuer = entry.issuer.trim()
    const account = entry.account.trim()
    const displayName = issuer !== '' ? issuer : account || '未命名'
    return {
      ...entry,
      remaining,
      expired,
      urgent,
      dashOffset: RING_CIRCUMFERENCE * (1 - progress),
      displayName,
      accountText: account,
      domainText: entry.domain.trim(),
      avatar: firstChar(displayName, '2'),
      currentText: expired ? '—' : formatCode(entry.currentCode, entry.digits),
      nextText: expired ? '—' : formatCode(entry.nextCode, entry.digits),
      canCopyCurrent: !expired && !!entry.currentCode,
      canCopyNext: !expired && !!entry.nextCode,
      statusText: expired
        ? refreshing.value
          ? '验证码已过期，正在刷新…'
          : '验证码已过期，等待刷新'
        : refreshing.value
          ? '正在刷新验证码…'
          : `剩余 ${remaining} 秒`,
      busy: deletingId.value === entry.id,
    }
  }),
)

/* ----------------------------- 批量选择派生状态 ----------------------------- */

/** 当前列表中可被选中的 id（2FA 页无搜索/过滤，即全部条目） */
const cardIds = computed(() => cards.value.map((card) => card.id))
/** 仅用于监听条目集合变化（cards 每秒都会重算，用 id 串避免每秒触发） */
const cardIdKey = computed(() => cardIds.value.join('\u0001'))
const selectedCount = computed(() => selectedIds.value.size)
const allSelected = computed(
  () => cardIds.value.length > 0 && cardIds.value.every((id) => selectedIds.value.has(id)),
)
const someSelected = computed(() => selectedCount.value > 0 && !allSelected.value)
/** 加载、保存、单条删除或批量删除进行中时，不允许改动选择 */
const selectionLocked = computed(
  () => isLoading.value || saving.value || deletingId.value !== '' || batchDeleting.value,
)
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
  () => selectedCount.value === 0 || selectionLocked.value || dialogVisible.value,
)

/* ----------------------------- 401 与数据合并 ----------------------------- */

function handleUnauthorized(error) {
  if (error?.status !== 401) return false
  clearSession()
  router.replace({ name: 'login', query: { redirect: '/totp' } }).catch(() => {})
  return true
}

function compareEntries(a, b) {
  const byIssuer = String(a.issuer || '').localeCompare(String(b.issuer || ''), 'zh-CN', {
    sensitivity: 'base',
  })
  if (byIssuer !== 0) return byIssuer
  const byAccount = String(a.account || '').localeCompare(String(b.account || ''), 'zh-CN', {
    sensitivity: 'base',
  })
  if (byAccount !== 0) return byAccount
  return String(a.id || '').localeCompare(String(b.id || ''))
}

/** 把一条列表元数据与对应验证码合并；deadline 为服务端秒。 */
function buildEntry(listItem, codeItem, serverNow) {
  const meta = listItem && typeof listItem === 'object' ? listItem : {}
  const code = codeItem && typeof codeItem === 'object' ? codeItem : null
  const source = code || meta
  const period = normalizePeriod(code?.period) || normalizePeriod(meta.period) || 30
  const digits = normalizeDigits(code?.digits) || normalizeDigits(meta.digits) || 6
  const algorithm =
    normalizeAlgorithm(code?.algorithm) || normalizeAlgorithm(meta.algorithm) || 'SHA1'
  let deadline = null
  const remaining = Number(code?.remaining)
  if (code && Number.isFinite(remaining)) {
    deadline = serverNow + Math.min(period, Math.max(1, remaining))
  }
  return {
    id: String(source.id || meta.id || ''),
    issuer: typeof source.issuer === 'string' ? source.issuer : '',
    account: typeof source.account === 'string' ? source.account : '',
    domain: typeof source.domain === 'string' ? source.domain : '',
    algorithm,
    digits,
    period,
    currentCode: typeof code?.currentCode === 'string' ? code.currentCode : '',
    nextCode: typeof code?.nextCode === 'string' ? code.nextCode : '',
    createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : '',
    updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : '',
    deadline,
  }
}

function mergeEntries(listItems, codeItems, serverNow) {
  const items = Array.isArray(listItems)
    ? listItems.filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          item.id !== '',
      )
    : []
  const codes = Array.isArray(codeItems)
    ? codeItems.filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          item.id !== '',
      )
    : []
  const byId = new Map(codes.map((item) => [item.id, item]))
  const seen = new Set()
  const merged = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(buildEntry(item, byId.get(item.id), serverNow))
  }
  for (const code of codes) {
    if (seen.has(code.id)) continue
    seen.add(code.id)
    merged.push(buildEntry(null, code, serverNow))
  }
  return merged.sort(compareEntries)
}

/** 用服务端 now 校准时钟，并重建条目与截止时间。 */
function applyCodes(payload, startedAt) {
  const now = Number(payload?.now)
  if (!Number.isFinite(now)) {
    throw new Error('验证码接口返回格式异常，请稍后重试。')
  }
  const receivedAt = Date.now()
  const midpointSeconds = Math.floor((startedAt + receivedAt) / 2000)
  skewMs.value = now - midpointSeconds
  entries.value = mergeEntries(list.value, payload?.entries, now)
  clockMs.value = receivedAt
}

/* ----------------------------- 定时器与拉取 ----------------------------- */

function stopTimer() {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
}

/** 每秒刷新本机时钟；最早的一条到期后重新拉取验证码。 */
function tick() {
  clockMs.value = Date.now()
  if (status.value !== 'success' || refreshing.value || batchDeleting.value) return
  const deadline = nextDeadline.value
  if (deadline === null) return
  if (Math.floor(clockMs.value / 1000) + skewMs.value < deadline) return
  if (Date.now() - lastRefreshFailAt < REFRESH_THROTTLE) return
  refreshCodes()
}

function startTimer() {
  stopTimer()
  if (document.hidden) return
  tick()
  timer = window.setInterval(tick, 1000)
}

/** 只重新拉取验证码（不重拉列表）；到期自动刷新与手动重试共用。 */
async function refreshCodes() {
  if (refreshing.value || status.value !== 'success' || batchDeleting.value) return
  const seq = requestSeq
  refreshing.value = true
  const startedAt = Date.now()
  try {
    const payload = await listTotpCodes()
    if (!alive || seq !== requestSeq) return
    applyCodes(payload, startedAt)
    refreshError.value = ''
    lastRefreshFailAt = 0
  } catch (error) {
    if (!alive || seq !== requestSeq) return
    lastRefreshFailAt = Date.now()
    if (handleUnauthorized(error)) return
    refreshError.value = error?.message || '验证码刷新失败，请稍后重试。'
  } finally {
    if (alive && seq === requestSeq) refreshing.value = false
  }
}

/** 全量加载：同时拉列表与验证码，重置状态并启动定时器。 */
async function loadAll() {
  const seq = requestSeq + 1
  requestSeq = seq
  refreshing.value = false
  status.value = 'loading'
  loadError.value = ''
  resetCopiedState()
  const startedAt = Date.now()
  try {
    const [listPayload, codesPayload] = await Promise.all([listTotp(), listTotpCodes()])
    if (!alive || seq !== requestSeq) return
    list.value = Array.isArray(listPayload?.items) ? listPayload.items : []
    applyCodes(codesPayload, startedAt)
    status.value = 'success'
    loadError.value = ''
    refreshError.value = ''
    lastRefreshFailAt = 0
    startTimer()
  } catch (error) {
    if (!alive || seq !== requestSeq) return
    if (handleUnauthorized(error)) return
    loadError.value = error?.message || '2FA 数据加载失败，请稍后重试。'
    status.value = 'error'
    stopTimer()
  }
}

function onManualRefresh() {
  if (isLoading.value || refreshing.value || batchDeleting.value) return
  loadAll()
}

function onRetryLoad() {
  if (isLoading.value || batchDeleting.value) return
  loadAll()
}

function onRetryCodes() {
  if (refreshing.value || batchDeleting.value) return
  refreshCodes()
}

/** 页面隐藏时暂停定时器；重新可见时立即校准并可能触发刷新。 */
function handleVisibilityChange() {
  if (document.hidden) {
    stopTimer()
    return
  }
  if (status.value === 'success') startTimer()
}

/* ----------------------------- 复制反馈 ----------------------------- */

const copied = reactive({}) // { [id]: 'current' | 'next' }
const copyTimers = new Map()

function resetCopiedState() {
  for (const timerId of copyTimers.values()) window.clearTimeout(timerId)
  copyTimers.clear()
  for (const key of Object.keys(copied)) delete copied[key]
}

async function copyCode(card, target) {
  const isCurrent = target === 'current'
  const code = isCurrent ? card.currentCode : card.nextCode
  if (card.expired || !code) {
    ElMessage.warning('验证码已过期，请等待刷新后再复制')
    return
  }
  const ok = await copyText(code)
  if (!ok) {
    ElMessage.warning('复制失败，请手动选择验证码复制')
    return
  }
  copied[card.id] = target
  ElMessage.success({
    message: isCurrent ? '当前验证码已复制' : '下一个验证码已复制',
    duration: 1500,
  })
  const previous = copyTimers.get(card.id)
  if (previous) window.clearTimeout(previous)
  const timerId = window.setTimeout(() => {
    if (copied[card.id] === target) delete copied[card.id]
    copyTimers.delete(card.id)
  }, 1600)
  copyTimers.set(card.id, timerId)
}

/* ----------------------------- 新建 / 编辑弹窗 ----------------------------- */

const form = reactive({
  issuer: '',
  account: '',
  secret: '',
  algorithm: 'SHA1',
  digits: 6,
  period: 30,
  domain: '',
})
const formRef = ref(null)

/** 添加方式：扫码/图片 或 粘贴链接（仅新建时可用）；编辑时密钥改动统一走高级选项。 */
const method = ref('scan')
const linkInput = ref('')
const linkError = ref('')
const advancedOpen = ref(false)
const imageInputRef = ref(null)
const uploadPreviewUrl = ref('')
const uploadFileName = ref('')
const uploadError = ref('')
const uploadBusy = ref(false)
const dragActive = ref(false)

const cameraVideoRef = ref(null)
const cameraActive = ref(false)
const cameraStarting = ref(false)
const cameraError = ref('')
const cameraNotice = ref('')

// 以下为不走响应式的内部状态：媒体流、抽帧定时器、解码取消句柄与自动填充标记。
let uploadSeq = 0
let uploadAbort = null
let dragDepth = 0
let busyNoticeAt = 0
let cameraToken = 0
let cameraStream = null
let cameraTimer = null
let cameraCanvas = null
let autoIssuer = ''
let autoAccount = ''

const scrollIntoViewOptions = { block: 'nearest' }
const isEdit = computed(() => dialogMode.value === 'edit')
const parsedSecret = computed(() => parseOtpauthUri(form.secret))
const hasRecognizedUri = computed(() => parsedSecret.value.ok)
const recognizedSummary = computed(() => {
  if (!hasRecognizedUri.value) return ''
  const issuer = form.issuer.trim()
  const account = form.account.trim()
  if (issuer && account) return `${issuer} · ${account}`
  return issuer || account || ''
})
const recognizedHint = computed(() =>
  hasRecognizedUri.value && !form.issuer.trim() && !form.account.trim()
    ? '链接中未包含名称与账号，请在下方补填名称或账号。'
    : '密钥与验证参数已自动识别，可在下方修改名称、账号和关联域名。',
)
const secretPlaceholder = computed(() =>
  isEdit.value
    ? '留空表示不修改密钥；需要更换时粘贴新的 otpauth://totp/… 链接或 Base32 密钥'
    : '手动兜底：填写 Base32 密钥（可含空格、小写、= 填充）或粘贴 otpauth://totp/… 链接',
)
const cameraButtonLabel = computed(() => {
  if (cameraActive.value) return '停止扫码'
  if (cameraStarting.value) return '取消打开'
  if (cameraError.value !== '') return '重新打开摄像头'
  return '打开摄像头扫码'
})
const cameraStatusText = computed(() => {
  if (cameraStarting.value) return '正在请求摄像头权限，请在浏览器提示中点击「允许」…'
  return (
    cameraNotice.value ||
    '正在扫码：请将 2FA 二维码完整放入画面，识别成功后会自动停止摄像头。'
  )
})

function fillForm() {
  const item = dialogItem.value || {}
  form.issuer = typeof item.issuer === 'string' ? item.issuer : ''
  form.account = typeof item.account === 'string' ? item.account : ''
  form.secret = ''
  form.algorithm = normalizeAlgorithm(item.algorithm) || 'SHA1'
  form.digits = normalizeDigits(item.digits) || 6
  form.period = normalizePeriod(item.period) || 30
  form.domain = typeof item.domain === 'string' ? item.domain : ''
}

function validateIssuer(_rule, _value, callback) {
  if (form.issuer.trim() === '' && form.account.trim() === '') {
    callback(new Error('名称与账号至少填写一项'))
    return
  }
  callback()
}

function validateSecret(_rule, value, callback) {
  const message = validateSecretValue(value, { edit: isEdit.value })
  if (message) callback(new Error(message))
  else callback()
}

const rules = computed(() => ({
  issuer: [{ validator: validateIssuer, trigger: 'blur' }],
  secret: [{ validator: validateSecret, trigger: 'blur' }],
}))

function handleIssuerInput() {
  formRef.value?.clearValidate('issuer')
}

function handleAccountInput() {
  if (form.issuer.trim() === '' && form.account.trim() !== '') {
    formRef.value?.clearValidate('issuer')
  }
}

/**
 * 把解析出的 otpauth URI 字段填入表单。
 * - 新建：算法/位数/周期按链接自动识别，链接未指定时用默认值（SHA1 / 6 / 30）；
 * - 编辑：链接未指定的字段保留表单已有值；
 * - 名称/账号：链接提供了就覆盖；没提供时，如果当前值来自上一次自动填充则清空，
 *   用户手动填写的值保持不变，避免新链接缺少 issuer/account 时残留旧值。
 */
function applyParsedUri(parsed) {
  const nextIssuer = parsed.issuer || ''
  const nextAccount = parsed.account || ''
  if (nextIssuer !== '') {
    form.issuer = nextIssuer
  } else if (form.issuer === autoIssuer) {
    form.issuer = ''
  }
  autoIssuer = nextIssuer
  if (nextAccount !== '') {
    form.account = nextAccount
  } else if (form.account === autoAccount) {
    form.account = ''
  }
  autoAccount = nextAccount

  const options = resolveTotpOptions(parsed, { existing: isEdit.value ? form : null })
  form.algorithm = options.algorithm
  form.digits = options.digits
  form.period = options.period
  formRef.value?.clearValidate('issuer')
}

/** 新的识别失败时，丢弃上一次识别出的 URI，避免页面继续展示/提交旧摘要。 */
function invalidateRecognizedUri() {
  if (!/^otpauth:\/\//i.test(form.secret.trim())) return
  form.secret = ''
  formRef.value?.clearValidate('secret')
}

/**
 * 把扫码 / 上传图片 / 粘贴链接得到的文本作为 otpauth URI 识别并填充。
 * 成功返回 { ok: true, parsed }，并清空各来源的错误提示；失败只返回错误，不改表单。
 */
function acceptRecognizedText(rawText, { notOtpError = '' } = {}) {
  const text = String(rawText ?? '').trim()
  if (text === '') return { ok: false, error: '未获取到可识别的内容，请重试' }
  if (text.length > MAX_SECRET_LENGTH) return { ok: false, error: '链接内容不能超过 8192 个字符' }
  if (!/^otpauth:\/\//i.test(text)) {
    return {
      ok: false,
      error:
        notOtpError ||
        '这不是 otpauth:// 链接；请粘贴 2FA 的 otpauth://totp/ 链接，Base32 密钥请在「高级选项」中填写',
    }
  }
  const parsed = parseOtpauthUri(text)
  if (!parsed.ok) return { ok: false, error: parsed.error }

  stopCamera()
  form.secret = text
  applyParsedUri(parsed)
  cameraError.value = ''
  cameraNotice.value = ''
  uploadError.value = ''
  linkError.value = ''
  formRef.value?.clearValidate('secret')
  return { ok: true, parsed }
}

/** 在高级选项中输入/粘贴链接：只要内容合法就同步填充对应字段（仍可继续手动修改）。 */
function handleSecretInput() {
  formRef.value?.clearValidate('secret')
  const text = form.secret.trim()
  if (!/^otpauth:\/\//i.test(text)) return
  const parsed = parseOtpauthUri(text)
  if (!parsed.ok) return
  stopCamera()
  applyParsedUri(parsed)
  cameraError.value = ''
  cameraNotice.value = ''
  uploadError.value = ''
  linkError.value = ''
}

/* ----------------------------- 摄像头扫码 / 上传图片 / 粘贴链接 ----------------------------- */

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== 'function') return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // 忽略单个轨道停止失败
    }
  }
}

/** 停止摄像头：清空 srcObject、停止全部媒体轨道并取消抽帧定时器。 */
function stopCamera({ clearError = true } = {}) {
  cameraToken += 1
  if (cameraTimer !== null) {
    window.clearTimeout(cameraTimer)
    cameraTimer = null
  }
  if (cameraStream) {
    stopMediaStream(cameraStream)
    cameraStream = null
  }
  const video = cameraVideoRef.value
  if (video) {
    try {
      video.pause()
    } catch {
      // 忽略：视频尚未开始播放
    }
    try {
      video.srcObject = null
    } catch {
      // 忽略：部分旧浏览器不允许置空
    }
  }
  if (cameraCanvas) {
    cameraCanvas.width = 0
    cameraCanvas.height = 0
    cameraCanvas = null
  }
  cameraActive.value = false
  cameraStarting.value = false
  cameraNotice.value = ''
  if (clearError) cameraError.value = ''
}

function cameraSupportMessage() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return '当前环境不支持摄像头扫码，请改用「上传二维码图片」或「粘贴 otpauth:// 链接」'
  }
  if (window.isSecureContext === false) {
    return '当前页面不是 HTTPS 或 localhost 安全连接，浏览器禁止使用摄像头；请通过 HTTPS 访问，或改用「上传二维码图片」/「粘贴 otpauth:// 链接」'
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return '当前浏览器不支持摄像头扫码，请改用「上传二维码图片」或「粘贴 otpauth:// 链接」'
  }
  return ''
}

function cameraRequestErrorMessage(error) {
  const name = String(error?.name || '')
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return '摄像头权限被拒绝。请在浏览器地址栏的站点权限中允许使用摄像头后重试，或改用「上传二维码图片」/「粘贴 otpauth:// 链接」'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return '未检测到可用的摄像头，请改用「上传二维码图片」或「粘贴 otpauth:// 链接」'
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return '摄像头无法启动，可能正被其他程序占用；请关闭占用摄像头的程序后重试，或改用其他方式'
  }
  return '无法打开摄像头，请检查浏览器权限与摄像头设备后重试，或改用「上传二维码图片」/「粘贴 otpauth:// 链接」'
}

function cameraWanted() {
  return (
    dialogVisible.value &&
    dialogMode.value === 'create' &&
    method.value === 'scan' &&
    !saving.value
  )
}

/** 当前是否可以接收拖入 / 粘贴的二维码图片（新建弹窗、未保存、未在解码中）。 */
const canAcceptImageDrop = computed(
  () => dialogVisible.value && !isEdit.value && !saving.value && !uploadBusy.value,
)

function scheduleCameraTick(token) {
  if (cameraTimer !== null) return
  cameraTimer = window.setTimeout(() => {
    cameraTimer = null
    if (token !== cameraToken || !cameraActive.value) return
    const video = cameraVideoRef.value
    if (
      video &&
      cameraCanvas &&
      video.readyState >= 2 &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      let text = ''
      try {
        text = scanVideoFrame(video, cameraCanvas)
      } catch {
        text = ''
      }
      if (token !== cameraToken || !cameraActive.value) return
      if (text !== '') {
        if (/^otpauth:\/\//i.test(text)) {
          stopCamera()
          const result = acceptRecognizedText(text, {
            notOtpError: '识别到的二维码不是 2FA 的 otpauth://totp/ 链接，请对准 2FA 设置二维码重试',
          })
          if (!result.ok) {
            invalidateRecognizedUri()
            cameraError.value = result.error
          }
          return
        }
        cameraNotice.value = '识别到的不是 otpauth:// 的 2FA 二维码，请重新对准 2FA 设置二维码'
      }
    }
    if (token === cameraToken && cameraActive.value) scheduleCameraTick(token)
  }, CAMERA_SCAN_INTERVAL)
}

async function startCamera() {
  if (cameraStarting.value || cameraActive.value) return
  const environmentMessage = cameraSupportMessage()
  if (environmentMessage) {
    cameraError.value = environmentMessage
    return
  }
  cameraError.value = ''
  cameraNotice.value = ''
  cameraStarting.value = true
  const token = ++cameraToken
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    })
  } catch (error) {
    if (token !== cameraToken) return
    cameraStarting.value = false
    cameraError.value = cameraRequestErrorMessage(error)
    return
  }
  // 等待权限期间可能已关闭弹窗、切换方式或停止扫码：立即释放刚拿到的流。
  if (token !== cameraToken || !cameraWanted()) {
    stopMediaStream(stream)
    return
  }
  cameraStream = stream
  cameraStarting.value = false
  cameraActive.value = true
  await nextTick()
  if (token !== cameraToken) {
    stopMediaStream(stream)
    return
  }
  const video = cameraVideoRef.value
  if (!video) {
    stopCamera({ clearError: false })
    cameraError.value = '无法显示摄像头画面，请重试或改用「上传二维码图片」/「粘贴 otpauth:// 链接」'
    return
  }
  try {
    video.srcObject = stream
    await video.play()
  } catch {
    if (token !== cameraToken) return
    stopCamera({ clearError: false })
    cameraError.value = '无法播放摄像头画面，请检查浏览器权限后重试，或改用「上传二维码图片」/「粘贴 otpauth:// 链接」'
    return
  }
  if (token !== cameraToken) return
  const videoTracks = typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : []
  if (!videoTracks || videoTracks.length === 0) {
    stopCamera({ clearError: false })
    cameraError.value = '摄像头没有提供视频画面，请改用「上传二维码图片」或「粘贴 otpauth:// 链接」'
    return
  }
  videoTracks[0].addEventListener('ended', () => {
    if (token !== cameraToken || !cameraActive.value) return
    stopCamera({ clearError: false })
    cameraError.value = '摄像头连接已断开，请重新打开摄像头，或改用「上传二维码图片」/「粘贴 otpauth:// 链接」'
  })
  cameraCanvas = document.createElement('canvas')
  scheduleCameraTick(token)
}

function toggleCamera() {
  if (cameraStarting.value || cameraActive.value) {
    stopCamera()
    return
  }
  startCamera()
}

function abortUploadDecode() {
  if (uploadAbort) {
    try {
      uploadAbort.abort()
    } catch {
      // 忽略取消异常
    }
    uploadAbort = null
  }
}

/** 清空已选图片预览并取消仍在进行的图片解码。 */
function clearUploadPreview() {
  uploadSeq += 1
  abortUploadDecode()
  if (uploadPreviewUrl.value) {
    try {
      URL.revokeObjectURL(uploadPreviewUrl.value)
    } catch {
      // 忽略释放失败
    }
  }
  uploadPreviewUrl.value = ''
  uploadFileName.value = ''
  uploadError.value = ''
  uploadBusy.value = false
}

function chooseImage() {
  if (saving.value) return
  stopCamera()
  cameraNotice.value = ''
  imageInputRef.value?.click()
}

/**
 * 识别一张二维码图片：点选上传、拖拽、粘贴共用这一条流程。
 * 复用原有的预览 / 解码取消 / 错误提示 / 自动填充逻辑，三种入口只负责把 File 交进来。
 */
async function processQrImageFile(file, { fallbackName = '二维码图片' } = {}) {
  if (!file) return

  stopCamera()
  cameraError.value = ''
  cameraNotice.value = ''
  linkError.value = ''
  clearUploadPreview()

  // 先校验大小，避免为超大图片创建预览、占用移动端内存。
  const sizeError = validateImageFileSize(file)
  if (sizeError) {
    uploadError.value = sizeError
    return
  }

  const seq = ++uploadSeq
  uploadFileName.value =
    typeof file.name === 'string' && file.name.trim() !== '' ? file.name.trim() : fallbackName
  try {
    uploadPreviewUrl.value = URL.createObjectURL(file)
  } catch {
    uploadPreviewUrl.value = ''
  }
  uploadBusy.value = true
  let controller = null
  if (typeof AbortController === 'function') {
    controller = new AbortController()
    uploadAbort = controller
  }
  let result
  try {
    result = await decodeQrFromImageFile(file, controller ? { signal: controller.signal } : {})
  } catch {
    result = {
      ok: false,
      error: '识别图片时出错，请换一张图片重试，或改用摄像头扫码 / 粘贴链接',
    }
  }
  if (uploadAbort === controller) uploadAbort = null
  if (seq !== uploadSeq || !dialogVisible.value) return
  uploadBusy.value = false
  if (!result.ok) {
    uploadError.value = result.error || '未能识别图片中的二维码，请换一张图片重试'
    invalidateRecognizedUri()
    return
  }
  const accepted = acceptRecognizedText(result.text, {
    notOtpError: '识别到的二维码不是 2FA 的 otpauth://totp/ 链接，请确认使用的是 2FA 设置二维码',
  })
  if (!accepted.ok) {
    uploadError.value = accepted.error
    invalidateRecognizedUri()
    return
  }
  uploadError.value = ''
}

async function handleImageChange(event) {
  const input = event?.target
  const file = input?.files && input.files[0] ? input.files[0] : null
  if (input) input.value = ''
  if (!file) return
  await processQrImageFile(file)
}

/* ----------------------------- 拖拽图片 / 粘贴图片 ----------------------------- */

function resetDragState() {
  dragDepth = 0
  dragActive.value = false
}

/** 图片处理中再次拖入 / 粘贴时给一个节流的小提示。 */
function notifyImageInputBusy() {
  const now = Date.now()
  if (now - busyNoticeAt < 1200) return
  busyNoticeAt = now
  ElMessage.info({ message: '正在识别二维码图片，请稍候…', duration: 1200 })
}

/**
 * 拖拽 / 粘贴入口的输入错误：扫码方式下显示在图片区域内（并清掉上一张预览），
 * 链接方式下用轻提示，避免错误信息藏在当前不可见的扫码面板里。
 */
function reportImageInputError(message, { keepPreview = false } = {}) {
  if (method.value === 'scan' && !keepPreview) {
    clearUploadPreview()
    uploadError.value = message
    return
  }
  ElMessage.warning({ message, duration: 2800 })
}

function handleDragEnter(event) {
  if (!transferHasFiles(event?.dataTransfer)) return
  if (!canAcceptImageDrop.value) return
  event.preventDefault()
  dragDepth += 1
  dragActive.value = true
}

function handleDragOver(event) {
  const transfer = event?.dataTransfer
  if (!transferHasFiles(transfer)) return
  // 必须阻止默认行为，浏览器才不会把图片当新页面打开，也才会触发 drop。
  event.preventDefault()
  try {
    transfer.dropEffect = canAcceptImageDrop.value ? 'copy' : 'none'
  } catch {
    // 忽略：部分浏览器不允许写入 dropEffect
  }
  // 兜底：个别浏览器 dragenter 计数缺失时，dragover 也能点亮高亮。
  if (canAcceptImageDrop.value && !dragActive.value) {
    dragDepth = Math.max(dragDepth, 1)
    dragActive.value = true
  }
}

function handleDragLeave(event) {
  if (dragDepth === 0 && !dragActive.value) return
  const current = event?.currentTarget
  const related = event?.relatedTarget
  const stillInside = !!(
    current &&
    related &&
    typeof current.contains === 'function' &&
    current.contains(related)
  )
  // 指针真正离开窗口 / 文档时直接复位；在子元素之间移动时用计数抵消，避免高亮闪烁。
  if (!stillInside) {
    resetDragState()
    return
  }
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragActive.value = false
}

function handleDrop(event) {
  const transfer = event?.dataTransfer
  const hasFiles = transferHasFiles(transfer)
  resetDragState()
  if (!transfer || !hasFiles) return
  // 阻止浏览器默认打开拖入的图片。
  event.preventDefault()
  if (saving.value) return
  if (isEdit.value) {
    ElMessage.warning('编辑模式下不支持拖入二维码图片，如需更换密钥请展开「高级选项」')
    return
  }
  if (uploadBusy.value) {
    notifyImageInputBusy()
    return
  }
  const picked = pickDroppedImage(transfer)
  if (!picked.ok) {
    reportImageInputError(picked.error)
    return
  }
  if (method.value !== 'scan') switchMethod('scan')
  processQrImageFile(picked.file, { fallbackName: '拖入的二维码图片' })
}

/** 粘贴目标是否是可编辑控件（普通文本要放行给输入框自己处理）。 */
function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false
  const tag = String(target.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable === true) return true
  if (typeof target.closest === 'function') {
    try {
      return !!target.closest('input, textarea, select, [contenteditable="true"]')
    } catch {
      return false
    }
  }
  return false
}

/** 焦点是否在「高级选项 → 密钥」输入框里（该输入框自带 otpauth:// 识别）。 */
function isSecretFieldTarget(target) {
  if (!target || typeof target.closest !== 'function') return false
  try {
    return !!target.closest('[name="totp-secret"]')
  } catch {
    return false
  }
}

/**
 * 文档级 paste 监听（仅在新建弹窗且处于扫码 / 图片方式时挂载）。
 * - 剪贴板有图片：走现有图片解码流程（图片优先于文本）；
 * - 剪贴板文本是 otpauth://：切到「粘贴链接」并自动识别；密钥输入框内粘贴则交给它自己；
 * - 普通文本输入到输入框：不拦截，保留默认粘贴；
 * - 普通文本粘贴到非输入区域：提示剪贴板里不是图片。
 */
function handleDocumentPaste(event) {
  if (!dialogVisible.value || isEdit.value || method.value !== 'scan' || saving.value) return
  const clipboard = event?.clipboardData
  if (!clipboard) return
  const target = event?.target
  const plan = planClipboardPaste(clipboard, {
    editableTarget: isEditableTarget(target),
    secretFieldTarget: isSecretFieldTarget(target),
  })
  if (plan.type === 'none' || plan.type === 'ignore') return

  event.preventDefault()

  if (plan.type === 'image' || plan.type === 'image-unreadable') {
    if (uploadBusy.value) {
      notifyImageInputBusy()
      return
    }
    if (plan.type === 'image-unreadable') {
      reportImageInputError('未能读取剪贴板中的图片，请重新截图后再试，或改用「上传二维码图片」')
      return
    }
    processQrImageFile(plan.file, { fallbackName: '剪贴板图片' })
    return
  }

  if (plan.type === 'link') {
    switchMethod('link')
    linkInput.value = plan.text
    handleRecognizeLink()
    return
  }

  // 普通文本粘贴到非输入区域：不改表单，只提示。
  if (uploadBusy.value) {
    notifyImageInputBusy()
    return
  }
  reportImageInputError('剪贴板中是文本而不是图片；如果是 otpauth:// 链接，请切换到「粘贴链接」后再粘贴。', {
    keepPreview: true,
  })
}

function switchMethod(next) {
  if (next !== 'scan' && next !== 'link') return
  if (saving.value || method.value === next) return
  method.value = next
  stopCamera()
  // 切换方式时取消尚未完成的图片解码，避免后台继续占用定时器。
  if (uploadBusy.value) clearUploadPreview()
}

function handleLinkInput() {
  if (linkError.value !== '') linkError.value = ''
}

function handleLinkPaste(event) {
  const clipboard = event?.clipboardData
  let text = ''
  try {
    text = clipboard?.getData?.('text/plain') ?? ''
  } catch {
    text = ''
  }
  if (typeof text !== 'string' || text.trim() === '') return
  event.preventDefault()
  linkInput.value = text.trim()
  handleRecognizeLink()
}

function handleRecognizeLink() {
  const text = linkInput.value.trim()
  if (text === '') {
    linkError.value = '请先粘贴 otpauth://totp/… 链接'
    return
  }
  linkInput.value = text
  const result = acceptRecognizedText(text, {
    notOtpError:
      '这不是 otpauth:// 链接；请粘贴 2FA 的 otpauth://totp/ 链接，Base32 密钥请在「高级选项」中填写',
  })
  if (!result.ok) {
    linkError.value = result.error
    invalidateRecognizedUri()
    return
  }
  linkError.value = ''
}

function handleDomainBlur() {
  if (form.domain) form.domain = normalizeDomainInput(form.domain)
}

/** 重置弹窗内的来源状态；打开与完全关闭弹窗时都会调用。 */
function resetDialogUi() {
  stopCamera()
  clearUploadPreview()
  resetDragState()
  method.value = 'scan'
  linkInput.value = ''
  linkError.value = ''
  cameraError.value = ''
  cameraNotice.value = ''
  advancedOpen.value = false
  autoIssuer = ''
  autoAccount = ''
}

function buildPayload() {
  const secret = form.secret.trim()
  const payload = {
    issuer: form.issuer.trim(),
    account: form.account.trim(),
    algorithm: form.algorithm,
    digits: Number(form.digits),
    period: Number(form.period),
    domain: form.domain.trim() === '' ? null : normalizeDomainInput(form.domain),
  }
  if (isEdit.value) {
    if (secret !== '') payload.secret = secret
  } else {
    payload.secret = secret
  }
  return payload
}

function openCreate() {
  if (saving.value || deletingId.value || batchDeleting.value) return
  dialogItem.value = null
  dialogMode.value = 'create'
  saveError.value = ''
  dialogVisible.value = true
}

function openEdit(entry) {
  if (saving.value || deletingId.value || batchDeleting.value) return
  dialogItem.value = entry
  dialogMode.value = 'edit'
  saveError.value = ''
  dialogVisible.value = true
}

function closeDialog() {
  if (saving.value) return
  stopCamera()
  abortUploadDecode()
  uploadSeq += 1
  resetDragState()
  dialogVisible.value = false
}

function handleDialogClosed() {
  resetDialogUi()
  form.secret = ''
  formRef.value?.clearValidate()
}

async function handleSubmit() {
  if (saving.value) return
  // 提交前立即停止摄像头（包含仍在请求权限的情况，由 token 使其失效并释放流）。
  stopCamera()
  let invalidFields = null
  let valid = false
  try {
    valid = !!(await formRef.value?.validate())
  } catch (fields) {
    invalidFields = fields
  }
  if (!valid) {
    if (
      invalidFields &&
      typeof invalidFields === 'object' &&
      Object.prototype.hasOwnProperty.call(invalidFields, 'secret')
    ) {
      advancedOpen.value = true
      nextTick(() => formRef.value?.scrollToField?.('secret'))
    }
    return
  }
  submitEntry(buildPayload())
}

async function submitEntry(payload) {
  if (saving.value) return
  saving.value = true
  saveError.value = ''
  const editing = dialogMode.value === 'edit' && !!dialogItem.value
  try {
    if (editing) await updateTotp(dialogItem.value.id, payload)
    else await createTotp(payload)
    ElMessage.success(editing ? '2FA 已更新' : '2FA 已添加')
    dialogVisible.value = false
    await loadAll()
  } catch (error) {
    if (handleUnauthorized(error)) {
      dialogVisible.value = false
      return
    }
    saveError.value = error?.message || '保存失败，请稍后重试'
  } finally {
    saving.value = false
  }
}

/* ----------------------------- 删除 ----------------------------- */

async function removeEntry(entry) {
  if (deletingId.value || saving.value || batchDeleting.value) return
  const issuer = String(entry?.issuer || '').trim()
  const account = String(entry?.account || '').trim()
  const label = issuer && account ? `${issuer} · ${account}` : issuer || account || '这个条目'
  try {
    await ElMessageBox.confirm(
      `删除「${label}」后无法恢复，已关联的密码会自动解除与它的关联。`,
      '删除 2FA',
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
  deletingId.value = entry.id
  try {
    await deleteTotp(entry.id)
    ElMessage.success('2FA 已删除')
    await loadAll()
  } catch (error) {
    if (handleUnauthorized(error)) return
    ElMessage.error(error?.message || '删除失败，请稍后重试')
  } finally {
    deletingId.value = ''
  }
}

/* ----------------------------- 分享导出（otpauth 链接 / 二维码） ----------------------------- */

const shareDisplayName = computed(() => {
  const item = shareItem.value
  if (!item) return '2FA'
  const issuer = String(item.issuer || '').trim()
  const account = String(item.account || '').trim()
  return issuer || account || '未命名'
})

const shareAccountText = computed(() => String(shareItem.value?.account || '').trim())

function shareFilePart(value) {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return Array.from(text).slice(0, 40).join('') || '2fa'
}

function clearShareCanvas() {
  const canvas = shareQrCanvas.value
  if (!canvas) return
  try {
    const context = canvas.getContext('2d')
    if (context) context.clearRect(0, 0, canvas.width, canvas.height)
  } catch {
    // 画布不可用时忽略
  }
  canvas.width = 0
  canvas.height = 0
}

/** 关闭/卸载时清空分享链接、二维码与相关错误，不在内存中保留密钥。 */
function resetShareState() {
  shareSeq += 1
  shareItem.value = null
  shareOtpauth.value = ''
  shareError.value = ''
  shareQrError.value = ''
  shareLoading.value = false
  clearShareCanvas()
}

function handleShareClosed() {
  resetShareState()
}

/** 用本地 qrcode-generator 在 canvas 上画 otpauth 二维码；不请求任何第三方服务。 */
function renderShareQr() {
  const canvas = shareQrCanvas.value
  if (!canvas || !shareOtpauth.value) return
  try {
    renderQrToCanvas(canvas, shareOtpauth.value, { size: 320, errorCorrectionLevel: 'M' })
    shareQrError.value = ''
  } catch (error) {
    shareQrError.value =
      error instanceof Error && error.message
        ? error.message
        : '二维码生成失败，请改用复制链接分享。'
  }
}

/**
 * 打开分享弹窗：POST /api/totp/:id/export 由服务端解密并返回 otpauth 链接。
 * 关闭弹窗/切换条目后，晚到的响应会被丢弃。
 */
async function openShare(card) {
  if (shareLoading.value || batchDeleting.value) return
  const seq = shareSeq + 1
  shareSeq = seq
  shareItem.value = { id: card.id, issuer: card.issuer, account: card.account }
  shareOtpauth.value = ''
  shareError.value = ''
  shareQrError.value = ''
  clearShareCanvas()
  shareLoading.value = true
  shareVisible.value = true

  try {
    const data = await exportTotp(card.id)
    if (!alive || seq !== shareSeq || !shareVisible.value) return
    const otpauth = typeof data?.otpauth === 'string' ? data.otpauth.trim() : ''
    if (otpauth === '') throw new Error('服务器未返回分享链接，请稍后重试。')
    if (data?.item && typeof data.item === 'object') {
      shareItem.value = {
        id: String(data.item.id || card.id),
        issuer: typeof data.item.issuer === 'string' ? data.item.issuer : card.issuer,
        account: typeof data.item.account === 'string' ? data.item.account : card.account,
      }
    }
    shareOtpauth.value = otpauth
  } catch (error) {
    if (seq !== shareSeq) return
    if (handleUnauthorized(error)) {
      shareVisible.value = false
      return
    }
    shareError.value = error?.message || '生成分享信息失败，请稍后重试。'
  } finally {
    if (seq === shareSeq) shareLoading.value = false
  }
}

/**
 * 二维码必须在「加载结束且分享内容已渲染」之后绘制。
 * 不能只在接口返回后立即画：导出较慢时弹窗早已 opened，而 shareLoading 仍为 true，
 * 二维码区域的 v-else 尚未挂载，canvas ref 为空，会得到空白二维码框。
 * 这里同时监听 loading 与 otpauth，并在 @opened 时补一次，覆盖快/慢两种时序。
 */
watch(
  [shareLoading, shareOtpauth],
  ([loading, otpauth]) => {
    if (loading || !otpauth || !shareVisible.value) return
    nextTick(() => {
      if (shareVisible.value && !shareLoading.value && shareOtpauth.value) renderShareQr()
    })
  },
  { flush: 'post' },
)

async function copyShareLink() {
  if (!shareOtpauth.value) return
  const ok = await copyText(shareOtpauth.value)
  if (ok) ElMessage.success('分享链接已复制')
  else ElMessage.warning('复制失败，请手动选择链接复制')
}

function downloadShareQr() {
  const canvas = shareQrCanvas.value
  if (!canvas || !shareOtpauth.value || shareQrError.value) return
  try {
    const account = shareAccountText.value
    const filename = `2FA-${shareFilePart(shareDisplayName.value)}${
      account ? `-${shareFilePart(account)}` : ''
    }.png`
    const link = document.createElement('a')
    link.href = canvas.toDataURL('image/png')
    link.download = filename
    link.rel = 'noopener'
    document.body.append(link)
    link.click()
    link.remove()
  } catch {
    ElMessage.error('保存二维码失败，请重试')
  }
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

/** 全选当前列表 / 取消全选 */
function toggleSelectAll(checked) {
  if (selectionLocked.value) return
  commitSelection(checked ? new Set(cardIds.value) : new Set())
}

function clearSelection() {
  if (selectedIds.value.size > 0) commitSelection(new Set())
}

/** 列表刷新或删除后，移除已不在当前列表中的选中项，保证「已选 N 项」与实际一致。 */
function pruneSelection() {
  if (selectedIds.value.size === 0) return
  const visible = new Set(cardIds.value)
  const next = new Set()
  for (const id of selectedIds.value) {
    if (visible.has(id)) next.add(id)
  }
  if (next.size !== selectedIds.value.size) commitSelection(next)
}

watch(cardIdKey, pruneSelection)

/* ----------------------------- 批量删除 ----------------------------- */

/** 批量失败提示里用的条目显示名（名称 · 账号）。 */
function entryLabelForBatch(entry) {
  const issuer = String(entry?.issuer || '').trim()
  const account = String(entry?.account || '').trim()
  if (issuer && account) return `${issuer} · ${account}`
  return issuer || account || '未命名 2FA'
}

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
        await deleteTotp(item.id)
        if (!alive) return
        deleted += 1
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
    .map(({ item }) => `「${entryLabelForBatch(item)}」`)
    .join('、')
  const more = failed.length > 3 ? ' 等' : ''
  const reason = failed[0]?.message ? `失败原因：${failed[0].message}。` : ''
  if (deleted > 0) {
    return `批量删除完成：成功 ${deleted} 个，失败 ${failed.length} 个（${names}${more}）。${reason}失败的条目仍保留在列表中，可重新选择后重试。`
  }
  return `批量删除失败：${failed.length} 个均未删除（${names}${more}）。${reason}请稍后重试。`
}

async function confirmBatchDelete() {
  if (batchDeleting.value || selectionLocked.value) return
  const targets = cards.value.filter((card) => selectedIds.value.has(card.id))
  const count = targets.length
  if (count === 0) {
    ElMessage.info('请先勾选要删除的 2FA')
    return
  }
  try {
    await ElMessageBox.confirm(
      `将删除已选中的 ${count} 个 2FA 验证器。删除后无法恢复，已关联的密码会自动解除与这些 2FA 的绑定。`,
      `批量删除 ${count} 个 2FA`,
      {
        confirmButtonText: `删除 ${count} 个`,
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
    // 全部请求结束后统一清空选择并重新加载：成功项消失，失败项以服务端最新列表为准。
    clearSelection()
    await loadAll()
    if (!alive) return
    if (result.failed.length === 0) {
      ElMessage.success({ message: `已批量删除 ${result.deleted} 个 2FA`, duration: 2000 })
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

/* ----------------------------- 弹窗与生命周期 ----------------------------- */

/**
 * 粘贴监听只在「新建弹窗 + 扫码 / 图片方式」时挂载：
 * 关闭弹窗、切换为粘贴链接方式或组件卸载时立即移除，避免与链接输入框自身的粘贴冲突。
 */
const pasteCaptureActive = computed(
  () => dialogVisible.value && !isEdit.value && method.value === 'scan',
)

watch(pasteCaptureActive, (active) => {
  if (typeof document === 'undefined') return
  if (active) document.addEventListener('paste', handleDocumentPaste)
  else document.removeEventListener('paste', handleDocumentPaste)
})

watch(dialogVisible, (visible) => {
  if (!visible) {
    // 关闭动画期间也立即停止摄像头与仍在进行的图片解码；完整清理在 @closed。
    stopCamera()
    abortUploadDecode()
    uploadSeq += 1
    resetDragState()
    dialogItem.value = null
    saveError.value = ''
    if (typeof document !== 'undefined') {
      document.removeEventListener('dragenter', handleDragEnter)
      document.removeEventListener('dragover', handleDragOver)
      document.removeEventListener('dragleave', handleDragLeave)
      document.removeEventListener('drop', handleDrop)
    }
    return
  }
  // 弹窗打开期间在文档级接管文件拖拽：拖到弹窗任意位置（标题、内容、底部按钮）都能识别，
  // 并阻止浏览器直接打开图片；非文件拖拽（文本等）不拦截，避免影响输入框默认行为。
  if (typeof document !== 'undefined') {
    document.addEventListener('dragenter', handleDragEnter)
    document.addEventListener('dragover', handleDragOver)
    document.addEventListener('dragleave', handleDragLeave)
    document.addEventListener('drop', handleDrop)
  }
  resetDialogUi()
  fillForm()
  nextTick(() => formRef.value?.clearValidate())
})

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange)
  loadAll()
})

onBeforeUnmount(() => {
  alive = false
  requestSeq += 1
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  document.removeEventListener('paste', handleDocumentPaste)
  document.removeEventListener('dragenter', handleDragEnter)
  document.removeEventListener('dragover', handleDragOver)
  document.removeEventListener('dragleave', handleDragLeave)
  document.removeEventListener('drop', handleDrop)
  stopTimer()
  resetCopiedState()
  stopCamera()
  clearUploadPreview()
  resetDragState()
  resetShareState()
})
</script>

<template>
  <div class="totp-view" :aria-busy="isLoading || refreshing || batchDeleting">
    <header class="page-head">
      <div class="page-heading">
        <h1>2FA 管理</h1>
        <p>验证码由服务端生成：当前码 + 下一个码；页面按服务器时间校准倒计时，不在本地计算 TOTP。</p>
      </div>
      <div class="page-actions">
        <span v-if="status === 'success'" class="count-chip">
          共 <strong class="num">{{ cards.length }}</strong> 个验证器
        </span>
        <el-tooltip content="刷新 2FA 与验证码" placement="bottom" :show-after="300">
          <button
            type="button"
            class="icon-button"
            aria-label="刷新 2FA 列表"
            :disabled="isLoading || refreshing || batchDeleting"
            @click="onManualRefresh"
          >
            <el-icon :class="{ 'is-spinning': refreshing }" aria-hidden="true">
              <Refresh />
            </el-icon>
          </button>
        </el-tooltip>
        <el-button
          type="primary"
          :icon="Plus"
          :disabled="saving || batchDeleting"
          @click="openCreate"
        >
          新建 2FA
        </el-button>
      </div>
    </header>

    <div
      v-if="status === 'success' && cards.length > 0"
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

    <div v-if="hasRefreshError" class="state-bar state-bar--warn" role="status">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>验证码刷新失败</strong>
        <span>{{ refreshError }}　过期验证码已隐藏；恢复后会自动重试，也可以手动重试。</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="Refresh"
        :loading="refreshing"
        :disabled="refreshing"
        @click="onRetryCodes"
      >
        重试
      </el-button>
    </div>

    <div v-if="isError" class="state-bar state-bar--error" role="alert">
      <span class="state-bar-icon" aria-hidden="true">
        <el-icon><Warning /></el-icon>
      </span>
      <div class="state-bar-copy">
        <strong>2FA 数据加载失败</strong>
        <span>{{ loadError || '服务暂时不可用，请稍后重试。' }}</span>
      </div>
      <el-button
        class="state-bar-action"
        :icon="Refresh"
        :loading="isLoading"
        :disabled="isLoading"
        @click="onRetryLoad"
      >
        重试
      </el-button>
    </div>

    <div v-if="isLoading" class="totp-grid" role="status" aria-live="polite">
      <span class="sr-only">正在加载 2FA 列表</span>
      <div
        v-for="index in 4"
        :key="`sk-${index}`"
        class="skeleton-card"
        aria-hidden="true"
      >
        <div class="sk-head">
          <span class="sk sk-avatar"></span>
          <span class="sk-head-lines">
            <span class="sk sk-line sk-line--wide"></span>
            <span class="sk sk-line sk-line--short"></span>
          </span>
        </div>
        <div class="sk-meta">
          <span class="sk sk-chip"></span>
          <span class="sk sk-chip"></span>
          <span class="sk sk-chip"></span>
        </div>
        <div class="sk-main">
          <span class="sk sk-code"></span>
          <span class="sk sk-ring"></span>
        </div>
        <div class="sk-foot">
          <span class="sk sk-line sk-line--short"></span>
          <span class="sk sk-button"></span>
          <span class="sk sk-button"></span>
        </div>
      </div>
    </div>

    <template v-else-if="status === 'success'">
      <div v-if="cards.length" class="totp-grid">
        <article
          v-for="card in cards"
          :key="card.id"
          class="totp-card"
          :class="{
            'is-expired': card.expired,
            'is-busy': card.busy,
            'is-selected': isSelected(card.id),
          }"
          :aria-busy="refreshing"
        >
          <header class="totp-head">
            <el-checkbox
              class="card-select"
              :model-value="isSelected(card.id)"
              :disabled="selectionLocked"
              @change="(checked) => toggleSelect(card.id, checked)"
            >
              <span class="sr-only">
                选择 {{ card.displayName }}<template v-if="card.accountText"
                  >（{{ card.accountText }}）</template
                >
              </span>
            </el-checkbox>
            <span class="totp-avatar" aria-hidden="true">{{ card.avatar }}</span>
            <div class="totp-ident">
              <strong class="totp-issuer" :title="card.displayName">{{ card.displayName }}</strong>
              <span
                class="totp-account"
                :class="{ 'is-muted': !card.accountText }"
                :title="card.accountText || '未填写账号'"
              >
                {{ card.accountText || '未填写账号' }}
              </span>
            </div>
            <div class="totp-tools">
              <el-tooltip content="分享 2FA（链接 / 二维码）" placement="top" :show-after="300">
                <button
                  type="button"
                  class="icon-button"
                  :disabled="card.busy || batchDeleting || shareLoading"
                  :aria-label="`分享 ${card.displayName}`"
                  @click="openShare(card)"
                >
                  <el-icon aria-hidden="true"><Share /></el-icon>
                </button>
              </el-tooltip>
              <el-tooltip content="编辑 2FA" placement="top" :show-after="300">
                <button
                  type="button"
                  class="icon-button"
                  :disabled="card.busy || batchDeleting"
                  :aria-label="`编辑 ${card.displayName}`"
                  @click="openEdit(card)"
                >
                  <el-icon aria-hidden="true"><Edit /></el-icon>
                </button>
              </el-tooltip>
              <el-tooltip content="删除 2FA" placement="top" :show-after="300">
                <button
                  type="button"
                  class="icon-button is-danger"
                  :disabled="card.busy || batchDeleting"
                  :aria-label="`删除 ${card.displayName}`"
                  @click="removeEntry(card)"
                >
                  <el-icon aria-hidden="true"><Delete /></el-icon>
                </button>
              </el-tooltip>
            </div>
          </header>

          <div class="totp-meta">
            <span class="meta-chip">{{ card.algorithm }}</span>
            <span class="meta-chip">{{ card.digits }} 位</span>
            <span class="meta-chip">{{ card.period }} 秒</span>
            <span
              v-if="card.domainText"
              class="meta-chip meta-chip--domain"
              :title="card.domainText"
            >
              <el-icon aria-hidden="true"><LinkIcon /></el-icon>
              <span class="meta-domain-text">{{ card.domainText }}</span>
            </span>
          </div>

          <div class="totp-main">
            <div class="code-panel">
              <span class="code-caption">当前验证码</span>
              <strong class="code-current mono" :class="{ 'is-expired': card.expired }">
                {{ card.currentText }}
              </strong>
              <span
                class="code-status"
                :class="{ 'is-warning': card.expired }"
                role="status"
              >
                {{ card.statusText }}
              </span>
            </div>
            <div
              class="ring"
              :class="{ 'is-urgent': card.urgent, 'is-expired': card.expired }"
              role="img"
              :aria-label="`验证码剩余 ${card.remaining} 秒`"
            >
              <svg viewBox="0 0 48 48" aria-hidden="true" focusable="false">
                <circle class="ring-track" cx="24" cy="24" r="20" />
                <circle
                  class="ring-progress"
                  cx="24"
                  cy="24"
                  r="20"
                  :stroke-dasharray="RING_CIRCUMFERENCE"
                  :stroke-dashoffset="card.dashOffset"
                />
              </svg>
              <span class="ring-value mono" aria-hidden="true">{{ card.remaining }}</span>
            </div>
          </div>

          <div class="totp-foot">
            <div class="next-block">
              <span class="next-label">下一个</span>
              <code class="next-code mono" :class="{ 'is-expired': card.expired }">
                {{ card.nextText }}
              </code>
            </div>
            <div class="copy-group">
              <button
                type="button"
                class="copy-btn copy-btn--primary"
                :class="{ 'is-copied': copied[card.id] === 'current' }"
                :disabled="!card.canCopyCurrent"
                :aria-label="`复制 ${card.displayName} 的当前验证码`"
                @click="copyCode(card, 'current')"
              >
                <el-icon aria-hidden="true">
                  <Check v-if="copied[card.id] === 'current'" />
                  <CopyDocument v-else />
                </el-icon>
                <span>{{ copied[card.id] === 'current' ? '已复制' : '复制当前' }}</span>
              </button>
              <button
                type="button"
                class="copy-btn"
                :class="{ 'is-copied': copied[card.id] === 'next' }"
                :disabled="!card.canCopyNext"
                :aria-label="`复制 ${card.displayName} 的下一个验证码`"
                @click="copyCode(card, 'next')"
              >
                <el-icon aria-hidden="true">
                  <Check v-if="copied[card.id] === 'next'" />
                  <CopyDocument v-else />
                </el-icon>
                <span>{{ copied[card.id] === 'next' ? '已复制' : '复制下一个' }}</span>
              </button>
            </div>
          </div>
        </article>
      </div>

      <div v-else-if="isEmpty" class="page-empty">
        <span class="page-empty-icon" aria-hidden="true">
          <el-icon><Timer /></el-icon>
        </span>
        <h3>还没有添加 2FA 验证器</h3>
        <p>
          在服务方开启两步验证后，用「新建 2FA」扫描二维码、上传二维码图片，或粘贴 otpauth://
          链接即可添加。密钥会加密保存在服务端，不会回传到页面。
        </p>
        <el-button type="primary" :icon="Plus" @click="openCreate">新建 2FA</el-button>
      </div>
    </template>

    <el-dialog
      v-model="dialogVisible"
      :title="isEdit ? '编辑 2FA' : '新建 2FA'"
      width="min(720px, calc(100vw - 32px))"
      top="6vh"
      append-to-body
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
      :show-close="!saving"
      class="totp-dialog"
      @closed="handleDialogClosed"
    >
      <template #footer>
        <div class="dialog-actions">
          <el-button :disabled="saving" @click="closeDialog">取消</el-button>
          <el-button
            type="primary"
            :loading="saving"
            :disabled="saving || uploadBusy"
            @click="handleSubmit"
          >
            {{ isEdit ? '保存修改' : '添加 2FA' }}
          </el-button>
        </div>
      </template>

      <div class="dialog-body">
        <div class="drop-overlay" :class="{ 'is-active': dragActive }" aria-hidden="true">
          <el-icon><Upload /></el-icon>
          <strong>松开即可识别二维码图片</strong>
          <span>支持 PNG / JPG / WebP / GIF / BMP，一次 1 张</span>
        </div>

        <div v-if="saveError" class="form-alert" role="alert">
          <el-icon aria-hidden="true"><Warning /></el-icon>
          <span>{{ saveError }}</span>
        </div>

        <el-form
          ref="formRef"
          class="totp-form"
          :model="form"
          :rules="rules"
          label-position="top"
          hide-required-asterisk
          :disabled="saving"
          :scroll-into-view-options="scrollIntoViewOptions"
          @submit.prevent
        >
          <section v-if="!isEdit" class="source-section" aria-label="添加方式">
            <div class="method-tabs" role="tablist" aria-label="选择添加方式">
              <button
                id="totp-method-scan"
                type="button"
                role="tab"
                class="method-tab"
                :class="{ 'is-active': method === 'scan' }"
                :aria-selected="method === 'scan'"
                aria-controls="totp-method-scan-panel"
                :disabled="saving"
                @click="switchMethod('scan')"
              >
                <el-icon aria-hidden="true"><Camera /></el-icon>
                <span>扫码 / 图片</span>
              </button>
              <button
                id="totp-method-link"
                type="button"
                role="tab"
                class="method-tab"
                :class="{ 'is-active': method === 'link' }"
                :aria-selected="method === 'link'"
                aria-controls="totp-method-link-panel"
                :disabled="saving"
                @click="switchMethod('link')"
              >
                <el-icon aria-hidden="true"><LinkIcon /></el-icon>
                <span>粘贴链接</span>
              </button>
            </div>

            <div
              v-show="method === 'scan'"
              id="totp-method-scan-panel"
              class="source-panel"
              role="tabpanel"
              aria-labelledby="totp-method-scan"
            >
              <div class="scan-actions">
                <el-button class="source-action" @click="toggleCamera">
                  <el-icon v-if="cameraActive" aria-hidden="true"><CircleClose /></el-icon>
                  <el-icon
                    v-else-if="cameraStarting"
                    class="is-spinning"
                    aria-hidden="true"
                  >
                    <Loading />
                  </el-icon>
                  <el-icon v-else aria-hidden="true"><Camera /></el-icon>
                  <span>{{ cameraButtonLabel }}</span>
                </el-button>
                <el-button class="source-action" @click="chooseImage">
                  <el-icon v-if="uploadBusy" class="is-spinning" aria-hidden="true">
                    <Loading />
                  </el-icon>
                  <el-icon v-else aria-hidden="true"><Upload /></el-icon>
                  <span>{{ uploadBusy ? '正在识别图片…' : '上传二维码图片' }}</span>
                </el-button>
                <input
                  ref="imageInputRef"
                  class="sr-only"
                  type="file"
                  accept="image/*"
                  tabindex="-1"
                  aria-hidden="true"
                  @change="handleImageChange"
                />
              </div>

              <div
                class="drop-zone"
                :class="{ 'is-active': dragActive, 'is-busy': uploadBusy }"
                role="note"
                aria-label="拖拽或粘贴二维码图片"
              >
                <el-icon class="drop-zone-icon" aria-hidden="true"><Upload /></el-icon>
                <span class="drop-zone-text">
                  <template v-if="dragActive">松开即可识别二维码图片</template>
                  <template v-else-if="uploadBusy">正在识别二维码图片，请稍候…</template>
                  <template v-else>
                    也可以把二维码图片拖到这里，或直接 Ctrl+V 粘贴二维码截图
                  </template>
                </span>
              </div>

              <div
                v-if="cameraActive || cameraStarting || cameraError"
                class="camera-panel"
              >
                <div v-show="cameraActive" class="camera-stage">
                  <video
                    ref="cameraVideoRef"
                    class="camera-video"
                    muted
                    playsinline
                    autoplay
                    aria-label="摄像头扫码预览"
                  ></video>
                </div>
                <p v-if="cameraError" class="source-status is-error" role="alert">
                  <el-icon aria-hidden="true"><Warning /></el-icon>
                  <span>{{ cameraError }}</span>
                </p>
                <p
                  v-else
                  class="source-status"
                  :class="{ 'is-warning': cameraActive && cameraNotice }"
                  role="status"
                  aria-live="polite"
                >
                  <el-icon aria-hidden="true">
                    <Warning v-if="cameraActive && cameraNotice" />
                    <InfoFilled v-else />
                  </el-icon>
                  <span>{{ cameraStatusText }}</span>
                </p>
              </div>

              <div
                v-if="uploadPreviewUrl || uploadFileName || uploadError"
                class="upload-panel"
              >
                <div v-if="uploadPreviewUrl || uploadFileName" class="upload-preview">
                  <img
                    v-if="uploadPreviewUrl"
                    class="upload-thumb"
                    :src="uploadPreviewUrl"
                    alt="已选二维码图片预览"
                  />
                  <div class="upload-meta">
                    <span class="upload-name" :title="uploadFileName">
                      {{ uploadFileName || '二维码图片' }}
                    </span>
                    <span class="upload-state">
                      {{
                        uploadBusy
                          ? '正在识别二维码…'
                          : uploadError
                            ? '识别失败，请更换图片'
                            : '已识别'
                      }}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="icon-button upload-remove"
                    aria-label="移除已选图片"
                    :disabled="saving"
                    @click="clearUploadPreview"
                  >
                    <el-icon aria-hidden="true"><Close /></el-icon>
                  </button>
                </div>
                <p v-if="uploadError" class="source-status is-error" role="alert">
                  <el-icon aria-hidden="true"><Warning /></el-icon>
                  <span>{{ uploadError }}</span>
                </p>
              </div>
            </div>

            <div
              v-show="method === 'link'"
              id="totp-method-link-panel"
              class="source-panel"
              role="tabpanel"
              aria-labelledby="totp-method-link"
            >
              <div class="link-paste" @paste="handleLinkPaste">
                <el-input
                  v-model="linkInput"
                  type="textarea"
                  :rows="3"
                  resize="none"
                  :maxlength="MAX_SECRET_LENGTH"
                  placeholder="粘贴 otpauth://totp/… 链接，例如 otpauth://totp/GitHub:alice@example.com?secret=…"
                  aria-label="粘贴 otpauth:// 链接"
                  autocomplete="off"
                  spellcheck="false"
                  @input="handleLinkInput"
                  @keydown.enter.exact.prevent="handleRecognizeLink"
                />
              </div>
              <div class="link-actions">
                <el-button type="primary" plain @click="handleRecognizeLink">
                  <el-icon aria-hidden="true"><LinkIcon /></el-icon>
                  <span>识别链接</span>
                </el-button>
                <span class="field-hint link-hint">
                  粘贴后会自动识别，也可以点击「识别链接」。
                </span>
              </div>
              <p v-if="linkError" class="source-status is-error" role="alert">
                <el-icon aria-hidden="true"><Warning /></el-icon>
                <span>{{ linkError }}</span>
              </p>
            </div>
          </section>

          <div v-if="hasRecognizedUri" class="recognized-card" role="status" aria-live="polite">
            <el-icon class="recognized-icon" aria-hidden="true"><Check /></el-icon>
            <div class="recognized-copy">
              <strong v-if="recognizedSummary">已识别：{{ recognizedSummary }}</strong>
              <strong v-else>已识别 2FA 链接</strong>
              <span>{{ recognizedHint }}</span>
            </div>
          </div>

          <div class="form-grid">
            <el-form-item label="名称" prop="issuer">
              <el-input
                v-model="form.issuer"
                name="issuer"
                placeholder="例如：GitHub"
                maxlength="200"
                autocomplete="off"
                @input="handleIssuerInput"
              />
            </el-form-item>
            <el-form-item label="账号" prop="account">
              <el-input
                v-model="form.account"
                name="account"
                placeholder="例如：alice@example.com"
                maxlength="200"
                autocomplete="off"
                @input="handleAccountInput"
              />
            </el-form-item>
            <el-form-item label="关联域名（可选）" prop="domain">
              <el-input
                v-model="form.domain"
                name="domain"
                placeholder="例如：github.com"
                maxlength="255"
                autocomplete="off"
                @blur="handleDomainBlur"
              />
            </el-form-item>
            <p class="form-hint span-3">
              名称与账号至少填写一项；关联域名用于在对应网站自动匹配这条验证码。
            </p>
          </div>

          <p v-if="isEdit" class="edit-hint">
            密钥留空表示不修改；如需更换密钥，请展开下方「高级选项」，粘贴 otpauth:// 链接或输入新的
            Base32 密钥。
          </p>

          <div class="advanced">
            <button
              type="button"
              class="advanced-toggle"
              :aria-expanded="advancedOpen"
              aria-controls="totp-advanced-panel"
              :disabled="saving"
              @click="advancedOpen = !advancedOpen"
            >
              <el-icon
                class="advanced-chevron"
                :class="{ 'is-open': advancedOpen }"
                aria-hidden="true"
              >
                <ArrowDown />
              </el-icon>
              <span class="advanced-title">高级选项</span>
              <span class="advanced-note">通常无需修改</span>
            </button>
            <div v-show="advancedOpen" id="totp-advanced-panel" class="advanced-panel">
              <el-form-item label="密钥（Base32 或 otpauth:// 链接）" prop="secret">
                <el-input
                  v-model="form.secret"
                  name="totp-secret"
                  type="textarea"
                  :rows="2"
                  :autosize="{ minRows: 2, maxRows: 5 }"
                  resize="none"
                  :maxlength="MAX_SECRET_LENGTH"
                  :placeholder="secretPlaceholder"
                  autocomplete="off"
                  spellcheck="false"
                  @input="handleSecretInput"
                />
                <p class="field-hint">
                  <template v-if="hasRecognizedUri">
                    已按识别到的 otpauth:// 链接自动填入；修改链接会重新识别名称、账号与验证参数。
                  </template>
                  <template v-else-if="isEdit">
                    留空表示不修改密钥；密钥只会在服务端解密用于计算验证码，不会回传到页面。
                  </template>
                  <template v-else>
                    通常无需填写：扫码、上传图片或粘贴链接会自动识别。这里的 Base32 密钥或
                    otpauth:// 链接用于手动兜底，填写后同样会自动填入上方信息。
                  </template>
                </p>
              </el-form-item>
              <div class="form-grid advanced-grid">
                <el-form-item label="算法" prop="algorithm">
                  <el-select v-model="form.algorithm" class="field-control">
                    <el-option label="SHA1" value="SHA1" />
                    <el-option label="SHA256" value="SHA256" />
                    <el-option label="SHA512" value="SHA512" />
                  </el-select>
                </el-form-item>
                <el-form-item label="位数" prop="digits">
                  <el-select v-model="form.digits" class="field-control">
                    <el-option label="6 位" :value="6" />
                    <el-option label="8 位" :value="8" />
                  </el-select>
                </el-form-item>
                <el-form-item label="周期" prop="period">
                  <el-select v-model="form.period" class="field-control">
                    <el-option label="30 秒" :value="30" />
                    <el-option label="60 秒" :value="60" />
                  </el-select>
                </el-form-item>
              </div>
            </div>
          </div>
        </el-form>
      </div>
    </el-dialog>

    <el-dialog
      v-model="shareVisible"
      title="分享 2FA"
      width="min(680px, calc(100vw - 32px))"
      top="8vh"
      append-to-body
      class="totp-dialog totp-share-dialog"
      @opened="renderShareQr"
      @closed="handleShareClosed"
    >
      <div class="share-body">
        <div v-if="shareLoading" class="share-loading" role="status" aria-live="polite">
          <el-icon class="is-spinning" aria-hidden="true"><Loading /></el-icon>
          <span>正在生成分享链接与二维码…</span>
        </div>

        <template v-else>
          <div v-if="shareError" class="form-alert" role="alert">
            <el-icon aria-hidden="true"><Warning /></el-icon>
            <span>{{ shareError }}</span>
          </div>

          <template v-else-if="shareOtpauth">
            <div class="share-warning" role="note">
              <el-icon aria-hidden="true"><Warning /></el-icon>
              <div>
                <strong>请谨慎分享</strong>
                <span>
                  链接和二维码包含 2FA 密钥，任何拿到它的人都能生成验证码。请只分享给可信任的设备或人，不要公开张贴或发送到群聊。
                </span>
              </div>
            </div>

            <div class="share-ident">
              <span class="totp-avatar" aria-hidden="true">
                {{ firstChar(shareDisplayName, '2') }}
              </span>
              <div class="share-ident-text">
                <strong :title="shareDisplayName">{{ shareDisplayName }}</strong>
                <span :title="shareAccountText || '未填写账号'">
                  {{ shareAccountText || '未填写账号' }}
                </span>
              </div>
            </div>

            <div class="share-grid">
              <section class="share-block" aria-label="二维码分享">
                <div class="share-block-head">
                  <strong>二维码</strong>
                  <el-button
                    size="small"
                    :icon="Download"
                    :disabled="!!shareQrError"
                    @click="downloadShareQr"
                  >
                    保存图片
                  </el-button>
                </div>
                <div class="share-qr-frame" :class="{ 'is-error': !!shareQrError }">
                  <canvas
                    v-show="!shareQrError"
                    ref="shareQrCanvas"
                    class="share-qr-canvas"
                    role="img"
                    :aria-label="`用于添加 ${shareDisplayName} 的 2FA 二维码`"
                  ></canvas>
                  <p v-if="shareQrError" class="share-qr-error" role="alert">
                    {{ shareQrError }}
                  </p>
                </div>
                <p class="share-hint">
                  用其他身份验证器（Google Authenticator、Microsoft Authenticator、1Password
                  等）扫码即可添加。
                </p>
              </section>

              <section class="share-block" aria-label="链接分享">
                <div class="share-block-head">
                  <strong>链接</strong>
                  <el-button size="small" :icon="CopyDocument" @click="copyShareLink">
                    复制链接
                  </el-button>
                </div>
                <code class="share-link">{{ shareOtpauth }}</code>
                <p class="share-hint">
                  也可复制 otpauth:// 链接，粘贴到支持链接导入的身份验证器中添加。
                </p>
              </section>
            </div>
          </template>
        </template>
      </div>

      <template #footer>
        <div class="dialog-actions">
          <el-button :disabled="shareLoading" @click="shareVisible = false">关闭</el-button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="../styles/views/totp.css"></style>
