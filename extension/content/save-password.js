/* 云签密 · 网页保存密码提示（内容脚本）
 * 运行于所有 http/https 页面的所有 frame（document_idle）。
 * 只负责识别登录/注册提交并向扩展后台发送消息；不实现后台、不直接访问 API。
 * 安全约束：不阻止页面事件、不改动页面输入值；密码只保存在脚本闭包与后台暂存中，
 * 不写入 DOM 文本、属性、aria-label、title、data-*、控制台或任何浏览器存储。
 */
(() => {
  'use strict'

  const SUPPORTED_PROTOCOLS = { 'http:': true, 'https:': true }

  if (typeof window === 'undefined' || typeof document === 'undefined') return
  try {
    if (!SUPPORTED_PROTOCOLS[location.protocol]) return
  } catch {
    return
  }
  if (window.__yqmSavePasswordLoaded === true) return
  window.__yqmSavePasswordLoaded = true

  const runtime = (() => {
    try {
      return typeof chrome !== 'undefined' && chrome && chrome.runtime ? chrome.runtime : null
    } catch {
      return null
    }
  })()

  if (!runtime || typeof runtime.sendMessage !== 'function' || typeof runtime.getURL !== 'function') {
    return
  }
  if (!document.documentElement) return

  /* ------------------------------------------------------------------ */
  /* 常量                                                                 */
  /* ------------------------------------------------------------------ */

  const STYLE_PATHS = ['content/shared.css', 'content/save-password.css']
  const HOST_ID = 'yqm-save-password-root'
  const PASSWORD_MASK = '••••••••'
  const PROMPT_TITLE = '保存到云签密？'
  const PROMPT_DESC = '是否保存这个账号的密码？'
  const SAVED_MESSAGE = '已保存到云签密 · 可在 Web 控制台密码管理查看'
  const SAVING_MESSAGE = '正在保存…'
  const DEFAULT_SAVE_ERROR = '保存失败，请稍后重试'
  const SESSION_EXPIRED_MESSAGE = '登录状态已失效，请先登录扩展'

  const AUTO_CLOSE_MS = 20000
  const SAVE_SUCCESS_CLOSE_MS = 1600
  const ATTEMPT_COOLDOWN_MS = 1800
  const CAPTURE_DELAY_MS = 0
  const IFRAME_PENDING_DELAY_MS = 400
  const STYLE_FALLBACK_REVEAL_MS = 600

  const MAX_SITE = 200
  const MAX_USERNAME = 200
  const MAX_PASSWORD = 1024
  const MAX_URL = 4096
  const MAX_ATTEMPTS = 60
  const MAX_NEARBY_DEPTH = 8
  const MAX_CUSTOM_BUTTON_DEPTH = 6

  const SVG_NS = 'http://www.w3.org/2000/svg'

  /* 账号输入框的语义提示（autocomplete / name / id / placeholder / aria-label）。 */
  const ACCOUNT_AUTOCOMPLETE_TOKENS = new Set([
    'username',
    'email',
    'tel',
    'tel-national',
  ])
  const ACCOUNT_META_RE =
    /(user(?:name|id)?|e-?mail|mail|login|sign[-_ ]?in|account|phone|mobile|tel|uname|member|uid|账号|帐号|手机|邮箱|用户名|用户)/i
  /* 明显不是账号的输入框（验证码、短信码、邀请码、一次性代码等），避免把验证码当账号。 */
  const NON_ACCOUNT_RE =
    /(captcha|verif(?:y|ication)|one[-_ ]?time|otp|sms|vcode|auth[-_ ]?code|email[-_ ]?code|phone[-_ ]?code|msg[-_ ]?code|check[-_ ]?code|validate[-_ ]?code|invite[-_ ]?code|login[-_ ]?code|(?:^|[_\-\s])code(?:$|[_\-\s])|验证码|校验码|动态码|短信码|邀请码)/i

  /* 像「提交登录」的按钮文案。 */
  const AUTH_ACTION_RE =
    /(?:登录|登陆|注册|提交|继续|下一步|完成|验证|确认|确定|绑定|创建|sign[\s_-]*in|log[\s_-]*in|login|sign[\s_-]*up|signup|register|submit|continue|(?:^|[^a-z])next(?:$|[^a-z])|verify|confirm|create|finish|(?:^|[^a-z])done(?:$|[^a-z])|(?:^|[^a-z])enter(?:$|[^a-z]))/i

  /* 明显不是提交的按钮（关闭/取消/忘记密码/显示密码/复制/生成/第三方登录/扫码/验证码等），避免误触发。 */
  const NEGATIVE_ACTION_RE =
    /(取消|关闭|暂不|稍后|以后|跳过|忘记|重置|清空|显示|隐藏|查看|预览|复制|生成|刷新|返回|选项|其他|其它|切换|删除|注销|退出|解绑|停用|扫码|二维码|短信|验证码|动态码|一键登录|免密|微信|钉钉|微博|支付宝|微软|谷歌|苹果|脸书|领英|cancel|close|dismiss|skip|not\s*now|later|forgot|reset|clear|show|hide|reveal|preview|copy|generate|refresh|back|toggle|options?|another|other|different|switch|delete|remove|logout|log\s*out|sign\s*out|signout|deactivate|unsubscribe|google|apple|microsoft|github|facebook|twitter|linkedin|wechat|qq|dingtalk|weibo|alipay|passkey|sso|qrcode|qr\s*code)/i
  const TOGGLE_CONTROL_RE =
    /(?:toggle|show[-_ ]?password|hide[-_ ]?password|password[-_ ]?(?:toggle|eye|visibility|show|hide)|reveal[-_ ]?password|(?:^|[^a-z])eye(?:$|[^a-z])|显示密码|隐藏密码|查看密码)/i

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
  }

  /* ------------------------------------------------------------------ */
  /* 状态（全部在闭包内，页面脚本无法读取）                                  */
  /* ------------------------------------------------------------------ */

  const state = {
    prompt: null,
    handled: new Set(),
    attempts: new Map(),
    pageHidden: false,
  }
  let restoringPending = false

  /* ------------------------------------------------------------------ */
  /* 通用小工具                                                           */
  /* ------------------------------------------------------------------ */

  function normalizeWhitespace(value) {
    if (typeof value !== 'string') return ''
    return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  }

  function truncateText(value, max) {
    const text = normalizeWhitespace(value)
    if (text === '') return ''
    const chars = Array.from(text)
    if (chars.length <= max) return text
    return chars.slice(0, max).join('').trim()
  }

  function firstChar(value) {
    const text = normalizeWhitespace(value)
    if (text === '') return '云'
    return Array.from(text)[0].toUpperCase()
  }

  function safeGetComputedStyle(element) {
    try {
      return window.getComputedStyle(element)
    } catch {
      return null
    }
  }

  function isPreceding(left, right) {
    if (!left || !right || left === right) return false
    try {
      const position = left.compareDocumentPosition(right)
      return (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    } catch {
      return false
    }
  }

  /* ------------------------------------------------------------------ */
  /* 域名 / 站点 / 网址                                                    */
  /* ------------------------------------------------------------------ */

  function normalizeDomainValue(value) {
    if (typeof value !== 'string') return ''
    let host = value.trim().toLowerCase()
    host = host.replace(/^\.+/, '').replace(/\.+$/, '')
    if (host.startsWith('www.')) host = host.slice(4)
    if (host === '' || host.length > 253 || !host.includes('.')) return ''
    if (!/^[a-z0-9.-]+$/.test(host)) return ''
    for (const label of host.split('.')) {
      if (label.length === 0 || label.length > 63) return ''
      if (label.startsWith('-') || label.endsWith('-')) return ''
    }
    return host
  }

  function currentDomain() {
    try {
      return normalizeDomainValue(location.hostname)
    } catch {
      return ''
    }
  }

  function currentSiteName() {
    let title = ''
    try {
      title = typeof document.title === 'string' ? document.title : ''
    } catch {
      title = ''
    }
    const cleaned = truncateText(title, MAX_SITE)
    if (cleaned !== '') return cleaned
    try {
      return truncateText(location.hostname, MAX_SITE)
    } catch {
      return ''
    }
  }

  function currentPageUrl() {
    try {
      if (!SUPPORTED_PROTOCOLS[location.protocol]) return ''
      const value = location.origin + location.pathname
      if (typeof value !== 'string' || value === '' || value.length > MAX_URL) return ''
      return value
    } catch {
      return ''
    }
  }

  /* 只保留 http/https 的 origin + pathname，去掉查询串与 hash，避免把 token 写进密码库。 */
  function sanitizeUrl(value) {
    if (typeof value !== 'string') return ''
    const text = value.trim()
    if (text === '' || text.length > MAX_URL) return ''
    try {
      const url = new URL(text)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
      const cleaned = url.origin + url.pathname
      return cleaned.length > MAX_URL ? '' : cleaned
    } catch {
      return ''
    }
  }

  /* ------------------------------------------------------------------ */
  /* 与后台通信（回调封装，保证永不 reject / 不抛未处理错误）                  */
  /* ------------------------------------------------------------------ */

  function sendBackground(message) {
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        resolve(value === undefined ? null : value)
      }
      try {
        const result = runtime.sendMessage(message, (response) => {
          let error = null
          try {
            error = runtime.lastError || null
          } catch {
            error = null
          }
          if (error) {
            finish(null)
            return
          }
          finish(response)
        })
        if (result && typeof result.then === 'function') {
          result.then(
            (value) => finish(value),
            () => finish(null),
          )
        }
      } catch {
        finish(null)
      }
    })
  }

  function sendClearForDomain(domain) {
    if (typeof domain !== 'string' || domain === '') return
    sendBackground({ type: 'YQM_CLEAR_PENDING_PASSWORD', domain }).catch(() => {})
  }

  function sendClearPending(prompt) {
    if (!prompt || prompt.pendingCleared === true) return
    prompt.pendingCleared = true
    sendClearForDomain(prompt.domain)
  }

  function isUsableAutofillResponse(response) {
    if (!response || typeof response !== 'object') return false
    if (response.ok !== true || response.loggedIn !== true) return false
    const settings = response.settings
    if (!settings || typeof settings !== 'object' || settings.autofillEnabled !== true) return false
    return true
  }

  function findMatchingCredential(credentials, username, password) {
    if (!Array.isArray(credentials)) return null
    for (const item of credentials) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.username !== 'string' || typeof item.password !== 'string') continue
      if (item.username === username && item.password === password) return item
    }
    return null
  }

  function credentialsContain(credentials, username, password) {
    return Boolean(findMatchingCredential(credentials, username, password))
  }

  /* 登录提交命中已保存凭据时，fire-and-forget 记录「最近登录成功」；失败不影响不提示逻辑。 */
  function touchExistingCredential(match) {
    if (!match || typeof match.id !== 'string') return
    const id = match.id.trim()
    if (id === '' || Array.from(id).length > 128) return
    sendBackground({ type: 'YQM_TOUCH_PASSWORD', id }).catch(() => {})
  }

  /* ------------------------------------------------------------------ */
  /* 输入框可见性与类型                                                    */
  /* ------------------------------------------------------------------ */

  function isPasswordInput(input) {
    if (!(input instanceof HTMLInputElement)) return false
    let type = ''
    try {
      type = (input.getAttribute('type') || '').toLowerCase()
    } catch {
      type = ''
    }
    if (type === 'password' || input.type === 'password') return true
    /* 有些站点「显示密码」会把 type 切成 text；autocomplete 仍能表明它是密码框。 */
    let autocomplete = ''
    try {
      autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase()
    } catch {
      autocomplete = ''
    }
    return /(?:^|\s)(?:current-password|new-password)(?:\s|$)/.test(autocomplete)
  }

  function isAccountTextLike(input) {
    if (!(input instanceof HTMLInputElement)) return false
    if (isPasswordInput(input)) return false
    const type = String(input.type || '').toLowerCase()
    return type === 'text' || type === 'email' || type === 'tel'
  }

  function isUsableVisible(input) {
    if (!(input instanceof HTMLInputElement)) return false
    if (input.disabled || input.readOnly) return false
    if (input.hidden) return false
    let rawType = ''
    try {
      rawType = (input.getAttribute('type') || '').toLowerCase()
    } catch {
      rawType = ''
    }
    if (rawType === 'hidden') return false
    if (!input.isConnected) return false
    const style = safeGetComputedStyle(input)
    if (!style) return false
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false
    }
    let rect = null
    try {
      rect = input.getBoundingClientRect()
    } catch {
      return false
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) return false
    return true
  }

  /* ------------------------------------------------------------------ */
  /* 作用域内查找密码框 / 账号框                                            */
  /* ------------------------------------------------------------------ */

  function owningForm(input) {
    try {
      if (input && input.form instanceof HTMLFormElement) return input.form
    } catch {
      /* 忽略 */
    }
    if (input instanceof Element) {
      try {
        return input.closest('form')
      } catch {
        return null
      }
    }
    return null
  }

  function owningFormOfControl(control) {
    try {
      if (control && control.form instanceof HTMLFormElement) return control.form
    } catch {
      /* 忽略 */
    }
    if (control instanceof Element) {
      try {
        return control.closest('form')
      } catch {
        return null
      }
    }
    return null
  }

  function visiblePasswordsInForm(form) {
    const list = []
    if (!(form instanceof HTMLFormElement)) return list
    let controls = []
    try {
      controls = Array.from(form.elements)
    } catch {
      controls = []
    }
    for (const item of controls) {
      if (isPasswordInput(item) && isUsableVisible(item)) list.push(item)
    }
    return list
  }

  function visiblePasswordsInSubtree(root) {
    const list = []
    if (!(root instanceof Element) && !(root instanceof Document)) return list
    let inputs = []
    try {
      inputs = Array.from(root.querySelectorAll('input'))
    } catch {
      inputs = []
    }
    for (const item of inputs) {
      if (isPasswordInput(item) && isUsableVisible(item)) list.push(item)
    }
    return list
  }

  function pickNonEmptyPassword(list) {
    for (const item of list) {
      if (item && typeof item.value === 'string' && item.value !== '') return item
    }
    return null
  }

  function visiblePasswordsInNearbyContainer(input) {
    let node = input.parentElement
    let depth = 0
    while (node && node !== document.body && node !== document.documentElement && depth < MAX_NEARBY_DEPTH) {
      const list = visiblePasswordsInSubtree(node)
      if (list.length > 0) return list
      node = node.parentElement
      depth += 1
    }
    return []
  }

  /* 点击控件对应的密码框：有 form 就只在 form 内找；否则向上找最近含密码框的容器。 */
  function resolvePasswordForControl(control) {
    if (!(control instanceof Element)) return null
    const form = owningFormOfControl(control)
    if (form) return pickNonEmptyPassword(visiblePasswordsInForm(form))
    let node = control.parentElement
    let depth = 0
    while (node && node !== document.body && node !== document.documentElement && depth < MAX_NEARBY_DEPTH) {
      const list = visiblePasswordsInSubtree(node)
      if (list.length > 0) return pickNonEmptyPassword(list)
      node = node.parentElement
      depth += 1
    }
    return null
  }

  /* Enter 所在输入框关联的密码框（优先同一 form，其次紧邻容器；优先位于其后的密码框）。 */
  function findPasswordForInput(input) {
    if (!(input instanceof HTMLInputElement)) return null
    if (isPasswordInput(input)) return isUsableVisible(input) ? input : null
    if (!isAccountTextLike(input) || !isUsableVisible(input)) return null
    const form = owningForm(input)
    const list = form ? visiblePasswordsInForm(form) : visiblePasswordsInNearbyContainer(input)
    if (list.length === 0) return null
    const following = list.filter((item) => isPreceding(input, item))
    const pool = following.length > 0 ? following : list
    return pickNonEmptyPassword(pool)
  }

  function resolvePasswordForHint(hint) {
    if (!hint || typeof hint !== 'object') return null
    if (hint.kind === 'submit') {
      const form = hint.form
      if (!(form instanceof HTMLFormElement)) return null
      return pickNonEmptyPassword(visiblePasswordsInForm(form))
    }
    if (hint.kind === 'click') return resolvePasswordForControl(hint.control)
    if (hint.kind === 'enter') {
      const target = hint.input
      if (!(target instanceof HTMLInputElement)) return null
      if (isPasswordInput(target)) {
        return isUsableVisible(target) && target.value !== '' ? target : null
      }
      if (!isAccountTextLike(target) || !isUsableVisible(target)) return null
      const form = owningForm(target)
      const list = form ? visiblePasswordsInForm(form) : visiblePasswordsInNearbyContainer(target)
      if (list.length === 0) return null
      const following = list.filter((item) => isPreceding(target, item))
      const pool = following.length > 0 ? following : list
      return pickNonEmptyPassword(pool)
    }
    return null
  }

  /* ------------------------------------------------------------------ */
  /* 账号输入框识别                                                        */
  /* ------------------------------------------------------------------ */

  function accountMeta(input) {
    let tokens = []
    try {
      const raw = input.getAttribute('autocomplete')
      if (typeof raw === 'string' && raw !== '') tokens = raw.toLowerCase().split(/\s+/).filter(Boolean)
    } catch {
      tokens = []
    }
    let acScore = 0
    for (const token of tokens) {
      if (ACCOUNT_AUTOCOMPLETE_TOKENS.has(token)) acScore = 2
    }
    const parts = []
    for (const name of ['name', 'id', 'placeholder', 'aria-label']) {
      let value = ''
      try {
        value = input.getAttribute(name) || ''
      } catch {
        value = ''
      }
      if (value !== '') parts.push(value)
    }
    const metaText = parts.join(' ')
    const metaScore = metaText !== '' && ACCOUNT_META_RE.test(metaText) ? 1 : 0
    const blocked = tokens.includes('one-time-code') || (metaText !== '' && NON_ACCOUNT_RE.test(metaText))
    return { acScore, metaScore, blocked }
  }

  function collectAccountCandidates(scope, passwordInput) {
    const list = []
    let inputs = []
    const inFormScope = scope instanceof HTMLFormElement
    try {
      if (inFormScope) inputs = Array.from(scope.elements)
      else inputs = Array.from(scope.querySelectorAll('input'))
    } catch {
      inputs = []
    }
    for (const input of inputs) {
      if (!(input instanceof HTMLInputElement)) continue
      if (input === passwordInput) continue
      if (!isAccountTextLike(input)) continue
      if (!isUsableVisible(input)) continue
      if (inFormScope) {
        try {
          if (input.form && input.form !== scope) continue
        } catch {
          /* 忽略 */
        }
      } else {
        try {
          if (input.form) continue
        } catch {
          /* 忽略 */
        }
      }
      const meta = accountMeta(input)
      list.push({
        input,
        acScore: meta.acScore,
        metaScore: meta.metaScore,
        blocked: meta.blocked,
        nonEmpty: input.value.trim() !== '',
        precedes: isPreceding(input, passwordInput),
        docIndex: list.length,
      })
    }
    return list
  }

  function isHighSignalAccount(record) {
    if (!record || record.blocked === true) return false
    return record.acScore > 0 || record.metaScore > 0
  }

  function compareHighAccount(a, b) {
    if (a.nonEmpty !== b.nonEmpty) return a.nonEmpty ? -1 : 1
    if (a.acScore !== b.acScore) return b.acScore - a.acScore
    if (a.metaScore !== b.metaScore) return b.metaScore - a.metaScore
    if (a.precedes !== b.precedes) return a.precedes ? -1 : 1
    if (a.precedes && b.precedes) return b.docIndex - a.docIndex
    return a.docIndex - b.docIndex
  }

  function pickHighAccount(records) {
    if (!records || records.length === 0) return null
    const sorted = records.slice().sort(compareHighAccount)
    return sorted[0].input || null
  }

  function pickNearestPrecedingAccount(records) {
    if (!records || records.length === 0) return null
    let best = records[0]
    for (const record of records) {
      if (record.docIndex > best.docIndex) best = record
    }
    return best.input || null
  }

  /* 没有 form 时，向上找最近的、含有「位于密码框之前且可编辑文本输入」的容器。 */
  function nearestAccountScope(passwordInput) {
    let node = passwordInput.parentElement
    let depth = 0
    while (node && node !== document.body && node !== document.documentElement && depth < MAX_NEARBY_DEPTH) {
      let found = false
      try {
        const inputs = node.querySelectorAll('input')
        for (const input of inputs) {
          if (!(input instanceof HTMLInputElement)) continue
          if (input === passwordInput) continue
          if (input.form) continue
          if (!isAccountTextLike(input) || !isUsableVisible(input)) continue
          if (!isPreceding(input, passwordInput)) continue
          found = true
          break
        }
      } catch {
        found = false
      }
      if (found) return node
      node = node.parentElement
      depth += 1
    }
    return null
  }

  function findAccountInput(passwordInput) {
    const form = owningForm(passwordInput)
    if (form) {
      const candidates = collectAccountCandidates(form, passwordInput)
      const high = candidates.filter(isHighSignalAccount)
      if (high.length > 0) return pickHighAccount(high)
      const fallback = candidates.filter((record) => record.precedes && record.blocked !== true)
      return pickNearestPrecedingAccount(fallback)
    }
    const scope = nearestAccountScope(passwordInput)
    if (!scope) return null
    const candidates = collectAccountCandidates(scope, passwordInput)
    /* 无 form 的场景只信任密码框之前的字段，避免把页面其他区域的邮箱/手机号当账号。 */
    const high = candidates.filter((record) => record.precedes && isHighSignalAccount(record))
    if (high.length > 0) return pickHighAccount(high)
    const fallback = candidates.filter((record) => record.precedes && record.blocked !== true)
    return pickNearestPrecedingAccount(fallback)
  }

  /* ------------------------------------------------------------------ */
  /* 候选凭据                                                              */
  /* ------------------------------------------------------------------ */

  function buildCandidate(passwordInput) {
    if (!(passwordInput instanceof HTMLInputElement)) return null
    if (!isPasswordInput(passwordInput) || !isUsableVisible(passwordInput)) return null
    const password = typeof passwordInput.value === 'string' ? passwordInput.value : ''
    if (password === '' || password.length > MAX_PASSWORD) return null
    const accountInput = findAccountInput(passwordInput)
    if (!accountInput || !isUsableVisible(accountInput)) return null
    const username = typeof accountInput.value === 'string' ? accountInput.value.trim() : ''
    if (username === '' || username.length > MAX_USERNAME) return null
    const domain = currentDomain()
    if (domain === '') return null
    const site = currentSiteName()
    if (site === '') return null
    return {
      site,
      url: currentPageUrl(),
      domain,
      username,
      password,
    }
  }

  function candidateFromPending(payload, domain) {
    if (!payload || typeof payload !== 'object') return null
    const payloadDomain = normalizeDomainValue(payload.domain)
    if (payloadDomain === '' || payloadDomain !== domain) return null
    const username = typeof payload.username === 'string' ? payload.username.trim() : ''
    if (username === '' || username.length > MAX_USERNAME) return null
    const password = typeof payload.password === 'string' ? payload.password : ''
    if (password === '' || password.length > MAX_PASSWORD) return null
    const site = truncateText(payload.site, MAX_SITE) || currentSiteName()
    if (site === '') return null
    return {
      site,
      url: sanitizeUrl(payload.url),
      domain,
      username,
      password,
    }
  }

  function keyOf(candidate) {
    return `${candidate.domain}\n${candidate.username}\n${candidate.password}`
  }

  /* ------------------------------------------------------------------ */
  /* 展示提示（保存成功 / 失败 / 暂不 / 自动关闭）的 UI 状态                  */
  /* ------------------------------------------------------------------ */

  function setStatus(prompt, text, tone) {
    if (!prompt || !prompt.statusEl) return
    const status = prompt.statusEl
    status.classList.remove('is-info', 'is-success', 'is-error')
    if (tone === 'info') status.classList.add('is-info')
    else if (tone === 'success') status.classList.add('is-success')
    else if (tone === 'error') status.classList.add('is-error')
    try {
      status.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite')
    } catch {
      /* 忽略 */
    }
    status.textContent = typeof text === 'string' ? text : ''
  }

  function setSavingUi(prompt, saving) {
    if (!prompt || !prompt.saveBtn) return
    try {
      prompt.saveBtn.disabled = saving
      prompt.laterBtn.disabled = saving
      prompt.closeBtn.disabled = saving
      prompt.spinner.hidden = !saving
      prompt.saveBtn.classList.toggle('is-loading', saving)
      prompt.saveBtn.setAttribute('aria-busy', saving ? 'true' : 'false')
      if (saving) {
        prompt.card.setAttribute('aria-busy', 'true')
        prompt.saveLabel.textContent = '保存中…'
        setStatus(prompt, SAVING_MESSAGE, 'info')
      } else {
        prompt.card.removeAttribute('aria-busy')
        prompt.saveLabel.textContent = '保存'
      }
    } catch {
      /* 忽略 */
    }
  }

  function setSuccessUi(prompt) {
    if (!prompt || !prompt.saveBtn) return
    try {
      prompt.card.removeAttribute('aria-busy')
      prompt.saveBtn.disabled = true
      prompt.laterBtn.disabled = true
      prompt.closeBtn.disabled = true
      prompt.saveBtn.classList.remove('is-loading')
      prompt.spinner.hidden = true
      prompt.saveLabel.textContent = '已保存'
      prompt.saveBtn.setAttribute('aria-busy', 'false')
      setStatus(prompt, SAVED_MESSAGE, 'success')
    } catch {
      /* 忽略 */
    }
  }

  function failureMessage(response) {
    if (!response || typeof response !== 'object') return DEFAULT_SAVE_ERROR
    if (response.unauthorized === true) return SESSION_EXPIRED_MESSAGE
    const code = typeof response.code === 'string' ? response.code : ''
    if (code === 'UNAUTHORIZED' || code === 'UNAUTHENTICATED' || code === 'AUTH_REQUIRED') {
      return SESSION_EXPIRED_MESSAGE
    }
    if (typeof response.error === 'string') {
      const text = truncateText(response.error, 200)
      if (text !== '') return text
    }
    return DEFAULT_SAVE_ERROR
  }

  function clearPromptTimers(prompt) {
    if (!prompt) return
    if (prompt.autoTimer !== null && prompt.autoTimer !== undefined) {
      try {
        window.clearTimeout(prompt.autoTimer)
      } catch {
        /* 忽略 */
      }
      prompt.autoTimer = null
    }
    if (prompt.successTimer !== null && prompt.successTimer !== undefined) {
      try {
        window.clearTimeout(prompt.successTimer)
      } catch {
        /* 忽略 */
      }
      prompt.successTimer = null
    }
  }

  function clearCandidateSecret(prompt) {
    if (!prompt) return
    if (prompt.candidate) {
      if (typeof prompt.candidate.password === 'string') prompt.candidate.password = ''
      prompt.candidate = null
    }
  }

  function armAutoClose(prompt) {
    if (!prompt) return
    if (prompt.autoTimer !== null && prompt.autoTimer !== undefined) {
      try {
        window.clearTimeout(prompt.autoTimer)
      } catch {
        /* 忽略 */
      }
      prompt.autoTimer = null
    }
    prompt.autoTimer = window.setTimeout(() => {
      prompt.autoTimer = null
      if (state.prompt !== prompt) return
      if (prompt.phase === 'saving' || prompt.phase === 'success') return
      dismissPrompt()
    }, AUTO_CLOSE_MS)
  }

  /* clearPending=false 用于「被新提示替换」或「页面卸载」，避免误清另一个凭据的暂存。 */
  function disposePrompt(prompt, options) {
    if (!prompt) return
    const opts = options || {}
    if (state.prompt === prompt) state.prompt = null
    clearPromptTimers(prompt)
    try {
      if (prompt.host && prompt.host.parentNode) prompt.host.remove()
    } catch {
      /* 忽略 */
    }
    const key = typeof prompt.key === 'string' ? prompt.key : ''
    if (opts.markHandled === true && key !== '') state.handled.add(key)
    if (opts.clearPending === true) sendClearPending(prompt)
    prompt.host = null
    prompt.card = null
    prompt.statusEl = null
    prompt.saveBtn = null
    prompt.saveLabel = null
    prompt.spinner = null
    prompt.laterBtn = null
    prompt.closeBtn = null
    prompt.key = ''
    prompt.domain = ''
    clearCandidateSecret(prompt)
    prompt.phase = 'closed'
  }

  function dismissPrompt() {
    const prompt = state.prompt
    if (!prompt) return
    /* 保存中 / 成功提示期间不响应暂不、关闭与 Esc。 */
    if (prompt.phase === 'saving' || prompt.phase === 'success') return
    disposePrompt(prompt, { clearPending: true, markHandled: true })
  }

  /* ------------------------------------------------------------------ */
  /* 保存提示 UI（Shadow DOM）                                             */
  /* ------------------------------------------------------------------ */

  function svgIcon(name, size) {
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
      for (const [attrName, attrValue] of Object.entries(attrs)) node.setAttribute(attrName, attrValue)
      svg.appendChild(node)
    }
    return svg
  }

  function makeNode(tag, className) {
    const node = document.createElement(tag)
    if (className) node.className = className
    return node
  }

  /* 给 host 加内联 !important 的关键定位样式，避免被宿主页面的样式覆盖。 */
  function setHostStyles(host) {
    const set = (name, value) => {
      try {
        host.style.setProperty(name, value, 'important')
      } catch {
        /* 忽略 */
      }
    }
    set('position', 'fixed')
    set('top', '0px')
    set('right', '0px')
    set('bottom', '0px')
    set('left', '0px')
    set('z-index', '2147483647')
    set('display', 'block')
    set('width', 'auto')
    set('height', 'auto')
    set('min-width', '0')
    set('min-height', '0')
    set('max-width', 'none')
    set('max-height', 'none')
    set('margin', '0')
    set('padding', '0')
    set('border', '0')
    set('background', 'transparent')
    set('box-shadow', 'none')
    set('transform', 'none')
    set('opacity', '1')
    set('pointer-events', 'none')
    set('visibility', 'hidden')
    set('overflow', 'visible')
    set('direction', 'ltr')
    set('box-sizing', 'border-box')
  }

  function showPrompt(candidate, key) {
    if (state.pageHidden) return
    if (!candidate || typeof candidate !== 'object') return
    if (typeof candidate.domain !== 'string' || candidate.domain === '') return

    if (state.prompt) {
      if (state.prompt.key === key) return
      /* 旧提示被新候选替换：不清 pending（新候选的暂存已覆盖），但把旧凭据记入本页已处理，避免再次打扰。 */
      disposePrompt(state.prompt, { clearPending: false, markHandled: true })
    }
    if (!document.documentElement) return

    let host = null
    let prompt = null
    try {
      host = document.createElement('div')
      host.id = HOST_ID
      setHostStyles(host)

      const shadow = host.attachShadow({ mode: 'closed' })

      /* 样式全部来自扩展包内资源，不加载任何远程资源。 */
      let pendingStyles = STYLE_PATHS.length
      const revealHost = () => {
        try {
          host.style.setProperty('visibility', 'visible', 'important')
        } catch {
          /* 忽略 */
        }
      }
      const settleStyle = () => {
        pendingStyles -= 1
        if (pendingStyles <= 0) revealHost()
      }
      for (const path of STYLE_PATHS) {
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = runtime.getURL(path)
        link.addEventListener('load', settleStyle, { once: true })
        link.addEventListener('error', settleStyle, { once: true })
        shadow.appendChild(link)
      }
      window.setTimeout(revealHost, STYLE_FALLBACK_REVEAL_MS)

      const layer = makeNode('div', 'sp-layer')
      shadow.appendChild(layer)

      const card = makeNode('section', 'sp-card')
      card.setAttribute('role', 'dialog')
      card.setAttribute('aria-modal', 'false')
      card.setAttribute('aria-labelledby', 'yqm-sp-title')
      card.setAttribute('aria-describedby', 'yqm-sp-desc')
      layer.appendChild(card)

      const head = makeNode('div', 'sp-head')
      card.appendChild(head)

      const brand = makeNode('span', 'sp-brand')
      brand.setAttribute('aria-hidden', 'true')
      brand.appendChild(svgIcon('shield', 18))
      head.appendChild(brand)

      const headMain = makeNode('div', 'sp-head-main')
      head.appendChild(headMain)

      const title = makeNode('h2', 'sp-title')
      title.id = 'yqm-sp-title'
      title.textContent = PROMPT_TITLE
      headMain.appendChild(title)

      const desc = makeNode('p', 'sp-desc')
      desc.id = 'yqm-sp-desc'
      desc.textContent = PROMPT_DESC
      headMain.appendChild(desc)

      const closeBtn = makeNode('button', 'icon-btn sp-close')
      closeBtn.type = 'button'
      closeBtn.setAttribute('aria-label', '关闭保存提示')
      closeBtn.title = '关闭'
      closeBtn.appendChild(svgIcon('close', 14))
      head.appendChild(closeBtn)

      const body = makeNode('div', 'sp-body')
      card.appendChild(body)

      const site = candidate.site || candidate.domain
      const siteRow = makeNode('div', 'sp-site')
      body.appendChild(siteRow)

      const avatar = makeNode('span', 'sp-avatar')
      avatar.setAttribute('aria-hidden', 'true')
      avatar.textContent = firstChar(site)
      siteRow.appendChild(avatar)

      const siteInfo = makeNode('div', 'sp-site-info')
      siteRow.appendChild(siteInfo)

      const siteNameEl = makeNode('span', 'sp-site-name')
      siteNameEl.textContent = site
      siteInfo.appendChild(siteNameEl)

      const domainEl = makeNode('span', 'sp-site-domain')
      domainEl.textContent = candidate.domain
      siteInfo.appendChild(domainEl)

      const meta = makeNode('dl', 'sp-meta')
      body.appendChild(meta)

      const userRow = makeNode('div', 'sp-row')
      meta.appendChild(userRow)
      const userLabel = makeNode('dt')
      userLabel.textContent = '账号'
      userRow.appendChild(userLabel)
      const userNameEl = makeNode('dd', 'sp-username')
      userNameEl.textContent = candidate.username
      userRow.appendChild(userNameEl)

      const passRow = makeNode('div', 'sp-row')
      meta.appendChild(passRow)
      const passLabel = makeNode('dt')
      passLabel.textContent = '密码'
      passRow.appendChild(passLabel)
      /* 密码值绝不进入 DOM：这里永远只写入固定掩码。 */
      const passValueEl = makeNode('dd', 'sp-password')
      passValueEl.textContent = PASSWORD_MASK
      passRow.appendChild(passValueEl)

      const statusEl = makeNode('div', 'sp-status')
      statusEl.setAttribute('role', 'status')
      statusEl.setAttribute('aria-live', 'polite')
      statusEl.setAttribute('aria-atomic', 'true')
      card.appendChild(statusEl)

      const actions = makeNode('div', 'sp-actions')
      card.appendChild(actions)

      const laterBtn = makeNode('button', 'btn btn-secondary sp-later')
      laterBtn.type = 'button'
      laterBtn.textContent = '暂不'
      actions.appendChild(laterBtn)

      const saveBtn = makeNode('button', 'btn btn-primary sp-save')
      saveBtn.type = 'button'
      saveBtn.setAttribute('aria-busy', 'false')
      actions.appendChild(saveBtn)

      const spinner = makeNode('span', 'sp-spinner')
      spinner.setAttribute('aria-hidden', 'true')
      spinner.hidden = true
      saveBtn.appendChild(spinner)

      const saveLabel = makeNode('span', 'sp-save-label')
      saveLabel.textContent = '保存'
      saveBtn.appendChild(saveLabel)

      prompt = {
        key,
        domain: candidate.domain,
        candidate,
        host,
        card,
        statusEl,
        saveBtn,
        saveLabel,
        spinner,
        laterBtn,
        closeBtn,
        phase: 'idle',
        autoTimer: null,
        successTimer: null,
        pendingCleared: false,
      }

      closeBtn.addEventListener('click', () => {
        if (state.prompt === prompt) dismissPrompt()
      })
      laterBtn.addEventListener('click', () => {
        if (state.prompt === prompt) dismissPrompt()
      })
      saveBtn.addEventListener('click', () => {
        if (state.prompt !== prompt) return
        handleSave(prompt).catch(() => {
          if (state.prompt !== prompt) return
          prompt.phase = 'error'
          try {
            setSavingUi(prompt, false)
          } catch {
            /* 忽略 */
          }
          setStatus(prompt, DEFAULT_SAVE_ERROR, 'error')
          armAutoClose(prompt)
        })
      })

      document.documentElement.appendChild(host)
      state.prompt = prompt
      armAutoClose(prompt)
    } catch {
      /* 页面结构异常 / Shadow DOM 不可用时静默放弃；pending 保留给下一页面。 */
      try {
        if (prompt && state.prompt === prompt) {
          state.prompt = null
          clearPromptTimers(prompt)
        }
      } catch {
        /* 忽略 */
      }
      try {
        if (host && host.parentNode) host.remove()
      } catch {
        /* 忽略 */
      }
      try {
        if (candidate && typeof candidate.password === 'string') candidate.password = ''
      } catch {
        /* 忽略 */
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 保存操作                                                              */
  /* ------------------------------------------------------------------ */

  async function handleSave(prompt) {
    if (!prompt || state.prompt !== prompt) return
    if (prompt.phase === 'saving' || prompt.phase === 'success') return
    const key = prompt.key
    const candidate = prompt.candidate
    if (!candidate || typeof candidate.password !== 'string' || candidate.password === '') return

    const payload = {
      site: candidate.site,
      url: candidate.url,
      domain: candidate.domain,
      username: candidate.username,
      password: candidate.password,
    }

    prompt.phase = 'saving'
    clearPromptTimers(prompt)
    setSavingUi(prompt, true)

    const response = await sendBackground({ type: 'YQM_SAVE_PASSWORD', payload })

    /* 保存过程中提示被替换 / 页面卸载：不要改动当前 UI，也不要清空可能属于新提示的 pending。 */
    if (state.prompt !== prompt) {
      if (response && response.ok === true && typeof key === 'string' && key !== '') {
        state.handled.add(key)
      }
      return
    }

    if (response && response.ok === true) {
      prompt.phase = 'success'
      state.handled.add(key)
      sendClearPending(prompt)
      clearCandidateSecret(prompt)
      setSuccessUi(prompt)
      prompt.successTimer = window.setTimeout(() => {
        prompt.successTimer = null
        if (state.prompt === prompt) {
          disposePrompt(prompt, { clearPending: false, markHandled: false })
        }
      }, SAVE_SUCCESS_CLOSE_MS)
      return
    }

    /* 保存失败：保留 pending 与内存中的密码，允许重试；关闭 / 暂不 / 超时再清 pending。 */
    prompt.phase = 'error'
    setSavingUi(prompt, false)
    setStatus(prompt, failureMessage(response), 'error')
    armAutoClose(prompt)
  }

  /* ------------------------------------------------------------------ */
  /* 提交识别（全部 passive：只读取，不取消或拦截页面原有事件与提交行为） */
  /* ------------------------------------------------------------------ */

  function accessibleLabel(element) {
    if (!(element instanceof Element)) return ''
    const parts = []
    const add = (value) => {
      if (typeof value === 'string' && value !== '') parts.push(value)
    }
    try {
      add(element.getAttribute('aria-label'))
      add(element.getAttribute('title'))
      add(element.getAttribute('alt'))
    } catch {
      /* 忽略 */
    }
    if (element instanceof HTMLInputElement) add(element.value)
    else add(element.textContent)
    return normalizeWhitespace(parts.join(' ')).toLowerCase().slice(0, 100)
  }

  function isNegativeControl(control, label) {
    if (label !== '' && NEGATIVE_ACTION_RE.test(label)) return true
    const parts = []
    for (const name of ['aria-label', 'title', 'class', 'id', 'name']) {
      let value = ''
      try {
        value = control.getAttribute(name) || ''
      } catch {
        value = ''
      }
      if (value !== '') parts.push(value)
    }
    const hint = parts.join(' ').toLowerCase()
    if (hint !== '' && TOGGLE_CONTROL_RE.test(hint)) return true
    return false
  }

  function findClickControl(target) {
    if (!(target instanceof Element)) return null
    let control = null
    try {
      control = target.closest(
        'button, input[type="submit"], input[type="image"], input[type="button"], [role="button"]',
      )
    } catch {
      control = null
    }
    if (control) return control

    /* 自定义 div/span 按钮兜底：短文案像登录/注册/提交，且光标为手型。 */
    let interactive = null
    try {
      interactive = target.closest('a, label, select, textarea, input, summary, details')
    } catch {
      interactive = null
    }
    if (interactive) return null
    let node = target instanceof HTMLElement ? target : null
    let depth = 0
    while (node && node !== document.body && node !== document.documentElement && depth < MAX_CUSTOM_BUTTON_DEPTH) {
      const label = accessibleLabel(node)
      if (
        label !== '' &&
        label.length <= 60 &&
        AUTH_ACTION_RE.test(label) &&
        !NEGATIVE_ACTION_RE.test(label)
      ) {
        const style = safeGetComputedStyle(node)
        if (style && style.cursor === 'pointer') return node
      }
      node = node.parentElement
      depth += 1
    }
    return null
  }

  function shouldCaptureClick(control) {
    if (!(control instanceof Element)) return false
    const label = accessibleLabel(control)
    if (isNegativeControl(control, label)) return false

    const tag = control.tagName.toLowerCase()
    const isNativeButton = tag === 'button'
    const isInput = tag === 'input'
    let role = ''
    try {
      role = (control.getAttribute('role') || '').toLowerCase()
    } catch {
      role = ''
    }

    if (!isNativeButton && !isInput && role !== 'button') {
      /* findClickControl 兜底返回的自定义按钮 */
      return label !== '' && AUTH_ACTION_RE.test(label) && Boolean(resolvePasswordForControl(control))
    }

    let inputType = ''
    if (isInput) {
      try {
        inputType = String(control.type || '').toLowerCase()
      } catch {
        inputType = ''
      }
      if (inputType === 'reset') return false
      if (inputType !== 'submit' && inputType !== 'image' && inputType !== 'button') return false
    }

    let buttonType = ''
    if (isNativeButton) {
      try {
        buttonType = (control.getAttribute('type') || '').toLowerCase() || 'submit'
      } catch {
        buttonType = 'submit'
      }
      if (buttonType === 'reset') return false
    }

    const form = owningFormOfControl(control)
    const password = resolvePasswordForControl(control)
    if (!password) return false

    if (isInput) {
      if (inputType === 'submit' || inputType === 'image') return true
      return AUTH_ACTION_RE.test(label)
    }
    if (isNativeButton) {
      if (buttonType === 'submit') {
        if (form) return true
        return AUTH_ACTION_RE.test(label)
      }
      /* type=button 的登录按钮（常见于 SPA）：只认像提交的文案 */
      return AUTH_ACTION_RE.test(label)
    }
    /* role="button"：表单内的图标提交按钮也接受；表单外要求像提交的文案 */
    return AUTH_ACTION_RE.test(label) || Boolean(form)
  }

  function buildCandidateForHint(hint) {
    const passwordInput = resolvePasswordForHint(hint)
    if (!passwordInput) return null
    return buildCandidate(passwordInput)
  }

  function scheduleCapture(hint) {
    /* 事件发生时先取一份候选快照：SPA 可能在事件处理器里立刻清空输入框，
       延迟 0ms 后读不到时用快照兜底；读得到时仍优先使用延迟后的最新值。 */
    let snapshot = null
    try {
      snapshot = buildCandidateForHint(hint)
    } catch {
      snapshot = null
    }
    window.setTimeout(() => {
      runCapture(hint, snapshot).catch(() => {})
    }, CAPTURE_DELAY_MS)
  }

  async function runCapture(hint, snapshot) {
    let candidate = null
    try {
      candidate = buildCandidateForHint(hint)
    } catch {
      candidate = null
    }
    if (candidate) {
      if (snapshot && snapshot !== candidate) snapshot.password = ''
    } else {
      candidate = snapshot
    }
    if (!candidate) return
    const key = keyOf(candidate)

    if (state.handled.has(key)) return
    if (state.prompt && state.prompt.key === key) return

    const now = Date.now()
    const last = state.attempts.get(key)
    if (typeof last === 'number' && now - last < ATTEMPT_COOLDOWN_MS) return
    state.attempts.delete(key)
    state.attempts.set(key, now)
    while (state.attempts.size > MAX_ATTEMPTS) {
      const oldest = state.attempts.keys().next().value
      if (oldest === undefined) break
      state.attempts.delete(oldest)
    }

    await handleCandidate(candidate, key)
  }

  async function handleCandidate(candidate, key) {
    const domain = candidate.domain
    if (typeof domain !== 'string' || domain === '') return
    if (state.handled.has(key)) return

    const response = await sendBackground({ type: 'YQM_GET_AUTOFILL_DATA', domain })
    if (!isUsableAutofillResponse(response)) return
    const existing = findMatchingCredential(response.credentials, candidate.username, candidate.password)
    if (existing) {
      state.handled.add(key)
      touchExistingCredential(existing)
      return
    }
    if (state.handled.has(key)) return
    if (state.prompt && state.prompt.key === key) return

    const payload = {
      site: candidate.site,
      url: candidate.url,
      domain,
      username: candidate.username,
      password: candidate.password,
    }
    const staged = await sendBackground({ type: 'YQM_STAGE_PASSWORD', payload })
    if (!staged || staged.ok !== true) return
    if (state.handled.has(key)) {
      /* 暂存期间该凭据被处理过：仅在没有其他提示时清掉这次暂存，避免误清新提示的 pending。 */
      if (!state.prompt) sendClearForDomain(domain)
      return
    }
    /* 页面正在离开：保留 pending，由下一页面 take 后提示。 */
    if (state.pageHidden) return
    if (state.prompt && state.prompt.key === key) return
    showPrompt(candidate, key)
  }

  /* ------------------------------------------------------------------ */
  /* 页面加载时恢复待确认凭据                                               */
  /* ------------------------------------------------------------------ */

  async function restorePending() {
    if (state.pageHidden || state.prompt || restoringPending) return
    const domain = currentDomain()
    if (domain === '') return
    restoringPending = true
    try {
      const response = await sendBackground({ type: 'YQM_TAKE_PENDING_PASSWORD', domain })
      if (state.pageHidden) return
      if (!response || response.ok !== true || !response.payload || typeof response.payload !== 'object') {
        return
      }
      const candidate = candidateFromPending(response.payload, domain)
      if (!candidate) return
      const key = keyOf(candidate)
      if (state.handled.has(key)) return
      if (state.prompt) return

      const data = await sendBackground({ type: 'YQM_GET_AUTOFILL_DATA', domain })
      if (state.pageHidden) return
      if (!isUsableAutofillResponse(data)) {
        sendClearForDomain(domain)
        return
      }
      if (credentialsContain(data.credentials, candidate.username, candidate.password)) {
        state.handled.add(key)
        sendClearForDomain(domain)
        return
      }
      if (state.prompt || state.handled.has(key) || state.pageHidden) return
      showPrompt(candidate, key)
    } finally {
      restoringPending = false
    }
  }

  /* ------------------------------------------------------------------ */
  /* 页面事件                                                              */
  /* ------------------------------------------------------------------ */

  function onSubmit(event) {
    const form = event && event.target
    if (!(form instanceof HTMLFormElement)) return
    const passwords = visiblePasswordsInForm(form)
    if (!passwords.some((item) => typeof item.value === 'string' && item.value !== '')) return
    scheduleCapture({ kind: 'submit', form })
  }

  function onClick(event) {
    if (!event) return
    if (event.button !== undefined && event.button !== 0) return
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (state.prompt && state.prompt.host) {
      if (target === state.prompt.host) return
      try {
        if (typeof event.composedPath === 'function' && event.composedPath().includes(state.prompt.host)) return
      } catch {
        /* 忽略 */
      }
    }
    const control = findClickControl(target)
    if (!control) return
    if (!shouldCaptureClick(control)) return
    scheduleCapture({ kind: 'click', control })
  }

  function onKeyDown(event) {
    if (!event) return
    if (event.key === 'Escape' || event.key === 'Esc') {
      if (state.prompt && state.prompt.phase !== 'saving' && state.prompt.phase !== 'success') {
        dismissPrompt()
      }
      return
    }
    if (event.key !== 'Enter') return
    if (event.repeat === true) return
    if (event.isComposing === true || event.keyCode === 229) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const target = event.target
    if (!(target instanceof HTMLInputElement)) return
    if (isPasswordInput(target)) {
      if (!isUsableVisible(target)) return
      scheduleCapture({ kind: 'enter', input: target })
      return
    }
    if (!isAccountTextLike(target) || !isUsableVisible(target)) return
    if (!findPasswordForInput(target)) return
    scheduleCapture({ kind: 'enter', input: target })
  }

  /* 页面卸载：若尚未决定，不清 pending（让下一页面 take 后提示）；只清本地密码引用与定时器。 */
  function onBeforeUnload() {
    const prompt = state.prompt
    if (prompt) disposePrompt(prompt, { clearPending: false, markHandled: false })
  }

  function onPageHide() {
    state.pageHidden = true
    const prompt = state.prompt
    if (prompt) disposePrompt(prompt, { clearPending: false, markHandled: false })
  }

  function onPageShow(event) {
    if (!event || event.persisted !== true) return
    state.pageHidden = false
    window.setTimeout(() => {
      restorePending().catch(() => {})
    }, 0)
  }

  function isTopFrame() {
    try {
      return window.top === window
    } catch {
      return false
    }
  }

  function init() {
    if (!document.documentElement) return

    document.addEventListener('submit', onSubmit, { capture: true, passive: true })
    document.addEventListener('click', onClick, { capture: true, passive: true })
    document.addEventListener('keydown', onKeyDown, { capture: true, passive: true })
    window.addEventListener('beforeunload', onBeforeUnload, { passive: true })
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)

    /* 顶层 frame 立即 take；iframe 稍等，让同域顶层页面优先取到（后台取出即删除，不会重复提示）。 */
    const delay = isTopFrame() ? 0 : IFRAME_PENDING_DELAY_MS
    window.setTimeout(() => {
      restorePending().catch(() => {})
    }, delay)
  }

  init()
})()
