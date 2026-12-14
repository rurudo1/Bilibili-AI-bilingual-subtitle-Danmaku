// Offline coverage for the content script. No browser, network, or API key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const main = source('content/content-main.js');
const start = main.indexOf('  function getEffectiveDanmakuSlices()');
const end = main.indexOf('  async function scheduleForCurrentTime(', start);
assert.ok(start > 0 && end > start);

function setup(options = {}, cache = new Map()) {
  const calls = [];
  const app = vm.createContext({
    console, TextDecoder, setTimeout, clearTimeout, document: {hidden: false},
    currentSnapshot: {cid: 123, title: 'Demo'}, currentVideoKey: 'demo:123',
    videoEl: {currentTime: 1, duration: 600, paused: false}, isEnabled: false,
    extensionInvalidated: false, seekTimer: null, slices: [], sliceStates: new Map(), mergedCues: [],
    pendingHighLikeRescue: new Map(), highLikeRescueTimer: null, highLikeRescueSeq: 0,
    officialSourceCues: null, overlay: {renderDanmakuSlices() {}},
    requestDanmakuSegFromBridge() {}, diag() {}, refreshOverlayBilling() {}, updateUiStatus() {},
    async safeSendMessage(message) {
      assert.equal(message.type, 'RUN_TRANSLATE_DANMAKU');
      calls.push(message);
      const error = await app.intercept?.(message);
      if (error) return {ok: false, error};
      return {ok: true, dict: Object.fromEntries(message.items.map(d => [d.text, 'ok']))};
    }
  });
  app.window = app;
  for (const file of ['shared/config.js', 'content/audio-slicer.js', 'content/cache.js', 'content/danmaku-manager.js']) {
    vm.runInContext(source(file), app);
  }
  app.Config = app.BiliQwenConfig;
  app.settings = app.Config.mergeSettings({dashscopeApiKey: 'offline', danmakuEnabled: true,
    danmakuMaxPerSec: 1, ...options});
  app.Cache = Object.assign(app.BiliQwenCache, {
    async getDanmakuSlice(key) {return cache.get(key)},
    async putDanmakuSlice(record) {cache.set(record.key, record)}
  });
  app.buildSlicePlan = app.BiliQwenSlicer.buildSlicePlan;
  const manager = app.danmakuManager = new app.BiliQwenDanmaku.BiliDanmakuManager();
  manager.getDanmakusInRange = async (a,b) => Array.from({length: b-a}, (_,i) =>
    ({time: a+i, content: '测试弹幕' + (a+i), weight: 5}));
  manager.decorateExistingDomDanmakus = () => {};
  manager.hasAllSegmentsLoaded = () => true;
  vm.runInContext(main.slice(start, end), app);
  return {app, manager, calls, cache, sizes: () => calls.map(c => c.items.length)};
}

test('DM honors batch size and prefetch lead, including zero', async () => {
  const {app, sizes} = setup({danmakuBatchSize: 80, prefetchLeadSeconds: 15});
  app.scheduleDanmakuForCurrentTime();
  await tick();
  assert.deepEqual(sizes(), [75]);
  app.videoEl.currentTime = 60;
  app.scheduleDanmakuForCurrentTime();
  await tick();
  assert.deepEqual(sizes(), [75,80,70]);
  app.videoEl.currentTime = 224;
  app.settings.prefetchLeadSeconds = 0;
  app.scheduleDanmakuForCurrentTime();
  await tick();
  assert.deepEqual(sizes(), [75,80,70]);
  app.videoEl.currentTime = 225;
  app.settings.danmakuBatchSize = 120;
  app.scheduleDanmakuForCurrentTime();
  await tick();
  assert.deepEqual(sizes(), [75,80,70,120,30]);
});

test('switching off, hiding the tab or seeking stops subsequent DM batches', async () => {
  for (const mode of ['off', 'hidden', 'seek']) {
    const {app, sizes} = setup({danmakuBatchSize: 10});
    app.intercept = () => {
      if (mode === 'off') app.settings.danmakuEnabled = false;
      if (mode === 'hidden') app.document.hidden = true;
      if (mode === 'seek') app.videoEl.currentTime = 300;
    };
    await app.ensureDanmakuSliceReady(0);
    assert.deepEqual(sizes(), [10], mode);
  }
});

test('capture notifications cannot trigger translation during a seek or its debounce window', async () => {
  const {app, calls} = setup();
  app.videoEl.seeking = true;
  app.scheduleDanmakuForCurrentTime();
  app.videoEl.seeking = false;
  app.seekTimer = 1;
  app.scheduleDanmakuForCurrentTime();
  await tick();
  assert.equal(calls.length, 0);
});

test('cancelled requests cannot write into a later session', async () => {
  const {app, manager, cache} = setup();
  const gate = Promise.withResolvers();
  app.intercept = () => gate.promise;
  const oldTask = app.ensureDanmakuSliceReady(0);
  await tick();
  app.resetDanmakuJobs();
  assert.equal(manager.inflightSlices.size, 0);
  gate.resolve();
  await oldTask;
  assert.equal(manager.translations.size, 0);
  assert.equal(cache.size, 0);
});

test('regular and high-like rescue requests share normalized text in both directions', async () => {
  for (const rescueFirst of [true, false]) {
    const {app, manager, calls} = setup();
    const gate = Promise.withResolvers();
    app.intercept = () => gate.promise;
    const rescue = () => {
      manager.onMissingHighLike('测试弹幕1！！', 1);
      clearTimeout(app.highLikeRescueTimer);
      return app.flushPendingHighLikeRescue();
    };
    const regular = () => app.ensureDanmakuSliceReady(0);
    const first = rescueFirst ? rescue() : regular();
    await tick();
    const second = rescueFirst ? regular() : rescue();
    await tick();
    gate.resolve();
    await Promise.all([first, second]);
    const dispatched = calls.flatMap(message => message.items.map(d => d.text));
    assert.equal(dispatched.length, 75);
    assert.equal(dispatched.filter(text => /^测试弹幕1！*$/.test(text)).length, 1);
    assert.equal(manager.getTranslation('测试弹幕1'), 'ok');
    assert.ok(manager.processedSlices.has(0));
  }
});

test('429 stops dispatch and replay reuses already completed batches', async () => {
  const {app, manager, cache, calls, sizes} = setup({danmakuBatchSize: 30});
  app.intercept = () => calls.length === 2 ? '翻译接口报错 (429)' : '';
  await app.ensureDanmakuSliceReady(0);
  assert.deepEqual(sizes(), [30,30]);
  assert.equal(manager.failedSlices.get(0).permanent, true);
  const replay = setup({danmakuBatchSize: 30}, cache);
  await replay.app.ensureDanmakuSliceReady(0);
  assert.deepEqual(replay.sizes(), [30,15]);
});

test('ordinary selection respects fractional per-second rates and preserves high-like items', async () => {
  for (const rate of [0.2, 0.8]) {
    const {app, manager} = setup({danmakuMaxPerSec: rate});
    const items = await manager.getDanmakusInRange(0, 100);
    items.push({time: 5, content: '测试高赞弹幕', isHighLike: true, weight: 0});
    const {llmItems} = manager.selectCandidatesForSlice(items, app.settings, {});
    assert.equal(llmItems.length, rate * 100 + 1);
    assert.ok(llmItems.some(d => d.isHighLike));
  }
});
