import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { applyIsolatedCopy, collectIsolatedResult, createIsolatedCopy, discardIsolatedCopy, inspectGitWorkspace, listIsolatedCopies } from './git-isolation.mjs';

const delegatePath = fileURLToPath(new URL('./delegate.mjs', import.meta.url));

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function initGitRepo(dir) {
  git(dir, 'init');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(dir, 'keep.txt'), 'line-1\n', 'utf8');
  writeFileSync(path.join(dir, 'remove-me.txt'), 'to delete\n', 'utf8');
  writeFileSync(path.join(dir, 'delete-in-copy.txt'), 'will delete in copy\n', 'utf8');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'app.js'), 'export const v = 1;\n', 'utf8');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'initial');
}

test('inspectGitWorkspace rejects non-git directories and unborn HEAD repos', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'git-iso-check-')));
  try {
    await assert.rejects(() => inspectGitWorkspace(root), err => err.code === 'git_isolation_requires_repo');

    const emptyRepo = path.join(root, 'empty-repo');
    mkdirSync(emptyRepo);
    git(emptyRepo, 'init');
    await assert.rejects(() => inspectGitWorkspace(emptyRepo), err => err.code === 'git_isolation_unborn_head');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createIsolatedCopy carries dirty edits, isolates changes, and supports apply & discard', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'git-iso-unit-')));
  const repo = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataDir);

  try {
    initGitRepo(repo);
    // 在源工作区准备三类未提交状态：修改、删除、带空格/中文的新增未跟踪文件。
    writeFileSync(path.join(repo, 'keep.txt'), 'line-1\ndirty-local\n', 'utf8');
    unlinkSync(path.join(repo, 'remove-me.txt'));
    writeFileSync(path.join(repo, '未提交 笔记.txt'), 'local untracked\n', 'utf8');

    const copyA = await createIsolatedCopy({ workspace: repo, dataDir });
    assert.equal(readFileSync(path.join(copyA.copyRepoRoot, 'keep.txt'), 'utf8'), 'line-1\ndirty-local\n');
    assert.equal(existsSync(path.join(copyA.copyRepoRoot, 'remove-me.txt')), false);
    assert.equal(readFileSync(path.join(copyA.copyRepoRoot, '未提交 笔记.txt'), 'utf8'), 'local untracked\n');

    // 无改动时 collectIsolatedResult 自动清理副本。
    const cleanResult = await collectIsolatedResult({ dataDir, runId: copyA.runId, copyInfo: copyA });
    assert.equal(cleanResult.isolation.hasChanges, false);
    assert.equal(cleanResult.isolation.cleanedUp, true);
    assert.equal(cleanResult.diff, '');
    assert.equal(existsSync(copyA.copyRepoRoot), false);
    assert.deepEqual(listIsolatedCopies(dataDir), []);

    // 第二次副本中执行实际写入，验证仅提取副本内新增净改动，不影响原仓库。
    const copyB = await createIsolatedCopy({ workspace: repo, dataDir });
    writeFileSync(path.join(copyB.copyRepoRoot, 'src', 'app.js'), 'export const v = 2;\n', 'utf8');
    writeFileSync(path.join(copyB.copyRepoRoot, 'src', 'added.js'), 'export const added = true;\n', 'utf8');
    unlinkSync(path.join(copyB.copyRepoRoot, 'delete-in-copy.txt'));

    const resB = await collectIsolatedResult({ dataDir, runId: copyB.runId, copyInfo: copyB });
    assert.equal(resB.isolation.hasChanges, true);
    assert.equal(resB.isolation.cleanedUp, false);
    assert.match(resB.diff, /src\/app\.js/);
    assert.match(resB.diff, /src\/added\.js/);
    assert.match(resB.diff, /delete-in-copy\.txt/);
    assert.doesNotMatch(resB.diff, /dirty-local/);
    // 源工作区在 apply 前完全不被触碰。
    assert.equal(readFileSync(path.join(repo, 'src', 'app.js'), 'utf8'), 'export const v = 1;\n');
    assert.equal(existsSync(path.join(repo, 'delete-in-copy.txt')), true);
    assert.equal(readFileSync(path.join(repo, 'keep.txt'), 'utf8'), 'line-1\ndirty-local\n');
    assert.equal(listIsolatedCopies(dataDir).length, 1);

    // 丢弃测试先用第三个副本验证 discard 不改原工作区。
    const copyC = await createIsolatedCopy({ workspace: repo, dataDir });
    writeFileSync(path.join(copyC.copyRepoRoot, 'src', 'app.js'), 'discard me\n', 'utf8');
    await collectIsolatedResult({ dataDir, runId: copyC.runId, copyInfo: copyC });
    const discarded = discardIsolatedCopy({ dataDir, runId: copyC.runId });
    assert.equal(discarded.status, 'discarded');
    assert.equal(existsSync(copyC.copyRepoRoot), false);
    assert.equal(readFileSync(path.join(repo, 'src', 'app.js'), 'utf8'), 'export const v = 1;\n');

    // 合回 copyB，检查新增、修改、删除及原未跟踪文件均正确。
    const applied = await applyIsolatedCopy({ dataDir, runId: copyB.runId, targetWorkspace: repo });
    assert.equal(applied.status, 'applied');
    assert.equal(readFileSync(path.join(repo, 'src', 'app.js'), 'utf8'), 'export const v = 2;\n');
    assert.equal(readFileSync(path.join(repo, 'src', 'added.js'), 'utf8'), 'export const added = true;\n');
    assert.equal(existsSync(path.join(repo, 'delete-in-copy.txt')), false);
    assert.equal(readFileSync(path.join(repo, 'keep.txt'), 'utf8'), 'line-1\ndirty-local\n');
    assert.equal(readFileSync(path.join(repo, '未提交 笔记.txt'), 'utf8'), 'local untracked\n');
    assert.equal(existsSync(copyB.copyRepoRoot), false);
    assert.deepEqual(listIsolatedCopies(dataDir), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function fakeIsolatedCodex() {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const pathMod = await import('node:path');
  const args = process.argv.slice(2);
  for await (const _chunk of process.stdin) { /* 消费提示词 */ }
  const cdDir = args[args.indexOf('--cd') + 1];
  const targetFile = pathMod.join(cdDir, 'src', 'app.js');
  const prev = readFileSync(targetFile, 'utf8');
  writeFileSync(targetFile, prev + '// modified inside isolated copy\n', 'utf8');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: '018f0144-068a-7e6a-b547-64817f7101b8' }));
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { type: 'file_change', changes: [{ path: 'src/app.js', kind: 'update' }] },
  }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
  writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
    taskStatus: 'done',
    summary: '已在隔离副本中完成修改',
  }));
}

