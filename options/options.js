import {
  TARGET_LANGUAGES,
  ASR_LANGUAGES,
  ASR_MODELS,
  TRANSLATE_PRESETS,
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_USER_PROMPT,
  DEFAULT_DANMAKU_SYSTEM_PROMPT,
  DEFAULT_DANMAKU_USER_PROMPT,
  getDashScopeBaseUrl,
  getDefaultDanmakuStaticText,
  getDanmakuStaticDictForLang,
  mergeDanmakuStaticDictText,
  getEffectiveDanmakuTranslateConfig,
  mergeSettings
} from '../shared/config-esm.js';
import { credentialOrigins, endpointOrigin } from '../shared/settings-patch.js';
import {
  applyRulesBackupToSettings,
  createRulesBackup,
  parseRulesBackup
} from '../shared/backup.js';

let settings = mergeSettings({});
let formBaseline;
let boundOrigins;
let toastTimer = null;
let editingDmDictLang = 'ko';
let dmDictDirty = false;
let activeTranslatePreset = 'dashscope_cn';
let activeDashscopeRegion = 'cn';
let activeDanmakuProvider = 'follow';

function $(id) {
  return document.getElementById(id);
}

function showToast(msg, isError = false) {
  const el = $('saveToast');
  el.textContent = msg;
  el.style.color = isError ? '#f87171' : '#34d399';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.textContent = '';
  }, 2600);
}

function populateStaticOptions() {
  const asrModelList = $('asrModelList');
  asrModelList.innerHTML = '';
  for (const m of ASR_MODELS) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.label = m.name;
    asrModelList.appendChild(opt);
  }

  const asrLangEl = $('asrLanguage');
  asrLangEl.innerHTML = '';
  for (const l of ASR_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = l.code;
    opt.textContent = l.name;
    asrLangEl.appendChild(opt);
  }

  const presetEl = $('translatePreset');
  presetEl.innerHTML = '';
  for (const [key, info] of Object.entries(TRANSLATE_PRESETS)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = info.name;
    presetEl.appendChild(opt);
  }

  const targetLangEl = $('targetLanguage');
  targetLangEl.innerHTML = '';
  for (const l of TARGET_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = l.code;
    opt.textContent = l.name;
    targetLangEl.appendChild(opt);
  }

  const dmDictLangEl = $('danmakuDictLangSelect');
  if (dmDictLangEl) {
    dmDictLangEl.innerHTML = '';
    for (const l of TARGET_LANGUAGES) {
      const opt = document.createElement('option');
      opt.value = l.code;
      opt.textContent = l.name;
      dmDictLangEl.appendChild(opt);
    }
  }
}

