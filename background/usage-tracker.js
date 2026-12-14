const STORAGE_KEY = 'biliqwen_usage_v1';

// Reference USD prices per 1M tokens (input / output incl. thinking).
// Ordered from more specific model names to broader families so substring matching never collides.
export const MODEL_PRICING_USD_PER_M = [
  // Google Gemini 4 & 3.x & 2.x
  { match: 'gemini-4-neon', input: 3.0, output: 15.0 },
  { match: 'gemini-4.0-neon', input: 3.0, output: 15.0 },
  { match: 'gemini-4-hydrogen', input: 1.5, output: 7.5 },
  { match: 'gemini-4.0-hydrogen', input: 1.5, output: 7.5 },
  { match: 'gemini-4-carbon', input: 4.0, output: 20.0 },
  { match: 'gemini-4-argon', input: 4.0, output: 20.0 },
  { match: 'gemini-3.8-flash', input: 0.75, output: 3.75 },
  { match: 'gemini-3.7-flash', input: 0.75, output: 3.75 },
  { match: 'gemini-3.6-flash', input: 0.75, output: 3.75 },
  { match: 'gemini-3.5-flash-lite', input: 0.3, output: 2.5 },
  { match: 'gemini-3.1-flash-lite', input: 0.3, output: 2.5 },
  { match: 'gemini-3.1-pro', input: 2.0, output: 12.0 },
  { match: 'gemini-3-pro', input: 2.0, output: 12.0 },
  { match: 'gemini-3-flash', input: 0.5, output: 3.0 },
  { match: 'gemini-3.0-flash', input: 0.5, output: 3.0 },
  { match: 'gemini-2.5-pro', input: 1.25, output: 10.0 },
  { match: 'gemini-2.5-flash-lite', input: 0.1, output: 0.4 },
  { match: 'gemini-2.5-flash', input: 0.3, output: 2.5 },
  { match: 'gemini-2.0-flash-lite', input: 0.075, output: 0.3 },
  { match: 'gemini-2.0-flash', input: 0.1, output: 0.4 },

  // OpenAI GPT
  { match: 'gpt-5-nano', input: 0.05, output: 0.4 },
  { match: 'gpt-5-mini', input: 0.25, output: 2.0 },
  { match: 'gpt-5', input: 1.25, output: 10.0 },
  { match: 'gpt-4.1-nano', input: 0.1, output: 0.4 },
  { match: 'gpt-4.1-mini', input: 0.4, output: 1.6 },
  { match: 'gpt-4.1', input: 2.0, output: 8.0 },
  { match: 'gpt-4o-mini', input: 0.15, output: 0.6 },
  { match: 'gpt-4o', input: 2.5, output: 10.0 },

  // DeepSeek
  { match: 'deepseek-reasoner', input: 0.55, output: 2.19 },
  { match: 'deepseek-r1', input: 0.55, output: 2.19 },
  { match: 'deepseek-v4.1-flash', input: 0.14, output: 0.42 },
  { match: 'deepseek-v4-pro', input: 0.42, output: 1.68 },
  { match: 'deepseek-chat', input: 0.27, output: 1.1 },
  { match: 'deepseek-v3', input: 0.27, output: 1.1 },
  { match: 'deepseek-v4', input: 0.27, output: 1.1 },

  // Alibaba Qwen (DashScope reference USD equivalent)
  { match: 'qwen3.5-max', input: 0.34, output: 1.35 },
  { match: 'qwen3-max', input: 0.34, output: 1.35 },
  { match: 'qwen-max', input: 0.34, output: 1.35 },
  { match: 'qwen3.5-plus', input: 0.11, output: 0.28 },
  { match: 'qwen3-plus', input: 0.11, output: 0.28 },
  { match: 'qwen-plus', input: 0.11, output: 0.28 },
  { match: 'qwen-mt', input: 0.1, output: 0.3 },
  { match: 'qwen3.5-flash', input: 0.04, output: 0.12 },
  { match: 'qwen3-flash', input: 0.04, output: 0.12 },
  { match: 'qwen-flash', input: 0.04, output: 0.12 },
  { match: 'qwen-turbo', input: 0.04, output: 0.12 },

  // Anthropic Claude (via OpenAI-compatible proxies)
  { match: 'claude-haiku', input: 0.8, output: 4.0 },
  { match: 'claude-3-5-haiku', input: 0.8, output: 4.0 },
  { match: 'claude-sonnet', input: 3.0, output: 15.0 },
  { match: 'claude-3-7-sonnet', input: 3.0, output: 15.0 },
  { match: 'claude-3-5-sonnet', input: 3.0, output: 15.0 }
];

