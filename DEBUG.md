# dsh-db-client · 本机 DSH 调试指南

> 基于本机实测：DSH `0.4.0-rc.1` · macOS arm64 · Node `24.22.3`
> CLI：`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`
>  Profile 根目录：`~/.dsh/profiles/` · 存储目录：`~/.dsh/storages/dsh-db-client/`

## 1. 已完成的 M0 实测结论

| 契约 | 实测结果 | 来源 |
| --- | --- | --- |
| `cordis.patch.yml` | 顶层 YAML **数组**；插件包用 `- insert: - id: … name: …`，profile 覆盖用 `- id: … name: … config: …` | `~/.dsh/profiles/desktop/cordis.patch.yml`、`dsh-better-sidebar/cordis.patch.yml` |
| `package.json` | `dsh.manifestVersion: 1`、`dsh.bundle.patch: "./cordis.patch.yml"`、`dsh.client.platform: "web"`、`exports["./client"]` 指向已构建 CJS bundle、`engines.dsh` | `@deepseek-ai/dsh-package-manifest/src/types.ts` |
| Host 半 | `export const name / inject / Config / apply`；`Config = z.object({...})` 来自 `@deepseek-ai/schemastery`；通过 `ctx.effect(() => ctx.webServer.register({ auth: 'required', kind: 'prefix', path, handler }))` 注册路由 | `@deepseek-ai/dsh-host-webserver/README.zh.md`、`dsh-better-sidebar/lib/index.js` |
| Client 半 | `window.__ModuleLoader__.load({ id, factory: function(require){...} })`；`exports.apply` 内用 `ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name, id, order, label }, Icon))` 注册左侧栏入口，用 `ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, Body))` 注册中央主面板 | `@deepseek-ai/dsh-client-ui-sidebar/src/client/contract/slots.ts`、`@deepseek-ai/dsh-client-ui-layout/src/client/index.ts` |
| 鉴权 | 默认 `auth: 'required'` 生效：未登录请求返回 `401 unauthorized`；浏览器通过 `/?token=...` 取得签名 cookie 后同源 iframe 请求返回 `200` | 本机 `dbc-dev` 实测 |
| 桌面 profile | `desktop` 由 Electron 独占管理，CLI 加 `--profile desktop` 会报 `profile "desktop" is managed exclusively by the Electron application`；只能通过插件安装 / patch + 重启桌面应用加载 | 本机 CLI 实测 |

## 2. 方式 A：Web profile 调试（推荐，最快）

调试 profile `dbc-dev` 已创建并挂载本插件（symlink 指向 `~/workspace/gaius/dsh-db-client`，改代码即时生效）：

```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

# 首次安装/重新安装本地插件（会自动按 dsh.bundle.patch 写入 bundles）
"$DSH" plugin --profile dbc-dev add /Users/zhaobo/workspace/gaius/dsh-db-client
# 若 profile 初始化后只有 @deepseek-ai/dsh-base，需补上 web-app：
"$DSH" plugin --profile dbc-dev add @deepseek-ai/dsh-web-app
# 若 pnpm 因 koffi 构建脚本报 ERR_PNPM_IGNORED_BUILDS，在
# ~/.dsh/profiles/dbc-dev/package.json 的 dsh.profile.bundles 中手动加入
# "@deepseek-ai/dsh-web-app"（放在 dsh-db-client 之前）即可。

# 构建插件（Host + Web SPA + Client bundle）
cd ~/workspace/gaius/dsh-db-client && npm run build

# 启动 DSH Web profile
"$DSH" --profile dbc-dev --no-open --port 3099
```

启动后打开终端打印的 `dsh web: http://127.0.0.1:3099/?token=...`（浏览器会自动取得签名 cookie）。
左侧栏点击数据库图标或 **「数据源」** 即可在中央主面板打开插件；若被收进「更多」，可在其中取消固定以确保常驻显示。

确认挂载状态：

```sh
"$DSH" --profile dbc-dev --dump-config | grep -A12 '# == dsh-db-client'
```

## 3. 方式 B：Desktop profile 调试（真实桌面端）

```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
"$DSH" plugin --profile desktop add /Users/zhaobo/workspace/gaius/dsh-db-client
```

或手动在 `~/.dsh/profiles/desktop/cordis.patch.yml` 末尾追加：

```yaml
- insert:
    - id: dsh-db-client
      name: dsh-db-client
```

然后完全退出并重启 **DeepSeek Harness.app**。不要直接改 `cordis.yml`（它由 profile 组合生成）。

## 4. 方式 C：独立运行（不依赖 DSH，调 UI / API 最快）

```sh
cd ~/workspace/gaius/dsh-db-client
npm run dev        # http://127.0.0.1:3088
npm test           # 33 项单元与集成测试
```

独立模式与 DSH 模式共用同一套 Host handler（`createStandaloneHandler` / `createDshHandler`）和同一套 UI（`src/client/ui.ts`）。

## 5. 开发循环与排障

1. 改 `src/host/**`、`src/client/**` 或 `src/web/**` 后执行 `npm run build`；因为 profile 用 symlink 安装，产物 `lib/` 变化会立即被 DSH 读取，重启 DSH 进程（或桌面应用）即可加载新版本。
2. `npm run build` 会依次做：`tsc --noEmit` → `lib/index.js`（Host ESM）→ `lib/web/bundle.js`（由 **唯一 UI 源码 `src/client/ui.ts`** 经 esbuild 生成）+ 复制 `src/web/index.html`、`styles.css` → `lib/client.js`（DSH Client 惰性 CJS factory）。`src/web/` 只放静态模板与样式，不要在其中另存 JS 副本。
3. 启动日志中若出现某插件激活失败，先看是不是以下常见原因：
   - `cordis.patch.yml` 写成了单对象而不是数组，或缺少 `- insert:`；
   - `package.json` 的 `exports["./client"]` 指向 `.ts` 源码而非已构建的 `lib/client.js`；
   - `dsh.profile.bundles` 中缺少 `@deepseek-ai/dsh-web-app`（完整页面与左侧栏 shell 都来自它）；
   - `/api/dsh-db-client/ui/*.js` 返回 403：检查 `src/host/api/dsh-handler.ts` 中 `webDir` 是否经 `resolve()` 规范化；
   - 路由 401：这是 `auth: 'required'` 的正常鉴权，需先通过 `/?token=...` 登录取得 cookie。
4. 手工验证插件路由（需先登录取得 cookie，例如用浏览器开发者工具复制 `dsh-auth-*` cookie）：

```sh
curl -b "dsh-auth-...=..." http://127.0.0.1:3099/api/dsh-db-client/health
# {"ok":true,"plugin":"dsh-db-client","drivers":3}
curl -b "dsh-auth-...=..." http://127.0.0.1:3099/api/dsh-db-client/ui/
```

5. 浏览器控制台检查客户端加载：访问页面源码中 `__DSH_BOOT__` 的 rows，应能看到
   `{"id":"dsh-db-client","url":"plugins/??dsh-db-client/client.js&rev=..."}`；
   下载该 URL 应看到 `window.__ModuleLoader__.load({ id: "dsh-db-client", ... })`。

## 6. 凭据机制（PG / MySQL / Redis 通用）

`connections.json` 只保存 `passwordRef`（形如 `env(DSH_DB_<ID>_PASSWORD)`），**不明文落盘**。表单提交的密码经 **AES-256-GCM** 加密后存入同目录的 `credentials.json`（权限 0600，格式 `enc:v1:<iv>:<authTag>:<cipher>`，每次加密使用随机 IV）；主密钥为 32 字节随机值，保存在 `.master-key`（权限 0600），也可通过环境变量 `DSH_DB_CLIENT_MASTER_KEY`（64 位 hex）从外部注入。

密码解析优先级：

1. 当前 DSH 进程内存缓存（避免重复解密）；
2. `credentials.json` 中对应引用名的密文，按需解密；
3. 注入的 `CredentialResolver`，默认读取同名环境变量 `process.env[NAME]`。

因此：

- 在新建/编辑连接弹窗中直接填密码即可立即生效，并**加密持久化，重启 DSH 后自动解密使用，无需每次重新输入**；
- 若希望由外部环境统一管理，可在密码框填 `env(MY_PG_PASSWORD)` 并在启动 DSH 时导出该变量；此时不会写入加密凭据库，改绑引用会清除旧密文；
- 若连接声明了 `passwordRef` 但解析失败（例如主密钥丢失/轮换、环境变量未设置，典型底层报错 `SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string`），API 会提前返回 `凭据未解析：请在编辑连接中重新输入密码，或设置环境变量 XXX`，连接树上也会显示 `⚠` 标记；
- 弹窗里的「测试连接」直接传表单密码做临时验证，不会创建临时连接；**编辑态密码框留空时会继承已保存连接的凭据**，因此仅修改 `database` / `host` 等参数无需重新输入密码。若显式填写 `env(VAR)` 但该变量未设置，则直接提示 `凭据未解析`，不会静默回退到旧密码。
- 安全边界：这是本机加密存储，可防止配置文件被直接读取时泄露明文，但主密钥与密文同目录、未绑定 OS Keychain；更高安全要求请用 `DSH_DB_CLIENT_MASTER_KEY` 或 `env(VAR)` 把密钥/密码交给外部密钥管理。历史版本曾把表单 `password` 误写入 `connections.json`；`DataSourceService` 启动时会把这类明文一次性转入加密凭据库并从 `connections.json` 立即清除，API 序列化也会剔除 `password` 字段。

## 7. 连接状态与连接/断开

`GET /connections` 为每条数据源返回 `connected`、`sessionCount`（基于该数据源当前的活跃物理会话，含共享元数据会话与 Console 会话）：

- `POST /api/dsh-db-client/connections/:id/connect`：主动建立/刷新连接（复用共享会话），返回 `{ ok, connected, latencyMs, error? }`；
- `POST /api/dsh-db-client/connections/:id/disconnect`：关闭该数据源的全部物理会话并失效其元数据缓存，返回 `{ ok, closed }`。

界面上数据源节点显示绿色（已连接）/ 灰色（未连接）状态点，行尾提供「断开」或「↻ 连接」按钮，右键菜单也有对应动作；打开 Console、执行 SQL 或加载元数据后会自动同步状态。断开后再次执行 SQL 或展开新元数据节点时会按需自动重连。

