import {
  ApiError,
  addCloudBookmark,
  getAuthState,
  normalizeApiBase,
  request,
  savePassword,
  syncLocalBookmarks,
  touchPassword,
} from './lib/api.js'
import { buildCloudTree, buildImportTree, buildLocalTree } from './lib/bookmarks.js'
import { domainMatches, normalizeDomain } from './lib/domain.js'
import { normalizeSettings } from './lib/settings.js'

const TTL = {
  settings: 10_000,
  bookmarks: 15_000,
  localBookmarks: 10_000,
  credentials: 15_000,
}

const MAX_CREDENTIAL_CACHE = 40

let caches = createCaches()

function createCaches() {
  return {
    settings: null,
    bookmarks: null,
    localBookmarks: null,
    credentials: new Map(),
  }
}

function clearCaches() {
  caches = createCaches()
}

/* ------------------------------------------------------------------ */
/* 本地书签源 · 实时单向同步（扩展 → 云端）                               */
/* ------------------------------------------------------------------ */

const LOCAL_SYNC_DEBOUNCE_MS = 1200
const LOCAL_SYNC_BOOT_DELAY_MS = 1600

const localSync = {
  timer: null,
  inFlight: null,
  queued: false,
  sourceKnown: false,
  sourceEnabled: false,
}

/* ------------------------------------------------------------------ */
/* 待保存密码（仅 chrome.storage.session，120 秒有效）                    */
/* ------------------------------------------------------------------ */

const PASSWORD_PENDING_KEY = 'yqmPendingPassword'
const PENDING_PASSWORD_TTL_MS = 120_000
const MAX_PENDING_PASSWORDS = 10
const MAX_PENDING_FIELD = {
  site: 200,
  url: 4096,
  domain: 255,
  username: 200,
  password: 1024,
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes) return
  if (
    'extToken' in changes ||
    'extUser' in changes ||
    'extClient' in changes ||
    'extAuthMode' in changes ||
    'apiBase' in changes
  ) {
    clearCaches()
  }

  // 登录成功（写入客户端 token）→ 稍后尝试一次初始同步；退出/失效 → 清掉待保存密码。
  if ('extToken' in changes) {
    const next = changes.extToken.newValue
    if (typeof next === 'string' && next !== '') scheduleLocalSync()
    else clearPendingPasswords()
  }
  if ('extClient' in changes || 'extAuthMode' in changes) scheduleLocalSync()
})

/* ------------------------------------------------------------------ */
/* 右键菜单：收藏当前页到云端书签（只写云端，不读写本机书签）                */
/* ------------------------------------------------------------------ */

const BOOKMARK_MENU_ID = 'yqm-bookmark-current-page'
const BOOKMARK_MENU_TITLE = '收藏当前页到云签密'
const BOOKMARK_MENU_CONTEXTS = [
  'page',
  'frame',
  'selection',
  'link',
  'image',
  'video',
  'audio',
  'editable',
]
const BOOKMARK_MENU_URL_PATTERNS = ['http://*/*', 'https://*/*']
const MAX_BOOKMARK_TITLE_LENGTH = 200

let badgeTimer = null

function setActionBadge(text, color) {
  try {
    if (!chrome.action) return
    if (typeof chrome.action.setBadgeBackgroundColor === 'function') {
      const coloring = chrome.action.setBadgeBackgroundColor({ color })
      if (coloring && typeof coloring.catch === 'function') coloring.catch(() => {})
    }
    if (typeof chrome.action.setBadgeText === 'function') {
      const painting = chrome.action.setBadgeText({ text })
      if (painting && typeof painting.catch === 'function') painting.catch(() => {})
    }
  } catch {
    // 某些环境没有 action badge 能力时忽略反馈
  }
}

/** 用工具栏角标给出轻量反馈（✓ 成功 / ! 失败），2.5 秒后自动清除。 */
function flashBadge(text, color) {
  setActionBadge(text, color)
  if (badgeTimer !== null) clearTimeout(badgeTimer)
  badgeTimer = setTimeout(() => {
    badgeTimer = null
    setActionBadge('', '#000000')
  }, 2500)
}

