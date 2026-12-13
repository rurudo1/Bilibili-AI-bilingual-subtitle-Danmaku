(function () {
  'use strict';

  if (window.__BILIQWEN_BRIDGE_INSTALLED__) return;
  window.__BILIQWEN_BRIDGE_INSTALLED__ = true;

  const state = {
    playInfoByCid: new Map(), // cid -> playurl json
    playCidByBvid: new Map(), // explicit bvid (from playurl query param only) -> cid
    viewMetaByBvid: new Map(), // bvid -> { bvid, aid, cid, pages, title, desc, owner, duration }
    viewMetaByAid: new Map(), // aid -> { bvid, aid, cid, pages, title, desc, owner, duration }
    officialSubtitleByCid: new Map(), // cid -> { cid, aid, bvid, hasSubs, tracks }
    subtitleUrlOwnerCid: new Map(), // subtitle pathname -> first seen owner cid (prevents cross-cid reuse!)
    capturedSubtitleBodies: new Map(), // urlWithoutQuery -> body[]
    danmakuSegs: new Map(), // `${cid}:${segIdx}` -> Map<chunkKey, { base64, ps, pe, pullMode, isPartial }>
    lastNormalizedRoute: ''
  };

  function stripQuery(urlStr) {
    try {
      const u = new URL(urlStr, window.location.origin);
      return `${u.origin}${u.pathname}`;
    } catch {
      return String(urlStr || '').split('?')[0];
    }
  }

  function extractAidFromUrl() {
    const m = window.location.pathname.match(/\/video\/av(\d+)/i);
    if (m) return Number(m[1]) || 0;
    const oid = Number(getUrlParam('oid')) || Number(getUrlParam('aid')) || 0;
    return oid > 0 ? oid : 0;
  }

  function getNormalizedRoute() {
    const bvid = extractBvidFromUrl();
    const aid = extractAidFromUrl();
    const p = Math.max(1, Number(getUrlParam('p')) || 1);
    const qCid = Number(getUrlParam('cid')) || 0;
    const base = bvid
      ? bvid.toLowerCase()
      : aid
        ? `av${aid}`
        : window.location.pathname.toLowerCase();
    return `${base}::p=${p}${qCid ? `::c=${qCid}` : ''}`;
  }

  function notifyUrlChanged() {
    const nextRoute = getNormalizedRoute();
    if (nextRoute === state.lastNormalizedRoute) return;
    state.lastNormalizedRoute = nextRoute;
    postToContent('SPA_URL_CHANGED', {
      url: window.location.href,
      bvid: extractBvidFromUrl(),
      aid: extractAidFromUrl(),
      p: Math.max(1, Number(getUrlParam('p')) || 1)
    });
  }

  // Hook SPA history navigation so switching videos clears old subtitles immediately
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  history.pushState = function (...args) {
    const ret = origPushState.apply(this, args);
    notifyUrlChanged();
    return ret;
  };
  history.replaceState = function (...args) {
    const ret = origReplaceState.apply(this, args);
    notifyUrlChanged();
    return ret;
  };
  window.addEventListener('popstate', () => notifyUrlChanged());
  window.addEventListener('hashchange', () => notifyUrlChanged());
  if (window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener('navigatesuccess', () => notifyUrlChanged());
  }
  state.lastNormalizedRoute = getNormalizedRoute();

  function uint8ToBase64(bytes) {
    const chunkSize = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(bin);
  }

  function handleCapturedDanmakuSeg(urlStr, arrayBuffer) {
    if (!urlStr || !arrayBuffer || !arrayBuffer.byteLength) return;
    try {
      const parsedUrl = new URL(urlStr, window.location.origin);
      const oid = Number(parsedUrl.searchParams.get('oid')) || 0;
      const segIdx = Number(parsedUrl.searchParams.get('segment_index')) || 1;
      if (!oid) return;
      const rawPs = parsedUrl.searchParams.get('ps');
      const rawPe = parsedUrl.searchParams.get('pe');
      const ps = rawPs !== null ? Number(rawPs) : 0;
      const pe = rawPe !== null ? Number(rawPe) : 0;
      const pullMode = Number(parsedUrl.searchParams.get('pull_mode')) || 0;
      const isPartial = Boolean(Number.isFinite(ps) && Number.isFinite(pe) && pe > 0 && pe > ps);
      const chunkKey = isPartial ? `${ps}:${pe}` : 'full';
      const b64 = uint8ToBase64(new Uint8Array(arrayBuffer));
      const segKey = `${oid}:${segIdx}`;
      let chunkMap = state.danmakuSegs.get(segKey);
      if (!chunkMap) {
        chunkMap = new Map();
        state.danmakuSegs.set(segKey, chunkMap);
        // Bound in-memory cache to last 24 segment keys across SPA navigations
        if (state.danmakuSegs.size > 24) {
          const oldestKey = state.danmakuSegs.keys().next().value;
          if (oldestKey !== undefined) state.danmakuSegs.delete(oldestKey);
        }
      }
      const chunk = {
        base64: b64,
        ps: isPartial ? ps : 0,
        pe: isPartial ? pe : 0,
        pullMode,
        isPartial
      };
      chunkMap.set(chunkKey, chunk);
      postToContent('DANMAKU_SEG_CAPTURED', {
        cid: oid,
        segmentIndex: segIdx,
        base64: b64,
        ps: chunk.ps,
        pe: chunk.pe,
        pullMode: chunk.pullMode,
        isPartial: chunk.isPartial
      });
    } catch {
      // Ignore
    }
  }

  function postToContent(type, payload) {
    window.postMessage({ source: 'biliqwen-page-bridge', type, payload }, '*');
  }

  function extractAudioStreams(playInfo) {
    const data = (playInfo && (playInfo.data || playInfo.result || playInfo)) || null;
    if (!data) return { audioStreams: [], durlFallback: null, duration: 0 };

    const dash = data.dash || (data.video_info && data.video_info.dash) || null;
    const duration =
      Number(dash && dash.duration) ||
      Math.round((Number(data.timelength) || 0) / 1000) ||
      0;

    if (dash && Array.isArray(dash.audio) && dash.audio.length > 0) {
      const streams = dash.audio
        .map((a) => {
          const urls = [];
          if (a.baseUrl) urls.push(a.baseUrl);
          if (a.base_url && !urls.includes(a.base_url)) urls.push(a.base_url);
          const backups = a.backupUrl || a.backup_url || [];
          if (Array.isArray(backups)) {
            for (const u of backups) {
              if (u && !urls.includes(u)) urls.push(u);
            }
          }
          const segBase = a.SegmentBase || a.segment_base || {};
          return {
            id: Number(a.id) || 0,
            bandwidth: Number(a.bandwidth) || 0,
            codecs: a.codecs || '',
            mimeType: a.mimeType || a.mime_type || 'audio/mp4',
            urls,
            initialization: segBase.Initialization || segBase.initialization || '',
            indexRange: segBase.indexRange || segBase.index_range || ''
          };
        })
        .filter((s) => s.urls.length > 0)
        // Prefer lowest bandwidth AAC (fast to download, plenty for 16kHz ASR)
        .sort((a, b) => a.bandwidth - b.bandwidth);

      return { audioStreams: streams, durlFallback: null, duration };
    }

    const durl = data.durl || (data.video_info && data.video_info.durl);
    if (Array.isArray(durl) && durl.length > 0 && durl[0].url) {
      return {
        audioStreams: [],
        durlFallback: durl[0].url,
        duration
      };
    }

    return { audioStreams: [], durlFallback: null, duration };
  }

  function getUrlParam(name) {
    try {
      return new URLSearchParams(window.location.search).get(name);
    } catch {
      return null;
    }
  }

  function extractBvidFromUrl() {
    const m = window.location.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
    if (m) return m[1];
    const qBv = getUrlParam('bvid');
    if (qBv && /^BV[a-zA-Z0-9]+$/i.test(qBv)) return qBv;
    const ep = window.location.pathname.match(/\/bangumi\/play\/(ep\d+|ss\d+)/i);
    if (ep) return ep[1];
    return '';
  }

  function collectSnapshot() {
    const urlBvid = extractBvidFromUrl();
    const urlAid = extractAidFromUrl();
    const pNum = Math.max(1, Number(getUrlParam('p')) || 1);

    const initState = window.__INITIAL_STATE__ || {};
    const initVideoData = initState.videoData || {};
    const initEpInfo = initState.epInfo || {};
    const initBvid = initVideoData.bvid || initState.bvid || initEpInfo.bvid || '';
    const initAid = Number(initVideoData.aid || initState.aid || initEpInfo.aid || 0);

    // CRITICAL: In Bilibili SPA navigation, window.__INITIAL_STATE__ & window.__playinfo__
    // stay stuck on the FIRST SSR-loaded video! Only trust them when bvid AND aid match the live URL.
    const bvidMatchesInit = !urlBvid || (initBvid && initBvid.toLowerCase() === urlBvid.toLowerCase());
    const aidMatchesInit = !urlAid || (initAid && initAid === urlAid);
    const initMatchesUrl = bvidMatchesInit && aidMatchesInit;
    const spaView =
      (urlBvid ? state.viewMetaByBvid.get(urlBvid.toLowerCase()) : null) ||
      (urlAid ? state.viewMetaByAid.get(urlAid) : null) ||
      null;

    const bvid = (spaView && spaView.bvid) || urlBvid || (initMatchesUrl ? initBvid : '') || '';
    const videoData = spaView || (initMatchesUrl ? initVideoData : {});
    const epInfo = initMatchesUrl ? initEpInfo : {};

    let cid = 0;
    if (Array.isArray(videoData.pages) && videoData.pages.length > 0) {
      const pageObj = videoData.pages[pNum - 1] || videoData.pages[0];
      if (pageObj && pageObj.cid) cid = Number(pageObj.cid);
    }
    if (!cid && videoData.cid) cid = Number(videoData.cid);
    if (!cid && initMatchesUrl) cid = Number(initState.cid) || Number(epInfo.cid) || 0;
    // Only use playurl cid if the playurl request EXPLICITLY carried this exact bvid (ignores sidebar hover previews!)
    if (!cid && urlBvid && state.playCidByBvid.has(urlBvid.toLowerCase())) {
      cid = Number(state.playCidByBvid.get(urlBvid.toLowerCase()));
    }

    let playSource = null;
    if (cid && state.playInfoByCid.has(cid)) {
      playSource = state.playInfoByCid.get(cid);
    } else if (initMatchesUrl && pNum === (Number(initState.p) || 1) && window.__playinfo__) {
      playSource = window.__playinfo__;
    }

    const media = extractAudioStreams(playSource);
    const duration =
      media.duration ||
      Number(videoData.duration) ||
      Math.round((Number(epInfo.duration) || 0) / 1000) ||
      0;

    const owner =
      (videoData.owner && videoData.owner.name) ||
      (typeof videoData.owner === 'string' ? videoData.owner : '') ||
      (initMatchesUrl && initState.upData && initState.upData.name) ||
      '';

    const title =
      videoData.title ||
      epInfo.share_copy ||
      epInfo.long_title ||
      document.title.replace(/_哔哩哔哩_bilibili$/i, '').trim();

    const desc = videoData.desc || '';

    const aid = Number(videoData.aid || (initMatchesUrl ? initState.aid || epInfo.aid : 0) || 0);

    // Strictly verify cid + aid + bvid before attaching official subtitles (zero cross-video leak!)
    let hasOfficialSubtitles = null;
    let officialSubtitles = [];
    if (cid && state.officialSubtitleByCid.has(cid)) {
      const entry = state.officialSubtitleByCid.get(cid);
      const bvidOk = !entry.bvid || !bvid || entry.bvid.toLowerCase() === bvid.toLowerCase();
      const aidOk = !entry.aid || !aid || Number(entry.aid) === aid;
      if (bvidOk && aidOk) {
        hasOfficialSubtitles = entry.hasSubs;
        officialSubtitles = entry.tracks;
      }
    }

    return {
      url: window.location.href,
      bvid,
      aid,
      cid,
      p: pNum,
      title,
      desc,
      owner,
      duration,
      audioStreams: media.audioStreams,
      durlFallback: media.durlFallback,
      hasOfficialSubtitles,
      officialSubtitles
    };
  }

  function isSubtitleUrlValidForVideo(subtitleUrl, aid, cid) {
    const urlStr = String(subtitleUrl || '');
    if (!urlStr) return false;
    // 1. Bilibili AI subtitle URLs embed `<aid><cid><md5>` right after `/bfs/ai_subtitle/prod/`!
    const m = urlStr.match(/\/bfs\/ai_subtitle\/prod\/(\d+)/i);
    if (m) {
      const digits = m[1];
      if (aid && !digits.startsWith(String(aid))) {
        return false;
      }
      if (cid && !digits.includes(String(cid))) {
        return false;
      }
    }
    // 2. Two distinct videos (different cids) can never legitimately share the exact same subtitle file path!
    if (cid) {
      const pathKey = stripQuery(urlStr);
      const prevOwnerCid = state.subtitleUrlOwnerCid.get(pathKey);
      if (prevOwnerCid && prevOwnerCid !== Number(cid)) {
        return false;
      }
    }
    return true;
  }

  function handleCapturedUrl(urlStr, json) {
    if (!urlStr || !json) return;
    if (urlStr.includes('/x/web-interface/wbi/view/detail') || urlStr.includes('/x/web-interface/view')) {
      try {
        const v = (json.data && (json.data.View || json.data)) || null;
        if (v && (v.bvid || v.aid)) {
          const metaObj = {
            bvid: v.bvid || '',
            aid: Number(v.aid) || 0,
            cid: Number(v.cid) || 0,
            pages: Array.isArray(v.pages) ? v.pages : [],
            title: v.title || '',
            desc: v.desc || '',
            owner: (v.owner && v.owner.name) || '',
            duration: Number(v.duration) || 0
          };
          if (metaObj.bvid) state.viewMetaByBvid.set(String(metaObj.bvid).toLowerCase(), metaObj);
          if (metaObj.aid) state.viewMetaByAid.set(metaObj.aid, metaObj);
          const urlBvid = extractBvidFromUrl();
          const urlAid = extractAidFromUrl();
          const matchesUrl =
            (urlBvid && metaObj.bvid && urlBvid.toLowerCase() === String(metaObj.bvid).toLowerCase()) ||
            (urlAid && metaObj.aid && urlAid === metaObj.aid) ||
            (!urlBvid && !urlAid);
          if (matchesUrl) {
            postToContent('PLAYURL_UPDATED', collectSnapshot());
          }
        }
      } catch {
        // Ignore
      }
    } else if (
      urlStr.includes('/x/player/wbi/playurl') ||
      urlStr.includes('/x/player/playurl') ||
      urlStr.includes('/pgc/player/web/v2/playurl')
    ) {
      try {
        const parsedUrl = new URL(urlStr, window.location.origin);
        const reqCid = Number(parsedUrl.searchParams.get('cid')) || 0;
        // Read explicit bvid query param ONLY (never stamp current page URL bvid onto sidebar hover previews!)
        const explicitBvid = (parsedUrl.searchParams.get('bvid') || '').trim();
        const media = extractAudioStreams(json);
        if (media.audioStreams.length > 0 || media.durlFallback) {
          if (reqCid) {
            state.playInfoByCid.set(reqCid, json);
            if (explicitBvid) {
              state.playCidByBvid.set(explicitBvid.toLowerCase(), reqCid);
            }
          }
          const snap = collectSnapshot();
          // Only notify content script if this playurl actually belongs to the current main video
          if (snap.cid && reqCid && Number(snap.cid) === reqCid) {
            postToContent('PLAYURL_UPDATED', snap);
          }
        }
      } catch {
        // Ignore URL parse errors
      }
    } else if (urlStr.includes('/x/player/wbi/v2')) {
      try {
        if (!json || Number(json.code) !== 0 || !json.data) return;
        const parsedUrl = new URL(urlStr, window.location.origin);
        const reqCid = Number(parsedUrl.searchParams.get('cid')) || 0;
        const reqAid = Number(parsedUrl.searchParams.get('aid')) || 0;
        const reqBvid = (parsedUrl.searchParams.get('bvid') || '').trim();
        const respCid = Number(json.data.cid) || 0;
        const respAid = Number(json.data.aid) || 0;
        const respBvid = String(json.data.bvid || '').trim();

        // Reject mismatched request vs response (Bilibili edge-case when SPA navigates mid-flight!)
        if (reqCid && respCid && reqCid !== respCid) return;
        if (reqAid && respAid && reqAid !== respAid) return;
        if (reqBvid && respBvid && reqBvid.toLowerCase() !== respBvid.toLowerCase()) return;

        const finalCid = respCid || reqCid;
        const finalAid = respAid || reqAid;
        const finalBvid = respBvid || reqBvid;
        if (!finalCid) return;

        const subs = json.data.subtitle && json.data.subtitle.subtitles;
        const normalizedSubs = Array.isArray(subs)
          ? subs
              .filter((s) => {
                if (!s || !s.subtitle_url) return false;
                if (!isSubtitleUrlValidForVideo(s.subtitle_url, finalAid, finalCid)) {
                  console.log('[BiliQwen] 拦截到跨视频串台字幕URL，已丢弃:', {
                    finalAid,
                    finalCid,
                    subtitle_url: s.subtitle_url
                  });
                  return false;
                }
                // Skip unfinished / disabled AI subtitle stubs (ai_status !== 2)
                const isAi =
                  Number(s.ai_type) === 1 ||
                  String(s.lan || '').toLowerCase().startsWith('ai-') ||
                  String(s.lan_doc || '').includes('自动生成');
                if (isAi && s.ai_status !== undefined && Number(s.ai_status) !== 2) {
                  return false;
                }
                return true;
              })
              .map((s) => ({
                id: s.id_str || String(s.id || ''),
                lan: String(s.lan || ''),
                lan_doc: String(s.lan_doc || s.lan || ''),
                subtitle_url: String(s.subtitle_url).startsWith('//')
                  ? `https:${s.subtitle_url}`
                  : String(s.subtitle_url),
                isAi:
                  Number(s.ai_type) === 1 ||
                  String(s.lan || '').toLowerCase().startsWith('ai-') ||
                  String(s.lan_doc || '').includes('自动生成')
              }))
          : [];
        const hasSubs = normalizedSubs.length > 0;
        for (const tr of normalizedSubs) {
          const pathKey = stripQuery(tr.subtitle_url);
          if (!state.subtitleUrlOwnerCid.has(pathKey)) {
            state.subtitleUrlOwnerCid.set(pathKey, finalCid);
          }
        }
        state.officialSubtitleByCid.set(finalCid, {
          cid: finalCid,
          aid: finalAid,
          bvid: finalBvid,
          hasSubs,
          tracks: normalizedSubs
        });

        const snap = collectSnapshot();
        const cidMatch = snap.cid && Number(snap.cid) === finalCid;
        const aidMatch = !snap.aid || !finalAid || Number(snap.aid) === finalAid;
        const bvidMatch = !snap.bvid || !finalBvid || snap.bvid.toLowerCase() === finalBvid.toLowerCase();
        if (cidMatch && aidMatch && bvidMatch) {
          postToContent('OFFICIAL_SUBTITLE_STATUS', {
            cid: finalCid,
            aid: finalAid,
            bvid: finalBvid,
            hasOfficialSubtitles: hasSubs,
            officialSubtitles: normalizedSubs
          });
        }
      } catch {
        // Ignore
      }
    } else if (urlStr.includes('hdslb.com/bfs/') && urlStr.includes('subtitle')) {
      if (json && Array.isArray(json.body) && json.body.length > 0) {
        state.capturedSubtitleBodies.set(stripQuery(urlStr), json.body);
      }
    }
  }

  // Passive read-only hook for window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const req = args[0];
      const urlStr = typeof req === 'string' ? req : req && req.url ? req.url : '';
      const promise = origFetch.apply(this, args);
      if (
        urlStr &&
        (urlStr.includes('/x/web-interface/wbi/view/detail') ||
          urlStr.includes('/x/web-interface/view') ||
          urlStr.includes('/player/wbi/playurl') ||
          urlStr.includes('/player/playurl') ||
          urlStr.includes('/pgc/player/web/v2/playurl') ||
          urlStr.includes('/player/wbi/v2') ||
          urlStr.includes('/player/v2') ||
          (urlStr.includes('hdslb.com/bfs/') && urlStr.includes('subtitle')))
      ) {
        promise
          .then((resp) => {
            if (!resp || !resp.ok) return;
            return resp
              .clone()
              .json()
              .then((json) => handleCapturedUrl(urlStr, json))
              .catch(() => {});
          })
          .catch(() => {});
      } else if (urlStr && /\/x\/v2\/dm\/(wbi\/)?web\/seg\.so/.test(urlStr)) {
        promise
          .then((resp) => {
            if (!resp || !resp.ok) return;
            return resp
              .clone()
              .arrayBuffer()
              .then((buf) => handleCapturedDanmakuSeg(urlStr, buf))
              .catch(() => {});
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // Passive read-only hook for XMLHttpRequest
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__biliqwenUrl = typeof url === 'string' ? url : String(url || '');
    return origXhrOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const urlStr = this.__biliqwenUrl || '';
    if (
      urlStr &&
      (urlStr.includes('/x/web-interface/wbi/view/detail') ||
        urlStr.includes('/x/web-interface/view') ||
        urlStr.includes('/player/wbi/playurl') ||
        urlStr.includes('/player/playurl') ||
        urlStr.includes('/pgc/player/web/v2/playurl') ||
        urlStr.includes('/player/wbi/v2') ||
        urlStr.includes('/player/v2') ||
        (urlStr.includes('hdslb.com/bfs/') && urlStr.includes('subtitle')))
    ) {
      this.addEventListener(
        'load',
        function () {
          try {
            if (this.status >= 200 && this.status < 300) {
              const effectiveUrl = this.responseURL || urlStr;
              const text = this.responseType === '' || this.responseType === 'text' ? this.responseText : null;
              if (text) {
                handleCapturedUrl(effectiveUrl, JSON.parse(text));
              } else if (this.responseType === 'json' && this.response) {
                handleCapturedUrl(effectiveUrl, this.response);
              }
            }
          } catch {
            // Ignore
          }
        },
        { once: true }
      );
    } else if (urlStr && /\/x\/v2\/dm\/(wbi\/)?web\/seg\.so/.test(urlStr)) {
      this.addEventListener('load', function () {
        try {
          if (this.status >= 200 && this.status < 300 && this.response instanceof ArrayBuffer) {
            handleCapturedDanmakuSeg(urlStr, this.response);
          }
        } catch {
          // Ignore
        }
      });
    }
    return origXhrSend.apply(this, args);
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'biliqwen-content') {
      return;
    }
    if (event.data.type === 'REQUEST_PAGE_INFO') {
      postToContent('PAGE_INFO_RESPONSE', {
        requestId: event.data.requestId,
        snapshot: collectSnapshot()
      });
    } else if (event.data.type === 'REGISTER_VIEW_META' && event.data.meta && (event.data.meta.bvid || event.data.meta.aid)) {
      if (event.data.meta.bvid) {
        state.viewMetaByBvid.set(String(event.data.meta.bvid).toLowerCase(), event.data.meta);
      }
      if (event.data.meta.aid) {
        state.viewMetaByAid.set(Number(event.data.meta.aid), event.data.meta);
      }
    } else if (event.data.type === 'REQUEST_DANMAKU_SEG') {
      const key = `${event.data.cid}:${event.data.segmentIndex}`;
      const chunkMap = state.danmakuSegs.get(key);
      const chunks = chunkMap ? Array.from(chunkMap.values()) : [];
      postToContent('DANMAKU_SEG_RESPONSE', {
        requestId: event.data.requestId,
        chunks,
        base64: chunks.length ? chunks[chunks.length - 1].base64 : null
      });
    } else if (event.data.type === 'REQUEST_SUBTITLE_BODY') {
      const urlStr = event.data.url || '';
      const cachedBody = state.capturedSubtitleBodies.get(stripQuery(urlStr)) || null;
      if (cachedBody) {
        postToContent('SUBTITLE_BODY_RESPONSE', {
          requestId: event.data.requestId,
          body: cachedBody
        });
      } else {
        origFetch(urlStr, { method: 'GET', credentials: 'omit' })
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => {
            const body = j && Array.isArray(j.body) ? j.body : null;
            if (body) state.capturedSubtitleBodies.set(stripQuery(urlStr), body);
            postToContent('SUBTITLE_BODY_RESPONSE', {
              requestId: event.data.requestId,
              body
            });
          })
          .catch(() => {
            postToContent('SUBTITLE_BODY_RESPONSE', {
              requestId: event.data.requestId,
              body: null
            });
          });
      }
    }
  });
})();
