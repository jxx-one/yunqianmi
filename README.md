# 云签密 v2 · 云端书签 / 密码 / 2FA

跨设备同步云端书签、密码与 2FA 的个人工具：**Cloudflare Worker + D1** 提供 API 与静态站点，**Web 控制台**（Vue 3 + Vite + Element Plus）负责管理数据，**Chrome MV3 扩展**（`extension/`，纯 JS 无构建）负责新标签页书签、网页顶部书签栏与密码自动填充。

- 本地书签**只读**：扩展只展示/搜索 Chrome 本机书签，不会创建、修改、移动、删除或导入本机书签；云端书签的增删改、导入在 Web 控制台完成（扩展右键菜单可把当前页收藏到云端书签顶层；也可由「客户端管理」开启单个客户端的**本地书签源**，让该电脑本地书签变更实时单向覆盖同步到云端）。
- 密码、备注与 2FA 密钥使用 `VAULT_KEY` 做 AES-256-GCM 加密后写入 D1；列表接口不返回明文。
- 本版为**单账号**模式，不提供注册与修改密码；账号来自 Worker 环境变量，未配置时进入本地演示模式。
- 每个浏览器扩展是一个「客户端」，在 Web 控制台 **客户端管理** 中创建并分配独立**客户端密钥**；扩展首次配置填「**网站地址 + 客户端密钥**」，每个客户端可分别设置书签显示方式、自动填充、本地书签区、本地书签源。
- 密码支持「**导入 Chrome 密码**」CSV；扩展无法读取 Chrome 已保存的密码，但会在你在新网站登录/注册提交时自动识别并提示保存到云签密。
- 打开新标签页只显示**紧凑顶部书签栏**（品牌 + 云端书本/文件夹下拉 + 本地书签 + 搜索），不再铺满整页书签列表；普通网页顶部书签栏同款；搜索面板未输入时显示简短引导，不会撑满屏幕。
- 任意 http/https 网页右键可选择「**收藏当前页到云签密**」，把当前页作为链接书签写入云端顶层（不修改本机书签）；成功/失败通过工具栏角标提示，未登录时会打开扩展设置页。

完整设计契约见 [docs/contract.md](docs/contract.md)，扩展安装与使用说明见 [extension/README.md](extension/README.md)。

## 目录结构

```
index.html                  Vite 入口
src/                        Web 控制台源码（Vue 3）
  api/client.js             统一 /api 客户端
  composables/              登录态、主题
  layouts/AppShell.vue      侧栏 + 顶栏 + 页签 + 内容区
  views/                    登录 / 总览 / 书签 / 密码 / 2FA / 客户端管理 / 设置
  vendor/                   内置第三方库（qrcode-generator，MIT，2FA 分享二维码本地生成）
  styles/                   设计 token、基础样式、各页面 scoped CSS
worker/                     Cloudflare Worker 后端（原生模块，无框架）
  index.js                  路由分发与静态资源兜底
  auth.js / client-key.js   Cookie/Bearer/客户端密钥会话、密钥生成与哈希
  clients.js                客户端管理（密钥、每客户端独立设置、本地书签源）
  vault.js                  AES-256-GCM 加密
  bookmarks*.js             书签 CRUD、移动/重排、Netscape HTML 导入（去掉书签栏层）、本地书签源同步
  passwords.js / passwords-import.js  密码与 Chrome 密码 CSV 导入
  totp*.js                  2FA（RFC 6238 验证码）
  settings.js / overview.js 设置（按客户端/全局）与总览统计
migrations/0001_init.sql    D1 表结构（本地由 ensureSchema 自动建表）
migrations/0002_clients.sql 客户端表（密钥、每客户端独立设置、本地书签源）
extension/                  Chrome MV3 扩展
scripts/local-check.mjs     本地端到端接口验收脚本
wrangler.jsonc              Worker + 静态资源 + D1 绑定
```

## 本地运行

要求：Node.js ≥ 22（Vite 7 / wrangler 4），Windows / macOS / Linux 均可。

```bash
npm install
npm run build
npm run start:local
```

`npm run start:local` 等价于 `npx wrangler dev --ip 127.0.0.1 --port 8787`，使用本地 D1 与 `dist/` 静态资源；打开 <http://127.0.0.1:8787>。

- 未配置 `APP_USERNAME` / `APP_PASSWORD` 时为**演示模式**，登录页会显示并可一键填入演示账号：`admin` / `yunqianmi2026`。
- 要切换到正式模式，复制 `.dev.vars.example` 为 `.dev.vars`（已被 git 忽略），填写 `APP_USERNAME`、`APP_PASSWORD`、`SESSION_SECRET`、`VAULT_KEY`。本地开发不配置 `VAULT_KEY` 时会使用兜底密钥，总览的 `vault` 状态显示为 `degraded`。
- 首次启动会由 Worker 的 `ensureSchema` 自动建表，无需手动执行迁移。

