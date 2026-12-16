-- 云签密 v2 增强：客户端在线/同步状态与密码最近登录成功记录。
-- 本地开发由 Worker 的 ensureSchema 自动补列；本文件供 `wrangler d1 migrations apply` 使用。
-- 注意：SQLite 的 ALTER TABLE ADD COLUMN 不能重复执行；迁移仅运行一次。

ALTER TABLE clients ADD COLUMN last_seen_at TEXT;
ALTER TABLE clients ADD COLUMN last_sync_at TEXT;
ALTER TABLE clients ADD COLUMN last_sync_status TEXT;
ALTER TABLE clients ADD COLUMN last_sync_error TEXT;
ALTER TABLE clients ADD COLUMN last_sync_folders INTEGER;
ALTER TABLE clients ADD COLUMN last_sync_links INTEGER;
ALTER TABLE clients ADD COLUMN last_sync_skipped INTEGER;

ALTER TABLE passwords ADD COLUMN last_used_at TEXT;
