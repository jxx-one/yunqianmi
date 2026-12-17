# 云签密 Chrome 扩展（MV3）

纯 JavaScript、无构建步骤的 Chrome Manifest V3 扩展：接管新标签页作为书签页，在普通网页顶部显示紧凑书签栏，为登录/注册表单提供账号密码保存提示，并为密码输入框提供自动填充浮窗与 2FA 验证码；支持右键把当前页收藏到云端书签。

> 本地书签只读。扩展只展示与搜索这台 Chrome 的书签，不会新建、修改、移动、删除或导入本地书签；云端书签的编辑在 Web 控制台完成（右键「收藏当前页到云签密」可把当前页新增为云端书签顶层链接；开启「本地书签源」时，扩展只把本地书签单向同步到云端，不修改本地）。
>
> 首次配置只需两项：**网站地址（API 地址）+ 客户端密钥**。客户端密钥在 Web 控制台「客户端管理」中为每个客户端创建；扩展不再使用账号密码登录。

## 文件一览

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 清单：权限、新标签页覆盖、service worker、content scripts（bar / autofill / save-password） |
| `background.js` | Service Worker：书签栏/自动填充数据代理与缓存；右键菜单「收藏当前页到云签密」；待保存密码暂存（session）；本地书签源同步调度；首次安装/更新引导 |
| `lib/api.js` | API 地址与令牌存取、客户端密钥登录 `loginWithClientKey`、`extClient`/`extAuthMode`、旧 token 兼容、Bearer 请求、收藏当前页 `addCloudBookmark`、本地同步与保存密码封装 |
| `lib/domain.js` | 按契约做域名匹配（点号边界、端口、大小写） |
| `lib/settings.js` | 显示方式 / 自动填充 / 本地书签区 / 本地书签源设置的归一化 |
| `lib/bookmarks.js` | 云端节点转树、本地树整理（只读）、本地书签树转 ImportNode[]、搜索过滤 |
| `lib/dom.js` | 安全 DOM 创建、内联 SVG 图标、首字、时间格式化 |
| `newtab.html` / `.css` / `.js` | 新标签页：首次配置（网站地址 + 客户端密钥）、错误与「仅页面顶部书签栏」提示；登录后只保留紧凑顶部书签栏与极简页 |
| `popup.html` / `.css` / `.js` | 工具栏弹窗：连接云签密（网站地址 + 客户端密钥 + 连接设置）、站点凭据、2FA、填充、复制、底部入口 |
| `options.html` / `.css` / `.js` | 扩展设置：首次配置（网站地址 + 客户端密钥）、已登录后的连接设置/当前客户端/退出/只读说明 |
| `content/bar.js` / `bar.css` | 顶部紧凑书签栏（Shadow DOM）：云端顶层节点、文件夹下拉、本地只读面板、搜索面板、折叠把手；也在扩展新标签页中复用 |
| `content/autofill.js` / `autofill.css` | 输入框自动填充浮窗（Shadow DOM）：凭据填充、2FA 填入/复制、倒计时与自动刷新 |
| `content/save-password.js` / `save-password.css` | 登录/注册提交后提示把账号密码保存到云端（只读捕获；通过后台消息暂存/取回/保存；不写本地 Chrome 密码） |
| `content/shared.css` | content scripts 的 Shadow DOM 令牌与基础组件 |
| `styles/theme.css` / `pages.css` | 扩展页面的设计变量（浅色 + `prefers-color-scheme` 深色）与通用组件 |
| `icons/icon16.png` `icon48.png` `icon128.png` | 扩展图标，由品牌盾牌与脉冲线组成 |
| `scripts/check-extension.mjs` | 静态检查：清单、语法、只读书签、禁用的不安全写法、资源引用、页面 ID 一致性 |

## 安装与首次配置

