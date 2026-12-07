function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

// 先解析完整回执，再限制返回给调用方的摘要长度。
export function interpretReceipt({
  raw = '', readError, lastAgentMessage = '', spawnError = null, cancellation, exitCode, turn,
  fileChangeCount = 0, commands = [],
}) {
  const unreadable = readError && readError.code !== 'ENOENT';
  if (unreadable) spawnError ||= 'summary_unreadable';
  raw = raw.trim();
  lastAgentMessage = lastAgentMessage.trim();
  if (!raw && !unreadable) raw = lastAgentMessage;
  const receipt = parseJson(raw);
  const turnCompleted = exitCode === 0 && turn === 'turn.completed';
  const verdict = receipt?.taskStatus;
  let status = cancellation || (turnCompleted && verdict === 'done' ? 'reported_done'
    : turnCompleted && verdict === 'blocked' ? 'blocked' : 'failed');
  let summary = typeof receipt?.summary === 'string' ? receipt.summary : raw;
  const hasExecutionEvidence = fileChangeCount > 0
    || (commands.length > 0 && commands.every(command => command.exitCode === 0));
  if (status === 'failed' && turnCompleted && !cancellation && !spawnError && hasExecutionEvidence) {
    status = 'completed_no_receipt';
    summary = lastAgentMessage && parseJson(lastAgentMessage) === undefined
      ? lastAgentMessage
      : `Codex 已正常结束（exit 0，记录到 ${fileChangeCount} 个文件变更、${commands.length} 条命令），但未输出结构化回执，请核对实际改动。`;
  }
  return { status, summary: summary.slice(0, 16000), spawnError };
}