function updateDanmakuEffectiveHint() {
  const hint = $('danmakuEffectiveHint');
  if (!hint) return;
  const cfg = getEffectiveDanmakuTranslateConfig({
    dashscopeApiKey: $('dashscopeApiKey').value.trim(),
    translatePreset: $('translatePreset').value,
    translateReuseDashscopeKey: $('translateReuseDashscopeKey').checked,
    translateApiKey: $('translateApiKey').value.trim(),
    translateBaseUrl: $('translateBaseUrl').value.trim(),
    translateModel: $('translateModel').value.trim(),
    translateReasoningEffort: $('translateReasoningEffort').value,
    danmakuProvider: $('danmakuProvider').value || 'follow',
    danmakuCustomBaseUrl: $('danmakuCustomBaseUrl').value.trim(),
    danmakuCustomApiKey: $('danmakuCustomApiKey').value.trim(),
    danmakuCustomModel: $('danmakuCustomModel').value.trim()
  });
  const host = cfg.baseUrl ? cfg.baseUrl.replace(/^https?:\/\//i, '').split('/')[0] : '未配置地址';
  const model = cfg.model || '未填模型';
  hint.textContent = `当前实际生效：${model} @ ${host}`;
}

function syncConditionalVisibility() {
  $('dashscopeCustomUrlWrap').classList.toggle('hidden', $('dashscopeRegion').value !== 'custom');
  $('translateKeyWrap').classList.toggle('hidden', $('translateReuseDashscopeKey').checked);
  $('customLangWrap').classList.toggle('hidden', $('targetLanguage').value !== 'custom');
  $('subtitleDisableThinking').disabled = Boolean($('translateReasoningEffort').value);
  $('legacyBatchHint').classList.toggle('hidden', Number($('batchSize').value) !== 20);
  $('preferOfficialSubtitles').disabled = !$('allowAsrFallback').checked;
  $('autoStartWhenNoSubtitle').disabled = !$('allowAsrFallback').checked;
  const dmProv = $('danmakuProvider') ? $('danmakuProvider').value : 'follow';
  if ($('danmakuCustomUrlWrap')) $('danmakuCustomUrlWrap').classList.toggle('hidden', dmProv !== 'custom');
  if ($('danmakuCustomKeyWrap')) $('danmakuCustomKeyWrap').classList.toggle('hidden', dmProv !== 'custom');
  const warnEl = $('geminiThinkingWarn');
  if (warnEl) {
    const model = ($('translateModel').value || '').toLowerCase();
    const effort = $('translateReasoningEffort').value || '';
    warnEl.classList.toggle('hidden', !(model.includes('gemini-4') && !effort));
  }
  updateDanmakuEffectiveHint();
}

function fillFormFromSettings() {
  $('dashscopeApiKey').value = settings.dashscopeApiKey || '';
  $('dashscopeRegion').value = settings.dashscopeRegion || 'cn';
  activeDashscopeRegion = $('dashscopeRegion').value || 'cn';
  $('dashscopeCustomBaseUrl').value = settings.dashscopeCustomBaseUrl ?? DEFAULT_SETTINGS.dashscopeCustomBaseUrl;
  $('asrModel').value = settings.asrModel || 'qwen-audio-3.1-asr-flash-filetrans';
  $('asrLanguage').value = settings.asrLanguage || 'zh';
  $('asrEnableWords').checked = settings.asrEnableWords !== false;
  $('asrEnableItn').checked = Boolean(settings.asrEnableItn);
  $('asrExtraParamsJson').value = settings.asrExtraParamsJson || '';

  $('translatePreset').value = settings.translatePreset || 'dashscope_cn';
  activeTranslatePreset = $('translatePreset').value || 'dashscope_cn';
  $('translateReuseDashscopeKey').checked = Boolean(settings.translateReuseDashscopeKey);
  $('translateApiKey').value = settings.translateApiKey || '';
  $('translateBaseUrl').value = settings.translateBaseUrl || '';
  $('translateModel').value = settings.translateModel || 'qwen-plus';
  $('translateTemperature').value = settings.translateTemperature ?? 0.3;
  $('translateReasoningEffort').value = settings.translateReasoningEffort || '';
  $('subtitleDisableThinking').checked = settings.subtitleDisableThinking !== false;

  $('danmakuEnabled').checked = Boolean(settings.danmakuEnabled);
  $('danmakuUseStaticDict').checked = settings.danmakuUseStaticDict !== false;
  $('danmakuDisplayMode').value = settings.danmakuDisplayMode || 'both';
  $('danmakuMaxPerSec').value = settings.danmakuMaxPerSec ?? 1.5;
  $('danmakuMinWeight').value = settings.danmakuMinWeight ?? 1;
  $('danmakuBatchSize').value = Math.max(10, Math.min(120, Number(settings.danmakuBatchSize) || DEFAULT_SETTINGS.danmakuBatchSize));
  $('danmakuProvider').value = settings.danmakuProvider || 'follow';
  activeDanmakuProvider = $('danmakuProvider').value || 'follow';
  $('danmakuCustomBaseUrl').value = settings.danmakuCustomBaseUrl || '';
  $('danmakuCustomApiKey').value = settings.danmakuCustomApiKey || '';
  $('danmakuCustomModel').value = settings.danmakuCustomModel || '';
  editingDmDictLang = settings.targetLanguage || 'ko';
  if ($('danmakuDictLangSelect')) {
    $('danmakuDictLangSelect').value = editingDmDictLang;
  }
  $('danmakuStaticDictText').value = getDanmakuStaticDictForLang(settings, editingDmDictLang);
  setDmDictDirty(false);
  updateDanmakuDictCount();
  $('danmakuSystemPrompt').value = settings.danmakuSystemPrompt || DEFAULT_DANMAKU_SYSTEM_PROMPT;
  $('danmakuUserPrompt').value = settings.danmakuUserPrompt || DEFAULT_DANMAKU_USER_PROMPT;

  $('targetLanguage').value = settings.targetLanguage || 'ko';
  $('customTargetLanguage').value = settings.customTargetLanguage || '';
  // Older releases accepted 100 in the form but capped requests at 80.
  $('batchSize').value = Math.max(5, Math.min(80, Number(settings.batchSize) || DEFAULT_SETTINGS.batchSize));
  $('contextLines').value = settings.contextLines ?? DEFAULT_SETTINGS.contextLines;
  $('translateConcurrency').value = settings.translateConcurrency || 2;
  $('onlyMatchedGlossary').checked = settings.onlyMatchedGlossary !== false;
  $('systemPrompt').value = settings.systemPrompt || DEFAULT_SYSTEM_PROMPT;
  $('userPrompt').value = settings.userPrompt || DEFAULT_USER_PROMPT;

  $('preferOfficialSubtitles').checked = settings.preferOfficialSubtitles !== false;
  $('useBilibiliAiSubtitles').checked = settings.useBilibiliAiSubtitles !== false;
  $('allowAsrFallback').checked = settings.allowAsrFallback !== false;
  $('firstSliceSeconds').value = settings.firstSliceSeconds || 75;
  $('sliceSeconds').value = settings.sliceSeconds || 150;
  $('prefetchLeadSeconds').value = settings.prefetchLeadSeconds ?? DEFAULT_SETTINGS.prefetchLeadSeconds;
  $('sliceOverlapSeconds').value = settings.sliceOverlapSeconds ?? 2.5;
  $('maxSentenceChars').value = settings.maxSentenceChars || 34;
  $('autoStartWhenNoSubtitle').checked = Boolean(settings.autoStartWhenNoSubtitle);

  $('displayMode').value = settings.displayMode || 'bilingual_trans_top';
  $('monthlyBudgetUsd').value = settings.monthlyBudgetUsd ?? 10;
  $('enforceBudgetLimit').checked = settings.enforceBudgetLimit !== false;
  $('asrUsdPerHour').value = settings.asrUsdPerHour ?? '';
  $('asrMonthlyMinutesLimit').value = settings.asrMonthlyMinutesLimit ?? 0;
  $('customPriceInputPerM').value = settings.customPriceInputPerM ?? '';
  $('customPriceOutputPerM').value = settings.customPriceOutputPerM ?? '';
  $('fontSizeTrans').value = settings.fontSizeTrans || 24;
  $('fontSizeOrig').value = settings.fontSizeOrig || 17;
  $('colorTrans').value = settings.colorTrans || '#FFFFFF';
  $('colorOrig').value = settings.colorOrig || '#E5E7EB';
  $('bgOpacity').value = settings.bgOpacity ?? 0.62;
  $('bottomOffsetPercent').value = settings.bottomOffsetPercent ?? 8;

  syncConditionalVisibility();
  renderGlossaryTable();
  updateStylePreview();
}

function setDmDictDirty(dirty, customText) {
  dmDictDirty = Boolean(dirty);
  const badge = $('dmDictSaveBadge');
  if (!badge) return;
  badge.classList.toggle('dirty', dmDictDirty);
  badge.classList.toggle('saved', !dmDictDirty);
  badge.textContent = customText || (dmDictDirty ? '● 有未保存修改' : '✓ 已保存');
}

function syncCurrentDmDictToMemory() {
  if (!settings.danmakuStaticDictByLang || typeof settings.danmakuStaticDictByLang !== 'object') {
    settings.danmakuStaticDictByLang = {};
  }
  settings.danmakuStaticDictByLang[editingDmDictLang] = $('danmakuStaticDictText').value;
}

function isDefaultTranslatePresetState(presetKey, state) {
  const preset = TRANSLATE_PRESETS[presetKey];
  if (!preset) return false;
  return (
    state.baseUrl === (preset.baseUrl || '') &&
    state.model === (preset.defaultModel || '') &&
    state.apiKey === '' &&
    state.reasoningEffort === (preset.defaultReasoningEffort || '') &&
    state.reuseDashscopeKey === Boolean(preset.reuseDashscopeKey)
  );
}

function saveTranslateProfileFromForm(presetKey) {
  if (!presetKey) return;
  if (!settings.translatePresetProfiles || typeof settings.translatePresetProfiles !== 'object') {
    settings.translatePresetProfiles = {};
  }
  const baseUrl = $('translateBaseUrl').value.trim();
  const model = $('translateModel').value.trim();
  const apiKey = $('translateApiKey').value.trim();
  const reuseDashscopeKey = $('translateReuseDashscopeKey').checked;
  const reasoningEffort = $('translateReasoningEffort').value;
  const nextProf = {
    baseUrl,
    model,
    apiKey: endpointOrigin(baseUrl) ? apiKey : '',
    reuseDashscopeKey,
    reasoningEffort
  };
  const isEmpty = !baseUrl && !model && !apiKey && !reasoningEffort && !reuseDashscopeKey;
  if (isEmpty || (!settings.translatePresetProfiles[presetKey] && isDefaultTranslatePresetState(presetKey, nextProf))) {
    if (isEmpty) delete settings.translatePresetProfiles[presetKey];
    return;
  }
  settings.translatePresetProfiles[presetKey] = nextProf;
}

function saveDashscopeRegionProfileFromForm(regionKey) {
  if (!regionKey) return;
  if (!settings.dashscopeRegionProfiles || typeof settings.dashscopeRegionProfiles !== 'object') {
    settings.dashscopeRegionProfiles = {};
  }
  const customBaseUrl = $('dashscopeCustomBaseUrl').value.trim();
  const apiKey = $('dashscopeApiKey').value.trim();
  const asrModel = $('asrModel').value.trim();
  const url = regionKey === 'custom'
    ? customBaseUrl
    : getDashScopeBaseUrl({ dashscopeRegion: regionKey });
  if (!apiKey && (regionKey !== 'custom' || !customBaseUrl)) return;
  settings.dashscopeRegionProfiles[regionKey] = {
    apiKey: endpointOrigin(url) ? apiKey : '',
    customBaseUrl: regionKey === 'custom' ? customBaseUrl : '',
    asrModel
  };
}

function saveDanmakuProviderProfileFromForm(providerKey) {
  if (!providerKey) return;
  if (!settings.danmakuProviderProfiles || typeof settings.danmakuProviderProfiles !== 'object') {
    settings.danmakuProviderProfiles = {};
  }
  const customModel = $('danmakuCustomModel').value.trim();
  const customBaseUrl = $('danmakuCustomBaseUrl').value.trim();
  const customApiKey = $('danmakuCustomApiKey').value.trim();
  if (!customModel && (providerKey !== 'custom' || (!customBaseUrl && !customApiKey))) return;
  settings.danmakuProviderProfiles[providerKey] = {
    customModel,
    customBaseUrl: providerKey === 'custom' ? customBaseUrl : '',
    customApiKey: providerKey === 'custom' && endpointOrigin(customBaseUrl) ? customApiKey : ''
  };
}

function syncActiveProviderProfilesToMemory() {
  saveTranslateProfileFromForm($('translatePreset').value || activeTranslatePreset);
  saveDashscopeRegionProfileFromForm($('dashscopeRegion').value || activeDashscopeRegion);
  saveDanmakuProviderProfileFromForm($('danmakuProvider').value || activeDanmakuProvider);
}

function syncCredentialOrigins() {
  const next = credentialOrigins({
    dashscopeRegion: $('dashscopeRegion').value,
    dashscopeCustomBaseUrl: $('dashscopeCustomBaseUrl').value.trim(),
    translatePreset: $('translatePreset').value,
    translateBaseUrl: $('translateBaseUrl').value.trim(),
    danmakuCustomBaseUrl: $('danmakuCustomBaseUrl').value.trim()
  });
  for (const key of Object.keys(next)) {
    if (next[key] !== boundOrigins[key]) $(key).value = '';
  }
  const reuse = $('translateReuseDashscopeKey');
  const sameOrigin = next.dashscopeApiKey && next.dashscopeApiKey === next.translateApiKey;
  if (!sameOrigin) reuse.checked = false;
  reuse.disabled = !sameOrigin;
  boundOrigins = next;
}

function collectSettingsFromForm() {
  syncCredentialOrigins();
  syncCurrentDmDictToMemory();
  syncActiveProviderProfilesToMemory();
  const targetLang = $('targetLanguage').value || 'ko';
  return mergeSettings({
    ...settings,
    dashscopeApiKey: $('dashscopeApiKey').value.trim(),
    dashscopeRegion: $('dashscopeRegion').value,
    dashscopeCustomBaseUrl: $('dashscopeCustomBaseUrl').value.trim(),
    dashscopeRegionProfiles: settings.dashscopeRegionProfiles || {},
    asrModel: $('asrModel').value.trim() || 'qwen-audio-3.1-asr-flash-filetrans',
    asrLanguage: $('asrLanguage').value,
    asrEnableWords: $('asrEnableWords').checked,
    asrEnableItn: $('asrEnableItn').checked,
    asrExtraParamsJson: $('asrExtraParamsJson').value.trim(),

    translatePreset: $('translatePreset').value,
    translateReuseDashscopeKey: $('translateReuseDashscopeKey').checked,
    translateApiKey: $('translateApiKey').value.trim(),
    translateBaseUrl: $('translateBaseUrl').value.trim(),
    translateModel: $('translateModel').value.trim(),
    translateTemperature: Number($('translateTemperature').value),
    translateReasoningEffort: $('translateReasoningEffort').value,
    subtitleDisableThinking: $('subtitleDisableThinking').checked,
    translatePresetProfiles: settings.translatePresetProfiles || {},

    danmakuEnabled: $('danmakuEnabled').checked,
    danmakuUseStaticDict: $('danmakuUseStaticDict').checked,
    danmakuDisplayMode: $('danmakuDisplayMode').value,
    danmakuMaxPerSec: Number($('danmakuMaxPerSec').value) || 1.5,
    danmakuMinWeight: Number($('danmakuMinWeight').value) || 1,
    danmakuBatchSize: Number($('danmakuBatchSize').value) || 80,
    danmakuProvider: $('danmakuProvider').value || 'follow',
    danmakuCustomBaseUrl: $('danmakuCustomBaseUrl').value.trim(),
    danmakuCustomApiKey: $('danmakuCustomApiKey').value.trim(),
    danmakuCustomModel: $('danmakuCustomModel').value.trim(),
    danmakuProviderProfiles: settings.danmakuProviderProfiles || {},
    danmakuSystemPrompt: $('danmakuSystemPrompt').value,
    danmakuUserPrompt: $('danmakuUserPrompt').value,

    targetLanguage: targetLang,
    customTargetLanguage: $('customTargetLanguage').value.trim(),
    batchSize: Number($('batchSize').value) || DEFAULT_SETTINGS.batchSize,
    contextLines: Number($('contextLines').value) || 0,
    translateConcurrency: Number($('translateConcurrency').value) || 2,
    onlyMatchedGlossary: $('onlyMatchedGlossary').checked,
    systemPrompt: $('systemPrompt').value,
    userPrompt: $('userPrompt').value,

    glossary: settings.glossary || [],

    preferOfficialSubtitles: $('preferOfficialSubtitles').checked,
    useBilibiliAiSubtitles: $('useBilibiliAiSubtitles').checked,
    allowAsrFallback: $('allowAsrFallback').checked,
    firstSliceSeconds: Number($('firstSliceSeconds').value) || 75,
    sliceSeconds: Number($('sliceSeconds').value) || 150,
    prefetchLeadSeconds: Number($('prefetchLeadSeconds').value),
    sliceOverlapSeconds: Number($('sliceOverlapSeconds').value) || 0,
    maxSentenceChars: Number($('maxSentenceChars').value) || 34,
    autoStartWhenNoSubtitle: $('autoStartWhenNoSubtitle').checked,

    displayMode: $('displayMode').value,
    monthlyBudgetUsd: Number($('monthlyBudgetUsd').value) || 10,
    enforceBudgetLimit: $('enforceBudgetLimit').checked,
    asrUsdPerHour: $('asrUsdPerHour').value.trim(),
    asrMonthlyMinutesLimit: Number($('asrMonthlyMinutesLimit').value),
    customPriceInputPerM: $('customPriceInputPerM').value.trim(),
    customPriceOutputPerM: $('customPriceOutputPerM').value.trim(),
    fontSizeTrans: Number($('fontSizeTrans').value) || 24,
    fontSizeOrig: Number($('fontSizeOrig').value) || 17,
    colorTrans: $('colorTrans').value || '#FFFFFF',
    colorOrig: $('colorOrig').value || '#E5E7EB',
    bgOpacity: Number($('bgOpacity').value),
    bottomOffsetPercent: Number($('bottomOffsetPercent').value) || 8
  });
}

// Compare against the values rendered by this page, not a newer storage
// snapshot. A popup or player may have changed other settings in the meantime.
function changedFields(form) {
  const patch = {};
  for (const [key, value] of Object.entries(form)) {
    if (key === 'danmakuStaticDictText') continue; // Derived from the language map.
    if (key === 'danmakuStaticDictByLang') {
      const edits = Object.entries(value).filter(([lang, text]) =>
        (formBaseline[key][lang] ?? getDefaultDanmakuStaticText(lang)) !== text);
      if (edits.length) patch[key] = Object.fromEntries(edits);
    } else if (['translatePresetProfiles', 'dashscopeRegionProfiles', 'danmakuProviderProfiles'].includes(key)) {
      const baseMap = formBaseline[key] || {};
      const edits = Object.entries(value || {}).filter(
        ([k, v]) => JSON.stringify(baseMap[k]) !== JSON.stringify(v)
      );
      if (edits.length) patch[key] = Object.fromEntries(edits);
    } else if (JSON.stringify(value) !== JSON.stringify(formBaseline[key])) {
      patch[key] = value;
    }
  }
  return patch;
}

async function saveAllSettings(customSuccessMsg) {
  // These controls live in separate tabs, outside a native form. Show the
  // offending panel before asking Chrome to display its validation message.
  const quotaFields = document.querySelectorAll(
    '#batchSize, #contextLines, #danmakuBatchSize, #prefetchLeadSeconds, #sliceOverlapSeconds, #tab-billing input[type=number]'
  );
  for (const field of quotaFields) {
    if (!field.checkValidity()) {
      const tab = field.closest('.tab-panel').id.slice(4);
      document.querySelector(`.nav-item[data-tab="${tab}"]`).click();
      field.reportValidity();
      return false;
    }
  }
  const extraJson = $('asrExtraParamsJson').value.trim();
  if (extraJson) {
    try {
      const parsed = JSON.parse(extraJson);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        showToast('附加 ASR JSON 必须是对象格式', true);
        return false;
      }
    } catch {
      showToast('附加 ASR JSON 格式不合法', true);
      return false;
    }
  }

  const form = structuredClone(collectSettingsFromForm());
  const resp = await chrome.runtime.sendMessage({
    type: 'SAVE_SETTINGS', patch: changedFields(form), origins: credentialOrigins(form)
  });
  if (resp && resp.ok) {
    formBaseline = form;
    setDmDictDirty(false, '✓ 已保存并生效');
    showToast(customSuccessMsg || '✓ 设置已保存并即时生效');
    refreshBillingStats();
    return true;
  } else {
    showToast(resp?.error || '保存失败', true);
    return false;
  }
}

