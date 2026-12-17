/**
 * 云签密 Worker 后端（原生 Cloudflare Worker 模块，无框架）· v2
 *
 * 存储：D1 绑定 DB（ensureSchema 自动建表，见 worker/schema.js 与 migrations/0001_init.sql）；
 *       密码、备注、2FA 密钥用 VAULT_KEY 做 AES-256-GCM 加密后入库。
 *
 * 接口：
 *   GET    /api/config                         公开配置（演示模式返回演示账号）
 *   POST   /api/auth/login                     登录（Web 下发 Cookie；client=extension 返回 Bearer token）
 *   POST   /api/auth/client-login              扩展客户端密钥登录（网站地址 + 客户端密钥，返回客户端专属 token）
 *   GET    /api/clients, POST /api/clients     Web 管理员管理扩展客户端（密钥/显示设置）
 *   PATCH /api/clients/:id, DELETE /api/clients/:id, POST reveal-key / rotate-key
 *   GET    /api/auth/me, /api/auth/session     当前会话
 *   POST   /api/auth/logout                    清除 Cookie
 *   POST   /api/client/bookmarks/sync          本地书签源客户端实时同步本机书签树到云端（只写云端）
 *   GET    /api/overview                       总览（D1 实时统计）
 *   GET    /api/bookmarks                     全部云端书签节点
 *   POST   /api/bookmarks                     新建文件夹/链接
 *   PATCH  /api/bookmarks/:id                 改标题/网址
 *   DELETE /api/bookmarks/:id                 递归删除
 *   POST   /api/bookmarks/move                移动到指定父节点与位置
 *   POST   /api/bookmarks/reorder             同父节点内重排
 *   POST   /api/bookmarks/import              导入 Chrome Netscape HTML 或书签树 JSON
 *   GET    /api/passwords                     密码元数据列表（不含明文）
 *   POST   /api/passwords                     新建密码（加密入库）
 *   PATCH  /api/passwords/:id, DELETE /api/passwords/:id
 *   POST   /api/passwords/:id/reveal         解密返回密码/备注
 *   POST   /api/passwords/import              导入 Chrome 导出的密码 CSV
 *   GET    /api/extension/credentials         扩展按域名取凭据与 2FA 验证码
 *   GET    /api/totp, POST /api/totp          2FA 列表/新建
 *   PATCH  /api/totp/:id, DELETE /api/totp/:id
 *   POST   /api/totp/:id/export                分享导出标准 otpauth 链接（仅 Web 管理员）
 *   GET    /api/totp/codes                    当前 + 下一个 TOTP 验证码
 *   GET    /api/settings, PATCH /api/settings 系统设置
 *
 * 响应约定：成功 { data }，失败 { error: { code, message } }；
 * 所有 API 响应 Cache-Control: no-store + X-Content-Type-Options: nosniff。
 * 除 /api/config、/api/auth/login 外，所有接口需登录（Cookie yqm_session 或 Authorization: Bearer <token>）。
 */

import { HttpProblem, fail } from './http.js'
import { hasOwn } from './validate.js'
import {
  handleClientLogin,
  handleConfig,
  handleLogin,
  handleLogout,
  handleMe,
  handleSession,
} from './auth.js'
import {
  handleCreateClient,
  handleDeleteClient,
  handleListClients,
  handleRevealClientKey,
  handleRotateClientKey,
  handleUpdateClient,
} from './clients.js'
import { handleOverview } from './overview.js'
import {
  handleCreateBookmark,
  handleDeleteBookmark,
  handleImportBookmarks,
  handleListBookmarks,
  handleMoveBookmark,
  handleReorderBookmarks,
  handleUpdateBookmark,
} from './bookmarks.js'
import {
  handleCreatePassword,
  handleDeletePassword,
  handleExtensionCredentials,
  handleListPasswords,
  handleRevealPassword,
  handleTouchPassword,
  handleUpdatePassword,
} from './passwords.js'
import {
  handleImportPasswords,
  handlePreviewImportPasswords,
} from './passwords-import.js'
import { handleSyncLocalBookmarks } from './bookmarks-sync.js'
import {
  handleCreateTotp,
  handleDeleteTotp,
  handleExportTotp,
  handleListTotp,
  handleTotpCodes,
  handleUpdateTotp,
} from './totp.js'
import { handleGetSettings, handleUpdateSettings } from './settings.js'

function normalizePath(pathname) {
  if (pathname.length > 1) {
    const trimmed = pathname.replace(/\/+$/, '')
    return trimmed === '' ? '/' : trimmed
  }
  return pathname
}

