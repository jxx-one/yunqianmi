/**
 * Chrome 密码导出 CSV 导入：POST /api/passwords/import
 *
 * 输入：{ csv: string }，内容为 Chrome「导出密码」生成的 CSV
 *   （表头 name,url,username,password,note；note 可缺省；支持 BOM / CRLF / RFC 4180 引号与字段内换行）。
 * 处理：逐行校验 → 跳过重复（与库内已有条目按 domain + username + password 比对，以及文件内重复）
 *   → password 与 note 用 VAULT_KEY 加密 → 写入 passwords（totp_id 为空）。
 * 响应：{ data: { total, added, skipped, duplicates, invalid } }。
 *
 * 安全：不返回、不记录 CSV 原文与密码明文；无效行只计数，不中断其他有效行。
 */

import {
  HttpProblem,
  ok,
  readJsonBody,
} from './http.js'
import { requireAuth } from './auth.js'
import { ensureSchema } from './schema.js'
import { decryptVaultText, encryptVaultText } from './vault.js'
import {
  MAX_DOMAIN_LENGTH,
  MAX_NOTES_LENGTH,
  MAX_PASSWORD_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_URL_LENGTH,
  MAX_USERNAME_LENGTH,
  charLength,
  deriveDomain,
  normalizeDomain,
} from './validate.js'

const MAX_IMPORT_BODY_BYTES = 8 * 1024 * 1024
const MAX_CSV_CHARS = 4 * 1024 * 1024
const MAX_IMPORT_ROWS = 5000
const ENCRYPT_CHUNK_SIZE = 20
const INSERT_CHUNK_SIZE = 50

const HEADER_ALIASES = {
  name: 'name',
  url: 'url',
  username: 'username',
  password: 'password',
  note: 'note',
  notes: 'note',
}

const PASSWORD_COLUMNS = ['name', 'url', 'username', 'password']

/* ------------------------------------------------------------------ */
/* CSV 解析                                                             */
/* ------------------------------------------------------------------ */

/**
 * 解析 RFC 4180 风格的 CSV 文本，返回二维字符串数组。
 * 支持 UTF-8 BOM、CRLF/LF/CR、双引号包裹字段、`""` 转义以及引号内换行。
 */
export function parseCsvRecords(input) {
  const text = typeof input === 'string' ? input.replace(/^\uFEFF/, '') : ''
  const records = []
  let row = []
  let field = ''
  let inQuotes = false
  let index = 0

  const pushRecord = () => {
    row.push(field)
    records.push(row)
    row = []
    field = ''
  }

  while (index < text.length) {
    const ch = text[index]

    if (inQuotes) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      field += ch
      index += 1
      continue
    }

    if (ch === '"' && field === '') {
      inQuotes = true
      index += 1
      continue
    }
    if (ch === ',') {
      row.push(field)
      field = ''
      index += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[index + 1] === '\n') index += 2
      else index += 1
      pushRecord()
      continue
    }
    field += ch
    index += 1
  }

  if (inQuotes) {
    throw new HttpProblem(
      400,
      'INVALID_CSV',
      'CSV 引号未闭合，文件可能不完整；请从 Chrome 重新导出后再导入。',
    )
  }
  if (field !== '' || row.length > 0) pushRecord()
  return records
}

function isBlankRecord(record) {
  return !record.some((cell) => String(cell ?? '').trim() !== '')
}

function resolveColumns(headerRecord) {
  const columns = { name: -1, url: -1, username: -1, password: -1, note: -1 }
  const header = headerRecord.map((cell) => String(cell ?? '').trim().replace(/^\uFEFF/, '').toLowerCase())
  for (const [index, raw] of header.entries()) {
    const key = HEADER_ALIASES[raw]
    if (key && columns[key] === -1) columns[key] = index
  }
  const missing = PASSWORD_COLUMNS.filter((key) => columns[key] === -1)
  if (missing.length > 0) {
    throw new HttpProblem(
      400,
      'INVALID_CSV',
      '未识别到 Chrome 导出的密码 CSV 表头（应包含 name,url,username,password，note 可选）。请确认选择的是 Chrome 导出的 CSV 文件。',
    )
  }
  return columns
}

/* ------------------------------------------------------------------ */
/* 行校验与规范化                                                       */
/* ------------------------------------------------------------------ */

function cellAt(record, index) {
  if (index < 0 || index >= record.length) return ''
  return String(record[index] ?? '')
}

function httpUrlInfo(raw) {
  const text = raw.trim()
  if (text === '' || charLength(text) > MAX_URL_LENGTH) return null
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const hostname = parsed.hostname.toLowerCase()
  if (hostname === '') return null
  return { url: text, hostname, domain: hostname.replace(/^www\./, '') }
}

/**
 * 把一行 CSV 记录规范化成待入库条目；返回 { ok: true, entry } 或 { ok: false }。
 * 只做纯校验，不访问数据库、不加密。
 */
