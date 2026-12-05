import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const PROBE_TIMEOUT_MS = 2000;
const WINDOWS_BINARY_NAMES = ['codex.exe', 'codex.cmd', 'codex'];
const POSIX_BINARY_NAMES = ['codex'];

export function isExistingFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    return Boolean(statSync(filePath, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

export function isExistingDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  try {
    return Boolean(statSync(dirPath, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

function defaultBinaryNames(platform) {
  return platform === 'win32' ? WINDOWS_BINARY_NAMES : POSIX_BINARY_NAMES;
}

function pickNewestCandidate(candidates) {
  if (!candidates.length) return null;
  candidates.sort((left, right) => (right.mtimeMs - left.mtimeMs) || right.fullPath.localeCompare(left.fullPath));
  return candidates[0].fullPath;
}

export function pickNewestBinaryInDir(dirPath, binaryNames = defaultBinaryNames(process.platform)) {
  if (!isExistingDir(dirPath)) return null;
  for (const name of binaryNames) {
    const direct = path.join(dirPath, name);
    if (isExistingFile(direct)) return direct;
  }
  let entries = [];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    for (const name of binaryNames) {
      const fullPath = path.join(dirPath, entry.name, name);
      try {
        const stats = statSync(fullPath, { throwIfNoEntry: false });
        if (stats?.isFile()) {
          candidates.push({ fullPath, mtimeMs: stats.mtimeMs });
          break;
        }
      } catch {
        // Ignore unreadable entries when scanning versioned binary directories.
      }
    }
  }
  return pickNewestCandidate(candidates);
}

export function recoverMovedBinary(stalePath, { platform = process.platform } = {}) {
  if (typeof stalePath !== 'string') return null;
  const trimmed = stalePath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;

  let child = path.dirname(trimmed);
  const tailSegments = [path.basename(trimmed)];
  for (let depth = 0; depth < 5; depth++) {
    const parent = path.dirname(child);
    if (!parent || parent === child || path.parse(parent).root === parent) break;
    const missingSeg = path.basename(child);
    if (isExistingDir(parent)) {
      let entries = [];
      try {
        entries = readdirSync(parent, { withFileTypes: true });
      } catch {
        return null;
      }
      const sepIndex = missingSeg.indexOf('_');
      const requiredPrefix = sepIndex > 0 ? missingSeg.slice(0, sepIndex + 1) : '';
      const normalizedPrefix = platform === 'win32' ? requiredPrefix.toLowerCase() : requiredPrefix;
      const candidates = [];
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (normalizedPrefix) {
          const entryName = platform === 'win32' ? entry.name.toLowerCase() : entry.name;
          if (!entryName.startsWith(normalizedPrefix)) continue;
        }
        const candidate = path.join(parent, entry.name, ...tailSegments);
        try {
          const stats = statSync(candidate, { throwIfNoEntry: false });
          if (stats?.isFile()) {
            candidates.push({ fullPath: candidate, mtimeMs: stats.mtimeMs });
          }
        } catch {
          // Ignore unreadable sibling directories.
        }
      }
      return pickNewestCandidate(candidates);
    }
    tailSegments.unshift(missingSeg);
    child = parent;
  }
  return null;
}

export function findCliOnPath(name, { platform = process.platform, env = process.env } = {}) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const command = platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(command, [name], {
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
    env,
  });
  if (result.status !== 0 || !result.stdout) return null;
  return result.stdout.split(/\r?\n/).map(line => line.trim()).find(isExistingFile) ?? null;
}

function findWindowsStandardBinary({ env, homeDir, skipAppxProbe }) {
  const names = WINDOWS_BINARY_NAMES;
  const dirCandidates = [];
  if (env.CODEX_HOME) {
    dirCandidates.push(
      path.join(path.dirname(env.CODEX_HOME), 'Runtime', 'Desktop', 'bin'),
      path.join(env.CODEX_HOME, 'bin'),
    );
  }
  if (env.LOCALAPPDATA) {
    dirCandidates.push(path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin'));
  }
  if (homeDir) {
    dirCandidates.push(path.join(homeDir, '.codex', 'bin'));
  }
  for (const dir of dirCandidates) {
    const found = pickNewestBinaryInDir(dir, names);
    if (found) return found;
  }

  if (!skipAppxProbe) {
    const psRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, env },
    );
    if (psRes.status === 0 && psRes.stdout) {
      const installDir = psRes.stdout.trim();
      if (installDir) {
        const exe = path.join(installDir, 'app', 'resources', 'codex.exe');
        if (isExistingFile(exe)) return exe;
      }
    }
  }

  const programFiles = env.ProgramW6432 || env.ProgramFiles;
  const winAppsRoot = programFiles && path.join(programFiles, 'WindowsApps');
  try {
    if (winAppsRoot && isExistingDir(winAppsRoot)) {
      const pkgs = readdirSync(winAppsRoot)
        .filter(name => name.startsWith('OpenAI.Codex_'))
        .sort()
        .reverse();
      for (const pkg of pkgs) {
        const exe = path.join(winAppsRoot, pkg, 'app', 'resources', 'codex.exe');
        if (isExistingFile(exe)) return exe;
      }
    }
  } catch {
    // Normal user accounts may not have permission to list WindowsApps.
  }

  if (env.APPDATA) {
    const npmBin = path.join(env.APPDATA, 'npm', 'codex.cmd');
    if (isExistingFile(npmBin)) return npmBin;
  }
  return null;
}

function findDarwinStandardBinary({ env, homeDir }) {
  const directCandidates = [
    '/Applications/Codex.app/Contents/Resources/codex',
    homeDir && path.join(homeDir, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    homeDir && path.join(homeDir, '.npm-global', 'bin', 'codex'),
    homeDir && path.join(homeDir, '.local', 'bin', 'codex'),
  ].filter(Boolean);
  for (const candidate of directCandidates) {
    if (isExistingFile(candidate)) return candidate;
  }
  const dirCandidates = [
    homeDir && path.join(homeDir, 'Library', 'Application Support', 'Codex', 'bin'),
    homeDir && path.join(homeDir, '.codex', 'bin'),
    env.CODEX_HOME && path.join(env.CODEX_HOME, 'bin'),
  ].filter(Boolean);
  for (const dir of dirCandidates) {
    const found = pickNewestBinaryInDir(dir, POSIX_BINARY_NAMES);
    if (found) return found;
  }
  return null;
}

function findPosixStandardBinary({ env, homeDir }) {
  const directCandidates = [
    homeDir && path.join(homeDir, '.local', 'bin', 'codex'),
    homeDir && path.join(homeDir, '.npm-global', 'bin', 'codex'),
    '/usr/local/bin/codex',
    '/usr/bin/codex',
  ].filter(Boolean);
  for (const candidate of directCandidates) {
    if (isExistingFile(candidate)) return candidate;
  }
  const dirCandidates = [
    homeDir && path.join(homeDir, '.codex', 'bin'),
    env.CODEX_HOME && path.join(env.CODEX_HOME, 'bin'),
  ].filter(Boolean);
  for (const dir of dirCandidates) {
    const found = pickNewestBinaryInDir(dir, POSIX_BINARY_NAMES);
    if (found) return found;
  }
  return null;
}

export function findStandardCodexBinary({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  skipPathProbe = false,
  skipAppxProbe = false,
} = {}) {
  if (!skipPathProbe) {
    const onPath = findCliOnPath('codex', { platform, env });
    if (onPath) return onPath;
  }
  if (platform === 'win32') return findWindowsStandardBinary({ env, homeDir, skipAppxProbe });
  if (platform === 'darwin') return findDarwinStandardBinary({ env, homeDir });
  return findPosixStandardBinary({ env, homeDir });
}

export function resolveCodexExecutable(configuredPath, {
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  allowStandardFallback = true,
  fallback = 'codex',
  skipPathProbe = false,
  skipAppxProbe = false,
} = {}) {
  const trimmed = typeof configuredPath === 'string' ? configuredPath.trim() : '';
  if (!trimmed) {
    return (allowStandardFallback && findStandardCodexBinary({ platform, env, homeDir, skipPathProbe, skipAppxProbe }))
      || fallback;
  }
  if (!path.isAbsolute(trimmed)) return trimmed;
  if (isExistingFile(trimmed)) return trimmed;
  if (isExistingDir(trimmed)) {
    const fromDir = pickNewestBinaryInDir(trimmed, defaultBinaryNames(platform));
    if (fromDir) return fromDir;
  }
  const recovered = recoverMovedBinary(trimmed, { platform });
  if (recovered) return recovered;
  if (allowStandardFallback) {
    const standard = findStandardCodexBinary({ platform, env, homeDir, skipPathProbe, skipAppxProbe });
    if (standard) return standard;
  }
  return fallback !== undefined ? fallback : trimmed;
}

export function resolveCodexEngine(provider, {
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  skipPathProbe = false,
  skipAppxProbe = false,
} = {}) {
  if (provider === 'openai' && env.CODEX_DELEGATE_NATIVE_EXE) {
    const nativeCandidate = resolveCodexExecutable(env.CODEX_DELEGATE_NATIVE_EXE, {
      platform,
      env,
      homeDir,
      allowStandardFallback: false,
      fallback: null,
      skipPathProbe,
      skipAppxProbe,
    });
    if (nativeCandidate) return nativeCandidate;
  }
  return resolveCodexExecutable(env.CODEX_DELEGATE_EXE, {
    platform,
    env,
    homeDir,
    allowStandardFallback: true,
    fallback: 'codex',
    skipPathProbe,
    skipAppxProbe,
  });
}