async function interceptCodex(worker) {
  const { default: childProcess } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const spawn = childProcess.spawn;
  childProcess.spawn = (engine, args, options) => {
    if (![process.env.CODEX_DELEGATE_EXE, process.env.CODEX_DELEGATE_NATIVE_EXE].includes(engine)) {
      return spawn(engine, args, options);
    }
    return spawn(process.execPath, ['--input-type=module', '-e', worker, '--', ...args], options);
  };
  syncBuiltinESMExports();
}

test('MCP delegate with isolation=git-copy edits copy only and manage_isolated_copy applies changes', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'git-iso-mcp-')));
  const repo = path.join(root, 'proj');
  const dataDir = path.join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataDir);
  initGitRepo(repo);
  writeFileSync(path.join(dataDir, 'model-settings.json'), JSON.stringify({ provider: 'openai', model: 'auto' }));

  const worker = `await (${fakeIsolatedCodex.toString()})();`;
  const preload = `await (${interceptCodex.toString()})(${JSON.stringify(worker)});`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`, delegatePath],
    cwd: root,
    env: {
      PLUGIN_DATA: dataDir,
      CODEX_HOME: root,
      CODEX_DELEGATE_ROOTS: JSON.stringify([root]),
      CODEX_DELEGATE_EXE: 'fake-codex-iso',
      CODEX_DELEGATE_NATIVE_EXE: 'fake-codex-iso',
    },
  });

  const client = new Client({ name: 'git-iso-mcp-test', version: '1.0.0' });
  t.after(async () => {
    try { await client.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  await client.connect(transport);

  const tools = (await client.listTools()).tools.map(item => item.name);
  assert.ok(tools.includes('manage_isolated_copy'));

  // 只读模式不允许使用 git-copy。
  const rejected = await client.callTool({
    name: 'delegate',
    arguments: { workspace: repo, task: '尝试在只读模式开副本', mode: 'read-only', isolation: 'git-copy' },
  });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.failureCode, 'isolation_requires_write_mode');

  // 写入模式开启 git-copy，只修改隔离副本，原项目保持不变。
  const run = await client.callTool({
    name: 'delegate',
    arguments: { workspace: repo, task: '在隔离副本修改 src/app.js', mode: 'workspace-write', isolation: 'git-copy' },
  });
  assert.equal(run.isError, false, JSON.stringify(run.structuredContent));
  assert.equal(run.structuredContent.status, 'reported_done');
  assert.equal(run.structuredContent.workspace, repo);
  assert.equal(run.structuredContent.isolation.mode, 'git-copy');
  assert.equal(run.structuredContent.isolation.hasChanges, true);
  assert.equal(run.structuredContent.isolation.cleanedUp, false);
  assert.equal(readFileSync(path.join(repo, 'src', 'app.js'), 'utf8'), 'export const v = 1;\n');

  const isoRunId = run.structuredContent.isolation.runId;
  const listed = await client.callTool({ name: 'manage_isolated_copy', arguments: { action: 'list' } });
  assert.equal(listed.structuredContent.copies.length, 1);
  assert.equal(listed.structuredContent.copies[0].runId, isoRunId);

  // 通过 manage_isolated_copy 合回后，原工作区获得更新且副本自动清理。
  const applied = await client.callTool({
    name: 'manage_isolated_copy',
    arguments: { action: 'apply', runId: isoRunId },
  });
  assert.equal(applied.isError, false);
  assert.equal(applied.structuredContent.status, 'applied');
  assert.match(readFileSync(path.join(repo, 'src', 'app.js'), 'utf8'), /modified inside isolated copy/);

  const listedAfter = await client.callTool({ name: 'manage_isolated_copy', arguments: { action: 'list' } });
  assert.deepEqual(listedAfter.structuredContent.copies, []);
});
