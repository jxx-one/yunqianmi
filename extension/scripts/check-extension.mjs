#!/usr/bin/env node
/**
 * 云签密 Chrome 扩展静态检查（零依赖）。
 * 运行：node extension/scripts/check-extension.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const selfRelative = 'scripts/check-extension.mjs'
const allowedBookmarkMethods = new Set(['getTree', 'get', 'getChildren', 'getSubTree', 'search'])
const allowedPermissions = ['bookmarks', 'contextMenus', 'scripting', 'storage', 'tabs']

let failures = 0
let checks = 0

function section(title) {
  process.stdout.write(`\n${title}\n`)
}

function ok(label) {
  checks += 1
  process.stdout.write(`  [OK]   ${label}\n`)
}

function fail(label, detail = '') {
  checks += 1
  failures += 1
  process.stdout.write(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}\n`)
}

function assert(condition, label, detail = '') {
  if (condition) ok(label)
  else fail(label, detail)
}

function rel(file) {
  return path.relative(root, file).replaceAll('\\', '/')
}

function walk(dir, output = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, output)
    else output.push(full)
  }
  return output
}

const allFiles = walk(root)
const files = new Set(allFiles.map(rel))
const jsFiles = allFiles.filter((file) => file.endsWith('.js'))
const htmlFiles = allFiles.filter((file) => file.endsWith('.html'))
const cssFiles = allFiles.filter((file) => file.endsWith('.css'))
const iconFiles = allFiles.filter((file) => /[\\/]icons[\\/].*\.png$/i.test(file))

function readText(file) {
  return fs.readFileSync(file, 'utf8')
}

/* ------------------------------------------------------------------ */
/* 1. 必需文件与 manifest                                               */
/* ------------------------------------------------------------------ */
section('1. 交付文件与 manifest')

const required = [
  'manifest.json',
  'background.js',
  'lib/api.js',
  'lib/domain.js',
  'lib/bookmarks.js',
  'lib/settings.js',
  'lib/dom.js',
  'newtab.html',
  'newtab.css',
  'newtab.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'options.html',
  'options.css',
  'options.js',
  'content/bar.js',
  'content/bar.css',
  'content/autofill.js',
  'content/autofill.css',
  'content/shared.css',
  'styles/theme.css',
  'styles/pages.css',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png',
  'README.md',
  'scripts/check-extension.mjs',
]
for (const file of required) assert(files.has(file), `文件存在：${file}`)

let manifest = null
try {
  manifest = JSON.parse(readText(path.join(root, 'manifest.json')))
  ok('manifest.json 可 JSON.parse')
} catch (error) {
  fail('manifest.json 可 JSON.parse', String(error.message || error))
}

if (manifest) {
  assert(manifest.manifest_version === 3, 'manifest_version 为 3')
  assert(manifest.background && manifest.background.service_worker === 'background.js', 'service worker 为 background.js')
  assert(manifest.background && manifest.background.type === 'module', 'service worker 为 module')
  assert(
    manifest.chrome_url_overrides && manifest.chrome_url_overrides.newtab === 'newtab.html',
    'chrome_url_overrides.newtab = newtab.html',
  )
  assert(manifest.action && manifest.action.default_popup === 'popup.html', 'action.default_popup = popup.html')
  assert(Boolean(manifest.options_page || manifest.options_ui), '声明了 options 页面')

  const permissions = [...(manifest.permissions || [])].sort()
  assert(
    JSON.stringify(permissions) === JSON.stringify(allowedPermissions),
    'permissions 仅为 bookmarks / contextMenus / storage / tabs / scripting',
    permissions.join(', '),
  )
  assert(
    Array.isArray(manifest.host_permissions) &&
      manifest.host_permissions.length === 1 &&
      manifest.host_permissions[0] === '<all_urls>',
    'host_permissions 为 ["<all_urls>"]',
  )

  const scripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []
  const barScript = scripts.find((item) => Array.isArray(item.js) && item.js.includes('content/bar.js'))
  const autofillScript = scripts.find(
    (item) => Array.isArray(item.js) && item.js.includes('content/autofill.js'),
  )
  assert(Boolean(barScript), 'content_scripts 包含 content/bar.js')
  assert(
    Boolean(barScript) && barScript.run_at === 'document_idle' && barScript.all_frames !== true,
    'bar.js 仅在顶层 frame、document_idle 注入',
  )
  assert(Boolean(autofillScript), 'content_scripts 包含 content/autofill.js')
  assert(
    Boolean(autofillScript) && autofillScript.run_at === 'document_idle' && autofillScript.all_frames === true,
    'autofill.js 在所有 frame、document_idle 注入',
  )

  const war = (manifest.web_accessible_resources || []).flatMap((item) => item.resources || [])
  for (const css of ['content/shared.css', 'content/bar.css', 'content/autofill.css']) {
    assert(war.includes(css), `web_accessible_resources 包含 ${css}`)
  }
}