`PATCH /connections/:id` 若改动了连接身份字段（`type/host/port/database/username/passwordRef/options`），会自动断开该数据源的全部旧会话并失效元数据缓存，避免 Console 仍指向旧库；下次执行时按需以新配置重连。

### 会话容错（服务端空闲超时）

PG 服务端触发 `57P05 terminating connection due to idle-session timeout` 时会向客户端发送 FATAL 并关闭连接；`pg.Client` 随之 emit `error` 事件，若未监听会被 Node 当作未捕获异常，直接终止整个 DSH 进程。现在三个驱动都为底层连接注册 `error` 监听并标记 `isBroken()` / `brokenReason()`：

- `QueryEngine.connectionState()` 过滤失效会话，状态点自动变灰；
- 执行 SQL / 元数据读取 / 主动连接遇到失效会话时自动关闭并以原配置重建；
- 事务操作（`BEGIN`/`COMMIT`/`ROLLBACK`）遇到失效会话时返回明确错误，不静默重连以免破坏事务上下文。

## 8. 实测验证记录（2026-12-28）

- `dsh plugin --profile dbc-dev add <本地目录>` 成功建立 symlink，并按 `dsh.bundle.patch` 自动写入 `dsh.profile.bundles`，`--dump-config` 显示 `# == dsh-db-client` 与 8 项 config。
- DSH 启动图包含 `dsh-db-client/client.js` 且返回 200 / 3315 bytes，内容含 `sidebar.panellist`、`main` 与 `/api/dsh-db-client/ui/`。
- 模拟 `window.__ModuleLoader__` 加载 `lib/client.js`：`apply` 注册了左侧栏图标 + 标签（`id: 'dsh-db-client'`，`order: 5`，`label: '数据源'`）与 `main` keyed slot 正文组件（iframe src 正确）。
- 登录态下 `/health`、`/drivers`、`/config`、`/groups`、`/connections`、`/ui/`、`/ui/styles.css`、`/ui/bundle.js` 全部 200；未登录返回 401。
- 编辑连接改库场景：`npm test` 31/31 通过（含编辑态凭据继承、显式 `env(VAR)` 缺失提示、身份变更断连）；`npm run build` 通过。真实 PG 实例编辑态留空密码测试不再出现 `client password must be a string`。
- PG 空闲超时（57P05）导致 DSH 进程崩溃的实测问题已修复：`npm test` 32/32 通过（含失效会话状态、明确报错与自动重建），`npm run build` 通过，3097 实例重启后 `/health` 200。
- 密码加密持久化：`npm test` 33/33 通过（含密文格式、重启自动解密、主密钥不匹配容错）；实测 `.master-key`/`credentials.json` 权限 0600、磁盘明文 0 处，重启 DSH 后编辑态留空密码测试仍将解密后的密码送达 PG（返回 `password authentication failed`，确认不再出现 SASL 报错）。
- 左侧栏迁移：Client 半改为 `sidebar.panellist` + `main` keyed slot，移除右侧栏 tab 注册；`npm test` 33/33 通过、`npm run build` 通过，模拟加载与 3097 实际启动图 bundle 均确认新槽位生效。
- 主题与明暗模式同步：`npm test` 33/33 通过、`npm run build` 通过；模拟 `__ModuleLoader__` 加载确认 `inject: ['slots', 'theme']`、`theme/change` 监听与 `dsh-db-client:theme` 消息载荷；3097 启动图 bundle 4649 bytes，实际 `/ui/` 含主题桥接脚本、`/ui/styles.css` 含 `data-ds-dark-theme` 与 DSH 别名变量。

## 9. 主题与明暗模式同步

工作台 UI 运行在同源 iframe 中，样式镜像 `@deepseek-ai/dsh-client-ui-theme` 的 `--dsw-static-*` / `--dsw-alias-*` 令牌，通过 `body[data-ds-dark-theme]` 切换亮/暗两套别名，并将 `--dbc-*` 语义变量全部映射到 DSH 别名（字体、圆角、滚动条与主按钮也使用 DSH 变量）。

同步链路：

1. `src/client/index.ts` 声明 `inject = ['slots', 'theme']`，读取 `ctx.theme.getTheme()` 的 `active.colorScheme`、`active.tokens`、`fontSizes`、`fontFamilies`，在 iframe `onLoad`、收到 `dsh-db-client:theme-ready` 握手以及 `ctx.on('theme/change')` 时用 `postMessage` 推送 `dsh-db-client:theme`；
2. `src/web/index.html` 的主题桥接脚本在首帧前镜像父文档的 `body[data-ds-dark-theme]`、内联 `--dsw-*`/`--dsh-*` 令牌覆盖与字体变量，并监听 message 与父文档 MutationObserver；
3. 独立运行（无父窗口）时按系统 `prefers-color-scheme` 选亮/暗，同样支持深色模式。

因此 DSH 外观设置（浅色 / 深色 / 跟随系统、自定义主题 token 覆盖、字体设置）切换时工作台会实时跟随，无需刷新或重启。

## 10. 工作台右侧 Tab：新建与切换数据源

`src/client/ui.ts` 的 `.dbc-tabs` 区域负责多 Console / 表数据 Tab：

- 点击 `＋` 直接以「当前选中数据源」的默认数据库新建独立查询 Tab，无弹窗；选中数据源取左侧对象树最后点击的连接（及其库/表所属连接），未选过时回退到当前 Tab 的数据源或首个连接（`currentDataSource()`）；
- 每个新建 Tab 都是独立的 `DriverSession`（不再对同一数据源去重复用），同名连接自动编号为 `名称 #2`、`#3`；从左侧树双击/右键打开控制台时仍复用已有 Tab；
- 切换数据源全部就地完成、无模态弹窗：Tab 上 `▾`、右键 Tab（列出数据源并勾选当前项）、Console 工具栏右侧数据源下拉 `#dbcConnSwitch`；下拉只显示数据源名称，右侧仅保留一次 `方言 · 数据库`，避免重复；切换时先 `/session/close` 关闭旧 consoleId 会话、再 `/session/open` 以同一 consoleId 绑定新连接，保留 SQL 文本、清空旧结果/消息，有活动事务时阻止切换；
- 右键 Tab 还提供「选择数据源新建查询 Tab…」以就地菜单按指定数据源新建。

验证：`npm run build` 通过、`npm test` 33/33 通过；3097 实例鉴权后 `/ui/bundle.js` 200，确认包含 `currentDataSource`、`showConnectionMenu`、`switchTabConnection`、`dbcConnSwitch` 且不含旧弹窗标识。

## 11. SQL 编辑器高亮与行号

早期 HTML 原型已实现 `highlightSQL` + 行号槽，但真实插件 `src/client/ui.ts` 一直使用原生 `<textarea>`，因此没有高亮与行号。现把原型方案移植到生产 UI（零额外依赖）：

- `src/client/highlight.ts` 导出 `highlightSql(code, dialect)`：按驱动方言区分 MySQL/PG 关键字与 Redis 命令，支持 `--` / `#` / `/* */` 注释、单双引号字符串（含转义与双写引号）、反引号标识符、数字、函数、表/列提示与操作符，所有文本 HTML 转义；
- `.dbc-editor-wrap` 改为「行号槽 `#dbcGutter` + 高亮层 `#dbcHighlight`（`pre`）+ 透明 `#dbcEditor`（`textarea`）」叠层，三者统一 `12px/21px` 等宽字体与 `10px 14px` 内边距；`syncEditor()` 在渲染、输入时同步高亮与行号，捕获 `scroll` 同步 `pre` 与行号槽滚动。

验证：`test/unit/highlight.test.ts` 4 项新增，`npm test` 37/37、`npm run build` 通过；3097 鉴权后 `/ui/styles.css` 与 `/ui/bundle.js` 均含新编辑器结构与高亮类。

## 12. 底部结果展示栏上下拖拽

在 SQL 编辑区与结果区之间新增 `#dbcSplitter` 水平分隔条（`cursor: ns-resize`，悬停/拖拽高亮）：

- 按住上下拖拽实时调整 SQL 编辑区高度，结果区自动占据剩余空间；双击分隔条恢复默认 `210px`；高度写入 `localStorage['dbc.editorHeight']`，重新渲染与刷新页面后保持；
- `src/client/split.ts` 的 `clampEditorHeight(next, mainHeight)` 约束编辑区 `[80px, 容器高度 - 保留区]`，保证结果区至少 `96px`（含工具栏、分隔条、结果 Tab 与状态栏），容器变矮时也会自动收敛；
- 拖拽期间同步高亮层与行号槽滚动位置，避免文字与行号错位。

验证：`test/unit/split.test.ts` 5 项新增，`npm test` 42/42、`npm run build` 通过；3097 鉴权后 `/ui/styles.css` 含 `dbc-splitter`/`dbc-resizing`，`/ui/bundle.js` 含 `dbcSplitter`/`setEditorHeight`/`clampEditorHeight`。

## 13. SQL / Redis 编辑器联想补全

在编辑器中加入就地补全浮层 `#dbcCompletion`，候选来源与左侧对象树共享同一套元数据缓存（不重复拉取）：

- `src/client/complete.ts`：`getWordBefore()` 解析当前标识符前缀与 `alias.` / `schema.` 限定符；`buildCatalogFromNodes()` 从 `state.nodeCache` 构建库/Schema、表/视图、字段与 Redis 键目录；`buildCompletions()` 按方言给出 SQL 关键字（含 PG/MySQL 专有）、函数、库、表、字段及 Redis 命令/键，支持 `FROM 表 AS 别名` 的别名反查字段、`FROM/JOIN` 上下文优先表、当前库优先；
- 触发：输入标识符时自动弹出，`Ctrl/⌘ + Space` 手动唤起；`↑↓` 选择、`Tab`/`Enter` 补全、`Esc` 关闭，鼠标点击也可选中；浮层按光标位置定位并跟随滚动/失焦关闭；
- 首次联想时若当前库元数据尚未缓存，后台按需请求 `/metadata/:id` 并刷新候选；用户右键「刷新元数据」时会清空预取标记。

