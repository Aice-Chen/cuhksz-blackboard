# CUHKSZ Blackboard 交接

更新日期：2026-11-11（Asia/Singapore，UTC+08:00）。

## 1. 接手范围

- 用户已同意：建立本地 Git、推送独立私有 GitHub 仓库、补齐交接资料，交给 Claude 继续。
- 应用仓库：`https://github.com/Aice-Chen/cuhksz-blackboard`。
- 当前本机目录：`D:\Project\BBContentDownload`。
- 当前可用版本：**0.1.8，本地 stdio MCP + CLI + 账户面板**。
- Git 基线标签：`v0.1.8`，对应现有功能和本次交接文档。
- 交接准备不改变业务代码、已安装插件、登录态、课件或 VPS 配置。
- 下一阶段是保持本地兼容的服务器适配。尚未实现 HTTP MCP、对外 OAuth、Docker 构建、VPS 部署或远程交互登录。
- 用户希望云端随时查询、以后能够定时运行，并能供不同 agent 使用。具体定时频率及服务器课件同步方式尚未决定，不创建计划任务或部署 Syncthing。

## 2. 已确定的产品设计

让 agent 按 BB 原生结构发现和读取课程信息，包括课程菜单、Content、公告、To Do、作业详情；按用户指定的资源或课程增量下载 Content。

老师的信息组织不同，因此仅做结构解析，不做语义识别、聚合或推断任务数据库。Content 和 To Do 可以指向同一作业；依据原生课程/内容 ID 和相同链接关联，不依据标题。系统字段与正文分开，保留来源、读取时间、完整性和未知状态。

长期约束及只读边界见 AGENTS.md；工具用法见 README。无需先重写解析器或更换存储技术。

## 3. 代码地图

| 文件 | 职责与注意事项 |
|---|---|
| `src/cli.ts` | CLI 入口；`mcp`、`_login`、`_worker` 也从这里启动 |
| `src/mcp.ts` | 工具注册、账户 UI 资源、stdio 连接目前在同一个 `serve()` 中 |
| `src/api.ts` | 课程/资源 API、下载状态装配、路径配置 |
| `src/blackboard.ts` | HTTP 会话、课程/Content 读取、登录恢复后重试；课程列表仍有 headless 浏览器回退 |
| `src/session.ts` | 会话验证、Cookie 持久化与并发合并、严格限制的 HTTP SSO 恢复 |
| `src/auth.ts` | 连接状态、启动交互登录、持久 Edge profile、登录进度 |
| `src/parse.ts` / `native.ts` | Content 解析、原生对象引用与安全查看地址 |
| `src/announcements.ts` / `announcement-parser.ts` | 实时公告列表、分页、全文 |
| `src/course-readers.ts` / `course-parser.ts` / `dwr.ts` | 菜单、To Do、作业详情，安全解析 DWR AST |
| `src/download.ts` | 流式下载、校验、路径限制、旧版本保留、收据 |
| `src/jobs.ts` / `processes.ts` | 下载任务、4 并发、后台子进程、历史保留 |
| `src/store.ts` / `concurrency.ts` / `maintenance.ts` | 数据路径、原子 JSON 写入、PID 文件锁、串行协调、有限清理 |
| `src/ui/connection.*` | 账户连接面板 |
| `scripts/bundle.mjs` | 构建到插件 `dist/`，复制 Playwright 依赖 |
| `tests/` | Node test runner + tsx，本地 HTTP fixture，无学校凭据依赖 |
| `.agents/plugins/marketplace.json` / `plugins/cuhksz-blackboard/` | 本地 marketplace、manifest、MCP 配置和使用 skill |

## 4. 0.1.8 的登录恢复

此前两个问题已修复：普通请求更新的 Cookie 没有写回；BB 过期后没有尝试复用仍有效的学校 SSO。

当前恢复顺序：

1. 请求发现 BB 登录失效，取得跨进程 `login.lock`，重新读最新持久化状态。
2. 如果别的进程已恢复，复用它的新状态。
3. 必要时仅在内存副本移除 BB 的会话 Cookie，保留学校 SSO。
4. 从实际 BB 登录页解析受限制的 `location.href` 字面量，进入 `sts.cuhk.edu.cn/adfs/oauth2/authorize`。
5. 仅跟随允许的学校 OAuth、BB 回调及门户路径，验证真实登录标记。
6. 保存新状态，原读取重试一次；新 Cookie 不被旧请求快照覆盖。

