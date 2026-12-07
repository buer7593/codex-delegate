import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { interpretReceipt } from './receipt.mjs';
import { codexModelArgs, reasoningEfforts, registerModelSettings } from './model-settings.mjs';
import { routeConfigArgs } from './model-routing.mjs';
import { isThreadId, prepareTaskSession, sessionKeyPattern, uuidPattern } from './task-sessions.mjs';
import { captureWorkspaceDiff, createRunMonitor } from './run-monitor.mjs';
import { applyIsolatedCopy, collectIsolatedResult, createIsolatedCopy, discardIsolatedCopy, listIsolatedCopies, readIsolatedMeta } from './git-isolation.mjs';
import { resolveCodexEngine } from './codex-binary.mjs';

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8')).version;
const resolveRoutedExe = () => resolveCodexEngine('magpie');
const resolveNativeExe = () => resolveCodexEngine('openai');
// 解析允许派活的父目录，使用真实路径判断工作区归属。
const allowedRoots = JSON.parse(process.env.CODEX_DELEGATE_ROOTS || '[]')
  .filter(root => path.isAbsolute(root) && existsSync(root))
  .map(root => realpathSync(root));
const pluginData = process.env.PLUGIN_DATA;
const dataDir = pluginData || pluginRoot;
const locks = path.join(dataDir, '.locks');
const receiptSchema = path.join(pluginRoot, 'receipt.schema.json');
const dshScript = path.join(pluginRoot, 'scripts', 'run-dsh-agent.ps1');
const maxSeconds = 7200;
const maxWaitSeconds = 240;
const defaultDetachSeconds = (() => {
  const raw = Number(process.env.CODEX_DELEGATE_DETACH_AFTER_SECONDS);
  return Number.isFinite(raw) && raw >= 1 && raw <= maxWaitSeconds ? raw : maxWaitSeconds;
})();
const maxRetainedJobs = 20;
const exitGraceMs = (() => {
  const raw = Number(process.env.CODEX_DELEGATE_EXIT_GRACE_MS);
  return Number.isFinite(raw) && raw >= 20 && raw <= 60000 ? raw : 1500;
})();
const postTurnGraceMs = (() => {
  const raw = Number(process.env.CODEX_DELEGATE_POST_TURN_GRACE_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 300000 ? raw : 15000;
})();
const staleEmptyLockMs = (() => {
  const raw = Number(process.env.CODEX_DELEGATE_STALE_LOCK_MS);
  return Number.isFinite(raw) && raw >= 0 && raw <= 3600000 ? raw : 10000;
})();
const codePattern = /^[a-zA-Z0-9_]+$/;

function result(data, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data, isError };
}

function killProcessTree(child) {
  if (!child || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      return;
    } catch {}
  }
  try { child.kill(); } catch {}
}

function resolveWorkspace(input) {
  if (!path.isAbsolute(input)) throw Error('workspace 必须是项目的绝对路径。');
  const workspace = realpathSync(input);
  if (!statSync(workspace).isDirectory()) throw Error('workspace 必须是目录。');
  if (!allowedRoots.some(root => {
    const relative = path.relative(root, workspace);
    return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  })) throw Error('请传入已配置项目目录下的具体项目路径。');
  return workspace;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function isStaleLock(lock) {
  try {
    const raw = readFileSync(lock, 'utf8').trim();
    if (!raw) {
      const st = statSync(lock);
      return Date.now() - st.mtimeMs >= staleEmptyLockMs;
    }
    const meta = JSON.parse(raw);
    if (Number.isInteger(meta?.pid)) return !isProcessAlive(meta.pid);
    return false;
  } catch {
    return false;
  }
}

// 对同一项目工作区加互斥文件锁，避免多路写入派活或回写操作并发冲突；支持死锁自动回收。
async function withWorkspaceLock(workspace, handler) {
  mkdirSync(locks, { recursive: true });
  const identity = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  const workspaceId = createHash('sha256').update(identity).digest('hex');
  const lock = path.join(locks, workspaceId + '.lock');
  let descriptor;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      descriptor = openSync(lock, 'wx');
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 0 && isStaleLock(lock)) {
        try { unlinkSync(lock); continue; } catch {}
      }
      return { busy: true, workspace };
    }
  }
  try {
    try {
      writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: Date.now(), workspace }));
    } catch {}
    return { busy: false, value: await handler(workspaceId) };
  } finally {
    try { closeSync(descriptor); } catch {}
    try { unlinkSync(lock); } catch {}
  }
}

