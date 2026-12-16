import {
  DEFAULT_API_BASE,
  api,
  clearAuth,
  consoleSettingsUrl,
  consoleUrl,
  getAuthState,
  loginWithClientKey,
  normalizeApiBase,
  setApiBase,
} from './lib/api.js'
import { normalizeSettings } from './lib/settings.js'
import { brandMark, el, icon, replaceChildren } from './lib/dom.js'

const byId = (id) => document.getElementById(id)

const els = {
  header: byId('newtab-header'),
  brand: byId('brand'),
  headerOptions: byId('header-options'),
  main: byId('main'),
  viewLoading: byId('view-loading'),
  viewLogin: byId('view-login'),
  viewError: byId('view-error'),
  viewBarOnly: byId('view-bar-only'),
  viewCompact: byId('view-compact'),
  loginForm: byId('login-form'),
  loginMark: byId('login-mark'),
  loginNotice: byId('login-notice'),
  loginApiBase: byId('login-api-base'),
  loginClientKey: byId('login-client-key'),
  loginError: byId('login-error'),
  loginSubmit: byId('login-submit'),
  loginOptions: byId('login-options'),
  errorMessage: byId('error-message'),
  errorRetry: byId('error-retry'),
  errorSettings: byId('error-settings'),
  barOnlyConsole: byId('bar-only-console'),
  barOnlySettings: byId('bar-only-settings'),
  compactMark: byId('compact-mark'),
  compactClient: byId('compact-client'),
  compactRefresh: byId('compact-refresh'),
  compactConsole: byId('compact-console'),
  compactOptions: byId('compact-options'),
  compactLogout: byId('compact-logout'),
}

const state = {
  apiBase: DEFAULT_API_BASE,
  loggedIn: false,
  user: null,
  client: null,
  settings: null,
  view: 'loading',
  loading: false,
  loginBusy: false,
  loadSeq: 0,
}

const VIEW_ELEMENTS = {
  loading: els.viewLoading,
  login: els.viewLogin,
  error: els.viewError,
  barOnly: els.viewBarOnly,
  compact: els.viewCompact,
}

function hydrateStaticIcons() {
  for (const node of document.querySelectorAll('[data-icon]')) {
    const name = node.getAttribute('data-icon') || ''
    const size = Number(node.getAttribute('data-icon-size')) || 18
    if (name === '') continue
    replaceChildren(node, icon(name, size))
  }
}

function renderBrand() {
  replaceChildren(
    els.brand,
    brandMark(36),
    el(
      'span',
      { className: 'brand-text' },
      el('span', { className: 'brand-name' }, '云签密'),
      el('span', { className: 'brand-sub' }, '书签页'),
    ),
  )
}

