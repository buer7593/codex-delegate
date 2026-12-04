import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const delegatePath = fileURLToPath(new URL('./delegate.mjs', import.meta.url));
const threadId = '018f0144-068a-7e6a-b547-64817f7101a6';

function workspaceId(workspace) {
  const identity = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  return createHash('sha256').update(identity).digest('hex');
}

async function fakeCodexLifecycle() {
  const { spawn } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const [, ...args] = process.argv.slice(1);
  if (args[0] === 'app-server') {
    const { createInterface } = await import('node:readline');
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
      if (method === 'model/list') {
        console.log(JSON.stringify({ id, result: { data: [{ model: 'relay/gpt-test', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } }));
      }
    }
    return;
  }
  for await (const chunk of process.stdin) { /* drain prompt */ }
  const mode = process.env.FAKE_LIFECYCLE_MODE || 'normal';
  const outIdx = args.indexOf('--output-last-message');
  const finalFile = outIdx >= 0 ? args[outIdx + 1] : '';

  console.log(JSON.stringify({ type: 'thread.started', thread_id: '018f0144-068a-7e6a-b547-64817f7101a6' }));
  if (mode === 'grandchild_holds_stdout') {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], {
      cwd: tmpdir(),
      stdio: ['ignore', process.stdout, 'ignore'],
      detached: true,
      windowsHide: true,
    });
    child.unref();
    if (finalFile) writeFileSync(finalFile, JSON.stringify({ taskStatus: 'done', summary: 'grandchild stdout released' }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    process.exit(0);
  }
  if (mode === 'hang_after_turn') {
    if (finalFile) writeFileSync(finalFile, JSON.stringify({ taskStatus: 'done', summary: 'watchdog preserved done receipt' }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    await new Promise(r => setTimeout(r, 30000));
    return;
  }
  if (finalFile) writeFileSync(finalFile, JSON.stringify({ taskStatus: 'done', summary: 'ok' }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
}

async function interceptCodex(worker) {
  const { default: childProcess } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const realSpawn = childProcess.spawn;
  childProcess.spawn = (engine, args, options) => {
    if (engine === 'taskkill') return realSpawn(engine, args, options);
    if (![process.env.CODEX_DELEGATE_EXE, process.env.CODEX_DELEGATE_NATIVE_EXE].includes(engine)) {
      throw Error('Unexpected child process in lifecycle test: ' + engine);
    }
    return realSpawn(process.execPath, ['--input-type=module', '-e', worker, '--', engine, ...args], options);
  };
  syncBuiltinESMExports();
}

async function setupFixture(t, extraEnv = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'delegate-lifecycle-test-')));
  const workspace = path.join(root, 'Workspace');
  const dataDir = path.join(root, 'data');
  const codexHome = path.join(root, 'codex-home');
  const locksDir = path.join(dataDir, '.locks');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(locksDir, { recursive: true });
  writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.synthetic]\n');
  writeFileSync(path.join(dataDir, 'model-settings.json'), JSON.stringify({
    provider: 'magpie', model: 'relay/gpt-test', effort: 'high', fastMode: false,
  }));

  const worker = `await (${fakeCodexLifecycle.toString()})();`;
  const preload = `await (${interceptCodex.toString()})(${JSON.stringify(worker)});`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`, delegatePath],
    cwd: root,
    env: {
      PLUGIN_DATA: dataDir,
      CODEX_HOME: codexHome,
      CODEX_DELEGATE_ROOTS: JSON.stringify([root]),
      CODEX_DELEGATE_EXE: 'fake-routed-codex',
      CODEX_DELEGATE_NATIVE_EXE: process.execPath,
      CODEX_DELEGATE_EXIT_GRACE_MS: '80',
      CODEX_DELEGATE_POST_TURN_GRACE_MS: '200',
      CODEX_DELEGATE_STALE_LOCK_MS: '50',
      ...extraEnv,
    },
  });
  const client = new Client({ name: 'delegate-lifecycle-test', version: '1.0.0' });
  t.after(async () => {
    try { await client.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  await client.connect(transport);
  const lockFile = path.join(locksDir, workspaceId(workspace) + '.lock');
  return { client, workspace, lockFile };
}

test('reclaims stale dead-PID and legacy empty locks while honoring live-PID locks', async t => {
  const { client, workspace, lockFile } = await setupFixture(t, { FAKE_LIFECYCLE_MODE: 'normal' });

  // 1. Dead PID JSON lock should be reclaimed automatically.
  writeFileSync(lockFile, JSON.stringify({ pid: 9999999, startedAt: Date.now(), workspace }));
  const res1 = await client.callTool({ name: 'delegate', arguments: { workspace, task: 'After dead pid lock' } }, undefined, { timeout: 5000 });
  assert.equal(res1.structuredContent.status, 'reported_done');
  assert.equal(existsSync(lockFile), false);

  // 2. Legacy 0-byte lock older than stale threshold should be reclaimed automatically.
  writeFileSync(lockFile, '');
  const past = new Date(Date.now() - 5000);
  utimesSync(lockFile, past, past);
  const res2 = await client.callTool({ name: 'delegate', arguments: { workspace, task: 'After legacy empty lock' } }, undefined, { timeout: 5000 });
  assert.equal(res2.structuredContent.status, 'reported_done');
  assert.equal(existsSync(lockFile), false);

  // 3. Live PID lock must still reject with busy.
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now(), workspace }));
  const res3 = await client.callTool({ name: 'delegate', arguments: { workspace, task: 'While live lock held' } }, undefined, { timeout: 5000 });
  assert.equal(res3.structuredContent.status, 'busy');
  assert.equal(res3.isError, true);
});

test('settles and releases lock when child exits while grandchild holds stdout pipe', async t => {
  const { client, workspace, lockFile } = await setupFixture(t, { FAKE_LIFECYCLE_MODE: 'grandchild_holds_stdout' });
  const res = await client.callTool({ name: 'delegate', arguments: { workspace, task: 'Grandchild stdout test' } }, undefined, { timeout: 5000 });
  assert.equal(res.structuredContent.status, 'reported_done');
  assert.equal(res.structuredContent.summary, 'grandchild stdout released');
  assert.equal(res.structuredContent.threadId, threadId);
  assert.equal(existsSync(lockFile), false);
});

test('post-turn watchdog terminates hung child after turn.completed and preserves done receipt', async t => {
  const { client, workspace, lockFile } = await setupFixture(t, { FAKE_LIFECYCLE_MODE: 'hang_after_turn' });
  const res = await client.callTool({ name: 'delegate', arguments: { workspace, task: 'Hung after turn test' } }, undefined, { timeout: 5000 });
  assert.equal(res.structuredContent.status, 'reported_done');
  assert.equal(res.structuredContent.summary, 'watchdog preserved done receipt');
  assert.equal(existsSync(lockFile), false);
});
