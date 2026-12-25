(function () {
  'use strict';

  if (window.__BILIQWEN_BRIDGE_INSTALLED__) return;
  window.__BILIQWEN_BRIDGE_INSTALLED__ = true;

  const state = {
    playInfoByCid: new Map(), // cid -> { json, bvid, aid, epId }
    playByEpisode: new Map(), // explicit ep_id -> { cid, aid, bvid }
    routePlayback: null, // fallback only for a request made on this exact route
    viewMetaByBvid: new Map(), // bvid -> { bvid, aid, cid, pages, title, desc, owner, duration, tags }
    viewMetaByAid: new Map(), // aid -> { bvid, aid, cid, pages, title, desc, owner, duration, tags }
    tagsByBvid: new Map(), // bvid -> string[]
    tagsByAid: new Map(), // aid -> string[]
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
    const bangumi = window.location.pathname.match(/\/(bangumi\/play\/(ep|ss)\d+)/i);
    if (bangumi) {
      const epId = bangumi[2].toLowerCase() === 'ss' && Number(getUrlParam('ep_id') || getUrlParam('epid'));
      return `${bangumi[1].toLowerCase()}${epId ? `::ep=${epId}` : ''}::p=${p}${qCid ? `::c=${qCid}` : ''}`;
    }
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
    state.routePlayback = null;
    postToContent('SPA_URL_CHANGED', {
      url: stripQuery(window.location.href),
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
  const initialRoute = getNormalizedRoute();
  state.lastNormalizedRoute = initialRoute;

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
    return '';
  }

  function matchesVideo(video, bvid, aid) {
    return video && (!bvid || String(video.bvid || '').toLowerCase() === bvid.toLowerCase()) &&
      (!aid || Number(video.aid) === aid);
  }

  function normalizeTagList(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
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

  function rememberTags(bvid, aid, rawTags) {
    const tags = normalizeTagList(rawTags);
    if (!tags.length) return tags;
    const bvKey = bvid ? String(bvid).toLowerCase() : '';
    const aidNum = Number(aid) || 0;
    if (bvKey) {
      state.tagsByBvid.set(bvKey, tags);
      const existing = state.viewMetaByBvid.get(bvKey);
      if (existing) existing.tags = tags;
    }
    if (aidNum) {
      state.tagsByAid.set(aidNum, tags);
      const existing = state.viewMetaByAid.get(aidNum);
      if (existing) existing.tags = tags;
    }
    return tags;
  }

  function lookupSavedTags(bvid, aid) {
    const bvKey = bvid ? String(bvid).toLowerCase() : '';
    const aidNum = Number(aid) || 0;
    const found = (bvKey && state.tagsByBvid.get(bvKey)) || (aidNum && state.tagsByAid.get(aidNum));
    return Array.isArray(found) ? found : [];
  }

  function extractDomTagsForTitle(expectedTitle) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
    try {
      // Guard against SPA transition lag: only read DOM tags if the visible page title matches this video.
      const titleEl =
        typeof document.querySelector === 'function' &&
        document.querySelector('h1.video-title, .video-info-title-inner h1, .video-title');
      const domTitle = titleEl ? String(titleEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
      const wantTitle = String(expectedTitle || '').replace(/\s+/g, ' ').trim();
      if (
        domTitle &&
        wantTitle &&
        domTitle !== wantTitle &&
        !domTitle.includes(wantTitle) &&
        !wantTitle.includes(domTitle)
      ) {
        return [];
      }
      const links = document.querySelectorAll(
        '.video-tag-container .tag-panel .tag.not-btn-tag a.tag-link, .video-tag-container .tag-panel .tag.not-btn-tag .tag-link'
      );
      if (!links || !links.length) return [];
      const raw = [];
      for (const el of links) {
        if (!el || (typeof el.closest === 'function' && el.closest('.show-more-btn'))) continue;
        const txtNode = typeof el.querySelector === 'function' ? el.querySelector('.tag-txt') : null;
        const text = String((txtNode ? txtNode.textContent : el.textContent) || '').trim();
        if (text) raw.push(text);
      }
      return normalizeTagList(raw);
    } catch {
      return [];
    }
  }

  function resolveEpisode(route, init, routeKey, requestedCid) {
    // The series/episode identifier in the path is not a BV ID. During SPA
    // navigation the original epInfo and __playinfo__ can still be present.
    const season = route[1].toLowerCase() === 'ss' ? Number(route[2]) : 0;
    const episode = season ? Number(getUrlParam('ep_id') || getUrlParam('epid')) : Number(route[2]);
    const active = init.epInfo || {};
    const seasonId = Number(active.season_id || active.seasonId || init.mediaInfo?.season_id || init.season_id);
    const sameSeason = !season || (seasonId ? season === seasonId : routeKey === initialRoute);
    const idOf = ep => Number(ep?.ep_id || ep?.epId || ep?.id);
    const valid = ep => ep && ep.cid && (!episode || idOf(ep) === episode) &&
      (!requestedCid || Number(ep.cid) === requestedCid);
    if (sameSeason && valid(active)) return active;
    if (sameSeason && (episode || requestedCid)) {
      for (const list of [init.epList, init.episodes, init.mediaInfo?.episodes]) {
        const match = Array.isArray(list) && list.find(valid);
        if (match) return match;
      }
    }
    // Never promote an unrelated episode's playurl (e.g. next-episode preload).
    const captured = state.playByEpisode.get(episode);
    if (captured && (!season || season === captured.seasonId || (sameSeason && !captured.seasonId)) &&
        (!requestedCid || requestedCid === captured.cid)) return captured;
    return {};
  }

  function resolvePart(video, init, routeKey, requestedCid, part) {
    const pages = Array.isArray(video.pages) ? video.pages : [];
    const explicitPage = Boolean(getUrlParam('p'));
    const play = state.routePlayback?.routeKey === routeKey ? state.routePlayback : null;
    if (pages.length) {
      // A list can supply cid without p. Only accept a CID in this video's
      // pages. On conflicting selectors, wait for corroborating playback.
      const index = requestedCid ? pages.findIndex(p => Number(p?.cid) === requestedCid) : part - 1;
      const page = pages[index];
      if (!page || (explicitPage && index !== part - 1 && play?.cid !== requestedCid)) return {};
      return { cid: Number(page.cid), p: index + 1, duration: Number(page.duration) };
    }
    const initPart = Number(init?.p) || 1;
    const knownCid = Number(video.cid || init?.cid) || 0;
    if (requestedCid) {
      if (requestedCid === knownCid && (!explicitPage || part === initPart)) return { cid: knownCid };
      return play?.cid === requestedCid ? play : {};
    }
    return part === initPart && knownCid ? { cid: knownCid } : play || {};
  }

  function collectSnapshot() {
    const routeKey = getNormalizedRoute();
    const requestedCid = Number(getUrlParam('cid')) || 0;
    const pNum = Math.max(1, Number(getUrlParam('p')) || 1);
    const urlBvid = extractBvidFromUrl();
    const urlAid = extractAidFromUrl();
    const bangumi = window.location.pathname.match(/\/bangumi\/play\/(ep|ss)(\d+)/i);
    const init = window.__INITIAL_STATE__ || {};
    const initialVideo = init.videoData || {};
    const initIds = { bvid: initialVideo.bvid || init.bvid, aid: initialVideo.aid || init.aid };
    const matchesInit = !bangumi && matchesVideo(initIds, urlBvid, urlAid) &&
      Boolean(urlBvid || urlAid || routeKey === initialRoute);
    const view = (urlBvid && state.viewMetaByBvid.get(urlBvid.toLowerCase())) ||
      (urlAid && state.viewMetaByAid.get(urlAid));
    const video = !bangumi && matchesVideo(view, urlBvid, urlAid) ? view : matchesInit ? initialVideo : {};
    const ep = bangumi ? resolveEpisode(bangumi, init, routeKey, requestedCid) : null;
    const part = ep || resolvePart(video, matchesInit ? init : null, routeKey, requestedCid, pNum);
    const cid = Number(part.cid) || 0;
    const bvid = String(part.bvid || video.bvid || urlBvid || (matchesInit && init.bvid) || '');
    const aid = Number(part.aid || video.aid || urlAid || (matchesInit && init.aid)) || 0;
    const captured = state.playInfoByCid.get(cid);
    const epId = Number(ep?.ep_id || ep?.epId || ep?.id);
    let playSource = captured && (!captured.epId || !epId || epId === captured.epId) &&
      (!captured.bvid || !bvid || captured.bvid.toLowerCase() === bvid.toLowerCase()) &&
      (!captured.aid || !aid || captured.aid === aid) ? captured.json : null;
    const originalCid = Number(bangumi ? init.epInfo?.cid :
      init.cid || initialVideo.pages?.[Number(init.p) - 1]?.cid || initialVideo.cid);
    if (!playSource && cid && routeKey === initialRoute && (bangumi || matchesInit) &&
        (originalCid ? originalCid === cid : matchesInit && (part.p || pNum) === (Number(init.p) || 1))) {
      playSource = window.__playinfo__;
    }
    const media = extractAudioStreams(playSource);
    const duration = media.duration ||
      (bangumi ? Math.round((Number(ep.duration) || 0) / 1000) : part.duration || Number(video.duration)) || 0;
    const owner = video.owner?.name || (typeof video.owner === 'string' ? video.owner : '') ||
      (matchesInit && init.upData?.name) || '';
    const title = video.title || ep?.share_copy || ep?.long_title ||
      document.title.replace(/_哔哩哔哩_bilibili$/i, '').trim();
    const desc = video.desc || '';

    let tags = [];
    if (bangumi) {
      const season = bangumi[1].toLowerCase() === 'ss' ? Number(bangumi[2]) : 0;
      const activeSeasonId = Number(
        init.epInfo?.season_id || init.epInfo?.seasonId || init.mediaInfo?.season_id || init.season_id
      );
      const sameSeason = !season || (activeSeasonId ? season === activeSeasonId : routeKey === initialRoute);
      if (sameSeason && init.mediaInfo) {
        const bgmRaw = [];
        if (init.mediaInfo.title && init.mediaInfo.title !== title) bgmRaw.push(init.mediaInfo.title);
        if (Array.isArray(init.mediaInfo.styles)) bgmRaw.push(...init.mediaInfo.styles);
        tags = normalizeTagList(bgmRaw);
      }
    } else {
      const videoTags = normalizeTagList(video.tags);
      const savedTags = lookupSavedTags(bvid, aid);
      const initTags = matchesInit ? normalizeTagList(init.tags) : [];
      if (videoTags.length) tags = videoTags;
      else if (savedTags.length) tags = savedTags;
      else if (initTags.length) tags = initTags;
      else tags = extractDomTagsForTitle(title);
    }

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
      url: stripQuery(window.location.href),
      bvid,
      aid,
      cid,
      routeKey,
      p: part.p || pNum,
      title,
      desc,
      owner,
      tags,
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

  function handleCapturedUrl(urlStr, json, routeAtRequest = getNormalizedRoute()) {
    if (!urlStr || !json) return;
    if (urlStr.includes('/x/web-interface/view/detail/tag') || urlStr.includes('/x/tag/archive/tags')) {
      try {
        if (Number(json.code) !== 0 || !Array.isArray(json.data)) return;
        const parsedUrl = new URL(urlStr, window.location.origin);
        const reqBvid = (parsedUrl.searchParams.get('bvid') || '').trim();
        const reqAid = Number(parsedUrl.searchParams.get('aid')) || 0;
        if (!reqBvid && !reqAid) return;
        const tags = rememberTags(reqBvid, reqAid, json.data);
        if (!tags.length) return;
        const urlBvid = extractBvidFromUrl();
        const urlAid = extractAidFromUrl();
        if ((urlBvid || urlAid) && matchesVideo({ bvid: reqBvid, aid: reqAid }, urlBvid, urlAid)) {
          postToContent('PLAYURL_UPDATED', collectSnapshot());
        }
      } catch {
        // Ignore
      }
    } else if (urlStr.includes('/x/web-interface/wbi/view/detail') || urlStr.includes('/x/web-interface/view')) {
      try {
        const v = (json.data && (json.data.View || json.data)) || null;
        if (v && (v.bvid || v.aid)) {
          const rawTags = (json.data && (json.data.Tags || json.data.tags)) || v.tags || null;
          const capturedTags = rememberTags(v.bvid, v.aid, rawTags);
          const preservedTags = capturedTags.length ? capturedTags : lookupSavedTags(v.bvid, v.aid);
          const metaObj = {
            bvid: v.bvid || '',
            aid: Number(v.aid) || 0,
            cid: Number(v.cid) || 0,
            pages: Array.isArray(v.pages) ? v.pages : [],
            title: v.title || '',
            desc: v.desc || '',
            owner: (v.owner && v.owner.name) || '',
            tags: preservedTags,
            duration: Number(v.duration) || 0
          };
          if (metaObj.bvid) state.viewMetaByBvid.set(String(metaObj.bvid).toLowerCase(), metaObj);
          if (metaObj.aid) state.viewMetaByAid.set(metaObj.aid, metaObj);
          const urlBvid = extractBvidFromUrl();
          const urlAid = extractAidFromUrl();
          if ((urlBvid || urlAid) && matchesVideo(metaObj, urlBvid, urlAid)) {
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
        const data = json.data || json.result || {};
        const bvid = String(parsedUrl.searchParams.get('bvid') || data.bvid || '').trim();
        const aid = Number(parsedUrl.searchParams.get('avid') || parsedUrl.searchParams.get('aid') || data.aid) || 0;
        const epId = Number(parsedUrl.searchParams.get('ep_id') || parsedUrl.searchParams.get('epid'));
        if (data.cid && Number(data.cid) !== reqCid) return;
        if (data.ep_id && epId && Number(data.ep_id) !== epId) return;
        if (data.aid && aid && Number(data.aid) !== aid) return;
        if (data.bvid && bvid && String(data.bvid).toLowerCase() !== bvid.toLowerCase()) return;
        const media = extractAudioStreams(json);
        if (media.audioStreams.length > 0 || media.durlFallback) {
          if (reqCid) {
            state.playInfoByCid.set(reqCid, { json, bvid, aid, epId });
            if (epId && parsedUrl.pathname.includes('/pgc/')) {
              const seasonId = Number(parsedUrl.searchParams.get('season_id')) || 0;
              state.playByEpisode.set(epId, { cid: reqCid, bvid, aid, seasonId, epId });
            }
            const liveBvid = extractBvidFromUrl();
            const liveAid = extractAidFromUrl();
            if ((liveBvid || liveAid) && routeAtRequest === getNormalizedRoute() &&
                matchesVideo({ bvid, aid }, liveBvid, liveAid)) {
              state.routePlayback = { routeKey: routeAtRequest, cid: reqCid, bvid, aid };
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
                    subtitle_url: stripQuery(s.subtitle_url)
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
          urlStr.includes('/x/tag/archive/tags') ||
          urlStr.includes('/player/wbi/playurl') ||
          urlStr.includes('/player/playurl') ||
          urlStr.includes('/pgc/player/web/v2/playurl') ||
          urlStr.includes('/player/wbi/v2') ||
          urlStr.includes('/player/v2') ||
          (urlStr.includes('hdslb.com/bfs/') && urlStr.includes('subtitle')))
      ) {
        const routeAtRequest = getNormalizedRoute();
        promise
          .then((resp) => {
            if (!resp || !resp.ok) return;
            return resp
              .clone()
              .json()
              .then((json) => handleCapturedUrl(urlStr, json, routeAtRequest))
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
        urlStr.includes('/x/tag/archive/tags') ||
        urlStr.includes('/player/wbi/playurl') ||
        urlStr.includes('/player/playurl') ||
        urlStr.includes('/pgc/player/web/v2/playurl') ||
        urlStr.includes('/player/wbi/v2') ||
        urlStr.includes('/player/v2') ||
        (urlStr.includes('hdslb.com/bfs/') && urlStr.includes('subtitle')))
    ) {
      const routeAtRequest = getNormalizedRoute();
      this.addEventListener(
        'load',
        function () {
          try {
            if (this.status >= 200 && this.status < 300) {
              const effectiveUrl = this.responseURL || urlStr;
              const text = this.responseType === '' || this.responseType === 'text' ? this.responseText : null;
              if (text) {
                handleCapturedUrl(effectiveUrl, JSON.parse(text), routeAtRequest);
              } else if (this.responseType === 'json' && this.response) {
                handleCapturedUrl(effectiveUrl, this.response, routeAtRequest);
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
      const meta = Object.assign({}, event.data.meta);
      const remembered = rememberTags(meta.bvid, meta.aid, meta.tags);
      meta.tags = remembered.length ? remembered : lookupSavedTags(meta.bvid, meta.aid);
      if (meta.bvid) {
        state.viewMetaByBvid.set(String(meta.bvid).toLowerCase(), meta);
      }
      if (meta.aid) {
        state.viewMetaByAid.set(Number(meta.aid), meta);
      }
    } else if (event.data.type === 'REGISTER_VIDEO_TAGS' && (event.data.bvid || event.data.aid)) {
      rememberTags(event.data.bvid, event.data.aid, event.data.tags);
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