前端开发可另开 `npm run dev`（Vite 默认 5173，`/api` 代理到 `127.0.0.1:8787`）；也可以只 `npm run build` 后用 `wrangler dev` 同时提供页面与 API。

## 验证

```bash
# 1) 构建前端（生成 dist/）
npm run build

# 2) 启动本地服务（另一个终端 / 后台）
npm run start:local

# 3) 端到端接口验收（会清理自己创建的测试数据并恢复设置）
npm run check

# 4) 扩展静态检查（只读约束、语法、XSS、资源、图标）
npm run check:extension
```

`scripts/local-check.mjs` 默认访问 `http://127.0.0.1:8787`，覆盖：Web Cookie 与扩展 Bearer 登录、总览形状、全局设置、书签 CRUD / 移动 / 重排 / 递归删除 / Netscape HTML 导入（含去掉最外层「书签栏」包装）、密码加密存储 / reveal / PATCH / 删除、**Chrome 密码 CSV 导入与去重**、2FA 密钥解析与当前/下一个验证码（独立 HMAC 计算比对）、扩展按域名取凭据与点号边界匹配、**客户端 CRUD / 客户端密钥登录 / 每客户端独立设置 / 密钥重置与删除失效 / 本地书签源同步**。脚本会清理自己创建的测试数据（若本地已有书签，会自动跳过会整体覆盖书签的镜像同步测试，保留原有书签）。非演示模式请设置 `LOCAL_CHECK_USERNAME` 与 `LOCAL_CHECK_PASSWORD`，也可用 `LOCAL_CHECK_BASE` 指定服务地址。

## 扩展安装与首次配置

1. 按上面步骤启动本地服务。
2. 在 Web 控制台登录 → 左侧「数据管理」→「**客户端管理**」→ 新建客户端；复制页面展示的**客户端密钥**和当前**网站地址**（例如 `http://127.0.0.1:8787`）。
3. 打开 `chrome://extensions`，开启「开发者模式」，点「加载已解压的扩展程序」选择 `extension/` 目录（已安装则点重新加载）。
4. 安装/更新后会自动打开扩展设置页（也可点工具栏图标 →「连接设置」/「设置」）：首次配置填写 **网站地址 + 客户端密钥**，点「保存并登录」。新标签页未登录时同样可以直接填这两项登录。
5. 新标签页只显示紧凑顶部书签栏；普通网页顶部也会出现同款书签栏。显示方式、自动填充、本地书签区、本地书签源在 Web「客户端管理」里按客户端分别设置。
6. 在任意 http/https 网页右键，选择「**收藏当前页到云签密**」即可把当前页收藏到云端书签顶层；可在 Web「书签管理」里移动到文件夹或重命名。

说明：
- **本地书签源**：在客户端管理里为某个客户端开启后，该电脑 Chrome 本地书签的增删改/移动会实时同步覆盖到云端书签（单向，不会改本机书签）；同一时间只有一个客户端可作为源；Web 端手动改书签可能在下一次同步被覆盖。
- **密码**：Chrome 已保存密码无法由扩展读取。可在 Web「密码管理」使用「导入 Chrome 密码」导入 CSV；在网页登录/注册提交时，扩展也会识别账号密码并弹出「保存到云签密？」提示（受该客户端自动填充开关控制）。
- 2FA 新建支持扫码（摄像头/上传二维码图片）或粘贴 `otpauth://` 链接，自动识别参数；算法/位数/周期收在「高级选项」。已添加的 2FA 可点「分享」导出 `otpauth://` 链接和二维码（浏览器本地生成，可保存二维码图片），供 Google Authenticator、Microsoft Authenticator、1Password 等其他身份验证器扫码或粘贴链接添加；导出仅 Web 管理员可用，链接/二维码含密钥，请勿公开分享。

## 部署（Cloudflare Workers）

仓库包含 [.github/workflows/deploy.yml](.github/workflows/deploy.yml)：推送到 `main` 或手动触发后执行 `npm ci` → `npm run build` → 用 Secret `D1_DATABASE_ID` 注入 `wrangler.jsonc` 的 `database_id` → 远程 D1 迁移 → `wrangler deploy` 并同步 Worker Secrets。

### 1. 线上需要创建/编辑的文件与资源

