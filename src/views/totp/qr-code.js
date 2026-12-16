/**
 * 二维码识别辅助：jsQR 解码封装、上传图片解码与摄像头画面抽帧。
 *
 * - 上传图片最长边限制为 1600px、文件大小限制 20MB，降低移动端内存占用；
 * - 解码前在画布铺白底，兼容透明背景的 PNG 二维码；
 * - 图片加载支持 AbortSignal 与超时，弹窗关闭 / 切换方式时可以立即取消；
 * - 所有失败都返回可直接展示的中文 error。
 */

import jsQR from 'jsqr'

export const QR_IMAGE_MAX_SIDE = 1600
export const QR_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const QR_IMAGE_DECODE_TIMEOUT_MS = 15000
export const QR_VIDEO_MAX_SIDE = 800

/** 用 jsQR 解码 RGBA 像素；识别不到返回空字符串。 */
export function decodeQrPixels(pixels, width, height) {
  if (!pixels || !width || !height) return ''
  const result = jsQR(pixels, width, height, { inversionAttempts: 'attemptBoth' })
  return typeof result?.data === 'string' ? result.data.trim() : ''
}

/** 从视频当前帧抽一帧缩放到 canvas 上解码；还没准备好或没有二维码时返回空字符串。 */
export function scanVideoFrame(video, canvas, { maxSide = QR_VIDEO_MAX_SIDE } = {}) {
  if (!video || !canvas) return ''
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return ''
  if (typeof canvas.getContext !== 'function') return ''

  const naturalWidth = video.videoWidth
  const naturalHeight = video.videoHeight
  const scale = Math.min(1, maxSide / Math.max(naturalWidth, naturalHeight))
  const width = Math.max(1, Math.round(naturalWidth * scale))
  const height = Math.max(1, Math.round(naturalHeight * scale))

  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return ''
  context.drawImage(video, 0, 0, width, height)
  const imageData = context.getImageData(0, 0, width, height)
  return decodeQrPixels(imageData.data, width, height)
}

function imageAbortError() {
  const error = new Error('image load aborted')
  error.code = 'IMAGE_LOAD_ABORTED'
  return error
}

function loadImageElement(url, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    let settled = false
    let timer = null

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (signal) signal.removeEventListener('abort', handleAbort)
      image.onload = null
      image.onerror = null
    }
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const handleAbort = () => {
      try {
        image.src = ''
      } catch {
        // 忽略：仅用于释放加载
      }
      settle(reject, imageAbortError())
    }

    image.onload = () => settle(resolve, image)
    image.onerror = () => {
      const error = new Error('image load failed')
      error.code = 'IMAGE_LOAD_FAILED'
      settle(reject, error)
    }
    if (signal) {
      if (signal.aborted) {
        handleAbort()
        return
      }
      signal.addEventListener('abort', handleAbort, { once: true })
    }
    timer = setTimeout(() => {
      const error = new Error('image load timeout')
      error.code = 'IMAGE_LOAD_TIMEOUT'
      try {
        image.src = ''
      } catch {
        // 忽略：仅用于释放加载
      }
      settle(reject, error)
    }, timeoutMs)
    image.decoding = 'async'
    image.src = url
  })
}

/**
 * 解码用户选择的二维码图片（PNG / JPG / WebP 等浏览器可解码格式）。
 *
 * @param {File} file 图片文件
 * @param {{ maxSide?: number, timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: true, text: string } | { ok: false, error: string, aborted?: boolean }>}
 */
export async function decodeQrFromImageFile(file, options = {}) {
  const {
    maxSide = QR_IMAGE_MAX_SIDE,
    timeoutMs = QR_IMAGE_DECODE_TIMEOUT_MS,
    maxBytes = QR_IMAGE_MAX_BYTES,
    signal,
  } = options

  if (signal?.aborted) return { ok: false, aborted: true, error: '' }
  if (!file || typeof file !== 'object' || typeof file.size !== 'number') {
    return { ok: false, error: '请选择要识别的二维码图片' }
  }
  if (file.size <= 0) return { ok: false, error: '图片文件为空，请重新选择' }
  if (file.size > maxBytes) {
    return { ok: false, error: '图片过大（超过 20 MB），请压缩或截取二维码后再试' }
  }
  const type = typeof file.type === 'string' ? file.type.toLowerCase() : ''
  if (type !== '' && !type.startsWith('image/')) {
    return { ok: false, error: '请选择图片文件（支持 PNG、JPG、WebP 等格式）' }
  }
  if (/heic|heif/i.test(type) || /\.(heic|heif)$/i.test(String(file.name || ''))) {
    return { ok: false, error: '当前浏览器不支持 HEIC / HEIF 图片，请转换为 PNG、JPG 或 WebP 后重试' }
  }
  if (typeof document === 'undefined' || typeof Image !== 'function') {
    return { ok: false, error: '当前环境无法读取图片，请改用摄像头扫码或粘贴 otpauth:// 链接' }
  }
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { ok: false, error: '当前浏览器无法读取本地图片，请换用其他浏览器或改用摄像头扫码' }
  }

  let url = ''
  try {
    url = URL.createObjectURL(file)
    const image = await loadImageElement(url, timeoutMs, signal)
    if (signal?.aborted) return { ok: false, aborted: true, error: '' }

    const naturalWidth = Number(image.naturalWidth) || 0
    const naturalHeight = Number(image.naturalHeight) || 0
    if (naturalWidth <= 0 || naturalHeight <= 0) {
      return { ok: false, error: '无法读取图片尺寸，请换一张图片重试' }
    }

    const scale = Math.min(1, maxSide / Math.max(naturalWidth, naturalHeight))
    const width = Math.max(1, Math.round(naturalWidth * scale))
    const height = Math.max(1, Math.round(naturalHeight * scale))

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) {
      return { ok: false, error: '当前浏览器无法处理该图片，请改用摄像头扫码或粘贴 otpauth:// 链接' }
    }
    // 透明背景的 PNG 二维码：先铺白底再绘制，避免透明像素被当成黑色。
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
    context.drawImage(image, 0, 0, width, height)
    const imageData = context.getImageData(0, 0, width, height)
    const text = decodeQrPixels(imageData.data, width, height)
    if (text === '') {
      return {
        ok: false,
        error: '未能从图片中识别到二维码，请确保二维码完整、清晰、未被遮挡后重试',
      }
    }
    return { ok: true, text }
  } catch (error) {
    if (error?.code === 'IMAGE_LOAD_ABORTED') return { ok: false, aborted: true, error: '' }
    if (error?.code === 'IMAGE_LOAD_TIMEOUT') {
      return { ok: false, error: '图片解码超时，请换一张较小的图片后重试' }
    }
    if (error?.code === 'IMAGE_LOAD_FAILED') {
      return { ok: false, error: '无法读取该图片，请换成 PNG、JPG 或 WebP 格式后重试' }
    }
    return { ok: false, error: '识别图片时出错，请换一张图片重试，或改用摄像头扫码 / 粘贴链接' }
  } finally {
    if (url) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // 忽略释放失败
      }
    }
  }
}
