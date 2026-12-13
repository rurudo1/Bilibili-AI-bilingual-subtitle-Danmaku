(function (globalScope) {
  'use strict';

  const textDecoder = new TextDecoder('utf-8');

  function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  /**
   * Minimal zero-dependency protobuf wire reader for Bilibili `DmSegMobileReply`.
   */
  function readVarint(bytes, state) {
    let result = 0;
    let multiplier = 1;
    let shiftCount = 0;
    while (state.pos < bytes.length) {
      const b = bytes[state.pos++];
      if (shiftCount < 8) {
        result += (b & 0x7f) * multiplier;
        multiplier *= 128;
      }
      shiftCount++;
      if ((b & 0x80) === 0) return result;
      if (shiftCount >= 10) return result;
    }
    return result;
  }

  function skipField(bytes, state, wireType) {
    if (wireType === 0) {
      readVarint(bytes, state);
    } else if (wireType === 1) {
      state.pos += 8;
    } else if (wireType === 2) {
      const len = readVarint(bytes, state);
      state.pos += len;
    } else if (wireType === 5) {
      state.pos += 4;
    } else {
      state.pos = bytes.length;
    }
  }

  function decodeDanmakuElem(bytes, start, end) {
    const state = { pos: start };
    const elem = {
      id: 0,
      progress: 0,
      time: 0,
      mode: 1,
      fontsize: 25,
      color: 0xffffff,
      content: '',
      weight: 1
    };

    while (state.pos < end) {
      const tag = readVarint(bytes, state);
      const fieldNum = tag >>> 3;
      const wireType = tag & 0x07;

      if (fieldNum === 1 && wireType === 0) {
        elem.id = readVarint(bytes, state);
      } else if (fieldNum === 2 && wireType === 0) {
        const rawProg = readVarint(bytes, state);
        // Guard against signed negative int32 encoded as 10-byte varint or corrupt values
        elem.progress = rawProg >= 0 && rawProg < 86400000 ? rawProg : 0;
        elem.time = elem.progress / 1000;
      } else if (fieldNum === 3 && wireType === 0) {
        elem.mode = readVarint(bytes, state);
      } else if (fieldNum === 4 && wireType === 0) {
        elem.fontsize = readVarint(bytes, state);
      } else if (fieldNum === 5 && wireType === 0) {
        elem.color = readVarint(bytes, state);
      } else if (fieldNum === 7 && wireType === 2) {
        const len = readVarint(bytes, state);
        elem.content = textDecoder.decode(bytes.subarray(state.pos, state.pos + len)).trim();
        state.pos += len;
      } else if (fieldNum === 9 && wireType === 0) {
        elem.weight = readVarint(bytes, state);
      } else {
        skipField(bytes, state, wireType);
      }
    }

    return elem;
  }

  function decodeDmSegMobileReply(bytes) {
    const state = { pos: 0 };
    const elems = [];
    while (state.pos < bytes.length) {
      const tag = readVarint(bytes, state);
      const fieldNum = tag >>> 3;
      const wireType = tag & 0x07;
      if (fieldNum === 1 && wireType === 2) {
        const len = readVarint(bytes, state);
        const start = state.pos;
        const end = Math.min(bytes.length, start + len);
        state.pos = end;
        const elem = decodeDanmakuElem(bytes, start, end);
        if (elem.content) elems.push(elem);
      } else {
        skipField(bytes, state, wireType);
      }
    }
    elems.sort((a, b) => a.time - b.time);
    return elems;
  }

  // Parse user-editable 0-Token Danmaku Dictionary (`alias1|alias2=translation`, `#` comments supported)
  let cachedDictRaw = null;
  let cachedDictMap = new Map();

  function parseStaticDictText(rawText) {
    const str = String(rawText || '');
    if (str === cachedDictRaw) return cachedDictMap;

    const map = new Map();
    const lines = str.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const left = trimmed.slice(0, eqIdx).trim();
      const right = trimmed.slice(eqIdx + 1).trim();
      if (!left || !right) continue;

      const aliases = left
        .split('|')
        .map((a) => a.trim())
        .filter(Boolean);
      for (const alias of aliases) {
        map.set(alias.toLowerCase(), right);
        const norm = alias.toLowerCase().replace(/[!！?？。.~～]+$/g, '');
        if (norm) map.set(norm, right);
      }
    }

    cachedDictRaw = str;
    cachedDictMap = map;
    return map;
  }

  function matchGlossaryScope(entryScope, videoMeta) {
    const s = (entryScope || '').trim();
    if (!s) return true;
    const hay = `${(videoMeta && videoMeta.title) || ''} ${(videoMeta && videoMeta.owner) || ''} ${(videoMeta && videoMeta.desc) || ''}`.toLowerCase();
    return s
      .split(/[,，|]/)
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean)
      .some((k) => hay.includes(k));
  }

  function lookupGlossaryExact(rawText, glossary, videoMeta) {
    if (!Array.isArray(glossary) || glossary.length === 0) return null;
    const t = String(rawText || '').trim();
    if (!t) return null;
    const norm = t.toLowerCase().replace(/[!！?？。.~～]+$/g, '');
    for (const g of glossary) {
      if (!g || g.enabled === false || !g.source || !g.target) continue;
      if (!matchGlossaryScope(g.scope, videoMeta)) continue;
      const srcNorm = String(g.source).trim().toLowerCase();
      if (srcNorm === t.toLowerCase() || srcNorm === norm) {
        return String(g.target).trim();
      }
    }
    return null;
  }

  function lookupStaticDanmaku(rawText, targetLang, customDictText) {
    const t = String(rawText || '').trim();
    if (!t) return null;

    // 1. Check user-editable 0-Token dictionary first
    const defaultText =
      globalScope.BiliQwenConfig && typeof globalScope.BiliQwenConfig.getDefaultDanmakuStaticText === 'function'
        ? globalScope.BiliQwenConfig.getDefaultDanmakuStaticText(targetLang)
        : '';
    const dictMap = parseStaticDictText(
      typeof customDictText === 'string' && customDictText.trim() ? customDictText : defaultText
    );
    const lower = t.toLowerCase();
    const norm = lower.replace(/[!！?？。.~～]+$/g, '');
    if (dictMap.has(lower)) return dictMap.get(lower);
    if (norm && dictMap.has(norm)) return dictMap.get(norm);

    // 2. Repeated laughter / 666 / 2333 regex shortcuts
    if (/^[0-9\s.,?!！？。，…~\-_=+*/\\|()（）\[\]【】♥♡❤✨🔥👍👏😂🤣😭]+$/.test(t)) {
      if (/^6{3,}$/.test(t)) {
        return targetLang === 'ko' ? '대박ㅋㅋ (666)' : targetLang === 'ja' ? 'すごい(666)' : 'Awesome (666)';
      }
      if (/^233+$/.test(t)) {
        return targetLang === 'ko' ? 'ㅋㅋㅋㅋ' : targetLang === 'ja' ? 'ｗｗｗ' : 'LOL';
      }
      return null;
    }

    if (/^哈{2,}$/.test(t) || /^h{3,}$/i.test(t) || /^w{3,}$/i.test(t) || /^233+$/.test(t)) {
      return targetLang === 'ko' ? 'ㅋㅋㅋㅋ' : targetLang === 'ja' ? 'ｗｗｗｗ' : 'HAHAHA';
    }
    if (/^6{3,}$/.test(t)) {
      return targetLang === 'ko' ? '대박ㅋㅋ (666)' : targetLang === 'ja' ? '神プレイ(666)' : 'Nice! (666)';
    }

    return null;
  }

  function normalizeDanmakuKey(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';
    // Strip trailing punctuation/whitespace so "豪", "豪!", "豪!!", "豪~~~" share 1 single translation & quota slot!
    const stripped = raw.replace(/[\s!！?？。.~～…、,，]+$/g, '').trim();
    return (stripped || raw).toLowerCase();
  }

  function isSkippableSymbolOnly(text) {
    const t = String(text || '').trim();
    if (!t || t.length > 65) return true;
    return /^[0-9\s.,?!！？。，…~\-_=+*/\\|()（）\[\]【】♥♡❤✨🔥👍👏😂🤣😭]+$/.test(t);
  }

  function colorIntToHex(colorInt) {
    const n = Number(colorInt);
    if (!Number.isFinite(n) || n <= 0) return '#ffffff';
    return '#' + (n & 0xffffff).toString(16).padStart(6, '0');
  }

  class BiliDanmakuManager {
    constructor() {
      this.cid = 0;
      this.segments = new Map(); // segIndex (1-based, 6min each) -> DanmakuElem[]
      this.segmentSources = new Map(); // segIndex -> 'bridge_wbi' | 'direct_fallback'
      this.segLoading = new Map();
      this.translations = new Map(); // origText -> translatedText
      this.translatedEvents = []; // sorted [{ time, text, trans, color }]
      this.processedSlices = new Set(); // sliceIndex
      this.inflightSlices = new Set();
      this.failedSlices = new Map(); // sliceIndex -> { attempts, retryAfterMs, permanent }
      this.sliceStates = new Map(); // sliceIndex -> { status, batchProgress, itemCount, elapsedMs, model, error, cached }

      this.observer = null;
      this.observedContainer = null;
      this.panelEl = null;
      this.hostEl = null;
      this.enabled = false;
      this.displayMode = 'both';
      this.lastPanelTime = -1;
      this.panelQueue = []; // [{ uid, text, trans, color, addedAtMs, timeSec }]
      this.panelCursor = 0; // forward cursor into translatedEvents
      this.domSyncActive = false; // true once we observe live DOM danmaku nodes
      this.lastDomSyncMs = 0;
    }

    resetForVideo(cid) {
      this.cid = Number(cid) || 0;
      this.segments.clear();
      this.segmentSources.clear();
      this.segLoading.clear();
      this.translations.clear();
      this.translatedEvents = [];
      this.processedSlices.clear();
      this.inflightSlices.clear();
      this.failedSlices.clear();
      this.sliceStates.clear();
      this.lastPanelTime = -1;
      this.panelCursor = 0;
      this.domSyncActive = false;
      this.lastDomSyncMs = 0;
      this.clearPanelFeed();
      this.stripInlineDecorations();
    }

    ingestCapturedSegment(cid, segIndex, base64) {
      if (!base64) return { upgraded: false, segIndex: Number(segIndex) || 1, prevCount: 0, newCount: 0 };
      if (this.cid && Number(cid) !== this.cid) {
        return { upgraded: false, segIndex: Number(segIndex) || 1, prevCount: 0, newCount: 0 };
      }
      const idx = Number(segIndex) || 1;
      try {
        const elems = decodeDmSegMobileReply(base64ToUint8Array(base64));
        const prev = this.segments.get(idx);
        const prevCount = Array.isArray(prev) ? prev.length : 0;
        const prevSrc = this.segmentSources.get(idx);
        this.segments.set(idx, elems);
        this.segmentSources.set(idx, 'bridge_wbi');
        const upgraded = Boolean(prevSrc !== 'bridge_wbi' && elems.length > prevCount);
        return { upgraded, segIndex: idx, prevCount, newCount: elems.length };
      } catch (err) {
        console.warn('[BiliQwen] 解析截获的弹幕分段失败:', err);
        return { upgraded: false, segIndex: idx, prevCount: 0, newCount: 0 };
      }
    }

    async fetchSegmentIfNeeded(segIndex, requestFromBridge) {
      const idx = Math.max(1, Number(segIndex) || 1);
      if (this.segments.has(idx)) return this.segments.get(idx);
      if (!this.cid) return [];
      if (this.segLoading.has(idx)) return this.segLoading.get(idx);

      const promise = (async () => {
        try {
          // 1. Prefer Bilibili's own WBI seg.so captured by page-bridge (on seg 1, wait briefly if still loading)
          if (typeof requestFromBridge === 'function') {
            const tries = idx === 1 ? 3 : 1;
            for (let t = 0; t < tries; t++) {
              if (this.segments.has(idx)) return this.segments.get(idx);
              const b64 = await requestFromBridge(this.cid, idx);
              if (b64) {
                const elems = decodeDmSegMobileReply(base64ToUint8Array(b64));
                this.segments.set(idx, elems);
                this.segmentSources.set(idx, 'bridge_wbi');
                return elems;
              }
              if (t + 1 < tries) {
                await new Promise((r) => setTimeout(r, 350));
              }
            }
          }
          if (this.segments.has(idx)) return this.segments.get(idx);
          // 2. Fallback: direct fetch with Bilibili cookies
          const url = `https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${encodeURIComponent(this.cid)}&segment_index=${idx}`;
          const res = await fetch(url, { credentials: 'include' });
          if (!res.ok) return [];
          const buf = await res.arrayBuffer();
          const elems = decodeDmSegMobileReply(new Uint8Array(buf));
          // Do not overwrite if bridge_wbi arrived while direct fetch was in flight
          if (this.segmentSources.get(idx) === 'bridge_wbi') {
            return this.segments.get(idx) || elems;
          }
          this.segments.set(idx, elems);
          this.segmentSources.set(idx, 'direct_fallback');
          return elems;
        } catch (err) {
          console.warn(`[BiliQwen] 获取弹幕分段 ${idx} 失败:`, err);
          return [];
        } finally {
          this.segLoading.delete(idx);
        }
      })();

      this.segLoading.set(idx, promise);
      return promise;
    }

    hasAllSegmentsLoaded(startSec, endSec) {
      const firstSeg = Math.max(1, Math.floor(startSec / 360) + 1);
      const lastSeg = Math.max(firstSeg, Math.floor(Math.max(startSec, endSec - 0.01) / 360) + 1);
      for (let s = firstSeg; s <= lastSeg; s++) {
        if (!this.segments.has(s)) return false;
      }
      return true;
    }

    async getDanmakusInRange(startSec, endSec, requestFromBridge) {
      // Bilibili seg.so splits every 360s (6 minutes), 1-based index
      const firstSeg = Math.max(1, Math.floor(startSec / 360) + 1);
      const lastSeg = Math.max(firstSeg, Math.floor(Math.max(startSec, endSec - 0.01) / 360) + 1);
      const all = [];
      for (let s = firstSeg; s <= lastSeg; s++) {
        const list = await this.fetchSegmentIfNeeded(s, requestFromBridge);
        for (const dm of list) {
          if (dm.time >= startSec && dm.time < endSec) {
            all.push(dm);
          }
        }
      }
      all.sort((a, b) => a.time - b.time);
      return all;
    }

    /**
     * Select high-value danmakus within slice window with rate-limiting, dedup,
     * user-editable 0-token static dictionary, and Glossary exact-match shortcut.
     */
    selectCandidatesForSlice(danmakus, settings, videoMeta) {
      const maxPerSec = Math.max(0.2, Math.min(6, Number(settings.danmakuMaxPerSec) || 1.5));
      const minWeight = Math.max(1, Math.min(10, Number(settings.danmakuMinWeight) || 1));
      const useStatic = settings.danmakuUseStaticDict !== false;
      const targetLang = settings.targetLanguage || 'ko';

      // Bucket by 2-second windows for smoother selection
      const bucketSizeSec = 2;
      const maxPerBucket = Math.max(1, Math.round(maxPerSec * bucketSizeSec));
      const buckets = new Map();

      for (const dm of danmakus) {
        if (!dm.content) continue;
        if (dm.weight < minWeight) continue;

        // 1. User-editable 0-token danmaku dictionary & regex laughter shortcuts
        if (useStatic) {
          const activeDictText =
            globalScope.BiliQwenConfig &&
            typeof globalScope.BiliQwenConfig.getDanmakuStaticDictForLang === 'function'
              ? globalScope.BiliQwenConfig.getDanmakuStaticDictForLang(settings, targetLang)
              : settings.danmakuStaticDictText;
          const hit = lookupStaticDanmaku(dm.content, targetLang, activeDictText);
          if (hit) {
            this.setTranslation(dm.content, hit);
            continue;
          }
        }
        // 2. Glossary exact-match 0-token shortcut (whole danmaku equals a Glossary term)
        const glossaryHit = lookupGlossaryExact(dm.content, settings.glossary, videoMeta);
        if (glossaryHit) {
          this.setTranslation(dm.content, glossaryHit);
          continue;
        }
        if (isSkippableSymbolOnly(dm.content)) continue;

        const bKey = Math.floor(dm.time / bucketSizeSec);
        if (!buckets.has(bKey)) buckets.set(bKey, []);
        buckets.get(bKey).push(dm);
      }

      const selectedEvents = [];
      const toTranslateMap = new Map(); // normKey -> { text, time }

      for (const list of buckets.values()) {
        // Prefer higher weight, then moderate readable length (4~26 chars)
        list.sort((a, b) => {
          if (b.weight !== a.weight) return b.weight - a.weight;
          const scoreA = a.content.length >= 4 && a.content.length <= 26 ? 1 : 0;
          const scoreB = b.content.length >= 4 && b.content.length <= 26 ? 1 : 0;
          return scoreB - scoreA;
        });

        const seenInBucket = new Set();
        let picked = 0;
        for (const dm of list) {
          if (picked >= maxPerBucket) break;
          const normKey = normalizeDanmakuKey(dm.content);
          if (!normKey || seenInBucket.has(normKey)) continue;
          seenInBucket.add(normKey);
          picked++;

          selectedEvents.push(dm);
          if (!this.getTranslation(dm.content) && !toTranslateMap.has(normKey)) {
            toTranslateMap.set(normKey, { text: dm.content, time: dm.time });
          }
        }
      }

      // Also include high-weight static-dict events (max 1 per 3s) in the floating panel
      const staticBuckets = new Set();
      for (const dm of danmakus) {
        if (this.getTranslation(dm.content) && dm.weight >= minWeight) {
          const sb = Math.floor(dm.time / 3);
          if (!staticBuckets.has(sb)) {
            staticBuckets.add(sb);
            selectedEvents.push(dm);
          }
        }
      }

      const llmItems = Array.from(toTranslateMap.values()).sort((a, b) => a.time - b.time);

      return { selectedEvents, llmItems };
    }

    setTranslation(origText, transText) {
      if (!origText || !transText) return;
      this.translations.set(origText, transText);
      const normKey = normalizeDanmakuKey(origText);
      if (normKey && !this.translations.has(`__n:${normKey}`)) {
        this.translations.set(`__n:${normKey}`, transText);
      }
    }

    getTranslation(origText) {
      if (!origText) return null;
      if (this.translations.has(origText)) return this.translations.get(origText);
      const normKey = normalizeDanmakuKey(origText);
      if (normKey && this.translations.has(`__n:${normKey}`)) {
        return this.translations.get(`__n:${normKey}`);
      }
      return null;
    }

    applyTranslations(dict, events) {
      if (dict && typeof dict === 'object') {
        for (const [k, v] of Object.entries(dict)) {
          if (k && v) this.setTranslation(k, v);
        }
      }
      if (Array.isArray(events)) {
        const existingKeys = new Set(this.translatedEvents.map((e) => `${e.time.toFixed(2)}|${e.text}`));
        for (const dm of events) {
          const trans = this.getTranslation(dm.content);
          if (!trans) continue;
          const key = `${dm.time.toFixed(2)}|${dm.content}`;
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          this.translatedEvents.push({
            id: `${dm.id || dm.progress}_${dm.content.slice(0, 8)}`,
            time: dm.time,
            text: dm.content,
            trans,
            color: colorIntToHex(dm.color)
          });
        }
        this.translatedEvents.sort((a, b) => a.time - b.time);
        if (this.lastPanelTime >= 0) {
          this.syncPanelCursorToTime(this.lastPanelTime);
        }
      }
      this.decorateExistingDomDanmakus();
    }

    mount(hostEl, settings) {
      this.hostEl = hostEl;
      this.lastSettings = settings || null;
      this.enabled = Boolean(settings && settings.danmakuEnabled);
      this.displayMode = (settings && settings.danmakuDisplayMode) || 'both';

      if (this.hostEl && (!this.panelEl || !this.hostEl.contains(this.panelEl))) {
        this.panelEl = document.createElement('div');
        this.panelEl.className = 'bq-dm-panel';
        this.hostEl.appendChild(this.panelEl);
      }

      this.syncPanelVisibility();
      if (this.enabled) {
        this.startDomObserver();
        if (this.displayMode !== 'inline' && this.displayMode !== 'both') {
          this.stripInlineDecorations();
        }
      } else {
        this.stopDomObserver();
        this.stripInlineDecorations();
        this.clearPanelFeed();
      }
    }

    syncPanelVisibility() {
      if (!this.panelEl) return;
      const showPanel = this.enabled && (this.displayMode === 'panel' || this.displayMode === 'both');
      this.panelEl.style.display = showPanel ? 'flex' : 'none';
    }

    findDanmakuWrap() {
      return (
        document.querySelector('#bilibili-player .bpx-player-row-dm-wrap') ||
        document.querySelector('#bilibili-player .bpx-player-dm-wrap') ||
        document.querySelector('.bpx-player-row-dm-wrap') ||
        document.querySelector('.bpx-player-dm-wrap') ||
        document.querySelector('.bpx-player-render-dm-wrap') ||
        document.querySelector('.bilibili-player-video-danmaku')
      );
    }

    isDanmakuNode(node) {
      if (!node || node.nodeType !== 1 || !node.classList) return false;
      return (
        node.classList.contains('bili-danmaku-x-dm') ||
        node.classList.contains('bili-dm') ||
        node.classList.contains('b-danmaku')
      );
    }

    decorateSingleNode(node) {
      if (!this.enabled) return;
      if (!this.isDanmakuNode(node)) return;

      const wantInline = this.displayMode === 'inline' || this.displayMode === 'both';
      const wantPanel = this.displayMode === 'panel' || this.displayMode === 'both';

      // For modern bpx-player pooled nodes, clean up when hidden/recycled
      if (node.classList.contains('bili-danmaku-x-dm') && !node.classList.contains('bili-danmaku-x-show')) {
        const oldSpan = node.querySelector('.bq-dm-inline-trans');
        if (oldSpan) oldSpan.remove();
        delete node.dataset.bqDmOrig;
        delete node.dataset.bqPanelPushed;
        return;
      }

      this.domSyncActive = true;
      this.lastDomSyncMs = Date.now();

      // Extract clean original text excluding our injected span
      let origText = '';
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          origText += child.textContent;
        } else if (child.nodeType === 1 && !child.classList.contains('bq-dm-inline-trans')) {
          origText += child.textContent;
        }
      }
      origText = origText.trim();
      if (!origText) return;

      const existingSpan = node.querySelector('.bq-dm-inline-trans');
      let trans = this.getTranslation(origText);
      if (!trans && this.lastSettings && this.lastSettings.danmakuUseStaticDict !== false) {
        const targetLang = this.lastSettings.targetLanguage || 'ko';
        const dictText =
          globalScope.BiliQwenConfig &&
          typeof globalScope.BiliQwenConfig.getDanmakuStaticDictForLang === 'function'
            ? globalScope.BiliQwenConfig.getDanmakuStaticDictForLang(this.lastSettings, targetLang)
            : this.lastSettings.danmakuStaticDictText;
        trans = lookupStaticDanmaku(origText, targetLang, dictText);
        if (trans) this.setTranslation(origText, trans);
      }

      if (!trans) {
        if (existingSpan) existingSpan.remove();
        delete node.dataset.bqDmOrig;
        return;
      }

      // Sync exact live on-screen danmaku into the bottom-left panel once per appearance
      if (wantPanel && node.dataset.bqPanelPushed !== origText) {
        node.dataset.bqPanelPushed = origText;
        const computedColor = node.style.getPropertyValue('--color') || node.style.color || '#ffffff';
        this.pushPanelItem({
          text: origText,
          trans,
          color: computedColor.trim() || '#ffffff',
          timeSec: this.lastPanelTime >= 0 ? this.lastPanelTime : null
        });
      }

      if (!wantInline) {
        if (existingSpan) existingSpan.remove();
        delete node.dataset.bqDmOrig;
        return;
      }

      if (node.dataset.bqDmOrig === origText && existingSpan) return;

      node.dataset.bqDmOrig = origText;
      if (existingSpan) {
        existingSpan.textContent = ` · ${trans}`;
      } else {
        const span = document.createElement('span');
        span.className = 'bq-dm-inline-trans';
        span.textContent = ` · ${trans}`;
        node.appendChild(span);
      }
    }

    decorateExistingDomDanmakus() {
      if (!this.enabled) return;
      const wrap = this.findDanmakuWrap();
      if (!wrap) return;
      const nodes = wrap.querySelectorAll('.bili-danmaku-x-dm, .bili-dm, .b-danmaku');
      nodes.forEach((n) => this.decorateSingleNode(n));
    }

    stripInlineDecorations() {
      document.querySelectorAll('.bq-dm-inline-trans').forEach((el) => {
        if (el.parentElement) delete el.parentElement.dataset.bqDmOrig;
        el.remove();
      });
    }

    startDomObserver() {
      const wrap = this.findDanmakuWrap();
      if (!wrap) return;
      if (this.observer && this.observedContainer === wrap) return;

      this.stopDomObserver();
      this.observedContainer = wrap;
      this.observer = new MutationObserver((mutations) => {
        if (!this.enabled) return;
        for (const m of mutations) {
          if (m.type === 'attributes' && m.attributeName === 'class') {
            if (this.isDanmakuNode(m.target)) {
              this.decorateSingleNode(m.target);
            }
          } else if (m.type === 'childList') {
            const targetDm =
              m.target && m.target.nodeType === 1
                ? m.target.closest('.bili-danmaku-x-dm, .bili-dm, .b-danmaku')
                : null;
            if (targetDm) {
              // Bilibili updated text child inside an existing pooled danmaku node
              let onlyOurSpan = m.addedNodes.length > 0;
              for (const a of m.addedNodes) {
                if (!(a.nodeType === 1 && a.classList && a.classList.contains('bq-dm-inline-trans'))) {
                  onlyOurSpan = false;
                  break;
                }
              }
              if (!onlyOurSpan) {
                this.decorateSingleNode(targetDm);
              }
            }
            for (const added of m.addedNodes) {
              if (added.nodeType === 1) {
                if (this.isDanmakuNode(added)) {
                  this.decorateSingleNode(added);
                } else if (!added.classList.contains('bq-dm-inline-trans')) {
                  const inner = added.querySelectorAll && added.querySelectorAll('.bili-danmaku-x-dm, .bili-dm, .b-danmaku');
                  if (inner && inner.length) inner.forEach((n) => this.decorateSingleNode(n));
                }
              }
            }
          } else if (m.type === 'characterData' && m.target && m.target.parentElement) {
            const parent = m.target.parentElement;
            if (!parent.classList.contains('bq-dm-inline-trans')) {
              const dmNode = parent.closest('.bili-danmaku-x-dm, .bili-dm, .b-danmaku');
              if (dmNode) this.decorateSingleNode(dmNode);
            }
          }
        }
      });

      this.observer.observe(wrap, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class']
      });
      this.decorateExistingDomDanmakus();
    }

    stopDomObserver() {
      if (this.observer) {
        this.observer.disconnect();
        this.observer = null;
      }
      this.observedContainer = null;
    }

    clearPanelFeed() {
      this.panelQueue = [];
      if (this.panelEl) {
        this.panelEl.innerHTML = '';
        delete this.panelEl.dataset.bqKey;
      }
    }

    syncPanelCursorToTime(t) {
      let lo = 0;
      let hi = this.translatedEvents.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.translatedEvents[mid].time < t) lo = mid + 1;
        else hi = mid;
      }
      this.panelCursor = lo;
    }

    formatMmSs(sec) {
      if (sec === null || sec === undefined || !Number.isFinite(sec)) return '';
      const s = Math.max(0, Math.floor(sec));
      const m = Math.floor(s / 60);
      return `${m}:${String(s % 60).padStart(2, '0')}`;
    }

    pushPanelItem({ text, trans, color, timeSec }) {
      if (!this.panelEl || !text || !trans) return;
      const now = Date.now();
      // Avoid pushing identical text back-to-back within 3 seconds
      if (this.panelQueue.some((item) => item.text === text && now - item.addedAtMs < 3000)) {
        return;
      }

      const uid = `dm_${now}_${Math.random().toString(36).slice(2, 6)}`;
      const row = document.createElement('div');
      row.className = 'bq-dm-item';
      row.dataset.uid = uid;

      const dot = document.createElement('span');
      dot.className = 'bq-dm-dot';
      dot.style.background = color || '#ffffff';

      const body = document.createElement('div');
      body.className = 'bq-dm-body';

      const transLine = document.createElement('div');
      transLine.className = 'bq-dm-trans-line';
      transLine.textContent = trans;

      const origLine = document.createElement('div');
      origLine.className = 'bq-dm-orig-line';
      const ts = this.formatMmSs(timeSec);
      origLine.textContent = ts ? `[${ts}] ${text}` : text;

      body.appendChild(transLine);
      body.appendChild(origLine);
      row.appendChild(dot);
      row.appendChild(body);

      this.panelEl.appendChild(row);
      this.panelQueue.push({ uid, text, trans, addedAtMs: now, el: row });

      // Smoothly cap to 4 visible items (remove oldest without wiping existing items!)
      while (this.panelQueue.length > 4) {
        const oldest = this.panelQueue.shift();
        if (oldest && oldest.el && oldest.el.parentNode) {
          oldest.el.remove();
        }
      }
    }

    pruneExpiredPanelItems() {
      const now = Date.now();
      const ttlMs = 6000;
      while (this.panelQueue.length > 0 && now - this.panelQueue[0].addedAtMs > ttlMs) {
        const expired = this.panelQueue.shift();
        if (expired && expired.el && expired.el.parentNode) {
          expired.el.remove();
        }
      }
    }

    onTimeUpdate(currentTime) {
      if (!this.enabled) return;
      if (!this.observer) this.startDomObserver();
      this.decorateExistingDomDanmakus();

      if (this.displayMode !== 'panel' && this.displayMode !== 'both') return;
      if (!this.panelEl) return;

      // Clean reset on seek (backward or forward jump > 2s)
      const jumped =
        this.lastPanelTime < 0 ||
        currentTime < this.lastPanelTime - 0.8 ||
        currentTime > this.lastPanelTime + 2.5;

      if (jumped) {
        this.clearPanelFeed();
        this.syncPanelCursorToTime(Math.max(0, currentTime - 0.5));
      }
      this.lastPanelTime = currentTime;
      this.pruneExpiredPanelItems();

      // If live DOM danmaku nodes are being observed on screen, they push directly in exact sync!
      // Only use the seg.so timeline cursor fallback when Bilibili is in Canvas/WebGL mode (no DOM danmakus).
      const usingLiveDomSync = this.domSyncActive && Date.now() - this.lastDomSyncMs < 12000;
      if (usingLiveDomSync) {
        this.syncPanelCursorToTime(currentTime);
        return;
      }

      // Timeline-cursor fallback (for Canvas/WebGL danmaku mode): strictly emit events crossing currentTime
      let emittedThisTick = 0;
      while (this.panelCursor < this.translatedEvents.length) {
        const ev = this.translatedEvents[this.panelCursor];
        if (ev.time > currentTime) break;
        this.panelCursor++;
        // Skip stale events older than 1.5s behind playhead
        if (currentTime - ev.time > 1.5) continue;
        if (emittedThisTick >= 2) continue;
        this.pushPanelItem({
          text: ev.text,
          trans: ev.trans,
          color: ev.color,
          timeSec: ev.time
        });
        emittedThisTick++;
      }
    }
  }

  globalScope.BiliQwenDanmaku = {
    BiliDanmakuManager,
    decodeDmSegMobileReply,
    lookupStaticDanmaku,
    lookupGlossaryExact,
    parseStaticDictText
  };
})(window);