| 对象 | 操作 | 说明 |
| --- | --- | --- |
| Cloudflare D1 数据库 | 创建（必填） | 名称保持 `yunqianmi`（与 `wrangler.jsonc`、工作流迁移命令一致）；创建后复制 **Database ID** |
| `wrangler.jsonc` | 不需要手动编辑 | 仓库里保留 `database_id: "local-dev-placeholder"` 供本地开发；部署时工作流会用 Secret `D1_DATABASE_ID` 自动替换（只在 CI 运行期修改，不提交） |
| `migrations/*.sql` | 不需要手动执行 | 工作流会执行 `d1 migrations apply yunqianmi --remote`；本地开发由 Worker 自动建表/补列 |
| `.dev.vars` | 本地开发需要（可选） | 复制 `.dev.vars.example` 为 `.dev.vars` 填写本地账号与密钥；已被 git 忽略，**不要**上传 |
| `.github/workflows/deploy.yml` | 仓库已提供 | 推送到 `main` 或手动触发；不需要修改 |
| `extension/` | 本地加载 | 线上部署后在扩展首次配置填线上网站地址 + 客户端密钥 |

> 如果你使用其他 D1 数据库名，需要同时修改 `wrangler.jsonc` 的 `database_name` 和 `deploy.yml` 里的 `yunqianmi` 迁移命令。

### 2. GitHub 仓库 Secrets（Settings → Secrets and variables → Actions → New repository secret）

| Secret 名称 | 值 / 说明 | 是否必填 |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token（需有 Workers Scripts:Edit、D1:Edit 权限） | 必填 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID（Dashboard 右侧 / 账户信息里） | 必填 |
| `D1_DATABASE_ID` | Cloudflare D1 数据库 `yunqianmi` 的 Database ID（工作流会写入 `wrangler.jsonc`） | 必填 |
| `APP_USERNAME` | 控制台管理员用户名 | 必填 |
| `APP_PASSWORD` | 控制台管理员密码（请使用强密码） | 必填 |
| `SESSION_SECRET` | 任意足够长的随机字符串，用于签发 Cookie/Bearer 会话 | 必填 |
| `VAULT_KEY` | 任意足够长的随机字符串，用于加密密码/备注/2FA 密钥/客户端密钥 | 必填 |

可选：若想自定义站点名称，可在 Worker 的 Variables/Secrets 中配置 `APP_NAME`（不配则默认「云签密」；当前工作流未强求）。

### 3. 部署步骤

1. 在 Cloudflare 创建名为 `yunqianmi` 的 D1 数据库，复制 **Database ID**。
2. 在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 按上表逐个添加 7 个 Secrets（D1_DATABASE_ID 也在其中，避免手动改 `wrangler.jsonc`）。
3. 推送到 `main` 或手动运行 **Deploy to Cloudflare Workers**；工作流会自动构建、迁移和部署。
4. 打开线上地址，用 `APP_USERNAME` / `APP_PASSWORD` 登录 Web 控制台 →「客户端管理」创建客户端并复制密钥 → 在浏览器扩展首次配置里填「线上 HTTPS 网站地址 + 客户端密钥」。
5. 生产环境务必配置足够长的随机 `SESSION_SECRET` 与 `VAULT_KEY`，并通过 HTTPS 访问；不要把 `.dev.vars`、导出的密码 CSV 或客户端密钥提交到仓库。

### 4. 本地开发变量（`.dev.vars`，可选）

| 变量名 | 值 / 说明 | 是否必填 |
| --- | --- | --- |
| `APP_NAME` | 站点名称（默认云签密） | 可选 |
| `APP_USERNAME` | 本地登录用户名；不配进入演示模式（admin / yunqianmi2026） | 可选 |
| `APP_PASSWORD` | 本地登录密码 | 可选 |
| `SESSION_SECRET` | 会话签名密钥；不配使用本地开发兜底 | 可选 |
| `VAULT_KEY` | 密码/备注/2FA/客户端密钥加密密钥；不配使用本地开发兜底（总览会显示 vault degraded） | 可选 |

## 说明

- 本目录为从构建产物与 source map 恢复的源码：`worker/` 来自 `.wrangler/tmp/dev-*/index.js.map` 的原始 `sourcesContent`，前端 `src/` 依据 `dist/` 与 [docs/contract.md](docs/contract.md) 重建，页面文案、类名与视觉尽量与恢复前保持一致。
- 历史记录中曾出现 `src/`、`worker/` 等目录缺失的打包版本；如再次迁移，请确保包含 `package.json`、`package-lock.json`、`wrangler.jsonc`、`vite.config.js`、`src/`、`worker/`、`scripts/`、`public/` 与 `extension/`。
