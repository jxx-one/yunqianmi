/**
 * 二维码图片输入的纯逻辑：拖拽文件筛选、剪贴板内容判定与图片文件校验。
 *
 * - 不依赖 DOM / Vue，可在 Node 中单独测试；
 * - 只负责「这次拖拽 / 粘贴应该怎么处理」以及中文错误提示，真正的解码仍复用
 *   qr-code.js 的 decodeQrFromImageFile；
 * - 拖拽、粘贴与点选上传共用同一套图片判定规则：
 *   image/* 一律接受；无 MIME 但扩展名是图片、或无 MIME 且无扩展名（部分系统 /
 *   剪贴板文件）也会尝试解码；文本、PDF 等非图片文件直接拒绝并给出中文提示。
 */
import { QR_IMAGE_MAX_BYTES } from './qr-code.js'

const IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp|gif|bmp|avif|ico|tiff?|svg)$/i

/** 判断一个文件对象看起来是不是图片（不读取内容）。 */
export function isImageLikeFile(file) {
  if (!file || typeof file !== 'object') return false
  const type = typeof file.type === 'string' ? file.type.toLowerCase().trim() : ''
  if (type.startsWith('image/')) return true
  const name = typeof file.name === 'string' ? file.name.trim() : ''
  if (IMAGE_EXTENSION_RE.test(name)) return true
  // 没有任何 MIME 信息时交给解码器尝试：部分系统拖拽 / 剪贴板文件拿不到 type。
  return type === ''
}

/**
 * 校验图片文件大小；通过返回空字符串，否则返回可直接展示的中文提示。
 * 文件类型（HEIC、非图片等）由 decodeQrFromImageFile 继续细化报错。
 */
export function validateImageFileSize(file, { maxBytes = QR_IMAGE_MAX_BYTES } = {}) {
  if (!file || typeof file !== 'object' || typeof file.size !== 'number') {
    return '未获取到可读取的图片文件，请重试'
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return '图片文件为空，请重新选择或重新截图'
  }
  if (file.size > maxBytes) {
    return '图片过大（超过 20 MB），请压缩或截取二维码后再试'
  }
  return ''
}

/** 拖拽的数据里是否包含文件（用于判断要不要接管这次拖拽）。 */
export function transferHasFiles(dataTransfer) {
  if (!dataTransfer || typeof dataTransfer !== 'object') return false
  try {
    const types = dataTransfer.types
    if (types && typeof types.length === 'number') {
      for (let index = 0; index < types.length; index += 1) {
        if (String(types[index]).toLowerCase() === 'files') return true
      }
    }
  } catch {
    // 忽略：部分浏览器的 types 访问会抛错
  }
  try {
    const items = dataTransfer.items
    if (items && typeof items.length === 'number') {
      for (let index = 0; index < items.length; index += 1) {
        if (items[index] && items[index].kind === 'file') return true
      }
    }
  } catch {
    // 忽略：部分浏览器的 items 访问会抛错
  }
  try {
    const files = dataTransfer.files
    if (files && typeof files.length === 'number' && files.length > 0) return true
  } catch {
    // 忽略：部分浏览器的 files 访问会抛错
  }
  return false
}

function collectTransferFiles(dataTransfer) {
  const files = []
  if (!dataTransfer || typeof dataTransfer !== 'object') return files
  try {
    const list = dataTransfer.files
    if (list && typeof list.length === 'number') {
      for (let index = 0; index < list.length; index += 1) {
        if (list[index]) files.push(list[index])
      }
    }
  } catch {
    // 忽略：部分浏览器的 files 访问会抛错
  }
  if (files.length > 0) return files
  // 兜底：某些浏览器在拖拽目录 / 特殊来源时只暴露 items。
  try {
    const items = dataTransfer.items
    if (items && typeof items.length === 'number') {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        if (!item || item.kind !== 'file') continue
        let file = null
        if (typeof item.getAsFile === 'function') {
          try {
            file = item.getAsFile()
          } catch {
            file = null
          }
        }
        if (file) files.push(file)
      }
    }
  } catch {
    // 忽略：部分浏览器的 items 访问会抛错
  }
  return files
}

/**
 * 从 drop 的 dataTransfer 中挑选要识别的二维码图片。
 *
 * @returns {{ ok: true, file: File } | { ok: false, error: string }}
 *   - 没有文件 / 拖入文件夹：未检测到图片文件；
 *   - 多个文件：一次只识别一张；
 *   - 非图片、过大、空文件：中文错误。
 */