1. 按项目根目录 [README.md](../README.md) 启动本地后端（含客户端管理）：例如 `npm run build && npx wrangler dev --ip 127.0.0.1 --port 8787`。
2. 打开 Chrome 的 `chrome://extensions`，开启右上角「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择本目录 `extension/`。
4. 新标签页会被接管为云签密书签页；工具栏会出现「云签密」图标。
5. **安装后会自动打开扩展设置页** `options.html?setup=1`。更新（update）时如果本机还没有客户端登录状态，也会自动打开该页；已用客户端密钥登录的浏览器更新时不会打扰。
6. 在 Web 控制台登录（演示模式下管理员账号为 `admin` / `yunqianmi2026`，仅 Web 端使用），进入「客户端管理」，创建客户端并复制**客户端密钥**（密钥只在创建/重置或手动查看时显示）。
7. 在自动打开的扩展设置页填写：
   - **网站地址（API 地址）**：本地默认 `http://127.0.0.1:8787`；Worker 部署在线上或另一台电脑时，填写你的网站地址（`http://` 或 `https://` 开头，末尾斜杠会自动去掉）。
   - **客户端密钥**：粘贴上一步复制的密钥。
   - 点击「保存并登录」：先保存网站地址，再用客户端密钥登录；成功后显示当前客户端名称与角色「扩展客户端」。
8. 也可以从弹窗未登录表单或新标签页登录表单完成同样的「网站地址 + 客户端密钥」配置；两处都提供「连接设置」按钮打开扩展设置页。

**从旧版升级**：旧版使用账号密码登录写入的 token 没有 `extAuthMode=client` 与 `extClient`，会被视为「尚未配置客户端」：扩展会自动清除旧 token，显示未登录界面并提示重新填写网站地址 + 客户端密钥；`onInstalled` 的 update 分支也会在这种情况下打开设置页。旧账号密码登录函数仅保留兼容，不再被任何表单使用。

## 登录、API 与设置流程

- **API 地址**：保存在 `chrome.storage.local` 的 `apiBase`，默认 `http://127.0.0.1:8787`；末尾斜杠会被去掉，只接受 `http`/`https` 地址（不允许凭证、查询串或 hash）。修改地址会清除本地登录令牌，避免把旧令牌发送给其他服务。
- **客户端密钥登录**：`POST /api/auth/client-login`，请求体 `{ "key": "<客户端密钥>" }`。成功返回 `{ token, expiresAt, user, client }`：`user.role="client"`、`roleLabel="扩展客户端"`，`client={ id, name }`。
- **本地存储**：登录成功后写入 `extToken`、`extUser`、`extTokenExpiresAt`、`extClient`、`extAuthMode: "client"`；**客户端密钥不写入任何存储、不记录日志**，只出现在本次登录请求体里。服务端令牌有效期 30 天。
- **每个客户端独立设置**：扩展登录后照常调用 `GET /api/settings`，服务端按令牌里的客户端身份返回该客户端自己的 `{ settings: { displayMode, autofillEnabled, showLocalBookmarks, bookmarkSource } }`；显示方式、自动填充、本地书签区、本地书签源都按客户端分别设置。
- **兼容识别**：`getAuthState()` 只有在存在非空 `extToken` 且 `extAuthMode === "client"` 并带有有效 `extClient` 时才算已登录；否则清除旧令牌并返回未登录（`legacy: true` 时页面给出提示）。
- **请求**：全部带上 `Authorization: Bearer <token>`，`credentials: "omit"`、`cache: "no-store"`，不携带 Cookie。Service Worker 同样从 `chrome.storage.local` 读取令牌。
- **401**：`lib/api.js` 会清除 `extToken`、`extUser`、`extTokenExpiresAt`、`extClient`、`extAuthMode`；页面回到登录表单并提示重新输入客户端密钥；Service Worker 清缓存并清除待保存密码；书签栏收起。
- **退出登录**：清除扩展本地令牌与 `extClient`/`extAuthMode`；Service Worker 通过 `chrome.storage.onChanged` 清缓存并清理待保存密码；修改 API 地址同样会清除登录。
- **连接测试**：设置页「测试连接」调用公开的 `GET /api/config`，只验证地址可达与后端模式；不会保存地址，也不会上传令牌。
- **显示设置**：`displayMode` / `autofillEnabled` / `showLocalBookmarks` / `bookmarkSource` 来自 `GET /api/settings`，只能在 Web 控制台（「客户端管理」或系统设置）修改。扩展只读取并在约定时机生效：
  - `displayMode=newtab`：普通网页不显示书签栏；新标签页显示紧凑书签栏。
  - `displayMode=bar`：普通网页显示顶部书签栏；新标签页不显示书签栏，只提示「当前显示方式为仅页面顶部书签栏」。
  - `displayMode=both`：普通网页顶部书签栏与新标签页紧凑书签栏都显示。
  - `autofillEnabled=false`：输入框聚焦时不请求凭据、不显示浮窗；也不显示保存密码提示。
  - `showLocalBookmarks=false`：书签栏的本地书签按钮、搜索面板中的本地分区不显示本地书签。
  - `bookmarkSource=true`：开启本地书签源，扩展监听本机书签变化并单向同步到云端（同一时间仅一个客户端可为源，由服务端保证）。