验证：`test/unit/complete.test.ts` 10 项新增，`npm test` 52/52、`npm run build` 通过；3097 鉴权后 `/ui/styles.css` 含 `dbc-completion`/`dbc-comp-item`，`/ui/bundle.js` 含 `maybeComplete`/`applyCompletion`/`buildCompletions`/`prefetchMetadata`。

## 14. 左侧数据源栏宽度拖拽

在左侧对象树与右侧工作区之间加入 `#dbcSideSplitter` 垂直分隔条（`cursor: ew-resize`，悬停/拖拽高亮）：

- 左右拖拽实时调整 `.dbc-explorer` 宽度，右侧工作区自动占满剩余空间；双击分隔条恢复默认 `290px`；宽度持久化到 `localStorage['dbc.explorerWidth']`；
- `clampExplorerWidth(next, containerWidth)` 约束左侧栏在 `[220px, 520px]` 之间，并保证右侧工作区至少 `360px`。

验证：`test/unit/split.test.ts` 新增 3 项，`npm test` 55/55、`npm run build` 通过；3097 鉴权后 `/ui/styles.css` 含 `dbc-side-splitter`/`dbc-resizing-x`，`/ui/bundle.js` 含 `dbcSideSplitter`/`setExplorerWidth`/`clampExplorerWidth`。

## 15. 修复补全浮层导致的挂载崩溃（数据源/分组“消失”）

现象：页面空白，控制台报 `bundle.js:1461 Uncaught TypeError: Cannot read properties of null (reading 'addEventListener')`。根因是补全功能把 `$('dbcCompletion').addEventListener('mousedown', ...)` 写在了 `mountDatabaseClient` 顶层，而 `#dbcCompletion` 是在 `renderMain()` 里按 Console 动态渲染的，挂载时还不存在，抛错中断了 `bootstrap()`，导致 `/groups`、`/connections` 根本没有被拉取和渲染（磁盘数据并未丢失）。

修复：改为在静态节点 `#dbcMain` 上事件委托（`#dbcCompletion [data-ci]`）；新增 `test/unit/ui-bindings.test.ts` 静态回归校验，确保挂载期所有 `$('id')` 绑定都存在于 `root.innerHTML` 静态骨架中。

验证：`npm test` 56/56、`npm run build` 通过；磁盘 `~/.dsh/storages/dsh-db-client/` 中 `connections.json`（1 条连接「测试」）与 `groups.json`（1 个分组「开发环境」）完好，3097 `/connections` 与 `/groups` 均正常返回，服务端 `/ui/bundle.js` 已是委托版。

## 16. 表数据菜单精简 + 查看 DDL（按数据库方言适配）

- 表/视图右键菜单中「打开表数据（无需 SQL）」简化为「打开表数据」；表节点名称改取 `data-db`，避免 Redis 等含 `:` 的键名被 `id.split(':').pop()` 截断。
- 新增「查看 DDL」（Redis 键节点为「查看键结构」），打开独立的 `ddl` Tab（只读、带行号与语法高亮，支持「↻ 刷新 DDL」与「复制 DDL」）。
- SPI 扩展：`DriverCapabilities.ddl`、`TableRef.kind`、`TableDdlResult`，`DriverSession.getTableDdl?()` / `DataSourceDriver.getTableDdl?()`；引擎 `QueryEngine.tableDdl()` 复用共享元数据会话，API 新增 `GET /table-ddl?connectionId=&schema=&table=&kind=`。
- 方言适配：
  - PostgreSQL：从 `pg_class` / `pg_attribute` / `pg_constraint` / `pg_indexes` 重建 `CREATE TABLE`（类型经 `format_type`、默认值 `pg_get_expr`、identity、generated、NOT NULL、主键/唯一/CHECK 约束、外键 `ALTER TABLE`、普通索引、表与列注释），视图用 `pg_get_viewdef` 输出 `CREATE OR REPLACE VIEW`；
  - MySQL：`information_schema.tables` 判定表/视图，执行 `SHOW CREATE TABLE` / `SHOW CREATE VIEW`，补 `-- MySQL · db.table` 头与结尾分号；
  - Redis：无表 DDL，展示键类型/TTL/编码/元素数，并基于 `TYPE`/`TTL`/`HSCAN`/`LRANGE`/`SSCAN`/`ZSCAN` 生成 `SET`/`HSET`/`RPUSH`/`SADD`/`ZADD` 重建命令示例与 `EXPIRE`。
- 纯格式化逻辑集中在 `src/host/drivers/ddl.ts`，便于脱离真实数据库单测。

验证：`test/unit/ddl.test.ts` 7 项新增、`test/integration/api.test.ts` 新增 `/table-ddl` 用例，`npm test` 64/64、`npm run build` 通过；3097 重启后 `/table-ddl` 路由生效，实际对 `public.douc_user` 生成完整 `CREATE TABLE` + 主键 + 表/列注释；`/ui/bundle.js` 含 `openTableDdl`/`dbcDDLRefresh`/`dbcDDLCopy`，`/ui/styles.css` 含 `dbc-ddl-body`/`dbc-ddl-gutter`/`dbc-ddl-code`。

## 17. 数据源品牌 Logo 图标

新建数据源弹窗的驱动列表与表单标题，以及左侧对象树、Tab、切换数据源菜单、Console 工具栏，均改为展示各数据库自身的品牌矢量 Logo（MySQL 蓝 `#4479A1`、PostgreSQL 蓝 `#4169E1`、Redis 红 `#FF4438`），替换原先的 `SQL` / `PG` / `KV` 文字徽章。

- `src/web/logos.ts`（新增）：内联 Simple Icons CC0 SVG 路径与品牌色，导出 `DRIVER_LOGOS`、`driverLogo(type, className)`；随前端 bundle 打包，无外部网络请求；
- `src/client/ui.ts`：新增 `driverIcon()`，先取品牌 Logo，未知类型或 SPI 扩展驱动自动回退到 `.dbc-badge` 文字徽章；
- `src/web/styles.css`：`.dbc-logo-box` / `.dbc-logo`（sm/lg 尺寸）与按驱动类型的品牌色微染背景，沿用 DSH 明暗主题变量。

验证：`test/unit/logos.test.ts` 3 项新增，`npm test` 67/67、`npm run build` 通过；3097 鉴权后 `/ui/styles.css` 含 `dbc-logo-box`/`dbc-logo.lg`，`/ui/bundle.js` 含 `driverLogo` 与三色品牌路径。

## 18. 驱动列表文案精简 + 逐语句 ✓/✗ 状态与默认遇错中断

- 删除新建数据源弹窗左侧驱动列表底部的「已注册 N 个驱动 · register() 可扩展」提示（移除 `#dbcDriverCount` 节点与 `.dbc-driver-foot` 样式）。
- 执行多语句时，默认**遇错中断**：`/exec` 新增 `stopOnError`（默认 `true`），任一语句失败即停止后续语句并将其标记为 `skipped`；Console 工具栏新增可切换的「遇错中断」勾选框（持久化到 `localStorage['dbc.stopOnError']`），取消勾选则继续执行全部语句。
- 每条语句的执行状态通过 `ExecResponse.statements: StatementStatus[]` 返回（`index` / `startLine` / `endLine` / `text` / `status: ok|error|skipped` / `error`），忠实对应 `splitStatements` 的方言切分结果。
- UI 展示：
  - 行号槽 `#dbcGutter` 拓宽到 68px，在每条语句起始行前显示绿色 ✓ / 红色 ✗ / 灰色 –（悬停显示错误信息），语句覆盖行做淡绿/淡红背景条；修改 SQL 后自动清除旧标记。
  - 结果区上方新增 `.dbc-stmt-bar` 逐语句状态条（可点击切换查看对应语句结果，跳过项提示中断原因），消息 Tab 的 OK/ERR 也带 ✓/✗。
- 顺带修正 `src/host/parser/splitter.ts` 的语句起止行号偏移（分号后换行、跨行注释导致行号偏 1），改为按字符偏移精确计算 `lineAt`，注释跳过时不污染缓冲起始位置。

验证：`test/unit/stmt-status.test.ts` 4 项、`test/unit/splitter.test.ts` 行号用例、`test/integration/api.test.ts` 多语句遇错中断用例新增，`npm test` 73/73、`npm run build` 通过；3097 重启后对真实 PG 执行 `SELECT 1; SELECT 1/0; SELECT 2`，默认返回 `['ok','error','skipped']`，`stopOnError:false` 返回 `['ok','error','ok']`，`/ui/bundle.js` 与 `/ui/styles.css` 已确认无旧驱动数量文案且含新状态标记逻辑。

## 19. 查询结果表格行级增删改

- 仅对**单表简单 SELECT**（无 JOIN / 聚合 / DISTINCT / 子查询 / 别名列）且结果列全部属于真实表列、包含主键的结果集开放编辑；`ExecutionResult.editable` 返回 `{ schema, table, primaryKeys }`。`readTableData`（「打开表数据」）同样返回 `editable`。
- 驱动 SPI 扩展 `DriverSession.execParams?`（参数化写入）与 `getPrimaryKeyColumns?`（含复合主键），PG 用 `$n` + 双引号标识符、MySQL 用 `?` + 反引号标识符；Redis 不支持表格编辑。
- 新增 `POST /row-mutate`：按列白名单与主键定位生成参数化 `INSERT` / `UPDATE` / `DELETE`（`src/host/parser/row-mutation.ts`），所有值走绑定参数，尊重分组只读策略并写入审计日志。
- UI 交互：可编辑表格顶部显示 `.dbc-edit-bar`（`＋ 新增行`、`删除选中行`、`撤销`、`保存修改`），行首复选框支持勾选/全选，表头 `PK` 标记主键；双击单元格就地编辑（Enter 提交、Esc 取消、␀ 设为 NULL），未保存单元格高亮；保存按 删除 → 修改 → 新增 顺序执行并自动刷新结果；结果变化或切换结果/分页后自动丢弃旧编辑状态。
- 纯逻辑集中在 `src/host/parser/editable.ts`、`src/host/parser/row-mutation.ts` 与 `src/client/grid-edit.ts`。

