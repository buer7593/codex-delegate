import { App } from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Codex 派活模型', version: '1.6.0' });
const form = document.getElementById('model-form');
const providerPicker = document.getElementById('provider');
const picker = document.getElementById('model');
const effortPicker = document.getElementById('effort');
const effortHint = document.getElementById('effort-hint');
const effortLabel = form.querySelector('label[for="effort"]');
const effortLabels = {
  none: '无（None）',
  minimal: '极低（Minimal）',
  low: '低（Low）',
  medium: '中（Medium）',
  high: '高（High）',
  xhigh: '超高（XHigh）',
  max: '最大（Max）',
  ultra: 'Ultra',
};
const save = document.getElementById('save');
const status = document.getElementById('status');
const hint = document.getElementById('model-hint');
let current;
let catalogs;
let warnings;
let saving = false;
let legacy = false;
let supportsEffort = false;
let defaultModelEfforts = [];

function notice(text, isError = false) {
  status.textContent = text;
  status.dataset.error = String(isError);
}

function payload(message) {
  if (message?.structuredContent) return message.structuredContent;
  const text = message?.content?.find(item => item.type === 'text')?.text;
  if (!text) throw Error('设置服务未返回内容。');
  return JSON.parse(text);
}

function syncButton() {
  const unchanged = providerPicker.value === current?.provider && picker.value === current?.model
    && (!supportsEffort || effortPicker.value === current?.effort);
  save.disabled = saving || picker.disabled || !picker.value || unchanged || !!picker.selectedOptions[0]?.disabled
    || (supportsEffort && !!effortPicker.selectedOptions[0]?.disabled);
}

function updateEffortHint() {
  if (effortPicker.selectedOptions[0]?.disabled) {
    effortHint.textContent = '已保存的档位当前不可用，请重新选择。';
  } else if (effortPicker.value === 'auto') {
    effortHint.textContent = 'Gemini 按每项任务的难度选择模型支持的档位。';
  } else if (effortPicker.value === 'default') {
    effortHint.textContent = '沿用 Codex 的推理强度设置。';
  } else {
    effortHint.textContent = '后续派活固定使用此档位。';
  }
}

function fillEfforts(preferred = 'default', preserveUnavailable = false) {
  effortPicker.hidden = effortLabel.hidden = effortHint.hidden = !supportsEffort;
  if (!supportsEffort) return;

  const entries = catalogs[providerPicker.value] || [];
  const levels = picker.value === 'auto' ? defaultModelEfforts
    : entries.find(entry => entry.id === picker.value && entry.available !== false)?.reasoningEfforts ?? [];
  effortPicker.replaceChildren(new Option('Codex 默认', 'default'));
  if (levels.length) {
    effortPicker.append(new Option('自动（Gemini 判断）', 'auto'));
    for (const level of levels) {
      effortPicker.append(new Option(effortLabels[level] ?? level, level));
    }
  }
  if (preserveUnavailable && !Array.from(effortPicker.options).some(option => option.value === preferred)) {
    const unavailable = new Option((effortLabels[preferred] ?? '自动') + '（当前不可用）', preferred);
    unavailable.disabled = true;
    effortPicker.append(unavailable);
  }
  effortPicker.value = preferred;
  if (!effortPicker.value) effortPicker.value = 'default';
  effortPicker.disabled = picker.disabled;
  updateEffortHint();
}

