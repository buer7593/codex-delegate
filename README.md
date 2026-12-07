# Codex 一键派活

用于 Antigravity 的本地派活插件。Gemini 负责方案、任务单和独立验收，Codex 负责定位、修改和测试。派活控制台集中管理模型、推理强度、执行开关、超时和额度显示。

## 功能

- **Codex 派活**支持 ChatGPT 账号和本地 Magpie 路由，返回结构化结果、文件变动事件、命令退出状态与单次 Token / 缓存命中统计。
- **工作区边界**使用项目目录白名单与工作区互斥锁，并以 `--dangerously-bypass-approvals-and-sandbox` 直接无沙盒调用本机 Codex CLI。仍保留默认只读提示约束，写入需要显式授权；高风险写入支持可选 `isolation: git-copy`（带着未提交改动开启 Git 独立工作副本，验收后通过 `manage_isolated_copy` 合回或丢弃）。
- **同任务续聊**按工作区、Antigravity 对话 ID 和任务编号归组。同一对话可以管理多个任务，续聊入口持续有效直到显式结束，并支持通过 `allowModeUpgrade: true` 显式完成同单只读转写入。
- **派活控制台与实时监控**展示 Codex 额度、DeepSeek 本地用量与余额，并提供「实时监控」标签页（执行进度、直播命令流、文件变更与折叠红绿 Diff、单次 Token 与缓存命中率、一键中止任务），支持主题、自定义横幅以及适用模型的极速模式。
- **Codex 实时监控入口**可从左侧「插件」打开全页，也可从会话右侧「插件」打开分屏。独立页与控制台共享派单记录，顶部吸附状态和进度，支持从任一面板中止同一任务。
- **DSH 子代理**可选用 DeepSeek 或 Qwen。运行 DSH 派活需要 Windows PowerShell 和本机已配置的 DSH CLI。

## 安装与配置

需要 Antigravity、Node.js 22 或更新版本，以及已登录的本机 Codex CLI。首次安装时，把仓库克隆到 Antigravity 插件目录。在已有同名插件的机器上，可先克隆到单独目录比对本机配置。

```powershell
$plugins = Join-Path $env:USERPROFILE '.gemini/config/plugins'
New-Item -ItemType Directory -Force $plugins | Out-Null
$plugin = Join-Path $plugins 'codex-delegate'
git clone https://github.com/buer7593/codex-delegate.git $plugin
Set-Location $plugin
npm ci
npm run build:ui
```

编辑安装目录中的 `mcp_config.json`，在 `mcpServers.worker.env.CODEX_DELEGATE_ROOTS` 填入允许派活的父目录。例如，`"[\"D:/Projects\"]"` 允许派到 `D:/Projects/my-app` 等项目子目录。模板的默认白名单为空，需要在首次派活前配置。

| 配置 | 用途 |
| --- | --- |
| `CODEX_DELEGATE_ROOTS` | 允许的父目录，格式为 JSON 数组字符串。实际工作区必须是其中一个目录的子目录。 |
| `CODEX_DELEGATE_EXE` | Codex 或 Magpie 路由版 CLI 的可执行文件路径或版本父目录（如 `bin`）；留空时自动从 `PATH` 与 Windows/macOS/Linux 标准安装目录查找，若版本哈希子目录过期会自动回退到同级最新版本。 |
| `CODEX_DELEGATE_NATIVE_EXE` | 使用 ChatGPT 账号时可选的原生 Codex 可执行文件路径或版本父目录；若原哈希/版本子目录失效，会自动恢复到同级最新版本或标准安装路径。 |
| `CODEX_HOME` | 可选的 Codex 配置与会话目录，使用本机实际路径。 |
| `DSH_HOME`、`DSH_CLI_PATH` | 可选的 DSH 数据目录与 CLI 路径。 |

在 Antigravity 的「自定义 → 已安装」确认插件已启用。修改 MCP 配置或更新工具接口后，到「MCP Servers」重启 `codex-delegate_worker`。从侧栏打开「派活控制台」可以选择提供方、模型和推理强度。

## 派活与续聊

使用 `/codex-delegate`，或说「给 Codex 派活」。Gemini 写清目标、改动范围和验收标准，Codex 在同一轮完成定位、修改和测试。Gemini 拿到结果后，独立查看关键差异并复跑必要的测试。

| 操作 | 参数 |
| --- | --- |
| 一次性派活 | 提供 `workspace` 和 `task`，需要写入时显式用 `mode: workspace-write`。 |
| 高风险 Git 副本隔离 | 在 `mode: workspace-write` 下传 `isolation: git-copy`，完成后用 `manage_isolated_copy` 执行 `list` / `apply` / `discard`。 |
| 保存同任务会话 | 提供当前 `conversationId`、自定的 `sessionKey` 和 `sessionAction: start`。 |
| 补测、返工或只读转写入 | 用原工作区、对话 ID、任务编号调用 `resume`；由 `read-only` 升级为 `workspace-write` 时显式传 `allowModeUpgrade: true`。 |
| 明确结束任务 | 用原工作区、对话 ID、任务编号调用 `finish`。该操作只更新本地索引，Codex 原始会话历史仍可保留。 |

跨对话交接时，可在交接文档记下原工作区、原对话 ID 和任务编号。当用户明确要求接续原任务时，用交接里的原值调用 `resume`。本地续聊与服务端提示词缓存分别管理。

### 长任务后台执行

Codex 和 DSH 派活默认先等待最多 4 分钟。仍在执行时返回 `running_in_background` 和 `runId`，预计耗时较长的任务也可用 `background: true` 立即获取运行编号。收到编号后，使用 `wait_for_job` 继续等待同一次执行的完整回执。每次默认等待 60 秒，`waitSeconds: 0` 可立即查询。

后台任务在 MCP 服务进程内执行，仍受原有静默超时和总时长限制，并持有工作区锁。首次派活请求在交付编号前被取消时会停止本单。拿到编号后，取消等待只结束本次查询，停止实际执行可调用 `cancel_job`。重启 MCP 服务后，只能通过 `wait_for_job` 查看仍保留的历史摘要。

## 开发与验证

```powershell
npm ci
npm run build:ui
npm test
```

`delegate.mjs` 注册派活与隔离副本管理工具，`task-sessions.mjs` 管理本地续聊索引，`git-isolation.mjs` 提供 Git 独立副本创建/采集/合回/清理，`run-monitor.mjs` 记录实时监控状态，`model-settings.mjs` 和 `desk-backend.mjs` 提供控制台数据，`ui/` 保存控制台源码与预构建产物 `ui/model-settings.html`、`ui/run-monitor.html`（修改 `ui/` 源码后需执行 `npm run build:ui` 并同步提交产物，保证远端拉取即生效）。测试使用隔离的模拟 Codex 进程与临时 Git 仓库检查默认派活、会话隔离、只读转写入、独立副本和实时监控流程。

## 上游署名

控制台、横幅资源和 DSH 部分基于 [Antigravity-codex-dsh-desk](https://github.com/nianuo/Antigravity-codex-dsh-desk)。上游版权与 MIT 许可保留在 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