这个恢复过程只用 HTTP。首次登录、SSO 本身失效或学校要求密码/MFA 时，需要用户交互。自动恢复不会填凭据或批准 MFA；人工验证失败后节流一分钟；没有定时保活。

关键保护：Cookie 轮换写回、旧会话防覆盖、保留浏览器 localStorage/IndexedDB、过滤无关域、网络故障保留状态、严格跳转限制、避免日志输出 Cookie/code。不能为了服务器适配删掉这些保护。

**整个程序还不是完全无浏览器**：交互登录及课程列表的 headless 回退仍依赖 Playwright 浏览器。服务端无需常驻浏览器是目标，需要实测 HTTP 课程读取覆盖率。

## 5. 数据归属

当前默认数据目录为 `%LOCALAPPDATA%\CUHKSZBlackboardSync`；本机实际位置为 `C:\Users\27964\AppData\Local\CUHKSZBlackboardSync`。`BB_SYNC_HOME` 可以覆盖，Linux 未设置时回退到用户目录下的 `.local/share/CUHKSZBlackboardSync`。

| 数据 | 当前管理方式 |
|---|---|
| `config.json` | base URL、下载根目录、课程路径映射、浏览器 channel |
| `storage-state.json` / `browser-profile/` | 敏感的学校会话及浏览器状态，不进入 Git |
| `login.json` | 最近登录进度与最近一次恢复结果，不存历史数据库 |
| `courses.json` / `catalogs/` | 课程和 Content 缓存，覆盖更新 |
| `receipts/` | 资源 ID、目标文件、哈希、HTTP validators 等增量依据 |
| `jobs/` | 最近 5 个结束任务及未结束任务；任务中带本机 PID |
| `logs/` | 最近一次 worker/login 日志 |
| `*.lock` | 同一实例的临时进程锁，正常结束释放 |
| 用户课程目录 | 课件和 `.versions`，不放插件索引 JSON |

实际课件目录以用户 `config.json` 为准；不要因 README 示例重新配置。`receipts` 的键包含目标根目录及资源 ID，不能把一台机器的下载记录当成另一台已存在的文件。

服务器建议：一个实例使用 `/srv/data/blackboard/`，容器内设置 `BB_SYNC_HOME`；下载目录单独配置且限定在挂载范围；学校会话保存为服务用户可写的受限文件。OAuth 等静态密钥遵循 Server-ops 的 `/srv/secrets/<服务>.env`。动态 Cookie 文件的位置和权限需要在该服务运维文档中明确，不能误当普通缓存。

Windows 与服务器共享格式，但分别维护配置、收据、任务与会话更新。不要自动同步整个数据目录。现有 JSON + 原子写入可以作为单实例起点；不计划多副本共享写入。

## 6. VPS 观测与运维边界

