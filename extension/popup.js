import {
  DEFAULT_API_BASE,
  api,
  clearAuth,
  consoleUrl,
  getAuthState,
  loginWithClientKey,
  normalizeApiBase,
  setApiBase,
} from './lib/api.js'
import { domainMatches } from './lib/domain.js'
import { brandMark, el, icon, initials, replaceChildren } from './lib/dom.js'

const byId = (id) => document.getElementById(id)

const els = {
  brand: byId('popup-brand'),
  user: byId('popup-user'),
  viewLoading: byId('popup-loading'),
  viewLogin: byId('popup-login'),
  viewError: byId('popup-error'),
  viewContent: byId('popup-content'),
  loginForm: byId('popup-login-form'),
  loginNotice: byId('popup-login-notice'),
  loginApiBase: byId('popup-api-base'),
  loginClientKey: byId('popup-client-key'),
  loginError: byId('popup-login-error'),
  loginSubmit: byId('popup-login-submit'),
  loginOptions: byId('popup-login-options'),
  errorMessage: byId('popup-error-message'),
  errorRetry: byId('popup-error-retry'),
  errorSettings: byId('popup-error-settings'),
  siteBar: document.querySelector('.site-bar'),
  siteIcon: byId('site-icon'),
  siteDomain: byId('site-domain'),
  siteState: byId('site-state'),
  siteUnsupported: byId('site-unsupported'),
  status: byId('popup-status'),
  credSection: byId('cred-section'),
  credCount: byId('cred-count'),
  credList: byId('cred-list'),
  credEmpty: byId('cred-empty'),
  totpSection: byId('totp-section'),
  totpCount: byId('totp-count'),
  totpList: byId('totp-list'),
  totpEmpty: byId('totp-empty'),
  footer: byId('popup-footer'),
  footerBookmarks: byId('footer-bookmarks'),
  footerConsole: byId('footer-console'),
  footerOptions: byId('footer-options'),
  footerLogout: byId('footer-logout'),
  toast: byId('popup-toast'),
}

const VIEWS = {
  loading: els.viewLoading,
  login: els.viewLogin,
  error: els.viewError,
  content: els.viewContent,
}

const state = {
  apiBase: DEFAULT_API_BASE,
  token: '',
  user: null,
  client: null,
  loggedIn: false,
  tab: null,
  domain: '',
  supported: false,
  view: 'loading',
  loading: false,
  loginBusy: false,
  fillBusy: false,
  credentials: [],
  credentialTotp: [],
  entries: [],
  rows: new Map(),
  nowSec: 0,
  fetchedAt: 0,
  clockOffsetMs: 0,
  matchedIds: new Set(),
  renderedSignature: '',
  refreshing: false,
  nextRetryAt: 0,
  ticker: null,
  toastTimer: null,
  statusTimer: null,
  renderedTotp: false,
}

function hydrateStaticIcons() {
  for (const node of document.querySelectorAll('[data-icon]')) {
    const name = node.getAttribute('data-icon') || ''
    const size = Number(node.getAttribute('data-icon-size')) || 18
    if (name !== '') replaceChildren(node, icon(name, size))
  }
}

function renderBrand() {
  replaceChildren(
    els.brand,
    brandMark(26),
    el('span', { className: 'brand-name' }, '云签密'),
  )
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function formatCode(code, digits) {
  const raw = asString(code).replace(/\s+/g, '')
  if (raw === '') return '—'
  const chunk = digits === 8 ? 4 : 3
  const parts = []
  for (let i = 0; i < raw.length; i += chunk) parts.push(raw.slice(i, i + chunk))
  return parts.join(' ')
}

function getTabInfo(tab) {
  const raw = tab && typeof tab.url === 'string' ? tab.url : ''
  try {
    const url = new URL(raw)
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '') {
      return { supported: true, domain: url.hostname }
    }
  } catch {
    // 无效 URL 视为不支持
  }
  return { supported: false, domain: '' }
}

function showView(name) {
  state.view = name
  for (const [key, node] of Object.entries(VIEWS)) node.hidden = key !== name
  els.footer.hidden = !state.loggedIn
}

