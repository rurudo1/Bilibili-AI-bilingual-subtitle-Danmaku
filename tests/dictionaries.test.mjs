import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  getActiveGlossary, getAsrCacheSignature, getDanmakuCacheSignature,
  getDefaultDanmakuStaticText, getTranslateCacheSignature, mergeSettings
} from '../shared/config-esm.js';

test('legacy dictionary follows its own language across quick switches', () => {
  const custom = '好耶=Great!';
  const en = mergeSettings({ targetLanguage: 'en', danmakuStaticDictText: custom });
  const ko = mergeSettings({ ...en, targetLanguage: 'ko' });
  assert.equal(ko.danmakuStaticDictText, getDefaultDanmakuStaticText('ko'));
  assert.equal(mergeSettings({ ...ko, targetLanguage: 'en' }).danmakuStaticDictText, custom);
  assert.equal(mergeSettings({ ...ko, targetLanguage: 'fr' }).danmakuStaticDictText, '');
});

test('repair misplaced stock dictionaries without overwriting edits or empty dictionaries', () => {
  const stock = getDefaultDanmakuStaticText('ko');
  const dicts = { en: stock, ko: '', fr: stock + '\n好耶=Bravo' };
  const settings = mergeSettings({ targetLanguage: 'en', danmakuStaticDictByLang: dicts });
  assert.equal(settings.danmakuStaticDictText, getDefaultDanmakuStaticText('en'));
  assert.equal(settings.danmakuStaticDictByLang.fr, dicts.fr);
  assert.equal(mergeSettings({ ...settings, targetLanguage: 'ko' }).danmakuStaticDictText, '');
  assert.equal(dicts.en, stock);
});

test('only unedited Korean examples are excluded in other languages', () => {
  const settings = mergeSettings({ targetLanguage: 'en' });
  assert.deepEqual(getActiveGlossary(settings, null), []);
  settings.glossary[0].target = 'uploader';
  assert.deepEqual(getActiveGlossary(settings, null), [settings.glossary[0]]);
  assert.equal(getActiveGlossary(mergeSettings({}), null)[0].target, '업로더');
});

test('subtitle and danmaku cache keys follow the same active scopes as translation', () => {
  const meta = { title: '直播', owner: 'DemoUP', desc: '音乐会', tags: ['双人联机版鸭科夫', '野兽托邦'] };
  const term = { source: '乐队', target: 'band', enabled: true };
  const empty = mergeSettings({ glossary: [] });
  for (const scope of ['预告，DEMOup', '其他 | 音乐', '直播, 录播', '鸭科夫', '未命中']) {
    const settings = mergeSettings({ glossary: [{ ...term, scope }] });
    const matched = scope !== '未命中';
    assert.equal(getActiveGlossary(settings, meta).length, Number(matched));
    for (const signature of [getTranslateCacheSignature, getDanmakuCacheSignature]) {
      const key = signature(settings, meta.title, meta);
      assert.equal(key !== signature(empty, meta.title, meta), matched);
      assert.equal(key !== signature({ ...settings, onlyMatchedGlossary: false }, meta.title, meta), matched);
    }
  }
});

test('recognition changes invalidate ASR cache while default keys and credential rotations stay stable', () => {
  const signature = patch => getAsrCacheSignature(mergeSettings(patch));
  const original = signature({});
  assert.equal(original, '7dfeab7e');
  assert.equal(signature({ dashscopeApiKey: 'rotated' }), original);
  for (const patch of [
    { asrEnableItn: false }, { asrEnableWords: false }, { maxSentenceChars: 20 },
    { dashscopeRegion: 'intl' }, { asrExtraParamsJson: '{"vocabulary_id":"demo"}' }
  ]) {
    assert.notEqual(signature(patch), original);
  }
});
