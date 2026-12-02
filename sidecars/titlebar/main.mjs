import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSummary } from './summary.mjs';
import { renderTitlebar } from './titlebar-view.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(here, '../..');
const prismBridge = path.resolve(pluginRoot, '../obsidian-prism/cdp.js');
const appData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
const dataDir = appData && path.isAbsolute(appData)
  ? path.resolve(appData, '../../../../plugin_data/codex-delegate')
  : path.resolve(pluginRoot, '../../antigravity/plugin_data/codex-delegate');
const require = createRequire(import.meta.url);

let bridge;
try {
  bridge = require(prismBridge);
  if (typeof bridge.listPages !== 'function' || !bridge.CdpSession) throw new Error('bridge');
} catch {
  console.error('顶部监控未启动：黑曜棱镜本地桥接不可用。');
  process.exit(0);
}

const sessions = new Map();
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
let timer;
let activeRefresh;
let stopping = false;
let previousStatus;

function desktopTarget(page, port) {
  try {
    const url = new URL(page.url);
    const ws = new URL(page.webSocketDebuggerUrl);
    return url.protocol === 'https:' && loopback.has(url.hostname) && !!url.port
      && ws.protocol === 'ws:' && loopback.has(ws.hostname) && Number(ws.port) === port
      && ws.pathname.startsWith('/devtools/page/');
  } catch {
    return false;
  }
}

function expression(snapshot) {
  return '(' + renderTitlebar.toString() + ')(' + JSON.stringify(snapshot) + ')';
}

function report(status) {
  if (status !== previousStatus) console.log(status);
  previousStatus = status;
}

async function refresh() {
  let port;
  try {
    port = Number(readFileSync(bridge.PORT_FILE, 'utf8').split(/\r?\n/, 1)[0]);
  } catch {
    port = 0;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    report('顶部监控等待反重力的本地调试连接。');
    return;
  }

  const pages = (await bridge.listPages(port)).filter((page) => desktopTarget(page, port)).slice(0, 8);
  if (stopping) return;
  const targets = new Set(pages.map((page) => page.webSocketDebuggerUrl));
  for (const [address, session] of sessions) {
    if (!targets.has(address) || session.closed) {
      session.close();
      sessions.delete(address);
    }
  }
  const update = expression(readSummary(dataDir));
  const results = await Promise.all(pages.map(async (page) => {
    const address = page.webSocketDebuggerUrl;
    try {
      let session = sessions.get(address);
      if (!session) {
        session = await bridge.CdpSession.connect(address, 1200);
        sessions.set(address, session);
      }
      return !stopping && await session.evaluate(update, false, 1200);
    } catch {
      sessions.get(address)?.close();
      sessions.delete(address);
      return false;
    }
  }));
  const count = results.filter(Boolean).length;
  report(count ? '顶部监控已挂载到 ' + count + ' 个反重力桌面窗口。' : '顶部监控等待反重力顶部栏。');
}

function tick() {
  activeRefresh = refresh()
    .catch(() => report('顶部监控等待反重力的本地调试连接。'))
    .finally(() => {
      if (!stopping) timer = setTimeout(tick, 2000);
    });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  await activeRefresh;
  await Promise.allSettled([...sessions.values()].map(async (session) => {
    try { await session.evaluate(expression(null), false, 600); }
    finally { session.close(); }
  }));
}

process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
tick();