function setLoginError(message) {
  els.loginError.hidden = message === ''
  els.loginError.textContent = message
}

function setLoginBusy(busy) {
  state.loginBusy = busy
  els.loginSubmit.disabled = busy
  els.loginSubmit.textContent = busy ? '连接中…' : '连接并登录'
  els.loginApiBase.disabled = busy
  els.loginClientKey.disabled = busy
  els.loginOptions.disabled = busy
}

function hideToast() {
  els.toast.hidden = true
  els.toast.textContent = ''
}

function showToast(message, tone = 'success', duration = 1800) {
  if (state.toastTimer !== null) window.clearTimeout(state.toastTimer)
  els.toast.hidden = false
  els.toast.textContent = message
  els.toast.className = `popup-toast is-${tone}`
  state.toastTimer = window.setTimeout(hideToast, duration)
}

function showStatus(message, tone = 'info') {
  if (state.statusTimer !== null) window.clearTimeout(state.statusTimer)
  if (message === '') {
    els.status.hidden = true
    els.status.textContent = ''
    return
  }
  els.status.hidden = false
  els.status.textContent = message
  els.status.className = `inline-status is-${tone}`
  state.statusTimer = window.setTimeout(() => {
    els.status.hidden = true
    els.status.textContent = ''
  }, 2800)
}

function renderHeader() {
  if (state.loggedIn) {
    const user = state.user || {}
    const name =
      (typeof user.displayName === 'string' && user.displayName.trim() !== ''
        ? user.displayName
        : '') ||
      (typeof user.username === 'string' && user.username.trim() !== ''
        ? user.username
        : '') ||
      (state.client && typeof state.client.name === 'string' && state.client.name !== ''
        ? state.client.name
        : '') ||
      '已登录'
    const roleLabel =
      (typeof user.roleLabel === 'string' && user.roleLabel.trim() !== ''
        ? user.roleLabel
        : '') || (user.role === 'client' ? '扩展客户端' : '')
    els.user.hidden = false
    els.user.textContent = roleLabel === '' ? name : `${name} · ${roleLabel}`
    els.user.title =
      roleLabel === ''
        ? name
        : typeof user.username === 'string' && user.username !== ''
          ? `${user.username}（${roleLabel}）`
          : `${name}（${roleLabel}）`
  } else {
    els.user.hidden = true
    els.user.textContent = ''
    els.user.removeAttribute('title')
  }
}

function enterLogin(message = '') {
  state.loggedIn = false
  state.loading = false
  state.fillBusy = false
  stopTicker()
  clearData()
  hideToast()
  els.loginClientKey.value = ''
  els.loginApiBase.value = state.apiBase
  els.loginNotice.hidden = message === ''
  els.loginNotice.textContent = message
  setLoginError('')
  setLoginBusy(false)
  renderHeader()
  showView('login')
  window.setTimeout(() => {
    if (state.view === 'login') {
      if (els.loginApiBase.value === '') els.loginApiBase.focus()
      else els.loginClientKey.focus()
    }
  }, 0)
}

function clearData() {
  state.credentials = []
  state.credentialTotp = []
  state.entries = []
  state.rows.clear()
  state.matchedIds = new Set()
  state.renderedSignature = ''
  state.renderedTotp = false
  state.refreshing = false
  state.nextRetryAt = 0
  if (state.statusTimer !== null) window.clearTimeout(state.statusTimer)
  state.statusTimer = null
  els.status.hidden = true
  els.status.textContent = ''
}

async function handleAuthLost(message) {
  enterLogin(message || '登录状态已失效，请重新登录。')
}

async function logout() {
  state.loggedIn = false
  try {
    await clearAuth()
  } catch {
    // 本地 token 清理失败时仍回到登录界面
  }
  state.token = ''
  state.user = null
  state.client = null
  enterLogin('')
}

function showError(message) {
  state.loading = false
  stopTicker()
  els.errorMessage.textContent = message || '加载失败，请稍后重试。'
  showView('error')
  renderHeader()
}

