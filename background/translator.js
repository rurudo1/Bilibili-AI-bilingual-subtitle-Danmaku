import {
  DEFAULT_SETTINGS,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_USER_PROMPT,
  DEFAULT_DANMAKU_SYSTEM_PROMPT,
  DEFAULT_DANMAKU_USER_PROMPT,
  getEffectiveTranslateConfig,
  getEffectiveDanmakuTranslateConfig,
  getTargetLanguagePromptName
} from '../shared/config-esm.js';
import { recordLlmUsage, reserveLlmBudget } from './usage-tracker.js';

function matchScope(entryScope, videoMeta) {
  const s = (entryScope || '').trim();
  if (!s) return true;
  const hay = `${videoMeta.title || ''} ${videoMeta.owner || ''} ${videoMeta.desc || ''}`.toLowerCase();
  return s
    .split(/[,，|]/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .some((k) => hay.includes(k));
}

function selectGlossaryForBatch(glossary, videoMeta, batchTexts, onlyMatched) {
  const valid = (glossary || []).filter(
    (g) => g && g.enabled !== false && g.source && g.target && matchScope(g.scope, videoMeta)
  );
  if (!onlyMatched) return valid;

  const combined = batchTexts.join('\n').toLowerCase();
  return valid.filter((g) => combined.includes(String(g.source).toLowerCase()));
}

function formatGlossary(entries) {
  if (!entries || entries.length === 0) return '(None)';
  return entries.map((g) => `- ${g.source} => ${g.target}`).join('\n');
}

function formatContext(contextItems) {
  if (!contextItems || contextItems.length === 0) return '(None)';
  return contextItems
    .map((c) => {
      if (c.trans) return `[Orig] ${c.text}\n[Trans] ${c.trans}`;
      return `[Orig] ${c.text}`;
    })
    .join('\n');
}

function renderTemplate(template, vars) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : '';
  });
}

function stripThinking(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function extractTranslationMap(rawContent, expectedCount) {
  const cleaned = stripThinking(rawContent);
  const candidates = [];

  // 1. JSON fenced code block
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRegex.exec(cleaned)) !== null) {
    candidates.push(m[1].trim());
  }
  // 2. Full string
  candidates.push(cleaned);
  // 3. First {...} block
  const firstObj = cleaned.indexOf('{');
  const lastObj = cleaned.lastIndexOf('}');
  if (firstObj !== -1 && lastObj > firstObj) {
    candidates.push(cleaned.slice(firstObj, lastObj + 1));
  }
  // 4. First [...] block
  const firstArr = cleaned.indexOf('[');
  const lastArr = cleaned.lastIndexOf(']');
  if (firstArr !== -1 && lastArr > firstArr) {
    candidates.push(cleaned.slice(firstArr, lastArr + 1));
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed && parsed.translations)
          ? parsed.translations
          : Array.isArray(parsed && parsed.subtitles)
            ? parsed.subtitles
            : Array.isArray(parsed && parsed.items)
              ? parsed.items
              : null;

      if (list) {
        const map = new Map();
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          if (item && typeof item === 'object') {
            const id = Number.isInteger(Number(item.id)) ? Number(item.id) : i;
            const text = item.text ?? item.translation ?? item.trans ?? item.target ?? '';
            if (typeof text === 'string' && text.trim()) {
              map.set(id, text.trim());
            }
          } else if (typeof item === 'string' && item.trim()) {
            map.set(i, item.trim());
          }
        }
        if (map.size > 0) return map;
      }

      // Handle object map like {"0": "...", "1": "..."}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const map = new Map();
        for (const [k, v] of Object.entries(parsed)) {
          const numKey = Number(k);
          if (Number.isInteger(numKey) && typeof v === 'string' && v.trim()) {
            map.set(numKey, v.trim());
          }
        }
        if (map.size > 0) return map;
      }
    } catch {
      // Try next candidate
    }
  }

  // Recovery pass for slightly malformed or truncated JSON arrays (e.g. 1 unescaped quote or truncated end):
  // Extract every valid {"id": N, "text": "..."} pair individually instead of failing the entire batch!
  const pairRegex = /"id"\s*:\s*(\d+)\s*,\s*"(?:text|translation|trans|target)"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  const recoveredMap = new Map();
  let pm;
  while ((pm = pairRegex.exec(cleaned)) !== null) {
    const id = Number(pm[1]);
    try {
      const val = JSON.parse(`"${pm[2]}"`).trim();
      if (Number.isInteger(id) && val) {
        recoveredMap.set(id, val);
      }
    } catch {
      const fallbackVal = pm[2].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
      if (Number.isInteger(id) && fallbackVal) {
        recoveredMap.set(id, fallbackVal);
      }
    }
  }
  if (recoveredMap.size > 0) {
    return recoveredMap;
  }

  // Fallback: line-by-line if exact count matches
  const nonEmptyLines = cleaned
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\d+[\.\):：\-]\s*/, '').trim())
    .filter(Boolean);
  if (nonEmptyLines.length === expectedCount) {
    const map = new Map();
    nonEmptyLines.forEach((line, i) => map.set(i, line));
    return map;
  }

  const error = new Error(`无法解析翻译模型返回的 JSON 内容: ${cleaned.slice(0, 260)}`);
  error.canSplit = true;
  throw error;
}

