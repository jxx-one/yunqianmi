import {
  DEFAULT_API_BASE,
  api,
  clearAuth,
  consoleSettingsUrl,
  consoleUrl,
  getAuthState,
  loginWithClientKey,
  normalizeApiBase,
  sanitizeUser,
  setApiBase,
} from './lib/api.js'
import { brandMark, formatDateTime, icon, initials, replaceChildren } from './lib/dom.js'

const byId = (id) => document.getElementById(id)

const els = {
  brand: byId('options-brand'),
  title: byId('options-title'),
  lead: byId('options-lead'),
  setupCard: byId('setup-card'),
  setupNotice: byId('setup-notice'),
  setupForm: byId('setup-form'),
  setupApiBase: byId('setup-api-base'),
  setupClientKey: byId('setup-client-key'),
  setupError: byId('setup-error'),
  setupSubmit: byId('setup-submit'),
  setupTest: byId('setup-test'),
  connectionCard: byId('connection-card'),
  baseForm: byId('base-form'),
  apiBase: byId('api-base'),
  baseSave: byId('base-save'),
  baseTest: byId('base-test'),
  baseStatus: byId('base-status'),
  accountCard: byId('account-card'),
  authStatus: byId('auth-status'),
  userAvatar: byId('user-avatar'),
  userDisplay: byId('user-display'),
  userUsername: byId('user-username'),
  userRole: byId('user-role'),
  userLogin: byId('user-login'),
  logoutButton: byId('logout-button'),
  openConsole: byId('open-console'),
  openConsoleSettings: byId('open-console-settings'),
}

const state = {
  apiBase: DEFAULT_API_BASE,
  loggedIn: false,
  user: null,
  client: null,
  setupMode: false,
  setupBusy: false,
  setupTestBusy: false,
  baseBusy: false,
  testBusy: false,
  logoutBusy: false,
}

function hydrateStaticIcons() {
  for (const node of document.querySelectorAll('[data-icon]')) {
    const name = node.getAttribute('data-icon') || ''
    const size = Number(node.getAttribute('data-icon-size')) || 18
    if (name !== '') replaceChildren(node, icon(name, size))
  }
}