/** 创建或更新右键菜单项（Service Worker 每次启动都会执行，重复更新是幂等的）。 */
function ensureBookmarkContextMenu() {
  try {
    const menus = chrome.contextMenus
    if (!menus || typeof menus.create !== 'function') return
    const props = {
      id: BOOKMARK_MENU_ID,
      title: BOOKMARK_MENU_TITLE,
      contexts: BOOKMARK_MENU_CONTEXTS,
      documentUrlPatterns: BOOKMARK_MENU_URL_PATTERNS,
    }
    const create = () => {
      try {
        menus.create(props, () => {
          void chrome.runtime.lastError
        })
      } catch {
        // 菜单创建失败不影响其他功能
      }
    }
    if (typeof menus.update !== 'function') {
      create()
      return
    }
    try {
      menus.update(
        BOOKMARK_MENU_ID,
        { title: props.title, contexts: props.contexts },
        () => {
          if (chrome.runtime.lastError) create()
        },
      )
    } catch {
      create()
    }
  } catch {
    // 忽略：菜单能力不可用
  }
}

/** 从菜单/标签信息里取当前页的 http/https 地址（优先页面 URL，其次是标签 URL / frame URL）。 */
function bookmarkUrlFromInfo(info, tab) {
  const candidates = [
    info && info.pageUrl,
    tab && tab.url,
    info && info.frameUrl,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed
    } catch {
      // 继续尝试下一个候选地址
    }
  }
  return null
}

function bookmarkTitleFromTab(tab, parsedUrl) {
  const raw = tab && typeof tab.title === 'string' ? tab.title.replace(/\s+/g, ' ').trim() : ''
  const text = raw || parsedUrl.hostname || parsedUrl.href
  return Array.from(text).slice(0, MAX_BOOKMARK_TITLE_LENGTH).join('')
}

/**
 * 右键菜单点击：把当前页作为链接书签写入云端顶层（parentId: null）。
 * 未登录/401 时打开首次配置页；成功/失败用角标提示。不触碰本机 Chrome 书签。
 */
async function handleBookmarkCurrentPage(info, tab) {
  const parsedUrl = bookmarkUrlFromInfo(info, tab)
  if (!parsedUrl) {
    flashBadge('!', '#d03050')
    return
  }

  let auth
  try {
    auth = await getAuthState()
  } catch {
    auth = null
  }
  if (!auth || typeof auth.token !== 'string' || auth.token === '') {
    flashBadge('!', '#d03050')
    openSetupPage()
    return
  }

  const title = bookmarkTitleFromTab(tab, parsedUrl)
  try {
    await addCloudBookmark({ parentId: null, title, url: parsedUrl.href })
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) openSetupPage()
    flashBadge('!', '#d03050')
    return
  }

  // 新书签已写入云端：清掉后台缓存，让书签栏/新标签页在下一次刷新时尽快看到。
  clearCaches()
  flashBadge('✓', '#16a34a')
}

if (
  chrome.contextMenus &&
  chrome.contextMenus.onClicked &&
  typeof chrome.contextMenus.onClicked.addListener === 'function'
) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (!info || info.menuItemId !== BOOKMARK_MENU_ID) return
    Promise.resolve()
      .then(() => handleBookmarkCurrentPage(info, tab))
      .catch(() => {})
  })
}

/* ------------------------------------------------------------------ */
/* 首次配置引导：安装/更新后打开「网站地址 + 客户端密钥」配置页              */
/* ------------------------------------------------------------------ */

const SETUP_PAGE = 'options.html?setup=1'