function runCodex({ runId, signal, workspace, executionWorkspace, isolatedCopy, task, mode, silentTimeoutSeconds, totalTimeoutSeconds, finalFile, selection, appliedReasoningEffort, sessionAction, resumeThreadId }) {
  const { provider: requestedProvider, model: requestedModel, fastMode } = selection;
  const targetCwd = executionWorkspace || workspace;
  const isolationMode = isolatedCopy ? 'git-copy' : 'direct';
  const env = { ...process.env };
  for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) delete env[key];
  const configArgs = [
    ...routeConfigArgs(requestedProvider, targetCwd),
    // 对齐 Sol 模型目录的上下文上限和派活的自动压缩阈值。
    ...(requestedProvider === 'openai' && requestedModel === 'gpt-6.2-sol'
      ? ['-c', 'model_context_window=872000', '-c', 'model_auto_compact_token_limit=690000']
      : []),
  ];
  const modelArgs = [
    ...codexModelArgs(selection),
    ...(appliedReasoningEffort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(appliedReasoningEffort)] : []),
    ...(requestedProvider === 'openai' && fastMode ? ['-c', 'service_tier="priority"'] : []),
  ];
  const execArgs = ['exec', '--dangerously-bypass-approvals-and-sandbox'];
  const outputArgs = ['--output-schema', receiptSchema, '--output-last-message', finalFile];
  // 直接无沙盒调用本机 Codex CLI；工作目录属于 exec，续聊时必须放在 resume 子命令之前。
  const args = resumeThreadId
    ? [...execArgs, '--cd', targetCwd, 'resume', ...configArgs,
      '--skip-git-repo-check', '--json', ...modelArgs, ...outputArgs, resumeThreadId, '-']
    : [...execArgs, ...(sessionAction ? [] : ['--ephemeral']), ...configArgs,
      '--skip-git-repo-check', '--json', ...modelArgs, '--cd', targetCwd, ...outputArgs, '-'];
  const instructions = [
    '你是 Codex 执行者。按当前项目规则和已授权范围完成下方任务。',
    '保护用户已有改动。使用项目的相关验证入口。回报改动文件、已执行的测试及结果、未完成事项。',
    '最终回执给调用方验收。实质工作已执行并满足任务单才填 done，其他情况填 blocked。',
    mode === 'read-only' ? '本次只读，不要修改任何文件。' : '文件改动限制在任务单声明并经用户授权的范围。',
    '', task,
  ].join('\n');
  const engine = resolveCodexEngine(requestedProvider);
  const worker = spawn(engine, args, { cwd: targetCwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env });
  let cancellation = null;
  let spawnError = null;
  let threadId = null;
  let observedThreadId = resumeThreadId?.toLowerCase();
  let threadMismatch = false;
  let turn = null;
  let turnUsage = null;
  let failureCode = null;
  let settled = false;
  let postTurnKilled = false;
  let exitGraceTimer;
  let postTurnTimer;
  let lastAgentMessage = '';
  const changes = new Map();
  const commands = [];
  const lines = createInterface({ input: worker.stdout });

  runMonitor.startRun({
    runId,
    executor: 'codex',
    workspace,
    mode,
    isolation: isolationMode,
    provider: requestedProvider,
    model: requestedModel,
    reasoningEffort: appliedReasoningEffort || selection.effort,
    fastMode: Boolean(requestedProvider === 'openai' && fastMode),
    taskPreview: task.slice(0, 140),
    taskText: task.slice(0, 800),
    cancel: () => stop('cancelled'),
  });

  let stop = () => {};

  return new Promise(resolve => {
    let silentTimer;
    const armSilentTimer = () => {
      if (silentTimer) clearTimeout(silentTimer);
      if (silentTimeoutSeconds > 0 && !settled) {
        silentTimer = setTimeout(() => stop('timed_out'), silentTimeoutSeconds * 1000);
      }
    };
    armSilentTimer();
    const totalTimer = setTimeout(() => stop('timed_out'), totalTimeoutSeconds * 1000);

    const finalize = async (exitCode, termSignal) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      clearTimeout(totalTimer);
      if (silentTimer) clearTimeout(silentTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (postTurnTimer) clearTimeout(postTurnTimer);
      lines.close();
      try { worker.stdout?.destroy(); } catch {}
      try { worker.stdin?.destroy(); } catch {}
      let raw = '';
      let readError;
      try {
        raw = readFileSync(finalFile, 'utf8');
      } catch (error) {
        readError = error;
      }
      const effectiveExitCode = (postTurnKilled && turn === 'turn.completed') ? 0 : exitCode;
      const interpreted = interpretReceipt({
        raw, readError, lastAgentMessage, spawnError, cancellation, exitCode: effectiveExitCode, turn,
        fileChangeCount: changes.size, commands,
      });
      const { status, summary } = interpreted;
      spawnError = interpreted.spawnError;
      let diff = '';
      let isolationSummary;
      if (isolatedCopy) {
        try {
          const collected = await collectIsolatedResult({ dataDir, runId: isolatedCopy.runId, copyInfo: isolatedCopy });
          diff = collected.diff;
          isolationSummary = collected.isolation;
        } catch {
          isolationSummary = {
            mode: 'git-copy',
            runId: isolatedCopy.runId,
            copyPath: isolatedCopy.copyWorkspace,
            hasChanges: true,
            changedFiles: [],
            cleanedUp: false,
          };
        }
      } else if (mode === 'workspace-write' && changes.size > 0) {
        diff = await captureWorkspaceDiff(workspace);
      }
      runMonitor.finishRun(runId, { status, exitCode: effectiveExitCode, summary, usage: turnUsage, diff });
      const mismatch = threadMismatch ? {
        status: 'rejected',
        failureCode: 'session_thread_mismatch',
        message: 'Codex 返回的会话 ID 与本次任务的会话 ID 不一致，续聊索引未更新。请先核对执行结果。',
      } : {};
      resolve({
        status, exitCode: effectiveExitCode, termSignal, spawnError, threadId, workspace, mode,
        requestedModel, requestedProvider, fastMode: Boolean(requestedProvider === 'openai' && fastMode),
        reasoningEffortMode: selection.effort, appliedReasoningEffort, failureCode, summary,
        ...(turnUsage ? { usage: turnUsage } : {}),
        ...(isolationSummary ? { isolation: isolationSummary } : {}),
        fileChangeEvents: Array.from(changes, ([file, kind]) => ({ file, kind })).slice(0, 120),
        commands: commands.slice(-40),
        ...mismatch,
      });
    };

    const scheduleExitFinalize = (exitCode, termSignal) => {
      if (settled) return;
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      exitGraceTimer = setTimeout(() => { void finalize(exitCode, termSignal); }, exitGraceMs);
    };

    stop = reason => {
      if (settled) return;
      if (worker.exitCode !== null || worker.signalCode !== null) {
        if (!cancellation && !postTurnKilled) cancellation = reason;
        void finalize(worker.exitCode, worker.signalCode);
        return;
      }
      if (cancellation) return;
      cancellation = reason;
      killProcessTree(worker);
      scheduleExitFinalize(worker.exitCode, worker.signalCode);
    };
    const onAbort = () => stop('cancelled');
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    worker.stdout.on('data', armSilentTimer);
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== 'object') return;
      if (event.type === 'thread.started') threadId = event.thread_id ?? null;
      if (sessionAction && Object.hasOwn(event, 'thread_id')) {
        const id = isThreadId(event.thread_id) ? event.thread_id.toLowerCase() : undefined;
        if (observedThreadId && id !== observedThreadId) threadMismatch = true;
        observedThreadId ??= id;
      }
      if (event.type === 'turn.completed' || event.type === 'turn.failed') {
        turn = event.type;
        if (!postTurnTimer && !settled) {
          postTurnTimer = setTimeout(() => {
            if (settled || worker.exitCode !== null || worker.signalCode !== null) return;
            postTurnKilled = true;
            killProcessTree(worker);
            scheduleExitFinalize(0, null);
          }, postTurnGraceMs);
        }
      }
      if (event.type === 'turn.completed' && event.usage && typeof event.usage === 'object' && (
        typeof event.usage.input_tokens === 'number'
        || typeof event.usage.cached_input_tokens === 'number'
        || typeof event.usage.output_tokens === 'number'
      )) {
        turnUsage = runMonitor.recordUsage(runId, event.usage);
      }
      if (event.type === 'error' || event.type === 'turn.failed') {
        const message = event.message || event.error?.message || '';
        if (typeof message === 'string' && message.includes('model_not_in_accessible_catalog')) {
          failureCode = 'model_not_in_accessible_catalog';
        } else if (typeof message === 'string') {
          const code = message.match(/"code"\s*:\s*"([a-zA-Z0-9_.-]{1,60})"/)?.[1];
          if (code && !failureCode) failureCode = code;
        }
      }
      if (event.type === 'item.started' && event.item?.type === 'command_execution') {
        runMonitor.recordCommand(runId, {
          id: event.item.id,
          command: event.item.command || '',
          status: 'in_progress',
          exitCode: null,
        });
        return;
      }
      if (event.type !== 'item.completed') return;
      const item = event.item;
      if (item?.type === 'reasoning' || item?.type === 'agent_message') {
        const thoughtText = typeof item.text === 'string'
          ? item.text
          : (Array.isArray(item.content) ? item.content.map(c => c?.text).filter(Boolean).join('\n') : '');
        if (item.type === 'agent_message') lastAgentMessage = thoughtText;
        if (thoughtText) runMonitor.recordThought(runId, thoughtText);
      }
      if (item?.type === 'file_change') {
        for (const change of item.changes || []) if (change.path) changes.set(change.path, change.kind);
        runMonitor.recordFileChanges(runId, item.changes || []);
      }
      if (item?.type === 'command_execution') {
        commands.push({ status: item.status ?? null, exitCode: item.exit_code ?? null });
        runMonitor.recordCommand(runId, {
          id: item.id,
          command: item.command || '',
          status: item.status ?? null,
          exitCode: item.exit_code ?? null,
        });
      }
    });

    worker.on('error', e => {
      spawnError = codePattern.test(e.code || '') ? e.code : 'spawn_failed';
      scheduleExitFinalize(worker.exitCode, worker.signalCode);
    });
    worker.stdin.on('error', () => {});
    worker.on('exit', (exitCode, termSignal) => {
      if (postTurnTimer) clearTimeout(postTurnTimer);
      scheduleExitFinalize(exitCode, termSignal);
    });
    worker.on('close', (exitCode, termSignal) => {
      void finalize(exitCode, termSignal);
    });
    worker.stdin.end(instructions, 'utf8');
  });
}