验证：`test/unit/row-edit.test.ts` 新增 11 项、`test/integration/api.test.ts` 新增 `/exec` 可编辑判定与 `/row-mutate` 增删改用例，`npm test` 81/81、`npm run build` 通过；3097 重启后对真实 PG `public.douc_user` 返回 `editable: { schema:'public', table:'douc_user', primaryKeys:['sys_id'] }`，`/row-mutate` 非法列/主键校验生效，`/ui/bundle.js` 与 `/ui/styles.css` 均含新版编辑栏与单元格编辑器。

## 20. 国际化（zh / en，跟随 DSH 宿主语言实时切换）

- `src/shared/i18n.ts`（新增）：`zh` 为权威 key 集、`en` 逐 key 对齐（共 275 条），覆盖侧栏/对象树/右键菜单/Tab/编辑器/结果区/表格编辑/DDL/弹窗/分组/缓存/Toast/空态/驱动字段/风险理由/Host 错误；提供 `normalizeLocale()`、`translate(locale, key, params)`（`{name}` 占位符插值 + 缺失回退 en/key）、`dictionaryOf()`、`TEXT_KEY_MAP` / `localizeLiteral()`（把内置驱动与默认分组的中文常量映射到 key，第三方 SPI 驱动原文透传）。
- `src/host/i18n.ts`（新增）：基于 `AsyncLocalStorage` 的请求级语言上下文 `withLocale()` / `t()` / `localize()`；`localeFromRequest()` 仅读取显式的 `X-DSH-Locale` 头或 `?locale=`，忽略 `Accept-Language`（浏览器语言不能覆盖 DSH 宿主偏好），缺省 `zh`。
- Client 桥接：`src/client/index.ts` 的 `inject` 增加 `locale`，`apply()` 将 zh/en 字典注册进宿主 `ctx.locale`（命名空间 `dshDbClient`），左侧栏 `label` 改为函数以实时翻译；`DbClientBody` 订阅 `ctx.locale.subscribe()`，把语言通过 `dsh-db-client:locale` 推送给 iframe，iframe 首帧 `?locale=` 消除闪烁、`dsh-db-client:locale-ready` 握手同步主题与语言。
- iframe 桥接：`src/web/index.html` 接收语言消息，更新 `document.lang`/`title`，并调用 `window.__dbcRegisterLocale` 注入的 `controller.setLocale()`；`src/client/ui.ts` 的 `mountDatabaseClient(root, apiBase, initialLocale?)` 返回 `{ setLocale }`，通过 `applyStaticLocale()`（`data-i18n` / `-title` / `-placeholder`）+ `renderAll()` + 打开中的弹窗重渲染实现无刷新热切换；所有 API 请求自动带 `X-DSH-Locale`。
- Host 全链路：`routes.ts` 包裹 `withLocale()`，本地化驱动 Schema 描述符、默认分组名、凭据提示与路由错误；`query-engine.ts`、`datasource.ts`、`risk.ts`、`row-mutation.ts`、`registry.ts`、三驱动与 `ddl.ts` 的面向用户文本全部走 `t()`；默认分组名仍以中文持久化，仅序列化输出翻译，切换语言不污染磁盘数据。
- 扩展新语言：在 `src/shared/i18n.ts` 增加字典并加入 `SUPPORTED_LOCALES` / `DICTIONARIES`，在 `src/client/i18n.ts` 的 `hostDictionaries()` 注册即可；未覆盖语言回退到 `en`。

验证：`npm run build` 通过，`npm test` 90/90（新增 `test/unit/i18n.test.ts` 8 项、集成测试 X-DSH-Locale 双语用例、UI 无残留中文硬编码断言）；模拟加载 `lib/client.js` 确认 `inject: ['slots','theme','locale']`、275 条字典注册与侧栏 label 随宿主语言变化；独立实例冒烟确认 `/drivers`、`/groups`、`/tx` 在 zh/en 下输出对应语言，`/` 含 locale 消息桥接。桌面 3099 旧进程需重启 DeepSeek Harness 才加载新版 Client bundle。

## 21. 表数据 Tab 参考 DataGrip 重构

- 借鉴 DataGrip 表数据页的高密度布局，重做 `src/client/ui.ts` 的 `tab.kind === 'data'` 分支与 `src/web/styles.css` 的 `.dbc-dg-*`：
  - 顶部单行紧凑工具栏（36px）：驱动 Logo + 表名/Schema + `可编辑/只读` 徽标 ｜ 带搜索图标的筛选框（220ms 防抖、Esc/× 清除）｜ 排序列下拉 + 升降序切换 ｜ 刷新、导出 CSV；可编辑表额外显示新增行、删除选中行、撤销、保存修改（带待保存/选中数量角标）。所有按钮 `flex:none; white-space:nowrap`，窄屏横向滚动不挤压。
  - 列头改为可点击排序（升序 → 降序 → 取消），显示 PK 菱形、数据类型与排序箭头；表体行高 24px、行号槽 40px、细分隔线、偶行微底色、hover/选中高亮，脏单元格与新增行沿用既有标识。
  - 底部 26px 状态栏：数据源/库、行列与分页统计、每页行数、当前 `ORDER BY`、可编辑主键或只读提示、上一页/下一页、耗时。原 `renderEditBar` 仅保留在 Console 查询结果网格中。
- 功能取舍：未实现 DataGrip 的自动提交开关、列名筛选下拉、结果集列宽拖拽、JSON 视图等；保留并强化适合当前插件的筛选、排序、刷新、导出、分页与行级增删改。
- 国际化：`src/shared/i18n.ts` 增补 15 条 zh/en 对齐文案（可编辑/只读、清除筛选、升降序、ORDER BY、编辑提示、上一页/下一页等），字典现为 290 条；`test/unit/ui-bindings.test.ts` 新增工具栏/列头/状态栏/样式断言。

验证：`npm run build`、`npm test` 91/91；`lib/web/bundle.js` 与 `lib/web/styles.css` 均含新版样式与脚本，3097 调试 profile 软链即时生效。桌面 3099 旧进程需重启 DeepSeek Harness 才加载新版 Client bundle。
- 实机截图复核后的细节精修：列头提高对比度并加深底部/列分隔线、增大排序箭头 `▾` 可见度、PK 从 8px 菱形改为琥珀色 `PK` 小标签、类型与列名拉开间距；「保存修改」仅在有未保存变更时呈现主按钮样式，禁用态透明度从 .38 提到 .5。

## 22. 新增行特殊类型输入（时间 format 选择 + 手动输入）

- 类型标准化：新增 `src/host/drivers/coltype.ts`，把 PG `dataTypeID` (OID) 与 MySQL `FieldType` 数字码映射为可读类型名（`timestamp`/`timestamptz`/`datetime`/`date`/`time`/`json`/`jsonb`/`boolean`/`uuid`/`blob` 等），`mysql.ts` 与 `postgres.ts` 的 `exec` / `readTableData` 统一调用；列头不再显示 `1114`、`12` 等数字码。
- 纯逻辑分类与格式转换：新增 `src/client/cell-types.ts`，`columnKind()` 识别时间/日期/布尔/JSON/UUID/二进制（兼容原始数字码）；`TIME_FORMATS` 提供 `YYYY-MM-DD HH:mm:ss`、`YYYY-MM-DD HH:mm:ss.SSS`、ISO 8601、`YYYY-MM-DD`、`YYYY/MM/DD`、`HH:mm:ss`、`HH:mm`、Unix 秒/毫秒；`parseTemporal()` 支持带时区 ISO 精确时刻，`convertFormat()` 切换格式时自动换算已有值，`nativeToFormat()` 把原生选择器结果按所选格式渲染，`normalizeCellValue()` 将空串绑定为 NULL、epoch 格式绑定为数字。
- 新增行交互（`src/client/ui.ts` 的 `renderNewRowCell`）：时间列显示「格式下拉 + 手动输入框 + ▦ 原生日期时间选择器 + ⏱ 当前时间」；布尔/JSON/UUID 列提供快捷模板下拉 + 手动输入框。选择格式时若已有值则按新格式转换、为空则填入当前时间；手动输入始终保留原样，不覆盖。每格格式选择存于 `GridEditState.cellFormats`（`${insertIndex}:${colIndex}`），`collectMutations()` 对新增行空串统一转 NULL。
- 国际化与样式：`src/shared/i18n.ts` 增补 9 条 zh/en 文案（共 299 条）；`src/web/styles.css` 新增 `.dbc-sc-*` 紧凑单行控件样式（兼容明暗主题）。

验证：`npm run build` 通过，`npm test` 104/104（新增 `coltype.test.ts`、`cell-types.test.ts` 及 UI/行编辑断言）；3097 调试 profile 软链指向本工程，静态资源即时生效。
- 修复新增行时间列两个按钮（▦ / ⏱）在桌面 WebView 中点击无可见反馈：原实现依赖对隐藏 `datetime-local` input 调用 `showPicker()`，Electron/WebView 会拒绝且回退的 `.click()` 对隐藏时间输入框不生效；改为点击 ▦ 弹出可见 fixed 浮层（内置原生日期/时间选择器 + 关闭按钮，预填当前单元格值，选择后按当前 format 回填并关闭，Esc / 点击外部关闭），点击 ⏱ 填入当前时间并给出 toast + 输入框 650ms 高亮反馈；切换格式同样带高亮。补 3 条 zh/en 文案（共 302 条），`npm run build` 通过、`npm test` 104/104。
- 用开源组件 flatpickr（MIT，4.6.13）替换原生日期时间控件：新增依赖 `flatpickr`，`scripts/copy-web.mjs` 将其 `flatpickr.min.css` 复制进 `lib/web/`，`src/web/index.html` 先引入库样式再由 `styles.css` 覆盖主题；`src/client/cell-types.ts` 新增 `pickerOptions()` / `pickerValue()` 将 format 映射为 flatpickr 配置（`Y-m-d H:i:S`、`Y-m-d`、`Y/m/d`、`H:i:S`、`H:i`、24 小时制、允许手动输入）并预填当前值；`src/client/ui.ts` 的 `openPickerPop()` 以 `inline: true` 把日历嵌入标题浮层，中文 locale 用 `flatpickr/dist/l10n/zh.js` 的 `Mandarin`，`onChange` 统一走 `commitPickedDate()` 按所选 format 回填（兼容 datetime-ms / ISO / Unix 秒毫秒），`closePickerPop()` 销毁实例避免泄漏、`renderMain()` 重绘前自动关闭；▦ / ⏱ 改为与工具栏一致的 SVG 日历/时钟图标；`styles.css` 的 `.dbc-sc-pop*` 与 `.flatpickr-*` 全部改用 `--dbc-*` / DSH 语义 token，明暗主题自适应。
验证：`npm run build` 通过，`npm test` 105/105（新增 `pickerOptions` / `pickerValue` 映射断言与 flatpickr 打包、样式、图标断言）；`lib/web/` 含 `flatpickr.min.css`，`lib/web/bundle.js` 含 flatpickr 与中文 locale。3097 调试 profile 软链即时生效，桌面 3099 旧进程需重启 DeepSeek Harness 才加载新版 Client bundle。

