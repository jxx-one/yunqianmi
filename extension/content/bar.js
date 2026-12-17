(() => {
  'use strict'

  if (window.top !== window) return
  if (window.__yqmBarLoaded === true) return
  window.__yqmBarLoaded = true

  const BAR_HEIGHT = 34
  const REFRESH_INTERVAL_MS = 15_000
  const STYLE_PATHS = ['content/shared.css', 'content/bar.css']

  // 作为普通网页 content script 注入时 location.protocol 为 http/https；
  // 新标签页在 newtab.html 里以普通 <script src="content/bar.js"> 加载，协议为 chrome-extension:，
  // 同时 newtab.html 的 <html data-yqm-page="newtab"> 作为显式页面标记（便于识别与自检）。
  // 普通网页：displayMode=newtab 时不显示，bar/both 显示（保持原有行为）。
  // 扩展新标签页：displayMode=bar 时不显示（由 newtab.js 显示“仅页面顶部书签栏”提示），
  //               both/newtab 时显示紧凑书签栏。
  const IS_EXTENSION_PAGE =
    location.protocol === 'chrome-extension:' ||
    (document.documentElement && document.documentElement.getAttribute('data-yqm-page') === 'newtab')

  function showsBarInCurrentPage(settings) {
    if (!settings) return false
    if (IS_EXTENSION_PAGE) return settings.displayMode !== 'bar'
    return settings.displayMode !== 'newtab'
  }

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
    folder: [
      [
        'path',
        {
          d: 'M3.5 7.8a2 2 0 0 1 2-2h4.1l1.9 2.1h7a2 2 0 0 1 2 2v7.3a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.8Z',
        },
      ],
    ],
    globe: [
      ['circle', { cx: '12', cy: '12', r: '9' }],
      ['path', { d: 'M3 12h18' }],
      [
        'path',
        {
          d: 'M12 3c2.6 2.5 3.9 5.5 3.9 9s-1.3 6.5-3.9 9c-2.6-2.5-3.9-5.5-3.9-9S9.4 5.5 12 3Z',
        },
      ],
    ],
    link: [
      [
        'path',
        {
          d: 'M10.5 13.5a4 4 0 0 0 5.7 0l2.2-2.2a4 4 0 0 0-5.7-5.7L11.6 6.7',
        },
      ],
      [
        'path',
        {
          d: 'M13.5 10.5a4 4 0 0 0-5.7 0l-2.2 2.2a4 4 0 0 0 5.7 5.7l1.1-1.1',
        },
      ],
    ],
    bookmark: [
      ['path', { d: 'M7 4.5h10a1 1 0 0 1 1 1V20l-6-3.8L6 20V5.5a1 1 0 0 1 1-1Z' }],
    ],
    search: [
      ['circle', { cx: '11', cy: '11', r: '7' }],
      ['path', { d: 'M20 20l-3.2-3.2' }],
    ],
    close: [
      ['path', { d: 'M6 6l12 12' }],
      ['path', { d: 'M18 6L6 18' }],
    ],
    'chevron-down': [['polyline', { points: '6 9 12 15 18 9' }]],
    'chevron-up': [['polyline', { points: '6 15 12 9 18 15' }]],
    'chevron-right': [['polyline', { points: '9 6 15 12 9 18' }]],
    'chevron-left': [['polyline', { points: '15 6 9 12 15 18' }]],
    'arrow-left': [
      ['path', { d: 'M19 12H5' }],
      ['path', { d: 'M11 6l-6 6 6 6' }],
    ],
    alert: [
      ['path', { d: 'M12 4 21 19.5H3L12 4Z' }],
      ['path', { d: 'M12 9.5v4.2' }],
      ['path', { d: 'M12 16.4h.01' }],
    ],
    refresh: [
      ['path', { d: 'M20 4v5h-5' }],
      ['path', { d: 'M4 20v-5h5' }],
      ['path', { d: 'M5.8 8.5A7.4 7.4 0 0 1 18.8 6.3L20 9' }],
      ['path', { d: 'M18.2 15.5A7.4 7.4 0 0 1 5.2 17.7L4 15' }],
    ],
  }

  const SVG_NS = 'http://www.w3.org/2000/svg'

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

  function parseMark(value, fallback = '云') {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text === '') return fallback
    return Array.from(text)[0].toUpperCase()
  }

  function safeHttpUrl(value) {
    if (typeof value !== 'string') return ''
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
      return url.href
    } catch {
      return ''
    }
  }

  function linkHost(value) {
    try {
      return new URL(value).hostname
    } catch {
      return ''
    }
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

  function countLinks(nodes) {
    const stack = Array.isArray(nodes) ? [...nodes] : []
    const seen = new Set()
    let count = 0
    while (stack.length > 0) {
      const node = stack.pop()
      if (!node || typeof node !== 'object' || seen.has(node)) continue
      seen.add(node)
      if (node.kind === 'link') count += 1
      if (Array.isArray(node.children)) for (const child of node.children) stack.push(child)
    }
    return count
  }

  function filterTree(nodes, query) {
    const list = Array.isArray(nodes) ? nodes : []
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    if (needle === '') return { nodes: list, matches: 0 }
    let matches = 0
    const seen = new Set()
    const visit = (node) => {
      if (!node || typeof node !== 'object' || seen.has(node)) return null
      seen.add(node)
      if (node.kind === 'link') {
        const title = typeof node.title === 'string' ? node.title.toLowerCase() : ''
        const url = typeof node.url === 'string' ? node.url.toLowerCase() : ''
        if (title.includes(needle) || url.includes(needle)) {
          matches += 1
          return node
        }
        return null
      }
      const children = Array.isArray(node.children) ? node.children : []
      const kept = []
      for (const child of children) {
        const item = visit(child)
        if (item) kept.push(item)
      }
      const title = typeof node.title === 'string' ? node.title.toLowerCase() : ''
      if (title.includes(needle)) {
        matches += 1
        return { ...node, children }
      }
      if (kept.length > 0) return { ...node, children: kept }
      return null
    }
    const roots = []
    for (const node of list) {
      const item = visit(node)
      if (item) roots.push(item)
    }
    return { nodes: roots, matches }
  }

  function brandMark(size) {
    const mark = h('span', { className: 'brand-mark', attrs: { 'aria-hidden': 'true' } })
    mark.style.width = `${size}px`
    mark.style.height = `${size}px`
    mark.style.borderRadius = `${Math.max(5, Math.round(size * 0.28))}px`
    mark.append(svgIcon('shield', Math.round(size * 0.68)))
    return mark
  }

  const state = {
    loggedIn: false,
    settings: normalizeSettings(null),
    cloudTree: [],
    localTree: [],
    localError: '',
    collapsed: false,
    host: null,
    shadow: null,
    layer: null,
    bar: null,
    dropdown: null,
    panel: null,
    backdrop: null,
    barScroller: null,
    dataSignature: '',
    styleText: null,
    stylePromise: null,
    loadingPromise: null,
    pendingRefresh: false,
    pendingForce: false,
    timer: null,
    destroyed: false,
    offsetApplied: false,
    originalPaddingTop: '',
    originalPaddingPriority: '',
    shiftedTop: new Map(),
    topShiftTimer: null,
    topShiftObserver: null,
    uid: 0,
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

  function removeHost() {
    if (state.host) state.host.remove()
    state.host = null
    state.shadow = null
    state.layer = null
    state.bar = null
    state.dropdown = null
    state.panel = null
    state.backdrop = null
    state.barScroller = null
  }

  function removeBackdrop() {
    if (state.backdrop) state.backdrop.remove()
    state.backdrop = null
  }

  function removeBackdropIfIdle() {
    if (!state.dropdown && !state.panel) removeBackdrop()
  }

  /**
   * 下拉/面板打开时在页面上铺一层透明遮罩（位于书签栏与面板之下）：
   * 点击网页任何空白处都由遮罩自身的事件收起菜单，不依赖网页不会拦截事件。
   */
  function ensureBackdrop() {
    if (!state.layer || state.backdrop) return
    const backdrop = h('div', {
      className: 'bar-backdrop',
      attrs: { 'aria-hidden': 'true' },
    })
    const dismiss = () => closeTransient({ restoreFocus: false })
    backdrop.addEventListener('pointerdown', dismiss)
    backdrop.addEventListener('click', dismiss)
    state.layer.prepend(backdrop)
    state.backdrop = backdrop
  }

  function closeDropdown({ restoreFocus = false } = {}) {
    const dropdown = state.dropdown
    if (!dropdown) return
    if (dropdown.el) dropdown.el.remove()
    if (dropdown.triggerEl) {
      dropdown.triggerEl.setAttribute('aria-expanded', 'false')
      dropdown.triggerEl.removeAttribute('aria-controls')
    }
    state.dropdown = null
    removeBackdropIfIdle()
    if (restoreFocus && dropdown.triggerEl && dropdown.triggerEl.isConnected) {
      dropdown.triggerEl.focus({ preventScroll: true })
    }
  }

  function closePanel({ restoreFocus = false } = {}) {
    const panel = state.panel
    if (!panel) return
    if (panel.el) panel.el.remove()
    if (panel.triggerEl) {
      panel.triggerEl.setAttribute('aria-expanded', 'false')
      panel.triggerEl.removeAttribute('aria-controls')
    }
    state.panel = null
    removeBackdropIfIdle()
    if (restoreFocus && panel.triggerEl && panel.triggerEl.isConnected) {
      panel.triggerEl.focus({ preventScroll: true })
    }
  }

  function closeTransient({ restoreFocus = false } = {}) {
    const had = Boolean(state.dropdown || state.panel)
    closeDropdown({ restoreFocus })
    closePanel({ restoreFocus })
    return had
  }

  function applyPageOffset() {
    if (state.offsetApplied) return
    const root = document.documentElement
    if (!root) return
    state.originalPaddingTop = root.style.getPropertyValue('padding-top')
    state.originalPaddingPriority = root.style.getPropertyPriority('padding-top')
    const computed = window.getComputedStyle(root).paddingTop || '0px'
    root.style.setProperty('padding-top', `calc(${computed} + ${BAR_HEIGHT}px)`, 'important')
    // 站点自己的固定/吸顶元素（如云签密控制台的侧栏、顶栏）不会受 html padding 影响：
    // 提供类名与高度变量，让页面 CSS 可据此下移让位，避免书签栏遮挡页面顶部。
    root.classList.add('yqm-bar-offset')
    root.style.setProperty('--yqm-bar-height', `${BAR_HEIGHT}px`)
    state.offsetApplied = true
    scheduleTopShifts(0)
    startTopShiftWatcher()
  }

  function removePageOffset() {
    if (!state.offsetApplied) return
    stopTopShiftWatcher()
    restoreTopShifts()
    const root = document.documentElement
    if (root) {
      if (state.originalPaddingTop === '') root.style.removeProperty('padding-top')
      else {
        root.style.setProperty(
          'padding-top',
          state.originalPaddingTop,
          state.originalPaddingPriority,
        )
      }
      root.classList.remove('yqm-bar-offset')
      root.style.removeProperty('--yqm-bar-height')
    }
    state.offsetApplied = false
    state.originalPaddingTop = ''
    state.originalPaddingPriority = ''
  }

  /*
   * 通用让位：网页自己的 position: fixed / sticky 顶栏不会受 html padding-top 影响，
   * 仍会被书签栏盖住。这里检测会与书签栏重叠的固定/吸顶顶部元素，把它们临时下移 BAR_HEIGHT。
   * 云签密控制台自己有 yqm-bar-offset 样式（已下移，不会命中），第三方站点由这里兜底。
   */
  function hasTopShiftCandidateAncestor(el, all) {
    let parent = el.parentElement
    while (parent && parent !== document.body) {
      if (all.has(parent)) return true
      parent = parent.parentElement
    }
    return false
  }

  function insideScrollableAncestor(el) {
    let parent = el.parentElement
    while (parent && parent !== document.body && parent !== document.documentElement) {
      let style
      try {
        style = window.getComputedStyle(parent)
      } catch {
        style = null
      }
      if (style) {
        const overflowY = style.overflowY
        if (
          (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
          parent.scrollHeight > parent.clientHeight + 1
        ) {
          return true
        }
      }
      parent = parent.parentElement
    }
    return false
  }

  function restoreTopShifts() {
    if (state.topShiftTimer !== null) {
      window.clearTimeout(state.topShiftTimer)
      state.topShiftTimer = null
    }
    for (const record of state.shiftedTop.values()) {
      const el = record.el
      if (!el || !el.isConnected) continue
      try {
        if (el.style.getPropertyValue('top') !== record.applied) continue
        if (record.original === '') el.style.removeProperty('top')
        else el.style.setProperty('top', record.original, record.priority)
      } catch {
        // 页面移除节点/样式时忽略
      }
    }
    state.shiftedTop.clear()
  }

  function applyTopShifts() {
    if (!state.offsetApplied || IS_EXTENSION_PAGE || !document.body) return
    const barBottom = BAR_HEIGHT
    const viewportWidth = window.innerWidth || 1024
    const minWidth = Math.min(240, Math.max(80, viewportWidth * 0.15))
    const nodes = document.body.querySelectorAll('*')
    const candidates = []
    for (const el of nodes) {
      if (state.host && (el === state.host || state.host.contains(el))) continue
      if (state.shiftedTop.has(el)) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < minWidth || rect.height < 20) continue
      let style
      try {
        style = window.getComputedStyle(el)
      } catch {
        continue
      }
      if (style.position !== 'fixed' && style.position !== 'sticky') continue
      if (!style.top || style.top === 'auto') continue
      const topValue = Number.parseFloat(style.top)
      if (!Number.isFinite(topValue)) continue
      if (style.position === 'fixed') {
        // 只有当前确实压在书签栏区域的固定元素才需要整体下移
        if (rect.bottom <= 0 || rect.top >= barBottom) continue
      } else {
        // sticky 元素按 sticky top 偏移；已经处于书签栏下方的（含站点自己处理的）不重复移动
        if (topValue < 0 || topValue >= barBottom) continue
        if (insideScrollableAncestor(el)) continue
      }
      candidates.push({ el, topValue })
    }
    const all = new Set(candidates.map((item) => item.el))
    for (const { el, topValue } of candidates) {
      if (state.shiftedTop.has(el)) continue
      if (hasTopShiftCandidateAncestor(el, all)) continue
      const original = el.style.getPropertyValue('top')
      const priority = el.style.getPropertyPriority('top')
      const nextTop = Math.max(0, topValue) + barBottom
      const applied = `${nextTop}px`
      try {
        el.style.setProperty('top', applied, 'important')
        state.shiftedTop.set(el, { el, original, priority, applied })
      } catch {
        // 元素样式不可写时忽略
      }
    }
  }

  function scheduleTopShifts(delay = 250) {
    if (!state.offsetApplied || IS_EXTENSION_PAGE) return
    if (state.topShiftTimer !== null) window.clearTimeout(state.topShiftTimer)
    state.topShiftTimer = window.setTimeout(() => {
      state.topShiftTimer = null
      if (state.offsetApplied) applyTopShifts()
    }, delay)
  }

  function handleTopShiftResize() {
    scheduleTopShifts(250)
  }

  function startTopShiftWatcher() {
    if (IS_EXTENSION_PAGE) return
    if (typeof window.MutationObserver === 'function' && document.body && !state.topShiftObserver) {
      try {
        state.topShiftObserver = new window.MutationObserver(() => scheduleTopShifts(280))
        state.topShiftObserver.observe(document.body, { childList: true, subtree: true })
      } catch {
        state.topShiftObserver = null
      }
    }
    window.addEventListener('resize', handleTopShiftResize)
  }

  function stopTopShiftWatcher() {
    if (state.topShiftObserver) {
      try {
        state.topShiftObserver.disconnect()
      } catch {
        // 忽略
      }
      state.topShiftObserver = null
    }
    window.removeEventListener('resize', handleTopShiftResize)
  }

  function ensureHost() {
    if (state.host) return
    const host = document.createElement('div')
    host.id = 'yqm-bar-root'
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
        shadow.appendChild(link)
      }
    }

    const layer = document.createElement('div')
    layer.className = 'bar-layer'
    shadow.appendChild(layer)
    document.documentElement.appendChild(host)

    state.host = host
    state.shadow = shadow
    state.layer = layer
  }

  function removeUI() {
    closeTransient({ restoreFocus: false })
    removePageOffset()
    removeHost()
  }

  function setBarHiddenPreference(hidden) {
    try {
      const result = chrome.storage.local.set({ barHidden: hidden })
      if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch {
      // 存储不可用时本次折叠仍然生效
    }
  }

  function focusFirst(root, selector) {
    if (!root) return false
    const target = root.querySelector(selector)
    if (target) {
      target.focus({ preventScroll: true })
      return true
    }
    return false
  }

  function openConsoleFromPanel() {
    sendBackground({ type: 'YQM_OPEN_CONSOLE', path: '/' }).catch(() => {})
  }

  function emptyBlock({ icon, title, text, actionLabel, onAction }) {
    return h(
      'div',
      { className: 'empty-state' },
      h('span', { className: 'empty-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon(icon, 18)),
      h('strong', {}, title),
      h('p', {}, text),
      actionLabel && typeof onAction === 'function'
        ? h(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button' },
              on: { click: onAction },
            },
            actionLabel,
          )
        : null,
    )
  }

  function createPanelSection({ title, badge, nodes, scope, query, emptyTitle, emptyText, emptyAction }) {
    const section = h('section', { className: 'panel-section' })
    const result = query === '' ? { nodes, matches: 0 } : filterTree(nodes, query)
    const countText = query === ''
      ? `共 ${countLinks(nodes)} 个书签`
      : `找到 ${result.matches} 项`
    section.append(
      h(
        'div',
        { className: 'panel-section-head' },
        h('h3', { className: 'panel-section-title' }, title),
        badge ? h('span', { className: 'pill' }, badge) : null,
        h('span', { className: 'panel-section-count' }, countText),
      ),
    )
    if (result.nodes.length === 0) {
      section.append(
        emptyBlock({
          icon: query === '' ? 'folder' : 'search',
          title: emptyTitle,
          text: emptyText,
          actionLabel: emptyAction ? emptyAction.label : '',
          onAction: emptyAction ? emptyAction.onClick : null,
        }),
      )
      return section
    }
    section.append(createTreeView(result.nodes, scope, query))
    return section
  }

  function createTreeView(nodes, scope, query) {
    const fragment = document.createDocumentFragment()
    const visited = new Set()
    for (const node of nodes) {
      const item = createTreeItem(node, scope, query, 0, visited)
      if (item) fragment.appendChild(item)
    }
    return fragment
  }

  function createTreeItem(node, scope, query, depth, visited) {
    if (!node || typeof node !== 'object' || visited.has(node)) return null
    visited.add(node)

    if (node.kind === 'link') {
      const href = safeHttpUrl(node.url)
      const host = href === '' ? '' : linkHost(href)
      const title =
        typeof node.title === 'string' && node.title.trim() !== ''
          ? node.title
          : host || '未命名书签'
      if (href === '') {
        return h(
          'span',
          {
            className: 'tree-link is-disabled',
            attrs: { title: '该链接不是 http 或 https 地址，无法点击打开。' },
          },
          h('span', { className: 'tree-chevron', attrs: { 'aria-hidden': 'true' } }),
          svgIcon('link', 14),
          h('span', { className: 'tree-title' }, title),
          h('span', { className: 'tree-host' }, '不可点击'),
        )
      }
      return h(
        'a',
        {
          className: 'tree-link',
          attrs: {
            href,
            target: '_blank',
            rel: 'noopener noreferrer',
            title: `${title}\n${node.url || href}`,
          },
        },
        h('span', { className: 'tree-chevron', attrs: { 'aria-hidden': 'true' } }),
        svgIcon('globe', 14),
        h('span', { className: 'tree-title' }, title),
        h('span', { className: 'tree-host' }, host),
      )
    }

    const children = Array.isArray(node.children) ? node.children : []
    const details = h('details', { className: 'tree-folder' })
    const chevron = h(
      'span',
      { className: 'tree-chevron', attrs: { 'aria-hidden': 'true' } },
      svgIcon('chevron-right', 13),
    )
    const summary = h(
      'summary',
      { className: 'tree-folder-summary', attrs: { title: '展开或收起文件夹' } },
      chevron,
      svgIcon('folder', 14),
      h('span', { className: 'tree-title' }, node.title || '未命名文件夹'),
      h('span', { className: 'tree-count' }, String(countLinks(children))),
    )
    const body = h('div', { className: 'tree-folder-children' })
    let rendered = 0
    for (const child of children) {
      const item = createTreeItem(child, scope, query, depth + 1, visited)
      if (item) {
        body.append(item)
        rendered += 1
      }
    }
    if (rendered === 0) body.append(h('p', { className: 'tree-empty' }, '空文件夹'))
    details.open = query !== '' || depth === 0
    details.append(summary, body)
    return details
  }

  function renderPanelResults() {
    const panelState = state.panel
    if (!panelState || !panelState.resultsEl) return
    const resultsEl = panelState.resultsEl
    resultsEl.replaceChildren()

    if (panelState.mode === 'local') {
      const showLocal = state.settings.showLocalBookmarks
      if (!showLocal) {
        resultsEl.append(
          emptyBlock({
            icon: 'bookmark',
            title: '本地书签区已关闭',
            text: '可以在 Web 控制台的系统设置中打开「本地书签区」。',
          }),
        )
        return
      }
      if (state.localError !== '') {
        resultsEl.append(
          emptyBlock({
            icon: 'alert',
            title: '无法读取本地书签',
            text: state.localError,
          }),
        )
        return
      }
      if (state.localTree.length === 0) {
        resultsEl.append(
          emptyBlock({
            icon: 'folder',
            title: '这台 Chrome 里还没有本地书签',
            text: '在 Chrome 中添加书签后，它们会显示在这里（只读）。',
          }),
        )
        return
      }
      resultsEl.append(
        h(
          'p',
          { className: 'panel-note' },
          '来自这台 Chrome 的书签，仅展示与搜索；扩展不会修改它们。',
        ),
        createTreeView(state.localTree, 'local', ''),
      )
      return
    }

    const query = panelState.query.trim()
    // 未输入关键词时不铺开整棵云端/本地书签树：只显示简短引导，避免搜索面板被撑到整屏高。
    if (query === '') {
      resultsEl.append(createSearchGuide())
      return
    }

    resultsEl.append(
      createPanelSection({
        title: '云端书签',
        badge: '',
        nodes: state.cloudTree,
        scope: 'cloud',
        query,
        emptyTitle: '没有找到匹配的云端书签',
        emptyText: '换个关键词试试，支持搜索书签标题和链接地址。',
        emptyAction: null,
      }),
    )

    if (state.settings.showLocalBookmarks) {
      if (state.localError !== '') {
        resultsEl.append(
          h(
            'section',
            { className: 'panel-section' },
            h(
              'div',
              { className: 'panel-section-head' },
              h('h3', { className: 'panel-section-title' }, '本地书签'),
              h('span', { className: 'pill' }, '只读'),
            ),
            emptyBlock({ icon: 'alert', title: '无法读取本地书签', text: state.localError }),
          ),
        )
      } else {
        resultsEl.append(
          createPanelSection({
            title: '本地书签',
            badge: '只读',
            nodes: state.localTree,
            scope: 'local',
            query,
            emptyTitle: '没有找到匹配的本地书签',
            emptyText: '换个关键词试试，只会搜索本地书签的标题和链接地址。',
          }),
        )
      }
    }
  }

  /** 搜索面板未输入关键词时的默认引导（不是整树列表，面板保持固定合理高度）。 */
  function createSearchGuide() {
    const withLocal = Boolean(state.settings && state.settings.showLocalBookmarks)
    return h(
      'div',
      { className: 'search-guide' },
      h(
        'span',
        { className: 'search-guide-icon', attrs: { 'aria-hidden': 'true' } },
        svgIcon('search', 20),
      ),
      h(
        'strong',
        { className: 'search-guide-title' },
        withLocal ? '输入关键词，同时搜索云端与本机书签' : '输入关键词搜索云端书签',
      ),
      h(
        'p',
        { className: 'search-guide-text' },
        withLocal
          ? '支持搜索书签标题和链接地址；云端与本地分区显示，本地书签只读。'
          : '支持搜索书签标题和链接地址。',
      ),
    )
  }

  function renderPanel({ focus = false } = {}) {
    const panelState = state.panel
    if (!panelState || !state.layer) return
    const mode = panelState.mode
    const title = mode === 'search' ? '搜索书签' : '本地书签'
    const panelId = `yqm-panel-${++state.uid}`
    const panel = h('div', {
      className: `panel panel-mode-${mode}`,
      attrs: {
        id: panelId,
        role: 'dialog',
        'aria-label': mode === 'search' ? '搜索书签' : '本地书签（只读）',
      },
    })

    const closeButton = h(
      'button',
      {
        className: 'icon-btn panel-close',
        attrs: { type: 'button', 'aria-label': '关闭书签面板', title: '关闭' },
        on: { click: () => closePanel({ restoreFocus: true }) },
      },
      svgIcon('close', 15),
    )

    const head = h(
      'div',
      { className: 'panel-head' },
      h(
        'div',
        { className: 'panel-heading' },
        h(
          'span',
          { className: 'panel-head-icon', attrs: { 'aria-hidden': 'true' } },
          svgIcon(mode === 'search' ? 'search' : 'bookmark', 16),
        ),
        h('strong', { className: 'panel-title' }, title),
        mode === 'local' ? h('span', { className: 'pill' }, '只读') : null,
      ),
      closeButton,
    )
    panel.append(head)

    let inputEl = null
    if (mode === 'search') {
      inputEl = h('input', {
        className: 'panel-input',
        attrs: {
          type: 'search',
          placeholder: '搜索本地与云端书签…',
          'aria-label': '搜索书签',
          autocomplete: 'off',
          spellcheck: 'false',
        },
      })
      inputEl.value = panelState.query
      inputEl.addEventListener('input', () => {
        if (!state.panel || state.panel.inputEl !== inputEl) return
        state.panel.query = inputEl.value
        renderPanelResults()
      })
      panel.append(
        h(
          'div',
          { className: 'panel-search' },
          h('span', { className: 'panel-search-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('search', 15)),
          inputEl,
        ),
      )
    }

    const resultsEl = h('div', { className: 'panel-results' })
    panel.append(resultsEl)

    panelState.el = panel
    panelState.inputEl = inputEl
    panelState.resultsEl = resultsEl
    panelState.triggerEl.setAttribute('aria-controls', panelId)
    panelState.triggerEl.setAttribute('aria-expanded', 'true')

    if (panelState.oldEl) panelState.oldEl.remove()
    state.layer.append(panel)
    panelState.oldEl = panel
    renderPanelResults()

    if (focus) {
      if (mode === 'search' && inputEl) inputEl.focus({ preventScroll: true })
      else if (!focusFirst(resultsEl, 'summary, a[href], button:not([disabled])')) {
        closeButton.focus({ preventScroll: true })
      }
    }
  }

  function togglePanel(mode, triggerEl) {
    if (state.panel && state.panel.mode === mode) {
      closePanel({ restoreFocus: true })
      return
    }
    if (!state.layer) return
    closeTransient({ restoreFocus: false })
    state.panel = {
      mode,
      triggerEl,
      query: '',
      el: null,
      oldEl: null,
      inputEl: null,
      resultsEl: null,
    }
    triggerEl.setAttribute('aria-expanded', 'true')
    ensureBackdrop()
    renderPanel({ focus: true })
  }

  function closeAfterNavigation(dropdownState) {
    window.setTimeout(() => {
      if (state.dropdown === dropdownState) closeDropdown({ restoreFocus: false })
    }, 0)
  }

  function positionDropdown(dropdown, trigger) {
    if (!dropdown || !trigger || !trigger.isConnected) return
    const rect = trigger.getBoundingClientRect()
    const margin = 8
    const gap = 6
    const width = dropdown.offsetWidth
    const height = dropdown.offsetHeight
    let left = rect.left
    let top = rect.bottom + gap
    if (width > 0) left = Math.min(Math.max(left, margin), Math.max(margin, window.innerWidth - width - margin))
    if (height > 0 && top + height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - height - margin)
    }
    dropdown.style.left = `${Math.round(left)}px`
    dropdown.style.top = `${Math.round(top)}px`
  }

  function renderDropdown({ focus = false } = {}) {
    const dropdownState = state.dropdown
    if (!dropdownState || !state.layer) return
    const path = dropdownState.path
    const current = path[path.length - 1]
    if (!current) {
      closeDropdown({ restoreFocus: false })
      return
    }
    if (dropdownState.el) dropdownState.el.remove()

    const dropdownId = `yqm-dropdown-${++state.uid}`
    const dropdown = h('div', {
      className: 'dropdown',
      attrs: {
        id: dropdownId,
        role: 'dialog',
        'aria-label': `文件夹：${current.title || '未命名文件夹'}`,
      },
    })

    const backButton =
      path.length > 1
        ? h(
            'button',
            {
              className: 'icon-btn dropdown-back',
              attrs: { type: 'button', 'aria-label': '返回上一级', title: '返回上一级' },
              on: {
                click: () => {
                  path.pop()
                  renderDropdown({ focus: true })
                },
              },
            },
            svgIcon('arrow-left', 15),
          )
        : null

    const closeButton = h(
      'button',
      {
        className: 'icon-btn dropdown-close',
        attrs: { type: 'button', 'aria-label': '关闭文件夹', title: '关闭' },
        on: { click: () => closeDropdown({ restoreFocus: true }) },
      },
      svgIcon('close', 15),
    )

    const head = h(
      'div',
      { className: 'dropdown-head' },
      backButton,
      h(
        'div',
        { className: 'dropdown-titles' },
        h('strong', { className: 'dropdown-title' }, current.title || '未命名文件夹'),
        path.length > 1
          ? h(
              'span',
              { className: 'dropdown-path' },
              path.map((node) => node.title || '未命名文件夹').join(' / '),
            )
          : null,
      ),
      closeButton,
    )

    const body = h('div', { className: 'dropdown-body' })
    const entries = Array.isArray(current.children) ? current.children : []
    if (entries.length === 0) {
      body.append(
        h(
          'div',
          { className: 'dropdown-empty' },
          h('span', { className: 'dropdown-empty-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('folder', 20)),
          h('span', {}, '这个文件夹还是空的'),
        ),
      )
    }

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.kind === 'folder') {
        body.append(
          h(
            'button',
            {
              className: 'dropdown-item',
              attrs: { type: 'button', title: entry.title || '未命名文件夹' },
              on: {
                click: () => {
                  path.push(entry)
                  renderDropdown({ focus: true })
                },
              },
            },
            h('span', { className: 'dropdown-item-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('folder', 15)),
            h('span', { className: 'dropdown-item-title' }, entry.title || '未命名文件夹'),
            h('span', { className: 'dropdown-item-arrow', attrs: { 'aria-hidden': 'true' } }, svgIcon('chevron-right', 14)),
          ),
        )
        continue
      }

      const href = safeHttpUrl(entry.url)
      const host = href === '' ? '' : linkHost(href)
      const title =
        typeof entry.title === 'string' && entry.title.trim() !== ''
          ? entry.title
          : host || '未命名书签'
      if (href === '') {
        body.append(
          h(
            'span',
            {
              className: 'dropdown-item is-disabled',
              attrs: { title: '该链接不是 http 或 https 地址，无法打开。' },
            },
            h('span', { className: 'dropdown-item-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('link', 15)),
            h('span', { className: 'dropdown-item-title' }, title),
            h('span', { className: 'dropdown-item-host' }, '不可点击'),
          ),
        )
      } else {
        body.append(
          h(
            'a',
            {
              className: 'dropdown-item',
              attrs: {
                href,
                target: '_blank',
                rel: 'noopener noreferrer',
                title: `${title}\n${entry.url || href}`,
              },
              on: { click: () => closeAfterNavigation(dropdownState) },
            },
            h('span', { className: 'dropdown-item-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('globe', 15)),
            h(
              'span',
              { className: 'dropdown-item-text' },
              h('span', { className: 'dropdown-item-title' }, title),
              h('span', { className: 'dropdown-item-host' }, host),
            ),
          ),
        )
      }
    }

    dropdown.append(head, body)
    state.layer.append(dropdown)
    dropdownState.el = dropdown
    if (dropdownState.triggerEl) {
      dropdownState.triggerEl.setAttribute('aria-controls', dropdownId)
      dropdownState.triggerEl.setAttribute('aria-expanded', 'true')
    }
    positionDropdown(dropdown, dropdownState.triggerEl)
    if (focus) {
      if (!focusFirst(body, 'a[href], button:not([disabled])')) {
        closeButton.focus({ preventScroll: true })
      }
    }
  }

  function openDropdown(node, triggerEl) {
    if (state.dropdown && state.dropdown.triggerEl === triggerEl) {
      closeDropdown({ restoreFocus: false })
      return
    }
    closeTransient({ restoreFocus: false })
    if (!state.layer) return
    state.dropdown = {
      path: [node],
      triggerEl,
      el: null,
    }
    triggerEl.setAttribute('aria-expanded', 'true')
    ensureBackdrop()
    renderDropdown({ focus: true })
  }

  function collapseBar() {
    state.collapsed = true
    setBarHiddenPreference(true)
    if (state.host) {
      closeTransient({ restoreFocus: false })
      renderCollapsed()
      removePageOffset()
      const handle = state.layer ? state.layer.querySelector('.yqm-handle') : null
      if (handle) handle.focus({ preventScroll: true })
    }
  }

  function expandBar() {
    state.collapsed = false
    setBarHiddenPreference(false)
    if (!state.loggedIn || !showsBarInCurrentPage(state.settings)) return
    if (state.host) {
      renderBar()
      applyPageOffset()
      const first = state.bar ? state.bar.querySelector('a[href], button:not([disabled])') : null
      if (first) first.focus({ preventScroll: true })
    }
  }

  function renderCollapsed() {
    if (!state.layer) return
    state.layer.replaceChildren()
    const handle = h(
      'button',
      {
        className: 'yqm-handle',
        attrs: { type: 'button', 'aria-label': '展开云签密书签栏', title: '展开书签栏' },
        on: { click: expandBar },
      },
      svgIcon('bookmark', 15),
    )
    state.layer.append(handle)
    state.bar = null
  }

  /**
   * 顶部书签条横向溢出支持：左右滚动按钮 + 滚轮横向滚动 + 键盘聚焦自动滚入视野。
   * 云端顶层节点很多时不再被直接截断，后面的书签也能滚动查看。
   */
  function setupBarScroller(items) {
    const wrap = h('div', { className: 'bar-items-wrap' })
    const leftButton = h(
      'button',
      {
        className: 'bar-scroll bar-scroll-left',
        attrs: { type: 'button', 'aria-label': '向左滚动书签', title: '向左滚动书签' },
      },
      svgIcon('chevron-left', 14),
    )
    const rightButton = h(
      'button',
      {
        className: 'bar-scroll bar-scroll-right',
        attrs: { type: 'button', 'aria-label': '向右滚动书签', title: '向右滚动书签' },
      },
      svgIcon('chevron-right', 14),
    )
    leftButton.hidden = true
    rightButton.hidden = true
    wrap.append(leftButton, items, rightButton)

    let frame = 0
    const update = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (!items.isConnected) return
        const max = Math.max(0, items.scrollWidth - items.clientWidth)
        const canLeft = items.scrollLeft > 1
        const canRight = max > 1 && items.scrollLeft < max - 1
        leftButton.hidden = !canLeft
        rightButton.hidden = !canRight
        wrap.classList.toggle('is-overflow', max > 1)
      })
    }

    const scrollByPage = (direction) => {
      const amount = Math.max(120, Math.round(items.clientWidth * 0.72)) * direction
      if (typeof items.scrollBy === 'function') {
        items.scrollBy({ left: amount, behavior: 'smooth' })
      } else {
        items.scrollLeft += amount
      }
      update()
    }
    leftButton.addEventListener('click', () => scrollByPage(-1))
    rightButton.addEventListener('click', () => scrollByPage(1))
    items.addEventListener('scroll', update, { passive: true })

    // 鼠标滚轮默认只纵向滚动页面：在书签条上转换为横向滚动，滚到边缘时把滚轮还给页面。
    items.addEventListener(
      'wheel',
      (event) => {
        const max = items.scrollWidth - items.clientWidth
        if (max <= 1) return
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? items.clientWidth : 1
        const raw = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
        const delta = raw * unit
        if (delta === 0) return
        const next = Math.max(0, Math.min(max, items.scrollLeft + delta))
        if (next === items.scrollLeft) return
        event.preventDefault()
        items.scrollLeft = next
      },
      { passive: false },
    )

    items.addEventListener('focusin', (event) => {
      const target = event.target
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        update()
      }
    })

    state.barScroller = { items, wrap, update }
    update()
    window.setTimeout(update, 120)
    return wrap
  }

  function renderBar() {
    if (!state.layer) return
    closeTransient({ restoreFocus: false })
    state.layer.replaceChildren()
    state.bar = null
    state.barScroller = null

    const bar = h('div', {
      className: 'bar',
      attrs: { role: 'navigation', 'aria-label': '云签密书签栏' },
    })

    const brand = h(
      'span',
      { className: 'bar-brand' },
      brandMark(20),
      h('span', { className: 'bar-brand-name' }, '云签密'),
    )

    const items = h('div', { className: 'bar-items' })
    if (state.cloudTree.length === 0) {
      items.append(h('span', { className: 'bar-hint' }, '云端暂无书签'))
    }

    for (const node of state.cloudTree) {
      if (!node || typeof node !== 'object') continue
      if (node.kind === 'folder') {
        const folderButton = h(
          'button',
          {
            className: 'bar-item bar-folder',
            attrs: {
              type: 'button',
              'aria-haspopup': 'dialog',
              'aria-expanded': 'false',
              title: node.title || '未命名文件夹',
            },
          },
          h('span', { className: 'bar-item-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('folder', 14)),
          h('span', { className: 'bar-item-label' }, node.title || '未命名文件夹'),
          h('span', { className: 'bar-item-chevron', attrs: { 'aria-hidden': 'true' } }, svgIcon('chevron-down', 12)),
        )
        folderButton.addEventListener('click', () => openDropdown(node, folderButton))
        items.append(folderButton)
        continue
      }

      if (node.kind !== 'link') continue
      const href = safeHttpUrl(node.url)
      const host = href === '' ? '' : linkHost(href)
      const title =
        typeof node.title === 'string' && node.title.trim() !== ''
          ? node.title
          : host || '未命名书签'
      if (href === '') {
        items.append(
          h(
            'span',
            {
              className: 'bar-item is-disabled',
              attrs: { title: '该链接不是 http 或 https 地址，无法打开。' },
            },
            h('span', { className: 'bar-item-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('link', 14)),
            h('span', { className: 'bar-item-label' }, title),
          ),
        )
      } else {
        items.append(
          h(
            'a',
            {
              className: 'bar-item bar-link',
              attrs: {
                href,
                target: '_blank',
                rel: 'noopener noreferrer',
                title: `${title}\n${node.url || href}`,
              },
              on: { click: () => closeTransient({ restoreFocus: false }) },
            },
            h('span', { className: 'bar-item-icon', attrs: { 'aria-hidden': 'true' } }, svgIcon('globe', 14)),
            h('span', { className: 'bar-item-label' }, title),
          ),
        )
      }
    }

    const actions = h('div', { className: 'bar-actions' })

    if (state.settings.showLocalBookmarks) {
      const localButton = h(
        'button',
        {
          className: 'bar-action',
          attrs: {
            type: 'button',
            'aria-haspopup': 'dialog',
            'aria-expanded': 'false',
            'aria-label': '本地书签 · 只读',
            title: '本地书签 · 只读',
          },
        },
        svgIcon('bookmark', 14),
        h('span', { className: 'bar-action-label' }, '本地书签'),
      )
      localButton.addEventListener('click', () => togglePanel('local', localButton))
      actions.append(localButton)
    }

    const searchButton = h(
      'button',
      {
        className: 'bar-action',
        attrs: {
          type: 'button',
          'aria-haspopup': 'dialog',
          'aria-expanded': 'false',
          title: '搜索书签',
        },
      },
      svgIcon('search', 14),
      h('span', { className: 'bar-action-label' }, '搜索'),
    )
    searchButton.addEventListener('click', () => togglePanel('search', searchButton))
    actions.append(searchButton)

    const collapseButton = h(
      'button',
      {
        className: 'bar-action bar-collapse',
        attrs: { type: 'button', 'aria-label': '折叠书签栏', title: '折叠书签栏' },
        on: { click: collapseBar },
      },
      svgIcon('chevron-up', 14),
    )
    actions.append(collapseButton)

    bar.append(brand, setupBarScroller(items), actions)
    state.layer.append(bar)
    state.bar = bar
  }

  function applyUI() {
    if (!state.loggedIn || !showsBarInCurrentPage(state.settings) || !state.layer) {
      if (!state.loggedIn || !showsBarInCurrentPage(state.settings)) removeUI()
      return
    }
    if (state.collapsed) {
      closeTransient({ restoreFocus: false })
      renderCollapsed()
      removePageOffset()
    } else {
      renderBar()
      applyPageOffset()
    }
  }

  function makeSignature() {
    return JSON.stringify({
      settings: state.settings,
      cloudTree: state.cloudTree,
      localTree: state.settings.showLocalBookmarks ? state.localTree : [],
      localError: state.settings.showLocalBookmarks ? state.localError : '',
    })
  }

  async function loadOnce(force) {
    let response
    try {
      response = await sendBackground({
        type: 'YQM_GET_BAR_DATA',
        force: Boolean(force),
        surface: IS_EXTENSION_PAGE ? 'newtab' : 'web',
      })
    } catch (error) {
      if (isContextInvalid(error)) destroy()
      return
    }
    if (state.destroyed) return

    if (!response || response.ok !== true) {
      if (response && response.unauthorized) {
        state.loggedIn = false
        state.cloudTree = []
        state.localTree = []
        state.localError = ''
        state.dataSignature = ''
        removeUI()
      }
      return
    }

    if (!response.loggedIn) {
      state.loggedIn = false
      state.cloudTree = []
      state.localTree = []
      state.localError = ''
      state.dataSignature = ''
      removeUI()
      return
    }

    state.loggedIn = true
    state.settings = normalizeSettings(response.settings)

    if (!showsBarInCurrentPage(state.settings)) {
      state.cloudTree = []
      state.localTree = []
      state.localError = ''
      state.dataSignature = ''
      removeUI()
      return
    }

    const cloudTree = Array.isArray(response.cloudTree) ? response.cloudTree : []
    const localTree = Array.isArray(response.localTree) ? response.localTree : []
    const localError = typeof response.localError === 'string' ? response.localError : ''
    const signature = JSON.stringify({
      settings: state.settings,
      cloudTree,
      localTree: state.settings.showLocalBookmarks ? localTree : [],
      localError: state.settings.showLocalBookmarks ? localError : '',
    })

    if (signature === state.dataSignature && state.host) return

    state.cloudTree = cloudTree
    state.localTree = localTree
    state.localError = localError
    state.dataSignature = signature

    ensureHost()
    applyUI()
  }

  function refreshData(force = false) {
    if (state.destroyed) return Promise.resolve()
    if (state.loadingPromise) {
      state.pendingRefresh = true
      state.pendingForce = state.pendingForce || force
      return state.loadingPromise
    }
    state.loadingPromise = loadOnce(force).finally(() => {
      state.loadingPromise = null
      if (!state.destroyed && state.pendingRefresh) {
        const nextForce = state.pendingForce
        state.pendingRefresh = false
        state.pendingForce = false
        refreshData(nextForce)
      }
    })
    return state.loadingPromise
  }

  function handleOutsidePointer(event) {
    if (!state.host || (!state.dropdown && !state.panel)) return
    // 监听挂在 window 捕获阶段，避免部分网站先在 document 捕获阶段 stopImmediatePropagation 导致收不到事件。
    const path = typeof event.composedPath === 'function' ? event.composedPath() : []
    if (path.includes(state.host)) return
    if (event.target === state.host) return
    closeTransient({ restoreFocus: false })
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape') return
    if (state.dropdown || state.panel) {
      event.preventDefault()
      event.stopPropagation()
      closeTransient({ restoreFocus: true })
    }
  }

  function onViewportChange(event) {
    if (state.barScroller) state.barScroller.update()
    if (!state.host) return
    const path =
      event && typeof event.composedPath === 'function' ? event.composedPath() : []
    if (path.includes(state.host)) return
    if (state.dropdown || state.panel) closeTransient({ restoreFocus: false })
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local' || !changes || state.destroyed) return

    if (Object.prototype.hasOwnProperty.call(changes, 'barHidden')) {
      const next = changes.barHidden.newValue === true
      if (next !== state.collapsed) {
        state.collapsed = next
        if (state.host) {
          if (next) {
            closeTransient({ restoreFocus: false })
            renderCollapsed()
            removePageOffset()
          } else {
            renderBar()
            applyPageOffset()
          }
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(changes, 'extToken')) {
      const next = changes.extToken.newValue
      const hasToken = typeof next === 'string' && next !== ''
      if (!hasToken) {
        state.loggedIn = false
        state.cloudTree = []
        state.localTree = []
        state.localError = ''
        state.dataSignature = ''
        removeUI()
      } else {
        refreshData(true)
      }
    }

    if (Object.prototype.hasOwnProperty.call(changes, 'apiBase')) refreshData(true)
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') refreshData(false)
  }

  function destroy() {
    if (state.destroyed) return
    state.destroyed = true
    if (state.timer !== null) window.clearInterval(state.timer)
    state.timer = null
    removeUI()
    window.removeEventListener('pointerdown', handleOutsidePointer, true)
    window.removeEventListener('mousedown', handleOutsidePointer, true)
    window.removeEventListener('click', handleOutsidePointer, true)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('scroll', onViewportChange, true)
    window.removeEventListener('resize', onViewportChange)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    try {
      chrome.storage.onChanged.removeListener(onStorageChanged)
    } catch {
      // 扩展上下文失效时忽略
    }
  }

  async function init() {
    if (!document.documentElement) return
    try {
      const stored = await chrome.storage.local.get('barHidden')
      state.collapsed = stored.barHidden === true
    } catch {
      state.collapsed = false
    }

    window.addEventListener('pointerdown', handleOutsidePointer, true)
    window.addEventListener('mousedown', handleOutsidePointer, true)
    window.addEventListener('click', handleOutsidePointer, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onViewportChange, true)
    window.addEventListener('resize', onViewportChange)
    document.addEventListener('visibilitychange', onVisibilityChange)
    chrome.storage.onChanged.addListener(onStorageChanged)

    try {
      state.styleText = await loadStyleText()
    } catch {
      state.styleText = null
    }

    await refreshData(false)
    if (state.destroyed) return
    state.timer = window.setInterval(() => {
      if (!state.destroyed && document.visibilityState === 'visible') refreshData(false)
    }, REFRESH_INTERVAL_MS)
  }

  init().catch(() => {})
})()
