import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRunMonitor } from './run-monitor.mjs';

const delegatePath = fileURLToPath(new URL('./delegate.mjs', import.meta.url));

test('run monitor tracks lifecycle, token cache rate, and persists snapshot', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'run-monitor-unit-'));
  try {
    const monitor = createRunMonitor(dir);
    let cancelled = false;
    const runId = monitor.startRun({
      executor: 'codex',
      workspace: 'D:/Demo/App',
      mode: 'workspace-write',
      provider: 'openai',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      fastMode: true,
      taskPreview: '修复导出并补测试',
      cancel: () => { cancelled = true; },
    });

    monitor.recordThought(runId, '已定位导出模块缺陷，准备修改并运行单测');
    monitor.recordThought(runId, JSON.stringify({ taskStatus: 'done', summary: 'should be ignored' }));
    monitor.recordCommand(runId, { id: 'cmd_1', command: 'npm test', status: 'in_progress', exitCode: null });
    let snap = monitor.getRuns();
    assert.equal(snap.activeCount, 1);
    assert.equal(snap.runs[0].round, 1);
    assert.equal(snap.runs[0].thoughts.length, 1);
    assert.equal(snap.runs[0].commands.length, 1);
    assert.equal(snap.runs[0].commands[0].status, 'in_progress');
    assert.ok(snap.runs[0].commands[0].startedAt > 0);
    assert.equal(snap.runs[0].commands[0].finishedAt, null);
    assert.ok(snap.runs[0].progress > 8 && snap.runs[0].progress <= 92);

    monitor.recordCommand(runId, { id: 'cmd_1', command: 'npm test', status: 'completed', exitCode: 0 });
    assert.ok(monitor.getRuns().runs[0].commands[0].finishedAt >= snap.runs[0].commands[0].startedAt);
    monitor.recordFileChanges(runId, [{ path: 'src/a.js', kind: 'update' }, { path: 'src/b.js', kind: 'add' }]);
    const usage = monitor.recordUsage(runId, { input_tokens: 1000, cached_input_tokens: 750, output_tokens: 120 });
    assert.deepEqual(usage, { inputTokens: 1000, cachedInputTokens: 750, outputTokens: 120, cacheHitPercent: 75 });

    monitor.finishRun(runId, {
      status: 'reported_done',
      exitCode: 0,
      summary: '已完成修改并验证通过',
      usage,
      diff: '@@ -1 +1 @@\n-old\n+new\n',
    });

    const reloaded = createRunMonitor(dir).getRuns();
    assert.equal(reloaded.activeCount, 0);
    assert.equal(reloaded.runs.length, 1);
    assert.equal(reloaded.runs[0].progress, 100);
    assert.equal(reloaded.runs[0].commands.length, 1);
    assert.equal(reloaded.runs[0].commands[0].exitCode, 0);
    assert.equal(reloaded.runs[0].fileChanges.length, 2);
    assert.equal(reloaded.runs[0].usage.cacheHitPercent, 75);
    assert.match(reloaded.runs[0].diff, /\+new/);
    assert.equal(cancelled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run monitor retains at most 20 runs and handles cancelRun safely', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'run-monitor-cap-'));
  try {
    const monitor = createRunMonitor(dir);
    let cancelHits = 0;
    const activeId = monitor.startRun({
      executor: 'dsh',
      workspace: 'D:/Demo/App',
      mode: 'read-only',
      taskPreview: '活跃任务',
      cancel: () => { cancelHits += 1; },
    });
    const cancelRes = monitor.cancelRun(activeId);
    assert.deepEqual(cancelRes, { ok: true, runId: activeId });
    assert.equal(cancelHits, 1);
    assert.equal(monitor.getRuns().runs[0].status, 'cancelling');

    monitor.finishRun(activeId, { status: 'cancelled', exitCode: 1, summary: '已中止' });
    assert.equal(monitor.cancelRun(activeId).ok, false);

    for (let i = 0; i < 25; i += 1) {
      const id = monitor.startRun({ executor: 'codex', workspace: 'D:/Demo/App', taskPreview: `task-${i}` });
      monitor.finishRun(id, { status: 'reported_done', exitCode: 0, summary: 'ok' });
    }
    const snap = monitor.getRuns();
    assert.equal(snap.runs.length, 20);
    assert.equal(snap.runs[0].taskPreview, 'task-24');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run monitor auto-settles orphan running tasks on reload', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'run-monitor-orphan-'));
  try {
    const first = createRunMonitor(dir);
    const orphanId = first.startRun({
      executor: 'codex',
      workspace: 'D:/Demo/App',
      mode: 'workspace-write',
      taskPreview: '重启前未结束的孤儿任务',
    });
    first.recordCommand(orphanId, { id: 'cmd_x', command: 'npm test', status: 'in_progress', exitCode: null });
    assert.equal(first.getRuns().activeCount, 1);

    const restarted = createRunMonitor(dir);
    const snap = restarted.getRuns();
    assert.equal(snap.activeCount, 0);
    assert.equal(snap.runs[0].status, 'cancelled');
    assert.equal(snap.runs[0].progress, 100);
    assert.equal(snap.runs[0].commands[0].status, 'cancelled');
    assert.ok(snap.runs[0].finishedAt > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function fakeCodexWithUsage() {
  const { writeFileSync } = await import('node:fs');
  const args = process.argv.slice(2);
  for await (const _chunk of process.stdin) { /* 消费提示词 */ }
  console.log(JSON.stringify({ type: 'thread.started', thread_id: '018f0144-068a-7e6a-b547-64817f7101a6' }));
  console.log(JSON.stringify({
    type: 'item.started',
    item: { id: 'cmd_1', type: 'command_execution', command: 'node --test' },
  }));
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { id: 'cmd_1', type: 'command_execution', command: 'node --test', status: 'completed', exit_code: 0 },
  }));
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { type: 'file_change', changes: [{ path: 'demo.mjs', kind: 'update' }] },
  }));
  console.log(JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300 },
  }));
  writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
    taskStatus: 'done',
    summary: '带用量监控的测试完成',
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

