import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { findStandardCodexBinary, resolveCodexExecutable } from './codex-binary.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = __dirname;

export const ALLOWED_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

const DSH_MODES = new Set(['read-only', 'workspace-write']);
export const DSH_OFFICIAL_PROVIDERS = new Set(['deepseek-official', 'deepseek-account']);
export const DSH_OFFICIAL_EFFORTS = Object.freeze(['off', 'low', 'high', 'max']);
const DSH_EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const DSH_ALLOWED_EFFORTS = new Set(DSH_EFFORT_ORDER);
const DEFAULT_DSH_SETTINGS = Object.freeze({
  enabled: true,
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  reasoningEffort: 'high',
  mode: 'read-only',
  timeoutSec: 240,
  maxTotalTimeoutSec: 1800,
});

const TIMEOUT_VALIDATORS = {
  timeoutSec: [(value) => Number.isInteger(value) && value >= 30 && value <= 1800, '必须为 30 到 1800 之间的整数'],
  maxTotalTimeoutSec: [(value) => Number.isInteger(value) && value >= 60 && value <= 7200, '必须为 60 到 7200 之间的整数'],
};

const DSH_SETTING_VALIDATORS = {
  enabled: [(value) => typeof value === 'boolean', '必须为布尔值'],
  provider: [(value) => typeof value === 'string' && Boolean(value.trim()), '必须为非空字符串'],
  model: [(value) => typeof value === 'string' && Boolean(value.trim()), '必须为非空字符串'],
  reasoningEffort: [
    (value) => typeof value === 'string' && DSH_ALLOWED_EFFORTS.has(value.trim()),
    `必须为 ${DSH_EFFORT_ORDER.join('、')} 之一`,
  ],
  mode: [(value) => DSH_MODES.has(value), '必须为 read-only 或 workspace-write'],
  ...TIMEOUT_VALIDATORS,
};

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  model: 'gpt-6.2-sol',
  reasoningEffort: 'high',
  fastMode: false,
  timeoutSec: 300,
  maxTotalTimeoutSec: 1800,
  disableNodeRepl: true,
  dsh: DEFAULT_DSH_SETTINGS,
});

const PRIORITY_MODELS = [
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6-sol',
  'gpt-5.6-sol',
  'gpt-5.4',
  'gpt-5.3-codex',
];

