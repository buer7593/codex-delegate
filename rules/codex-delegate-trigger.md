---
trigger: always_on
---

# 反重力派活触发

只要用户要求把任务委托给本机 Codex 处理（包括但不限于「交给 Codex」「交给 Codex 执行/做/处理」「给 Codex 派活」「给 Codex 执行」「让 Codex 做/执行/处理」「派给 Codex」「一键派活」或 `/codex-delegate`），无论大小写、空格和句末标点，都必须加载 `codex-delegate` 技能并通过 `codex-delegate_worker` MCP 工具（`delegate`）派发，以便统一应用控制台配置、并发锁、路径自愈与实时监控。

- **禁止绕过插件手调 CLI**：执行委托任务时，禁止直接通过终端/shell（如 PowerShell、bash、`run_command`）运行 `codex` / `codex.exe`；仅在用户明确要求直接调试、检查或运行原始 CLI 命令时例外。
- **DSH 子代理同理**：用户要求把任务交给 DSH（DeepSeek / Qwen）执行时，同样加载 `codex-delegate` 技能并通过 `delegate_dsh` 派发。
- **范围与豁免**：执行范围来自同一对话中最近确认的任务单，用户点名任务时以点名范围为准；仅在引用、举例或解释这些词时按当前提问回答，不触发派活。