export function pickDroppedImage(dataTransfer) {
  const files = collectTransferFiles(dataTransfer)
  if (files.length === 0) {
    return {
      ok: false,
      error: '未检测到图片文件，请拖入 PNG / JPG / WebP 等图片（不支持拖入文件夹）',
    }
  }
  if (files.length > 1) {
    return { ok: false, error: '一次只能识别一张二维码图片，请只拖入 1 个图片文件' }
  }
  const file = files[0]
  if (!isImageLikeFile(file)) {
    return {
      ok: false,
      error: '只能拖入图片文件（支持 PNG、JPG、WebP、GIF、BMP 等），请重新选择',
    }
  }
  const sizeError = validateImageFileSize(file)
  if (sizeError) return { ok: false, error: sizeError }
  return { ok: true, file }
}

/**
 * 从剪贴板数据里找图片文件（截图 / 复制的图片文件）。
 *
 * @returns {{ file: File | null, unreadable: boolean, sawImage: boolean }}
 *   unreadable 表示剪贴板声明有 image/* 内容但浏览器没给出可读取的文件，
 *   sawImage 表示剪贴板里出现过 image/* 类型的条目（即使没读出来）。
 */
export function pickClipboardImage(clipboardData) {
  const result = { file: null, unreadable: false, sawImage: false }
  if (!clipboardData || typeof clipboardData !== 'object') return result
  const candidates = []
  try {
    const items = clipboardData.items
    if (items && typeof items.length === 'number') {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        if (!item || item.kind !== 'file') continue
        const type = typeof item.type === 'string' ? item.type.toLowerCase() : ''
        if (type.startsWith('image/')) result.sawImage = true
        let file = null
        if (typeof item.getAsFile === 'function') {
          try {
            file = item.getAsFile()
          } catch {
            file = null
          }
        }
        if (!file) {
          if (type.startsWith('image/')) result.unreadable = true
          continue
        }
        if (!isImageLikeFile(file)) continue
        candidates.push(file)
      }
    }
  } catch {
    // 忽略：剪贴板实现差异
  }
  if (candidates.length === 0) {
    // 兜底：少数浏览器只填 files，不填 items。
    try {
      const files = clipboardData.files
      if (files && typeof files.length === 'number') {
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index]
          if (file && isImageLikeFile(file)) candidates.push(file)
        }
      }
    } catch {
      // 忽略：剪贴板实现差异
    }
  }
  if (candidates.length > 0) {
    result.file = candidates[0]
    result.unreadable = false
  }
  return result
}

/** 安全读取剪贴板纯文本（otpauth:// 链接）。 */
export function readClipboardText(clipboardData) {
  if (!clipboardData || typeof clipboardData !== 'object') return ''
  try {
    const text = clipboardData.getData?.('text/plain')
    return typeof text === 'string' ? text : ''
  } catch {
    return ''
  }
}

/** 文本是否形如 otpauth:// 链接。 */
export function isOtpauthText(value) {
  return /^otpauth:\/\//i.test(String(value ?? '').trim())
}

/**
 * 决定一次粘贴该怎么处理：
 * - 有图片：走图片解码（即使焦点在输入框里，也优先识别图片）；
 * - 图片读不出来：给出中文提示；
 * - 文本是 otpauth://：切到「粘贴链接」并自动识别；但如果焦点在高级选项的密钥框，
 *   交给该输入框自身的识别逻辑，避免重复触发；
 * - 普通文本：焦点在输入框里就放行默认粘贴，否则提示「剪贴板中是文本而不是图片」。
 *
 * @param {DataTransfer | null} clipboardData
 * @param {{ editableTarget?: boolean, secretFieldTarget?: boolean }} [context]
 * @returns {{ type: 'none' | 'ignore' | 'image' | 'image-unreadable' | 'link' | 'text-not-image', file?: File, text?: string }}
 */
export function planClipboardPaste(
  clipboardData,
  { editableTarget = false, secretFieldTarget = false } = {},
) {
  const picked = pickClipboardImage(clipboardData)
  if (picked.unreadable) return { type: 'image-unreadable' }
  if (picked.file) return { type: 'image', file: picked.file }

  const text = readClipboardText(clipboardData).trim()
  if (text === '') return { type: 'none' }
  if (isOtpauthText(text)) {
    if (secretFieldTarget) return { type: 'ignore' }
    return { type: 'link', text }
  }
  if (editableTarget) return { type: 'ignore' }
  return { type: 'text-not-image' }
}
