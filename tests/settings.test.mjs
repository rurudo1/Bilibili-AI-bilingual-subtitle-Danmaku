import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  mergeSettings,
  getTranslateCacheSignature,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_USER_PROMPT
} from '../shared/config-esm.js';

test('new profiles keep full high-intensity subtitle prompts and conservative prefetch', () => {
  const settings = mergeSettings({});
  assert.equal(settings.batchSize, 60);
  assert.equal(settings.contextLines, 2);
  assert.equal(settings.prefetchLeadSeconds, 15);
  assert.equal(settings.danmakuBatchSize, 80);
  assert.equal(settings.danmakuEnabled, false);
  assert.equal(settings.subtitleDisableThinking, true);
  assert.equal(settings.allowAsrFallback, true);
  assert.equal(settings.asrUsdPerHour, '');
  assert.equal(settings.asrMonthlyMinutesLimit, 0);
  assert.match(settings.systemPrompt, /{{target_lang}}/);
  assert.match(settings.systemPrompt, /Profanity & Swearing Fidelity/);
  assert.match(settings.systemPrompt, /"translations":\[{"id":0,"text":/);
  assert.equal(settings.userPrompt.split('{{subtitles_json}}').length, 2);
  assert.ok(settings.userPrompt.includes('{{video_desc}}'));
});

test('stock prompt upgrades keep existing translation cache keys and user edits', () => {
  // Read the exact historical templates retained for migration without shipping a second copy.
  const source = readFileSync(new URL('../shared/config.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const templates = new Map([...source.matchAll(/const (LEGACY_(?:V1|SHORT)_\w+_PROMPT) = `([^`]+)`;/g)]
    .map(([, name, value]) => [name, value]));
  for (const [prefix, batchSize, expected] of [['V1', 20, '10440e9a'], ['SHORT', 45, 'f01fd075']]) {
    const stored = {
      systemPrompt: templates.get(`LEGACY_${prefix}_SYSTEM_PROMPT`),
      userPrompt: templates.get(`LEGACY_${prefix}_USER_PROMPT`),
      batchSize, contextLines: 4, prefetchLeadSeconds: 50
    };
    const upgraded = mergeSettings(stored);
    assert.equal(upgraded.systemPrompt, DEFAULT_SYSTEM_PROMPT);
    assert.equal(upgraded.userPrompt, DEFAULT_USER_PROMPT);
    assert.equal(upgraded.prefetchLeadSeconds, 50);
    // Signatures from the released ad9c886 and 17b1d13 settings.
    assert.equal(getTranslateCacheSignature(upgraded, '周末城市漫步'), expected);

    const custom = { ...stored, systemPrompt: stored.systemPrompt + ' Custom', userPrompt: stored.userPrompt + '\n' };
    const retained = mergeSettings(custom);
    assert.equal(retained.systemPrompt, custom.systemPrompt);
    assert.equal(retained.userPrompt, custom.userPrompt);
    assert.notEqual(getTranslateCacheSignature(retained, '周末城市漫步'), expected);
  }
});
