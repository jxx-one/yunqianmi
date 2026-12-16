import { reactive } from 'vue'
import * as api from '../api/client.js'

/** 全局登录态：user 为 null 表示未登录；checked 表示已向服务端确认过一次。 */
const state = reactive({ user: null, checked: false })
let pendingSession = null

export function useAuth() {
  return {
    state,
    ensureSession,
    signIn,
    signOut,
    clearSession,
  }
}

/**
 * 确认当前登录态。未确认过时请求 /api/auth/session，并发调用共用同一个 Promise。
 * 401 不视为网络错误，而是未登录。
 */
export function ensureSession() {
  if (state.user) return Promise.resolve(state.user)
  if (state.checked) return Promise.resolve(null)

  if (!pendingSession) {
    pendingSession = api
      .getSession()
      .then(({ user }) => {
        state.user = user
        state.checked = true
        return user
      })
      .catch((error) => {
        if (error?.status === 401) {
          state.user = null
          state.checked = true
          return null
        }
        throw error
      })
      .finally(() => {
        pendingSession = null
      })
  }
  return pendingSession
}

export async function signIn(payload) {
  const { user } = await api.login(payload)
  state.user = user
  state.checked = true
  return user
}

export async function signOut() {
  try {
    await api.logout()
  } finally {
    state.user = null
    state.checked = true
  }
}

export function clearSession() {
  state.user = null
  state.checked = true
}
