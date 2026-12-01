# OrbitDesk

<p align="center">
  <img src="web/public/icons/logo-1024.png" alt="OrbitDesk application logo" width="96" />
</p>

<p align="center">
  <strong>Jocelyn 的多端 AI Agent 研发协台</strong><br />
  面向互联网研发效能与个人协同的多端 AI Agent 工作台——把任务交给你的 Dot，跨端持续推进、单手审批、随时接续。
</p>

<p align="center">
  <a href="https://orbitdesk-amber.vercel.app/">在线交互演示</a> ·
  <a href="https://orbitdesk-amber.vercel.app/mobile.html#/team">移动端体验</a> ·
  <a href="https://github.com/k65010825-ship-it/OrbitDesk">GitHub</a> ·
  <a href="DESIGN.md">设计规范</a> ·
  <a href="docs/API.md">API</a> ·
  <a href="docs/ACL-MATRIX.md">权限模型</a> ·
  <a href="SECURITY.md">安全策略</a>
</p>

## 产品定位

OrbitDesk 是 **Jocelyn** 基于 Pi Agent Runtime、Pi Durable 与多端对话优先工作台构建的个人及研发团队 AI Agent 协同平台，复用已有 Goal、受控群聊、工具授权、端侧设备桥接和工作区记忆边界。

- **Dot First 协作模型**：每个 **Dot** 是用户可自由命名的个人助手或专业数字分身（例如默认主协调员可命名为「小轨」，或按场景配置排障、评测、安全门禁、压测与架构分身）；默认协调员通过稳定身份字段识别，不会被界面强制硬编码改名为 `Chief`。
- **对话优先 & 跨端连续**：打开对话入口只读取已有授权会话，不自动提交任务；Web、PWA 与零特权 Electron Desktop 共用业务前端，手机端可随时接管运行中任务（Steer / Queue）并单手完成审批。
- **受控群聊与显式委派**：群聊使用结构化 `@` 提及、调用预算上限与受控 Handoff，清晰呈现服务端任务进度、Call Intent 审批与归档结果。
- **工作页与安全围栏**：工作页集中查看目标（Goal）、例行计划（Routine）与待处理事项；本地文件、桌面窗口、命令和智能家居设备受 Workspace、Host Policy、Capability 与单次参数摘要审批约束。

在线演示站点 <https://orbitdesk-amber.vercel.app/> 为纯静态交互展示页（呈现研发效能、SRE On-Call、评测与发布协同场景）。底层执行与交付的验收边界见 [评估记录](docs/personal-agent/evaluation.md) 和 [云端验收](docs/personal-agent/cloudflare-real-acceptance.md)；界面图片与静态演示不证明真实云端部署或模型能力。

## 架构全景与核心亮点

```text
01 · 多端连续性入口（Multi-Surface Continuity）
Web / PWA / 零特权 Electron 桌面壳 · 手机随时接管与单手审批 · 外部 IM 渠道与 Webhook
                                  │ HTTPS / WebSocket / Channel Adapters + Owner 鉴权
                                  ▼
02 · 持密钥控制面与 Durable 编排（Control Plane: Secrets & Policy）
  Pi Durable 检查点引擎（SQLite + 跨进程单写者锁）
  6-Layer Manifest 能力装配（内容哈希只读清单 + 限流降级）
  Multi-Dot Group 受控群聊调度（结构化协议 + 预算上限 + 等审批让槽）
  Zero-Key Proxy 鉴权边界（HMAC 签名代理 + 实时权限重算 + 参数摘要审批）
                                  │ 零密钥信任边界（云端无明文凭据 · 端侧无公网入站端口）
                                  ▼
03 · 无密钥执行面与端侧桥接（Keyless Execution & Device Plane）
  Host / Docker / Cloud DO 三轨按风险隔离执行
  个人设备出站长轮询节点（白名单 + 单次时效只读授权 + waiting_for_device）
  受控桌面 / 浏览器与智能家居（单资源屏幕租约 · home_* 工具）
                                  │
                                  ▼
04 · 分层记忆治理与非阻塞可观测（Memory Governance & Observability）
  Workspace Memory v2（CAS 并发控制 + 版本绑定）· 启动上下文预算 · OTel / Langfuse 3 秒熔断
```