const STATIC_ROUTES = {
  '/api/config': { GET: (request, env) => handleConfig(env) },
  '/api/auth/login': { POST: handleLogin },
  '/api/auth/client-login': { POST: handleClientLogin },
  '/api/clients': { GET: handleListClients, POST: handleCreateClient },
  '/api/auth/me': { GET: handleMe },
  '/api/auth/session': { GET: handleSession },
  '/api/auth/logout': { POST: handleLogout },
  '/api/overview': { GET: handleOverview },
  '/api/bookmarks': { GET: handleListBookmarks, POST: handleCreateBookmark },
  '/api/bookmarks/move': { POST: handleMoveBookmark },
  '/api/bookmarks/reorder': { POST: handleReorderBookmarks },
  '/api/bookmarks/import': { POST: handleImportBookmarks },
  '/api/client/bookmarks/sync': { POST: handleSyncLocalBookmarks },
  '/api/passwords': { GET: handleListPasswords, POST: handleCreatePassword },
  '/api/passwords/import': { POST: handleImportPasswords },
  '/api/passwords/import/preview': { POST: handlePreviewImportPasswords },
  '/api/totp': { GET: handleListTotp, POST: handleCreateTotp },
  '/api/totp/codes': { GET: handleTotpCodes },
  '/api/settings': { GET: handleGetSettings, PATCH: handleUpdateSettings },
  '/api/extension/credentials': { GET: handleExtensionCredentials },
}

/** 路径参数路由；顺序有意义：更具体的 /reveal 放在 /:id 之前。 */
const DYNAMIC_ROUTES = [
  {
    pattern: /^\/api\/bookmarks\/([^/]+)$/,
    methods: { PATCH: handleUpdateBookmark, DELETE: handleDeleteBookmark },
  },
  {
    pattern: /^\/api\/clients\/([^/]+)\/reveal-key$/,
    methods: { POST: handleRevealClientKey },
  },
  {
    pattern: /^\/api\/clients\/([^/]+)\/rotate-key$/,
    methods: { POST: handleRotateClientKey },
  },
  {
    pattern: /^\/api\/clients\/([^/]+)$/,
    methods: { PATCH: handleUpdateClient, DELETE: handleDeleteClient },
  },
  {
    pattern: /^\/api\/passwords\/([^/]+)\/touch$/,
    methods: { POST: handleTouchPassword },
  },
  {
    pattern: /^\/api\/passwords\/([^/]+)\/reveal$/,
    methods: { POST: handleRevealPassword },
  },
  {
    pattern: /^\/api\/passwords\/([^/]+)$/,
    methods: { PATCH: handleUpdatePassword, DELETE: handleDeletePassword },
  },
  {
    pattern: /^\/api\/totp\/([^/]+)\/export$/,
    methods: { POST: handleExportTotp },
  },
  {
    pattern: /^\/api\/totp\/([^/]+)$/,
    methods: { PATCH: handleUpdateTotp, DELETE: handleDeleteTotp },
  },
]

/**
 * 匹配路由；返回 { methods, params } 或 null。
 * 动态段的百分号编码解码失败按路径不存在处理（返回 null）。
 */
function matchRoute(path) {
  if (hasOwn(STATIC_ROUTES, path)) {
    return { methods: STATIC_ROUTES[path], params: [] }
  }

  for (const route of DYNAMIC_ROUTES) {
    const match = route.pattern.exec(path)
    if (!match) continue
    const params = []
    for (let index = 1; index < match.length; index += 1) {
      try {
        params.push(decodeURIComponent(match[index]))
      } catch {
        return null
      }
    }
    return { methods: route.methods, params }
  }

  return null
}

async function serveAsset(request, env) {
  if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
    return env.ASSETS.fetch(request)
  }

  return new Response('页面资源不存在。', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

function handleError(error) {
  if (error instanceof HttpProblem) {
    return fail(error.status, error.code, error.message, error.headers)
  }
  // 只记录错误类型/消息，不记录请求体，避免密码、密钥进入日志。
  console.error('云签密 API 处理失败:', error instanceof Error ? error.message : String(error))
  return fail(500, 'INTERNAL_ERROR', '服务暂时不可用，请稍后再试。')
}

export default {
  async fetch(request, env = {}) {
    try {
      const url = new URL(request.url)
      const path = normalizePath(url.pathname)

      // 非 /api 请求交给静态资源绑定（生产环境由 assets.run_worker_first 只拦截 /api/*）。
      if (path !== '/api' && !path.startsWith('/api/')) {
        return await serveAsset(request, env)
      }

      const route = matchRoute(path)
      if (!route) {
        return fail(404, 'NOT_FOUND', '接口不存在。')
      }

      const method = request.method.toUpperCase()
      const handler = hasOwn(route.methods, method) ? route.methods[method] : null
      if (!handler) {
        const allow = Object.keys(route.methods).join(', ')
        return fail(405, 'METHOD_NOT_ALLOWED', '该接口不支持当前的请求方法。', { Allow: allow })
      }

      try {
        return await handler(request, env, route.params)
      } catch (error) {
        return handleError(error)
      }
    } catch (error) {
      return handleError(error)
    }
  },
}