export function getCurrentMonthKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function parseOptionalPrice(val) {
  if (val === '' || val === null || val === undefined) return NaN;
  const trimmed = String(val).trim();
  if (!trimmed) return NaN;
  const num = Number(trimmed);
  return Number.isFinite(num) && num >= 0 ? num : NaN;
}

export function hasCustomPricing(settings) {
  if (!settings) return false;
  return (
    Number.isFinite(parseOptionalPrice(settings.customPriceInputPerM)) &&
    Number.isFinite(parseOptionalPrice(settings.customPriceOutputPerM))
  );
}

export function resolveModelPricing(modelName, settings, fallbackModelName = '') {
  const customIn = parseOptionalPrice(settings && settings.customPriceInputPerM);
  const customOut = parseOptionalPrice(settings && settings.customPriceOutputPerM);

  if (Number.isFinite(customIn) && Number.isFinite(customOut)) {
    return { input: customIn, output: customOut, known: true, isCustom: true, estimated: false };
  }

  const candidates = [modelName, fallbackModelName]
    .map((n) => String(n || '').trim().toLowerCase())
    .filter(Boolean);

  for (const raw of candidates) {
    const stripped = raw.replace(/^.*\//, '');
    for (const row of MODEL_PRICING_USD_PER_M) {
      if (stripped.includes(row.match) || raw.includes(row.match)) {
        return { input: row.input, output: row.output, known: true, isCustom: false, estimated: false };
      }
    }
  }
  return { input: 0, output: 0, known: false, isCustom: false, estimated: true };
}

export function estimateTextTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.round(cjk * 0.85 + other * 0.28));
}

export function extractTokenCounts(usage, fallbackInputText = '', fallbackOutputText = '') {
  let promptTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let estimatedTokens = false;

  if (usage && typeof usage === 'object') {
    promptTokens =
      Number(usage.prompt_tokens) ||
      Number(usage.input_tokens) ||
      Number(usage.promptTokenCount) ||
      0;

    cachedTokens =
      Number(usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) ||
      Number(usage.cached_tokens) ||
      Number(usage.cachedContentTokenCount) ||
      0;
    if (cachedTokens > promptTokens) cachedTokens = promptTokens;

    const rawCompletion =
      Number(usage.completion_tokens) ||
      Number(usage.output_tokens) ||
      Number(usage.candidatesTokenCount) ||
      0;

    const totalTokens =
      Number(usage.total_tokens) ||
      Number(usage.totalTokenCount) ||
      0;

    const thoughtsTokens =
      Number(usage.thoughts_tokens) ||
      Number(usage.thoughtsTokenCount) ||
      0;

    const reasoningDetails =
      Number(usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens) ||
      Number(usage.reasoning_tokens) ||
      0;

    // Some relays include thoughts in completion_tokens and expose the same count separately.
    // Trust an explicit total when available. Native Gemini splits candidates and thoughts.
    const hasCompletion = usage.completion_tokens != null || usage.output_tokens != null;
    outputTokens = Math.max(
      rawCompletion,
      hasCompletion && totalTokens > promptTokens ? thoughtsTokens : rawCompletion + thoughtsTokens,
      reasoningDetails,
      totalTokens > promptTokens ? totalTokens - promptTokens : 0
    );
  }

  if (promptTokens <= 0 && outputTokens <= 0 && (fallbackInputText || fallbackOutputText)) {
    promptTokens = estimateTextTokens(fallbackInputText);
    outputTokens = estimateTextTokens(fallbackOutputText);
    estimatedTokens = true;
  }

  return { promptTokens, cachedTokens, outputTokens, estimatedTokens };
}

