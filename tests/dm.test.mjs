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
    const {app, manager, cache, sizes} = setup({danmakuBatchSize: 10});
    app.intercept = () => {
      if (mode === 'off') app.settings.danmakuEnabled = false;
      if (mode === 'hidden') app.document.hidden = true;
      if (mode === 'seek') app.videoEl.currentTime = 300;
    };
    await app.ensureDanmakuSliceReady(0);
    assert.deepEqual(sizes(), [10], mode);
    if (mode === 'hidden') {
      // Already-paid first batch is preserved & checkpointed so returning to the tab does not double-bill!
      assert.equal(manager.getTranslation('测试弹幕0'), 'ok');
      assert.equal(cache.size, 1);
    }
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

test('switching videos discards stale bridge chunks and stops the old range scan', async () => {
  const {app} = setup();
  app.atob = atob;
  const m = new app.BiliQwenDanmaku.BiliDanmakuManager();
  m.resetForVideo(1);
  let finish, calls = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const old = m.getDanmakusInRange(0, 400, () => { calls++; return pending; });
  m.resetForVideo(2);
  finish({chunks: [{base64: 'CgM6AXg=', isPartial: false}]});
  assert.equal((await old).length, 0);
  assert.equal(calls, 1);
  assert.equal(m.segments.size, 0);
});

test('stale segment bodies cannot replace a new pending request after A → B → A', async () => {
  const {app} = setup();
  app.AbortController = AbortController;
  const m = new app.BiliQwenDanmaku.BiliDanmakuManager();
  const bodies = [];
  app.fetch = async (url, {signal}) => ({
    ok: true, arrayBuffer: () => new Promise(resolve => bodies.push({signal, resolve}))
  });
  m.resetForVideo(1);
  const old = m.getDanmakusInRange(0, 10);
  await tick();
  m.resetForVideo(2);
  m.resetForVideo(1);
  const fresh = m.getDanmakusInRange(0, 10);
  assert.equal(bodies[0].signal.aborted, true);
  bodies[0].resolve(new Uint8Array([10, 3, 58, 1, 120]).buffer);
  assert.equal((await old).length, 0);
  assert.equal(m.hasAllSegmentsLoaded(0, 10), false);
  const shared = m.getDanmakusInRange(0, 10);
  await tick();
  assert.equal(bodies.length, 2);
  bodies[1].resolve(new Uint8Array([10, 3, 58, 1, 121]).buffer);
  assert.equal((await fresh)[0].content, 'y');
  assert.equal((await shared)[0].content, 'y');
});

test('normal playback skips full DOM rescans and translation reset clears panel-only marks', () => {
  const {app, manager} = setup();
  const node = { dataset: { bqPanelPushed: '旧弹幕' } };
  app.document.querySelectorAll = selector => selector.includes('data-bq-panel-pushed') ? [node] : [];
  manager.enabled = true;
  manager.observedContainer = {isConnected: true};
  manager.observer = {};
  manager.panelEl = {dataset: {}};
  manager.panelQueue.push({text: '旧弹幕', addedAtMs: Date.now()});
  manager.setTranslation('旧弹幕', 'old');
  let scans = 0;
  manager.decorateExistingDomDanmakus = () => scans++;
  for (let i = 0; i < 60; i++) manager.onTimeUpdate(i / 4);
  assert.equal(scans, 0);
  manager.clearTranslations();
  assert.equal(manager.getTranslation('旧弹幕'), null);
  assert.equal(manager.panelQueue.length, 0);
  assert.equal(node.dataset.bqPanelPushed, undefined);
});