function fillModels(preferred, effort, preserveUnavailable = false) {
  const provider = providerPicker.value;
  const entries = catalogs[provider] || [];
  const selectable = entries.filter(entry => entry.available !== false);
  const hidden = entries.filter(entry => entry.available === false);
  const first = provider === 'openai' ? new Option('自动（Codex 默认）', 'auto') : new Option('请选择 Magpie 模型', '');
  first.disabled = provider === 'magpie';
  picker.replaceChildren(first);
  for (const entry of selectable) {
    const option = new Option(entry.label, entry.id);
    option.title = entry.id;
    picker.append(option);
  }
  if (hidden.length) {
    const group = document.createElement('optgroup');
    group.label = '目录中的隐藏模型';
    for (const entry of hidden) {
      const option = new Option(entry.label, entry.id);
      option.title = entry.id;
      option.disabled = true;
      group.append(option);
    }
    picker.append(group);
  }
  if (preferred && preferred !== 'auto' && !entries.some(entry => entry.id === preferred)) {
    const option = new Option(preferred + '（当前保存）', preferred);
    option.disabled = true;
    picker.append(option);
  }
  picker.value = preferred || first.value;
  picker.disabled = false;
  hint.textContent = provider === 'magpie'
    ? '已读取 ' + entries.length + ' 项，可选择 ' + selectable.length + ' 项。派活结果以 Magpie 回执为准。'
    : (picker.value === 'auto' ? '沿用 Codex CLI 的默认模型。' : '');
  hint.hidden = !hint.textContent;
  fillEfforts(effort, preserveUnavailable);
  syncButton();
}

function show(state) {
  legacy = !state.catalogs;
  if (legacy && !Array.isArray(state.catalog)) throw Error(state.error || '无法读取模型目录。');
  catalogs = state.catalogs || {
    openai: state.catalog.filter(x => !x.route),
    magpie: state.catalog.filter(x => x.route === 'magpie'),
  };
  warnings = state.catalogWarnings || {};
  supportsEffort = typeof state.effort === 'string' || Array.isArray(state.availableEfforts);
  defaultModelEfforts = state.defaultModelEfforts || [];
  current = {
    provider: state.provider || (state.model?.includes('/') ? 'magpie' : 'openai'),
    model: state.model,
    effort: state.effort || 'default',
  };
  providerPicker.value = current.provider;
  providerPicker.disabled = false;
  fillModels(current.model, current.effort, true);
  if (state.error || warnings[current.provider]) notice(state.error || warnings[current.provider], true);
}

function applyTheme(context) {
  document.documentElement.dataset.theme = context?.theme === 'dark' ? 'dark' : context?.theme === 'light' ? 'light' : '';
}

app.onhostcontextchanged = applyTheme;
app.ontoolresult = message => {
  if (saving || catalogs) return;
  try { show(payload(message)); }
  catch (error) { notice(error.message, true); }
};

providerPicker.addEventListener('change', () => {
  notice(warnings[providerPicker.value] || '', !!warnings[providerPicker.value]);
  const useSaved = providerPicker.value === current.provider;
  fillModels(useSaved ? current.model : undefined, useSaved ? current.effort : effortPicker.value, useSaved);
});
picker.addEventListener('change', () => {
  notice(warnings[providerPicker.value] || '', !!warnings[providerPicker.value]);
  if (providerPicker.value !== 'magpie') {
    hint.textContent = picker.value === 'auto' ? '沿用 Codex CLI 的默认模型。' : '';
    hint.hidden = !hint.textContent;
  }
  fillEfforts(effortPicker.value);
  syncButton();
});
effortPicker.addEventListener('change', () => {
  updateEffortHint();
  syncButton();
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (save.disabled) return;
  const params = legacy ? { model: picker.value } : { provider: providerPicker.value, model: picker.value };
  if (supportsEffort) params.effort = effortPicker.value;
  saving = true;
  picker.disabled = providerPicker.disabled = effortPicker.disabled = true;
  syncButton();
  notice('正在保存…');
  try {
    const response = await app.callServerTool({ name: 'save_model_settings', arguments: params });
    const state = payload(response);
    if (response.isError) throw Error(state.error || '保存失败。');
    show(state);
    notice('已保存。下一次派活使用此设置。');
  } catch (error) {
    notice(error.message || '保存失败。', true);
  } finally {
    picker.disabled = providerPicker.disabled = effortPicker.disabled = false;
    saving = false;
    syncButton();
  }
});

async function initialize() {
  try {
    await app.connect();
    applyTheme(app.getHostContext());
    if (!catalogs) {
      const response = await app.callServerTool({ name: 'open_model_settings', arguments: {} });
      show(payload(response));
    }
  } catch (error) {
    notice('无法连接派活设置：' + (error.message || '请重新打开面板。'), true);
  }
}
void initialize();
