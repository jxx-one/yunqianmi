(() => {
  'use strict'

  function isSupportedPage() {
    return (
      (location.protocol === 'http:' || location.protocol === 'https:') &&
      location.hostname !== ''
    )
  }

  if (!isSupportedPage()) return
  if (window.__yqmAutofillLoaded === true) return
  window.__yqmAutofillLoaded = true

  const STYLE_PATHS = ['content/shared.css', 'content/autofill.css']
  const SVG_NS = 'http://www.w3.org/2000/svg'

  const ICON_PATHS = {
    shield: [
      ['path', { d: 'M12 3.1 19 6v5.2c0 4.3-2.7 7.5-7 9.5-4.3-2-7-5.2-7-9.5V6l7-2.9Z' }],
      [
        'path',
        {
          d: 'M8.6 12.2c1.1 0 1.8 2.1 2.8 2.1 1.1 0 1.5-3.8 3-3.8.8 0 1.2 1.3 1.4 2.4',
        },
      ],
    ],
    close: [
      ['path', { d: 'M6 6l12 12' }],
      ['path', { d: 'M18 6L6 18' }],
    ],
    copy: [
      ['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }],
      ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }],
    ],
    external: [
      ['path', { d: 'M14 5h5v5' }],
      ['path', { d: 'M19 5l-8 8' }],
      ['path', { d: 'M18 13v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4' }],
    ],
    info: [
      ['circle', { cx: '12', cy: '12', r: '9' }],
      ['path', { d: 'M12 11v5' }],
      ['path', { d: 'M12 7.6h.01' }],
    ],
    alert: [
      ['path', { d: 'M12 4 21 19.5H3L12 4Z' }],
      ['path', { d: 'M12 9.5v4.2' }],
      ['path', { d: 'M12 16.4h.01' }],
    ],
    key: [
      ['circle', { cx: '8', cy: '15.5', r: '4' }],
      ['path', { d: 'M11 12.5l8.5-8.5' }],
      ['path', { d: 'M16 5.5l3 3' }],
      ['path', { d: 'M13.5 8l2.3 2.3' }],
    ],
  }

  function svgIcon(name, size = 16) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', String(size))
    svg.setAttribute('height', String(size))
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.7')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('focusable', 'false')
    svg.classList.add('icon')
    for (const [tag, attrs] of ICON_PATHS[name] || []) {
      const node = document.createElementNS(SVG_NS, tag)
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
      svg.appendChild(node)
    }
    return svg
  }

  function h(tag, options = {}, ...children) {
    const node = document.createElement(tag)
    if (options.className) node.className = options.className
    if (options.text !== undefined) node.textContent = String(options.text)
    if (options.attrs) {
      for (const [key, value] of Object.entries(options.attrs)) {
        if (value === false || value === null || value === undefined) continue
        node.setAttribute(key, value === true ? '' : String(value))
      }
    }
    if (options.on) {
      for (const [eventName, handler] of Object.entries(options.on)) {
        node.addEventListener(eventName, handler)
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue
      node.append(child instanceof Node ? child : document.createTextNode(String(child)))
    }
    return node
  }

  function brandMark(size) {
    const mark = h('span', { className: 'brand-mark', attrs: { 'aria-hidden': 'true' } })
    mark.style.width = `${size}px`
    mark.style.height = `${size}px`
    mark.style.borderRadius = `${Math.max(5, Math.round(size * 0.28))}px`
    mark.append(svgIcon('shield', Math.round(size * 0.68)))
    return mark
  }

  function asString(value) {
    return typeof value === 'string' ? value : ''
  }

  function firstChar(value, fallback = '云') {
    const text = asString(value).trim()
    if (text === '') return fallback
    return Array.from(text)[0].toUpperCase()
  }

  function normalizeSettings(value) {
    const src = value && typeof value === 'object' ? value : {}
    return {
      displayMode:
        src.displayMode === 'newtab' || src.displayMode === 'bar' ? src.displayMode : 'both',
      autofillEnabled:
        typeof src.autofillEnabled === 'boolean' ? src.autofillEnabled : true,
      showLocalBookmarks:
        typeof src.showLocalBookmarks === 'boolean' ? src.showLocalBookmarks : true,
    }
  }

  function formatCode(code, digits) {
    const raw = asString(code).replace(/\s+/g, '')
    if (raw === '') return '—'
    const chunk = digits === 8 ? 4 : 3
    const parts = []
    for (let i = 0; i < raw.length; i += chunk) parts.push(raw.slice(i, i + chunk))
    return parts.join(' ')
  }

  /* ---------------- 输入框识别 ---------------- */

  const TEXT_TYPES = new Set(['text', 'email', 'tel'])

  function inputType(input) {
    return (input.getAttribute('type') || input.type || 'text').toLowerCase()
  }

  function isPasswordInput(input) {
    return input instanceof HTMLInputElement && inputType(input) === 'password'
  }

  function isTextInput(input) {
    return input instanceof HTMLInputElement && TEXT_TYPES.has(inputType(input))
  }

  function isVisible(input) {
    if (!input || !input.isConnected) return false
    const style = window.getComputedStyle(input)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    if (Number(style.opacity) === 0) return false
    const rect = input.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  function isFillable(input) {
    return Boolean(
      input &&
        input.isConnected &&
        !input.disabled &&
        !input.readOnly &&
        isVisible(input),
    )
  }

  function attrHints(input) {
    return [
      input.getAttribute('name'),
      input.getAttribute('id'),
      input.getAttribute('autocomplete'),
      input.getAttribute('placeholder'),
      input.getAttribute('aria-label'),
    ]
      .filter((value) => typeof value === 'string')
      .join(' ')
      .toLowerCase()
  }

  function isSearchLike(input) {
    if (inputType(input) === 'search') return true
    if (input.getAttribute('role') === 'searchbox') return true
    return /\bsearch\b|搜索|查找/.test(attrHints(input))
  }

  function isCaptchaLike(input) {
    return /captcha|验证码校验|图形码|图形验证/.test(attrHints(input))
  }

  function hasStrongOtpHint(input) {
    const hints = attrHints(input)
    if (/otp|totp|2fa|mfa|passcode|one-time-code|code/.test(hints)) return true
    return /验证码|动态码|安全码/.test(hints)
  }

  function isOtpInput(input) {
    if (!(input instanceof HTMLInputElement)) return false
    if (!isVisible(input) || input.disabled || input.readOnly) return false
    const type = inputType(input)
    if (['password', 'hidden', 'email', 'search', 'checkbox', 'radio', 'file', 'submit'].includes(type)) {
      return false
    }
    if (isCaptchaLike(input)) return false
    const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase()
    if (autocomplete.split(/\s+/).includes('one-time-code')) return true
    const hints = attrHints(input)
    if (/(phone|tel|mobile|card|zip|postal|area[\s_-]?code|country|promo|coupon|amount|quantity|qty|age|year|price|search)/.test(hints)) {
      return false
    }
    if (hasStrongOtpHint(input)) return true
    const inputmode = (input.getAttribute('inputmode') || '').toLowerCase()
    if (inputmode === 'numeric' || type === 'number' || type === 'tel') return true
    return false
  }

  function hasAccountHint(input) {
    if (inputType(input) === 'email') return true
    const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase()
    if (/\b(username|email)\b/.test(autocomplete)) return true
    return /user|login|account|email|phone|mobile|账号|用户名|邮箱|手机/.test(attrHints(input))
  }

  function looksLikeAccountInput(input) {
    if (!isTextInput(input) || !isFillable(input)) return false
    if (isOtpInput(input) || isSearchLike(input) || isCaptchaLike(input)) return false
    return hasStrongAccountHint(input) || hasAccountHint(input) || Boolean(findRelatedPassword(input))
  }

  function hasStrongAccountHint(input) {
    if (inputType(input) === 'email') return true
    const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase()
    if (/\b(username|email)\b/.test(autocomplete)) return true
    return /user|login|account|email|账号|用户名|邮箱/.test(attrHints(input))
  }

  function inputsIn(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return []
    return Array.from(root.querySelectorAll('input'))
  }

  function getForm(input) {
    if (input.form) return input.form
    return input.closest ? input.closest('form') : null
  }

  function firstVisiblePassword(root) {
    return (
      inputsIn(root).find((input) => isPasswordInput(input) && isFillable(input)) || null
    )
  }

  function findRelatedPassword(input) {
    if (isPasswordInput(input) && isFillable(input)) return input
    const form = getForm(input)
    if (form) return firstVisiblePassword(form)

    let node = input.parentElement
    let depth = 0
    while (node && depth < 6) {
      const password = firstVisiblePassword(node)
      if (password) return password
      node = node.parentElement
      depth += 1
    }
    const root = input.getRootNode()
    if (root instanceof ShadowRoot) return firstVisiblePassword(root)
    return null
  }

  function pickUsername(scope, password) {
    const all = inputsIn(scope)
    const candidates = all.filter(
      (input) =>
        isTextInput(input) &&
        isFillable(input) &&
        !isOtpInput(input) &&
        !isSearchLike(input) &&
        !isCaptchaLike(input),
    )
    if (candidates.length === 0) return null
    const passwordIndex = password ? all.indexOf(password) : -1

    let best = null
    let bestScore = -Infinity
    for (const candidate of candidates) {
      let score = 0
      const autocomplete = (candidate.getAttribute('autocomplete') || '').toLowerCase()
      if (/\busername\b/.test(autocomplete)) score += 10
      if (/\bemail\b/.test(autocomplete)) score += 7
      if (hasAccountHint(candidate)) score += 5
      if (candidate === password) score += 2
      if (
        password &&
        (candidate.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      ) {
        score += 6
      }
      const index = all.indexOf(candidate)
      if (passwordIndex >= 0 && index >= 0) {
        score += Math.max(0, 6 - Math.abs(index - passwordIndex) * 0.25)
      }
      if (score > bestScore) {
        bestScore = score
        best = candidate
      }
    }
    return best
  }

  function findUsernameForPassword(password) {
    const form = getForm(password)
    if (form) {
      const picked = pickUsername(form, password)
      if (picked) return picked
    }
    let node = password.parentElement
    let depth = 0
    while (node && depth < 6) {
      const picked = pickUsername(node, password)
      if (picked) return picked
      node = node.parentElement
      depth += 1
    }
    const root = password.getRootNode()
    if (root instanceof ShadowRoot) return pickUsername(root, password)
    return null
  }

  function credentialRole(input) {
    if (!(input instanceof HTMLInputElement) || !isFillable(input)) return ''
    if (isPasswordInput(input)) return 'password'
    if (!isTextInput(input)) return ''
    if (isOtpInput(input) || isSearchLike(input) || isCaptchaLike(input)) return ''
    return findRelatedPassword(input) ? 'account' : ''
  }

  function deepActiveElement() {
    let active = document.activeElement
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement
    }
    return active
  }

  function isInputActive(input) {
    return input instanceof HTMLInputElement && deepActiveElement() === input && input.isConnected
  }

  function getActiveCredentialAnchor() {
    const active = deepActiveElement()
    if (state.host && active === state.host && state.targetInput && state.targetInput.isConnected) {
      return state.targetInput
    }
    if (!(active instanceof HTMLInputElement) || !isFillable(active)) return null
    if (isPasswordInput(active)) return active
    if (
      isTextInput(active) &&
      !isOtpInput(active) &&
      !isSearchLike(active) &&
      !isCaptchaLike(active) &&
      (hasAccountHint(active) || findRelatedPassword(active))
    ) {
      return active
    }
    return null
  }

  function findGlobalAccountFallback() {
    const active = deepActiveElement()
    if (active instanceof HTMLInputElement && looksLikeAccountInput(active)) return active
    return (
      inputsIn(document).find((input) => isFillable(input) && looksLikeAccountInput(input)) || null
    )
  }

  function resolveCredentialFields(anchor) {
    let username = null
    let password = null
    if (anchor && isPasswordInput(anchor)) {
      password = anchor
      username = findUsernameForPassword(anchor)
    } else if (anchor && isTextInput(anchor)) {
      username = anchor
      password = findRelatedPassword(anchor)
    } else {
      password = firstVisiblePassword(document)
      if (password) username = findUsernameForPassword(password)
    }
    return { username, password }
  }

  function findOtpField(anchor) {
    const roots = []
    if (anchor) {
      const form = getForm(anchor)
      if (form) roots.push(form)
      let node = anchor.parentElement
      let depth = 0
      while (node && depth < 4) {
        roots.push(node)
        node = node.parentElement
        depth += 1
      }
      const rootNode = anchor.getRootNode()
      if (rootNode instanceof ShadowRoot) roots.push(rootNode)
    }
    roots.push(document)

    for (const root of roots) {
      const candidates = inputsIn(root).filter(isOtpInput)
      if (candidates.length === 0) continue
      let best = null
      let bestScore = -Infinity
      for (const candidate of candidates) {
        let score = 0
        const autocomplete = (candidate.getAttribute('autocomplete') || '').toLowerCase()
        if (autocomplete.split(/\s+/).includes('one-time-code')) score += 10
        if (hasStrongOtpHint(candidate)) score += 6
        if ((candidate.getAttribute('inputmode') || '').toLowerCase() === 'numeric') score += 2
        if (candidate === deepActiveElement()) score += 4
        if (score > bestScore) {
          bestScore = score
          best = candidate
        }
      }
      if (best) return best
    }
    return null
  }

  function setNativeValue(input, value) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(input, value)
      else input.value = value
    } catch {
      input.value = value
    }
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }

  function fillCredentialOnPage(mode, credential, anchor) {
    const usernameValue = asString(credential && credential.username)
    const passwordValue = asString(credential && credential.password)
    const fields = resolveCredentialFields(anchor)

    if (mode === 'username') {
      const target = fields.username || (anchor ? null : findGlobalAccountFallback())
      if (!target) return { ok: false, code: 'NO_USERNAME_FIELD', error: '未找到账号输入框。' }
      if (usernameValue === '') return { ok: false, code: 'EMPTY_VALUE', error: '保存的账号为空。' }
      setNativeValue(target, usernameValue)
      return { ok: true, filled: ['username'] }
    }

    if (mode === 'password') {
      if (!fields.password) {
        return { ok: false, code: 'NO_PASSWORD_FIELD', error: '未找到密码输入框。' }
      }
      if (passwordValue === '') return { ok: false, code: 'EMPTY_VALUE', error: '保存的密码为空。' }
      setNativeValue(fields.password, passwordValue)
      return { ok: true, filled: ['password'] }
    }

    if (!fields.username) {
      return { ok: false, code: 'NO_USERNAME_FIELD', error: '未找到与密码框同表单的账号输入框。' }
    }
    if (!fields.password) {
      return { ok: false, code: 'NO_PASSWORD_FIELD', error: '未找到密码输入框。' }
    }
    if (usernameValue === '') return { ok: false, code: 'EMPTY_VALUE', error: '保存的账号为空。' }
    if (passwordValue === '') return { ok: false, code: 'EMPTY_VALUE', error: '保存的密码为空。' }
    setNativeValue(fields.username, usernameValue)
    setNativeValue(fields.password, passwordValue)
    return { ok: true, filled: ['username', 'password'] }
  }

  /* ---------------- 浮窗状态 ---------------- */

  const state = {
    host: null,
    shadow: null,
    layer: null,
    panelEl: null,
    statusEl: null,
    statusTimer: null,
    targetInput: null,
    targetRole: '',
    settings: normalizeSettings(null),
    credentials: [],
    entries: [],
    rows: new Map(),
    serverNowSec: 0,
    fetchedAt: 0,
    clockOffsetMs: 0,
    structureSignature: '',
    styleText: null,
    stylePromise: null,
    ticker: null,
    refreshing: false,
    nextRetryAt: 0,
    openSeq: 0,
    rafId: 0,
    suppressFocusTarget: null,
    suppressFocusUntil: 0,
    destroyed: false,
  }

  function sendBackground(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError
          if (error) reject(new Error(error.message || '与扩展后台通信失败。'))
          else resolve(response)
        })
      } catch (error) {
        reject(error)
      }
    })
  }

  function isContextInvalid(error) {
    const message = error && typeof error.message === 'string' ? error.message : ''
    return /Extension context invalidated|context invalidated/i.test(message)
  }

  async function loadStyleText() {
    const parts = await Promise.all(
      STYLE_PATHS.map(async (path) => {
        const response = await fetch(chrome.runtime.getURL(path), { cache: 'no-store' })
        if (!response.ok) throw new Error('样式读取失败')
        return response.text()
      }),
    )
    return parts.join('\n')
  }

  function ensureStyles() {
    if (!state.stylePromise) {
      state.stylePromise = loadStyleText()
        .then((text) => {
          state.styleText = text
          return text
        })
        .catch(() => null)
    }
    return state.stylePromise
  }

  function normalizeCredentials(raw) {
    if (!Array.isArray(raw)) return []
    return raw
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        id: asString(item.id),
        site: asString(item.site),
        username: asString(item.username),
        password: asString(item.password),
        url: asString(item.url),
        totpId: typeof item.totpId === 'string' && item.totpId !== '' ? item.totpId : null,
      }))
  }

  function normalizeCodeEntry(raw) {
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

  function parseCodes(raw) {
    const nowRaw = Number(raw && raw.now)
    const now =
      Number.isFinite(nowRaw) && nowRaw > 0 ? Math.floor(nowRaw) : Math.floor(Date.now() / 1000)
    const entries = (Array.isArray(raw && raw.entries) ? raw.entries : [])
      .map(normalizeCodeEntry)
      .filter(Boolean)
    return { now, entries }
  }

  function applyCodeData(parsed) {
    state.serverNowSec = parsed.now
    state.fetchedAt = Date.now()
    state.clockOffsetMs = parsed.now * 1000 - state.fetchedAt
    state.entries = parsed.entries
  }

  function expiryFor(period) {
    const bucket = Math.floor(state.serverNowSec / period)
    return (bucket + 1) * period * 1000 - state.clockOffsetMs
  }

  function structureSignatureFor(credentials, entries) {
    const creds = credentials
      .map((item) => [item.id, item.site, item.username, item.password !== ''].join('\u0001'))
      .join('\u0002')
    const codes = entries
      .map((item) =>
        [item.id, item.issuer, item.account, item.period, item.digits].join('\u0001'),
      )
      .join('\u0002')
    return `${creds}\u0003${codes}`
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

  function tick() {
    if (!state.host) return
    const nowMs = Date.now()
    let anyExpired = false
    for (const row of state.rows.values()) {
      const remainingMs = Math.max(0, row.expiresAtMs - nowMs)
      const remainingSec = Math.ceil(remainingMs / 1000)
      row.secondsEl.textContent = String(remainingSec)
      row.barFill.style.width = `${Math.max(0, Math.min(100, (remainingMs / row.periodMs) * 100))}%`
      row.bar.setAttribute('aria-valuenow', String(remainingSec))
      row.rowEl.classList.toggle('is-ending', remainingMs > 0 && remainingSec <= 5)
      row.rowEl.classList.toggle('is-expired', remainingMs <= 0)
      if (remainingMs <= 0) anyExpired = true
    }
    if (anyExpired && !state.refreshing && nowMs >= state.nextRetryAt) refreshCodes()
  }

  function showStatus(message, tone = 'info', duration = 2600) {
    if (!state.statusEl) return
    if (state.statusTimer !== null) window.clearTimeout(state.statusTimer)
    state.statusEl.hidden = false
    state.statusEl.textContent = message
    state.statusEl.className = `af-status is-${tone}`
    state.statusTimer = window.setTimeout(() => {
      if (state.statusEl) {
        state.statusEl.hidden = true
        state.statusEl.textContent = ''
      }
      state.statusTimer = null
    }, duration)
  }

  function actionButton(label, className, onClick, options = {}) {
    const button = h(
      'button',
      {
        className,
        attrs: {
          type: 'button',
          disabled: options.disabled === true,
          title: options.title || '',
        },
        on: {
          click: onClick,
          mousedown: (event) => event.preventDefault(),
        },
      },
      label,
    )
    return button
  }

  function closeButton() {
    return h(
      'button',
      {
        className: 'icon-btn af-close',
        attrs: { type: 'button', 'aria-label': '关闭自动填充浮窗', title: '关闭' },
        on: {
          click: () => closeOverlay({ restoreFocus: true }),
          mousedown: (event) => event.preventDefault(),
        },
      },
      svgIcon('close', 15),
    )
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 部分网页的 iframe 或权限策略禁止 Clipboard API，降级到选区复制
    }
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '-1000px'
      area.style.opacity = '0'
      const parent = document.body || document.documentElement
      if (!parent) return false
      parent.appendChild(area)
      area.focus()
      area.select()
      let ok = false
      try {
        ok = document.execCommand('copy')
      } catch {
        ok = false
      }
      area.remove()
      return ok
    } catch {
      return false
    }
  }

  async function copyCodeFromRow(rowState) {
    const code = asString(rowState.entry.currentCode).replace(/\s+/g, '')
    if (code === '') {
      showStatus('当前验证码为空。', 'error')
      return
    }
    const ok = await copyText(code)
    showStatus(ok ? '已复制当前验证码' : '复制失败，请稍后重试。', ok ? 'success' : 'error')
  }

  function openConsoleFromOverlay() {
    sendBackground({ type: 'YQM_OPEN_CONSOLE', path: '/' })
      .then((response) => {
        if (response && response.ok) closeOverlay({ restoreFocus: false })
      })
      .catch(() => {})
  }

  function createCredentialRow(cred, index) {
    const site = cred.site || cred.username || '未命名站点'
    const username = cred.username || '未填写账号'
    const canUser = cred.username !== ''
    const canPass = cred.password !== ''
    const actions = h(
      'div',
      { className: 'af-cred-actions' },
      actionButton(
        '一键填充',
        'btn btn-primary btn-xs',
        () => fillFromOverlay('both', cred),
        {
          disabled: !(canUser && canPass),
          title: canUser && canPass ? '填充账号和密码' : '保存的账号或密码为空',
        },
      ),
      h(
        'div',
        { className: 'af-cred-subactions' },
        actionButton('填账号', 'link-btn', () => fillFromOverlay('username', cred), {
          disabled: !canUser,
          title: '只填充账号',
        }),
        actionButton('填密码', 'link-btn', () => fillFromOverlay('password', cred), {
          disabled: !canPass,
          title: '只填充密码',
        }),
      ),
    )
    const row = h(
      'div',
      {
        className: 'af-cred',
        attrs: { 'aria-label': `保存的账号 ${index + 1}：${site}` },
      },
      h('span', { className: 'avatar', attrs: { 'aria-hidden': 'true' } }, firstChar(site)),
      h(
        'div',
        { className: 'af-cred-info' },
        h('span', { className: 'af-cred-site' }, site),
        h('span', { className: 'af-cred-user' }, username),
      ),
      actions,
    )
    return row
  }

  function createTotpRow(entry) {
    const periodMs = entry.period * 1000
    const secondsEl = h('span', { className: 'af-totp-seconds' }, '')
    const barFill = h('span', { className: 'af-totp-bar-fill' })
    const bar = h(
      'div',
      {
        className: 'af-totp-bar',
        attrs: {
          role: 'progressbar',
          'aria-label': '验证码剩余时间',
          'aria-valuemin': '0',
          'aria-valuemax': String(entry.period),
          'aria-valuenow': String(entry.period),
        },
      },
      barFill,
    )
    const codeEl = h('span', { className: 'af-totp-code mono' }, formatCode(entry.currentCode, entry.digits))
    const nextEl = h(
      'span',
      { className: 'af-totp-next-code mono' },
      formatCode(entry.nextCode, entry.digits),
    )
    const primaryName = entry.issuer || entry.account || '未命名验证器'
    const secondaryName = entry.issuer && entry.account ? entry.account : ''

    const rowState = {
      entry,
      rowEl: null,
      secondsEl,
      bar,
      barFill,
      codeEl,
      nextEl,
      periodMs,
      expiresAtMs: expiryFor(entry.period),
    }

    const fillBtn = actionButton(
      '填入当前码',
      'btn btn-primary btn-xs',
      () => fillTotpFromRow(rowState),
      { title: '填入页面上的验证码输入框' },
    )
    const copyBtn = actionButton(
      '复制',
      'link-btn af-copy-btn',
      () => copyCodeFromRow(rowState),
      { title: '复制当前验证码' },
    )

    rowState.rowEl = h(
      'div',
      { className: 'af-totp' },
      h(
        'div',
        { className: 'af-totp-head' },
        h('span', { className: 'af-totp-issuer' }, primaryName),
        secondaryName ? h('span', { className: 'af-totp-account' }, secondaryName) : null,
      ),
      h(
        'div',
        { className: 'af-totp-main' },
        codeEl,
        h(
          'div',
          { className: 'af-totp-timer', attrs: { 'aria-live': 'off' } },
          secondsEl,
          h('span', { className: 'af-totp-unit' }, '秒'),
        ),
      ),
      bar,
      h(
        'div',
        { className: 'af-totp-foot' },
        h('span', { className: 'af-totp-next' }, '下一个 ', nextEl),
        h('div', { className: 'af-totp-actions' }, fillBtn, copyBtn),
      ),
    )
    state.rows.set(entry.id, rowState)
    return rowState.rowEl
  }

  function openConsoleButton() {
    return actionButton('打开控制台', 'btn btn-secondary btn-sm', openConsoleFromOverlay, {
      title: '打开 Web 控制台管理保存的账号和 2FA',
    })
  }

  function renderOverlayContent() {
    if (!state.layer) return
    state.rows.clear()
    state.statusEl = null
    if (state.statusTimer !== null) {
      window.clearTimeout(state.statusTimer)
      state.statusTimer = null
    }

    const panel = h('div', {
      className: 'af-panel',
      attrs: { role: 'dialog', 'aria-label': '云签密自动填充' },
    })
    const head = h(
      'div',
      { className: 'af-head' },
      h(
        'span',
        { className: 'af-brand' },
        brandMark(22),
        h('span', { className: 'af-title' }, '云签密'),
        h('span', { className: 'af-sub' }, '自动填充'),
      ),
      closeButton(),
    )
    panel.append(head)

    const body = h('div', { className: 'af-body' })
    const hasCreds = state.credentials.length > 0
    const hasTotp = state.entries.length > 0

    if (!hasCreds && !hasTotp) {
      body.append(
        h(
          'div',
          { className: 'af-empty' },
          h('span', { className: 'af-empty-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('info', 20)),
          h('strong', {}, '当前站点没有保存的账号'),
          h('p', {}, '可以前往 Web 控制台添加密码或 2FA 条目。'),
          openConsoleButton(),
        ),
      )
    } else {
      if (hasCreds) {
        const list = h('div', { className: 'af-cred-list' })
        state.credentials.forEach((cred, index) => {
          list.append(createCredentialRow(cred, index))
        })
        body.append(
          h(
            'section',
            { className: 'af-section' },
            h(
              'div',
              { className: 'af-section-head' },
              h('h3', { className: 'af-section-title' }, '保存的账号'),
              h('span', { className: 'af-count' }, String(state.credentials.length)),
            ),
            list,
          ),
        )
      } else {
        body.append(
          h(
            'div',
            { className: 'af-empty-line' },
            h('span', {}, '当前站点没有保存的账号'),
            h('button', { className: 'link-btn', attrs: { type: 'button' }, on: { click: openConsoleFromOverlay } }, '打开控制台'),
          ),
        )
      }

      if (hasTotp) {
        const list = h('div', { className: 'af-totp-list' })
        for (const entry of state.entries) list.append(createTotpRow(entry))
        body.append(
          h(
            'section',
            { className: 'af-section' },
            h(
              'div',
              { className: 'af-section-head' },
              h('h3', { className: 'af-section-title' }, '2FA 验证码'),
              h('span', { className: 'af-count' }, String(state.entries.length)),
            ),
            list,
          ),
        )
      }
    }

    panel.append(body)
    const statusEl = h('p', {
      className: 'af-status',
      attrs: { role: 'status', 'aria-live': 'polite' },
    })
    statusEl.hidden = true
    state.statusEl = statusEl
    panel.append(statusEl)

    state.panelEl = panel
    state.layer.replaceChildren(panel)
    state.structureSignature = structureSignatureFor(state.credentials, state.entries)
    tick()
    startTicker()
  }

  function positionOverlay() {
    if (!state.host || !state.panelEl || !state.targetInput) return
    if (!state.targetInput.isConnected) {
      closeOverlay({ restoreFocus: false })
      return
    }
    const rect = state.targetInput.getBoundingClientRect()
    const panelRect = state.panelEl.getBoundingClientRect()
    const margin = 10
    const gap = 8
    const width = panelRect.width || 360
    const height = panelRect.height || 160
    let left = rect.left
    let top = rect.bottom + gap
    const maxLeft = Math.max(margin, window.innerWidth - width - margin)
    left = Math.min(Math.max(left, margin), maxLeft)
    if (top + height > window.innerHeight - margin) {
      const above = rect.top - gap - height
      if (above >= margin) top = above
      else top = Math.max(margin, window.innerHeight - height - margin)
    }
    if (top < margin) top = margin
    state.host.style.left = `${Math.round(left)}px`
    state.host.style.top = `${Math.round(top)}px`
  }

  function scheduleReposition() {
    if (state.rafId) return
    state.rafId = window.requestAnimationFrame(() => {
      state.rafId = 0
      if (state.host) positionOverlay()
    })
  }

  function createOverlay() {
    if (state.host) closeOverlay({ restoreFocus: false })
    if (!document.documentElement) return

    const host = document.createElement('div')
    host.id = 'yqm-autofill-root'
    host.style.position = 'fixed'
    host.style.top = '0px'
    host.style.left = '-9999px'
    host.style.zIndex = '2147483647'
    host.style.display = 'block'
    host.style.pointerEvents = 'none'
    host.style.visibility = 'hidden'

    const shadow = host.attachShadow({ mode: 'closed' })
    if (state.styleText) {
      const style = document.createElement('style')
      style.textContent = state.styleText
      shadow.appendChild(style)
    } else {
      for (const path of STYLE_PATHS) {
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = chrome.runtime.getURL(path)
        link.addEventListener('load', () => scheduleReposition(), { once: true })
        shadow.appendChild(link)
      }
    }

    const layer = document.createElement('div')
    layer.className = 'af-layer'
    shadow.appendChild(layer)
    document.documentElement.appendChild(host)

    state.host = host
    state.shadow = shadow
    state.layer = layer

    renderOverlayContent()
    positionOverlay()
    host.style.visibility = ''
  }

  function closeOverlay({ restoreFocus = false } = {}) {
    const host = state.host
    const target = state.targetInput
    if (!host) return

    stopTicker()
    if (state.rafId) {
      window.cancelAnimationFrame(state.rafId)
      state.rafId = 0
    }
    if (state.statusTimer !== null) {
      window.clearTimeout(state.statusTimer)
      state.statusTimer = null
    }

    host.remove()
    state.host = null
    state.shadow = null
    state.layer = null
    state.panelEl = null
    state.statusEl = null
    state.rows.clear()
    state.credentials = []
    state.entries = []
    state.structureSignature = ''
    state.targetInput = null
    state.targetRole = ''
    state.refreshing = false
    state.nextRetryAt = 0

    if (restoreFocus && target && target.isConnected && isVisible(target)) {
      state.suppressFocusTarget = target
      state.suppressFocusUntil = Date.now() + 450
      try {
        target.focus({ preventScroll: true })
      } catch {
        try {
          target.focus()
        } catch {
          // 忽略
        }
      }
    }
  }

  function fillFromOverlay(mode, credential) {
    const anchor =
      state.targetInput && state.targetInput.isConnected ? state.targetInput : null
    if (!anchor) {
      showStatus('输入框已不可用，请重新聚焦后再试。', 'error')
      return
    }
    const result = fillCredentialOnPage(mode, credential, anchor)
    if (!result.ok) {
      showStatus(result.error || '未找到可填充的输入框。', 'error')
      return
    }
    closeOverlay({ restoreFocus: true })
  }

  function fillTotpFromRow(rowState) {
    const code = asString(rowState.entry.currentCode).replace(/\s+/g, '')
    if (code === '') {
      showStatus('当前验证码为空。', 'error')
      return
    }
    const anchor = state.targetInput
    const otpInput = findOtpField(anchor)
    if (!otpInput) {
      showStatus('当前页面未找到验证码输入框，可点击“复制”。', 'error')
      return
    }
    setNativeValue(otpInput, code)
    state.suppressFocusTarget = otpInput
    state.suppressFocusUntil = Date.now() + 450
    closeOverlay({ restoreFocus: false })
    try {
      otpInput.focus({ preventScroll: true })
    } catch {
      // 忽略
    }
  }

  function updateRowsInPlace() {
    if (state.rows.size !== state.entries.length) return false
    const freshById = new Map(state.entries.map((entry) => [entry.id, entry]))
    for (const row of state.rows.values()) {
      const fresh = freshById.get(row.entry.id)
      if (!fresh) return false
    }
    for (const row of state.rows.values()) {
      const fresh = freshById.get(row.entry.id)
      row.entry = fresh
      row.periodMs = fresh.period * 1000
      row.expiresAtMs = expiryFor(fresh.period)
      row.codeEl.textContent = formatCode(fresh.currentCode, fresh.digits)
      row.nextEl.textContent = formatCode(fresh.nextCode, fresh.digits)
      row.rowEl.classList.remove('is-expired', 'is-ending')
    }
    tick()
    return true
  }

  async function refreshCodes() {
    if (state.refreshing || !state.host || !state.targetInput) return
    state.refreshing = true
    try {
      const response = await sendBackground({
        type: 'YQM_GET_AUTOFILL_DATA',
        domain: location.hostname,
        refreshCodes: true,
      })
      if (!state.host || !state.targetInput) return
      if (!response || response.ok !== true) {
        if (response && response.unauthorized) {
          closeOverlay({ restoreFocus: false })
          return
        }
        state.nextRetryAt = Date.now() + 3000
        return
      }
      if (!response.loggedIn) {
        closeOverlay({ restoreFocus: false })
        return
      }
      const settings = normalizeSettings(response.settings)
      if (!settings.autofillEnabled) {
        closeOverlay({ restoreFocus: false })
        return
      }
      const parsed = parseCodes(response.codes)
      // 凭据只在打开浮窗时获取；刷新验证码时保留当前凭据，避免按钮闭包与实际填充值不一致。
      const sameStructure =
        structureSignatureFor(state.credentials, parsed.entries) === state.structureSignature
      state.settings = settings
      applyCodeData(parsed)
      state.nextRetryAt = 0
      if (sameStructure) {
        if (!updateRowsInPlace()) {
          renderOverlayContent()
          positionOverlay()
        }
      } else {
        renderOverlayContent()
        positionOverlay()
      }
    } catch (error) {
      if (isContextInvalid(error)) {
        teardown()
        return
      }
      state.nextRetryAt = Date.now() + 3000
    } finally {
      state.refreshing = false
    }
  }

  async function openFor(input, role) {
    const seq = ++state.openSeq
    closeOverlay({ restoreFocus: false })
    state.targetInput = input
    state.targetRole = role

    try {
      const [response] = await Promise.all([
        sendBackground({ type: 'YQM_GET_AUTOFILL_DATA', domain: location.hostname }),
        ensureStyles(),
      ])
      if (seq !== state.openSeq) return
      if (!isInputActive(input)) return
      if (!response || response.ok !== true) return
      if (!response.loggedIn) return
      const settings = normalizeSettings(response.settings)
      if (!settings.autofillEnabled) return
      if (seq !== state.openSeq || !isInputActive(input)) return

      state.settings = settings
      state.credentials = normalizeCredentials(response.credentials)
      applyCodeData(parseCodes(response.codes))
      createOverlay()
    } catch (error) {
      if (isContextInvalid(error)) teardown()
    }
  }

  function handlePopupFill(message) {
    const mode =
      message.mode === 'username' || message.mode === 'password' ? message.mode : 'both'
    const source = message.credential && typeof message.credential === 'object' ? message.credential : {}
    if (typeof source.username !== 'string' || typeof source.password !== 'string') {
      return { ok: false, code: 'INVALID_CREDENTIAL', error: '凭据格式不正确。' }
    }
    const result = fillCredentialOnPage(
      mode,
      { username: source.username, password: source.password },
      getActiveCredentialAnchor(),
    )
    if (result.ok) closeOverlay({ restoreFocus: false })
    return result
  }

  /* ---------------- 事件 ---------------- */

  function eventInput(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : []
    const first = path[0]
    if (first instanceof HTMLInputElement) return first
    return event.target instanceof HTMLInputElement ? event.target : null
  }

  function onFocusIn(event) {
    const input = eventInput(event)
    if (!input) return
    if (event.composedPath && state.host && event.composedPath().includes(state.host)) return

    if (
      input === state.suppressFocusTarget &&
      Date.now() < state.suppressFocusUntil
    ) {
      state.suppressFocusTarget = null
      state.suppressFocusUntil = 0
      return
    }

    const role = credentialRole(input)
    if (role === '') {
      if (state.host && !(event.composedPath && event.composedPath().includes(state.host))) {
        closeOverlay({ restoreFocus: false })
      }
      return
    }
    if (state.host && state.targetInput === input) return
    openFor(input, role)
  }

  function onFocusOut() {
    if (!state.host) return
    const hostAtBlur = state.host
    window.setTimeout(() => {
      if (!state.host || state.host !== hostAtBlur) return
      const active = deepActiveElement()
      if (active === state.targetInput) return
      if (active === state.host) return
      if (state.shadow && active && state.shadow.contains(active)) return
      closeOverlay({ restoreFocus: false })
    }, 160)
  }

  function onPointerDown(event) {
    if (!state.host) return
    const path = typeof event.composedPath === 'function' ? event.composedPath() : []
    if (path.includes(state.host)) return
    if (state.targetInput && path.includes(state.targetInput)) return
    closeOverlay({ restoreFocus: false })
  }

  function firstFocusableInOverlay() {
    if (!state.panelEl) return null
    return state.panelEl.querySelector(
      'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )
  }

  function onKeyDown(event) {
    if (!state.host) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeOverlay({ restoreFocus: true })
      return
    }
    if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (deepActiveElement() === state.targetInput) {
        const first = firstFocusableInOverlay()
        if (first) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }
      }
    }
  }

  function onViewportChange(event) {
    if (!state.host) return
    if (
      event &&
      event.type === 'scroll' &&
      typeof event.composedPath === 'function' &&
      event.composedPath().includes(state.host)
    ) {
      return
    }
    if (state.targetInput && !state.targetInput.isConnected) {
      closeOverlay({ restoreFocus: false })
      return
    }
    scheduleReposition()
  }

  function teardown() {
    if (state.destroyed) return
    state.destroyed = true
    closeOverlay({ restoreFocus: false })
    document.removeEventListener('focusin', onFocusIn, true)
    document.removeEventListener('focusout', onFocusOut, true)
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('scroll', onViewportChange, true)
    window.removeEventListener('resize', onViewportChange)
    try {
      chrome.storage.onChanged.removeListener(onStorageChanged)
      chrome.runtime.onMessage.removeListener(onMessage)
    } catch {
      // 扩展上下文失效时忽略
    }
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local' || !changes) return
    if (Object.prototype.hasOwnProperty.call(changes, 'extToken')) {
      const next = changes.extToken.newValue
      const hasToken = typeof next === 'string' && next !== ''
      if (!hasToken) closeOverlay({ restoreFocus: false })
    }
    if (Object.prototype.hasOwnProperty.call(changes, 'apiBase')) closeOverlay({ restoreFocus: false })
  }

  function onMessage(message, sender, sendResponse) {
    if (!message || typeof message !== 'object') return false
    if (!sender || sender.id !== chrome.runtime.id) return false
    if (message.type === 'YQM_PING') {
      sendResponse({ ok: true })
      return false
    }
    if (message.type === 'YQM_FILL_CREDENTIAL') {
      try {
        sendResponse(handlePopupFill(message))
      } catch {
        sendResponse({
          ok: false,
          code: 'FILL_FAILED',
          error: '填充失败，请刷新页面后重试。',
        })
      }
      return false
    }
    return false
  }

  function init() {
    if (!document.documentElement) return
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onViewportChange, true)
    window.addEventListener('resize', onViewportChange)
    chrome.storage.onChanged.addListener(onStorageChanged)
    chrome.runtime.onMessage.addListener(onMessage)
    ensureStyles()
  }

  init()
})()
