import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRunMonitor } from './run-monitor.mjs';
import { readSummary } from './sidecars/titlebar/summary.mjs';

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
  const { existsSync, writeFileSync } = await import('node:fs');
  const { setTimeout: delay } = await import('node:timers/promises');
  const args = process.argv.slice(2);
  const dshOutput = args.indexOf('-OutputFile');
  if (dshOutput < 0) {
    for await (const _chunk of process.stdin) { /* 消费提示词 */ }
  }
  const gate = process.env.FAKE_WORK_GATE;
  if (gate) writeFileSync(gate + '.started', '');
  const deadline = Date.now() + 10000;
  while (gate && !existsSync(gate)) {
    if (Date.now() >= deadline) throw new Error('测试未释放模拟作业');
    await delay(20);
  }
  if (dshOutput >= 0) {
    writeFileSync(args[dshOutput + 1], 'DSH 模拟作业完成');
    return;
  }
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
  const lastAgentMessage = process.env.FAKE_CODEX_AGENT_MESSAGE;
  if (lastAgentMessage) {
    for (const text of ['先执行检查。', lastAgentMessage]) {
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
    }
  }
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { type: 'reasoning', text: '这是推理记录。' },
  }));
  console.log(JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300 },
  }));
  writeFileSync(args[args.indexOf('--output-last-message') + 1], process.env.FAKE_CODEX_EMPTY_RECEIPT ? ' \n' : JSON.stringify({
    taskStatus: 'done',
    summary: '带用量监控的测试完成',
  }));
}

async function interceptCodex(worker) {
  const { default: childProcess } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const spawn = childProcess.spawn;
  childProcess.spawn = (engine, args, options) => {
    if (engine !== 'powershell.exe' && ![process.env.CODEX_DELEGATE_EXE, process.env.CODEX_DELEGATE_NATIVE_EXE].includes(engine)) {
      return spawn(engine, args, options);
    }
    return spawn(process.execPath, ['--input-type=module', '-e', worker, '--', ...args], options);
  };
  syncBuiltinESMExports();
}

