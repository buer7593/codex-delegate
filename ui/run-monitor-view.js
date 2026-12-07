const MONITOR_STATUS_LABELS = {
  running: '运行中',
  cancelling: '中止中…',
  reported_done: '已完成',
  completed_no_receipt: '已完成（缺回执）',
  blocked: '已阻塞',
  failed: '失败',
  timed_out: '已超时',
  cancelled: '已中止',
  rejected: '已拒绝',
};

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor((ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${String(rem).padStart(2, '0')}s`;
}

// Monitor state belongs to the mounted view. Both views share the MCP worker's runs.
export function createRunMonitorView({ callTool, showToast, onActiveCount = () => {}, getTool, cancelTool }) {
  const $ = (id) => document.getElementById(id);
  let monitorSnapshot = { activeCount: 0, runs: [] };
  let selectedRunId = null;
  let currentRunId = null;
  let diffExpanded = false;
  let renderedDiff = null;
  let cancellingRunId = null;
  let connected = false;
  let open = false;
  let fetching = false;
  let timer;
  let epoch = 0;
  const search = $('monitorSearch');
  const follow = $('monitorFollow');
  const navigation = $('monitorNavigation');
  const narrow = navigation ? window.matchMedia('(max-width: 650px)') : null;

  const isActive = (status) => status === 'running' || status === 'cancelling';

  function renderDiffLines(diffText) {
    const box = $('monitorDiffBox');
    if (!diffText) {
      renderedDiff = null;
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = !diffExpanded;
    if (!diffExpanded) return;
    if (diffText === renderedDiff) return;
    renderedDiff = diffText;
    const lines = diffText.split(/\r?\n/);
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const span = document.createElement('span');
      let cls = 'diff-line';
      if (line.startsWith('+') && !line.startsWith('+++')) cls += ' add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls += ' del';
      else if (line.startsWith('@@')) cls += ' hunk';
      span.className = cls;
      span.textContent = line;
      fragment.appendChild(span);
    }
    box.replaceChildren(fragment);
  }

  function renderMonitor(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.runs)) return;
    monitorSnapshot = snapshot;
    const { activeCount, runs } = snapshot;
    onActiveCount(activeCount);

    const pinned = runs.find((item) => item.runId === selectedRunId);
    if (!pinned) selectedRunId = null;
    const current = pinned || runs.find((item) => isActive(item.status)) || runs[0] || null;
    if (follow && !follow.checked && current) selectedRunId = current.runId;
    const previous = currentRunId;
    currentRunId = current?.runId ?? null;
    if (previous !== currentRunId) diffExpanded = false;

    const execBadge = $('monitorExecBadge');
    const statusBadge = $('monitorStatusBadge');
    const modelBadge = $('monitorModelBadge');
    const effortBadge = $('monitorEffortBadge');
    const fastBadge = $('monitorFastBadge');
    const progressBar = $('monitorProgressBar');
    const cancelBtn = $('btnCancelRun');

    if (!current) {
      execBadge.textContent = '空闲';
      execBadge.className = 'meta-pill monitor-exec-badge';
      statusBadge.textContent = '暂无派单';
      statusBadge.className = 'meta-pill';
      modelBadge.hidden = effortBadge.hidden = fastBadge.hidden = true;
      $('monitorElapsed').textContent = '--';
      cancelBtn.hidden = true;
      $('monitorTaskPreview').textContent = '当前暂无派单记录。通过 /codex-delegate 或「给 Codex 派活」发起任务后，这里会实时展示进度、命令流与 Diff。';
      progressBar.style.width = '0%';
      progressBar.className = 'progress-fill monitor-progress-fill';
      $('monitorProgressText').textContent = '0%';
      $('monitorWorkspace').textContent = '—';
      $('monitorSyncHint').textContent = open ? '等待派单' : '暂无活跃派单';
      $('monitorTokenGrid').hidden = true;
      $('monitorCmdCount').textContent = '0 条';
      $('monitorCommandList').innerHTML = '<div class="monitor-empty">暂无命令执行记录</div>';
      $('monitorFileCount').textContent = '0 个文件';
      $('btnToggleDiff').hidden = true;
      $('monitorFileList').innerHTML = '<div class="monitor-empty">暂无文件变更记录</div>';
      renderDiffLines('');
      $('monitorSummarySection').hidden = true;
      renderHistory(runs);
      return;
    }

    const cancelling = current.status === 'cancelling' || cancellingRunId === current.runId;
    const isRunning = isActive(current.status);
    const missingReceipt = current.status === 'completed_no_receipt';
    const execType = current.executor === 'dsh' ? 'dsh' : 'codex';
    execBadge.textContent = execType === 'dsh' ? 'DSH' : 'Codex';
    execBadge.className = `meta-pill monitor-exec-badge ${execType}`;
    statusBadge.textContent = cancelling ? MONITOR_STATUS_LABELS.cancelling : (MONITOR_STATUS_LABELS[current.status] || current.status);
    statusBadge.className = missingReceipt ? 'monitor-status-pill warn' : 'meta-pill';
    modelBadge.hidden = !current.model;
    modelBadge.textContent = current.provider ? `${current.provider}/${current.model}` : current.model;
    effortBadge.hidden = !current.reasoningEffort;
    effortBadge.textContent = current.reasoningEffort;
    fastBadge.hidden = !current.fastMode;
    $('monitorElapsed').textContent = formatElapsed(current.elapsedMs);

    cancelBtn.hidden = !isRunning;
    cancelBtn.disabled = Boolean(cancellingRunId) || cancelling;
    cancelBtn.textContent = cancelling ? '中止中…' : '中止本单';

    $('monitorTaskPreview').textContent = current.taskPreview || '（未提供任务摘要）';
    const pct = Math.max(0, Math.min(100, Number(current.progress) || 0));
    progressBar.style.width = `${pct}%`;
    const failed = ['failed', 'timed_out', 'cancelled', 'rejected'].includes(current.status);
    progressBar.className = `progress-fill monitor-progress-fill ${execType}${isRunning ? ' running' : ''}${failed ? ' failed' : ''}${missingReceipt ? ' amber' : ''}`;
    $('monitorProgressText').textContent = `${pct}%`;
    $('monitorWorkspace').textContent = current.workspace || '—';
    $('monitorSyncHint').textContent = activeCount > 0 ? '实时同步中' : open ? '等待新派单' : '暂无活跃派单';

    const tokenGrid = $('monitorTokenGrid');
    if (current.usage) {
      tokenGrid.hidden = false;
      $('monitorInputTokens').textContent = Number(current.usage.inputTokens || 0).toLocaleString('zh-CN');
      $('monitorCachedTokens').textContent =
        `${Number(current.usage.cachedInputTokens || 0).toLocaleString('zh-CN')} (${current.usage.cacheHitPercent ?? 0}%)`;
      $('monitorOutputTokens').textContent = Number(current.usage.outputTokens || 0).toLocaleString('zh-CN');
    } else {
      tokenGrid.hidden = true;
    }

    const cmds = current.commands || [];
    $('monitorCmdCount').textContent = `${cmds.length} 条`;
    const cmdList = $('monitorCommandList');
    if (!cmds.length) {
      cmdList.innerHTML = '<div class="monitor-empty">暂无命令执行记录</div>';
    } else {
      cmdList.replaceChildren(...cmds.map((cmd) => {
        const row = document.createElement('div');
        row.className = 'monitor-cmd-item';
        const code = document.createElement('span');
        code.className = 'monitor-cmd-text';
        code.textContent = cmd.command || '（命令执行）';
        const pill = document.createElement('span');
        pill.className = 'meta-pill';
        pill.textContent = cmd.status === 'in_progress'
          ? '运行中'
          : (cmd.exitCode != null ? `exit ${cmd.exitCode}` : (cmd.status || '完成'));
        row.append(code, pill);
        return row;
      }));
    }

    const files = current.fileChanges || [];
    $('monitorFileCount').textContent = `${files.length} 个文件`;
    const fileList = $('monitorFileList');
    if (!files.length) {
      fileList.innerHTML = '<div class="monitor-empty">暂无文件变更记录</div>';
    } else {
      fileList.replaceChildren(...files.map((fc) => {
        const row = document.createElement('div');
        row.className = 'monitor-file-item';
        const pathSpan = document.createElement('span');
        pathSpan.className = 'monitor-file-path';
        pathSpan.textContent = fc.file;
        const kindSpan = document.createElement('span');
        kindSpan.className = 'meta-pill';
        kindSpan.textContent = fc.kind || 'update';
        row.append(pathSpan, kindSpan);
        return row;
      }));
    }

    const diffBtn = $('btnToggleDiff');
    const hasDiff = Boolean(current.diff);
    diffBtn.hidden = !hasDiff;
    diffBtn.setAttribute('aria-expanded', String(hasDiff && diffExpanded));
    diffBtn.textContent = diffExpanded ? '收起 Diff' : '展开 Diff';
    renderDiffLines(current.diff);

    const summarySec = $('monitorSummarySection');
    if (current.summary) {
      summarySec.hidden = false;
      $('monitorSummaryText').textContent = current.summary;
      const exitBadge = $('monitorExitBadge');
      exitBadge.hidden = current.exitCode == null;
      if (current.exitCode != null) exitBadge.textContent = `exit ${current.exitCode}`;
    } else {
      summarySec.hidden = true;
    }

    renderHistory(runs);
  }

  function renderHistory(runs) {
    const history = $('monitorHistoryList');
    const focusedRunId = history.contains(document.activeElement) ? document.activeElement.dataset.runId : null;
    const query = search?.value.trim().toLocaleLowerCase() || '';
    const filtered = runs.filter((item) => {
      const description = [item.taskPreview, item.workspace, item.executor, item.model].filter(Boolean).join(' ');
      return !query || description.toLocaleLowerCase().includes(query);
    });
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'monitor-empty';
      empty.textContent = query ? '没有匹配的任务' : '暂无派单记录';
      history.replaceChildren(empty);
      return;
    }

    let focusedButton;
    const runButton = (item) => {
      const button = document.createElement('button');
      const selected = item.runId === currentRunId;
      button.type = 'button';
      button.dataset.runId = item.runId;
      button.setAttribute('aria-pressed', String(selected));
      button.className = selected ? 'monitor-history-item active' : 'monitor-history-item';

      const title = document.createElement('span');
      title.className = 'monitor-history-title';
      const executor = item.executor === 'dsh' ? 'DSH' : 'Codex';
      const task = item.taskPreview || item.workspace || '派活任务';
      title.textContent = search ? task : '[' + executor + '] ' + task;
      title.title = task;
      const status = document.createElement('span');
      status.className = item.status === 'completed_no_receipt' ? 'monitor-status-pill warn' : 'meta-pill';
      if (search) status.dataset.executor = item.executor === 'dsh' ? 'dsh' : 'codex';
      status.textContent = (search ? executor + ' · ' : '') +
        (MONITOR_STATUS_LABELS[item.status] || item.status) + ' · ' + formatElapsed(item.elapsedMs);
      button.append(title, status);
      button.addEventListener('click', () => {
        if (!follow && selected) return;
        selectedRunId = item.runId;
        if (follow) follow.checked = false;
        renderMonitor(monitorSnapshot);
        if (narrow?.matches) {
          navigation.open = false;
          $('monitorStickyCard').focus({ preventScroll: true });
        }
      });
      if (item.runId === focusedRunId) focusedButton = button;
      return button;
    };

    if (!search) {
      history.replaceChildren(...filtered.map(runButton));
    } else {
      const groups = new Map();
      for (const item of filtered) {
        const workspace = item.workspace || '未记录工作区';
        if (!groups.has(workspace)) {
          const group = document.createElement('section');
          group.className = 'run-history-group';
          const label = document.createElement('h3');
          label.textContent = workspace.split(/[\\/]+/).filter(Boolean).at(-1) || workspace;
          label.title = workspace;
          group.append(label);
          groups.set(workspace, group);
        }
        groups.get(workspace).append(runButton(item));
      }
      history.replaceChildren(...groups.values());
    }
    focusedButton?.focus({ preventScroll: true });
  }

  function clearPoll() {
    clearTimeout(timer);
    timer = undefined;
  }

  function schedule() {
    clearPoll();
    if (!connected || document.hidden || fetching || cancellingRunId) return;
    if (!open && !monitorSnapshot.activeCount) return;
    const delay = monitorSnapshot.activeCount ? 1000 : 3000;
    timer = setTimeout(() => void refresh(), delay);
  }

  async function refresh() {
    if (!connected || document.hidden || fetching || cancellingRunId) return;
    clearPoll();
    fetching = true;
    const requestedEpoch = epoch;
    try {
      const snapshot = await callTool(getTool);
      if (connected && !document.hidden && requestedEpoch === epoch) renderMonitor(snapshot);
    } catch {
      if (connected && requestedEpoch === epoch) $('monitorSyncHint').textContent = '暂时无法同步，等待重试';
    } finally {
      fetching = false;
      schedule();
    }
  }

  async function cancelActiveRun() {
    const runId = currentRunId;
    const run = monitorSnapshot.runs.find((item) => item.runId === runId);
    if (!connected || !run || run.status !== 'running' || cancellingRunId) return;

    cancellingRunId = runId;
    epoch += 1;  // A read begun before cancel must not restore the old state.
    clearPoll();
    renderMonitor(monitorSnapshot);
    try {
      const snapshot = await callTool(cancelTool, { runId });
      if (!connected) return;
      if (snapshot) renderMonitor(snapshot);
      showToast('已发送中止指令');
    } catch (error) {
      if (connected) showToast('中止失败：' + error.message);
    } finally {
      cancellingRunId = null;
      if (connected) renderMonitor(monitorSnapshot);
      schedule();
    }
  }

  function onVisibilityChange() {
    clearPoll();
    if (document.hidden) epoch += 1;
    else if (open || monitorSnapshot.activeCount) void refresh();
  }

  function dispose() {
    connected = false;
    epoch += 1;
    clearPoll();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', dispose);
    narrow?.removeEventListener('change', onViewportChange);
  }

  function onViewportChange() {
    navigation.open = !narrow.matches;
  }

  search?.addEventListener('input', () => renderHistory(monitorSnapshot.runs));
  follow?.addEventListener('change', () => {
    selectedRunId = follow.checked ? null : currentRunId;
    renderMonitor(monitorSnapshot);
  });
  if (narrow) {
    onViewportChange();
    narrow.addEventListener('change', onViewportChange);
  }

  $('btnCancelRun').addEventListener('click', () => void cancelActiveRun());
  $('btnToggleDiff').addEventListener('click', () => {
    diffExpanded = !diffExpanded;
    renderMonitor(monitorSnapshot);
  });
  $('btnRefreshRuns').addEventListener('click', () => void refresh());
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', dispose, { once: true });

  return {
    connect() {
      connected = true;
      void refresh();
    },
    setOpen(visible) {
      open = visible;
      if (open) void refresh();
      else schedule();
    },
    refresh,
    dispose,
  };
}
