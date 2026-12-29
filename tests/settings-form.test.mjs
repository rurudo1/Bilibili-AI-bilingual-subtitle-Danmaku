import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

function element() {
  let value = '';
  return {
    get value() { return value; },
    set value(v) { value = String(v); },
    style: {}, classList: { add() {}, remove() {}, toggle(key, force) { this[key] = force; } },
    appendChild() {},
    addEventListener(event, handler) { this['on' + event] = handler; }
  };
}

test('options page keeps explicit zeroes, disabled switches, legacy batch size and custom prompts', async t => {
  const html = readFileSync(new URL('../options/options.html', import.meta.url), 'utf8');
  const fields = {};
  for (const [tag, id] of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
    fields[id] = element();
    for (const [, key, value] of tag.matchAll(/\b(min|max|step)="([^"]+)"/g)) fields[id][key] = value;
  }
  globalThis.document = {
    body: { appendChild() {} },
    getElementById: id => fields[id],
    createElement: () => Object.assign(element(), { click() {}, remove() {} }),
    querySelectorAll: () => [],
    addEventListener() {}
  };
  const stored = {
    batchSize: 20, contextLines: 0, prefetchLeadSeconds: 0, sliceOverlapSeconds: 0,
    systemPrompt: 'Keep the register.\n{{target_lang}}', userPrompt: 'Custom {{subtitles_json}}',
    asrUsdPerHour: '', asrMonthlyMinutesLimit: 0, allowAsrFallback: false,
    subtitleDisableThinking: false, customPriceInputPerM: '0', customPriceOutputPerM: '0'
  };
  let saved;
  globalThis.chrome = { runtime: { async sendMessage({ type, patch }) {
    if (type === 'GET_SETTINGS') return { ok: true, settings: stored };
    if (type === 'GET_MONTHLY_USAGE') return { ok: true, usage: {} };
    assert.equal(type, 'SAVE_SETTINGS');
    assert.equal('targetLanguage' in patch, false);
    saved = { ...stored, ...saved, ...patch };
    return { ok: true, settings: saved };
  } } };
  t.after(() => { delete globalThis.document; delete globalThis.chrome; });
  t.mock.method(globalThis, 'setTimeout', () => 0); // Ignore the toast timer.
  await import('../options/options.js');
  await nextTurn();

  assert.equal(fields.prefetchLeadSeconds.min, '0');
  assert.equal(fields.batchSize.max, '80');
  assert.equal(fields.danmakuBatchSize.max, '120');
  assert.equal(fields.legacyBatchHint.classList.hidden, false);
  assert.equal(fields.autoStartWhenNoSubtitle.disabled, true);
  for (const [id, expected] of Object.entries(stored)) {
    const field = fields[id];
    if (typeof expected === 'boolean') assert.equal(field.checked, expected, id);
    else assert.equal(field.value, String(expected), id);
  }
  await fields.btnSaveAll.onclick();
  for (const [id, expected] of Object.entries(stored)) assert.equal(saved[id], expected, id);

  fields.asrUsdPerHour.value = '0';
  fields.asrMonthlyMinutesLimit.value = '90';
  fields.allowAsrFallback.checked = true;
  fields.allowAsrFallback.onchange();
  assert.equal(fields.autoStartWhenNoSubtitle.disabled, false);
  fields.batchSize.value = '60';
  fields.batchSize.oninput();
  assert.equal(fields.legacyBatchHint.classList.hidden, true);
  fields.subtitleDisableThinking.checked = true;
  await fields.btnSaveAll.onclick();
  assert.equal(saved.batchSize, 60);
  assert.equal(String(saved.asrUsdPerHour), '0');
  assert.equal(saved.asrMonthlyMinutesLimit, 90);
  assert.equal(saved.allowAsrFallback, true);
  assert.equal(saved.subtitleDisableThinking, true);

  fields.translatePreset.value = 'openai';
  fields.translatePreset.onchange();
  fields.translateApiKey.value = 'sub';
  fields.translateBaseUrl.value = 'https://api.openai.com/other';
  fields.translateBaseUrl.oninput();
  assert.equal(fields.translateApiKey.value, 'sub');
  fields.translatePreset.value = 'deepseek';
  fields.translatePreset.onchange();
  assert.equal(fields.translateApiKey.value, '');
  fields.dashscopeApiKey.value = 'asr';
  fields.dashscopeRegion.value = 'intl';
  fields.dashscopeRegion.onchange();
  assert.equal(fields.dashscopeApiKey.value, '');
  fields.danmakuCustomBaseUrl.value = 'https://example.org/v1';
  fields.danmakuCustomBaseUrl.oninput();
  fields.danmakuCustomApiKey.value = 'dm';
  fields.danmakuCustomBaseUrl.value = 'https://example.org:9443/v2';
  fields.danmakuCustomBaseUrl.oninput();
  assert.equal(fields.danmakuCustomApiKey.value, '');

  // Switching back to previously configured providers restores all saved fields without leaking across providers.
  fields.translatePreset.value = 'openai';
  fields.translatePreset.onchange();
  assert.equal(fields.translateBaseUrl.value, 'https://api.openai.com/other');
  assert.equal(fields.translateApiKey.value, 'sub');

  fields.translatePreset.value = 'custom';
  fields.translatePreset.onchange();
  assert.equal(fields.translateBaseUrl.value, '');
  assert.equal(fields.translateApiKey.value, '');
  fields.translateBaseUrl.value = 'https://api.apikey.fan/v1/chat/completions';
  fields.translateBaseUrl.oninput();
  fields.translateApiKey.value = 'sk-custom-relay';
  fields.translateModel.value = 'gemini-4-neon';
  fields.translateReasoningEffort.value = 'low';

  fields.translatePreset.value = 'gemini_aistudio';
  fields.translatePreset.onchange();
  assert.equal(fields.translateApiKey.value, '');
  assert.equal(fields.translateModel.value, 'gemini-4-hydrogen');
  fields.translateApiKey.value = 'AIza-google-key';
  fields.translateModel.value = 'gemini-4-neon';

  // Switch back to custom: URL, API key, model, and reasoning effort are all restored intact!
  fields.translatePreset.value = 'custom';
  fields.translatePreset.onchange();
  assert.equal(fields.translateBaseUrl.value, 'https://api.apikey.fan/v1/chat/completions');
  assert.equal(fields.translateApiKey.value, 'sk-custom-relay');
  assert.equal(fields.translateModel.value, 'gemini-4-neon');
  assert.equal(fields.translateReasoningEffort.value, 'low');

  // Switch back to Google AI Studio: its saved key & model are also preserved!
  fields.translatePreset.value = 'gemini_aistudio';
  fields.translatePreset.onchange();
  assert.equal(fields.translateApiKey.value, 'AIza-google-key');
  assert.equal(fields.translateModel.value, 'gemini-4-neon');

  // Persist both profiles via Save All
  await fields.btnSaveAll.onclick();
  assert.equal(saved.translatePresetProfiles.custom.baseUrl, 'https://api.apikey.fan/v1/chat/completions');
  assert.equal(saved.translatePresetProfiles.custom.apiKey, 'sk-custom-relay');
  assert.equal(saved.translatePresetProfiles.custom.model, 'gemini-4-neon');
  assert.equal(saved.translatePresetProfiles.custom.reasoningEffort, 'low');
  assert.equal(saved.translatePresetProfiles.gemini_aistudio.apiKey, 'AIza-google-key');

  // DashScope region switch preserves cn key when returning from intl
  fields.dashscopeRegion.value = 'cn';
  fields.dashscopeRegion.onchange();
  assert.equal(fields.dashscopeApiKey.value, 'asr');

  // Danmaku provider switch preserves custom endpoint/key/model across dashscope_cn round-trip
  fields.danmakuProvider.value = 'custom';
  fields.danmakuProvider.onchange();
  fields.danmakuCustomBaseUrl.value = 'https://dm.example.org/v1/chat/completions';
  fields.danmakuCustomBaseUrl.oninput();
  fields.danmakuCustomApiKey.value = 'sk-dm-custom';
  fields.danmakuCustomModel.value = 'dm-model-x';
  fields.danmakuProvider.value = 'dashscope_cn';
  fields.danmakuProvider.onchange();
  fields.danmakuCustomModel.value = 'deepseek-v4.1-flash';
  fields.danmakuProvider.value = 'custom';
  fields.danmakuProvider.onchange();
  assert.equal(fields.danmakuCustomBaseUrl.value, 'https://dm.example.org/v1/chat/completions');
  assert.equal(fields.danmakuCustomApiKey.value, 'sk-dm-custom');
  assert.equal(fields.danmakuCustomModel.value, 'dm-model-x');

  // Rules backup import updates glossary, danmaku dict, and prompts without wiping live credentials.
  fields.translatePreset.value = 'openai';
  fields.translatePreset.onchange();
  fields.translateApiKey.value = 'keep-me';
  const backupJson = JSON.stringify({
    schema: 'biliqwen-rules-backup',
    version: 1,
    rules: {
      glossary: [{ id: 'g_b', source: '鸭科夫', target: '더코프', scope: '鸭科夫', enabled: true }],
      danmakuStaticDictByLang: { ko: '豪=굿!' },
      systemPrompt: 'Restored prompt {{target_lang}} {{video_tags}}'
    },
    preferences: { batchSize: 40 }
  });
  await fields.backupFileInput.onchange({
    target: { files: [{ async text() { return backupJson; } }] }
  });
  assert.equal(fields.translateApiKey.value, 'keep-me');
  assert.equal(fields.systemPrompt.value, 'Restored prompt {{target_lang}} {{video_tags}}');
  assert.equal(fields.batchSize.value, '40');
  assert.equal(saved.glossary.length, 1);
  assert.equal(saved.glossary[0].source, '鸭科夫');
  assert.equal(saved.danmakuStaticDictByLang.ko, '豪=굿!');
  assert.equal(saved.systemPrompt, 'Restored prompt {{target_lang}} {{video_tags}}');
});
