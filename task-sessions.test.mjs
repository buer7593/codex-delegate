import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const delegatePath = fileURLToPath(new URL('./delegate.mjs', import.meta.url));
const threadId = '018f0144-068a-7e6a-b547-64817f7101a6';
const otherId = '018f0144-068a-7e6a-b547-64817f7101a7';
const conversationId = '8fd3517d-ff00-4d24-9d7c-c95f9ddc03a8';
const otherConversationId = '750341cf-1a04-4c32-9928-e15efee867ae';
const sessionKey = 'task_1';
const session = { conversationId, sessionKey };
const resume = { ...session, sessionAction: 'resume' };

function workspaceId(workspace) {
  const identity = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  return createHash('sha256').update(identity).digest('hex');
}

async function fakeCodex() {
  const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const [engine, ...args] = process.argv.slice(1);
  appendFileSync(process.env.FAKE_CODEX_CALLS, JSON.stringify({ engine, args, cwd: process.cwd() }) + '\n');
  if (args[0] === 'app-server') {
    const { createInterface } = await import('node:readline');
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
      if (method === 'model/list') {
        const data = [{ model: 'relay/gpt-test', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }];
        console.log(JSON.stringify({ id, result: { data } }));
      }
    }
    return;
  }
  for await (const chunk of process.stdin) { /* drain the prompt */ }
  const plan = JSON.parse(readFileSync(process.env.FAKE_CODEX_PLAN, 'utf8'));
  if (plan.blockSaveAt) mkdirSync(plan.blockSaveAt, { recursive: true });
  for (const id of plan.threadIds) console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));
  console.log(JSON.stringify({ type: plan.turn }));
  if (plan.receipt) writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(plan.receipt));
  process.exitCode = plan.exitCode;
}

async function interceptCodex(worker) {
  const { default: childProcess } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const spawn = childProcess.spawn;
  childProcess.spawn = (engine, args, options) => {
    if (![process.env.CODEX_DELEGATE_EXE, process.env.CODEX_DELEGATE_NATIVE_EXE].includes(engine)) {
      throw Error('Unexpected child process in delegate test');
    }
    return spawn(process.execPath, ['--input-type=module', '-e', worker, '--', engine, ...args], options);
  };
  syncBuiltinESMExports();
}

