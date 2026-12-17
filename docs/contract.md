# 云签密 v2 · 开发契约（跨设备书签 / 密码 / 2FA）

本文件是本地开发阶段的唯一契约。所有子任务按此实现；如发现契约有坑，先按契约实现，并在回报里指出，由主代理统一调整。

## 0. 产品范围（本版）

- 浏览器扩展：跨设备同步「云端书签、密码、2FA」的客户端。
- Web 控制台页面：总览、书签管理、密码管理、2FA 管理、客户端管理、系统设置。本版**不做**「政策列表」，不做注册。
- 扩展客户端使用「网站地址 + 客户端密钥」登录（在 Web 控制台「客户端管理」中创建客户端并分配独立密钥）；每个客户端有独立的扩展设置（显示方式 / 自动填充 / 本地书签区）；同一时间最多一个客户端可作为「本地书签源」，把该电脑的 Chrome 本地书签单向同步到云端书签。
- 扩展可在网页登录/注册提交时识别账号密码并提示保存到云端密码管理（不读取 Chrome 已保存的密码；Chrome 已保存密码通过 Web 密码管理的 Chrome CSV 导入）。
- 浏览器右键菜单支持「收藏当前页到云签密」：扩展把当前页作为链接书签 `POST /api/bookmarks` 新增到云端顶层（`parentId: null`），不修改本机 Chrome 书签；未登录/401 时打开扩展设置页，结果用工具栏角标反馈。
- 存储：Cloudflare Worker + D1（本地用 wrangler 的本地 D1），密码与 2FA 密钥用 `VAULT_KEY` 做 AES-256-GCM 加密后入库。
- **绝对禁止**：任何代码通过 `chrome.bookmarks.create/update/remove/move/import` 或覆盖书签文件的方式修改本机 Chrome 书签。扩展对本地书签**只读**（仅 `chrome.bookmarks.getTree/get/getChildren/getSubTree/search`）。云端书签只存在于 Worker + D1。
- Chrome 不允许扩展向 `chrome://bookmarks` 注入，因此书签展示做两个入口：**接管新标签页** + **普通网页顶部书签栏（Content Script，Shadow DOM）**，后台设置显示方式。
- 本版不部署、不推 GitHub。本地运行 `wrangler dev` + `vite build`。
- 中文界面。视觉沿用现有 `src/styles/tokens.css` 与现有卡片风格（浅灰底、白卡片、12px 圆角、极浅阴影、唯一高对比主色渐变只出现在主按钮 / 选中项；深色跟随 `data-theme`；只用 CSS 变量，不写字面颜色值；不用 emoji 当图标）。

## 1. 认证

- Web：`POST /api/auth/login`（不传 `client`）→ 下发 HttpOnly Cookie `yqm_session`（8 小时）。
- 扩展：`POST /api/auth/login` 传 `client: "extension"` → 响应里同时返回 `token`（Bearer，30 天）。
  - 请求：`{ "username": "...", "password": "...", "client": "extension" }`
  - 响应：`{ "data": { "user": {username, displayName, role, roleLabel, loginAt}, "token": "...", "expiresAt": "ISO" } }`
  - `token` 与 Cookie 同格式（`v1.<payload>.<sig>`，HMAC-SHA256，claims 含 `sub/displayName/role/roleLabel/iat/exp/scope`）。
- 扩展客户端（推荐，v2 新增）：`POST /api/auth/client-login`，请求 `{ "key": "yqm_..." }` → 响应 `{ "data": { "token", "expiresAt", "user": {username, displayName, role:"client", roleLabel:"扩展客户端", loginAt}, "client": {id, name} } }`。
  - 客户端密钥在 Web 控制台「客户端管理」创建/重置，格式 `yqm_` + 32 字节随机 base64url（约 47 字符）；数据库保存 SHA-256 哈希（登录查找）与 VAULT_KEY 加密密文（管理员查看/复制）。
  - 客户端令牌 claims 额外含 `clientId` 与 `cv`（密钥版本）；扩展客户端删除或重置密钥后，旧令牌/旧密钥立即失效（`/api/auth/session` 返回 user:null，其他接口 401）。
  - 旧的 `POST /api/auth/login`（账号密码 + `client:"extension"`）保留兼容，但扩展新界面不再使用；其令牌无 `clientId`，读取全局设置。
- 所有 `/api/*`（除 `/api/config`、`/api/auth/login`、`/api/auth/client-login` 外）同时接受 Cookie 或 `Authorization: Bearer <token>`。
- 退出：`POST /api/auth/logout` 只清 Cookie；扩展退出时前端删除本地 token 即可（客户端令牌无状态，重置密钥/删除客户端才会提前失效）。
- 演示账号：`admin` / `yunqianmi2026`；配置了 `APP_USERNAME`/`APP_PASSWORD` 时进入正式模式（`/api/config` 不返回账号密码）。
- 新环境变量：
  - `VAULT_KEY`：密码/2FA 加密密钥（任意足够长的随机字符串；本地缺省时用写死的开发兜底，**部署前必须换成真实值**）。
  - D1 绑定名：`DB`。

## 2. 数据表（D1，表名固定）

```sql
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bookmark_nodes (
  id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('folder','link')),
  title TEXT NOT NULL DEFAULT '', url TEXT, sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS passwords (
  id TEXT PRIMARY KEY, site TEXT NOT NULL, domain TEXT NOT NULL, url TEXT,
  username TEXT NOT NULL, password_enc TEXT NOT NULL, notes_enc TEXT, totp_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS totp_entries (
  id TEXT PRIMARY KEY, issuer TEXT NOT NULL, account TEXT NOT NULL, secret_enc TEXT NOT NULL,
  algorithm TEXT NOT NULL DEFAULT 'SHA1', digits INTEGER NOT NULL DEFAULT 6,
  period INTEGER NOT NULL DEFAULT 30, domain TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE, key_enc TEXT NOT NULL, key_hint TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  display_mode TEXT NOT NULL DEFAULT 'both' CHECK (display_mode IN ('both','newtab','bar')),
  autofill_enabled INTEGER NOT NULL DEFAULT 1, show_local_bookmarks INTEGER NOT NULL DEFAULT 1,
  bookmark_source INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
```

- 后端启动时 `ensureSchema(env)` 自动建表（`CREATE TABLE IF NOT EXISTS`，模块级缓存 success，失败可重试），这样本地 `npm run start:local` 无需手动迁移；另附 `migrations/0001_init.sql` 供以后线上使用。
- `wrangler.jsonc` 增加 `d1_databases: [{ "binding": "DB", "database_name": "yunqianmi", "database_id": "local-dev-placeholder" }]`（本地开发用占位 ID；线上建库后替换）。新增表/迁移见 `migrations/0002_clients.sql`。
- ID 用 `crypto.randomUUID()`；时间用 `new Date().toISOString()`。
- 书签：`parent_id = NULL` 表示顶层；同一父节点下按 `sort_order` 升序。
- 小于 1.5 秒；登录失败计数沿用现有内存限流。

## 3. API 契约

