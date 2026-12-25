// Exercise the real content script, service worker, translation code and usage tracker
// with structured-cloned messages, deterministic model responses and an in-memory DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { mergeSettings } from '../shared/config-esm.js';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const noop = () => {};
let worker, content, store, request;
globalThis.chrome = {
  storage: {local: {
    get: async key => ({[key]: structuredClone(store[key])}),
    set: async patch => Object.assign(store, structuredClone(patch))
  }},
  runtime: {onMessage: {addListener: cb => {worker = cb}},
    onStartup: {addListener: noop}, onInstalled: {addListener: noop}},
  tabs: {sendMessage: async (tabId, msg, options) => {
    assert.equal(tabId, 8);
    assert.equal(options.documentId, 'doc');
    return new Promise(resolve => content(structuredClone(msg), {}, resolve));
  }}
};
globalThis.fetch = (...args) => request(...args);
await import('../background/service-worker.js');

function setup(patch = {}, db = new Map()) {
  const video = {currentTime: 0, paused: false, duration: 3600};
  const calls = [], rawMessages = [], log = [], errors = [];
  const document = {hidden:false, querySelector:()=>null, addEventListener(name, cb) {this[name] = cb}};
  const settings = mergeSettings({dashscopeApiKey:'offline', translateReuseDashscopeKey:false, translateApiKey:'offline', translateBaseUrl:'https://offline.invalid', ...patch});
  store = {biliqwen_settings: settings};
  const app = vm.createContext({
    chrome: {storage: {onChanged:{addListener: cb=>{app.change = cb}}},
      runtime: {onMessage: {addListener:cb=>{content = cb}},sendMessage: msg => {
        log.push(msg.type);
        if (msg.type === 'RUN_SLICE_ASR' && app.asr) return Promise.resolve(app.asr(msg.sliceIndex));
        return new Promise(resolve => worker(structuredClone(msg),{tab:{id:8},documentId:'doc'},resolve));
      }}},
    document, video, settings, TextDecoder, setTimeout, clearTimeout, addEventListener:noop,
    console:{log:noop,warn:noop,error:(...args)=>errors.push(args)},
    BiliSubtitleOverlay:class {constructor() {return new Proxy({}, {get:()=>noop})}}
  });
  app.window = app;
  for (const path of ['shared/config.js','content/audio-slicer.js','content/cache.js','content/danmaku-manager.js']) {
    vm.runInContext(source(path),app);
  }
  Object.assign(app.BiliQwenCache,{
    async getAsrSlice(key) {return structuredClone(db.get(key))},
    async putAsrSlice(rec) {db.set(rec.key, structuredClone(rec)); return true},
    async getTransSlice(key) {return structuredClone(db.get(key))},
    async putTransSlice(rec) {db.set(rec.key, structuredClone(rec)); return true},
    async deleteTransSlice(key) {return db.delete(key)}
  });
  const main = source('content/content-main.js');
  vm.runInContext(main.replace('  bootstrap();', `
    settings=window.settings; videoEl=video; isEnabled=true;
    currentSnapshot={title:'offline',cid:123,duration:3600}; currentVideoKey='offline:123';
    activeOfficialTrack={id:7};
    officialSourceCues=Array.from({length:1200},(_,i)=>({start:i*3,end:i*3+2,text:'原文'+i}));
    slices=buildSlicePlan(3600,settings);
    danmakuManager.mount=()=>{};
    window.api={
      merged:()=>mergedCues, pick:pickBestOfficialTrack,
      setSnapshotTags: tags => { currentSnapshot.tags = tags; },
      useAsr() {
        activeOfficialTrack=null; officialSourceCues=null;
        slicer={extractSliceWavBase64:async()=>({isSilent:false})};
      },
      busy:()=>inFlightSlices.size, state:i=>sliceStates.get(i), schedule:scheduleForCurrentTime,
      toggle:toggleEnabled, seek:onSeeked, slice:ensureSliceReady,
      init(gate, noTrack=false) {
        activeOfficialTrack=null; officialSourceCues=null; slices=[];
        currentSnapshot.hasOfficialSubtitles=!noTrack;
        currentSnapshot.officialSubtitles=noTrack?[]:[{id:7,lan:'zh',subtitle_url:'https://offline.invalid/cc'}];
        requestPageInfo=async()=>currentSnapshot;
        fetchOfficialSubtitleCues=async()=>{await gate;return [{start:0,end:2,text:'原文'}]};
        return scheduleForCurrentTime(true);
      }
    };
  `),app);
  request = async (url, opt) => {
    assert.equal(url,'https://offline.invalid');
    const {messages} = JSON.parse(opt.body);
    const rows = JSON.parse(messages[1].content.split('\n').at(-1));
    const index = calls.length;
    calls.push(rows);
    rawMessages.push(messages);
    const custom = await app.onFetch?.(index,opt.signal);
    return custom || Response.json({choices:[{message:{content:JSON.stringify({
      translations:rows.map(({id,text})=>({id,text:'译文'+text}))
    })}}]});
  };
  const idle = async () => {
    for(let i=0;i<100;i++){await tick(); if(!app.api.busy()) return}
    assert.fail('scheduler did not settle');
  };
  function change(patch) {
    const next = store.biliqwen_settings = {...store.biliqwen_settings,...patch};
    app.change({biliqwen_settings:{newValue:next}},'local');
  }
  return {app,api:app.api,video,document,calls,rawMessages,log,errors,change,idle};
}

