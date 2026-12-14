import { getEffectiveDanmakuTranslateConfig, mergeSettings } from '../shared/config-esm.js';
import { applySettingsPatch, credentialOrigins, endpointOrigin, guardCredentials } from '../shared/settings-patch.js';
import { transcribeWavSlice, testDashScopeAsrConnection } from './dashscope-asr.js';
import '../content/audio-slicer.js';
import {
  translateSliceCues,
  translateDanmakuSlice,
  testTranslateConnection,
  testDanmakuConnection
} from './translator.js';
import { getMonthlyUsage, recordAsrUsage, resetMonthlyUsage, reserveAsrBudget } from './usage-tracker.js';

const DNR_RULE_ID_BILIBILI_CDN = 1001;
const activeControllers = new Map(); // jobKey -> AbortController

async function ensureBilibiliRefererRule() {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateSessionRules) {
    return;
  }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [DNR_RULE_ID_BILIBILI_CDN],
      addRules: [
        {
          id: DNR_RULE_ID_BILIBILI_CDN,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [
              {
                header: 'Referer',
                operation: 'set',
                value: 'https://www.bilibili.com/'
              },
              {
                header: 'Origin',
                operation: 'set',
                value: 'https://www.bilibili.com'
              }
            ]
          },
          condition: {
            requestDomains: ['bilivideo.com', 'bilivideo.cn', 'akamaized.net', 'hdslb.com'],
            resourceTypes: ['xmlhttprequest', 'other']
          }
        }
      ]
    });
  } catch (err) {
    console.warn('[BiliQwen] DNR rule setup warning:', err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureBilibiliRefererRule();
});
chrome.runtime.onStartup.addListener(() => {
  ensureBilibiliRefererRule();
});
ensureBilibiliRefererRule();

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

async function readSettings() {
  const stored = await chrome.storage.local.get('biliqwen_settings');
  return guardCredentials(mergeSettings(stored.biliqwen_settings));
}

// Serialize the complete read/modify/write across extension pages and video tabs.
let settingsQueue = Promise.resolve();
function saveSettings(patch, origins) {
  const task = settingsQueue.then(async () => {
    const settings = applySettingsPatch(await readSettings(), patch, origins);
    await chrome.storage.local.set({ biliqwen_settings: settings });
    return settings;
  });
  settingsQueue = task.catch(() => {});
  return task;
}

async function getStoredSettings(overrideSettings) {
  await settingsQueue;
  const current = await readSettings();
  return overrideSettings ? applySettingsPatch(current, overrideSettings) : current;
}

function checkTranslateCredentials(settings) {
  const origins = credentialOrigins(settings);
  if (origins.translateApiKey && origins.translateApiKey !== origins.dashscopeApiKey && !settings.translateApiKey) {
    throw new Error('翻译和 ASR 的服务地址不同，请在设置中填写独立的翻译 API Key。');
  }
}

function checkDanmakuRegion(settings) {
  const cfg = getEffectiveDanmakuTranslateConfig(settings);
  if (cfg.provider === 'follow') checkTranslateCredentials(settings);
  if (['dashscope_cn', 'dashscope_intl'].includes(cfg.provider) &&
      endpointOrigin(cfg.baseUrl) !== credentialOrigins(settings).dashscopeApiKey) {
    throw new Error('弹幕和 ASR 的百炼服务地址不同，无法复用密钥。请使用同一地域或独立弹幕接口。');
  }
}

function createAbortController(jobKey) {
  const controller = new AbortController();
  if (jobKey) {
    const prev = activeControllers.get(jobKey);
    if (prev) prev.abort();
    activeControllers.set(jobKey, controller);
  }
  return controller;
}

// A closed tab cannot consume more batches or poll an abandoned ASR job.
chrome.tabs?.onRemoved?.addListener((tabId) => {
  for (const [key, controller] of activeControllers) {
    if (!key.startsWith(`tab_${tabId}:`)) continue;
    controller.abort();
    activeControllers.delete(key);
  }
});