统一：成功 `{ "data": ... }`，失败 `{ "error": { "code": "...", "message": "中文提示" } }`，全部 `Cache-Control: no-store` + `X-Content-Type-Options: nosniff`。路径带 `:id`，方法/路径错误 404/405。POST/PATCH 必须 `Content-Type: application/json`。所有数据接口需登录。

### 3.1 已有接口（保持不变，扩展协同）

- `GET /api/config`
- `GET /api/auth/session` → 200 `{ data: { user | null } }`
- `GET /api/auth/me` → 401 `UNAUTHENTICATED` 或 200 `{ data: { user } }`
- `POST /api/auth/login`（见第 1 节，新增 `client` 分支）
- `POST /api/auth/logout`

### 3.2 书签 `/api/bookmarks`

节点（Node）：
```json
{ "id": "uuid", "parentId": "uuid|null", "kind": "folder|link", "title": "名称",
  "url": "https|null", "sortOrder": 0, "createdAt": "ISO", "updatedAt": "ISO" }
```
- `GET /api/bookmarks` → `{ data: { nodes: Node[] } }`（按 parentId 分组、sortOrder 升序返回全部节点；平铺数组）。
- `POST /api/bookmarks` `{ parentId: string|null, kind: "folder"|"link", title, url? }` → `{ data: { node } }`。新节点追加到父节点末尾。校验：标题 ≤ 200 字符且非空（链接标题可缺省为 URL 主机名）；`url` 仅允许 `http:`/`https:`；父节点必须存在且 kind=folder（parentId 为 null 可）。
- `PATCH /api/bookmarks/:id` `{ title?, url? }` → `{ data: { node } }`。
- `DELETE /api/bookmarks/:id` → 递归删除该节点及所有后代，`{ data: { deleted: N } }`。
- `POST /api/bookmarks/move` `{ id, parentId: string|null, index: integer }` → `{ data: { nodes } }`（返回移动后全部节点）。把节点移动到 `parentId` 下第 `index` 位（0 起，越界收敛到末尾）；不允许把文件夹移入自己或自己的后代；源/目标兄弟节点重新编号 `sort_order`。
- `POST /api/bookmarks/reorder` `{ parentId: string|null, ids: string[] }` → `{ data: { nodes } }`。`ids` 必须是该父节点下全部子节点的一个排列；按数组顺序重写 `sort_order`。
- `POST /api/bookmarks/import` 接受以下之一（JSON）：
  - `{ "html": "<!DOCTYPE NETSCAPE-Bookmark-file-1>..." }`：**服务端**解析 Chrome 导出的书签 HTML（Netscape 格式：`<DL> <DT> <H3>folder</H3> <A HREF="...">title</A>`，嵌套 DL；处理 HTML 实体 `&amp; &lt; &gt; &quot; &#39;` 与数字实体；用标签栈还原文件夹层级）。解析出的顶层项追加到 `parentId: null` 末尾，保留嵌套文件夹；只保留 http/https 链接（其他协议计入 skipped）。标题缺失时用 URL 主机名。**Chrome 导出最外层的「书签栏」包装文件夹会被去掉**：识别 `PERSONAL_TOOLBAR_FOLDER="true"` 或顶层标题为「书签栏 / Bookmarks Bar / Bookmarks bar / Bookmarks toolbar / Favorites bar 等」，其内容（顶层文件夹与链接）直接提升为导入后的顶层节点，不计入 `added.folders`；其他顶层文件夹（如「其他书签」）保持为文件夹。
  - `{ "tree": ImportNode[] }`：扩展上传本地书签树用，`ImportNode = { kind:"folder", title, children: ImportNode[] } | { kind:"link", title, url }`。
  - 响应 `{ data: { nodes, added: { folders, links }, skipped: number } }`（nodes 为导入后全部节点）。
  - 限制：请求体上限 2MB；HTML 解析防爆栈/超大嵌套（深度 > 30 截断，节点上限 5000，超出部分计入 skipped）。
- 不允许把书签写到本机 Chrome（后端无此能力；前端/扩展也不得调用写入 API）。

### 3.3 密码 `/api/passwords`

密码/备注用 `VAULT_KEY` 加密后入库；列表接口**绝不返回明文密码**。
```json
PasswordMeta = { "id","site","domain","url|null","username","totpId|null","lastUsedAt":"ISO|null","createdAt","updatedAt" }
```
- `GET /api/passwords` → `{ data: { items: PasswordMeta[] } }`（按 updatedAt 降序）。
- `POST /api/passwords` `{ site, domain?, url?, username, password, notes?, totpId? }` → `{ data: { item: PasswordMeta } }`。`site`、`username`、`password` 必填；`domain` 缺省从 `url` 的 hostname 推导（去掉 `www.`），都缺省则用 `site` 小写；统一小写。`totpId` 若给出必须存在。
- `PATCH /api/passwords/:id` 任意子集 `{ site?, domain?, url?, username?, password?, notes?, totpId? }`；`password` 省略/空字符串 = 不改；`notes` 传空字符串 = 清空；`totpId` 传 `null` = 解除绑定 → `{ data: { item } }`。
- `DELETE /api/passwords/:id` → `{ data: { success: true } }`。
- `POST /api/passwords/:id/reveal` → `{ data: { password, notes } }`（解密返回；用于 Web 端显示/复制/编辑回填）。
- `POST /api/passwords/import` 导入 Chrome 密码管理器导出的 CSV：
  - 请求 `{ "csv": "<CSV 文本>" }`（UTF-8，可带 BOM；请求体上限 8MB，CSV 文本上限 4,000,000 字符；最大 5000 条数据行，超出计数为无效）。
  - CSV 格式：RFC 4180 风格（双引号包裹、`""` 转义、引号内逗号/换行、CRLF/LF/CR）；表头必须包含 `name,url,username,password`（大小写不敏感，`note` 可选，其他列忽略；空行跳过）。表头不符返回 400 `INVALID_CSV`；引号未闭合返回 400 `INVALID_CSV`；缺少 `csv` 或为空返回 400 `INVALID_INPUT`；超过大小上限返回 413 `PAYLOAD_TOO_LARGE`。
  - 逐行处理：`password` 为空或超过 1024 字符、`site`/域名/账号/备注超长或无法得到站点名 → 计入 invalid 跳过；`name` 为空时站点回退为 URL hostname；URL 仅保留 http/https（其他协议或非法 URL 置 `url: null`，域名回退为 `normalizeDomain(site)`）；`username` 可留空（Chrome 导出中存在无账号条目）；`note` 为空则备注为 null，非空换行统一为 `\n`。
  - 去重：按 `domain + username + password` 与库内已有密码条目比对（含同一 CSV 内重复），重复条目跳过并计入 `duplicates`；不返回、不记录 CSV 原文与明文密码。
  - 保存：`password`、`note` 用 `VAULT_KEY` AES-256-GCM 加密写入 `passwords`，`totp_id` 为 NULL；`created_at`/`updated_at` 为导入时间。
  - 响应 `{ data: { total, added, skipped, duplicates, invalid } }`：`total` 为读取的数据行数（不含表头与空行），`skipped = duplicates + invalid`。部分行无效/重复不会中断其他行导入。