test('one hour of official captions uses 25 requests and replay uses none', async () => {
  const db = new Map();
  for (const expected of [25,0]) {
    const {api,video,idle,calls,errors} = setup({},db);
    for (const t of [0,...Array.from({length:24},(_,i)=>75+i*150)]) {
      video.currentTime=t;
      await Promise.all([api.schedule(),api.schedule()]);
      await idle();
    }
    assert.deepEqual(errors,[]);
    assert.equal(calls.length,expected);
    assert.equal(calls.flat().length,expected ? 1200 : 0);
    assert.equal(db.size,25);
    assert.equal(api.state(24).status,'ready');
  }
});

test('a failed slice survives reload and sends only missing batches', async () => {
  const db = new Map();
  const first = setup({batchSize: 10}, db);
  first.app.onFetch=async index => {
    if (index === 0) return new Response('failed',{status:500});
    await tick();
  };
  await first.api.slice(0);
  assert.equal(first.api.state(0).status,'error');
  assert.equal(first.calls.length,2);
  await first.api.schedule(); await first.idle();
  assert.equal(first.calls.length,2);
  const retry = setup({batchSize: 10}, db);
  await retry.api.slice(0);
  assert.deepEqual(retry.calls.map(rows=>rows[0].text),['原文0','原文20']);
  assert.equal(retry.api.state(0).cues[10].trans,'译文原文10');
  assert.equal(db.size,1);
});

test('turning off during subtitle initialization prevents later paid work', async () => {
  const {api,log,calls}=setup();
  const gate=Promise.withResolvers();
  const loading=api.init(gate.promise);
  await tick(); await api.toggle(false);
  gate.resolve(); await loading; await tick();
  assert.ok(log.includes('CANCEL_SUBTITLE_JOBS'));
  assert.ok(!log.includes('RUN_TRANSLATE_SLICE'));
  assert.equal(calls.length,0);
});

test('new prefetch boundary, disabled prefetch, and paused playback', async () => {
  for(const lead of [0,15]){
    const {api,video,calls,idle}=setup({prefetchLeadSeconds:lead});
    for(const t of [0,25,59,60]){
      video.currentTime=t; video.paused=t===60;
      await api.schedule(); await idle();
      assert.equal(calls.length,1);
    }
    video.paused=false;
    await api.schedule(); await idle();
    assert.equal(calls.length,lead>0?2:1);
  }
});