export function calculateCostUsd(
  promptTokens,
  billableOutputTokens,
  modelName,
  settings,
  fallbackModelName = '',
  cachedTokens = 0
) {
  const price = resolveModelPricing(modelName, settings, fallbackModelName);
  const totalIn = Math.max(0, Number(promptTokens) || 0);
  const cached = Math.min(totalIn, Math.max(0, Number(cachedTokens) || 0));
  // Cache discounts vary by provider. Budget at the configured input rate unless a
  // provider-specific cache price is known, and keep cache hits visible separately.
  const inCost = (totalIn / 1_000_000) * price.input;
  const outCost = (Math.max(0, Number(billableOutputTokens) || 0) / 1_000_000) * price.output;
  return {
    usd: inCost + outCost,
    inCost,
    outCost,
    cachedTokens: cached,
    price
  };
}

function emptyMonthRecord(monthKey) {
  return {
    month: monthKey,
    totalUsd: 0,
    totalPromptTokens: 0,
    totalOutputTokens: 0,
    totalRequests: 0,
    asrSeconds: 0,
    asrRequests: 0,
    asrPricedSeconds: 0,
    asrUsd: 0,
    hasUnpricedAsr: false,
    hasEstimatedTokens: false,
    hasUnpricedModels: false,
    byModel: {}
  };
}

let writeChain = Promise.resolve();
// Shared by every tab in the MV3 service worker. Active requests own reservations
// only for their lifetime. Failed/aborted attempts leave no persisted phantom cost.
const reservations = new Set();

function serializeWrite(fn) {
  writeChain = writeChain.then(fn, fn);
  return writeChain;
}

function asrCostUsd(seconds, settings) {
  const rate = parseOptionalPrice(settings?.asrUsdPerHour);
  return Number.isFinite(rate) ? seconds * rate / 3600 : null;
}

// Check and hold in the same serialized queue used to commit actual usage.
// Payment may differ from these local estimates (provider tokenization, discounts,
// unsupported model aliases or an interrupted response).
function reserveBudget(settings, usd, asrSeconds = 0) {
  const checkUsd = settings.enforceBudgetLimit !== false;
  const minuteLimit = Number(settings.asrMonthlyMinutesLimit) || 0;
  if (!checkUsd && !(asrSeconds > 0 && minuteLimit > 0)) return Promise.resolve(() => {});
  return serializeWrite(async () => {
    const month = getCurrentMonthKey();
    const usage = await getMonthlyUsage(month, settings);
    const limit = Math.max(0.1, Number(settings.monthlyBudgetUsd) || 10);
    const used = usage.totalUsd + usage.reservedUsd;
    if (checkUsd && (used >= limit || used + usd > limit + 1e-10)) {
      throw new Error(
        `预计将达到或超过本月预算上限 ($${limit.toFixed(2)})，已用及预留 $${used.toFixed(4)}，本次预估 $${usd.toFixed(4)}`
      );
    }
    if (asrSeconds > 0 && minuteLimit > 0 &&
        usage.asrSeconds + usage.reservedAsrSeconds + asrSeconds > minuteLimit * 60 + 1e-8) {
      throw new Error(`本次识别将超过本月 ASR 时长预算上限（${minuteLimit} 分钟）`);
    }
    const hold = { month, usd, asrSeconds };
    reservations.add(hold);
    return () => { reservations.delete(hold); };
  });
}