唯一运维依据：[Aice-Chen/Server-ops](https://github.com/Aice-Chen/Server-ops)。先读其最新 AGENTS.md、README、`runbooks/add-service.md` 和 `runbooks/update-service.md`。不要把下面的历史快照当成当前状态。

2026-11-11 17:41（UTC+08:00）通过 `ssh vps-us` 只读检查：

- Ubuntu 24.04；可用内存约 3.3 GiB，磁盘剩余约 49 GB，swap 未使用。
- 唯一运行容器为 Caddy；健康域名返回 HTTP 200。
- 存在两份当日备份快照；备份和体检 timer 均 enabled/active，首次自动触发安排在次日。
- VPS 到 BB 根页、学校 SSO authorize 地址均返回 HTTP 200。这只证明连通性，不证明已登录。
- 尚未传递本机 Cookie，也未验证美国 VPS 是否接受现有学校 SSO。
- Syncthing 暂缓，业务 MCP 尚未上线。

注意：GitHub 连接器曾对私有 Server-ops 返回 404，本机已登录的 `gh` 可读取。服务器密钥不能读出或打印。具体 SSH、DNS、备份及权限以 Server-ops 为准。

已发现的运维改进点，尚未修改：

- `deploy.sh --all` 会部署有 Compose 的暂缓服务，应定向部署，或另行增加启用清单。
- 体检只检查容器运行状态；BB 需要区分服务存活、学校网络故障、需要重新登录，不能只凭 `/health` 200 宣称业务可用。

## 7. 下一阶段建议顺序

### A. 先验证登录可迁移性

读取 Server-ops 当前规则，设计隔离的 VPS 验证方式。涉及学校 Cookie 的安全传输、目录写入与替换要明确执行范围，不能把本次源码交接视为已经完成或已经无条件授权的登录态迁移。用户在自己的浏览器完成需要的认证。

验收：VPS 真实读取课程列表；BB 会话失效而 SSO 仍有效时，HTTP 恢复成功；需要人工验证时明确报告且保留可用状态。若跨 IP 会话被拒绝，记录实际响应并调整连接设计，不预先承诺无需交互。

### B. 做边界明确的重构

- 保留解析、读取、下载与 SSO 核心；维持一个项目。
- 将 MCP 工具注册与 transport 启动分离，本地继续 stdio，服务器增加 Streamable HTTP。
- 环境配置显式提供状态目录、允许的下载根、运行模式及浏览器能力，服务器端不接受任意主机路径写入。
- 区分本地弹窗登录和服务器连接流程；服务器工具/面板不要返回“已打开本机窗口”等错误指引。
- 将任务运行策略与 CLI 入口解耦，补齐容器 SIGTERM、重启后任务状态、临时文件和锁的恢复。现有 PID 锁在容器 PID 重用/重启情形未验证；当前锁还不足以支持多实例共享写入。
- 日志适配容器标准输出，继续避免凭据日志；保持本地日志与数据兼容。
- 增加 Windows/Linux 验证及相关回归。无需把所有文件一次性搬进复杂分层目录。

### C. 补齐对外服务与部署

- 预期子域名可用 `blackboard.aicechen.date`，最终以 Server-ops 配置为准。
- Agent 到 MCP 使用符合 MCP 的 OAuth，按 Server-ops 规则仅允许 GitHub 用户 `Aice-Chen`；它与学校 SSO 是两套认证。
- 认证方案需验证目标客户端兼容性，不把普通网页登录代理或 GitHub Token 直接当作完整 MCP OAuth。
- 本仓库提供容器构建与版本化镜像；Server-ops 提交 Compose、Caddy、配置模板、数据/备份说明、验收步骤。
- 镜像固定版本；内存限额按实测设置，批量任务限制 CPU；仅 Caddy 对外发布服务端口。
- 先单实例部署，完成未授权拒绝、授权读取、服务重启、会话恢复、本地回归和备份范围验收。
- 定时运行、服务器下载目录、与 Windows 同步材料属于后续明确选择，不自行安装同步服务。

## 8. 验证记录

### 交接时的验证（2026-11-11）

在 Windows 本机完成：

| 命令 | 结果 |
|---|---|
| `npm run check` | 通过 |
| `npm test` | 23 项通过，0 失败，0 跳过 |
| `npm run build` | 通过，生成 0.1.8 插件 |
| `node scripts/smoke-connection.mjs` | 通过：设置、UI 资源及连接工具，版本 0.1.8 |

本次没有使用学校真实登录态运行实站 smoke；没有执行服务器适配或部署。提交范围只含源码、依赖锁文件、测试、插件配置和文档。

### 之前的实站验证（0.1.8 开发阶段）

历史记录：5 门课程的菜单、Content、To Do、作业详情和公告读取通过；HTTP SSO 恢复及新请求上下文复用通过。该结果不是当前学校登录状态的保证，本次交接不重复触发学校登录或下载。

### 接手后复现

```powershell
npm ci
npm run check
npm test
npm run build
node scripts/smoke-connection.mjs
```

`smoke-connection.mjs` 使用隔离临时目录，验证 MCP 面板、设置和未连接状态，不需要学校账号。其他实站脚本的前提和副作用见 README；先看脚本再运行。

构建产物、依赖和运行数据都不在仓库中；克隆后要先 `npm ci`、`npm run build` 才能安装插件。当前没有 Linux 验证或 CI 结果，不声称已支持生产服务器。

## 9. 给 Claude 的首条任务

> 阅读 AGENTS.md、README.md 和 HANDOFF.md，并读取 Aice-Chen/Server-ops 的当前规则。以现有 0.1.8 为兼容基线，先核对测试和最小的 Windows/VPS 适配方案，说明数据目录、登录、任务生命周期和 MCP 入口的改动。保留已有资源 ID、下载记录和本地功能。先安排 VPS 上的 SSO 恢复与课程读取验证，再实施适配；涉及凭据迁移、服务器写入和上线时遵守 Server-ops 的授权与部署流程。不要在此阶段创建定时任务或部署 Syncthing。
