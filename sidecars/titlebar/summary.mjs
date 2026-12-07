import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

const activeStatuses = new Set(['running', 'cancelling']);
const finishedStatuses = new Set(['reported_done', 'completed_no_receipt', 'failed', 'timed_out', 'blocked', 'cancelled', 'rejected']);
const genericDirs = new Set(['worktree', 'client', 'src', 'app', 'web', 'frontend', 'backend', 'server', 'repo', 'data', 'dist', 'build']);
const number = (value, max) => Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value))) : 0;

function singleLine(text, maxLen) {
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + '…' : cleaned;
}

function projectDisplayName(ws) {
  if (typeof ws !== 'string' || !ws) return '';
  const parts = ws.replace(/\\/g, '/').split('/').filter(Boolean);
  const last = parts.at(-1) || ws;
  if (parts.length >= 2 && genericDirs.has(last.toLowerCase())) {
    return `${parts.at(-2)} / ${last}`;
  }
  return last;
}

function cleanTaskTitle(rawTask, project) {
  const firstLine = String(rawTask || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || '';
  if (!firstLine) return project || '派活任务';

  const cleaned = firstLine
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/^\d+[.)、]\s+/, '')
    .replace(/^(?:目标|任务|需求|说明|内容|Goal|Task|Objective|Summary)\s*[:：]\s*/i, '')
    .replace(/^请在(?:本地)?(?:工作树|目录|仓库|工作区)\s*[^\s（(]+(?:\s*[（(][^）)]*[）)])?\s*/i, '')
    .replace(/^(?:在|于)\s*[A-Za-z]:\\[^\s，。,；;（(]+(?:\s*[（(][^）)]*[）)])?\s*(?:中|里|下)?\s*/i, '')
    .replace(/[（(]\s*(?:分支|branch|HEAD|clean|dirty)[^）)]*[）)]/gi, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[A-Za-z]:(?:\\|\/)[^\s"'`<>|]+(?:\\|\/)([^\s"'`<>|\\/:]+)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || project || '派活任务';
}

function isLockedActive(dataDir, run) {
  if (!activeStatuses.has(run.status) || typeof run.workspace !== 'string' || !isAbsolute(run.workspace)) return false;
  const identity = process.platform === 'win32' ? run.workspace.toLowerCase() : run.workspace;
  const key = createHash('sha256').update(identity).digest('hex');
  return existsSync(join(dataDir, '.locks', key + '.lock'));
}

function formatRunSummary(run, isActive, now) {
  const cmds = Array.isArray(run.commands) ? run.commands : [];
  const files = Array.isArray(run.fileChanges) ? run.fileChanges : [];
  const lastCmd = cmds.length ? cmds[cmds.length - 1] : null;
  const filesList = files
    .slice(0, 4)
    .map((f) => singleLine(basename(String(f?.file || f?.path || '')), 28))
    .filter(Boolean)
    .join(', ');
  const project = projectDisplayName(run.workspace);
  const status = isActive ? run.status : (finishedStatuses.has(run.status) ? run.status : 'cancelled');

  return {
    executor: run.executor === 'dsh' ? 'DSH' : 'Codex',
    status,
    isActive,
    project: singleLine(project, 30),
    title: singleLine(cleanTaskTitle(run.taskPreview || run.taskText, project), 64),
    model: singleLine(run.model || 'auto', 32),
    progress: status === 'running' || status === 'cancelling' ? number(run.progress, 100) : 100,
    elapsed: number(((isActive ? now : (run.finishedAt ?? run.updatedAt ?? now)) - (run.startedAt || now)) / 1000, 86400),
    cache: run.usage && Number.isFinite(run.usage.cacheHitPercent) ? number(run.usage.cacheHitPercent, 100) : null,
    cmdCount: cmds.length,
    latestCmd: singleLine(lastCmd?.command || '', 72),
    fileCount: files.length,
    filesPreview: singleLine(filesList, 72),
    summaryPreview: singleLine(run.summary || '', 72),
  };
}

export function readSummary(dataDir, now = Date.now()) {
  const file = join(dataDir, 'monitor-runs.json');
  let runs = [];
  try {
    if (statSync(file).size <= 2 * 1024 * 1024) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) runs = parsed.slice(0, 20).filter((run) => run && typeof run === 'object');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') return { available: false, count: 0, run: null, runs: [] };
  }

  const activeItems = [];
  const historyItems = [];
  for (const item of runs) {
    if (isLockedActive(dataDir, item)) activeItems.push(formatRunSummary(item, true, now));
    else historyItems.push(formatRunSummary(item, false, now));
  }

  const ordered = [...activeItems, ...historyItems].slice(0, 4);
  const primary = ordered[0] ?? null;
  if (!primary) return { available: true, count: 0, run: null, runs: [] };

  return {
    available: true,
    count: activeItems.length,
    run: {
      executor: primary.executor,
      status: primary.status,
      progress: primary.progress,
      elapsed: primary.elapsed,
      cache: primary.cache,
    },
    runs: ordered,
  };
}
