import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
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

const version = '2.0.0';
const exe = process.env.CODEX_DELEGATE_EXE || 'codex';
const nativeExe = (process.env.CODEX_DELEGATE_NATIVE_EXE && existsSync(process.env.CODEX_DELEGATE_NATIVE_EXE))
  ? process.env.CODEX_DELEGATE_NATIVE_EXE
  : exe;
// 解析允许派活的父目录，使用真实路径判断工作区归属。
const allowedRoots = JSON.parse(process.env.CODEX_DELEGATE_ROOTS || '[]')
  .filter(root => path.isAbsolute(root) && existsSync(root))
  .map(root => realpathSync(root));
const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const pluginData = process.env.PLUGIN_DATA;
const dataDir = pluginData || pluginRoot;
const locks = path.join(dataDir, '.locks');
const receiptSchema = path.join(pluginRoot, 'receipt.schema.json');
const dshScript = path.join(pluginRoot, 'scripts', 'run-dsh-agent.ps1');
const windowsSandbox = process.env.CODEX_DELEGATE_WINDOWS_SANDBOX
  ?? (process.platform === 'win32' ? 'unelevated' : undefined);
const maxSeconds = 7200;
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

function runCodex({ workspace, task, mode, silentTimeoutSeconds, totalTimeoutSeconds, signal, finalFile, selection, appliedReasoningEffort, sessionAction, resumeThreadId }) {
  const { provider: requestedProvider, model: requestedModel, fastMode } = selection;
  const env = { ...process.env };
  for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) delete env[key];
  const configArgs = [
    ...routeConfigArgs(requestedProvider, workspace),
    // 对齐 Sol 模型目录的上下文上限和派活的自动压缩阈值。
    ...(requestedProvider === 'openai' && requestedModel === 'gpt-6.2-sol'
      ? ['-c', 'model_context_window=872000', '-c', 'model_auto_compact_token_limit=690000']
      : []),
    ...(process.platform === 'win32' && windowsSandbox ? ['-c', 'windows.sandbox=' + JSON.stringify(windowsSandbox)] : []),
  ];
  const modelArgs = [
    ...codexModelArgs(selection),
    ...(appliedReasoningEffort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(appliedReasoningEffort)] : []),
    ...(requestedProvider === 'openai' && fastMode ? ['-c', 'service_tier="priority"'] : []),
  ];
  const execArgs = ['--ask-for-approval', 'never', 'exec'];
  const outputArgs = ['--output-schema', receiptSchema, '--output-last-message', finalFile];
  // 沙盒模式和工作目录属于 exec，续聊时必须放在 resume 子命令之前。
  const args = resumeThreadId
    ? [...execArgs, '--sandbox', mode, '--cd', workspace, 'resume', ...configArgs,
      '--skip-git-repo-check', '--json', ...modelArgs, ...outputArgs, resumeThreadId, '-']
    : [...execArgs, ...(sessionAction ? [] : ['--ephemeral']), ...configArgs,
      '--sandbox', mode, '--skip-git-repo-check', '--json', ...modelArgs, '--cd', workspace, ...outputArgs, '-'];
  const instructions = [
    '你是 Codex 执行者。按当前项目规则和已授权范围完成下方任务。',
    '保护用户已有改动。使用项目的相关验证入口。回报改动文件、已执行的测试及结果、未完成事项。',
    '最终回执给调用方验收。实质工作已执行并满足任务单才填 done，其他情况填 blocked。',
    mode === 'read-only' ? '本次只读。' : '文件改动限制在任务单声明并经用户授权的范围。',
    '', task,
  ].join('\n');
  return new Promise(resolve => {
    const engine = requestedProvider === 'openai' ? nativeExe : exe;
    const worker = spawn(engine, args, { cwd: workspace, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env });
    let cancellation = null;
    let spawnError = null;
    let threadId = null;
    let observedThreadId = resumeThreadId?.toLowerCase();
    let threadMismatch = false;
    let turn = null;
    let failureCode = null;
    const changes = new Map();
    const commands = [];
    const lines = createInterface({ input: worker.stdout });

    const stop = reason => {
      if (cancellation) return;
      cancellation = reason;
      killProcessTree(worker);
    };
    const cancel = () => stop('cancelled');

    let silentTimer;
    const armSilentTimer = () => {
      if (silentTimer) clearTimeout(silentTimer);
      if (silentTimeoutSeconds > 0) {
        silentTimer = setTimeout(() => stop('timed_out'), silentTimeoutSeconds * 1000);
      }
    };
    armSilentTimer();
    const totalTimer = setTimeout(() => stop('timed_out'), totalTimeoutSeconds * 1000);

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
      if (event.type === 'turn.completed' || event.type === 'turn.failed') turn = event.type;
      if (event.type === 'error' || event.type === 'turn.failed') {
        const message = event.message || event.error?.message || '';
        if (typeof message === 'string' && message.includes('model_not_in_accessible_catalog')) {
          failureCode = 'model_not_in_accessible_catalog';
        } else if (typeof message === 'string') {
          const code = message.match(/"code"\s*:\s*"([a-zA-Z0-9_.-]{1,60})"/)?.[1];
          if (code && !failureCode) failureCode = code;
        }
      }
      if (event.type !== 'item.completed') return;
      const item = event.item;
      if (item?.type === 'file_change') {
        for (const change of item.changes || []) if (change.path) changes.set(change.path, change.kind);
      }
      if (item?.type === 'command_execution') {
        commands.push({ status: item.status ?? null, exitCode: item.exit_code ?? null });
      }
    });

    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    worker.on('error', e => { spawnError = codePattern.test(e.code || '') ? e.code : 'spawn_failed'; });
    worker.stdin.on('error', () => {});
    worker.on('close', (exitCode, termSignal) => {
      clearTimeout(totalTimer);
      if (silentTimer) clearTimeout(silentTimer);
      signal?.removeEventListener('abort', cancel);
      lines.close();
      let raw = '';
      let readError;
      try {
        raw = readFileSync(finalFile, 'utf8');
      } catch (error) {
        readError = error;
      }
      const interpreted = interpretReceipt({ raw, readError, spawnError, cancellation, exitCode, turn });
      const { status, summary } = interpreted;
      spawnError = interpreted.spawnError;
      const mismatch = threadMismatch ? {
        status: 'rejected',
        failureCode: 'session_thread_mismatch',
        message: 'Codex 返回的会话 ID 与本次任务的会话 ID 不一致，续聊索引未更新。请先核对执行结果。',
      } : {};
      resolve({
        status, exitCode, termSignal, spawnError, threadId, workspace, mode,
        requestedModel, requestedProvider, fastMode: Boolean(requestedProvider === 'openai' && fastMode),
        reasoningEffortMode: selection.effort, appliedReasoningEffort, failureCode, summary,
        fileChangeEvents: Array.from(changes, ([file, kind]) => ({ file, kind })).slice(0, 120),
        commands: commands.slice(-40),
        ...mismatch,
      });
    });
    worker.stdin.end(instructions, 'utf8');
  });
}