function cleanupController(jobKey, controller) {
  if (jobKey && activeControllers.get(jobKey) === controller) {
    activeControllers.delete(jobKey);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  const tabPrefix = sender && sender.tab ? `tab_${sender.tab.id}:` : 'global:';

  (async () => {
    try {
      switch (message.type) {
        case 'GET_SETTINGS': {
          const settings = await getStoredSettings();
          sendResponse({ ok: true, settings });
          return;
        }

        case 'SAVE_SETTINGS': {
          const settings = await saveSettings(message.patch ?? message.settings, message.origins);
          sendResponse({ ok: true, settings });
          return;
        }

        case 'GET_MONTHLY_USAGE': {
          const settings = await getStoredSettings();
          const usage = await getMonthlyUsage(undefined, settings);
          sendResponse({
            ok: true,
            usage,
            monthlyBudgetUsd: Number(settings.monthlyBudgetUsd) || 10
          });
          return;
        }

        case 'RESET_MONTHLY_USAGE': {
          const usage = await resetMonthlyUsage();
          sendResponse({ ok: true, usage });
          return;
        }

        case 'OPEN_OPTIONS': {
          await chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          return;
        }

        case 'CANCEL_DANMAKU_JOBS':
        case 'CANCEL_SUBTITLE_JOBS':
        case 'CANCEL_VIDEO_JOBS': {
          const prefix = message.sessionKey ? `${tabPrefix}${message.sessionKey}:` : tabPrefix;
          for (const [k, ctrl] of activeControllers.entries()) {
            if (!k.startsWith(prefix)) continue;
            const [, kind, index] = k.match(/:(tr|asr|dm):([^:]+)$/) || [];
            if (message.type === 'CANCEL_DANMAKU_JOBS' && kind !== 'dm') continue;
            if (message.type === 'CANCEL_SUBTITLE_JOBS' && kind === 'dm') continue;
            if (message.sliceIndex != null && String(message.sliceIndex) !== index) continue;
            ctrl.abort();
            activeControllers.delete(k);
          }
          sendResponse({ ok: true });
          return;
        }

        case 'FETCH_OFFICIAL_SUBTITLE': {
          await ensureBilibiliRefererRule();
          const url = String(message.url || '').startsWith('//')
            ? `https:${message.url}`
            : String(message.url || '');
          if (!url) throw new Error('字幕链接为空');
          const res = await fetch(url, { method: 'GET' });
          if (!res.ok) {
            throw new Error(`拉取 B 站自带字幕失败 (${res.status})`);
          }
          const json = await res.json();
          const body = Array.isArray(json && json.body) ? json.body : [];
          const cues = body
            .map((item) => ({
              start: Number(item.from) || 0,
              end: Math.max(Number(item.to) || 0, (Number(item.from) || 0) + 0.2),
              text: String(item.content || '').trim()
            }))
            .filter((c) => c.text.length > 0)
            .sort((a, b) => a.start - b.start);
          sendResponse({ ok: true, cues });
          return;
        }

        case 'FETCH_AUDIO_RANGE': {
          await ensureBilibiliRefererRule();
          const headers = {};
          if (message.range) {
            headers.Range = `bytes=${message.range}`;
          }
          const res = await fetch(message.url, {
            method: 'GET',
            headers
          });
          const bytes = await globalThis.BiliQwenSlicer.readAudioResponse(res, message.range, true);
          sendResponse({
            ok: true,
            base64: uint8ArrayToBase64(bytes),
            byteLength: bytes.byteLength,
            status: res.status
          });
          return;
        }

        case 'RUN_SLICE_ASR': {
          const jobKey = `${tabPrefix}${message.sessionKey || 'default'}:asr:${message.sliceIndex}`;
          const controller = createAbortController(jobKey);
          let release;
          try {
            const settings = await getStoredSettings(message.settingsOverride);
            if (settings.allowAsrFallback === false && !message.forceAsr) {
              throw new Error('已禁止自动转为付费语音识别');
            }
            const durationSeconds = Number(message.wavDurationSec) || 0;
            release = await reserveAsrBudget({ settings, durationSeconds });
            controller.signal.throwIfAborted();
            const wavBytes = base64ToUint8Array(message.wavBase64);
            const result = await transcribeWavSlice({
              wavBytes,
              filename: message.filename || `bili_slice_${message.sliceIndex}_${Date.now()}.wav`,
              wavStartSec: Number(message.wavStartSec) || 0,
              settings,
              signal: controller.signal
            });
            try {
              await recordAsrUsage({ durationSeconds, settings });
            } catch (usageErr) {
              console.warn('[BiliQwen] 记录 ASR 用量失败:', usageErr);
            }
            sendResponse({ ok: true, sentences: result.sentences, taskId: result.taskId });
          } finally {
            release?.();
            cleanupController(jobKey, controller);
          }
          return;
        }

        case 'RUN_TRANSLATE_SLICE': {
          const jobKey = `${tabPrefix}${message.sessionKey || 'default'}:tr:${message.sliceIndex}`;
          const controller = createAbortController(jobKey);
          try {
            const settings = await getStoredSettings(message.settingsOverride);
            if (settings.displayMode === 'hidden' || settings.displayMode === 'orig_only') {
              throw new DOMException('已暂停翻译', 'AbortError');
            }
            checkTranslateCredentials(settings);
            const completedBatches = message.completedBatches || [];
            const translatedCues = await translateSliceCues({
              completedBatches,
              // The tab owns IndexedDB. Persist each paid batch before taking another.
              onBatchComplete: async (index, cues) => {
                if (!sender.tab || !message.runToken || controller.signal.aborted) return;
                const target = sender.documentId ? { documentId: sender.documentId } : { frameId: sender.frameId ?? 0 };
                try {
                  const reply = await chrome.tabs.sendMessage(sender.tab.id, {
                    type: 'SUBTITLE_BATCH_READY', runToken: message.runToken,
                    sliceIndex: message.sliceIndex, sessionKey: message.sessionKey, index, cues
                  }, target);
                  if (reply?.stale) controller.abort();
                } catch {
                  // The original document went away. Don't buy the rest of its subtitles.
                  controller.abort();
                }
              },
              cues: message.cues || [],
              initialContext: message.initialContext || [],
              videoMeta: message.videoMeta || {},
              settings,
              signal: controller.signal
            });
            sendResponse({ ok: true, cues: translatedCues });
          } finally {
            cleanupController(jobKey, controller);
          }
          return;
        }

        case 'RUN_TRANSLATE_DANMAKU': {
          const jobKey = `${tabPrefix}${message.sessionKey || 'default'}:dm:${message.sliceIndex}`;
          const controller = createAbortController(jobKey);
          try {
            const settings = await getStoredSettings(message.settingsOverride);
            if (!settings.danmakuEnabled) throw new DOMException('弹幕翻译已关闭', 'AbortError');
            checkDanmakuRegion(settings);
            const dict = await translateDanmakuSlice({
              items: message.items || [],
              subtitleContext: message.subtitleContext || [],
              videoMeta: message.videoMeta || {},
              settings,
              signal: controller.signal
            });
            sendResponse({ ok: true, dict });
          } finally {
            cleanupController(jobKey, controller);
          }
          return;
        }

        case 'TEST_ASR_CONNECTION': {
          const settings = await getStoredSettings(message.settings);
          const info = await testDashScopeAsrConnection(settings);
          sendResponse({ ok: true, info });
          return;
        }

        case 'TEST_TRANSLATE_CONNECTION': {
          const settings = await getStoredSettings(message.settings);
          checkTranslateCredentials(settings);
          const info = await testTranslateConnection(settings);
          sendResponse({ ok: true, info });
          return;
        }

        case 'TEST_DANMAKU_CONNECTION': {
          const settings = await getStoredSettings(message.settings);
          checkDanmakuRegion(settings);
          const info = await testDanmakuConnection(settings);
          sendResponse({ ok: true, info });
          return;
        }

        default:
          sendResponse({ ok: false, error: `未知消息类型: ${message.type}` });
      }
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      sendResponse({
        ok: false,
        aborted: isAbort,
        error: err && err.message ? err.message : String(err)
      });
    }
  })();

  return true; // Keep message channel open for async response
});
