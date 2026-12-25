import { DEFAULT_SETTINGS, mergeSettings } from './config-esm.js';

export const BACKUP_SCHEMA = 'biliqwen-rules-backup';
export const BACKUP_VERSION = 1;

// Never export or overwrite API keys or endpoint bindings in rule backups so
// backup files are safe to store/share and restoring never wipes credentials.
export const RULE_KEYS = [
  'glossary',
  'danmakuStaticDictByLang',
  'systemPrompt',
  'userPrompt',
  'danmakuSystemPrompt',
  'danmakuUserPrompt'
];

export const PREFERENCE_KEYS = [
  'targetLanguage',
  'customTargetLanguage',
  'asrLanguage',
  'asrEnableWords',
  'asrEnableItn',
  'asrExtraParamsJson',
  'translateTemperature',
  'translateReasoningEffort',
  'subtitleDisableThinking',
  'batchSize',
  'contextLines',
  'translateConcurrency',
  'onlyMatchedGlossary',
  'preferOfficialSubtitles',
  'useBilibiliAiSubtitles',
  'allowAsrFallback',
  'firstSliceSeconds',
  'sliceSeconds',
  'prefetchLeadSeconds',
  'sliceOverlapSeconds',
  'maxSentenceChars',
  'autoStartWhenNoSubtitle',
  'danmakuEnabled',
  'danmakuDisplayMode',
  'danmakuMaxPerSec',
  'danmakuMinWeight',
  'danmakuBatchSize',
  'danmakuUseStaticDict',
  'monthlyBudgetUsd',
  'enforceBudgetLimit',
  'asrUsdPerHour',
  'asrMonthlyMinutesLimit',
  'customPriceInputPerM',
  'customPriceOutputPerM',
  'displayMode',
  'fontSizeTrans',
  'fontSizeOrig',
  'colorTrans',
  'colorOrig',
  'bgOpacity',
  'bottomOffsetPercent'
];

const NUMERIC_BOUNDS = {
  translateTemperature: [0, 1.5],
  batchSize: [5, 80],
  contextLines: [0, 15],
  translateConcurrency: [1, 5],
  firstSliceSeconds: [20, 240],
  sliceSeconds: [45, 420],
  prefetchLeadSeconds: [0, 120],
  sliceOverlapSeconds: [0, 6],
  maxSentenceChars: [14, 80],
  danmakuMaxPerSec: [0.2, 5],
  danmakuMinWeight: [1, 10],
  danmakuBatchSize: [10, 120],
  monthlyBudgetUsd: [0.1, 100000],
  asrMonthlyMinutesLimit: [0, 1000000],
  fontSizeTrans: [12, 48],
  fontSizeOrig: [10, 40],
  bgOpacity: [0, 1],
  bottomOffsetPercent: [2, 75]
};

const ENUM_ALLOWLIST = {
  translateReasoningEffort: ['', 'minimal', 'low', 'medium', 'high'],
  danmakuDisplayMode: ['both', 'inline', 'panel'],
  displayMode: ['bilingual_trans_top', 'bilingual_orig_top', 'trans_only', 'orig_only', 'hidden']
};

function sanitizeGlossary(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const source = String(item.source ?? '').trim();
    const target = String(item.target ?? '').trim();
    if (!source || !target) continue;
    const scope = String(item.scope ?? '').trim();
    const id = String(item.id || `g_imp_${i}`).trim() || `g_imp_${i}`;
    out.push({
      id,
      source,
      target,
      scope,
      enabled: item.enabled !== false
    });
  }
  return out;
}

function sanitizeDanmakuDictMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [lang, text] of Object.entries(raw)) {
    const key = String(lang || '').trim();
    if (!key || typeof text !== 'string') continue;
    out[key] = text;
  }
  return out;
}

function sanitizePreferenceValue(key, value) {
  const def = DEFAULT_SETTINGS[key];
  if (typeof def === 'boolean') {
    return typeof value === 'boolean' ? value : undefined;
  }
  if (typeof def === 'number') {
    const num = Number(value);
    if (!Number.isFinite(num)) return undefined;
    const bounds = NUMERIC_BOUNDS[key];
    if (!bounds) return num;
    return Math.min(bounds[1], Math.max(bounds[0], num));
  }
  if (typeof def === 'string') {
    if (value === null || value === undefined) return undefined;
    const str = String(value);
    if (Object.hasOwn(ENUM_ALLOWLIST, key) && !ENUM_ALLOWLIST[key].includes(str)) {
      return undefined;
    }
    return str;
  }
  return undefined;
}