test('hidden tabs and hidden subtitles pause, original-only retains source without translating',async()=>{
  const {api,document,change,calls,idle}=setup();
  document.hidden=true; document.visibilitychange();
  await api.schedule(); await idle();
  change({displayMode:'hidden'});
  document.hidden=false; document.visibilitychange(); await idle();
  change({displayMode:'orig_only'}); await idle();
  assert.equal(api.state(0).cues[0].text,'原文0');
  assert.equal(calls.length,0);
  change({displayMode:'trans_only'}); await idle();
  assert.equal(calls.length,1);
  assert.equal(api.state(0).cues[0].trans,'译文原文0');
});

test('a seek burst cancels the stale slice and translates the final destination only',async()=>{
  const {app,api,video,calls,idle}=setup({prefetchLeadSeconds:0});
  let aborted=false;
  app.onFetch=(index, signal)=>index===0 && new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>{aborted=true; reject(signal.reason)},{once:true});
  });
  await api.schedule(); await tick();
  for(const t of [195,345,495,645]) {video.currentTime=t; api.seek(); await api.schedule()}
  assert.equal(calls.length,1);
  await delay(350); await idle();
  assert.equal(aborted,true);
  assert.equal(calls.length,2);
  assert.equal(calls[1][0].text,'原文175');
});

test('automatic ASR fallback can be turned off even with stored credentials', async()=>{
  const {api,log,calls}=setup({allowAsrFallback:false,preferOfficialSubtitles:false});
  await api.init(null,true); await tick();
  assert.equal(calls.length,0);
  assert.ok(!log.includes('RUN_SLICE_ASR'));
});

test('only missing lines survive as pending work after reload and never count as ready', async () => {
  const db = new Map();
  const { app, api, calls } = setup({}, db);
  app.onFetch = index => Response.json({choices:[{message:{content:JSON.stringify({
    translations: calls[index].filter(row => row.text !== '原文9').map(row => ({id: row.id, text: '译'+row.text}))
  })}}]});
  await api.slice(0);
  assert.deepEqual(calls.map(batch => batch.length), [25,1]);
  assert.equal(api.state(0).status, 'error');
  assert.match(api.state(0).error, /1 行未译/);
  assert.equal(api.merged()[9].trans, '');
  assert.equal(api.merged()[9].missing, true);
  assert.equal(api.merged()[10].trans, '译原文10');
  assert.equal(db.size, 1);
  assert.ok([...db.keys()][0].endsWith('::partial'));
  await api.schedule();
  assert.equal(calls.length, 2);
  const retry = setup({}, db);
  await retry.api.slice(0);
  assert.deepEqual(retry.calls.flat().map(row => row.text), ['原文9']);
  assert.equal(retry.api.state(0).status, 'ready');
  assert.equal(retry.api.merged()[9].trans, '译文原文9');
  assert.equal(db.size, 1);
  assert.ok(![...db.keys()][0].endsWith('::partial'));
  const replay = setup({}, db);
  await replay.api.slice(0);
  assert.equal(replay.calls.length, 0);
});

test('drifting ASR cuts keep the crossing sentence once in either seek direction', async () => {
  for (const order of [[0,1],[1,0]]) {
    const { app, api, calls } = setup();
    api.useAsr();
    app.asr = i => ({ok:true, sentences:i ? [
      {start:71,end:74,text:'前片填充'}, {start:74.25,end:75.55,text:'跨片'}, {start:76,end:78,text:'后句'}
    ] : [
      {start:71,end:74,text:'前句'}, {start:74.45,end:75.75,text:'跨片'}, {start:76,end:78,text:'后片填充'}
    ]});
    for (const i of order) await api.slice(i);
    assert.deepEqual(Array.from(api.merged(), c => c.text), ['前句','跨片','后句']);
    assert.deepEqual(Array.from(api.merged(), c => c.trans), ['译文前句','译文跨片','译文后句']);
    assert.equal(calls.flat().filter(c => c.text === '跨片').length, 1);
  }
});

