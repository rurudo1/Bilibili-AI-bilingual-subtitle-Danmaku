import { getDashScopeBaseUrl, getEffectiveTranslateConfig, mergeSettings } from './config-esm.js';

export function endpointOrigin(url) {
  try {
    const parsed = new URL(url);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.origin : '';
  } catch {
    return '';
  }
}

// Credentials are bound to a service and its exact origin, never a URL prefix.
// A custom ASR endpoint must not silently fall back to the default host.
export function credentialOrigins(settings) {
  return {
    dashscopeApiKey: endpointOrigin(settings.dashscopeRegion === 'custom'
      ? settings.dashscopeCustomBaseUrl : getDashScopeBaseUrl(settings)),
    translateApiKey: endpointOrigin(getEffectiveTranslateConfig(settings).baseUrl),
    danmakuCustomApiKey: endpointOrigin(settings.danmakuCustomBaseUrl)
  };
}

// Older versions allowed reuse across origins. Never activate a hidden
// translation key as a side effect of disabling that unsafe reuse.
export function guardCredentials(settings, origins = credentialOrigins(settings)) {
  for (const key of Object.keys(origins)) {
    if (!origins[key]) settings[key] = '';
  }
  if (settings.translateReuseDashscopeKey &&
      (!origins.dashscopeApiKey || origins.dashscopeApiKey !== origins.translateApiKey)) {
    settings.translateReuseDashscopeKey = false;
    settings.translateApiKey = '';
  }
  return settings;
}

export function applySettingsPatch(current, patch, expectedOrigins) {
  const updates = { ...patch };
  if (patch.danmakuStaticDictByLang) {
    updates.danmakuStaticDictByLang = { ...current.danmakuStaticDictByLang, ...patch.danmakuStaticDictByLang };
  }
  const next = mergeSettings({ ...current, ...updates });
  const before = credentialOrigins(current);
  const after = credentialOrigins(next);
  for (const key of Object.keys(after)) {
    if (expectedOrigins && Object.hasOwn(patch, key) && expectedOrigins[key] !== after[key]) {
      throw new Error('接口地址已在其他窗口修改，请刷新设置页后再填写密钥');
    }
    if (after[key] !== before[key] && next[key] === current[key]) next[key] = '';
  }
  return guardCredentials(next, after);
}
