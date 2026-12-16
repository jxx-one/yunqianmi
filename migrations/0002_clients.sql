-- 云签密 v2：扩展客户端管理（每个客户端独立密钥 + 独立扩展显示设置）。
-- 本地开发由 Worker 启动时 ensureSchema 自动建表；本文件供 `wrangler d1 migrations apply` 使用。
-- key_enc 使用 VAULT_KEY AES-256-GCM 加密（供管理员查看/复制密钥）；key_hash 为密钥 SHA-256，供登录按哈希查找。

CREATE TABLE IF NOT EXISTS clients (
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
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