| 架构模块 | 解决的核心痛点 | 工程设计与保障 |
| --- | --- | --- |
| **Durable 长周期引擎** | 关页、等审批或进程强杀导致进度丢失，盲目重试引发重复外部写入 | 基于 Pi Durable 按会话落盘 SQLite，等审批释放内存、批复原位唤醒；补齐请求摘要防篡改、跨进程单写者锁与运行中 Steer/Queue |
| **零密钥控制面隔离** | 云端执行面 Prompt 注入泄密、角色降权滞后与高危参数篡改 | 持密钥配额的控制面与无密钥执行面彻底分离，经 HMAC 代理并实时重算权限；高危调用加密存参并绑定摘要过审批状态机 |
| **跨端连续与设备桥接** | 笔记本合盖失联、弱网重发、远程操机误触与隐私泄漏 | 云端接续 + 手机快照同步；本机设备通过无入站端口出站长轮询接入；屏幕租约在人类接管时原子暂停并废止旧指令 |
| **能力装配与防污染记忆** | 多源 Skill/MCP 覆盖歧义、跨工作区复用导致上下文污染 | 内置 / 宿主 / 项目 / 托管 / 工作区 / 插件六层固定优先级合并并按哈希只读挂载；Memory v2 采用 CAS 冲突检测与版本绑定授权 |
| **容错与非阻塞观测** | 流式断连后重复副作用、第三方 Trace 超时拖慢主链路 | SSE 完整校验配合四级副作用分级冻结；OTel / Langfuse 采用异步限流与 3 秒熔断，确保追踪异常对主链路零阻塞 |

## 界面与体验