## 23. Review 阶段一 & 阶段二落地（安全、编辑器、事务与表数据闭环）

阶段一（安全与正确性）：
- 逐语句只读判定：新增 `src/host/parser/read-only.ts`，在 `query-engine.ts` 对切分后的每条语句单独判定（含 CTE 写操作、`INTO OUTFILE`、`FOR UPDATE`、Redis 命令白名单），不再仅匹配整段脚本开头；409 响应带 `blockedStatement` 行号。
- 高危确认一次性令牌：新增 `src/host/services/confirm-token.ts`（HMAC-SHA256 + 进程内随机密钥 + 60s 过期 + nonce 一次性消费），令牌绑定 `(connectionId, consoleId, sha256(sql))`；篡改 SQL / 切换 console / 重放均被拒绝；前端弹窗确认后携带 `confirmToken` 重发。审计 `AuditRecord` 增补 `statementHash`、`confirmed`、`confirmTokenDigest`，并新增 `GET /audit`（分页过滤）与 `DELETE /audit`、工作台底栏「审计」抽屉。
- SQL 层 `LIMIT` 下推：新增 `src/host/drivers/limit.ts`，MySQL / PG 的 `exec` 对无显式 `LIMIT` 的读查询追加 `LIMIT maxRows+1`，防止全表拉回内存后截断；`INTO OUTFILE` / `FETCH` 保持原样。
- SSH 隧道与 SSL 对齐：新增 `src/host/services/ssh-tunnel.ts`（ssh2 `direct-tcpip` 本地端口转发）与 `src/host/drivers/net-options.ts`（TLS 证书校验默认开启、CA/客户端证书路径、SSH 密码经 `credentials.json` 加密为 `sshPasswordRef`）；表单 Schema 补齐 SSL/SSH 字段，`routes.ts` 将非核心字段统一收敛到 `options` 并加密跳板机密码，Host 通过 `DriverContext.resolveRef` 注入凭据解析。MySQL `KILL QUERY` / PG `pg_cancel_backend` 复用同一隧道端点。
- 表数据分页游标修复：MySQL / PG 的 `readTableData` 使用复合主键元组比较 `(pk1, pk2) > (?, ?)`，消费 `opts.offset`（`LIMIT/OFFSET`，受 `maxOffset` 约束），`nextCursor` 返回主键值数组，`count=1` 按需统计过滤后的总行数（在游标条件之前计算，跨页稳定）；客户端游标改为 JSON 编解码。

阶段二（IDE 体验与事务闭环）：
- CodeMirror 6：新增 `src/client/editor.ts`，引入 `codemirror` / `@codemirror/lang-sql` / `sql-formatter`，替换 textarea + 高亮层；复用 `complete.ts` 作为补全源，具备方言语法着色、行号、语句状态 gutter（✓/✗/–）、括号自动闭合与匹配、折叠、缩进、多光标、选中执行（`Mod+Enter`）、整脚本执行（`Mod+Shift+Enter`）、格式化（`Mod+Alt-F` 或工具栏）；主题全部用 `--dbc-*` 跟随 DSH 明暗切换。`build:web` 启用 `--minify`，bundle 约 917KB。
- 取消执行与事务闭环：新增 `/cancel` 与 `QueryEngine.cancel()`（AbortSignal + 驱动级 `KILL QUERY` / `pg_cancel_backend`），工具栏「停止」按钮；`autoCommit` 开关（持久化到 localStorage，关闭时首次执行自动 `BEGIN`）；关闭含活动事务标签前二次确认，避免静默回滚。
- 表数据总数/页码与服务端流式 CSV：工具栏「统计总数」、状态栏总行数与页码跳转（`LIMIT/OFFSET`）；`GET /table-data/export` 分批读取并 `res.write` 流式输出 CSV（UTF-8 BOM、正确转义、最多 `maxExportRows=10000` 行），不再把整表攒在浏览器内存。

验证：`npm run build` 通过（`tsc --noEmit` + host/web/client 构建），`npm test` 116/116（新增 `read-only-limit.test.ts` 与 API/UI 断言）；无头 Edge 独立服务冒烟确认 CodeMirror 6 正常挂载、无 JS 报错。

## 24. 二次复核 P0/P1 修复（词法安全闸门、SSH 生命周期、CSV 与审计）

- 新增 `src/host/parser/sql-lex.ts`：`scanSql` / `stripComments` / `sqlKeywordView` / `parseExplain`，字符串与注释词法感知，彻底修复 `stripComments` 正则误删字符串内 `--`/`/*` 以及 `EXPLAIN ANALYZE <DML>` 绕过只读与高危确认两项 P0；`risk.ts`、`read-only.ts`、`drivers/limit.ts` 统一使用关键字视图与分段尾部裁剪。
- `risk.ts` 补 `risk.writableCte`、`risk.intoOutfile`、`risk.redisEval`，可写 CTE / `SELECT INTO OUTFILE` / Redis `EVAL` 判 high；`limit.ts` 不再改坏可写 CTE 的 SQL。
- `ssh-tunnel.ts` 持久 `client.on('error')` + `shutdown()`；`routes.ts` `DELETE /connections/:id` 先 `engine.disconnect`；`sshPassphrase` 加密为 `sshPassphraseRef` 并在 API 响应隐藏历史明文；`streamTableCsv` 在无游标时回退 `LIMIT/OFFSET` 分批，修复带排序导出只出第一页。
- `query-engine.ts` 审计仅对 high 语句标记 `confirmed` / `confirmTokenDigest`；`editor.ts` 对 Redis 禁用 SQL 格式化；MySQL 5.7 复合主键游标改 OR 展开；`readBody` 限 2MB；`MetadataCache.expireAll()` 释放条目；构建依赖归入 `dependencies`。
- 验证：`npm run build` 通过，`npm test` 119/119（新增 3 条单测与 1 条综合集成回归），无头 Edge 冒烟确认 CodeMirror 6 正常挂载、无 JS 报错；`REVIEW.md` §9 同步。

## 25. PostgreSQL 接入开源 AST 解析器（libpg-query），MySQL/Redis 保留自研词法层

- 依赖 `libpg-query@^18.3.0`（MIT，PostgreSQL 官方 C 解析器 WASM，1.8MB）。新增 `src/host/parser/pg-ast.ts`：
  - `ensurePgParserReady()` 懒加载 WASM 一次，失败不抛错，保持词法兜底；`parsePg()` 在未加载或解析失败时返回 `undefined`。
  - `pgAssessRisk()`：`ExplainStmt.options` 判定 `analyze`（含 `EXPLAIN (ANALYZE false)` 反例）并递归内部语句；`SelectStmt` 检查 `withClause.ctes` 中的写 CTE、`intoClause`；`Delete/Update` 以 `whereClause` 判定 noWhere；`CopyStmt` 的 `is_program` 判 high；`TransactionStmt` 判 low。
  - `pgIsReadOnly()`：仅 `SELECT`（无 intoClause / lockingClause / 写 CTE）与 `VariableShowStmt` 以及非 ANALYZE 的 `EXPLAIN`；多语句要求全部只读。
  - `pgRowLimitDecision()`：仅单条 `SelectStmt` 且无 `limitCount`/`limitOffset`/`intoClause`/`lockingClause`/写 CTE 时追加 `LIMIT`，避免 `OFFSET`/`FOR UPDATE` 后追加导致的语法错误。
- `risk.ts`、`read-only.ts` 对 `PostgreSQL` 先取 AST 结论，`undefined` 回退现有词法判定；`applyRowLimit(sql, maxRows, dialect='MySQL')` 增加方言参数，PG 用 AST 决策、词法兜底（并传递方言给 `scanSql`，修正 PG `$$` 处理），`postgres.ts` 显式传入 `'PostgreSQL'`；`query-engine.exec()` 在 PostgreSQL 上先 `await ensurePgParserReady()`。
- i18n 新增 `risk.selectInto` / `risk.copyProgram` / `risk.transaction`（zh/en 对齐）。新增 `test/unit/pg-ast.test.ts`（5 项，覆盖 ATT 路径与词法回退）。`npm run build` 通过、`npm test` 124/124；独立服务冒烟确认 `lib/index.js` 正确外部引用 `libpg-query`、健康检查与静态页正常。

## 26. 插件入口位置可配置（左侧导航栏 / 右侧边栏）

- Host 偏好存储：新增 `src/host/services/ui-settings.ts`（`UiSettingsService`），与连接/审计同目录持久化到 `~/.dsh/storages/dsh-db-client/settings.json`，字段 `entryPosition: 'left' | 'right'`，默认 `left`；损坏/非法值回退默认，非法写抛错。`DbClientServices` 新增 `uiSettings`；路由新增 `GET /settings`、`PUT /settings`（缺失字段或非法值返回 400）。
- Client 设置页：`src/client/index.ts` 注册 `settings.section` + `settings.section.icon`（id `dsh-db-client`，order 45），出现在 DSH「设置 → 数据源」，bundle 页亦可认领；页面提供「左侧导航栏 / 右侧边栏」单选，保存即持久化并即时生效，右侧不可用时禁用并提示。
- 入口动态切换：
  - 左侧：`sidebar.panellist` + `main`（keyed `dsh-db-client`，与之前一致）；
  - 右侧：`ctx.inject(['sidebarRightTabs'])` 注册 tab 类型（id/kind `dsh-db-client`，`guide` 卡片「数据源」）+ `sidebar.right.pane.tab` iframe 主体；点击右侧指南卡片在右侧面板打开完整工作台；
  - 右侧 tab 类型/主体在右侧栏可用时常驻注册（仅 `guide` 卡片随偏好开关），保证已打开的右侧标签与持久化布局在切回左侧后仍可正常渲染，不出现“无可用查看方式”；
  - 偏好读取失败或宿主无右侧栏服务时回退左侧。
