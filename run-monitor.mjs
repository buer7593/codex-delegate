import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const maxRuns = 20;
const maxCommands = 40;
const maxThoughts = 12;
const maxFileChanges = 120;
const maxCommandLength = 240;
const maxThoughtLength = 240;
const maxSummaryLength = 4000;
const maxDiffLength = 24000;
const maxTaskPreviewLength = 140;
const maxTaskTextLength = 800;

function isActiveStatus(status) {
  return status === 'running' || status === 'cancelling';
}

function advanceProgress(run) {
  if (run.status !== 'running') return;
  const thoughtBoost = (run.thoughts?.length || 0) * 4;
  const stepBoost = run.commands.length * 6 + run.fileChanges.length * 5 + thoughtBoost;
  run.progress = Math.min(92, Math.max(run.progress, 12 + stepBoost));
}

function normalizeUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const inputTokens = Math.max(0, Number(rawUsage.input_tokens ?? rawUsage.inputTokens ?? 0) || 0);
  const cachedInputTokens = Math.max(0, Number(rawUsage.cached_input_tokens ?? rawUsage.cachedInputTokens ?? 0) || 0);
  const outputTokens = Math.max(0, Number(rawUsage.output_tokens ?? rawUsage.outputTokens ?? 0) || 0);
  const cacheHitPercent = inputTokens > 0
    ? Number(Math.min(100, (cachedInputTokens / inputTokens) * 100).toFixed(1))
    : 0;
  return { inputTokens, cachedInputTokens, outputTokens, cacheHitPercent };
}

// 异步采集当前 Git 工作区 Diff，非 Git 仓库或失败时静默返回空字符串。
export function captureWorkspaceDiff(workspace) {
  return new Promise((resolve) => {
    if (!workspace) return resolve('');
    execFile(
      'git',
      ['-C', workspace, 'diff', '--no-color', '--unified=3'],
      { timeout: 2500, maxBuffer: 512 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error || typeof stdout !== 'string') return resolve('');
        resolve(stdout.slice(0, maxDiffLength));
      },
    );
  });
}

function settlePendingCommands(run, endTime, fallbackStatus) {
  for (const cmd of run.commands || []) {
    if (cmd.status === 'in_progress') {
      cmd.status = fallbackStatus;
    }
    if (!cmd.finishedAt) {
      cmd.finishedAt = cmd.startedAt || endTime;
    }
  }
}