/* ---------------- 数据 ---------------- */

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') return null
  return {
    id: raw.id,
    issuer: asString(raw.issuer),
    account: asString(raw.account),
    domain: asString(raw.domain),
    algorithm:
      raw.algorithm === 'SHA256' || raw.algorithm === 'SHA512' ? raw.algorithm : 'SHA1',
    digits: raw.digits === 8 ? 8 : 6,
    period: raw.period === 60 ? 60 : 30,
    currentCode: asString(raw.currentCode).replace(/\s+/g, ''),
    nextCode: asString(raw.nextCode).replace(/\s+/g, ''),
  }
}

function normalizeCredential(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    id: asString(raw.id),
    site: asString(raw.site),
    username: asString(raw.username),
    password: asString(raw.password),
    url: asString(raw.url),
    totpId: typeof raw.totpId === 'string' && raw.totpId !== '' ? raw.totpId : null,
  }
}

function applyCodePayload(payload) {
  const nowRaw = Number(payload && payload.now)
  const now =
    Number.isFinite(nowRaw) && nowRaw > 0 ? Math.floor(nowRaw) : Math.floor(Date.now() / 1000)
  const entries = (Array.isArray(payload && payload.entries) ? payload.entries : [])
    .map(normalizeEntry)
    .filter(Boolean)
  state.entries = entries
  state.nowSec = now
  state.fetchedAt = Date.now()
  state.clockOffsetMs = now * 1000 - state.fetchedAt
  recomputeMatchedIds()
}

function recomputeMatchedIds() {
  const matched = new Set()
  const linked = new Set()
  for (const item of state.credentials) if (item.totpId) linked.add(item.totpId)
  for (const item of state.credentialTotp) {
    if (item && typeof item === 'object' && typeof item.id === 'string') linked.add(item.id)
  }
  for (const entry of state.entries) {
    if (linked.has(entry.id)) matched.add(entry.id)
    else if (state.domain !== '' && entry.domain !== '' && domainMatches(state.domain, entry.domain)) {
      matched.add(entry.id)
    }
  }
  state.matchedIds = matched
}

function sortedEntries() {
  const indexed = state.entries.map((entry, index) => ({ entry, index }))
  indexed.sort((a, b) => {
    const aMatched = state.matchedIds.has(a.entry.id) ? 1 : 0
    const bMatched = state.matchedIds.has(b.entry.id) ? 1 : 0
    return bMatched - aMatched || a.index - b.index
  })
  return indexed.map((item) => item.entry)
}

function signatureOf(entries) {
  return entries
    .map((entry) =>
      [entry.id, entry.issuer, entry.account, entry.period, entry.digits, entry.domain].join(
        '\u0001',
      ),
    )
    .join('\u0002')
}

function stopTicker() {
  if (state.ticker !== null) window.clearInterval(state.ticker)
  state.ticker = null
}

function startTicker() {
  stopTicker()
  if (state.rows.size === 0) return
  state.ticker = window.setInterval(tick, 250)
  tick()
}

function expiryFor(entry) {
  const bucket = Math.floor(state.nowSec / entry.period)
  return (bucket + 1) * entry.period * 1000 - state.clockOffsetMs
}

function tick() {
  if (!state.loggedIn || state.view !== 'content') return
  const nowMs = Date.now()
  let anyExpired = false
  for (const row of state.rows.values()) {
    const remainingMs = Math.max(0, row.expiresAtMs - nowMs)
    const remainingSec = Math.ceil(remainingMs / 1000)
    row.secondsEl.textContent = String(remainingSec)
    row.fillEl.style.width = `${Math.max(0, Math.min(100, (remainingMs / row.periodMs) * 100))}%`
    row.barEl.setAttribute('aria-valuenow', String(remainingSec))
    row.rowEl.classList.toggle('is-ending', remainingMs > 0 && remainingSec <= 5)
    row.rowEl.classList.toggle('is-expired', remainingMs <= 0)
    if (remainingMs <= 0) anyExpired = true
  }
  if (anyExpired && !state.refreshing && nowMs >= state.nextRetryAt) refreshCodes()
}

