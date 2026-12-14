import { TARGET_LANGUAGES, mergeSettings, getEffectiveTranslateConfig } from '../shared/config-esm.js';

const els = {
  btnOptions: document.getElementById('btnOptions'),
  btnGoConfig: document.getElementById('btnGoConfig'),
  btnFullSettings: document.getElementById('btnFullSettings'),
  apiWarning: document.getElementById('apiWarning'),
  videoTitle: document.getElementById('videoTitle'),
  videoSub: document.getElementById('videoSub'),
  btnToggle: document.getElementById('btnToggle'),
  targetLang: document.getElementById('targetLang'),
  displayMode: document.getElementById('displayMode'),
  danmakuEnabled: document.getElementById('danmakuEnabled'),
  btnRetranslate: document.getElementById('btnRetranslate'),
  btnExport: document.getElementById('btnExport'),
  budgetTitle: document.getElementById('budgetTitle'),
  budgetAmount: document.getElementById('budgetAmount'),
  budgetBarFill: document.getElementById('budgetBarFill'),
  budgetDetail: document.getElementById('budgetDetail'),
  modelSummary: document.getElementById('modelSummary')
};

let settings = mergeSettings({});
let activeTabId = null;
let tabEnabled = false;

function populateLanguages() {
  els.targetLang.innerHTML = '';
  for (const lang of TARGET_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.name;
    els.targetLang.appendChild(opt);
  }
}

async function savePatch(patch) {
  const resp = await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', patch });
  if (resp?.ok) settings = mergeSettings(resp.settings);
}

function updateToggleBtn() {
  els.btnToggle.textContent = tabEnabled ? '暂停 AI 字幕调度' : '开启 AI 双语字幕';
  els.btnToggle.classList.toggle('stop', tabEnabled);
}

async function refreshActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  activeTabId = tab.id;

  const isBili = Boolean(tab.url && /bilibili\.com\/(video|bangumi\/play|list)\//i.test(tab.url));
  if (!isBili) {
    els.videoTitle.textContent = '当前不是 B 站视频播放页';
    els.videoSub.textContent = '打开 bilibili.com/video/... 后即可使用';
    els.btnToggle.disabled = true;
    els.btnRetranslate.disabled = true;
    els.btnExport.disabled = true;
    return;
  }

  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, { type: 'POPUP_GET_STATUS' });
    if (resp && resp.ok) {
      els.videoTitle.textContent = resp.title || tab.title || 'B 站视频';
      const parts = [];
      if (resp.totalSlices > 0) {
        parts.push(`切片 ${resp.readySlices}/${resp.totalSlices} 已就绪`);
      } else {
        parts.push(resp.enabled ? '正在初始化切片...' : '待机中');
      }
      if (resp.hasOfficialSubtitles === true) parts.push('有官方字幕');
      else if (resp.hasOfficialSubtitles === false) parts.push('无官方字幕');
      els.videoSub.textContent = parts.join(' · ');

      tabEnabled = Boolean(resp.enabled);
      els.btnToggle.disabled = false;
      els.btnRetranslate.disabled = false;
      els.btnExport.disabled = false;
      updateToggleBtn();
    }
  } catch {
    els.videoTitle.textContent = tab.title || 'B 站视频页';
    els.videoSub.textContent = '请刷新该 B 站页面以激活插件脚本';
    els.btnToggle.disabled = true;
  }
}

async function init() {
  populateLanguages();

  const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (resp && resp.ok && resp.settings) {
    settings = mergeSettings(resp.settings);
  }

  els.targetLang.value = settings.targetLanguage || 'ko';
  els.displayMode.value = settings.displayMode || 'bilingual_trans_top';
  els.danmakuEnabled.checked = Boolean(settings.danmakuEnabled);

  const hasKey = Boolean(getEffectiveTranslateConfig(settings).apiKey) || settings.displayMode === 'orig_only';
  els.apiWarning.classList.toggle('hidden', hasKey);

  const tCfg = getEffectiveTranslateConfig(settings);
  els.modelSummary.textContent = `ASR: ${settings.asrModel} · 翻译: ${tCfg.model}`;

  await Promise.all([refreshActiveTab(), refreshUsage()]);
}

function formatK(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function formatUsdCompact(usd) {
  const n = Number(usd) || 0;
  if (n <= 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(3)}`;
}

async function refreshUsage() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_MONTHLY_USAGE' });
    if (!resp || !resp.ok || !resp.usage) return;
    const u = resp.usage;
    const budget = Math.max(0.1, Number(resp.monthlyBudgetUsd) || 10);
    const usd = Number(u.totalUsd) || 0;
    const pct = Math.min(100, (usd / budget) * 100);

    els.budgetTitle.textContent = `${u.month} 预估账单`;
    if (u.hasUnpricedModels && usd === 0) {
      els.budgetAmount.textContent = `${u.totalRequests || 0}次 · 未定单价`;
    } else {
      els.budgetAmount.textContent = `${formatUsdCompact(usd)} / $${budget.toFixed(2)}`;
    }
    els.budgetBarFill.style.width = `${pct.toFixed(1)}%`;

    els.budgetAmount.classList.remove('warn', 'danger');
    els.budgetBarFill.classList.remove('warn', 'danger');
    if (pct >= 90) {
      els.budgetAmount.classList.add('danger');
      els.budgetBarFill.classList.add('danger');
    } else if (pct >= 70 || (u.hasUnpricedModels && usd === 0)) {
      els.budgetAmount.classList.add('warn');
      els.budgetBarFill.classList.add('warn');
    }

    const totalTok = (u.totalPromptTokens || 0) + (u.totalOutputTokens || 0);
    const asrMin = ((u.asrSeconds || 0) / 60).toFixed(1);
    const estMark = u.hasEstimatedTokens ? ' (含估算)' : '';
    els.budgetDetail.textContent = `翻译: ${formatK(totalTok)} tok${estMark} (入${formatK(u.totalPromptTokens)}/出${formatK(u.totalOutputTokens)}) · ASR: ${asrMin}分钟${u.hasUnpricedAsr ? '（未定价）' : ''}`;
  } catch {
    // Ignore
  }
}

const openOpts = () => chrome.runtime.openOptionsPage();
els.btnOptions.addEventListener('click', openOpts);
els.btnGoConfig.addEventListener('click', openOpts);
els.btnFullSettings.addEventListener('click', openOpts);

els.targetLang.addEventListener('change', async () => {
  await savePatch({ targetLanguage: els.targetLang.value });
});

els.displayMode.addEventListener('change', async () => {
  await savePatch({ displayMode: els.displayMode.value });
});

els.danmakuEnabled.addEventListener('change', async () => {
  await savePatch({ danmakuEnabled: els.danmakuEnabled.checked });
});

els.btnToggle.addEventListener('click', async () => {
  if (!activeTabId) return;
  const resp = await chrome.tabs.sendMessage(activeTabId, {
    type: 'POPUP_TOGGLE_ENABLED',
    enabled: !tabEnabled
  });
  if (resp && resp.ok) {
    tabEnabled = Boolean(resp.enabled);
    updateToggleBtn();
    setTimeout(refreshActiveTab, 500);
  }
});

els.btnRetranslate.addEventListener('click', async () => {
  if (!activeTabId) return;
  await chrome.tabs.sendMessage(activeTabId, { type: 'POPUP_RETRANSLATE' });
  window.close();
});

els.btnExport.addEventListener('click', async () => {
  if (!activeTabId) return;
  await chrome.tabs.sendMessage(activeTabId, { type: 'POPUP_EXPORT_SRT' });
});

init();
