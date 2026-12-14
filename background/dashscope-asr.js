import { getDashScopeBaseUrl } from '../shared/config-esm.js';

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new DOMException('任务已取消', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException('任务已取消', 'AbortError'));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function parseJsonSafe(res) {
  const text = await res.text();
  try {
    return { json: JSON.parse(text), raw: text };
  } catch {
    return { json: null, raw: text };
  }
}

export async function getUploadPolicy(settings, signal) {
  const apiKey = (settings.dashscopeApiKey || '').trim();
  if (!apiKey) {
    throw new Error('尚未配置阿里云百炼 API Key，请先在插件设置中填写。');
  }
  const baseUrl = getDashScopeBaseUrl(settings);
  const model = (settings.asrModel || 'qwen-audio-3.1-asr-flash-filetrans').trim();
  const url = `${baseUrl}/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(model)}`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    signal
  });

  const { json, raw } = await parseJsonSafe(res);
  if (!res.ok) {
    const msg = (json && (json.message || json.code)) || raw || `HTTP ${res.status}`;
    throw new Error(`获取百炼临时上传凭证失败 (${res.status}): ${msg}`);
  }
  const data = (json && json.data) || json;
  if (!data || !data.upload_host || !data.policy || !data.signature) {
    throw new Error(`百炼临时上传凭证格式异常: ${raw.slice(0, 300)}`);
  }
  return data;
}

export async function uploadWavToDashScopeTemp(wavBytes, filename, settings, signal) {
  const policyData = await getUploadPolicy(settings, signal);
  const dir = (policyData.upload_dir || '').replace(/\/+$/, '');
  const key = dir ? `${dir}/${filename}` : filename;

  const formData = new FormData();
  formData.append('OSSAccessKeyId', policyData.oss_access_key_id || policyData.OSSAccessKeyId);
  formData.append('Signature', policyData.signature || policyData.Signature);
  formData.append('policy', policyData.policy);
  formData.append('x-oss-object-acl', policyData.x_oss_object_acl || 'private');
  formData.append(
    'x-oss-forbid-overwrite',
    String(policyData.x_oss_forbid_overwrite !== undefined ? policyData.x_oss_forbid_overwrite : 'true')
  );
  formData.append('key', key);
  formData.append('success_action_status', '200');
  // OSS multipart POST requires `file` to be the very last field.
  const blob = new Blob([wavBytes], { type: 'audio/wav' });
  formData.append('file', blob, filename);

  const uploadRes = await fetch(policyData.upload_host, {
    method: 'POST',
    body: formData,
    signal
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`上传音频切片至百炼临时存储失败 (${uploadRes.status}): ${errText.slice(0, 300)}`);
  }

  return `oss://${key}`;
}

function buildParameters(settings, minimal = false) {
  const params = { channel_id: [0] };
  if (minimal) return params;

  if (settings.asrEnableWords !== false) {
    params.enable_words = true;
  }
  if (typeof settings.asrEnableItn === 'boolean') {
    params.enable_itn = settings.asrEnableItn;
  }
  if (settings.asrLanguage && settings.asrLanguage !== 'auto') {
    params.language = settings.asrLanguage;
  }
  if (settings.asrExtraParamsJson && settings.asrExtraParamsJson.trim()) {
    try {
      const extra = JSON.parse(settings.asrExtraParamsJson);
      if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
        Object.assign(params, extra);
      }
    } catch {
      // Ignore malformed optional extra params JSON
    }
  }
  return params;
}

function shouldUseFileUrlsArray(modelName) {
  const m = (modelName || '').toLowerCase();
  return m.includes('paraformer') || m.includes('fun-asr') || m.includes('sensevoice');
}

async function postTranscription(baseUrl, apiKey, body, signal) {
  const res = await fetch(`${baseUrl}/api/v1/services/audio/asr/transcription`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable',
      'X-DashScope-OssResourceResolve': 'enable'
    },
    body: JSON.stringify(body),
    signal
  });
  const { json, raw } = await parseJsonSafe(res);
  return { ok: res.ok, status: res.status, json, raw };
}