// 创建派单实时监控器，负责记录执行进度、命令流、文件变更、单次 Token 用量与中止控制。
export function createRunMonitor(dataDir) {
  const filePath = path.join(dataDir, 'monitor-runs.json');
  const activeCancels = new Map();
  let runs = loadRuns();
  if (reconcileOrphanRuns()) {
    saveRuns();
  }

  function loadRuns() {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed.slice(0, maxRuns);
    } catch {
      return [];
    }
  }

  // 服务重启后，前一次进程遗留的 running/cancelling 记录已无存活子进程，自动收尾避免界面一直计时。
  function reconcileOrphanRuns() {
    let changed = false;
    const now = Date.now();
    for (const run of runs) {
      if (!isActiveStatus(run?.status)) continue;
      const endTime = run.updatedAt || now;
      run.status = 'cancelled';
      run.progress = 100;
      run.finishedAt = run.finishedAt || endTime;
      run.updatedAt = now;
      if (!run.summary) {
        run.summary = '所属派活进程已重启或退出，该任务已自动收尾为已中止。';
      }
      settlePendingCommands(run, endTime, 'cancelled');
      changed = true;
    }
    return changed;
  }

  function saveRuns() {
    try {
      mkdirSync(dataDir, { recursive: true });
      const temp = `${filePath}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(runs.slice(0, maxRuns), null, 2) + '\n', 'utf8');
      try {
        renameSync(temp, filePath);
      } catch (error) {
        try { unlinkSync(temp); } catch {}
        throw error;
      }
    } catch {
      // 监控落盘失败不影响主派活流程。
    }
  }

  function findRun(runId) {
    return runs.find((item) => item.runId === runId);
  }

  return {
    startRun({ executor, workspace, mode, isolation, provider, model, reasoningEffort, fastMode, taskPreview, taskText, cancel }) {
      const runId = randomUUID();
      const now = Date.now();
      if (typeof cancel === 'function') {
        activeCancels.set(runId, cancel);
      }
      const wsKey = String(workspace || '').toLowerCase();
      const round = runs.filter((item) => String(item.workspace || '').toLowerCase() === wsKey).length + 1;
      const entry = {
        runId,
        round,
        executor: executor || 'codex',
        workspace: workspace || '',
        mode: mode || 'read-only',
        isolation: isolation || 'direct',
        provider: provider || '',
        model: model || '',
        reasoningEffort: reasoningEffort || '',
        fastMode: Boolean(fastMode),
        taskPreview: String(taskPreview || '').slice(0, maxTaskPreviewLength),
        taskText: String(taskText || taskPreview || '').slice(0, maxTaskTextLength),
        status: 'running',
        progress: 8,
        exitCode: null,
        thoughts: [],
        commands: [],
        fileChanges: [],
        diff: '',
        usage: null,
        summary: '',
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      };
      runs.unshift(entry);
      if (runs.length > maxRuns) runs.length = maxRuns;
      saveRuns();
      return runId;
    },

    recordThought(runId, text) {
      const run = findRun(runId);
      if (!run) return;
      const clean = String(text || '').trim();
      if (!clean) return;
      if (clean.startsWith('{') && clean.includes('"taskStatus"')) return;
      const snippet = clean.slice(0, maxThoughtLength);
      if (!Array.isArray(run.thoughts)) run.thoughts = [];
      if (run.thoughts.at(-1)?.text === snippet) return;
      run.thoughts.push({ text: snippet, timestamp: Date.now() });
      if (run.thoughts.length > maxThoughts) {
        run.thoughts = run.thoughts.slice(-maxThoughts);
      }
      advanceProgress(run);
      run.updatedAt = Date.now();
      saveRuns();
    },

    recordCommand(runId, { id, command, status, exitCode }) {
      const run = findRun(runId);
      if (!run) return;
      const now = Date.now();
      const cmdText = String(command || '').slice(0, maxCommandLength);
      const existing = id ? run.commands.find((item) => item.id === id) : null;
      if (existing) {
        if (cmdText) existing.command = cmdText;
        if (status !== undefined) existing.status = status;
        if (exitCode !== undefined) existing.exitCode = exitCode;
        if (status && status !== 'in_progress' && !existing.finishedAt) {
          existing.finishedAt = now;
        }
      } else {
        run.commands.push({
          id: id ?? null,
          command: cmdText,
          status: status ?? null,
          exitCode: exitCode ?? null,
          startedAt: now,
          finishedAt: status === 'in_progress' ? null : now,
        });
        if (run.commands.length > maxCommands) {
          run.commands = run.commands.slice(-maxCommands);
        }
      }
      advanceProgress(run);
      run.updatedAt = now;
      saveRuns();
    },

    recordFileChanges(runId, changes = []) {
      const run = findRun(runId);
      if (!run || !Array.isArray(changes) || !changes.length) return;
      const merged = new Map(run.fileChanges.map((item) => [item.file, item.kind]));
      for (const change of changes) {
        const file = change?.file || change?.path;
        if (file) merged.set(file, change.kind ?? null);
      }
      run.fileChanges = Array.from(merged, ([file, kind]) => ({ file, kind })).slice(0, maxFileChanges);
      advanceProgress(run);
      run.updatedAt = Date.now();
      saveRuns();
    },

    recordUsage(runId, rawUsage) {
      const usage = normalizeUsage(rawUsage);
      if (!usage) return null;
      const run = findRun(runId);
      if (run) {
        run.usage = usage;
        run.updatedAt = Date.now();
        saveRuns();
      }
      return usage;
    },

    finishRun(runId, { status, exitCode, summary, usage, diff }) {
      activeCancels.delete(runId);
      const run = findRun(runId);
      if (!run) return;
      const now = Date.now();
      const finalStatus = status || 'failed';
      run.status = finalStatus;
      run.progress = 100;
      run.exitCode = exitCode ?? null;
      run.summary = String(summary || '').slice(0, maxSummaryLength);
      run.diff = String(diff || '').slice(0, maxDiffLength);
      if (usage !== undefined && usage !== null) {
        run.usage = usage;
      }
      settlePendingCommands(run, now, ['cancelled', 'timed_out', 'failed', 'rejected'].includes(finalStatus) ? finalStatus : 'completed');
      run.finishedAt = now;
      run.updatedAt = now;
      saveRuns();
    },

    cancelRun(runId) {
      const run = findRun(runId);
      const cancel = activeCancels.get(runId);
      if (!run || !isActiveStatus(run.status)) {
        return { ok: false, message: '该派单已结束或不支持中止。' };
      }
      const now = Date.now();
      if (!cancel) {
        activeCancels.delete(runId);
        run.status = 'cancelled';
        run.progress = 100;
        run.finishedAt = run.finishedAt || now;
        run.updatedAt = now;
        if (!run.summary) run.summary = '任务已手动收尾为已中止。';
        settlePendingCommands(run, now, 'cancelled');
        saveRuns();
        return { ok: true, runId };
      }
      run.status = 'cancelling';
      run.updatedAt = now;
      saveRuns();
      try {
        cancel();
      } catch {
        // 忽略中止回调内部异常。
      }
      return { ok: true, runId };
    },

    getRuns() {
      const now = Date.now();
      const sorted = [...runs].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      const activeCount = sorted.filter((item) => isActiveStatus(item.status)).length;
      const snapshot = sorted.map((item) => ({
        ...item,
        thoughts: (item.thoughts || []).map((t) => ({ ...t })),
        commands: item.commands.map((cmd) => ({ ...cmd })),
        fileChanges: item.fileChanges.map((fc) => ({ ...fc })),
        usage: item.usage ? { ...item.usage } : null,
        elapsedMs: Math.max(0, (item.finishedAt ?? now) - (item.startedAt || now)),
      }));
      return { activeCount, runs: snapshot };
    },
  };
}