- `POST /api/passwords/import/preview`：请求同 `{ csv }`，执行与正式导入相同的解析、校验、去重，但**不写入数据库**；响应 `{ data: { total, added, skipped, duplicates, invalid } }`（`added` 为将要新增的条数）。用于前端导入前预览确认。
- `POST /api/passwords/:id/touch`：`{ 空对象 }`（可带 JSON Content-Type）→ `{ data: { success: true, lastUsedAt } }`；只更新 `passwords.last_used_at`（不修改 updated_at），记录该密码「最近登录成功」。由扩展在网页登录提交使用已保存凭据、或通过保存密码提示新建密码成功后调用；列表/新建/更新响应均返回 `lastUsedAt`（未使用过为 null）。
- `GET /api/extension/credentials?domain=<hostname>` → 供扩展按当前网站取明文：
  ```json
  { "data": { "credentials": [ { "id","site","username","password","url","totpId" } ],
              "totp": [ TotpCodeEntry ] } }
  ```
  - `credentials`：`domain` 匹配（见下）的密码条目，按 updatedAt 降序。
  - `totp`：`domain` 匹配的 2FA 条目，加上这些 credentials 的 `totpId` 关联的条目（去重）。
  - 缺少 `domain` 返回 400。
- 域名匹配规则（前后端/扩展统一）：先把两者转小写、去掉首尾点和端口；`a === b` 或 `a.endsWith("." + b)` 或 `b.endsWith("." + a)` 视为匹配（注意点号边界，不能是 `notexample.com` 命中 `example.com`）。

### 3.4 2FA `/api/totp`

```json
TotpMeta = { "id","issuer","account","algorithm":"SHA1|SHA256|SHA512","digits":6|8,"period":30|60,"domain|null","createdAt","updatedAt" }
```
- `GET /api/totp` → `{ data: { items: TotpMeta[] } }`（不返回密钥）。
- `POST /api/totp` `{ secret, issuer?, account?, algorithm?, digits?, period?, domain? }`：`secret` 可以是 Base32（允许空格/小写/`=` 填充）或 `otpauth://totp/...?...` URI（URI 中的 issuer/account/algorithm/digits/period 作为缺省，显式字段优先）。Base32 校验失败返回 400 `INVALID_SECRET`。`issuer`、`account` 至少一个非空（缺省 `issuer="未命名"`、`account=""` 不强制）；`digits` 只能是 6 或 8；`period` 30 或 60；`algorithm` 默认 SHA1。→ `{ data: { item: TotpMeta } }`。
- `PATCH /api/totp/:id` 同字段子集；`secret` 省略 = 不改 → `{ data: { item } }`。
- `DELETE /api/totp/:id` → 同时把 `passwords.totp_id` 指向它的记录置 NULL；`{ data: { success: true } }`。
- `POST /api/totp/:id/export`（分享导出，仅 Web 管理员会话；扩展客户端/旧扩展令牌 403 `FORBIDDEN`）→ `{ data: { item: TotpMeta, otpauth: "otpauth://totp/..." } }`。服务端解密 `secret_enc` 后生成标准 otpauth 链接：标签为 `issuer:account`（仅 issuer 时标签为 issuer；无 `account` 时不拼接冒号），查询参数包含 `secret`、`issuer`（非空时）、`algorithm`、`digits`、`period`；链接/参数做 URL 编码（空格为 `%20`）。`otpauth` 含密钥明文（与密码 `reveal` 同级敏感），响应 `Cache-Control: no-store`、不记录日志；条目不存在 404。
- `GET /api/totp/codes` → 
  ```json
  { "data": { "now": 1765000000, "entries": [
    { "id","issuer","account","domain","digits","period","algorithm",
      "remaining": 17, "currentCode": "123456", "nextCode": "654321" } ] } }
  ```
  - `now` 为服务器当前 epoch 秒；`remaining` = `period - (now % period)`（1..period）；`currentCode` = TOTP(now)，`nextCode` = TOTP(now + period)。按 issuer/account 排序。算法用 WebCrypto HMAC（SHA1/SHA256/SHA512）做 RFC 6238 动态截断；Base32 解码原生实现。
  - 服务器时间漂移由前端用 `now` 校准倒计时。

### 3.5 设置 `/api/settings`

```json
{ "displayMode": "both|newtab|bar", "autofillEnabled": true, "showLocalBookmarks": true }
```
- 默认 `{ displayMode:"both", autofillEnabled:true, showLocalBookmarks:true }`，存 `settings` 表 `key='app'`。
- `GET /api/settings` → `{ data: { settings } }`。**按当前登录身份返回**：
  - 带 `clientId` 的扩展客户端令牌（`/api/auth/client-login` 签发）→ 返回该客户端在 `clients` 表中的独立设置：`{ displayMode, autofillEnabled, showLocalBookmarks, bookmarkSource }`（`bookmarkSource` 为额外的布尔值，表示该客户端是否为本地书签源）；
  - Web Cookie / 旧版账号密码扩展令牌（无 `clientId`）→ 返回全局 `settings` 表 `key='app'` 的 `{ displayMode, autofillEnabled, showLocalBookmarks }`（无 `bookmarkSource` 字段）。
- `PATCH /api/settings` 任意子集 → 校验后保存并返回完整 `{ data: { settings } }`。**带 `clientId` 的客户端令牌调用返回 403 `FORBIDDEN`**（扩展客户端无权改设置，须由 Web 管理员在「客户端管理」里按客户端修改）。
- 含义：
  - `displayMode`: `both` = 新标签页书签页 + 普通网页顶部书签栏；`newtab` = 仅新标签页；`bar` = 仅普通网页顶部书签栏。
  - `autofillEnabled`: 是否在网页输入框聚焦时展示自动填充浮窗，以及登录提交时是否弹出保存密码提示。
  - `showLocalBookmarks`: 新标签页/书签栏面板是否展示「本地书签（只读）」区。
  - `bookmarkSource`（仅客户端独立设置）：该客户端是否作为本地书签源，把 Chrome 本地书签实时单向同步到云端书签。

### 3.6 客户端管理 `/api/clients`（Web 管理员）与客户端同步

仅 Web 管理员身份可用（带 `clientId` 的客户端令牌访问返回 403 `FORBIDDEN`）；客户端密钥原文只在创建/重置/reveal 响应返回，列表不含明文或密文。

