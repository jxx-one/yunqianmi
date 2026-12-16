export function normalizeDomain(value) {
  if (typeof value !== 'string') return ''
  let host = value.trim().toLowerCase()
  if (host === '') return ''

  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    const inside = end === -1 ? host : host.slice(0, end + 1)
    return inside.replace(/^\.+|\.+$/g, '')
  }

  return host
    .replace(/:\d+$/, '')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
}

export function domainMatches(a, b) {
  const left = normalizeDomain(a)
  const right = normalizeDomain(b)
  if (left === '' || right === '') return false
  return left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`)
}

export function hostnameFromUrl(value) {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.hostname
  } catch {
    return ''
  }
}