export async function submitTranscriptionTask(ossUrl, settings, signal) {
  const apiKey = (settings.dashscopeApiKey || '').trim();
  const baseUrl = getDashScopeBaseUrl(settings);
  const model = (settings.asrModel || 'qwen-audio-3.1-asr-flash-filetrans').trim();

  let useArray = shouldUseFileUrlsArray(model);
  let minimalParams = false;

  const attempts = [
    () => ({
      model,
      input: useArray ? { file_urls: [ossUrl] } : { file_url: ossUrl },
      parameters: buildParameters(settings, minimalParams)
    })
  ];

  let lastResult = null;
  for (let tryIndex = 0; tryIndex < 3; tryIndex++) {
    const payload = attempts[0]();
    const res = await postTranscription(baseUrl, apiKey, payload, signal);
    lastResult = res;

    if (res.ok && res.json && res.json.output && res.json.output.task_id) {
      return res.json.output.task_id;
    }

    const errMsg = String((res.json && res.json.message) || res.raw || '').toLowerCase();
    // Auto-adapt between file_url vs file_urls or parameter differences across DashScope models
    if (res.status === 400 && tryIndex === 0 && (errMsg.includes('file_url') || errMsg.includes('file_urls'))) {
      useArray = !useArray;
      continue;
    }
    if (res.status === 400 && !minimalParams) {
      minimalParams = true;
      continue;
    }
    break;
  }

  const msg = (lastResult && lastResult.json && (lastResult.json.message || lastResult.json.code)) ||
    (lastResult && lastResult.raw) ||
    '未知错误';
  throw new Error(`提交百炼 ASR 任务失败 (${lastResult ? lastResult.status : 'ERR'}): ${msg}`);
}