```json
ClientMeta = { "id", "name", "displayMode":"both|newtab|bar", "autofillEnabled": true,
               "showLocalBookmarks": true, "bookmarkSource": false, "keyHint":"yqm_••••abcd",
               "lastLoginAt":"ISO|null", "lastSeenAt":"ISO|null", "online": false,
               "lastSyncAt":"ISO|null", "lastSyncStatus":"success|error|null", "lastSyncError":"string|null",
               "lastSyncFolders": 0|null, "lastSyncLinks": 0|null, "lastSyncSkipped": 0|null,
               "createdAt", "updatedAt" }
```
- `online`：`lastSeenAt` 在最近 90 秒内为 true。任何带 `clientId` 的客户端请求（`/api/settings`、`/api/bookmarks` 等）都会刷新 `last_seen_at`（写库节流 20 秒）；客户端密钥登录同时写 `last_login_at` 与 `last_seen_at`。
- `lastSync*`：`POST /api/client/bookmarks/sync` 成功后写入 `lastSyncAt/lastSyncStatus="success"/lastSyncFolders/lastSyncLinks/lastSyncSkipped/lastSyncError=null`；同步处理失败（非法 tree、读取/写入异常）写入 `lastSyncStatus="error"` 与 `lastSyncError`（截断 300 字符）。未开启源（403 `SYNC_NOT_ENABLED`）与 401 不记为同步失败。客户端管理页展示 `online`、`lastSeenAt`、`lastSync*`，网络失败/扩展离线时依据 `online=false` 与最近同步时间提示，不静默。
- `GET /api/clients` → `{ data: { items: ClientMeta[] } }`（按 updatedAt 降序）。
- `POST /api/clients` `{ name }` → `{ data: { item: ClientMeta, key: "yqm_..." } }`；名称必填、trim 后 1–60 字符；新客户端默认 `displayMode=both`、`autofillEnabled=true`、`showLocalBookmarks=true`、`bookmarkSource=false`。名称可重复。
- `PATCH /api/clients/:id` 任意子集 `{ name?, displayMode?, autofillEnabled?, showLocalBookmarks?, bookmarkSource? }` → `{ data: { item: ClientMeta } }`。字段校验同全局设置；`bookmarkSource=true` 时服务端自动把其他客户端置为 false（同一时间仅一个源）；修改设置不影响已签发令牌，客户端下次 `/api/settings` 即读到新值。
- `DELETE /api/clients/:id` → `{ data: { success: true } }`；该客户端密钥与已签发令牌立即失效（令牌校验会检查 clients 表 key_version/存在性）。
- `POST /api/clients/:id/reveal-key` → `{ data: { key } }`（解密返回原始密钥，供管理员查看/复制）。
- `POST /api/clients/:id/rotate-key` → `{ data: { item: ClientMeta, key } }`；生成新密钥、`key_version+1`，旧密钥与所有旧令牌立即失效，客户端需重新配置；客户端原有设置保留。
- `POST /api/auth/client-login`（公开，按 IP 内存限流）：`{ key }` → `{ data: { token, expiresAt, user, client: {id,name} } }`；密钥错误/失效统一 401 `INVALID_CLIENT_KEY`「客户端密钥不正确或已失效。」；缺少 key 400；客户端登录成功更新 `last_login_at`。
- `POST /api/client/bookmarks/sync`（仅客户端令牌；客户端须 `bookmarkSource=true`）：请求 `{ "tree": ImportNode[] }`（同 `/api/bookmarks/import` 的 tree 格式；扩展上传已去掉「书签栏」包装的本地书签树）；云端书签**整体替换**为该树，`bookmark_nodes` 的旧节点全部删除后写入新节点（深度/节点数/http(s) 限制同导入，非法项计入 skipped）；响应 `{ data: { synced: true, syncedAt, folders, links, skipped } }`。未开启源返回 403 `SYNC_NOT_ENABLED`；Web 管理员 Cookie 调用返回 403；请求体上限 4MB。该接口只写云端，不读写本机 Chrome 书签。**密码不在同步范围内**：Chrome 已保存密码无法由扩展 API 读取，需在 Web 密码管理用「导入 Chrome 密码」CSV 导入，或在网页登录时使用扩展的保存密码提示。

### 3.7 总览 `/api/overview`（替换旧 mock 形状）

```json
{ "data": {
  "generatedAt": "ISO",
  "summary": [
    { "key":"bookmarks", "label":"云端书签", "value": 0, "unit":"个", "hint":"共 N 个文件夹" },
    { "key":"folders", "label":"书签文件夹", "value": 0, "unit":"个", "hint":"云端书签目录" },
    { "key":"passwords", "label":"保存的密码", "value": 0, "unit":"条", "hint":"覆盖 N 个网站" },
    { "key":"totp", "label":"2FA 验证器", "value": 0, "unit":"个", "hint":"N 条密码已绑定" }
  ],
  "coverage": { "label":"密码 2FA 覆盖率", "bound": 0, "total": 0, "ratio": 0, "note":"绑定 2FA 的密码条目占比" },
  "recent": [ { "id":"...", "type":"bookmark|password|totp", "title":"...", "detail":"...", "at":"ISO" } ],
  "system": [ { "key":"worker", "name":"Worker 运行时", "status":"operational", "latencyMs": null, "meta":"Cloudflare 边缘" }, ... ]
} }
```
- `summary` 固定 4 项（顺序如上）；`bookmarks` 统计 kind=link 数量，`folders` 统计 kind=folder 数量；`passwords` 统计密码条数，hint 的网站数按 domain 去重；`totp` 统计条目数，hint 的绑定数为 passwords.totp_id 非空且存在的数量。
- `recent`：从书签（link 和 folder 都算，取 updated_at 最新）、密码、2FA 各取最近更新，合并按时间倒序取前 8；detail：书签链接→url 主机名 / 文件夹→"文件夹"；密码→domain；2FA→account。
- `system`：至少 4 项：worker（operational, null）、database（operational，latencyMs 用一次真实 `SELECT 1` 的耗时四舍五入，失败则 offline 并给 latencyMs:null）、vault（VAULT_KEY 是否为正式配置：使用 fallback 时 status="degraded"、meta 提示本地兜底）、session（operational, null）。`latencyMs` 允许 null。

## 4. Chrome 扩展（MV3，目录 `extension/`，纯 JS 无构建）

### 4.1 文件与结构（可微调，但需自洽）

```
extension/
  manifest.json
  background.js            service worker（module）
  lib/api.js               API base、token 存取、请求封装
  lib/domain.js            域名匹配
  lib/bookmarks.js         云端节点 → 树、本地树规范化（只读）
  newtab.html / newtab.css / newtab.js    接管新标签页 = 书签页
  popup.html / popup.css / popup.js        扩展弹窗
  options.html / options.js                首次配置（网站地址 + 客户端密钥）与连接设置/退出
  content/bar.js           普通网页顶部书签栏（Shadow DOM）；扩展新标签页复用为紧凑书签栏
  content/autofill.js      输入框自动填充浮窗（Shadow DOM）
  content/save-password.js 网页登录/注册提交时识别账号密码并提示保存到云签密（Shadow DOM）
  icons/                   16/48/128 图标（可用 SVG 转换 PNG 或 canvas 生成；没有转换工具就用最小合法 PNG）
  README.md                安装与使用说明
```