## 新标签页（书签页）

- **未登录**：显示首次配置表单：网站地址（API 地址，预填当前保存值或默认值）+ 客户端密钥 +「保存并登录」，以及「连接设置」按钮（打开扩展设置页）；顶部「扩展设置」入口同样可用。提交时校验/保存地址变化后调用客户端密钥登录；错误、401、加载中文提示，密钥输入框在密钥失效/错误或登录成功后清空；「连接设置」与右上角入口始终可用。
- **登录后**：页面**不再铺开「本地书签 · 只读 / 云端书签」整页列表**，只显示页面顶部的紧凑书签栏（由 `content/bar.js` 挂载，含品牌、云端顶层节点/文件夹下拉、本地书签、搜索、折叠）与一个极简说明区（当前客户端名称与角色、刷新、打开控制台、扩展设置、退出登录）；页脚保留「本地书签 · 只读」。
- **`displayMode=bar`**：新标签页不挂载书签栏，显示「当前显示方式为仅页面顶部书签栏」提示，并提供「打开客户端管理」（控制台 `/clients`）与「打开控制台设置」（`/settings`）按钮。
- **错误与重试**：加载设置/书签失败时显示错误卡与「重试」「打开扩展设置」；401 自动回到登录表单并提示重新登录。
- 紧凑书签栏在普通网页的注入逻辑不变；只有 `content/bar.js` 识别到 `chrome-extension:` 扩展页（即 `newtab.html` 直接以 `<script src="content/bar.js">` 加载）时才把 `both`/`newtab` 也视作显示书签栏；普通网页的 `displayMode` 判定与旧版一致。

## 顶部书签栏（普通网页与新标签页共用）

- 仅注入顶层 frame（`all_frames: false`），`document_idle` 后启动；使用 Shadow DOM 隔离样式，不加载任何远程资源。新标签页中作为普通 classic script 加载（`content/bar.js` 不依赖 `import/export`，可作为 content script 或页面脚本运行）。
- 显示云端顶层节点：链接新标签打开；文件夹点击弹出下拉面板，显示子项，并可继续进入嵌套文件夹（带返回）。
- 右侧「本地书签」打开本地只读面板，「搜索」打开同时搜索云端与本地书签的面板；「折叠」变成右上角小把手，折叠偏好存 `chrome.storage.local` 的 `barHidden`。
- **搜索面板**：
  - 刚打开（未输入关键词）显示简短引导「输入关键词，同时搜索云端与本机书签 / 支持搜索书签标题和链接地址」，**不再渲染整棵书签树**，避免面板被撑到整屏高、下方大片空白。
  - 搜索面板固定为约 `480px` 的合理高度（受视口高度限制），默认引导与搜索结果切换时高度稳定、不跳动；结果过多时在面板内部滚动。清空关键词会回到引导态。
  - 输入关键词后保持原有两区行为：云端书签与「本地书签 · 只读」分区、各自计数（找到 N 项）、空态与键盘可达；输入框自动聚焦。