const FALLBACK_EFFORTS = [
  { effort: 'low', description: 'Fast responses with lighter reasoning' },
  { effort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
  { effort: 'high', description: 'Greater reasoning depth for complex problems' },
  { effort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
  { effort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
  { effort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
];

const BANNER_EXTS = ['webp', 'png', 'jpg', 'jpeg', 'gif'];
const MAX_BANNER_BYTES = Math.floor(2.5 * 1024 * 1024);
export const DEFAULT_BANNER_POSITION = Object.freeze({ x: 50, y: 50, scale: 1 });
const CUSTOM_BANNER_POSITION = Object.freeze({ x: 50, y: 50, scale: 1 });
const BANNER_META_FILE = 'banner-meta.json';
const LIVE_REFRESH_COOLDOWN_MS = 20_000;
const LIVE_ERROR_COOLDOWN_MS = 3_000;
const LIVE_RPC_TIMEOUT_MS = 15_000;

let lastLiveRefreshAt = 0;
let lastLiveRefreshFailed = false;

export function resolveCodexHome(explicitHome) {
  return path.resolve(explicitHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

export function ensureDataDir(dataDir) {
  const resolved = path.resolve(dataDir || path.join(PLUGIN_ROOT, 'data'));
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

function mergeDshSettings(current, patch, strict = false) {
  const next = { ...current };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    if (strict) throw new Error('dsh 必须为配置对象');
    return next;
  }
  for (const [key, [isValid, message]] of Object.entries(DSH_SETTING_VALIDATORS)) {
    const value = patch[key];
    if (value === undefined) continue;
    if (isValid(value)) {
      next[key] = typeof value === 'string' ? value.trim() : value;
    } else if (strict) {
      throw new Error(`dsh.${key} ${message}`);
    }
  }
  next.maxTotalTimeoutSec = Math.max(next.maxTotalTimeoutSec, next.timeoutSec);
  return next;
}

function sanitizeSettings(raw = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const enabled = typeof merged.enabled === 'boolean' ? merged.enabled : DEFAULT_SETTINGS.enabled;
  const model =
    typeof merged.model === 'string' && merged.model.trim()
      ? merged.model.trim()
      : DEFAULT_SETTINGS.model;
  const reasoningEffort =
    typeof merged.reasoningEffort === 'string' && ALLOWED_EFFORTS.has(merged.reasoningEffort.trim())
      ? merged.reasoningEffort.trim()
      : DEFAULT_SETTINGS.reasoningEffort;
  const timeoutSec = TIMEOUT_VALIDATORS.timeoutSec[0](merged.timeoutSec)
    ? merged.timeoutSec
    : DEFAULT_SETTINGS.timeoutSec;
  const configuredTotalTimeout = TIMEOUT_VALIDATORS.maxTotalTimeoutSec[0](merged.maxTotalTimeoutSec)
    ? merged.maxTotalTimeoutSec
    : DEFAULT_SETTINGS.maxTotalTimeoutSec;
  const maxTotalTimeoutSec = Math.max(timeoutSec, configuredTotalTimeout);
  const fastMode = typeof merged.fastMode === 'boolean' ? merged.fastMode : DEFAULT_SETTINGS.fastMode;
  const disableNodeRepl =
    typeof merged.disableNodeRepl === 'boolean'
      ? merged.disableNodeRepl
      : DEFAULT_SETTINGS.disableNodeRepl;

  const dsh = mergeDshSettings(DEFAULT_DSH_SETTINGS, merged.dsh);
  return { enabled, model, reasoningEffort, fastMode, timeoutSec, maxTotalTimeoutSec, disableNodeRepl, dsh };
}

export function readSettings(dataDir) {
  const dir = ensureDataDir(dataDir);
  const filePath = path.join(dir, 'settings.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return sanitizeSettings(parsed);
  } catch {
    return sanitizeSettings();
  }
}

export function updateSettings(dataDir, patch = {}) {
  if (!patch || typeof patch !== 'object') {
    throw new Error('无效的配置参数');
  }
  const dir = ensureDataDir(dataDir);
  const current = readSettings(dir);
  const next = { ...current };

  if ('enabled' in patch && patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      throw new Error('enabled 必须为布尔值');
    }
    next.enabled = patch.enabled;
  }

  if ('model' in patch && patch.model !== undefined) {
    if (typeof patch.model !== 'string' || !patch.model.trim()) {
      throw new Error('model 必须为非空字符串');
    }
    next.model = patch.model.trim();
  }

  if ('reasoningEffort' in patch && patch.reasoningEffort !== undefined) {
    if (typeof patch.reasoningEffort !== 'string' || !ALLOWED_EFFORTS.has(patch.reasoningEffort.trim())) {
      throw new Error(`不支持的推理强度：${patch.reasoningEffort}`);
    }
    next.reasoningEffort = patch.reasoningEffort.trim();
  }

  if (patch.fastMode !== undefined) {
    if (typeof patch.fastMode !== 'boolean') throw new Error('fastMode 必须为布尔值');
    next.fastMode = patch.fastMode;
  }

  for (const [key, [isValid, message]] of Object.entries(TIMEOUT_VALIDATORS)) {
    const value = patch[key];
    if (value === undefined) continue;
    if (!isValid(value)) throw new Error(`${key} ${message}`);
    next[key] = value;
  }
  next.maxTotalTimeoutSec = Math.max(next.maxTotalTimeoutSec, next.timeoutSec);

  if ('disableNodeRepl' in patch && patch.disableNodeRepl !== undefined) {
    if (typeof patch.disableNodeRepl !== 'boolean') {
      throw new Error('disableNodeRepl 必须为布尔值');
    }
    next.disableNodeRepl = patch.disableNodeRepl;
  }

  if (patch.dsh !== undefined) {
    next.dsh = mergeDshSettings(current.dsh, patch.dsh, true);
  }

  const filePath = path.join(dir, 'settings.json');
  fs.writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

function resolveDshHome(dshHome) {
  return path.resolve(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
}

function readDshLedger(dshHome) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dshHome, '.dshw-usage.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function dshModelEvents(ledger) {
  const events = Array.isArray(ledger?.events) ? ledger.events : [];
  return events.map((event) => ({
    model: typeof event?.model === 'string' ? event.model.trim() : '',
    provider: typeof event?.provider === 'string' ? event.provider.trim() : '',
  }));
}

function yamlScalar(value = '') {
  if (value.startsWith('"')) {
    const quoted = value.match(/^"(?:\\.|[^"\\])*"/)?.[0];
    if (!quoted) return '';
    try {
      return JSON.parse(quoted);
    } catch {
      return quoted.slice(1, -1);
    }
  }
  if (value.startsWith("'")) {
    return value.match(/^'((?:''|[^'])*)'/)?.[1].replaceAll("''", "'") ?? '';
  }
  return value.replace(/(?:^|\s+)#.*$/, '').trim();
}

// 按当前缩进拆分块式 YAML 的同级条目。
function yamlBlocks(lines, sequence = false) {
  if (!lines.length) return [];
  const indent = Math.min(...lines.map((line) => line.indent));
  const blocks = [];
  for (const line of lines) {
    if (line.indent === indent && line.sequence === sequence) blocks.push([]);
    blocks.at(-1)?.push(line);
  }
  return blocks;
}

function yamlMap(lines) {
  return new Map(yamlBlocks(lines).map(([line, ...children]) => [line.key, { ...line, children }]));
}

function yamlSequence(lines) {
  return yamlBlocks(lines, true).map(([line, ...children]) => yamlMap(
    line.key ? [{ ...line, indent: line.keyIndent, sequence: false }, ...children] : children,
  ));
}

function readYamlLines(filePath) {
  try {
    return parseYamlLines(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return [];
  }
}

function parseYamlLines(content) {
  const lines = [];
  for (const sourceLine of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = sourceLine.match(/^( *)(-[ \t]+)?("(?:\\.|[^"])*"|'(?:''|[^'])*'|[^#:\s][^:]*?):(?:[ \t]+(.*)|$)/);
    if (match) {
      const [, padding, dash, rawKey, rawValue] = match;
      lines.push({
        indent: padding.length,
        keyIndent: padding.length + (dash?.length || 0),
        sequence: Boolean(dash),
        key: yamlScalar(rawKey.trim()),
        value: yamlScalar(rawValue),
        rawValue,
      });
    } else {
      const dash = sourceLine.match(/^( *)-(?:[ \t]+#.*)?[ \t]*$/);
      if (dash) lines.push({ indent: dash[1].length, sequence: true });
    }
  }
  return lines;
}

function readDshDesktop(dshHome) {
  return yamlSequence(readYamlLines(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')));
}

const DEEPSEEK_MODELS = ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'];

function dshDesktopProviders(desktop) {
  const config = desktop.find((item) => item.get('id')?.value === 'llm-pi-ai')?.get('config');
  return yamlMap(yamlMap(config?.children ?? []).get('providers')?.children ?? []);
}

function dshFlowEffortKeys(value = '') {
  if (!value.startsWith('{')) return [];
  const keys = [];
  let depth = 0;
  let start = 1;
  for (const { 0: token, index } of value.matchAll(/"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[{}\[\],]/g)) {
    if (depth === 1 && (token === ',' || token === '}')) {
      const key = value.slice(start, index).trim().match(/^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[\w-]+)\s*(?::|$)/)?.[1];
      if (key) keys.push(yamlScalar(key));
      if (token === '}') return /^\s*(?:#.*)?$/.test(value.slice(index + 1)) ? keys : [];
      start = index + 1;
    }
    if (token === '{' || token === '[') depth += 1;
    if (token === '}' || token === ']') depth -= 1;
  }
  return [];
}

function dshDeclaredEfforts(model) {
  const node = model?.get('reasoningEfforts');
  if (!node) return [];
  const entries = node.value ? new Set(dshFlowEffortKeys(node.rawValue)) : yamlMap(node.children);
  return DSH_EFFORT_ORDER.filter((key) => entries.has(key));
}

export function readDshDeclaredEfforts(llmYaml, providerId, modelId) {
  const providers = dshDesktopProviders(yamlSequence(parseYamlLines(llmYaml)));
  const provider = yamlMap(providers.get(providerId)?.children ?? []);
  const models = yamlSequence(provider.get('models')?.children ?? []);
  return dshDeclaredEfforts(models.find((model) => model.get('id')?.value === modelId));
}

function dshCatalogModel(provider, id, name = id, model) {
  const official = DSH_OFFICIAL_PROVIDERS.has(provider);
  const efforts = official ? [...DSH_OFFICIAL_EFFORTS] : dshDeclaredEfforts(model);
  return {
    id, name, reasoningSupported: efforts.length > 0, efforts,
    defaultEffort: efforts.includes('high') ? 'high' : (efforts[0] ?? null),
  };
}

export function readDshCatalog(dshHome) {
  const home = resolveDshHome(dshHome);
  const desktop = readDshDesktop(home);
  const byId = new Map();
  function getProvider(id, displayName) {
    if (!byId.has(id)) byId.set(id, { id, displayName, models: new Map() });
    return byId.get(id);
  }

  const deepseek = getProvider('deepseek-official', 'DeepSeek 官方');
  for (const id of DEEPSEEK_MODELS) deepseek.models.set(id, dshCatalogModel(deepseek.id, id));

  for (const [id, entry] of dshDesktopProviders(desktop)) {
    const providerConfig = yamlMap(entry.children);
    const provider = getProvider(id, providerConfig.get('displayName')?.value || id);
    for (const model of yamlSequence(providerConfig.get('models')?.children ?? [])) {
      const modelId = model.get('id')?.value;
      if (modelId) provider.models.set(modelId, dshCatalogModel(id, modelId, model.get('name')?.value || modelId, model));
    }
  }

  const defaultConfig = desktop.find((item) => item.get('id')?.value === 'agent-default-model')?.get('config');
  const desktopConfig = yamlMap(defaultConfig?.children ?? []);
  const provider = desktopConfig.get('provider')?.value;
  const model = desktopConfig.get('model')?.value;
  const reasoningEffort = desktopConfig.get('reasoningEffort')?.value;

  const addDiscoveredModel = (providerId, modelId) => {
    const displayName = providerId === 'qwen' ? 'Qwen（千问 / 兼容渠道）' : providerId;
    const entry = getProvider(providerId, displayName);
    if (!entry.models.has(modelId)) entry.models.set(modelId, dshCatalogModel(providerId, modelId));
  };
  if (model && DSH_OFFICIAL_PROVIDERS.has(provider)) addDiscoveredModel(provider, model);
  for (const event of dshModelEvents(readDshLedger(home))) {
    const providerId = event.provider || (/qwen/i.test(event.model) ? 'qwen' :
      DEEPSEEK_MODELS.includes(event.model) ? deepseek.id : '');
    if (providerId && event.model) addDiscoveredModel(providerId, event.model);
  }

  return {
    dshHome: home,
    installed: fs.statSync(home, { throwIfNoEntry: false })?.isDirectory() ?? false,
    desktopDefault: provider && model ? { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } : null,
    providers: [...byId.values()].map((entry) => ({ ...entry, models: [...entry.models.values()] })),
  };
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PEAK_WINDOWS = [[9, 12], [14, 18]];
const HOLIDAY_RANGES = [
  ['2026-01-01', '2026-01-03'],
  ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'],
  ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'],
  ['2026-09-25', '2026-09-27'],
  ['2026-10-01', '2026-10-07'],
];

function valleyDayReason(date) {
  const day = date.toISOString().slice(0, 10);
  if (HOLIDAY_RANGES.some(([start, end]) => day >= start && day <= end)) return '法定节假日全天谷价';
  return [0, 6].includes(date.getUTCDay()) ? '周末全天谷价' : null;
}

export function getDeepSeekPricingTier(nowMs = Date.now()) {
  // 转换为北京时间后使用 UTC 读取方法，避免受本机时区影响。
  const beijingTime = new Date(nowMs + BEIJING_OFFSET_MS);
  const hour = beijingTime.getUTCHours();
  let dayStart = Math.floor(beijingTime.getTime() / DAY_MS) * DAY_MS;
  const dayReason = Number.isFinite(dayStart) ? valleyDayReason(beijingTime) : null;
  const window = dayReason ? undefined : PEAK_WINDOWS.find(([start, end]) => hour >= start && hour < end);
  const isPeak = Boolean(window);
  let nextHour = window?.[1] ?? (dayReason ? undefined : PEAK_WINDOWS.find(([start]) => start > hour)?.[0]);
  while (nextHour === undefined && Number.isFinite(dayStart)) {
    dayStart += DAY_MS;
    const nextDay = new Date(dayStart);
    if (!Number.isFinite(nextDay.getTime())) break;
    if (!valleyDayReason(nextDay)) nextHour = PEAK_WINDOWS[0][0];
  }
  const nextChange = new Date(dayStart + nextHour * 60 * 60 * 1000 - BEIJING_OFFSET_MS);
  return {
    tier: isPeak ? 'peak' : 'valley',
    isPeak,
    label: isPeak ? '峰价' : '谷价',
    multiplier: isPeak ? 2 : 1,
    reason: isPeak ? '工作日高峰 (09:00-12:00 / 14:00-18:00)' : dayReason ?? '空闲时段',
    nextChangeAt: Number.isFinite(nextChange.getTime()) ? nextChange.toISOString() : null,
    nextTier: isPeak ? 'valley' : 'peak',
    nextLabel: isPeak ? '谷价' : '峰价',
  };
}

export function readDshUsage(dshHome) {
  const ledger = readDshLedger(resolveDshHome(dshHome));
  const accounting = ledger?.accounting;
  const currency = accounting?.books?.[accounting.active]?.currency;
  const balance = Number.isFinite(ledger?.lastBalance) ? ledger.lastBalance : null;
  const todayUsage = Number.isFinite(ledger?.todayUsage) ? ledger.todayUsage : null;
  return {
    available: balance !== null || todayUsage !== null,
    currency: typeof currency === 'string' && currency.trim() ? currency.trim() : 'CNY',
    balance,
    todayUsage,
    date: typeof ledger?.date === 'string' && ledger.date.trim() ? ledger.date.trim() : null,
    recentModels: [...new Set(dshModelEvents(ledger).slice(-10).reverse().map(({ model }) => model).filter(Boolean))],
    pricingTier: getDeepSeekPricingTier(),
    source: 'local-ledger',
    warning: null,
  };
}

const dshRefreshByHome = new Map();
const DSH_REFRESH_COOLDOWN_MS = 15_000;
const DSH_ERROR_COOLDOWN_MS = 3_000;

function readDshCredentials(home) {
  const root = yamlMap(readYamlLines(path.join(home, '.credentials.yaml')));
  const records = yamlMap(root.get('records')?.children ?? []);
  const account = yamlMap(records.get('deepseek-account-platform/default')?.children ?? []);
  const payload = yamlMap(account.get('payload')?.children ?? []);
  const refs = yamlMap(root.get('refs')?.children ?? []);
  return {
    token: payload.get('token')?.value,
    issuer: payload.get('issuer')?.value || 'https://platform.deepseek.com',
    apiKey: refs.get('DEEPSEEK_API_KEY')?.value || process.env.DEEPSEEK_API_KEY,
  };
}

async function fetchDshBalanceJson(url, headers) {
  const response = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  return response.ok ? response.json() : null;
}

function walletAmount(value) {
  if (typeof value === 'string' && /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
    value = Number(value);
  }
  return Number.isFinite(value) ? value : null;
}

function preferredCurrency(rows) {
  const currencies = rows.map((row) => row?.currency).filter((currency) => currency === 'CNY' || currency === 'USD');
  return currencies.includes('CNY') ? 'CNY' : currencies[0];
}

async function readDshAccountBalance({ token, issuer }) {
  const base = new URL(issuer);
  if (base.origin !== 'https://platform.deepseek.com' || base.username || base.password || base.search || base.hash) return null;
  const url = new URL('/api/v0/users/get_user_summary', base.origin);
  const result = await fetchDshBalanceJson(url, { 'x-dsh-auth-token': token });
  const data = result?.code === 0 && result.data?.biz_code === 0 ? result.data.biz_data : null;
  const normal = data?.normal_wallets;
  const bonus = data?.bonus_wallets;
  if (!Array.isArray(normal) || !Array.isArray(bonus)) return null;
  const currency = preferredCurrency([...normal, ...bonus]);
  if (!currency && (normal.length || bonus.length)) return null;

  const sumWallets = (wallets) => wallets
    .filter((wallet) => wallet?.currency === currency)
    .reduce((sum, wallet) => sum + (walletAmount(wallet.balance) ?? NaN), 0);
  const rechargeBalance = sumWallets(normal);
  const bonusBalance = sumWallets(bonus);
  const balance = Number((rechargeBalance + bonusBalance).toFixed(6));
  if (!Number.isFinite(balance)) return null;
  return { balance, rechargeBalance, bonusBalance, currency: currency ?? 'CNY', source: 'live-account' };
}

async function readDshApiBalance(apiKey) {
  const result = await fetchDshBalanceJson('https://api.deepseek.com/user/balance', { Authorization: `Bearer ${apiKey}` });
  if (!Array.isArray(result?.balance_infos)) return null;
  const currency = preferredCurrency(result.balance_infos);
  const entry = result.balance_infos.find((row) => row?.currency === currency);
  const balance = walletAmount(entry?.total_balance);
  const rechargeBalance = walletAmount(entry?.topped_up_balance);
  const bonusBalance = walletAmount(entry?.granted_balance);
  if (balance === null || rechargeBalance === null || bonusBalance === null) return null;
  return { balance, rechargeBalance, bonusBalance, currency, source: 'live-api' };
}

export async function refreshDshUsage(dshHome) {
  const home = resolveDshHome(dshHome);
  const previous = dshRefreshByHome.get(home);
  if (previous?.inFlight) {
    return { ...readDshUsage(home), warning: '余额正在刷新，暂显示本地账本。' };
  }
  const now = Date.now();
  if (previous?.retryAt > now) {
    const seconds = Math.ceil((previous.retryAt - now) / 1000);
    return { ...readDshUsage(home), warning: `请在 ${seconds} 秒后刷新，暂显示本地账本。` };
  }

  dshRefreshByHome.set(home, { inFlight: true });
  let live = null;
  try {
    const credentials = readDshCredentials(home);
    if (credentials.token) live = await readDshAccountBalance(credentials).catch(() => null);
    if (!live && credentials.apiKey) live = await readDshApiBalance(credentials.apiKey).catch(() => null);

    const local = readDshUsage(home);
    if (live) {
      return { ...local, ...live, ledgerCurrency: local.currency, available: true, updatedAt: new Date().toISOString() };
    }
    const warning = credentials.token || credentials.apiKey
      ? '实时余额刷新失败，登录态可能已过期或网络不可用。已显示本地账本。'
      : '未配置 DeepSeek 登录态或 API Key，已显示本地账本。';
    return { ...local, warning };
  } finally {
    const cooldown = live ? DSH_REFRESH_COOLDOWN_MS : DSH_ERROR_COOLDOWN_MS;
    dshRefreshByHome.set(home, { retryAt: Date.now() + cooldown });
  }
}

function formatSlug(slug) {
  return String(slug)
    .split('-')
    .map((part) => (part.toLowerCase() === 'gpt' ? 'GPT' : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

export function readModelsCatalog(codexHome) {
  const home = resolveCodexHome(codexHome);
  const cachePath = path.join(home, 'models_cache.json');
  let rawModels = [];

  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      rawModels = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
    }
  } catch {
    rawModels = [];
  }

  const normalized = [];
  const seen = new Set();

  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || !item.slug) continue;
    const slug = String(item.slug).trim();
    if (!slug || seen.has(slug)) continue;
    if (item.visibility === 'hide' || item.hidden === true) continue;
    seen.add(slug);

    const rawEfforts = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels
      : [];
    const efforts = rawEfforts
      .map((entry) => {
        if (typeof entry === 'string') return { effort: entry, description: '' };
        if (entry && typeof entry === 'object' && entry.effort) {
          return { effort: String(entry.effort), description: String(entry.description || '') };
        }
        return null;
      })
      .filter((x) => x && ALLOWED_EFFORTS.has(x.effort));

    const priorityTier = Array.isArray(item.service_tiers)
      ? item.service_tiers.find((tier) => tier?.id === 'priority')
      : null;
    normalized.push({
      slug,
      displayName: item.display_name ? String(item.display_name) : formatSlug(slug),
      description: item.description ? String(item.description) : '',
      supportsFast: Boolean(priorityTier) || (Array.isArray(item.additional_speed_tiers) && item.additional_speed_tiers.includes('fast')),
      fastTierDescription: typeof priorityTier?.description === 'string' ? priorityTier.description : null,
      defaultEffort:
        typeof item.default_reasoning_level === 'string' && ALLOWED_EFFORTS.has(item.default_reasoning_level)
          ? item.default_reasoning_level
          : efforts[0]?.effort || 'medium',
      efforts: efforts.length ? efforts : [...FALLBACK_EFFORTS],
    });
  }

  if (!normalized.length) {
    return [
      {
        slug: 'gpt-6.2-sol',
        displayName: 'GPT-6.2 Sol',
        description: 'Default Codex reasoning model',
        supportsFast: false,
        fastTierDescription: null,
        defaultEffort: 'low',
        efforts: [...FALLBACK_EFFORTS],
      },
      {
        slug: 'gpt-6.2-astra',
        displayName: 'GPT-6.2 Astra',
        description: 'High-capacity Codex model',
        supportsFast: false,
        fastTierDescription: null,
        defaultEffort: 'medium',
        efforts: [...FALLBACK_EFFORTS],
      },
    ];
  }

  normalized.sort((a, b) => {
    const ia = PRIORITY_MODELS.indexOf(a.slug);
    const ib = PRIORITY_MODELS.indexOf(b.slug);
    if (ia !== -1 || ib !== -1) {
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    }
    return a.slug.localeCompare(b.slug);
  });

  return normalized;
}

function splitTopLevelToml(content) {
  const topLines = [];
  let start = 0;
  let depth = 0;
  // 将引号内的字符串和注释视为整体。
  // 多行字符串或数组中的换行不会开始新的顶层键或表。
  const tokens = /"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''(?:'(?!'')|[^'])*'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[\[\]{}]|\r?\n/g;
  for (const { 0: token, index } of content.matchAll(tokens)) {
    if (token === '[' && depth === 0 && /^[ \t\uFEFF]*$/.test(content.slice(start, index))) {
      return { topLines, rest: content.slice(start) };
    }
    if (token === '[' || token === '{') depth++;
    if (token === ']' || token === '}') depth--;
    if (token.endsWith('\n') && depth === 0) {
      const end = index + token.length;
      topLines.push(content.slice(start, end));
      start = end;
    }
  }
  if (start < content.length) topLines.push(content.slice(start));
  return { topLines, rest: '' };
}

function matchGlobalConfigEntry(line) {
  // 记录缩进、键名写法、行尾注释和换行符，供原地编辑。
  return line.match(/^([ \t\uFEFF]*(["']?)(model|model_reasoning_effort|service_tier)\2[ \t]*=[ \t]*)("(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|[^#\s]+)([ \t]*(?:#[^\r\n]*)?(?:\r?\n)?)$/);
}

export function readGlobalConfig(codexHome) {
  const home = resolveCodexHome(codexHome);
  const configPath = path.join(home, 'config.toml');
  if (!fs.existsSync(configPath)) {
    return { path: configPath, exists: false, model: null, reasoningEffort: null, serviceTier: null, fastMode: false };
  }
  const content = fs.readFileSync(configPath, 'utf8');
  const { topLines } = splitTopLevelToml(content);
  const values = new Map();

  for (const line of topLines) {
    const entry = matchGlobalConfigEntry(line);
    if (!entry) continue;
    const [, , , key, value] = entry;
    values.set(key, value.replace(/^(['"])(.*)\1$/, '$2'));
  }

  const serviceTier = values.get('service_tier') ?? null;
  return {
    path: configPath,
    exists: true,
    model: values.get('model') ?? null,
    reasoningEffort: values.get('model_reasoning_effort') ?? null,
    serviceTier,
    fastMode: serviceTier === 'priority' || serviceTier === 'fast',
  };
}

export function syncGlobalConfig(codexHome, { model, reasoningEffort, fastMode }) {
  if (!model || typeof model !== 'string' || !model.trim()) {
    throw new Error('同步失败：model 不能为空');
  }
  if (!reasoningEffort || !ALLOWED_EFFORTS.has(reasoningEffort)) {
    throw new Error(`同步失败：不支持的推理强度 ${reasoningEffort}`);
  }
  if (fastMode !== undefined && typeof fastMode !== 'boolean') {
    throw new Error('同步失败：fastMode 必须为布尔值');
  }

  const home = resolveCodexHome(codexHome);
  fs.mkdirSync(home, { recursive: true });
  const configPath = path.join(home, 'config.toml');
  const backupPath = path.join(home, 'config.toml.codex-desk.bak');

  let content = '';
  if (fs.existsSync(configPath)) {
    content = fs.readFileSync(configPath, 'utf8');
    fs.writeFileSync(backupPath, content, 'utf8');
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const { topLines, rest } = splitTopLevelToml(content.slice(bom.length));
  const updates = new Map([
    ['model', JSON.stringify(model.trim())],
    ['model_reasoning_effort', JSON.stringify(reasoningEffort)],
  ]);
  if (fastMode !== undefined) updates.set('service_tier', fastMode ? '"priority"' : '"default"');
  const replaced = new Set();
  const updatedTop = topLines.map((line) => {
    const entry = matchGlobalConfigEntry(line);
    if (!entry) return line;
    const [, prefix, , key, , suffix] = entry;
    if (!updates.has(key)) return line;
    replaced.add(key);
    return prefix + updates.get(key) + suffix;
  });

  // 将缺失的键插入已有非空顶层行之后。
  let insertAt = updatedTop.length;
  while (insertAt > 0 && updatedTop[insertAt - 1].trim() === '') {
    insertAt -= 1;
  }
  const toInsert = [...updates]
    .filter(([key]) => !replaced.has(key))
    .map(([key, value]) => key + ' = ' + value + eol);
  if (toInsert.length) {
    if (insertAt > 0 && !updatedTop[insertAt - 1].endsWith('\n')) updatedTop[insertAt - 1] += eol;
    updatedTop.splice(insertAt, 0, ...toInsert);
  }

  const nextContent = bom + updatedTop.join('') + rest;
  fs.writeFileSync(configPath, nextContent, 'utf8');

  return {
    synced: true,
    backupPath: fs.existsSync(backupPath) ? backupPath : null,
    globalConfig: readGlobalConfig(home),
  };
}

function collectJsonlFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const stat = fs.statSync(full);
        out.push({ path: full, mtimeMs: stat.mtimeMs });
      } catch {
        // 跳过无法读取的文件。
      }
    }
  }
  return out;
}

function extractRateLimitsFromObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.rate_limits && typeof obj.rate_limits === 'object') return obj.rate_limits;
  if (obj.rateLimits && typeof obj.rateLimits === 'object') return obj.rateLimits;
  if (obj.payload && typeof obj.payload === 'object') {
    const nested = extractRateLimitsFromObject(obj.payload);
    if (nested) return nested;
  }
  if (obj.info && typeof obj.info === 'object') {
    const nested = extractRateLimitsFromObject(obj.info);
    if (nested) return nested;
  }
  return null;
}

const WEEKLY_WINDOW_THRESHOLD_MINUTES = 1440;

function normalizeWindow(win) {
  if (!win || typeof win !== 'object') return null;
  const rawUsed =
    win.used_percent ?? win.usedPercent ?? (win.remaining_percent != null ? 100 - Number(win.remaining_percent) : null);
  if (rawUsed == null || !Number.isFinite(Number(rawUsed))) return null;
  const rawWindowMinutes = win.window_minutes ?? win.windowDurationMins ?? win.windowMinutes;
  const parsedMinutes = rawWindowMinutes == null ? null : Number(rawWindowMinutes);
  const windowMinutes = parsedMinutes != null && Number.isFinite(parsedMinutes) && parsedMinutes > 0
    ? parsedMinutes
    : null;
  const rawResets = win.resets_at ?? win.resetsAt ?? null;
  let resetsAt = null;
  if (rawResets != null) {
    const num = Number(rawResets);
    if (Number.isFinite(num) && num > 0) {
      resetsAt = num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
    }
  }
  // 忽略停用或占位窗口（例如仅启用周额度的 Pro 账号，secondary 会返回 window_minutes=0 且 resets_at=null）。
  if (parsedMinutes != null && Number.isFinite(parsedMinutes) && parsedMinutes <= 0 && resetsAt == null) {
    return null;
  }
  const usedPercent = Math.max(0, Math.min(100, Number(Number(rawUsed).toFixed(1))));
  const remainingPercent = Math.max(0, Math.min(100, Number((100 - usedPercent).toFixed(1))));
  const expired = Boolean(resetsAt && resetsAt * 1000 <= Date.now());
  return { usedPercent, remainingPercent, windowMinutes, resetsAt, expired };
}

export function buildQuotaPayload(rateLimits, { source, updatedAt, warning = null }) {
  if (!rateLimits || typeof rateLimits !== 'object') {
    return {
      available: false,
      source,
      updatedAt: updatedAt || null,
      planType: null,
      fiveHour: null,
      weekly: null,
      warning,
    };
  }
  const primary = normalizeWindow(rateLimits.primary);
  const secondary = normalizeWindow(rateLimits.secondary);

  let fiveHour = null;
  let weekly = null;

  if (primary && secondary) {
    if (primary.windowMinutes && secondary.windowMinutes) {
      if (primary.windowMinutes > secondary.windowMinutes) {
        fiveHour = secondary;
        weekly = primary;
      } else {
        fiveHour = primary;
        weekly = secondary;
      }
    } else if (primary.windowMinutes) {
      if (primary.windowMinutes >= WEEKLY_WINDOW_THRESHOLD_MINUTES) {
        weekly = primary;
        fiveHour = secondary;
      } else {
        fiveHour = primary;
        weekly = secondary;
      }
    } else if (secondary.windowMinutes) {
      if (secondary.windowMinutes >= WEEKLY_WINDOW_THRESHOLD_MINUTES) {
        weekly = secondary;
        fiveHour = primary;
      } else {
        fiveHour = secondary;
        weekly = primary;
      }
    } else {
      fiveHour = primary;
      weekly = secondary;
    }
  } else {
    const only = primary || secondary;
    if (only) {
      if (only.windowMinutes && only.windowMinutes >= WEEKLY_WINDOW_THRESHOLD_MINUTES) {
        weekly = only;
      } else if (only.windowMinutes) {
        fiveHour = only;
      } else if (primary) {
        fiveHour = primary;
      } else {
        weekly = secondary;
      }
    }
  }

  return {
    available: Boolean(fiveHour || weekly),
    source,
    updatedAt: updatedAt || new Date().toISOString(),
    planType: rateLimits.plan_type || rateLimits.planType || null,
    fiveHour,
    weekly,
    warning,
  };
}

export function readLocalSessionQuota(codexHome) {
  const home = resolveCodexHome(codexHome);
  const files = [
    ...collectJsonlFiles(path.join(home, 'sessions')),
    ...collectJsonlFiles(path.join(home, 'archived_sessions')),
  ].sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const file of files.slice(0, 15)) {
    let text;
    try {
      text = fs.readFileSync(file.path, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes('rate_limits')) continue;
      try {
        const obj = JSON.parse(line);
        const rl = extractRateLimitsFromObject(obj);
        if (rl && (rl.primary || rl.secondary)) {
          return buildQuotaPayload(rl, {
            source: 'local-session',
            updatedAt: obj.timestamp || new Date(file.mtimeMs).toISOString(),
            warning: null,
          });
        }
      } catch {
        // 跳过格式无效的 JSONL 行。
      }
    }
  }

  return buildQuotaPayload(null, {
    source: 'local-session',
    updatedAt: null,
    warning: '尚未在本地 Codex 会话中找到额度快照，运行一次 Codex 后会自动出现。',
  });
}

const CLI_PROBE_TIMEOUT_MS = 5000;
const CLI_MISS_CACHE_MS = 30_000;
const CLI_PROBE_OPTIONS = { encoding: 'utf8', windowsHide: true, timeout: CLI_PROBE_TIMEOUT_MS };

let cachedCodexBinary = null;
let cachedDshBinary = null;
let codexLastMissingAt = -Infinity;
let dshLastMissingAt = -Infinity;

function isCliFile(file) {
  try {
    return Boolean(file && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

function findCliOnPath(name) {
  const command = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(command, [name], CLI_PROBE_OPTIONS);
  if (result.status !== 0) return null;
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(isCliFile) ?? null;
}

function findCodexBinary() {
  for (const candidate of [process.env.CODEX_DELEGATE_NATIVE_EXE, process.env.CODEX_DELEGATE_EXE, process.env.CODEX_BIN]) {
    const resolved = resolveCodexExecutable(candidate, { allowStandardFallback: false, fallback: null });
    if (isCliFile(resolved)) return resolved;
  }
  if (isCliFile(cachedCodexBinary)) return cachedCodexBinary;
  if (Date.now() - codexLastMissingAt < CLI_MISS_CACHE_MS) return null;

  cachedCodexBinary = findStandardCodexBinary();
  if (cachedCodexBinary) return cachedCodexBinary;

  codexLastMissingAt = Date.now();
  return null;
}

function findWindowsDshBinary() {
  const cliPath = path.join('resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
  const query = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    "$keys = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', " +
      "'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', " +
      "'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
    '$installs = Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue | ' +
      'Where-Object { $_.DisplayName -like "*DeepSeek*" }',
    'foreach ($install in $installs) {',
    '  $location = [Environment]::ExpandEnvironmentVariables(([string]$install.InstallLocation).Trim().Trim([char]34))',
    "  $icon = ([string]$install.DisplayIcon).Trim() -replace ',\\s*-?\\d+\\s*$', ''",
    '  $iconPath = [Environment]::ExpandEnvironmentVariables($icon.Trim().Trim([char]34))',
    '  $iconDir = if ($iconPath) { try { [IO.Path]::GetDirectoryName($iconPath) } catch {} }',
    '  foreach ($dir in @($location, $iconDir)) {',
    '    if (!$dir) { continue }',
    "    $candidate = Join-Path $dir 'resources\\runtime\\cli\\bin\\dsh.cmd' -ErrorAction SilentlyContinue",
    '    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { $candidate; exit 0 }',
    '  }',
    '}',
  ].join('\n');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], CLI_PROBE_OPTIONS);
  if (result.status === 0 && isCliFile(result.stdout.trim())) return result.stdout.trim();

  const { LOCALAPPDATA, ProgramFiles, ProgramW6432 } = process.env;
  const programs = LOCALAPPDATA && path.join(LOCALAPPDATA, 'Programs');
  return [programs, ProgramFiles, ProgramW6432].filter(Boolean)
    .map((root) => path.join(root, 'DeepSeek Harness', cliPath))
    .find(isCliFile) ?? null;
}

function findDshBinary() {
  if (isCliFile(process.env.DSH_CLI_PATH)) return process.env.DSH_CLI_PATH;
  if (isCliFile(cachedDshBinary)) return cachedDshBinary;
  if (Date.now() - dshLastMissingAt < CLI_MISS_CACHE_MS) return null;

  cachedDshBinary = findCliOnPath('dsh');
  if (!cachedDshBinary && process.platform === 'win32') cachedDshBinary = findWindowsDshBinary();
  if (!cachedDshBinary) dshLastMissingAt = Date.now();
  return cachedDshBinary;
}

const AVAILABILITY_CACHE_MS = 600_000;
const availabilityProbes = { codex: null, dsh: null };
const availabilityCheckedAt = { codex: -Infinity, dsh: -Infinity };

function probeAvailability(agent) {
  if (availabilityProbes[agent] || Date.now() - availabilityCheckedAt[agent] < AVAILABILITY_CACHE_MS) return;
  const run = (command, args) => new Promise(resolve => {
    execFile(command, args, CLI_PROBE_OPTIONS, (error, stdout) => resolve(error ? '' : stdout.trim()));
  });
  availabilityProbes[agent] = (async () => {
    const found = await run(process.platform === 'win32' ? 'where.exe' : 'which', [agent]);
    let binary = found.split(/\r?\n/).map(line => line.trim()).find(isCliFile);
    if (!binary && process.platform === 'win32') {
      const query = agent === 'codex'
        ? "(Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"
        : String.raw`$keys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'; Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*DeepSeek*' } | ForEach-Object { $loc = [Environment]::ExpandEnvironmentVariables(([string]$_.InstallLocation).Trim().Trim([char]34)); $icon = ([string]$_.DisplayIcon).Trim() -replace ',\s*-?\d+\s*$', ''; $icon = [Environment]::ExpandEnvironmentVariables($icon.Trim().Trim([char]34)); $dir = if ($icon) { [IO.Path]::GetDirectoryName($icon) }; foreach ($root in @($loc,$dir)) { if ($root) { $candidate = Join-Path $root 'resources\runtime\cli\bin\dsh.cmd'; if (Test-Path -LiteralPath $candidate -PathType Leaf) { $candidate } } } }`;
      const output = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query]);
      const candidates = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      binary = agent === 'codex' ? candidates.map(dir => path.join(dir, 'app', 'resources', 'codex.exe')).find(isCliFile) : candidates.find(isCliFile);
    }
    if (agent === 'codex') cachedCodexBinary = binary || null;
    else cachedDshBinary = binary || null;
  })().catch(() => {}).finally(() => {
    availabilityCheckedAt[agent] = Date.now();
    availabilityProbes[agent] = null;
  });
}

export function detectAgentAvailability({ codexHome, dshHome, codexInstalled, dshInstalled } = {}) {
  const codexDir = resolveCodexHome(codexHome);
  const dshDir = resolveDshHome(dshHome);
  const codexData = ['config.toml', 'models_cache.json', 'sessions'].some(name => fs.existsSync(path.join(codexDir, name)));
  const dshData = ['.credentials.yaml', path.join('profiles', 'desktop', 'cordis.patch.yml'), '.dshw-usage.json'].some(name => fs.existsSync(path.join(dshDir, name)));
  const codexBinary = [
    ...[process.env.CODEX_DELEGATE_NATIVE_EXE, process.env.CODEX_DELEGATE_EXE, process.env.CODEX_BIN]
      .map(candidate => resolveCodexExecutable(candidate, { allowStandardFallback: false, fallback: null })),
    cachedCodexBinary,
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm', 'codex.cmd'),
  ].find(isCliFile);
  const dshBinary = [process.env.DSH_CLI_PATH, cachedDshBinary, ...[process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles, process.env.ProgramW6432].filter(Boolean).map(root => path.join(root, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))].find(isCliFile);
  if (typeof codexInstalled !== 'boolean' && !codexBinary) probeAvailability('codex');
  if (typeof dshInstalled !== 'boolean' && !dshBinary) probeAvailability('dsh');
  return {
    codex: { installed: typeof codexInstalled === 'boolean' ? codexInstalled : Boolean(codexBinary || (availabilityProbes.codex && codexData)), hasLocalData: codexData },
    dsh: { installed: typeof dshInstalled === 'boolean' ? dshInstalled : Boolean(dshBinary || (availabilityProbes.dsh && dshData)), hasLocalData: dshData },
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // 忽略清理子进程时的异常。
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // 忽略清理子进程时的异常。
  }
}

function normalizeProxyUrl(raw, fallbackScheme = 'http') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  return `${fallbackScheme}://${trimmed}`;
}

function resolveWindowsProxyEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (
    process.platform !== 'win32' ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy
  ) {
    return env;
  }

  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const enableRes = spawnSync('reg.exe', ['query', key, '/v', 'ProxyEnable'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2000,
    });
    if (enableRes.status !== 0 || !/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(enableRes.stdout || '')) {
      return env;
    }

    const serverRes = spawnSync('reg.exe', ['query', key, '/v', 'ProxyServer'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2000,
    });
    const match = (serverRes.stdout || '').match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    const rawServer = match ? match[1].trim() : '';
    if (!rawServer) return env;

    let httpProxy = null;
    let httpsProxy = null;
    let socksProxy = null;

    if (rawServer.includes('=')) {
      for (const part of rawServer.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx <= 0) continue;
        const proto = part.slice(0, eqIdx).trim().toLowerCase();
        const addr = part.slice(eqIdx + 1).trim();
        if (proto === 'http') httpProxy = normalizeProxyUrl(addr, 'http');
        else if (proto === 'https') httpsProxy = normalizeProxyUrl(addr, 'http');
        else if (proto === 'socks' || proto === 'socks5') socksProxy = normalizeProxyUrl(addr, 'socks5');
      }
    } else {
      const unified = normalizeProxyUrl(rawServer, 'http');
      httpProxy = unified;
      httpsProxy = unified;
    }

    const effectiveHttps = httpsProxy || httpProxy || socksProxy;
    const effectiveHttp = httpProxy || httpsProxy || socksProxy;
    if (effectiveHttp) {
      env.HTTP_PROXY = effectiveHttp;
    }
    if (effectiveHttps) {
      env.HTTPS_PROXY = effectiveHttps;
    }
    if (!env.NO_PROXY && !env.no_proxy) {
      env.NO_PROXY = 'localhost,127.0.0.1,::1';
    }
  } catch {
    // 读取注册表失败时，回退为直接连接。
  }
  return env;
}

async function queryLiveQuotaViaAppServer(codexHome) {
  const exe = findCodexBinary();
  if (!exe) {
    throw new Error('未找到本机 codex.exe');
  }

  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...resolveWindowsProxyEnv(process.env), CODEX_HOME: codexHome },
    });

    let settled = false;
    let buffer = '';
    let retryTimer = null;
    let currentReadId = 2;
    let attempts = 0;
    const maxAttempts = 2;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      killProcessTree(child);
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error(`实时查询超时（${LIVE_RPC_TIMEOUT_MS / 1000}s）`));
    }, LIVE_RPC_TIMEOUT_MS);

    child.on('error', (err) => finish(err));
    child.on('exit', (code) => {
      if (!settled) finish(new Error(`codex app-server 提前退出（code=${code}）`));
    });

    const send = (msg) => {
      if (child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      }
    };

    const requestRateLimits = () => {
      attempts += 1;
      currentReadId = 1 + attempts;
      send({ jsonrpc: '2.0', id: currentReadId, method: 'account/rateLimits/read', params: {} });
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nlIdx;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish(new Error(msg.error.message || 'initialize 失败'));
            return;
          }
          send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
          requestRateLimits();
        } else if (msg.id === currentReadId) {
          if (msg.error) {
            const errMsg = msg.error.message || 'account/rateLimits/read 失败';
            const isTransientNetErr = /error sending request|timed out|connection|reset|eof|dns/i.test(errMsg);
            if (isTransientNetErr && attempts < maxAttempts && !settled) {
              retryTimer = setTimeout(() => {
                if (!settled) requestRateLimits();
              }, 600);
              return;
            }
            finish(new Error(errMsg));
            return;
          }
          const rl = msg.result?.rateLimits || msg.result?.rate_limits || msg.result;
          finish(null, rl);
          return;
        }
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'antigravity-codex-dsh-desk', version: '1.3.0' },
        capabilities: {},
      },
    });
  });
}