function runDsh({ workspace, task, mode, provider, model, reasoningEffort, timeoutSec, maxTotalTimeoutSec, signal, scratch }) {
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

  return new Promise(resolve => {
    const worker = spawn('powershell.exe', psArgs, { cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let cancellation = null;
    let spawnError = null;
    const stop = reason => {
      if (cancellation) return;
      cancellation = reason;
      killProcessTree(worker);
    };
    const cancel = () => stop('cancelled');
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    worker.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); if (stdout.length > 32000) stdout = stdout.slice(-32000); });
    worker.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
    worker.on('error', e => { spawnError = codePattern.test(e.code || '') ? e.code : 'spawn_failed'; });
    worker.on('close', (exitCode, termSignal) => {
      signal?.removeEventListener('abort', cancel);
      let output = '';
      try {
        if (existsSync(outputFile)) output = readFileSync(outputFile, 'utf8').trim();
      } catch {}
      const summary = (output || stdout.trim() || stderr.trim()).slice(0, 16000);
      const status = cancellation
        || (exitCode === 0 ? 'reported_done' : exitCode === 124 ? 'timed_out' : exitCode === 42 ? 'rejected' : 'failed');
      resolve({ status, exitCode, termSignal, spawnError, workspace, mode, provider, model, summary });
    });
  });
}