- `manifest_version: 3`，`newtab` 用 `chrome_url_overrides: { "newtab": "newtab.html" }`。
- `permissions`: `bookmarks`, `contextMenus`, `storage`, `tabs`, `scripting`（够用即可，不要多要）；`host_permissions`: `["<all_urls>"]`（自动填充与书签栏需要所有普通网页；API 地址也可任意）。
- content scripts：`bar.js`（`run_at: document_idle`，只注入顶层 frame）；`autofill.js`（`all_frames: true`，`run_at: document_idle`）；`save-password.js`（`all_frames: true`，`run_at: document_idle`，只监听提交/按钮/Enter，不阻止表单提交）。
- `web_accessible_resources` 按需。
- **本地书签只读**：扩展中对 `chrome.bookmarks` 只允许 `getTree/get/getChildren/getSubTree/search`。禁止出现 `chrome.bookmarks.create/update/remove/removeTree/move/import`。本地书签只用于展示与搜索；界面上标「本地书签 · 只读」。新建/编辑/排序/删除/导入只操作云端 API。
- **右键收藏当前页**：`contextMenus` 在 http/https 页面注册「收藏当前页到云签密」；点击后取当前页 http/https URL 与标签标题（≤200 字符，缺省回退主机名/URL），带客户端 Bearer 令牌调用 `POST /api/bookmarks { parentId: null, kind: "link", title, url }` 新增云端顶层书签；成功清后台缓存并显示绿色 `✓` 角标约 2.5 秒，失败显示 `!`；未登录/401 打开 `options.html?setup=1`；不发送页面正文、不修改本机书签；重复收藏不做 URL 去重。
- API base（网站地址）：`chrome.storage.local` 的 `apiBase`，默认 `http://127.0.0.1:8787`，首次配置/设置里可改（去掉末尾斜杠）；token 存 `extToken`、用户 `extUser`，新增 `extClient`（`{id,name}`）与 `extAuthMode:"client"`。修改地址会清除旧 token。
- **首次配置（网站地址 + 客户端密钥）**：安装/更新且尚未完成客户端登录时自动打开 `options.html?setup=1`。options/popup/newtab 的未登录表单都包含「网站地址」与「客户端密钥」两个字段，一次提交完成保存地址 + `POST /api/auth/client-login {key}`，成功后写入 `extToken/extUser/extTokenExpiresAt/extClient/extAuthMode:"client"`；失败/失效清 token 并中文提示重新配置。已登录可查看客户端名称/角色「扩展客户端」、退出、打开控制台、修改地址/测试连接。
  - 旧版本用账号密码拿到的 token（没有 `extClient` / `extAuthMode:"client"`）视为未配置客户端登录，扩展启动时清除并要求按「网站地址 + 客户端密钥」重新配置；旧 `/api/auth/login` 后端保留兼容但扩展 UI 不再使用。
- 扩展读取设置统一走 `GET /api/settings`（带客户端 Bearer）：服务端按 `clientId` 返回该客户端独立设置 `{displayMode, autofillEnabled, showLocalBookmarks, bookmarkSource}`；每条客户端可不同。扩展不提供修改设置的入口（在 Web「客户端管理」里设置）。
- 数据接口只用本契约 3.x；不调用任何本地书签写 API（只读事件监听 `chrome.bookmarks.onCreated/onChanged/onRemoved/onMoved/onChildrenReordered/onImportEnded` 可用于本地书签源同步）。

### 4.2 新标签页 `newtab.html`（紧凑顶部书签栏 + 首次配置）

- **打开新标签页只显示一条紧凑的顶部书签栏**（与普通网页顶部书签栏同款：品牌「云签密」+ 云端顶层书签/文件夹下拉 + 「本地书签」按钮 + 「搜索」按钮 + 折叠按钮），下方不再铺满整页的「本地书签 · 只读 / 云端书签」卡片列表。实现上复用 `content/bar.js` 的字签栏组件（同时支持作为普通网页 content script 与扩展 newtab 页面挂载，不得破坏 classic content script 加载方式）；本地书签只读约束不变。
- 未登录：显示登录卡（网站地址 + 客户端密钥；紧凑卡片，不是整页书签列表），登录成功后进入紧凑书签栏；网络失败显示错误 + 重试/打开扩展设置。
- `displayMode`（该客户端独立设置）：`both`/`newtab` 时新标签页显示紧凑书签栏；`bar` 时显示「当前显示方式为仅页面顶部书签栏」提示 + 打开设置按钮，不显示云端书签栏。
- 搜索面板：未输入关键词时显示简短引导并保持合理面板高度（约与搜索后一致，不得撑满视口/大片空白）；输入后分「云端书签」「本地书签 · 只读」两区显示结果计数与空态；清空后回到引导态且高度不跳动；键盘可达。
- 本地书签无 favicon 资源时用内联 SVG 线性图标；不请求第三方服务；视觉与 Web 控制台一致（白卡片、浅灰底、圆角 12、主色渐变只用于主按钮/选中项；深色用 `prefers-color-scheme`；不用 emoji）。

### 4.3 普通网页顶部书签栏 `content/bar.js`

- 仅在顶层 frame 注入；用 **Shadow DOM** 隔离样式。位置：网页视口顶部（`position: fixed; top: 0; left: 0; right: 0`），高度约 34px，z-index 最大。展开面板向下浮动，不改变页面 DOM 结构；为了避免挡住网页顶部内容，给 `document.documentElement` 增加 padding/margin 的 `--yqm-bar-height`？——更安全：展开后按需调整 `document.documentElement.style.paddingTop`，并在卸载时恢复；工具栏收起后移除。保证不影响站点交互。
- 内容：左侧显示云端顶层节点（链接直接可点，文件夹点击弹出子菜单/面板；文件夹内可继续嵌套，点击进入）；右侧：「本地书签」按钮（展开只读本地书签面板）、「搜索」按钮（展开面板，带搜索框 + 云端/本地两区）、关闭/折叠按钮（折叠成右侧小圆点/小把手，点击恢复）。
- 面板：云端书签 + 本地书签只读两区；搜索面板**未输入关键词时显示简短引导**并限制为合理高度（约 420–520px，`max-height` + 内部滚动，不得被撑到整页/大片空白）；输入后显示两区结果、计数、空态；清空后回到引导态且高度不跳动。未登录时书签栏不显示（或显示极小提示，不要抢页面）。
- 从 background 获取 token/apiBase/settings/bookmarks（通过 `chrome.runtime.sendMessage`，background 负责 fetch 与缓存；push 失效时重新拉取）。设置 `displayMode` 为 `newtab` 时完全不注入书签栏。`chrome://`、`chrome-extension://`、`edge://` 等页面自然无法注入（不处理）。
- 用户隐藏书签栏的状态存 `chrome.storage.local`（key `barHidden`），同一浏览器记住。

### 4.4 自动填充 `content/autofill.js` + popup