async function refreshCodes() {
  if (state.refreshing || !state.loggedIn) return
  state.refreshing = true
  try {
    const payload = await api.getTotpCodes()
    if (!state.loggedIn) return
    const previousSignature = state.renderedSignature
    applyCodePayload(payload)
    const sorted = sortedEntries()
    const nextSignature = signatureOf(sorted)
    state.renderedSignature = nextSignature
    state.nextRetryAt = 0
    if (state.renderedTotp && previousSignature === nextSignature && state.rows.size === sorted.length) {
      const byId = new Map(sorted.map((entry) => [entry.id, entry]))
      for (const row of state.rows.values()) {
        const fresh = byId.get(row.entry.id)
        if (!fresh) {
          renderTotpList()
          return
        }
        row.entry = fresh
        row.liveRow.entry = fresh
        row.periodMs = fresh.period * 1000
        row.expiresAtMs = expiryFor(fresh)
        row.secondsEl.textContent = String(Math.ceil(Math.max(0, row.expiresAtMs - Date.now()) / 1000))
        row.codeEl.textContent = formatCode(fresh.currentCode, fresh.digits)
        row.nextCodeEl.textContent = formatCode(fresh.nextCode, fresh.digits)
        row.rowEl.classList.remove('is-expired', 'is-ending')
      }
      tick()
      return
    }
    renderTotpList()
  } catch (error) {
    if (error && error.status === 401) {
      await handleAuthLost('登录状态已失效，请重新登录。')
      return
    }
    state.nextRetryAt = Date.now() + 2500
    if (state.view === 'content') showToast('验证码更新失败，正在重试…', 'error', 1600)
  } finally {
    state.refreshing = false
  }
}

async function loadData() {
  if (state.loading) return
  state.loading = true
  stopTicker()
  showView('loading')

  try {
    const results = await Promise.all([
      state.supported ? api.getCredentials(state.domain) : Promise.resolve(null),
      api.getTotpCodes(),
    ])
    const credentialPayload = state.supported ? results[0] : null
    const codesPayload = results[1]
    if (!state.loggedIn) return
    // 不受支持的页面也会调用 /api/totp/codes；它始终位于第二个请求结果。
    state.credentials = (Array.isArray(credentialPayload && credentialPayload.credentials)
      ? credentialPayload.credentials
      : []
    )
      .map(normalizeCredential)
      .filter(Boolean)
    state.credentialTotp = Array.isArray(credentialPayload && credentialPayload.totp)
      ? credentialPayload.totp.filter((item) => item && typeof item === 'object')
      : []
    applyCodePayload(codesPayload)
    renderContent()
    showView('content')
    startTicker()
  } catch (error) {
    if (error && error.status === 401) {
      await handleAuthLost('登录状态已失效，请重新登录。')
      return
    }
    showError(error && error.message ? error.message : '加载失败，请稍后重试。')
  } finally {
    state.loading = false
  }
}

/* ---------------- 渲染 ---------------- */

function renderSiteBar() {
  els.siteBar.classList.toggle('is-unsupported', !state.supported)
  els.siteDomain.textContent = state.supported ? state.domain : '当前页面不支持自动填充'
  els.siteState.textContent = state.supported ? '可填充' : '不支持'
  els.siteUnsupported.hidden = state.supported
  replaceChildren(els.siteIcon, icon(state.supported ? 'globe' : 'alert', 17))
  els.credSection.hidden = !state.supported
}

function renderEmpty(container, { iconName, title, text, actionLabel, onAction }) {
  replaceChildren(container)
  container.append(
    el('span', { className: 'popup-empty-icon', attrs: { 'aria-hidden': 'true' } }, icon(iconName, 18)),
    el('strong', {}, title),
    el('p', {}, text),
  )
  if (actionLabel && typeof onAction === 'function') {
    container.append(
      el(
        'button',
        {
          className: 'btn btn-secondary btn-sm',
          attrs: { type: 'button' },
          on: { click: onAction },
        },
        actionLabel,
      ),
    )
  }
  container.hidden = false
}

function syncFillButtons() {
  for (const button of els.viewContent.querySelectorAll('[data-fill]')) {
    button.disabled = state.fillBusy || button.dataset.canfill !== 'true'
  }
}

