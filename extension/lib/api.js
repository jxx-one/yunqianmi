export const DEFAULT_API_BASE = 'http://127.0.0.1:8787'

export const STORAGE_KEYS = Object.freeze({
  apiBase: 'apiBase',
  token: 'extToken',
  user: 'extUser',
  tokenExpiresAt: 'extTokenExpiresAt',
  client: 'extClient',
  authMode: 'extAuthMode',
})

/** 当前扩展只接受客户端密钥登录（Web 控制台「客户端管理」生成）。 */
export const AUTH_MODE_CLIENT = 'client'

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'REQUEST_FAILED' } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export function normalizeApiBase(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (raw === '') return ''

  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  if (parsed.username !== '' || parsed.password !== '') return ''
  if (parsed.search !== '' || parsed.hash !== '') return ''
  if (parsed.hostname === '') return ''

  const pathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${pathname}`
}

export function consoleUrl(base) {
  const safe = normalizeApiBase(base)
  return safe === '' ? '' : `${safe}/`
}

export function consoleSettingsUrl(base) {
  const safe = normalizeApiBase(base)
  return safe === '' ? '' : `${safe}/settings`
}

export function sanitizeUser(value) {
  if (!value || typeof value !== 'object') return null
  const read = (key) => (typeof value[key] === 'string' ? value[key] : '')
  const username = read('username')
  if (username === '') return null
  return {
    username,
    displayName: read('displayName') || username,
    role: read('role'),
    roleLabel: read('roleLabel'),
    loginAt: read('loginAt'),
  }
}

/** 客户端身份（`extClient`）：`{ id, name }`，来自 /api/auth/client-login 响应的 client 字段。 */
export function sanitizeClient(value) {
  if (!value || typeof value !== 'object') return null
  const read = (key) => (typeof value[key] === 'string' ? value[key] : '')
  const name = read('name')
  if (name === '') return null
  return { id: read('id'), name }
}

export async function getApiBase() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.apiBase)
  return normalizeApiBase(stored.apiBase) || DEFAULT_API_BASE
}

export async function getToken() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.token)
  return typeof stored.extToken === 'string' ? stored.extToken : ''
}

export async function getAuthState() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.apiBase,
    STORAGE_KEYS.token,
    STORAGE_KEYS.user,
    STORAGE_KEYS.client,
    STORAGE_KEYS.authMode,
  ])
  const apiBase = normalizeApiBase(stored.apiBase) || DEFAULT_API_BASE
  const rawToken = typeof stored.extToken === 'string' ? stored.extToken : ''
  const client = sanitizeClient(stored.extClient)
  const clientMode = stored.extAuthMode === AUTH_MODE_CLIENT && client !== null

  let token = rawToken
  let legacy = false
  if (rawToken !== '' && !clientMode) {
    // 兼容旧版：账号密码登录写入的 token 没有客户端身份与 extAuthMode，视为“尚未配置客户端”，清除后重新用客户端密钥连接。
    legacy = true
    token = ''
    try {
      await clearAuth()
    } catch {
      // 存储不可用时仍按未登录处理
    }
  }

  return {
    apiBase,
    token,
    user: token === '' ? null : sanitizeUser(stored.extUser),
    client: token === '' ? null : client,
    authMode: token === '' ? '' : AUTH_MODE_CLIENT,
    legacy,
  }
}

export async function clearAuth() {
  await chrome.storage.local.remove([
    STORAGE_KEYS.token,
    STORAGE_KEYS.user,
    STORAGE_KEYS.tokenExpiresAt,
    STORAGE_KEYS.client,
    STORAGE_KEYS.authMode,
  ])
}

export async function setApiBase(value) {
  const normalized = normalizeApiBase(value)
  if (normalized === '') {
    throw new ApiError('API 地址需为 http:// 或 https:// 开头的完整地址。', {
      status: 400,
      code: 'INVALID_API_BASE',
    })
  }
  const current = await getApiBase()
  const changed = current !== normalized
  await chrome.storage.local.set({ [STORAGE_KEYS.apiBase]: normalized })
  if (changed) await clearAuth()
  return { apiBase: normalized, changed }
}

function notifyUnauthorized() {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('yqm:unauthorized'))
    }
  } catch {
    // 页面关闭或权限受限时忽略
  }
}

function fallbackMessage(status) {
  if (status === 401) return '登录状态已失效，请重新登录。'
  if (status === 403) return '没有权限执行此操作。'
  if (status === 404) return '请求的服务不存在，请检查 API 地址。'
  if (status === 429) return '操作过于频繁，请稍后再试。'
  if (status >= 500) return '服务器暂时不可用，请稍后重试。'
  return '请求失败，请稍后再试。'
}

export async function request(path, options = {}) {
  const { method = 'GET', body, auth = true, base } = options
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new ApiError('请求路径无效。', { status: 400, code: 'INVALID_REQUEST' })
  }

  const apiBase = base === undefined ? await getApiBase() : normalizeApiBase(base)
  if (apiBase === '') {
    throw new ApiError('API 地址无效，请到扩展设置中检查。', {
      status: 0,
      code: 'INVALID_API_BASE',
    })
  }

  const headers = { Accept: 'application/json' }
  if (auth) {
    const token = await getToken()
    if (token !== '') headers.Authorization = `Bearer ${token}`
  }

  let payloadBody
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payloadBody = JSON.stringify(body)
  }

  let response
  try {
    response = await fetch(`${apiBase}${path}`, {
      method,
      headers,
      body: payloadBody,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    })
  } catch {
    throw new ApiError('无法连接服务器，请检查 API 地址和网络后重试。', {
      status: 0,
      code: 'NETWORK_ERROR',
    })
  }

  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    const error = payload && typeof payload === 'object' ? payload.error : null
    const message =
      error && typeof error === 'object' && typeof error.message === 'string' && error.message !== ''
        ? error.message
        : fallbackMessage(response.status)
    const code =
      error && typeof error === 'object' && typeof error.code === 'string' && error.code !== ''
        ? error.code
        : 'REQUEST_FAILED'
    if (response.status === 401 && auth) {
      await clearAuth()
      notifyUnauthorized()
    }
    throw new ApiError(message, { status: response.status, code })
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    !Object.prototype.hasOwnProperty.call(payload, 'data')
  ) {
    throw new ApiError('服务器返回的数据格式不正确。', {
      status: 502,
      code: 'BAD_RESPONSE',
    })
  }

  return payload.data
}

/**
 * 账号密码扩展登录（旧版方式，仅保留兼容；扩展表单已改用 loginWithClientKey）。
 * 该方式写出的令牌没有客户端身份，getAuthState 会把它视为“尚未配置客户端”并清除。
 */
export async function login(username, password) {
  const account = typeof username === 'string' ? username.trim() : ''
  const secret = typeof password === 'string' ? password : ''
  if (account === '' || secret === '') {
    throw new ApiError('请输入账号和密码。', { status: 400, code: 'INVALID_INPUT' })
  }

  const data = await request('/api/auth/login', {
    method: 'POST',
    body: { username: account, password: secret, client: 'extension' },
    auth: false,
  })

  if (!data || typeof data !== 'object' || typeof data.token !== 'string' || data.token === '') {
    throw new ApiError('登录响应缺少令牌，请检查 API 地址。', {
      status: 502,
      code: 'BAD_RESPONSE',
    })
  }

  const user = sanitizeUser(data.user) || {
    username: account,
    displayName: account,
    role: '',
    roleLabel: '',
    loginAt: '',
  }
  const expiresAt = typeof data.expiresAt === 'string' ? data.expiresAt : ''

  await chrome.storage.local.set({
    [STORAGE_KEYS.token]: data.token,
    [STORAGE_KEYS.user]: user,
    [STORAGE_KEYS.tokenExpiresAt]: expiresAt,
  })

  return { user, expiresAt }
}

/**
 * 扩展客户端密钥登录：POST /api/auth/client-login { key }。
 * 使用当前保存的 API 地址；成功后写入 extToken / extUser / extTokenExpiresAt，
 * 以及 extClient（{ id, name }）与 extAuthMode: "client"，供 getAuthState 识别客户端登录。
 * 客户端密钥只在本次请求体中使用，不写入存储、不写日志。
 */
export async function loginWithClientKey(key) {
  const secret = typeof key === 'string' ? key.trim() : ''
  if (secret === '') {
    throw new ApiError('请输入客户端密钥。', { status: 400, code: 'INVALID_INPUT' })
  }
  if (secret.length > 512) {
    throw new ApiError('客户端密钥格式不正确。', { status: 400, code: 'INVALID_INPUT' })
  }

  const data = await request('/api/auth/client-login', {
    method: 'POST',
    body: { key: secret },
    auth: false,
  })

  if (!data || typeof data !== 'object' || typeof data.token !== 'string' || data.token === '') {
    throw new ApiError('登录响应缺少令牌，请检查网站地址是否为云签密后端。', {
      status: 502,
      code: 'BAD_RESPONSE',
    })
  }

  const client = sanitizeClient(data.client)
  const user =
    sanitizeUser(data.user) ||
    (client
      ? {
          username: client.name,
          displayName: client.name,
          role: 'client',
          roleLabel: '扩展客户端',
          loginAt: '',
        }
      : null)
  if (!user) {
    throw new ApiError('登录响应缺少客户端信息，请检查网站地址与后端版本。', {
      status: 502,
      code: 'BAD_RESPONSE',
    })
  }

  const resolvedClient = client || {
    id: '',
    name: user.displayName || user.username,
  }
  const expiresAt = typeof data.expiresAt === 'string' ? data.expiresAt : ''

  await chrome.storage.local.set({
    [STORAGE_KEYS.token]: data.token,
    [STORAGE_KEYS.user]: user,
    [STORAGE_KEYS.tokenExpiresAt]: expiresAt,
    [STORAGE_KEYS.client]: resolvedClient,
    [STORAGE_KEYS.authMode]: AUTH_MODE_CLIENT,
  })

  return { user, client: resolvedClient, expiresAt }
}

/**
 * 把当前页收藏为云端书签：POST /api/bookmarks { parentId, kind:'link', title?, url }。
 * 只写入云端；不读写本机 Chrome 书签。parentId 缺省为 null（云端顶层）。
 */
export async function addCloudBookmark({ parentId = null, title = '', url = '' } = {}) {
  const cleanUrl = typeof url === 'string' ? url.trim() : ''
  if (cleanUrl === '') {
    throw new ApiError('缺少书签网址。', { status: 400, code: 'INVALID_INPUT' })
  }
  const body = {
    parentId: typeof parentId === 'string' && parentId !== '' ? parentId : null,
    kind: 'link',
    url: cleanUrl,
  }
  const cleanTitle = typeof title === 'string' ? title.trim() : ''
  if (cleanTitle !== '') body.title = cleanTitle
  return request('/api/bookmarks', { method: 'POST', body })
}

/**
 * 本地书签源同步：POST /api/client/bookmarks/sync { tree: ImportNode[] }。
 * 仅使用客户端 Bearer 令牌；服务端整棵替换该客户端账号的云端书签树。
 */
export async function syncLocalBookmarks(tree) {
  if (!Array.isArray(tree)) {
    throw new ApiError('本地书签树格式不正确。', { status: 400, code: 'INVALID_INPUT' })
  }
  return request('/api/client/bookmarks/sync', { method: 'POST', body: { tree } })
}

/**
 * 新建云端密码条目：POST /api/passwords { site, url, domain, username, password }。
 * 密码只作为请求体发送，不写入扩展存储、不记录日志。
 */
export async function savePassword(payload) {
  const fields = payload && typeof payload === 'object' ? payload : {}
  const site = typeof fields.site === 'string' ? fields.site : ''
  const url = typeof fields.url === 'string' ? fields.url : ''
  const domain = typeof fields.domain === 'string' ? fields.domain : ''
  const username = typeof fields.username === 'string' ? fields.username : ''
  const password = typeof fields.password === 'string' ? fields.password : ''
  if (site === '' || domain === '' || username === '' || password === '') {
    throw new ApiError('保存密码的参数不完整。', { status: 400, code: 'INVALID_INPUT' })
  }
  return request('/api/passwords', {
    method: 'POST',
    body: { site, url, domain, username, password },
  })
}

/**
 * 记录密码「最近登录成功」：POST /api/passwords/:id/touch，body {}。
 * 仅更新 last_used_at，不改变 updatedAt；401 沿用 request 的清理与失效逻辑。
 */
export async function touchPassword(id) {
  const target = typeof id === 'string' ? id.trim() : ''
  if (target === '') {
    throw new ApiError('缺少密码条目 ID。', { status: 400, code: 'INVALID_INPUT' })
  }
  return request(`/api/passwords/${encodeURIComponent(target)}/touch`, {
    method: 'POST',
    body: {},
  })
}

function queryDomain(domain) {
  if (typeof domain !== 'string' || domain.trim() === '') {
    throw new ApiError('缺少站点域名。', { status: 400, code: 'INVALID_DOMAIN' })
  }
  return encodeURIComponent(domain.trim().toLowerCase())
}

export const api = {
  getConfig: (base) => request('/api/config', { auth: false, base }),
  getSettings: () => request('/api/settings'),
  getBookmarks: () => request('/api/bookmarks'),
  getCredentials: (domain) =>
    request(`/api/extension/credentials?domain=${queryDomain(domain)}`),
  getTotpCodes: () => request('/api/totp/codes'),
  getMe: () => request('/api/auth/me'),
}
