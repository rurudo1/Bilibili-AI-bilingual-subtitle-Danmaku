import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { mergeSettings } from '../shared/config-esm.js';
import {
  translateSliceCues, translateDanmakuSlice, testTranslateConnection, testDanmakuConnection
} from '../background/translator.js';
import { getMonthlyUsage, recordLlmUsage } from '../background/usage-tracker.js';

let requests, handler;
const cues = n => Array.from({ length: n }, (_, i) => ({ start: i, end: i + 1, text: 'line-' + i }));
const settings = opts => mergeSettings({
  dashscopeApiKey: 'unused', batchSize: 2, translateConcurrency: 2,
  userPrompt: '{{context}}\n{{subtitles_json}}',
  danmakuUserPrompt: '{{danmaku_json}}',
  ...opts
});
const response = rows => Response.json({
  choices: [{ message: { content: JSON.stringify({
    translations: rows.map(({ id, text }) => ({ id, text: 'T-' + text }))
  }) } }],
  usage: { prompt_tokens: 50, completion_tokens: 10 }
});
const run = (n, overrides = {}, options = {}) => translateSliceCues({
  cues: cues(n), settings: settings(overrides), ...options
});

beforeEach(() => {
  const data = {};
  globalThis.chrome = { storage: { local: {
    async get(key) { return { [key]: structuredClone(data[key]) }; },
    async set(values) { Object.assign(data, structuredClone(values)); }
  } } };
  requests = [];
  handler = response;
  globalThis.fetch = async (_, options) => {
    const body = JSON.parse(options.body);
    const rows = JSON.parse(body.messages[1].content.split('\n').at(-1));
    requests.push({ body, rows });
    return handler(rows, body, requests.length);
  };
});

test('failure stops new work, waits for a paid sibling and reuses it on manual retry', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  handler = async (rows, body, call) => {
    if (call === 1) return new Response('failure', { status: 500 });
    await gate;
    return response(rows);
  };
  const completedBatches = [];
  const onBatchComplete = async (i, translated) => { await tick(); completedBatches[i] = translated; };
  let settled = false;
  const first = run(180, { batchSize: 45 }, { onBatchComplete }).finally(() => { settled = true; });
  const rejected = assert.rejects(first, /500/);
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(settled, false);
  release();
  await rejected;
  assert.equal(requests.length, 2);
  assert.deepEqual(Object.keys(completedBatches), ['1']);
  assert.equal((await getMonthlyUsage()).reservedUsd, 0);
  handler = response;
  const translated = await run(180, { batchSize: 45 }, { completedBatches });
  assert.equal(requests.length, 5);
  assert.equal((await getMonthlyUsage()).totalRequests, 4);
  assert.deepEqual(translated.map(c => c.trans), cues(180).map(c => 'T-' + c.text));
});

test('delayed sibling cannot start a retry after another worker failed', async () => {
  handler = async (rows, _, call) => {
    if (call === 1) return new Response('failure', { status: 500 });
    await tick();
    return response(rows.slice(0, 1));
  };
  await assert.rejects(run(12, { batchSize: 3 }), /500/);
  assert.equal(requests.length, 2);
  assert.equal((await getMonthlyUsage()).reservedUsd, 0);
});

test('zero context removes prior slice and rolling context in both modes', async () => {
  for (const translateConcurrency of [1, 2]) {
    await run(4, { contextLines: 0, translateConcurrency }, { initialContext: cues(4) });
  }
  assert.equal(requests.length, 4);
  for (const { body } of requests) assert.doesNotMatch(body.messages[1].content, /\[Orig\]/);
});

test('reuse requires matching text, timing, length and valid translations', async () => {
  const completedBatches = [];
  await run(10, {}, { onBatchComplete(i, chunk) { completedBatches[i] = chunk; } });
  requests = [];
  completedBatches[1][0].start++;
  completedBatches[2][1].text = 'stale';
  completedBatches[3].pop();
  completedBatches[4][0].trans = ' ';
  await run(10, { translateConcurrency: 1 }, { completedBatches });
  assert.equal(requests.length, 4);
  assert.match(requests[0].body.messages[1].content, /\[Trans\] T-line-1/);
  assert.equal(requests[0].rows[0].text, 'line-2');
});

