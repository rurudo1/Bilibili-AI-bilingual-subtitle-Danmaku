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