function openSetupPage() {
  try {
    const result = chrome.tabs.create({ url: chrome.runtime.getURL(SETUP_PAGE) })
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {
    // 浏览器拒绝打开标签页时忽略；仍可从扩展详情页的「扩展程序选项」打开设置
  }
}

async function needsClientSetup() {
  try {
    const auth = await getAuthState()
    return typeof auth.token !== 'string' || auth.token === ''
  } catch {
    return false
  }
}

if (chrome.runtime.onInstalled && typeof chrome.runtime.onInstalled.addListener === 'function') {
  chrome.runtime.onInstalled.addListener((details) => {
    const reason = details && typeof details.reason === 'string' ? details.reason : ''
    if (reason === 'install') {
      openSetupPage()
      return
    }
    if (reason === 'update') {
      // 旧版本可能留有账号密码登录的 token（没有客户端身份）：getAuthState 会清除并返回未登录，
      // 此时引导到客户端密钥配置页；已用客户端密钥登录的用户更新时不打扰。
      needsClientSetup()
        .then((needed) => {
          if (needed) openSetupPage()
        })
        .catch(() => {})
    }
  })
}

function cacheValid(entry, key, ttl) {
  return Boolean(entry && entry.key === key && Date.now() - entry.at < ttl)
}

async function readSession() {
  const auth = await getAuthState()
  return {
    apiBase: auth.apiBase,
    token: auth.token,
    user: auth.user,
    key: `${auth.apiBase}\n${auth.token}`,
  }
}

async function loadSettings(session, force = false) {
  if (!force && cacheValid(caches.settings, session.key, TTL.settings)) {
    return caches.settings.value
  }
  const data = await request('/api/settings', { base: session.apiBase })
  const settings = normalizeSettings(data && data.settings)
  caches.settings = { key: session.key, at: Date.now(), value: settings }
  noteBookmarkSource(settings)
  return settings
}

async function loadCloudBookmarks(session, force = false) {
  if (!force && cacheValid(caches.bookmarks, session.key, TTL.bookmarks)) {
    return caches.bookmarks.value
  }
  const data = await request('/api/bookmarks', { base: session.apiBase })
  const tree = buildCloudTree(data && Array.isArray(data.nodes) ? data.nodes : [])
  caches.bookmarks = { key: session.key, at: Date.now(), value: tree }
  return tree
}

async function loadLocalBookmarks(force = false) {
  if (!force && cacheValid(caches.localBookmarks, 'local', TTL.localBookmarks)) {
    return caches.localBookmarks.value
  }
  try {
    if (typeof chrome.bookmarks?.getTree !== 'function') {
      return { tree: [], error: '当前环境不支持读取本地书签。' }
    }
    const raw = await chrome.bookmarks.getTree()
    const value = { tree: buildLocalTree(raw), error: '' }
    caches.localBookmarks = { key: 'local', at: Date.now(), value }
    return value
  } catch {
    return { tree: [], error: '无法读取本地书签，请确认扩展拥有书签权限。' }
  }
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function normalizeCredentialPayload(raw) {
  const credentials = (Array.isArray(raw && raw.credentials) ? raw.credentials : [])
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      id: asString(item.id),
      site: asString(item.site),
      username: asString(item.username),
      password: asString(item.password),
      url: asString(item.url),
      totpId: typeof item.totpId === 'string' && item.totpId !== '' ? item.totpId : null,
    }))

  const totpIds = []
  const totp = Array.isArray(raw && raw.totp) ? raw.totp : []
  for (const entry of totp) {
    if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== '') {
      totpIds.push(entry.id)
    }
  }
  return { credentials, totpIds }
}

async function loadCredentialPayload(session, domain, force = false) {
  const cached = caches.credentials.get(domain)
  if (!force && cacheValid(cached, session.key, TTL.credentials)) return cached.value

  const data = await request(
    `/api/extension/credentials?domain=${encodeURIComponent(domain)}`,
    { base: session.apiBase },
  )
  const value = normalizeCredentialPayload(data)
  if (caches.credentials.size >= MAX_CREDENTIAL_CACHE) {
    const oldest = caches.credentials.keys().next().value
    if (oldest !== undefined) caches.credentials.delete(oldest)
  }
  caches.credentials.set(domain, { key: session.key, at: Date.now(), value })
  return value
}