function renderCredentialList() {
  replaceChildren(els.credList)
  els.credEmpty.hidden = true
  if (!state.supported) return

  els.credCount.textContent =
    state.credentials.length > 0 ? `${state.credentials.length} 个账号` : ''
  if (state.credentials.length === 0) {
    renderEmpty(els.credEmpty, {
      iconName: 'user',
      title: '当前站点没有保存的账号',
      text: '在 Web 控制台为这个网站添加密码后，就可以在这里一键填充。',
      actionLabel: '打开控制台',
      onAction: openConsole,
    })
    return
  }

  for (const cred of state.credentials) {
    const site = cred.site || cred.username || '未命名站点'
    const username = cred.username || '未填写账号'
    const canUser = cred.username !== ''
    const canPass = cred.password !== ''

    const actions = el(
      'div',
      { className: 'cred-actions' },
      el(
        'button',
        {
          className: 'btn btn-primary btn-xs fill-action',
          attrs: {
            type: 'button',
            'data-fill': 'both',
            'data-canfill': String(canUser && canPass),
            title: canUser && canPass ? '填充账号和密码' : '保存的账号或密码为空',
          },
          on: { click: () => fillCredential(cred, 'both') },
        },
        '一键填充',
      ),
      el(
        'div',
        { className: 'cred-subactions' },
        el(
          'button',
          {
            className: 'link-btn fill-action',
            attrs: {
              type: 'button',
              'data-fill': 'username',
              'data-canfill': String(canUser),
              title: '只填充账号',
            },
            on: { click: () => fillCredential(cred, 'username') },
          },
          '填账号',
        ),
        el(
          'button',
          {
            className: 'link-btn fill-action',
            attrs: {
              type: 'button',
              'data-fill': 'password',
              'data-canfill': String(canPass),
              title: '只填充密码',
            },
            on: { click: () => fillCredential(cred, 'password') },
          },
          '填密码',
        ),
      ),
    )

    els.credList.append(
      el(
        'div',
        { className: 'cred-item', attrs: { 'aria-label': `保存的账号：${site}` } },
        el('span', { className: 'avatar', attrs: { 'aria-hidden': 'true' } }, initials(site, '云')),
        el(
          'div',
          { className: 'cred-info' },
          el('span', { className: 'cred-site', attrs: { title: site } }, site),
          el('span', { className: 'cred-user', attrs: { title: username } }, username),
        ),
        actions,
      ),
    )
  }
  syncFillButtons()
}

function createTotpRow(entry) {
  const matched = state.matchedIds.has(entry.id)
  const periodMs = entry.period * 1000
  const expiresAtMs = expiryFor(entry)
  const secondsEl = el('span', { className: 'totp-seconds' }, '0')
  const fillEl = el('span', { className: 'totp-bar-fill' })
  const barEl = el(
    'div',
    {
      className: 'totp-bar',
      attrs: {
        role: 'progressbar',
        'aria-label': '验证码剩余时间',
        'aria-valuemin': '0',
        'aria-valuemax': String(entry.period),
        'aria-valuenow': String(entry.period),
      },
    },
    fillEl,
  )
  const codeEl = el('span', { className: 'totp-code' }, formatCode(entry.currentCode, entry.digits))
  const nextCodeEl = el(
    'span',
    { className: 'totp-next-code' },
    formatCode(entry.nextCode, entry.digits),
  )
  const name = entry.issuer || entry.account || '未命名验证器'
  const account = entry.issuer && entry.account ? entry.account : ''
  const liveRow = { entry }

  const currentCopy = el(
    'button',
    {
      className: 'copy-btn',
      attrs: { type: 'button', 'aria-label': '复制当前验证码', title: '复制当前验证码' },
      on: { click: () => copyCode(liveRow.entry.currentCode, '当前') },
    },
    icon('copy', 13),
    '复制',
  )
  const nextCopy = el(
    'button',
    {
      className: 'link-btn',
      attrs: { type: 'button', 'aria-label': '复制下一个验证码', title: '复制下一个验证码' },
      on: { click: () => copyCode(liveRow.entry.nextCode, '下一个') },
    },
    '复制',
  )

  const rowEl = el(
    'article',
    { className: 'totp-card' },
    el(
      'div',
      { className: 'totp-top' },
      el('span', { className: 'avatar', attrs: { 'aria-hidden': 'true' } }, initials(name, '2')),
      el(
        'div',
        { className: 'totp-ident' },
        el('span', { className: 'totp-issuer', attrs: { title: name } }, name),
        account ? el('span', { className: 'totp-account', attrs: { title: account } }, account) : null,
      ),
      matched ? el('span', { className: 'pill pill-primary totp-badge' }, '当前站点') : null,
    ),
    el('div', { className: 'totp-code-row' }, codeEl, currentCopy),
    el(
      'div',
      { className: 'totp-meta' },
      el('span', { className: 'totp-timer' }, '还剩 ', secondsEl, ' 秒'),
      el('span', { className: 'totp-next' }, '下一个 ', nextCodeEl, nextCopy),
    ),
    barEl,
  )

  const row = {
    rowEl,
    secondsEl,
    fillEl,
    barEl,
    codeEl,
    nextCodeEl,
    entry,
    liveRow,
    periodMs,
    expiresAtMs,
  }
  state.rows.set(entry.id, row)
  return rowEl
}