test('delegate MCP exposes desk_get_runs / desk_cancel_run and records turn usage', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'run-monitor-mcp-'));
  const workspace = path.join(root, 'proj');
  const dataDir = path.join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, 'model-settings.json'), JSON.stringify({ provider: 'openai', model: 'auto' }));

  const worker = `await (${fakeCodexWithUsage.toString()})();`;
  const preload = `await (${interceptCodex.toString()})(${JSON.stringify(worker)});`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`, delegatePath],
    cwd: root,
    env: {
      PLUGIN_DATA: dataDir,
      CODEX_HOME: root,
      CODEX_DELEGATE_ROOTS: JSON.stringify([root]),
      CODEX_DELEGATE_EXE: process.execPath,
      CODEX_DELEGATE_NATIVE_EXE: process.execPath,
    },
  });

  const client = new Client({ name: 'run-monitor-mcp-test', version: '1.0.0' });
  t.after(async () => {
    try { await client.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((item) => item.name);
  assert.ok(tools.includes('desk_get_runs'));
  assert.ok(tools.includes('desk_cancel_run'));

  const dispatchRes = await client.callTool({
    name: 'delegate',
    arguments: { workspace, task: '验证实时监控与 Token 统计' },
  });
  assert.equal(dispatchRes.structuredContent.status, 'reported_done');
  assert.deepEqual(dispatchRes.structuredContent.usage, {
    inputTokens: 2000,
    cachedInputTokens: 1500,
    outputTokens: 300,
    cacheHitPercent: 75,
  });

  const runsRes = await client.callTool({ name: 'desk_get_runs', arguments: {} });
  const snapshot = runsRes.structuredContent;
  assert.equal(snapshot.activeCount, 0);
  assert.equal(snapshot.runs.length, 1);
  assert.equal(snapshot.runs[0].commands[0].command, 'node --test');
  assert.equal(snapshot.runs[0].fileChanges[0].file, 'demo.mjs');
  assert.equal(snapshot.runs[0].usage.cacheHitPercent, 75);

  const cancelDone = await client.callTool({
    name: 'desk_cancel_run',
    arguments: { runId: snapshot.runs[0].runId },
  });
  assert.equal(cancelDone.isError, true);
  assert.equal(cancelDone.structuredContent.ok, false);
});
