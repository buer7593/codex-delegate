import { App } from '@modelcontextprotocol/ext-apps';

const EFFORT_LABELS = {
  default: { zh: 'Codex 默认', desc: '沿用 Codex CLI 自身的默认推理强度设置。' },
  auto: { zh: '自动判断', desc: '由 Gemini 按每项派活任务的难度自动选择模型支持的档位。' },
  none: { zh: '无推理', desc: '关闭额外推理思考，极致速度响应。' },
  minimal: { zh: '极简', desc: '极少推理步数，适合简单直接问答。' },
  low: { zh: '轻度', desc: '快速响应与轻量推理，适合明确改动与小脚本。' },
  medium: { zh: '均衡', desc: '速度与推理深度均衡，适合大多数日常开发与重构任务。' },
  high: { zh: '深度', desc: '更高推理深度，适合复杂架构、多文件修改与疑难调试。' },
  xhigh: { zh: '超深', desc: '超高深度推演，适合高复杂度系统设计与疑难排错。' },
  max: { zh: '极限', desc: '极限深度思考，针对最困难的工程与算法问题。' },
  ultra: { zh: '终极', desc: '最高深度推理并启用自动任务拆解委派。' },
};

const DSH_OFFICIAL_EFFORTS = ['off', 'low', 'high', 'max'];
const DSH_EFFORT_LABELS = {
  off: { zh: '关闭', desc: '关闭深度思考，直接输出结果，响应最快' },
  minimal: { zh: '极简', desc: '极轻量推理，适合简单改写与速查' },
  low: { zh: '轻度', desc: '轻量推理，兼顾速度与基础分析' },
  medium: { zh: '均衡', desc: '速度与思考深度均衡，适合日常任务' },
  high: { zh: '深度', desc: 'DeepSeek 官方默认推理强度，适合复杂工程与分析' },
  xhigh: { zh: '超深', desc: '更高推理深度，适合复杂多步问题' },
  max: { zh: '极致', desc: '最高推理强度，适合疑难调试与复杂推理' },
};

const app = new App({ name: 'codex-delegate-desk', version: '2.0.0' }, {});
let state = null;
let busy = false;
let toastTimer = null;
let countdownTimer = null;
let userPickedTheme = false;
let userPickedAgentTab = false;
let refreshingDshPricing = false;
let dshPricingDay;
const beijingDay = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });

const $ = (id) => document.getElementById(id);
const bannerWrap = $('bannerWrap');
const bannerImg = $('bannerImg');
const bannerDragHint = $('bannerDragHint');
const DEFAULT_BANNER_SRC = bannerImg.getAttribute('src');
const DEFAULT_BANNER_HINT = bannerDragHint.textContent;
const DEFAULT_BANNER_POSITION = Object.freeze({ x: 50, y: 50, scale: 1 });
const CUSTOM_BANNER_POSITION = Object.freeze({ x: 50, y: 50, scale: 1 });
const MAX_BANNER_SCALE = 2.5;
const BANNER_ZOOM_STEP = 0.1;
let bannerDataUrl = null;
let savedBannerPosition = DEFAULT_BANNER_POSITION;
let bannerPosition = savedBannerPosition;
let bannerDrag = null;
let bannerHintTimer;
let savingBannerPosition = false;
let replacingBanner = false;

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function formatClock(tsSec) {
  if (!tsSec) return '--';
  const d = new Date(tsSec * 1000);
  if (Number.isNaN(d.getTime())) return '--';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}/${day} ${hh}:${mm}`;
}

function formatCountdown(tsSec) {
  if (!tsSec) return '重置时间未知';
  const diffMs = tsSec * 1000 - Date.now();
  if (diffMs <= 0) return '窗口已到期重置';
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `约 ${days} 天 ${hours} 小时后重置`;
  if (hours > 0) return `约 ${hours} 小时 ${mins} 分钟后重置`;
  return `约 ${Math.max(1, mins)} 分钟后重置`;
}

function formatUpdatedAt(iso) {
  if (!iso) return '尚未检测到本地额度记录';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '已读取';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `更新于 ${m}/${day} ${hh}:${mm}`;
}

function healthInfo(remain, expired) {
  if (expired) return { text: '已重置', cls: '' };
  if (remain == null) return { text: '无数据', cls: '' };
  if (remain >= 50) return { text: '充裕', cls: '' };
  if (remain >= 20) return { text: '偏低', cls: 'medium' };
  return { text: '告急', cls: 'low' };
}

function renderQuotaWindow(prefix, win, isHero) {
  const remainEl = $(`${prefix}Remain`);
  const usedEl = $(`${prefix}Used`);
  const barEl = $(`${prefix}Bar`);
  const badgeEl = $(`${prefix}Badge`);
  const resetEl = $(`${prefix}Reset`);
  const clockEl = $(`${prefix}ResetClock`);

  if (!win || win.remainingPercent == null) {
    remainEl.textContent = '--%';
    usedEl.textContent = '暂无记录';
    barEl.style.width = '0%';
    badgeEl.textContent = '未采集';
    badgeEl.className = 'health-badge';
    resetEl.textContent = '运行一次 Codex 后自动记录';
    clockEl.textContent = '--';
    return;
  }

  const expired = Boolean(win.expired) || (win.resetsAt && win.resetsAt * 1000 <= Date.now());
  const remain = expired ? 100 : Number(win.remainingPercent);
  const used = expired ? 0 : Number(win.usedPercent);

  remainEl.textContent = `${remain.toFixed(1).replace(/\.0$/, '')}%`;
  usedEl.textContent = expired ? '旧周期已结束' : `已用 ${used.toFixed(1).replace(/\.0$/, '')}%`;
  barEl.style.width = `${Math.max(0, Math.min(100, remain))}%`;

  const h = healthInfo(remain, expired);
  badgeEl.textContent = h.text;
  badgeEl.className = `health-badge ${h.cls}`.trim();

  if (!isHero) {
    barEl.className = `progress-fill ${remain >= 50 ? 'jade' : remain >= 20 ? 'amber' : 'rose'}`;
  }

  resetEl.textContent = expired ? '已到期重置（待下次调用同步）' : formatCountdown(win.resetsAt);
  clockEl.textContent = formatClock(win.resetsAt);
}

function defaultBannerPosition() {
  return bannerDataUrl ? CUSTOM_BANNER_POSITION : DEFAULT_BANNER_POSITION;
}

function updateBannerControls() {
  const changingImage = replacingBanner || savingBannerPosition || bannerDrag !== null;
  const adjustingDisabled = replacingBanner || bannerDrag !== null || !bannerImg.getAttribute('src');
  $('btnUploadBanner').disabled = changingImage;
  $('btnResetBanner').disabled = changingImage;
  $('btnResetBannerPos').disabled = adjustingDisabled;
  $('btnBannerZoomOut').disabled = adjustingDisabled || bannerPosition.scale <= 1;
  $('btnBannerZoomIn').disabled = adjustingDisabled || bannerPosition.scale >= MAX_BANNER_SCALE;
}

function applyBannerPosition(position) {
  bannerPosition = position;
  const { x, y, scale } = position;
  const origin = `${x}% ${y}%`;
  bannerImg.style.objectPosition = origin;
  bannerImg.style.transformOrigin = origin;
  bannerImg.style.transform = scale > 1 ? `scale(${scale})` : '';
  updateBannerControls();
}

function renderBanner(dataUrl, position) {
  bannerDataUrl = dataUrl || null;
  const src = bannerDataUrl || DEFAULT_BANNER_SRC;
  if (!src) bannerImg.removeAttribute('src');
  else if (bannerImg.getAttribute('src') !== src) bannerImg.src = src;
  $('btnResetBanner').hidden = !bannerDataUrl;
  savedBannerPosition = position || defaultBannerPosition();
  applyBannerPosition(savedBannerPosition);
}

function roundBannerValue(value) {
  return Math.round(value * 100) / 100;
}

function sameBannerPosition(a, b) {
  return a.x === b.x && a.y === b.y && a.scale === b.scale;
}

function resetBannerHint() {
  clearTimeout(bannerHintTimer);
  bannerDragHint.textContent = DEFAULT_BANNER_HINT;
  bannerDragHint.classList.remove('is-live');
}

function showBannerPosition() {
  const { x, y, scale } = bannerPosition;
  clearTimeout(bannerHintTimer);
  bannerDragHint.textContent = `位置 ${roundBannerValue(x)}% · ${roundBannerValue(y)}% · ${scale.toFixed(2)}×`;
  bannerDragHint.classList.add('is-live');
  if (!bannerDrag) bannerHintTimer = setTimeout(resetBannerHint, 1300);
}

async function saveBannerComposition() {
  if (savingBannerPosition || sameBannerPosition(bannerPosition, savedBannerPosition)) return;
  savingBannerPosition = true;
  updateBannerControls();
  try {
    while (!sameBannerPosition(bannerPosition, savedBannerPosition)) {
      const position = bannerPosition;
      const result = await callTool('desk_set_banner', { position });
      savedBannerPosition = result.bannerPosition;
      if (bannerPosition === position) renderBanner(result.bannerDataUrl, savedBannerPosition);
    }
    showToast('横幅构图已保存');
  } catch (err) {
    applyBannerPosition(savedBannerPosition);
    resetBannerHint();
    showToast(`横幅构图保存失败：${err.message}`);
  } finally {
    savingBannerPosition = false;
    updateBannerControls();
  }
}

function setBannerComposition(position) {
  applyBannerPosition(position);
  showBannerPosition();
  void saveBannerComposition();
}

function startBannerDrag(event) {
  if (event.button !== 0 || bannerDrag || replacingBanner || savingBannerPosition ||
      event.target.closest('.hero-art-actions') || !bannerImg.naturalWidth) return;

  const { width, height } = bannerWrap.getBoundingClientRect();
  const { naturalWidth, naturalHeight } = bannerImg;
  const imageScale = Math.max(width / naturalWidth, height / naturalHeight) * bannerPosition.scale;
  const overflowX = naturalWidth * imageScale - width;
  const overflowY = naturalHeight * imageScale - height;
  bannerWrap.setPointerCapture(event.pointerId);
  bannerDrag = {
    pointerId: event.pointerId,
    clientX: event.clientX,
    clientY: event.clientY,
    spanX: overflowX > 1 ? overflowX : width,
    spanY: overflowY > 1 ? overflowY : height,
    startPosition: bannerPosition,
  };
  bannerWrap.classList.add('is-dragging');
  updateBannerControls();
  showBannerPosition();
}

function moveBannerDrag(event) {
  if (bannerDrag?.pointerId !== event.pointerId) return;
  const dx = event.clientX - bannerDrag.clientX;
  const dy = event.clientY - bannerDrag.clientY;
  if (!dx && !dy) return;
  const { x, y, scale } = bannerPosition;
  bannerDrag.clientX = event.clientX;
  bannerDrag.clientY = event.clientY;
  const shift = (percent, delta, span) => Math.max(0, Math.min(100, percent - delta / span * 100));
  applyBannerPosition({ x: shift(x, dx, bannerDrag.spanX), y: shift(y, dy, bannerDrag.spanY), scale });
  showBannerPosition();
}

function endBannerDrag(event) {
  if (bannerDrag?.pointerId !== event.pointerId) return;
  const completed = event.type === 'pointerup';
  if (completed) moveBannerDrag(event);
  const { startPosition } = bannerDrag;
  const { x, y, scale } = bannerPosition;
  const position = { x: roundBannerValue(x), y: roundBannerValue(y), scale };
  bannerDrag = null;
  bannerWrap.classList.remove('is-dragging');
  if (completed && !sameBannerPosition(position, startPosition)) {
    setBannerComposition(position);
  } else {
    applyBannerPosition(startPosition);
    resetBannerHint();
  }
}

function getCurrentCatalogEntries(provider) {
  return state?.catalogs?.[provider] || [];
}

function getSelectedModelMeta() {
  if (!state) return null;
  const { provider, model } = state;
  const entry = getCurrentCatalogEntries(provider).find((item) => item.id === model);
  const rich = provider === 'openai' ? state.models?.find((m) => m.slug === model) : null;
  return { entry, rich };
}

function renderCodexModels() {
  const provider = state.provider || 'openai';
  const model = state.model || 'auto';
  const entries = getCurrentCatalogEntries(provider);
  const selectable = entries.filter((entry) => entry.available !== false);
  const hidden = entries.filter((entry) => entry.available === false);

  const select = $('modelSelect');
  const first = provider === 'openai'
    ? new Option('自动（Codex CLI 默认）', 'auto')
    : new Option('请选择 Magpie 模型', '');
  first.disabled = provider === 'magpie';
  select.replaceChildren(first);

  for (const entry of selectable) {
    const label = entry.label && entry.label !== entry.id ? `${entry.label} (${entry.id})` : entry.id;
    const opt = new Option(label, entry.id);
    opt.title = entry.id;
    select.append(opt);
  }
  if (hidden.length) {
    const group = document.createElement('optgroup');
    group.label = '目录中的隐藏模型';
    for (const entry of hidden) {
      const opt = new Option(entry.label || entry.id, entry.id);
      opt.disabled = true;
      group.append(opt);
    }
    select.append(group);
  }
  if (model && model !== 'auto' && !entries.some((entry) => entry.id === model)) {
    const opt = new Option(`${model}（当前保存）`, model);
    opt.disabled = true;
    select.append(opt);
  }
  select.value = model || first.value;
  $('providerSelect').value = provider;
  $('providerHint').textContent = provider === 'magpie' ? 'Magpie 路由目录' : '原生 ChatGPT 账号';
  $('modelCountHint').textContent = provider === 'magpie'
    ? `可选 ${selectable.length} / ${entries.length} 项`
    : `共 ${selectable.length} 个可用模型`;
}

function renderEfforts() {
  const bar = $('effortBar');
  const descEl = $('effortDesc');
  const defaultHint = $('effortDefaultHint');
  const { entry, rich } = getSelectedModelMeta() || {};
  const supported = Array.isArray(state.availableEfforts) ? state.availableEfforts : [];
  const currentEffort = state.effort || 'default';

  const keys = ['default', ...(supported.length ? ['auto', ...supported] : [])];
  defaultHint.textContent = rich?.defaultEffort
    ? `模型默认：${rich.defaultEffort}`
    : (entry?.defaultEffort ? `模型默认：${entry.defaultEffort}` : (supported.length ? `支持 ${supported.length} 档` : '沿用默认'));

  bar.innerHTML = '';
  for (const key of keys) {
    const meta = EFFORT_LABELS[key] || { zh: key, desc: '' };
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `effort-pill${key === currentEffort ? ' active' : ''}`;
    btn.disabled = busy;
    btn.innerHTML = `${key}<span style="display:block;font-size:10px;font-weight:500;opacity:0.82;margin-top:1px;">${meta.zh}</span>`;
    btn.addEventListener('click', () => updateSettings({ effort: key }, `推理强度已设为 ${meta.zh}`));
    bar.appendChild(btn);
  }

  const activeMeta = EFFORT_LABELS[currentEffort];
  descEl.textContent = activeMeta
    ? `${currentEffort} · ${activeMeta.zh}：${activeMeta.desc}`
    : `当前推理强度：${currentEffort}`;
}

function renderFastSpeed() {
  const isOpenai = (state.provider || 'openai') === 'openai';
  const active = Boolean(state.fastMode) && isOpenai;
  $('fastSpeedToggle').setAttribute('aria-checked', String(active));
  $('fastSpeedToggle').disabled = busy || !isOpenai;
  $('fastSpeedTrack').classList.toggle('on', active);
  $('fastSpeedBadge').classList.toggle('active', active);
  $('fastSpeedBadge').textContent = !isOpenai ? '仅 ChatGPT 账号支持' : active ? '⚡ 已开启 · 用量更多' : '标准速度';

  const { rich } = getSelectedModelMeta() || {};
  const speed = rich?.fastTierDescription?.match(/(\d+(?:\.\d+)?)\s*[x×]/i)?.[1];
  if (!isOpenai) {
    $('fastSpeedDesc').textContent = '当前使用 Magpie 提供方，极速模式（service_tier=priority）仅作用于 ChatGPT 账号。';
  } else if (state.model === 'auto') {
    $('fastSpeedDesc').textContent = '开启后将在派活时附加 service_tier=priority（由模型决定是否生效）。';
  } else if (rich?.supportsFast) {
    $('fastSpeedDesc').textContent = `当前模型支持${speed ? ` ${speed}× 速度` : '极速推理'}（service_tier=priority），响应更快但消耗更多额度。`;
  } else {
    $('fastSpeedDesc').textContent = '当前模型未声明支持极速推理，将回退到标准速度。';
  }
}

const agentTabs = [$('codexTab'), $('dshTab'), $('monitorTab')];
const dshModeButtons = document.querySelectorAll('[data-dsh-mode]');
const dshEffortBar = $('dshEffortBar');
const dshControls = [
  $('dshToggle'), $('dshProviderSelect'), $('dshModelSelect'),
  $('dshTimeoutSelect'), $('dshMaxTotalTimeoutSelect'), $('btnRefreshDsh'), ...dshModeButtons,
];
let monitorSnapshot = { activeCount: 0, runs: [] };
let selectedRunId = null;
let monitorPollTimer = null;
let diffExpanded = false;
let cancellingRunId = null;

function selectAgentTab(selectedTab) {
  for (const tab of agentTabs) {
    const selected = tab === selectedTab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !selected;
  }
}

function renderAgentStatus(dot, enabled) {
  dot.classList.toggle('off', !enabled);
  const tab = dot.parentElement;
  tab.setAttribute('aria-label', `${tab.textContent.trim()}，${enabled ? '已开启' : '已停用'}`);
}

function renderDshModels(models, selected) {
  const select = $('dshModelSelect');
  select.replaceChildren(...models.map(({ id, name }) => new Option(name === id ? id : `${name} (${id})`, id)));
  if (selected && !models.some(({ id }) => id === selected)) {
    select.prepend(new Option(selected, selected));
  }
  select.value = selected;
}

function dshEffortOptions(providerObj, modelId) {
  const modelObj = providerObj?.models?.find(({ id }) => id === modelId);
  const isOfficial = providerObj?.id === 'deepseek-official' || providerObj?.id === 'deepseek-account';
  if (modelObj?.reasoningSupported && modelObj.efforts?.length) {
    return { isOfficial, efforts: modelObj.efforts, defaultEffort: modelObj.defaultEffort || modelObj.efforts[0] };
  }
  return isOfficial
    ? { isOfficial, efforts: DSH_OFFICIAL_EFFORTS, defaultEffort: 'high' }
    : { isOfficial, efforts: [], defaultEffort: null };
}

function renderDshEffort(providerObj, modelId, currentEffort) {
  const { isOfficial, efforts, defaultEffort } = dshEffortOptions(providerObj, modelId);
  const supported = efforts.length > 0;
  const effectiveEffort = efforts.includes(currentEffort) ? currentEffort : defaultEffort;
  $('dshEffortField').classList.toggle('is-disabled', !supported);
  dshEffortBar.classList.toggle('is-disabled', !supported);
  $('dshEffortHint').textContent = supported
    ? (isOfficial ? '官方默认：high' : `已声明 ${efforts.length} 档`)
    : '当前第三方模型不支持';
  $('dshEffortDesc').textContent = supported
    ? DSH_EFFORT_LABELS[effectiveEffort].desc
    : '第三方渠道仅在 cordis.patch.yml 中显式声明 reasoningEfforts 时可用；当前模型未声明，选项已自动置灰。';

  dshEffortBar.replaceChildren(...(supported ? efforts : DSH_OFFICIAL_EFFORTS).map((key) => {
    const button = document.createElement('button');
    const active = key === effectiveEffort;
    button.type = 'button';
    button.className = `effort-pill${active ? ' active' : ''}`;
    button.setAttribute('aria-pressed', String(active));
    button.disabled = busy || !supported;
    const label = document.createElement('span');
    label.textContent = DSH_EFFORT_LABELS[key].zh;
    button.append(key, label);
    if (supported) {
      button.addEventListener('click', () =>
        updateSettings({ dsh: { reasoningEffort: key } }, `DeepSeek Harness 推理强度已设为 ${key}`));
    }
    return button;
  }));
}

function dshEffortPatch(providerObj, modelId) {
  const { efforts, defaultEffort } = dshEffortOptions(providerObj, modelId);
  return efforts.length && !efforts.includes(state.settings.dsh.reasoningEffort)
    ? { reasoningEffort: defaultEffort }
    : {};
}

function formatDshAmount(amount, currency, maximumFractionDigits = 2) {
  if (!Number.isFinite(amount)) return '—';
  const precision = { minimumFractionDigits: 2, maximumFractionDigits };
  if (/^[A-Z]{3}$/i.test(currency)) {
    return new Intl.NumberFormat('zh-CN', { style: 'currency', currency, currencyDisplay: 'narrowSymbol', ...precision }).format(amount);
  }
  return `${currency} ${new Intl.NumberFormat('zh-CN', precision).format(amount)}`;
}

function renderTimeout(select, seconds) {
  const value = String(seconds);
  if (![...select.options].some((option) => option.value === value)) {
    select.add(new Option(`${value} 秒（自定义）`, value));
  }
  select.value = value;
}

function formatPricingCountdown(changeAt) {
  const minutes = Math.max(1, Math.ceil((changeAt - Date.now()) / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainder = minutes % 60;
  return [days && `${days} 天`, hours && `${hours} 小时`, remainder && `${remainder} 分`].filter(Boolean).join(' ');
}

function renderDshPricing(pricing) {
  const badge = $('dshPricingBadge');
  badge.hidden = !pricing;
  if (!pricing) {
    $('dshPricingDetail').textContent = '';
    return;
  }
  const changeAt = Date.parse(pricing.nextChangeAt);
  const crossed = changeAt <= Date.now();
  const peak = crossed ? pricing.nextTier === 'peak' : pricing.isPeak;
  badge.classList.toggle('peak', peak);
  badge.textContent = crossed ? `${pricing.nextLabel} · ${peak ? 2 : 1}×` : `${pricing.label} · ${pricing.multiplier}×`;

  const reason = pricing.reason === '空闲时段' ? '谷价时段（空闲）' : pricing.reason;
  const countdown = Number.isFinite(changeAt) ? ` · 约 ${formatPricingCountdown(changeAt)}后切${pricing.nextLabel}` : '';
  $('dshPricingDetail').textContent = crossed ? '正在更新下一次切换时间…' : reason + countdown;
}

async function tickDshPricing() {
  const usage = state?.dshUsage;
  const pricing = usage?.pricingTier;
  renderDshPricing(pricing);
  if (!pricing || busy || refreshingDshPricing) return;
  const crossed = Date.parse(pricing.nextChangeAt) <= Date.now();
  if (!crossed && dshPricingDay === beijingDay.format()) return;

  refreshingDshPricing = true;
  try {
    const next = await callTool('desk_get_state');
    if (state.dshUsage === usage && next?.dshUsage?.pricingTier) {
      state.dshUsage = { ...usage, pricingTier: next.dshUsage.pricingTier };
      dshPricingDay = beijingDay.format(new Date(next.serverTime));
      renderDshPricing(state.dshUsage.pricingTier);
    }
  } catch {
  } finally {
    refreshingDshPricing = false;
  }
}

function renderDshWarning(warning) {
  const notice = $('dshWarningNotice');
  notice.textContent = warning ?? '';
  notice.classList.toggle('show', Boolean(warning));
}

function renderDsh() {
  const { settings: { dsh }, dshCatalog, dshUsage } = state;
  if (!dsh) return;

  renderAgentStatus($('dshStatusDot'), dsh.enabled);
  $('dshToggle').setAttribute('aria-checked', String(dsh.enabled));
  $('dshToggleText').textContent = dsh.enabled ? 'DSH 子代理已开启' : 'DSH 子代理已停用';
  $('dshSwitchTrack').classList.toggle('on', dsh.enabled);
  $('dshDisabledNotice').classList.toggle('show', !dsh.enabled);

  const sources = { 'live-account': '实时账号', 'live-api': '实时 API' };
  $('dshSourceBadge').textContent = sources[dshUsage?.source] || '本地账本';
  $('dshUpdatedLabel').textContent = dshUsage?.updatedAt ? formatUpdatedAt(dshUsage.updatedAt) : '本地账本快照';
  renderDshWarning(dshUsage?.warning);
  renderDshPricing(dshUsage?.pricingTier);

  const currency = dshUsage?.currency || 'CNY';
  $('dshCurrency').textContent = currency;
  $('dshBalance').textContent = formatDshAmount(dshUsage?.balance, currency);
  const breakdown = $('dshBalanceBreakdown');
  const { rechargeBalance, bonusBalance } = dshUsage ?? {};
  breakdown.hidden = !Number.isFinite(rechargeBalance) || !Number.isFinite(bonusBalance);
  breakdown.textContent = breakdown.hidden ? '' :
    `充值 ${formatDshAmount(rechargeBalance, currency)} · 赠金 ${formatDshAmount(bonusBalance, currency)}`;
  $('dshTodayUsage').textContent = formatDshAmount(dshUsage?.todayUsage, dshUsage?.ledgerCurrency || currency, 4);
  $('dshLedgerDate').textContent = dshUsage?.date ? `账本日期 ${dshUsage.date}` : '账本日期未记录';
  const recentModels = dshUsage?.recentModels || [];
  $('dshRecentModels').replaceChildren(...recentModels.map((model) => {
    const pill = document.createElement('span');
    pill.className = 'meta-pill';
    pill.textContent = model;
    return pill;
  }));
  if (!recentModels.length) $('dshRecentModels').textContent = '暂无近期调用记录';

  const providers = dshCatalog?.providers || [];
  const providerSelect = $('dshProviderSelect');
  const providerOptions = providers.filter(({ models, id }) => models.length || id === dsh.provider);
  providerSelect.replaceChildren(...providerOptions.map(({ id, displayName }) => new Option(displayName || id, id)));
  const currentProvider = providerOptions.find(({ id }) => id === dsh.provider);
  if (!currentProvider) providerSelect.prepend(new Option(dsh.provider, dsh.provider));
  providerSelect.value = dsh.provider;
  renderDshModels(currentProvider?.models || [], dsh.model);
  renderDshEffort(currentProvider || { id: dsh.provider }, dsh.model, dsh.reasoningEffort);

  const desktop = dshCatalog?.desktopDefault;
  const desktopProvider = providers.find(({ id }) => id === desktop?.provider);
  $('dshDesktopHint').textContent = desktop
    ? `桌面版 dsh 默认 · ${desktopProvider?.displayName || desktop.provider} / ${desktop.model}`
    : '未读取到桌面版 dsh 的默认渠道与模型';

  renderTimeout($('dshTimeoutSelect'), dsh.timeoutSec);
  renderTimeout($('dshMaxTotalTimeoutSelect'), dsh.maxTotalTimeoutSec ?? 1800);
  for (const button of dshModeButtons) {
    const active = button.dataset.dshMode === dsh.mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  for (const control of dshControls) control.disabled = busy;
}

function render(nextState, keepDshUsage = false) {
  if (!nextState?.settings) return;
  const usage = state?.dshUsage;
  if (keepDshUsage && (usage?.updatedAt || usage?.warning) && nextState.dshUsage) {
    const { pricingTier } = nextState.dshUsage;
    nextState = { ...nextState, dshUsage: { ...usage, pricingTier } };
  }
  state = nextState;
  dshPricingDay = beijingDay.format(new Date(state.serverTime));

  const { globalConfig, quota, codexHome, availability } = state;
  const codexMissing = availability?.codex?.installed === false;
  const dshMissing = availability?.dsh?.installed === false;
  $('codexMissingNotice').classList.toggle('show', codexMissing);
  $('dshMissingNotice').classList.toggle('show', dshMissing);
  if (!userPickedAgentTab && codexMissing && availability?.dsh?.installed === true) {
    selectAgentTab($('dshTab'));
  }

  const enabled = state.enabled !== false;
  $('masterToggle').setAttribute('aria-checked', String(enabled));
  $('masterSwitchTrack').classList.toggle('on', enabled);
  $('masterToggleText').textContent = enabled ? '已开启' : '已停用';
  renderAgentStatus($('statusDot'), enabled);
  $('disabledNotice').classList.toggle('show', !enabled);

  const planBadge = $('planBadge');
  if (quota?.planType) {
    planBadge.textContent = quota.planType;
    planBadge.style.display = 'inline-flex';
  } else {
    planBadge.style.display = 'none';
  }
  $('sourceBadge').textContent = quota?.source === 'live-rpc' ? '实时 RPC' : '本地会话';
  $('updatedLabel').textContent = formatUpdatedAt(quota?.updatedAt);

  const warningMsg = state.error || state.catalogWarning || quota?.warning || '';
  const warnBox = $('warningNotice');
  if (warningMsg) {
    $('warningText').textContent = warningMsg;
    warnBox.classList.add('show');
  } else {
    warnBox.classList.remove('show');
  }

  if (!bannerDrag && !savingBannerPosition && !replacingBanner) {
    renderBanner(state.bannerDataUrl, state.bannerPosition);
  }

  renderQuotaWindow('fiveHour', quota?.fiveHour, true);
  renderQuotaWindow('weekly', quota?.weekly, false);

  renderCodexModels();
  renderTimeout($('timeoutSelect'), state.timeoutSec || 300);
  renderTimeout($('maxTotalTimeoutSelect'), state.maxTotalTimeoutSec ?? 1800);
  renderEfforts();
  renderFastSpeed();

  const canSyncGlobal = (state.provider || 'openai') === 'openai' && state.model && state.model !== 'auto';
  const inSync = Boolean(globalConfig?.inSync);
  $('syncStatusBadge').textContent = !canSyncGlobal ? '仅具体 ChatGPT 模型可同步' : (inSync ? '与全局一致' : '独立于全局');
  $('syncStatusBadge').style.color = inSync ? 'var(--jade-600)' : 'var(--plum-700)';
  $('syncStatusBadge').style.background = inSync ? 'var(--jade-100)' : 'var(--plum-100)';
  $('btnSyncGlobal').disabled = busy || !canSyncGlobal;

  if (globalConfig?.exists) {
    $('globalConfigSummary').textContent =
      `全局 ${globalConfig.path}：${globalConfig.model || '未指定'} · ${globalConfig.reasoningEffort || '未指定'}` +
      (globalConfig.serviceTier !== null ? ` · ${globalConfig.fastMode ? '⚡ 极速' : '标准速度'}` : '');
  } else {
    $('globalConfigSummary').textContent = `未找到全局 config.toml（${globalConfig?.path || '~/.codex/config.toml'}）`;
  }

  $('codexHomeLabel').textContent = `Codex 目录：${codexHome || '~/.codex'} · MCP 白名单 + 互斥锁 + 结构化回执`;
  renderDsh();
  updateMonitorTabBadge(state.activeRunCount ?? monitorSnapshot.activeCount ?? 0);
  if ((state.activeRunCount ?? 0) > 0) {
    startMonitorPolling();
    void fetchMonitorRuns();
  }
}

const MONITOR_STATUS_LABELS = {
  running: '运行中',
  cancelling: '中止中…',
  reported_done: '已完成',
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

function updateMonitorTabBadge(activeCount) {
  const badge = $('monitorCountBadge');
  const dot = $('monitorStatusDot');
  const active = Number(activeCount) > 0;
  badge.hidden = !active;
  badge.textContent = String(activeCount || 0);
  dot.classList.toggle('off', !active);
  dot.classList.toggle('pulse', active);
}

function renderDiffLines(diffText) {
  const box = $('monitorDiffBox');
  if (!diffText) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = !diffExpanded;
  if (!diffExpanded) return;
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
  updateMonitorTabBadge(activeCount);
  if (activeCount > 0) startMonitorPolling();
  else stopMonitorPolling();

  const current = runs.find((item) => item.runId === selectedRunId) || runs[0] || null;
  selectedRunId = current ? current.runId : null;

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
    modelBadge.hidden = effortBadge.hidden = fastBadge.hidden = true;
    $('monitorElapsed').textContent = '--';
    cancelBtn.hidden = true;
    $('monitorTaskPreview').textContent = '当前暂无派单记录。通过 /codex-delegate 或「给 Codex 派活」发起任务后，这里会实时展示进度、命令流与 Diff。';
    progressBar.style.width = '0%';
    progressBar.className = 'progress-fill monitor-progress-fill';
    $('monitorProgressText').textContent = '0%';
    $('monitorWorkspace').textContent = '—';
    $('monitorSyncHint').textContent = '空闲零轮询';
    $('monitorTokenGrid').hidden = true;
    $('monitorCmdCount').textContent = '0 条';
    $('monitorCommandList').innerHTML = '<div class="monitor-empty">暂无命令执行记录</div>';
    $('monitorFileCount').textContent = '0 个文件';
    $('btnToggleDiff').hidden = true;
    $('monitorFileList').innerHTML = '<div class="monitor-empty">暂无文件变更记录</div>';
    renderDiffLines('');
    $('monitorSummarySection').hidden = true;
    $('monitorHistoryList').innerHTML = '<div class="monitor-empty">暂无历史派单</div>';
    return;
  }

  const isRunning = current.status === 'running' || current.status === 'cancelling';
  const execType = current.executor === 'dsh' ? 'dsh' : 'codex';
  execBadge.textContent = execType === 'dsh' ? 'DSH' : 'Codex';
  execBadge.className = `meta-pill monitor-exec-badge ${execType}`;
  statusBadge.textContent = MONITOR_STATUS_LABELS[current.status] || current.status;
  modelBadge.hidden = !current.model;
  modelBadge.textContent = current.provider ? `${current.provider}/${current.model}` : current.model;
  effortBadge.hidden = !current.reasoningEffort;
  effortBadge.textContent = current.reasoningEffort;
  fastBadge.hidden = !current.fastMode;
  $('monitorElapsed').textContent = formatElapsed(current.elapsedMs);

  cancelBtn.hidden = !isRunning;
  cancelBtn.disabled = current.status === 'cancelling' || cancellingRunId === current.runId;
  cancelBtn.textContent = current.status === 'cancelling' ? '中止中…' : '中止本单';

  $('monitorTaskPreview').textContent = current.taskPreview || '（未提供任务摘要）';
  const pct = Math.max(0, Math.min(100, Number(current.progress) || 0));
  progressBar.style.width = `${pct}%`;
  const failed = ['failed', 'timed_out', 'cancelled', 'rejected'].includes(current.status);
  progressBar.className = `progress-fill monitor-progress-fill ${execType}${isRunning ? ' running' : ''}${failed ? ' failed' : ''}`;
  $('monitorProgressText').textContent = `${pct}%`;
  $('monitorWorkspace').textContent = current.workspace || '—';
  $('monitorSyncHint').textContent = activeCount > 0 ? '实时同步中（1s）' : '已停止轮询';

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

  const histList = $('monitorHistoryList');
  histList.replaceChildren(...runs.map((item) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `monitor-history-item${item.runId === current.runId ? ' active' : ''}`;
    const title = document.createElement('span');
    title.className = 'monitor-history-title';
    const label = item.executor === 'dsh' ? 'DSH' : 'Codex';
    title.textContent = `[${label}] ${item.taskPreview || item.workspace}`;
    const status = document.createElement('span');
    status.className = 'meta-pill';
    status.textContent = `${MONITOR_STATUS_LABELS[item.status] || item.status} · ${formatElapsed(item.elapsedMs)}`;
    btn.append(title, status);
    btn.addEventListener('click', () => {
      selectedRunId = item.runId;
      diffExpanded = false;
      renderMonitor(monitorSnapshot);
    });
    return btn;
  }));
}

function startMonitorPolling() {
  if (monitorPollTimer) return;
  monitorPollTimer = setInterval(() => {
    void fetchMonitorRuns();
  }, 1000);
}

function stopMonitorPolling() {
  if (!monitorPollTimer) return;
  clearInterval(monitorPollTimer);
  monitorPollTimer = null;
}

async function fetchMonitorRuns() {
  try {
    const snapshot = await callTool('desk_get_runs', {});
    if (snapshot) renderMonitor(snapshot);
  } catch {
    // 轮询失败时保持当前画面，待下次刷新恢复。
  }
}

async function cancelActiveRun(runId) {
  if (!runId || cancellingRunId) return;
  cancellingRunId = runId;
  try {
    const res = await callTool('desk_cancel_run', { runId });
    if (res) renderMonitor(res);
    showToast('已发送中止指令');
  } catch (err) {
    showToast(`中止失败：${err.message}`);
  } finally {
    cancellingRunId = null;
  }
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const msg = res.structuredContent?.error || res.content?.map((c) => c.text).join(' ') || '操作失败';
    throw new Error(msg);
  }
  return res?.structuredContent;
}

function setBusy(nextBusy) {
  busy = nextBusy;
  for (const control of dshControls) control.disabled = busy || !state?.settings?.dsh;
  const effortDisabled = busy || dshEffortBar.classList.contains('is-disabled');
  for (const button of dshEffortBar.querySelectorAll('button')) button.disabled = effortDisabled;
  for (const button of $('effortBar').querySelectorAll('button')) button.disabled = busy;
  $('btnReloadLocal').disabled = busy;
  $('providerSelect').disabled = busy || !state;
  $('modelSelect').disabled = busy || !state;
  $('timeoutSelect').disabled = busy || !state;
  $('maxTotalTimeoutSelect').disabled = busy || !state;
  $('fastSpeedToggle').disabled = busy || !state || (state?.provider || 'openai') !== 'openai';
}

async function updateSettings(patch, toastMsg = '设置已保存') {
  if (busy) return;
  try {
    setBusy(true);
    const next = await callTool('desk_update_settings', patch);
    if (next) render(next, true);
    showToast(toastMsg);
  } catch (err) {
    if (state) render(state, true);
    showToast(`保存失败：${err.message}`);
  } finally {
    setBusy(false);
  }
}

async function refreshState({ refreshQuota = false, refreshDshBalance = false } = {}) {
  if (busy) return;
  const btn = $('btnRefreshLive');
  const icon = $(refreshDshBalance ? 'dshRefreshIcon' : 'refreshIcon');
  try {
    setBusy(true);
    btn.disabled = true;
    if (refreshQuota || refreshDshBalance) icon.classList.add('spin');
    const next = await callTool('desk_get_state', refreshDshBalance ? { refreshDshBalance } : { refreshQuota });
    if (next) render(next, refreshQuota);
    if (!next?.dshUsage?.warning || !refreshDshBalance) {
      showToast(refreshDshBalance ? 'DSH 余额已刷新' : refreshQuota ? '已完成余额刷新' : '已重新扫描本地记录');
    }
  } catch (err) {
    if (refreshDshBalance) renderDshWarning('暂时无法刷新 DeepSeek 余额，请稍后再试。');
    else showToast(`刷新失败：${err.message}`);
  } finally {
    setBusy(false);
    btn.disabled = false;
    icon.classList.remove('spin');
  }
}

async function compressBannerImage(file) {
  const source = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
  const img = new Image();
  img.src = source;
  try { await img.decode(); } catch { throw new Error('无法解析该图片格式'); }
  const { naturalWidth: width, naturalHeight: height } = img;
  const maxEdge = 1600;
  const preserveFormat = /^data:image\/(png|gif|webp);base64,/.test(source);
  if (preserveFormat && Math.max(width, height) <= maxEdge && file.size <= 2.5 * 1024 * 1024) {
    return source;
  }
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  if (preserveFormat) {
    const webp = canvas.toDataURL('image/webp', 0.86);
    if (webp.startsWith('data:image/webp;')) return webp;
  }
  return canvas.toDataURL('image/jpeg', 0.86);
}

async function changeBannerImage(file) {
  if (replacingBanner || savingBannerPosition || bannerDrag) return;
  replacingBanner = true;
  updateBannerControls();
  try {
    const dataUrl = file ? await compressBannerImage(file) : null;
    const result = await callTool('desk_set_banner', { dataUrl });
    renderBanner(result.bannerDataUrl, result.bannerPosition);
    resetBannerHint();
    showToast(file ? '顶部横幅已更新' : '已恢复默认横幅');
  } catch (err) {
    showToast(`横幅保存失败：${err.message}`);
  } finally {
    replacingBanner = false;
    updateBannerControls();
  }
}

function zoomBanner(step) {
  const scale = roundBannerValue(Math.max(1, Math.min(MAX_BANNER_SCALE, bannerPosition.scale + step)));
  setBannerComposition({ ...bannerPosition, scale });
}

function resetBannerComposition() {
  if (!bannerDrag && !replacingBanner && bannerImg.getAttribute('src')) {
    setBannerComposition(defaultBannerPosition());
  }
}

function setTheme(name = 'fuling') {
  document.documentElement.dataset.theme = name;
  document.documentElement.style.colorScheme = name === 'ink' ? 'dark' : 'light';
  document.querySelectorAll('.theme-pill').forEach((btn) => {
    const active = btn.dataset.themeChoice === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function syncHostTheme(ctx) {
  if (ctx?.theme && !userPickedTheme) setTheme(ctx.theme === 'dark' ? 'ink' : 'fuling');
}

// 绑定控制台交互事件。
agentTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => {
    userPickedAgentTab = true;
    selectAgentTab(tab);
    if (tab === $('monitorTab')) void fetchMonitorRuns();
  });
  tab.addEventListener('keydown', (event) => {
    let target;
    const len = agentTabs.length;
    if (event.key === 'Home') target = agentTabs[0];
    else if (event.key === 'End') target = agentTabs.at(-1);
    else if (event.key === 'ArrowLeft') target = agentTabs[(index - 1 + len) % len];
    else if (event.key === 'ArrowRight') target = agentTabs[(index + 1) % len];
    else return;
    event.preventDefault();
    userPickedAgentTab = true;
    selectAgentTab(target);
    target.focus();
    if (target === $('monitorTab')) void fetchMonitorRuns();
  });
});

$('btnCancelRun').addEventListener('click', () => {
  if (selectedRunId) void cancelActiveRun(selectedRunId);
});

$('btnToggleDiff').addEventListener('click', () => {
  diffExpanded = !diffExpanded;
  renderMonitor(monitorSnapshot);
});

$('btnRefreshRuns').addEventListener('click', () => {
  void fetchMonitorRuns();
});

$('masterToggle').addEventListener('click', () => {
  if (!state) return;
  const nextEnabled = !(state.enabled !== false);
  updateSettings({ enabled: nextEnabled }, nextEnabled ? 'Codex 派活已开启' : 'Codex 派活已停用');
});

$('providerSelect').addEventListener('change', async ({ target }) => {
  const provider = target.value;
  if (provider === 'magpie' && !state?.catalogs?.magpie?.length) {
    try {
      const fresh = await callTool('desk_get_state', { refreshMagpie: true });
      if (fresh) render(fresh);
    } catch (error) {
      showToast(error.message);
      renderCodexModels();
      return;
    }
  }
  const entries = getCurrentCatalogEntries(provider).filter((x) => x.available !== false);
  const model = provider === 'openai' ? 'auto' : (entries[0]?.id || '');
  if (!model) {
    showToast('当前 Magpie 目录暂无可用模型');
    renderCodexModels();
    return;
  }
  updateSettings({ provider, model }, `已切换提供方：${provider === 'openai' ? 'ChatGPT 账号' : 'Magpie'}`);
});

$('modelSelect').addEventListener('change', ({ target }) => {
  const model = target.value;
  if (!model) return;
  updateSettings({ provider: state.provider, model }, `已切换模型：${model}`);
});

$('timeoutSelect').addEventListener('change', ({ target }) => {
  const timeoutSec = Number(target.value);
  updateSettings({ timeoutSec }, `无输出静默超时已设为 ${timeoutSec} 秒`);
});

$('maxTotalTimeoutSelect').addEventListener('change', ({ target }) => {
  const maxTotalTimeoutSec = Number(target.value);
  updateSettings({ maxTotalTimeoutSec }, '总时长兜底已保存');
});

$('fastSpeedToggle').addEventListener('click', () => {
  if (!state || (state.provider || 'openai') !== 'openai') return;
  const fastMode = !state.fastMode;
  updateSettings({ fastMode }, fastMode ? '已开启极速推理模式' : '已恢复标准速度');
});

$('dshToggle').addEventListener('click', () => {
  const enabled = !state.settings.dsh.enabled;
  updateSettings({ dsh: { enabled } }, enabled ? 'DSH 子代理已开启' : 'DSH 子代理已停用');
});

$('dshProviderSelect').addEventListener('change', ({ target }) => {
  const provider = target.value;
  const entry = state.dshCatalog?.providers.find(({ id }) => id === provider);
  if (!entry?.models.length) return;
  const currentModel = state.settings.dsh.model;
  const model = entry.models.find(({ id }) => id === currentModel)?.id || entry.models[0].id;
  renderDshModels(entry.models, model);
  updateSettings({ dsh: { provider, model, ...dshEffortPatch(entry, model) } },
    `已切换至 ${entry.displayName || provider} · ${model}`);
});

$('dshModelSelect').addEventListener('change', ({ target }) => {
  const model = target.value;
  const provider = state.settings.dsh.provider;
  const entry = state.dshCatalog?.providers.find(({ id }) => id === provider);
  updateSettings({ dsh: { model, ...dshEffortPatch(entry || { id: provider }, model) } }, `DSH 模型已设为 ${model}`);
});

$('dshTimeoutSelect').addEventListener('change', ({ target }) => {
  const timeoutSec = Number(target.value);
  updateSettings({ dsh: { timeoutSec } }, `DSH 无输出静默超时已设为 ${timeoutSec} 秒`);
});

$('dshMaxTotalTimeoutSelect').addEventListener('change', ({ target }) => {
  const maxTotalTimeoutSec = Number(target.value);
  updateSettings({ dsh: { maxTotalTimeoutSec } }, 'DSH 总时长兜底已保存');
});

for (const button of dshModeButtons) {
  button.addEventListener('click', () => {
    const mode = button.dataset.dshMode;
    if (mode !== state.settings.dsh.mode) {
      updateSettings({ dsh: { mode } }, `DSH 权限模式已设为 ${mode}`);
    }
  });
}

$('btnRefreshLive').addEventListener('click', () => refreshState({ refreshQuota: true }));
$('btnRefreshDsh').addEventListener('click', () => refreshState({ refreshDshBalance: true }));
$('btnReloadLocal').addEventListener('click', () => refreshState());

$('btnSyncGlobal').addEventListener('click', async () => {
  if (busy) return;
  const btn = $('btnSyncGlobal');
  try {
    setBusy(true);
    btn.disabled = true;
    const next = await callTool('desk_sync_global_config', {});
    if (next) render(next, true);
    showToast('已备份并同步到全局 config.toml');
  } catch (err) {
    showToast(`同步失败：${err.message}`);
  } finally {
    setBusy(false);
    btn.disabled = false;
  }
});

$('btnUploadBanner').addEventListener('click', () => $('bannerFileInput').click());
$('bannerFileInput').addEventListener('change', ({ target }) => {
  const file = target.files?.[0];
  target.value = '';
  if (file) void changeBannerImage(file);
});
$('btnResetBanner').addEventListener('click', () => changeBannerImage(null));
$('btnResetBannerPos').addEventListener('click', resetBannerComposition);
$('btnBannerZoomOut').addEventListener('click', () => zoomBanner(-BANNER_ZOOM_STEP));
$('btnBannerZoomIn').addEventListener('click', () => zoomBanner(BANNER_ZOOM_STEP));
bannerWrap.addEventListener('pointerdown', startBannerDrag);
bannerWrap.addEventListener('pointermove', moveBannerDrag);
bannerWrap.addEventListener('pointerup', endBannerDrag);
bannerWrap.addEventListener('pointercancel', endBannerDrag);
bannerWrap.addEventListener('lostpointercapture', endBannerDrag);
bannerWrap.addEventListener('dblclick', (event) => {
  if (!event.target.closest('.hero-art-actions')) resetBannerComposition();
});

document.querySelectorAll('.theme-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    userPickedTheme = true;
    setTheme(btn.dataset.themeChoice);
  });
});

app.ontoolresult = (result) => {
  if (result?.structuredContent?.settings) {
    render(result.structuredContent);
  }
};

app.onhostcontextchanged = syncHostTheme;

async function init() {
  setTheme();
  renderBanner(null);
  try {
    await app.connect();
    syncHostTheme(app.getHostContext());
    if (!state) {
      const fresh = await callTool('desk_get_state', { refreshQuota: false });
      if (fresh) render(fresh, true);
    }
    void fetchMonitorRuns();
  } catch (err) {
    $('updatedLabel').textContent = `连接等待中：${err.message}`;
  }

  countdownTimer = setInterval(() => {
    if (state?.quota) {
      renderQuotaWindow('fiveHour', state.quota.fiveHour, true);
      renderQuotaWindow('weekly', state.quota.weekly, false);
    }
    void tickDshPricing();
  }, 30000);
}

init();
