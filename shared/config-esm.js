import './config.js';

export const BiliQwenConfig = globalThis.BiliQwenConfig;
export const {
  TARGET_LANGUAGES,
  ASR_LANGUAGES,
  ASR_MODELS,
  TRANSLATE_PRESETS,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_USER_PROMPT,
  DEFAULT_DANMAKU_SYSTEM_PROMPT,
  DEFAULT_DANMAKU_USER_PROMPT,
  DEFAULT_DANMAKU_STATIC_PRESETS,
  getDefaultDanmakuStaticText,
  getDanmakuStaticDictForLang,
  mergeDanmakuStaticDictText,
  DEFAULT_SETTINGS,
  getDashScopeBaseUrl,
  getTargetLanguagePromptName,
  getEffectiveTranslateConfig,
  getEffectiveDanmakuTranslateConfig,
  getActiveGlossary,
  mergeSettings,
  computeSimpleHash,
  getTranslateCacheSignature,
  getAsrCacheSignature,
  getDanmakuCacheSignature
} = BiliQwenConfig;