- **在线交互原型**：桌面端访问 [orbitdesk-amber.vercel.app](https://orbitdesk-amber.vercel.app/)，移动端访问 [orbitdesk-amber.vercel.app/mobile.html#/team](https://orbitdesk-amber.vercel.app/mobile.html#/team)（纯静态展示）。
- **设计真相源**：[DESIGN.md](DESIGN.md) 定义了 Web、PWA 与 Electron 的信息架构与界面规范——一个对话栏、一个聊天画布、底部输入区，以及按需展开的工作、审批与上下文面板。

<p align="center">
  <img src="docs/frontend-redesign/opendot/desktop-dark-opendot.png" alt="OrbitDesk desktop conversation in dark mode" width="900" />
</p>

<p align="center">
  <img src="docs/frontend-redesign/opendot/mobile-light-opendot.png" alt="OrbitDesk mobile conversation in light mode" width="260" />
  <img src="docs/frontend-redesign/opendot/mobile-dark-approval.png" alt="OrbitDesk mobile approval sheet" width="260" />
</p>

截图来自隔离 HTTP/SQLite 测试环境；任务推理、触屏与键盘为模拟。完整桌面/手机、明暗主题、群聊、目标、审批与设置截图及回归证据见 [设计落地记录](docs/frontend-redesign/opendot-design-system.md)。

## 品牌与兼容性

项目与应用品牌为 **OrbitDesk**（作者 **Jocelyn**，主仓库 `k65010825-ship-it/OrbitDesk`）。每个 Dot 的头像和名称独立于应用品牌，已有个性化名称与历史名称不会自动覆写，可在 Dot 详情的设置中修改。

为保证现有数据库、容器镜像、桌面用户数据目录和本地开发环境平滑兼容，底层兼容标识继续保留：

- `MINICLAW_*` / `OPENDOT_*` 环境变量与 `miniclaw` 系列 npm 包名 / 工具前缀
- 现有 SQLite 表结构、API 路由、Cookie / 存储键与默认 Docker 镜像标签 `helsome/miniclaw-agent:latest`
- Electron 应用 ID `cc.miniclaw.desktop` 与现有桌面 `userData` 目录（不因显示名称变化而丢失已有本地数据）

详细范围见 [品牌与仓库兼容说明](docs/opendot-brand-compatibility.md)。

## 核心功能

### Agent 与 Workspace

- 用 Agent Profile 保存身份、模型、思考级别、Skills、MCP 与执行策略。
- 每个 Workspace 拥有独立的文件、Session、Memory、渠道绑定和执行边界。
- Home Workspace 与自定义 Agent 分层管理，支持创建、重命名、重建、清空和删除。
- 支持 Host 与 Docker 两种执行方式；需要隔离的任务可以在 Agent Runner 容器中运行。

### Pi Agent Runtime

- 基于 Pi Agent Runtime 提供 prompt、流式输出、工具调用、Session 持久化与恢复。
- 支持 abort、follow-up、原生 compaction 和持久化 JSONL Session。
- 复用已有的 MCP capability handler，并映射为稳定的 `mcp__miniclaw__*` 工具。
- Subagents 通过 Pi extension 与显式的 spawn/stop 生命周期桥接。
- Runtime 不会静默假装拥有缺失能力；尚未接入 Pi 的 Web Search/Web Fetch 能力会保持明确不可用。

### Memory 与上下文

- Memory 按 Workspace 隔离，不在不同工作区之间隐式共享。
- 支持事实、偏好、决策和经验等知识类型，以及搜索、编辑、忘记和版本历史。
- 写入使用 revision 与 compare-and-set（CAS），避免并发编辑覆盖彼此的修改。
- 每条 Memory 可记录来源 Session、来源类型、观察时间和变更历史，便于回溯 provenance。
- Runtime 只注入当前 Workspace 允许使用的记忆，不把平台身份约束当作普通用户记忆。

### Skills、MCP 与 Plugins

- 内置、宿主机、项目、用户、Workspace 和 Plugin 层级的 Skills 统一解析。
- 能力库集中展示 Skills、MCP 与 Plugins 的可用状态、依赖和能力预览。
- Plugin Catalog 支持扫描、导入、版本快照和用户启用配置。
- Agent 运行前会计算有效能力 Manifest，并把 Skills、MCP、Memory、Workspace 与渠道上下文按策略注入。
- 路径穿越、符号链接逃逸、越权 Workspace 与未授权 capability 会在边界层拒绝。

### 智能家居

- Dot 通过统一 `home_*` 工具查询和控制已授权设备，不需要知道底层是米家、Home Assistant 还是其他 Provider。
- 支持工作区授权、设备能力校验、高风险审批、命令幂等、状态回读和操作审计。
- 米家通过内置通用 MIoT Provider 接入，用户只需在智能家居页面扫码；Home Assistant 可直接使用长期访问令牌接入。详见 [`docs/smart-home.md`](docs/smart-home.md)。

### 渠道与自动化

- 支持将消息渠道绑定到指定 Workspace 或 Session，并按用户、群聊、话题和 owner 规则进行 ACL 判断。
- 支持飞书、Telegram、QQ、钉钉、微信、Discord、WhatsApp 等消息入口。
- Scheduler 支持 Cron、固定间隔和一次性任务，提供立即运行、暂停、取消、运行历史和结果投递。
- 后台任务、Subagent 和渠道回复都沿用同一套 Workspace、Session、owner 与权限上下文。

### Electron Desktop

- Electron 只是零特权 Desktop Shell，复用现有 Web Client，不在 Renderer 中承载数据库、文件系统、凭证、Docker 或 shell/process 权限。
- Main Process 负责窗口生命周期、外部链接、菜单和受限 IPC；Preload 只暴露白名单 API。
- 默认提供 macOS arm64 打包配置，并保留 Windows、Linux 目标配置。
- 同一套 Renderer 可以连接本地 Backend，也可以通过 `MINICLAW_SERVER_URL` 连接远程 OrbitDesk 服务。

## 快速开始

### 环境要求

- Node.js 22.19 或更高版本（推荐 Node.js 24 LTS；Pi Durable 存储需要内置 SQLite）
- npm
- GNU Make
- 如果使用容器执行模式，需要 Docker

### 启动 Backend 与 Web Client

```bash
git clone https://github.com/k65010825-ship-it/OrbitDesk.git
cd OrbitDesk

npm install
npm --prefix web install
npm --prefix container/agent-runner install

# 首次安装或依赖更新后构建 Backend、Web 与 Agent Runner
npm run build:all

# 启动生产式本地服务
npm start
```

默认地址：<http://127.0.0.1:3000>

开发模式可以直接启动 Backend 和 Vite Web Client：

```bash
npm run dev:all
```

首次进入时完成管理员初始化和 Provider 配置即可。Provider/渠道接入步骤支持选择“稍后设置”，跳过后仍可进入工作台，之后在设置中补齐模型和渠道配置。

Agent 容器镜像默认使用 `helsome/miniclaw-agent:latest`，可以通过 `MINICLAW_CONTAINER_IMAGE` 或 `CONTAINER_IMAGE` 覆盖。

容器模式要求 Docker 可用且镜像已安装。`make start` / `make dev` 优先使用本地已有镜像；缺失时拉取远程镜像。若出现 `pull access denied`，先确认镜像确实已发布、当前账号有读取权限，或配置可访问的镜像地址。管理员也可以在仓库根目录执行 `docker build --pull -t helsome/miniclaw-agent:latest container` 从当前源码构建。服务启动与镜像构建必须连接同一个 Docker daemon；使用独立 Docker 环境时，给服务和构建命令设置相同的 `DOCKER_HOST`。需要使用本机已有 HTTP(S) 代理时，可通过 `MINICLAW_CONTAINER_PROXY` 指定容器能访问的代理地址；容器里的 `127.0.0.1` 指向容器本身。该默认值只作用于 Container Runner，显式的 Provider / 工作区代理配置优先。

第三方 OpenAI Completions 接口需在 Provider 的自定义环境变量中设置 `MINICLAW_MODEL_API=openai-completions`；默认协议为 `anthropic-messages`。该设置同时用于普通 Dot 对话的 Host / Container Runner。生产容器使用镜像内配套的源码和 Prompt；仅开发时可显式设置 `MINICLAW_CONTAINER_LIVE_SOURCE=true` 挂载本机源码，修改正式 Runner 后应重新构建镜像。

原生群聊由 `MINICLAW_BOT_GROUPS=true` 启用；需要 Bot 执行协作时另设 `MINICLAW_BOT_HANDOFFS=true`。创建入口位于「Dot 和对话 → ＋新建群聊」。Bot 执行仍需群聊管理员在设置中明确授予运行权限与调用预算。

### 启动 Electron Desktop

先启动 Backend 与 Vite：

```bash
npm run dev:all
```

再在另一个终端启动桌面端：

```bash
MINICLAW_RENDERER_URL=http://127.0.0.1:5173 npm run desktop:dev
```

如果直接使用 Backend 提供的构建后页面，可以省略 `MINICLAW_RENDERER_URL`：

```bash
npm run desktop:dev
```

连接远程 Backend 时：

```bash
MINICLAW_SERVER_URL=https://your-orbitdesk.example.com npm run desktop:dev
```

打包命令：

```bash
# 生成未安装目录，适合本地冒烟验证
npm run desktop:package:dir

# 生成当前平台的安装包
npm run desktop:package
```

打包配置位于 [`electron/electron-builder.yml`](electron/electron-builder.yml)，图标资源位于 [`electron/assets`](electron/assets)。正式发布前请为目标平台配置签名与公证。

## 常用命令

| 命令                          | 说明                                                 |
| ----------------------------- | ---------------------------------------------------- |
| `npm run dev:all`             | 启动 Backend 与 Vite Web Client                      |
| `npm run build:all`           | 构建 Backend、Web Client 与 Agent Runner             |
| `npm run typecheck`           | 检查 Backend TypeScript                              |
| `make typecheck`              | 执行 Backend、Web、Agent Runner 的完整类型与文档检查 |
| `npm test -- --run`           | 运行 Vitest 测试                                     |
| `npm run desktop:typecheck`   | 检查 Electron Main/Preload 类型                      |
| `npm run desktop:build`       | 构建 Electron Main/Preload bundle                    |
| `npm run desktop:package:dir` | 构建并生成目录形式的桌面应用                         |
| `npm run desktop:package`     | 构建并打包桌面应用                                   |
| `make backup`                 | 创建运行时数据备份                                   |
| `make restore FILE=...`       | 恢复指定备份                                         |
| `make status`                 | 查看 Backend、日志和 Docker 状态                     |
| `make stop`                   | 停止当前端口上的 OrbitDesk 服务                      |

## 配置入口

| 环境变量                   | 用途                                                | 默认值                          |
| -------------------------- | --------------------------------------------------- | ------------------------------- |
| `MINICLAW_SERVER_URL`      | Electron 要连接的 Backend 地址                      | `http://127.0.0.1:3000`         |
| `MINICLAW_RENDERER_URL`    | Electron 要加载的 Renderer 地址，适合本地 Vite 开发 | 与 Server URL 相同              |
| `MINICLAW_CONTAINER_IMAGE` | Agent Runner 使用的容器镜像                         | `helsome/miniclaw-agent:latest` |
| `CONTAINER_IMAGE`          | 容器镜像的兼容覆盖项                                | 同上                            |
| `WEB_PORT`                 | Makefile 启动 Backend 使用的端口                    | `3000`                          |
| `MINICLAW_DEMO_OPEN`       | 回环地址免登录演示模式，详见 [`DEMO.md`](DEMO.md)   | 关闭                            |
| `PROVIDER_SETUP_SKIPPED`   | 没有系统设置文件时跳过 Provider 引导                | 关闭                            |

不要把 API Key、Session Cookie 或其他凭证写入命令行历史、截图或提交到仓库。远程部署时使用 HTTPS/WSS，并为反向代理、Cookie 和访问控制配置独立的安全边界。

## 执行与安全边界

- Backend 由 Node.js 运行，负责认证、API、WebSocket、队列、调度、渠道连接、Provider、用量和 SQLite 持久化。
- Docker 只隔离 Agent 执行环境，不承载 Desktop UI，也不替代 Backend 的授权层。
- Electron BrowserWindow 使用 `contextIsolation`、关闭 `nodeIntegration` 和 sandbox。
- Renderer 不直接读取文件、数据库或凭据；需要本机能力时只通过受限 Preload IPC 调用。
- 外部链接由 Main Process 校验协议后打开；Renderer 导航限制在允许的 Backend/Renderer origin 内。
- Workspace ACL、owner、用户角色、系统权限和 Host 执行策略在服务端共同判定，不能因为拥有某一层权限就自动越过其他边界。
- Memory、Skills、MCP、Plugins 和 Scheduler 任务都继承用户、Agent、Workspace 与 Session 上下文。

更多权限约束见 [`docs/ACL-MATRIX.md`](docs/ACL-MATRIX.md)，安全问题请参考 [`SECURITY.md`](SECURITY.md)。

## 项目状态

OrbitDesk 当前基于完整源码持续演进。仓库已经包含：

- Pi Agent Runtime 生产执行路径、Pi Durable 检查点与 runtime-neutral contract。
- Web Client 与零特权 Electron Desktop Shell。
- Agent Profile、Workspace、Session、Memory v2、Skills、MCP、Plugins 和 Subagents。
- 多用户认证、ACL、owner 生命周期、调度任务、用量统计、智能家居与多渠道接入。
- Host/Docker 双执行边界，以及 macOS arm64 的 Electron 打包配置。

真实模型调用、Docker 执行、渠道连接和远程部署依赖本地凭证、服务配置与运行环境；没有外部 Provider 时，可以先启动 UI、完成本地初始化，并在设置中稍后补齐配置。

## 路线图

### 近期

- 对齐在线演示站 [OrbitDesk Showcase](https://orbitdesk-amber.vercel.app/) 的视觉 Token（Apple Luminous Glass + 曜橘强调色 `#e84b18`）与同心轨道 Logo 资产。
- 沉淀研发效能与 SRE On-Call 默认角色模板（如「小轨」与多 Dot 协同预设）。
- 补充 Pi Runtime 的 Web Search/Web Fetch 等能力适配，完善渠道 onboarding 与运行监控。

### 长期

- 更完整的跨平台桌面构建、签名和发布验证路径。
- 更丰富的 Agent/Plugin/Provider 扩展模型（含本地网关路由观测）。
- 可视化的运行轨迹、架构状态机导览、证据链与成本分析。

## 文档

- [`docs/API.md`](docs/API.md) — HTTP API、认证和主要资源接口
- [`docs/ACL-MATRIX.md`](docs/ACL-MATRIX.md) — 用户、Workspace、Channel、Host 与任务权限矩阵
- [`docs/workspace-memory-v2.md`](docs/workspace-memory-v2.md) — Workspace Memory 的数据模型、版本与交互边界
- [`docs/runtime-migration.md`](docs/runtime-migration.md) — 从旧运行时到 Pi Agent Runtime 的迁移记录
- [`docs/personal-agent/architecture.md`](docs/personal-agent/architecture.md) — Personal Agent 架构现状与迁移边界
- [`docs/personal-agent/goals-and-tasks.md`](docs/personal-agent/goals-and-tasks.md) — 可选 Goal 任务入口、现有 Scheduler 集成与运行预算（`MINICLAW_PERSONAL_GOALS=true`）
- [`docs/personal-agent/evaluation.md`](docs/personal-agent/evaluation.md) — 可复现的验证证据与未验证事项
- [`docs/PROMPT-SKILL-RUNTIME-TEST-PLAN.md`](docs/PROMPT-SKILL-RUNTIME-TEST-PLAN.md) — Prompt、Skill、Runtime 与 Agent Builder 验证计划
- [`docs/opendot-brand-compatibility.md`](docs/opendot-brand-compatibility.md) — OrbitDesk 品牌与历史兼容标识说明
- [`docs/miniclaw-migration-cleanup.md`](docs/miniclaw-migration-cleanup.md) — 历史品牌和运行时命名迁移记录
- [`SECURITY.md`](SECURITY.md) — 安全问题报告与处理策略

## 参与贡献

欢迎提交 Issue 与 Pull Request。提交前建议运行：

```bash
make typecheck
npm test -- --run
npm run build:all
npm run desktop:typecheck
npm run desktop:build
```

如果改动了 UI、桌面窗口或交互流程，请附上截图或简短的视觉 QA 说明。新增桌面能力优先放在 Main/Preload，并保持 Renderer 不接触 SQLite、filesystem、credentials、Docker 和 shell/process。

## 致谢与 License

OrbitDesk 承接并演化自 [OpenDot / Miniclaw](https://github.com/helsome/OpenDot)，并受到 [Happy](https://github.com/slopus/happy)、[OpenClaw](https://github.com/openclaw/openclaw) 与 Pi Agent Runtime 生态的启发。

OrbitDesk 使用 MIT License，详见 [`LICENSE`](LICENSE)。