const server = new McpServer({ name: 'codex-delegate', version }, {
  instructions: 'Antigravity 规划与验收，通过本机 Codex 或 DSH（DeepSeek / Qwen）执行用户授权的项目任务。使用当前项目的绝对路径。',
});

const { readSelection, availableEfforts, readDshSettings } = registerModelSettings(server, pluginRoot, dataDir, result, exe, nativeExe);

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
  description: '交给本机 Codex 处理当前项目的一项明确任务。支持目录白名单、并发锁、结构化回执、极速模式与双保险超时。',
  inputSchema: z.object({
    workspace: z.string().min(1).describe('当前项目绝对路径'),
    task: z.string().trim().max(24000).optional().describe('任务单和验收标准。仅 finish 可省略，其他调用必须提供非空任务。'),
    mode: z.enum(['read-only', 'workspace-write']).default('read-only').describe('是否已获项目编辑授权'),
    reasoningEffort: z.enum(reasoningEfforts).optional().describe('面板设为自动强度时，由 Gemini 按本项任务难度从模型的支持档位中选择。'),
    timeoutSeconds: z.number().int().min(20).max(maxSeconds).optional().describe('可选的总时长上限（秒），默认使用派活控制台配置'),
    conversationId: z.string().regex(uuidPattern, 'conversationId 必须是 UUID。').optional().describe('当前 Antigravity Gemini 对话的 UUID，由调用方显式提供。与 sessionKey 成对使用。'),
    sessionKey: z.string().regex(sessionKeyPattern).optional().describe('当前对话内的任务 key，1–64 位 ASCII 字母、数字、下划线或连字符。'),
    sessionAction: z.enum(['start', 'resume', 'finish']).optional().describe('start 登记新任务，resume 续聊已登记任务，finish 结束续聊。提供 conversationId 和 sessionKey 时默认 start。'),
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

  mkdirSync(locks, { recursive: true });
  const identity = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  const key = createHash('sha256').update(identity).digest('hex');
  const lock = path.join(locks, key + '.lock');
  let descriptor;
  try { descriptor = openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') return result({ status: 'busy', message: '这个工作目录已有一项 Codex 派活在处理。', workspace }, true);
    throw error;
  }

  let scratch;
  try {
    let session;
    if (sessionAction) {
      try {
        session = prepareTaskSession({
          dataDir, workspaceId: key, conversationId, sessionKey, sessionAction,
          provider: selection?.provider, model: selection?.model, mode: input.mode,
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
    scratch = mkdtempSync(path.join(tmpdir(), 'antigravity-codex-'));
    const totalTimeoutSeconds = input.timeoutSeconds ?? selection.maxTotalTimeoutSec ?? 1800;
    const silentTimeoutSeconds = Math.min(selection.timeoutSec ?? 300, totalTimeoutSeconds);
    const output = await runCodex({
      ...input,
      workspace,
      selection,
      appliedReasoningEffort,
      silentTimeoutSeconds,
      totalTimeoutSeconds,
      signal: extra.signal,
      finalFile: path.join(scratch, 'summary.txt'),
      sessionAction,
      resumeThreadId: session?.threadId,
    });
    if (session && !output.spawnError && ['reported_done', 'blocked'].includes(output.status)) {
      const threadId = session.threadId ?? output.threadId;
      output.session = { key: sessionKey, action: sessionAction, indexUpdated: false };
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
    return result(output, output.status !== 'reported_done');
  } finally {
    if (scratch) {
      try { rmSync(scratch, { recursive: true, force: true }); }
      catch (error) { console.error('Codex temporary directory cleanup failed:', error.code); }
    }
    closeSync(descriptor);
    unlinkSync(lock);
  }
});

server.registerTool('delegate_dsh', {
  title: '交给 DSH（DeepSeek / Qwen）子代理',
  description: '通过本机 DSH（DeepSeek Harness / Qwen）在白名单项目目录下执行轻量或可并发任务。',
  inputSchema: z.object({
    workspace: z.string().min(1).describe('当前项目绝对路径'),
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
      signal: extra.signal,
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

await server.connect(new StdioServerTransport());
