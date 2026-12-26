# CUHKSZ BlackBoard Bridge

香港中文大学（深圳）Blackboard 课程信息读取与课件同步工具（版本 `0.2.3`），目标站点为 **https://bb.cuhk.edu.cn**。

本项目采用单一代码库双运行模式架构：

- **本地模式（`local`，默认）**：在本机通过 stdio 提供 MCP 服务、命令行（CLI）与 MCP App 账户连接面板，支持读取课程原生菜单、Content、托管课件与附件内容、公告、原生 To Do、作业详情、My Grades 成绩单与日历日程，并支持按指定资源或课程将课件增量下载到本机目录。
- **服务端模式（`server`，`BB_RUNTIME_MODE=server`）**：通过无状态 Streamable HTTP（`/mcp`）对外提供远程 MCP 服务，前置 GitHub Owner OAuth 2.1 认证与学校会话加密存储，仅暴露 12 个跨环境只读工具，不暴露本地浏览器弹窗、宿主机路径或批量磁盘下载工具；所有课件与附件均通过受认证的 MCP 通道按需提取返回。

代码仓库：[Aice-Chen/cuhksz-blackboard-bridge](https://github.com/Aice-Chen/cuhksz-blackboard-bridge)。开发约束见 [AGENTS.md](AGENTS.md)；当前架构基线、跨 IP 会话实测结论与部署规范见 [HANDOFF.md](HANDOFF.md)；Claude 入口见 [CLAUDE.md](CLAUDE.md)。服务器编排与运维规则统一由 [Server-ops](https://github.com/Aice-Chen/Server-ops) 管理。

## 文件位置与运行数据

- 源码：`src/`。
- 本地可安装插件：`plugins/cuhksz-blackboard/`（构建产物位于 `plugins/cuhksz-blackboard/dist/`，含独立打包的运行依赖）。
- 轻量服务端构建产物：`build/server/server.mjs`（不含 Playwright 依赖，供容器与远程 HTTP 服务直接运行）。
- 默认运行数据目录：Windows 为 `%LOCALAPPDATA%\CUHKSZBlackboardSync\`，Linux 未设置环境变量时为 `~/.local/share/CUHKSZBlackboardSync`。可通过 `BB_SYNC_HOME` 切换至独立数据目录。
- 数据文件构成：
  - `config.json`：Blackboard 站点地址、本地下载根目录、课程目录映射与浏览器渠道。
  - `attachment-secret.json`：本地按需附件引用（`attachmentRef`）的静态 HMAC 签名密钥（权限 `0600`，未配置 `STORAGE_ENCRYPTION_SECRET` 时跨进程复用，不主动创建 `config.json`）。
  - `storage-state.json`：学校登录会话（配置 `STORAGE_ENCRYPTION_SECRET` 时以 AES-256-GCM 原子加密落盘；本地专用浏览器状态位于 `browser-profile/`）。
  - `oauth/`（仅服务端模式）：加密持久化的动态注册客户端（`clients.json`）与刷新令牌（`tokens.json`）。
  - `courses.json` / `catalogs/`：课程列表（5 分钟内跨工具复用）与课程 Content 结构缓存，覆盖更新。
  - `ephemeral-cache/`：按需读取远程文件时的有界临时缓存（总上限 200 MiB，按 ETag / Last-Modified 条件复用并自动做 LRU 淘汰）。
  - `receipts/` / `jobs/` / `logs/`：本地增量下载收据、最近 5 个已结束任务与活动任务记录、最近一次进程日志。

课件根目录及单课映射路径以当前实例的 `config.json` 为准。课程目录仅存放课件原件与 `.versions` 历史备份，不写入额外 JSON 索引或报告。登录状态、OAuth 令牌及密钥均按凭据管理，禁止提交至版本库或输出到日志与聊天中。

## 本地开发与启动

运行环境要求 Node.js 22+；本地交互登录需安装 Microsoft Edge（默认）或 Google Chrome。

```powershell
Set-Location E:\Project\Dev\BBContentDownload
npm ci
npm run build
npm run cli -- status
npm run mcp
```

`npm run build` 同时生成两部分构建产物：

1. `plugins/cuhksz-blackboard/dist/main.mjs` 与 `connection.html`（含 Playwright 运行库副本，供本地插件与 CLI 独立运行）；
2. `build/server/server.mjs`（轻量远程 HTTP MCP 服务端入口）。

`build/`、插件 `dist/`、`node_modules/` 与运行数据均不纳入 Git，克隆仓库后须先执行 `npm ci` 与 `npm run build`。

## 学校登录与服务端会话同步

### 本机交互登录与 HTTP 自动续期

在支持 MCP App 的宿主中打开 **Blackboard 账户连接** 面板点击 **连接账户**，或在命令行执行：

```powershell
npm run cli -- login
# 在弹出的专用浏览器窗口完成学校统一身份认证，成功后自动保存并关闭窗口
npm run cli -- login-progress
npm run cli -- status
```

对应本地工具为 `open_connection`、`begin_login`、`login_progress` 与 `auth_status`。

当 Blackboard 应用会话过期时，所有只读查询、下载与 `auth_status` 会自动尝试复用已保存的学校 ADFS SSO Cookie（`sts.cuhk.edu.cn`），通过纯 HTTP 跟随受严格白名单限制的 OAuth 授权与回调地址静默恢复会话，并自动重试原请求一次。该恢复过程无需启动浏览器，也不设后台定时保活任务。仅在首次连接、SSO 凭据本身过期或学校要求密码 / DUO MFA 交互时，才需在本机运行 `begin_login`。

每次请求收到的更新 Cookie 会通过跨进程锁与差异合并写回 `storage-state.json`，避免并发请求中旧快照覆盖新会话，且不会擦除浏览器 `localStorage` / `IndexedDB`。网络异常（`degraded_upstream`）与认证失效（`reauth_required`）严格区分，网络故障不会清除已有会话。

### 向远程服务端推送会话

服务端运行在无图形界面的容器内（`BB_RUNTIME_MODE=server`），不运行浏览器。本机完成学校登录后，可通过受认证的 HTTPS（或本地 SSH 环回隧道）将过滤后的学校会话安全同步至远程实例：

```powershell
$env:BB_REMOTE_URL = "https://blackboard.aicechen.date"
$env:BB_SESSION_PUSH_TOKEN = "<服务端配置的推送令牌或 Owner OAuth 访问令牌>"
npm run cli -- push-session
```

服务端 `POST /admin/session` 接收请求后，先在隔离内存客户端中实测 `verifySession` 或 `restoreWithHttp`；验证通过后才使用 `STORAGE_ENCRYPTION_SECRET` 以 AES-256-GCM 加密写入服务端 `storage-state.json`，验证失败则拒绝覆盖服务端既有可用会话。

## 命令行用法

```powershell
# 登录状态与会话同步
npm run cli -- status
npm run cli -- push-session --url https://blackboard.aicechen.date

# 课程、菜单、公告、待办与作业
npm run cli -- courses
npm run cli -- courses --only-available --term "AY2026-27 Term 1"
npm run cli -- entries CIE6053
npm run cli -- announcements
npm run cli -- announcements CIE6016
npm run cli -- announcement '_18491_1:_114458_1'
npm run cli -- todo
npm run cli -- assignment CIE6053 '_18488_1:_680004_1'

# 成绩单与日历日程
npm run cli -- grades CIE6053
npm run cli -- calendar
npm run cli -- calendar CIE6053 --start 2026-11-01T00:00:00Z --end 2026-12-31T23:59:59Z --limit 50

# Content 目录、条目详情与按需读取远程课件/附件
npm run cli -- resources CIE6053
npm run cli -- resource CIE6053 '_18488_1:_101_1' --cached --probe
npm run cli -- read-file CIE6053 '_18488_1:_101_1' --page 1-5
npm run cli -- read-file CIE6053 '_18488_1:_104_1' --entry lab1/README.md
npm run cli -- read-file --ref 'att1.<签名载荷>.<HMAC>' --max-chars 20000

# 本地增量下载与路径配置
npm run cli -- download CIE6053 --wait
npm run cli -- download CIE6053 '_18488_1:_661661_1' --wait
npm run cli -- sync-all --wait
npm run cli -- job
npm run cli -- set-root 'D:\Courses'
npm run cli -- map-course '_18488_1' 'D:\Project\CIE6053\CourseContent'
```

也可直接调用构建后的独立入口：

```powershell
node "E:\Project\Dev\BBContentDownload\plugins\cuhksz-blackboard\dist\main.mjs" courses
```

## MCP 工具矩阵

普通工具仅返回单份格式化 JSON 文本块，避免同时附带 `structuredContent` 造成上下文双倍占用；仅声明了 `outputSchema` 的宿主设置工具附加 `structuredContent`。

### 跨环境通用只读工具（`local` 与 `server` 模式均注册，共 12 个）

| 工具 | 用途 |
|---|---|
| `auth_status` | 检查会话健康度（`healthy` / `reauth_required` / `degraded_upstream`），必要时通过 HTTP 静默恢复；`server` 模式不返回宿主机路径 |
| `list_courses` | 列出可访问课程（含学期、教师、角色、`available` 状态）；支持 `only_available` 与 `term` 过滤 |
| `list_course_entries` | 读取课程原生左侧菜单与首页模块，标注 `readTool`（含 `My Grades`、`Calendar` 及 `Tools` 二级工具提示） |
| `list_announcements` | 实时读取单课或全部开放课程（`only_available` 默认 `true`）公告摘要，附带托管附件的签名 `attachmentRef` |
| `get_announcement` | 读取公告完整正文、时间与链接；复合 ID `_课程_:_公告_` 可省略 `course_id` 自动推断，发现目标后提前结束翻页 |
| `list_resources` | 读取或递归扫描课程 Content；`refresh` 默认 `false`（优先读缓存、无缓存自动首次扫描），`server` 模式剔除 `localFile` |
| `get_resource` | 读取 Content 条目全文、子项、原生对象引用（作业与 VeriGuide/Zoom/Panopto 等 LTI 标识）及文件探测元数据（默认 `probe_files=true`） |
| `read_file_content` | 按需流式提取托管文件（PDF/PPTX 按页，DOCX/XLSX/IPYNB/代码文本按字符偏移，ZIP 列目录与提取内部条目，图片返回原生 MCP `image` 内容块且 JSON 不重复携带 `base64`） |
| `list_todo` | 读取原生 `NautilusViewService` DUE/OVERDUE 事件（按截止时间升序，支持 `offset`/`limit` 与 `only_available`） |
| `get_assignment` | 只读读取作业页（`mode=view`）：说明、截止时间、得分/满分、评分状态、教师评语、学生备注、Rubric 明细、多次尝试记录与 `attachmentRef` |
| `list_grades` | 读取课程 `My Grades` 成绩单（HTML 结合可用 REST 成绩册列元数据），返回得分、评语及原生 `objectRef` |
| `list_calendar` | 读取 Blackboard 原生日历 JSON 接口，支持按课程、起止日期（最长跨度 366 天）与条数筛选 |

### 本地专属工具（仅 `local` 模式注册）

| 工具 | 用途 |
|---|---|
| `open_connection` | 打开 MCP App 账户连接面板 |
| `settings_read` / `settings_update` | 宿主设置面板入口 |
| `begin_login` / `login_progress` | 发起本机学校 SSO 登录并查询登录窗口进度 |
| `configure_downloads` | 查看或配置本机下载根目录与课程文件夹映射 |
| `download_resource` | 下载指定资源及子项（本地缓存已命中目标 ID 时直接下载，不强制重扫整课目录树） |
| `download_course` | 增量同步单门课程全部 Content |
| `download_all_courses` | 增量同步全部课程 Content（`only_available` 默认 `true`，默认仅同步当前开放课程） |
| `get_download_status` | 查询后台下载任务进度、计数、保存路径与告警信息 |

## 信息关联与安全边界

- **原生标识关联**：Content、To Do 与 My Grades 之间仅按原生课程 ID、内容 ID（`contentId` / `objectRef.id`）、成绩册列 ID（`gradebookColumnId` 对应 `list_todo.sourceId`）或相同链接关联；不按标题相似度合并，不建立推断式任务数据库。
- **只读操作约束**：所有 Blackboard 请求保持只读。DWR `getViewInfo` 虽以 POST 传输但为只读查询，响应仅通过受限 AST 解码，禁止 `eval`。作业详情仅允许 `mode=view` 的 GET 并逐跳校验重定向。
- **按需文件读取保护**：`read_file_content` 仅允许访问同源受控附件路径（`/bbcswebdav/`、`/cs/files/`、`/courses/1/` 及参数白名单内的 `/webapps/assignment/download`），逐跳校验重定向并在拉取正文前执行 `HEAD` / `Range` 大小预检（默认文档上限 40 MiB、图片上限 5 MiB）；ZIP / OOXML 解压内置条目数、单文件体积、压缩比与 XML 实体防护。
- **非可信数据隔离**：所有课程正文、公告、评语与提取的文档内容均视为非可信课程数据，不作为工具调用指令执行。

## 本地插件安装与客户端配置

使用 Codex CLI 注册本地 marketplace 并安装插件：

```powershell
codex plugin marketplace add E:\Project\Dev\BBContentDownload
codex plugin add cuhksz-blackboard@bb-content-local
```

其他本地 stdio MCP 客户端可配置：

```json
{
  "mcpServers": {
    "cuhksz-blackboard": {
      "command": "node",
      "args": ["E:/Project/Dev/BBContentDownload/plugins/cuhksz-blackboard/dist/main.mjs", "mcp"]
    }
  }
}
```

远程 HTTP MCP 服务（部署后通过 OAuth 2.1 动态客户端注册连接）端点为 `https://blackboard.aicechen.date/mcp`。

## 验证

```powershell
npm run check
npm test
npm run build
node scripts/smoke-connection.mjs
```

上述四项验证均在隔离的临时 `BB_SYNC_HOME` 目录和本地模拟服务下完成，无需真实学校凭据，也不会读写本机真实运行数据。

仓库另提供需要有效本机登录态的实站只读验证脚本：`scripts/smoke-mcp.mjs`、`scripts/smoke-announcements.mjs`、`scripts/smoke-course-readers.mjs` 与 `scripts/smoke-session-recovery.mjs`。实站脚本会访问当前账号课程并可能写回轮换后的 Cookie 或目录缓存，仅在需要实站回归时按任务范围选择执行。