function runDsh({ runId, signal, workspace, task, mode, provider, model, reasoningEffort, timeoutSec, maxTotalTimeoutSec, scratch }) {
  const promptFile = path.join(scratch, 'dsh-prompt.md');
  const outputFile = path.join(scratch, 'dsh-output.md');
  const settingsPath = path.join(dataDir, 'settings.json');
  writeFileSync(promptFile, task, 'utf8');

  const psArgs = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', dshScript,
    '-WorkDir', workspace,
    '-PromptFile', promptFile,
    '-OutputFile', outputFile,
    '-SettingsPath', settingsPath,
    '-Mode', mode,
  ];
  if (provider) psArgs.push('-Provider', provider);
  if (model) psArgs.push('-Model', model);
  if (reasoningEffort) psArgs.push('-ReasoningEffort', reasoningEffort);
  if (timeoutSec) psArgs.push('-TimeoutSec', String(timeoutSec));
  if (maxTotalTimeoutSec) psArgs.push('-MaxTotalTimeoutSec', String(maxTotalTimeoutSec));

  const worker = spawn('powershell.exe', psArgs, { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let cancellation = null;
  let spawnError = null;
  let settled = false;
  let exitGraceTimer;
  let stop = () => {};

  runMonitor.startRun({
    runId,
    executor: 'dsh',
    workspace,
    mode,
    provider: provider || 'dsh',
    model: model || 'default',
    reasoningEffort: reasoningEffort || '',
    fastMode: false,
    taskPreview: task.slice(0, 140),
    taskText: task.slice(0, 800),
    cancel: () => stop('cancelled'),
  });
  runMonitor.recordThought(runId, '正在通过 DeepSeek Harness 执行任务…');
  return new Promise(resolve => {
    const finalize = async (exitCode, termSignal) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      try { worker.stdout?.destroy(); } catch {}
      try { worker.stderr?.destroy(); } catch {}
      let output = '';
      try {
        if (existsSync(outputFile)) output = readFileSync(outputFile, 'utf8').trim();
      } catch {}
      const summary = (output || stdout.trim() || stderr.trim()).slice(0, 16000);
      const status = cancellation
        || (exitCode === 0 ? 'reported_done' : exitCode === 124 ? 'timed_out' : exitCode === 42 ? 'rejected' : 'failed');
      const diff = mode === 'workspace-write' ? await captureWorkspaceDiff(workspace) : '';
      runMonitor.finishRun(runId, { status, exitCode, summary, usage: null, diff });
      resolve({ status, exitCode, termSignal, spawnError, workspace, mode, provider, model, summary });
    };
    const scheduleExitFinalize = (exitCode, termSignal) => {
      if (settled) return;
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      exitGraceTimer = setTimeout(() => { void finalize(exitCode, termSignal); }, exitGraceMs);
    };
    stop = reason => {
      if (settled) return;
      if (worker.exitCode !== null || worker.signalCode !== null) {
        if (!cancellation) cancellation = reason;
        void finalize(worker.exitCode, worker.signalCode);
        return;
      }
      if (cancellation) return;
      cancellation = reason;
      killProcessTree(worker);
      scheduleExitFinalize(worker.exitCode, worker.signalCode);
    };
    const onAbort = () => stop('cancelled');
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    worker.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); if (stdout.length > 32000) stdout = stdout.slice(-32000); });
    worker.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
    worker.on('error', e => {
      spawnError = codePattern.test(e.code || '') ? e.code : 'spawn_failed';
      scheduleExitFinalize(worker.exitCode, worker.signalCode);
    });
    worker.on('exit', (exitCode, termSignal) => scheduleExitFinalize(exitCode, termSignal));
    worker.on('close', (exitCode, termSignal) => { void finalize(exitCode, termSignal); });
  });
}