async function refreshBillingStats() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_MONTHLY_USAGE' });
    if (!resp || !resp.ok || !resp.usage) return;
    const u = resp.usage;
    const budget = Math.max(0.1, Number(resp.monthlyBudgetUsd) || 10);
    const usd = Number(u.totalUsd) || 0;
    const pct = (usd / budget) * 100;

    const estNote = u.hasEstimatedTokens ? ' · 含估算' : '';
    $('billingMonthTitle').textContent = `${u.month} 账单总览（共 ${u.totalRequests || 0} 次翻译请求${estNote}）`;
    $('kpiTotalUsd').textContent = `$${usd.toFixed(4)}`;
    $('kpiPromptTok').textContent = (u.totalPromptTokens || 0).toLocaleString();
    $('kpiOutputTok').textContent = (u.totalOutputTokens || 0).toLocaleString();
    $('kpiAsrMin').textContent = `${((u.asrSeconds || 0) / 60).toFixed(1)} 分钟`;
    const asrCost = u.hasUnpricedAsr && !u.asrUsd ? '未定价' : `已计 $${Number(u.asrUsd || 0).toFixed(4)}`;
    $('kpiAsrCost').textContent = `${u.asrRequests || 0} 次 · ${asrCost}`;
    $('billingAsrNotice').classList.toggle('hidden', !u.hasUnpricedAsr);
    const reservations = [];
    if (u.reservedUsd > 0) reservations.push(`$${u.reservedUsd.toFixed(4)}`);
    if (u.reservedAsrSeconds > 0) reservations.push(`ASR ${(u.reservedAsrSeconds / 60).toFixed(1)} 分钟`);
    $('billingReserved').classList.toggle('hidden', !reservations.length);
    $('billingReserved').textContent = `正在处理的请求已预留 ${reservations.join(' · ')}`;

    const unpricedBanner = $('billingUnpricedNotice');
    if (unpricedBanner) {
      unpricedBanner.classList.toggle('hidden', !u.hasUnpricedModels);
    }

    $('billingBudgetText').textContent = `$${usd.toFixed(4)} / $${budget.toFixed(2)} (${pct.toFixed(1)}%)`;
    const bar = $('billingBarFill');
    bar.style.width = `${Math.min(100, pct).toFixed(1)}%`;
    bar.classList.remove('warn', 'danger');
    if (pct >= 90) bar.classList.add('danger');
    else if (pct >= 70) bar.classList.add('warn');

    const tbody = $('billingModelTbody');
    tbody.innerHTML = '';
    const entries = Object.entries(u.byModel || {});
    if (entries.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.style.textAlign = 'center';
      td.style.color = '#6b7280';
      td.style.padding = '16px';
      td.textContent = '本月暂无翻译消耗记录';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    entries.sort((a, b) => (b[1].usd || 0) - (a[1].usd || 0) || (b[1].requests || 0) - (a[1].requests || 0));
    for (const [modelName, info] of entries) {
      const tr = document.createElement('tr');
      const usdText =
        info.priceKnown === false
          ? '未收录单价'
          : `$${(Number(info.usd) || 0).toFixed(4)}`;
      const cells = [
        info.estimatedTokens ? `${modelName} (估算)` : modelName,
        `${info.requests || 0} (${info.subtitleRequests || 0} / ${info.danmakuRequests || 0})`,
        (info.promptTokens || 0).toLocaleString(),
        (info.outputTokens || 0).toLocaleString(),
        usdText
      ];
      cells.forEach((val, i) => {
        const td = document.createElement('td');
        td.textContent = val;
        if ((i === 2 || i === 3) && (info.subtitle || info.danmaku)) {
          const field = i === 2 ? 'promptTokens' : 'outputTokens';
          const sub = info.subtitle?.[field] || 0;
          const dm = info.danmaku?.[field] || 0;
          const old = Math.max(0, (info[field] || 0) - sub - dm);
          const split = document.createElement('small');
          split.style.display = 'block';
          split.textContent = `字幕 ${sub.toLocaleString()} · 弹幕 ${dm.toLocaleString()}` +
            (old ? ` · 旧版未分类 ${old.toLocaleString()}` : '');
          td.appendChild(split);
        }
        if (i === 4) {
          td.style.color = info.priceKnown === false ? '#fbbf24' : '#34d399';
          td.style.fontWeight = '600';
          if (info.priceKnown === false) {
            td.title = '请在下方填入自定义输入/输出单价后点击保存';
          }
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
  } catch {
    // Ignore
  }
}

function updateDanmakuDictCount() {
  const raw = $('danmakuStaticDictText').value || '';
  let aliasCount = 0;
  let lineCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) continue;
    const idx = t.indexOf('=');
    if (idx <= 0 || !t.slice(idx + 1).trim()) continue;
    lineCount++;
    aliasCount += t
      .slice(0, idx)
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean).length;
  }
  const hint = $('dmDictCountHint');
  if (hint) {
    hint.textContent = `当前共 ${lineCount} 组规则（覆盖 ${aliasCount} 个高频弹幕写法 · 命中即 0 Token 秒翻）`;
  }
}