async function monitorFixture(t, settings = {}) {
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
      ...settings.env,
      ...(settings.gated ? { FAKE_WORK_GATE: path.join(root, 'finish-work') } : {}),
    },
  });

  const client = new Client({ name: 'run-monitor-mcp-test', version: '1.0.0' });
  t.after(async () => {
    try { await client.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  await client.connect(transport);
  const gate = path.join(root, 'finish-work');
  return {
    client, workspace, dataDir,
    release: () => writeFileSync(gate, ''),
    async waitForWorker() {
      const deadline = Date.now() + 5000;
      while (!existsSync(gate + '.started')) {
        assert.ok(Date.now() < deadline, 'mock worker did not start');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    },
  };
}

test('delegate and monitor finish successfully with a blank last-message file', async (t) => {
  const receipt = { taskStatus: 'done', summary: '从 JSONL 恢复回执' };
  for (const [agentMessage, status] of [[JSON.stringify(receipt), 'reported_done'], ['', 'completed_no_receipt']]) {
    await t.test(status, async (t) => {
      const { client, workspace, dataDir } = await monitorFixture(t, {
        env: { FAKE_CODEX_EMPTY_RECEIPT: '1', FAKE_CODEX_AGENT_MESSAGE: agentMessage },
      });
      const { structuredContent: output, isError } = await client.callTool({
        name: 'delegate', arguments: { workspace, task: '验证空回执兜底' },
      });
      assert.equal(output.status, status);
      assert.equal(isError, false);
      if (agentMessage) assert.equal(output.summary, receipt.summary);
      else assert.match(output.summary, /1 个文件变更.*1 条命令.*未输出结构化回执/);

      const { structuredContent: snapshot } = await client.callTool({ name: 'desk_get_runs', arguments: {} });
      assert.equal(snapshot.activeCount, 0);
      assert.equal(snapshot.runs[0].status, status);
      assert.equal(snapshot.runs[0].summary, output.summary);
      assert.equal(snapshot.runs[0].progress, 100);
      const titlebar = readSummary(dataDir);
      assert.equal(titlebar.count, 0);
      assert.equal(titlebar.run.status, status);
      assert.equal(titlebar.runs[0].summaryPreview, output.summary);
    });
  }
});

test('delegate MCP exposes desk_get_runs / desk_cancel_run and records turn usage', async (t) => {
  const { client, workspace } = await monitorFixture(t);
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


test('Codex continues across timed-out and cancelled waits, keeping its lock until the session receipt is saved', async (t) => {
  const { client, workspace, dataDir, release } = await monitorFixture(t, {
    gated: true, env: { CODEX_DELEGATE_DETACH_AFTER_SECONDS: '1' },
  });
  const task = { workspace, task: '模拟长任务', conversationId: 'd2d345c3-eb66-458a-ac98-3cafcf4e628b', sessionKey: 'long' };
  const call = (name, args, options) => client.callTool({ name, arguments: args }, undefined, options);
  const started = await call('delegate', task, { timeout: 5000 });
  assert.equal(started.isError, false);
  assert.equal(started.structuredContent.status, 'running_in_background');
  const { runId } = started.structuredContent;
  const progress = await call('wait_for_job', { runId, waitSeconds: 1 });
  assert.equal(progress.structuredContent.status, 'running_in_background');
  await assert.rejects(call('wait_for_job', { runId }, { signal: AbortSignal.timeout(100) }));
  const runs = await call('desk_get_runs', {});
  assert.equal(runs.structuredContent.runs[0].runId, runId);
  assert.equal(runs.structuredContent.runs[0].status, 'running');
  assert.equal((await call('delegate', task)).structuredContent.status, 'busy');
  assert.equal(existsSync(path.join(dataDir, 'task-sessions')), false);
  release();
  const done = await call('wait_for_job', { runId, waitSeconds: 5 });
  assert.equal(done.structuredContent.status, 'reported_done');
  assert.equal(done.structuredContent.session.indexUpdated, true);
  assert.equal(done.structuredContent.usage.cachedInputTokens, 1500);
  assert.deepEqual((await call('wait_for_job', { runId, waitSeconds: 0 })).structuredContent, done.structuredContent);
  assert.equal((await call('delegate', { ...task, task: undefined, sessionAction: 'finish' })).structuredContent.status, 'finished');
});

test('DSH accepts immediate background dispatch and can be explicitly stopped', async (t) => {
  const { client, workspace, waitForWorker } = await monitorFixture(t, { gated: true });
  const call = (name, args) => client.callTool({ name, arguments: args });
  const { structuredContent } = await call('delegate_dsh', { workspace, task: '模拟后台 DSH 长任务', background: true });
  assert.equal(structuredContent.status, 'running_in_background');
  const { runId } = structuredContent;
  await waitForWorker();
  const waited = await call('wait_for_job', { runId, waitSeconds: 0 });
  assert.equal(waited.structuredContent.status, 'running_in_background');
  assert.equal((await call('cancel_job', { runId })).structuredContent.status, 'cancelling');
  const done = await call('wait_for_job', { runId, waitSeconds: 5 });
  assert.equal(done.structuredContent.status, 'cancelled');
  assert.equal((await call('desk_get_runs', {})).structuredContent.activeCount, 0);
});

test('cancelling the initial Codex request stops the task before background handoff', async (t) => {
  const { client, workspace } = await monitorFixture(t, { gated: true });
  const call = (name, args, options) => client.callTool({ name, arguments: args }, undefined, options);
  const controller = new AbortController();
  const cancelled = assert.rejects(call('delegate', { workspace, task: '模拟首次请求取消' }, { signal: controller.signal }));
  try {
    // 并发 MCP 请求可能先返回查询结果，等模拟作业登记后再取消。
    const deadline = Date.now() + 3000;
    let running;
    do {
      const { structuredContent } = await call('desk_get_runs', {});
      running = structuredContent.runs.find(run => run.status === 'running');
      if (!running) await new Promise(resolve => setTimeout(resolve, 20));
    } while (!running && Date.now() < deadline);
    assert.ok(running);
    const { runId } = running;
    controller.abort();
    await cancelled;
    const done = await call('wait_for_job', { runId, waitSeconds: 5 });
    assert.equal(done.structuredContent.status, 'cancelled');
    assert.equal((await call('desk_get_runs', {})).structuredContent.activeCount, 0);
  } finally {
    controller.abort();
    await cancelled;
  }
});