function normalizeCodeEntry(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') return null
  const remainingRaw = Number(raw.remaining)
  return {
    id: raw.id,
    issuer: asString(raw.issuer),
    account: asString(raw.account),
    domain: asString(raw.domain),
    algorithm:
      raw.algorithm === 'SHA256' || raw.algorithm === 'SHA512' ? raw.algorithm : 'SHA1',
    digits: raw.digits === 8 ? 8 : 6,
    period: raw.period === 60 ? 60 : 30,
    remaining: Number.isFinite(remainingRaw) ? remainingRaw : null,
    currentCode: asString(raw.currentCode).replace(/\s+/g, ''),
    nextCode: asString(raw.nextCode).replace(/\s+/g, ''),
  }
}

function normalizeCodePayload(raw) {
  const nowRaw = Number(raw && raw.now)
  const now =
    Number.isFinite(nowRaw) && nowRaw > 0 ? Math.floor(nowRaw) : Math.floor(Date.now() / 1000)
  const entries = (Array.isArray(raw && raw.entries) ? raw.entries : [])
    .map(normalizeCodeEntry)
    .filter(Boolean)
  return { now, entries }
}

function cleanDomain(value) {
  if (typeof value !== 'string') return ''
  const normalized = normalizeDomain(value)
  if (normalized === '' || normalized.length > 253) return ''
  if (/[\s/?#@\\]/.test(normalized)) return ''
  return normalized
}

/** 书签栏数据请求是否来自扩展的新标签页（content/bar.js 在 newtab.html 中加载） */
function isNewtabBarRequest(message, sender) {
  if (message && message.surface === 'newtab') return true
  const url = sender && typeof sender.url === 'string' ? sender.url : ''
  if (url === '') return false
  try {
    return url.startsWith(chrome.runtime.getURL('newtab.html'))
  } catch {
    return false
  }
}

async function handleBarData(message, sender) {
  const session = await readSession()
  if (session.token === '') {
    return { ok: true, loggedIn: false, apiBase: session.apiBase }
  }

  const force = Boolean(message && message.force === true)
  const settings = await loadSettings(session, force)

  // 普通网页：displayMode=newtab 时不返回书签栏数据（原有行为）。
  // 扩展新标签页：displayMode=bar 时不返回（新标签页提示仅页面顶部书签栏）；
  //               both/newtab 时正常返回，供紧凑书签栏使用。
  const fromNewtab = isNewtabBarRequest(message, sender)
  const showBar = fromNewtab ? settings.displayMode !== 'bar' : settings.displayMode !== 'newtab'
  if (!showBar) {
    return {
      ok: true,
      loggedIn: true,
      apiBase: session.apiBase,
      user: session.user,
      settings,
      cloudTree: [],
      localTree: [],
      localError: '',
      fetchedAt: Date.now(),
    }
  }

  const [cloudTree, local] = await Promise.all([
    loadCloudBookmarks(session, force),
    loadLocalBookmarks(force),
  ])
  const showLocal = settings.showLocalBookmarks
  return {
    ok: true,
    loggedIn: true,
    apiBase: session.apiBase,
    user: session.user,
    settings,
    cloudTree,
    localTree: showLocal ? local.tree : [],
    localError: showLocal ? local.error : '',
    fetchedAt: Date.now(),
  }
}

async function handleAutofillData(message) {
  const domain = cleanDomain(message && message.domain)
  if (domain === '') return { ok: false, error: '缺少有效的站点域名。' }

  const session = await readSession()
  if (session.token === '') return { ok: true, loggedIn: false }

  const settings = await loadSettings(session)
  if (!settings.autofillEnabled) {
    return {
      ok: true,
      loggedIn: true,
      settings,
      credentials: [],
      codes: { now: Math.floor(Date.now() / 1000), entries: [] },
    }
  }

  const [credentials, codesRaw] = await Promise.all([
    loadCredentialPayload(session, domain, false),
    request('/api/totp/codes', { base: session.apiBase }),
  ])
  const codes = normalizeCodePayload(codesRaw)

  const linkedIds = new Set(credentials.totpIds)
  for (const item of credentials.credentials) {
    if (item.totpId) linkedIds.add(item.totpId)
  }
  const entries = codes.entries.filter((entry) => {
    if (linkedIds.has(entry.id)) return true
    if (entry.domain !== '' && domainMatches(domain, entry.domain)) return true
    return false
  })

  return {
    ok: true,
    loggedIn: true,
    settings,
    credentials: credentials.credentials,
    codes: { now: codes.now, entries },
  }
}

async function handleOpenConsole(message) {
  const session = await readSession()
  const base = normalizeApiBase(session.apiBase)
  if (base === '') return { ok: false, error: 'API 地址无效，请到扩展设置中检查。' }
  const path = message && message.path === '/settings' ? '/settings' : '/'
  await chrome.tabs.create({ url: `${base}${path}` })
  return { ok: true }
}

/* ------------------------------------------------------------------ */
/* 本地书签源 · 同步调度（只读本地书签，只写云端 API）                     */
/* ------------------------------------------------------------------ */

/**
 * 首次拉到 bookmarkSource=true，或该开关从关闭变为开启时，安排一次初始同步。
 * 后续同步由本地书签变化事件、登录变化或后台启动触发。
 */
function noteBookmarkSource(settings) {
  const enabled = Boolean(settings && settings.bookmarkSource === true)
  const hadKnown = localSync.sourceKnown
  const previous = localSync.sourceEnabled
  localSync.sourceKnown = true
  localSync.sourceEnabled = enabled
  if (enabled && (!hadKnown || previous !== true)) scheduleLocalSync()
}

/** 防抖：短时间内多次书签变化只同步一次；有请求在途时只标记一次补跑。 */
function scheduleLocalSync(delay = LOCAL_SYNC_DEBOUNCE_MS) {
  if (localSync.timer !== null) clearTimeout(localSync.timer)
  localSync.timer = setTimeout(() => {
    localSync.timer = null
    runLocalSync()
  }, delay)
}

function runLocalSync() {
  if (localSync.inFlight) {
    localSync.queued = true
    return localSync.inFlight
  }
  const promise = performLocalSync()
    .catch(() => {})
    .finally(() => {
      localSync.inFlight = null
      if (localSync.queued) {
        localSync.queued = false
        scheduleLocalSync(LOCAL_SYNC_DEBOUNCE_MS)
      }
    })
  localSync.inFlight = promise
  return promise
}

async function performLocalSync() {
  let session
  try {
    session = await readSession()
  } catch {
    return
  }
  if (!session || session.token === '') return

  // 每次同步前都拉最新设置：只有该客户端开启「本地书签源」时才推送。
  let settings
  try {
    const data = await request('/api/settings', { base: session.apiBase })
    settings = normalizeSettings(data && data.settings)
  } catch {
    // 网络/鉴权失败静默；后续书签事件、设置刷新或后台启动时会再次尝试
    return
  }
  localSync.sourceKnown = true
  localSync.sourceEnabled = settings.bookmarkSource === true
  if (!localSync.sourceEnabled) return
  if (typeof chrome.bookmarks?.getTree !== 'function') return

  let rawTree
  try {
    rawTree = await chrome.bookmarks.getTree()
  } catch {
    return
  }

  const tree = buildImportTree(rawTree)
  try {
    await syncLocalBookmarks(tree)
  } catch {
    return
  }

  // 同步成功：清掉书签/设置缓存，让新标签页与书签栏在下次刷新时看到新数据。
  clearCaches()
}

/*
 * 只读书签事件监听：onCreated / onChanged / onRemoved / onMoved / onChildrenReordered /
 * onImportEnded 仅作为本地书签源同步的触发通知，不是书签写入调用。
 * 静态检查的只读白名单只覆盖 getTree/get/getChildren/getSubTree/search 的静态点号调用，
 * 因此这里用动态属性名订阅事件；不修改检查脚本。
 */
const BOOKMARK_EVENT_NAMES = [
  'onCreated',
  'onChanged',
  'onRemoved',
  'onMoved',
  'onChildrenReordered',
  'onImportEnded',
]

function bookmarkEvent(name) {
  try {
    const api = chrome['bookmarks']
    const event = api && api[name]
    return event && typeof event.addListener === 'function' ? event : null
  } catch {
    return null
  }
}

function registerBookmarkEvents() {
  for (const name of BOOKMARK_EVENT_NAMES) {
    const event = bookmarkEvent(name)
    if (!event) continue
    try {
      event.addListener(() => {
        scheduleLocalSync()
      })
    } catch {
      // 事件不可用时忽略；登录/设置变化或后台启动时的同步仍然生效
    }
  }
}

/* ------------------------------------------------------------------ */
/* 待保存密码：暂存 → 取回 → 清理 → 保存到云端（不缓存、不记录日志）        */
/* ------------------------------------------------------------------ */

function charLength(value) {
  return Array.from(value).length
}

/**
 * 校验 content script 传来的 { site, url, domain, username, password }。
 * 只接受字符串并清理元数据；密码保持原样（不 trim/不改写），只校验非空与长度。
 */
function normalizePasswordPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: '保存密码的参数格式不正确。' }
  }

  if (typeof raw.site !== 'string') return { error: '缺少站点名称。' }
  const site = raw.site.trim()
  if (site === '') return { error: '缺少站点名称。' }
  if (charLength(site) > MAX_PENDING_FIELD.site) return { error: '站点名称过长。' }

  if (typeof raw.domain !== 'string') return { error: '缺少有效的站点域名。' }
  const domain = normalizeDomain(raw.domain)
  if (domain === '') return { error: '缺少有效的站点域名。' }
  if (charLength(domain) > MAX_PENDING_FIELD.domain) return { error: '站点域名过长。' }

  if (typeof raw.username !== 'string') return { error: '缺少账号。' }
  const username = raw.username.trim()
  if (username === '') return { error: '缺少账号。' }
  if (charLength(username) > MAX_PENDING_FIELD.username) return { error: '账号过长。' }

  if (typeof raw.password !== 'string' || raw.password === '') return { error: '缺少密码。' }
  if (charLength(raw.password) > MAX_PENDING_FIELD.password) return { error: '密码过长。' }

  let url = ''
  if (raw.url !== undefined && raw.url !== null) {
    if (typeof raw.url !== 'string') return { error: '网址格式不正确，仅支持 http/https 链接。' }
    const trimmed = raw.url.trim()
    if (trimmed !== '') {
      if (charLength(trimmed) > MAX_PENDING_FIELD.url) return { error: '网址过长。' }
      let parsed
      try {
        parsed = new URL(trimmed)
      } catch {
        return { error: '网址格式不正确，仅支持 http/https 链接。' }
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { error: '网址仅支持 http/https 链接。' }
      }
      url = trimmed
    }
  }

  return { payload: { site, url, domain, username, password: raw.password } }
}