- i18n：`settings.*` 与 `err.invalidEntryPosition` 中英对齐（共新增 13 条键）。
- 测试：`test/unit/ui-settings.test.ts` 4 项、`test/unit/placement.test.ts` 3 项（默认左侧、右侧偏好切换、无右侧服务回退）、集成测试 1 项（默认值、PUT 持久化、缺失/非法值 400）。`npm run build` 通过，`npm test` 132/132。
- 实机（3097 Web profile，无头 Chromium CDP 验证）：设置页显示两个单选项并保存成功；切右侧后左侧入口消失、右侧指南出现「数据源」卡片，点击后在右侧 iframe 打开工作台（647×862）；切回左侧后左侧入口恢复、右侧指南卡片即时消失；左侧入口打开中央主面板 iframe（1160×900）；已打开的右侧标签在左模式下仍正常渲染。

## 27. 接入 OceanBase / Oracle / SQL Server / DB2 四类数据库驱动

- 新增驱动（均实现 `DataSourceDriver` / `DriverSession`，按需懒加载可选依赖 `loadOptionalPackage`，缺失时抛出 `err.driverPackageMissing`）：
  - `src/host/drivers/oceanbase.ts`：复用 `mysql2` 协议与连接池入口，支持 `oceanbaseMode: mysql | oracle` 兼容模式（2881 端口、`root@sys` 默认用户）；MySQL 模式沿用 mysql 元数据/分页，Oracle 模式走 `all_users/all_tables/all_views/all_tab_columns/all_constraints`、`OFFSET … FETCH NEXT` 分页、`DBMS_METADATA.GET_DDL`；`resolveDialect()` 在 Oracle 模式返回 `Oracle` 供安全闸门/格式化/高亮使用。
  - `src/host/drivers/oracle.ts`：`oracledb@26` Thin 模式直连（无需 Instant Client），`buildOracleConnectString` 支持服务名 EasyConnect、SID DESCRIPTION 串与 TCPS；支持 `normal/sysdba/sysoper` 权限、`CLOB→String/BLOB→Buffer`、`conn.break()` 取消、`DBMS_METADATA.GET_DDL` 查看 DDL，过滤 `ORACLE_SYSTEM_SCHEMAS`；表数据读取使用命名绑定与复合主键 OR 展开游标。
  - `src/host/drivers/sqlserver.ts`：`mssql@12`（tedious）`ConnectionPool` + 显式 `Transaction`，默认 `encrypt: true`（可配 `trustServerCertificate`/`instanceName`）、`@pN` 绑定、`TOP (n)` 行数下推（已含 TOP/OFFSET/INTO 不改写）、`OFFSET … FETCH NEXT` 分页、参数化 `currentRequest.cancel()` 取消；元数据走 `INFORMATION_SCHEMA` 并屏蔽 `sys/INFORMATION_SCHEMA/guest/db_*`，DDL 由 INFORMATION_SCHEMA + 主键约束拼建、视图取 `OBJECT_DEFINITION`。
  - `src/host/drivers/db2.ts`：`ibm_db@4` 原生驱动，`buildDb2ConnString`（`DATABASE/HOSTNAME/PORT/PROTOCOL=TCPIP/UID/PWD`，`SECURITY=SSL`）；查询用 `queryResult()` + `getColumnMetadataSync()`/`fetchAll()`、写入用 `prepare()` + `executeNonQuery()`；元数据走 `SYSCAT.SCHEMATA/TABLES/COLUMNS/INDEXES/INDEXCOLUSE/VIEWS`，分页 `FETCH FIRST` / `OFFSET … FETCH NEXT`，`WITH UR/CS/RS/RR`、`FOR UPDATE`、`OPTIMIZE FOR` 尾部子句保持在后；DDL 先试 `SYSPROC.DBMS_METADATA.GET_DDL` 失败回退 `buildBasicDdl()`；支持事务，`cancel: false`。
- 方言词法与安全闸门升级：
  - `src/host/parser/sql-lex.ts`：新增 `sqlLexProfile(dialect)`，支持 SQL Server `[bracket]` 标识符与嵌套块注释、Oracle `q'[...]'` 引号、`EXPLAIN PLAN … FOR` 解析；`splitter.ts` 支持 SQL Server `GO [n]` 批分隔、Oracle PL/SQL 块内分号不切分与独立 `/` 块终止符。
  - `limit.ts`：`applyRowLimit` 按方言分派——SQL Server 在顶层 `SELECT [DISTINCT|ALL]` 后注入 `TOP (cap)`、Oracle/DB2 追加 `FETCH FIRST cap ROWS ONLY`（DB2 在尾部隔离/锁/优化子句前插入；Oracle 遇 `FOR UPDATE` 跳过）、OceanBase 用 `LIMIT`。
  - `risk.ts` / `read-only.ts`：Oracle `BEGIN/DECLARE` PL/SQL 块、SQL Server `SELECT … INTO` 与 `EXEC/EXECUTE`、DB2 `EXPORT/IMPORT/LOAD` 均判高危/非只读。
  - `row-mutation.ts`：新增 `mutationStyle(dialect)`——Oracle 双引号 + `:pN`、SQL Server `[bracket]` + `@pN`、DB2 双引号 + `?`、MySQL/OceanBase 反引号 + `?`；`coltype.ts` 新增 Oracle `DB_TYPE_*` 数值表、DB2 ODBC 类型码与 SQL Server 类型别名（`uniqueidentifier→uuid`、`bit→boolean` 等），并支持带括号精度类型名（如 `TIMESTAMP(6) WITH TIME ZONE→timestamptz`）。
  - 引擎钩子：`DataSourceDriver.resolveDialect`、`DriverSession.defaultSchema/canonicalTableRef`；`query-engine` 在可编辑结果检测与 `rowMutate` 中使用解析后的真实方言与规范表名。
- 客户端与文案：`src/web/logos.ts` 增加 OceanBase / Oracle / SQL Server 内联品牌 SVG（DB2 回退文字徽章），`styles.css` 补品牌底色与徽章；`editor.ts` 接入 CodeMirror `PLSQL/MSSQL/StandardSQL` 方言与 `sql-formatter`（Oracle→plsql、SQL Server→transactsql、DB2→db2）；`highlight.ts` / `complete.ts` 补新方言关键字、函数、`[bracket]` 标识符与 `#temp` 识别；`ui.ts` 按连接解析真实方言、Oracle 模式 OceanBase 默认 SQL 模板、select 选项本地化、无游标时下一页自动回退 offset 分页；`i18n.ts` 中英补齐新驱动描述、字段标签、错误与风险原因（100% 对齐）。
- 依赖：`oracledb@^26.2.0`、`mssql@^12.8.9`、`ibm_db@^4.1.2` 写入 `dependencies`（host 打包 `--packages=external`，仅在实际连接对应驱动时懒加载）。
- 验证：`npm run build` 通过；新增 `test/unit/dialects.test.ts` 21 项（切分/行数下推/安全闸门/行写入/列类型/连接串/注册表/英文文案覆盖），扩展 `highlight/complete/logos` 用例，`npm test` 156/156；独立服务冒烟 `GET /drivers` 返回 7 个驱动，中英文描述与字段标签序列化正常；`lib/index.js` 可加载且三个可选依赖本机 `require` 正常。当前环境无 Docker，未对四类真实数据库做真连冒烟。

## 28. 插件更名为 dsh-db-client

- 包与插件标识：`package.json` / `package-lock.json` 名称改为 `dsh-db-client`，描述更新为「DSH 数据库客户端插件（MySQL / PostgreSQL / OceanBase / Oracle / SQL Server / DB2 / Redis）」；`cordis.patch.yml` 的 `id` / `name`、`src/client/index.ts` 的导出名与 `PANEL_ID` / `SETTINGS_SECTION_ID` / `RIGHT_ENTRY_ID` / `RIGHT_ENTRY_KIND`、`scripts/build-client.mjs` 的模块 id 全部同步。
- 路由与存储：API 前缀改为 `/api/dsh-db-client`，独立服务存储环境变量改为 `DSH_DB_CLIENT_STORAGE`，连接主密钥环境变量改为 `DSH_DB_CLIENT_MASTER_KEY`，默认存储目录改为 `~/.dsh/storages/dsh-db-client`。
- 消息与样式：iframe `postMessage` 通道改为 `dsh-db-client:theme` / `theme-ready` / `locale` / `locale-ready`，locale 命名空间改为 `dshDbClient`；DOM ID 与 CSS 变量/类名前缀 `dbw-` 统一改为 `dbc-`（`#dbcMain`、`--dbc-bg0` 等），保持样式与脚本引用一致。
- 内部符号：`WorkbenchServices` / `WorkbenchConfig` / `WorkbenchUiSettings` / `WorkbenchController` 更名为 `DbClientServices` / `DbClientConfig` / `DbClientUiSettings` / `DbClientController`；`createWorkbench` → `createDbClient`，`mountDatabaseWorkbench` → `mountDatabaseClient`，`src/host/services/workbench.ts` 重命名为 `db-client.ts`；设置项文案中的「工作台」统一改为「数据库客户端」。
- 验证：`npm run typecheck`、`npm run build`、`npm test`（156/156）全部通过；独立服务冒烟确认 `/api/dsh-db-client/drivers` 返回 7 个驱动、`/api/dsh-db-client/settings` 正常、旧前缀 `/api/dsh-db-workbench/*` 返回 404；`lib/client.js` 模块 id 为 `dsh-db-client`。

## 29. 接入国内常用数据库（达梦 / KingbaseES / openGauss / TiDB / PolarDB / TDSQL）