export async function readCodexQuota(codexHome, { refreshLive = false } = {}) {
  const home = resolveCodexHome(codexHome);
  const local = readLocalSessionQuota(home);

  if (!refreshLive) {
    return local;
  }

  const now = Date.now();
  const cooldownMs = lastLiveRefreshFailed ? LIVE_ERROR_COOLDOWN_MS : LIVE_REFRESH_COOLDOWN_MS;
  const elapsed = now - lastLiveRefreshAt;
  if (lastLiveRefreshAt > 0 && elapsed < cooldownMs) {
    const waitSec = Math.ceil((cooldownMs - elapsed) / 1000);
    return {
      ...local,
      warning: `为防频繁请求触发风控，实时刷新冷却中（${waitSec} 秒后可再次刷新），当前展示本地最新快照。`,
    };
  }

  lastLiveRefreshAt = now;
  try {
    const liveLimits = await queryLiveQuotaViaAppServer(home);
    const livePayload = buildQuotaPayload(liveLimits, {
      source: 'live-rpc',
      updatedAt: new Date().toISOString(),
      warning: null,
    });
    if (livePayload.available) {
      lastLiveRefreshFailed = false;
      return livePayload;
    }
    lastLiveRefreshFailed = true;
    return {
      ...local,
      warning: '实时接口未返回有效额度窗口，已自动回退至本地会话快照。',
    };
  } catch (err) {
    lastLiveRefreshFailed = true;
    return {
      ...local,
      warning: `实时拉取未成功（${err.message}），已自动回退至本地会话快照。`,
    };
  }
}