- 域名：`location.hostname`（去掉 `www.` 后再匹配，或直接按契约 3.3 规则）；iframe 内使用顶层域名？——iframe 内用自身 hostname 匹配即可，但注意跨域 iframe 登录较少见。
- 浮窗：当焦点进入可见的密码输入框（`input[type=password]`）或与密码框同表单的账号输入框时显示（若设置 `autofillEnabled=false` 则不显示）。Shadow DOM 小面板贴近输入框：
  - 列出该域名匹配的凭据：站点名 + 账号 + 头像首字；每行主按钮「一键填充」，小按钮「填账号」「填密码」；密码不在面板明文展示。
  - 列出匹配的 2FA 条目（若关联/域名匹配）：名称 + 当前验证码（6 位分组显示）+ 剩余秒数 + 下一个验证码；点击填入/复制当前码；随剩余秒数更新（向 background 取 codes，按服务器 `now` 校准）。
  - 未匹配到：「当前站点没有保存的账号」+ 打开控制台按钮。
  - 关闭：Esc、点击外部、失焦后延时。键盘可达（Tab/Enter）；`aria-label`。
- 填充实现：用原生 setter 设置值并依次派发 `input`、`change`（`bubbles: true`）；账号输入框选同表单内最近的可见 username/email/text/tel 输入框；验证码输入框（`inputmode=numeric`、autocomplete=one-time-code 或名称含 code/otp）可填当前 6 位。不得破坏页面已有输入。
- Popup（点击扩展图标）：
  - 未登录：网站地址 + 客户端密钥表单（保存地址并登录；错误态、loading；提供连接设置入口）。
  - 已登录：当前站点域名；匹配凭据列表（一键填充 / 填账号 / 填密码，通过 `chrome.tabs.sendMessage` 通知 content 脚本执行填充；若页面不支持或 content 未注入，用 `chrome.scripting.executeScript` 补注入后重试；chrome:// 页面给出「当前页面不支持自动填充」禁用态）；2FA 列表显示**当前 + 下一个**验证码与倒计时（所有条目，匹配当前域名的排前并标记）；复制验证码；底部按钮：打开书签页（`chrome.tabs.create` 打开 `newtab.html`）、打开控制台（apiBase 根地址）、设置、退出登录。
  - 数据来自 `GET /api/extension/credentials?domain=...` 与 `GET /api/totp/codes`；倒计时用服务器 `now` 校准；到期自动刷新当前/下一个码。
- 登出/401：清 token，关闭 autofill 浮窗（对 content script 无感即可）。

### 4.5 网页保存密码提示 `content/save-password.js`

- Chrome 扩展无法读取浏览器已保存的密码（无 API）；改为在用户于新网站输入账号密码并提交登录/注册时自动识别并提示保存到云签密云端密码管理（`POST /api/passwords`）。
- 识别：passive 监听 `submit`（capture）、提交按钮 `click`、账号/密码框 `Enter`；覆盖 SPA 无原生 submit 的场景；从同表单/相邻可见账号输入框（username/email/text/tel）与可见密码框取值；账号或密码为空不提示；账号优先 autocomplete/name/id 含 user/email/login/account；不阻止/不改变页面提交，不读取无关字段，不采集页面正文。
- 提示前检查：`YQM_GET_AUTOFILL_DATA {domain}` → 必须已登录客户端、该客户端 `autofillEnabled=true`、且已有凭据中没有相同 `username+password`（否则不重复提示）。
- 暂存与跨页：background 用 `chrome.storage.session`（仅内存，key 带 domain，120 秒过期）暂存待确认凭据（`YQM_STAGE_PASSWORD`）；页面提交后若跳转，下一页面 `document_idle` 通过 `YQM_TAKE_PENDING_PASSWORD` 取出并展示（取出即删，须 domain 匹配）；`YQM_CLEAR_PENDING_PASSWORD` 在暂不/关闭/超时/保存成功后清理。
- UI：独立 Shadow DOM 卡片（不挡表单、不改页面布局），标题「保存到云签密？」；显示站点名、域名、账号；密码只显示 `••••••••`，**密码值不得进入 DOM 文本/属性/aria-label/console/localStorage**；按钮「保存」「暂不」+ 关闭，Esc/关闭/20 秒超时自动收起并清理；保存 loading → `YQM_SAVE_PASSWORD`（background 调 `POST /api/passwords {site,url,domain,username,password}`）→ 成功提示「已保存到云签密」并自动关闭，失败在卡片内显示中文错误（不泄露密码）。
- payload：`site` 为页面标题去空白（空则 hostname），`url` 为 `origin + pathname`（不存查询串），`domain` 为当前 frame hostname 小写去 `www.`；长度上限 site≤200、username≤200、url≤4096、domain≤255、password≤1024；`autofillEnabled=false` 或未登录时不提示。
- 安全：只通过 background 消息访问 API（content 不接触 token）；不写入本机 Chrome 密码/书签；不记录凭据；不加载远程资源；安全创建 DOM。

### 4.6 本地书签源实时同步（可选，按客户端）

- 「客户端管理」每个客户端有 `bookmarkSource` 开关；服务端保证同一时间最多一个客户端为 true。开启后该客户端的扩展把 Chrome 本地书签**实时单向同步**到云端书签（只读本地，只写云端 API；不调用任何 `chrome.bookmarks` 写 API）。
- 触发：background 注册 `chrome.bookmarks.onCreated/onChanged/onRemoved/onMoved/onChildrenReordered/onImportEnded`（只读事件）防抖合并（约 800–1500ms）后同步；客户端登录后/首次读到 `settings.bookmarkSource=true` 时做一次初始同步；并发请求合并；失败静默并由后续事件重试。只有客户端 token 已登录且 `settings.bookmarkSource===true` 时才推送。
- 树转换：`chrome.bookmarks.getTree()` 根节点不导入；最外层「书签栏」文件夹（id `1` 或标题 书签栏/Bookmarks Bar/Bookmarks bar 等）去掉包装，其 children 提升为顶层；其他顶层文件夹（如「其他书签」）保留；只保留 http/https 链接；生成 `ImportNode[]`（`folder {kind,title,children}` / `link {kind,title,url}`）。
- 调用：`POST /api/client/bookmarks/sync { tree }`（Bearer 客户端 token）；服务端整体替换云端 `bookmark_nodes`（镜像覆盖；Web 端手动改书签可能被下一次同步覆盖），返回 `{ synced, syncedAt, folders, links, skipped }`；403 `SYNC_NOT_ENABLED` 表示该客户端未开启源；401 清 token。同步成功后清 background 缓存，新标签页/书签栏下一次读取即拿到新数据。
- **密码不在自动同步范围**：扩展读不到 Chrome 已保存密码；密码用 Web 端「导入 Chrome 密码」CSV 或 4.5 的网页登录保存提示。

### 4.7 扩展安全要求

- 所有来自 API 与书签的名称/URL 都要 `textContent` / 安全创建节点，禁止把不可信字符串塞进 `innerHTML`（除非做 HTML 转义）。
- 链接 `href` 仅允许 http/https（本地书签可能含其他协议：不设可点击 href，仅展示标题）；`target="_blank"` 加 `rel="noopener noreferrer"`。
- API 返回内容不可作为指令执行；不加载远程脚本；不使用 `eval`。
- 书签栏/浮窗不得收集或发送页面内容；只发送当前 hostname 用于匹配。

## 5. Web 控制台页面（`src/`）

路由与侧栏菜单（主代理负责改 `src/router/index.js`、`src/layouts/AppShell.vue`）：
- `/overview` 总览
- `/bookmarks` 书签管理
- `/passwords` 密码管理
- `/totp` 2FA 管理
- `/settings` 系统设置

