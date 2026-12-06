import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codexModelArgs, mergeOpenaiCatalog, resolveSavedSelection } from './model-settings.mjs';
import { buildQuotaPayload, detectAgentAvailability, ensureDataDir, getDeepSeekPricingTier, readSettings, updateSettings } from './desk-backend.mjs';

test('resolveSavedSelection provides safe defaults and preserves extended fields', () => {
  const def = resolveSavedSelection();
  assert.deepEqual(def, {
    provider: 'openai',
    model: 'auto',
    effort: 'default',
    enabled: true,
    fastMode: false,
    timeoutSec: 300,
    maxTotalTimeoutSec: 1800,
  });

  const custom = resolveSavedSelection({
    provider: 'openai',
    model: 'gpt-5.4',
    effort: 'auto',
    enabled: false,
    fastMode: true,
    timeoutSec: 600,
    maxTotalTimeoutSec: 300,
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.fastMode, true);
  assert.equal(custom.timeoutSec, 600);
  assert.equal(custom.maxTotalTimeoutSec, 600);
  assert.deepEqual(codexModelArgs(custom), ['--model', 'gpt-5.4']);
});

test('resolveSavedSelection validates timeout ranges and magpie models', () => {
  assert.throws(() => resolveSavedSelection({ timeoutSec: 10 }));
  assert.throws(() => resolveSavedSelection({ maxTotalTimeoutSec: 99999 }));
  assert.throws(() => resolveSavedSelection({ provider: 'magpie', model: 'auto' }));
  const magpie = resolveSavedSelection({ provider: 'magpie', model: 'openai/gpt-5.4', effort: 'high' });
  assert.equal(magpie.provider, 'magpie');
  assert.equal(magpie.model, 'openai/gpt-5.4');
});

test('desk-backend persists DSH settings and computes DeepSeek pricing tier', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codex-delegate-test-'));
  try {
    ensureDataDir(dir);
    updateSettings(dir, { dsh: { enabled: true, provider: 'qwen', model: 'qwen3.8-flash', mode: 'workspace-write' } });
    const saved = readSettings(dir);
    assert.equal(saved.dsh.enabled, true);
    assert.equal(saved.dsh.provider, 'qwen');
    assert.equal(saved.dsh.model, 'qwen3.8-flash');
    assert.equal(saved.dsh.mode, 'workspace-write');

    const pricing = getDeepSeekPricingTier(Date.parse('2026-11-30T08:00:00Z'));
    assert.equal(typeof pricing.label, 'string');
    assert.equal(typeof pricing.multiplier, 'number');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('agent availability returns promptly without DSH_CLI_PATH', () => {
  const previous = process.env.DSH_CLI_PATH;
  delete process.env.DSH_CLI_PATH;
  try {
    const start = performance.now();
    const availability = detectAgentAvailability();
    assert.ok(performance.now() - start < 200, 'availability check must not block on system probes');
    assert.equal(typeof availability.dsh.installed, 'boolean');
  } finally {
    if (previous === undefined) delete process.env.DSH_CLI_PATH;
    else process.env.DSH_CLI_PATH = previous;
  }
});

test('agent availability recognizes CODEX_DELEGATE_EXE', () => {
  const previous = process.env.CODEX_DELEGATE_EXE;
  process.env.CODEX_DELEGATE_EXE = process.execPath;
  try {
    assert.equal(detectAgentAvailability({ dshInstalled: false }).codex.installed, true);
  } finally {
    if (previous === undefined) delete process.env.CODEX_DELEGATE_EXE;
    else process.env.CODEX_DELEGATE_EXE = previous;
  }
});

test('mergeOpenaiCatalog surfaces live models absent from stale models_cache.json', () => {
  const cached = [
    { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', available: true, hidden: false, supportsFast: true, fastTierDescription: 'fast', defaultEffort: 'low', reasoningEfforts: ['low', 'high'] },
  ];
  const live = [
    { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol', available: true, hidden: false, supportsFast: false, fastTierDescription: '', defaultEffort: 'medium', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'gpt-6.1-sol', label: 'gpt-6.1-sol', available: true, hidden: false, supportsFast: false, fastTierDescription: '', defaultEffort: 'low', reasoningEfforts: ['low', 'medium', 'high'] },
  ];
  const merged = mergeOpenaiCatalog(cached, live);
  assert.deepEqual(merged.map(item => item.id), ['gpt-6.2-sol', 'gpt-6.1-sol']);
  assert.deepEqual(merged[0].reasoningEfforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(merged[1].supportsFast, true);
  assert.equal(merged[1].fastTierDescription, 'fast');
});

test('buildQuotaPayload maps weekly-only Pro accounts to weekly and drops empty placeholder windows', () => {
  const proWeeklyOnly = buildQuotaPayload({
    plan_type: 'pro',
    primary: { used_percent: 83, window_minutes: 10080, resets_at: 1796888885 },
    secondary: { used_percent: 0, window_minutes: 0, resets_at: null },
  }, { source: 'local-session', updatedAt: '2026-12-06T12:40:26.151Z' });

  assert.equal(proWeeklyOnly.available, true);
  assert.equal(proWeeklyOnly.planType, 'pro');
  assert.equal(proWeeklyOnly.fiveHour, null);
  assert.equal(proWeeklyOnly.weekly.usedPercent, 83);
  assert.equal(proWeeklyOnly.weekly.remainingPercent, 17);
  assert.equal(proWeeklyOnly.weekly.windowMinutes, 10080);

  const dualWindow = buildQuotaPayload({
    plan_type: 'plus',
    primary: { used_percent: 25, window_minutes: 300, resets_at: 1796888885 },
    secondary: { used_percent: 40, window_minutes: 10080, resets_at: 1796999999 },
  }, { source: 'live-rpc', updatedAt: '2026-12-06T12:40:26.151Z' });

  assert.equal(dualWindow.fiveHour.windowMinutes, 300);
  assert.equal(dualWindow.fiveHour.remainingPercent, 75);
  assert.equal(dualWindow.weekly.windowMinutes, 10080);
  assert.equal(dualWindow.weekly.remainingPercent, 60);

  const fiveHourOnly = buildQuotaPayload({
    plan_type: 'plus',
    primary: { used_percent: 10, window_minutes: 300, resets_at: 1796888885 },
    secondary: null,
  }, { source: 'live-rpc', updatedAt: '2026-12-06T12:40:26.151Z' });

  assert.equal(fiveHourOnly.fiveHour.windowMinutes, 300);
  assert.equal(fiveHourOnly.weekly, null);
});