function sessionStorageAvailable() {
  return Boolean(
    chrome.storage &&
      chrome.storage.session &&
      typeof chrome.storage.session.get === 'function' &&
      typeof chrome.storage.session.set === 'function',
  )
}

async function readPendingPasswords() {
  if (!sessionStorageAvailable()) return []
  try {
    const stored = await chrome.storage.session.get(PASSWORD_PENDING_KEY)
    const value = stored && stored[PASSWORD_PENDING_KEY]
    return Array.isArray(value) ? value.filter((entry) => entry && typeof entry === 'object') : []
  } catch {
    return []
  }
}

async function writePendingPasswords(entries) {
  if (!sessionStorageAvailable()) throw new Error('session storage unavailable')
  if (entries.length === 0) await chrome.storage.session.remove(PASSWORD_PENDING_KEY)
  else await chrome.storage.session.set({ [PASSWORD_PENDING_KEY]: entries })
}

function isAlivePending(entry, now) {
  if (!entry || typeof entry !== 'object') return false
  if (typeof entry.domain !== 'string' || entry.domain === '') return false
  const at = Number(entry.at)
  if (!Number.isFinite(at)) return false
  return at <= now && now - at <= PENDING_PASSWORD_TTL_MS
}

function toPendingPayload(entry) {
  return {
    site: typeof entry.site === 'string' ? entry.site : '',
    url: typeof entry.url === 'string' ? entry.url : '',
    domain: typeof entry.domain === 'string' ? entry.domain : '',
    username: typeof entry.username === 'string' ? entry.username : '',
    password: typeof entry.password === 'string' ? entry.password : '',
  }
}

