import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_USER_PROMPT,
  DEFAULT_DANMAKU_SYSTEM_PROMPT,
  DEFAULT_DANMAKU_USER_PROMPT,
  mergeSettings
} from '../shared/config-esm.js';
import {
  BACKUP_SCHEMA,
  applyRulesBackupToSettings,
  createRulesBackup,
  parseRulesBackup
} from '../shared/backup.js';

test('rules backup exports glossary, multi-lang danmaku dicts, prompts and preferences without API keys or endpoints', () => {
  const full = mergeSettings({
    dashscopeApiKey: 'sk-secret-asr',
    dashscopeRegion: 'intl',
    dashscopeCustomBaseUrl: 'https://private-asr.example.com',
    translatePreset: 'custom',
    translateReuseDashscopeKey: false,
    translateApiKey: 'sk-secret-sub',
    translateBaseUrl: 'https://relay.example.com/v1/chat/completions',
    translateModel: 'gemini-4-neon',
    danmakuProvider: 'custom',
    danmakuCustomBaseUrl: 'https://dm-relay.example.com/v1/chat/completions',
    danmakuCustomApiKey: 'sk-secret-dm',
    danmakuCustomModel: 'deepseek-v4.1-flash',
    translatePresetProfiles: {
      custom: {
        baseUrl: 'https://saved-profile.example.com/v1/chat/completions',
        model: 'gemini-4-neon',
        apiKey: 'sk-saved-profile-key',
        reuseDashscopeKey: false,
        reasoningEffort: 'low'
      }
    },
    dashscopeRegionProfiles: {
      cn: { apiKey: 'sk-saved-cn-asr', customBaseUrl: '', asrModel: 'qwen-audio-3.1-asr-flash-filetrans' }
    },
    danmakuProviderProfiles: {
      custom: { customModel: 'x', customBaseUrl: 'https://saved-dm.example.com/v1', customApiKey: 'sk-saved-dm-key' }
    },
    targetLanguage: 'ko',
    batchSize: 55,
    systemPrompt: 'Custom system {{target_lang}} {{video_tags}}',
    userPrompt: 'Custom user {{subtitles_json}}',
    glossary: [{ id: 'g9', source: '鸭科夫', target: '더코프', scope: '鸭科夫', enabled: true }],
    danmakuStaticDictByLang: {
      ko: '豪|豪听=굿!',
      en: '好耶=Yay!'
    }
  });

  const backup = createRulesBackup(full, '2026-12-25T04:00:00.000Z');
  const serialized = JSON.stringify(backup);

  assert.equal(backup.schema, BACKUP_SCHEMA);
  assert.equal(backup.exportedAt, '2026-12-25T04:00:00.000Z');
  assert.equal(backup.rules.glossary.length, 1);
  assert.equal(backup.rules.glossary[0].source, '鸭科夫');
  assert.equal(backup.rules.danmakuStaticDictByLang.ko, '豪|豪听=굿!');
  assert.equal(backup.rules.danmakuStaticDictByLang.en, '好耶=Yay!');
  assert.equal(backup.rules.systemPrompt, 'Custom system {{target_lang}} {{video_tags}}');
  assert.equal(backup.preferences.batchSize, 55);

  // Never leak any credentials or endpoint URLs into the backup JSON.
  for (const secret of [
    'sk-secret-asr',
    'sk-secret-sub',
    'sk-secret-dm',
    'sk-saved-profile-key',
    'sk-saved-cn-asr',
    'sk-saved-dm-key',
    'private-asr.example.com',
    'relay.example.com',
    'dm-relay.example.com',
    'saved-profile.example.com',
    'saved-dm.example.com'
  ]) {
    assert.equal(serialized.includes(secret), false, `backup leaked ${secret}`);
  }
});

