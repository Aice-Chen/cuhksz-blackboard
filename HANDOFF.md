# CUHKSZ BlackBoard Bridge 工程交接与架构记录

更新日期：2026-12-27（Asia/Singapore，UTC+08:00）。

## 1. 当前版本与基线范围

- 应用仓库：`https://github.com/Aice-Chen/cuhksz-blackboard-bridge`。
- 本机开发目录：`E:\Project\Dev\BBContentDownload`。
- 当前版本：**`0.2.3`（本地 stdio MCP / CLI / 账户面板 + 远程无状态 Streamable HTTP MCP / GitHub Owner OAuth 2.1 / 会话安全推送与多阶段容器构建）**。
- 演进关系：在 `v0.1.8` 本地插件基线上，完成了纯 Node 原生 HTTP 会话栈替换、只读信息通道扩展（成绩单、日历、远程文件按需解析、富文本与课程元数据增强）、双模 MCP 工具隔离、OAuth 2.1 认证网关及容器化打包，同时保持既有资源 ID、本地下载目录与下载收据格式兼容。
- 职责边界：本仓库管理应用源码、单元与协议集成测试、插件与服务端构建脚本及 `Dockerfile`；VPS 编排配置（Compose、Caddy、密钥模板、备份排除项与上线流程）统一由 [Aice-Chen/Server-ops](https://github.com/Aice-Chen/Server-ops) 管理。

## 2. 代码地图（`0.2.3`）

| 文件 | 职责与关键约束 |
|---|---|
| `src/mcp.ts` | 双模 MCP 服务工厂 `createMcpServer({ mode })` 与 stdio `serve()`；`server` 模式精确暴露 12 个只读工具并剔除宿主机路径，普通工具仅返回单份文本块，图片提取返回原生 MCP `image` 内容块 |
| `src/server.ts` | 无状态 Streamable HTTP MCP 服务（`/mcp`）、`/health` 只读目录可用性探针、双路径 RFC 9728 资源元数据、`POST /admin/session` 隔离验证会话写入及可选 `HC_BB_SESSION_URL` 三态心跳 |
| `src/oauth.ts` | `OwnerGitHubOAuthProvider`：OAuth 2.1 PKCE（`S256`）、RFC 7591 动态客户端注册（`client_secret` 不过期，孤儿客户端淘汰）、GitHub `id` + `login` 双重白名单、默认 JWT `aud` 绑定及 AES-256-GCM 加密持久化 |
| `src/push-session.ts` | 本机到远程服务端的会话推送模块（仅允许 `https:` 或 `127.0.0.1` / `localhost` 环回 `http:`，禁止跟随重定向） |
| `src/cli.ts` | 统一命令行入口，覆盖本地查询、按需文件读取（`read-file`）、成绩（`grades`）、日历（`calendar`）、会话推送（`push-session`）、本地下载、stdio `mcp` 与 `serve-http` |
| `src/http.ts` | 基于 Node 22 原生 `fetch` 的 `CookieJar` 与 `CookieJarHttpClient`（RFC 6265 域/路径匹配、逐跳 `Set-Cookie` 捕获、跨源敏感头剥离、文件 `HEAD`/`Range` 探测与流式传输），日常查询与恢复无需 Playwright |
| `src/store.ts` | 运行目录解析、原子 JSON 写入、`(pid, bootId)` 复合锁、启动残留清理、`BB_ALLOWED_DOWNLOAD_ROOTS` 路径边界校验及 `STORAGE_ENCRYPTION_SECRET` AES-256-GCM 会话加解密 |
| `src/session.ts` / `src/auth.ts` | 会话校验、并发差异合并保存、纯 HTTP 学校 ADFS SSO 静默恢复、三态健康度（`healthy` / `degraded_upstream` / `reauth_required`）；Playwright 仅在本地 `loginWorker` 交互登录时延迟加载 |
| `src/blackboard.ts` / `src/api.ts` | Blackboard HTTP 会话封装、门户 HTML + `refreshAjaxModule` 纯 HTTP 课程发现、5 分钟课程缓存复用、Content 扫描与探测元数据装配 |
| `src/parse.ts` / `src/native.ts` | 课程学期（含 CUHKSZ 四位学期码如 `2610`）/教师/角色/开放状态解析、消除 `:link` 重复节点的单节点 Content 建模、富文本表格/列表缩进保留及 VeriGuide/Zoom/Panopto LTI 识别 |
| `src/announcements.ts` / `src/announcement-parser.ts` | 实时公告列表、复合 ID 自动推断课程、单条命中提前停止翻页及托管附件签名 `attachmentRef` 签发 |
| `src/course-readers.ts` / `src/course-parser.ts` / `src/dwr.ts` | 课程原生菜单（含 `My Grades`、`Calendar`、`Tools` 二级提示）、DWR AST 安全解码与 To Do 分页排序、作业评分/评语/Rubric/多次提交历史及 `attachmentRef` |
| `src/grades.ts` | `My Grades` HTML 解析与可选 REST 成绩册列元数据合并，按原生 `contentId` 构造 `objectRef` |
| `src/calendar.ts` | Blackboard 原生 JSON 日历查询（时间跨度校验、冷启动课程映射、按课程筛选与时间升序分页） |
| `src/file-reader.ts` / `src/remote-files.ts` | 内存文档与多模态解析器（PDF、PPTX、DOCX、XLSX、IPYNB、ZIP、多编码文本、图片）及远程流式按需提取通道（同源白名单、逐跳重定向预检、大小上限拦截、200 MiB 有界 LRU `ephemeral-cache`、基于 `attachment-secret.json` 跨进程持久化的 HMAC 签名 `attachmentRef`） |
| `src/download.ts` / `src/jobs.ts` | 本地流式增量下载、`.versions` 历史归档、单文件缓存命中免重扫（文件夹目标与异常缓存保持实时重扫）、进程内队列/信号取消与最近 5 条结束任务保留 |
| `scripts/bundle.mjs` / `Dockerfile` | 双目标构建脚本（本地完整插件 + 无 Playwright 的 `build/server/server.mjs`）及 `node:22-bookworm-slim` 非 root（`10001:10001`）多阶段镜像定义 |
| `.github/workflows/release.yml` / `scripts/smoke-container.mjs` | GitHub Actions 离线测试构建工作流与 `v*` 标签 GHCR 镜像发布流程（固定 Action commit SHA，推送前执行只读硬化容器运行态 `/health`、匿名 `/mcp` `401` 与 OAuth 元数据验收） |
| `tests/` | 10 个自动化测试套件（含 `http-store`、`file-reader`、`channel-readers`、`oauth-server`、`mcp-tools` 等离线端到端回归） |

## 3. `vps-us` 跨 IP 会话续期隔离实测记录（2026-12-26）

以下为 2026-12-26 在 `vps-us`（Ubuntu 24.04，美国出口 IP）执行的隔离只读实测快照，仅记录已验证的协议行为，不含任何凭据或 Cookie 值：

1. **输入状态与隔离条件**：
   - 选取本机保存已满 18.5 小时的 `storage-state.json`，经 `relevantState()` 过滤无关站点后共 12 枚 Cookie（`sts.cuhk.edu.cn` 5 枚，含持久化 `MSISAuth` / `MSISAuth1`；`bb.cuhk.edu.cn` 7 枚短期会话 Cookie）。
   - 通过 SSH 标准输入写入远端权限受限的临时目录 `/tmp/bb-verify`（目录 `0700`、文件 `0600`），使用一次性只读挂载的 `node:22-bookworm-slim` 非 root 容器执行只读请求；测试退出后立即删除 `/tmp/bb-verify` 并校验目录不存在，未修改 `/srv/ops`，也未提前创建 `/srv/data/blackboard`。
2. **跨国 IP 纯 HTTP ADFS 静默恢复结论**：
   - 原 18.5 小时前的 Blackboard 短期会话已自然过期（访问门户 `tabAction` 返回 `HTTP 302 -> /webapps/login/`）。
   - 在内存副本中移除过期的 `bb.cuhk.edu.cn` `JSESSIONID` 与 `s_session_id`、保留 `sts.cuhk.edu.cn` SSO Cookie 后，按 `session.ts` 白名单逐跳执行纯 HTTP 恢复：从 BB 登录页提取 `sts.cuhk.edu.cn/adfs/oauth2/authorize` 字面量 -> ADFS 返回 `HTTP 302` 签发新 `MSISAuth` 并跳转 BB `authValidate/getCode` -> `defaultTab` -> `tabAction`（检测到同源 `action=logout`，二次校验 `authenticated: true`），全程未触发密码或 DUO MFA 交互。
   - 恢复后的会话在 `vps-us` 上连续调用门户 `refreshAjaxModule` 课程列表、`My Grades` 页面与 `Calendar` JSON 接口均返回 `HTTP 200`，完整解析出当前账号下的 5 门课程、成绩项与日程事件。
3. **双端并存验证**：
   - `vps-us` 完成静默续期后，回到仍持有 18.5 小时前旧快照的 Windows 本机执行 `status` 与 `courses`，本机同样通过纯 HTTP ADFS 流程完成静默恢复（`outcome: "restored", method: "http"`），确认服务端与本机并存使用不会使另一端的学校 SSO 状态失效。

## 4. 双模 MCP 工具架构与服务端契约

### 4.1 双模工具注册边界

`src/mcp.ts` 根据 `options.mode`（缺省读取 `BB_RUNTIME_MODE === 'server' ? 'server' : 'local'`）装配工具：

- **12 个跨环境通用只读工具（双模均注册）**：`auth_status`、`list_courses`、`list_course_entries`、`list_announcements`、`get_announcement`、`list_resources`、`get_resource`、`read_file_content`、`list_todo`、`get_assignment`、`list_grades`、`list_calendar`。
  - `server` 模式下，`auth_status` 剔除 `dataDirectory` 并返回面向 `push-session` 的状态说明；`list_resources` 与 `get_resource` 剔除 `localFile` 字段，避免暴露容器或宿主机文件系统路径。
  - `read_file_content` 提取图片（`format: 'image'`）时，从 JSON 文本块中剥离 `base64` 字段并在同一响应中追加原生 MCP `{ type: 'image', data, mimeType }` 内容块，避免长 Base64 字符串占用文本上下文。
  - 普通工具不附加重复的 `structuredContent`；仅本地宿主设置工具（`settings_read`、`settings_update`）按 `outputSchema` 规范返回 `structuredContent`。
  - 早期兼容过渡工具 `finish_login` 与 CLI `finish-login` 已移除。
- **10 个本地专属工具（仅 `local` 模式注册）**：`open_connection`（及 `ui://cuhksz-blackboard/connection-v1` 面板资源）、`settings_read`、`settings_update`、`begin_login`、`login_progress`、`configure_downloads`、`download_resource`、`download_course`、`download_all_courses`（默认 `only_available=true`）、`get_download_status`。

### 4.2 远程 OAuth 2.1、会话推送与健康检查契约

1. **客户端 OAuth 发现与动态注册兼容（ChatGPT / Claude / Alma）**：
   - 同时挂载 `GET /.well-known/oauth-authorization-server`、`GET /.well-known/oauth-protected-resource/mcp` 与根路径 `GET /.well-known/oauth-protected-resource`（均带 CORS 响应头）；未授权 `POST /mcp` 返回 `HTTP 401` 及包含 `resource_metadata` 的 `WWW-Authenticate` 响应头。
   - `POST /register` 显式设置 `clientSecretExpirySeconds: 0`（关闭 SDK 默认 30 天密钥过期），支持 `none`、`client_secret_post` 与 `client_secret_basic`。`redirect_uris` 允许 `https:` 地址以及主机名为 `127.0.0.1` 或 `localhost` 的环回 `http:` 地址（兼容通过本机 SSH 隧道 `http://127.0.0.1:23002` 回调的 Alma 客户端），拒绝非环回明文 `http:` 地址。
2. **GitHub 上游双重身份白名单与加密持久化**：
   - `GET /auth/callback` 仅在内存单次使用临时 GitHub Access Token 读取 `https://api.github.com/user`，同时校验数字 `id`（`ALLOWED_GITHUB_ID`，默认 `271051905`）与 `login`（`ALLOWED_GITHUB_LOGIN`，默认 `aice-chen`）。
   - 客户端缺省未传 RFC 8707 `resource` 参数时，签发的 HS256 JWT 默认绑定 `aud: "<BASE_URL>/mcp"`。DCR 客户端表与刷新令牌（含 30 秒并发刷新宽限期）均经 `STORAGE_ENCRYPTION_SECRET` AES-256-GCM 加密落盘于 `${BB_SYNC_HOME}/oauth/`，容器重建后客户端无需重新授权。
3. **无状态 `/mcp`、只读 `/health` 与受控会话推送**：
   - `POST /mcp` 每次请求实例化独立无状态 `StreamableHTTPServerTransport({ sessionIdGenerator: undefined })`；`GET /mcp` 与 `DELETE /mcp` 返回 `HTTP 405`。
   - `GET /health` 仅通过 `fs.access(R_OK | W_OK)` 检查运行数据目录可读写性，不执行磁盘写入，也不向学校服务器发起请求。可选定时任务（`HC_BB_SESSION_URL`）仅在 `healthy` 时上报正常、在 `reauth_required` 时上报 `/fail`，遇到学校网络抖动（`degraded_upstream`）保持静默以防误报。
   - `POST /admin/session`（及 `GET /admin/session/status`）接受 `SESSION_PUSH_TOKEN`（常量时间 HMAC 比对）或有效 Owner OAuth Bearer JWT；新会话必须在隔离内存中通过学校实测验证（或 HTTP SSO 恢复验证）后才会加密替换现有 `storage-state.json`。

## 5. 容器镜像与 `Server-ops` 部署衔接要点

参照 2026-12-26 对 `Server-ops` 与 `blackboard.aicechen.date` 的核查记录（`blackboard.aicechen.date` DNS 已解析至 `vps-us` 公网地址），后续在 `Server-ops` 上线时遵循以下规范：

1. **镜像构建与分发**：
   - `Dockerfile` 使用固定摘要的 `node:22-bookworm-slim` 多阶段构建，仅将编译后的 `build/server/server.mjs` 复制入运行镜像，以 `10001:10001`（`mcp`）非 root 用户运行。
   - `.github/workflows/release.yml` 在每次提交与 Pull Request 时执行离线 `check`、`test`、`build` 与 `smoke-connection.mjs`；推送 `v*` 标签时通过固定 commit SHA 的 Buildx Action 构建 `linux/amd64` 镜像，先由 `scripts/smoke-container.mjs` 在只读根文件系统、丢弃全部 Linux Capabilities 的硬化容器内完成 `/health`（`200 ok`）、匿名 `/mcp`（`401` 含 `resource_metadata`）与三处 OAuth 元数据端点（`200`）验收，通过后再推送至 `ghcr.io/aice-chen/cuhksz-blackboard-bridge:<tag>`。
   - 遵循 `Server-ops/scripts/deploy.sh` 只拉取远程镜像（不现场编译源码）的约定，在 `Server-ops` 的 `compose.yaml` 中固定 `版本@sha256:摘要`。本代码仓与 GHCR 镜像包 `ghcr.io/aice-chen/cuhksz-blackboard-bridge` 均为公开（镜像内不含任何密钥或个人数据），服务器可直接匿名拉取。
2. **目录权限隔离与备份排除**：
   - `deploy.sh` 每次执行会将 `/srv/data/blackboard` 顶层目录设为 `0755`。为确保加密会话与 OAuth 状态目录保持 `0700`（属主 `10001:10001`），`compose.yaml` 挂载 `/srv/data/blackboard:/data` 时应设置 `BB_SYNC_HOME=/data/state`，并将 `/srv/data/blackboard/state/ephemeral-cache` 列入 `Server-ops/scripts/backup-excludes.txt`。
3. **分步门控（防每日体检误告警）**：
   - `Server-ops/scripts/check.sh` 以 `[ -d "/srv/data/$svc" ]` 判定服务是否已正式启用。首次运行 `sudo /srv/ops/scripts/deploy.sh blackboard` 会在创建 `/srv/data/blackboard` 之前自动生成 `/srv/secrets/blackboard.env`（含随机生成的 `JWT_SIGNING_KEY`、`STORAGE_ENCRYPTION_SECRET`、`SESSION_PUSH_TOKEN`）并以 `exit 3` 提示填写 `GITHUB_CLIENT_ID` 与 `GITHUB_CLIENT_SECRET`。在用户填妥 GitHub OAuth 凭据前，切勿手动创建 `/srv/data/blackboard` 或执行 `deploy.sh --all`。

## 6. `0.2.3` 验证记录

在本机隔离环境（临时 `BB_SYNC_HOME`，未触碰 `%LOCALAPPDATA%\CUHKSZBlackboardSync` 用户真实数据）下执行并通过以下全部验证：

```powershell
npm run check
npm test
npm run build
node scripts/smoke-connection.mjs
```

| 验证项 | 覆盖内容与结果 |
|---|---|
| `npm run check` | TypeScript 全仓严格类型检查通过 |
| `npm test` | 55 项通过，0 失败，0 跳过（覆盖原生 HTTP CookieJar、加密存储与复合锁、多格式文件解析与 ZipBomb/XXE 防护、成绩/日历/远程文件通道、OAuth 2.1 DCR/PKCE/白名单/重启保持、双模 MCP 12/22 工具暴露边界、宿主机路径剥离、PNG 多模态 `image` 块与独立 `build/server/server.mjs` HTTP `/mcp` 端到端调用） |
| `npm run build` | 成功构建 `plugins/cuhksz-blackboard/dist/` 本地自包含插件与 `build/server/server.mjs` 轻量服务端包 |
| `node scripts/smoke-connection.mjs` | 离线 stdio MCP 面板、设置扩展与连接状态工具验证通过，服务端版本号 `0.2.3` |
| 2026-12-27 远端容器上线快照 | `v0.2.3` 公开镜像（`sha256:68a2ba7381a351bf28e91a67f08f487d73e58c2ac1c2e397e3bcad7838b510d4`）已在 `Server-ops` 完成定向部署验收（实测内存约 `70.5 MiB`）：公网 HTTPS `/health`（`200 ok`）、匿名 `/mcp`（`401` 含 `resource_metadata`）、三处 `.well-known` OAuth 2.1 元数据（`200`）、动态客户端注册 `/authorize` 跳转 GitHub（`302`）、学校会话隔离验证加密落盘（`storage-state.json` AES-256-GCM）及容器重启后会话保持（与本机登录态并存）均验证通过；部署台账与后续运维以 `Aice-Chen/Server-ops` 为准 |
