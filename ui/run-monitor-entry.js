import { App } from '@modelcontextprotocol/ext-apps';
import { createRunMonitorView } from './run-monitor-view.js';

const app = new App({ name: 'codex-delegate-run-monitor', version: __PLUGIN_VERSION__ }, {});
const toast = document.getElementById('toast');
let toastTimer;

function showToast(text) {
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2400);
}

async function callTool(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result?.isError) {
    throw new Error(result.structuredContent?.message || result.content?.[0]?.text || '监控请求失败。');
  }
  return result?.structuredContent;
}

function syncHostTheme(context) {
  const dark = context?.theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'ink' : 'fuling';
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

const monitor = createRunMonitorView({
  callTool,
  showToast,
  getTool: 'monitor_get_runs',
  cancelTool: 'monitor_cancel_run',
});

app.onhostcontextchanged = syncHostTheme;
app.onteardown = () => {
  monitor.dispose();
  clearTimeout(toastTimer);
  return {};
};

async function connect() {
  try {
    await app.connect();
    syncHostTheme(app.getHostContext());
    monitor.setOpen(true);
    monitor.connect();
  } catch {
    document.getElementById('monitorSyncHint').textContent = '未连接到派活服务';
  }
}

void connect();
