import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { fetchCodexCatalog } from './codex-catalog.mjs';
import {
  ensureDataDir,
  getDashboardState,
  readBannerDataUrl,
  readBannerPosition,
  readSettings as readDeskSettings,
  saveBannerDataUrl,
  saveBannerPosition,
  syncGlobalConfig,
  updateSettings as updateDeskSettings,
} from './desk-backend.mjs';

const auto = 'auto';
export const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const effortModes = ['default', auto, ...reasoningEfforts];

function catalogEfforts(levels) {
  return reasoningEfforts.filter(effort => levels?.includes(effort));
}
const nativeId = /^gpt-[a-z0-9][a-z0-9._-]{0,78}$/;
const catalogId = /^[A-Za-z0-9][A-Za-z0-9.:_/-]{0,127}$/;
const providers = ['openai', 'magpie'];
const viewUri = 'ui://codex-delegate/model-settings.html';
const viewMime = 'text/html;profile=mcp-app';

function validateSelection({ provider, model }) {
  if (!providers.includes(provider)) throw Error('无效的 Codex 模型提供方。');
  if (provider === 'openai' && (model === auto || nativeId.test(model))) return;
  if (provider === 'magpie' && catalogId.test(model) && model !== auto) return;
  throw Error('请为此提供方选择有效的模型。');
}

function resolveInt(value, fallback, min, max, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw Error(`${label}必须为 ${min} 到 ${max} 之间的整数。`);
  }
  return value;
}

export function resolveSavedSelection(input = {}) {
  const { model = auto, effort = 'default' } = input;
  const provider = input.provider ?? (typeof model === 'string' && model.includes('/') ? 'magpie' : 'openai');
  if (typeof model !== 'string') throw Error('派活模型设置缺少模型。');
  if (!effortModes.includes(effort)) throw Error('无效的 Codex 推理强度。');
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const fastMode = input.fastMode === undefined ? false : Boolean(input.fastMode);
  const timeoutSec = resolveInt(input.timeoutSec, 300, 30, 1800, '无输出静默超时');
  const maxTotalTimeoutSec = Math.max(
    timeoutSec,
    resolveInt(input.maxTotalTimeoutSec, 1800, 60, 7200, '总时长兜底'),
  );
  const selection = { provider, model, effort, enabled, fastMode, timeoutSec, maxTotalTimeoutSec };
  validateSelection(selection);
  return selection;
}

export function codexModelArgs(selection) {
  validateSelection(selection);
  return selection.model === auto ? [] : ['--model', selection.model];
}

export function mergeOpenaiCatalog(cached = [], live = []) {
  const cachedMap = new Map(cached.map(entry => [entry.id, entry]));
  if (!live.length) return [...cached];
  const merged = new Map();
  for (const entry of live) {
    const fallback = cachedMap.get(entry.id);
    merged.set(entry.id, {
      ...fallback,
      ...entry,
      supportsFast: entry.supportsFast || Boolean(fallback?.supportsFast),
      fastTierDescription: entry.fastTierDescription || fallback?.fastTierDescription || '',
      defaultEffort: entry.defaultEffort || fallback?.defaultEffort || null,
      reasoningEfforts: entry.reasoningEfforts?.length ? entry.reasoningEfforts : (fallback?.reasoningEfforts || []),
    });
  }
  for (const entry of cached) {
    if (!merged.has(entry.id)) merged.set(entry.id, entry);
  }
  return [...merged.values()];
}