test('batch size honors 1 and caps at 80; missing lines alone are retried', async () => {
  await run(2, { batchSize: 1 });
  await run(81, { batchSize: 100 });
  assert.deepEqual(requests.map(r => r.rows.length), [1, 1, 80, 1]);
  requests = [];
  handler = (rows, _, call) => response(call === 1 ? rows.filter(row => ![1, 4].includes(row.id)) : rows);
  const translated = await run(5, { batchSize: 5 });
  assert.deepEqual(requests[1].rows.map(r => r.text), ['line-1', 'line-4']);
  assert.deepEqual(translated.map(r => r.trans), cues(5).map(row => 'T-' + row.text));
});

test('explicit IDs override position and only complete 1..N replies are shifted', async () => {
  for (const offset of [0, 1]) {
    handler = rows => response(rows.reverse().map(({ id, text }) => ({ id: String(id + offset), text })));
    const translated = await run(3, { batchSize: 3 });
    assert.deepEqual(translated.map(c => c.trans), ['T-line-0', 'T-line-1', 'T-line-2']);
  }
  handler = rows => response(rows.slice(1).map(row => ({ ...row, id: row.id + 1 })));
  const ambiguous = await run(3, { batchSize: 3 });
  assert.ok(ambiguous.every(row => row.missing && row.trans === ''));
  assert.equal(requests.length, 3);
});

test('duplicate, empty, invalid and absent IDs do not shift numbered translations', async () => {
  const rows = [
    { id: 0, text: 'correct' }, { id: 1, text: 'a' }, { id: 1, text: 'b' },
    { id: 2, text: ' ' }, { id: null, text: 'incorrect' }, { text: 'no ID' }, { id: 72, text: 'bad' }
  ];
  handler = (_, __, call) => Response.json({ choices: [{ message: {
    content: JSON.stringify(call === 1 ? rows : [])
  } }] });
  const translated = await run(7, { batchSize: 7 });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].rows.map(c => c.text), cues(7).slice(1).map(c => c.text));
  assert.equal(translated[0].trans, 'correct');
  assert.ok(translated.slice(1).every(c => c.missing && c.trans === ''));
});

test('legacy response formats preserve numbering and never shift a short positional list', async () => {
  for (const content of ['["A","B"]', '{"2":"B","1":"A"}', '1. A\n2. B', '[{"id":1,"text":"B"},{"id":0,"text":"A"']) {
    handler = () => Response.json({ choices: [{ message: { content } }] });
    assert.deepEqual((await run(2)).map(row => row.trans), ['A', 'B']);
  }
  handler = () => Response.json({ choices: [{ message: { content: '["B"]' } }] });
  assert.ok((await run(2)).every(row => row.missing));
});

test('connection checks reject a successful HTTP response without a translation', async () => {
  handler = () => response([]);
  await assert.rejects(testTranslateConnection(settings()), /字幕译文/);
  await assert.rejects(testDanmakuConnection(settings()), /弹幕译文/);
});

test('one gap is retried once and an incomplete checkpoint resumes at just that line', async () => {
  const completedBatches = [];
  const options = { completedBatches, onBatchComplete(i, chunk) { completedBatches[i] = chunk; } };
  handler = (rows, _, call) => response(call === 1 ? rows.filter(row => row.id !== 2) : []);
  const translated = await run(5, { batchSize: 5 }, options);
  assert.deepEqual(translated[2], { ...cues(5)[2], missing: true, trans: '' });
  assert.equal(requests.length, 2);
  handler = response;
  const resumed = await run(5, { batchSize: 5 }, options);
  assert.deepEqual(requests.slice(1).map(r => r.rows), [[{ id: 0, text: 'line-2' }], [{ id: 0, text: 'line-2' }]]);
  assert.deepEqual(resumed.map(c => c.trans), cues(5).map(c => 'T-' + c.text));
});

