// Run with node --test tests/budget.mjs. No network or keys required.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  extractTokenCounts,
  getCurrentMonthKey,
  getMonthlyUsage,
  recordAsrUsage,
  recordLlmUsage,
  reserveAsrBudget,
  reserveLlmBudget
} from '../background/usage-tracker.js';

let data;
beforeEach(() => {
  data = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: structuredClone(data[key]) }),
        set: async (value) => Object.assign(data, structuredClone(value))
      }
    }
  };
});

// Synthetic prices make the expected amounts explicit and independent of vendor defaults.
const settings = {
  enforceBudgetLimit: true, monthlyBudgetUsd: 1, asrUsdPerHour: 3.6,
  customPriceInputPerM: 0, customPriceOutputPerM: 100
};
const model = 'offline-test';
const llm = (maxOutputTokens) => reserveLlmBudget({ settings, model, messages: [], maxOutputTokens });
const asr = (durationSeconds, opts = settings) => reserveAsrBudget({ settings: opts, durationSeconds });
const usage = (opts = settings) => getMonthlyUsage(undefined, opts);
const record = (tokens) => recordLlmUsage({ model, settings, usage: { completion_tokens: tokens } });

test('parallel requests cannot spend the same remaining budget', async () => {
  await record(9500); // $0.95 spent, two simultaneous $0.04 requests
  const attempts = await Promise.allSettled([llm(400), llm(400)]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(attempts.find(r => r.status === 'rejected').reason.message, /预算上限/);
  const release = attempts.find(r => r.status === 'fulfilled').value;
  try {
    assert.equal((await usage()).reservedUsd, 0.04);
    assert.equal((await getMonthlyUsage('2000-01', settings)).reservedUsd, 0);
    await record(100); // actual cost lower than estimated
  } finally {
    release();
    release();
  }
  assert.equal((await usage()).reservedUsd, 0);
  assert.equal((await usage()).totalUsd, 0.96);
  (await llm(400))(); // enough for one more request
});

test('ASR and LLM share the same monthly cap, including pending and unpriced calls', async () => {
  await record(8000);
  const release = await asr(150);
  try {
    const pending = await usage();
    assert.equal(pending.reservedAsrSeconds, 150);
    assert.equal(pending.reservedUsd, 0.15);
    await assert.rejects(llm(600), /预算上限/);
    await assert.rejects(asr(51), /预算上限/);
    await recordAsrUsage({ settings, durationSeconds: 150 });
  } finally {
    release();
  }
  const done = await usage();
  assert.equal(done.totalUsd, 0.95);
  assert.equal(done.asrUsd, 0.15);
  assert.equal(done.hasUnpricedAsr, false);
  assert.equal(done.reservedAsrSeconds, 0);
  await record(500);
  await assert.rejects(asr(1, { ...settings, asrUsdPerHour: '' }), /预算上限/);
  await assert.rejects(reserveLlmBudget({ settings: { monthlyBudgetUsd: 1 }, model }), /预算上限/);
});

test('ASR minute limit works independently, and an aborted request releases its hold', async () => {
  const opts = { enforceBudgetLimit: false, asrMonthlyMinutesLimit: 1 };
  const release = await asr(59.98, opts);
  try {
    await assert.rejects(asr(0.03, opts), /ASR 时长预算上限/);
  } finally {
    release();
  }
  (await asr(60, opts))();
  await recordAsrUsage({ durationSeconds: 59.98, settings: opts });
  await assert.rejects(asr(0.03, opts), /ASR 时长预算上限/);
  await assert.rejects(asr(NaN, opts), /时长/);
  assert.equal((await usage(opts)).hasUnpricedAsr, true);
});

test('unpriced history is flagged, including months created before ASR prices existed', async () => {
  const key = getCurrentMonthKey();
  data.biliqwen_usage_v1 = { [key]: { asrSeconds: 300, asrRequests: 2, byModel: {} } };
  const blank = { asrUsdPerHour: '' };
  (await reserveLlmBudget({ settings: blank, model }))();
  await recordLlmUsage({ settings: blank, model, usage: { prompt_tokens: 24 } });
  const unknown = await usage(blank);
  assert.equal(unknown.hasUnpricedModels, true);
  assert.equal(unknown.hasUnpricedAsr, true);
  assert.equal(unknown.totalUsd, 0);
  assert.equal((await usage({ asrUsdPerHour: 0 })).hasUnpricedAsr, false);
  assert.equal((await usage()).asrUsd, 0.30);
  await recordAsrUsage({ settings, durationSeconds: 300 });
  assert.equal((await usage(blank)).asrUsd, 0.60);
  assert.equal((await usage(blank)).hasUnpricedAsr, false);
});

test('reasoning tokens in a compatible API total are counted once', () => {
  assert.equal(extractTokenCounts({
    prompt_tokens: 10, completion_tokens: 20, thoughts_tokens: 5, total_tokens: 30
  }).outputTokens, 20);
  assert.equal(extractTokenCounts({
    promptTokenCount: 10, candidatesTokenCount: 15, thoughtsTokenCount: 5
  }).outputTokens, 20);
  assert.equal(extractTokenCounts({
    prompt_tokens: 10, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 5 }
  }).outputTokens, 20);
});

test('retain an existing spend limit even without a model breakdown', async () => {
  data.biliqwen_usage_v1 = { [getCurrentMonthKey()]: { totalUsd: 1 } };
  await assert.rejects(asr(1), /预算上限/);
  await assert.rejects(llm(1), /预算上限/);
});

test('cached input is visible and no universal cache discount is assumed', async () => {
  const prices = { ...settings, customPriceInputPerM: 100 };
  await recordLlmUsage({
    settings: prices, model, usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 850 } }
  });
  assert.equal((await usage(prices)).byModel[model].cachedTokens, 850);
  assert.equal((await usage(prices)).totalUsd, 0.10);
  await recordLlmUsage({ settings: {}, model, usage: { prompt_tokens: 24 } });
  assert.equal((await usage({})).hasUnpricedModels, true);
  assert.equal((await usage({})).totalUsd, 0.10);
});

test('one model can report subtitle and danmaku tokens separately', async () => {
  await recordLlmUsage({settings, model, kind:'subtitle', usage:{prompt_tokens:52,completion_tokens:17}});
  await recordLlmUsage({settings, model, kind:'danmaku', usage:{prompt_tokens:13,completion_tokens:8}});
  const item = (await usage()).byModel[model];
  assert.deepEqual(item.subtitle,{promptTokens:52,outputTokens:17});
  assert.deepEqual(item.danmaku,{promptTokens:13,outputTokens:8});
  assert.equal(item.promptTokens,65);
  assert.equal(item.outputTokens,25);
});
