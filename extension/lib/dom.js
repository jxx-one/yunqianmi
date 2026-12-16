const SVG_NS = 'http://www.w3.org/2000/svg'

const ICONS = {
  shield: [
    ['path', { d: 'M12 3.1 19 6v5.2c0 4.3-2.7 7.5-7 9.5-4.3-2-7-5.2-7-9.5V6l7-2.9Z' }],
    [
      'path',
      {
        d: 'M8.6 12.2c1.1 0 1.8 2.1 2.8 2.1 1.1 0 1.5-3.8 3-3.8.8 0 1.2 1.3 1.4 2.4',
      },
    ],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['path', { d: 'M20 20l-3.2-3.2' }],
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
  refresh: [
    ['path', { d: 'M20 4v5h-5' }],
    ['path', { d: 'M4 20v-5h5' }],
    ['path', { d: 'M5.8 8.5A7.4 7.4 0 0 1 18.8 6.3L20 9' }],
    ['path', { d: 'M18.2 15.5A7.4 7.4 0 0 1 5.2 17.7L4 15' }],
  ],
  external: [
    ['path', { d: 'M14 5h5v5' }],
    ['path', { d: 'M19 5l-8 8' }],
    ['path', { d: 'M18 13v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4' }],
  ],
  logout: [
    ['path', { d: 'M9.5 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3.5' }],
    ['path', { d: 'M15 8l4 4-4 4' }],
    ['path', { d: 'M19 12H9' }],
  ],
  user: [
    ['circle', { cx: '12', cy: '8', r: '3.3' }],
    ['path', { d: 'M5 20c.3-3.4 3.2-6 7-6s6.7 2.6 7 6' }],
  ],
  close: [
    ['path', { d: 'M6 6l12 12' }],
    ['path', { d: 'M18 6L6 18' }],
  ],
  'chevron-down': [['polyline', { points: '6 9 12 15 18 9' }]],
  'chevron-right': [['polyline', { points: '9 6 15 12 9 18' }]],
  'chevron-left': [['polyline', { points: '15 6 9 12 15 18' }]],
  'arrow-left': [
    ['path', { d: 'M19 12H5' }],
    ['path', { d: 'M11 6l-6 6 6 6' }],
  ],
  check: [['polyline', { points: '5 12.5 10 17.5 19.5 7' }]],
  copy: [
    ['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }],
    ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }],
  ],
  lock: [
    ['rect', { x: '5', y: '10.5', width: '14', height: '9.5', rx: '2' }],
    ['path', { d: 'M8 10.5V8a4 4 0 0 1 8 0v2.5' }],
  ],
  settings: [
    ['path', { d: 'M4 7h8' }],
    ['path', { d: 'M16 7h4' }],
    ['circle', { cx: '14', cy: '7', r: '2' }],
    ['path', { d: 'M4 17h4' }],
    ['path', { d: 'M12 17h8' }],
    ['circle', { cx: '10', cy: '17', r: '2' }],
  ],
  bookmark: [['path', { d: 'M7 4.5h10a1 1 0 0 1 1 1V20l-6-3.8L6 20V5.5a1 1 0 0 1 1-1Z' }]],
  alert: [
    ['path', { d: 'M12 4 21 19.5H3L12 4Z' }],
    ['path', { d: 'M12 9.5v4.2' }],
    ['path', { d: 'M12 16.4h.01' }],
  ],
  info: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 11v5' }],
    ['path', { d: 'M12 7.6h.01' }],
  ],
  clock: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 7v5.2l3.2 1.9' }],
  ],
  key: [
    ['circle', { cx: '8', cy: '15.5', r: '4' }],
    ['path', { d: 'M11 12.5l8.5-8.5' }],
    ['path', { d: 'M16 5.5l3 3' }],
    ['path', { d: 'M13.5 8l2.3 2.3' }],
  ],
  code: [
    ['polyline', { points: '8 7 3.5 12 8 17' }],
    ['polyline', { points: '16 7 20.5 12 16 17' }],
    ['path', { d: 'M13.5 5l-3 14' }],
  ],
}

export function icon(name, size = 18) {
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

  const shape = ICONS[name]
  if (shape) {
    for (const [tag, attrs] of shape) {
      const node = document.createElementNS(SVG_NS, tag)
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
      svg.appendChild(node)
    }
  }
  return svg
}

export function el(tag, options = {}, ...children) {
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
  append(node, children)
  return node
}

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
}

export function replaceChildren(node, ...children) {
  node.replaceChildren()
  append(node, children)
}

export function brandMark(size = 32) {
  const mark = el('span', { className: 'brand-mark', attrs: { 'aria-hidden': 'true' } })
  mark.style.width = `${size}px`
  mark.style.height = `${size}px`
  mark.style.borderRadius = `${Math.round(size * 0.28)}px`
  mark.append(icon('shield', Math.round(size * 0.68)))
  return mark
}

export function initials(value, fallback = '云') {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return fallback
  return Array.from(text)[0].toUpperCase()
}

export function formatDateTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date)
  } catch {
    return date.toLocaleString()
  }
}
