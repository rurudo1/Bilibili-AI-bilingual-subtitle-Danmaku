(function () {
  'use strict';

  const Config = window.BiliQwenConfig;
  const Cache = window.BiliQwenCache;
  const { BiliAudioSlicer, buildSlicePlan } = window.BiliQwenSlicer;
  const { BiliDanmakuManager } = window.BiliQwenDanmaku;
  const BiliSubtitleOverlay = window.BiliSubtitleOverlay;

  const danmakuManager = new BiliDanmakuManager();
  const pendingHighLikeRescue = new Map(); // normKey -> { text, time }
  let highLikeRescueTimer = null;
  let highLikeRescueSeq = 0;

  let settings = Config.mergeSettings({});
  let currentVideoKey = '';
  let currentSnapshot = null;
  let slicer = null;
  let slices = [];
  let sliceStates = new Map(); // sliceIndex -> { status, error, cues }
  let inFlightSlices = new Map(); // sliceIndex -> runToken (synchronous lock BEFORE any await!)
  const manualInFlightSlices = new Set(); // sliceIndex explicitly triggered by user click
  let sliceRunSeq = 0;
  let subtitleEpoch = 0;
  let seekTimer = null;
  const checkpoints = new Map(); // run token -> batch cache writer
  let mergedCues = [];
  let activeOfficialTrack = null; // { id, lan, lan_doc, subtitle_url, isAi }
  let officialSourceCues = null; // full cues fetched from Bilibili official subtitle JSON
  let forceQwenAsrForVideo = false;
  let initPromise = null;
  let initFailedMessage = '';
  let isEnabled = false;
  let resumeOnNextVideoReady = false;
  let lastRouteKey = '';
  let spaTimers = [];
  let spaSwitchedAtMs = 0;
  let extensionInvalidated = false;
  let officialStatusWaiters = [];
  let playUrlWaiters = [];

  function canAcceptSubtitleResult() {
    return isEnabled && !extensionInvalidated && settings.displayMode !== 'hidden';
  }

  function canScheduleSubtitles() {
    return canAcceptSubtitleResult() && !document.hidden;
  }

  function stopSubtitleJobs() {
    subtitleEpoch++;
    initPromise = null;
    initFailedMessage = '';
    for (const idx of inFlightSlices.keys()) {
      const state = sliceStates.get(idx);
      if (state?.status !== 'ready' && state?.status !== 'error') sliceStates.delete(idx);
    }
    inFlightSlices.clear();
    manualInFlightSlices.clear();
    checkpoints.clear();
    if (currentVideoKey) safeSendMessage({ type: 'CANCEL_SUBTITLE_JOBS', sessionKey: currentVideoKey });
  }

  function stopDanmakuJobs() {
    resetDanmakuJobs();
    if (currentVideoKey) safeSendMessage({ type: 'CANCEL_DANMAKU_JOBS', sessionKey: currentVideoKey });
  }

  function safeSendMessage(payload) {
    if (extensionInvalidated) return Promise.resolve(null);
    try {
      const p = chrome.runtime.sendMessage(payload);
      return Promise.resolve(p).catch((err) => {
        const msg = (err && err.message) || String(err || '');
        if (/Extension context invalidated/i.test(msg)) {
          extensionInvalidated = true;
          mergedCues = [];
          overlay.renderCue(null);
          updateUiStatus('扩展已更新重载，请按 F5 刷新当前 B 站页面即可恢复', true);
        }
        return null;
      });
    } catch (err) {
      const msg = (err && err.message) || String(err || '');
      if (/Extension context invalidated/i.test(msg)) {
        extensionInvalidated = true;
        mergedCues = [];
        overlay.renderCue(null);
        updateUiStatus('扩展已更新重载，请按 F5 刷新当前 B 站页面即可恢复', true);
      }
      return Promise.resolve(null);
    }
  }

  const diagLogs = [];
  function diag(tag, detail) {
    const ts = new Date().toTimeString().slice(0, 8);
    // Keep the clipboard and console on the same allowlist. Never log signed URLs,
    // titles, user text, provider responses or arbitrary nested objects.
    const safe = {};
    for (const [key, value] of Object.entries(detail || {})) {
      if (typeof value === 'boolean' || Number.isFinite(value) ||
          (key === 'bvid' && /^BV[a-z0-9]+$/i.test(value)) ||
          (key === 'track' && /^[a-z0-9-]{1,20}$/i.test(value)) ||
          (key === 'ccDom' && ['visible', 'none', 'unknown'].includes(value)) ||
          (['translated', 'batches'].includes(key) && /^\d+\/\d+$/.test(value))) {
        if (typeof value !== 'object') safe[key] = value;
      }
    }
    const line = `[${ts}] ${tag} ${JSON.stringify(safe)}`;
    diagLogs.push(line);
    if (diagLogs.length > 60) diagLogs.shift();
    try {
      console.log('[BiliQwen]', tag, safe);
    } catch {
      // Ignore
    }
  }

  function resolveOfficialStatusWaiters() {
    const list = officialStatusWaiters.splice(0, officialStatusWaiters.length);
    for (const fn of list) fn();
  }

  function resolvePlayUrlWaiters() {
    const list = playUrlWaiters.splice(0, playUrlWaiters.length);
    for (const fn of list) fn();
  }

  function waitForPlayUrlReady(mySession, timeoutMs = 3000) {
    if (
      currentSnapshot &&
      ((currentSnapshot.audioStreams && currentSnapshot.audioStreams.length > 0) || currentSnapshot.durlFallback)
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      playUrlWaiters.push(() => {
        if (mySession === sessionId) finish();
        else finish();
      });
    });
  }

  function waitForOfficialSubtitleStatus(mySession, timeoutMs = 2500) {
    if (
      !currentSnapshot ||
      currentSnapshot.hasOfficialSubtitles !== null ||
      (Array.isArray(currentSnapshot.officialSubtitles) && currentSnapshot.officialSubtitles.length > 0)
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      officialStatusWaiters.push(() => {
        if (mySession === sessionId) finish();
        else finish();
      });
    });
  }
  let currentSliceIndex = 0;
  let sessionId = 0;
  let videoEl = null;
  let lastTickMs = 0;
  let autoStartAttemptedForVideo = '';
  let tagsFetchedForVideo = '';

  function normalizeTagNames(rawTags) {
    if (!Array.isArray(rawTags)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawTags) {
      const name = (
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? item.tag_name || item.name || item.tagName || ''
            : ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (!name || name.length > 40) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(name);
      if (out.length >= 20) break;
    }
    return out;
  }

  function buildVideoMeta(snap) {
    return {
      title: (snap && snap.title) || '',
      desc: (snap && snap.desc) || '',
      owner: (snap && snap.owner) || '',
      tags: normalizeTagNames(snap && snap.tags)
    };
  }

  let pendingPageReqId = 0;
  const pageReqResolvers = new Map();

  function requestPageInfo(timeoutMs = 1500) {
    return new Promise((resolve) => {
      const reqId = ++pendingPageReqId;
      const timer = setTimeout(() => {
        pageReqResolvers.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pageReqResolvers.set(reqId, (snapshot) => {
        clearTimeout(timer);
        resolve(snapshot?.routeKey && snapshot.routeKey !== getRouteKeyFromLocation() ? null : snapshot);
      });
      window.postMessage({ source: 'biliqwen-content', type: 'REQUEST_PAGE_INFO', requestId: reqId }, '*');
    });
  }

  function requestDanmakuSegFromBridge(cid, segmentIndex, timeoutMs = 800) {
    return new Promise((resolve) => {
      const reqId = ++pendingPageReqId;
      const timer = setTimeout(() => {
        pageReqResolvers.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pageReqResolvers.set(reqId, (b64) => {
        clearTimeout(timer);
        resolve(b64);
      });
      window.postMessage(
        { source: 'biliqwen-content', type: 'REQUEST_DANMAKU_SEG', requestId: reqId, cid, segmentIndex },
        '*'
      );
    });
  }

  function requestSubtitleBodyFromBridge(url, timeoutMs = 4000) {
    return new Promise((resolve) => {
      const reqId = ++pendingPageReqId;
      const timer = setTimeout(() => {
        pageReqResolvers.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pageReqResolvers.set(reqId, (body) => {
        clearTimeout(timer);
        resolve(body);
      });
      window.postMessage(
        { source: 'biliqwen-content', type: 'REQUEST_SUBTITLE_BODY', requestId: reqId, url },
        '*'
      );
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'biliqwen-page-bridge') {
      return;
    }
    const { type, payload } = event.data;
    if (type === 'PAGE_INFO_RESPONSE' && payload) {
      const fn = pageReqResolvers.get(payload.requestId);
      if (fn) {
        pageReqResolvers.delete(payload.requestId);
        fn(payload.snapshot);
      }
    } else if (type === 'DANMAKU_SEG_RESPONSE' && payload) {
      const fn = pageReqResolvers.get(payload.requestId);
      if (fn) {
        pageReqResolvers.delete(payload.requestId);
        fn(payload);
      }
    } else if (type === 'SUBTITLE_BODY_RESPONSE' && payload) {
      const fn = pageReqResolvers.get(payload.requestId);
      if (fn) {
        pageReqResolvers.delete(payload.requestId);
        fn(payload.body);
      }
    } else if (type === 'SPA_URL_CHANGED' && payload) {
      handleSpaNavigation(payload);
    } else if (type === 'DANMAKU_SEG_CAPTURED' && payload) {
      const capInfo = danmakuManager.ingestCapturedSegment(
        payload.cid,
        payload.segmentIndex,
        payload.base64,
        {
          ps: payload.ps,
          pe: payload.pe,
          pullMode: payload.pullMode,
          isPartial: payload.isPartial
        }
      );
      // When Bilibili loads a new 6-minute seg.so OR a new pull_mode=1 ps/pe sub-chunk OR WBI adds high-like items,
      // wake up overlapping slices so newly discovered danmakus translate automatically (0 duplicate cost)!
      if (settings.danmakuEnabled && currentSnapshot && Number(payload.cid) === Number(currentSnapshot.cid)) {
        for (const [sIdx, info] of danmakuManager.failedSlices.entries()) {
          if (info && info.reason === 'seg_pending') {
            danmakuManager.failedSlices.delete(sIdx);
          }
        }
        const shouldWakeProcessed =
          capInfo &&
          capInfo.upgraded &&
          (capInfo.addedHighLikeCount > 0 ||
            capInfo.prevCount === 0 ||
            !capInfo.hadFullFallback ||
            capInfo.addedCount >= 25);
        if (shouldWakeProcessed) {
          const segStart = Math.max((capInfo.segIndex - 1) * 360, Number(capInfo.minAddedTime) || 0);
          const segEnd = Math.min(
            capInfo.segIndex * 360,
            Math.max(segStart + 1, (Number(capInfo.maxAddedTime) || capInfo.segIndex * 360) + 1)
          );
          const dmSlices = getEffectiveDanmakuSlices();
          for (const s of dmSlices) {
            if (s.nomEnd > segStart && s.nomStart < segEnd) {
              danmakuManager.processedSlices.delete(s.index);
              // Permanent errors remain blocked until the user retries.
            }
          }
          diag('DANMAKU_SEG_UPGRADED', {
            segIndex: capInfo.segIndex,
            addedCount: capInfo.addedCount,
            addedHighLike: capInfo.addedHighLikeCount,
            prevCount: capInfo.prevCount,
            newCount: capInfo.newCount
          });
        }
        scheduleDanmakuForCurrentTime();
      }
    } else if (type === 'PLAYURL_UPDATED' && payload) {
      handleSnapshotUpdate(payload);
      resolvePlayUrlWaiters();
    } else if (type === 'OFFICIAL_SUBTITLE_STATUS' && payload) {
      const cidMatch = currentSnapshot && payload.cid && currentSnapshot.cid && Number(payload.cid) === Number(currentSnapshot.cid);
      const aidMatch = !payload.aid || !currentSnapshot || !currentSnapshot.aid || Number(payload.aid) === Number(currentSnapshot.aid);
      const bvidMatch = !payload.bvid || !currentSnapshot || !currentSnapshot.bvid || payload.bvid.toLowerCase() === currentSnapshot.bvid.toLowerCase();
      diag('WBI_V2', {
        payloadCid: payload.cid,
        payloadAid: payload.aid,
        curCid: currentSnapshot && currentSnapshot.cid,
        curAid: currentSnapshot && currentSnapshot.aid,
        matched: Boolean(cidMatch && aidMatch && bvidMatch),
        count: Array.isArray(payload.officialSubtitles) ? payload.officialSubtitles.length : 0
      });
      if (cidMatch && aidMatch && bvidMatch) {
        currentSnapshot.hasOfficialSubtitles = payload.hasOfficialSubtitles;
        if (Array.isArray(payload.officialSubtitles)) {
          currentSnapshot.officialSubtitles = payload.officialSubtitles;
        }
        resolveOfficialStatusWaiters();
        refreshOfficialBanner();

        const usableTrack = pickBestOfficialTrack(currentSnapshot.officialSubtitles || [], { checkDom: true });
        // Hot-switch: if Qwen ASR already started before wbi/v2 arrived, cancel ASR immediately and switch to free official subtitles!
        if (isEnabled && !activeOfficialTrack && !forceQwenAsrForVideo && usableTrack) {
          diag('HOT_SWITCH_OFFICIAL', { track: usableTrack.lan });
          stopSubtitleJobs();
          slicer = null;
          slices = [];
          sliceStates.clear();
          mergedCues = [];
          overlay.renderCue(null);
          scheduleForCurrentTime(true);
        } else if (resumeOnNextVideoReady && !isEnabled) {
          resumeOnNextVideoReady = false;
          toggleEnabled(true);
        } else {
          maybeAutoStart();
        }
      }
    }
  });

  const overlay = new BiliSubtitleOverlay({
    onToggleEnabled: () => toggleEnabled(),
    onToggleForceAsr: async (forceAsr) => {
      stopSubtitleJobs();
      forceQwenAsrForVideo = Boolean(forceAsr);
      activeOfficialTrack = null;
      officialSourceCues = null;
      slicer = null;
      slices = [];
      sliceStates.clear();
      mergedCues = [];
      overlay.renderCue(null);
      refreshOfficialBanner();
      if (isEnabled) {
        await scheduleForCurrentTime(true);
      } else {
        updateUiStatus(
          forceQwenAsrForVideo
            ? '已切换为千问 ASR 模式，点击开启即可识别'
            : '已切回优先复用 B 站自带字幕（0 ASR 费用）'
        );
      }
    },
    onTargetLanguageChange: (lang) => updateSettingsPatch({ targetLanguage: lang }),
    onDisplayModeChange: (mode) => updateSettingsPatch({ displayMode: mode }),
    onDanmakuToggle: (enabled) => updateSettingsPatch({ danmakuEnabled: Boolean(enabled) }),
    onDanmakuModeChange: async (dmMode) => {
      await updateSettingsPatch({ danmakuDisplayMode: dmMode });
      danmakuManager.mount(overlay.hostEl, settings, currentSnapshot);
    },
    onBottomOffsetChange: async (pct) => {
      await updateSettingsPatch({ bottomOffsetPercent: pct });
    },
    onSliceClick: (idx) => {
      if (!isEnabled) {
        isEnabled = true;
      }
      ensureSliceReady(idx, { forceRetry: true, manual: true });
    },
    onDanmakuSliceClick: (idx) => {
      if (!settings.danmakuEnabled) return;
      danmakuManager.failedSlices.delete(idx);
      danmakuManager.processedSlices.delete(idx);
      ensureDanmakuSliceReady(idx, null, { force: true });
    },
    onRetranslate: retranslateVideo,
    onExportSrt: () => exportSrtFile(),
    onClearCache: async () => {
      if (!currentVideoKey) return;
      stopSubtitleJobs();
      stopDanmakuJobs();
      const epoch = subtitleEpoch;
      const key = currentVideoKey;
      await Cache.clearVideoCache(key);
      if (epoch !== subtitleEpoch || currentVideoKey !== key) return;
      sliceStates.clear();
      mergedCues = [];
      danmakuManager.clearTranslations();
      overlay.renderCue(null);
      renderDanmakuSlicesUi();
      updateUiStatus('已清除当前视频缓存');
    },
    onOpenOptions: () => {
      chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' }).catch(() => {});
    },
    onMounted: () => {
      refreshOverlayBilling();
      renderDanmakuSlicesUi();
    },
    onPanelOpen: () => {
      refreshOverlayBilling();
      renderDanmakuSlicesUi();
    },
    onCopyDiagLog: async () => {
      const header = [
        `URL: ${window.location.origin}${window.location.pathname}`,
        `Key: ${currentVideoKey} | aid=${currentSnapshot && currentSnapshot.aid} | cid=${currentSnapshot && currentSnapshot.cid}`,
        `BiliCCDom: ${getBilibiliPlayerSubtitleUiState()} | activeOfficial=${activeOfficialTrack ? 'yes' : 'none'}`,
        '---'
      ];
      const text = header.concat(diagLogs).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        updateUiStatus('✓ 已复制最近诊断日志到剪贴板');
      } catch {
        console.log('[BiliQwen DIAG]\n' + text);
        updateUiStatus('诊断日志已输出到 F12 Console');
      }
    }
  });

  async function retranslateVideo() {
    if (!currentVideoKey || ['hidden', 'orig_only'].includes(settings.displayMode)) {
      updateUiStatus('请切换到显示译文的模式后再重翻');
      return;
    }
    const key = currentVideoKey;
    stopSubtitleJobs();
    const epoch = subtitleEpoch;
    await Cache.clearVideoTranslationCache(key);
    if (key !== currentVideoKey || epoch !== subtitleEpoch) return;
    sliceStates.clear();
    rebuildMergedCues();
    isEnabled = true;
    await scheduleForCurrentTime(true);
  }

  function handleDisplayChange(oldMode) {
    if (oldMode === settings.displayMode) return;
    if (settings.displayMode === 'hidden') {
      stopSubtitleJobs();
      updateUiStatus('已隐藏并暂停字幕');
      return;
    }
    if (oldMode === 'orig_only' || settings.displayMode === 'orig_only' || oldMode === 'hidden') {
      stopSubtitleJobs();
      for (const [idx, st] of sliceStates) {
        if (st.sourceOnly || st.status === 'error') sliceStates.delete(idx);
      }
      rebuildMergedCues();
      scheduleForCurrentTime(true);
    }
  }

  async function loadSettings() {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
      if (resp && resp.ok && resp.settings) {
        settings = Config.mergeSettings(resp.settings);
      }
    } catch {
      settings = Config.mergeSettings({});
    }
    overlay.applySettings(settings);
  }

  async function updateSettingsPatch(patch) {
    // Apply changes in one place (storage.onChanged), with the old settings
    // still available for invalidating outstanding requests and cache signatures.
    if (patch.danmakuEnabled === false || patch.targetLanguage) stopDanmakuJobs();
    if (patch.displayMode === 'hidden' || patch.displayMode === 'orig_only' || patch.targetLanguage) {
      stopSubtitleJobs();
    }
    const result = await safeSendMessage({ type: 'SAVE_SETTINGS', patch });
    if (!result?.ok) updateUiStatus('未能保存设置，请重新加载页面', true);
  }

  async function refreshOverlayBilling() {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_MONTHLY_USAGE' });
      if (resp && resp.ok && resp.usage) {
        overlay.setBillingSummary(resp.usage, resp.monthlyBudgetUsd);
      }
    } catch {
      // Ignore
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.biliqwen_usage_v1) {
      refreshOverlayBilling();
    }
    if (area === 'local' && changes.biliqwen_settings && changes.biliqwen_settings.newValue) {
      const previous = settings;
      const prevTransSig = currentSnapshot
        ? Config.getTranslateCacheSignature(settings, currentSnapshot.title, currentSnapshot)
        : '';
      const prevDmSig = currentSnapshot
        ? Config.getDanmakuCacheSignature(settings, currentSnapshot.title, currentSnapshot)
        : '';
      settings = Config.mergeSettings(changes.biliqwen_settings.newValue);
      overlay.applySettings(settings);
      const nextTransSig = currentSnapshot
        ? Config.getTranslateCacheSignature(settings, currentSnapshot.title, currentSnapshot)
        : '';
      const nextDmSig = currentSnapshot
        ? Config.getDanmakuCacheSignature(settings, currentSnapshot.title, currentSnapshot)
        : '';
      const sourceChanged = ['allowAsrFallback', 'preferOfficialSubtitles', 'useBilibiliAiSubtitles']
        .some(key => settings[key] !== previous[key]) ||
        Config.getAsrCacheSignature(previous) !== Config.getAsrCacheSignature(settings);
      if (sourceChanged) {
        stopSubtitleJobs();
        activeOfficialTrack = officialSourceCues = slicer = null;
        slices = [];
        sliceStates.clear();
        rebuildMergedCues();
        if (canScheduleSubtitles()) scheduleForCurrentTime(true);
      } else if (prevTransSig && nextTransSig && prevTransSig !== nextTransSig) {
        refreshTranslationsFromCacheOrRun();
      } else {
        handleDisplayChange(previous.displayMode);
      }
      if (previous.displayMode !== settings.displayMode) renderActiveCue();
      if ((previous.danmakuEnabled && !settings.danmakuEnabled) || prevDmSig !== nextDmSig || sourceChanged) {
        stopDanmakuJobs();
      }
      if (prevDmSig !== nextDmSig || sourceChanged) {
        danmakuManager.clearTranslations();
      }
      danmakuManager.mount(overlay.hostEl, settings, currentSnapshot);
      if (settings.danmakuEnabled && !previous.danmakuEnabled) danmakuManager.failedSlices.clear();
      renderDanmakuSlicesUi();
      if (settings.danmakuEnabled && !document.hidden) scheduleDanmakuForCurrentTime();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // Never abort already-paid in-flight requests when switching tabs: let them finish
      // and save to IndexedDB cache, while blocking any NEW slices/batches while hidden.
      if (highLikeRescueTimer) {
        clearTimeout(highLikeRescueTimer);
        highLikeRescueTimer = null;
      }
      pendingHighLikeRescue.clear();
    } else {
      if (canScheduleSubtitles()) scheduleForCurrentTime(false);
      if (settings.danmakuEnabled) scheduleDanmakuForCurrentTime();
    }
  });

  function getVideoElement() {
    const v =
      document.querySelector('#bilibili-player .bpx-player-video-wrap video') ||
      document.querySelector('#bilibili-player video') ||
      document.querySelector('.bpx-player-video-wrap video') ||
      document.querySelector('video');
    return v || null;
  }

  function bindVideoElement() {
    const v = getVideoElement();
    if (!v || v === videoEl) return;

    if (videoEl) {
      videoEl.removeEventListener('timeupdate', onTimeUpdate);
      videoEl.removeEventListener('seeking', onSeeking);
      videoEl.removeEventListener('seeked', onSeeked);
      videoEl.removeEventListener('play', onPlay);
    }
    videoEl = v;
    videoEl.addEventListener('timeupdate', onTimeUpdate);
    videoEl.addEventListener('seeking', onSeeking);
    videoEl.addEventListener('seeked', onSeeked);
    videoEl.addEventListener('play', onPlay);
  }

  function onTimeUpdate() {
    // Hard guard: never render even 1 frame of old video's cues if SPA URL already changed!
    if (lastRouteKey && getRouteKeyFromLocation() !== lastRouteKey) {
      handleSpaNavigation();
      return;
    }
    renderActiveCue();
    if (videoEl && settings.danmakuEnabled) {
      danmakuManager.onTimeUpdate(videoEl.currentTime);
    }
    if (videoEl?.seeking || seekTimer) return;
    const now = Date.now();
    if (now - lastTickMs < 350) return;
    lastTickMs = now;
    if (isEnabled) {
      scheduleForCurrentTime(false);
    }
    if (settings.danmakuEnabled) {
      scheduleDanmakuForCurrentTime();
    }
  }

  function onSeeking() {
    clearTimeout(seekTimer);
    seekTimer = null;
  }

  function onSeeked() {
    renderActiveCue();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      seekTimer = null;
      if (!videoEl || videoEl.seeking || document.hidden) return;
      const target = findSliceIndexAtTime(videoEl.currentTime);
      for (const [idx, token] of inFlightSlices) {
        if (idx === target || manualInFlightSlices.has(idx)) continue;
        checkpoints.delete(token);
        inFlightSlices.delete(idx);
        if (sliceStates.get(idx)?.status !== 'ready') sliceStates.delete(idx);
        safeSendMessage({ type: 'CANCEL_SUBTITLE_JOBS', sessionKey: currentVideoKey, sliceIndex: idx });
      }
      if (isEnabled) scheduleForCurrentTime(true);
      if (settings.danmakuEnabled) {
        danmakuManager.onTimeUpdate(videoEl.currentTime);
        scheduleDanmakuForCurrentTime();
      }
    }, 300);
  }

  function onPlay() {
    if (videoEl?.seeking || seekTimer) return;
    if (isEnabled) {
      scheduleForCurrentTime(false);
    }
    if (settings.danmakuEnabled) {
      scheduleDanmakuForCurrentTime();
    }
  }

  function findCueAtTime(t) {
    if (!mergedCues.length) return null;
    let lo = 0;
    let hi = mergedCues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = mergedCues[mid];
      if (t < c.start) {
        hi = mid - 1;
      } else if (t > c.end) {
        lo = mid + 1;
      } else {
        return c;
      }
    }
    return null;
  }

  function renderActiveCue() {
    if (!videoEl || !isEnabled) {
      overlay.renderCue(null);
      return;
    }
    const cue = findCueAtTime(videoEl.currentTime);
    overlay.renderCue(cue);
  }

  function overlapsCue(a, b) {
    const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
    const minDur = Math.max(0.2, Math.min(a.end - a.start, b.end - b.start));
    return overlap / minDur > 0.65;
  }

  function rebuildMergedCues() {
    const all = [];
    for (const s of slices) {
      const st = sliceStates.get(s.index);
      if (Array.isArray(st?.cues)) {
        for (const c of st.cues) all.push(c);
      }
    }
    all.sort((a, b) => a.start - b.start);

    // Safety dedup for rare near-duplicate overlap cues
    const deduped = [];
    for (const c of all) {
      const prev = deduped[deduped.length - 1];
      if (prev) {
        if (overlapsCue(prev, c) && (prev.text === c.text || prev.text.includes(c.text) || c.text.includes(prev.text))) {
          if ((prev.missing && !c.missing) ||
              (Boolean(c.missing) === Boolean(prev.missing) && c.text.length > prev.text.length)) {
            deduped[deduped.length - 1] = { ...c };
          }
          continue;
        }
        if (prev.end > c.start) {
          prev.end = Math.max(prev.start + 0.1, c.start - 0.02);
        }
      }
      deduped.push(Object.assign({}, c));
    }

    mergedCues = deduped;
    renderActiveCue();
  }

  function findSliceIndexAtTime(t) {
    if (!slices.length) return 0;
    for (let i = 0; i < slices.length; i++) {
      if (t < slices[i].nomEnd || slices[i].isLast) return i;
    }
    return slices.length - 1;
  }

  function updateUiStatus(customText, isError = false) {
    let busyCount = 0;
    let activeDesc = '';
    for (const [idx, st] of sliceStates.entries()) {
      if (st.status === 'slicing' || st.status === 'asr' || st.status === 'translating') {
        busyCount++;
        const labelMap = {
          slicing: '切片提取音频中',
          asr: '千问 ASR 识别中',
          translating: '批量翻译中'
        };
        if (!activeDesc) {
          activeDesc = `切片 ${idx + 1}/${slices.length} · ${labelMap[st.status]}...`;
        }
      }
    }

    let text = customText;
    if (!text) {
      if (!isEnabled) {
        text = '待机中：点击下方按钮按需切片识别并翻译';
      } else if (activeDesc) {
        text = busyCount > 1 ? `${activeDesc}（共 ${busyCount} 片并发）` : activeDesc;
      } else {
        const curSt = sliceStates.get(currentSliceIndex);
        if (curSt && curSt.status === 'ready') {
          const nextIdx = currentSliceIndex + 1;
          const nextSt = sliceStates.get(nextIdx);
          if (nextIdx < slices.length && (!nextSt || nextSt.status === 'idle')) {
            text = Number(settings.prefetchLeadSeconds) > 0
              ? `切片 ${currentSliceIndex + 1} 已就绪（结束前 ${settings.prefetchLeadSeconds}s 预加载下一片）`
              : `切片 ${currentSliceIndex + 1} 已就绪（预加载已关闭）`;
          } else if (nextIdx < slices.length && nextSt && nextSt.status === 'ready') {
            text = `切片 ${currentSliceIndex + 1} 播放中 · 切片 ${nextIdx + 1} 已预加载完成 ✓`;
          } else {
            text = `切片 ${currentSliceIndex + 1}/${slices.length} 已就绪 ✓`;
          }
        } else if (curSt && curSt.status === 'error') {
          text = `切片 ${currentSliceIndex + 1} 失败：${curSt.error}`;
          isError = true;
        } else {
          text = '正在准备音频切片索引...';
        }
      }
    }

    let pillLabel = 'AI字幕';
    if (isError) pillLabel = 'AI字幕·出错';
    else if (busyCount > 0) pillLabel = `识别/翻译中`;
    else if (isEnabled) pillLabel = 'AI字幕 ✓';

    overlay.setStatus({
      enabled: isEnabled,
      busy: busyCount > 0,
      error: isError,
      text,
      pillLabel
    });
    overlay.renderSlices(slices, sliceStates, currentSliceIndex);
  }

  function isSubtitleUrlValidForSnapshot(subtitleUrl, snap) {
    const urlStr = String(subtitleUrl || '');
    if (!urlStr) return false;
    const m = urlStr.match(/\/bfs\/ai_subtitle\/prod\/(\d+)/i);
    if (m && snap) {
      const digits = m[1];
      if (snap.aid && !digits.startsWith(String(snap.aid))) return false;
      if (snap.cid && !digits.includes(String(snap.cid))) return false;
    }
    return true;
  }

  /**
   * Ground-truth check on Bilibili's own player control bar:
   * When Bilibili renders a video with NO subtitles, `.bpx-player-ctrl-subtitle` is absent or display:none.
   */
  function getBilibiliPlayerSubtitleUiState() {
    const bar =
      document.querySelector('#bilibili-player .bpx-player-ctrl-bottom') ||
      document.querySelector('.bpx-player-ctrl-bottom');
    if (!bar) return 'unknown';
    const ccBtn =
      document.querySelector('#bilibili-player .bpx-player-ctrl-subtitle') ||
      document.querySelector('.bpx-player-ctrl-subtitle');
    if (!ccBtn) return 'none';
    const style = window.getComputedStyle(ccBtn);
    if (style.display === 'none' || style.visibility === 'hidden') return 'none';
    const rect = ccBtn.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 'none';
    return 'visible';
  }

  function pickBestOfficialTrack(tracks, opts = {}) {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;
    if (forceQwenAsrForVideo || (settings.preferOfficialSubtitles === false && settings.allowAsrFallback !== false)) return null;

    if (opts.checkDom && getBilibiliPlayerSubtitleUiState() === 'none') {
      return null;
    }

    const allowAi = settings.useBilibiliAiSubtitles !== false;
    const candidates = tracks.filter(
      (t) =>
        t &&
        t.subtitle_url &&
        (allowAi || !t.isAi) &&
        isSubtitleUrlValidForSnapshot(t.subtitle_url, currentSnapshot)
    );
    if (candidates.length === 0) return null;

    // Prefer the requested source over an existing target-language translation.
    // Within a language, prefer human captions. Keep all allowed tracks as fallback.
    const lang = code => String(code || '').toLowerCase().replace(/^ai-/, '').split(/[-_]/)[0];
    const source = lang(settings.asrLanguage || 'zh');
    const target = lang(settings.targetLanguage);
    const scoreTrack = t => {
      const track = lang(t.lan);
      let score = t.isAi ? 0 : 1;
      if (source !== 'auto' && track === source) score += 8;
      if (source === 'auto' && track === 'zh') score += 2;
      if (track && track === target && source !== target) score -= 4;
      return score;
    };

    const sorted = candidates.slice().sort((a, b) => scoreTrack(b) - scoreTrack(a));
    return sorted[0];
  }

  function refreshOfficialBanner() {
    const rawTracks = (currentSnapshot && currentSnapshot.officialSubtitles) || [];
    const validTracks = rawTracks.filter((t) => isSubtitleUrlValidForSnapshot(t && t.subtitle_url, currentSnapshot));
    const domState = getBilibiliPlayerSubtitleUiState();
    const hasAny = validTracks.length > 0 && domState !== 'none';
    const best = hasAny ? pickBestOfficialTrack(validTracks) : null;
    const firstTrack = activeOfficialTrack || best || (hasAny ? validTracks[0] : null);
    overlay.setOfficialSubtitleHint({
      hasOfficial: hasAny,
      usableOfficial: Boolean(best || activeOfficialTrack),
      usingOfficial: Boolean(activeOfficialTrack),
      forcedAsr: Boolean(forceQwenAsrForVideo),
      track: firstTrack
    });
  }

  function getActiveSourceSignature() {
    if (activeOfficialTrack) {
      return `official_${activeOfficialTrack.id || activeOfficialTrack.lan}_${settings.firstSliceSeconds}_${settings.sliceSeconds}`;
    }
    return Config.getAsrCacheSignature(settings);
  }

  function normalizeSubtitleBody(body) {
    if (!Array.isArray(body)) return [];
    return body
      .map((item) => ({
        start: Number(item.from) || 0,
        end: Math.max(Number(item.to) || 0, (Number(item.from) || 0) + 0.2),
        text: String(item.content || '').trim()
      }))
      .filter((c) => c.text.length > 0)
      .sort((a, b) => a.start - b.start);
  }

  async function fetchOfficialSubtitleCues(subtitleUrl) {
    const url = String(subtitleUrl || '').startsWith('//')
      ? `https:${subtitleUrl}`
      : String(subtitleUrl || '');
    if (!url) throw new Error('自带字幕链接为空');

    // Tier 1: Page MAIN-world captured cache or in-page fetch (exact Bilibili Origin + Referer)
    const bridgeBody = await requestSubtitleBodyFromBridge(url);
    const bridgeCues = normalizeSubtitleBody(bridgeBody);
    if (bridgeCues.length > 0) return bridgeCues;

    // Tier 2: Content-script direct fetch
    try {
      const res = await fetch(url, { method: 'GET', credentials: 'omit' });
      if (res.ok) {
        const json = await res.json();
        const cues = normalizeSubtitleBody(json && json.body);
        if (cues.length > 0) return cues;
      }
    } catch {
      // Fall through to SW fetch
    }

    // Tier 3: Background service worker fetch with DNR Referer rule
    const resp = await chrome.runtime.sendMessage({
      type: 'FETCH_OFFICIAL_SUBTITLE',
      url
    });
    if (resp && resp.ok && Array.isArray(resp.cues) && resp.cues.length > 0) {
      return resp.cues;
    }
    throw new Error((resp && resp.error) || '拉取 B 站自带字幕 JSON 失败或内容为空');
  }

  function ensureSlicerInitialized() {
    if ((slicer || officialSourceCues) && slices.length > 0) {
      return Promise.resolve(true);
    }
    if (initPromise) return initPromise;

    const mySession = sessionId;
    const epoch = subtitleEpoch;
    const stale = () => mySession !== sessionId || epoch !== subtitleEpoch || !canScheduleSubtitles();
    initFailedMessage = '';
    initPromise = (async () => {
      const prevCid = currentSnapshot ? Number(currentSnapshot.cid) || 0 : 0;
      const prevOfficialSubs =
        currentSnapshot && Array.isArray(currentSnapshot.officialSubtitles)
          ? currentSnapshot.officialSubtitles
          : [];
      const prevHasOfficial = currentSnapshot ? currentSnapshot.hasOfficialSubtitles : null;
      const prevTags = normalizeTagNames(currentSnapshot && currentSnapshot.tags);

      const snap = (await requestPageInfo()) || currentSnapshot;
      if (stale()) return false;
      if (snap?.cid && prevCid && Number(snap.cid) !== prevCid) {
        handleSnapshotUpdate(snap);
        return false;
      }
      if (snap?.cid) {
        // Never lose previously captured official subtitle tracks or tags ONLY when it is the exact same cid
        const sameCid = prevCid > 0 && Number(snap.cid) === prevCid;
        if (sameCid && (!snap.officialSubtitles || snap.officialSubtitles.length === 0) && prevOfficialSubs.length > 0) {
          snap.officialSubtitles = prevOfficialSubs;
          snap.hasOfficialSubtitles = true;
        } else if (sameCid && snap.hasOfficialSubtitles === null && prevHasOfficial !== null) {
          snap.hasOfficialSubtitles = prevHasOfficial;
        }
        const snapTags = normalizeTagNames(snap.tags);
        snap.tags = snapTags.length ? snapTags : sameCid ? prevTags : [];
        currentSnapshot = snap;
      }

      if (
        currentSnapshot &&
        (!Array.isArray(currentSnapshot.tags) || currentSnapshot.tags.length === 0) &&
        (currentSnapshot.bvid || currentSnapshot.aid)
      ) {
        await ensureVideoTagsLoaded(currentSnapshot);
        if (stale()) return false;
      }

      const fallbackDur =
        (videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0) ||
        (currentSnapshot && currentSnapshot.duration) ||
        0;

      // 1. Prefer Bilibili's own official/built-in subtitles ONLY from trusted /x/player/wbi/v2 matching this exact cid!
      // (Never call deprecated /x/player/v2 without WBI, which is infamous for returning random other videos' subtitles!)
      if (currentSnapshot && !forceQwenAsrForVideo && (settings.preferOfficialSubtitles !== false || settings.allowAsrFallback === false)) {
        if (currentSnapshot.hasOfficialSubtitles === null && (!currentSnapshot.officialSubtitles || currentSnapshot.officialSubtitles.length === 0)) {
          updateUiStatus('正在检测 B 站自带字幕...');
          await waitForOfficialSubtitleStatus(mySession, 2500);
          if (stale()) return false;
          const freshSnap = await requestPageInfo();
          if (stale()) return false;
          if (freshSnap && Number(freshSnap.cid) === Number(currentSnapshot.cid)) {
            if (freshSnap.officialSubtitles && freshSnap.officialSubtitles.length > 0) {
              currentSnapshot.officialSubtitles = freshSnap.officialSubtitles;
              currentSnapshot.hasOfficialSubtitles = true;
            } else if (freshSnap.hasOfficialSubtitles === false) {
              currentSnapshot.hasOfficialSubtitles = false;
            }
          }
        }

        const tracks = Array.isArray(currentSnapshot.officialSubtitles) ? currentSnapshot.officialSubtitles : [];
        let bestTrack = pickBestOfficialTrack(tracks);

        // Cross-check against Bilibili's own player CC button DOM (ground truth against backend cache pollution!)
        if (bestTrack && getBilibiliPlayerSubtitleUiState() === 'none') {
          await new Promise((r) => setTimeout(r, 400));
          if (stale()) return false;
          if (getBilibiliPlayerSubtitleUiState() === 'none') {
            diag('OFFICIAL_REJECT_NO_CC_BTN', {
              bvid: currentSnapshot.bvid,
              cid: currentSnapshot.cid,
              track: bestTrack.lan
            });
            currentSnapshot.officialSubtitles = [];
            currentSnapshot.hasOfficialSubtitles = false;
            bestTrack = null;
          }
        }

        if (bestTrack) {
          diag('OFFICIAL_USE', {
            bvid: currentSnapshot.bvid,
            aid: currentSnapshot.aid,
            cid: currentSnapshot.cid,
            track: bestTrack.lan
          });
          updateUiStatus(`正在免费拉取 B 站${bestTrack.lan_doc || '自带字幕'}...`);
          // Do NOT silently fall back to paid Qwen ASR when official track exists!
          const officialCues = await fetchOfficialSubtitleCues(bestTrack.subtitle_url);
          if (stale()) return false;
          activeOfficialTrack = bestTrack;
          officialSourceCues = officialCues;
          const lastEnd = officialCues[officialCues.length - 1].end || 0;
          const totalDur = Math.max(fallbackDur, lastEnd);
          slices = buildSlicePlan(totalDur, settings);
          refreshOfficialBanner();
          await hydrateCachedSlices();
          return true;
        }
      }

      if (settings.allowAsrFallback === false && !forceQwenAsrForVideo) {
        throw new Error('没有可用自带字幕，已按设置禁止自动语音识别');
      }

      // 2. Fallback to Qwen ASR audio slicing (only when video genuinely has no usable official track or user forced ASR)
      activeOfficialTrack = null;
      officialSourceCues = null;
      refreshOfficialBanner();

      if (!currentSnapshot || ((!currentSnapshot.audioStreams || !currentSnapshot.audioStreams.length) && !currentSnapshot.durlFallback)) {
        updateUiStatus('正在等待当前视频音频流就绪...');
        await waitForPlayUrlReady(mySession, 3000);
        if (stale()) return false;
        const freshPlaySnap = await requestPageInfo();
        if (stale()) return false;
        if (freshPlaySnap && Number(freshPlaySnap.cid) === Number(currentSnapshot?.cid) &&
            ((freshPlaySnap.audioStreams && freshPlaySnap.audioStreams.length) || freshPlaySnap.durlFallback)) {
          currentSnapshot = Object.assign({}, currentSnapshot, freshPlaySnap);
        }
      }

      if (!currentSnapshot || ((!currentSnapshot.audioStreams || !currentSnapshot.audioStreams.length) && !currentSnapshot.durlFallback)) {
        throw new Error('暂未获取到当前视频的音频流，请稍等播放器加载完成或刷新页面。');
      }

      diag('ASR_INIT', {
        bvid: currentSnapshot.bvid,
        aid: currentSnapshot.aid,
        cid: currentSnapshot.cid,
        ccDom: getBilibiliPlayerSubtitleUiState()
      });

      slicer = new BiliAudioSlicer(
        currentSnapshot.audioStreams,
        currentSnapshot.durlFallback,
        fallbackDur
      );

      const initInfo = await slicer.initialize();
      if (stale()) return false;
      const totalDur = Math.max(initInfo.totalDuration || 0, fallbackDur || 0);
      if (totalDur <= 0) {
        throw new Error('无法确定视频时长，请等待视频加载。');
      }

      slices = buildSlicePlan(totalDur, settings);
      await hydrateCachedSlices();
      return true;
    })()
      .catch((err) => {
        if (stale()) return false;
        initFailedMessage = err && err.message ? err.message : String(err);
        throw err;
      })
      .finally(() => {
        if (epoch === subtitleEpoch) initPromise = null;
      });

    return initPromise;
  }

  async function hydrateCachedSlices() {
    const epoch = subtitleEpoch;
    if (!currentVideoKey || !currentSnapshot || !slices.length) return;
    const sourceSig = getActiveSourceSignature();
    const transSig = Config.getTranslateCacheSignature(settings, currentSnapshot.title, currentSnapshot);

    for (const s of slices) {
      const trKey = Cache.makeTransKey(currentVideoKey, sourceSig, transSig, s.index);
      const cached = await Cache.getTransSlice(trKey);
      if (epoch !== subtitleEpoch) return;
      if (cached && Array.isArray(cached.cues)) {
        sliceStates.set(s.index, { status: 'ready', cues: cached.cues });
      }
    }
    rebuildMergedCues();
    overlay.renderSlices(slices, sliceStates, currentSliceIndex);
  }

  async function refreshTranslationsFromCacheOrRun() {
    stopSubtitleJobs();
    const epoch = subtitleEpoch;
    sliceStates.clear();
    rebuildMergedCues();
    await hydrateCachedSlices();
    if (epoch === subtitleEpoch && canScheduleSubtitles()) await scheduleForCurrentTime(true);
  }

  async function ensureSliceReady(sliceIndex, opts = {}) {
    if (!canScheduleSubtitles() || sliceIndex < 0 || sliceIndex >= slices.length) return;
    const isManual = Boolean(opts.manual || opts.forceRetry);
    // Cap only automatic background scheduling at 2 concurrent auto slices;
    // explicit manual slice clicks can pre-translate multiple slices in parallel freely!
    if (!isManual && !inFlightSlices.has(sliceIndex)) {
      let autoInFlight = 0;
      for (const idx of inFlightSlices.keys()) {
        if (!manualInFlightSlices.has(idx)) autoInFlight++;
      }
      if (autoInFlight >= 2) return;
    }
    const mySession = sessionId;

    // SYNCHRONOUS in-flight lock BEFORE any await!
    // Prevents concurrent timeupdate/play/seeked events from launching duplicate ASR jobs
    // that abort each other and oscillate "切片 -> ASR -> 切片 -> ASR".
    if (inFlightSlices.has(sliceIndex)) {
      if (isManual) manualInFlightSlices.add(sliceIndex);
      return;
    }

    const existing = sliceStates.get(sliceIndex);
    if (existing) {
      if (existing.status === 'ready') return;
      if (existing.status === 'slicing' || existing.status === 'asr' || existing.status === 'translating') {
        return;
      }
      if (existing.status === 'error' && !opts.forceRetry) {
        return;
      }
    }

    const usingOfficial = Boolean(activeOfficialTrack && Array.isArray(officialSourceCues));
    if (!usingOfficial && (!settings.dashscopeApiKey || !settings.dashscopeApiKey.trim())) {
      const msg = '本视频无自带字幕，请先点击「⚙ 设置」填写阿里云百炼 API Key';
      sliceStates.set(sliceIndex, { status: 'error', error: msg });
      updateUiStatus(msg, true);
      overlay.togglePanel(true);
      return;
    }

    const tCfg = Config.getEffectiveTranslateConfig(settings);
    if (!tCfg.apiKey && settings.displayMode !== 'orig_only') {
      const msg = '请先点击「⚙ 设置」填写翻译 API Key';
      sliceStates.set(sliceIndex, { status: 'error', error: msg });
      updateUiStatus(msg, true);
      overlay.togglePanel(true);
      return;
    }

    const myRunToken = ++sliceRunSeq;
    inFlightSlices.set(sliceIndex, myRunToken);
    if (isManual) manualInFlightSlices.add(sliceIndex);
    const isStillOwner = () => canAcceptSubtitleResult() && mySession === sessionId && inFlightSlices.get(sliceIndex) === myRunToken;

    const slice = slices[sliceIndex];
    const sourceSig = getActiveSourceSignature();
    const transSig = Config.getTranslateCacheSignature(settings, currentSnapshot.title, currentSnapshot);
    const asrKey = Cache.makeAsrKey(currentVideoKey, sourceSig, sliceIndex);
    const transKey = Cache.makeTransKey(currentVideoKey, sourceSig, transSig, sliceIndex);

    try {
      // 1. Check full translation cache
      const cachedTrans = await Cache.getTransSlice(transKey);
      if (!isStillOwner()) return;
      if (cachedTrans && Array.isArray(cachedTrans.cues)) {
        sliceStates.set(sliceIndex, { status: 'ready', cues: cachedTrans.cues });
        rebuildMergedCues();
        updateUiStatus();
        return;
      }

      // 2. Get source cues: Official Bilibili subtitles (0 ASR cost) OR cached ASR OR fresh Qwen ASR
      let rawCues = null;
      if (usingOfficial) {
        rawCues = officialSourceCues.filter((c) => {
          const mid = (c.start + c.end) / 2;
          if (slice.isLast) {
            return mid >= slice.nomStart && mid <= slice.nomEnd + 2;
          }
          return mid >= slice.nomStart && mid < slice.nomEnd;
        });
      } else {
        const cachedAsr = await Cache.getAsrSlice(asrKey);
        if (!isStillOwner()) return;

        if (cachedAsr && Array.isArray(cachedAsr.cues)) {
          rawCues = cachedAsr.cues;
        } else {
          if (settings.displayMode === 'orig_only' && !forceQwenAsrForVideo) {
            throw new Error('仅原文模式没有可用字幕或识别缓存，已暂停自动语音识别');
          }
          // Extract audio slice WAV in browser
          sliceStates.set(sliceIndex, { status: 'slicing' });
          updateUiStatus();
          diag('SLICE_START', { sliceIndex, nomStart: slice.nomStart, nomEnd: slice.nomEnd });

          const wavObj = await slicer.extractSliceWavBase64(slice, settings.sliceOverlapSeconds);
          if (!isStillOwner()) return;

          if (wavObj.isSilent) {
            rawCues = [];
          } else {
            // Upload & transcribe via background service worker
            sliceStates.set(sliceIndex, { status: 'asr' });
            updateUiStatus();

            const asrResp = await chrome.runtime.sendMessage({
              type: 'RUN_SLICE_ASR',
              forceAsr: forceQwenAsrForVideo,
              sessionKey: currentVideoKey,
              sliceIndex,
              wavBase64: wavObj.wavBase64,
              wavStartSec: wavObj.wavStartSec,
              wavDurationSec: wavObj.wavDurationSec,
              filename: `${currentSnapshot.bvid || 'bili'}_${currentSnapshot.cid || '0'}_s${sliceIndex}.wav`
            });

            if (!isStillOwner()) return;
            if (!asrResp || !asrResp.ok) {
              if (asrResp && asrResp.aborted) {
                sliceStates.set(sliceIndex, { status: 'idle' });
                updateUiStatus();
                return;
              }
              throw new Error((asrResp && asrResp.error) || '百炼 ASR 识别失败');
            }

            // Independent ASR runs can place the same midpoint on opposite sides
            // of a cut. Retain crossing cues and deduplicate after merging slices.
            refreshOverlayBilling();
            rawCues = (asrResp.sentences || []).filter(c =>
              c.end > slice.nomStart && c.start < slice.nomEnd + (slice.isLast ? 2 : 0)
            );
          }

          await Cache.putAsrSlice({
            key: asrKey,
            videoKey: currentVideoKey,
            sliceIndex,
            nomStart: slice.nomStart,
            nomEnd: slice.nomEnd,
            cues: rawCues
          });
        }
      }

      if (!isStillOwner()) return;

      if (settings.displayMode === 'orig_only') {
        // Never save raw cues as final translations, even when IDs and times match.
        sliceStates.set(sliceIndex, { status: 'ready', cues: rawCues, sourceOnly: true });
        rebuildMergedCues();
        updateUiStatus();
        return;
      }

      // 3. Batch translate via background service worker
      if (rawCues.length === 0) {
        sliceStates.set(sliceIndex, { status: 'ready', cues: [] });
        await Cache.putTransSlice({
          key: transKey,
          videoKey: currentVideoKey,
          sliceIndex,
          cues: []
        });
        rebuildMergedCues();
        updateUiStatus();
        return;
      }

      sliceStates.set(sliceIndex, { status: 'translating' });
      updateUiStatus();

      // Provide previous slice's tail translated lines as context if available
      let initialContext = [];
      const prevState = sliceStates.get(sliceIndex - 1);
      if (Array.isArray(prevState?.cues)) {
        const ctxN = Math.max(0, Number(settings.contextLines ?? 2));
        if (ctxN > 0) initialContext = prevState.cues.slice(-ctxN);
      }

      // Reuse a neighbour's exact crossing line even when ASR timestamps drift.
      // Keep the current timestamps so retry checkpoints still match this slice.
      if (!usingOfficial) {
        const next = sliceStates.get(sliceIndex + 1);
        rawCues = rawCues.map(c => {
          const neighbour = c.start < slice.nomStart ? prevState : c.end > slice.nomEnd ? next : null;
          const match = neighbour?.cues?.find(other => other.trans && !other.missing &&
            other.text === c.text && overlapsCue(other, c));
          return match ? { ...c, trans: match.trans } : c;
        });
      }
      const partialKey = transKey + '::partial';
      const partial = await Cache.getTransSlice(partialKey);
      if (!isStillOwner()) return;
      const completedBatches = Array.isArray(partial?.completedBatches) ? partial.completedBatches : [];
      checkpoints.set(myRunToken, async (index, cues) => {
        if (!isStillOwner()) return { stale: true };
        completedBatches[index] = cues;
        const saved = await Cache.putTransSlice({
          key: partialKey, videoKey: currentVideoKey, sliceIndex, completedBatches: completedBatches.slice()
        });
        if (saved === false) diag('CHECKPOINT_WRITE_FAILED', { sliceIndex, index });
        return { ok: true };
      });
      const trResp = await chrome.runtime.sendMessage({
        type: 'RUN_TRANSLATE_SLICE',
        runToken: myRunToken,
        completedBatches,
        sessionKey: currentVideoKey,
        sliceIndex,
        cues: rawCues,
        initialContext,
        videoMeta: buildVideoMeta(currentSnapshot)
      });

      if (!isStillOwner()) return;
      if (!trResp || !trResp.ok) {
        if (trResp && trResp.aborted) {
          sliceStates.set(sliceIndex, { status: 'idle' });
          updateUiStatus();
          return;
        }
        throw new Error((trResp && trResp.error) || '大模型翻译失败');
      }

      const translatedCues = trResp.cues;
      if (!Array.isArray(translatedCues) || translatedCues.length !== rawCues.length) {
        throw new Error('译文行数与原文不一致，请点击切片重试');
      }
      const missing = translatedCues.filter(c => c.missing).length;
      if (missing) {
        // Keep the checkpoint for manual retry, never publish an incomplete cache hit.
        sliceStates.set(sliceIndex, {
          status: 'error', cues: translatedCues, error: `${missing} 行未译，点击该切片重试`
        });
        rebuildMergedCues();
        updateUiStatus();
        refreshOverlayBilling();
        return;
      }
      sliceStates.set(sliceIndex, { status: 'ready', cues: translatedCues });
      const saved = await Cache.putTransSlice({
        key: transKey,
        videoKey: currentVideoKey,
        sliceIndex,
        cues: translatedCues
      });

      if (!isStillOwner()) return;
      if (saved) await Cache.deleteTransSlice(partialKey);
      if (!isStillOwner()) return;
      rebuildMergedCues();
      updateUiStatus();
      refreshOverlayBilling();
      if (settings.danmakuEnabled) scheduleDanmakuForCurrentTime();
    } catch (err) {
      if (!isStillOwner()) return;
      const errMsg = err && err.message ? err.message : String(err);
      diag('SLICE_FAILED', { sliceIndex });
      sliceStates.set(sliceIndex, { status: 'error', error: errMsg, cues: existing?.cues });
      updateUiStatus(`切片 ${sliceIndex + 1} 失败：${errMsg}`, true);
    } finally {
      checkpoints.delete(myRunToken);
      if (inFlightSlices.get(sliceIndex) === myRunToken) {
        inFlightSlices.delete(sliceIndex);
        manualInFlightSlices.delete(sliceIndex);
      }
    }
  }

  function getEffectiveDanmakuSlices() {
    if (slices.length) return slices;
    const dur =
      (videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0) ||
      (currentSnapshot && currentSnapshot.duration) ||
      0;
    return dur > 0 ? buildSlicePlan(dur, settings) : [];
  }

  function renderDanmakuSlicesUi() {
    const dmSlices = getEffectiveDanmakuSlices();
    const t = videoEl ? videoEl.currentTime : 0;
    let curIdx = 0;
    for (let i = 0; i < dmSlices.length; i++) {
      if (t < dmSlices[i].nomEnd || dmSlices[i].isLast) {
        curIdx = i;
        break;
      }
    }
    overlay.renderDanmakuSlices(dmSlices, danmakuManager.sliceStates, curIdx, Boolean(settings.danmakuEnabled));
  }

  let danmakuGeneration = 0;
  const pendingDanmakuRequests = new Map(); // normalized text -> shared response promise
  const dmTextKey = window.BiliQwenDanmaku.normalizeDanmakuKey;

  function resetDanmakuJobs() {
    danmakuGeneration++;
    if (highLikeRescueTimer) clearTimeout(highLikeRescueTimer);
    highLikeRescueTimer = null;
    pendingHighLikeRescue.clear();
    pendingDanmakuRequests.clear();
    danmakuManager.rescuedHighLikeKeys.clear();
    for (const idx of danmakuManager.inflightSlices) {
      const status = danmakuManager.sliceStates.get(idx)?.status;
      if (status === 'loading_seg' || status === 'translating') {
        danmakuManager.sliceStates.delete(idx);
      }
    }
    danmakuManager.inflightSlices.clear();
  }

  function canAcceptDanmakuResult(generation) {
    return generation === danmakuGeneration && settings.danmakuEnabled &&
      !extensionInvalidated && Boolean(currentSnapshot?.cid);
  }

  function canRunDanmaku(generation) {
    return canAcceptDanmakuResult(generation) && !document.hidden;
  }

  function shouldLoadDanmakuSlice(plan, index) {
    if (!videoEl || videoEl.seeking || seekTimer) return false;
    const t = videoEl ? videoEl.currentTime : 0;
    const slice = plan[index];
    if (t >= slice.nomStart) return t < slice.nomEnd || slice.isLast;
    const lead = Math.max(0, Math.min(120, Number(settings.prefetchLeadSeconds ?? 15)));
    return lead > 0 && index > 0 && t >= plan[index - 1].nomStart &&
      slice.nomStart - t <= lead && !(videoEl && videoEl.paused);
  }

  // Install the claims synchronously, before awaiting the network. The UI
  // rescue path and adjacent slices can encounter the same normalized text.
  async function requestDanmakuBatch(items, sliceIndex, subtitleContext, generation) {
    if (!canRunDanmaku(generation)) return { aborted: true };
    const shared = new Set();
    const fresh = [];
    for (const item of items) {
      if (danmakuManager.getTranslation(item.text)) continue;
      const pending = pendingDanmakuRequests.get(dmTextKey(item.text));
      if (pending) shared.add(pending);
      else fresh.push(item);
    }
    if (fresh.length) {
      const request = safeSendMessage({
        type: 'RUN_TRANSLATE_DANMAKU',
        sessionKey: currentVideoKey,
        sliceIndex,
        items: fresh,
        subtitleContext,
        videoMeta: {
          title: currentSnapshot.title || '',
          desc: currentSnapshot.desc || '',
          owner: currentSnapshot.owner || '',
          tags: Array.isArray(currentSnapshot.tags) ? currentSnapshot.tags : []
        }
      }).then((resp) => {
        if (canAcceptDanmakuResult(generation) && resp && resp.ok && resp.dict) {
          for (const [text, translated] of Object.entries(resp.dict)) {
            danmakuManager.setTranslation(text, translated);
          }
        }
        return resp;
      }).finally(() => {
        for (const item of fresh) {
          const key = dmTextKey(item.text);
          if (pendingDanmakuRequests.get(key) === request) pendingDanmakuRequests.delete(key);
        }
      });
      for (const item of fresh) pendingDanmakuRequests.set(dmTextKey(item.text), request);
      shared.add(request);
    }
    const responses = await Promise.all(shared);
    if (!canAcceptDanmakuResult(generation)) return { aborted: true };
    for (const resp of responses) {
      if (!resp || !resp.ok || !resp.dict) return resp;
    }
    const dict = Object.create(null);
    for (const item of items) {
      const translated = danmakuManager.getTranslation(item.text);
      if (translated) dict[item.text] = translated;
    }
    return { ok: true, dict };
  }

  async function ensureDanmakuSliceReady(sliceIndex, subtitleContextOverride, opts = {}) {
    const generation = danmakuGeneration;
    if (!canRunDanmaku(generation)) return;

    // Build virtual slice plan if ASR isn't started yet
    let targetSlices = slices;
    if (!targetSlices.length) {
      const dur =
        (videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0) ||
        currentSnapshot.duration ||
        600;
      targetSlices = buildSlicePlan(dur, settings);
    }
    if (sliceIndex < 0 || sliceIndex >= targetSlices.length) return;
    if (!opts.force && !shouldLoadDanmakuSlice(targetSlices, sliceIndex)) return;
    if (danmakuManager.inflightSlices.has(sliceIndex)) {
      return;
    }
    if (!opts.force && danmakuManager.processedSlices.has(sliceIndex)) {
      return;
    }
    const failInfo = danmakuManager.failedSlices.get(sliceIndex);
    if (!opts.force && failInfo) {
      if (failInfo.permanent || Date.now() < failInfo.retryAfterMs) {
        return;
      }
    }

    const tCfg = Config.getEffectiveDanmakuTranslateConfig(settings);
    if (!tCfg.apiKey) {
      danmakuManager.sliceStates.set(sliceIndex, {
        status: 'error',
        error: '未配置弹幕翻译 API Key',
        model: tCfg.model
      });
      renderDanmakuSlicesUi();
      return;
    }

    danmakuManager.inflightSlices.add(sliceIndex);
    danmakuManager.sliceStates.set(sliceIndex, { status: 'loading_seg', model: tCfg.model });
    renderDanmakuSlicesUi();

    const slice = targetSlices[sliceIndex];
    const dmSig = Config.getDanmakuCacheSignature(settings, currentSnapshot.title, currentSnapshot);
    const dmKey = Cache.makeDanmakuKey(currentVideoKey, dmSig, sliceIndex);

    const recordSliceFailure = (errMsg, { segPending = false } = {}) => {
      if (segPending) {
        // Segment not yet fetched by Bilibili (e.g. 6min+ seg 2): retry gently in 5s or immediately on DANMAKU_SEG_CAPTURED
        danmakuManager.failedSlices.set(sliceIndex, {
          attempts: 0,
          retryAfterMs: Date.now() + 5000,
          permanent: false,
          reason: 'seg_pending'
        });
        danmakuManager.sliceStates.set(sliceIndex, {
          status: 'waiting_seg',
          error: '等待 B 站加载该 6 分钟分段',
          model: tCfg.model
        });
        renderDanmakuSlicesUi();
        return;
      }
      const prev = danmakuManager.failedSlices.get(sliceIndex);
      const attempts = ((prev && prev.attempts) || 0) + 1;
      // The worker already backs off on 429 and handles malformed replies.
      // Do not repeat its entire retry tree on each subsequent timeupdate.
      const isFatal = /预算上限|尚未配置|\(4\d\d\)|超时|无法解析/.test(String(errMsg || ''));
      const maxRetries = 1;
      const backoffMs = 15000;
      danmakuManager.failedSlices.set(sliceIndex, {
        attempts,
        retryAfterMs: Date.now() + backoffMs,
        permanent: isFatal || attempts > maxRetries,
        reason: String(errMsg || '')
      });
      danmakuManager.sliceStates.set(sliceIndex, {
        status: 'error',
        error: String(errMsg || '弹幕翻译失败'),
        model: tCfg.model
      });
      renderDanmakuSlicesUi();
      diag('DANMAKU_SLICE_FAILED', {
        sliceIndex,
        attempts,
        permanent: isFatal || attempts > maxRetries
      });
    };

    try {
      const rawDanmakus = await danmakuManager.getDanmakusInRange(
        slice.nomStart,
        slice.nomEnd,
        requestDanmakuSegFromBridge
      );
      if (!canRunDanmaku(generation)) return;

      // If seg.so segment for this time range hasn't been fetched yet, do NOT permanently mark empty!
      const allSegsLoaded = danmakuManager.hasAllSegmentsLoaded(slice.nomStart, slice.nomEnd);
      if (rawDanmakus.length === 0 && !allSegsLoaded) {
        recordSliceFailure('waiting_for_seg', { segPending: true });
        return;
      }

      const { selectedEvents, llmItems } = danmakuManager.selectCandidatesForSlice(
        rawDanmakus,
        settings,
        {
          title: currentSnapshot.title || '',
          desc: currentSnapshot.desc || '',
          owner: currentSnapshot.owner || '',
          tags: Array.isArray(currentSnapshot.tags) ? currentSnapshot.tags : []
        }
      );

      // Check IndexedDB cache for translated danmaku dict
      const cached = await Cache.getDanmakuSlice(dmKey);
      if (!canRunDanmaku(generation)) return;

      let activeLlmItems = llmItems;
      const seedDict = {};

      if (cached && cached.dict) {
        Object.assign(seedDict, cached.dict);
        danmakuManager.applyTranslations(cached.dict, selectedEvents);
        // Smart cache supplement: if old cache missed high-like thumbs-up danmakus or a newly-loaded WBI chunk
        // added >=20% new items, translate ONLY the missing items (0 duplicate cost on already-cached lines)!
        const remainingItems = llmItems.filter((it) => !danmakuManager.getTranslation(it.text));
        const missingHighLike = remainingItems.filter((it) => it.isHighLike);
        const needSupplement =
          missingHighLike.length > 0 ||
          remainingItems.length >= Math.max(8, Math.ceil(llmItems.length * 0.2));

        if (!opts.force && !cached.partial && !needSupplement && allSegsLoaded) {
          danmakuManager.processedSlices.add(sliceIndex);
          danmakuManager.failedSlices.delete(sliceIndex);
          danmakuManager.sliceStates.set(sliceIndex, {
            status: 'ready',
            itemCount: Object.keys(cached.dict).length,
            elapsedMs: 0,
            cached: true,
            model: tCfg.model
          });
          renderDanmakuSlicesUi();
          return;
        }
        activeLlmItems = remainingItems;
      }

      if (activeLlmItems.length === 0) {
        danmakuManager.applyTranslations({}, selectedEvents);
        if (allSegsLoaded) {
          danmakuManager.processedSlices.add(sliceIndex);
          danmakuManager.failedSlices.delete(sliceIndex);
          danmakuManager.sliceStates.set(sliceIndex, {
            status: 'ready',
            itemCount: Math.max(Object.keys(seedDict).length, selectedEvents.length),
            elapsedMs: 0,
            cached: Object.keys(seedDict).length > 0,
            model: tCfg.model
          });
          renderDanmakuSlicesUi();
        } else {
          recordSliceFailure('waiting_for_seg', { segPending: true });
        }
        return;
      }

      // Attach ASR or already-loaded official subtitles from this slice as context so the LLM gets every joke!
      let subCtx = Array.isArray(subtitleContextOverride) ? subtitleContextOverride : null;
      if (!subCtx) {
        const st = sliceStates.get(sliceIndex);
        if (Array.isArray(st?.cues)) {
          subCtx = st.cues;
        } else if (Array.isArray(officialSourceCues) && officialSourceCues.length > 0) {
          subCtx = officialSourceCues.filter((c) => c.end >= slice.nomStart && c.start <= slice.nomEnd);
        }
      }

      // Match the settings UI and the worker. Keep high-like and upcoming items first.
      const batchSize = Math.max(10, Math.min(120, Math.trunc(Number(settings.danmakuBatchSize)) || 80));
      const curT = videoEl ? videoEl.currentTime : 0;
      const inCurrentSlice = curT >= slice.nomStart && curT < slice.nomEnd;

      const highLikeItems = activeLlmItems.filter((d) => d.isHighLike);
      const normalItems = activeLlmItems.filter((d) => !d.isHighLike);
      let orderedItems;
      if (inCurrentSlice) {
        const upcomingHigh = highLikeItems.filter((d) => d.time >= curT - 5);
        const earlierHigh = highLikeItems.filter((d) => d.time < curT - 5);
        const upcomingNormal = normalItems.filter((d) => d.time >= curT - 3);
        const earlierNormal = normalItems.filter((d) => d.time < curT - 3);
        orderedItems = [...upcomingHigh, ...earlierHigh, ...upcomingNormal, ...earlierNormal];
      } else {
        orderedItems = [...highLikeItems, ...normalItems];
      }

      const batches = [];
      for (let i = 0; i < orderedItems.length; i += batchSize) {
        batches.push(orderedItems.slice(i, i + batchSize));
      }

      const startedAt = Date.now();
      const accumulatedDict = {};
      let okBatches = 0;
      let lastErrMsg = '';
      let wasAborted = false;
      let pausedByHidden = false;

      for (let bIdx = 0; bIdx < batches.length; bIdx++) {
        if (!canRunDanmaku(generation)) {
          if (!canAcceptDanmakuResult(generation)) return;
          pausedByHidden = true;
          break;
        }
        if (!opts.force && !shouldLoadDanmakuSlice(targetSlices, sliceIndex)) {
          danmakuManager.sliceStates.set(sliceIndex, { status: 'idle' });
          renderDanmakuSlicesUi();
          return;
        }
        danmakuManager.sliceStates.set(sliceIndex, {
          status: 'translating',
          batchProgress: `${bIdx + 1}/${batches.length}`,
          itemCount: activeLlmItems.length,
          model: tCfg.model
        });
        renderDanmakuSlicesUi();

        const batch = batches[bIdx];
        const minT = Math.min(...batch.map((d) => Number(d.time) || 0)) - 10;
        const maxT = Math.max(...batch.map((d) => Number(d.time) || 0)) + 10;
        const localSubCtx = Array.isArray(subCtx)
          ? subCtx.filter((c) => c.end >= minT && c.start <= maxT).slice(0, 25)
          : [];

        const resp = await requestDanmakuBatch(batch, sliceIndex, localSubCtx, generation);
        if (!canAcceptDanmakuResult(generation)) return;
        if (resp && resp.ok && resp.dict) {
          okBatches++;
          Object.assign(accumulatedDict, resp.dict);
          // Progressive render: immediately show translated danmaku for this batch!
          danmakuManager.applyTranslations(resp.dict, selectedEvents);
          refreshOverlayBilling();
          if (bIdx + 1 < batches.length || !allSegsLoaded || Object.keys(resp.dict).length < batch.length) {
            // Keep paid progress if the next batch fails or playback moves away.
            await Cache.putDanmakuSlice({
              key: dmKey, videoKey: currentVideoKey, sliceIndex, partial: true,
              dict: Object.assign({}, seedDict, accumulatedDict)
            });
          }
        } else if (resp && resp.aborted) {
          wasAborted = true;
          break;
        } else {
          lastErrMsg = (resp && resp.error) || '弹幕翻译失败';
          if (/预算上限/.test(lastErrMsg)) updateUiStatus(lastErrMsg, true);
          break;
        }
      }

      if (!canAcceptDanmakuResult(generation)) return;
      if (pausedByHidden) {
        if (okBatches > 0) {
          danmakuManager.sliceStates.set(sliceIndex, {
            status: 'partial',
            batchProgress: `批 ${okBatches}/${batches.length}`,
            itemCount: activeLlmItems.length,
            translatedCount: Object.keys(accumulatedDict).length,
            error: '标签页切至后台，已保存已翻进度，切回自动续翻',
            model: tCfg.model
          });
        } else {
          danmakuManager.sliceStates.set(sliceIndex, { status: 'idle' });
        }
        renderDanmakuSlicesUi();
        return;
      }
      if (wasAborted) {
        danmakuManager.sliceStates.set(sliceIndex, { status: 'idle' });
        renderDanmakuSlicesUi();
        return;
      }
      const translatedCount = Object.keys(accumulatedDict).length;
      const elapsedMs = Date.now() - startedAt;
      const missingCount = Math.max(0, activeLlmItems.length - translatedCount);
      const coverage = activeLlmItems.length > 0 ? translatedCount / activeLlmItems.length : 1;
      const hasSignificantDrop = missingCount >= 3 && coverage < 0.85;

      // Build complete slice dictionary merging cached pass + previous passes + this pass for accurate IndexedDB caching
      const buildFullSliceDict = () => {
        const merged = Object.assign({}, seedDict, accumulatedDict);
        for (const ev of selectedEvents) {
          if (ev && ev.content && !merged[ev.content]) {
            const tr = danmakuManager.getTranslation(ev.content);
            if (tr) merged[ev.content] = tr;
          }
        }
        return merged;
      };

      if (okBatches === batches.length && allSegsLoaded && !hasSignificantDrop) {
        // ALL batches succeeded, all seg.so segments loaded, and coverage >= 85%!
        danmakuManager.processedSlices.add(sliceIndex);
        danmakuManager.failedSlices.delete(sliceIndex);
        danmakuManager.sliceStates.set(sliceIndex, {
          status: 'ready',
          itemCount: activeLlmItems.length,
          translatedCount,
          elapsedMs,
          cached: false,
          model: tCfg.model
        });
        renderDanmakuSlicesUi();
        await Cache.putDanmakuSlice({
          key: dmKey,
          videoKey: currentVideoKey,
          sliceIndex,
          dict: buildFullSliceDict()
        });
        diag('DANMAKU_SLICE_DONE', {
          sliceIndex,
          translated: `${translatedCount}/${activeLlmItems.length}`,
          highLike: highLikeItems.length,
          batches: `${okBatches}/${batches.length}`,
          elapsedMs
        });
      } else if (okBatches > 0 && !lastErrMsg && !allSegsLoaded && !hasSignificantDrop) {
        // Slice crossed a 6-minute seg.so boundary (e.g. 360s): first half is translated now,
        // wait for Bilibili to load the next seg.so and auto-fill the remaining second half (0 duplicate cost)!
        danmakuManager.failedSlices.set(sliceIndex, {
          attempts: 0,
          retryAfterMs: Date.now() + 5000,
          permanent: false,
          reason: 'seg_pending'
        });
        danmakuManager.sliceStates.set(sliceIndex, {
          status: 'partial',
          batchProgress: `批 ${okBatches}/${batches.length}`,
          itemCount: activeLlmItems.length,
          translatedCount,
          error: '前半已就绪，等待 B 站加载下一 6 分钟分段',
          model: tCfg.model
        });
        renderDanmakuSlicesUi();
        diag('DANMAKU_SLICE_PARTIAL_SEG', { sliceIndex, translated: `${translatedCount}/${activeLlmItems.length}` });
      } else if (okBatches > 0) {
        // Either some batch failed OR >=15% of items were silently dropped by the model/bisect!
        // NEVER fake-green! Schedule bounded auto-retry (which ONLY sends the still-missing items -> 0 duplicate cost!).
        const reason = lastErrMsg || `模型漏翻 ${missingCount} 条，自动补翻中`;
        recordSliceFailure(reason);
        const fInfo = danmakuManager.failedSlices.get(sliceIndex);
        const willRetry = fInfo && !fInfo.permanent;
        danmakuManager.sliceStates.set(sliceIndex, {
          status: 'partial',
          batchProgress: `批 ${okBatches}/${batches.length}`,
          itemCount: activeLlmItems.length,
          translatedCount,
          error: willRetry ? `${reason}（即将自动补翻缺失部分）` : `${reason}（点击橙块手动补翻）`,
          model: tCfg.model
        });
        renderDanmakuSlicesUi();
        diag('DANMAKU_SLICE_PARTIAL', {
          sliceIndex,
          translated: `${translatedCount}/${activeLlmItems.length}`,
          batches: `${okBatches}/${batches.length}`,
          willRetry
        });
      } else {
        recordSliceFailure(lastErrMsg || '弹幕翻译失败');
      }
    } catch (err) {
      if (!canAcceptDanmakuResult(generation)) return;
      const errMsg = (err && err.message) || String(err);
      recordSliceFailure(errMsg);
    } finally {
      if (generation === danmakuGeneration) danmakuManager.inflightSlices.delete(sliceIndex);
    }
  }

  async function flushPendingHighLikeRescue() {
    highLikeRescueTimer = null;
    const generation = danmakuGeneration;
    if (!canRunDanmaku(generation) || !videoEl || videoEl.seeking || seekTimer) {
      pendingHighLikeRescue.clear();
      return;
    }
    const tCfg = Config.getEffectiveDanmakuTranslateConfig(settings);
    if (!tCfg.apiKey) {
      pendingHighLikeRescue.clear();
      return;
    }

    const batch = [];
    for (const [k, item] of pendingHighLikeRescue.entries()) {
      pendingHighLikeRescue.delete(k);
      if (!item || !item.text) continue;
      // Skip if the regular slice batch already filled this translation during debounce!
      if (danmakuManager.getTranslation(item.text) || pendingDanmakuRequests.has(k)) continue;
      batch.push(item);
      if (batch.length >= 6) break;
    }
    if (pendingHighLikeRescue.size > 0) {
      highLikeRescueTimer = setTimeout(flushPendingHighLikeRescue, 200);
    }
    if (!batch.length) return;

    const minT = Math.min(...batch.map((d) => Number(d.time) || 0)) - 12;
    const maxT = Math.max(...batch.map((d) => Number(d.time) || 0)) + 12;
    const localSubCtx = Array.isArray(mergedCues)
      ? mergedCues.filter((c) => c.end >= minT && c.start <= maxT).slice(0, 15)
      : [];

    try {
      const resp = await requestDanmakuBatch(batch, `highlike_${++highLikeRescueSeq}`, localSubCtx, generation);
      if (!canAcceptDanmakuResult(generation)) return;
      if (resp && resp.ok && resp.dict && Object.keys(resp.dict).length > 0) {
        danmakuManager.applyTranslations(resp.dict);
        refreshOverlayBilling();
        diag('DANMAKU_HIGHLIKE_RESCUE', {
          count: Object.keys(resp.dict).length
        });
        // Merge rescued high-like items into existing slice cache if present so future replays are 0-token hits
        const dmSlices = getEffectiveDanmakuSlices();
        const dmSig = Config.getDanmakuCacheSignature(settings, currentSnapshot.title, currentSnapshot);
        const touchedSlices = new Set();
        for (const it of batch) {
          for (const s of dmSlices) {
            if (it.time < s.nomEnd || s.isLast) {
              touchedSlices.add(s.index);
              break;
            }
          }
        }
        for (const sIdx of touchedSlices) {
          const dmKey = Cache.makeDanmakuKey(currentVideoKey, dmSig, sIdx);
          const prevCached = await Cache.getDanmakuSlice(dmKey);
          if (!canAcceptDanmakuResult(generation)) return;
          if (prevCached && prevCached.dict) {
            await Cache.putDanmakuSlice({
              key: dmKey,
              videoKey: currentVideoKey,
              sliceIndex: sIdx,
              partial: Boolean(prevCached.partial),
              dict: Object.assign({}, prevCached.dict, resp.dict)
            });
          }
        }
      }
    } catch {
      // Non-fatal rescue fallback
    }
  }

  danmakuManager.onMissingHighLike = (origText, timeSec) => {
    if (!canRunDanmaku(danmakuGeneration)) return;
    const t = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : videoEl ? videoEl.currentTime : 0;
    const key = dmTextKey(origText);
    if (!key || pendingDanmakuRequests.has(key)) return;
    pendingHighLikeRescue.set(key, { text: origText, time: t, isHighLike: true });
    if (!highLikeRescueTimer) {
      highLikeRescueTimer = setTimeout(flushPendingHighLikeRescue, 150);
    }
  };

  let lastDmRenderedSliceIdx = -1;

  function scheduleDanmakuForCurrentTime() {
    if (!canRunDanmaku(danmakuGeneration) || !videoEl || videoEl.seeking || seekTimer) return;
    if (videoEl && videoEl.paused && videoEl.currentTime < 0.5 && !isEnabled) return;

    const dur =
      (videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0) ||
      currentSnapshot.duration ||
      600;
    const targetSlices = slices.length ? slices : buildSlicePlan(dur, settings);
    if (!targetSlices.length) return;

    const t = videoEl ? videoEl.currentTime : 0;
    let idx = 0;
    for (let i = 0; i < targetSlices.length; i++) {
      if (t < targetSlices[i].nomEnd || targetSlices[i].isLast) {
        idx = i;
        break;
      }
    }

    if (idx !== lastDmRenderedSliceIdx) {
      lastDmRenderedSliceIdx = idx;
      renderDanmakuSlicesUi();
    }

    // 1. Current playing slice: ALWAYS start immediately (never blocked by ASR)
    ensureDanmakuSliceReady(idx);

    // 2. Respect the same prefetch window as subtitles, including zero.
    if (idx + 1 < targetSlices.length && shouldLoadDanmakuSlice(targetSlices, idx + 1)) {
      ensureDanmakuSliceReady(idx + 1);
    }
  }

  async function scheduleForCurrentTime(forceInit) {
    if (!canScheduleSubtitles() || videoEl?.seeking || seekTimer) return;
    const epoch = subtitleEpoch;
    if (initFailedMessage && !forceInit) return; // Prevent 350ms infinite retry loop on init error
    try {
      if (forceInit || !slices.length) {
        if (!initPromise) {
          updateUiStatus('正在准备字幕来源与切片索引...');
        }
        const ok = await ensureSlicerInitialized();
        if (!ok || epoch !== subtitleEpoch || !canScheduleSubtitles() || videoEl?.seeking || seekTimer) return;
      }
    } catch (err) {
      updateUiStatus(err.message || String(err), true);
      return;
    }

    // During the first ~1.2s after SPA video switch, Bilibili's reused <video> may still hold the OLD video's currentTime!
    const rawT = videoEl ? videoEl.currentTime : 0;
    const t = Date.now() - spaSwitchedAtMs < 1500 && rawT > 15 ? 0 : rawT;
    const idx = findSliceIndexAtTime(t);
    const prevIdx = currentSliceIndex;
    currentSliceIndex = idx;

    const curSlice = slices[idx];
    if (!curSlice) return;

    const curSt = sliceStates.get(idx);
    if (!curSt || curSt.status === 'idle') {
      ensureSliceReady(idx);
    }

    // Lazy prefetch: ONLY fetch the next slice when approaching the end of current slice!
    const leadSec = Math.max(0, Math.min(120, Number(settings.prefetchLeadSeconds ?? 15)));
    const remaining = curSlice.nomEnd - t;
    if (leadSec > 0 && remaining <= leadSec && !videoEl?.paused &&
        (curSt?.status === 'ready' || curSt?.cues?.length) && idx + 1 < slices.length) {
      const nextSt = sliceStates.get(idx + 1);
      if (!nextSt || nextSt.status === 'idle') {
        ensureSliceReady(idx + 1);
      }
    }

    if (prevIdx !== currentSliceIndex || forceInit) {
      updateUiStatus();
    }
  }

  async function toggleEnabled(forceVal) {
    const next = typeof forceVal === 'boolean' ? forceVal : !isEnabled;
    isEnabled = next;

    if (!isEnabled) {
      stopSubtitleJobs();
      resumeOnNextVideoReady = false;
      overlay.renderCue(null);
      updateUiStatus('已暂停 AI 字幕调度');
      return;
    }

    initFailedMessage = '';

    const tCfg = Config.getEffectiveTranslateConfig(settings);
    const hasAsrKey = Boolean(settings.dashscopeApiKey && settings.dashscopeApiKey.trim());
    const hasOfficialNow = Boolean(
      currentSnapshot &&
      pickBestOfficialTrack(currentSnapshot.officialSubtitles || [])
    );
    if (!tCfg.apiKey && !hasAsrKey && settings.displayMode !== 'orig_only') {
      isEnabled = false;
      overlay.togglePanel(true);
      updateUiStatus('尚未配置 API Key，请点击「⚙ 设置」填写', true);
      return;
    }
    if (!hasAsrKey && !hasOfficialNow && !settings.preferOfficialSubtitles && settings.allowAsrFallback !== false) {
      isEnabled = false;
      overlay.togglePanel(true);
      updateUiStatus('尚未配置百炼 API Key，请点击「⚙ 设置」填写', true);
      return;
    }

    bindVideoElement();
    if (settings.displayMode === 'hidden') updateUiStatus('已隐藏并暂停字幕，请切换显示模式');
    await scheduleForCurrentTime(true);
  }

  function formatSrtTime(sec) {
    const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    const ms = msTotal % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  }

  function exportSrtFile() {
    if (!mergedCues.length) {
      updateUiStatus('当前暂无可导出的已生成字幕');
      return;
    }
    const mode = settings.displayMode || 'bilingual_trans_top';
    const blocks = mergedCues.map((c, i) => {
      let body = '';
      if (mode === 'trans_only') body = c.trans || c.text;
      else if (mode === 'orig_only') body = c.text;
      else if (mode === 'bilingual_orig_top') body = `${c.text}\n${c.trans || ''}`.trim();
      else body = `${c.trans || ''}\n${c.text}`.trim();
      return `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${body}`;
    });
    const srtContent = '\ufeff' + blocks.join('\n\n') + '\n';
    const blob = new Blob([srtContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeTitle = ((currentSnapshot && currentSnapshot.title) || 'bilibili_subtitles')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 60);
    a.href = url;
    a.download = `${safeTitle}_${settings.targetLanguage || 'trans'}.srt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    const missing = mergedCues.filter(c => c.missing).length;
    if (missing && mode !== 'orig_only') updateUiStatus(`已导出生成的字幕，其中 ${missing} 行未译，仅保留原文`, true);
  }

  function maybeAutoStart() {
    if (!settings.autoStartWhenNoSubtitle || settings.allowAsrFallback === false || isEnabled) return;
    if (!settings.dashscopeApiKey || !settings.dashscopeApiKey.trim()) return;
    if (!currentVideoKey || autoStartAttemptedForVideo === currentVideoKey) return;
    if (currentSnapshot && currentSnapshot.hasOfficialSubtitles === false) {
      autoStartAttemptedForVideo = currentVideoKey;
      toggleEnabled(true);
    }
  }

  function episodePath() {
    return window.location.pathname.match(/\/(bangumi\/play\/(ep|ss)\d+)/i);
  }

  function extractLiveBvidFromLocation() {
    if (episodePath()) return '';
    const m = window.location.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
    if (m) return m[1];
    const qBv = new URLSearchParams(window.location.search).get('bvid');
    if (qBv && /^BV[a-zA-Z0-9]+$/i.test(qBv)) return qBv;
    return '';
  }

  function extractLiveAidFromLocation() {
    if (episodePath()) return 0;
    const m = window.location.pathname.match(/\/video\/av(\d+)/i);
    if (m) return Number(m[1]) || 0;
    const qs = new URLSearchParams(window.location.search);
    const oid = Number(qs.get('oid')) || Number(qs.get('aid')) || 0;
    return oid > 0 ? oid : 0;
  }

  function getRouteKeyFromLocation() {
    const qs = new URLSearchParams(window.location.search);
    const p = Math.max(1, Number(qs.get('p')) || 1);
    const qCid = Number(qs.get('cid')) || 0;
    const suffix = `::p=${p}${qCid ? `::c=${qCid}` : ''}`;
    const episode = episodePath();
    if (episode) {
      const epId = episode[2].toLowerCase() === 'ss' && Number(qs.get('ep_id') || qs.get('epid'));
      return episode[1].toLowerCase() + (epId ? `::ep=${epId}` : '') + suffix;
    }
    const bv = extractLiveBvidFromLocation();
    const aid = extractLiveAidFromLocation();
    return (bv ? bv.toLowerCase() : aid ? `av${aid}` : window.location.pathname.toLowerCase()) + suffix;
  }

  function clearSpaTimers() {
    while (spaTimers.length) {
      clearTimeout(spaTimers.pop());
    }
  }

  function resetVideoRuntimeState({ keepResumeFlag = false, newVideoKey = '', newCid = 0 } = {}) {
    clearSpaTimers();
    const prevVideoKey = currentVideoKey;
    const wasActive = isEnabled || resumeOnNextVideoReady;
    // ALWAYS clear runtime state & screen cues synchronously FIRST (never let an external error block cleanup!)
    sessionId++;
    subtitleEpoch++;
    checkpoints.clear();
    clearTimeout(seekTimer);
    seekTimer = null;
    resetDanmakuJobs();
    currentVideoKey = newVideoKey;
    tagsFetchedForVideo = '';
    slicer = null;
    activeOfficialTrack = null;
    officialSourceCues = null;
    forceQwenAsrForVideo = false;
    initPromise = null;
    initFailedMessage = '';
    inFlightSlices.clear();
    manualInFlightSlices.clear();
    slices = [];
    sliceStates.clear();
    mergedCues = [];
    currentSliceIndex = 0;
    isEnabled = false;
    resumeOnNextVideoReady = keepResumeFlag ? wasActive : false;
    resolveOfficialStatusWaiters();
    resolvePlayUrlWaiters();

    danmakuManager.resetForVideo(newCid);
    danmakuManager.mount(overlay.hostEl, settings, currentSnapshot);
    lastDmRenderedSliceIdx = -1;
    overlay.renderCue(null);
    refreshOfficialBanner();
    renderDanmakuSlicesUi();
    updateUiStatus(
      resumeOnNextVideoReady
        ? '检测到切换视频，正在等待新视频信息并自动刷新字幕...'
        : '待机中：点击下方按钮按需切片识别并翻译'
    );

    if (prevVideoKey) {
      safeSendMessage({ type: 'CANCEL_VIDEO_JOBS', sessionKey: prevVideoKey });
    }
  }

  async function ensureVideoTagsLoaded(snap, timeoutMs = 900) {
    if (!snap || (!snap.bvid && !snap.aid)) return [];
    const existing = normalizeTagNames(snap.tags);
    if (existing.length) {
      snap.tags = existing;
      return existing;
    }
    const fetchKey = `${String(snap.bvid || '').toLowerCase()}:${Number(snap.aid) || 0}`;
    if (tagsFetchedForVideo === fetchKey) return [];
    tagsFetchedForVideo = fetchKey;

    let query = '';
    if (snap.bvid && /^BV[a-zA-Z0-9]+$/i.test(snap.bvid)) {
      query = `bvid=${encodeURIComponent(snap.bvid)}`;
    } else if (snap.aid && Number(snap.aid) > 0) {
      query = `aid=${encodeURIComponent(String(Number(snap.aid)))}`;
    } else {
      return [];
    }

    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const r = await fetch(`https://api.bilibili.com/x/web-interface/view/detail/tag?${query}`, {
        credentials: 'include',
        ...(ctrl ? { signal: ctrl.signal } : {})
      });
      if (!r.ok) return [];
      const j = await r.json();
      const tags = Number(j?.code) === 0 ? normalizeTagNames(j.data) : [];
      if (tags.length && currentSnapshot && Number(currentSnapshot.cid) === Number(snap.cid)) {
        currentSnapshot.tags = tags;
        window.postMessage(
          { source: 'biliqwen-content', type: 'REGISTER_VIDEO_TAGS', bvid: snap.bvid || '', aid: snap.aid || 0, tags },
          '*'
        );
      }
      return tags;
    } catch {
      return [];
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function fetchAuthoritativeViewMeta(bvid, aid) {
    let query = '';
    if (bvid && /^BV[a-zA-Z0-9]+$/i.test(bvid)) {
      query = `bvid=${encodeURIComponent(bvid)}`;
    } else if (aid && Number(aid) > 0) {
      query = `aid=${encodeURIComponent(String(Number(aid)))}`;
    } else {
      return null;
    }
    try {
      let d = null;
      let rawTags = null;
      // Prefer /view/detail so we get authoritative View + Tags in a single request.
      try {
        const rd = await fetch(`https://api.bilibili.com/x/web-interface/view/detail?${query}`, {
          credentials: 'include'
        });
        if (rd.ok) {
          const jd = await rd.json();
          if (jd && jd.data && jd.data.View && jd.data.View.cid) {
            d = jd.data.View;
            rawTags = jd.data.Tags || jd.data.tags || null;
          }
        }
      } catch {
        // Fallback to /view below
      }
      if (!d) {
        const r = await fetch(`https://api.bilibili.com/x/web-interface/view?${query}`, {
          credentials: 'include'
        });
        if (!r.ok) return null;
        const j = await r.json();
        d = j && j.data;
        if (!d || !d.cid) return null;
      }
      const meta = {
        bvid: d.bvid || bvid || '',
        aid: Number(d.aid) || Number(aid) || 0,
        cid: Number(d.cid) || 0,
        pages: Array.isArray(d.pages) ? d.pages : [],
        title: d.title || '',
        desc: d.desc || '',
        owner: (d.owner && d.owner.name) || '',
        tags: normalizeTagNames(rawTags),
        duration: Number(d.duration) || 0
      };
      window.postMessage({ source: 'biliqwen-content', type: 'REGISTER_VIEW_META', meta }, '*');
      return meta;
    } catch {
      return null;
    }
  }

  async function handleSpaNavigation() {
    const nextRoute = getRouteKeyFromLocation();
    if (nextRoute === lastRouteKey) return;
    lastRouteKey = nextRoute;
    spaSwitchedAtMs = Date.now();
    diag('SPA_NAV');

    // Immediately clear old video's subtitles & danmaku!
    currentSnapshot = null;
    resetVideoRuntimeState({ keepResumeFlag: true, newVideoKey: '', newCid: 0 });
    if (extensionInvalidated) return;

    const myRoute = nextRoute;
    const liveBvid = extractLiveBvidFromLocation();
    const liveAid = extractLiveAidFromLocation();
    if (liveBvid || liveAid) {
      // Immediately fetch ground-truth cid, aid & title for the new video!
      await fetchAuthoritativeViewMeta(liveBvid, liveAid);
      if (getRouteKeyFromLocation() !== myRoute) return;
      const snap0 = await requestPageInfo();
      if (getRouteKeyFromLocation() === myRoute && snap0 && snap0.cid) {
        handleSnapshotUpdate(snap0);
      }
    }

    // Gentle follow-up checks in case playurl / wbi/v2 arrived right after view meta
    for (const delay of [500, 1400, 2600]) {
      const tId = setTimeout(async () => {
        if (extensionInvalidated || getRouteKeyFromLocation() !== myRoute) return;
        if (isEnabled && (slices.length > 0 || initPromise)) return;
        const snap = await requestPageInfo();
        if (getRouteKeyFromLocation() === myRoute && snap && snap.cid) {
          handleSnapshotUpdate(snap);
          // Fallback: if we have authoritative cid for the new video and are still waiting to resume,
          // kick off toggleEnabled(true) cleanly (ensureSlicerInitialized will wait for wbi/v2 & playurl!)
          if (delay >= 1400 && resumeOnNextVideoReady && !isEnabled) {
            resumeOnNextVideoReady = false;
            toggleEnabled(true);
          }
        }
      }, delay);
      spaTimers.push(tId);
    }
  }

  function handleSnapshotUpdate(snap) {
    if (!snap || extensionInvalidated || (snap.routeKey && snap.routeKey !== getRouteKeyFromLocation())) return;

    // 1. Reject stale snapshots belonging to a previous/different video URL!
    const liveBvid = extractLiveBvidFromLocation();
    const liveAid = extractLiveAidFromLocation();
    if (liveBvid && snap.bvid && snap.bvid.toLowerCase() !== liveBvid.toLowerCase()) {
      return;
    }
    if (!liveBvid && liveAid && snap.aid && Number(snap.aid) !== liveAid) {
      return;
    }
    // 2. Wait until authoritative cid is resolved (prevents bogus BV:1 -> BV:cid double reset oscillation!)
    if (!snap.cid) {
      return;
    }

    const snapRoute = getRouteKeyFromLocation();
    if (lastRouteKey && snapRoute !== lastRouteKey) {
      handleSpaNavigation();
      return;
    }
    lastRouteKey = snapRoute;

    const newVideoKey = `${(snap.bvid || location.pathname).toLowerCase()}:${snap.cid}`;
    const videoChanged = Boolean(currentVideoKey && newVideoKey !== currentVideoKey);
    const sameCid = Boolean(currentSnapshot && currentSnapshot.cid && Number(currentSnapshot.cid) === Number(snap.cid));

    // Preserve already-captured official subtitles and tags ONLY when it is the exact same cid AND bvid
    if (
      sameCid &&
      (!snap.officialSubtitles || !snap.officialSubtitles.length) &&
      currentSnapshot.officialSubtitles &&
      currentSnapshot.officialSubtitles.length
    ) {
      snap.officialSubtitles = currentSnapshot.officialSubtitles;
      snap.hasOfficialSubtitles = currentSnapshot.hasOfficialSubtitles;
    }
    const incomingTags = normalizeTagNames(snap.tags);
    const prevTags = sameCid ? normalizeTagNames(currentSnapshot && currentSnapshot.tags) : [];
    snap.tags = incomingTags.length ? incomingTags : prevTags;

    currentSnapshot = snap;
    refreshOfficialBanner();

    if (!currentVideoKey || videoChanged) {
      resetVideoRuntimeState({
        keepResumeFlag: videoChanged || resumeOnNextVideoReady,
        newVideoKey,
        newCid: snap.cid
      });

      // Wait for wbi/v2 or audioStreams; toggleEnabled itself will safely wait up to 2.5s for wbi/v2!
      const hasSourceReady =
        (snap.officialSubtitles && snap.officialSubtitles.length > 0) ||
        snap.hasOfficialSubtitles === false ||
        (snap.audioStreams && snap.audioStreams.length > 0) ||
        Boolean(snap.durlFallback);

      if (resumeOnNextVideoReady && hasSourceReady) {
        resumeOnNextVideoReady = false;
        toggleEnabled(true);
      } else {
        maybeAutoStart();
      }

      if (settings.danmakuEnabled) {
        scheduleDanmakuForCurrentTime();
      }
    } else {
      // Same video received updated audioStreams or official subtitles
      if (danmakuManager.cid !== Number(snap.cid)) {
        danmakuManager.resetForVideo(snap.cid);
        danmakuManager.mount(overlay.hostEl, settings, currentSnapshot);
        if (settings.danmakuEnabled) scheduleDanmakuForCurrentTime();
      }
      if (
        resumeOnNextVideoReady &&
        ((snap.officialSubtitles && snap.officialSubtitles.length) ||
          snap.hasOfficialSubtitles === false ||
          (snap.audioStreams && snap.audioStreams.length))
      ) {
        resumeOnNextVideoReady = false;
        toggleEnabled(true);
      } else if (!initPromise && !slicer && !officialSourceCues && snap.audioStreams && snap.audioStreams.length > 0 && isEnabled) {
        scheduleForCurrentTime(true);
      }
    }
  }

  // Messages from popup and translation worker
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    (async () => {
      switch (msg.type) {
        case 'SUBTITLE_BATCH_READY': {
          const write = checkpoints.get(msg.runToken);
          if (!write || msg.sessionKey !== currentVideoKey || inFlightSlices.get(msg.sliceIndex) !== msg.runToken) {
            sendResponse({ stale: true });
          } else {
            sendResponse(await write(msg.index, msg.cues));
          }
          return;
        }
        case 'POPUP_GET_STATUS': {
          let readyCount = 0;
          for (const st of sliceStates.values()) {
            if (st.status === 'ready') readyCount++;
          }
          sendResponse({
            ok: true,
            isBilibiliVideo: Boolean(currentVideoKey),
            title: (currentSnapshot && currentSnapshot.title) || document.title,
            bvid: (currentSnapshot && currentSnapshot.bvid) || '',
            enabled: isEnabled,
            readySlices: readyCount,
            totalSlices: slices.length,
            hasOfficialSubtitles: currentSnapshot ? currentSnapshot.hasOfficialSubtitles : null
          });
          return;
        }
        case 'POPUP_TOGGLE_ENABLED': {
          await toggleEnabled(msg.enabled);
          sendResponse({ ok: true, enabled: isEnabled });
          return;
        }
        case 'POPUP_RETRANSLATE': {
          await retranslateVideo();
          sendResponse({ ok: true });
          return;
        }
        case 'POPUP_EXPORT_SRT': {
          exportSrtFile();
          sendResponse({ ok: true });
          return;
        }
        default:
          sendResponse({ ok: false });
      }
    })();
    return true;
  });

  async function bootstrap() {
    await loadSettings();

    const tryMount = async () => {
      const mounted = overlay.mount(settings);
      if (mounted) {
        danmakuManager.mount(overlay.hostEl, settings, currentSnapshot);
        refreshOverlayBilling();
        bindVideoElement();
        const snap = await requestPageInfo();
        if (snap) handleSnapshotUpdate(snap);
      }
    };

    await tryMount();

    // Watch for Bilibili SPA navigation & lazy player mount
    lastRouteKey = getRouteKeyFromLocation();
    setInterval(async () => {
      if (extensionInvalidated) return;
      try {
        overlay.mount(settings);
        danmakuManager.mount(overlay.hostEl, settings, currentSnapshot);
        bindVideoElement();

        const curRoute = getRouteKeyFromLocation();
        if (curRoute !== lastRouteKey) {
          handleSpaNavigation();
        } else if (
          !currentSnapshot ||
          !currentSnapshot.cid ||
          (!currentSnapshot.audioStreams.length && !currentSnapshot.durlFallback) ||
          (resumeOnNextVideoReady && !isEnabled)
        ) {
          const snap = await requestPageInfo();
          if (snap && (snap.cid || snap.audioStreams.length || snap.durlFallback)) {
            handleSnapshotUpdate(snap);
          }
        }
      } catch {
        // Never allow an unhandled exception to break the SPA watcher loop
      }
    }, 500);
  }

  bootstrap();
})();
