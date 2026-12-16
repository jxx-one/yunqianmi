-- 云签密 v2 初始表结构（与 worker/schema.js 的 ensureSchema 保持一致）。
-- 本地开发由 Worker 启动时自动建表；本文件供 `wrangler d1 migrations apply` 使用。
-- 密码/备注/2FA 密钥均以 VAULT_KEY 做 AES-256-GCM 加密后的字符串入库。

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmark_nodes (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('folder','link')),
  title TEXT NOT NULL DEFAULT '',
  url TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS passwords (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  domain TEXT NOT NULL,
  url TEXT,
  username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  notes_enc TEXT,
  totp_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS totp_entries (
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
);

CREATE INDEX IF NOT EXISTS idx_bookmark_nodes_parent ON bookmark_nodes (parent_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_passwords_domain ON passwords (domain);
CREATE INDEX IF NOT EXISTS idx_passwords_totp_id ON passwords (totp_id);