export async function pollTranscriptionTask(taskId, settings, onStatus, signal) {
  const apiKey = (settings.dashscopeApiKey || '').trim();
  const baseUrl = getDashScopeBaseUrl(settings);
  const url = `${baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}`;

  const maxWaitMs = 240000;
  const startMs = Date.now();
  let intervalMs = 1100;

  while (Date.now() - startMs < maxWaitMs) {
    if (signal && signal.aborted) {
      throw new DOMException('任务已取消', 'AbortError');
    }

    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`
      },
      signal
    });
    const { json, raw } = await parseJsonSafe(res);
    if (!res.ok) {
      const msg = (json && (json.message || json.code)) || raw || `HTTP ${res.status}`;
      throw new Error(`查询百炼 ASR 任务失败 (${res.status}): ${msg}`);
    }

    const output = (json && json.output) || {};
    const status = output.task_status || 'UNKNOWN';
    if (onStatus) onStatus(status);

    if (status === 'SUCCEEDED') {
      const singleResult = output.result;
      const listResult = Array.isArray(output.results) ? output.results[0] : null;
      const item = singleResult || listResult || output;

      if (item && item.subtask_status && item.subtask_status !== 'SUCCEEDED') {
        const subMsg = String(item.message || item.code || item.subtask_status || '');
        if (/ASR_RESPONSE_HAVE_NO_WORDS|NO_WORDS|EMPTY/i.test(subMsg)) {
          return { emptySpeech: true, transcriptionUrl: null };
        }
        throw new Error(`音频转写子任务失败: ${subMsg}`);
      }

      const transcriptionUrl =
        (item && item.transcription_url) ||
        output.transcription_url ||
        null;
      if (!transcriptionUrl) {
        throw new Error(`ASR 任务成功但未返回 transcription_url: ${raw.slice(0, 300)}`);
      }
      return { emptySpeech: false, transcriptionUrl };
    }

    if (status === 'FAILED' || status === 'CANCELED') {
      const detail = String(
        output.message ||
        output.code ||
        (output.result && output.result.message) ||
        (Array.isArray(output.results) && output.results[0] && output.results[0].message) ||
        raw.slice(0, 300)
      );
      if (/ASR_RESPONSE_HAVE_NO_WORDS/i.test(detail)) {
        return { emptySpeech: true, transcriptionUrl: null };
      }
      throw new Error(`百炼 ASR 转写失败 (${status}): ${detail}`);
    }

    await sleep(intervalMs, signal);
    intervalMs = Math.min(2400, Math.round(intervalMs * 1.12));
  }

  throw new Error('百炼 ASR 转写超时（超过 4 分钟），请稍后重试。');
}

const SPLIT_PUNCT = /[。？！；?!;，,、]/;

function hasValidTiming(item) {
  const isTime = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) &&
    Number.isFinite(Number(value)) && Number(value) >= 0;
  return isTime(item?.begin_time) && isTime(item?.end_time) && Number(item.end_time) >= Number(item.begin_time);
}

function splitLongSentenceWithWords(sentence, offsetSec, maxChars) {
  const words = Array.isArray(sentence.words) ? sentence.words : null;
  const fullText = (sentence.text || '').trim();
  const baseStart = (Number(sentence.begin_time) || 0) / 1000 + offsetSec;
  const baseEnd = (Number(sentence.end_time) || 0) / 1000 + offsetSec;

  if (!fullText) return [];
  const whole = [{ start: baseStart, end: Math.max(baseEnd, baseStart + 0.3), text: fullText }];
  if (!words || words.length < 2 || fullText.length <= maxChars) return whole;

  // Timestamps identify split points. Use the original text for punctuation
  // and spaces, which the ASR word list often omits.
  const offsets = [];
  let cursor = 0;
  for (const word of words) {
    const token = typeof word?.text === 'string' ? word.text.trim() : '';
    const index = token ? fullText.indexOf(token, cursor) : -1;
    if (index < 0 || !hasValidTiming(word)) return whole;
    offsets.push(index);
    cursor = index + token.length;
  }
  offsets[0] = 0;

  const chunks = [];
  let bufText = '';
  let chunkStart = null;
  let chunkEnd = null;
  let prevEnd = null;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const wText = fullText.slice(offsets[i], offsets[i + 1]);
    const wStart = (Number(w.begin_time) || 0) / 1000 + offsetSec;
    const wEnd = (Number(w.end_time) || 0) / 1000 + offsetSec;

    if (chunkStart === null) chunkStart = wStart;

    const gap = prevEnd !== null ? wStart - prevEnd : 0;
    const shouldBreakBefore =
      bufText.trim().length >= Math.max(8, Math.floor(maxChars * 0.45)) &&
      (gap >= 0.55 || bufText.length + wText.length > maxChars);

    if (shouldBreakBefore) {
      chunks.push({
        start: chunkStart,
        end: Math.max(chunkEnd || wStart, chunkStart + 0.3),
        text: bufText.trim()
      });
      bufText = '';
      chunkStart = wStart;
    }

    bufText += wText;
    chunkEnd = wEnd;
    prevEnd = wEnd;

    const endsWithPunct = SPLIT_PUNCT.test(wText.trimEnd().slice(-1));
    if (endsWithPunct && bufText.trim().length >= Math.max(10, Math.floor(maxChars * 0.55))) {
      chunks.push({
        start: chunkStart,
        end: Math.max(chunkEnd, chunkStart + 0.3),
        text: bufText.trim()
      });
      bufText = '';
      chunkStart = null;
      chunkEnd = null;
    }
  }

  if (bufText.trim()) {
    chunks.push({
      start: chunkStart !== null ? chunkStart : baseStart,
      end: Math.max(chunkEnd || baseEnd, (chunkStart !== null ? chunkStart : baseStart) + 0.3),
      text: bufText.trim()
    });
  }

  return chunks.filter((c) => c.text.length > 0);
}

export async function fetchAndParseTranscription(transcriptionUrl, wavStartSec, maxSentenceChars, signal) {
  const res = await fetch(transcriptionUrl, { method: 'GET', signal });
  if (!res.ok) {
    throw new Error(`下载转写结果 JSON 失败 (${res.status})`);
  }
  const data = await res.json();

  // Never cache an error payload as a successfully transcribed silent slice.
  let rawSentences = data?.sentences;
  if (Array.isArray(data?.transcripts) && data.transcripts.length > 0) {
    if (data.transcripts.some((channel) => !Array.isArray(channel?.sentences))) {
      throw new Error('ASR 转写结果格式异常，缺少声道句子列表');
    }
    rawSentences = data.transcripts.flatMap((channel) => channel.sentences);
  }
  if (!Array.isArray(rawSentences) || rawSentences.some((s) => typeof s?.text !== 'string' || !hasValidTiming(s))) {
    throw new Error('ASR 转写结果格式异常，缺少有效句子列表或时间戳');
  }

  rawSentences.sort((a, b) => (Number(a.begin_time) || 0) - (Number(b.begin_time) || 0));

  const limitChars = Math.max(12, Number(maxSentenceChars) || 34);
  const cues = [];
  for (const s of rawSentences) {
    const pieces = splitLongSentenceWithWords(s, wavStartSec, limitChars);
    for (const p of pieces) {
      cues.push(p);
    }
  }

  return cues;
}

export async function transcribeWavSlice({ wavBytes, filename, wavStartSec, settings, onStatus, signal }) {
  if (onStatus) onStatus('uploading');
  const ossUrl = await uploadWavToDashScopeTemp(wavBytes, filename, settings, signal);

  if (onStatus) onStatus('submitting');
  const taskId = await submitTranscriptionTask(ossUrl, settings, signal);

  if (onStatus) onStatus('recognizing');
  const pollRes = await pollTranscriptionTask(taskId, settings, onStatus, signal);

  if (pollRes && pollRes.emptySpeech) {
    return {
      taskId,
      ossUrl,
      emptySpeech: true,
      sentences: []
    };
  }

  if (onStatus) onStatus('parsing');
  const sentences = await fetchAndParseTranscription(
    pollRes.transcriptionUrl,
    wavStartSec,
    settings.maxSentenceChars,
    signal
  );

  return {
    taskId,
    ossUrl,
    emptySpeech: false,
    sentences
  };
}

export async function testDashScopeAsrConnection(settings) {
  const start = Date.now();
  const policy = await getUploadPolicy(settings);
  return {
    ok: true,
    latencyMs: Date.now() - start,
    uploadHost: policy.upload_host,
    model: settings.asrModel
  };
}