/* ------------------------------------------------------------------ */
/* 2. JS 语法（node --check）                                            */
/* ------------------------------------------------------------------ */
section('2. JS 语法检查（node --check）')
for (const file of jsFiles) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
  if (result.status === 0) ok(`node --check ${rel(file)}`)
  else fail(`node --check ${rel(file)}`, `exit ${result.status}`)
}
{
  const self = path.join(root, selfRelative)
  const result = spawnSync(process.execPath, ['--check', self], { stdio: 'inherit' })
  if (result.status === 0) ok(`node --check ${selfRelative}`)
  else fail(`node --check ${selfRelative}`, `exit ${result.status}`)
}

/* ------------------------------------------------------------------ */
/* 3. 本地书签只读                                                       */
/* ------------------------------------------------------------------ */
section('3. 本地书签只读自检')
{
  const dotAccess = new RegExp(
    ['chrome', '\\s*\\.\\s*', 'bookmarks', '\\s*\\.\\s*', '([A-Za-z_$][\\w$]*)'].join(''),
    'g',
  )
  const optionalAccess = new RegExp(
    ['chrome', '\\s*\\.\\s*', 'bookmarks', '\\s*\\?\\s*\\.\\s*', '([A-Za-z_$][\\w$]*)'].join(''),
    'g',
  )
  const bracketAccess = new RegExp(
    ['chrome', '\\s*(?:\\.\\s*', 'bookmarks', '|\\[\\s*[\'"]', 'bookmarks', '[\'"]\\s*\\])\\s*', '\\[\\s*[\'"]([^\'"]+)[\'"]\\s*\\]'].join(''),
    'g',
  )
  const wholesaleAccess = new RegExp(
    ['chrome', '\\s*\\.\\s*', 'bookmarks', '\\b'].join(''),
    'g',
  )
  const methodCounts = new Map()
  let found = 0

  for (const file of jsFiles) {
    if (rel(file) === selfRelative) continue
    const code = readText(file)
    const methodSpans = []

    for (const match of code.matchAll(dotAccess)) {
      const method = match[1]
      methodSpans.push([match.index, match.index + match[0].length])
      found += 1
      methodCounts.set(method, (methodCounts.get(method) || 0) + 1)
      if (!allowedBookmarkMethods.has(method)) {
        fail(`只读书签：${rel(file)} 出现未授权的书签方法 ${method}`, '只允许 getTree/get/getChildren/getSubTree/search')
      }
    }

    for (const match of code.matchAll(optionalAccess)) {
      const method = match[1]
      methodSpans.push([match.index, match.index + match[0].length])
      found += 1
      methodCounts.set(method, (methodCounts.get(method) || 0) + 1)
      if (!allowedBookmarkMethods.has(method)) {
        fail(`只读书签：${rel(file)} 可选链访问未授权书签方法 ${method}`)
      }
    }

    for (const match of code.matchAll(bracketAccess)) {
      const method = match[1]
      found += 1
      methodCounts.set(method, (methodCounts.get(method) || 0) + 1)
      if (!allowedBookmarkMethods.has(method)) {
        fail(`只读书签：${rel(file)} 动态访问未授权书签方法 ${method}`)
      }
    }

    for (const match of code.matchAll(wholesaleAccess)) {
      const end = match.index + match[0].length
      if (methodSpans.some(([start, stop]) => match.index >= start && end <= stop)) continue
      const tail = code.slice(end, end + 40).replace(/\s+/g, ' ')
      if (/^\s*[.?]\s*(getTree|get|getChildren|getSubTree|search)\b/.test(tail)) continue
      fail(`只读书签：${rel(file)} 存在未通过点号调用读取方法的书签访问`, tail)
    }
  }

  if (found === 0) fail('只读书签：未找到任何书签读取调用', '预期至少使用 getTree')
  else ok(`书签 API 调用仅白名单方法：${[...methodCounts].map(([name, count]) => `${name} × ${count}`).join('，')}`)

  const writeMethods = ['create', 'update', 'remove', 'removeTree', 'move', 'import']
  for (const method of writeMethods) {
    if (methodCounts.has(method)) fail(`只读书签：检测到写入类方法 ${method}`)
  }
}