export async function reserveLlmBudget({ settings = {}, model, messages, maxOutputTokens }) {
  const input = estimateTextTokens(JSON.stringify(messages || []));
  // A caller-supplied output ceiling gives a better bound. Without one, allow
  // room for language expansion and the JSON wrapper in short translations.
  const limit = Number(maxOutputTokens);
  const output = Number.isFinite(limit) && limit > 0 ? limit : Math.max(256, Math.ceil(input * 1.5));
  const { usd } = calculateCostUsd(input, output, model, settings);
  return reserveBudget(settings, usd);
}

export async function reserveAsrBudget({ settings = {}, durationSeconds }) {
  const seconds = Number(durationSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('无法确定音频时长，已暂停 ASR 请求');
  return reserveBudget(settings, asrCostUsd(seconds, settings) ?? 0, seconds);
}

/**
 * Re-evaluate stored monthly usage with current pricing rules so:
 * - Setting custom unit prices immediately updates the displayed USD total.
 * - Previously unrecognized model names automatically pick up newly added pricing entries.
 * - Unpriced models are flagged (`priceKnown: false`) instead of silently showing $0.00.
 */
export function enrichUsageWithPricing(rawRec, settings) {
  const rec = Object.assign(emptyMonthRecord(rawRec.month || getCurrentMonthKey()), rawRec || {});
  const byModel = {};
  const customActive = hasCustomPricing(settings);
  const priorLlmUsd = Math.max(0, rec.totalUsd - rec.asrUsd);
  const pricedAsr = asrCostUsd(rec.asrSeconds, settings);
  rec.hasUnpricedAsr = pricedAsr === null && rec.asrSeconds > rec.asrPricedSeconds;
  rec.asrUsd = Number((pricedAsr ?? rec.asrUsd).toFixed(6));
  let totalUsd = rec.asrUsd;
  let hasUnpricedModels = false;

  for (const [modelKey, info] of Object.entries(rec.byModel || {})) {
    const m = Object.assign(
      {
        promptTokens: 0,
        outputTokens: 0,
        requests: 0,
        subtitleRequests: 0,
        danmakuRequests: 0,
        usd: 0,
        estimatedTokens: false
      },
      info || {}
    );
    const calc = calculateCostUsd(m.promptTokens, m.outputTokens, modelKey, settings);
    const storedUsd = Number(m.usd) || 0;
    let effectiveUsd = storedUsd;

    if (customActive) {
      effectiveUsd = Number(calc.usd.toFixed(6));
    } else if (calc.price.known && storedUsd === 0 && (m.promptTokens > 0 || m.outputTokens > 0)) {
      effectiveUsd = Number(calc.usd.toFixed(6));
    }

    if (!calc.price.known && (m.promptTokens > 0 || m.outputTokens > 0) &&
        (effectiveUsd === 0 || m.hasUnpricedRequests)) {
      hasUnpricedModels = true;
    }

    m.usd = effectiveUsd;
    m.priceKnown = calc.price.known || (effectiveUsd > 0 && !m.hasUnpricedRequests);
    m.priceInput = calc.price.input;
    m.priceOutput = calc.price.output;
    byModel[modelKey] = m;
    totalUsd += effectiveUsd;
  }

  rec.byModel = byModel;
  // Honor an existing monthly total even if its model breakdown is incomplete.
  if (!customActive || !Object.keys(byModel).length) totalUsd = Math.max(totalUsd, rec.asrUsd + priorLlmUsd);
  rec.totalUsd = Number(totalUsd.toFixed(6));
  rec.hasUnpricedModels = hasUnpricedModels;
  return rec;
}

export async function getMonthlyUsage(monthKey = getCurrentMonthKey(), settings = null) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const all = (data && data[STORAGE_KEY]) || {};
  const raw = all[monthKey] || emptyMonthRecord(monthKey);
  const usage = enrichUsageWithPricing(raw, settings);
  usage.reservedUsd = 0;
  usage.reservedAsrSeconds = 0;
  for (const hold of reservations) {
    if (hold.month !== monthKey) continue;
    usage.reservedUsd += hold.usd;
    usage.reservedAsrSeconds += hold.asrSeconds;
  }
  return usage;
}

