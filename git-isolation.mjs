import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { uuidPattern } from './task-sessions.mjs';

const maxIsolatedDiffLength = 24000;
const maxReportedChangedFiles = 120;

function isolationError(code, message) {
  return Object.assign(new Error(message), { code });
}

function execGit(args, { cwd, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      { cwd, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message || '').trim();
          reject(Object.assign(new Error(detail || 'Git 命令执行失败'), { cause: error, stderr: detail }));
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      },
    );
  });
}

// 解析 `git status --porcelain=v1 -z` 输出，兼容空格、中文路径以及 R/C 重命名双路径。
export function parsePorcelainZ(raw) {
  if (!raw) return [];
  const tokens = raw.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const file = token.slice(3);
    const hasRenameOrCopy = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    let origFile = null;
    if (hasRenameOrCopy && i + 1 < tokens.length) {
      origFile = tokens[i + 1] || null;
      i += 1;
    }
    entries.push({ xy, status: xy.trim() || xy, file, origFile });
  }
  return entries;
}

function resolveSafeChild(root, relativeFile) {
  const normalized = relativeFile.split('/').join(path.sep);
  const full = path.resolve(root, normalized);
  const rel = path.relative(root, full);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw isolationError('git_isolation_invalid_path', `检测到越界路径：${relativeFile}`);
  }
  return full;
}

function realPathNormalized(target) {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(target) : realpathSync(target);
  } catch {
    return realpathSync(target);
  }
}