test('a failed retry preserves translated lines, including unchanged proper names', async () => {
  const completedBatches = [];
  handler = (rows, _, call) => call === 1
    ? Response.json({ choices: [{ message: { content: JSON.stringify([rows[0]]) } }] })
    : new Response('failure', { status: 500 });
  const options = { completedBatches, onBatchComplete(i, chunk) { completedBatches[i] = chunk; } };
  await assert.rejects(run(2, {}, options), /500/);
  handler = response;
  const resumed = await run(2, {}, options);
  assert.deepEqual(requests[2].rows, [{ id: 0, text: 'line-1' }]);
  assert.deepEqual(resumed.map(c => c.trans), ['line-0', 'T-line-1']);
});

test('cancelled checkpoints cannot launch a following request', async () => {
  const controller = new AbortController();
  await assert.rejects(run(6, { translateConcurrency: 1 }, {
    signal: controller.signal, onBatchComplete: () => controller.abort()
  }), { name: 'AbortError' });
  assert.equal(requests.length, 1);
});

test('provider defaults suppress thinking only when permitted, and bound output', async () => {
  await run(1);
  await run(1, { subtitleDisableThinking: false });
  await run(1, { translateReasoningEffort: 'high' });
  await run(1, { translateBaseUrl: 'https://api.deepseek.com/v1/chat/completions', translateModel: 'deepseek-chat' });
  await run(1, { translateBaseUrl: 'https://offline.invalid', translateModel: 'unknown' });
  const [a, b, c, d, e] = requests.map(r => r.body);
  assert.equal(a.enable_thinking, false);
  assert.ok(a.max_completion_tokens >= 1024 && a.max_completion_tokens <= 8192);
  assert.equal(b.enable_thinking, undefined);
  assert.equal(c.enable_thinking, undefined);
  assert.equal(c.reasoning_effort, 'high');
  assert.deepEqual(d.thinking, { type: 'disabled' });
  assert.ok(d.max_tokens > 0);
  assert.equal(e.enable_thinking, undefined);
  assert.equal(e.max_tokens ?? e.max_completion_tokens, undefined);
});

test('unsupported thinking flag falls back once and reservations are released', async () => {
  handler = (rows, body) => body.enable_thinking === false
    ? new Response('unsupported enable_thinking', { status: 400 }) : response(rows);
  await run(4, { translateModel: 'qwen-plus-fallback', translateConcurrency: 1 });
  assert.equal(requests.length, 3);
  assert.equal((await getMonthlyUsage()).reservedUsd, 0);
});

test('quota, 5xx and transport errors do not split danmaku into paid sub-batches', async () => {
  const dm = () => translateDanmakuSlice({ settings: settings(), items: cues(30) });
  handler = () => new Response('insufficient_quota', { status: 429 });
  await assert.rejects(dm(), /429/);
  handler = () => new Response('failure', { status: 503 });
  await assert.rejects(dm(), /503/);
  handler = () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(dm(), /Failed to fetch/);
  assert.equal(requests.length, 3);
  assert.equal((await getMonthlyUsage()).reservedUsd, 0);
});

test('connection tests are subject to the same budget as playback', async () => {
  const opts = settings({ monthlyBudgetUsd: 1, customPriceInputPerM: 100, customPriceOutputPerM: 100 });
  await recordLlmUsage({ settings: opts, model: 'qwen-plus', usage: { prompt_tokens: 10000 } });
  await assert.rejects(testTranslateConnection(opts), /预算上限/);
  await assert.rejects(testDanmakuConnection(opts), /预算上限/);
  assert.equal(requests.length, 0);
});