/* ------------------------------------------------------------------ */
/* 4. 不安全的 DOM / 动态执行写法                                        */
/* ------------------------------------------------------------------ */
section('4. 不安全写法检查')
{
  const unsafeNames = [
    ['inner', 'HTML'],
    ['outer', 'HTML'],
    ['insert', 'Adjacent', 'HTML'],
  ].map((parts) => parts.join(''))
  const documentWrite = ['document', 'write'].join('.')
  const documentWriteln = ['document', 'writeln'].join('.')
  const evalName = ['ev', 'al'].join('')
  const functionName = ['Func', 'tion'].join('')
  const evalPattern = new RegExp(`(^|[^A-Za-z0-9_$])${evalName}\\s*\\(`)
  const functionPattern = new RegExp(`\\bnew\\s+${functionName}\\b`)

  for (const file of jsFiles) {
    if (rel(file) === selfRelative) continue
    const code = readText(file)
    let localFailure = false
    for (const name of unsafeNames) {
      if (code.includes(name)) {
        fail(`禁用写法：${rel(file)} 出现 ${name}`)
        localFailure = true
      }
    }
    if (code.includes(documentWrite) || code.includes(documentWriteln)) {
      fail(`禁用写法：${rel(file)} 出现 document 写入方法`)
      localFailure = true
    }
    if (evalPattern.test(code)) {
      fail(`禁用写法：${rel(file)} 出现直接动态执行调用`)
      localFailure = true
    }
    if (functionPattern.test(code)) {
      fail(`禁用写法：${rel(file)} 出现 Function 构造器`)
      localFailure = true
    }
    if (!localFailure) ok(`无危险 DOM / 动态执行写法：${rel(file)}`)
  }
}

/* ------------------------------------------------------------------ */
/* 5. HTML 安全检查与页面 ID 一致性                                      */
/* ------------------------------------------------------------------ */
section('5. HTML 安全检查与页面 ID 一致性')
for (const file of htmlFiles) {
  const html = readText(file)
  const page = rel(file)
  let localFailure = false

  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  for (const [, attrs, body] of scriptTags) {
    if (!/\bsrc\s*=\s*["']/i.test(attrs)) {
      fail(`${page} 存在内联脚本`)
      localFailure = true
    }
    if (body.trim() !== '') {
      fail(`${page} 的 script 标签内有内联代码`)
      localFailure = true
    }
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (src && /^(?:https?:)?\/\//i.test(src[1])) {
      fail(`${page} 引用了远程脚本`, src[1])
      localFailure = true
    }
    if (src && !files.has(src[1])) {
      fail(`${page} 引用的脚本不存在`, src[1])
      localFailure = true
    }
  }

  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(match[0])
    if (href && /^(?:https?:)?\/\//i.test(href[1])) {
      fail(`${page} 引用了远程样式或资源`, href[1])
      localFailure = true
    }
    if (href && !files.has(href[1])) {
      fail(`${page} 引用的样式不存在`, href[1])
      localFailure = true
    }
  }

  for (const match of html.matchAll(/<[^>]+>/g)) {
    const tag = match[0]
    const handler = /\s(on[a-z]+)\s*=/i.exec(tag)
    if (handler) {
      fail(`${page} 存在内联事件属性 ${handler[1]}`)
      localFailure = true
    }
  }

  if (!localFailure) ok(`HTML 安全：${page}（无内联脚本、无内联事件、资源均本地）`)
}