test('restoring a rules backup preserves current credentials, strips injected keys, and upgrades legacy default prompts', () => {
  const current = mergeSettings({
    dashscopeApiKey: 'sk-live-asr',
    translatePreset: 'custom',
    translateReuseDashscopeKey: false,
    translateBaseUrl: 'https://api.apikey.fan/v1/chat/completions',
    translateApiKey: 'sk-live-sub',
    translateModel: 'gemini-4-neon',
    danmakuProvider: 'dashscope_cn',
    danmakuCustomModel: 'deepseek-v4.1-flash',
    glossary: [{ id: 'old', source: '旧词', target: 'old', scope: '', enabled: true }],
    danmakuStaticDictByLang: { ja: '草=ｗｗｗ' }
  });

  // Even if a crafted backup file tries to inject API keys or endpoints, they must be ignored.
  const craftedBackup = {
    schema: BACKUP_SCHEMA,
    version: 1,
    rules: {
      glossary: [
        { id: 'g1', source: '奖杯', target: '트로피', scope: '鸭科夫', enabled: true },
        { source: '', target: 'invalid' }
      ],
      danmakuStaticDictByLang: { ko: '心生爱慕=설레서 반해버림💘\n豪=굿!' },
      systemPrompt: 'Custom prompt {{target_lang}} {{video_tags}}',
      userPrompt: 'Custom user {{video_tags}}\n{{subtitles_json}}'
    },
    preferences: {
      dashscopeApiKey: 'sk-evil',
      translateApiKey: 'sk-evil',
      translateBaseUrl: 'https://evil.example.com',
      danmakuCustomApiKey: 'sk-evil',
      batchSize: 999, // clamped to 80
      prefetchLeadSeconds: 0,
      danmakuEnabled: true,
      displayMode: 'invalid_mode' // ignored
    }
  };

  const { patch, summary } = parseRulesBackup(JSON.stringify(craftedBackup));
  assert.equal(summary.glossaryCount, 1);
  assert.deepEqual(summary.danmakuLangs, ['ko']);
  assert.equal(summary.promptCount, 2);
  assert.equal('dashscopeApiKey' in patch, false);
  assert.equal('translateApiKey' in patch, false);
  assert.equal('translateBaseUrl' in patch, false);
  assert.equal('displayMode' in patch, false);
  assert.equal(patch.batchSize, 80);
  assert.equal(patch.prefetchLeadSeconds, 0);

  const restored = applyRulesBackupToSettings(current, patch);
  assert.equal(restored.dashscopeApiKey, 'sk-live-asr');
  assert.equal(restored.translateApiKey, 'sk-live-sub');
  assert.equal(restored.translateBaseUrl, 'https://api.apikey.fan/v1/chat/completions');
  assert.equal(restored.translateModel, 'gemini-4-neon');
  assert.equal(restored.danmakuProvider, 'dashscope_cn');
  assert.equal(restored.glossary.length, 1);
  assert.equal(restored.glossary[0].source, '奖杯');
  assert.equal(restored.danmakuStaticDictByLang.ko, '心生爱慕=설레서 반해버림💘\n豪=굿!');
  assert.equal(restored.danmakuStaticDictByLang.ja, '草=ｗｗｗ');
  assert.equal(restored.systemPrompt, 'Custom prompt {{target_lang}} {{video_tags}}');
  assert.equal(restored.danmakuSystemPrompt, DEFAULT_DANMAKU_SYSTEM_PROMPT);
  assert.equal(restored.danmakuUserPrompt, DEFAULT_DANMAKU_USER_PROMPT);
  assert.equal(restored.danmakuEnabled, true);
  assert.equal(restored.displayMode, current.displayMode);

  // Also ensure stock prompts in a backup stay valid with latest defaults.
  const stockBackup = createRulesBackup(mergeSettings({}));
  const { patch: stockPatch } = parseRulesBackup(stockBackup);
  const stockRestored = applyRulesBackupToSettings(current, stockPatch);
  assert.equal(stockRestored.systemPrompt, DEFAULT_SYSTEM_PROMPT);
  assert.equal(stockRestored.userPrompt, DEFAULT_USER_PROMPT);
});

test('parseRulesBackup rejects malformed JSON, wrong schemas and empty objects', () => {
  assert.throws(() => parseRulesBackup('{broken json'), /JSON/);
  assert.throws(() => parseRulesBackup(JSON.stringify({ schema: 'other-tool' })), /不支持/);
  assert.throws(() => parseRulesBackup(JSON.stringify({ dashscopeApiKey: 'sk-only' })), /未找到/);
});