test('DashScope rejects a limit field once, then uses the alternate field for every batch', async () => {
  handler = (rows, body) => body.max_completion_tokens
    ? Response.json({ error: { code: 'unsupported_parameter', param: 'max_completion_tokens' } }, { status: 400 })
    : response(rows);
  await run(4, { translateModel: 'qwen-plus-legacy', translateConcurrency: 1 });
  const [first, fallback, next] = requests.map(r => r.body);
  assert.equal(requests.length, 3);
  assert.ok(first.max_completion_tokens > 0);
  assert.equal(fallback.max_tokens, first.max_completion_tokens);
  assert.equal(next.max_tokens, fallback.max_tokens);
  assert.equal((await getMonthlyUsage()).reservedUsd, 0);
});

test('only explicit option rejections can remove both output fields', async () => {
  handler = (rows, body) => {
    const field = body.max_completion_tokens ? 'max_completion_tokens' : body.max_tokens ? 'max_tokens' : '';
    return field ? new Response('Unsupported parameter ' + field, { status: 422 }) : response(rows);
  };
  await run(4, { translateModel: 'qwen-flash-incompatible', translateConcurrency: 1 });
  assert.equal(requests.length, 4);
  handler = () => new Response('max_completion_tokens exceeds the context window', { status: 400 });
  await assert.rejects(run(1), /400/);
  assert.equal(requests.length, 5);
});

test('429 backoff is interruptible when a sibling fails, with no second HTTP attempt', async () => {
  handler = async (rows, _, n) => {
    if (n === 1) return new Response('rate limit', { status: 429 });
    await tick();
    return new Response('failure', { status: 500 });
  };
  await assert.rejects(run(8), /500/);
  assert.equal(requests.length, 2);
  assert.equal((await getMonthlyUsage()).reservedUsd, 0);
});

test('a structured incompatible-option response is cached for just that model', async () => {
  handler = (rows, body) => body.reasoning_effort
    ? Response.json({ error: { code: 'unsupported_parameter', message: 'not supported', param: 'reasoning_effort' } }, { status: 422 })
    : response(rows);
  await run(4, { translateConcurrency: 1, translateReasoningEffort: 'low', translateModel: 'qwen-plus-custom' });
  assert.deepEqual(requests.map(r => r.body.reasoning_effort), ['low', undefined, undefined]);
  handler = response;
  await run(1, { translateReasoningEffort: 'low', translateModel: 'qwen-plus' });
  assert.equal(requests[3].body.reasoning_effort, 'low');
});

test('default subtitle and danmaku prompts inject video tags into system and user messages', async () => {
  const stockSettings = mergeSettings({ dashscopeApiKey: 'unused', batchSize: 10, translateConcurrency: 1 });
  const videoMeta = {
    title: '最会打的一集',
    desc: '双人联机实战',
    tags: ['游戏实况', '双人联机版鸭科夫', '野兽托邦']
  };
  await translateSliceCues({ cues: cues(1), settings: stockSettings, videoMeta });
  await translateDanmakuSlice({
    items: [{ text: '这把稳了', time: 10 }],
    subtitleContext: [],
    settings: stockSettings,
    videoMeta
  });
  await translateSliceCues({ cues: cues(1), settings: stockSettings, videoMeta: { title: '无标签视频' } });

  assert.equal(requests.length, 3);
  const [subReq, dmReq, emptyTagReq] = requests.map(r => r.body.messages);
  assert.match(subReq[0].content, /Video Tags \(游戏实况, 双人联机版鸭科夫, 野兽托邦\)/);
  assert.match(subReq[1].content, /Video Tags: 游戏实况, 双人联机版鸭科夫, 野兽托邦/);
  assert.match(dmReq[0].content, /Video Tags \(游戏实况, 双人联机版鸭科夫, 野兽托邦\)/);
  assert.match(dmReq[1].content, /Video Tags: 游戏实况, 双人联机版鸭科夫, 野兽托邦/);
  assert.match(emptyTagReq[1].content, /Video Tags: \(None\)/);
});