- 书签栏出现时会给 `document.documentElement` 增加 `34px` 顶部内边距，折叠/隐藏/卸载时恢复原值；下拉与搜索面板固定在书签栏下方，使用 `position: fixed`。
- 未登录、无令牌、首次加载失败或当前页面不显示书签栏时不挂载 UI；数据通过每 15 秒轮询 + 可见性/存储变化触发重新拉取（Service Worker 侧缓存 10～15 秒）；普通网页遇到短暂网络错误会保留上一次内容并在下次轮询重试。

## 弹窗

- **未登录**：显示连接表单：网站地址（预填当前保存值或默认值）+ 客户端密钥 +「连接并登录」，以及「连接设置」按钮（打开扩展设置页）。提交时校验地址、必要时先保存地址，再用客户端密钥登录；加载/错误/401 均有中文提示，401 后清空密钥输入框并聚焦；登录成功后进入已登录内容。
- 登录后头部显示客户端名称与角色（如「我的 Chrome · 扩展客户端」）；展示当前站点域名、当前站点匹配的凭据，以及 `GET /api/totp/codes` 返回的全部 2FA 条目（当前站点域名匹配或与凭据关联的排前并标记「当前站点」）。
- 「一键填充 / 填账号 / 填密码」通过 `chrome.tabs.sendMessage` 发给页面顶层 frame 的 `content/autofill.js`。如果页面尚未注入脚本（`NO_RECEIVER`），用 `chrome.scripting.executeScript` 注入一次后重试；`chrome://` 等页面直接禁用并提示「当前页面不支持自动填充」。
- 复制当前/下一个验证码；倒计时用服务器 `now` 校准，到期自动调用 `/api/totp/codes` 刷新。底部提供「书签页 / 控制台 / 设置 / 退出登录」；错误视图提供「重试 / 打开设置」。
- 弹窗只保存登录令牌，不保存客户端密钥；登录表单每次进入都会清空密钥输入框。

## 扩展设置页（options）

- **未登录（含 `?setup=1` 首次配置）**：只有一个统一首次配置表单：网站地址（API 地址）+ 客户端密钥 +「保存并登录」，另有「测试连接」用于先验证地址可达。`?setup=1` 时标题显示「欢迎使用云签密 · 首次配置」并把焦点移到网站地址；普通未登录时聚焦客户端密钥。提示「客户端密钥在 Web 控制台『客户端管理』中创建/查看」。
  - 提交顺序：校验/规范化地址 → `setApiBase` 保存 → `loginWithClientKey` 登录；成功后切到已登录视图，显示当前客户端名称/角色「扩展客户端」与「连接成功 · 已登录为扩展客户端。」；失败显示中文错误并清空密钥（401/密钥错误）或聚焦出错字段；按钮 loading/disabled。
- **已登录**：两张卡：
  - 连接设置：修改网站地址（保存后清除登录并提示重新输入客户端密钥）、测试连接；
  - 当前客户端：客户端名称（`displayName`/`client.name`）、角色、登录时间、退出登录；
  - 以及始终可见的「本地书签 · 只读保护」说明与页脚「打开 Web 控制台 / 打开控制台设置」。
- 修改地址会清除令牌并回到首次配置视图，预填新地址并提示重新登录。退出登录只清除扩展本地令牌，不影响 Web 控制台。

## 右键收藏当前页到云端书签

- 权限：`contextMenus`。Service Worker 启动时在 http/https 页面的右键菜单注册「**收藏当前页到云签密**」（`page / frame / selection / link / image / video / audio / editable` 上下文，`documentUrlPatterns: ["http://*/*", "https://*/*"]`；`chrome://` 等内部页面不会出现）。
- 点击后：取 `info.pageUrl`（其次标签页 URL、frame URL），只接受 http/https；标题取标签页标题（去空白，最多 200 字符，为空回退主机名/URL）；调用 `POST /api/bookmarks`，携带客户端 Bearer 令牌，请求体 `{ parentId: null, kind: "link", title, url }`，写入**云端书签顶层**。
- 反馈：成功后清后台书签/设置缓存（书签栏下一次刷新即可看到），工具栏角标显示绿色 `✓` 约 2.5 秒；失败显示红色 `!`；未登录或令牌 401 时还会自动打开扩展设置页（`options.html?setup=1`）重新配置。
- 边界：只新增云端书签，不读写本机 Chrome 书签；重复收藏会新增重复条目，可在 Web 控制台整理/移动/删除；不发送页面内容，只发送页面标题与 URL。
- 失败静默处理（无页面弹窗、不记录标题/URL 日志）；角标不可用时不影响收藏功能。

