#!/usr/bin/env node
/**
 * 本地端到端接口验收（默认针对 http://127.0.0.1:8787 的本地 wrangler dev）。
 *
 * 覆盖：认证（Web Cookie / 扩展 Bearer）、书签 CRUD/移动/重排/HTML 导入、密码加密与
 * reveal/编辑/删除、2FA 密钥解析与当前/下一个验证码（独立 TOTP 计算校验）、
 * 扩展按域名取凭据、设置、总览新形状。
 *
 * 用法：先 npm run build && npm run start:local，再 node scripts/local-check.mjs。
 * 非演示模式请通过 LOCAL_CHECK_USERNAME / LOCAL_CHECK_PASSWORD 提供账号；也可用
 * LOCAL_CHECK_BASE 指定服务地址。脚本会清理自己创建的测试数据并恢复设置。
 */

import { createHmac, randomBytes } from 'node:crypto'

const BASE = (process.env.LOCAL_CHECK_BASE || 'http://127.0.0.1:8787').replace(/\/+$/, '')
const RUN = `${Date.now().toString(36)}${randomBytes(2).toString('hex')}`

let passCount = 0
let failCount = 0
const failures = []

function pass(label) {
  passCount += 1
  console.log(`  [通过] ${label}`)
}

function fail(label, detail) {
  failCount += 1
  failures.push(`${label}: ${detail}`)
  console.error(`  [失败] ${label} — ${detail}`)
}