function el(tag, options = {}, ...children) {
  const node = document.createElement(tag)
  if (options.className) node.className = options.className
  if (options.text !== undefined) node.textContent = String(options.text)
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function renderBrand() {
  replaceChildren(
    els.brand,
    brandMark(32),
    el('span', { className: 'brand-name' }, '云签密'),
    el('span', { className: 'brand-sub' }, '扩展设置'),
  )
}

function setStatus(node, message, tone = 'info') {
  if (!message) {
    node.hidden = true
    node.textContent = ''
    return
  }
  node.hidden = false
  node.textContent = message
  node.className = `status-line is-${tone}`
}

function setBaseStatus(message, tone = 'info') {
  setStatus(els.baseStatus, message, tone)
}

function setAuthStatus(message, tone = 'info') {
  setStatus(els.authStatus, message, tone)
}

function setSetupNotice(message, tone = 'info') {
  setStatus(els.setupNotice, message, tone)
}

function setSetupError(message) {
  els.setupError.hidden = message === ''
  els.setupError.textContent = message
}

/* ---------------- 状态渲染 ---------------- */

function renderIntro() {
  if (state.loggedIn) {
    els.title.textContent = '已连接到云签密'
    els.lead.textContent =
      '当前客户端已登录。可以在这里修改网站地址、测试连接或退出登录；显示方式、自动填充与本地书签区由 Web 控制台按客户端分别设置。'
    return
  }
  if (state.setupMode) {
    els.title.textContent = '欢迎使用云签密 · 首次配置'
    els.lead.textContent =
      '填写你的网站地址（API 地址）和客户端密钥，一次完成连接与登录。本地开发默认地址为 http://127.0.0.1:8787；如果后端部署在线上或另一台电脑，请改成你的网站地址。'
    return
  }
  els.title.textContent = '连接你的云签密'
  els.lead.textContent =
    '填写网站地址和客户端密钥即可登录扩展。「显示方式」「自动填充」「本地书签区」由 Web 控制台按客户端分别设置。'
}

function renderAccount() {
  if (!state.loggedIn) {
    els.userAvatar.textContent = ''
    els.userDisplay.textContent = ''
    els.userUsername.textContent = ''
    els.userRole.hidden = true
    els.userRole.textContent = ''
    els.userLogin.textContent = ''
    return
  }

  const user = state.user || {}
  const client = state.client || null
  const username = typeof user.username === 'string' ? user.username : ''
  const clientName = client && typeof client.name === 'string' ? client.name : ''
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

  replaceChildren(els.userAvatar, document.createTextNode(initials(displayName, '云')))
  els.userDisplay.textContent = displayName
  els.userUsername.textContent = isClient
    ? clientName !== ''
      ? `客户端：${clientName}`
      : '扩展客户端'
    : username !== ''
      ? `@${username}`
      : ''
  els.userRole.hidden = false
  els.userRole.textContent = roleLabel
  const loginAt = typeof user.loginAt === 'string' ? user.loginAt : ''
  els.userLogin.textContent =
    loginAt === '' ? '登录状态有效' : `登录时间 ${formatDateTime(loginAt)}`
}

function syncSetupButtons() {
  const busy = state.setupBusy || state.setupTestBusy
  els.setupSubmit.disabled = busy
  els.setupTest.disabled = busy
  els.setupApiBase.disabled = busy
  els.setupClientKey.disabled = busy
  els.setupSubmit.textContent = state.setupBusy ? '连接中…' : '保存并登录'
  els.setupTest.textContent = state.setupTestBusy ? '测试中…' : '测试连接'
}

function syncBaseButtons() {
  const busy = state.baseBusy || state.testBusy
  els.baseSave.disabled = busy
  els.baseTest.disabled = busy
  els.baseSave.textContent = state.baseBusy ? '保存中…' : '保存地址'
  els.baseTest.textContent = state.testBusy ? '测试中…' : '测试连接'
}

function syncLogoutButton() {
  els.logoutButton.disabled = state.logoutBusy
  els.logoutButton.textContent = state.logoutBusy ? '退出中…' : '退出登录'
}

function renderAuth() {
  els.setupCard.hidden = state.loggedIn
  els.connectionCard.hidden = !state.loggedIn
  els.accountCard.hidden = !state.loggedIn
  renderIntro()
  renderAccount()
  syncSetupButtons()
  syncBaseButtons()
  syncLogoutButton()
}

function focusSetupStart() {
  window.setTimeout(() => {
    if (state.loggedIn) return
    if (state.setupMode) {
      els.setupApiBase.focus()
      els.setupApiBase.select()
      return
    }
    els.setupClientKey.focus()
  }, 0)
}

/* ---------------- 首次配置：网站地址 + 客户端密钥 ---------------- */

async function onSetupSubmit(event) {
  event.preventDefault()
  if (state.setupBusy || state.setupTestBusy) return
  setSetupError('')
  setSetupNotice('')

  const normalized = normalizeApiBase(els.setupApiBase.value)
  if (normalized === '') {
    setSetupError('请输入以 http:// 或 https:// 开头的有效网站地址（API 地址）。')
    els.setupApiBase.focus()
    return
  }
  const key = els.setupClientKey.value.trim()
  if (key === '') {
    setSetupError('请输入客户端密钥。')
    els.setupClientKey.focus()
    return
  }

  state.setupBusy = true
  syncSetupButtons()
  try {
    let saved
    try {
      saved = await setApiBase(normalized)
    } catch (error) {
      setSetupError(
        (error && error.message) || '保存网站地址失败，请检查地址格式后重试。',
      )
      els.setupApiBase.focus()
      return
    }
    state.apiBase = saved.apiBase
    els.setupApiBase.value = state.apiBase
    els.apiBase.value = state.apiBase

    let result
    try {
      result = await loginWithClientKey(key)
    } catch (error) {
      setSetupError(
        (error && error.message) || '连接失败，请检查网站地址、客户端密钥和网络后重试。',
      )
      if (
        error &&
        (error.status === 401 || error.code === 'INVALID_CLIENT_KEY')
      ) {
        els.setupClientKey.value = ''
        els.setupClientKey.focus()
      } else if (error && error.code === 'INVALID_API_BASE') {
        els.setupApiBase.focus()
      } else if (error && error.status === 0) {
        els.setupClientKey.focus()
      }
      return
    }

    state.loggedIn = true
    state.user = result.user
    state.client = result.client || null
    els.setupClientKey.value = ''
    setSetupError('')
    setBaseStatus('')
    setAuthStatus('连接成功 · 已登录为扩展客户端。', 'success')
    renderAuth()
    els.accountCard.focus()
  } finally {
    state.setupBusy = false
    syncSetupButtons()
  }
}

async function onSetupTest() {
  if (state.setupBusy || state.setupTestBusy) return
  const normalized = normalizeApiBase(els.setupApiBase.value)
  if (normalized === '') {
    setSetupError('请输入以 http:// 或 https:// 开头的有效网站地址（API 地址）。')
    els.setupApiBase.focus()
    return
  }

  setSetupError('')
  state.setupTestBusy = true
  syncSetupButtons()
  setSetupNotice('正在测试连接…', 'info')
  try {
    const config = await api.getConfig(normalized)
    const appName =
      config && typeof config.appName === 'string' && config.appName.trim() !== ''
        ? config.appName
        : '云签密'
    const mode = config && config.demoMode === true ? '演示模式' : '正式模式'
    setSetupNotice(
      `连接成功 · ${appName}（${mode}）。地址尚未保存，点击「保存并登录」后生效。`,
      'success',
    )
  } catch (error) {
    setSetupNotice(
      `连接失败：${(error && error.message) || '请检查网站地址与 Worker 服务状态。'}`,
      'error',
    )
  } finally {
    state.setupTestBusy = false
    syncSetupButtons()
  }
}

/* ---------------- 已登录：连接设置 ---------------- */

async function onBaseSubmit(event) {
  event.preventDefault()
  if (state.baseBusy || state.testBusy || state.setupBusy) return

  const normalized = normalizeApiBase(els.apiBase.value)
  if (normalized === '') {
    setBaseStatus('请输入以 http:// 或 https:// 开头的有效网站地址（API 地址）。', 'error')
    els.apiBase.focus()
    return
  }

  state.baseBusy = true
  syncBaseButtons()
  setBaseStatus('正在保存…', 'info')
  try {
    const result = await setApiBase(normalized)
    state.apiBase = result.apiBase
    els.apiBase.value = result.apiBase
    els.setupApiBase.value = result.apiBase
    if (result.changed) {
      state.loggedIn = false
      state.user = null
      state.client = null
      els.setupClientKey.value = ''
      setBaseStatus('')
      setAuthStatus('')
      setSetupError('')
      renderAuth()
      setSetupNotice('网站地址已更新，请重新输入客户端密钥登录。', 'info')
      els.setupClientKey.focus()
    } else {
      setBaseStatus('网站地址已保存。', 'success')
    }
  } catch (error) {
    setBaseStatus(
      (error && error.message) || '保存失败，请检查网站地址格式后重试。',
      'error',
    )
  } finally {
    state.baseBusy = false
    syncBaseButtons()
  }
}

async function onBaseTest() {
  if (state.baseBusy || state.testBusy) return
  const normalized = normalizeApiBase(els.apiBase.value)
  if (normalized === '') {
    setBaseStatus('请输入以 http:// 或 https:// 开头的有效网站地址（API 地址）。', 'error')
    els.apiBase.focus()
    return
  }

  state.testBusy = true
  syncBaseButtons()
  setBaseStatus('正在测试连接…', 'info')
  try {
    const config = await api.getConfig(normalized)
    const appName =
      config && typeof config.appName === 'string' && config.appName.trim() !== ''
        ? config.appName
        : '云签密'
    const mode = config && config.demoMode === true ? '演示模式' : '正式模式'
    const unsaved = normalized !== state.apiBase
    setBaseStatus(
      `连接成功 · ${appName}（${mode}）${unsaved ? '。当前地址尚未保存。' : ''}`,
      'success',
    )
  } catch (error) {
    setBaseStatus(
      `连接失败：${(error && error.message) || '请检查网站地址与 Worker 服务状态。'}`,
      'error',
    )
  } finally {
    state.testBusy = false
    syncBaseButtons()
  }
}

async function onLogout() {
  if (state.logoutBusy) return
  state.logoutBusy = true
  syncLogoutButton()
  try {
    await clearAuth()
    state.loggedIn = false
    state.user = null
    state.client = null
    els.setupClientKey.value = ''
    els.setupApiBase.value = state.apiBase
    els.apiBase.value = state.apiBase
    setBaseStatus('')
    setAuthStatus('')
    setSetupError('')
    renderAuth()
    setSetupNotice('已退出登录，扩展本地令牌已删除。', 'success')
    els.setupClientKey.focus()
  } catch {
    setAuthStatus('退出失败，请刷新设置页后重试。', 'error')
  } finally {
    state.logoutBusy = false
    syncLogoutButton()
  }
}

/* ---------------- 打开页面 ---------------- */

function showPageMessage(message) {
  if (state.loggedIn) setBaseStatus(message, 'error')
  else setSetupError(message)
}

async function openTab(url) {
  if (url === '') {
    showPageMessage('网站地址无效，请先填写并保存正确的网站地址。')
    return
  }
  try {
    await chrome.tabs.create({ url })
  } catch {
    showPageMessage('无法打开标签页，请检查网站地址。')
  }
}

function wireEvents() {
  els.setupForm.addEventListener('submit', onSetupSubmit)
  els.setupTest.addEventListener('click', onSetupTest)
  els.baseForm.addEventListener('submit', onBaseSubmit)
  els.baseTest.addEventListener('click', onBaseTest)
  els.logoutButton.addEventListener('click', onLogout)
  els.openConsole.addEventListener('click', () => openTab(consoleUrl(state.apiBase)))
  els.openConsoleSettings.addEventListener('click', () =>
    openTab(consoleSettingsUrl(state.apiBase)),
  )
}

async function init() {
  hydrateStaticIcons()
  renderBrand()
  state.setupMode = new URLSearchParams(window.location.search).get('setup') === '1'
  wireEvents()
  setSetupNotice('')
  setSetupError('')
  setBaseStatus('')
  setAuthStatus('')
  renderAuth()

  try {
    const auth = await getAuthState()
    state.apiBase = auth.apiBase
    state.loggedIn = Boolean(auth.token)
    state.user = auth.user
    state.client = auth.client
    els.setupApiBase.value = state.apiBase
    els.apiBase.value = state.apiBase
    renderAuth()

    if (state.loggedIn) {
      try {
        const me = await api.getMe()
        const fresh = me && me.user && typeof me.user === 'object' ? sanitizeUser(me.user) : null
        if (fresh) {
          state.user = fresh
          renderAccount()
        }
      } catch (error) {
        if (error && error.status === 401) {
          state.loggedIn = false
          state.user = null
          state.client = null
          els.setupClientKey.value = ''
          setBaseStatus('')
          setAuthStatus('')
          setSetupError('')
          renderAuth()
          setSetupNotice('登录状态已失效，请重新输入客户端密钥登录。', 'info')
          els.setupClientKey.focus()
        }
      }
      return
    }

    if (auth.legacy === true) {
      setSetupNotice(
        '检测到旧版登录状态，已清除；请填写网站地址并输入客户端密钥重新连接。',
        'info',
      )
    }
    focusSetupStart()
  } catch {
    setSetupError('无法读取扩展本地设置，请刷新页面后重试。')
  }
}

init().catch(() => {
  setSetupError('扩展设置初始化失败，请刷新页面后重试。')
})
