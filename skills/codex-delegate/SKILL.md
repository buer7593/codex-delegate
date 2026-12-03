---
name: codex-delegate
description: 在 Antigravity 中执行“交给 Codex”“一键派活”或 /codex-delegate；也支持打开派活控制台查看 Codex 5h/周额度与 DeepSeek 余额、配置模型/极速模式/双保险超时，以及调用 DSH（DeepSeek / Qwen）子代理。
---

# Codex 一键派活 & 派活控制台

1. **Gemini 出方案和短任务单。** 确认实际工作区、适用项目规则和授权范围。写清目标、已知现象、允许修改的文件或模块、须保留的行为、验收标准和已知测试入口。写入任务前，在 Git 工作区用简短状态核对记录已有改动。只查确定方案和边界所需的信息。已能派活时，把根因定位、详细源码阅读和复现交给 Codex。
2. **Codex 在同一次派活中定位、修改并测试。** 调用 `delegate`，提供绝对 `workspace` 和任务单。要求 Codex 核实根因、保护已有改动、执行授权内的修复和相关测试，并简要回报根因证据、改动文件、测试命令及结果、未验证事项。默认用摘要和定位信息，完整日志按需查看。插件直接无沙盒调用本机 Codex CLI，`mode: read-only` / `workspace-write` 用于任务授权约束、续聊模式校验与 `git-copy` 门禁（只读调查用 `mode: read-only`，获准编辑时用 `mode: workspace-write`）。如需自动推理强度或确认配置，可先调用 `get_dispatch_settings`。用户明确要用 DSH（DeepSeek / Qwen）时，调用 `delegate_dsh`。
3. **Gemini 独立核对关键差异与必要测试。** 对照任务单检查实际改动、保护用户已有内容，复跑能证明关键验收条件的测试。只在发现差异、测试失败或证据缺失时扩大阅读和验证范围。需要返工时，给 Codex 补充具体差异和失败证据。工具错误、超时或取消时，先检查已有写入，再决定是否重派。
4. 回报完成内容、独立验证证据和剩余限制。批准范围外的提交、推送、部署或账号操作继续由用户决定。

预计耗时较长的任务可传 `background: true`。`delegate` 或 `delegate_dsh` 返回 `status: running_in_background` 时，使用同一个 `runId` 调用 `wait_for_job`，循环等待最终回执后再验收。等待请求中断时可用原编号继续查询。用户要求停止执行时调用 `cancel_job`，并等待终态。若只返回 `history_only`，先核对历史摘要和实际改动再决定是否重派。

只有明确需要继续同一任务时，才在首次派活同时传入当前 Antigravity Gemini 对话的 `conversationId` 和 `sessionKey`。两者齐全时，省略 `sessionAction` 即按 `start` 处理。`conversationId` 使用 UUID，大小写等价。可从当前 Antigravity 会话的 shell 读取 `ANTIGRAVITY_CONVERSATION_ID`，由 Gemini 在 MCP 调用中显式传入。这个 ID 只用于划分任务命名空间。共享 stdio worker 的环境和 MCP transport session ID 都不能用作对话 ID。

`sessionKey` 使用 1–64 位 ASCII 字母、数字、下划线或连字符。同一对话内的不同任务使用不同 key，不同对话可以使用同名 key。独立任务默认省略三个续聊参数，沿用 `--ephemeral`。独立派活、`start` 和 `resume` 都须提供非空 `task`。

同一任务需要返工时，传入原工作区、原 `conversationId` 和原 `sessionKey`，显式使用 `sessionAction: resume`，并保持原提供方、所选模型和授权模式。找不到索引时先核对原参数。变更提供方或模型需要新开任务；**若同一任务由 `read-only` 调查拍板后需转为 `workspace-write` 实施，可显式传入 `allowModeUpgrade: true` 完成同单只读转写入**（禁止无声明的静默提权或反向降级）。`start` 或 `resume` 回执中的 `session.indexUpdated: true` 表示本轮已写入索引，升级时还会返回 `session.modeUpgraded: true`。索引写入失败时先核对回执和实际改动，再决定如何继续。重复 `start` 会被拒绝。

对于高风险或涉及大范围重构的写入任务（须 `mode: workspace-write` 且工作区在 Git 仓库内），可传入 `isolation: 'git-copy'`：插件会先做 Git 与子模块健康检查，带着原工作区未提交修改拉出独立 Git 副本让 Codex 在副本内执行；回执会返回 `isolation.runId`、`copyPath` 和 `changedFiles`。验收无误后调用 `manage_isolated_copy`（`action: 'apply'`）合回原工作区并清理副本；不满意则调用 `action: 'discard'` 放弃；无改动时自动清理。默认写入仍使用 `isolation: 'direct'`。

Codex 会将显式开启的会话保留在本地。续聊入口持续有效，直到用户明确结束任务。Codex 回执为 `done` 或 `blocked` 时仍可继续。用户明确要求结束某个续聊任务时，Gemini 用原 `workspace`、`conversationId` 和 `sessionKey` 调用 `delegate`，设置 `sessionAction: finish`，省略 `task`。`finish` 只更新本地索引并返回 `status: finished`，保留 Codex 原始历史。重复结束会成功返回，`session.indexUpdated` 为 `false`。结束后，同一 key 无法再 `resume` 或 `start`，新任务使用新 key。

需要打开设置面板、查看 Codex 5h/7d 额度、DeepSeek 实时余额与峰谷价、在「实时监控」页查看直播命令流 / 红绿 Diff / 单次 Token 与缓存命中率、一键中止运行中任务、切换提供方/模型/推理强度/极速模式/双保险超时或更换横幅时，调用 `open_model_settings`。

工具按现有本机登录运行任务。工具回执是验收线索，最终验收由当前 Gemini 会话负责。