- 新增 6 个驱动，注册表扩展到 13 个（顺序：mysql、postgresql、oceanbase、oracle、sqlserver、db2、dameng、kingbase、opengauss、tidb、polardb、tdsql、redis）：
  - `src/host/drivers/mysql-family.ts`：`TidbDriver`（端口 4000、默认用户 root）、`PolarDbDriver`（3306、root）、`TdsqlDriver`（3306）继承 `MysqlDriver`，共享 MySQL 协议全部能力（元数据、游标分页、SHOW CREATE DDL、行写入、事务、KILL QUERY 取消）；KILL QUERY 仍通过 `MysqlSession` 执行。
  - `src/host/drivers/postgres-family.ts`：`KingbaseDriver`（端口 54321、默认用户 system、默认库 test，直接用 `pg`）、`OpenGaussDriver`（端口 5432、默认用户 omm、默认库 postgres，重写 `loadPgModule()` 懒加载 `pg-opengauss` 以支持 sha256 认证）。
  - `src/host/drivers/dameng.ts`：`DamengDriver` / `DamengSession`，懒加载 `dmdb` 官方 Node 驱动。默认端口 5236、默认用户 SYSDBA、默认模式可选（`SYS_CONTEXT('USERENV','CURRENT_SCHEMA')` 或 `USER` 兜底）；连接串 `host:port`；`fetchAsString=[dmdb.CLOB]`、`fetchAsBuffer=[dmdb.BLOB]`；`OUT_FORMAT_ARRAY` + `metaData[].dbTypeName/dbType` 归一化列类型；系统模式屏蔽 `SYS/SYSTEM/SYSAUDITOR/SYSSSO/CTISYS/SYSJOB/SYSGEO/SYSGEO2/SYSYW`；元数据走 `all_users/all_tables/all_views/all_tab_columns/all_constraints/all_cons_columns`；分页 `FETCH FIRST n ROWS ONLY` / `OFFSET m ROWS FETCH NEXT n+1 ROWS ONLY`；DDL 三级回退 `DBMS_METADATA.GET_DDL` → `SP_TABLEDEF` → `all_views.text`；`:pN` 绑定改写为 `?` 位置绑定；`capabilities` 含 sql/transaction/schemaLevel/tableData/ddl，`cancel: false`。
- 驱动基类复用改造：`mysql.ts` 导出 `mysqlFields(overrides)`、`postgres.ts` 导出 `postgresFields(overrides)`，`PostgresDriver` 增加 `protected loadPgModule()` 钩子（默认返回 `pg`，openGauss 重写），`MysqlDriver`/`PostgresDriver`/`MysqlCompatDriver` 的可覆盖属性显式放宽为 `string`/`number`/`ConfigFieldSchema[]`，解决子类字面量类型不兼容。
- 方言与安全闸门适配：
  - `parser/sql-lex.ts`：方言归一化扩展到 dameng/dm/dm8 → Oracle 词法、kingbase/opengauss/gaussdb → PostgreSQL、tidb/polardb/tdsql → MySQL。
  - `limit.ts`：Dameng 与 Oracle/DB2 一样追加 `FETCH FIRST n ROWS ONLY`（遇 `FOR UPDATE` 跳过）。
  - `parser/row-mutation.ts`：新增 `dameng` 风格（双引号 + `?`）；PG 家族与 MySQL 家族分别覆盖 Kingbase/openGauss 与 TiDB/PolarDB/TDSQL。
  - `parser/risk.ts`、`read-only.ts`：Kingbase/openGauss 沿用 PG AST 判定与 `ensurePgParserReady`，PL/SQL 块与 `SELECT … INTO` 规则扩展到 Dameng 及 PG 家族（`SELECT … INTO` 对 PG 家族判高危/非只读）。
  - `coltype.ts`：新增 Dameng `DBType` 数值映射（0~28）、别名表 `dameng`，识别 `dameng/dm/dm8`，未知类型回退 Oracle 别名。
  - `query-engine.ts`：Kingbase/openGauss 接入 PG AST 解析预热。
  - `optional.ts`：可选包类型新增 `dmdb` / `pg-opengauss`，缺失统一报 `err.driverPackageMissing`。
- 客户端适配：`editor.ts` 方言映射（Kingbase/openGauss → PostgreSQL、Dameng → PLSQL，formatter 同步）；`highlight.ts` 的 `#` 注释排除新方言并补关键字/函数；`complete.ts` 新增 `DAMENG/KINGBASE/OPENGAUSS/TIDB/POLARDB/TDSQL` 关键字集；`ui.ts` 中 Dameng 默认 SQL 用 `SELECT * FROM user_tables;`；`styles.css` 新增 6 个徽章配色（DM 红 / KES 红 / openGauss 蓝 / TiDB 红 / PolarDB 橙 / TDSQL 蓝）；`i18n.ts` 补齐 6 个驱动中英文描述、`driver.label.dameng/kingbase`、`driver.field.damengSchema`（zh/en 对齐）。
- 依赖与元数据：`package.json` 新增 `dmdb@^1.0.52452`、`pg-opengauss@^1.4.0`（均为懒加载），描述更新为包含新数据库；原有可选依赖保持不变。
- 验证：`npm run typecheck` 通过、`npm run build` 通过（host 305.5kb / web 939.4kb / client 67952 bytes）、`npm test` 21 个文件 167/167 通过；独立服务冒烟（PORT=3197）`GET /api/dsh-db-client/drivers` 返回 13 个驱动，默认端口/字段正确，英文 locale 下新驱动标签/描述/字段无 CJK；`/settings` 与首页均 200；本机 `require('dmdb')`、`require('pg-opengauss')` 可加载。当前环境无 Docker，未对 6 类数据库做真实连接冒烟；Kingbase/openGauss/TiDB/PolarDB/TDSQL 复用了已验证的 PG/MySQL 协议栈，达梦建议在可用的 DM8 实例上补一次真实连接冒烟（连接串、`v$version`、元数据与分页）。

## 30. 整体 Review 问题修复

- P0 CSV 导出崩溃：`streamTableCsv` 改为先读取第一页再发送响应头，首屏失败返回 JSON 400（不再二次 `writeHead` 触发 `ERR_HTTP_HEADERS_SENT`）；后续分页异常只写入 CSV 错误行并安全结束；路由外层 catch 在 `res.headersSent` 时不再写 JSON；`dsh-handler.ts` 增加 `failSafe` 兜底，`standalone.ts` 为 handler Promise 补 `.catch`。`csvCell` 增加电子表格公式注入防护（`= + - @ Tab CR` 开头文本加前缀 `'`）。
- P1 达梦：`loadDameng()` 设置 `dmdb.extendedMetaData = true`，并在 `exec` / `readTableData` 的 execute 选项显式开启，恢复 `dbType/dbTypeName` 列类型；`DamengSession` 识别连接/网络断开错误并标记 broken，新增 `verifyAlive()` 在空闲 30s 后复用前 ping 探活，`DriverSession` 增加可选 `verifyAlive`，引擎在复用控制台/共享会话前检查；`getTableDdl` 增加 `all_tab_columns` 目录合成兜底（`DBMS_METADATA` → `SP_TABLEDEF` → 手工拼 DDL）。
- P1 openGauss / Kingbase：`PostgresSession` 注入驱动方言；`attidentity/attgenerated` 在报 42703 时自动降级为 `''::text` 并缓存探测结果；`pg_get_viewdef` / `pg_get_constraintdef` 支持去掉 pretty 参数的重试，`pg_indexes` 失败降级为空；复合主键按 `indkey::text` 在 JS 中排序以兼容 PG 9.2（不再依赖 `array_position`）。
- P1 安全闸门：PG AST 将 `DoStmt` / `CallStmt` 判为 high；词法层将 PG 家族 `DO`、Kingbase/openGauss 匿名 `BEGIN ... END`、通用 `CALL` 与 SQL Server `EXEC/EXECUTE` 判为 high（新增 `risk.doBlock` / `risk.call` 中英文案），普通 `BEGIN/COMMIT/ROLLBACK` 事务语句判为 low；`read-only.ts` 同步将上述语句判为非只读；splitter 新增 `plsqlBlocks` 方言配置，Kingbase/openGauss 匿名块内部的分号不再被切分（`BEGIN;` 事务与 `DECLARE ... CURSOR` 仍正常切分）。
- P2 方言一致性：`MysqlSession` 注入驱动方言，TiDB/PolarDB/TDSQL 的列类型归一化、行数下推、DDL 头部与 `dialect` 字段不再写死 MySQL；`PostgresSession` 同理不再写死 PostgreSQL；`formatPostgresDdl` 支持 `dialectLabel`（新增 `ddl.dialectHeader`，中英对齐）；`limit.ts` 对 Kingbase/openGauss 也走 PG AST 行数下推；`coltype.ts` 的 `dialectKind` 补齐 kingbase/opengauss/gaussdb → pg、tidb/polardb/tdsql → mysql。
- P2 接口与凭据：`POST /connections` 通过注册表校验驱动并采用 `driver.defaultPort`（未传端口时不再写死 3306，未知类型返回 400）；`updateConnection` 用 `'passwordRef' in patch` 判断显式清空并删除旧密文。
- P2 SSH 主机密钥：新增可选字段 `sshHostKeyFingerprint`（全部驱动表单及 `SSH_FIELDS`，i18n 对齐），`resolveEndpoint` 透传，`ssh-tunnel.ts` 支持 `hostVerifier` 按 SHA256 base64 指纹校验（兼容 `SHA256:` 前缀与填充），导出 `sshHostKeyFingerprint` / `hostKeyMatches` 便于测试；未配置指纹时保持原有兼容行为。
- P2 标识符：新增 `src/host/drivers/ident.ts` 的 `SQL_IDENT = /^[\p{L}\p{M}\p{N}_$#@]{1,128}$/u`，替换 7 个驱动、`row-mutation.ts`、`editable.ts` 的 ASCII 白名单，支持中文等 Unicode 表名/列名并保持引号转义安全；`editable.ts` 的 `alias.*` 识别同步支持 Unicode。
- P2/P3 其他：审计列表增加进程内缓存（append 同步追加、clear 重置），避免每次全量读盘；`package.json` 移除指向不存在产物的 `exports["."].types`；`package.json` 依赖与版本未变。
- 测试：新增 `test/unit/session.test.ts`（6 项：MySQL 方言 DDL/类型、openGauss attidentity 降级+PK 排序、达梦扩展元数据/断连/broken、SSH 指纹）；扩展 `risk/pg-ast/dialects/coltype/row-edit/ddl/datasource/read-only` 与集成测试（导出失败 400 且服务存活、默认端口 5236、PATCH 清空 passwordRef）。`npm run typecheck`、`npm run build`（host 317.7kb / web 940.3kb / client 68919 bytes）通过，`npm test` 22 个文件 182/182 通过。
- 独立服务冒烟（PORT=3199）：`GET /health` 返回 13 个驱动；坏 `connectionId` 导出返回 JSON `{"error":"数据源不存在: nope"}` 400 且 `/health` 仍 200；`POST /connections` 不传端口创建 dameng 得到 5236；创建带密码连接后 `PATCH passwordRef:""` 返回 `hasPassword:false` 且 `credentials.json` 为 `{}`；英文 locale 下 13 个驱动 0 个中文字符且新 SSH 指纹字段文案正常。
- 仍受限：当前环境无 Docker，openGauss/Kingbase 的 DDL 降级与达梦真连、SSH 指纹真连仍需在对应实例上做一次真实冒烟；其余协议栈复用逻辑已由单元/接口测试覆盖。