## 本地书签源 · 扩展端实时同步

- Web 控制台「客户端管理」中每个客户端有「本地书签源」开关，同一时间仅一个客户端可为源。开启后，扩展把本机 Chrome 书签**单向同步覆盖到云端书签**；从不修改本机书签。
- **触发**：`chrome.bookmarks.onCreated/onChanged/onRemoved/onMoved/onChildrenReordered/onImportEnded` 事件（只读通知，不是写入 API）→ 防抖约 1.2 秒后同步；另外在客户端登录成功（`extToken` 写入）、`bookmarkSource` 由关到开/首次拉到开启源的 settings、以及后台启动（含浏览器启动）时做一次初始同步。
- **条件**：只有已登录客户端令牌且最新 `GET /api/settings` 返回 `bookmarkSource: true` 才推送；否则跳过，不空转、不打扰页面。
- **并发与失败**：同一时间只保留一个同步请求（in-flight 去重），期间的多次变化合并为一次补跑；同步失败静默（无页面提示、无敏感日志），由后续书签事件、设置刷新或下次启动重试；成功后清除 background 缓存，让新标签页与书签栏在下次刷新时看到新数据。
- **转换规则**（`lib/bookmarks.js` 的 `buildImportTree`，只读 `chrome.bookmarks.getTree()`）：
  - 根节点（Chrome id 0 容器）不作为文件夹上传，取它的 children 作为顶层候选；若根下没有清晰书签栏标记，按顶层节点保留，不把根节点变成文件夹；
  - 顶层「书签栏」文件夹（id 1 / `folderType="bookmarks-bar"` / 常见标题「书签栏 / Bookmarks Bar / Bookmarks bar / Bookmarks toolbar / Favorites Bar」等）只作为包装层去掉，其 children 直接成为顶层；
  - 其他顶层文件夹（如「其他书签」「移动设备书签」）保留为普通文件夹；
  - 只保留 http/https 链接（`javascript:`、`chrome://`、`file:` 等跳过），顺序与 Chrome 返回一致；深度 ≤ 30、节点 ≤ 5000（与服务端导入校验一致）；
  - ImportNode：`{ kind: "folder", title, children }` 或 `{ kind: "link", title, url }`。
- **接口**：`POST /api/client/bookmarks/sync`，Bearer 客户端令牌，JSON `{ "tree": ImportNode[] }`；服务端整棵替换该客户端账号的云端书签树并返回 `{ synced: true, syncedAt, folders, links, skipped }`。未开启本地书签源返回 403（中文 message）；401 沿用清理令牌逻辑。
- 失败不影响本地书签与页面；同步只在浏览器/扩展运行期间进行，Chrome 关闭期间的本地变化会在下次启动、登录、设置开启或下一个书签事件时同步。
- 注意：Chrome 保存的密码无法由扩展读取。Web 端的密码导入仍使用导出/CSV；扩展只负责已登录表单的保存密码提示与自动填充。

## 自动保存密码提示（后台消息）

`content/save-password.js` 在用户提交登录/注册表单且已登录客户端、`autofillEnabled=true` 时，先调用现有 `YQM_GET_AUTOFILL_DATA` 检查登录状态/开关/凭据去重，再通过以下消息与后台配合（后台不弹页面、不记录日志、不写本地 Chrome 密码）：