async function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'delegate-task-sessions-test-')));
  const workspace = path.join(root, 'Workspace');
  const otherWorkspace = path.join(root, 'Other');
  const dataDir = path.join(root, 'data');
  const indexDir = path.join(dataDir, 'task-sessions');
  const codexHome = path.join(root, 'codex-home');
  const planFile = path.join(root, 'plan.json');
  const callsFile = path.join(root, 'calls.jsonl');
  for (const dir of [workspace, otherWorkspace, dataDir, codexHome]) mkdirSync(dir);
  writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.synthetic]\n');
  const worker = `await (${fakeCodex.toString()})();`;
  const preload = `await (${interceptCodex.toString()})(${JSON.stringify(worker)});`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`, delegatePath],
    cwd: root,
    env: {
      ANTIGRAVITY_CONVERSATION_ID: conversationId,
      PLUGIN_DATA: dataDir, CODEX_HOME: codexHome, CODEX_DELEGATE_ROOTS: JSON.stringify([root]),
      CODEX_DELEGATE_EXE: 'fake-routed-codex', CODEX_DELEGATE_NATIVE_EXE: process.execPath,
      FAKE_CODEX_PLAN: planFile, FAKE_CODEX_CALLS: callsFile,
    },
  });
  const client = new Client({ name: 'delegate-test', version: '1.0.0' });
  t.after(async () => {
    try { await client.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  await client.connect(transport);

  return {
    workspace, otherWorkspace, indexDir,
    settings(value) { writeFileSync(path.join(dataDir, 'model-settings.json'), JSON.stringify(value)); },
    entries() { return existsSync(indexDir) ? readdirSync(indexDir) : []; },
    calls() {
      if (!existsSync(callsFile)) return [];
      return readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    },
    async call(input = {}, plan = {}) {
      writeFileSync(planFile, JSON.stringify({
        threadIds: [threadId], turn: 'turn.completed', exitCode: 0,
        receipt: { taskStatus: 'done', summary: 'fake work complete' }, ...plan,
      }));
      const { structuredContent, isError } = await client.callTool({
        name: 'delegate', arguments: { workspace, task: 'Synthetic task', ...input },
      }, undefined, { timeout: 5000 });
      return { ...structuredContent, isError };
    },
  };
}

test('default dispatch keeps the ephemeral invocation and receipt shape', async t => {
  const f = await fixture(t);
  const output = await f.call();
  assert.deepEqual(output, {
    status: 'reported_done', exitCode: 0, termSignal: null, spawnError: null, threadId,
    workspace: f.workspace, mode: 'read-only', requestedModel: 'auto', requestedProvider: 'openai',
    fastMode: false, reasoningEffortMode: 'default', appliedReasoningEffort: null, failureCode: null,
    summary: 'fake work complete', fileChangeEvents: [], commands: [], isError: false,
  });
  const [{ engine, args, cwd }] = f.calls();
  assert.equal(engine, process.execPath);
  assert.equal(cwd, f.workspace);
  assert.deepEqual(args, [
    'exec', '--dangerously-bypass-approvals-and-sandbox', '--ephemeral', '--ignore-user-config', '-c', 'model_provider="openai"',
    '-c', 'model_context_window=800000', '-c', 'model_auto_compact_token_limit=690000',
    '--skip-git-repo-check', '--json', '--cd', f.workspace,
    '--output-schema', path.join(path.dirname(delegatePath), 'receipt.schema.json'),
    '--output-last-message', args.at(-2), '-',
  ]);
  assert.ok(!args.includes('--sandbox'));
  assert.ok(!args.some(arg => arg.startsWith('windows.sandbox=')));
  assert.equal(path.basename(args.at(-2)), 'summary.txt');
  assert.deepEqual(f.entries(), []);
});

test('blocked work resumes the exact thread years later with a case-normalized conversation ID', async t => {
  const f = await fixture(t);
  f.settings({ provider: 'openai', model: 'gpt-test', fastMode: true });
  const first = await f.call({ ...session, conversationId: conversationId.toUpperCase(), mode: 'workspace-write' }, {
    receipt: { taskStatus: 'blocked', summary: 'needs rework' },
  });
  assert.equal(first.status, 'blocked');
  assert.deepEqual(first.session, { key: sessionKey, action: 'start', indexUpdated: true });
  const [entry] = f.entries();
  const recordPath = path.join(f.indexDir, entry);
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.deepEqual(Object.keys(record).sort(), ['conversationId', 'lastCompletedAt', 'mode', 'model', 'provider', 'sessionKey', 'state', 'threadId', 'workspaceId']);
  assert.equal(record.conversationId, conversationId);
  assert.equal(record.state, 'active');
  assert.equal(record.threadId, threadId);
  assert.equal(record.mode, 'workspace-write');
  record.lastCompletedAt = Date.UTC(2000, 0, 1);
  writeFileSync(recordPath, JSON.stringify(record));

  const workspace = process.platform === 'win32' ? f.workspace.toUpperCase() : f.workspace;
  const next = await f.call({ ...resume, workspace, mode: 'workspace-write' });
  assert.equal(next.status, 'reported_done');
  assert.deepEqual(next.session, { key: sessionKey, action: 'resume', indexUpdated: true });
  const refresh = JSON.parse(readFileSync(recordPath, 'utf8'));
  assert.deepEqual(refresh, { ...record, lastCompletedAt: refresh.lastCompletedAt });
  assert.ok(refresh.lastCompletedAt > record.lastCompletedAt);
  assert.deepEqual(f.entries(), [entry]);

  const [startCall, resumeCall] = f.calls();
  assert.ok(!startCall.args.includes('--ephemeral') && !startCall.args.includes('resume'));
  assert.equal(resumeCall.engine, process.execPath);
  const args = resumeCall.args;
  assert.deepEqual(args, [
    'exec', '--dangerously-bypass-approvals-and-sandbox', '--cd', realpathSync(workspace), 'resume',
    '--ignore-user-config', '-c', 'model_provider="openai"',
    '-c', 'model_context_window=800000', '-c', 'model_auto_compact_token_limit=690000',
    '--skip-git-repo-check', '--json', '--model', 'gpt-test', '-c', 'service_tier="priority"',
    '--output-schema', path.join(path.dirname(delegatePath), 'receipt.schema.json'),
    '--output-last-message', args.at(-3), threadId, '-',
  ]);
  assert.ok(!args.includes('--sandbox'));
  assert.ok(!args.some(arg => arg.startsWith('windows.sandbox=')));
});

test('dispatch requires paired session parameters, a UUID, and nonempty task text', async t => {
  const f = await fixture(t);
  for (const input of [{ sessionKey }, { conversationId }, ...['start', 'resume', 'finish'].flatMap(sessionAction => [
    { sessionAction }, { sessionAction, sessionKey }, { sessionAction, conversationId },
  ])]) {
    const output = await f.call(input);
    assert.equal(output.status, 'rejected');
    assert.match(output.message, /conversationId.*sessionKey/);
  }
  for (const input of [
    { ...session, conversationId: 'invalid' }, { ...session, sessionKey: '../x' },
    { ...session, sessionKey: '续聊' }, { ...session, sessionKey: 'x'.repeat(65) }, { ...resume, threadId },
  ]) {
    assert.equal((await f.call(input)).isError, true);
  }
  for (const input of [{}, session, resume]) {
    for (const task of [undefined, '   ']) {
      const output = await f.call({ ...input, task });
      assert.equal(output.status, 'rejected');
      assert.match(output.message, /非空 task/);
    }
  }
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.entries(), []);
});

test('duplicate, missing, invalid and mismatched records are rejected before spawning', async t => {
  const f = await fixture(t);
  assert.equal((await f.call(resume)).failureCode, 'session_not_found');
  assert.equal(f.calls().length, 0);
  f.settings({ provider: 'openai', model: 'gpt-test' });
  assert.equal((await f.call({ ...session, sessionAction: 'start' })).session.indexUpdated, true);
  assert.equal((await f.call(session)).failureCode, 'session_already_exists');
  assert.equal((await f.call({ ...resume, workspace: f.otherWorkspace })).failureCode, 'session_not_found');
  assert.equal((await f.call({ ...resume, mode: 'workspace-write' })).failureCode, 'session_binding_mismatch');
  f.settings({ provider: 'magpie', model: 'gpt-test', effort: 'auto' });
  assert.equal((await f.call(resume)).failureCode, 'session_binding_mismatch');
  f.settings({ provider: 'openai', model: 'gpt-other' });
  assert.equal((await f.call(resume)).failureCode, 'session_binding_mismatch');
  f.settings({ provider: 'openai', model: 'gpt-test' });

  const recordPath = path.join(f.indexDir, f.entries()[0]);
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  writeFileSync(recordPath, JSON.stringify({ ...record, threadId: '--last' }));
  assert.equal((await f.call(resume)).failureCode, 'session_index_invalid');
  for (const [field, value] of Object.entries({ conversationId: otherConversationId, sessionKey: 'other_task', workspaceId: 'other' })) {
    const mismatch = JSON.stringify({ ...record, [field]: value });
    writeFileSync(recordPath, mismatch);
    assert.equal((await f.call(resume)).failureCode, 'session_binding_mismatch');
    assert.equal((await f.call({ ...session, sessionAction: 'finish', task: undefined })).failureCode, 'session_binding_mismatch');
    assert.equal(readFileSync(recordPath, 'utf8'), mismatch);
  }
  assert.equal(f.calls().length, 1);

  assert.equal((await f.call({ ...session, workspace: f.otherWorkspace }, { threadIds: [otherId] })).session.indexUpdated, true);
  assert.equal((await f.call({ ...resume, workspace: f.otherWorkspace }, { threadIds: [otherId] })).session.indexUpdated, true);
  assert.equal(f.calls().at(-1).args.at(-2), otherId);
  assert.equal(f.entries().length, 2);
});

test('tasks with different conversation IDs or keys resume their own threads', async t => {
  const f = await fixture(t);
  const tasks = [
    { input: session, id: threadId },
    { input: { ...session, conversationId: otherConversationId }, id: otherId },
    { input: { ...session, sessionKey: 'task_2' }, id: '018f0144-068a-7e6a-b547-64817f7101a8' },
  ];
  for (const { input, id } of tasks) {
    assert.equal((await f.call(input, { threadIds: [id] })).session.indexUpdated, true);
  }
  for (const { input, id } of tasks) {
    const output = await f.call({ ...input, sessionAction: 'resume' }, { threadIds: [id] });
    assert.equal(output.status, 'reported_done');
    assert.equal(output.session.indexUpdated, true);
    assert.deepEqual(f.calls().at(-1).args.slice(-2), [id, '-']);
  }
  assert.equal(f.entries().length, 3);
});

test('old records cannot be claimed by a conversation', async t => {
  const f = await fixture(t);
  const id = workspaceId(f.workspace);
  const legacyEntry = createHash('sha256').update(`${id}:${sessionKey}`).digest('hex') + '.json';
  const legacyPath = path.join(f.indexDir, legacyEntry);
  const legacy = JSON.stringify({
    workspaceId: id, sessionKey, provider: 'openai', model: 'auto', mode: 'read-only', threadId, lastCompletedAt: Date.now(),
  });
  mkdirSync(f.indexDir);
  writeFileSync(legacyPath, legacy);
  assert.equal((await f.call(resume)).failureCode, 'session_not_found');
  assert.equal((await f.call({ ...session, sessionAction: 'finish', task: undefined })).failureCode, 'session_not_found');
  assert.deepEqual(f.calls(), []);
  assert.equal((await f.call(session, { threadIds: [otherId] })).session.indexUpdated, true);
  assert.equal(readFileSync(legacyPath, 'utf8'), legacy);
  assert.equal(f.entries().length, 2);
});

test('finish is local, locked, idempotent and closes only the specified task', async t => {
  const f = await fixture(t);
  assert.equal((await f.call({ ...session, mode: 'workspace-write' })).session.indexUpdated, true);
  const recordPath = path.join(f.indexDir, f.entries()[0]);
  const before = readFileSync(recordPath, 'utf8');
  const otherTask = { ...session, conversationId: otherConversationId };
  assert.equal((await f.call(otherTask, { threadIds: [otherId] })).session.indexUpdated, true);
  f.settings({ provider: 'magpie', model: 'relay/changed', enabled: false, effort: 'auto' });
  const finish = { ...session, conversationId: conversationId.toUpperCase(), sessionAction: 'finish', task: undefined };

  assert.equal((await f.call({ ...finish, workspace: f.otherWorkspace })).failureCode, 'session_not_found');
  assert.equal((await f.call({ ...finish, workspace: path.dirname(f.workspace) })).status, 'rejected');
  const lock = path.join(path.dirname(f.indexDir), '.locks', workspaceId(f.workspace) + '.lock');
  writeFileSync(lock, '');
  assert.equal((await f.call(finish)).status, 'busy');
  assert.equal(readFileSync(recordPath, 'utf8'), before);
  unlinkSync(lock);

  assert.deepEqual(await f.call(finish), {
    status: 'finished', workspace: f.workspace, session: { key: sessionKey, action: 'finish', indexUpdated: true }, isError: false,
  });
  const after = readFileSync(recordPath, 'utf8');
  assert.deepEqual(JSON.parse(after), { ...JSON.parse(before), state: 'finished' });
  assert.deepEqual(await f.call(finish), {
    status: 'finished', workspace: f.workspace, session: { key: sessionKey, action: 'finish', indexUpdated: false }, isError: false,
  });
  assert.equal(readFileSync(recordPath, 'utf8'), after);
  assert.equal(existsSync(lock), false);
  assert.equal(f.entries().length, 2);
  assert.equal(f.calls().length, 2);

  f.settings({});
  assert.equal((await f.call({ ...resume, mode: 'workspace-write' })).failureCode, 'session_finished');
  assert.equal((await f.call(session)).failureCode, 'session_finished');
  assert.equal(f.calls().length, 2);
  assert.equal((await f.call({ ...otherTask, sessionAction: 'resume' }, { threadIds: [otherId] })).session.indexUpdated, true);
  assert.equal(f.calls().at(-1).args.at(-2), otherId);
  assert.equal((await f.call({ ...session, sessionKey: 'replacement' })).session.indexUpdated, true);
});

test('routed resume keeps the routed worker, direct bypass flag, isolation flags and selected reasoning effort', async t => {
  const f = await fixture(t);
  f.settings({ provider: 'magpie', model: 'relay/gpt-test', effort: 'auto', fastMode: true });
  assert.equal((await f.call({ ...session, reasoningEffort: 'high' })).session.indexUpdated, true);
  const output = await f.call({ ...resume, reasoningEffort: 'high' });
  assert.equal(output.session.indexUpdated, true);
  assert.equal(output.appliedReasoningEffort, 'high');
  assert.equal(output.fastMode, false);
  const { engine, args } = f.calls().at(-1);
  assert.equal(engine, 'fake-routed-codex');
  assert.deepEqual(args.slice(0, 5), ['exec', '--dangerously-bypass-approvals-and-sandbox', '--cd', f.workspace, 'resume']);
  assert.ok(!args.includes('--sandbox'));
  assert.ok(!args.some(arg => arg.startsWith('windows.sandbox=')));
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '--disable'), ['apps', 'plugins', 'hooks']);
  for (const option of ['model_provider="magpie"', 'model_context_window=800000', 'model_auto_compact_token_limit=690000',
    'mcp_servers.synthetic.enabled=false', 'model_reasoning_effort="high"']) {
    assert.ok(args.includes(option), option);
  }
  assert.ok(!args.includes('service_tier="priority"'));
  assert.deepEqual(args.slice(-2), [threadId, '-']);
});

test('failed turns and missing or invalid thread IDs do not register a new session', async t => {
  const f = await fixture(t);
  for (const plan of [{ exitCode: 1 }, { turn: 'turn.failed' }, { receipt: null }]) {
    assert.equal((await f.call(session, plan)).status, 'failed');
    assert.deepEqual(f.entries(), []);
  }
  for (const threadIds of [[], ['not-a-uuid']]) {
    const output = await f.call(session, { threadIds });
    assert.equal(output.status, 'reported_done');
    assert.equal(output.session.indexUpdated, false);
    assert.deepEqual(f.entries(), []);
  }
});

test('failed resume and conflicting stdout IDs leave the original metadata intact', async t => {
  const f = await fixture(t);
  await f.call(session);
  const recordPath = path.join(f.indexDir, f.entries()[0]);
  const before = readFileSync(recordPath, 'utf8');
  assert.equal((await f.call(resume, { exitCode: 1 })).status, 'failed');
  const mismatch = await f.call(resume, { threadIds: [otherId, threadId] });
  assert.equal(mismatch.status, 'rejected');
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.failureCode, 'session_thread_mismatch');
  assert.equal(readFileSync(recordPath, 'utf8'), before);
  assert.equal(f.calls().length, 3);
});

test('index write failures preserve the execution receipt and do not retry', async t => {
  const f = await fixture(t);
  // 查找后将目标路径占用为目录，模拟原子替换失败。
  const entry = createHash('sha256').update(`${workspaceId(f.workspace)}:${conversationId}:${sessionKey}`).digest('hex') + '.json';
  const output = await f.call(session, { blockSaveAt: path.join(f.indexDir, entry) });
  assert.equal(output.status, 'reported_done');
  assert.equal(output.summary, 'fake work complete');
  assert.equal(output.session.indexUpdated, false);
  assert.match(output.session.message, /无法写入/);
  assert.equal(f.calls().length, 1);
  assert.deepEqual(f.entries(), [entry]);
});

test('explicit allowModeUpgrade promotes read-only session to workspace-write without silent escalation', async t => {
  const f = await fixture(t);
  const start = await f.call({ ...session, mode: 'read-only' });
  assert.equal(start.status, 'reported_done');
  assert.equal(start.session.indexUpdated, true);
  assert.equal(start.session.modeUpgraded, undefined);

  // 未传 allowModeUpgrade 试图在 resume 中提权或非 resume 使用 allowModeUpgrade 均应被拒绝。
  const silentEscalation = await f.call({ ...resume, mode: 'workspace-write' });
  assert.equal(silentEscalation.status, 'rejected');
  assert.equal(silentEscalation.failureCode, 'session_binding_mismatch');

  const invalidUsage = await f.call({ ...session, mode: 'workspace-write', allowModeUpgrade: true });
  assert.equal(invalidUsage.status, 'rejected');
  assert.equal(invalidUsage.failureCode, 'invalid_mode_upgrade');
  assert.equal(f.calls().length, 1);

  // 升级本轮失败时保留原 read-only 绑定，不污染索引。
  const failedUpgrade = await f.call({ ...resume, mode: 'workspace-write', allowModeUpgrade: true }, { exitCode: 1 });
  assert.equal(failedUpgrade.status, 'failed');
  const recordPath = path.join(f.indexDir, f.entries()[0]);
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).mode, 'read-only');

  // 显式授权 allowModeUpgrade: true 升级成功，后续 resume 直接以 workspace-write 继续。
  const upgraded = await f.call({ ...resume, mode: 'workspace-write', allowModeUpgrade: true });
  assert.equal(upgraded.status, 'reported_done');
  assert.equal(upgraded.session.indexUpdated, true);
  assert.equal(upgraded.session.modeUpgraded, true);
  const upgradedArgs = f.calls().at(-1).args;
  assert.deepEqual(upgradedArgs.slice(0, 3), ['exec', '--dangerously-bypass-approvals-and-sandbox', '--cd']);
  assert.ok(!upgradedArgs.includes('--sandbox'));
  assert.ok(!upgradedArgs.some(arg => arg.startsWith('windows.sandbox=')));
  assert.equal(f.calls().at(-1).args.at(-2), threadId);
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).mode, 'workspace-write');

  const followUp = await f.call({ ...resume, mode: 'workspace-write' });
  assert.equal(followUp.status, 'reported_done');
  assert.equal(followUp.session.modeUpgraded, undefined);

  // 禁止已升级为写入的任务反向静默降级回 read-only。
  const downgrade = await f.call({ ...resume, mode: 'read-only', allowModeUpgrade: true });
  assert.equal(downgrade.status, 'rejected');
  assert.equal(downgrade.failureCode, 'session_binding_mismatch');
});
