import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  findStandardCodexBinary,
  resolveCodexEngine,
  resolveCodexExecutable,
} from './codex-binary.mjs';

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function touchBinary(filePath, mtimeMs) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, 'stub', 'utf8');
  if (mtimeMs !== undefined) {
    const time = new Date(mtimeMs);
    utimesSync(filePath, time, time);
  }
  return filePath;
}

test('direct existing file path and bare command names are returned unchanged', (t) => {
  const root = makeTempDir(t, 'codex-bin-direct-');
  const existing = touchBinary(path.join(root, 'codex.exe'));
  assert.equal(resolveCodexExecutable(existing, { skipPathProbe: true, skipAppxProbe: true }), existing);
  assert.equal(resolveCodexExecutable('fake-routed-codex', { skipPathProbe: true, skipAppxProbe: true }), 'fake-routed-codex');
  assert.equal(resolveCodexExecutable('codex', { skipPathProbe: true, skipAppxProbe: true }), 'codex');
});

test('parent bin directory selects the newest binary by mtime', (t) => {
  const root = makeTempDir(t, 'codex-bin-dir-');
  const binDir = path.join(root, 'Desktop', 'bin');
  touchBinary(path.join(binDir, '05cc0fd428644ef6', 'codex.exe'), 1_700_000_000_000);
  const newer = touchBinary(path.join(binDir, '45e749ac65b97f3a', 'codex.exe'), 1_700_100_000_000);

  const resolved = resolveCodexExecutable(binDir, {
    platform: 'win32',
    allowStandardFallback: false,
    skipPathProbe: true,
    skipAppxProbe: true,
  });
  assert.equal(resolved, newer);
});

test('stale hashed subdirectory path auto-recovers the newest sibling binary', (t) => {
  const root = makeTempDir(t, 'codex-bin-stale-');
  const stalePath = path.join(root, 'Runtime', 'Desktop', 'bin', '05cc0fd428644ef6', 'codex.exe');
  touchBinary(path.join(root, 'Runtime', 'Desktop', 'bin', '34ab3e1324cc55b5', 'codex.exe'), 1_700_000_000_000);
  const newest = touchBinary(path.join(root, 'Runtime', 'Desktop', 'bin', '45e749ac65b97f3a', 'codex.exe'), 1_700_200_000_000);

  const resolved = resolveCodexExecutable(stalePath, {
    platform: 'win32',
    allowStandardFallback: false,
    skipPathProbe: true,
    skipAppxProbe: true,
  });
  assert.equal(resolved, newest);
});

test('stale versioned package path only matches siblings with matching prefix', (t) => {
  const root = makeTempDir(t, 'codex-bin-pkg-');
  const appsDir = path.join(root, 'WindowsApps');
  const stalePkgExe = path.join(appsDir, 'OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe');
  const matchingNew = touchBinary(
    path.join(appsDir, 'OpenAI.Codex_26.1205.1000.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe'),
    1_700_100_000_000,
  );
  touchBinary(
    path.join(appsDir, 'Other.App_99.0.0.0_x64__abcdef', 'app', 'resources', 'codex.exe'),
    1_700_900_000_000,
  );

  const resolved = resolveCodexExecutable(stalePkgExe, {
    platform: 'win32',
    allowStandardFallback: false,
    skipPathProbe: true,
    skipAppxProbe: true,
  });
  assert.equal(resolved, matchingNew);
});

test('cross-platform standard discovery supports darwin and linux layouts', (t) => {
  const darwinHome = makeTempDir(t, 'codex-bin-darwin-');
  const darwinOld = touchBinary(path.join(darwinHome, 'Library', 'Application Support', 'Codex', 'bin', 'old-hash', 'codex'), 1_700_000_000_000);
  const darwinNew = touchBinary(path.join(darwinHome, 'Library', 'Application Support', 'Codex', 'bin', 'new-hash', 'codex'), 1_700_300_000_000);
  assert.notEqual(darwinOld, darwinNew);

  const darwinFound = findStandardCodexBinary({
    platform: 'darwin',
    homeDir: darwinHome,
    env: {},
    skipPathProbe: true,
    skipAppxProbe: true,
  });
  assert.equal(darwinFound, darwinNew);

  const linuxHome = makeTempDir(t, 'codex-bin-linux-');
  const linuxBin = touchBinary(path.join(linuxHome, '.local', 'bin', 'codex'));
  const linuxFound = findStandardCodexBinary({
    platform: 'linux',
    homeDir: linuxHome,
    env: {},
    skipPathProbe: true,
    skipAppxProbe: true,
  });
  assert.equal(linuxFound, linuxBin);
});

test('runtime dynamic recovery heals mid-session updates without restarting process', (t) => {
  const root = makeTempDir(t, 'codex-bin-dynamic-');
  const binRoot = path.join(root, 'Runtime', 'Desktop', 'bin');
  const oldHashDir = path.join(binRoot, '05cc0fd428644ef6');
  const oldExe = touchBinary(path.join(oldHashDir, 'codex.exe'), 1_700_000_000_000);
  const env = {
    CODEX_DELEGATE_EXE: oldExe,
    CODEX_DELEGATE_NATIVE_EXE: oldExe,
  };

  assert.equal(
    resolveCodexEngine('openai', { env, platform: 'win32', homeDir: root, skipPathProbe: true, skipAppxProbe: true }),
    oldExe,
  );

  rmSync(oldHashDir, { recursive: true, force: true });
  const newExe = touchBinary(path.join(binRoot, '45e749ac65b97f3a', 'codex.exe'), 1_700_500_000_000);

  assert.equal(
    resolveCodexEngine('openai', { env, platform: 'win32', homeDir: root, skipPathProbe: true, skipAppxProbe: true }),
    newExe,
  );
  assert.equal(
    resolveCodexEngine('magpie', { env, platform: 'win32', homeDir: root, skipPathProbe: true, skipAppxProbe: true }),
    newExe,
  );
});
