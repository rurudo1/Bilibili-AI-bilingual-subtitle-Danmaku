import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { mergeSettings } from '../shared/config-esm.js';
import { applySettingsPatch, credentialOrigins } from '../shared/settings-patch.js';

test('credentials stay with exact origins, including custom URLs and regional DashScope endpoints', () => {
  const current = mergeSettings({
    dashscopeApiKey: 'asr', translateApiKey: 'sub', danmakuCustomApiKey: 'dm',
    danmakuCustomBaseUrl: 'https://example.org/v1'
  });
  const same = applySettingsPatch(current, {
    translateBaseUrl: 'https://DASHSCOPE.aliyuncs.com:443/other',
    danmakuCustomBaseUrl: 'https://example.org/v2'
  });
  assert.equal(same.translateApiKey, 'sub');
  assert.equal(same.translateReuseDashscopeKey, true);
  assert.equal(same.danmakuCustomApiKey, 'dm');

  const changed = applySettingsPatch(current, {
    translateBaseUrl: 'https://dashscope.aliyuncs.com.example.org/',
    dashscopeRegion: 'intl', danmakuCustomBaseUrl: 'https://example.org:9443/v1'
  });
  assert.equal(changed.translateApiKey, '');
  assert.equal(changed.translateReuseDashscopeKey, false);
  assert.equal(changed.dashscopeApiKey, '');
  assert.equal(changed.danmakuCustomApiKey, '');
  assert.throws(() => applySettingsPatch(changed, { translateApiKey: 'stale' }, credentialOrigins(current)));
  const fresh = applySettingsPatch(changed, { translateApiKey: 'new' }, credentialOrigins(changed));
  assert.equal(fresh.translateApiKey, 'new');
  assert.equal(applySettingsPatch(fresh, { translateBaseUrl: 'http://dashscope.aliyuncs.com.example.org/' }).translateApiKey, '');

  // Per-provider profiles merge cleanly across patches and sanitize invalid URLs.
  const withCustom = applySettingsPatch(current, {
    translatePreset: 'custom',
    translateReuseDashscopeKey: false,
    translateBaseUrl: 'https://relay.example.org/v1/chat/completions',
    translateModel: 'gemini-4-neon',
    translateApiKey: 'sk-relay',
    translatePresetProfiles: {
      custom: {
        baseUrl: 'https://relay.example.org/v1/chat/completions',
        model: 'gemini-4-neon',
        apiKey: 'sk-relay',
        reuseDashscopeKey: false,
        reasoningEffort: 'low'
      },
      broken: {
        baseUrl: 'not-a-url',
        model: 'bad',
        apiKey: 'should-be-cleared',
        reuseDashscopeKey: true,
        reasoningEffort: ''
      }
    }
  });
  assert.equal(withCustom.translatePresetProfiles.custom.apiKey, 'sk-relay');
  assert.equal(withCustom.translatePresetProfiles.broken.apiKey, '');
  assert.equal(withCustom.translatePresetProfiles.broken.reuseDashscopeKey, false);
  const switchedToGoogle = applySettingsPatch(withCustom, {
    translatePreset: 'gemini_aistudio',
    translateBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    translateApiKey: 'AIza-google',
    translatePresetProfiles: {
      gemini_aistudio: {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
        model: 'gemini-4-hydrogen',
        apiKey: 'AIza-google',
        reuseDashscopeKey: false,
        reasoningEffort: 'low'
      }
    }
  });
  assert.equal(switchedToGoogle.translatePresetProfiles.custom.apiKey, 'sk-relay');
  assert.equal(switchedToGoogle.translatePresetProfiles.gemini_aistudio.apiKey, 'AIza-google');
});

test('worker merges concurrent patches and refuses cross-region danmaku reuse before fetch', async t => {
  let listener;
  const storage = { biliqwen_settings: { dashscopeApiKey: 'asr' } };
  globalThis.chrome = {
    runtime: {
      onInstalled: { addListener() {} }, onStartup: { addListener() {} },
      onMessage: { addListener(fn) { listener = fn; } }
    },
    storage: { local: {
      async get(key) { return { [key]: structuredClone(storage[key]) }; },
      async set(obj) { await nextTurn(); Object.assign(storage, structuredClone(obj)); }
    } }
  };
  t.after(() => { delete globalThis.chrome; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch'); });
  await import('../background/service-worker.js');
  const send = msg => new Promise(resolve => listener(msg, {}, resolve));
  const save = patch => send({ type: 'SAVE_SETTINGS', patch });
  const [, , , result] = await Promise.all([
    save({ targetLanguage: 'en' }),
    save({ fontSizeOrig: 20, danmakuStaticDictByLang: { ko: '韩=한국어' } }),
    save({ danmakuStaticDictByLang: { en: '英=English' } }),
    send({ type: 'GET_SETTINGS' })
  ]);
  assert.equal(result.settings.targetLanguage, 'en');
  assert.equal(result.settings.fontSizeOrig, 20);
  assert.equal(result.settings.danmakuStaticDictByLang.ko, '韩=한국어');
  assert.equal(result.settings.danmakuStaticDictText, '英=English');
  assert.equal(result.settings.dashscopeApiKey, 'asr');
  const testResult = await send({ type: 'TEST_DANMAKU_CONNECTION', settings: { danmakuProvider: 'dashscope_intl' } });
  assert.equal(testResult.ok, false);
  assert.match(testResult.error, /无法复用/);
  // A pre-fix profile may have both an unsafe reuse flag and a hidden key.
  Object.assign(storage.biliqwen_settings, {
    translateReuseDashscopeKey: true, translateBaseUrl: 'https://third.example.org', translateApiKey: 'hidden'
  });
  const legacy = (await send({ type: 'GET_SETTINGS' })).settings;
  assert.equal(legacy.translateReuseDashscopeKey, false);
  assert.equal(legacy.translateApiKey, '');
  assert.equal(legacy.dashscopeApiKey, 'asr');
  for (const type of ['TEST_TRANSLATE_CONNECTION', 'RUN_TRANSLATE_SLICE', 'TEST_DANMAKU_CONNECTION']) {
    const reply = await send({ type, settings: storage.biliqwen_settings });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /独立的翻译 API Key/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