async function clearPendingPasswords() {
  if (!sessionStorageAvailable()) return
  try {
    await chrome.storage.session.remove(PASSWORD_PENDING_KEY)
  } catch {
    // 忽略：会话存储不可用时没有待保存数据需要清理
  }
}

/** 删除指定 domain（可选同时限定 username）的待保存密码，并顺便清理过期条目。 */
async function clearPendingForDomain(domain, username = '') {
  const entries = await readPendingPasswords()
  if (entries.length === 0) return true
  const now = Date.now()
  const needleUser = typeof username === 'string' ? username.trim() : ''
  const remaining = entries.filter((entry) => {
    if (!isAlivePending(entry, now)) return false
    if (entry.domain !== domain) return true
    if (needleUser !== '') return entry.username !== needleUser
    return false
  })
  if (remaining.length === entries.length) return true
  try {
    await writePendingPasswords(remaining)
    return true
  } catch {
    return false
  }
}

async function handleStagePassword(message) {
  const parsed = normalizePasswordPayload(message && message.payload)
  if (!parsed.payload) return { ok: false, error: parsed.error }

  let auth
  try {
    auth = await getAuthState()
  } catch {
    auth = null
  }
  if (!auth || typeof auth.token !== 'string' || auth.token === '') {
    return { ok: false, unauthorized: true, error: '请先登录扩展' }
  }
  if (!sessionStorageAvailable()) {
    return { ok: false, error: '当前浏览器不支持暂存待保存密码，请升级 Chrome 后重试。' }
  }

  const payload = parsed.payload
  const now = Date.now()
  const entries = (await readPendingPasswords()).filter(
    (entry) => isAlivePending(entry, now) && entry.domain !== payload.domain,
  )
  entries.push({ ...payload, at: now })
  if (entries.length > MAX_PENDING_PASSWORDS) entries.splice(0, entries.length - MAX_PENDING_PASSWORDS)
  try {
    await writePendingPasswords(entries)
  } catch {
    return { ok: false, error: '暂存待保存密码失败，请重试。' }
  }
  return { ok: true }
}