function samePath(left, right) {
  if (!left || !right) return false;
  const normLeft = existsSync(left) ? realPathNormalized(left) : left;
  const normRight = existsSync(right) ? realPathNormalized(right) : right;
  return process.platform === 'win32'
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

function assertValidRunId(runId) {
  if (typeof runId !== 'string' || !uuidPattern.test(runId)) {
    throw isolationError('invalid_isolation_run_id', 'runId 必须是合法的 UUID。');
  }
}

function isolatedRootDir(dataDir) {
  return path.join(dataDir, 'isolated-workspaces');
}

function metaFilePath(dataDir, runId) {
  assertValidRunId(runId);
  return path.join(isolatedRootDir(dataDir), `${runId}.json`);
}

function writeMetaAtomic(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  try {
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

export function readIsolatedMeta(dataDir, runId) {
  const file = metaFilePath(dataDir, runId);
  if (!existsSync(file)) {
    throw isolationError('isolation_copy_not_found', `未找到编号为 ${runId} 的 Git 独立工作副本。`);
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.copyRepoRoot || !parsed.repoRoot) {
      throw new Error('invalid meta');
    }
    return parsed;
  } catch (error) {
    if (error.code === 'isolation_copy_not_found') throw error;
    throw isolationError('isolation_meta_invalid', `独立工作副本 ${runId} 的元数据已损坏。`);
  }
}

function cleanupCopyArtifacts(dataDir, runId, copyRepoRoot) {
  if (copyRepoRoot) {
    try { rmSync(copyRepoRoot, { recursive: true, force: true }); } catch {}
  }
  try {
    const file = metaFilePath(dataDir, runId);
    if (existsSync(file)) unlinkSync(file);
  } catch {}
}

// 前置检查 Git 工作区健康状态，避免带着损坏仓库或未初始化子模块启动隔离写入。
export async function inspectGitWorkspace(workspace) {
  const callerWorkspace = realpathSync(workspace);
  const realWorkspace = realPathNormalized(workspace);
  let insideTree;
  try {
    ({ stdout: insideTree } = await execGit(['-C', realWorkspace, 'rev-parse', '--is-inside-work-tree']));
  } catch {
    throw isolationError('git_isolation_requires_repo', '启用 Git 独立工作副本要求目标工作区位于有效的 Git 仓库中。');
  }
  if (insideTree.trim() !== 'true') {
    throw isolationError('git_isolation_requires_repo', '目标工作区不在 Git 工作树中，无法使用 git-copy 隔离模式。');
  }

  let repoRootRaw;
  try {
    ({ stdout: repoRootRaw } = await execGit(['-C', realWorkspace, 'rev-parse', '--show-toplevel']));
  } catch {
    throw isolationError('git_isolation_requires_repo', '无法定位当前工作区所属的 Git 仓库根目录。');
  }
  const repoRoot = realPathNormalized(repoRootRaw.trim());

  let headStdout;
  try {
    ({ stdout: headStdout } = await execGit(['-C', repoRoot, 'rev-parse', '--verify', 'HEAD']));
  } catch {
    throw isolationError('git_isolation_unborn_head', '当前 Git 仓库尚未产生任何提交（HEAD 无效），请先提交一次再启用 git-copy 隔离。');
  }
  const headSha = headStdout.trim();

  if (existsSync(path.join(repoRoot, '.gitmodules'))) {
    let subStdout = '';
    try {
      ({ stdout: subStdout } = await execGit(['-C', repoRoot, 'submodule', 'status']));
    } catch {
      throw isolationError('git_isolation_uninitialized_submodule', '无法检查当前仓库的 Git 子模块状态。');
    }
    const uninitialized = subStdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.startsWith('-'));
    if (uninitialized.length > 0) {
      throw isolationError('git_isolation_uninitialized_submodule', '仓库存在未初始化的 Git 子模块，请先执行 git submodule update --init 或改用 direct 模式。');
    }
  }

  const relativeSubdir = path.relative(repoRoot, realWorkspace);
  return { workspace: callerWorkspace, repoRoot, headSha, relativeSubdir };
}

// 将源仓库中的局部改动集合同步到目标目录（用于启动副本基线或最终回写）。
function syncEntriesBetweenDirs(sourceRoot, targetRoot, entries) {
  const touched = [];
  for (const entry of entries) {
    if (entry.origFile && (entry.xy[0] === 'R' || entry.xy[1] === 'R')) {
      const oldTarget = resolveSafeChild(targetRoot, entry.origFile);
      if (existsSync(oldTarget)) {
        rmSync(oldTarget, { force: true });
        touched.push({ file: entry.origFile, action: 'deleted' });
      }
    }
    const src = resolveSafeChild(sourceRoot, entry.file);
    const dst = resolveSafeChild(targetRoot, entry.file);
    if (existsSync(src)) {
      const stat = lstatSync(src);
      if (stat.isDirectory()) continue;
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      touched.push({ file: entry.file, action: 'written' });
    } else if (existsSync(dst)) {
      rmSync(dst, { force: true });
      touched.push({ file: entry.file, action: 'deleted' });
    }
  }
  return touched;
}

// 创建隔离 Git 工作副本并携带当前未提交改动与基线提交。
export async function createIsolatedCopy({ workspace, dataDir, runId = randomUUID() }) {
  assertValidRunId(runId);
  const inspected = await inspectGitWorkspace(workspace);
  const baseDir = isolatedRootDir(dataDir);
  mkdirSync(baseDir, { recursive: true });
  const copyRepoRoot = path.join(baseDir, runId);
  const copyWorkspace = inspected.relativeSubdir
    ? path.join(copyRepoRoot, inspected.relativeSubdir)
    : copyRepoRoot;

  try {
    await execGit(['clone', '--no-checkout', '--local', '--no-hardlinks', inspected.repoRoot, copyRepoRoot]);
    await execGit(['-C', copyRepoRoot, 'checkout', '--detach', inspected.headSha]);

    const { stdout: statusStdout } = await execGit(['-C', inspected.repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const pendingEntries = parsePorcelainZ(statusStdout);
    syncEntriesBetweenDirs(inspected.repoRoot, copyRepoRoot, pendingEntries);

    await execGit(['-C', copyRepoRoot, 'add', '-A']);
    await execGit([
      '-C', copyRepoRoot,
      '-c', 'user.name=codex-delegate',
      '-c', 'user.email=local@codex-delegate',
      '-c', 'commit.gpgsign=false',
      '-c', 'tag.gpgsign=false',
      'commit', '--allow-empty', '-m', 'codex-delegate baseline',
    ]);

    const meta = {
      runId,
      workspace: inspected.workspace,
      repoRoot: inspected.repoRoot,
      copyRepoRoot,
      copyWorkspace,
      relativeSubdir: inspected.relativeSubdir,
      headSha: inspected.headSha,
      carriedEntriesCount: pendingEntries.length,
      changedFilesCount: 0,
      createdAt: Date.now(),
    };
    writeMetaAtomic(metaFilePath(dataDir, runId), meta);
    return meta;
  } catch (error) {
    cleanupCopyArtifacts(dataDir, runId, copyRepoRoot);
    if (error.code) throw error;
    throw isolationError('git_isolation_setup_failed', `创建 Git 独立工作副本失败：${error.message}`);
  }
}

// 收集隔离副本中相对于基线的净变动；无改动时自动清理副本。
export async function collectIsolatedResult({ dataDir, runId, copyInfo, maxDiffLength = maxIsolatedDiffLength }) {
  assertValidRunId(runId);
  const copyRepoRoot = copyInfo.copyRepoRoot;
  const { stdout: statusStdout } = await execGit(['-C', copyRepoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries = parsePorcelainZ(statusStdout);

  if (entries.length === 0) {
    cleanupCopyArtifacts(dataDir, runId, copyRepoRoot);
    return {
      diff: '',
      isolation: {
        mode: 'git-copy',
        runId,
        copyPath: null,
        hasChanges: false,
        changedFiles: [],
        cleanedUp: true,
      },
    };
  }

  let diff = '';
  try {
    // 临时暂存新建与修改文件，确保新增文件也能进入 unified diff 供实时监控查看。
    await execGit(['-C', copyRepoRoot, 'add', '-A']);
    const { stdout: diffStdout } = await execGit(['-C', copyRepoRoot, 'diff', '--cached', '--no-color', '--unified=3', 'HEAD']);
    diff = diffStdout.slice(0, maxDiffLength);
  } catch {
    try {
      const { stdout: fallbackDiff } = await execGit(['-C', copyRepoRoot, 'diff', '--no-color', '--unified=3', 'HEAD']);
      diff = fallbackDiff.slice(0, maxDiffLength);
    } catch {
      diff = '';
    }
  }

  const changedFiles = entries
    .map(item => ({ file: item.file, status: item.status }))
    .slice(0, maxReportedChangedFiles);

  try {
    const meta = readIsolatedMeta(dataDir, runId);
    writeMetaAtomic(metaFilePath(dataDir, runId), {
      ...meta,
      changedFilesCount: entries.length,
      updatedAt: Date.now(),
    });
  } catch {}

  return {
    diff,
    isolation: {
      mode: 'git-copy',
      runId,
      copyPath: copyInfo.copyWorkspace,
      hasChanges: true,
      changedFiles,
      cleanedUp: false,
    },
  };
}

// 列出当前仍保留待处理的独立工作副本。
export function listIsolatedCopies(dataDir) {
  const dir = isolatedRootDir(dataDir);
  if (!existsSync(dir)) return [];
  const items = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const runId = name.slice(0, -5);
    if (!uuidPattern.test(runId)) continue;
    try {
      const meta = readIsolatedMeta(dataDir, runId);
      items.push({
        runId: meta.runId,
        workspace: meta.workspace,
        copyPath: meta.copyWorkspace,
        changedFilesCount: meta.changedFilesCount || 0,
        carriedEntriesCount: meta.carriedEntriesCount || 0,
        createdAt: meta.createdAt || null,
        exists: existsSync(meta.copyRepoRoot),
      });
    } catch {}
  }
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return items;
}

// 将隔离副本内相对于基线的改动回写到原工作区并清理副本。
export async function applyIsolatedCopy({ dataDir, runId, targetWorkspace }) {
  const meta = readIsolatedMeta(dataDir, runId);
  if (targetWorkspace && !samePath(meta.workspace, realpathSync(targetWorkspace))) {
    throw isolationError('isolation_workspace_mismatch', '待合回的副本工作区与校验目录不一致。');
  }
  if (!existsSync(meta.copyRepoRoot)) {
    throw isolationError('isolation_copy_missing', `独立工作副本目录已不存在：${meta.copyRepoRoot}`);
  }
  const { stdout: statusStdout } = await execGit(['-C', meta.copyRepoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const entries = parsePorcelainZ(statusStdout);
  const appliedFiles = syncEntriesBetweenDirs(meta.copyRepoRoot, meta.repoRoot, entries);
  cleanupCopyArtifacts(dataDir, runId, meta.copyRepoRoot);
  return {
    status: 'applied',
    runId,
    workspace: meta.workspace,
    appliedFiles,
  };
}

// 放弃隔离副本里的修改并清理磁盘目录与元数据。
export function discardIsolatedCopy({ dataDir, runId }) {
  const meta = readIsolatedMeta(dataDir, runId);
  cleanupCopyArtifacts(dataDir, runId, meta.copyRepoRoot);
  return {
    status: 'discarded',
    runId,
    workspace: meta.workspace,
  };
}