## 31. Docker 真实数据库冒烟与真连问题修复

### 环境与范围
- 本机 Docker Desktop 29.1.3（arm64）可用；宿主机已有 `castrel-postgres-local`（5432）与 6379 端口占用未干扰，冒烟使用独立容器与端口：
  - PostgreSQL 16.15 `dbc-smoke-pg` → 55432
  - MySQL 8.4.13 `dbc-smoke-mysql` → 53306
  - Redis 7.4.8 `dbc-smoke-redis` → 56379
  - openGauss 5.0.0 `dbc-smoke-opengauss` → 55433（官方 `opengauss/opengauss:5.0.0` 镜像，需 `--privileged=true`；`enmotech/opengauss:5.0.0` 在 Docker Desktop 上因 cgroup 配置无法启动）
  - TiDB 7.5.0 `dbc-smoke-pd/tikv/tidb` 组成的单机集群 → 14000（PD/TiKV/TiDB 同一用户网络 `dbc-tidb-net`，TiDB 使用 `--store=tikv --path=pd:2379 ... -L warn`；启动前需先 `CREATE DATABASE smoke_db`）
- 冒烟脚本：`scripts/smoke-real.mjs`（`DBC_BASE` 指向运行中的独立服务，target 可取 `postgres mysql redis opengauss tidb`，连接参数可用 `SMOKE_*` 环境变量覆盖）。覆盖：test-connection、高危确认闸门（DROP/CREATE）、多行 INSERT、SELECT 列与列类型、SELECT * 可编辑识别、元数据三级、count/cursor/offset/search（含中文）、table-ddl（含方言头部/PRIMARY KEY/dialect）、row-mutate insert/update/delete、事务回滚、只读组拦截、PG 家族 DO 块与 SELECT INTO 高危、CSV 导出、中文（Unicode）标识符建表/读写/行编辑/DDL、Redis 命令/键 DDL/元数据/只读组；每个 target 以 finally 清理连接与测试数据，可重复执行。
- 最终结果：`node scripts/smoke-real.mjs` **196 项断言全部通过**（PostgreSQL 44、MySQL 44、Redis 16、openGauss 44、TiDB 38）。

### 真连发现并修复的问题
1. **Redis 驱动所有命令无法执行（真 bug）**：`RedisSession` 使用 `ioredis 5` 的 `client.sendCommand(['GET', ...])`，而 `sendCommand` 只接受 `Command` 对象，传数组会抛 `Cannot read properties of undefined (reading 'toLowerCase')`。修复为统一通过 `call(cmd, ...args)` 发送（`exec` 与 `getTableDdl` 的 `OBJECT ENCODING` / `XLEN` 共用私有 `call()`）。`test/unit/session.test.ts` 增加 Redis 单元测试（dispatch 走 `call`、禁止 `sendCommand`、键 DDL）。
2. **MySQL 8 `information_schema` 列标签大写导致元数据/主键/搜索/DDL 失效（真 bug）**：MySQL 8 对 `SELECT table_name, table_type ...` 返回 `TABLE_NAME` 等大写键名，原代码按小写取值导致元数据节点 `name` 为空、主键测不到（table-data 排序列为 `undefined` 报错）、search 失败、table-ddl 误判表不存在。修复：`mysql.ts` 所有 `information_schema` 查询显式加小写别名，并用 `fieldOf()` 大小写不敏感取值（覆盖 MySQL/MariaDB/TiDB/PolarDB/TDSQL 家族共享的 `MysqlSession`）；`session.test.ts` 增加 MySQL 8 大写标签单测。
3. **MySQL 8 默认认证无法非 TLS 连接（易用性）**：MySQL 8.4 默认 `caching_sha2_password`，mysql2 在非 TLS 下需要 `allowPublicKeyRetrieval`。`mysql.ts` 新增高级字段 `allowPublicKeyRetrieval`（默认关闭，note 提示仅在可信网络开启），`connectionOptions` 透传；`i18n.ts` 增加中英文 label/note，`mysqlFields()` 使 MySQL 家族自动继承。
4. openGauss 真连确认：`pg-opengauss` 支持 sha256 认证（容器 `pg_hba` 对 `0.0.0.0/0` 为 sha256），第 29/30 节加入的 `attidentity/attgenerated` 降级、DDL 头部 `-- openGauss`、`SELECT ... INTO`/`DO` 高危确认、中文标识符等全部在真实 openGauss 5.0.0 上通过。
5. TiDB 真连确认：`-- TiDB ·` DDL 头部、列类型、游标分页、row-mutate、事务回滚、只读组拦截均通过；TiDB 默认未开启 ANSI_QUOTES，MySQL 家族标识符必须使用反引号（冒烟脚本已按方言区分）。

### 验证
- `npm run typecheck` 通过；`npm test` 22 个测试文件 **185/185 通过**（新增 3 项：Redis `call` 派发 2 项、MySQL 8 大写标签 1 项）。
- `npm run build` 通过（web 940.8kb、client 69398 bytes）。
- 独立服务（PORT=3200，`/tmp/dbc-real-smoke`）全量冒烟 **196/196 通过**；脚本可重复执行（Redis 清理改为带确认 token 的 `DEL`）。
- 清理：冒烟容器与 `dbc-tidb-net` 已删除，宿主机原有 `castrel-postgres-local` 未改动；镜像保留以便复用（`mysql:8.4`、`redis:7-alpine`、`postgres:16`、`opengauss/opengauss:5.0.0`、`pingcap/{pd,tikv,tidb}:v7.5.0`）。

### 仍未做真连验证
- 达梦 DM8、KingbaseES：无公开可拉取镜像（需官方镜像/授权 license），当前仍为协议/单元测试覆盖，建议在有实例的环境补跑 `test-connection`/元数据/分页/DDL（`SP_TABLEDEF` 回退）/行编辑。
- OceanBase、PolarDB、TDSQL：分别需要大内存镜像或为云服务，未起本地实例；MySQL 家族修复（MySQL 8 大写标签、`allowPublicKeyRetrieval`、反引号）对 MariaDB/MySQL 协议兼容库同样生效。
- SSH 隧道主机指纹校验、MySQL/TLS 证书路径配置未做真连验证。

## 32. CSV 导出修复与验证

### 问题
- 控制台结果「导出 CSV」用极简拼接：无 BOM（Excel/WPS 打开中文乱码）、表头未转义（列名含逗号/引号会错列）、对象值输出 `[object Object]`、未防电子表格公式注入。
- 表数据页「导出 CSV」直接用 `<a href>` 导航下载：服务端返回 400 JSON 时无法感知，错误时会把内嵌 iframe 整页替换成 JSON；且 toast 总是提示成功。
- 服务端导出忽略请求的 `limit` 参数，始终按 `maxExportRows` 导出；`Content-Disposition` 只有 `filename*`，部分 WebView/Safari 忽略后文件名异常。

### 修复
- 新增 `src/shared/csv.ts`：`csvCell`（RFC 4180 引号/换行转义、`= + - @ Tab CR` 文本前缀 `'`、对象 JSON 序列化、Date ISO）与 `toCsv`（UTF-8 BOM + CRLF）；服务端 `routes.ts` 与前端 `ui.ts` 共用。
- 前端 `downloadCsv` 改用 `toCsv` + 通用 `saveBlob`（锚点插入文档后再点击，释放 Blob URL）。
- 表数据导出改为 `fetch` + `res.blob()` 走 `exportTableCsv`：非 2xx 解析 JSON `error` 并通过新增文案 `toast.exportFailed`（中英文）提示；成功才保存文件并提示；请求期间按钮禁用防重复点击。
- 服务端：`limit` 参数生效（取 `min(请求值, maxExportRows)`，最小 1）；`Content-Disposition` 增加 ASCII 回退 `filename="..."` 并保留 `filename*`。
- `toast.exportFailed` 中英文文案加入 `i18n.ts`。

### 验证
- 新增 `test/unit/csv.test.ts`（4 项：引号/换行、公式注入、对象与日期、BOM+CRLF）；`test/integration/api.test.ts` 增加 `limit=10` 精确导出 11 行的断言。
- `npm run typecheck`、`npm test`（23 个文件 189/189）、`npm run build` 通过；`lib/web/bundle.js` 与 `lib/client.js` 已包含新导出逻辑。
- 真连复测（临时 PostgreSQL 16 + MySQL 8.4，1234 行含中文、逗号、换行、公式文本）：
  - PostgreSQL：`limit=10` 返回表头 + 10 行；全量导出 1234 行无重复/缺失；`=SUM(A1)` 前缀 `'`、换行保留；`Content-Disposition` 同时含 `filename` 与 `filename*`。
  - MySQL：全量 1234 行、BOM 与公式转义正常。
  - 错误连接导出返回 `HTTP 400 application/json`，不再返回 CSV 或触发导航。
- 已清理临时容器、服务与 `/tmp/dbc-exp-*` 文件（镜像保留）。