export function registerModelSettings(server, pluginRoot, dataDir, result, exe, nativeExe = exe, runMonitor = null) {
  ensureDataDir(dataDir);
  const resolveExe = typeof exe === 'function' ? exe : () => exe;
  const resolveNativeExe = typeof nativeExe === 'function' ? nativeExe : () => nativeExe;
  const nativePath = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'models_cache.json');
  const settingPath = path.join(dataDir, 'model-settings.json');

  function readSelection() {
    let raw;
    try { raw = readFileSync(settingPath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return resolveSavedSelection();
      throw Error('无法读取派活模型设置。');
    }
    let input;
    try { input = JSON.parse(raw); }
    catch { throw Error('派活模型设置无法解析。'); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('派活模型设置格式无效。');
    return resolveSavedSelection(input);
  }

  function readNativeCatalog() {
    let cache;
    try { cache = JSON.parse(readFileSync(nativePath, 'utf8')); }
    catch { return []; }
    const entries = Array.isArray(cache?.models) ? cache.models.filter(entry =>
      entry && typeof entry.slug === 'string' && catalogId.test(entry.slug)) : [];
    entries.sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
    return [...new Map(entries.map(entry => [entry.slug, {
      id: entry.slug,
      label: typeof entry.display_name === 'string' ? entry.display_name : entry.slug,
      available: entry.visibility === 'list' && nativeId.test(entry.slug),
      hidden: entry.visibility !== 'list',
      defaultEffort: entry.default_reasoning_level || null,
      supportsFast: Boolean(entry.supports_fast_tier || entry.fast_tier_description || entry.priority_tier_description),
      fastTierDescription: entry.fast_tier_description || entry.priority_tier_description || '',
      reasoningEfforts: catalogEfforts(
        Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels.map(level => level?.effort) : [],
      ),
    }])).values()];
  }

  function saveSelection(selection) {
    mkdirSync(dataDir, { recursive: true });
    const pending = settingPath + '.' + randomUUID() + '.tmp';
    writeFileSync(pending, JSON.stringify(selection, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    try { renameSync(pending, settingPath); }
    catch (error) {
      unlinkSync(pending);
      throw error;
    }
  }

  let lastMagpie = null;
  let fetchedAt = 0;
  let catalogWarning;
  let lookup;

  async function readMagpieCatalog() {
    if (Date.now() - fetchedAt > 300000) {
      try {
        lookup ||= fetchCodexCatalog(resolveExe(), 'magpie').finally(() => { lookup = undefined; });
        lastMagpie = await lookup;
        catalogWarning = undefined;
      } catch (error) {
        catalogWarning = lastMagpie ? error.message + ' 显示上次读取的目录。' : error.message;
      } finally {
        fetchedAt = Date.now();
      }
    }
    return cachedMagpieCatalog();
  }

  function cachedMagpieCatalog() {
    const entries = new Map();
    for (const row of lastMagpie || []) {
      const id = row?.model;
      if (typeof id !== 'string' || !catalogId.test(id) || id === auto || entries.has(id)) continue;
      entries.set(id, {
        id,
        label: typeof row.displayName === 'string' ? row.displayName : id,
        available: row.hidden !== true,
        hidden: row.hidden === true,
        reasoningEfforts: catalogEfforts(
          Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts.map(level => level?.reasoningEffort) : [],
        ),
      });
    }
    return { entries: [...entries.values()], warning: catalogWarning };
  }

  function defaultModelEfforts(openaiCatalog) {
    const selectable = openaiCatalog.filter(entry => entry.available);
    return selectable.length ? reasoningEfforts.filter(effort =>
      selectable.every(entry => entry.reasoningEfforts.includes(effort))) : [];
  }

  function selectionEfforts(selection, catalog) {
    if (selection.model === auto) return defaultModelEfforts(catalog);
    return catalog.find(entry => entry.id === selection.model && entry.available)?.reasoningEfforts ?? [];
  }

  let lastOpenai = null;
  let openaiFetchedAt = 0;
  let openaiLookup;

  function cachedLiveOpenaiCatalog() {
    const entries = new Map();
    for (const row of lastOpenai || []) {
      const id = row?.model;
      if (typeof id !== 'string' || !nativeId.test(id) || id === auto || entries.has(id)) continue;
      entries.set(id, {
        id,
        label: typeof row.displayName === 'string' ? row.displayName : id,
        available: row.hidden !== true,
        hidden: row.hidden === true,
        defaultEffort: typeof row.defaultReasoningEffort === 'string' ? row.defaultReasoningEffort : null,
        supportsFast: false,
        fastTierDescription: '',
        reasoningEfforts: catalogEfforts(
          Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts.map(level => level?.reasoningEffort) : [],
        ),
      });
    }
    return [...entries.values()];
  }

  function startOpenaiRefresh() {
    if (!openaiLookup) {
      openaiLookup = fetchCodexCatalog(resolveNativeExe(), 'openai')
        .then((rows) => { lastOpenai = rows; })
        .catch(() => {
          // app-server 暂不可用时，读取 models_cache.json 作为回退。
        })
        .finally(() => {
          openaiFetchedAt = Date.now();
          openaiLookup = undefined;
        });
    }
    return openaiLookup;
  }

  async function readOpenaiCatalog({ forceRefresh = false, waitLive = false } = {}) {
    const cached = readNativeCatalog();
    const stale = !lastOpenai || Date.now() - openaiFetchedAt > 300000;
    if (forceRefresh || stale) {
      const pending = startOpenaiRefresh();
      // 本地 models_cache.json 已命中时立即返回并在后台刷新，避免冷启动或并发派单时长时间白屏阻塞。
      if (forceRefresh || waitLive || !cached.length) {
        await pending;
      }
    }
    return mergeOpenaiCatalog(cached, cachedLiveOpenaiCatalog());
  }

  async function availableEfforts(selection) {
    if (selection.provider === 'openai') {
      const fastCatalog = await readOpenaiCatalog();
      if (selection.model === auto || fastCatalog.some(entry => entry.id === selection.model && entry.available)) {
        return selectionEfforts(selection, fastCatalog);
      }
      const liveCatalog = await readOpenaiCatalog({ waitLive: true });
      return selectionEfforts(selection, liveCatalog);
    }
    const magpieCatalog = (await readMagpieCatalog()).entries;
    return selectionEfforts(selection, magpieCatalog);
  }

  async function readState({ refreshQuota = false, refreshDshBalance = false, refreshMagpie = false } = {}) {
    let selection;
    let error;
    try { selection = readSelection(); }
    catch (failure) {
      selection = resolveSavedSelection();
      error = failure.message;
    }
    const needsMagpie = selection.provider === 'magpie' || refreshMagpie;
    const magpiePromise = needsMagpie ? readMagpieCatalog() : Promise.resolve(cachedMagpieCatalog());
    if (!needsMagpie) void readMagpieCatalog().catch(() => {});
    const [openaiCatalog, magpie, desk] = await Promise.all([
      readOpenaiCatalog(),
      magpiePromise,
      getDashboardState(dataDir, { refreshQuota, refreshDshBalance }),
    ]);
    const catalogs = { openai: openaiCatalog, magpie: magpie.entries };

    const richModels = Array.isArray(desk.models) ? desk.models : [];
    const globalConfig = desk.globalConfig ? {
      ...desk.globalConfig,
      inSync: selection.provider === 'openai'
        && selection.model !== auto
        && desk.globalConfig.model === selection.model
        && (selection.effort === 'default' || selection.effort === auto || desk.globalConfig.reasoningEffort === selection.effort)
        && Boolean(desk.globalConfig.fastMode) === Boolean(selection.fastMode),
    } : null;

    return {
      ...selection,
      catalogs,
      catalog: catalogs[selection.provider],
      defaultModelEfforts: defaultModelEfforts(catalogs.openai),
      availableEfforts: selectionEfforts(selection, catalogs[selection.provider]),
      catalogWarnings: { magpie: magpie.warning },
      catalogWarning: selection.provider === 'magpie' ? magpie.warning : undefined,
      error,
      settings: {
        ...desk.settings,
        enabled: selection.enabled,
        provider: selection.provider,
        model: selection.model,
        effort: selection.effort,
        reasoningEffort: selection.effort,
        fastMode: selection.fastMode,
        timeoutSec: selection.timeoutSec,
        maxTotalTimeoutSec: selection.maxTotalTimeoutSec,
      },
      models: richModels,
      quota: desk.quota,
      globalConfig,
      codexHome: desk.codexHome,
      dshCatalog: desk.dshCatalog,
      dshUsage: desk.dshUsage,
      availability: desk.availability,
      bannerDataUrl: desk.bannerDataUrl,
      bannerPosition: desk.bannerPosition,
      serverTime: desk.serverTime,
      activeRunCount: runMonitor ? runMonitor.getRuns().activeCount : 0,
    };
  }

  function uiResult(data, summaryText, isError = false) {
    return { content: [{ type: 'text', text: summaryText }], structuredContent: data, ...(isError ? { isError: true } : {}) };
  }

  async function applySettingsUpdate(input = {}, makeResult = result) {
    const state = await readState();
    const hasCodexPatch = [
      'provider', 'model', 'effort', 'reasoningEffort', 'enabled', 'fastMode', 'timeoutSec', 'maxTotalTimeoutSec',
    ].some(key => input[key] !== undefined);

    if (hasCodexPatch) {
      const nextRaw = {
        provider: input.provider ?? state.provider,
        model: input.model ?? state.model,
        effort: input.effort ?? input.reasoningEffort ?? state.effort ?? 'default',
        enabled: input.enabled ?? state.enabled,
        fastMode: input.fastMode ?? state.fastMode,
        timeoutSec: input.timeoutSec ?? state.timeoutSec,
        maxTotalTimeoutSec: input.maxTotalTimeoutSec ?? state.maxTotalTimeoutSec,
      };
      if (input.provider !== undefined && input.model === undefined && input.provider !== state.provider) {
        const targetEntries = state.catalogs[input.provider] || [];
        const firstSelectable = targetEntries.find(x => x.available);
        nextRaw.model = input.provider === 'openai' ? auto : (firstSelectable?.id || '');
      }
      let selection;
      try { selection = resolveSavedSelection(nextRaw); }
      catch (error) { return makeResult({ error: error.message }, true); }
      if (selection.model !== auto && !state.catalogs[selection.provider].some(x => x.id === selection.model && x.available)) {
        return makeResult({ error: '此模型不在所选提供方的可选目录中。' }, true);
      }
      const allowed = selectionEfforts(selection, state.catalogs[selection.provider]);
      if (selection.effort !== 'default' && (selection.effort === auto ? !allowed.length : !allowed.includes(selection.effort))) {
        if (input.effort === undefined && input.reasoningEffort === undefined) {
          selection.effort = 'default';
        } else {
          return makeResult({ error: '此模型当前没有公布所选的推理强度。', availableEfforts: allowed }, true);
        }
      }
      saveSelection(selection);
    }

    if (input.dsh !== undefined) {
      updateDeskSettings(dataDir, { dsh: input.dsh });
    }
    return makeResult(await readState());
  }

  const dshPatchSchema = z.object({
    enabled: z.boolean().optional(),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    reasoningEffort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    mode: z.enum(['read-only', 'workspace-write']).optional(),
    timeoutSec: z.number().int().min(30).max(1800).optional(),
    maxTotalTimeoutSec: z.number().int().min(60).max(7200).optional(),
  }).optional();

  server.registerTool('open_model_settings', {
    title: '派活控制台',
    description: '打开派活控制台：管理 Codex（ChatGPT / Magpie）与 DSH（DeepSeek / Qwen）开关、模型、推理强度、双保险超时、极速模式、5h/7d 额度、DeepSeek 余额及自定义横幅。',
    inputSchema: z.object({
      refreshQuota: z.boolean().optional().describe('是否通过本地 RPC 实时刷新 Codex 额度'),
      refreshDshBalance: z.boolean().optional().describe('是否实时刷新 DeepSeek 余额'),
      refreshMagpie: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: viewUri },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: '派活控制台' },
          { type: 'aux_pane', title: '派活控制台' },
        ],
      },
    },
  }, async (input = {}) => uiResult(await readState(input), '已读取派活控制台状态。'));

  server.registerTool('get_dispatch_settings', {
    title: '读取当前派活设置',
    description: '派活前读取当前 Codex 推理强度模式、模型支持的档位、开关与超时设置，以及 DSH 子代理配置。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true },
  }, async () => {
    try {
      const selection = readSelection();
      const desk = readDeskSettings(dataDir);
      return result({
        ...selection,
        availableEfforts: await availableEfforts(selection),
        dsh: desk.dsh,
      });
    } catch (error) {
      return result({ error: error.message }, true);
    }
  });

  server.registerTool('save_model_settings', {
    title: '保存派活模型',
    description: '保存设置页里由用户选中的 Codex 提供方、模型、推理强度及扩展派活设置。',
    inputSchema: z.object({
      provider: z.enum(providers).optional(),
      model: z.string().max(128).optional(),
      effort: z.enum(effortModes).optional(),
      reasoningEffort: z.enum(effortModes).optional(),
      enabled: z.boolean().optional(),
      fastMode: z.boolean().optional(),
      timeoutSec: z.number().int().min(30).max(1800).optional(),
      maxTotalTimeoutSec: z.number().int().min(60).max(7200).optional(),
      dsh: dshPatchSchema,
    }).strict(),
    annotations: { destructiveHint: false, idempotentHint: true },
    _meta: { ui: { resourceUri: viewUri, visibility: ['app'] } },
  }, async (input) => applySettingsUpdate(input));

  server.registerTool('desk_get_state', {
    title: '读取派活控制台状态',
    description: '读取最新的模型目录、5h/7d 额度、DSH 余额与横幅状态（仅面板内部调用）。',
    inputSchema: z.object({
      refreshQuota: z.boolean().optional(),
      refreshDshBalance: z.boolean().optional(),
      refreshMagpie: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: viewUri, visibility: ['app'] } },
  }, async (input = {}) => uiResult(await readState(input), '已读取派活控制台状态。'));

  server.registerTool('desk_update_settings', {
    title: '更新派活控制台设置',
    description: '持久化保存 Codex 与 DSH 派活配置（仅面板内部调用）。',
    inputSchema: z.object({
      provider: z.enum(providers).optional(),
      model: z.string().max(128).optional(),
      effort: z.enum(effortModes).optional(),
      reasoningEffort: z.enum(effortModes).optional(),
      enabled: z.boolean().optional(),
      fastMode: z.boolean().optional(),
      timeoutSec: z.number().int().min(30).max(1800).optional(),
      maxTotalTimeoutSec: z.number().int().min(60).max(7200).optional(),
      dsh: dshPatchSchema,
    }).strict(),
    annotations: { destructiveHint: false, idempotentHint: true },
    _meta: { ui: { resourceUri: viewUri, visibility: ['app'] } },
  }, async (input) => applySettingsUpdate(input, (data, isError = false) => uiResult(data, isError ? (data.error || '更新失败。') : '设置已更新。', isError)));

  server.registerTool('desk_sync_global_config', {
    title: '同步设置到全局 config.toml',
    description: '将当前 ChatGPT 账号下的模型、推理强度与极速模式同步到 Codex 全局 config.toml（仅面板内部调用）。',
    inputSchema: z.object({}).strict(),
    _meta: { ui: { resourceUri: viewUri, visibility: ['app'] } },
  }, async () => {
    try {
      const current = readSelection();
      if (current.provider !== 'openai') {
        return uiResult({ error: '仅 ChatGPT 账号（openai）提供方支持同步到全局 config.toml。' }, '同步失败。', true);
      }
      if (current.model === auto) {
        return uiResult({ error: '请先选择具体的 Codex 模型再同步到全局 config.toml。' }, '同步失败。', true);
      }
      const syncEffort = reasoningEfforts.includes(current.effort) ? current.effort : undefined;
      syncGlobalConfig(undefined, {
        model: current.model,
        reasoningEffort: syncEffort,
        fastMode: current.fastMode,
      });
      const state = await readState();
      return uiResult({ ...state, synced: true }, '全局设置已同步。');
    } catch (error) {
      return uiResult({ error: error.message || '同步全局配置失败。' }, '同步失败。', true);
    }
  });

  server.registerTool('desk_set_banner', {
    title: '设置顶部横幅与构图',
    description: '保存自定义顶部横幅、构图位置或恢复默认横幅（仅面板内部调用）。',
    inputSchema: z.object({
      dataUrl: z.string().nullable().optional(),
      position: z.object({
        x: z.number().min(0).max(100),
        y: z.number().min(0).max(100),
        scale: z.number().min(1).max(2.5).optional(),
      }).optional(),
    }).strict(),
    _meta: { ui: { resourceUri: viewUri, visibility: ['app'] } },
  }, async ({ dataUrl, position } = {}) => {
    let bannerDataUrl;
    if (dataUrl === undefined) {
      if (position !== undefined) saveBannerPosition(dataDir, position);
      bannerDataUrl = readBannerDataUrl(dataDir);
    } else {
      bannerDataUrl = saveBannerDataUrl(dataDir, dataUrl, position);
    }
    return uiResult({ bannerDataUrl, bannerPosition: readBannerPosition(dataDir) }, '横幅已更新。');
  });

  server.registerTool('desk_get_runs', {
    title: '读取派单实时监控',
    description: '获取正在运行和最近完成的派单进度、命令流、Diff 与单次 Token 用量（仅面板内部调用）。',
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: viewUri, visibility: ['app'] } },
  }, async () => {
    const snapshot = runMonitor ? runMonitor.getRuns() : { activeCount: 0, runs: [] };
    return uiResult(snapshot, '已读取派单监控。');
  });

  server.registerTool('desk_cancel_run', {
    title: '中止运行中的派单',
    description: '立即中止指定 runId 的运行中派单并返回最新监控列表（仅面板内部调用）。',
    inputSchema: z.object({
      runId: z.string().min(1),
    }).strict(),
    annotations: { destructiveHint: true },
    _meta: { ui: { resourceUri: viewUri, visibility: ['app'] } },
  }, async ({ runId }) => {
    const outcome = runMonitor ? runMonitor.cancelRun(runId) : { ok: false, message: '未启用监控模块。' };
    const snapshot = runMonitor ? runMonitor.getRuns() : { activeCount: 0, runs: [] };
    return uiResult({ ...outcome, ...snapshot }, outcome.ok ? '已发送中止请求。' : outcome.message, !outcome.ok);
  });

  let cachedHtml;
  let cachedHtmlMtime;
  function readView() {
    const file = path.join(pluginRoot, 'ui', 'model-settings.html');
    const mtime = statSync(file).mtimeMs;
    if (cachedHtml === undefined || cachedHtmlMtime !== mtime) {
      cachedHtml = readFileSync(file, 'utf8');
      cachedHtmlMtime = mtime;
    }
    return cachedHtml;
  }

  server.registerResource('model-settings-view', viewUri, {
    title: '派活控制台',
    mimeType: viewMime,
    _meta: { ui: { prefersBorder: false } },
  }, async () => ({
    contents: [{
      uri: viewUri,
      mimeType: viewMime,
      text: readView(),
      _meta: { ui: { prefersBorder: false } },
    }],
  }));

  return {
    readSelection,
    availableEfforts,
    readDshSettings: () => readDeskSettings(dataDir).dsh,
  };
}