1. `YQM_STAGE_PASSWORD`：`{ payload: { site, url, domain, username, password } }`
   - 后台校验：`site` 非空 ≤200、`url` 为空或 http/https ≤4096、`domain` 规范化后非空 ≤255、`username` trim 后非空 ≤200、`password` 原样非空 ≤1024；`password` 不 trim、不改写；
   - 不合法返回 `{ ok: false, error: "中文原因" }`；无有效客户端令牌返回 `{ ok: false, unauthorized: true, error: "请先登录扩展" }`；
   - 写入 `chrome.storage.session` 的 `yqmPendingPassword` 数组（带 `at`，条目含 `site/url/domain/username/password`；同 domain 覆盖；保留最近多个 domain，最多 10 个；有效期 120 秒；不写 `local`）；成功返回 `{ ok: true }`。
2. `YQM_TAKE_PENDING_PASSWORD`：`{ domain }`
   - 取出并删除该 domain 匹配的未过期条目（同时清理过期条目）；返回 `{ ok: true, payload: { site, url, domain, username, password } | null }`；用于页面跳转后的下一页面恢复提示。
3. `YQM_CLEAR_PENDING_PASSWORD`：`{ domain, username? }`
   - 删除该 domain 的待确认条目（给出 `username` 时只删该账号对应的条目）；同时清理过期条目；成功返回 `{ ok: true }`。用户点保存/暂不/关闭/超时由内容脚本调用。
4. `YQM_SAVE_PASSWORD`：`{ payload: { site, url, domain, username, password } }`
   - 校验规则同 STAGE；调用 `POST /api/passwords`（`{ site, url, domain, username, password }`，Bearer 客户端令牌）；
   - 成功：清理该 domain 的 pending，返回 `{ ok: true, item }`（`item` 为服务端返回的密码条目元数据，不含密码）；
   - 失败：返回 `{ ok: false, code, error }`；401 时返回 `unauthorized: true` 并沿用现有清令牌语义（`request()` 清本地令牌与缓存）。

退出登录/令牌被清除时，后台同时清空 `yqmPendingPassword`。待保存密码从不写入 `chrome.storage.local`，也不出现在日志中；保存只 POST 云端 `/api/passwords`。

## 只读本地书签保证

扩展目录内对本地书签的访问只有：

- `chrome.bookmarks.getTree()`：Service Worker 为书签栏读取本地树、为本地书签源同步读取本地树（均为只读）。
- 书签变更事件监听：`onCreated`、`onChanged`、`onRemoved`、`onMoved`、`onChildrenReordered`、`onImportEnded` 仅作为「本地书签源」同步的触发通知，不携带写入行为。
- 扩展中没有任何书签写入调用（新建、修改、移动、删除、导入等），也没有书签 HTML 文件读取逻辑（HTML/JSON 导入在 Web 控制台服务端完成）。
- 右键「收藏当前页到云签密」只调用 `POST /api/bookmarks` 写云端，不调用任何本地书签写 API。
- 本地书签区标题/页脚明确标注「本地书签 · 只读」；扩展界面没有本地书签的新建、编辑、拖动、删除按钮。
- 新标签页不再直接渲染本地/云端整页列表，紧凑书签栏中的本地书签面板同样只读。
- 「本地书签源」同步只读取本机书签并 POST 到云端书签接口，由服务端替换云端树；不会调用任何本地书签写 API。

可用静态检查复验：

```bash
node extension/scripts/check-extension.mjs
```

脚本会校验 manifest、全部 JS 的 `node --check`、PNG 图标尺寸、只读 API 白名单、不安全的 DOM / 动态执行写法、远程脚本与样式引用、HTML 内联事件与内联 `<script>`、页面 `byId` 引用一致性。

## 安全与隐私