function clearBannerFiles(dir, keepExt) {
  for (const ext of BANNER_EXTS) {
    if (ext === keepExt) continue;
    const file = path.join(dir, `custom-banner.${ext}`);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }
}

function findBannerExtension(dir) {
  return BANNER_EXTS.find((ext) => fs.existsSync(path.join(dir, `custom-banner.${ext}`)));
}

export function readBannerDataUrl(dataDir) {
  const dir = ensureDataDir(dataDir);
  const ext = findBannerExtension(dir);
  if (!ext) return null;
  const buf = fs.readFileSync(path.join(dir, `custom-banner.${ext}`));
  const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function normalizeBannerPosition(position) {
  const { x, y, scale = 1 } = position ?? {};
  if (!Number.isFinite(x) || x < 0 || x > 100 || !Number.isFinite(y) || y < 0 || y > 100) {
    throw new Error('横幅位置 x 和 y 必须为 0 到 100 之间的数字');
  }
  if (!Number.isFinite(scale) || scale < 1 || scale > 2.5) {
    throw new Error('横幅缩放 scale 必须为 1 到 2.5 之间的数字');
  }
  const round = (value) => Math.round(value * 100) / 100;
  return { x: round(x), y: round(y), scale: round(scale) };
}

export function readBannerPosition(dataDir) {
  const dir = ensureDataDir(dataDir);
  try {
    return normalizeBannerPosition(JSON.parse(fs.readFileSync(path.join(dir, BANNER_META_FILE), 'utf8')));
  } catch (err) {
    if (err.code && err.code !== 'ENOENT') throw err;
    return findBannerExtension(dir) ? CUSTOM_BANNER_POSITION : DEFAULT_BANNER_POSITION;
  }
}

function writeBannerFile(filePath, data) {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, data);
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

export function saveBannerPosition(dataDir, position) {
  const normalized = normalizeBannerPosition(position);
  const dir = ensureDataDir(dataDir);
  writeBannerFile(path.join(dir, BANNER_META_FILE), `${JSON.stringify(normalized)}\n`);
  return normalized;
}

export function saveBannerDataUrl(dataDir, dataUrl, position = CUSTOM_BANNER_POSITION) {
  const dir = ensureDataDir(dataDir);
  if (dataUrl === null || dataUrl === '') {
    clearBannerFiles(dir);
    saveBannerPosition(dir, DEFAULT_BANNER_POSITION);
    return null;
  }
  if (typeof dataUrl !== 'string') {
    throw new Error('横幅图片数据无效');
  }
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new Error('仅支持 PNG / JPEG / WebP / GIF 格式图片');
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0 || buffer.length > MAX_BANNER_BYTES) {
    throw new Error('图片体积需在 2.5 MB 以内');
  }
  const normalized = normalizeBannerPosition(position);
  writeBannerFile(path.join(dir, `custom-banner.${ext}`), buffer);
  clearBannerFiles(dir, ext);
  saveBannerPosition(dir, normalized);
  const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function readOrInitializeSettings(dataDir, availability) {
  const file = path.join(dataDir, 'settings.json');
  const { codex, dsh } = availability;
  if (codex.installed !== dsh.installed && !fs.existsSync(file)) {
    const settings = sanitizeSettings({ enabled: codex.installed, dsh: { enabled: dsh.installed } });
    try {
      fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx' });
      return settings;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  return readSettings(dataDir);
}

export async function getDashboardState(dataDir, {
  refreshQuota = false, refreshDshBalance = false, codexHome, dshHome, availability,
} = {}) {
  const resolvedDataDir = ensureDataDir(dataDir);
  const resolvedCodexHome = resolveCodexHome(codexHome);
  const resolvedAvailability = availability || detectAgentAvailability({ codexHome: resolvedCodexHome, dshHome });
  const settings = readOrInitializeSettings(resolvedDataDir, resolvedAvailability);
  const models = readModelsCatalog(resolvedCodexHome);
  const globalRaw = readGlobalConfig(resolvedCodexHome);
  const globalConfig = {
    ...globalRaw,
    inSync:
      globalRaw.exists &&
      globalRaw.model === settings.model &&
      globalRaw.reasoningEffort === settings.reasoningEffort &&
      (globalRaw.serviceTier === null || globalRaw.fastMode === settings.fastMode),
  };
  const [quota, liveDshUsage] = await Promise.all([
    readCodexQuota(resolvedCodexHome, { refreshLive: refreshQuota }),
    refreshDshBalance ? refreshDshUsage(dshHome) : null,
  ]);
  const bannerDataUrl = readBannerDataUrl(resolvedDataDir);

  return {
    settings,
    availability: resolvedAvailability,
    dshCatalog: readDshCatalog(dshHome),
    dshUsage: liveDshUsage ?? readDshUsage(dshHome),
    globalConfig,
    models,
    quota,
    bannerDataUrl,
    bannerPosition: readBannerPosition(resolvedDataDir),
    codexHome: resolvedCodexHome,
    dataDir: resolvedDataDir,
    serverTime: new Date().toISOString(),
  };
}