export function recordLlmUsage({
  model,
  responseModel = '',
  usage,
  kind = 'subtitle',
  settings,
  fallbackInputText = '',
  fallbackOutputText = ''
}) {
  const { promptTokens, cachedTokens, outputTokens, estimatedTokens } = extractTokenCounts(
    usage,
    fallbackInputText,
    fallbackOutputText
  );

  if (promptTokens <= 0 && outputTokens <= 0) return Promise.resolve();

  const modelKey = String(model || responseModel || 'unknown').trim() || 'unknown';
  const { usd, price } = calculateCostUsd(promptTokens, outputTokens, modelKey, settings, responseModel, cachedTokens);
  const monthKey = getCurrentMonthKey();

  return serializeWrite(async () => {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const all = Object.assign({}, (data && data[STORAGE_KEY]) || {});
    const rec = all[monthKey]
      ? Object.assign(emptyMonthRecord(monthKey), all[monthKey])
      : emptyMonthRecord(monthKey);
    rec.byModel = Object.assign({}, rec.byModel);

    rec.totalPromptTokens += promptTokens;
    rec.totalOutputTokens += outputTokens;
    rec.totalRequests += 1;
    rec.totalUsd = Number((rec.totalUsd + usd).toFixed(6));
    if (estimatedTokens) rec.hasEstimatedTokens = true;

    const m = Object.assign(
      {
        promptTokens: 0,
        outputTokens: 0,
        requests: 0,
        subtitleRequests: 0,
        danmakuRequests: 0,
        usd: 0,
        estimatedTokens: false
      },
      rec.byModel[modelKey] || {}
    );
    m.promptTokens += promptTokens;
    m.cachedTokens = (m.cachedTokens || 0) + cachedTokens;
    m.outputTokens += outputTokens;
    m.requests += 1;
    const category = kind === 'danmaku' ? 'danmaku' : 'subtitle';
    m[`${category}Requests`] += 1;
    // Older versions did not split tokens by category. Never attribute those
    // historical totals to either source without supporting usage records.
    const detail = m[category] || { promptTokens: 0, outputTokens: 0 };
    detail.promptTokens += promptTokens;
    detail.outputTokens += outputTokens;
    m[category] = detail;
    m.usd = Number((m.usd + usd).toFixed(6));
    if (!price.known) m.hasUnpricedRequests = true;
    if (estimatedTokens) m.estimatedTokens = true;
    rec.byModel[modelKey] = m;

    all[monthKey] = rec;
    await chrome.storage.local.set({ [STORAGE_KEY]: all });
    return rec;
  });
}

export function recordAsrUsage({ durationSeconds, settings }) {
  const dur = Math.max(0, Number(durationSeconds) || 0);
  const monthKey = getCurrentMonthKey();
  return serializeWrite(async () => {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const all = Object.assign({}, (data && data[STORAGE_KEY]) || {});
    const rec = all[monthKey]
      ? Object.assign(emptyMonthRecord(monthKey), all[monthKey])
      : emptyMonthRecord(monthKey);
    rec.asrSeconds += dur;
    rec.asrRequests += 1;
    const asrUsd = asrCostUsd(rec.asrSeconds, settings);
    if (asrUsd !== null) {
      rec.totalUsd = Number((rec.totalUsd - rec.asrUsd + asrUsd).toFixed(6));
      rec.asrUsd = asrUsd;
      rec.asrPricedSeconds = rec.asrSeconds;
    }
    all[monthKey] = rec;
    await chrome.storage.local.set({ [STORAGE_KEY]: all });
    return rec;
  });
}

export function resetMonthlyUsage(monthKey = getCurrentMonthKey()) {
  return serializeWrite(async () => {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const all = Object.assign({}, (data && data[STORAGE_KEY]) || {});
    all[monthKey] = emptyMonthRecord(monthKey);
    await chrome.storage.local.set({ [STORAGE_KEY]: all });
    return all[monthKey];
  });
}
