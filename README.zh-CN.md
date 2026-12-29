# AGY Codex Worker (`codex-desktop-worker`)

[English](README.md) | 简体中文

**在 Antigravity (AGY) 中统一编排多个运行中的本地 Codex Desktop 会话**——为每个关注的 Codex 线程配对一位 1:1 并发运行的 **Gemini 幕僚长（Gemini Desk）**，内置可交互的 **MCP App** 侧边栏/全屏控制台、行内**批准并发送（Approve & Send）确认单**、任务完成自动总结，且服务端零运行时依赖。

> **非官方开源项目**：本项目与 OpenAI 或 Google 无任何隶属、背书或官方支持关系，也不包含或分发 Codex Desktop、Antigravity 客户端、模型或任何账号凭据。详见 [NOTICE.md](NOTICE.md)。

---

## 为什么要做这个插件

当你同时在 **Codex Desktop** 里并行跑 3–8 个开发、修 Bug 或实验任务时，很快会遇到两个痛点：
1. **精力过载**：不断在多个长对话、海量命令输出和 Git 改动之间来回切换，只为确认哪个跑完了、哪个卡住了、下一步该怎么提示。
2. **单对话瓶颈**：用同一个主聊天窗口管多个 Codex 会话，不同项目上下文互相污染，而且多条消息只能串行排队。

**AGY Codex Worker** 采用「规划与执行分离」的双平面架构：
- **Antigravity（Gemini）** 担任每个关注会话的 **1:1 专属幕僚长**：实时读取 Codex 快照与本地独立 Git Diff，用清晰人话汇报进展、看懂你粘贴的截图，并把你随口说的想法润色成边界清晰的工程 Prompt。
- **Codex Desktop（Windows）** 始终作为**唯一的代码写入者**：通过校验过进程归属的原生 `codex_app` Named Pipe 直连运行中的桌面端，所有派发任务都实时呈现在 Codex Desktop GUI 中，完整保留原生 Diff Review 和 Git Worktree 能力。

---

## 脱敏交互式 Demo 与界面预览

