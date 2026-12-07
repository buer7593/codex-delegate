import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpretReceipt } from './receipt.mjs';

const completed = { exitCode: 0, turn: 'turn.completed' };
const longSummary = '摘要'.repeat(9000);
for (const [taskStatus, status] of [['done', 'reported_done'], ['blocked', 'blocked']]) {
  test(`long ${taskStatus} receipt is parsed before truncation`, () => {
    const raw = JSON.stringify({ taskStatus, summary: longSummary });
    assert.ok(raw.length > 16000);
    const result = interpretReceipt({ ...completed, raw });
    assert.equal(result.status, status);
    assert.equal(result.summary, longSummary.slice(0, 16000));
    assert.equal(result.summary.length, 16000);
  });
}

test('invalid long receipt falls back to truncated raw text', () => {
  const raw = ' {broken'.repeat(3000);
  const result = interpretReceipt({ ...completed, raw });
  assert.equal(result.status, 'failed');
  assert.equal(result.summary, raw.trim().slice(0, 16000));
  assert.equal(result.summary.length, 16000);
});

test('cancellation and unsuccessful turns override done', () => {
  const raw = JSON.stringify({ taskStatus: 'done', summary: 'ok' });
  for (const cancellation of ['timed_out', 'cancelled']) {
    assert.equal(interpretReceipt({ ...completed, raw, cancellation }).status, cancellation);
  }
  assert.equal(interpretReceipt({ ...completed, raw, exitCode: 1 }).status, 'failed');
  assert.equal(interpretReceipt({ ...completed, raw, turn: 'turn.failed' }).status, 'failed');
});

test('missing receipt does not set spawn error', () => {
  const result = interpretReceipt({ ...completed, readError: { code: 'ENOENT' } });
  assert.deepEqual(result, { status: 'failed', summary: '', spawnError: null });
});

test('other read errors preserve existing spawn error or set unreadable', () => {
  const readError = { code: 'EACCES' };
  assert.equal(interpretReceipt({ ...completed, readError }).spawnError, 'summary_unreadable');
  assert.equal(interpretReceipt({ ...completed, readError, spawnError: 'spawn_failed' }).spawnError, 'spawn_failed');
});

test('non-string summary falls back to raw receipt', () => {
  const raw = JSON.stringify({ taskStatus: 'done', summary: 42 });
  assert.equal(interpretReceipt({ ...completed, raw }).summary, raw);
});

test('empty or missing file uses a structured agent message as the receipt', () => {
  for (const [taskStatus, status] of [['done', 'reported_done'], ['blocked', 'blocked']]) {
    const lastAgentMessage = JSON.stringify({ taskStatus, summary: '来自 JSONL 的回执' });
    for (const file of [{ raw: ' \n ' }, { readError: { code: 'ENOENT' } }]) {
      assert.deepEqual(interpretReceipt({ ...completed, ...file, lastAgentMessage }), {
        status, summary: '来自 JSONL 的回执', spawnError: null,
      });
    }
  }
});

test('empty receipt with file changes or successful commands reports completion with a summary', () => {
  const changesOnly = interpretReceipt({ ...completed, fileChangeCount: 6 });
  assert.equal(changesOnly.status, 'completed_no_receipt');
  assert.match(changesOnly.summary, /6 个文件变更.*0 条命令.*未输出结构化回执/);

  const commandsOnly = interpretReceipt({
    ...completed, commands: [{ exitCode: 0 }], lastAgentMessage: '  验证已通过。  ',
  });
  assert.equal(commandsOnly.status, 'completed_no_receipt');
  assert.equal(commandsOnly.summary, '验证已通过。');
});

test('empty receipt without execution evidence or with unsuccessful commands alone stays failed', () => {
  for (const commands of [[], [{ exitCode: 0 }, { exitCode: 1 }], [{ exitCode: null }]]) {
    assert.deepEqual(interpretReceipt({ ...completed, commands }), {
      status: 'failed', summary: '', spawnError: null,
    });
  }
});

test('execution evidence cannot override cancellation, a failed turn or a receipt read error', () => {
  const evidence = { ...completed, fileChangeCount: 1, commands: [{ exitCode: 0 }] };
  assert.equal(interpretReceipt({ ...evidence, cancellation: 'cancelled' }).status, 'cancelled');
  assert.equal(interpretReceipt({ ...evidence, exitCode: 1 }).status, 'failed');
  assert.equal(interpretReceipt({ ...evidence, turn: 'turn.failed' }).status, 'failed');
  assert.equal(interpretReceipt({ ...evidence, spawnError: 'spawn_failed' }).status, 'failed');
  assert.deepEqual(interpretReceipt({
    ...evidence,
    readError: { code: 'EACCES' },
    lastAgentMessage: JSON.stringify({ taskStatus: 'done', summary: 'ok' }),
  }), { status: 'failed', summary: '', spawnError: 'summary_unreadable' });
});
