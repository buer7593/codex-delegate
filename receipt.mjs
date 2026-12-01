// 先解析完整回执，再限制返回给调用方的摘要长度。
export function interpretReceipt({ raw = '', readError, spawnError = null, cancellation, exitCode, turn }) {
  if (readError && readError.code !== 'ENOENT') spawnError ||= 'summary_unreadable';
  raw = raw.trim();
  let receipt;
  try { receipt = JSON.parse(raw); } catch { receipt = null; }
  const turnCompleted = exitCode === 0 && turn === 'turn.completed';
  const verdict = receipt?.taskStatus;
  const status = cancellation || (turnCompleted && verdict === 'done' ? 'reported_done'
    : turnCompleted && verdict === 'blocked' ? 'blocked' : 'failed');
  const summary = (typeof receipt?.summary === 'string' ? receipt.summary : raw).slice(0, 16000);
  return { status, summary, spawnError };
}