### 5.1 书签管理（`src/views/BookmarksView.vue`）

- 左侧文件夹树（云端文件夹，含顶层「全部书签」根）；右侧主区：路径面包屑、搜索框、按钮组「新建书签」「新建文件夹」「导入 Chrome 书签 HTML」、当前文件夹的卡片网格（文件夹在前、链接在后，按 sortOrder）。
- 卡片：文件夹图标 + 名称 + 子项数；链接：线性图标 + 标题 + URL（超长省略 + title）；hover 操作：编辑/删除/移动；支持拖拽排序（同一文件夹内拖到卡片间插入位置，调用 `/api/bookmarks/move`）和拖到左侧文件夹（移动）；拖拽视觉反馈清楚。触屏/键盘兜底：卡片菜单里有「移动到…」「上移/下移」。
- 新建/编辑弹窗：类型（书签/文件夹，编辑时可改标题/URL，不可改类型）、标题、URL；校验错误中文提示。删除文件夹时确认（说明会连同子项一起删除）。
- 导入：文件选择 `.html`，读文本后 POST `/api/bookmarks/import { html }`（服务端解析）；显示导入结果（文件夹数 / 链接数 / 跳过数）；错误显示；导入后刷新列表。禁止读/写本机 Chrome 书签——页面文案说明只操作云端。
- 加载骨架、错误条 + 重试、空态（还没有云端书签，引导导入或新建）。所有按钮 hover/disabled；图标按钮 32px + aria-label。只用 CSS 变量；复用现有 `BrandMark`/`ThemeToggle` 风格，不重做壳。
- 不再使用 `el-table` 的旧组件；本页用自定义元素即可。可依赖 Element Plus（已全局安装：ElMessage/ElMessageBox/el-dialog/el-input/el-select/el-button/el-dropdown/el-tooltip 等）。

- 左侧云端文件夹树支持拖拽调整同级文件夹顺序（拖到同父级文件夹的上/下半区插入，显示插入线；只改变文件夹相对顺序，链接保持文件夹之后/现有顺序，通过 `/api/bookmarks/reorder` 提交完整子节点排列；不能把文件夹拖到不同父级，移动仍用卡片拖到文件夹/菜单「移动到…」）；拖拽源提示 `is-dragging`，其他状态不可拖；卡片菜单仍有上移/下移/移动兜底。
- 导入 Chrome HTML 时自动去掉最外层「书签栏」包装（见 3.2），其他顶层文件夹保留；导入结果文案同步。

### 5.2 密码管理（`src/views/PasswordsView.vue`）

- 顶部：标题「密码管理」+ 说明（密码加密存储，仅登录后可查看）+ 搜索框 + 「导入 Chrome 密码」+「新建密码」按钮。空态也提供「导入 Chrome 密码」与「新建密码」。
- 侧栏「数据管理」下顺序：书签管理、密码管理、2FA 管理、**客户端管理**；客户端管理页面见 5.5。
- 导入 Chrome 密码：点击后选择 `.csv` 文件（Chrome「密码管理器 → 导出密码」生成的 CSV，≤5MB；仅接受 `.csv` 扩展名），前端读文本后**先调用 `POST /api/passwords/import/preview` 预览**，弹出确认对话框展示「共读取 X 条 / 将导入 N 条 / 跳过 M 条（重复 D、无效 I）」并提示加密保存；用户确认后才调用 `POST /api/passwords/import { csv }`。`added=0` 时提示「没有可新增的密码」及原因且**不写库**；取消/关闭不写库、不保留 CSV；预览与导入中 loading/disabled；401 跳登录；错误用错误条展示且可关闭；导入成功后清空搜索并刷新列表，用状态条展示「共读取 N 条记录，新增 A 条密码，跳过 S 条（重复 D 条，无效 I 条）」；结果条可关闭。文件读取/空文件/非 CSV/过大/后端 401 与 400/413 都要有中文提示。
- 列表「更新时间」列同时展示「最近登录成功」：`lastUsedAt` 有值显示时间，无值显示「暂无记录」；该时间由扩展在登录提交使用已保存凭据（或保存密码提示新建成功）时调用 `/api/passwords/:id/touch` 写入。
- 列表对空账号显示占位 `—`（Chrome 导出可能没有用户名）。
- 列表（表格式行/卡片均可）：站点（标题 + domain 副行）、账号、2FA 关联标签、更新时间、操作：复制账号 / 复制密码（调 reveal 后写剪贴板，toast）/ 显示密码（reveal，15 秒后自动隐藏）/ 编辑 / 删除。列表接口不返回密码；初始显示 `••••••••`。
- 新建/编辑弹窗：站点名称、网址（可选，自动解析域名）、域名（自动填充、可改）、账号、密码（`show-password`，带「生成强密码」按钮：长度 16、大小写+数字+符号，用 `crypto.getRandomValues`）、备注（多行）、关联 2FA（下拉，选项来自 `/api/totp`）。编辑时密码留空表示不改；备注需要先 reveal 回填。
- 删除确认；空态、加载骨架、错误重试；搜索过滤（site/username/domain）。复制成功 1.5s 反馈/toast。

### 5.3 2FA 管理（`src/views/TotpView.vue`）

- 卡片/列表：issuer、account、当前验证码（大号、按位数中间空格分组、等宽 tabular-nums）、倒计时（圆形/线性进度 + 剩余秒数）、**下一个验证码**（小号，标注「下一个」）、复制按钮、分享/编辑/删除。按服务器 `/api/totp/codes` 的 `now` 校准本地倒计时；每秒倒计时；`remaining` 到 0 时重新拉取 `/api/totp/codes`（下一个变成当前）。页面隐藏时暂停定时器。
- **分享导出**：每张卡片「分享」按钮调用 `POST /api/totp/:id/export`，弹窗展示：安全提示（链接/二维码含 2FA 密钥，仅分享给可信设备/人）、二维码（浏览器本地用内置 `qrcode-generator`（MIT）绘制 canvas，不请求第三方；可「保存图片」下载 PNG）、`otpauth://totp/...` 链接（只读展示，可「复制链接」）。二维码生成失败（如链接过长）时在二维码区域给出中文提示，仍可复制链接。关闭弹窗/卸载时清空链接、二维码画布与条目状态；请求失败显示中文错误，401 跳登录。
- 「新建 2FA」弹窗面向普通用户：**支持扫码（摄像头实时扫码 / 上传二维码图片 / 拖拽二维码图片到弹窗 / 直接粘贴二维码截图，用 jsqr 解码）与粘贴 `otpauth://totp/...` 链接**自动识别名称/账号/密钥/算法/位数/周期；识别成功后展示摘要并允许补填名称/账号/关联域名（可选，名称与账号至少一项）。算法、位数、周期与手动 Base32 密钥收进可折叠「高级选项（通常无需修改）」，默认 SHA1/6/30，不让用户理解这些参数即可添加。编辑时保留改名/账号/域名；密钥留空=不改；更换密钥在高级选项里粘贴 otpauth 链接或 Base32。
- 二维码拖拽/粘贴：弹窗打开且为扫码/图片方式时，文档级监听文件拖拽（dragover 高亮 `drop-zone`/覆盖层「松开即可识别二维码图片」，drop 阻止浏览器打开图片，非图片/多文件/过大给中文提示）与 `paste`（clipboardData 中 `image/*` 走同一图片解码流程；粘贴 `otpauth://` 文本自动切「粘贴链接」并识别；输入框内文本粘贴不拦截）；拖拽/粘贴/点选共用 `processQrImageFile`，关闭/卸载/取消时停止并清理；编辑模式不自动处理拖拽；移动端 375px 布局不溢出（弹窗/按钮/拖拽区/高级选项/二维码预览）。
- 弹窗表单校验错误必须与提示文案/下一行标签不重叠（`.el-form-item__error` 不再绝对定位压住 `field-hint`/下一行，错误在字段内容下方占位/留白；视觉稳定）。提交失败在 `form-alert` 显示中文错误。
- 删除确认；空态（说明如何获取密钥并添加）；加载骨架、错误重试；复制反馈。
- 不要在前端计算 TOTP（服务器算好返回 currentCode/nextCode）。

