/**
 * 通用 HTTP 工具：统一 JSON 响应、错误、请求体读取与大小限制。
 *
 * 约定：
 *   - 成功 { data }，失败 { error: { code, message } }；
 *   - 所有响应 Cache-Control: no-store + X-Content-Type-Options: nosniff；
 *   - 处理函数可抛出 HttpProblem，由入口统一转成失败响应；
 *   - 错误消息面向用户，一律中文。
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** 默认请求体上限 64KB；登录、导入等接口单独传入更严格的限制。 */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024

export class HttpProblem extends Error {
  constructor(status, code, message, headers = {}) {
    super(message)
    this.name = 'HttpProblem'
    this.status = status
    this.code = code
    this.headers = headers
  }
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const responseHeaders = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })

  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null && value !== '') {
      responseHeaders.set(key, value)
    }
  }

  return new Response(JSON.stringify(body), { status, headers: responseHeaders })
}

export function ok(data, options) {
  return jsonResponse({ data }, options)
}

export function fail(status, code, message, headers = {}) {
  return jsonResponse({ error: { code, message } }, { status, headers })
}

export function isJsonContentType(value) {
  if (typeof value !== 'string') return false
  return value.split(';', 1)[0].trim().toLowerCase() === 'application/json'
}

/**
 * 没有请求体的 POST（如退出、reveal）沿用旧约定：
 * 不带 Content-Type 视为正常；带了但不是 JSON 时按 415 拒绝。
 */
export function assertJsonContentTypeIfPresent(request) {
  const contentType = request.headers.get('content-type')
  if (contentType !== null && !isJsonContentType(contentType)) {
    throw new HttpProblem(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      '请求体必须为 JSON，请设置 Content-Type: application/json。',
    )
  }
}

/**
 * 读取请求体文本并限制字节数。先看 Content-Length 快速拒绝，再用流式读取累计字节，
 * 避免一次性把超大请求体读进内存。
 */
export async function readBodyText(request, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const lengthHeader = request.headers.get('content-length')
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpProblem(413, 'PAYLOAD_TOO_LARGE', '请求内容过大。')
    }
  }

  if (!request.body) {
    let text = ''
    try {
      text = await request.text()
    } catch {
      throw new HttpProblem(400, 'INVALID_REQUEST', '无法读取请求内容，请重试。')
    }
    if (encoder.encode(text).byteLength > maxBytes) {
      throw new HttpProblem(413, 'PAYLOAD_TOO_LARGE', '请求内容过大。')
    }
    return text
  }

  let reader
  try {
    reader = request.body.getReader()
  } catch {
    reader = null
  }

  if (!reader) {
    let text = ''
    try {
      text = await request.text()
    } catch {
      throw new HttpProblem(400, 'INVALID_REQUEST', '无法读取请求内容，请重试。')
    }
    if (encoder.encode(text).byteLength > maxBytes) {
      throw new HttpProblem(413, 'PAYLOAD_TOO_LARGE', '请求内容过大。')
    }
    return text
  }

  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // 取消失败不影响拒绝结果
        }
        throw new HttpProblem(413, 'PAYLOAD_TOO_LARGE', '请求内容过大。')
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof HttpProblem) throw error
    throw new HttpProblem(400, 'INVALID_REQUEST', '无法读取请求内容，请重试。')
  }

  if (chunks.length === 0) return ''
  if (chunks.length === 1) return decoder.decode(chunks[0])

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return decoder.decode(merged)
}

/**
 * 读取 JSON 对象请求体。POST/PATCH 带请求体时必须 Content-Type: application/json。
 * 返回普通对象；数组与 null 会被拒绝。
 */
export async function readJsonBody(request, { maxBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  if (!isJsonContentType(request.headers.get('content-type'))) {
    throw new HttpProblem(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      '请求体必须为 JSON，请设置 Content-Type: application/json。',
    )
  }

  const text = await readBodyText(request, maxBytes)

  if (text.trim() === '') {
    throw new HttpProblem(400, 'INVALID_REQUEST', '请求内容不能为空。')
  }

  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new HttpProblem(400, 'INVALID_JSON', '请求内容不是有效的 JSON。')
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpProblem(400, 'INVALID_REQUEST', '请求内容格式不正确。')
  }

  return value
}
