// 此函数由 Sidecar 序列化后注入桌面渲染器执行，必须保持内部完全自包含。
export function renderTitlebar(summary) {
  const id = 'ag-codex-delegate-titlebar';
  const current = document.getElementById(id);
  const removeHost = (host) => {
    clearTimeout(host.expireTimer);
    host.disposeDetails?.();
    host.remove();
  };
  if (!summary) {
    if (current) removeHost(current);
    return false;
  }

  const titlebar = document.querySelector('[class*="@container/titlebar"]');
  let anchor = titlebar?.querySelector('#ag-usage-monitor-capsule');
  if (!anchor?.getClientRects().length) anchor = titlebar?.querySelector('[data-testid="toggle-aux-sidebar"]');
  if (!anchor?.parentElement || !anchor.getClientRects().length) {
    if (current) removeHost(current);
    return false;
  }

  const formatSec = (sec) => {
    const s = Math.max(0, Number(sec) || 0);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m + 'm' + String(rem).padStart(2, '0') + 's';
  };

  const statusLabels = {
    running: '运行中',
    cancelling: '中止中',
    reported_done: '已完成',
    completed_no_receipt: '缺回执',
    failed: '失败',
    timed_out: '已超时',
    blocked: '已阻塞',
    cancelled: '已中止',
    rejected: '已拒绝',
  };

  let host = current;
  if (host && !host.disposeDetails) {
    removeHost(host);
    host = null;
  }
  if (!host) {
    host = document.createElement('span');
    host.id = id;
    const surface = host.attachShadow({ mode: 'open' });
    const detailsWidth = 472;
    const css = document.createElement('style');
    css.textContent = [
      ':host{display:inline-flex;flex:0 0 auto;align-items:center;min-width:0;-webkit-app-region:no-drag}',
      'button.trigger{display:inline-flex;align-items:center;gap:6px;border:1px solid transparent;border-radius:7px;background:transparent;color:inherit;font:inherit;font-size:12.5px;font-weight:600;line-height:1;padding:4px 9px;white-space:nowrap;cursor:pointer;transition:background .15s,border-color .15s,box-shadow .15s}',
      'button.trigger:hover{background:color-mix(in srgb,currentColor 8%,transparent);border-color:color-mix(in srgb,currentColor 14%,transparent)}',
      'button.trigger[data-active]{background:color-mix(in srgb,#3b82f6 14%,transparent);border-color:color-mix(in srgb,#60a5fa 34%,transparent)}',
      'button.trigger:focus-visible{outline:2px solid #60a5fa;outline-offset:1px}',
      '.dot{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.45;flex-shrink:0}',
      'button.trigger[data-active] .dot{background:#60a5fa;opacity:1;box-shadow:0 0 0 3px color-mix(in srgb,#3b82f6 28%,transparent)}',
      '.progress-txt{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-variant-numeric:tabular-nums;font-size:12px;opacity:.84}',
      `[popover]{position:fixed;inset:auto;margin:0;width:${detailsWidth}px;max-width:calc(100vw - 16px);overflow:auto;overflow-wrap:anywhere;box-sizing:border-box;padding:14px 16px;border-radius:10px;border:1px solid color-mix(in srgb,CanvasText 14%,transparent);background:color-mix(in srgb,Canvas 96%,CanvasText 4%);color:CanvasText;box-shadow:0 1px 0 color-mix(in srgb,CanvasText 6%,transparent) inset,0 14px 36px rgba(0,0,0,.42);font:12.5px/1.5 "Inter","Segoe UI","PingFang SC",system-ui,sans-serif}`,
      '.card-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:5px 12px;padding-bottom:10px;border-bottom:1px solid color-mix(in srgb,CanvasText 10%,transparent)}',
      '.head-left{display:inline-flex;align-items:center;gap:8px;font-size:14px;font-weight:700;letter-spacing:-.01em}',
      '.head-left svg{color:#60a5fa;flex-shrink:0}',
      '.head-right{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;opacity:.7;font-variant-numeric:tabular-nums}',
      '.runs{display:flex;flex-direction:column;gap:10px;padding:12px 0 10px}',
      '.empty{padding:8px 2px;opacity:.68}',
      '.run-item{display:flex;flex-direction:column;gap:6px;padding:9px 11px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 8%,transparent);background:color-mix(in srgb,CanvasText 3%,transparent)}',
      '.run-row1{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px 12px;min-width:0}',
      '.run-title-wrap{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 120px}',
      '.sdot{width:6px;height:6px;border-radius:50%;flex-shrink:0}',
      '.sdot.running{background:#60a5fa;box-shadow:0 0 0 3px color-mix(in srgb,#3b82f6 26%,transparent)}',
      '.sdot.done{background:#10b981}',
      '.sdot.warn{background:#f59e0b}',
      '.sdot.fail{background:#f43f5e}',
      '.run-title{font-weight:650;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}',
      '.run-metrics{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;opacity:.76;font-variant-numeric:tabular-nums;max-width:100%}',
      '.run-row2{display:flex;flex-wrap:wrap;align-items:center;gap:4px 7px;padding-left:14px;min-width:0}',
      '.act-label{opacity:.8;font-weight:600}',
      '.count-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:5px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;background:color-mix(in srgb,#3b82f6 16%,transparent);border:1px solid color-mix(in srgb,#60a5fa 26%,transparent);color:#7eb2ff;min-width:0;box-sizing:border-box}',
      '.sep{opacity:.42;flex-shrink:0}',
      '.detail-preview{opacity:.74;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1 1 90px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}',
      '.bar-track{height:4px;border-radius:999px;background:color-mix(in srgb,CanvasText 11%,transparent);overflow:hidden;margin:3px 0 0 14px}',
      '.bar-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,#2563eb,#60a5fa);transition:width .28s ease}',
      '.card-foot{padding-top:10px;border-top:1px solid color-mix(in srgb,CanvasText 10%,transparent);opacity:.62}',
      '@media(max-width:660px){.progress-txt{display:none}}',
      '@media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}',
    ].join('');

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'trigger';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', 'codex-topbar-details');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    const percent = document.createElement('span');
    percent.className = 'progress-txt';
    button.append(dot, label, percent);

    const details = document.createElement('div');
    details.id = 'codex-topbar-details';
    details.setAttribute('popover', 'manual');
    details.setAttribute('role', 'region');
    details.setAttribute('aria-label', '实时派活监控详情');

    const head = document.createElement('div');
    head.className = 'card-head';
    const headLeft = document.createElement('div');
    headLeft.className = 'head-left';
    const pulseSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    pulseSvg.setAttribute('width', '14');
    pulseSvg.setAttribute('height', '14');
    pulseSvg.setAttribute('viewBox', '0 0 24 24');
    pulseSvg.setAttribute('fill', 'none');
    pulseSvg.setAttribute('stroke', 'currentColor');
    pulseSvg.setAttribute('stroke-width', '2.2');
    pulseSvg.setAttribute('stroke-linecap', 'round');
    pulseSvg.setAttribute('stroke-linejoin', 'round');
    const pulsePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pulsePath.setAttribute('d', 'M3 12h4l3-7 4 14 3-7h4');
    pulseSvg.appendChild(pulsePath);
    const headTitle = document.createElement('span');
    headTitle.textContent = '实时派活监控';
    headLeft.append(pulseSvg, headTitle);
    const headRight = document.createElement('span');
    headRight.className = 'head-right';
    head.append(headLeft, headRight);

    const runsWrap = document.createElement('div');
    runsWrap.className = 'runs';

    const foot = document.createElement('div');
    foot.className = 'card-foot';
    foot.textContent = '完整命令流、红绿 Diff 与中止操作见「派活控制台 → 实时监控」';

    details.append(head, runsWrap, foot);
    surface.append(css, button, details);

    let hoveringButton = false;
    let hoveringDetails = false;
    let pinned = false;
    let closeTimer;

    const positionDetails = () => {
      const rect = button.getBoundingClientRect();
      const margin = 8;
      const gap = 6;
      const belowTop = Math.max(margin, rect.bottom + gap);
      const aboveBottom = Math.min(window.innerHeight - margin, rect.top - gap);
      const below = Math.max(0, window.innerHeight - margin - belowTop);
      const above = Math.max(0, aboveBottom - margin);
      details.style.maxHeight = '';
      const openAbove = details.offsetHeight > below && above > below;
      details.style.maxHeight = (openAbove ? above : below) + 'px';
      const height = details.offsetHeight;
      const top = openAbove ? aboveBottom - height : belowTop;
      const width = details.offsetWidth || Math.min(detailsWidth, window.innerWidth - margin * 2);
      details.style.top = Math.max(margin, Math.min(top, window.innerHeight - height - margin)) + 'px';
      details.style.right = Math.max(margin, Math.min(window.innerWidth - rect.right, window.innerWidth - width - margin)) + 'px';
    };

    const isDetailsOpen = () => details.matches(':popover-open');
    host.positionOpenDetails = () => {
      if (isDetailsOpen()) positionDetails();
    };
    const clearCloseTimer = () => {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    };
    const hideDetails = () => {
      try {
        details.hidePopover();
      } catch {
        return;
      }
      pinned = false;
      hoveringDetails = false;
    };
    const dismissOnOutsideClick = (event) => {
      const path = event.composedPath();
      if (isDetailsOpen() && !path.includes(button) && !path.includes(details)) hideDetails();
    };
    const dismissOnEscape = (event) => {
      if (event.key === 'Escape' && !event.defaultPrevented && isDetailsOpen()) hideDetails();
    };
    host.disposeDetails = () => {
      clearCloseTimer();
      document.removeEventListener('click', dismissOnOutsideClick, true);
      document.removeEventListener('keydown', dismissOnEscape);
      window.removeEventListener('resize', positionDetails);
    };
    const showDetails = () => {
      positionDetails();
      try {
        details.showPopover({ source: button });
      } catch {
        return false;
      }
      if (!isDetailsOpen()) return false;
      positionDetails();
      document.addEventListener('click', dismissOnOutsideClick, true);
      document.addEventListener('keydown', dismissOnEscape);
      window.addEventListener('resize', positionDetails);
      return true;
    };
    const canCloseOnLeave = () => !pinned && !hoveringButton && !hoveringDetails && isDetailsOpen();
    const scheduleClose = () => {
      if (!canCloseOnLeave() || closeTimer !== undefined) return;
      closeTimer = setTimeout(() => {
        closeTimer = undefined;
        if (canCloseOnLeave()) hideDetails();
      }, 180);
    };

    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      hoveringButton = true;
      clearCloseTimer();
      if (!isDetailsOpen()) showDetails();
    });
    details.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      hoveringDetails = true;
      clearCloseTimer();
    });
    button.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'touch') return;
      hoveringButton = false;
      scheduleClose();
    });
    details.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'touch') return;
      hoveringDetails = false;
      scheduleClose();
    });
    button.addEventListener('click', () => {
      if (isDetailsOpen() && pinned) {
        hideDetails();
        return;
      }
      pinned = isDetailsOpen() || showDetails();
      if (pinned) clearCloseTimer();
    });
    details.addEventListener('toggle', (event) => {
      button.setAttribute('aria-expanded', String(event.newState === 'open'));
      if (event.newState === 'closed') {
        pinned = false;
        hoveringDetails = false;
        host.disposeDetails();
      }
    });

    host.renderSummary = ({ available, count, run, runs = [] }) => {
      const activeCount = Number(count) || 0;
      button.toggleAttribute('data-active', activeCount > 0);
      label.textContent = activeCount > 0 ? activeCount + ' 派活中' : '派活';
      percent.textContent = activeCount > 0 && run ? run.progress + '%' : '';

      const itemList = Array.isArray(runs) && runs.length ? runs : (run ? [run] : []);
      if (!available) {
        headRight.textContent = '状态读取异常';
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = '暂时无法读取派活监控记录。';
        runsWrap.replaceChildren(empty);
        button.title = '暂时无法读取派活状态';
        return;
      }

      headRight.textContent = activeCount > 0
        ? activeCount + ' 个任务运行中'
        : (itemList.length ? '空闲 · 最近 ' + itemList.length + ' 条' : '当前空闲');

      if (!itemList.length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = '暂无派活记录。通过 /codex-delegate 派单后可在这里实时查看进度。';
        runsWrap.replaceChildren(empty);
        button.title = '当前无派活任务';
        return;
      }

      const nodes = itemList.map((item) => {
        const box = document.createElement('div');
        box.className = 'run-item';

        const row1 = document.createElement('div');
        row1.className = 'run-row1';
        const titleWrap = document.createElement('div');
        titleWrap.className = 'run-title-wrap';
        const sdot = document.createElement('span');
        const warn = item.status === 'blocked' || item.status === 'completed_no_receipt';
        const dotType = item.isActive ? 'running' : item.status === 'reported_done' ? 'done' : warn ? 'warn' : 'fail';
        sdot.className = 'sdot ' + dotType;
        const titleEl = document.createElement('span');
        titleEl.className = 'run-title';
        titleEl.textContent = item.project ? '[' + item.project + '] ' + (item.title || '派活任务') : (item.title || '派活任务');
        titleWrap.append(sdot, titleEl);

        const metrics = document.createElement('span');
        metrics.className = 'run-metrics';
        const metricParts = [item.executor || 'Codex'];
        if (item.isActive) metricParts.push(item.progress + '%');
        else if (item.cache !== null && item.cache !== undefined) metricParts.push('缓存 ' + item.cache + '%');
        metricParts.push(formatSec(item.elapsed));
        metrics.textContent = metricParts.join(' · ');
        row1.append(titleWrap, metrics);

        const row2 = document.createElement('div');
        row2.className = 'run-row2';
        const actLabel = document.createElement('span');
        actLabel.className = 'act-label';
        const countBadge = document.createElement('span');
        countBadge.className = 'count-badge';
        const sep = document.createElement('span');
        sep.className = 'sep';
        sep.textContent = '·';
        const detail = document.createElement('span');
        detail.className = 'detail-preview';

        const stText = statusLabels[item.status] || item.status;
        if (item.isActive && item.latestCmd) {
          actLabel.textContent = '执行命令';
          countBadge.textContent = '[' + item.cmdCount + '条]';
          detail.textContent = item.latestCmd;
        } else if (item.fileCount > 0) {
          actLabel.textContent = item.isActive ? '变更文件' : stText;
          countBadge.textContent = '[' + item.fileCount + '文件]';
          detail.textContent = item.filesPreview || item.summaryPreview || item.latestCmd || item.model;
        } else if (item.cmdCount > 0) {
          actLabel.textContent = stText;
          countBadge.textContent = '[' + item.cmdCount + '命令]';
          detail.textContent = item.summaryPreview || item.latestCmd || item.model;
        } else {
          actLabel.textContent = stText;
          countBadge.textContent = '[' + (item.model || item.executor) + ']';
          detail.textContent = item.summaryPreview || '准备就绪';
        }
        row2.append(actLabel, countBadge, sep, detail);
        box.append(row1, row2);

        if (item.isActive) {
          const track = document.createElement('div');
          track.className = 'bar-track';
          const fill = document.createElement('div');
          fill.className = 'bar-fill';
          fill.style.width = item.progress + '%';
          track.appendChild(fill);
          box.appendChild(track);
        }
        return box;
      });

      runsWrap.replaceChildren(...nodes);
      const first = itemList[0];
      button.title = activeCount > 0
        ? first.executor + ' 运行中 · ' + first.progress + '% · ' + formatSec(first.elapsed)
        : first.executor + ' · ' + (statusLabels[first.status] || first.status) + ' · ' + formatSec(first.elapsed);
      button.setAttribute('aria-label', activeCount > 0 ? '查看 ' + activeCount + ' 个运行中派活' : '查看最近派活详情');
    };
  }

  if (host.parentElement !== anchor.parentElement || host.nextElementSibling !== anchor) {
    anchor.before(host);
  }
  host.renderSummary(summary);
  host.positionOpenDetails();
  clearTimeout(host.expireTimer);
  host.expireTimer = setTimeout(() => removeHost(host), 15000);
  return host.isConnected;
}