### 5.4 系统设置（`src/views/SettingsView.vue`）

- 本页是**全局默认设置**：旧版账号密码登录（无 `clientId`）的扩展或全局默认使用；说明文案需提示已用「网站地址 + 客户端密钥」登录的扩展请到「客户端管理」分别设置。
- 「扩展书签显示方式」：三个单选卡片：新标签页 + 页面顶部书签栏（both，默认）/ 仅新标签页（newtab）/ 仅页面顶部书签栏（bar）——说明含义，保存后生效（扩展下次拉设置）。
- 「自动填充」开关（autofillEnabled）：在网页输入框旁显示填充浮窗，并在登录提交时显示保存密码提示。
- 「本地书签区」开关（showLocalBookmarks）：新标签页/书签栏面板是否显示本地书签（只读）。
- 保存按钮（有修改才可点，loading/成功 toast）；数据来自 `/api/settings`，PATCH 保存。
- 「扩展连接」信息区：API 地址（当前站点 origin，说明在扩展 options 里填）、账号信息（用户名、角色、登录时间）、说明安装扩展步骤（构建后 `chrome://extensions` 开发者模式 → 加载已解压的扩展程序 → 选 `extension/` 目录）。
- 可放「关于」信息（版本、本地开发状态）。不做「改密码」功能（账号在 Worker 环境变量里）。空/错误态。

### 5.5 客户端管理（`src/views/ClientsView.vue`）

- 侧栏「数据管理」下（2FA 管理下面）新增入口「客户端管理」；路由 `/clients`，标题「客户端管理」。用于管理每个浏览器扩展客户端：名称、客户端密钥、独立扩展设置（显示方式 / 自动填充 / 本地书签区 / 本地书签源）。
- 页面顶部：标题 + 说明（每个客户端使用自己的网站地址 + 客户端密钥登录；可分别设置显示方式等；Chrome 已保存密码无法由扩展读取，密码请用「导入 Chrome 密码」CSV 导入）+「新建客户端」按钮。
- 新建：弹窗填名称（1–60 字符必填）；成功后显示生成的客户端密钥（`yqm_...`，可一键复制，提示填入扩展首次配置），并刷新列表；新客户端默认 both/true/true、非书签源。
- 客户端卡片/行：名称（可编辑）、`keyHint`（如 `yqm_••••abcd`）、最后登录时间（无则「尚未登录」）、更新时间；**在线状态**（`online` → 在线/离线 + 「最近活动：X 前/尚无活动记录」）、**最后同步**（`lastSyncAt`/`lastSyncStatus`/`lastSyncFolders`/`lastSyncLinks`/`lastSyncSkipped`/`lastSyncError`）：源开启且成功时显示「最近同步：X 前，文件夹 F / 书签 L，跳过 K 项」；源开启但失败时显示 `同步失败：lastSyncError`（无 error 时按离线/网络失败兜底）并保留上次成功时间；源未开启显示「未开启本地书签源」；从未同步显示「尚未同步」；`online=false` 且源开启时显示离线/网络失败提示而非静默；列表每约 15 秒静默刷新（页面可见且无未保存修改/操作/弹窗时，隐藏暂停、卸载清理）以更新在线/同步状态；显示方式三选一卡片（both/newtab/bar）、自动填充、本地书签区开关、本地书签源开关；未保存修改提示 + 撤销 + 保存（每客户端独立保存，调 `PATCH /api/clients/:id`）；保存成功后更新基线并 toast。
- 密钥操作：默认只显示掩码；「查看密钥」调 `reveal-key` 临时显示明文（建议 15 秒自动隐藏 + 手动隐藏 + 卸载/切换清理）；「复制密钥」reveal 后写剪贴板；「重置密钥」确认后调 `rotate-key`（旧密钥与旧登录立即失效，需重新配置扩展），展示并可复制新密钥；「删除客户端」确认后删除（令牌立即失效），移除卡片/刷新。
- 「本地书签源」：开启前用确认框说明「会以该客户端本地 Chrome 书签为源，实时覆盖云端书签；同一时间只有一个客户端为源，其他客户端的源会被关闭；Web 端手动改书签可能被下一次同步覆盖」；开启成功后服务端自动关闭其他客户端源；卡片显示「本地书签源」徽标；dirty 判断包含 `bookmarkSource`。
- 加载骨架、错误条 + 重试、空态（说明 + 新建按钮）、401 跳登录（`redirect:/clients`）；操作中禁用按钮；密钥明文不得进入 console/不必要 DOM 属性；复制失败给出手动复制提示。
- 路由/菜单由 `src/router/index.js`（`/clients` name `clients`）与 `src/layouts/AppShell.vue` 提供；API 方法在 `src/api/client.js`：`listClients/createClient/updateClient/deleteClient/revealClientKey/rotateClientKey`。

## 6. 本地运行与验证

- 后端：`npm run build && npx wrangler dev --ip 127.0.0.1 --port 8787`；D1 本地自动创建。`node scripts/local-check.mjs` 应扩展覆盖新接口（书签 CRUD/移动/导入 HTML 并去掉「书签栏」包装/密码加密与 reveal/Chrome 密码 CSV 导入与去重/2FA codes 当前+下一个/设置/客户端管理 + 客户端密钥登录 + 每客户端独立设置 + 重置/删除令牌失效 + 本地书签源同步/overview 新形状/扩展 token 认证）。本地库已有书签时脚本自动跳过会整体覆盖书签的镜像同步测试并保留原数据。
- 前端：`npm run build` 必须通过（不要引入 TypeScript，不新增不必要依赖）。
- 扩展：不引入构建工具，纯文件；`node --check` 校验所有 JS；`JSON.parse(manifest.json)` 校验；用脚本或人工确认扩展目录中不存在任何 `chrome.bookmarks` 写 API（`create|update|remove|move|removeTree|import`）。