function renderTotpList() {
  replaceChildren(els.totpList)
  els.totpEmpty.hidden = true
  state.rows.clear()
  const sorted = sortedEntries()
  state.renderedSignature = signatureOf(sorted)
  state.renderedTotp = true

  if (sorted.length === 0) {
    els.totpCount.textContent = ''
    renderEmpty(els.totpEmpty, {
      iconName: 'key',
      title: '还没有 2FA 验证器',
      text: '在 Web 控制台添加 2FA 条目后，验证码会显示在这里。',
      actionLabel: '打开控制台',
      onAction: openConsole,
    })
    return
  }

  els.totpCount.textContent = `${sorted.length} 个验证码`
  for (const entry of sorted) els.totpList.append(createTotpRow(entry))
  startTicker()
}

function renderContent() {
  if (state.statusTimer !== null) {
    window.clearTimeout(state.statusTimer)
    state.statusTimer = null
  }
  els.status.hidden = true
  renderSiteBar()
  renderHeader()
  renderCredentialList()
  renderTotpList()
}

/* ---------------- 操作 ---------------- */

async function openConsole() {
  const url = consoleUrl(state.apiBase)
  if (url === '') {
    showStatus('API 地址无效，请到扩展设置中检查。', 'error')
    return
  }
  try {
    await chrome.tabs.create({ url })
  } catch {
    showStatus('无法打开 Web 控制台。', 'error')
  }
}

async function openBookmarksPage() {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL('newtab.html') })
  } catch {
    showToast('无法打开书签页。', 'error')
  }
}

function openOptions() {
  try {
    const result = chrome.runtime.openOptionsPage()
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {
    // 忽略
  }
}

async function copyCode(code, label) {
  const raw = asString(code).replace(/\s+/g, '')
  if (raw === '') {
    showToast('验证码为空。', 'error')
    return
  }
  let ok = false
  try {
    await navigator.clipboard.writeText(raw)
    ok = true
  } catch {
    ok = false
  }
  if (!ok) {
    try {
      const area = document.createElement('textarea')
      area.value = raw
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '-1000px'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      try {
        ok = document.execCommand('copy')
      } catch {
        ok = false
      }
      area.remove()
    } catch {
      ok = false
    }
  }
  showToast(ok ? `已复制${label}验证码` : '复制失败，请稍后重试。', ok ? 'success' : 'error')
}

function sendToTab(tabId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, { frameId: 0 }, (response) => {
        const error = chrome.runtime.lastError
        if (error) {
          resolve({ ok: false, code: 'NO_RECEIVER', error: '' })
        } else {
          resolve(response || null)
        }
      })
    } catch {
      resolve({ ok: false, code: 'NO_RECEIVER', error: '' })
    }
  })
}