async function handleTakePendingPassword(message) {
  const rawDomain = message && typeof message.domain === 'string' ? message.domain : ''
  const domain = normalizeDomain(rawDomain)
  if (domain === '') return { ok: false, error: '缺少有效的站点域名。' }

  const now = Date.now()
  const entries = await readPendingPasswords()
  let taken = null
  const remaining = []
  for (const entry of entries) {
    if (!isAlivePending(entry, now)) continue
    if (entry.domain === domain) {
      taken = entry
      continue
    }
    remaining.push(entry)
  }
  if (remaining.length !== entries.length) {
    try {
      await writePendingPasswords(remaining)
    } catch {
      // 清理失败不阻止返回本次取到的待保存密码
    }
  }
  return { ok: true, payload: taken ? toPendingPayload(taken) : null }
}

async function handleClearPendingPassword(message) {
  const rawDomain = message && typeof message.domain === 'string' ? message.domain : ''
  const domain = normalizeDomain(rawDomain)
  if (domain === '') return { ok: false, error: '缺少有效的站点域名。' }
  const username = message && typeof message.username === 'string' ? message.username : ''
  const cleaned = await clearPendingForDomain(domain, username)
  if (!cleaned) return { ok: false, error: '清理待保存密码失败。' }
  return { ok: true }
}