const jobs = new Map();

function startJob(executor, workspace, execute) {
  const job = {
    runId: randomUUID(), executor, workspace, startedAt: Date.now(),
    controller: new AbortController(), waiters: new Set(), response: null,
  };
  jobs.set(job.runId, job);
  // 锁与临时文件由执行流程持有，等待结束时只移除对应的等待者。
  void Promise.resolve().then(() => execute(job)).catch(error => {
    console.error('派活作业异常：', error.code || error.name);
    return result({ status: 'failed', failureCode: 'job_execution_failed', message: '派活内部执行异常，请查看本地日志。', workspace }, true);
  }).then(response => {
    job.response = response;
    jobs.delete(job.runId);
    jobs.set(job.runId, job);
    for (const notify of job.waiters) notify(response);
    const finished = [...jobs.values()].filter(item => item.response);
    for (const item of finished.slice(0, Math.max(0, finished.length - maxRetainedJobs))) {
      jobs.delete(item.runId);
    }
  });
  return job;
}

function buildBackgroundPayload(job) {
  const run = runMonitor.getRuns().runs.find(item => item.runId === job.runId);
  return {
    status: 'running_in_background',
    runId: job.runId,
    executor: job.executor,
    workspace: job.workspace,
    elapsedSeconds: Math.floor((Date.now() - job.startedAt) / 1000),
    progress: run?.progress ?? 0,
    commandsCount: run?.commands.length ?? 0,
    fileChangesCount: run?.fileChanges.length ?? 0,
    message: '派活由插件继续执行。请用相同 runId 调用 wait_for_job，直到取得最终回执。',
  };
}