- **令牌与客户端身份**：令牌只存在 `chrome.storage.local`；content scripts 永远拿不到原始令牌，只通过后台消息获取数据。401、修改网站地址、退出登录、旧版 token 清理都会删除 `extToken`、`extClient`、`extAuthMode`。
- **客户端密钥**：只在登录请求体中出现一次；不写入 `chrome.storage.local`/`session`、不写入日志、不进入 DOM 文本或 `title`；输入框在成功或密钥被拒后清空。
- **待保存密码**：`chrome.storage.session` 最多暂存 120 秒、最多 10 个域名；同 domain 覆盖；成功/暂不/关闭/超时/退出登录即清理；不写本地存储、不写日志；保存请求只 POST 到配置的云端 API。
- **自动填充密码**：只在点击填充时从弹窗发送到当前页面的隔离 world content script；不写入页面 DOM 文本，不存入书签/搜索缓存，不发送到其他域名。弹窗本身不显示密码原文。
- **本地书签源**：只上传转换后的书签标题/链接树与客户端令牌，目标为当前配置的网站地址；不上传页面内容、密码、Cookie 或其它数据。
- **右键收藏**：只发送当前页标题与 URL（以及客户端令牌）到配置的云端 API 新增书签；不修改本机书签，不采集页面正文或表单内容。
- **不可信内容**：API、书签、客户端名称等统一通过 `textContent` / 安全创建节点渲染；链接 `href` 只接受 `http:`/`https:`；不可信值不进入事件处理器属性。
- **资源**：不加载远程脚本、不动态执行字符串、不使用远程字体或第三方 favicon；图标为内联 SVG。
- **权限**：`bookmarks`（只读读取本地树与事件监听）、`contextMenus`（右键「收藏当前页到云签密」菜单）、`storage`（令牌、地址、折叠状态、session 待保存密码）、`tabs`（读取当前标签 URL、打开控制台/新标签页、发填充消息）、`scripting`（补注入 autofill）；`host_permissions: ["<all_urls>"]` 用于普通网页上的书签栏/自动填充以及任意 API 地址。没有 `cookies`、`webRequest`、`history`、`alarms` 等额外权限。

## 已知边界与风险

- 扩展无法向 `chrome://`、`chrome-extension://`、`edge://` 等浏览器内部页面注入，弹窗对这些页面显示「不支持自动填充」，2FA 仍可查看/复制；新标签页是扩展页面，直接加载 `content/bar.js` 来显示紧凑栏。
- 书签栏通过 `document.documentElement` 的 `padding-top` 让位；如果站点对 `html` 的 padding 使用了 `!important` 或固定定位头部，扩展无法完全避免视觉重叠，折叠书签栏即可恢复。新标签页极简页已按 `34px` 书签栏高度预留空间。
- 弹窗填充只发往页面顶层 frame；跨域 iframe 内的登录表单请在 iframe 内聚焦，由 iframe 自身的自动填充浮窗处理。
- 自动填充浮窗的 2FA 码在 30/60 秒边界处需要一次网络往返才能显示新码，极端慢网下会有短暂过期码展示（倒计时归零并触发刷新）。
- 搜索面板默认引导态与搜索结果共用约 480px 的固定高度（小视口下按 `100vh - 52px` 收缩），结果多时只在面板内部滚动；默认引导不是书签列表，如需浏览全部书签请直接使用顶部书签栏或本地书签面板。
- 修改网站地址或重置/删除客户端密钥会清除/失效登录令牌，需要重新输入客户端密钥；同一时间只有一个客户端可作为本地书签源，服务端会关闭其他客户端的源。
- 本地书签源同步依赖 Service Worker：`setTimeout` 防抖与请求在途/补跑状态只存在内存中；Service Worker 被回收时未完成的防抖会丢失，但下一次书签事件、登录、设置刷新或后台启动会重新触发同步。同步失败静默重试，不弹页面提示。
- Chrome 保存的密码扩展无法读取；Web 端仍使用 CSV/导出文件导入或手动添加，扩展只提供「已登录表单保存提示」与自动填充。
- 新标签页不再提供整页书签列表；这是产品要求（只保留紧凑顶部书签栏）。如需查看本地/云端书签请用顶部书签栏的下拉/面板或搜索。
- 本版没有扩展端的注册/改密码功能；Web 控制台仍使用管理员账号登录。生产部署请使用 HTTPS 的 API 地址，并为后端配置真实的 `VAULT_KEY` 与 `SESSION_SECRET`。
- 右键收藏只对 http/https 页面显示，且只写入云端顶层；重复收藏会新增重复条目（当前不做 URL 去重）。未登录或 401 时会打开扩展设置页；成功/失败仅通过工具栏角标（✓ / !）反馈，不弹页面提示。