export function createRulesBackup(rawSettings, exportedAt = new Date().toISOString()) {
  const normalized = mergeSettings(rawSettings || {});
  const rules = {
    glossary: (normalized.glossary || []).map((g) => ({
      id: String(g.id || ''),
      source: String(g.source || ''),
      target: String(g.target || ''),
      scope: String(g.scope || ''),
      enabled: g.enabled !== false
    })),
    danmakuStaticDictByLang: Object.assign({}, normalized.danmakuStaticDictByLang || {}),
    systemPrompt: normalized.systemPrompt,
    userPrompt: normalized.userPrompt,
    danmakuSystemPrompt: normalized.danmakuSystemPrompt,
    danmakuUserPrompt: normalized.danmakuUserPrompt
  };

  const preferences = {};
  for (const key of PREFERENCE_KEYS) {
    preferences[key] = normalized[key];
  }

  return {
    schema: BACKUP_SCHEMA,
    version: BACKUP_VERSION,
    exportedAt,
    rules,
    preferences
  };
}

export function parseRulesBackup(rawInput) {
  let parsed;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      throw new Error('备份文件不是有效的 JSON 格式');
    }
  } else {
    parsed = rawInput;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('备份文件内容格式不正确');
  }
  if (parsed.schema && parsed.schema !== BACKUP_SCHEMA) {
    throw new Error(`不支持的备份文件类型: ${String(parsed.schema)}`);
  }

  const ruleSource =
    parsed.rules && typeof parsed.rules === 'object' && !Array.isArray(parsed.rules)
      ? parsed.rules
      : parsed;
  const prefSource =
    parsed.preferences && typeof parsed.preferences === 'object' && !Array.isArray(parsed.preferences)
      ? parsed.preferences
      : parsed;

  const patch = {};

  if (Object.hasOwn(ruleSource, 'glossary')) {
    const cleaned = sanitizeGlossary(ruleSource.glossary);
    if (cleaned) patch.glossary = cleaned;
  }

  if (Object.hasOwn(ruleSource, 'danmakuStaticDictByLang')) {
    const cleanedMap = sanitizeDanmakuDictMap(ruleSource.danmakuStaticDictByLang);
    if (cleanedMap && Object.keys(cleanedMap).length > 0) {
      patch.danmakuStaticDictByLang = cleanedMap;
    }
  } else if (typeof ruleSource.danmakuStaticDictText === 'string') {
    const lang = typeof prefSource.targetLanguage === 'string' && prefSource.targetLanguage.trim()
      ? prefSource.targetLanguage.trim()
      : 'ko';
    patch.danmakuStaticDictByLang = { [lang]: ruleSource.danmakuStaticDictText };
  }

  for (const promptKey of ['systemPrompt', 'userPrompt', 'danmakuSystemPrompt', 'danmakuUserPrompt']) {
    if (typeof ruleSource[promptKey] === 'string' && ruleSource[promptKey].trim()) {
      patch[promptKey] = ruleSource[promptKey];
    }
  }

  let preferenceCount = 0;
  for (const key of PREFERENCE_KEYS) {
    if (!Object.hasOwn(prefSource, key)) continue;
    const val = sanitizePreferenceValue(key, prefSource[key]);
    if (val !== undefined) {
      patch[key] = val;
      preferenceCount++;
    }
  }

  if (Object.keys(patch).length === 0) {
    throw new Error('备份文件中未找到可恢复的规则或设置项');
  }

  const summary = {
    glossaryCount: Array.isArray(patch.glossary) ? patch.glossary.length : 0,
    danmakuLangs: patch.danmakuStaticDictByLang ? Object.keys(patch.danmakuStaticDictByLang) : [],
    promptCount: ['systemPrompt', 'userPrompt', 'danmakuSystemPrompt', 'danmakuUserPrompt']
      .filter((k) => Object.hasOwn(patch, k)).length,
    preferenceCount
  };

  return { patch, summary };
}

export function applyRulesBackupToSettings(currentSettings, backupPatch) {
  const current = mergeSettings(currentSettings || {});
  const mergedDicts = Object.assign(
    {},
    current.danmakuStaticDictByLang || {},
    backupPatch.danmakuStaticDictByLang || {}
  );
  return mergeSettings({
    ...current,
    ...backupPatch,
    danmakuStaticDictByLang: mergedDicts
  });
}