export function normalizeChromePasswordRow(record, columns) {
  const rawName = cellAt(record, columns.name).replace(/\s+/g, ' ').trim()
  const rawUrl = cellAt(record, columns.url).trim()
  const username = cellAt(record, columns.username).trim()
  const password = cellAt(record, columns.password)
  const rawNote = cellAt(record, columns.note)

  if (password === '') return { ok: false }
  if (charLength(password) > MAX_PASSWORD_LENGTH) return { ok: false }

  const urlInfo = httpUrlInfo(rawUrl)
  const site = rawName || (urlInfo ? urlInfo.hostname : '')
  if (site === '' || charLength(site) > MAX_TITLE_LENGTH) return { ok: false }
  if (charLength(username) > MAX_USERNAME_LENGTH) return { ok: false }

  const notes = rawNote.trim() === '' ? null : rawNote.replace(/\r\n?/g, '\n')
  if (notes !== null && charLength(notes) > MAX_NOTES_LENGTH) return { ok: false }

  // 非 http/https 或不合法的 URL 字段：不保留原 URL（接口只允许 http/https），
  // 域名回退为站点名，尽量不丢失该条密码。
  const url = urlInfo ? urlInfo.url : null
  const domain =
    deriveDomain({ domain: '', url, site }) || (typeof site === 'string' ? site.toLowerCase() : '')
  if (domain === '' || charLength(domain) > MAX_DOMAIN_LENGTH) return { ok: false }

  return {
    ok: true,
    entry: { site, domain, url, username, password, notes },
  }
}

/* ------------------------------------------------------------------ */
/* 去重                                                                 */
/* ------------------------------------------------------------------ */

/** 用于去重的键：domain + username + password（仅在内存中使用，不写日志）。 */
function duplicateKey(domain, username, password) {
  const normalizedDomain = normalizeDomain(typeof domain === 'string' ? domain : '')
  return `${normalizedDomain}\u0000${String(username ?? '').trim()}\u0000${String(password ?? '')}`
}

async function collectExistingKeys(db, env) {
  const keys = new Set()
  const { results } = await db
    .prepare('SELECT domain, username, password_enc FROM passwords')
    .all()
  for (const row of results || []) {
    try {
      const password = await decryptVaultText(row.password_enc, env)
      keys.add(duplicateKey(row.domain, row.username, password))
    } catch {
      // 旧数据无法解密（例如 VAULT_KEY 已更换）时跳过该条的重复比对，不阻断导入。
    }
  }
  return keys
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                             */
/* ------------------------------------------------------------------ */

export async function handleImportPasswords(request, env) {
  return runPasswordImport(request, env, false)
}

/** 导入预览：与正式导入相同的解析/校验/去重，但不写入数据库。 */
export async function handlePreviewImportPasswords(request, env) {
  return runPasswordImport(request, env, true)
}

async function runPasswordImport(request, env, preview) {
  await requireAuth(request, env)
  const db = await ensureSchema(env)
  const body = await readJsonBody(request, { maxBytes: MAX_IMPORT_BODY_BYTES })

  if (typeof body.csv !== 'string') {
    throw new HttpProblem(400, 'INVALID_INPUT', '请提供 Chrome 导出的密码 CSV 文本。')
  }
  const csv = body.csv
  if (csv.trim() === '') {
    throw new HttpProblem(400, 'INVALID_INPUT', 'CSV 内容为空，请选择 Chrome 导出的密码 CSV 文件。')
  }
  if (csv.length > MAX_CSV_CHARS) {
    throw new HttpProblem(413, 'PAYLOAD_TOO_LARGE', 'CSV 内容过大，请拆分后分批导入。')
  }

  const records = parseCsvRecords(csv)
  let headerIndex = -1
  for (let index = 0; index < records.length; index += 1) {
    if (!isBlankRecord(records[index])) {
      headerIndex = index
      break
    }
  }
  if (headerIndex === -1) {
    throw new HttpProblem(400, 'INVALID_CSV', 'CSV 内容为空，请选择 Chrome 导出的密码 CSV 文件。')
  }
  const columns = resolveColumns(records[headerIndex])

  const existingKeys = await collectExistingKeys(db, env)
  const entries = []
  let total = 0
  let invalid = 0
  let duplicates = 0

  for (let index = headerIndex + 1; index < records.length; index += 1) {
    const record = records[index]
    if (isBlankRecord(record)) continue
    total += 1
    if (total > MAX_IMPORT_ROWS) {
      invalid += 1
      continue
    }
    const result = normalizeChromePasswordRow(record, columns)
    if (!result.ok) {
      invalid += 1
      continue
    }
    const { entry } = result
    const key = duplicateKey(entry.domain, entry.username, entry.password)
    if (existingKeys.has(key)) {
      duplicates += 1
      continue
    }
    existingKeys.add(key)
    entries.push(entry)
  }

  if (preview) {
    return ok({
      total,
      added: entries.length,
      skipped: duplicates + invalid,
      duplicates,
      invalid,
    })
  }

  // 加密（分批并发，避免阻塞事件循环）；密码与备注都使用 VAULT_KEY 加密，不落明文。
  const prepared = []
  for (let index = 0; index < entries.length; index += ENCRYPT_CHUNK_SIZE) {
    const chunk = entries.slice(index, index + ENCRYPT_CHUNK_SIZE)
    const encrypted = await Promise.all(
      chunk.map(async (entry) => ({
        ...entry,
        passwordEnc: await encryptVaultText(entry.password, env),
        notesEnc: entry.notes === null ? null : await encryptVaultText(entry.notes, env),
      })),
    )
    prepared.push(...encrypted)
  }

  const now = new Date().toISOString()
  const statements = prepared.map((item) =>
    db
      .prepare(
        `INSERT INTO passwords
          (id, site, domain, url, username, password_enc, notes_enc, totp_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        item.site,
        item.domain,
        item.url,
        item.username,
        item.passwordEnc,
        item.notesEnc,
        now,
        now,
      ),
  )

  for (let index = 0; index < statements.length; index += INSERT_CHUNK_SIZE) {
    await db.batch(statements.slice(index, index + INSERT_CHUNK_SIZE))
  }

  return ok({
    total,
    added: prepared.length,
    skipped: duplicates + invalid,
    duplicates,
    invalid,
  })
}
