/** 通用格式化与剪贴板辅助。 */

export function formatDateTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 取名称首字，用于头像占位。 */
export function firstChar(name, fallback = '?') {
  const text = String(name ?? '').trim()
  return text ? Array.from(text)[0].toUpperCase() : fallback
}

/** 提取 URL 主机名（去掉 www.）；非法 URL 返回空字符串。 */
export function hostnameOf(url) {
  try {
    const parsed = new URL(String(url))
    return parsed.hostname.replace(/^www\./i, '').toLowerCase()
  } catch {
    return ''
  }
}

/**
 * 复制文本到剪贴板，优先 Clipboard API，失败退回 execCommand。
 * 返回是否成功。
 */
export async function copyText(text) {
  const value = String(text ?? '')
  if (value === '') return false

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      // 继续尝试回退方案
    }
  }

  try {
    const textarea = document.createElement('textarea')
    textarea.value = value
    textarea.setAttribute('readonly', '')
    textarea.setAttribute('aria-hidden', 'true')
    textarea.tabIndex = -1
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '-9999px'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    textarea.remove()
    return ok
  } catch {
    return false
  }
}

/** 按位数把验证码分组，便于阅读（6 位 → 3+3，8 位 → 4+4）。 */
export function groupCode(code, digits) {
  const text = String(code ?? '')
  if (!text) return ''
  const size = Number(digits) === 8 ? 4 : 3
  const parts = []
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size))
  return parts.join(' ')
}