**[▶ 在线体验脱敏交互 Demo](https://ssk015.github.io/agy-codex-worker/docs/demo.html)** *（100% 浏览器端合成数据沙盒——无需安装，即可直接体验 `/N` 快捷路由、编辑并点击「批准发给 Codex」、模拟自动总结、亮/暗主题切换与 Codex Direct 视图）*

以下两张预览图由**真实 MCP App 前端**（`server/ui/dashboard.html`）加载完全合成的脱敏数据（`docs/demo.html`）渲染而成，不包含任何真实会话记录、本机用户路径、账号或凭据：

<table>
  <tr>
    <td width="50%"><img src="assets/demo-gemini-desk.png" alt="脱敏版 Gemini Desk（亮色主题）：展示运行中/待查看/空闲队列、置顶阶段目标、任务完成自动总结卡片、行内待发确认单与底部 /别名 快捷路由栏"></td>
    <td width="50%"><img src="assets/demo-codex-direct.png" alt="脱敏版 Codex Direct（暗色主题）：展示独立 Git Diff 改动条、折叠执行过程、运行中实时进度条与双模式输入框"></td>
  </tr>
  <tr>
    <td align="center"><strong>Gemini Desk（亮色主题）</strong>—— 1:1 幕僚长、自动总结与行内「批准发给 Codex」确认单</td>
    <td align="center"><strong>Codex Direct（暗色主题）</strong>—— 独立 Git Diff、原始轮次与实时运行状态</td>
  </tr>
</table>

也可以在本地一键启动这套脱敏 Demo（仅绑定 `127.0.0.1`，绝不连接真实 Codex Desktop 或 `agy` CLI）：

```powershell
npm run demo
# 浏览器打开 http://127.0.0.1:4795/docs/demo.html
```

---

## 系统架构

![AGY Codex Worker 架构图](assets/architecture.svg)

更多技术细节（Named Pipe 进程归属校验、零中转 `agy` CLI 并发调度、1 MiB Rollout 回退、模型/推理强度继承与权限检查机制）见 [docs/architecture.md](docs/architecture.md)。

---

## 核心特性

### 1. Gemini Desk —— 1:1 零中转并发幕僚长
- **多会话真并发**：每个已关注的 Codex 线程（`#1`、`#2`、`/api`…）底层直连独立的 `agy` CLI 会话（`server/lib/agy-desk.mjs`），不经主窗口中转，多个会话 100% 并发运行、互不排队。
- **底部 Prompt 栏 `/N` 与 `/别名` 快捷路由**：直接敲 `/1`、`/api`、`/status`、`/handoff`、`/all`、`/alias 4 api` 或 `/main` 随时切目标（支持快捷键 `Ctrl+K`、`i`、`/`）。
- **行内「批准并发送」确认单**：Gemini 润色好的工程指令以可编辑的 `pendingDispatch` 卡片展示（支持新 Turn、运行中 `Steer` 纠偏以及**接力开启新线程**），未经你点击批准绝不会擅自发给 Codex。
- **任务完成自动总结**：后台监控轮询关注列表；一旦任意 Codex 任务从运行转为完成，对应幕僚长会自动输出结构化中文总结（核心产出 / 问题风险 / 下一步建议）并将该会话置入「待查看」队列。
- **置顶阶段目标（≤20 字）**：面板顶部常驻当前会话的阶段目标，由 Gemini 自动提炼或双击手动编辑。
- **截图粘贴与分析**：支持 `Ctrl+V` 直接粘贴截图、拖拽或选图（单条最多 4 张），Gemini 会通过 `read_file` 看图分析，并在需要时把本地图片路径写入派发给 Codex 的 Prompt。
- **超长线程一键接力（Handoff）**：当某线程历史 Rollout 达到 `≥15 MiB` 时，自动提示「建议接力」，一键让幕僚长提炼里程碑并起草自包含的交接确认单，在原已注册项目中开启全新干净的 Codex 线程。

### 2. Codex Direct 原始视图与控制台（MCP App）
- 在 Antigravity 左侧全局栏或右侧栏 `+` 菜单中打开 **Codex Tasks**。
- 顶部实时展示桌面端连接状态、Codex 套餐类型与剩余额度进度条；支持会话搜索与 `All` / `Watched` / `Active` 筛选。
- 折叠展示每轮进度播报与工具调用记录，置顶展示独立的只读 **Git 状态与 `diff --stat`**；支持一键在 Codex Desktop 中聚焦线程或打开 Diff Review、软停止、归档/删除，以及支持选择项目和 Git Worktree 的 **New** 新建任务抽屉。

### 3. 工程稳定性护栏
- **本地 Rollout 尾部回退**：当长会话触发 Codex Desktop 管道的 1 MiB `read_thread` 大小上限时，自动无缝回退读取 `~/.codex/sessions/**/*.jsonl` 最近 6 MiB 尾部日志，长任务不断联。
- **默认模型与推理强度继承**：默认不覆盖 `model` 和 `thinking` 参数，让 Codex Desktop 完整继承 `~/.codex/config.toml` 配置（包含 `persistent` / `ultra` / `xhigh` 等高强度推理模式），并自动避免「只传 `model` 不传 `thinking` 导致被重置为 `medium`」的坑。
- **新建线程权限自检**：创建新线程后自动读取其本地 Rollout 头部，若发现桌面端以受限模式（`workspace-write` / `on-request`）而非 Full Access 启动，立即返回醒目提示，避免任务悄悄卡在人工确认弹窗。
- **单写入者防冲突**：单窗口路由子代理强制 `EnableWriteTools: false`，确保在 Codex 执行期间不会出现双 Agent 同时改文件冲突。

---

## 环境要求

| 组件 | 要求 | 说明 |
|---|---|---|
| 操作系统 | **Windows 10 / 11** | Codex Desktop 的 `codex_app` Named Pipe 自动发现目前仅支持 Windows。 |
| Node.js | **Node.js 22+**（在 `PATH` 中） | 服务端零运行时第三方依赖（`server/ui/dashboard.html` 已预编译）。 |
| Codex Desktop | 已运行并登录 | `~/.codex/session_index.jsonl` 中需至少有一条历史线程（或手动设置 `CODEX_CONTROL_THREAD_ID`）。 |
| Antigravity (AGY) | 已安装并登录 | 使用 **Gemini Desk** 并发幕僚长前，请确认终端中 `agy` CLI 已完成登录授权。 |

---

## 快速安装（Windows）

### 方式一：一键安装脚本（推荐）

```powershell
git clone https://github.com/SSK015/agy-codex-worker.git
cd agy-codex-worker
.\scripts\install.ps1
```

脚本仅会同步运行时插件文件到 `~/.gemini/config/plugins/codex-desktop-worker`，**不会动**你保存在 `~/.gemini/antigravity/plugin_data/` 中的关注列表与聊天记录，并会自动执行 `agy plugin validate --strict` 校验。

### 方式二：直接克隆到 Antigravity 插件目录

仓库根目录本身就是完整的零依赖 Antigravity 插件（使用可移植的 `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` 变量，并自带编译好的 `server/ui/dashboard.html`）：

```powershell
git clone https://github.com/SSK015/agy-codex-worker.git "$HOME\.gemini\config\plugins\codex-desktop-worker"
```

### 在 Antigravity 中启用

1. 确保本地 **Codex Desktop** 已打开并处于登录状态。
2. 确保 **Antigravity CLI（`agy`）** 已完成登录（如果 Gemini Desk 提示未登录，在终端运行一次 `agy` 完成授权即可）。
3. 打开 Antigravity → 在左侧全局栏或侧边栏 `+` 菜单中打开 **Codex Tasks**（若为更新覆盖安装，请在 **MCP Servers** 中刷新 `codex-desktop-worker_bridge`）。

---

## 日常使用示例

### 在 Codex Tasks 面板中（Gemini Desk）
- 点击 **+ Watch**（或在 **Codex Direct** 中点亮 `☆ Watch`）将任意 Codex 会话加入关注列表，获得稳定短编号 `#1`、`#2`、`#3`…
- 点击 `+ Alias` 或输入 `/alias 2 api` 给会话起短别名。
- 直接在底栏输入：
  - `/2 帮我看看集成测试为什么超时了` → 直连 `#2` 专属 Gemini 幕僚长分析快照。
  - `/status` → 只读汇报当前会话最新进展（绝不打断运行中的 Codex）。
  - `/handoff` → 总结里程碑并生成「接力新线程确认单」。
  - `/all` → 并发汇总全部关注会话的进展。

### 在普通 Antigravity 主聊天窗口中（单窗口路由）
- `汇报一下` 或 `/all` → 汇总所有已关注/运行中的 Codex 会话进展、独立 Git 改动与套餐剩余额度。
- `/1 把鉴权中间件的单测补齐并跑通` → 路由给 `#1` 的专属 `codex-session-chief` 子代理，先输出润色后的**待发确认单**，你回复 `发` / `ok` / `确认` 后才自动下发给 Codex Desktop。
- `/alias 1 auth` → 将 `#1` 的别名设为 `auth`。

### 独立命令行（CLI）
```powershell
node server/cli.mjs health
node server/cli.mjs usage
node server/cli.mjs projects
node server/cli.mjs threads --limit 15
node server/cli.mjs briefing
node server/cli.mjs inspect "#1"
node server/cli.mjs open "#1" --review
```

---

## 可选环境变量

| 变量名 | 用途 | 默认值 |
|---|---|---|
| `CODEX_DESK_DATA_DIR` | 持久化存放关注列表、幕僚长历史、设置与截图附件的目录 | `${PLUGIN_DATA}`（默认 `~/.gemini/antigravity/plugin_data/codex-desktop-worker`） |
| `CODEX_WATCHLIST_FILE` | 单独指定 `watchlist.json` 路径 | `<CODEX_DESK_DATA_DIR>/watchlist.json` |
| `CODEX_DESK_MODEL` | 为 Gemini Desk 的 `agy --model` 指定模型 | 使用 `agy` 默认模型 |
| `CODEX_DESK_EFFORT` | 为 Gemini Desk 的 `agy --effort` 指定推理强度 | `low` |
| `AGY_CLI_PATH` | 手动指定 `agy.exe` 路径 | 自动探测 |
| `CODEX_CONTROL_THREAD_ID` | 手动指定调用全局 `codex_app` 工具时的上下文线程 UUID | 自动从 `~/.codex/session_index.jsonl` 探测 |
| `CODEX_HOME` | 自定义 Codex 配置目录 | `~/.codex` |
| `CODEX_DASHBOARD_HTML` | 开发调试时指定外部 `dashboard.html` 路径 | `server/ui/dashboard.html` |

---

## 本地开发与验证

```powershell
# 仅在修改 ui-src/ 前端源码时需要安装开发依赖
npm install
npm run build:ui

# 运行语法检查、单元测试、隐私泄露发布前审计与插件清单严格校验
npm run check
npm test
npm run release:check
agy plugin validate . --strict
```

---

## 开源协议与致谢

- 本项目采用 **Apache License 2.0** 协议开源，详见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
- `server/vendor/codex-bridge/` 下的 Windows Codex Desktop Named Pipe 发现与受控 App Server 模块源自 [SSK015/codex-mobile-web-bridge](https://github.com/SSK015/codex-mobile-web-bridge)（Apache-2.0）。
- 安全边界与漏洞反馈详见 [SECURITY.md](SECURITY.md)。