{
  const pagePairs = [
    ['newtab.js', 'newtab.html'],
    ['popup.js', 'popup.html'],
    ['options.js', 'options.html'],
  ]
  for (const [jsName, htmlName] of pagePairs) {
    const js = readText(path.join(root, jsName))
    const html = readText(path.join(root, htmlName))
    const ids = new Set([...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((match) => match[1]))
    const referenced = new Set([...js.matchAll(/\bbyId\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]))
    const missing = [...referenced].filter((id) => !ids.has(id))
    if (missing.length > 0) fail(`${jsName} 引用了 ${htmlName} 中不存在的 ID`, missing.join(', '))
    else ok(`${jsName} 的 byId 引用全部存在于 ${htmlName}（${referenced.size} 个）`)
  }
}

/* ------------------------------------------------------------------ */
/* 6. CSS 颜色变量与远程资源                                             */
/* ------------------------------------------------------------------ */
section('6. CSS 检查')
{
  const tokenFiles = new Set(['styles/theme.css', 'content/shared.css'])
  const colorPattern = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/
  for (const file of cssFiles) {
    const code = readText(file)
    const page = rel(file)
    if (!tokenFiles.has(page) && colorPattern.test(code)) {
      fail(`CSS 仅使用变量：${page} 出现字面颜色值`)
    } else {
      ok(`CSS 颜色：${page}`)
    }
    if (/url\(\s*['"]?(?:https?:)?\/\//i.test(code) || /@import\s+(?:url\()?\s*['"]?(?:https?:)?\/\//i.test(code)) {
      fail(`CSS 不加载远程资源：${page}`)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 7. 图标                                                              */
/* ------------------------------------------------------------------ */
section('7. 图标文件')
{
  const expected = { 16: 'icons/icon16.png', 48: 'icons/icon48.png', 128: 'icons/icon128.png' }
  for (const [size, relative] of Object.entries(expected)) {
    const file = path.join(root, relative)
    if (!fs.existsSync(file)) {
      fail(`图标存在：${relative}`)
      continue
    }
    const buffer = fs.readFileSync(file)
    const signature = buffer.subarray(0, 8).toString('hex')
    const chunk = buffer.toString('ascii', 12, 16)
    const width = buffer.readUInt32BE(16)
    const height = buffer.readUInt32BE(20)
    assert(
      signature === '89504e470d0a1a0a' && chunk === 'IHDR' && width === Number(size) && height === Number(size),
      `${relative} 是 ${size}×${size} 的合法 PNG`,
      `signature=${signature} chunk=${chunk} size=${width}×${height}`,
    )
  }
  if (iconFiles.length !== 3) fail('icons/ 下仅有 3 个 PNG', String(iconFiles.length))
}

/* ------------------------------------------------------------------ */
/* 汇总                                                                 */
/* ------------------------------------------------------------------ */
process.stdout.write(`\n检查项：${checks}，失败：${failures}\n`)
if (failures > 0) {
  process.stdout.write('结论：静态检查未通过\n')
  process.exitCode = 1
} else {
  process.stdout.write('结论：静态检查全部通过\n')
}