function resolveEffectiveReasoningEffort(modelName, configuredEffort, usageKind, disableSubtitleThinking) {
  const lower = String(modelName || '').toLowerCase();
  const effort = String(configuredEffort || '').trim().toLowerCase();
  // Respect explicit subtitle reasoning settings. Use minimal when the model supports it.
  const supportsMinimal =
    /gemini-3\.6-flash|gemini-3\.5-flash-lite|gemini-3\.1-flash-lite|gemini-3-flash/.test(lower);
  const minimize = usageKind === 'danmaku' ? !effort || effort === 'low' : disableSubtitleThinking && !effort;
  if (supportsMinimal && minimize) {
    return 'minimal';
  }
  return effort;
}

function resolveNoThinkMode(baseUrl, modelName, usageKind) {
  const url = String(baseUrl || '').toLowerCase();
  const model = String(modelName || '').toLowerCase();
  if (!model) return null;

  // DashScope / Bailian (Beijing, Singapore, Coding Plan, etc.) hybrid thinking models:
  // Qwen3 / Qwen3.5 / qwen-flash / DeepSeek V3.1+ / DeepSeek V4 / V4.1 Flash / GLM / Kimi
  if (url.includes('dashscope') || url.includes('aliyuncs.com')) {
    if (model.includes('qwen-mt') || model.includes('deepseek-r1') || model.includes('qwq')) {
      return null;
    }
    if (usageKind === 'danmaku' || /qwen(?:[34]|[-.](?:plus|flash|max|turbo))|deepseek-v[34]/.test(model)) {
      return 'dashscope_enable_thinking_false';
    }
    return null;
  }

  // Official DeepSeek API / compatible relays for DeepSeek V3.1+ / V4 / V4.1 hybrid models
  if (/deepseek-v4|deepseek-v3\.[12]|deepseek-chat/.test(model)) {
    return 'thinking_disabled_obj';
  }

  return null;
}

function createTimedSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  };
}