test('automatic selection prefers the source language and respects the AI track switch', () => {
  const tracks = [
    {lan:'en',subtitle_url:'en.json'}, {lan:'ai-zh-CN',isAi:true,subtitle_url:'auto.json'}
  ];
  const { api } = setup({targetLanguage:'en',asrLanguage:'zh'});
  assert.equal(api.pick(tracks).lan, 'ai-zh-CN');
  assert.equal(api.pick([...tracks,{lan:'zh-Hans',subtitle_url:'zh.json'}]).lan, 'zh-Hans');
  assert.equal(setup({useBilibiliAiSubtitles:false}).api.pick(tracks).lan, 'en');
});

test('a rolled-back IndexedDB write does not discard a recovery checkpoint', async () => {
  let attempts = 0;
  const indexedDB = {open() {
    const req = {};
    queueMicrotask(() => {
      if (++attempts === 1) return req.onerror();
      req.result = {transaction() {
        const tx = {objectStore:()=>({put() {
          const put = {};
          queueMicrotask(() => { put.onsuccess?.(); tx.onabort?.(); });
          return put;
        }})};
        return tx;
      }};
      req.onsuccess();
    });
    return req;
  }};
  const context = vm.createContext({indexedDB});
  context.window = context;
  vm.runInContext(source('content/cache.js'), context);
  const cache = context.BiliQwenCache;
  assert.equal(await cache.putTransSlice({key:'demo'}), false);
  assert.equal(await cache.putTransSlice({key:'demo'}), false);
  assert.equal(attempts, 2);
});

test('manual slice clicks can translate more than two slices in parallel and survive small seeks', async()=>{
  const {app,api,video,calls,idle}=setup({prefetchLeadSeconds:0});
  const gates = [0,1,2,3].map(()=>Promise.withResolvers());
  app.onFetch = index => gates[index] && gates[index].promise.then(()=>null);

  const jobs = [
    api.slice(1, { forceRetry: true, manual: true }),
    api.slice(2, { forceRetry: true, manual: true }),
    api.slice(3, { forceRetry: true, manual: true }),
    api.slice(4, { forceRetry: true, manual: true })
  ];
  await tick(); await tick();
  assert.equal(api.busy(), 4);
  assert.equal(calls.length, 4);

  // Small seek inside slice 0 must NOT cancel manually triggered pre-translations
  video.currentTime = 10;
  api.seek();
  await delay(350);
  assert.equal(api.busy() >= 4, true);

  for (const g of gates) g.resolve();
  await Promise.all(jobs);
  await idle();
  for (const idx of [1,2,3,4]) {
    assert.equal(api.state(idx).status, 'ready');
  }
});

test('hiding a tab preserves already-paid in-flight slices and caches them without starting new ones', async()=>{
  const db = new Map();
  const {app,api,document,video,calls,idle}=setup({prefetchLeadSeconds:15}, db);
  const gate = Promise.withResolvers();
  let aborted = false;
  app.onFetch = (index, signal) => {
    if (index !== 0) return null;
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return gate.promise.then(() => null);
  };

  await api.schedule();
  await tick();
  assert.equal(calls.length, 1);

  // Switch away to another tab while slice 0 is already in flight
  document.hidden = true;
  document.visibilitychange();
  // Attempting to schedule slice 1 while hidden must NOT launch new paid work
  video.currentTime = 100;
  await api.schedule();
  assert.equal(calls.length, 1);
  assert.equal(aborted, false);

  // Already-paid slice 0 finishes while tab is hidden and saves cleanly into IndexedDB cache!
  gate.resolve();
  await idle();
  assert.equal(aborted, false);
  assert.equal(api.state(0).status, 'ready');
  assert.equal(db.size, 1);
  assert.equal(calls.length, 1);
});

test('snapshot video tags flow end-to-end into subtitle translation prompts', async () => {
  const { api, rawMessages } = setup({ prefetchLeadSeconds: 0 });
  api.setSnapshotTags(['游戏实况', '双人联机版鸭科夫', '野兽托邦']);
  await api.slice(0);
  assert.equal(rawMessages.length, 1);
  assert.match(rawMessages[0][0].content, /Video Tags \(游戏实况, 双人联机版鸭科夫, 野兽托邦\)/);
  assert.match(rawMessages[0][1].content, /Video Tags: 游戏实况, 双人联机版鸭科夫, 野兽托邦/);
});
