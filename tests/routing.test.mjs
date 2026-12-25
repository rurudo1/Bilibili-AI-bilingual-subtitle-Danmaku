import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';

const source = readFileSync(new URL('../content/page-bridge.js', import.meta.url), 'utf8');
const audio = name => ({ data: { dash: { audio: [{ baseUrl: 'https://offline.invalid/' + name }] } } });

function bridge(path, initial = {}) {
  const app = vm.createContext({
    URL, URLSearchParams, XMLHttpRequest: class {},
    location: new URL(path, 'https://www.bilibili.com'),
    document: { title: 'Test' }, history: { pushState() {}, replaceState() {} },
    __INITIAL_STATE__: initial, __playinfo__: audio('first'),
    addEventListener(name, cb) { app[name] = cb; },
    postMessage(msg) { app.last = msg; },
    async fetch() { return { ok: true, clone: () => ({ json: async () => app.response }) }; }
  });
  app.window = app;
  vm.runInContext(source, app);
  return {
    snapshot() {
      vm.runInContext("message({source:window, data:{source:'biliqwen-content',type:'REQUEST_PAGE_INFO'}})", app);
      return app.last.payload.snapshot;
    },
    navigate(path) {
      app.location = new URL(path, app.location);
      app.history.pushState();
    },
    async capture(url, response) {
      app.response = response;
      await app.fetch(url);
      await tick();
    }
  };
}

test('list oid + cid selects the correct part without reusing first-part audio or duration', async () => {
  const videoData = { aid: 88, bvid: 'BV123', cid: 123, duration: 300,
    pages: [{ cid: 123, duration: 100 }, { cid: 456, duration: 200 }] };
  const app = bridge('/list/999?oid=88&cid=456&token=private', { videoData });
  const snap = app.snapshot();
  assert.equal(snap.routeKey, 'av88::p=1::c=456');
  assert.equal(snap.url, 'https://www.bilibili.com/list/999');
  assert.equal(snap.cid, 456);
  assert.equal(snap.p, 2);
  assert.equal(snap.duration, 200);
  assert.equal(snap.audioStreams.length, 0);
  await app.capture('/x/player/playurl?bvid=BV999&cid=456', audio('wrong-video'));
  assert.equal(app.snapshot().audioStreams.length, 0);
  app.navigate('?oid=88&cid=456&p=1');
  assert.equal(app.snapshot().cid, 0);
  await app.capture('/x/player/playurl?avid=88&cid=456', audio('second'));
  assert.equal(app.snapshot().cid, 456);
  app.navigate('?oid=88&cid=999');
  assert.equal(app.snapshot().cid, 0);
  app.navigate('?oid=88&p=3');
  assert.equal(app.snapshot().cid, 0);
});

test('episode and season navigation matches episode IDs independently of BV IDs', async () => {
  const epInfo = { ep_id: 543, season_id: 10, cid: 123, bvid: 'BV123', duration: 1700000 };
  const app = bridge('/bangumi/play/ep543', { epInfo, epList: [{ id: 544, cid: 456, bvid: 'BV456' }] });
  assert.equal(app.snapshot().cid, 123);
  assert.equal(app.snapshot().bvid, 'BV123');
  assert.equal(app.snapshot().duration, 1700);
  app.navigate('/bangumi/play/ss10?ep_id=544');
  assert.equal(app.snapshot().routeKey, 'bangumi/play/ss10::ep=544::p=1');
  assert.equal(app.snapshot().cid, 456);
  assert.equal(app.snapshot().audioStreams.length, 0);
  app.navigate('/bangumi/play/ss11');
  assert.equal(app.snapshot().cid, 0);
  app.navigate('/bangumi/play/ep545');
  await app.capture('/pgc/player/web/v2/playurl?ep_id=546&cid=999', audio('preview'));
  assert.equal(app.snapshot().cid, 0);
  await app.capture('/pgc/player/web/v2/playurl?ep_id=545&cid=789', audio('current'));
  assert.equal(app.snapshot().cid, 789);
  assert.equal(app.snapshot().audioStreams[0].urls[0], 'https://offline.invalid/current');
});

test('late part response and unrelated previews cannot select a new route’s CID', async () => {
  const app = bridge('/video/BV123?p=1');
  const old = app.capture('/x/player/playurl?bvid=BV123&cid=123', audio('old'));
  app.navigate('?p=2');
  await old;
  await app.capture('/x/player/playurl?bvid=BV999&cid=999', audio('preview'));
  assert.equal(app.snapshot().cid, 0);
  await app.capture('/x/player/playurl?bvid=BV123&cid=456', audio('current'));
  assert.equal(app.snapshot().cid, 456);
});