function check(condition, label, detail = '') {
  if (condition) pass(label)
  else fail(label, detail || '断言不成立')
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function section(title) {
  console.log(`\n== ${title} ==`)
}

let cookieHeader = null
let token = null
let createdFolderIds = []
let createdPasswordIds = []
let createdTotpIds = []
let createdClientIds = []
let createdSyncBookmarkIds = []
let originalSettings = null
const knownBookmarkIds = new Set()

async function raw(path, { method = 'GET', body, headers = {}, cookie, bearer } = {}) {
  const finalHeaders = {
    Accept: 'application/json',
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    ...headers,
  }
  const response = await fetch(`${BASE}/api${path}`, {
    method,
    headers: finalHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let payload = null
  try {
    payload = text === '' ? null : JSON.parse(text)
  } catch {
    payload = null
  }
  return { status: response.status, headers: response.headers, payload, text }
}

async function api(path, options = {}) {
  const response = await raw(path, { cookie: cookieHeader, bearer: token, ...options })
  if (response.status < 200 || response.status >= 300) {
    const message = response.payload?.error?.message || response.text.slice(0, 200)
    throw new Error(`${options.method || 'GET'} ${path} → ${response.status}: ${message}`)
  }
  return response.payload?.data
}

/** 用指定 Bearer（客户端密钥登录令牌）发请求；失败抛错。 */
async function apiAs(bearer, path, options = {}) {
  const response = await raw(path, { bearer, ...options })
  if (response.status < 200 || response.status >= 300) {
    const message = response.payload?.error?.message || response.text.slice(0, 200)
    throw new Error(`${options.method || 'GET'} ${path} → ${response.status}: ${message}`)
  }
  return response.payload?.data
}

function sessionCookieFrom(response) {
  const list =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean)
  for (const item of list) {
    const first = item.split(';', 1)[0]
    if (first.startsWith('yqm_session=')) return first
  }
  return null
}

/* ----------------------------- 独立 TOTP 校验 ----------------------------- */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32Decode(input) {
  const text = String(input).toUpperCase().replace(/[\s=]/g, '')
  let bits = 0
  let value = 0
  const bytes = []
  for (const ch of text) {
    const index = BASE32_ALPHABET.indexOf(ch)
    if (index < 0) throw new Error('bad base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

function totpAt(secretBase32, counterSeconds, { period = 30, digits = 6, algorithm = 'SHA1' } = {}) {
  const key = base32Decode(secretBase32)
  const counter = Math.floor(counterSeconds / period)
  const buffer = Buffer.alloc(8)
  buffer.writeBigUInt64BE(BigInt(counter))
  const hmac = createHmac(algorithm.toLowerCase(), key).update(buffer).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const binary = hmac.readUInt32BE(offset) & 0x7fffffff
  return String(binary % 10 ** digits).padStart(digits, '0')
}

/* ----------------------------- 主流程 ----------------------------- */

async function run() {
  section('0. 服务可达与公开配置')
  let configResp
  try {
    configResp = await raw('/config')
  } catch (error) {
    throw new Error(`无法连接本地服务 ${BASE}：${error.message}`)
  }
  check(configResp.status === 200, 'GET /api/config 返回 200', `状态 ${configResp.status}`)
  check(
    configResp.headers.get('cache-control') === 'no-store' &&
      configResp.headers.get('x-content-type-options') === 'nosniff',
    'API 响应带 no-store 与 nosniff',
  )
  const config = configResp.payload?.data || {}
  check(typeof config.demoMode === 'boolean', 'config 含 demoMode 布尔值')
  check(configResp.payload?.data !== undefined && configResp.payload?.error === undefined, '成功响应为 { data } 包装')

  let username = process.env.LOCAL_CHECK_USERNAME || ''
  let password = process.env.LOCAL_CHECK_PASSWORD || ''
  if (!username || !password) {
    if (config.demoMode && config.demoUsername && config.demoPassword) {
      username = config.demoUsername
      password = config.demoPassword
    } else {
      throw new Error(
        '服务非演示模式：请设置 LOCAL_CHECK_USERNAME / LOCAL_CHECK_PASSWORD 后再运行验收。',
      )
    }
  }

  section('1. 认证：Web Cookie 与扩展 Bearer token')
  const anonymousMe = await raw('/auth/me')
  check(anonymousMe.status === 401, '未登录访问 /api/auth/me 返回 401', `状态 ${anonymousMe.status}`)
  const anonymousList = await raw('/bookmarks')
  check(anonymousList.status === 401, '未登录访问 /api/bookmarks 返回 401', `状态 ${anonymousList.status}`)

  const badLogin = await raw('/auth/login', {
    method: 'POST',
    body: { username, password: `${password}-wrong` },
  })
  check(badLogin.status === 401, '错误密码登录返回 401', `状态 ${badLogin.status}`)

  const webLogin = await raw('/auth/login', { method: 'POST', body: { username, password } })
  check(webLogin.status === 200, 'Web 登录返回 200', `状态 ${webLogin.status} ${webLogin.text.slice(0, 120)}`)
  cookieHeader = sessionCookieFrom(webLogin)
  check(Boolean(cookieHeader), 'Web 登录下发 yqm_session Cookie')
  check(
    /httponly/i.test(webLogin.headers.get('set-cookie') || ''),
    '会话 Cookie 带 HttpOnly',
  )
  const webUser = webLogin.payload?.data?.user
  check(Boolean(webUser?.username), 'Web 登录响应含 user.username')
  check(webLogin.payload?.data?.token === undefined, 'Web 登录不返回 token')

  const session = await raw('/auth/session', { cookie: cookieHeader })
  check(session.payload?.data?.user?.username === username, '/api/auth/session Cookie 登录态有效')
  const me = await raw('/auth/me', { cookie: cookieHeader })
  check(me.status === 200 && me.payload?.data?.user?.username === username, '/api/auth/me Cookie 可用')

  const extLogin = await raw('/auth/login', {
    method: 'POST',
    body: { username, password, client: 'extension' },
  })
  check(extLogin.status === 200, '扩展登录返回 200', `状态 ${extLogin.status}`)
  token = extLogin.payload?.data?.token
  check(typeof token === 'string' && token.startsWith('v1.'), '扩展登录返回 v1 Bearer token')
  check(extLogin.headers.get('set-cookie') === null, '扩展登录不设置 Cookie')
  check(Boolean(extLogin.payload?.data?.expiresAt), '扩展登录返回 expiresAt')

  const bearerOverview = await raw('/overview', { bearer: token })
  check(bearerOverview.status === 200, 'Bearer token 访问 /api/overview 成功', `状态 ${bearerOverview.status}`)
  const badBearer = await raw('/overview', { bearer: 'v1.bad.bad' })
  check(badBearer.status === 401, '无效 Bearer token 返回 401', `状态 ${badBearer.status}`)

  section('2. 总览 /api/overview 新形状')
  const overview = await api('/overview')
  check(Array.isArray(overview.summary) && overview.summary.length === 4, 'summary 固定 4 项')
  check(
    overview.summary.map((x) => x.key).join(',') === 'bookmarks,folders,passwords,totp',
    'summary 顺序 bookmarks/folders/passwords/totp',
    overview.summary.map((x) => x.key).join(','),
  )
  check(
    overview.summary.every(
      (x) => typeof x.label === 'string' && typeof x.value === 'number' && typeof x.hint === 'string',
    ),
    'summary 项含 label/value/hint',
  )
  check(
    overview.coverage &&
      typeof overview.coverage.label === 'string' &&
      typeof overview.coverage.bound === 'number' &&
      typeof overview.coverage.total === 'number' &&
      typeof overview.coverage.ratio === 'number',
    'coverage 形状正确',
  )
  check(Array.isArray(overview.recent) && overview.recent.length <= 8, 'recent 为最多 8 条数组')
  check(Array.isArray(overview.system) && overview.system.length >= 4, 'system 至少 4 项')
  const sysKeys = new Set((overview.system || []).map((x) => x.key))
  check(
    ['worker', 'database', 'vault', 'session'].every((k) => sysKeys.has(k)),
    'system 含 worker/database/vault/session',
  )

  section('3. 设置 /api/settings')
  const settingsResp = await api('/settings')
  originalSettings = settingsResp.settings
  check(
    ['both', 'newtab', 'bar'].includes(originalSettings.displayMode) &&
      typeof originalSettings.autofillEnabled === 'boolean' &&
      typeof originalSettings.showLocalBookmarks === 'boolean',
    'GET /api/settings 返回完整默认形状',
    JSON.stringify(originalSettings),
  )
  const patchedSettings = await api('/settings', {
    method: 'PATCH',
    body: { displayMode: 'newtab', autofillEnabled: false, showLocalBookmarks: false },
  })
  check(
    patchedSettings.settings.displayMode === 'newtab' &&
      patchedSettings.settings.autofillEnabled === false &&
      patchedSettings.settings.showLocalBookmarks === false,
    'PATCH /api/settings 保存并返回完整设置',
  )
  const badSettings = await raw('/settings', {
    method: 'PATCH',
    cookie: cookieHeader,
    body: { displayMode: 'invalid-mode' },
  })
  check(badSettings.status === 400, '非法 displayMode 返回 400', `状态 ${badSettings.status}`)
  const restoredSettings = await api('/settings', {
    method: 'PATCH',
    body: originalSettings,
  })
  check(
    restoredSettings.settings.displayMode === originalSettings.displayMode,
    'PATCH /api/settings 恢复原值',
  )

  section('4. 书签 /api/bookmarks（CRUD / 移动 / 重排 / HTML 导入）')
  const beforeBookmarks = await api('/bookmarks')
  for (const node of beforeBookmarks.nodes || []) knownBookmarkIds.add(node.id)

  const folderA = (
    await api('/bookmarks', {
      method: 'POST',
      body: { parentId: null, kind: 'folder', title: `验收文件夹A-${RUN}` },
    })
  ).node
  createdFolderIds.push(folderA.id)
  check(folderA.kind === 'folder' && folderA.parentId === null, '新建顶层文件夹')
  const folderB = (
    await api('/bookmarks', {
      method: 'POST',
      body: { parentId: null, kind: 'folder', title: `验收文件夹B-${RUN}` },
    })
  ).node
  createdFolderIds.push(folderB.id)

  const link1 = (
    await api('/bookmarks', {
      method: 'POST',
      body: {
        parentId: folderA.id,
        kind: 'link',
        title: '验收链接一',
        url: 'https://example.com/path?q=1',
      },
    })
  ).node
  check(link1.parentId === folderA.id && link1.kind === 'link', '在文件夹内新建链接')

  const badUrl = await raw('/bookmarks', {
    method: 'POST',
    cookie: cookieHeader,
    body: { parentId: folderA.id, kind: 'link', title: '坏链接', url: 'javascript:alert(1)' },
  })
  check(badUrl.status === 400, '非 http/https 链接被拒绝（400）', `状态 ${badUrl.status}`)

  const updatedLink = (
    await api(`/bookmarks/${encodeURIComponent(link1.id)}`, {
      method: 'PATCH',
      body: { title: '验收链接一（改）', url: 'https://example.com/updated' },
    })
  ).node
  check(
    updatedLink.title === '验收链接一（改）' && updatedLink.url === 'https://example.com/updated',
    'PATCH 书签标题与网址',
  )

  const link2 = (
    await api('/bookmarks', {
      method: 'POST',
      body: { parentId: folderA.id, kind: 'link', title: '验收链接二', url: 'https://example.org/' },
    })
  ).node

  const moved = await api('/bookmarks/move', {
    method: 'POST',
    body: { id: link2.id, parentId: folderB.id, index: 0 },
  })
  const movedNode = moved.nodes.find((n) => n.id === link2.id)
  check(movedNode?.parentId === folderB.id && movedNode?.sortOrder === 0, '移动链接到另一文件夹 index=0')

  const link3 = (
    await api('/bookmarks', {
      method: 'POST',
      body: { parentId: folderB.id, kind: 'link', title: '验收链接三', url: 'https://example.net/' },
    })
  ).node
  const link4 = (
    await api('/bookmarks', {
      method: 'POST',
      body: { parentId: folderB.id, kind: 'link', title: '验收链接四', url: 'https://example.edu/' },
    })
  ).node

  const reordered = await api('/bookmarks/reorder', {
    method: 'POST',
    body: { parentId: folderB.id, ids: [link4.id, link3.id, link2.id] },
  })
  const bChildren = reordered.nodes
    .filter((n) => n.parentId === folderB.id)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((n) => n.id)
  check(
    bChildren.join(',') === [link4.id, link3.id, link2.id].join(','),
    'reorder 按给定 ids 重写 sort_order',
    bChildren.join(','),
  )

  const cycleMove = await raw('/bookmarks/move', {
    method: 'POST',
    cookie: cookieHeader,
    body: { id: folderB.id, parentId: folderB.id, index: 0 },
  })
  check(cycleMove.status === 400, '拒绝把文件夹移动到自身（400）', `状态 ${cycleMove.status}`)

  const totalBeforeDelete = (await api('/bookmarks')).nodes.length
  const deleted = await api(`/bookmarks/${encodeURIComponent(folderB.id)}`, { method: 'DELETE' })
  check(deleted.deleted === 4, '递归删除文件夹返回 deleted 数量（文件夹 + 3 链接）', String(deleted.deleted))
  createdFolderIds = createdFolderIds.filter((id) => id !== folderB.id)
  const afterDeleteNodes = (await api('/bookmarks')).nodes
  check(
    afterDeleteNodes.length === totalBeforeDelete - deleted.deleted &&
      !afterDeleteNodes.some((n) => [folderB.id, link2.id, link3.id, link4.id].includes(n.id)),
    '递归删除后节点与后代全部消失',
  )

  const beforeImportIds = new Set((await api('/bookmarks')).nodes.map((n) => n.id))
  const importHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
  <DT><H3 ADD_DATE="1700000000" LAST_MODIFIED="1700000000" PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
  <DL><p>
    <DT><H3 ADD_DATE="1700000000">验收导入-${RUN}</H3>
    <DL><p>
      <DT><A HREF="https://example.org/a?x=1&amp;y=2" ADD_DATE="1700000000">A &amp; B</A>
      <DT><A HREF="javascript:alert(1)">bad link</A>
    </DL><p>
    <DT><A HREF="https://example.net/">Example Net</A>
  </DL><p>
</DL><p>`
  const imported = await api('/bookmarks/import', { method: 'POST', body: { html: importHtml } })
  check(imported.added?.folders === 1, 'HTML 导入文件夹计数为 1', JSON.stringify(imported.added))
  check(imported.added?.links === 2, 'HTML 导入链接计数为 2', JSON.stringify(imported.added))
  check(imported.skipped === 1, 'HTML 导入跳过 1 个 javascript: 链接', String(imported.skipped))
  const newTopLevel = (imported.nodes || []).filter(
    (n) => n.parentId === null && !beforeImportIds.has(n.id),
  )
  check(newTopLevel.length >= 2, '导入后顶层出现新节点')
  const importedFolder = newTopLevel.find((n) => n.kind === 'folder' && n.title.includes(RUN))
  const importedAB = (imported.nodes || []).find((n) => n.kind === 'link' && n.title === 'A & B')
  check(Boolean(importedFolder), '导入 HTML 保留文件夹层级与实体解码标题')
  check(Boolean(importedAB), '导入 HTML 解码 &amp; 为 &')
  check(
    (imported.nodes || []).every((n) => n.title !== '书签栏' && n.title !== 'Bookmarks Bar'),
    'Chrome 导出最外层「书签栏」包装被去掉，内容直接成为顶层节点',
  )
  const importedTopLink = newTopLevel.find(
    (n) => n.kind === 'link' && n.title === 'Example Net',
  )
  check(
    importedFolder?.parentId === null && importedTopLink?.parentId === null,
    '书签栏内的文件夹与链接提升为顶层节点',
    `文件夹 parent=${importedFolder?.parentId} 顶层链接 parent=${importedTopLink?.parentId}`,
  )
  for (const node of newTopLevel) {
    await api(`/bookmarks/${encodeURIComponent(node.id)}`, { method: 'DELETE' })
  }
  const cleanedTopLevel = (await api('/bookmarks')).nodes.filter(
    (n) => n.parentId === null && !beforeImportIds.has(n.id),
  )
  check(cleanedTopLevel.length === 0, '清理导入的顶层测试节点')

  section('5. 2FA /api/totp 与验证码')
  const TOTP_SECRET = 'JBSWY3DPEHPK3PXP'
  const totpBase = `yqm-${RUN}.test`
  const totpIssuer = `验收2FA-${RUN}`
  const totpCreated = (
    await api('/totp', {
      method: 'POST',
      body: {
        secret: TOTP_SECRET,
        issuer: totpIssuer,
        account: 'tester@example.com',
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        domain: `yqm-${RUN}.test`,
      },
    })
  ).item
  createdTotpIds.push(totpCreated.id)
  check(
    totpCreated.issuer === totpIssuer &&
      totpCreated.digits === 6 &&
      totpCreated.period === 30 &&
      totpCreated.algorithm === 'SHA1',
    '新建 2FA（Base32）返回元数据',
  )
  check(totpCreated.secret === undefined && totpCreated.secretEnc === undefined, '2FA 响应不返回密钥')

  const invalidSecret = await raw('/totp', {
    method: 'POST',
    cookie: cookieHeader,
    body: { secret: 'not-base32-!!!', issuer: 'bad' },
  })
  check(invalidSecret.status === 400, '非法 Base32 密钥返回 400', `状态 ${invalidSecret.status}`)

  const totpList = await api('/totp')
  check(totpList.items.some((x) => x.id === totpCreated.id), 'GET /api/totp 列出新建条目')
  check(
    totpList.items.every((x) => x.secret === undefined && x.secretEnc === undefined),
    'GET /api/totp 不泄露密钥',
  )

  const codes = await api('/totp/codes')
  const myCode = codes.entries.find((x) => x.id === totpCreated.id)
  check(Boolean(myCode), 'GET /api/totp/codes 包含新建条目')
  if (myCode) {
    const expectedCurrent = totpAt(TOTP_SECRET, codes.now, { period: 30, digits: 6, algorithm: 'SHA1' })
    const expectedNext = totpAt(TOTP_SECRET, codes.now + 30, { period: 30, digits: 6, algorithm: 'SHA1' })
    check(myCode.currentCode === expectedCurrent, 'currentCode 与独立 TOTP 计算一致')
    check(myCode.nextCode === expectedNext, 'nextCode 与独立 TOTP(now+period) 一致')
    check(
      myCode.remaining === 30 - (codes.now % 30) && myCode.remaining >= 1 && myCode.remaining <= 30,
      'remaining 与服务器 now 对齐',
    )
  }

  const patchedTotp = (
    await api(`/totp/${encodeURIComponent(totpCreated.id)}`, {
      method: 'PATCH',
      body: { issuer: `${totpIssuer}-改`, digits: 8, period: 60, algorithm: 'SHA256' },
    })
  ).item
  check(patchedTotp.digits === 8 && patchedTotp.period === 60 && patchedTotp.algorithm === 'SHA256', 'PATCH 2FA 算法/位数/周期')
  check(patchedTotp.secret === undefined, 'PATCH 2FA 响应不返回密钥')

  // 分享导出仅 Web 管理员会话可用：这里只带 Cookie（api() 同时带扩展 Bearer，会被判为扩展令牌）。
  const totpShareRes = await raw(`/totp/${encodeURIComponent(totpCreated.id)}/export`, {
    method: 'POST',
    cookie: cookieHeader,
    body: {},
  })
  const totpShare = totpShareRes.payload?.data || {}
  check(totpShareRes.status === 200, 'Web 会话导出 2FA 分享链接返回 200', `状态 ${totpShareRes.status}`)
  const shareUrl = new URL(totpShare.otpauth || '')
  check(
    typeof totpShare.otpauth === 'string' && totpShare.otpauth.startsWith('otpauth://totp/'),
    'POST /api/totp/:id/export 返回 otpauth 链接',
  )
  check(
    shareUrl.searchParams.get('secret') === TOTP_SECRET &&
      shareUrl.searchParams.get('issuer') === `${totpIssuer}-改` &&
      shareUrl.searchParams.get('algorithm') === 'SHA256' &&
      shareUrl.searchParams.get('digits') === '8' &&
      shareUrl.searchParams.get('period') === '60',
    '2FA 导出链接携带密钥与修改后的参数',
  )
  check(
    decodeURIComponent(shareUrl.pathname.replace(/^\/+/, '')) === `${totpIssuer}-改:tester@example.com`,
    '2FA 导出链接标签为 issuer:account',
  )
  check(totpShare.item?.secret === undefined && totpShare.item?.secretEnc === undefined, '2FA 导出响应 item 不重复携带密钥字段')
  const exportWithoutAuth = await raw(`/totp/${encodeURIComponent(totpCreated.id)}/export`, {
    method: 'POST',
    body: {},
  })
  check(exportWithoutAuth.status === 401, '未登录导出 2FA 分享链接返回 401', `状态 ${exportWithoutAuth.status}`)
  const codes8 = await api('/totp/codes')
  const myCode8 = codes8.entries.find((x) => x.id === totpCreated.id)
  if (myCode8) {
    const expected = totpAt(TOTP_SECRET, codes8.now, { period: 60, digits: 8, algorithm: 'SHA256' })
    check(myCode8.currentCode === expected && myCode8.currentCode.length === 8, '修改后 8 位 SHA256 验证码正确')
  } else {
    fail('修改后 codes 含条目', '未找到条目')
  }

  section('6. 密码 /api/passwords（加密存储、reveal、编辑、关联 2FA）')
  const site = `验收站点-${RUN}`
  const secretPassword = `P@ss-${RUN}-!`
  const secretNotes = `备注-${RUN}`
  const createdPassword = (
    await api('/passwords', {
      method: 'POST',
      body: {
        site,
        url: `https://www.${totpBase}/login`,
        username: 'tester',
        password: secretPassword,
        notes: secretNotes,
        totpId: totpCreated.id,
      },
    })
  ).item
  createdPasswordIds.push(createdPassword.id)
  check(createdPassword.id && createdPassword.totpId === totpCreated.id, '新建密码并绑定 2FA')
  check(
    createdPassword.domain === totpBase,
    '按 url 去掉 www. 推导 domain',
    `实际 ${createdPassword.domain}`,
  )
  check(
    createdPassword.password === undefined &&
      createdPassword.passwordEnc === undefined &&
      createdPassword.notes === undefined &&
      createdPassword.notesEnc === undefined,
    '密码列表项不返回密码/备注明文或密文',
  )

  const passwordList = await api('/passwords')
  check(passwordList.items.some((x) => x.id === createdPassword.id), 'GET /api/passwords 列出新建条目')
  check(
    passwordList.items.every(
      (x) =>
        x.password === undefined &&
        x.passwordEnc === undefined &&
        x.notes === undefined &&
        x.notesEnc === undefined,
    ),
    'GET /api/passwords 不返回明文/密文',
  )

  const revealed = await api(`/passwords/${encodeURIComponent(createdPassword.id)}/reveal`, {
    method: 'POST',
    body: {},
  })
  check(revealed.password === secretPassword && revealed.notes === secretNotes, 'reveal 解密返回密码与备注')

  const newPassword = `N3w-${RUN}-#`
  const updatedPassword = (
    await api(`/passwords/${encodeURIComponent(createdPassword.id)}`, {
      method: 'PATCH',
      body: { password: newPassword, notes: '', username: 'tester-2' },
    })
  ).item
  check(updatedPassword.username === 'tester-2', 'PATCH 密码账号')
  const revealed2 = await api(`/passwords/${encodeURIComponent(createdPassword.id)}/reveal`, {
    method: 'POST',
    body: {},
  })
  check(revealed2.password === newPassword && revealed2.notes === '', 'PATCH 修改密码并清空备注')

  const unchanged = await api(`/passwords/${encodeURIComponent(createdPassword.id)}`, {
    method: 'PATCH',
    body: { password: '' },
  })
  check(unchanged.item.id === createdPassword.id, 'PATCH 密码留空不改')
  const revealed3 = await api(`/passwords/${encodeURIComponent(createdPassword.id)}/reveal`, {
    method: 'POST',
    body: {},
  })
  check(revealed3.password === newPassword, '留空 PATCH 后密码保持不变')

  const touched = await api(`/passwords/${encodeURIComponent(createdPassword.id)}/touch`, {
    method: 'POST',
    body: {},
  })
  check(
    touched.success === true && typeof touched.lastUsedAt === 'string' && touched.lastUsedAt !== '',
    'POST /api/passwords/:id/touch 记录最近登录成功时间',
  )
  const touchedItem = (await api('/passwords')).items.find((x) => x.id === createdPassword.id)
  check(touchedItem?.lastUsedAt === touched.lastUsedAt, '密码列表返回 lastUsedAt（最近登录成功）')

  section('6b. Chrome 密码 CSV 导入')
  const beforeImportPasswords = new Set((await api('/passwords')).items.map((x) => x.id))
  const importCsv =
    '\uFEFFname,url,username,password,note\r\n' +
    '"GitHub","https://github.com/login","octocat","P@ss, ""quoted""","备注第一行\n第二行"\r\n' +
    ',https://www.example.org/login,alice,secret123,\r\n' +
    '"NoUserSite","https://nouser.example.com/","","nouserpass",""\r\n' +
    '"NoPassSite","https://nopass.example.com/","bob","",""\r\n' +
    '"GitHub","https://github.com/login","octocat","P@ss, ""quoted""","备注第一行\n第二行"\r\n' +
    '"安卓应用","android://hash@com.example.app/","bob","app-pass",""\r\n'
  const previewPasswords = await api('/passwords/import/preview', {
    method: 'POST',
    body: { csv: importCsv },
  })
  check(
    previewPasswords.total === 6 &&
      previewPasswords.added === 4 &&
      previewPasswords.skipped === 2 &&
      previewPasswords.duplicates === 1 &&
      previewPasswords.invalid === 1,
    'Chrome CSV 导入预览返回统计（6 读取 / 4 将导入 / 2 跳过）',
    JSON.stringify(previewPasswords),
  )
  const afterPreviewPasswords = await api('/passwords')
  check(
    afterPreviewPasswords.items.length === beforeImportPasswords.size,
    'Chrome CSV 预览不写入任何密码',
  )
  const importedPasswords = await api('/passwords/import', {
    method: 'POST',
    body: { csv: importCsv },
  })
  check(importedPasswords.total === 6, 'Chrome CSV：读取 6 条数据行', JSON.stringify(importedPasswords))
  check(importedPasswords.added === 4, 'Chrome CSV：新增 4 条密码', JSON.stringify(importedPasswords))
  check(importedPasswords.duplicates === 1, 'Chrome CSV：文件内重复跳过 1 条', JSON.stringify(importedPasswords))
  check(importedPasswords.invalid === 1, 'Chrome CSV：空密码等无效行跳过 1 条', JSON.stringify(importedPasswords))
  check(
    importedPasswords.skipped === importedPasswords.duplicates + importedPasswords.invalid,
    'Chrome CSV：skipped = duplicates + invalid',
  )
  const afterImportPasswords = await api('/passwords')
  const newPasswordItems = afterImportPasswords.items.filter((x) => !beforeImportPasswords.has(x.id))
  for (const item of newPasswordItems) createdPasswordIds.push(item.id)
  check(newPasswordItems.length === 4, 'Chrome CSV：密码列表新增 4 条', String(newPasswordItems.length))
  const githubItem = newPasswordItems.find((x) => x.site === 'GitHub')
  const fallbackSiteItem = newPasswordItems.find((x) => x.site === 'www.example.org')
  const noUserItem = newPasswordItems.find((x) => x.site === 'NoUserSite')
  const androidItem = newPasswordItems.find((x) => x.site === '安卓应用')
  check(
    githubItem?.domain === 'github.com' &&
      githubItem?.username === 'octocat' &&
      githubItem?.url === 'https://github.com/login',
    'Chrome CSV：站点/域名/账号/网址正确',
  )
  check(Boolean(fallbackSiteItem) && fallbackSiteItem.domain === 'example.org', 'Chrome CSV：name 为空回退 URL 主机名并推导域名')
  check(Boolean(noUserItem) && noUserItem.username === '' && noUserItem.domain === 'nouser.example.com', 'Chrome CSV：空账号条目可导入')
  check(Boolean(androidItem) && androidItem.url === null, 'Chrome CSV：非 http(s) URL 不保留原始协议')
  check(!newPasswordItems.some((x) => x.site === 'NoPassSite'), 'Chrome CSV：空密码条目未入库')
  check(
    newPasswordItems.every(
      (x) => x.password === undefined && x.passwordEnc === undefined && x.notes === undefined,
    ),
    'Chrome CSV 导入响应/列表不返回明文或密文',
  )
  if (githubItem) {
    const githubReveal = await api(`/passwords/${encodeURIComponent(githubItem.id)}/reveal`, {
      method: 'POST',
      body: {},
    })
    check(
      githubReveal.password === 'P@ss, "quoted"' && githubReveal.notes === '备注第一行\n第二行',
      'Chrome CSV：引号/逗号/字段内换行与备注正确解密还原',
      JSON.stringify(githubReveal),
    )
  }
  const reimportPasswords = await api('/passwords/import', {
    method: 'POST',
    body: { csv: importCsv },
  })
  check(
    reimportPasswords.added === 0 &&
      reimportPasswords.total === 6 &&
      reimportPasswords.duplicates === 5 &&
      reimportPasswords.invalid === 1,
    'Chrome CSV：重复导入按 domain+username+password 去重',
    JSON.stringify(reimportPasswords),
  )
  const badCsvHeader = await raw('/passwords/import', {
    method: 'POST',
    cookie: cookieHeader,
    body: { csv: 'foo,bar\n1,2' },
  })
  check(badCsvHeader.status === 400 && badCsvHeader.payload?.error?.code === 'INVALID_CSV', 'Chrome CSV：非法表头返回 400 INVALID_CSV')
  const missingCsv = await raw('/passwords/import', {
    method: 'POST',
    cookie: cookieHeader,
    body: {},
  })
  check(missingCsv.status === 400, 'Chrome CSV：缺少 csv 返回 400', `状态 ${missingCsv.status}`)
  const unauthCsvImport = await raw('/passwords/import', {
    method: 'POST',
    body: { csv: 'name,url,username,password\nA,https://a.test/,u,p' },
  })
  check(unauthCsvImport.status === 401, 'Chrome CSV：未登录导入返回 401', `状态 ${unauthCsvImport.status}`)

  section('7. 扩展取凭据与域名匹配')
  const extMatch = await api(
    `/extension/credentials?domain=${encodeURIComponent(`login.${totpBase}`)}`,
    { bearer: token },
  )
  const matchedCredential = extMatch.credentials.find((x) => x.id === createdPassword.id)
  check(Boolean(matchedCredential), '扩展凭据：子域查询命中密码')
  check(matchedCredential?.password === newPassword, '扩展凭据：返回解密后的密码')
  check(extMatch.totp.some((x) => x.id === totpCreated.id), '扩展凭据：返回关联的 2FA 条目与验证码')
  check(extMatch.totp.every((x) => typeof x.currentCode === 'string' && x.currentCode.length === 8), '扩展凭据 2FA 码为当前 8 位')

  const extMiss = await api(`/extension/credentials?domain=${encodeURIComponent(`not${totpBase}`)}`, {
    bearer: token,
  })
  check(!extMiss.credentials.some((x) => x.id === createdPassword.id), '域名匹配遵守点号边界（not 前缀不命中）')
  check(!extMiss.credentials.some((x) => x.password === newPassword), '未命中域名不返回该密码')

  const missingDomain = await raw('/extension/credentials', { bearer: token })
  check(missingDomain.status === 400, '扩展凭据缺少 domain 返回 400', `状态 ${missingDomain.status}`)

  section('8. 删除与解除绑定')
  await api(`/totp/${encodeURIComponent(totpCreated.id)}`, { method: 'DELETE' })
  createdTotpIds = createdTotpIds.filter((id) => id !== totpCreated.id)
  const afterTotpDelete = await api('/passwords')
  const unbound = afterTotpDelete.items.find((x) => x.id === createdPassword.id)
  check(unbound?.totpId === null, '删除 2FA 后密码条目 totpId 自动置 null')

  await api(`/passwords/${encodeURIComponent(createdPassword.id)}`, { method: 'DELETE' })
  createdPasswordIds = createdPasswordIds.filter((id) => id !== createdPassword.id)
  const afterDeletePassword = await api('/passwords')
  check(!afterDeletePassword.items.some((x) => x.id === createdPassword.id), '删除密码条目')

  await api(`/bookmarks/${encodeURIComponent(folderA.id)}`, { method: 'DELETE' })
  createdFolderIds = createdFolderIds.filter((id) => id !== folderA.id)
  knownBookmarkIds.delete(folderA.id)
  const afterFolderA = await api('/bookmarks')
  check(!afterFolderA.nodes.some((n) => n.id === folderA.id || n.id === link1.id), '删除文件夹A及其中链接')

  section('9. 客户端管理、客户端密钥登录与本地书签源同步')
  const globalBeforeClients = (await api('/settings')).settings
  const clientA = await api('/clients', {
    method: 'POST',
    body: { name: `验收客户端A-${RUN}` },
  })
  createdClientIds.push(clientA.item.id)
  check(
    typeof clientA.key === 'string' &&
      /^yqm_[A-Za-z0-9_-]{40,}$/.test(clientA.key) &&
      clientA.item.keyHint.endsWith(clientA.key.slice(-4)),
    '创建客户端返回客户端密钥与掩码提示',
    JSON.stringify({ keyHint: clientA.item.keyHint, keyLength: clientA.key?.length }),
  )
  check(
    clientA.item.displayMode === 'both' &&
      clientA.item.autofillEnabled === true &&
      clientA.item.showLocalBookmarks === true &&
      clientA.item.bookmarkSource === false,
    '新客户端默认设置 both / 自动填充开 / 本地书签区开 / 非书签源',
  )
  const clientsList = await api('/clients')
  const listedA = clientsList.items.find((x) => x.id === clientA.item.id)
  check(
    Boolean(listedA) &&
      listedA.key === undefined &&
      listedA.keyEnc === undefined &&
      listedA.keyHash === undefined,
    'GET /api/clients 不返回密钥明文/密文',
  )
  check(
    listedA?.online === false &&
      listedA?.lastSeenAt === null &&
      listedA?.lastSyncAt === null &&
      listedA?.lastSyncStatus === null &&
      listedA?.lastSyncError === null,
    '新客户端无在线/同步记录（online=false, lastSeenAt=null, lastSyncStatus=null）',
  )
  const revealedA = await api(`/clients/${encodeURIComponent(clientA.item.id)}/reveal-key`, {
    method: 'POST',
    body: {},
  })
  check(revealedA.key === clientA.key, 'reveal-key 返回与创建时一致的客户端密钥')

  const loginA = await raw('/auth/client-login', {
    method: 'POST',
    body: { key: clientA.key },
  })
  check(loginA.status === 200, '客户端密钥登录返回 200', `状态 ${loginA.status} ${loginA.text.slice(0, 120)}`)
  const clientTokenA = loginA.payload?.data?.token
  check(typeof clientTokenA === 'string' && clientTokenA.startsWith('v1.'), '客户端密钥登录返回 v1 token')
  check(loginA.headers.get('set-cookie') === null, '客户端密钥登录不设置 Web Cookie')
  const clientUserA = loginA.payload?.data?.user
  check(
    clientUserA?.role === 'client' &&
      clientUserA?.roleLabel === '扩展客户端' &&
      loginA.payload?.data?.client?.id === clientA.item.id,
    '客户端登录返回客户端身份与 client 信息',
    JSON.stringify(clientUserA),
  )
  const clientSessionA = await raw('/auth/session', { bearer: clientTokenA })
  check(
    clientSessionA.status === 200 &&
      clientSessionA.payload?.data?.user?.role === 'client' &&
      clientSessionA.payload?.data?.user?.displayName === clientA.item.name,
    '客户端 token 可通过 /api/auth/session 读取身份',
  )
  const clientSettingsA1 = await apiAs(clientTokenA, '/settings')
  check(
    clientSettingsA1.settings.displayMode === 'both' &&
      clientSettingsA1.settings.autofillEnabled === true &&
      clientSettingsA1.settings.showLocalBookmarks === true &&
      clientSettingsA1.settings.bookmarkSource === false,
    '客户端 token 读取 /api/settings 得到自己的独立设置',
    JSON.stringify(clientSettingsA1),
  )
  const clientAfterLogin = (await api('/clients')).items.find((x) => x.id === clientA.item.id)
  check(
    clientAfterLogin?.online === true &&
      typeof clientAfterLogin?.lastSeenAt === 'string' &&
      clientAfterLogin.lastSeenAt !== '',
    '客户端请求后显示在线（online=true, lastSeenAt 有值）',
  )
  const clientCannotManage = await raw('/clients', { bearer: clientTokenA })
  check(clientCannotManage.status === 403, '客户端 token 无权访问客户端管理（403）', `状态 ${clientCannotManage.status}`)
  const clientCannotExport =
    createdTotpIds.length > 0
      ? await raw(`/totp/${encodeURIComponent(createdTotpIds[0])}/export`, {
          method: 'POST',
          body: {},
          bearer: clientTokenA,
        })
      : await raw(`/totp/${encodeURIComponent(totpCreated.id)}/export`, {
          method: 'POST',
          body: {},
          bearer: clientTokenA,
        })
  check(
    clientCannotExport.status === 403 && clientCannotExport.payload?.error?.code === 'FORBIDDEN',
    '客户端 token 不能导出 2FA 分享链接（403）',
    `状态 ${clientCannotExport.status}`,
  )
  const clientCannotPatchSettings = await raw('/settings', {
    method: 'PATCH',
    bearer: clientTokenA,
    body: { displayMode: 'bar' },
  })
  check(clientCannotPatchSettings.status === 403, '客户端 token 无权 PATCH 全局设置（403）', `状态 ${clientCannotPatchSettings.status}`)

  const renamedA = `验收客户端A改-${RUN}`
  const updatedA = await api(`/clients/${encodeURIComponent(clientA.item.id)}`, {
    method: 'PATCH',
    body: { name: renamedA, displayMode: 'bar', autofillEnabled: false, showLocalBookmarks: false },
  })
  check(
    updatedA.item.name === renamedA &&
      updatedA.item.displayMode === 'bar' &&
      updatedA.item.autofillEnabled === false &&
      updatedA.item.showLocalBookmarks === false &&
      updatedA.item.bookmarkSource === false,
    'PATCH 客户端修改名称与独立设置',
  )
  const clientSettingsA2 = await apiAs(clientTokenA, '/settings')
  check(
    clientSettingsA2.settings.displayMode === 'bar' &&
      clientSettingsA2.settings.autofillEnabled === false &&
      clientSettingsA2.settings.showLocalBookmarks === false,
    '管理员修改客户端设置后，该客户端 token 立即读到新设置',
  )
  const globalAfterClientPatch = (await api('/settings')).settings
  check(
    globalAfterClientPatch.displayMode === globalBeforeClients.displayMode &&
      globalAfterClientPatch.autofillEnabled === globalBeforeClients.autofillEnabled &&
      globalAfterClientPatch.showLocalBookmarks === globalBeforeClients.showLocalBookmarks,
    '客户端独立设置不影响 Web 全局设置',
  )

  const clientB = await api('/clients', {
    method: 'POST',
    body: { name: `验收客户端B-${RUN}` },
  })
  createdClientIds.push(clientB.item.id)
  const loginB = await raw('/auth/client-login', { method: 'POST', body: { key: clientB.key } })
  const clientTokenB = loginB.payload?.data?.token
  check(loginB.status === 200 && Boolean(clientTokenB), '第二个客户端使用自己的密钥登录成功')
  await api(`/clients/${encodeURIComponent(clientB.item.id)}`, {
    method: 'PATCH',
    body: { bookmarkSource: true, displayMode: 'bar' },
  })
  const settingsB1 = await apiAs(clientTokenB, '/settings')
  check(settingsB1.settings.bookmarkSource === true && settingsB1.settings.displayMode === 'bar', '开启客户端B为本地书签源')
  await api(`/clients/${encodeURIComponent(clientA.item.id)}`, {
    method: 'PATCH',
    body: { bookmarkSource: true, displayMode: 'newtab' },
  })
  const clientsAfterSourceSwitch = await api('/clients')
  const modeA = clientsAfterSourceSwitch.items.find((x) => x.id === clientA.item.id)
  const modeB = clientsAfterSourceSwitch.items.find((x) => x.id === clientB.item.id)
  check(
    modeA?.bookmarkSource === true && modeA?.displayMode === 'newtab' && modeB?.bookmarkSource === false,
    '同一时间只允许一个本地书签源：开启A后自动关闭B',
    JSON.stringify({ a: modeA?.bookmarkSource, b: modeB?.bookmarkSource }),
  )
  const settingsB2 = await apiAs(clientTokenB, '/settings')
  check(settingsB2.settings.bookmarkSource === false, '客户端B随即读到源已关闭')
  check(
    (await apiAs(clientTokenA, '/settings')).settings.bookmarkSource === true,
    '客户端A读到本地书签源已开启',
  )

  const adminSync = await raw('/client/bookmarks/sync', {
    method: 'POST',
    cookie: cookieHeader,
    body: { tree: [] },
  })
  check(adminSync.status === 403, '管理员 Cookie 不能调用客户端书签同步（403）', `状态 ${adminSync.status}`)
  const nonSourceSync = await raw('/client/bookmarks/sync', {
    method: 'POST',
    bearer: clientTokenB,
    body: { tree: [{ kind: 'link', title: 'x', url: 'https://x.test/' }] },
  })
  check(
    nonSourceSync.status === 403 && nonSourceSync.payload?.error?.code === 'SYNC_NOT_ENABLED',
    '未开启本地书签源的客户端同步返回 403 SYNC_NOT_ENABLED',
    `状态 ${nonSourceSync.status} ${nonSourceSync.text.slice(0, 100)}`,
  )

  const preSyncCount = (await api('/bookmarks')).nodes.length
  if (preSyncCount === 0) {
    const syncTree = [
      {
        kind: 'folder',
        title: `同步文件夹-${RUN}`,
        children: [
          { kind: 'link', title: '同步书签一', url: 'https://sync.example.com/a' },
          { kind: 'link', title: '坏协议', url: 'javascript:alert(1)' },
        ],
      },
      { kind: 'link', title: '顶层同步书签', url: 'https://top.example.com/' },
    ]
    const synced1 = await apiAs(clientTokenA, '/client/bookmarks/sync', {
      method: 'POST',
      body: { tree: syncTree },
    })
    check(
      synced1.synced === true && synced1.folders === 1 && synced1.links === 2 && synced1.skipped === 1,
      '本地书签源同步：整体替换云端书签并统计',
      JSON.stringify(synced1),
    )
    const clientAfterSync1 = (await api('/clients')).items.find((x) => x.id === clientA.item.id)
    check(
      clientAfterSync1?.lastSyncStatus === 'success' &&
        clientAfterSync1?.lastSyncAt === synced1.syncedAt &&
        clientAfterSync1?.lastSyncFolders === 1 &&
        clientAfterSync1?.lastSyncLinks === 2 &&
        clientAfterSync1?.lastSyncSkipped === 1 &&
        clientAfterSync1?.lastSyncError === null &&
        clientAfterSync1?.online === true,
      '同步成功后客户端记录时间/状态/文件夹/书签/跳过数并保持在线',
      JSON.stringify({
        status: clientAfterSync1?.lastSyncStatus,
        folders: clientAfterSync1?.lastSyncFolders,
        links: clientAfterSync1?.lastSyncLinks,
        skipped: clientAfterSync1?.lastSyncSkipped,
      }),
    )
    const badSyncTree = await raw('/client/bookmarks/sync', {
      method: 'POST',
      bearer: clientTokenA,
      body: { tree: 'not-an-array' },
    })
    check(badSyncTree.status === 400, '本地书签源同步：非法 tree 返回 400', `状态 ${badSyncTree.status}`)
    const clientAfterSyncError = (await api('/clients')).items.find((x) => x.id === clientA.item.id)
    check(
      clientAfterSyncError?.lastSyncStatus === 'error' &&
        typeof clientAfterSyncError?.lastSyncError === 'string' &&
        clientAfterSyncError.lastSyncError.includes('tree'),
      '同步失败后客户端记录失败状态与原因（lastSyncStatus=error / lastSyncError）',
      JSON.stringify({
        status: clientAfterSyncError?.lastSyncStatus,
        error: clientAfterSyncError?.lastSyncError,
      }),
    )
    const nodesAfterSync1 = (await api('/bookmarks')).nodes
    for (const n of nodesAfterSync1.filter((x) => x.parentId === null)) {
      createdSyncBookmarkIds.push(n.id)
    }
    const syncFolder = nodesAfterSync1.find((n) => n.title === `同步文件夹-${RUN}`)
    const syncChild = nodesAfterSync1.find((n) => n.title === '同步书签一')
    const syncTopLink = nodesAfterSync1.find((n) => n.title === '顶层同步书签')
    check(
      nodesAfterSync1.length === 3 &&
        syncFolder?.parentId === null &&
        syncChild?.parentId === syncFolder?.id &&
        syncTopLink?.parentId === null,
      '同步后保留文件夹层级与顶层书签，且不出现书签栏包装',
    )
    const synced2 = await apiAs(clientTokenA, '/client/bookmarks/sync', {
      method: 'POST',
      body: { tree: [{ kind: 'link', title: '第二次同步书签', url: 'https://second.example.com/' }] },
    })
    const nodesAfterSync2 = (await api('/bookmarks')).nodes
    for (const n of nodesAfterSync2.filter((x) => x.parentId === null)) {
      createdSyncBookmarkIds.push(n.id)
    }
    check(
      synced2.links === 1 &&
        nodesAfterSync2.length === 1 &&
        nodesAfterSync2[0].title === '第二次同步书签',
      '再次同步为整体镜像替换（旧云端书签被替换）',
    )
    const clientAfterSync2 = (await api('/clients')).items.find((x) => x.id === clientA.item.id)
    check(
      clientAfterSync2?.lastSyncStatus === 'success' &&
        clientAfterSync2?.lastSyncFolders === 0 &&
        clientAfterSync2?.lastSyncLinks === 1 &&
        clientAfterSync2?.lastSyncError === null,
      '再次同步成功后失败状态被清空并更新条数',
    )
    for (const n of nodesAfterSync2.filter((x) => x.parentId === null)) {
      await api(`/bookmarks/${encodeURIComponent(n.id)}`, { method: 'DELETE' })
    }
    check((await api('/bookmarks')).nodes.length === 0, '清理本地书签源同步测试数据')
  } else {
    console.log(`  [跳过] 本地已有 ${preSyncCount} 个书签，跳过会覆盖书签的镜像同步测试`)
  }

  const rotatedA = await api(`/clients/${encodeURIComponent(clientA.item.id)}/rotate-key`, {
    method: 'POST',
    body: {},
  })
  check(
    typeof rotatedA.key === 'string' &&
      rotatedA.key !== clientA.key &&
      rotatedA.item.keyHint.endsWith(rotatedA.key.slice(-4)),
    '重置客户端密钥返回新密钥与新掩码',
  )
  const oldTokenAfterRotate = await raw('/settings', { bearer: clientTokenA })
  check(oldTokenAfterRotate.status === 401, '重置密钥后旧客户端令牌立即失效（401）', `状态 ${oldTokenAfterRotate.status}`)
  const oldKeyLogin = await raw('/auth/client-login', { method: 'POST', body: { key: clientA.key } })
  check(oldKeyLogin.status === 401, '重置密钥后旧密钥登录失败（401）', `状态 ${oldKeyLogin.status}`)
  const newLoginA = await raw('/auth/client-login', { method: 'POST', body: { key: rotatedA.key } })
  const clientTokenA2 = newLoginA.payload?.data?.token
  check(newLoginA.status === 200 && typeof clientTokenA2 === 'string', '重置后的新密钥可正常登录')
  const rotatedSettings = await apiAs(clientTokenA2, '/settings')
  check(
    rotatedSettings.settings.displayMode === 'newtab' &&
      rotatedSettings.settings.autofillEnabled === false &&
      rotatedSettings.settings.bookmarkSource === true,
    '新密钥登录后仍读取该客户端原有独立设置',
  )

  await api(`/clients/${encodeURIComponent(clientB.item.id)}`, { method: 'DELETE' })
  createdClientIds = createdClientIds.filter((id) => id !== clientB.item.id)
  const tokenBAfterDelete = await raw('/settings', { bearer: clientTokenB })
  check(tokenBAfterDelete.status === 401, '删除客户端后其旧令牌立即失效（401）', `状态 ${tokenBAfterDelete.status}`)
  const keyBAfterDelete = await raw('/auth/client-login', { method: 'POST', body: { key: clientB.key } })
  check(keyBAfterDelete.status === 401, '删除客户端后其密钥登录失败（401）', `状态 ${keyBAfterDelete.status}`)
  await api(`/clients/${encodeURIComponent(clientA.item.id)}`, { method: 'DELETE' })
  createdClientIds = createdClientIds.filter((id) => id !== clientA.item.id)
  const tokenAAfterDelete = await raw('/settings', { bearer: clientTokenA2 })
  check(tokenAAfterDelete.status === 401, '删除客户端A后其令牌立即失效（401）', `状态 ${tokenAAfterDelete.status}`)

  const badClientLogin = await raw('/auth/client-login', {
    method: 'POST',
    body: { key: `yqm_${'x'.repeat(43)}` },
  })
  check(
    badClientLogin.status === 401 && badClientLogin.payload?.error?.code === 'INVALID_CLIENT_KEY',
    '错误客户端密钥登录返回 401 INVALID_CLIENT_KEY',
    `状态 ${badClientLogin.status}`,
  )
  const missingClientLogin = await raw('/auth/client-login', { method: 'POST', body: {} })
  check(missingClientLogin.status === 400, '缺少客户端密钥返回 400', `状态 ${missingClientLogin.status}`)
  const remainingClients = (await api('/clients')).items.filter(
    (x) => x.id === clientA.item.id || x.id === clientB.item.id,
  )
  check(remainingClients.length === 0, '删除后客户端不再出现在列表')
  const globalAfterClients = (await api('/settings')).settings
  check(
    globalAfterClients.displayMode === globalBeforeClients.displayMode &&
      globalAfterClients.autofillEnabled === globalBeforeClients.autofillEnabled &&
      globalAfterClients.showLocalBookmarks === globalBeforeClients.showLocalBookmarks,
    '客户端测试结束后 Web 全局设置保持不变',
  )

  section('10. Web 退出登录')
  const logout = await raw('/auth/logout', { method: 'POST', cookie: cookieHeader })
  check(logout.status === 200, 'POST /api/auth/logout 返回 200', `状态 ${logout.status}`)
  const cleared = logout.headers.get('set-cookie') || ''
  check(/yqm_session=;/.test(cleared) || /Max-Age=0/i.test(cleared), '退出登录清除 Cookie')
  const sessionAfterLogout = await raw('/auth/session', { cookie: cookieHeader })
  check(sessionAfterLogout.status === 200, '退出后匿名 /api/auth/session 仍返回 200', `状态 ${sessionAfterLogout.status}`)
}

async function cleanup() {
  if (cookieHeader) {
    for (const id of createdFolderIds.filter(Boolean)) {
      try {
        await api(`/bookmarks/${encodeURIComponent(id)}`, { method: 'DELETE' })
      } catch {
        // 清理尽力而为
      }
    }
    for (const id of createdPasswordIds.filter(Boolean)) {
      try {
        await api(`/passwords/${encodeURIComponent(id)}`, { method: 'DELETE' })
      } catch {
        // 清理尽力而为
      }
    }
    for (const id of createdTotpIds.filter(Boolean)) {
      try {
        await api(`/totp/${encodeURIComponent(id)}`, { method: 'DELETE' })
      } catch {
        // 清理尽力而为
      }
    }
    for (const id of createdClientIds.filter(Boolean)) {
      try {
        await api(`/clients/${encodeURIComponent(id)}`, { method: 'DELETE' })
      } catch {
        // 清理尽力而为
      }
    }
    for (const id of createdSyncBookmarkIds.filter(Boolean)) {
      try {
        await api(`/bookmarks/${encodeURIComponent(id)}`, { method: 'DELETE' })
      } catch {
        // 清理尽力而为（可能已被更早的清理/递归删除）
      }
    }
    if (originalSettings) {
      try {
        await api('/settings', { method: 'PATCH', body: originalSettings })
      } catch {
        // 清理尽力而为
      }
    }
  }
}

try {
  await run()
} catch (error) {
  failCount += 1
  failures.push(`脚本中断：${error.message}`)
  console.error(`\n[中断] ${error.message}`)
} finally {
  await cleanup()
}

console.log(`\n===== 验收结果：通过 ${passCount} 项，失败 ${failCount} 项 =====`)
if (failures.length > 0) {
  for (const item of failures) console.error(` - ${item}`)
  process.exitCode = 1
} else {
  console.log('全部接口检查通过。')
}