function openOptions() {
  try {
    const result = chrome.runtime.openOptionsPage()
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {
    // 忽略：浏览器拒绝打开扩展设置时保持当前页面
  }
}

function consoleUrlFor(path) {
  if (path === '/settings') return consoleSettingsUrl(state.apiBase)
  const base = consoleUrl(state.apiBase)
  if (base === '') return ''
  const clean = String(path || '/').replace(/^\/+/, '')
  return `${base}${clean}`
}

async function openConsole(path = '/') {
  const url = consoleUrlFor(path)
  if (url === '') return
  try {
    await chrome.tabs.create({ url })
  } catch {
    // 浏览器拒绝打开标签页时保持当前页面
  }
}

function showView(name) {
  state.view = name
  for (const [key, node] of Object.entries(VIEW_ELEMENTS)) node.hidden = key !== name
  // 紧凑书签栏由 content/bar.js 挂载在页面顶部：隐藏页面自己的页头，避免出现两条“品牌栏”。
  const barMountedOrPending = name === 'compact' || name === 'loading'
  els.header.hidden = barMountedOrPending
  document.body.classList.toggle('is-compact', barMountedOrPending)
}

function setLoginError(message) {
  els.loginError.hidden = message === ''
  els.loginError.textContent = message
}

function setLoginBusy(busy) {
  state.loginBusy = busy
  els.loginSubmit.disabled = busy
  els.loginSubmit.textContent = busy ? '连接中…' : '保存并登录'
  els.loginOptions.disabled = busy
  els.loginApiBase.disabled = busy
  els.loginClientKey.disabled = busy
}

function enterLogin(message = '') {
  state.loadSeq += 1
  state.loggedIn = false
  state.user = null
  state.client = null
  state.settings = null
  state.loading = false
  clearCompact()
  els.loginClientKey.value = ''
  els.loginApiBase.value = state.apiBase
  els.loginNotice.hidden = message === ''
  els.loginNotice.textContent = message
  setLoginError('')
  setLoginBusy(false)
  showView('login')
  window.setTimeout(() => {
    if (state.view !== 'login') return
    if (els.loginApiBase.value === '') els.loginApiBase.focus()
    else els.loginClientKey.focus()
  }, 0)
}

function clearCompact() {
  els.compactClient.textContent = ''
  els.compactRefresh.disabled = false
}

async function handleLogout() {
  state.loadSeq += 1
  state.loggedIn = false
  try {
    await clearAuth()
  } catch {
    // 本地存储清理失败时仍回到登录界面
  }
  state.user = null
  state.client = null
  state.settings = null
  enterLogin('')
}

async function handleAuthLost(message) {
  enterLogin(message || '登录状态已失效，请重新登录。')
}

function showError(message) {
  state.loading = false
  els.errorMessage.textContent = message || '加载失败，请稍后重试。'
  showView('error')
}

function renderCompact() {
  const user = state.user || {}
  const client = state.client || null
  const clientName = client && typeof client.name === 'string' ? client.name : ''
  const username = typeof user.username === 'string' ? user.username : ''
  const displayName =
    (typeof user.displayName === 'string' && user.displayName.trim() !== ''
      ? user.displayName
      : '') ||
    username ||
    clientName ||
    '已登录客户端'
  const isClient = user.role === 'client' || Boolean(client)
  const roleLabel =
    (typeof user.roleLabel === 'string' && user.roleLabel.trim() !== ''
      ? user.roleLabel
      : '') || (isClient ? '扩展客户端' : '已登录')
  const name = clientName || displayName
  els.compactClient.textContent = `当前客户端：${name} · ${roleLabel}`
  els.compactRefresh.disabled = state.loading
}

async function loadAll() {
  if (state.loading) return
  const seq = ++state.loadSeq
  state.loading = true
  showView('loading')

  try {
    const settingsPayload = await api.getSettings()
    if (seq !== state.loadSeq) return
    const settings = normalizeSettings(settingsPayload && settingsPayload.settings)
    state.settings = settings

    if (settings.displayMode === 'bar') {
      // 仅页面顶部书签栏：新标签页不显示紧凑栏（content/bar.js 在扩展页遇到 bar 模式也会隐藏）。
      state.loading = false
      showView('barOnly')
      return
    }

    // 仍请求一次云端书签用于错误检测；紧凑书签栏本身由 content/bar.js 通过后台读取并渲染。
    await api.getBookmarks()
    if (seq !== state.loadSeq) return
    state.loading = false
    renderCompact()
    showView('compact')
  } catch (error) {
    if (seq !== state.loadSeq) return
    if (error && error.status === 401) {
      await handleAuthLost('登录状态已失效，请重新登录。')
      return
    }
    showError(error && error.message ? error.message : '加载书签失败，请稍后重试。')
  } finally {
    if (seq === state.loadSeq) state.loading = false
  }
}

async function onLoginSubmit(event) {
  event.preventDefault()
  if (state.loginBusy) return
  setLoginError('')

  const normalized = normalizeApiBase(els.loginApiBase.value)
  if (normalized === '') {
    setLoginError('请输入以 http:// 或 https:// 开头的有效网站地址（API 地址）。')
    els.loginApiBase.focus()
    return
  }
  const key = els.loginClientKey.value.trim()
  if (key === '') {
    setLoginError('请输入客户端密钥。')
    els.loginClientKey.focus()
    return
  }

  setLoginBusy(true)
  try {
    let saved
    try {
      saved = await setApiBase(normalized)
    } catch (error) {
      setLoginError((error && error.message) || '保存网站地址失败，请检查地址格式后重试。')
      els.loginApiBase.focus()
      return
    }
    state.apiBase = saved.apiBase
    els.loginApiBase.value = state.apiBase

    let result
    try {
      result = await loginWithClientKey(key)
    } catch (error) {
      setLoginError((error && error.message) || '登录失败，请稍后再试。')
      if (error && (error.status === 401 || error.code === 'INVALID_CLIENT_KEY')) {
        els.loginClientKey.value = ''
        els.loginClientKey.focus()
      } else if (error && error.code === 'INVALID_API_BASE') {
        els.loginApiBase.focus()
      }
      return
    }

    state.loggedIn = true
    state.user = result.user
    state.client = result.client || null
    els.loginClientKey.value = ''
    await loadAll()
  } catch (error) {
    setLoginError((error && error.message) || '登录失败，请稍后再试。')
  } finally {
    setLoginBusy(false)
  }
}

function onStorageChanged(changes, area) {
  if (area !== 'local' || !changes) return

  if (Object.prototype.hasOwnProperty.call(changes, 'apiBase')) {
    state.apiBase = normalizeApiBase(changes.apiBase.newValue) || DEFAULT_API_BASE
    if (state.view === 'login' && document.activeElement !== els.loginApiBase) {
      els.loginApiBase.value = state.apiBase
    }
  }

  if (Object.prototype.hasOwnProperty.call(changes, 'extToken')) {
    const next = changes.extToken.newValue
    const hasToken = typeof next === 'string' && next !== ''
    if (!hasToken && state.loggedIn) {
      handleAuthLost('登录状态已失效，请重新登录。')
    }
  }
}

function wireEvents() {
  els.loginForm.addEventListener('submit', onLoginSubmit)
  els.loginOptions.addEventListener('click', openOptions)
  els.headerOptions.addEventListener('click', openOptions)
  els.errorRetry.addEventListener('click', () => loadAll())
  els.errorSettings.addEventListener('click', openOptions)
  els.barOnlyConsole.addEventListener('click', () => openConsole('/clients'))
  els.barOnlySettings.addEventListener('click', () => openConsole('/settings'))
  els.compactRefresh.addEventListener('click', () => loadAll())
  els.compactConsole.addEventListener('click', () => openConsole('/'))
  els.compactOptions.addEventListener('click', openOptions)
  els.compactLogout.addEventListener('click', handleLogout)
  chrome.storage.onChanged.addListener(onStorageChanged)
}

async function init() {
  hydrateStaticIcons()
  renderBrand()
  replaceChildren(els.loginMark, brandMark(46))
  replaceChildren(els.compactMark, brandMark(42))
  wireEvents()
  showView('loading')

  let auth
  try {
    auth = await getAuthState()
  } catch {
    showError('无法读取扩展本地设置，请刷新页面后重试。')
    return
  }
  state.apiBase = auth.apiBase
  state.loggedIn = Boolean(auth.token)
  state.user = auth.user
  state.client = auth.client
  els.loginApiBase.value = state.apiBase

  if (!state.loggedIn) {
    enterLogin(
      auth.legacy === true
        ? '检测到旧版登录状态，已清除；请填写网站地址并输入客户端密钥重新连接。'
        : '',
    )
    return
  }
  await loadAll()
}

init().catch((error) => {
  showError(error && error.message ? error.message : '页面初始化失败，请刷新后重试。')
})