test('video tags are extracted from initial state, detail/tag APIs, and guarded DOM without cross-video leaks', async () => {
  const initial = {
    videoData: { aid: 101, bvid: 'BV1AAA', cid: 111, title: '最会打的一集' },
    tags: [{ tag_name: '游戏实况' }, { tag_name: '双人联机版鸭科夫' }, { tag_name: '游戏实况' }]
  };
  const app = bridge('/video/BV1AAA', initial);
  assert.deepEqual(Array.from(app.snapshot().tags), ['游戏实况', '双人联机版鸭科夫']);

  // SPA navigate to a new video: never inherit previous video's tags!
  app.navigate('/video/BV1BBB');
  assert.deepEqual(Array.from(app.snapshot().tags), []);

  // Capture /view/detail with Tags
  await app.capture('/x/web-interface/wbi/view/detail?bvid=BV1BBB', {
    code: 0,
    data: {
      View: { aid: 202, bvid: 'BV1BBB', cid: 222, title: '斯内普第一课' },
      Tags: [{ tag_name: '哈利·波特' }, { tag_name: '鬼畜' }]
    }
  });
  assert.deepEqual(Array.from(app.snapshot().tags), ['哈利·波特', '鬼畜']);

  // A subsequent /view response without Tags must NOT wipe already-captured tags
  await app.capture('/x/web-interface/view?bvid=BV1BBB', {
    code: 0,
    data: { aid: 202, bvid: 'BV1BBB', cid: 222, title: '斯内普第一课' }
  });
  assert.deepEqual(Array.from(app.snapshot().tags), ['哈利·波特', '鬼畜']);

  // Separate /view/detail/tag capture updates a third video without touching BV1BBB
  app.navigate('/video/BV1CCC');
  await app.capture('/x/web-interface/view?bvid=BV1CCC', {
    code: 0,
    data: { aid: 303, bvid: 'BV1CCC', cid: 333, title: '野兽托邦实战' }
  });
  assert.deepEqual(Array.from(app.snapshot().tags), []);
  await app.capture('/x/web-interface/view/detail/tag?bvid=BV1CCC', {
    code: 0,
    data: [{ tag_name: '枪战版鹅鸭杀' }, { tag_name: '野兽托邦' }]
  });
  assert.deepEqual(Array.from(app.snapshot().tags), ['枪战版鹅鸭杀', '野兽托邦']);

  // Bangumi extracts mediaInfo title + styles only for matching season
  const bgm = bridge('/bangumi/play/ep543', {
    epInfo: { ep_id: 543, season_id: 10, cid: 123, share_copy: '第1话' },
    mediaInfo: { season_id: 10, title: '孤独摇滚！', styles: ['音乐', '日常'] }
  });
  assert.deepEqual(Array.from(bgm.snapshot().tags), ['孤独摇滚！', '音乐', '日常']);
  bgm.navigate('/bangumi/play/ss11');
  assert.deepEqual(Array.from(bgm.snapshot().tags), []);

  // DOM fallback reads video tags only when the rendered page title matches the current video
  const domCtx = vm.createContext({
    URL, URLSearchParams, XMLHttpRequest: class {},
    location: new URL('/video/BV1DOM', 'https://www.bilibili.com'),
    document: {
      title: '逃离塔科夫新手教学_哔哩哔哩_bilibili',
      querySelector: () => ({ textContent: '逃离塔科夫新手教学' }),
      querySelectorAll: () => [{ textContent: '逃离塔科夫' }, { textContent: 'FPS' }]
    },
    history: { pushState() {}, replaceState() {} },
    __INITIAL_STATE__: { videoData: { aid: 404, bvid: 'BV1DOM', cid: 444, title: '逃离塔科夫新手教学' } },
    addEventListener(name, cb) { domCtx[name] = cb; },
    postMessage(msg) { domCtx.last = msg; },
    async fetch() { return { ok: false }; }
  });
  domCtx.window = domCtx;
  vm.runInContext(source, domCtx);
  vm.runInContext("message({source:window, data:{source:'biliqwen-content',type:'REQUEST_PAGE_INFO'}})", domCtx);
  assert.deepEqual(Array.from(domCtx.last.payload.snapshot.tags), ['逃离塔科夫', 'FPS']);
  // Mismatched visible title (e.g. stale DOM mid-SPA-transition) must return []
  domCtx.document.querySelector = () => ({ textContent: '完全无关的旧视频标题' });
  vm.runInContext("message({source:window, data:{source:'biliqwen-content',type:'REQUEST_PAGE_INFO'}})", domCtx);
  assert.deepEqual(Array.from(domCtx.last.payload.snapshot.tags), []);
});