function awaitJobOrDetach(job, waitSeconds, signal, cancelJobOnAbort = false) {
  if (job.response) return job.response;
  const cancelled = () => {
    if (cancelJobOnAbort) job.controller.abort();
    return result({ status: 'cancelled', runId: job.runId }, true);
  };
  if (signal?.aborted) return cancelled();
  if (waitSeconds === 0) return result(buildBackgroundPayload(job));

  return new Promise(resolve => {
    const finish = response => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      job.waiters.delete(finish);
      resolve(response);
    };
    const onAbort = () => finish(cancelled());
    const timer = setTimeout(() => finish(result(buildBackgroundPayload(job))), waitSeconds * 1000);
    job.waiters.add(finish);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const server = new McpServer({ name: 'codex-delegate', version }, {
  instructions: 'Antigravity 规划与验收，通过本机 Codex 或 DSH（DeepSeek / Qwen）执行用户授权的项目任务。使用当前项目的绝对路径。',
});

const runMonitor = createRunMonitor(dataDir);
const { readSelection, availableEfforts, readDshSettings } = registerModelSettings(server, pluginRoot, dataDir, result, resolveRoutedExe, resolveNativeExe, runMonitor);

async function checkReasoningEffort(selection, appliedReasoningEffort) {
  const supported = await availableEfforts(selection);
  if (supported.includes(appliedReasoningEffort)) return null;
  const missing = selection.effort === 'auto' && !appliedReasoningEffort;
  return result({
    status: 'rejected',
    failureCode: missing ? 'reasoning_effort_required' : 'reasoning_effort_unavailable',
    message: missing ? '自动强度需要 Gemini 为本项任务选择档位。' : '当前模型未公布所选的推理强度。',
    reasoningEffortMode: selection.effort,
    availableEfforts: supported,
  }, true);
}

server.registerTool('delegate', {
  title: '交给本机 Codex',
  description: '将项目任务交给本机 Codex。返回 running_in_background 时，使用 wait_for_job 和相同 runId 获取最终回执。',
  inputSchema: z.object({
    workspace: z.string().min(1).describe('当前项目绝对路径'),
    background: z.boolean().optional().describe('立即返回运行编号，再用 wait_for_job 获取结果。'),
    task: z.string().trim().max(24000).optional().describe('任务单和验收标准。仅 finish 可省略，其他调用必须提供非空任务。'),
    mode: z.enum(['read-only', 'workspace-write']).default('read-only').describe('是否已获项目编辑授权'),
    reasoningEffort: z.enum(reasoningEfforts).optional().describe('面板设为自动强度时，由 Gemini 按本项任务难度从模型的支持档位中选择。'),
    timeoutSeconds: z.number().int().min(20).max(maxSeconds).optional().describe('可选的总时长上限（秒），默认使用派活控制台配置'),
    conversationId: z.string().regex(uuidPattern, 'conversationId 必须是 UUID。').optional().describe('当前 Antigravity Gemini 对话的 UUID，由调用方显式提供。与 sessionKey 成对使用。'),
    sessionKey: z.string().regex(sessionKeyPattern).optional().describe('当前对话内的任务 key，1–64 位 ASCII 字母、数字、下划线或连字符。'),
    sessionAction: z.enum(['start', 'resume', 'finish']).optional().describe('start 登记新任务，resume 续聊已登记任务，finish 结束续聊。提供 conversationId 和 sessionKey 时默认 start。'),
    allowModeUpgrade: z.boolean().optional().describe('仅在 sessionAction 为 resume 且需将已登记的只读任务显式升级为 workspace-write 时传 true，防止静默提权。'),
    isolation: z.enum(['direct', 'git-copy']).optional().describe('写入隔离模式：默认 direct 直接在工作区执行；git-copy 为高风险写入创建带未提交改动的 Git 独立副本，验收后再决定合回或丢弃。'),
  }).strict(),
}, async (input, extra) => {
  const { conversationId, sessionKey } = input;
  if (Boolean(conversationId) !== Boolean(sessionKey) || (input.sessionAction && !sessionKey)) {
    return result({ status: 'rejected', message: '续聊操作必须同时提供 conversationId 和 sessionKey。' }, true);
  }
  if (sessionKey && !pluginData) {
    return result({ status: 'rejected', message: '续聊功能需要配置 PLUGIN_DATA 目录。' }, true);
  }
  const sessionAction = sessionKey ? input.sessionAction ?? 'start' : undefined;
  if (input.allowModeUpgrade && sessionAction !== 'resume') {
    return result({
      status: 'rejected',
      failureCode: 'invalid_mode_upgrade',
      message: 'allowModeUpgrade 仅可用于 sessionAction: resume 的续聊升级。',
    }, true);
  }
  const isolationMode = input.isolation ?? 'direct';
  if (isolationMode === 'git-copy') {
    if (sessionAction === 'finish') {
      return result({
        status: 'rejected',
        failureCode: 'invalid_isolation_usage',
        message: 'finish 仅更新续聊索引，不能与 isolation: git-copy 同时使用。',
      }, true);
    }
    if (input.mode !== 'workspace-write') {
      return result({
        status: 'rejected',
        failureCode: 'isolation_requires_write_mode',
        message: '启用 git-copy 独立工作副本隔离时，mode 必须为 workspace-write。',
      }, true);
    }
  }
  if (sessionAction !== 'finish' && !input.task) {
    return result({ status: 'rejected', message: '派活必须提供非空 task。' }, true);
  }
  let workspace;
  try { workspace = resolveWorkspace(input.workspace); }
  catch (error) { return result({ status: 'rejected', message: error.message }, true); }

  let selection;
  let appliedReasoningEffort;
  if (sessionAction !== 'finish') {
    try { selection = readSelection(); }
    catch (error) { return result({ status: 'rejected', message: error.message }, true); }

    if (selection.enabled === false) {
      return result({
        status: 'rejected',
        failureCode: 'codex_disabled',
        message: 'Codex 派活开关已在派活控制台中关闭，请重新开启后再调用。',
      }, true);
    }

    appliedReasoningEffort = selection.effort === 'default' ? null
      : selection.effort === 'auto' ? input.reasoningEffort : selection.effort;
    if (!sessionAction && selection.effort !== 'default') {
      const rejection = await checkReasoningEffort(selection, appliedReasoningEffort);
      if (rejection) return rejection;
    }
  }

  const execute = async (job) => {
    const lockRun = await withWorkspaceLock(workspace, async (workspaceId) => {
      let scratch;
      try {
        let session;
        if (sessionAction) {
          try {
            session = prepareTaskSession({
              dataDir, workspaceId, conversationId, sessionKey, sessionAction,
              provider: selection?.provider, model: selection?.model, mode: input.mode,
              allowModeUpgrade: Boolean(input.allowModeUpgrade),
            });
          } catch (error) {
            return result({ status: 'rejected', failureCode: error.code, message: error.message, workspace }, true);
          }
          if (sessionAction === 'finish') {
            return result({ status: 'finished', workspace, session: { key: sessionKey, action: 'finish', indexUpdated: session.indexUpdated } });
          }
          if (selection.effort !== 'default') {
            const rejection = await checkReasoningEffort(selection, appliedReasoningEffort);
            if (rejection) return rejection;
          }
        }

        if (job.controller.signal.aborted) return result({ status: 'cancelled', workspace }, true);
        let isolatedCopy = null;
        if (isolationMode === 'git-copy') {
          try {
            isolatedCopy = await createIsolatedCopy({ workspace, dataDir, runId: randomUUID() });
          } catch (error) {
            return result({
              status: 'rejected',
              failureCode: error.code || 'git_isolation_setup_failed',
              message: error.message,
              workspace,
            }, true);
          }
        }

        if (job.controller.signal.aborted) {
          if (isolatedCopy) discardIsolatedCopy({ dataDir, runId: isolatedCopy.runId });
          return result({ status: 'cancelled', workspace }, true);
        }
        scratch = mkdtempSync(path.join(tmpdir(), 'antigravity-codex-'));
        const totalTimeoutSeconds = input.timeoutSeconds ?? selection.maxTotalTimeoutSec ?? 1800;
        const silentTimeoutSeconds = Math.min(selection.timeoutSec ?? 300, totalTimeoutSeconds);
        const output = await runCodex({
          ...input,
          workspace,
          executionWorkspace: isolatedCopy?.copyWorkspace || workspace,
          isolatedCopy,
          selection,
          appliedReasoningEffort,
          silentTimeoutSeconds,
          totalTimeoutSeconds,
          runId: job.runId,
          signal: job.controller.signal,
          finalFile: path.join(scratch, 'summary.txt'),
          sessionAction,
          resumeThreadId: session?.threadId,
        });
        if (session && !output.spawnError && ['reported_done', 'blocked'].includes(output.status)) {
          const threadId = session.threadId ?? output.threadId;
          output.session = {
            key: sessionKey,
            action: sessionAction,
            indexUpdated: false,
            ...(session.modeUpgraded ? { modeUpgraded: true } : {}),
          };
          if (!isThreadId(threadId)) {
            output.session.message = 'Codex 未返回合法的会话 UUID，无法登记续聊。请先核对执行结果。';
          } else {
            try {
              session.save(threadId);
              output.session.indexUpdated = true;
            } catch {
              output.session.message = '无法写入续聊索引。本次任务回执仍有效，请先核对执行结果再决定后续操作。';
            }
          }
        }
        // 续聊失败时保留索引，交由调用方先核对实际结果。
        if (session?.threadId && output.status === 'failed' && !output.summary) {
          output.message = 'Codex 未能续聊此任务。请核对本地会话是否仍可用，以及 CLI 退出状态。';
        }
        return result(output, !['reported_done', 'completed_no_receipt'].includes(output.status));
      } finally {
        if (scratch) {
          try { rmSync(scratch, { recursive: true, force: true }); }
          catch (error) { console.error('Codex temporary directory cleanup failed:', error.code); }
        }
      }
    });

    if (lockRun.busy) {
      return result({ status: 'busy', message: '这个工作目录已有一项 Codex 派活在处理。', workspace }, true);
    }
    return lockRun.value;
  };
  if (sessionAction === 'finish') return execute();
  const job = startJob('codex', workspace, execute);
  return awaitJobOrDetach(job, input.background ? 0 : defaultDetachSeconds, extra.signal, true);
});

server.registerTool('delegate_dsh', {
  title: '交给 DSH（DeepSeek / Qwen）子代理',
  description: '将项目任务交给本机 DSH。返回 running_in_background 时，使用 wait_for_job 和相同 runId 获取最终回执。',
  inputSchema: z.object({
    workspace: z.string().min(1).describe('当前项目绝对路径'),
    background: z.boolean().optional().describe('立即返回运行编号，再用 wait_for_job 获取结果。'),
    task: z.string().trim().min(1).max(24000).describe('任务说明'),
    mode: z.enum(['read-only', 'workspace-write']).optional().describe('权限模式，默认沿用派活控制台设置'),
    provider: z.string().min(1).optional().describe('可选渠道覆盖，如 deepseek-official 或 qwen'),
    model: z.string().min(1).optional().describe('可选模型覆盖'),
    reasoningEffort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    timeoutSeconds: z.number().int().min(30).max(maxSeconds).optional(),
  }).strict(),
}, async (input, extra) => {
  let workspace;
  try { workspace = resolveWorkspace(input.workspace); }
  catch (error) { return result({ status: 'rejected', message: error.message }, true); }

  const dsh = readDshSettings();
  if (dsh?.enabled === false) {
    return result({
      status: 'rejected',
      failureCode: 'dsh_disabled',
      message: 'DSH 子代理已在派活控制台中停用，请先在控制台开启。',
    }, true);
  }

  const job = startJob('dsh', workspace, async (job) => {
    const lockRun = await withWorkspaceLock(workspace, async () => {
      if (job.controller.signal.aborted) return result({ status: 'cancelled', workspace }, true);
      let scratch;
      try {
        scratch = mkdtempSync(path.join(tmpdir(), 'antigravity-dsh-'));
        const mode = input.mode ?? dsh?.mode ?? 'read-only';
        const provider = input.provider ?? dsh?.provider;
        const model = input.model ?? dsh?.model;
        const output = await runDsh({
          workspace,
          task: input.task,
          mode,
          provider,
          model,
          reasoningEffort: input.reasoningEffort,
          timeoutSec: dsh?.timeoutSec,
          maxTotalTimeoutSec: input.timeoutSeconds ?? dsh?.maxTotalTimeoutSec,
          runId: job.runId,
          signal: job.controller.signal,
          scratch,
        });
        return result(output, output.status !== 'reported_done');
      } finally {
        if (scratch) {
          try { rmSync(scratch, { recursive: true, force: true }); }
          catch {}
        }
      }
    });
    if (lockRun.busy) return result({ status: 'busy', message: '这个工作目录已有派活在处理。', workspace }, true);
    return lockRun.value;
  });
  return awaitJobOrDetach(job, input.background ? 0 : defaultDetachSeconds, extra.signal, true);
});

server.registerTool('wait_for_job', {
  title: '等待后台派活回执',
  description: '用后台派活返回的 runId 等待最终回执。若仍在运行，继续使用相同 runId 等待。',
  inputSchema: z.object({
    runId: z.string().regex(uuidPattern),
    waitSeconds: z.number().int().min(0).max(maxWaitSeconds).optional().describe('本次等待秒数，默认 60 秒。0 表示立即查询。'),
  }).strict(),
  annotations: { readOnlyHint: true },
}, async ({ runId, waitSeconds = 60 }, extra) => {
  const id = runId.toLowerCase();
  const job = jobs.get(id);
  if (job) return awaitJobOrDetach(job, waitSeconds, extra.signal);

  const run = runMonitor.getRuns().runs.find(item => item.runId === id);
  if (!run) return result({ status: 'rejected', failureCode: 'job_not_found', runId: id, message: '找不到此运行编号，请核对监控历史和工作区后再决定是否重派。' }, true);
  return result({
    status: 'history_only', runId: id, lastStatus: run.status, workspace: run.workspace, summary: run.summary,
    message: '当前服务仅保有历史记录，请核对工作区和历史摘要。',
  });
});

server.registerTool('cancel_job', {
  title: '中止后台派活',
  description: '在用户要求停止执行时，按 runId 中止作业。此操作会停止实际执行。',
  inputSchema: z.object({ runId: z.string().regex(uuidPattern) }).strict(),
  annotations: { destructiveHint: true, idempotentHint: true },
}, async ({ runId }) => {
  const id = runId.toLowerCase();
  const job = jobs.get(id);
  if (!job || job.response) {
    return result({ status: 'rejected', failureCode: 'job_not_active', runId: id, message: '此作业已结束或不在当前服务进程中。' }, true);
  }
  const stopped = runMonitor.cancelRun(id);
  if (!stopped.ok) job.controller.abort();
  return result({ status: 'cancelling', runId: id });
});

server.registerTool('manage_isolated_copy', {
  title: '管理 Git 独立工作副本',
  description: '列出、合回（apply）或丢弃（discard）通过 isolation: git-copy 生成的 Git 独立工作副本。',
  inputSchema: z.object({
    action: z.enum(['list', 'apply', 'discard']).describe('list 查看待处理副本，apply 将副本净改动写回原工作区并清理，discard 丢弃副本改动并清理。'),
    runId: z.string().regex(uuidPattern, 'runId 必须是合法的 UUID。').optional().describe('apply 或 discard 时必须提供的副本 runId。'),
  }).strict(),
}, async (input) => {
  if (input.action === 'list') {
    return result({ status: 'ok', copies: listIsolatedCopies(dataDir) });
  }
  if (!input.runId) {
    return result({
      status: 'rejected',
      failureCode: 'missing_run_id',
      message: 'apply 或 discard 操作必须提供 runId。',
    }, true);
  }
  if (input.action === 'discard') {
    try {
      return result(discardIsolatedCopy({ dataDir, runId: input.runId }));
    } catch (error) {
      return result({ status: 'rejected', failureCode: error.code || 'isolation_discard_failed', message: error.message }, true);
    }
  }

  let meta;
  let validatedWorkspace;
  try {
    meta = readIsolatedMeta(dataDir, input.runId);
    validatedWorkspace = resolveWorkspace(meta.workspace);
  } catch (error) {
    return result({ status: 'rejected', failureCode: error.code || 'isolation_apply_failed', message: error.message }, true);
  }

  const locked = await withWorkspaceLock(validatedWorkspace, async () => {
    try {
      return result(await applyIsolatedCopy({ dataDir, runId: input.runId, targetWorkspace: validatedWorkspace }));
    } catch (error) {
      return result({ status: 'rejected', failureCode: error.code || 'isolation_apply_failed', message: error.message }, true);
    }
  });
  if (locked.busy) {
    return result({ status: 'busy', message: '目标工作区当前正有派活任务在运行，请稍后再合回副本。', workspace: validatedWorkspace }, true);
  }
  return locked.value;
});

await server.connect(new StdioServerTransport());
