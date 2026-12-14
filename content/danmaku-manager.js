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
      idStr: '',
      progress: 0,
      time: 0,
      mode: 1,
      fontsize: 25,
      color: 0xffffff,
      content: '',
      weight: 1,
      attr: 0,
      likes: 0,
      colorful: 0,
      isHighLike: false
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
      } else if (fieldNum === 12 && wireType === 2) {
        const len = readVarint(bytes, state);
        elem.idStr = textDecoder.decode(bytes.subarray(state.pos, state.pos + len)).trim();
        state.pos += len;
      } else if (fieldNum === 13 && wireType === 0) {
        elem.attr = readVarint(bytes, state);
      } else if (fieldNum === 15 && wireType === 0) {
        elem.likes = readVarint(bytes, state);
      } else if (fieldNum === 24 && wireType === 0) {
        elem.colorful = readVarint(bytes, state);
      } else {
        skipField(bytes, state, wireType);
      }
    }

    // DMAttrHighLike = bit 2 (value 4) in Bilibili DanmakuElem.attr bitmask
    elem.isHighLike = Math.floor((Number(elem.attr) || 0) / 4) % 2 === 1;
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

  function buildGlossaryIndex(settings, videoMeta) {
    const index = new Map();
    for (const g of globalScope.BiliQwenConfig.getActiveGlossary(settings, videoMeta)) {
      const key = String(g.source).trim().toLowerCase();
      if (key && !index.has(key)) index.set(key, String(g.target).trim());
    }
    return index;
  }

  function lookupGlossaryExact(rawText, glossary, videoMeta) {
    const index = Array.isArray(glossary)
      ? buildGlossaryIndex({ glossary, targetLanguage: 'ko' }, videoMeta)
      : glossary;
    if (!index?.size) return null;
    const text = String(rawText || '').trim().toLowerCase();
    return index.get(text) || index.get(text.replace(/[!！?？。.~～]+$/g, '')) || null;
  }

  function lookupStaticDanmaku(rawText, targetLang, customDictText) {
    const t = String(rawText || '').trim();
    if (!t) return null;

    // 1. Check user-editable 0-Token dictionary first
    const dictMap = parseStaticDictText(
      typeof customDictText === 'string'
        ? customDictText
        : globalScope.BiliQwenConfig?.getDefaultDanmakuStaticText?.(targetLang) || ''
    );
    const lower = t.toLowerCase();
    const norm = lower.replace(/[!！?？。.~～]+$/g, '');
    if (dictMap.has(lower)) return dictMap.get(lower);
    if (norm && dictMap.has(norm)) return dictMap.get(norm);

    // 2. Repeated laughter / 666 / 2333 regex shortcuts
    if (!['ko', 'ja', 'en'].includes(targetLang)) return null;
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
    const raw = String(text || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!raw) return '';
    // Strip trailing punctuation/whitespace so "豪", "豪!", "豪!!", "豪~~~" share 1 single translation & quota slot!
    const stripped = raw.replace(/[\s!！?？。.~～…、,，]+$/g, '').trim();
    return (stripped || raw).toLowerCase();
  }

  function isSkippableSymbolOnly(text, maxLen = 65) {
    const t = String(text || '').trim();
    if (!t || t.length > maxLen) return true;
    return /^[0-9\s.,?!！？。，…~\-_=+*/\\|()（）\[\]【】♥♡❤✨🔥👍👏😂🤣😭]+$/.test(t);
  }

  const DM_NODE_SELECTOR = '.bili-danmaku-x-dm, .bili-danmaku-x-high, .bili-dm, .b-danmaku';

  const SKIP_TEXT_CLASS_LIST = [
    'bq-dm-inline-trans',
    'bili-danmaku-x-high-icon',
    'bili-danmaku-x-high-plus',
    'bili-danmaku-x-high-top-bg',
    'bili-danmaku-x-like-icon',
    'bili-danmaku-x-like-num',
    'bili-danmaku-x-liked-icon',
    'bili-danmaku-x-up-tip',
    'bili-danmaku-x-actor-icon',
    'bpx-player-dm-tip',
    'tm-danmaku-badge',
    'b-danmaku-high-plus',
    'b-danmaku-liked-icon'
  ];

  function hasSkippedTextClass(el) {
    if (!el || !el.classList) return false;
    for (const cls of SKIP_TEXT_CLASS_LIST) {
      if (el.classList.contains(cls)) return true;
    }
    return false;
  }

  function collectCleanTextFromNode(root) {
    let out = '';
    if (!root || !root.childNodes) return out;
    for (const child of root.childNodes) {
      if (child.nodeType === 3) {
        out += child.textContent || '';
      } else if (child.nodeType === 1) {
        const tag = String(child.tagName || '').toUpperCase();
        if (tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT') continue;
        if (hasSkippedTextClass(child)) continue;
        out += collectCleanTextFromNode(child);
      }
    }
    return out;
  }

  function extractCleanDanmakuText(node) {
    if (!node || node.nodeType !== 1) return '';
    // Prefer Bilibili's dedicated text container for high-like thumbs-up & VIP colorful danmaku
    if (typeof node.querySelector === 'function') {
      const highText = node.querySelector('.bili-danmaku-x-high-text');
      if (highText) {
        const cleaned = collectCleanTextFromNode(highText).trim();
        if (cleaned) return cleaned;
      }
      const vipText = node.querySelector('.bili-danmaku-x-dm-vip');
      if (vipText) {
        const cleaned = collectCleanTextFromNode(vipText).trim();
        if (cleaned) return cleaned;
      }
    }
    return collectCleanTextFromNode(node).trim();
  }

  function isHighLikeDomNode(node) {
    if (!node || node.nodeType !== 1 || !node.classList) return false;
    if (
      node.classList.contains('bili-danmaku-x-high-top') ||
      node.classList.contains('bili-danmaku-x-high') ||
      node.classList.contains('bili-danmaku-x-like')
    ) {
      return true;
    }
    if (typeof node.querySelector === 'function') {
      return Boolean(
        node.querySelector('.bili-danmaku-x-high-icon, .bili-danmaku-x-high-text, .bili-danmaku-x-like-icon')
      );
    }
    return false;
  }

  function mergeIntervals(ranges) {
    if (!Array.isArray(ranges) || ranges.length === 0) return [];
    const sorted = ranges
      .filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[1] > r[0])
      .map((r) => [r[0], r[1]])
      .sort((a, b) => a[0] - b[0]);
    if (!sorted.length) return [];
    const out = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const prev = out[out.length - 1];
      const cur = sorted[i];
      if (cur[0] <= prev[1] + 1) {
        prev[1] = Math.max(prev[1], cur[1]);
      } else {
        out.push(cur);
      }
    }
    return out;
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
      this.segmentElemIds = new Map(); // segIndex -> Map<uid, DanmakuElem>
      this.segmentWbiRanges = new Map(); // segIndex -> Array<[startSec, endSec]>
      this.segmentHasFullFallback = new Set(); // segIndex where full 6-min non-WBI seg.so was merged
      this.segmentSources = new Map(); // segIndex -> 'bridge_wbi' | 'direct_fallback' | 'merged'
      this.videoEpoch = 0;
      this.segmentController = null;
      this.segFallbackLoading = new Map();
      this.translations = new Map(); // origText -> translatedText
      this.translatedEvents = []; // sorted [{ time, text, trans, color }]
      this.processedSlices = new Set(); // sliceIndex
      this.inflightSlices = new Set();
      this.failedSlices = new Map(); // sliceIndex -> { attempts, retryAfterMs, permanent }
      this.sliceStates = new Map(); // sliceIndex -> { status, batchProgress, itemCount, elapsedMs, model, error, cached }
      this.onMissingHighLike = null; // optional callback (origText, timeSec) => void for live DOM rescue
      this.rescuedHighLikeKeys = new Set();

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
      this.videoEpoch++;
      this.segmentController?.abort();
      this.segmentController = null;
      this.cid = Number(cid) || 0;
      this.segments.clear();
      this.segmentElemIds.clear();
      this.segmentWbiRanges.clear();
      this.segmentHasFullFallback.clear();
      this.segmentSources.clear();
      this.segFallbackLoading.clear();
      this.clearTranslations();
    }

    clearTranslations() {
      this.refreshNodes = true;
      this.translations.clear();
      this.translatedEvents = [];
      this.processedSlices.clear();
      this.inflightSlices.clear();
      this.failedSlices.clear();
      this.sliceStates.clear();
      this.rescuedHighLikeKeys.clear();
      this.lastPanelTime = -1;
      this.panelCursor = 0;
      this.domSyncActive = false;
      this.lastDomSyncMs = 0;
      this.clearPanelFeed();
      this.stripInlineDecorations();
    }

    mergeElemsIntoSegment(segIndex, elems, source, meta = {}) {
      const idx = Math.max(1, Number(segIndex) || 1);
      let idMap = this.segmentElemIds.get(idx);
      if (!idMap) {
        idMap = new Map();
        this.segmentElemIds.set(idx, idMap);
      }
      const prevCount = idMap.size;
      const hadFullFallback = this.segmentHasFullFallback.has(idx);
      let addedCount = 0;
      let addedHighLikeCount = 0;
      let minAddedTime = Infinity;
      let maxAddedTime = -1;

      for (const el of elems || []) {
        if (!el || !el.content) continue;
        const key = el.idStr || (el.id ? String(el.id) : `${el.progress}|${el.content}`);
        const existing = idMap.get(key);
        if (!existing) {
          idMap.set(key, el);
          addedCount++;
          if (el.isHighLike) addedHighLikeCount++;
          if (el.time < minAddedTime) minAddedTime = el.time;
          if (el.time > maxAddedTime) maxAddedTime = el.time;
        } else {
          if (el.isHighLike && !existing.isHighLike) {
            existing.isHighLike = true;
            existing.attr = (Number(existing.attr) || 0) | (Number(el.attr) || 4);
            addedHighLikeCount++;
            if (existing.time < minAddedTime) minAddedTime = existing.time;
            if (existing.time > maxAddedTime) maxAddedTime = existing.time;
          }
          if ((Number(el.likes) || 0) > (Number(existing.likes) || 0)) {
            existing.likes = el.likes;
          }
          if ((Number(el.weight) || 0) > (Number(existing.weight) || 0)) {
            existing.weight = el.weight;
          }
        }
      }

      const merged = Array.from(idMap.values()).sort((a, b) => a.time - b.time);
      this.segments.set(idx, merged);

      if (source === 'bridge_wbi') {
        const segStartSec = (idx - 1) * 360;
        const segEndSec = idx * 360;
        const isPartial = Boolean(meta && meta.isPartial && Number(meta.pe) > Number(meta.ps));
        const rStart = isPartial ? Math.max(segStartSec, Number(meta.ps) / 1000) : segStartSec;
        const rEnd = isPartial ? Math.min(segEndSec, Number(meta.pe) / 1000) : segEndSec;
        const prevRanges = this.segmentWbiRanges.get(idx) || [];
        prevRanges.push([rStart, rEnd]);
        this.segmentWbiRanges.set(idx, mergeIntervals(prevRanges));
        this.segmentSources.set(idx, hadFullFallback ? 'merged' : 'bridge_wbi');
      } else if (source === 'direct_fallback') {
        this.segmentHasFullFallback.add(idx);
        const prevSrc = this.segmentSources.get(idx);
        this.segmentSources.set(idx, prevSrc === 'bridge_wbi' || prevSrc === 'merged' ? 'merged' : 'direct_fallback');
      }

      const upgraded = Boolean(source === 'bridge_wbi' && (addedHighLikeCount > 0 || addedCount > 0));
      return {
        upgraded,
        segIndex: idx,
        prevCount,
        newCount: merged.length,
        addedCount,
        addedHighLikeCount,
        hadFullFallback,
        minAddedTime: Number.isFinite(minAddedTime) ? minAddedTime : (idx - 1) * 360,
        maxAddedTime: maxAddedTime >= 0 ? maxAddedTime : idx * 360
      };
    }

    isRangeCoveredByWbi(segIndex, startSec, endSec) {
      const idx = Math.max(1, Number(segIndex) || 1);
      const ranges = this.segmentWbiRanges.get(idx);
      if (!ranges || ranges.length === 0) return false;
      const segStart = Math.max(startSec, (idx - 1) * 360);
      const segEnd = Math.min(endSec, idx * 360);
      if (segEnd <= segStart) return true;
      for (const [a, b] of ranges) {
        if (a <= segStart + 0.5 && b >= segEnd - 0.5) return true;
      }
      return false;
    }

    isRangeCoveredInSegment(segIndex, startSec, endSec) {
      const idx = Math.max(1, Number(segIndex) || 1);
      if (this.segmentHasFullFallback.has(idx)) return true;
      return this.isRangeCoveredByWbi(idx, startSec, endSec);
    }

    ingestCapturedSegment(cid, segIndex, base64, meta = {}) {
      const idx = Number(segIndex) || 1;
      const emptyRes = {
        upgraded: false,
        segIndex: idx,
        prevCount: 0,
        newCount: 0,
        addedCount: 0,
        addedHighLikeCount: 0,
        hadFullFallback: false,
        minAddedTime: (idx - 1) * 360,
        maxAddedTime: idx * 360
      };
      if (!base64) return emptyRes;
      if (!this.cid || Number(cid) !== this.cid) return emptyRes;
      try {
        const elems = decodeDmSegMobileReply(base64ToUint8Array(base64));
        return this.mergeElemsIntoSegment(idx, elems, 'bridge_wbi', meta);
      } catch (err) {
        console.warn('[BiliQwen] 解析截获的弹幕分段失败:', err);
        return emptyRes;
      }
    }

    async fetchSegmentIfNeeded(segIndex, requestFromBridge, rangeStartSec, rangeEndSec) {
      const idx = Math.max(1, Number(segIndex) || 1);
      const { cid, videoEpoch } = this;
      if (!cid) return [];
      const reqStart = Number.isFinite(rangeStartSec) ? Math.max(rangeStartSec, (idx - 1) * 360) : (idx - 1) * 360;
      const reqEnd = Number.isFinite(rangeEndSec) ? Math.min(rangeEndSec, idx * 360) : idx * 360;

      if (this.isRangeCoveredInSegment(idx, reqStart, reqEnd) && this.segments.has(idx)) {
        return this.segments.get(idx);
      }

      // 1. Pull any captured WBI chunks from page-bridge first (on seg 1 initial load, wait briefly if still loading)
      if (typeof requestFromBridge === 'function' && !this.isRangeCoveredByWbi(idx, reqStart, reqEnd)) {
        const ingestBridgeResp = (resp) => {
          if (!resp) return false;
          if (typeof resp === 'string') {
            this.ingestCapturedSegment(cid, idx, resp, {});
            return true;
          }
          if (Array.isArray(resp.chunks) && resp.chunks.length > 0) {
            for (const ch of resp.chunks) {
              if (ch && ch.base64) {
                this.ingestCapturedSegment(cid, idx, ch.base64, ch);
              }
            }
            return true;
          }
          if (resp.base64) {
            this.ingestCapturedSegment(cid, idx, resp.base64, {});
            return true;
          }
          return false;
        };

        const tries = idx === 1 && !this.segments.has(idx) ? 3 : 1;
        for (let t = 0; t < tries; t++) {
          if (this.isRangeCoveredByWbi(idx, reqStart, reqEnd)) break;
          const resp = await requestFromBridge(cid, idx);
          if (videoEpoch !== this.videoEpoch) return [];
          if (ingestBridgeResp(resp) && this.isRangeCoveredByWbi(idx, reqStart, reqEnd)) {
            return this.segments.get(idx) || [];
          }
          if (t + 1 < tries && !this.segments.has(idx)) {
            await new Promise((r) => setTimeout(r, 350));
            if (videoEpoch !== this.videoEpoch) return [];
          }
        }
      }

      if (this.isRangeCoveredInSegment(idx, reqStart, reqEnd) && this.segments.has(idx)) {
        return this.segments.get(idx);
      }

      // 2. Supplemental full 6-minute non-WBI seg.so fetch when WBI only loaded a partial ps/pe chunk
      // (e.g. pull_mode=1&ps=0&pe=120000 while we need 75~225s) or hasn't fetched this segment yet.
      // Merged non-destructively so existing WBI danmakus are never lost!
      if (this.segmentHasFullFallback.has(idx)) {
        return this.segments.get(idx) || [];
      }
      if (this.segFallbackLoading.has(idx)) {
        return this.segFallbackLoading.get(idx);
      }

      const promise = (async () => {
        try {
          const url = `https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${encodeURIComponent(cid)}&segment_index=${idx}`;
          this.segmentController ??= new AbortController();
          const res = await fetch(url, { credentials: 'include', signal: this.segmentController.signal });
          if (videoEpoch !== this.videoEpoch) return [];
          if (!res.ok) return this.segments.get(idx) || [];
          const buf = await res.arrayBuffer();
          if (videoEpoch !== this.videoEpoch) return [];
          const elems = decodeDmSegMobileReply(new Uint8Array(buf));
          this.mergeElemsIntoSegment(idx, elems, 'direct_fallback', {});
          return this.segments.get(idx) || [];
        } catch (err) {
          if (videoEpoch !== this.videoEpoch) return [];
          console.warn(`[BiliQwen] 获取弹幕分段 ${idx} 失败:`, err);
          return this.segments.get(idx) || [];
        }
      })();

      this.segFallbackLoading.set(idx, promise);
      try {
        return await promise;
      } finally {
        if (this.segFallbackLoading.get(idx) === promise) this.segFallbackLoading.delete(idx);
      }
    }

    hasAllSegmentsLoaded(startSec, endSec) {
      const firstSeg = Math.max(1, Math.floor(startSec / 360) + 1);
      const lastSeg = Math.max(firstSeg, Math.floor(Math.max(startSec, endSec - 0.01) / 360) + 1);
      for (let s = firstSeg; s <= lastSeg; s++) {
        const segStart = Math.max(startSec, (s - 1) * 360);
        const segEnd = Math.min(endSec, s * 360);
        if (!this.segments.has(s) || !this.isRangeCoveredInSegment(s, segStart, segEnd)) {
          return false;
        }
      }
      return true;
    }

    async getDanmakusInRange(startSec, endSec, requestFromBridge) {
      // Bilibili seg.so splits every 360s (6 minutes), 1-based index
      const firstSeg = Math.max(1, Math.floor(startSec / 360) + 1);
      const lastSeg = Math.max(firstSeg, Math.floor(Math.max(startSec, endSec - 0.01) / 360) + 1);
      const videoEpoch = this.videoEpoch;
      const all = [];
      for (let s = firstSeg; s <= lastSeg; s++) {
        const segStart = Math.max(startSec, (s - 1) * 360);
        const segEnd = Math.min(endSec, s * 360);
        const list = await this.fetchSegmentIfNeeded(s, requestFromBridge, segStart, segEnd);
        if (videoEpoch !== this.videoEpoch) return [];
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
     * Select high-value danmakus within slice window with:
     * 1) 100% guaranteed selection for high-like thumbs-up danmakus (attr & 4, bypassing weight/quota caps)
     * 2) Like-count & weight prioritized bucket selection for regular danmakus
     * 3) User-editable 0-token static dictionary & Glossary exact-match shortcut.
     */
    selectCandidatesForSlice(danmakus, settings, videoMeta) {
      const maxPerSec = Math.max(0.2, Math.min(6, Number(settings.danmakuMaxPerSec) || 1.5));
      const minWeight = Math.max(1, Math.min(10, Number(settings.danmakuMinWeight) || 1));
      const glossary = buildGlossaryIndex(settings, videoMeta);
      const useStatic = settings.danmakuUseStaticDict !== false;
      const targetLang = settings.targetLanguage || 'ko';
      const activeDictText =
        useStatic &&
        globalScope.BiliQwenConfig &&
        typeof globalScope.BiliQwenConfig.getDanmakuStaticDictForLang === 'function'
          ? globalScope.BiliQwenConfig.getDanmakuStaticDictForLang(settings, targetLang)
          : settings.danmakuStaticDictText;

      // Carry fractional allowances between buckets. Rounding every 2 s
      // independently turns 0.8/s into 1/s and 0.2/s into 0.5/s.
      const bucketSizeSec = Math.max(2, Math.ceil(1 / maxPerSec));
      const allowance = bucketSizeSec * maxPerSec;
      const buckets = new Map();
      const highLikeList = [];
      const highLikeStaticEvents = [];

      for (const dm of danmakus) {
        if (!dm.content) continue;
        const isHigh = Boolean(dm.isHighLike);

        // High-like thumbs-up danmakus bypass minWeight filter!
        if (!isHigh && dm.weight < minWeight) continue;

        // 1. User-editable 0-token danmaku dictionary & regex laughter shortcuts
        if (useStatic) {
          const hit = lookupStaticDanmaku(dm.content, targetLang, activeDictText);
          if (hit) {
            this.setTranslation(dm.content, hit);
            if (isHigh) highLikeStaticEvents.push(dm);
            continue;
          }
        }
        // 2. Glossary exact-match 0-token shortcut (whole danmaku equals a Glossary term)
        const glossaryHit = lookupGlossaryExact(dm.content, glossary);
        if (glossaryHit) {
          this.setTranslation(dm.content, glossaryHit);
          if (isHigh) highLikeStaticEvents.push(dm);
          continue;
        }
        if (isSkippableSymbolOnly(dm.content, isHigh ? 120 : 65)) continue;

        if (isHigh) {
          highLikeList.push(dm);
          continue;
        }

        const bKey = Math.floor(dm.time / bucketSizeSec);
        if (!buckets.has(bKey)) buckets.set(bKey, []);
        buckets.get(bKey).push(dm);
      }

      const selectedEvents = [...highLikeStaticEvents];
      const toTranslateMap = new Map(); // normKey -> { text, time, isHighLike, likes }
      const highLikeKeysByBucket = new Map(); // bKey -> Set<normKey>

      // Phase A: ALWAYS select every high-like (thumbs-up) danmaku with 0 quota drop!
      highLikeList.sort((a, b) => a.time - b.time);
      for (const dm of highLikeList) {
        const normKey = normalizeDanmakuKey(dm.content);
        if (!normKey) continue;
        const bKey = Math.floor(dm.time / bucketSizeSec);
        if (!highLikeKeysByBucket.has(bKey)) highLikeKeysByBucket.set(bKey, new Set());
        highLikeKeysByBucket.get(bKey).add(normKey);

        selectedEvents.push(dm);
        if (!this.getTranslation(dm.content)) {
          const prev = toTranslateMap.get(normKey);
          if (!prev) {
            toTranslateMap.set(normKey, {
              text: dm.content,
              time: dm.time,
              isHighLike: true,
              likes: Number(dm.likes) || 0
            });
          } else {
            prev.isHighLike = true;
            prev.likes = Math.max(prev.likes || 0, Number(dm.likes) || 0);
          }
        }
      }

      // Phase B: Select top normal danmakus per bucket (prioritizing high likes, then weight, then readable length)
      for (const [bKey, list] of buckets.entries()) {
        const maxPerBucket = Math.floor((bKey + 1) * allowance) - Math.floor(bKey * allowance);
        list.sort((a, b) => {
          const likeA = Number(a.likes) || 0;
          const likeB = Number(b.likes) || 0;
          if (likeA !== likeB && (likeA >= 2 || likeB >= 2)) return likeB - likeA;
          if (b.weight !== a.weight) return b.weight - a.weight;
          const scoreA = a.content.length >= 4 && a.content.length <= 26 ? 1 : 0;
          const scoreB = b.content.length >= 4 && b.content.length <= 26 ? 1 : 0;
          return scoreB - scoreA;
        });

        const seenInBucket = new Set(highLikeKeysByBucket.get(bKey) || []);
        let picked = 0;
        for (const dm of list) {
          if (picked >= maxPerBucket) break;
          const normKey = normalizeDanmakuKey(dm.content);
          if (!normKey || seenInBucket.has(normKey)) continue;
          seenInBucket.add(normKey);
          picked++;

          selectedEvents.push(dm);
          if (!this.getTranslation(dm.content) && !toTranslateMap.has(normKey)) {
            toTranslateMap.set(normKey, {
              text: dm.content,
              time: dm.time,
              isHighLike: false,
              likes: Number(dm.likes) || 0
            });
          }
        }
      }

      // Also include high-weight static-dict events (max 1 per 3s) in the floating panel
      const staticBuckets = new Set();
      for (const dm of danmakus) {
        if (!dm.isHighLike && this.getTranslation(dm.content) && dm.weight >= minWeight) {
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

    mount(hostEl, settings, videoMeta = null) {
      const wasEnabled = this.enabled;
      const prevMode = this.displayMode;
      if (this.lastSettings && this.lastSettings.targetLanguage !== settings?.targetLanguage && !this.refreshNodes) {
        this.clearTranslations();
      }
      if (this.lastSettings !== settings || this.videoMeta !== videoMeta || this.refreshNodes) {
        this.glossary = buildGlossaryIndex(settings || {}, videoMeta);
        this.videoMeta = videoMeta;
      }
      this.hostEl = hostEl;
      this.lastSettings = settings;
      this.enabled = Boolean(settings?.danmakuEnabled);
      this.displayMode = settings?.danmakuDisplayMode || 'both';

      if (this.hostEl && (!this.panelEl || !this.hostEl.contains(this.panelEl))) {
        this.panelEl?.remove();
        this.panelEl = document.createElement('div');
        this.panelEl.className = 'bq-dm-panel';
        this.hostEl.appendChild(this.panelEl);
        this.refreshNodes = true;
      }

      this.syncPanelVisibility();
      if (wasEnabled && (!this.enabled || prevMode !== this.displayMode)) {
        this.stripInlineDecorations();
        this.clearPanelFeed();
        this.refreshNodes = true;
      }
      if (this.enabled) {
        this.startDomObserver();
      } else {
        this.stopDomObserver();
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
      if (
        node.classList.contains('bili-danmaku-x-dm') ||
        node.classList.contains('bili-dm') ||
        node.classList.contains('b-danmaku')
      ) {
        return true;
      }
      if (node.classList.contains('bili-danmaku-x-high')) {
        return !(node.parentElement && typeof node.parentElement.closest === 'function' && node.parentElement.closest('.bili-danmaku-x-dm'));
      }
      return false;
    }

    decorateSingleNode(node) {
      if (!this.enabled) return;
      if (!this.isDanmakuNode(node)) return;

      const wantInline = this.displayMode === 'inline' || this.displayMode === 'both';
      const wantPanel = this.displayMode === 'panel' || this.displayMode === 'both';

      // For modern bpx-player pooled nodes, clean up when hidden/recycled
      const isModernPoolNode =
        node.classList.contains('bili-danmaku-x-dm') || node.classList.contains('bili-danmaku-x-high');
      const visible = !isModernPoolNode || node.classList.contains('bili-danmaku-x-show');
      const origText = visible ? extractCleanDanmakuText(node) : '';
      const existingSpan = node.querySelector('.bq-dm-inline-trans');
      if (!origText) {
        existingSpan?.remove();
        delete node.dataset.bqDmOrig;
        delete node.dataset.bqPanelPushed;
        return;
      }

      this.domSyncActive = true;
      this.lastDomSyncMs = Date.now();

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
        trans = lookupGlossaryExact(origText, this.glossary);
        if (trans) this.setTranslation(origText, trans);
      }

      if (!trans) {
        if (existingSpan) existingSpan.remove();
        delete node.dataset.bqDmOrig;
        delete node.dataset.bqPanelPushed;
        // Live insurance: if a thumbs-up high-like danmaku appears on screen without a translation yet,
        // request an immediate deduplicated micro-batch rescue so it pops in while still visible (~4-5s)!
        if (
          typeof this.onMissingHighLike === 'function' &&
          isHighLikeDomNode(node) &&
          !isSkippableSymbolOnly(origText, 120)
        ) {
          const normKey = normalizeDanmakuKey(origText);
          if (normKey && !this.rescuedHighLikeKeys.has(normKey)) {
            this.rescuedHighLikeKeys.add(normKey);
            this.onMissingHighLike(origText, this.lastPanelTime >= 0 ? this.lastPanelTime : 0);
          }
        }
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

      if (node.dataset.bqDmOrig === origText && existingSpan?.textContent === ' · ' + trans) return;

      node.dataset.bqDmOrig = origText;
      if (existingSpan) {
        existingSpan.textContent = ` · ${trans}`;
      } else {
        const span = document.createElement('span');
        span.className = 'bq-dm-inline-trans';
        span.textContent = ` · ${trans}`;
        // For high-like danmaku, insert right after .bili-danmaku-x-high-text so reverse-layout icons stay intact
        const highTextEl = node.querySelector('.bili-danmaku-x-high-text');
        if (highTextEl && typeof highTextEl.insertAdjacentElement === 'function') {
          highTextEl.insertAdjacentElement('afterend', span);
        } else {
          node.appendChild(span);
        }
      }
    }

    decorateExistingDomDanmakus() {
      if (!this.enabled) return;
      const wrap = this.findDanmakuWrap();
      if (!wrap) return;
      const nodes = wrap.querySelectorAll(DM_NODE_SELECTOR);
      nodes.forEach((n) => this.decorateSingleNode(n));
    }

    stripInlineDecorations() {
      document.querySelectorAll?.('.bq-dm-inline-trans').forEach(el => el.remove());
      document.querySelectorAll?.('[data-bq-dm-orig], [data-bq-panel-pushed]').forEach(node => {
        delete node.dataset.bqDmOrig;
        delete node.dataset.bqPanelPushed;
      });
    }

    startDomObserver() {
      const wrap = this.findDanmakuWrap();
      if (this.observer && this.observedContainer === wrap) {
        if (this.refreshNodes) this.decorateExistingDomDanmakus();
        this.refreshNodes = false;
        return;
      }

      this.stopDomObserver();
      if (!wrap) return;
      this.observedContainer = wrap;
      this.observer = new MutationObserver((mutations) => {
        if (!this.enabled) return;
        // A pooled node may be shown, populated and styled in the same frame.
        const changed = new Set();
        for (const m of mutations) {
          const target = m.type === 'characterData' ? m.target.parentElement : m.target;
          if (!target || target.closest('.bq-dm-inline-trans')) continue;
          if (m.type === 'childList') {
            const nodes = [...m.addedNodes, ...m.removedNodes];
            if (nodes.every(n => n.classList?.contains('bq-dm-inline-trans'))) continue;
            for (const added of m.addedNodes) {
              if (added.nodeType !== 1) continue;
              if (this.isDanmakuNode(added)) changed.add(added);
              else added.querySelectorAll(DM_NODE_SELECTOR).forEach(n => changed.add(n));
            }
          }
          // A nested high-like label belongs to the outer pooled danmaku.
          const dm = target.closest('.bili-danmaku-x-dm') || target.closest(DM_NODE_SELECTOR);
          if (dm) changed.add(dm);
        }
        for (const node of changed) {
          if (wrap.contains(node)) this.decorateSingleNode(node);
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
      this.refreshNodes = false;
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
      if (!this.observer || !this.observedContainer?.isConnected) this.startDomObserver();

      if (this.displayMode !== 'panel' && this.displayMode !== 'both') return;
      if (!this.panelEl) return;

      // Clean reset on seek (backward or forward jump > 2s)
      const jumped =
        this.lastPanelTime < 0 ||
        currentTime < this.lastPanelTime - 0.8 ||
        currentTime > this.lastPanelTime + 2.5;

      if (jumped) {
        if (this.lastPanelTime >= 0) this.clearPanelFeed();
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
    parseStaticDictText,
    normalizeDanmakuKey,
    extractCleanDanmakuText,
    isHighLikeDomNode
  };
})(window);
