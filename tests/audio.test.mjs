import test from 'node:test';
import assert from 'node:assert/strict';
import '../content/audio-slicer.js';
import { fetchAndParseTranscription } from '../background/dashscope-asr.js';

const { BiliAudioSlicer, readAudioResponse } = globalThis.BiliQwenSlicer;
function partial(bytes, range) {
  return new Response(bytes, { status: 206, headers: { 'Content-Range': 'bytes ' + range } });
}

test('audio ranges reject 200, shifted, truncated and oversized responses, including worker fetches', async () => {
  const bytes = new Uint8Array([1, 2]);
  for (const worker of [false, true]) {
    const read = response => readAudioResponse(response, '2-3', worker);
    assert.deepEqual(await read(partial(bytes, '2-3/4')), bytes);
    await assert.rejects(read(new Response(bytes)), /206/);
    await assert.rejects(read(partial(bytes, '0-1/4')), /范围/);
    await assert.rejects(read(partial(bytes, '2-3/3')), /范围/);
    await assert.rejects(read(partial(bytes.slice(0, 1), '2-3/4')), /不完整/);
    await assert.rejects(read(partial(new Uint8Array(3), '2-3/4')), /范围/);
  }
  const cors = new Response(bytes, {status: 206});
  Object.defineProperty(cors, 'type', {value: 'cors'});
  assert.deepEqual(await readAudioResponse(cors, '2-3'), bytes);
});

test('whole audio downloads stop at the byte limit, even if content length is missing', async () => {
  const chunk = new Uint8Array(1024 * 1024);
  for (const [worker, mib] of [[false, 64], [true, 40]]) {
    let reads = 0;
    let cancelled = 0;
    const stream = () => new ReadableStream({
      pull(controller) { reads++; controller.enqueue(chunk); },
      cancel() { cancelled++; }
    }, { highWaterMark: 0 });
    const headers = {'Content-Length': String(mib * chunk.length + 1)};
    await assert.rejects(readAudioResponse(new Response(stream(), {headers}), '', worker), /MiB/);
    assert.equal(reads, 0);
    await assert.rejects(readAudioResponse(new Response(stream()), '', worker), /MiB/);
    assert.equal(reads, mib + 1);
    assert.equal(cancelled, 2);
  }
});

test('each DASH stream and backup is initialized using its own byte ranges', async t => {
  const index = new Uint8Array(44);
  const view = new DataView(index.buffer);
  view.setUint32(0, 44);
  index.set([115,105,100,120], 4); // sidx
  view.setUint32(16, 1000);
  view.setUint16(30, 1);
  view.setUint32(32, 100);
  view.setUint32(36, 5000);
  const streams = [
    { urls: ['a'], initialization: '0-9', indexRange: '10-53' },
    { urls: ['b', 'backup'], initialization: '0-19', indexRange: '20-63' }
  ];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url, {headers: {Range}}) => {
    if (!Range) throw Error('unexpected whole file download');
    const range = Range.slice(6);
    const [start, end] = range.split('-').map(Number);
    const bytes = url === 'backup' && start === 20 ? index : new Uint8Array(end - start + 1);
    return partial(bytes, range + '/164');
  });
  const slicer = new BiliAudioSlicer(streams, null, 5);
  assert.equal((await slicer.initialize()).mode, 'dash_sidx');
  assert.equal(slicer.activeUrl, 'backup');
  assert.equal(slicer.initBytes.length, 20);
  assert.equal(slicer.sidxSegments[0].startByte, 64);
});

test('word timestamps preserve original spacing and punctuation, even when word alignment fails', async t => {
  const text = 'Hello, everyone! This is just a test.';
  const words = text.replace(/[,.!]/g, '').split(' ').map((text, i) => ({
    text, begin_time: i * 500, end_time: i * 500 + 490
  }));
  const sentence = {text, words, begin_time: 0, end_time: 3500};
  t.mock.method(globalThis, 'fetch', async () => Response.json({transcripts: [{sentences: [sentence]}]}));
  const read = () => fetchAndParseTranscription('offline', 8, 14);
  const parts = await read();
  assert.ok(parts.length > 1);
  assert.equal(parts[0].start, 8);
  assert.equal(parts.map(part => part.text).join(' '), text);
  words[2].text = 'wrong';
  assert.deepEqual(await read(), [{text, start: 8, end: 11.5}]);
});

test('only a valid ASR sentence list may produce a silent result', async t => {
  let data = {sentences: []};
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  const read = () => fetchAndParseTranscription('offline', 0, 34);
  assert.deepEqual(await read(), []);
  for (data of [null, {error: 'failed'}, {transcripts: [{}]}, {sentences: [null]},
    {sentences: [{text: 'bad', begin_time: 100, end_time: 90}]}]) {
    await assert.rejects(read(), /转写结果格式异常/);
  }
});