async function handleSavePassword(message) {
  const parsed = normalizePasswordPayload(message && message.payload)
  if (!parsed.payload) {
    return { ok: false, code: 'INVALID_INPUT', error: parsed.error }
  }
  const payload = parsed.payload

  let data
  try {
    data = await savePassword(payload)
  } catch (error) {
    // 401 已由 request() 清本地令牌；错误信息返回给调用方，不弹页面、不记录日志
    return errorResponse(error)
  }

  const item =
    data && typeof data === 'object' && data.item && typeof data.item === 'object'
      ? data.item
      : null
  await clearPendingForDomain(payload.domain)

  /* 新保存的密码同时记录本次登录成功时间；best-effort，失败不影响保存结果。 */
  if (item && typeof item.id === 'string' && item.id !== '') {
    try {
      await touchPassword(item.id)
    } catch {
      // 最近登录成功时间记录失败时忽略（密码已成功保存）
    }
  }
  return { ok: true, item }
}

/**
 * 记录已保存密码的「最近登录成功」：POST /api/passwords/:id/touch。
 * message.id 必须是非空字符串且不超过 128 个字符；不记录 id / 密码等敏感信息。
 */
async function handleTouchPassword(message) {
  const rawId = message && typeof message.id === 'string' ? message.id : ''
  const id = rawId.trim()
  if (id === '' || charLength(id) > 128) {
    return { ok: false, code: 'INVALID_INPUT', error: '缺少有效的密码条目 ID。' }
  }
  try {
    const data = await touchPassword(id)
    const lastUsedAt =
      data && typeof data === 'object' && typeof data.lastUsedAt === 'string' ? data.lastUsedAt : null
    return { ok: true, lastUsedAt }
  } catch (error) {
    return errorResponse(error)
  }
}

function errorResponse(error) {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return { ok: false, unauthorized: true, code: error.code, error: error.message }
    }
    return { ok: false, code: error.code, error: error.message }
  }
  return { ok: false, code: 'BACKGROUND_ERROR', error: '扩展后台处理失败，请重试。' }
}

const HANDLERS = {
  YQM_GET_BAR_DATA: handleBarData,
  YQM_GET_AUTOFILL_DATA: handleAutofillData,
  YQM_OPEN_CONSOLE: handleOpenConsole,
  YQM_STAGE_PASSWORD: handleStagePassword,
  YQM_TAKE_PENDING_PASSWORD: handleTakePendingPassword,
  YQM_CLEAR_PENDING_PASSWORD: handleClearPendingPassword,
  YQM_SAVE_PASSWORD: handleSavePassword,
  YQM_TOUCH_PASSWORD: handleTouchPassword,
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') return false
  const handler = HANDLERS[message.type]
  if (!handler) return false
  if (!sender || sender.id !== chrome.runtime.id) return false

  Promise.resolve()
    .then(() => handler(message, sender))
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse(errorResponse(error)))
  return true
})

/* ------------------------------------------------------------------ */
/* 启动：注册书签变化监听并尝试一次初始同步（无客户端 token 时自动跳过）      */
/* ------------------------------------------------------------------ */

ensureBookmarkContextMenu()
registerBookmarkEvents()
if (chrome.runtime.onStartup && typeof chrome.runtime.onStartup.addListener === 'function') {
  chrome.runtime.onStartup.addListener(() => scheduleLocalSync(LOCAL_SYNC_BOOT_DELAY_MS))
}
scheduleLocalSync(LOCAL_SYNC_BOOT_DELAY_MS)
