# CUHKSZ Blackboard

香港中文大学（深圳）Blackboard 本地资源同步插件，入口为 **https://bb.cuhk.edu.cn**。

可以读取课程入口、Content 全文、公告、原生 To Do 和作业详情，并下载某个资源/文件夹/整门课程，增量同步课件。本项目运行在本机，无需模型 API key、学校管理员 API key 或云服务器。

代码仓库：[Aice-Chen/cuhksz-blackboard](https://github.com/Aice-Chen/cuhksz-blackboard)（私有）。开发前阅读 [AGENTS.md](AGENTS.md)；当前基线、服务器适配计划与交接记录见 [HANDOFF.md](HANDOFF.md)。Claude 的入口为 [CLAUDE.md](CLAUDE.md)。服务器部署配置由 [Server-ops](https://github.com/Aice-Chen/Server-ops) 管理。

## 文件位置

- 源码：当前项目的 `src/`。
- 可安装插件：`plugins/cuhksz-blackboard/`；包含构建后的 MCP 服务和运行依赖。
- 默认运行数据：`%LOCALAPPDATA%\CUHKSZBlackboardSync\`。包括 `config.json`、课程清单、下载记录、任务日志及专用浏览器登录状态。
- 课件根目录及每门课的路径以运行数据目录中的 `config.json` 为准，可通过 `configure_downloads` 工具或 CLI 查看、修改；不把 README 示例路径当成用户当前配置。
- 同一配置下，CLI 与 MCP 共用登录状态和下载记录。`BB_SYNC_HOME` 环境变量可切换为独立数据目录。
- 配置和登录状态各保留一份，课程清单与资源缓存覆盖更新，下载记录按资源和保存目录覆盖更新。
- 任务结束后只保留最近 5 次已结束任务，运行中和排队中的任务保留。下载进度依据 `receipts/`，不依赖历史任务。
- `worker.log` / `login.log` 每次启动对应进程时覆盖；专用登录浏览器关闭后清理页面、代码、图形缓存和性能记录，保留 Cookie、站点存储及浏览器设置。

运行数据及下载文件不进入源代码包。登录状态相当于凭据，只保存在本机；不要上传、提交 Git 或复制到聊天中。

## 本地开发与启动

需要 Node.js 22+，以及 Microsoft Edge（默认）或 Chrome。

```powershell
Set-Location D:\Project\BBContentDownload
npm ci
npm run build
npm run cli -- status
npm run mcp
```

`npm run mcp` 启动 stdio MCP 服务，等待客户端连接，不是交互菜单。直接使用命令行时请用下文 CLI 命令。

构建将 MCP、解析器等代码打包到 `plugins/cuhksz-blackboard/dist/main.mjs`，并复制 Playwright 运行库；安装后的插件不依赖开发目录的 `node_modules`。宿主需要能在 PATH 中找到 Node.js。

Git 仅保存源码、依赖锁文件、测试、文档和插件配置。`build/`、插件 `dist/` 和所有 `node_modules/` 均由安装/构建生成，克隆后必须先 `npm ci`、`npm run build`，再安装插件。运行数据、登录态和课件不随仓库迁移。

## 登录

在插件面板打开 **Blackboard 账户连接**，点击 **连接账户**；也可以在聊天中说“连接 Blackboard”。两个入口共用本机登录状态。

```powershell
npm run cli -- login
# 在学校窗口完成登录，插件自动保存会话并关闭窗口
npm run cli -- login-progress
npm run cli -- status
```

对应工具为 `open_connection` / `begin_login` / `login_progress` / `auth_status`。会话保存在 `%LOCALAPPDATA%\CUHKSZBlackboardSync\storage-state.json`，专用浏览器状态位于同目录的 `browser-profile`；聊天、面板和 CLI 共用它们。登录成功后自动保存，不需要回复“已登录”或手动确认；`finish_login` 仅为旧客户端保留。

从 0.1.8 起，BB 会话过期时，查询、下载和 `auth_status` 会先复用已保存的学校 SSO Cookie，通过原生 ADFS OAuth 授权地址及 BB 回调的 HTTP 跳转恢复会话，再重试读取一次。这个恢复过程无需浏览器；没有新增定时保活任务。首次登录或学校要求密码、DUO 等交互时，仍需 `begin_login` 打开本机窗口，插件会自动进入 SSO，后续验证由用户完成。服务器部署与远程交互登录尚未实现。

成功请求更新的 Cookie 会写回同一状态文件，并发保存采用差异合并，避免旧快照覆盖新登录。HTTP 请求不会覆盖浏览器的 localStorage/IndexedDB。导出的状态仅保留 BB、学校 SSO 和相关 DUO 域的数据；网络故障或恢复失败保留现有会话。`login.json` 只记录最近一次恢复结果；遇到人工验证后，一分钟内不重复自动恢复。浏览器保存的 SSO 状态也会受学校自身有效期和验证策略约束。

面板通过 MCP App 提供，设置入口使用 `openai/settings` 扩展；宿主支持时可在插件设置中打开账户连接。首次使用新版需要重新加载插件。浏览器窗口等待最多 15 分钟；密码及验证码只在学校页面输入。

## 命令行用法

```powershell
npm run cli -- courses
npm run cli -- entries CIE6053
npm run cli -- announcements
npm run cli -- announcements CIE6016
npm run cli -- announcement CIE6016 '_18491_1:_114458_1'
npm run cli -- resources CIE6053
npm run cli -- resource CIE6053 '_18488_1:_680004_1' --cached
npm run cli -- todo
npm run cli -- todo CIE6016
npm run cli -- assignment CIE6053 '_18488_1:_680004_1'
npm run cli -- download CIE6053 --wait
npm run cli -- download CIE6053 '_18488_1:_661661_1' --wait
npm run cli -- sync-all --wait
npm run cli -- job
npm run cli -- job '返回的任务ID'
npm run cli -- set-root 'D:\Courses'
npm run cli -- map-course '_18488_1' 'D:\Project\CIE6053\CourseContent'
```

资源 ID 必须从最新清单读取，示例 ID 不代表所有账号。课程代码对应多个学期时使用课程 ID。省略 `--wait` 会启动后台下载并立即返回任务 ID。等待模式有失败或未支持的条目时退出码为 1，可供系统计划任务检测。

也可直接调用独立构建：

```powershell
node D:\Project\BBContentDownload\plugins\cuhksz-blackboard\dist\main.mjs courses
```

## MCP 工具

| 工具 | 用途 |
|---|---|
| `open_connection` | 打开账户连接面板 |
| `auth_status` | 验证会话，必要时通过 HTTP 复用学校 SSO 恢复；区分人工验证和网络故障 |
| `begin_login` / `login_progress` | 发起连接、查询进度；成功后自动保存 |
| `list_courses` | 列出当前可访问课程；可读缓存 |
| `list_course_entries` | 原生课程菜单、老师命名、首页模块及可用读取工具 |
| `list_announcements` | 实时读取一门课或全部课程公告摘要，按时间倒序，支持 offset/limit |
| `get_announcement` | 公告全文、发布者、时间、附件和链接 |
| `list_resources` | 递归扫描 Content；支持父目录筛选及分页 |
| `get_resource` | Content 条目全文、直属子项、原生对象引用；支持已有缓存 |
| `list_todo` | 一门或全部课程原生 DUE/OVERDUE 事件及作业引用 |
| `get_assignment` | 作业说明、系统字段、附件、当前可见提交记录 |
| `configure_downloads` | 设置根目录、课程目录映射 |
| `download_resource` | 下载资源，包含其所有子项 |
| `download_course` | 一门课程增量同步 |
| `download_all_courses` | 全部课程增量同步 |
| `get_download_status` | 查看任务进度、失败项与保存位置 |

`list_resources` 的 `downloaded` 是历史下载记录；是否远端更新、文件是否完整会在实际下载时验证。`refresh=false` 的结果可能过期。分页时读取 `nextOffset`，后续页使用 `refresh=false`。

## 助手如何读取信息

先 `list_courses` 获取课程，再用 `list_course_entries` 查看真实菜单。根据请求调用 `list_resources`、`list_announcements` 或 `list_todo`，然后用对应详情工具读取全文。下载仍使用原来的下载工具。

- Content 和 To Do 中的 `objectRef.id` 使用同一个课程 ID + 原生内容 ID，因此可以指向同一份作业。`get_assignment` 读取其查看页。匹配依据为原生 ID 和相同链接，不根据标题或正文相似度合并。
- `list_resources` 的 `kind` 继续描述原有下载格式，`objectType` 标记识别出的 BB 对象类型，`objectRef` 提供进一步读取方法。已有下载资源 ID、目录和收据保持兼容。
- `get_resource` 返回完整 Content 文字及子项；PDF/ZIP 等文件返回引用，不自动解析文件内部内容。`get_assignment` 的附件 `resourceId` 来自已有 Content 缓存，未索引时为 `null`，可先刷新资源清单；提交文件只列链接。
- 课程菜单中的 `entry_only` 表示已发现入口，其内部页面尚未支持读取。课程模块与菜单保留原生名称，不按老师命名猜测用途。
- To Do 是 BB 的原生事件视图，不覆盖所有作业。`seen` 表示通知是否已读。系统时间来自 DWR 日期，使用 ISO UTC（`Z`）；界面说明以 `+08:00` 显示当地时间。
- 作业详情保留老师全文、系统字段原文和系统截止时间精度。提交记录只覆盖当前显示的尝试，`submission.status=null` 表示页面未提供可确认的状态；不以“上传页面”或 To Do 条目消失推断未提交/已完成。
- 查询包含来源、读取时间、完整性和错误。`complete=false` 时不能以空列表认定没有信息；提交历史的完整性仅限当前页面，不代表已枚举全部尝试。
- 只做结构解析，不做语义任务提取或持久化聚合。公告、课程入口、To Do、作业详情按需读取，不增加缓存、已读记录或历史数据库；继续复用现有登录、配置、课程/Content 清单和下载收据。

To Do 通过 BB 自带的 `NautilusViewService.getViewInfo` 只读 RPC 获取（DWR 使用 POST 作为传输），返回脚本仅按限定语法解码，绝不执行。作业只允许 `mode=view` 的 GET，并在跟随跳转前检查目标；不创建尝试、保存草稿、提交、标记已读或开始测验。

公告查询复用现有登录。全课程最多并发 4 门课，跟随公告列表的分页链接，按课程与公告 ID 去重。`complete=false` 表示读取不完整；各课程分别报告 `complete`、`partial` 或 `failed`，失败不会表示为“没有公告”。详情使用列表返回的公告 ID，保留正文段落和链接。CUHKSZ 页面里的 CST 按中国标准时间 `+08:00` 解析；未知日期保留原文并排在末尾。

公告正文只在本次请求内存中处理，不保存公告缓存、已读记录或历史副本；仅复用已有课程清单和登录数据。附件和外部链接只列出，不自动下载或打开。`announcements [COURSE_ID [OFFSET [LIMIT]]]` 默认每页 50 条，最多 200 条。每次翻页会重新实时读取；期间新增/删除公告可能使列表偏移发生变化。

## 插件安装

项目含本地 marketplace，使用已安装 Codex CLI 的官方命令注册和安装：

```powershell
codex plugin marketplace add D:\Project\BBContentDownload
codex plugin add cuhksz-blackboard@bb-content-local
```

在桌面端新建聊天，或刷新/重启应用，使宿主加载新工具。可在插件列表的 **BB Content Local** 来源下找到 **CUHKSZ Blackboard**。宿主安装的缓存副本由 Codex 管理；源代码仍在本项目。

其他支持 stdio MCP 的客户端可配置：

```json
{
  "mcpServers": {
    "cuhksz-blackboard": {
      "command": "node",
      "args": ["D:/Project/BBContentDownload/plugins/cuhksz-blackboard/dist/main.mjs", "mcp"]
    }
  }
}
```

本地插件不等于云服务；网页端要调用它，需要有连接到本机的执行通道。

## 同步规则与边界

- 适配 CUHKSZ 当前使用的 Blackboard Original 页面，沿课程菜单的内容区和文件夹递归扫描，不进入通知、讨论、成绩、测验执行或提交操作。
- 文件保留服务器提供的原始文件名和扩展名。不同资源同名时追加稳定短 ID，防止互相覆盖。
- 使用 ETag/Last-Modified 条件请求，并验证已有文件校验值。如果服务器未提供版本标识，会重新读取文件并比较 SHA-256；这种情况下节省磁盘重复副本，但不保证节省下载流量。
- 替换前的版本和本地修改保存在课程目录的 `.versions` 下。远端删除不会触发本地删除。
- 文件使用流式下载和临时文件，下载成功后才替换；失败最多重试三次。当前单文件上限为 2 GiB。
- 每门课最多同时处理 4 个资源，网络下载并发进行；目录创建、同目录文件保存和任务进度写入依次执行，避免文件冲突。课程扫描仍按顺序进行，单个大文件不做分段下载。登录失效后停止派发新资源，等待正在执行的项目收尾后退出。
- 老师直接填写的文字保存为带来源的 `.txt`；附件单独保存。原始排版、互动组件、完整网页离线镜像不在首版范围内。
- 外部链接保存为 `.url`。第三方视频、LTI 工具、测试及作业交互入口会明确标注；不自动执行这些入口或宣称已下载其内部内容。
- 课程清单、下载记录和任务结果统一保存在本机运行数据目录，不在课程文件夹生成 `_blackboard-index.json`。任务状态为 `partial` 时需查看 warnings/失败项，不能视作全量完成。
- 下载任务使用本机进程锁；同时发起的第二个任务会失败并提示稍后重试。已完成条目可在后续增量同步中复用。
- 任务结果的 `concurrency` 表示本次使用的资源并发上限。升级后新任务使用新版；已经运行的旧任务继续使用启动时的版本。

## 验证

```powershell
npm run check
npm test
npm run build
node scripts/smoke-connection.mjs
node scripts/smoke-mcp.mjs
node scripts/smoke-announcements.mjs
node scripts/smoke-course-readers.mjs
node --import tsx scripts/smoke-session-recovery.mjs
```

自动测试覆盖资源解析、通知排除、多附件、目录递归、Windows 文件名与路径、重复下载、更新保留版本、本地损坏/缺失恢复、无版本标识、登录页误下载和文件冲突。MCP smoke test 需要有效登录，验证工具发现及真实课程/资源列表。

`npm run check`、`npm test`、`npm run build` 和 `smoke-connection.mjs` 可在没有学校登录态时执行；其中面板 smoke 使用隔离的临时数据目录。其余实站 smoke 按需运行，会访问用户当前课程并可能更新登录态或缓存；不要为了文档或 Git 操作运行它们。

课程读取测试另覆盖 DWR 数据解码与恶意脚本拒绝、作业页面跳转限制、系统字段与正文分离、当前提交记录、原生 ID 对应、下载 ID 兼容、局部失败和无新增查询缓存。`smoke-course-readers.mjs` 使用真实账号做只读验证，不提交或下载文件。

会话测试覆盖 Cookie 轮换写回、跨进程复用、并发恢复合并、中途过期后重试、人工验证节流、网络错误保留状态，以及拒绝未知认证跳转。实站 `smoke-session-recovery.mjs` 仅在内存副本中移除 BB Cookie，保留学校 SSO；验证纯 HTTP 恢复及新请求上下文复用，成功后才保存新会话。
