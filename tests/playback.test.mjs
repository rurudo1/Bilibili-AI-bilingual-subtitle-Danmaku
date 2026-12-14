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
  const calls = [], log = [], errors = [];
  const document = {hidden:false, querySelector:()=>null, addEventListener(name, cb) {this[name] = cb}};
  const settings = mergeSettings({dashscopeApiKey:'offline', translateBaseUrl:'https://offline.invalid', ...patch});
  store = {biliqwen_settings: settings};
  const app = vm.createContext({
    chrome: {storage: {onChanged:{addListener: cb=>{app.change = cb}}},
      runtime: {onMessage: {addListener:cb=>{content = cb}},sendMessage: msg => {
        log.push(msg.type);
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
  return {app,api:app.api,video,document,calls,log,errors,change,idle};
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
