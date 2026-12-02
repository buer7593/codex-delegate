import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const sessionKeyPattern = /^[A-Za-z0-9_-]{1,64}$/;
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isThreadId(value) {
  return typeof value === 'string' && uuidPattern.test(value);
}

function sessionError(code, message) {
  return Object.assign(new Error(message), { code });
}

// 调用方从读取到写回索引期间都持有工作区锁。
export function prepareTaskSession({ dataDir, workspaceId, conversationId, sessionKey, sessionAction, provider, model, mode, allowModeUpgrade = false }) {
  const dir = path.join(dataDir, 'task-sessions');
  // 同一工作区内按对话和任务编号归组，避免同名任务串线。
  const scope = { workspaceId, conversationId: conversationId.toLowerCase(), sessionKey };
  const recordId = createHash('sha256').update(`${workspaceId}:${scope.conversationId}:${sessionKey}`).digest('hex');
  const file = path.join(dir, `${recordId}.json`);
  const binding = { provider, model, mode };
  let modeUpgraded = false;

  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') {
      throw sessionError('session_index_unreadable', '无法读取当前任务的续聊索引。');
    }
  }

  let record;
  if (raw === undefined) {
    if (sessionAction !== 'start') {
      throw sessionError('session_not_found', '当前工作区和对话下没有登记此 sessionKey。请核对工作区、conversationId 和 sessionKey。');
    }
  } else {
    try { record = JSON.parse(raw); } catch {}
    if (!isThreadId(record?.threadId) || !['active', 'finished'].includes(record.state)) {
      throw sessionError('session_index_invalid', '续聊记录无效，请使用新 sessionKey 显式 start。');
    }
    if (Object.entries(scope).some(([field, value]) => record[field] !== value)) {
      throw sessionError('session_binding_mismatch', '续聊记录的工作区、conversationId 或 sessionKey 不匹配。');
    }
    // 明确结束后保留关闭状态，防止旧任务编号被重新启用。
    if (sessionAction === 'finish') {
      const indexUpdated = record.state !== 'finished';
      if (indexUpdated) writeRecord(file, { ...record, state: 'finished' });
      return { indexUpdated };
    }
    if (record.state === 'finished') {
      throw sessionError('session_finished', '此续聊任务已结束。请用新的 sessionKey 开启新任务。');
    }
    if (sessionAction === 'start') {
      throw sessionError('session_already_exists', '当前工作区和对话已登记此 sessionKey。请使用 resume 或换一个 sessionKey。');
    }
    if (record.provider !== provider || record.model !== model) {
      throw sessionError('session_binding_mismatch', '续聊记录的提供方、所选模型或授权模式不匹配。请使用原绑定。');
    }
    if (record.mode !== mode) {
      // 仅允许在显式授权 allowModeUpgrade 时从只读升级到写入，禁止静默提权或反向降级。
      if (record.mode === 'read-only' && mode === 'workspace-write' && allowModeUpgrade === true) {
        modeUpgraded = true;
      } else {
        throw sessionError('session_binding_mismatch', '续聊记录的授权模式不匹配。请使用原绑定；若需由只读升级为写入，请显式传入 allowModeUpgrade: true。');
      }
    }
  }

  return {
    threadId: record?.threadId,
    modeUpgraded,
    save(threadId) {
      writeRecord(file, { ...scope, ...binding, threadId, state: 'active', lastCompletedAt: Date.now() });
    },
  };
}

// 先写同目录临时文件，再原子替换正式索引。
function writeRecord(file, metadata) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const descriptor = openSync(temporary, 'wx', 0o600);
    try {
      try { writeFileSync(descriptor, JSON.stringify(metadata) + '\n'); }
      finally { closeSync(descriptor); }
      renameSync(temporary, file);
    } catch (error) {
      try { unlinkSync(temporary); } catch {}
      throw error;
    }
  } catch {
    throw sessionError('session_index_unwritable', '无法写入当前任务的续聊索引。');
  }
}
