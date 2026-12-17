/**
 * 控制台 API 客户端：统一处理 /api 前缀、JSON、错误归一化与登录态清空。
 * 成功返回响应里的 data；失败抛出 ApiError（中文 message、HTTP status、业务 code）。
 */

export class ApiError extends Error {
  constructor(message, { status = 500, code = 'REQUEST_FAILED' } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export async function request(path, { method = 'GET', body } = {}) {
  let response
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError('服务暂时不可用，请稍后再试。', {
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
    const error = payload?.error
    throw new ApiError(error?.message || '请求失败，请稍后再试。', {
      status: response.status,
      code: error?.code || 'REQUEST_FAILED',
    })
  }

  return payload?.data ?? null
}

export const api = {
  get: (path) => request(path),
  post: (path, body) => request(path, { method: 'POST', body }),
  patch: (path, body) => request(path, { method: 'PATCH', body }),
  delete: (path) => request(path, { method: 'DELETE' }),
}

/* ----------------------------- 认证 ----------------------------- */

export const getConfig = () => api.get('/config')
export const getSession = () => api.get('/auth/session')
export const login = (payload) => api.post('/auth/login', payload)
export const logout = () => api.post('/auth/logout')

/* ----------------------------- 总览 ----------------------------- */

export const getOverview = () => api.get('/overview')

/* ----------------------------- 书签 ----------------------------- */

export const listBookmarks = () => api.get('/bookmarks')
export const createBookmark = (payload) => api.post('/bookmarks', payload)
export const updateBookmark = (id, payload) =>
  api.patch(`/bookmarks/${encodeURIComponent(id)}`, payload)
export const deleteBookmark = (id) =>
  api.delete(`/bookmarks/${encodeURIComponent(id)}`)
export const moveBookmark = (id, parentId, index) =>
  api.post('/bookmarks/move', { id, parentId, index })
export const reorderBookmarks = (parentId, ids) =>
  api.post('/bookmarks/reorder', { parentId, ids })
export const importBookmarks = (html) => api.post('/bookmarks/import', { html })

/* ----------------------------- 密码 ----------------------------- */

export const listPasswords = () => api.get('/passwords')
export const createPassword = (payload) => api.post('/passwords', payload)
export const updatePassword = (id, payload) =>
  api.patch(`/passwords/${encodeURIComponent(id)}`, payload)
export const deletePassword = (id) =>
  api.delete(`/passwords/${encodeURIComponent(id)}`)
export const previewImportPasswords = (csv) =>
  api.post('/passwords/import/preview', { csv })
export const importPasswords = (csv) => api.post('/passwords/import', { csv })
export const revealPassword = (id) =>
  api.post(`/passwords/${encodeURIComponent(id)}/reveal`, {})

/* ----------------------------- 2FA ----------------------------- */

export const listTotp = () => api.get('/totp')
export const listTotpCodes = () => api.get('/totp/codes')
export const createTotp = (payload) => api.post('/totp', payload)
export const updateTotp = (id, payload) =>
  api.patch(`/totp/${encodeURIComponent(id)}`, payload)
export const deleteTotp = (id) =>
  api.delete(`/totp/${encodeURIComponent(id)}`)
export const exportTotp = (id) =>
  api.post(`/totp/${encodeURIComponent(id)}/export`, {})

/* ----------------------------- 扩展客户端管理（Web 管理员） ----------------------------- */

export const listClients = () => api.get('/clients')
export const createClient = (name) => api.post('/clients', { name })
export const updateClient = (id, payload) =>
  api.patch(`/clients/${encodeURIComponent(id)}`, payload)
export const deleteClient = (id) =>
  api.delete(`/clients/${encodeURIComponent(id)}`)
export const revealClientKey = (id) =>
  api.post(`/clients/${encodeURIComponent(id)}/reveal-key`, {})
export const rotateClientKey = (id) =>
  api.post(`/clients/${encodeURIComponent(id)}/rotate-key`, {})

/* ----------------------------- 设置 ----------------------------- */

export const getSettings = () => api.get('/settings')
export const updateSettings = (payload) =>
  api.patch('/settings', { ...payload })