function renderGlossaryTable() {
  const tbody = $('glossaryTbody');
  tbody.innerHTML = '';

  const list = settings.glossary || [];
  if (list.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.style.color = '#6b7280';
    td.style.textAlign = 'center';
    td.style.padding = '16px';
    td.textContent = '暂无自定义术语，可在上方添加或下方批量导入';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  list.forEach((item, idx) => {
    const tr = document.createElement('tr');

    const tdCheck = document.createElement('td');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = item.enabled !== false;
    cb.addEventListener('change', () => {
      settings.glossary[idx].enabled = cb.checked;
    });
    tdCheck.appendChild(cb);

    const tdSrc = document.createElement('td');
    const inSrc = document.createElement('input');
    inSrc.type = 'text';
    inSrc.value = item.source || '';
    inSrc.addEventListener('input', () => {
      settings.glossary[idx].source = inSrc.value;
    });
    tdSrc.appendChild(inSrc);

    const tdTgt = document.createElement('td');
    const inTgt = document.createElement('input');
    inTgt.type = 'text';
    inTgt.value = item.target || '';
    inTgt.addEventListener('input', () => {
      settings.glossary[idx].target = inTgt.value;
    });
    tdTgt.appendChild(inTgt);

    const tdScope = document.createElement('td');
    const inScope = document.createElement('input');
    inScope.type = 'text';
    inScope.placeholder = '全局';
    inScope.value = item.scope || '';
    inScope.addEventListener('input', () => {
      settings.glossary[idx].scope = inScope.value;
    });
    tdScope.appendChild(inScope);

    const tdDel = document.createElement('td');
    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'del-btn';
    btnDel.textContent = '删除';
    btnDel.addEventListener('click', () => {
      settings.glossary.splice(idx, 1);
      renderGlossaryTable();
    });
    tdDel.appendChild(btnDel);

    tr.appendChild(tdCheck);
    tr.appendChild(tdSrc);
    tr.appendChild(tdTgt);
    tr.appendChild(tdScope);
    tr.appendChild(tdDel);
    tbody.appendChild(tr);
  });
}

function updateStylePreview() {
  const mode = $('displayMode').value;
  const box = $('stylePreviewBox');
  const tEl = $('previewTrans');
  const oEl = $('previewOrig');

  const opacity = Math.max(0, Math.min(1, Number($('bgOpacity').value) || 0));
  box.style.background = `rgba(15, 17, 23, ${opacity})`;

  tEl.style.fontSize = `${Number($('fontSizeTrans').value) || 24}px`;
  tEl.style.color = $('colorTrans').value || '#FFFFFF';
  oEl.style.fontSize = `${Number($('fontSizeOrig').value) || 17}px`;
  oEl.style.color = $('colorOrig').value || '#E5E7EB';

  if (mode === 'hidden') {
    box.style.visibility = 'hidden';
  } else {
    box.style.visibility = 'visible';
    tEl.style.display = mode === 'orig_only' ? 'none' : 'block';
    oEl.style.display = mode === 'trans_only' ? 'none' : 'block';
    if (mode === 'bilingual_orig_top') {
      box.appendChild(oEl);
      box.appendChild(tEl);
    } else {
      box.appendChild(tEl);
      box.appendChild(oEl);
    }
  }
}

function bindEvents() {
  // Sidebar tabs
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
      if (btn.dataset.tab === 'billing') {
        refreshBillingStats();
      }
    });
  });

  $('btnRefreshBilling').addEventListener('click', async () => {
    await refreshBillingStats();
    showToast('已刷新本月账单统计');
  });

  $('btnResetBilling').addEventListener('click', async () => {
    if (!confirm('清零会重置本地预算和 ASR 时长统计，服务商已产生的费用不会撤销。确定继续吗？')) return;
    await chrome.runtime.sendMessage({ type: 'RESET_MONTHLY_USAGE' });
    await refreshBillingStats();
    showToast('本月统计已清零');
  });

  // Show/hide password toggles
  document.querySelectorAll('[data-toggle-pwd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.togglePwd);
      const isPwd = target.type === 'password';
      target.type = isPwd ? 'text' : 'password';
      btn.textContent = isPwd ? '隐藏' : '显示';
    });
  });

  // Conditional field visibility
  function onEndpointChange() {
    syncCredentialOrigins();
    syncConditionalVisibility();
  }
  $('dashscopeRegion').addEventListener('change', () => {
    const prevRegion = activeDashscopeRegion;
    const nextRegion = $('dashscopeRegion').value || 'cn';
    if (prevRegion && prevRegion !== nextRegion) {
      saveDashscopeRegionProfileFromForm(prevRegion);
    }
    activeDashscopeRegion = nextRegion;
    const savedProf = settings.dashscopeRegionProfiles && settings.dashscopeRegionProfiles[nextRegion];
    if (savedProf) {
      if (nextRegion === 'custom' && savedProf.customBaseUrl) {
        $('dashscopeCustomBaseUrl').value = savedProf.customBaseUrl;
      }
      const nextUrl = nextRegion === 'custom'
        ? $('dashscopeCustomBaseUrl').value.trim()
        : getDashScopeBaseUrl({ dashscopeRegion: nextRegion });
      const nextOrigin = endpointOrigin(nextUrl);
      $('dashscopeApiKey').value = nextOrigin ? (savedProf.apiKey || '') : '';
      boundOrigins = { ...boundOrigins, dashscopeApiKey: nextOrigin };
    } else {
      $('dashscopeApiKey').value = '';
    }
    onEndpointChange();
  });
  for (const id of ['dashscopeCustomBaseUrl', 'translateBaseUrl', 'danmakuCustomBaseUrl']) {
    $(id).addEventListener('input', onEndpointChange);
    $(id).addEventListener('change', onEndpointChange);
  }
  $('translateReuseDashscopeKey').addEventListener('change', onEndpointChange);
  $('targetLanguage').addEventListener('change', syncConditionalVisibility);
  $('translateModel').addEventListener('input', syncConditionalVisibility);
  $('translateReasoningEffort').addEventListener('change', syncConditionalVisibility);
  $('batchSize').addEventListener('input', syncConditionalVisibility);
  $('allowAsrFallback').addEventListener('change', syncConditionalVisibility);
  $('danmakuProvider').addEventListener('change', () => {
    const prevProv = activeDanmakuProvider;
    const nextProv = $('danmakuProvider').value || 'follow';
    if (prevProv && prevProv !== nextProv) {
      saveDanmakuProviderProfileFromForm(prevProv);
    }
    activeDanmakuProvider = nextProv;
    const savedProf = settings.danmakuProviderProfiles && settings.danmakuProviderProfiles[nextProv];
    if (savedProf) {
      $('danmakuCustomModel').value = savedProf.customModel || '';
      if (nextProv === 'custom') {
        $('danmakuCustomBaseUrl').value = savedProf.customBaseUrl || '';
        const nextOrigin = endpointOrigin($('danmakuCustomBaseUrl').value.trim());
        $('danmakuCustomApiKey').value = nextOrigin ? (savedProf.customApiKey || '') : '';
        boundOrigins = { ...boundOrigins, danmakuCustomApiKey: nextOrigin };
      }
    } else {
      const curModel = $('danmakuCustomModel').value.trim().toLowerCase();
      if ((nextProv === 'dashscope_cn' || nextProv === 'dashscope_intl') && (!curModel || curModel.startsWith('gemini'))) {
        $('danmakuCustomModel').value = 'qwen-flash';
      } else if (nextProv === 'custom') {
        $('danmakuCustomBaseUrl').value = '';
        $('danmakuCustomApiKey').value = '';
        boundOrigins = { ...boundOrigins, danmakuCustomApiKey: '' };
      }
    }
    onEndpointChange();
  });
  $('danmakuCustomModel').addEventListener('input', updateDanmakuEffectiveHint);

  // Preset switch saves previous preset profile and restores target preset's saved settings (or defaults)
  $('translatePreset').addEventListener('change', () => {
    const prevPreset = activeTranslatePreset;
    const nextPreset = $('translatePreset').value;
    const preset = TRANSLATE_PRESETS[nextPreset];
    if (!preset) return;
    if (prevPreset && prevPreset !== nextPreset) {
      saveTranslateProfileFromForm(prevPreset);
    }
    activeTranslatePreset = nextPreset;

    const savedProf = settings.translatePresetProfiles && settings.translatePresetProfiles[nextPreset];
    if (savedProf) {
      const targetUrl = String(savedProf.baseUrl || preset.baseUrl || '').trim();
      const targetOrigin = endpointOrigin(targetUrl);
      const dashOrigin = endpointOrigin(
        $('dashscopeRegion').value === 'custom'
          ? $('dashscopeCustomBaseUrl').value.trim()
          : getDashScopeBaseUrl({ dashscopeRegion: $('dashscopeRegion').value })
      );
      $('translateBaseUrl').value = targetUrl;
      $('translateModel').value = savedProf.model || preset.defaultModel || '';
      $('translateReuseDashscopeKey').checked = Boolean(
        savedProf.reuseDashscopeKey && targetOrigin && dashOrigin && targetOrigin === dashOrigin
      );
      $('translateReasoningEffort').value =
        typeof savedProf.reasoningEffort === 'string'
          ? savedProf.reasoningEffort
          : typeof preset.defaultReasoningEffort === 'string'
            ? preset.defaultReasoningEffort
            : '';
      $('translateApiKey').value = targetOrigin ? (savedProf.apiKey || '') : '';
      boundOrigins = { ...boundOrigins, translateApiKey: targetOrigin };
      onEndpointChange();
      showToast(`已恢复「${preset.name}」保存的配置`);
      return;
    }

    $('translateBaseUrl').value = preset.baseUrl;
    if (preset.defaultModel) $('translateModel').value = preset.defaultModel;
    else if (nextPreset === 'custom') $('translateModel').value = '';
    $('translateReuseDashscopeKey').checked = Boolean(preset.reuseDashscopeKey);
    if (typeof preset.defaultReasoningEffort === 'string') {
      $('translateReasoningEffort').value = preset.defaultReasoningEffort;
    }
    $('translateApiKey').value = '';
    onEndpointChange();
  });

  // Reset prompts
  $('btnResetPrompt').addEventListener('click', () => {
    $('systemPrompt').value = DEFAULT_SYSTEM_PROMPT;
    $('userPrompt').value = DEFAULT_USER_PROMPT;
    showToast('已恢复默认 Prompt（记得点保存）');
  });

  $('btnResetDanmakuPrompt').addEventListener('click', () => {
    $('danmakuSystemPrompt').value = DEFAULT_DANMAKU_SYSTEM_PROMPT;
    $('danmakuUserPrompt').value = DEFAULT_DANMAKU_USER_PROMPT;
    showToast('已恢复默认弹幕 Prompt（记得点保存）');
  });

  // 0-Token Danmaku dictionary: per-language switching, quick add, save, non-destructive merge, import/export, safe reset
  if ($('danmakuDictLangSelect')) {
    $('danmakuDictLangSelect').addEventListener('change', () => {
      // Preserve current edits in memory before switching language
      syncCurrentDmDictToMemory();
      editingDmDictLang = $('danmakuDictLangSelect').value || 'ko';
      $('danmakuStaticDictText').value = getDanmakuStaticDictForLang(settings, editingDmDictLang);
      updateDanmakuDictCount();
      showToast(`已切换至 ${editingDmDictLang.toUpperCase()} 弹幕词库（原语言修改已保留）`);
    });
  }

  const addQuickDmMeme = async () => {
    const orig = $('newDmOrig').value.trim();
    const trans = $('newDmTrans').value.trim();
    if (!orig || !trans) {
      showToast('请填写原弹幕和对应译文', true);
      return;
    }
    const curText = $('danmakuStaticDictText').value || '';
    const ruleLine = `${orig}=${trans}`;
    const customHeader = '# === 我的自定义热梗（同名时优先覆盖上方条目） ===';
    let nextText = '';
    if (curText.includes(customHeader)) {
      nextText = `${curText.replace(/\s+$/, '')}\n${ruleLine}`;
    } else if (curText.trim()) {
      nextText = `${curText.replace(/\s+$/, '')}\n\n${customHeader}\n${ruleLine}`;
    } else {
      nextText = `${customHeader}\n${ruleLine}`;
    }
    const ta = $('danmakuStaticDictText');
    ta.value = nextText;
    ta.scrollTop = ta.scrollHeight;
    $('newDmOrig').value = '';
    $('newDmTrans').value = '';
    updateDanmakuDictCount();
    await saveAllSettings(`✓ 已添加并保存：${orig} => ${trans}`);
  };

  if ($('btnAddDmMeme')) {
    $('btnAddDmMeme').addEventListener('click', addQuickDmMeme);
    ['newDmOrig', 'newDmTrans'].forEach((id) => {
      $(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addQuickDmMeme();
        }
      });
    });
  }

  if ($('btnSaveDanmakuDict')) {
    $('btnSaveDanmakuDict').addEventListener('click', async () => {
      await saveAllSettings('✓ 弹幕直译词典已保存并即时生效');
    });
  }

  if ($('btnMergeDmPreset')) {
    $('btnMergeDmPreset').addEventListener('click', async () => {
      const lang = editingDmDictLang || 'ko';
      const preset = getDefaultDanmakuStaticText(lang);
      const { mergedText, addedRules, addedAliases } = mergeDanmakuStaticDictText(
        $('danmakuStaticDictText').value,
        preset,
        `合并自官方 ${lang.toUpperCase()} 热梗库`
      );
      if (addedRules === 0) {
        showToast(`当前词库已包含官方 ${lang.toUpperCase()} 全部热梗，无需重复合并`);
        return;
      }
      $('danmakuStaticDictText').value = mergedText;
      updateDanmakuDictCount();
      await saveAllSettings(`✓ 已合并新增 ${addedRules} 组（${addedAliases} 个写法）官方热梗并保存，自定义词条完好保留`);
    });
  }

  if ($('btnImportDmDict') && $('dmDictFileInput')) {
    $('btnImportDmDict').addEventListener('click', () => {
      $('dmDictFileInput').value = '';
      $('dmDictFileInput').click();
    });
    $('dmDictFileInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const { mergedText, addedRules, addedAliases } = mergeDanmakuStaticDictText(
          $('danmakuStaticDictText').value,
          text,
          `导入自 ${file.name}`
        );
        if (addedRules === 0) {
          showToast('导入文件中没有发现新的词条（已有词条已保留）');
          return;
        }
        $('danmakuStaticDictText').value = mergedText;
        updateDanmakuDictCount();
        await saveAllSettings(`✓ 已导入合并 ${addedRules} 组（${addedAliases} 个写法）并保存`);
      } catch {
        showToast('读取导入文件失败', true);
      }
    });
  }

  if ($('btnExportDmDict')) {
    $('btnExportDmDict').addEventListener('click', () => {
      const text = $('danmakuStaticDictText').value || '';
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `biliqwen_danmaku_dict_${editingDmDictLang || 'ko'}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1200);
      showToast('已导出当前语言直译词典 .txt');
    });
  }

  if ($('btnResetDmDict')) {
    $('btnResetDmDict').addEventListener('click', async () => {
      const lang = editingDmDictLang || 'ko';
      if (!confirm(`确定将 ${lang.toUpperCase()} 词库重置为官方默认热梗库吗？你新增的自定义词条将会被清空。`)) {
        return;
      }
      $('danmakuStaticDictText').value = getDefaultDanmakuStaticText(lang);
      updateDanmakuDictCount();
      await saveAllSettings(`✓ 已恢复 ${lang.toUpperCase()} 官方默认热梗库并保存`);
    });
  }

  $('danmakuStaticDictText').addEventListener('input', () => {
    updateDanmakuDictCount();
    setDmDictDirty(true);
  });

  if ($('btnSaveBillingConfig')) {
    $('btnSaveBillingConfig').addEventListener('click', async () => {
      await saveAllSettings('✓ 预算与自定义单价已保存，账单已重算');
    });
  }

  // Global Ctrl+S / Cmd+S shortcut to save settings
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveAllSettings();
    }
  });

  // Copy placeholder chips
  document.querySelectorAll('.var-chip').forEach((chip) => {
    chip.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(chip.textContent);
        showToast(`已复制 ${chip.textContent}`);
      } catch {
        // Ignore clipboard error
      }
    });
  });

  // Glossary add
  $('btnAddTerm').addEventListener('click', () => {
    const source = $('newTermSource').value.trim();
    const target = $('newTermTarget').value.trim();
    const scope = $('newTermScope').value.trim();
    if (!source || !target) {
      showToast('请填写原词和指定译文', true);
      return;
    }
    settings.glossary.push({
      id: `g_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      source,
      target,
      scope,
      enabled: true
    });
    $('newTermSource').value = '';
    $('newTermTarget').value = '';
    $('newTermScope').value = '';
    renderGlossaryTable();
  });

  // Glossary bulk import
  $('btnBulkImport').addEventListener('click', () => {
    const raw = $('glossaryBulkText').value.trim();
    if (!raw) return;
    const lines = raw.split(/\r?\n/);
    let added = 0;
    for (const line of lines) {
      const cleaned = line.trim();
      if (!cleaned || cleaned.startsWith('#')) continue;
      const parts = cleaned.split('=').map((p) => p.trim());
      if (parts.length >= 2 && parts[0] && parts[1]) {
        const scope = parts[2] || '';
        const existing = settings.glossary.find((g) => g.source === parts[0] && (g.scope || '') === scope);
        if (existing) {
          existing.target = parts[1];
          existing.enabled = true;
        } else {
          settings.glossary.push({
            id: `g_${Date.now()}_${added}`,
            source: parts[0],
            target: parts[1],
            scope,
            enabled: true
          });
        }
        added++;
      }
    }
    renderGlossaryTable();
    showToast(`已导入 ${added} 条术语（记得点保存）`);
  });

  // Glossary bulk export
  $('btnBulkExport').addEventListener('click', () => {
    const lines = (settings.glossary || []).map((g) =>
      g.scope ? `${g.source}=${g.target}=${g.scope}` : `${g.source}=${g.target}`
    );
    $('glossaryBulkText').value = lines.join('\n');
    showToast('已导出到文本框');
  });

  // Style preview live update
  ['displayMode', 'fontSizeTrans', 'fontSizeOrig', 'colorTrans', 'colorOrig', 'bgOpacity'].forEach(
    (id) => {
      $(id).addEventListener('input', updateStylePreview);
      $(id).addEventListener('change', updateStylePreview);
    }
  );

  // Save button
  $('btnSaveAll').addEventListener('click', () => saveAllSettings());

  // Rules & preferences JSON backup / restore (excludes API keys and endpoint bindings)
  if ($('btnExportBackup')) {
    $('btnExportBackup').addEventListener('click', () => {
      const currentForm = collectSettingsFromForm();
      const backup = createRulesBackup(currentForm);
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const dateStr = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `biliqwen-rules-backup-${dateStr}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1200);
      const langCount = Object.keys(backup.rules.danmakuStaticDictByLang || {}).length;
      showToast(`✓ 已导出备份（${backup.rules.glossary.length} 条术语 · ${langCount} 种弹幕词库 · 不含 API Key）`);
    });
  }

  if ($('btnImportBackup') && $('backupFileInput')) {
    $('btnImportBackup').addEventListener('click', () => {
      $('backupFileInput').value = '';
      $('backupFileInput').click();
    });
    $('backupFileInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const { patch, summary } = parseRulesBackup(text);
        const parts = [];
        if (Object.hasOwn(patch, 'glossary')) parts.push(`${summary.glossaryCount} 条术语`);
        if (summary.danmakuLangs.length) parts.push(`${summary.danmakuLangs.length} 种语言弹幕词库`);
        if (summary.promptCount) parts.push(`${summary.promptCount} 项 Prompt`);
        if (summary.preferenceCount) parts.push(`${summary.preferenceCount} 项偏好设置`);
        const msg = `即将从备份恢复：${parts.join('、')}。\n\n你的 API 地址和 API Key 会保持不变。确定覆盖当前规则并保存吗？`;
        if (typeof confirm === 'function' && !confirm(msg)) return;

        const currentForm = collectSettingsFromForm();
        settings = applyRulesBackupToSettings(currentForm, patch);
        fillFormFromSettings();
        const ok = await saveAllSettings(`✓ 已恢复备份并保存（${parts.join('、')}）`);
        if (ok) {
          showToast(`✓ 已恢复并保存：${parts.join(' · ')}`);
        }
      } catch (err) {
        showToast(`恢复失败：${(err && err.message) || err}`, true);
      }
    });
  }

  // Test ASR connection
  $('btnTestAsr').addEventListener('click', async () => {
    const resEl = $('asrTestResult');
    resEl.className = 'test-msg';
    resEl.textContent = '正在测试百炼上传凭证与模型权限...';
    try {
      const current = collectSettingsFromForm();
      const resp = await chrome.runtime.sendMessage({
        type: 'TEST_ASR_CONNECTION',
        settings: current
      });
      if (resp && resp.ok) {
        resEl.className = 'test-msg ok';
        resEl.textContent = `✓ 连接成功 (${resp.info.latencyMs}ms) · 模型: ${resp.info.model}`;
      } else {
        resEl.className = 'test-msg err';
        resEl.textContent = `✕ ${(resp && resp.error) || '连接失败'}`;
      }
    } catch (err) {
      resEl.className = 'test-msg err';
      resEl.textContent = `✕ 扩展通信失败（如刚刷新扩展请先刷新本设置页）：${(err && err.message) || err}`;
    }
  });

  // Test Danmaku Translate connection
  if ($('btnTestDanmaku')) {
    $('btnTestDanmaku').addEventListener('click', async () => {
      const resEl = $('danmakuTestResult');
      resEl.className = 'test-msg';
      resEl.textContent = '正在用当前弹幕模型发送测试弹幕...';
      try {
        const current = collectSettingsFromForm();
        const resp = await chrome.runtime.sendMessage({
          type: 'TEST_DANMAKU_CONNECTION',
          settings: current
        });
        if (resp && resp.ok && resp.info) {
          resEl.className = 'test-msg ok';
          const usedModel =
            resp.info.responseModel && resp.info.responseModel !== resp.info.model
              ? `${resp.info.model} → ${resp.info.responseModel}`
              : resp.info.model;
          const tokStr =
            resp.info.outputTokens > 0
              ? ` · Token: 入${resp.info.promptTokens}/出${resp.info.outputTokens}`
              : '';
          resEl.textContent = `✓ 成功 (${resp.info.latencyMs}ms) · 实际模型: ${usedModel} (思考: ${resp.info.reasoningEffort}${tokStr}) · 示例译文: ${resp.info.sampleResult}`;
        } else {
          resEl.className = 'test-msg err';
          resEl.textContent = `✕ ${(resp && resp.error) || '连接失败'}`;
        }
      } catch (err) {
        resEl.className = 'test-msg err';
        resEl.textContent = `✕ 扩展通信失败（如刚刷新扩展请先刷新本设置页）：${(err && err.message) || err}`;
      }
    });
  }

  // Test Translate connection
  $('btnTestTranslate').addEventListener('click', async () => {
    const resEl = $('translateTestResult');
    resEl.className = 'test-msg';
    resEl.textContent = '正在发送测试字幕进行翻译...';
    try {
      const current = collectSettingsFromForm();
      const resp = await chrome.runtime.sendMessage({
        type: 'TEST_TRANSLATE_CONNECTION',
        settings: current
      });
      if (resp && resp.ok) {
        resEl.className = 'test-msg ok';
        resEl.textContent = `✓ 成功 (${resp.info.latencyMs}ms) · 示例译文: ${resp.info.sampleResult}`;
      } else {
        resEl.className = 'test-msg err';
        resEl.textContent = `✕ ${(resp && resp.error) || '连接失败'}`;
      }
    } catch (err) {
      resEl.className = 'test-msg err';
      resEl.textContent = `✕ 扩展通信失败（如刚刷新扩展请先刷新本设置页）：${(err && err.message) || err}`;
    }
  });
}

async function init() {
  populateStaticOptions();

  const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (resp && resp.ok && resp.settings) {
    settings = mergeSettings(resp.settings);
  }
  fillFormFromSettings();
  boundOrigins = credentialOrigins(settings);
  formBaseline = structuredClone(collectSettingsFromForm());
  bindEvents();
  refreshBillingStats();
}

init();