function sleepWithSignal(ms, signal, stopSignal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || stopSignal?.aborted) {
      reject(new DOMException('任务已取消', 'AbortError'));
      return;
    }
    function cleanup() {
      signal?.removeEventListener('abort', onAbort);
      stopSignal?.removeEventListener('abort', onAbort);
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException('任务已取消', 'AbortError'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    stopSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function performChatRequest(cfg, body, usageKind, settings, signal) {
  const { messages } = body;
  const timeoutMs = usageKind === 'danmaku' ? 45000 : 90000;
  const timed = createTimedSignal(signal, timeoutMs);
  let res;
  let text;
  try {
    res = await fetch(cfg.baseUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: timed.signal
    });
    text = await res.text();
  } catch (err) {
    if (timed.didTimeout()) {
      throw new Error(`翻译请求超时 (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw err;
  } finally {
    timed.cleanup();
  }
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  if (!res.ok) return { res, text, json };

  const content =
    json &&
    json.choices &&
    json.choices[0] &&
    json.choices[0].message &&
    json.choices[0].message.content;

  const fallbackInputText = Array.isArray(messages)
    ? messages.map((m) => (m && m.content ? String(m.content) : '')).join('\n')
    : '';
  const usagePayload = (json && (json.usage || json.usageMetadata)) || null;
  try {
    await recordLlmUsage({
      model: cfg.model,
      responseModel: (json && json.model) || '',
      usage: usagePayload,
      kind: usageKind,
      settings,
      fallbackInputText,
      fallbackOutputText: typeof content === 'string' ? content : ''
    });
  } catch (usageErr) {
    console.warn('[BiliQwen] 记录翻译用量失败:', usageErr);
  }

  return { res, text, json, content, usagePayload };
}

// Remember rejected optional parameters for this worker lifetime only.
const unsupportedOptions = new Map();

function outputLimitField(cfg, unsupported) {
  let host;
  try { host = new URL(cfg.baseUrl).hostname; } catch { return null; }
  let fields;
  if (host === 'api.openai.com' || (/^dashscope[^.]*\.aliyuncs\.com$/.test(host) && /^qwen/i.test(cfg.model))) {
    fields = ['max_completion_tokens', 'max_tokens'];
  } else if (host === 'api.deepseek.com' || host === 'generativelanguage.googleapis.com') {
    fields = ['max_tokens', 'max_completion_tokens'];
  }
  return fields?.find(field => !unsupported.has(field));
}

async function callChatCompletions(
  messages,
  settings,
  signal,
  {
    useJsonMode = true,
    useReasoningEffort = true,
    useDisableThinking = true,
    modelOverride = '',
    usageKind = 'subtitle',
    returnMeta = false,
    rateLimitRetries = 0,
    stopSignal
  } = {}
) {
  if (signal?.aborted || stopSignal?.aborted) throw new DOMException('任务已取消', 'AbortError');
  const cfg =
    usageKind === 'danmaku'
      ? getEffectiveDanmakuTranslateConfig(settings)
      : getEffectiveTranslateConfig(settings, modelOverride);
  if (!cfg.baseUrl) {
    throw new Error(usageKind === 'danmaku' ? '尚未配置弹幕翻译 API 地址（Base URL）。' : '尚未配置翻译 API 地址（Base URL）。');
  }
  if (!cfg.apiKey) {
    throw new Error(usageKind === 'danmaku' ? '尚未配置弹幕翻译 API Key（或百炼 API Key）。' : '尚未配置翻译 API Key（或百炼 API Key）。');
  }
  if (!cfg.model) {
    throw new Error(usageKind === 'danmaku' ? '尚未配置弹幕翻译模型名称。' : '尚未配置翻译模型名称。');
  }

  const disableSubtitleThinking = settings.subtitleDisableThinking !== false;
  const effectiveEffort = resolveEffectiveReasoningEffort(cfg.model, cfg.reasoningEffort, usageKind, disableSubtitleThinking);
  const tryNoThinking = usageKind === 'danmaku' || (disableSubtitleThinking && !effectiveEffort);
  const endpointKey = `${cfg.baseUrl}\n${cfg.model}`;
  if (!unsupportedOptions.has(endpointKey)) unsupportedOptions.set(endpointKey, new Set());
  const unsupported = unsupportedOptions.get(endpointKey);
  const noThinkMode = useDisableThinking && tryNoThinking && !unsupported.has('thinking')
    ? resolveNoThinkMode(cfg.baseUrl, cfg.model, usageKind) : null;
  const body = {
    model: cfg.model,
    messages,
    temperature: cfg.temperature
  };
  if (useJsonMode && !unsupported.has('response_format')) {
    body.response_format = { type: 'json_object' };
  }
  if (useReasoningEffort && effectiveEffort && !noThinkMode && !unsupported.has(`effort:${effectiveEffort}`)) {
    body.reasoning_effort = effectiveEffort;
  }
  if (noThinkMode === 'dashscope_enable_thinking_false') {
    body.enable_thinking = false;
  } else if (noThinkMode === 'thinking_disabled_obj') {
    body.thinking = { type: 'disabled' };
  }

  // Bound likely output size, including JSON and room for reasoning, on the built-in APIs.
  // Unknown proxies keep their own output parameters and use estimated reservations.
  const limitField = outputLimitField(cfg, unsupported);
  if (limitField) {
    const allowReasoning = body.reasoning_effort || /^(?:o[134]|gpt-[5-9]|gemini-|deepseek-reasoner)/i.test(cfg.model);
    const requestedLimit = 256 + 2 * (messages[1]?.content?.length || 0);
    body[limitField] = Math.min(8192, Math.max(allowReasoning ? 4096 : 1024, requestedLimit));
  }

  const release = await reserveLlmBudget({
    settings, model: cfg.model, messages, maxOutputTokens: body.max_completion_tokens ?? body.max_tokens
  });
  let response;
  try {
    if (signal?.aborted || stopSignal?.aborted) throw new DOMException('任务已取消', 'AbortError');
    response = await performChatRequest(cfg, body, usageKind, settings, signal);
  } finally {
    // Release only after accounting for success, or before any retry/backoff on error.
    release();
  }
  const { res, text, json, content, usagePayload } = response;
  if (!res.ok) {
    const errDetail = (json && json.error && json.error.message) || (json && json.message) || text;
    // Handle transient 429 rate-limit / QPS burst gently with backoff instead of failing immediately
    const code = json?.error?.code || json?.code || '';
    const exhausted = /insufficient_quota|quota_exhausted|insufficient[_ ]balance|billing_hard_limit/i.test(`${code} ${errDetail}`);
    const options = {
      useJsonMode, useReasoningEffort, useDisableThinking, modelOverride, usageKind,
      returnMeta, rateLimitRetries, stopSignal
    };
    if (res.status === 429 && !exhausted && rateLimitRetries < 2) {
      const waitMs = (rateLimitRetries + 1) * 2500 + Math.floor(Math.random() * 800);
      await sleepWithSignal(waitMs, signal, stopSignal);
      return callChatCompletions(messages, settings, signal, {
        ...options,
        rateLimitRetries: rateLimitRetries + 1
      });
    }
    const rejectedOption = res.status === 400 || res.status === 422;
    // Retry with the alternate output field only on explicit incompatibility.
    // Do not remove limits on range errors (e.g. an overlong prompt).
    const hint = `${code} ${json?.error?.param || ''} ${errDetail}`.toLowerCase();
    if (rejectedOption && limitField && hint.includes(limitField) &&
        /unsupported|not[_ ]supported|does not support|unrecognized|unknown|extra_forbidden|not permitted|unexpected|不支持/.test(hint)) {
      unsupported.add(limitField);
      return callChatCompletions(messages, settings, signal, options);
    }
    // Some models/endpoints reject enable_thinking or thinking:{type:"disabled"}
    if (noThinkMode && rejectedOption && /thinking/i.test(hint)) {
      unsupported.add('thinking');
      return callChatCompletions(messages, settings, signal, { ...options, useDisableThinking: false });
    }
    // Some providers reject reasoning_effort on non-reasoning models
    if (body.reasoning_effort && rejectedOption && /reasoning_effort/i.test(hint)) {
      unsupported.add(`effort:${effectiveEffort}`);
      return callChatCompletions(messages, settings, signal, { ...options, useReasoningEffort: false });
    }
    // Some OpenAI-compatible providers or models reject response_format: json_object
    if (body.response_format && rejectedOption && /response_format|json_object/i.test(hint)) {
      unsupported.add('response_format');
      return callChatCompletions(messages, settings, signal, { ...options, useJsonMode: false });
    }
    const error = new Error(`翻译接口报错 (${res.status}): ${String(errDetail).slice(0, 300)}`);
    error.canSplit = rejectedOption && /DataInspectionFailed|content_filter|context_length_exceeded/i.test(`${code} ${errDetail}`);
    throw error;
  }

  if (typeof content !== 'string' || !content.trim()) {
    throw new Error(`翻译接口返回空内容: ${text.slice(0, 260)}`);
  }
  if (returnMeta) {
    const effortLabel =
      noThinkMode === 'dashscope_enable_thinking_false'
        ? '已关闭(enable_thinking=false)'
        : noThinkMode === 'thinking_disabled_obj'
          ? '已关闭(thinking=disabled)'
          : body.reasoning_effort || '';
    return {
      content,
      model: cfg.model,
      responseModel: (json && json.model) || '',
      reasoningEffort: effortLabel,
      usage: usagePayload
    };
  }
  return content;
}

async function translateSingleBatch(batchCues, contextItems, videoMeta, settings, signal, stopSignal) {
  const targetLang = getTargetLanguagePromptName(settings);
  const matchedGlossary = selectGlossaryForBatch(
    settings.glossary,
    videoMeta || {},
    batchCues.map((c) => c.text),
    settings.onlyMatchedGlossary !== false
  );

  const subtitlesPayload = batchCues.map((c, idx) => ({
    id: idx,
    text: c.text
  }));

  const vars = {
    source_lang: settings.asrLanguage || 'auto',
    target_lang: targetLang,
    video_title: (videoMeta && videoMeta.title) || '(Unknown)',
    video_desc: ((videoMeta && videoMeta.desc) || '').slice(0, 240) || '(None)',
    glossary: formatGlossary(matchedGlossary),
    context: formatContext(contextItems),
    subtitles_json: JSON.stringify(subtitlesPayload, null, 0)
  };

  const sysPrompt = renderTemplate(settings.systemPrompt || DEFAULT_SYSTEM_PROMPT, vars);
  const usrPrompt = renderTemplate(settings.userPrompt || DEFAULT_USER_PROMPT, vars);

  const rawContent = await callChatCompletions(
    [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: usrPrompt }
    ],
    settings,
    signal,
    { useJsonMode: true, stopSignal }
  );

  const transMap = extractTranslationMap(rawContent, batchCues.length);

  // Retry once for any missing ids
  const missingIndices = [];
  for (let i = 0; i < batchCues.length; i++) {
    if (!transMap.has(i)) missingIndices.push(i);
  }

  // Only retry if at least two lines and at least 8% of the batch are missing.
  if (
    missingIndices.length >= 2 &&
    missingIndices.length < batchCues.length &&
    missingIndices.length / batchCues.length >= 0.08
  ) {
    const retryPayload = missingIndices.map((idx, id) => ({
      id,
      text: batchCues[idx].text
    }));
    const retryVars = Object.assign({}, vars, {
      subtitles_json: JSON.stringify(retryPayload, null, 0)
    });
    try {
      const retryRaw = await callChatCompletions(
        [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: renderTemplate(settings.userPrompt || DEFAULT_USER_PROMPT, retryVars) }
        ],
        settings,
        signal,
        { useJsonMode: true, stopSignal }
      );
      const retryMap = extractTranslationMap(retryRaw, retryPayload.length);
      for (let j = 0; j < missingIndices.length; j++) {
        const origId = missingIndices[j];
        const found = retryMap.get(j);
        if (found) transMap.set(origId, found);
      }
    } catch (error) {
      if (error?.name === 'AbortError' || /预算上限/.test(error?.message)) throw error;
      // Keep partial results and fall back to original text for missing lines
    }
  }

  return batchCues.map((c, idx) => ({
    start: c.start,
    end: c.end,
    text: c.text,
    trans: transMap.get(idx) || c.text
  }));
}

// Checkpoints are scoped by the caller to the source and translation settings.
// Validate each entry again in case the source track or batch boundaries changed.
function validCheckpoint(saved, items) {
  return Array.isArray(saved) && saved.length === items.length && items.every((cue, index) => {
    const entry = saved[index];
    return entry && entry.start === cue.start && entry.end === cue.end && entry.text === cue.text &&
      typeof entry.trans === 'string' && entry.trans.trim().length > 0;
  });
}

export async function translateSliceCues({
  cues, initialContext, videoMeta, settings, signal,
  completedBatches = [], onBatchComplete
}) {
  if (!Array.isArray(cues) || cues.length === 0) return [];

  const batchSize = Math.max(1, Math.min(80, Math.trunc(Number(settings.batchSize)) || DEFAULT_SETTINGS.batchSize));
  const ctxCount = Math.max(0, Math.min(20, Math.trunc(Number(settings.contextLines ?? DEFAULT_SETTINGS.contextLines)) || 0));
  const concurrency = Math.max(1, Math.min(5, Math.trunc(Number(settings.translateConcurrency)) || DEFAULT_SETTINGS.translateConcurrency));
  const count = Math.ceil(cues.length / batchSize);
  const results = new Array(count);
  // Stop new requests (including retries) on the first failure. Already submitted
  // requests can still succeed, so wait for them and preserve their checkpoints.
  const stop = new AbortController();
  let failure;
  let cursor = 0;
  async function worker() {
    try {
      while (!stop.signal.aborted && cursor < count) {
        if (signal?.aborted) throw new DOMException('任务已取消', 'AbortError');
        const index = cursor++;
        const start = index * batchSize;
        const items = cues.slice(start, start + batchSize);
        const saved = completedBatches?.[index];
        if (validCheckpoint(saved, items)) {
          results[index] = saved;
          continue;
        }
        let context = [];
        if (ctxCount > 0) {
          if (index === 0) {
            if (Array.isArray(initialContext)) context = initialContext.slice(-ctxCount);
          } else if (concurrency === 1) {
            context = results[index - 1].slice(-ctxCount);
          } else {
            context = cues.slice(Math.max(0, start - ctxCount), start);
          }
        }
        const translated = await translateSingleBatch(items, context, videoMeta, settings, signal, stop.signal);
        if (signal?.aborted) throw new DOMException('任务已取消', 'AbortError');
        results[index] = translated;
        if (onBatchComplete) await onBatchComplete(index, translated);
      }
    } catch (error) {
      if (!stop.signal.aborted) {
        failure = error;
        stop.abort();
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
  if (stop.signal.aborted) throw failure;
  if (signal?.aborted) throw new DOMException('任务已取消', 'AbortError');
  return results.flat();
}

function formatSubtitleContextForDanmaku(subCues) {
  if (!Array.isArray(subCues) || subCues.length === 0) return '(No subtitle context available)';
  return subCues
    .slice(0, 60)
    .map((c) => `[${Math.floor(c.start)}s] ${c.text}`)
    .join('\n');
}

async function translateDanmakuSingleBatch(items, subtitleContext, videoMeta, settings, signal, allowSplit = true) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const targetLang = getTargetLanguagePromptName(settings);
  const matchedGlossary = selectGlossaryForBatch(
    settings.glossary,
    videoMeta || {},
    items.map((d) => d.text),
    settings.onlyMatchedGlossary !== false
  );

  const payload = items.map((d, idx) => ({
    id: idx,
    t: Math.floor(d.time || 0),
    text: d.text
  }));

  const vars = {
    source_lang: settings.asrLanguage || 'auto',
    target_lang: targetLang,
    video_title: (videoMeta && videoMeta.title) || '(Unknown)',
    glossary: formatGlossary(matchedGlossary),
    subtitle_context: formatSubtitleContextForDanmaku(subtitleContext),
    danmaku_json: JSON.stringify(payload, null, 0)
  };

  const sysPrompt = renderTemplate(settings.danmakuSystemPrompt || DEFAULT_DANMAKU_SYSTEM_PROMPT, vars);
  const usrPrompt = renderTemplate(settings.danmakuUserPrompt || DEFAULT_DANMAKU_USER_PROMPT, vars);

  let transMap;
  try {
    const rawContent = await callChatCompletions(
      [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: usrPrompt }
      ],
      settings,
      signal,
      {
        useJsonMode: true,
        modelOverride: settings.danmakuCustomModel || '',
        usageKind: 'danmaku'
      }
    );
    transMap = extractTranslationMap(rawContent, items.length);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    // Splitting cannot fix transport errors, rate limits or timeouts.
    if (allowSplit && err?.canSplit && items.length >= 12) {
      const mid = Math.ceil(items.length / 2);
      const leftItems = items.slice(0, mid);
      const rightItems = items.slice(mid);
      const rescued = [];
      let leftErr = null;
      let rightErr = null;
      try {
        rescued.push(...(await translateDanmakuSingleBatch(leftItems, subtitleContext, videoMeta, settings, signal, false)));
      } catch (e) {
        if (!e?.canSplit) throw e;
        leftErr = e;
      }
      try {
        rescued.push(...(await translateDanmakuSingleBatch(rightItems, subtitleContext, videoMeta, settings, signal, false)));
      } catch (e) {
        if (!e?.canSplit) throw e;
        rightErr = e;
      }
      if (rescued.length > 0) return rescued;
      throw rightErr || leftErr || err;
    }
    throw err;
  }

  // If the fast model dropped/skipped >= 15% of items (e.g., stopped halfway through JSON), retry ONLY the missing ones once!
  const missingIndices = [];
  for (let i = 0; i < items.length; i++) {
    if (!transMap.has(i)) missingIndices.push(i);
  }
  if (missingIndices.length >= 3 && missingIndices.length < items.length && missingIndices.length / items.length >= 0.15) {
    try {
      const retryPayload = missingIndices.map((origIdx, j) => ({
        id: j,
        t: Math.floor(items[origIdx].time || 0),
        text: items[origIdx].text
      }));
      const retryVars = Object.assign({}, vars, {
        danmaku_json: JSON.stringify(retryPayload, null, 0)
      });
      const retryRaw = await callChatCompletions(
        [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: renderTemplate(settings.danmakuUserPrompt || DEFAULT_DANMAKU_USER_PROMPT, retryVars) }
        ],
        settings,
        signal,
        {
          useJsonMode: true,
          modelOverride: settings.danmakuCustomModel || '',
          usageKind: 'danmaku'
        }
      );
      const retryMap = extractTranslationMap(retryRaw, retryPayload.length);
      for (let j = 0; j < missingIndices.length; j++) {
        const origIdx = missingIndices[j];
        const found = retryMap.get(j);
        if (found) transMap.set(origIdx, found);
      }
    } catch (error) {
      if (error?.name === 'AbortError' || /预算上限/.test(error?.message)) throw error;
      // Keep already-translated items cleanly
    }
  }

  // Return ONLY items that actually received a translation (never pollute dict with untranslated source text!)
  const pairs = [];
  for (let idx = 0; idx < items.length; idx++) {
    const tr = transMap.get(idx);
    if (tr && tr.trim()) {
      pairs.push({ text: items[idx].text, trans: tr.trim() });
    }
  }
  return pairs;
}

export async function translateDanmakuSlice({ items, subtitleContext, videoMeta, settings, signal }) {
  if (!Array.isArray(items) || items.length === 0) return {};

  const batchSize = Math.max(10, Math.min(120, Number(settings.danmakuBatchSize) || 80));
  const concurrency = Math.max(1, Math.min(4, Number(settings.translateConcurrency) || 2));

  const batches = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }

  const dict = {};
  let cursor = 0;
  let successBatches = 0;
  let lastError = null;

  const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= batches.length) break;
      const batch = batches[idx];
      // Narrow subtitle context to the time span of this danmaku batch (+/- 10s), capped to 25 lines to save tokens
      const minT = Math.min(...batch.map((d) => Number(d.time) || 0)) - 10;
      const maxT = Math.max(...batch.map((d) => Number(d.time) || 0)) + 10;
      const localSubCtx = Array.isArray(subtitleContext)
        ? subtitleContext.filter((c) => c.end >= minT && c.start <= maxT).slice(0, 25)
        : [];

      try {
        const translated = await translateDanmakuSingleBatch(
          batch,
          localSubCtx,
          videoMeta,
          settings,
          signal
        );
        successBatches++;
        for (const pair of translated) {
          if (pair.text && pair.trans) {
            dict[pair.text] = pair.trans;
          }
        }
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        lastError = err;
        // Stop remaining batches immediately if budget cap was hit
        if (err && /预算上限/.test(err.message || '')) throw err;
      }
    }
  });

  await Promise.all(workers);
  if (successBatches === 0 && lastError) {
    throw lastError;
  }
  return dict;
}

export async function testTranslateConnection(settings) {
  const start = Date.now();
  const sample = [{ start: 0, end: 2, text: '大家好，欢迎一键三连！' }];
  const translated = await translateSingleBatch(
    sample,
    [],
    { title: '测试视频', desc: '' },
    settings
  );
  return {
    ok: true,
    latencyMs: Date.now() - start,
    sampleResult: translated[0] ? translated[0].trans : ''
  };
}

export async function testDanmakuConnection(settings) {
  const start = Date.now();
  const sampleItems = [{ text: '笑死，主播这波操作直接红温了', time: 12 }];
  const targetLang = getTargetLanguagePromptName(settings);
  const vars = {
    source_lang: settings.asrLanguage || 'auto',
    target_lang: targetLang,
    video_title: '测试视频',
    glossary: '(None)',
    subtitle_context: '[10s] 完了完了这把又寄了',
    danmaku_json: JSON.stringify([{ id: 0, t: 12, text: sampleItems[0].text }])
  };
  const sysPrompt = renderTemplate(settings.danmakuSystemPrompt || DEFAULT_DANMAKU_SYSTEM_PROMPT, vars);
  const usrPrompt = renderTemplate(settings.danmakuUserPrompt || DEFAULT_DANMAKU_USER_PROMPT, vars);

  const meta = await callChatCompletions(
    [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: usrPrompt }
    ],
    settings,
    undefined,
    {
      useJsonMode: true,
      usageKind: 'danmaku',
      returnMeta: true
    }
  );

  const transMap = extractTranslationMap(meta.content, 1);
  const u = meta.usage || {};
  const promptTok = Number(u.prompt_tokens || u.input_tokens || u.promptTokenCount || 0);
  const totalTok = Number(u.total_tokens || u.totalTokenCount || 0);
  const rawComp = Number(u.completion_tokens || u.output_tokens || u.candidatesTokenCount || 0);
  const outTok = Math.max(rawComp, totalTok > promptTok ? totalTok - promptTok : 0);
  return {
    ok: true,
    latencyMs: Date.now() - start,
    model: meta.model,
    responseModel: meta.responseModel,
    reasoningEffort: meta.reasoningEffort || '默认/不传',
    promptTokens: promptTok,
    outputTokens: outTok,
    sampleInput: sampleItems[0].text,
    sampleResult: transMap.get(0) || ''
  };
}