async function fillCredential(credential, mode) {
  if (state.fillBusy) return
  if (!state.supported) {
    showStatus('当前页面不支持自动填充。', 'error')
    return
  }
  if (!state.tab || typeof state.tab.id !== 'number') {
    showStatus('当前页面不支持自动填充。', 'error')
    return
  }

  state.fillBusy = true
  syncFillButtons()
  const tabId = state.tab.id

  try {
    let currentTab = null
    try {
      currentTab = await chrome.tabs.get(tabId)
    } catch {
      currentTab = null
    }
    const currentInfo = getTabInfo(currentTab)
    if (!currentInfo.supported || currentInfo.domain !== state.domain) {
      showStatus('页面已变化，请重新打开扩展弹窗后再填充。', 'error')
      return
    }

    const message = {
      type: 'YQM_FILL_CREDENTIAL',
      mode,
      credential: {
        username: asString(credential.username),
        password: asString(credential.password),
      },
    }

    let response = await sendToTab(tabId, message)
    if (!response || response.code === 'NO_RECEIVER') {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          files: ['content/autofill.js'],
        })
      } catch {
        showStatus('当前页面不支持自动填充，请刷新页面后重试。', 'error')
        return
      }
      response = await sendToTab(tabId, message)
    }

    if (!response || !response.ok) {
      if (response && response.code === 'NO_RECEIVER') {
        showStatus('当前页面不支持自动填充，请刷新页面后重试。', 'error')
      } else {
        showStatus((response && response.error) || '未找到可填充的输入框。', 'error')
      }
      return
    }

    const labels = {
      both: '已填充账号和密码',
      username: '已填充账号',
      password: '已填充密码',
    }
    showStatus(labels[mode] || '已填充。', 'success')
  } catch (error) {
    showStatus('填充失败，请刷新页面后重试。', 'error')
  } finally {
    state.fillBusy = false
    syncFillButtons()
  }
}

/* ---------------- 登录与事件 ---------------- */

async function submitLogin(event) {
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
    state.token = (await getAuthState()).token
    els.loginClientKey.value = ''
    renderHeader()
    showView('loading')
    await loadData()
  } catch (error) {
    setLoginError((error && error.message) || '登录失败，请稍后再试。')
  } finally {
    setLoginBusy(false)
  }
}

function wireEvents() {
  els.loginForm.addEventListener('submit', submitLogin)
  els.loginOptions.addEventListener('click', openOptions)
  els.errorRetry.addEventListener('click', () => loadData())
  els.errorSettings.addEventListener('click', openOptions)
  els.footerBookmarks.addEventListener('click', openBookmarksPage)
  els.footerConsole.addEventListener('click', openConsole)
  els.footerOptions.addEventListener('click', openOptions)
  els.footerLogout.addEventListener('click', logout)

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes) return
    if (Object.prototype.hasOwnProperty.call(changes, 'apiBase')) {
      state.apiBase = normalizeApiBase(changes.apiBase.newValue) || DEFAULT_API_BASE
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'extToken')) {
      const next = changes.extToken.newValue
      const hasToken = typeof next === 'string' && next !== ''
      if (!hasToken && state.loggedIn) {
        handleAuthLost('登录状态已失效，请重新登录。')
      }
    }
  })

  window.addEventListener('beforeunload', () => {
    stopTicker()
    if (state.toastTimer !== null) window.clearTimeout(state.toastTimer)
    if (state.statusTimer !== null) window.clearTimeout(state.statusTimer)
  })
}

async function init() {
  hydrateStaticIcons()
  renderBrand()
  wireEvents()

  try {
    const payload = await chrome.tabs.query({ active: true, currentWindow: true })
    state.tab = Array.isArray(payload) && payload[0] ? payload[0] : null
  } catch {
    state.tab = null
  }
  const info = getTabInfo(state.tab)
  state.supported = info.supported
  state.domain = info.domain

  try {
    const auth = await getAuthState()
    state.apiBase = auth.apiBase
    state.token = auth.token
    state.user = auth.user
    state.client = auth.client
    state.loggedIn = Boolean(auth.token)
    if (!state.loggedIn && auth.legacy === true) {
      enterLogin('检测到旧版登录状态，已清除；请填写网站地址并输入客户端密钥重新连接。')
      return
    }
  } catch {
    state.loggedIn = false
  }

  if (!state.loggedIn) {
    enterLogin('')
    return
  }
  renderHeader()
  await loadData()
}

init().catch((error) => {
  showError(error && error.message ? error.message : '扩展初始化失败，请重新打开弹窗。')
})
