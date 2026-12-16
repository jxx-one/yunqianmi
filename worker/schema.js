/**
 * D1 表结构与初始化。
 *
 * 与 migrations/0001_init.sql 保持一致：
 *   - 后端启动时 ensureSchema(env) 自动 CREATE TABLE IF NOT EXISTS；
 *   - 模块级缓存成功状态，成功一次后不再重复执行；失败会重置缓存，下次请求可重试。
 */

import { HttpProblem } from './http.js'

export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bookmark_nodes (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('folder','link')),
    title TEXT NOT NULL DEFAULT '',
    url TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS passwords (
    id TEXT PRIMARY KEY,
    site TEXT NOT NULL,
    domain TEXT NOT NULL,
    url TEXT,
    username TEXT NOT NULL,
    password_enc TEXT NOT NULL,
    notes_enc TEXT,
    totp_id TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS totp_entries (
    id TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    account TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    algorithm TEXT NOT NULL DEFAULT 'SHA1',
    digits INTEGER NOT NULL DEFAULT 6,
    period INTEGER NOT NULL DEFAULT 30,
    domain TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_enc TEXT NOT NULL,
    key_hint TEXT NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    display_mode TEXT NOT NULL DEFAULT 'both' CHECK (display_mode IN ('both','newtab','bar')),
    autofill_enabled INTEGER NOT NULL DEFAULT 1,
    show_local_bookmarks INTEGER NOT NULL DEFAULT 1,
    bookmark_source INTEGER NOT NULL DEFAULT 0,
    last_login_at TEXT,
    last_seen_at TEXT,
    last_sync_at TEXT,
    last_sync_status TEXT,
    last_sync_error TEXT,
    last_sync_folders INTEGER,
    last_sync_links INTEGER,
    last_sync_skipped INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bookmark_nodes_parent ON bookmark_nodes (parent_id, sort_order)`,
  `CREATE INDEX IF NOT EXISTS idx_passwords_domain ON passwords (domain)`,
  `CREATE INDEX IF NOT EXISTS idx_passwords_totp_id ON passwords (totp_id)`,
]

let schemaReady = false

export function getDb(env) {
  const db = env && env.DB
  if (!db || typeof db.prepare !== 'function') {
    throw new HttpProblem(503, 'DATABASE_UNAVAILABLE', '数据库暂时不可用，请稍后重试。')
  }
  return db
}

/** 为已有数据库补列（CREATE TABLE IF NOT EXISTS 不会修改旧表结构）。 */
const COLUMN_MIGRATIONS = [
  [
    'clients',
    [
      ['last_seen_at', 'TEXT'],
      ['last_sync_at', 'TEXT'],
      ['last_sync_status', 'TEXT'],
      ['last_sync_error', 'TEXT'],
      ['last_sync_folders', 'INTEGER'],
      ['last_sync_links', 'INTEGER'],
      ['last_sync_skipped', 'INTEGER'],
    ],
  ],
  ['passwords', [['last_used_at', 'TEXT']]],
]

async function ensureColumns(db) {
  for (const [table, columns] of COLUMN_MIGRATIONS) {
    let existing
    try {
      const info = await db.prepare(`PRAGMA table_info(${table})`).all()
      existing = new Set((info.results || []).map((column) => column.name))
    } catch {
      continue
    }
    for (const [name, definition] of columns) {
      if (existing.has(name)) continue
      try {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`).run()
      } catch {
        // 并发初始化时可能已被另一请求补上；下一次读取会自然校验字段
      }
    }
  }
}

/** 确保数据表已创建；返回 D1 绑定。 */
export async function ensureSchema(env) {
  const db = getDb(env)
  if (schemaReady) return db

  try {
    // 逐条执行，避免部分 D1 版本在 batch 事务里限制 DDL；语句全部幂等，可重试。
    for (const statement of SCHEMA_STATEMENTS) {
      await db.prepare(statement).run()
    }
    await ensureColumns(db)
    schemaReady = true
    return db
  } catch (error) {
    schemaReady = false
    console.error('云签密 D1 初始化失败:', error instanceof Error ? error.message : String(error))
    throw new HttpProblem(503, 'DATABASE_UNAVAILABLE', '数据库初始化失败，请稍后重试。')
  }
}
