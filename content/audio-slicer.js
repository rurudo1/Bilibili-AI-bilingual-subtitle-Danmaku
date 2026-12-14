(function (globalScope) {
  'use strict';

  function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function uint8ArrayToBase64(bytes) {
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, sub);
    }
    return btoa(binary);
  }

  function readAscii(bytes, offset, len) {
    let out = '';
    for (let i = 0; i < len; i++) {
      out += String.fromCharCode(bytes[offset + i]);
    }
    return out;
  }

  function readUint64BE(view, offset) {
    const hi = view.getUint32(offset, false);
    const lo = view.getUint32(offset + 4, false);
    return hi * 4294967296 + lo;
  }

  function writeUint64BE(view, offset, value) {
    const hi = Math.floor(value / 4294967296);
    const lo = value >>> 0;
    view.setUint32(offset, hi, false);
    view.setUint32(offset + 4, lo, false);
  }

  function parseRangeStr(rangeStr) {
    const m = String(rangeStr || '').match(/^\s*(\d+)\s*-\s*(\d+)\s*$/);
    if (!m) return null;
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
    return { start, end };
  }

  // Each read must fit in memory, even if the CDN omits Content-Length. Leave
  // room for Base64 expansion and the message envelope on the worker path.
  const DIRECT_MAX_BYTES = 64 * 1024 * 1024;
  const WORKER_MAX_BYTES = 40 * 1024 * 1024;

  async function readAudioResponse(res, rangeStr, viaWorker = false) {
    const range = parseRangeStr(rangeStr);
    const expected = range ? range.end - range.start + 1 : 0;
    const limit = viaWorker ? WORKER_MAX_BYTES : DIRECT_MAX_BYTES;
    const reader = res.body?.getReader();
    try {
      if (rangeStr && !range) throw new Error('音频字节范围无效');
      if (range) {
        if (res.status !== 206) throw new Error('CDN 未按 Range 返回音频分段 (需要 HTTP 206)');
        // A cross-origin response may not expose Content-Range to the page.
        // Still require status 206 and the exact payload size in that case.
        const header = res.headers.get('Content-Range');
        if (header !== null || res.type !== 'cors') {
          const match = header?.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
          if (!match || Number(match[1]) !== range.start || Number(match[2]) !== range.end ||
              (match[3] !== '*' && Number(match[3]) <= range.end)) {
            throw new Error('CDN 返回了错误的音频字节范围');
          }
        }
      } else if (res.status !== 200) {
        throw new Error(`CDN 拉取整段音频失败 (${res.status})`);
      }
      const size = res.headers.get('Content-Length');
      const tooLarge = () => new Error(`音频下载超过单次 ${limit / 1024 / 1024} MiB 内存限制，已停止下载`);
      if (expected > limit || Number(size) > limit) throw tooLarge();
      if (expected && size !== null && Number(size) !== expected) throw new Error('音频分段长度不符');
      if (!reader) throw new Error('音频响应没有内容');

      const chunks = [];
      let length = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > limit) throw tooLarge();
        if (expected && length > expected) throw new Error('音频分段长度超出请求范围');
        chunks.push(value);
      }
      if (!length || (expected && length !== expected) || (size !== null && length !== Number(size))) {
        throw new Error('音频响应字节不完整');
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    } catch (err) {
      reader?.cancel().catch(() => {});
      throw err;
    } finally {
      reader?.releaseLock();
    }
  }

  /**
   * Parse ISO/IEC 14496-12 `sidx` (Segment Index Box) into exact time & byte ranges.
   */
  function parseSidxBox(bytes, indexRangeEnd) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    let sidxOffset = -1;
    let sidxHeaderSize = 8;
    let sidxEnd = 0;

    while (offset + 8 <= bytes.byteLength) {
      let size = view.getUint32(offset, false);
      const type = readAscii(bytes, offset + 4, 4);
      let headerSize = 8;
      if (size === 1 && offset + 16 <= bytes.byteLength) {
        size = readUint64BE(view, offset + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = bytes.byteLength - offset;
      }
      if (type === 'sidx') {
        if (size < headerSize + 24 || offset + size > bytes.byteLength) throw new Error('sidx 索引不完整');
        sidxOffset = offset;
        sidxHeaderSize = headerSize;
        sidxEnd = offset + size;
        break;
      }
      if (size < 8) break;
      offset += size;
    }

    if (sidxOffset < 0) {
      throw new Error('音频索引段中未找到 sidx 盒');
    }

    let p = sidxOffset + sidxHeaderSize;
    const version = view.getUint8(p);
    p += 4; // version(1) + flags(3)
    p += 4; // reference_ID
    const timescale = view.getUint32(p, false);
    p += 4;

    let earliestPresentationTime = 0;
    let firstOffset = 0;
    if (version === 0) {
      earliestPresentationTime = view.getUint32(p, false);
      p += 4;
      firstOffset = view.getUint32(p, false);
      p += 4;
    } else if (version === 1) {
      earliestPresentationTime = readUint64BE(view, p);
      p += 8;
      firstOffset = readUint64BE(view, p);
      p += 8;
    } else {
      throw new Error('不支持的 sidx 版本');
    }

    p += 2; // reserved
    const referenceCount = view.getUint16(p, false);
    p += 2;

    if (!timescale || referenceCount <= 0) {
      throw new Error('sidx 索引为空或 timescale 无效');
    }

    const segments = [];
    let currentByte = indexRangeEnd + 1 - (bytes.byteLength - sidxEnd) + firstOffset;
    let currentTime = earliestPresentationTime;

    for (let i = 0; i < referenceCount; i++) {
      if (p + 12 > sidxEnd) throw new Error('sidx 索引项缺失');
      const word0 = view.getUint32(p, false);
      const subsegmentDuration = view.getUint32(p + 4, false);
      p += 12;

      const referencedSize = word0 & 0x7fffffff;
      if (word0 >>> 31 || !referencedSize || !subsegmentDuration ||
          !Number.isSafeInteger(currentByte + referencedSize) || !Number.isSafeInteger(currentTime + subsegmentDuration)) {
        throw new Error('sidx 音频分段信息无效');
      }
      const startTime = currentTime / timescale;
      const endTime = (currentTime + subsegmentDuration) / timescale;

      segments.push({
        index: i,
        startByte: currentByte,
        endByte: currentByte + referencedSize - 1,
        startTime,
        endTime,
        duration: subsegmentDuration / timescale
      });

      currentByte += referencedSize;
      currentTime += subsegmentDuration;
    }

    const totalDuration = segments.length > 0 ? segments[segments.length - 1].endTime : 0;
    return { timescale, segments, totalDuration };
  }

  /**
   * Shift `tfdt` baseMediaDecodeTime in sliced `moof` boxes so the first moof starts at 0.
   * This prevents decoders from injecting leading silence for later DASH slices.
   */
  function normalizeTfdtToZero(mediaBytes) {
    const out = new Uint8Array(mediaBytes);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

    let firstBaseTime = null;
    let pos = 0;

    while (pos + 8 <= out.byteLength) {
      let boxSize = view.getUint32(pos, false);
      const boxType = readAscii(out, pos + 4, 4);
      let headerLen = 8;
      if (boxSize === 1 && pos + 16 <= out.byteLength) {
        boxSize = readUint64BE(view, pos + 8);
        headerLen = 16;
      } else if (boxSize === 0) {
        boxSize = out.byteLength - pos;
      }
      if (boxSize < 8 || pos + boxSize > out.byteLength) break;

      if (boxType === 'moof') {
        let moofChild = pos + headerLen;
        const moofEnd = pos + boxSize;
        while (moofChild + 8 <= moofEnd) {
          const cSize = view.getUint32(moofChild, false);
          const cType = readAscii(out, moofChild + 4, 4);
          if (cSize < 8 || moofChild + cSize > moofEnd) break;

          if (cType === 'traf') {
            let trafChild = moofChild + 8;
            const trafEnd = moofChild + cSize;
            while (trafChild + 8 <= trafEnd) {
              const tSize = view.getUint32(trafChild, false);
              const tType = readAscii(out, trafChild + 4, 4);
              if (tSize < 8 || trafChild + tSize > trafEnd) break;

              if (tType === 'tfdt' && trafChild + 16 <= trafEnd) {
                const ver = view.getUint8(trafChild + 8);
                if (ver === 0) {
                  const baseTime = view.getUint32(trafChild + 12, false);
                  if (firstBaseTime === null) firstBaseTime = baseTime;
                  const shifted = Math.max(0, baseTime - firstBaseTime);
                  view.setUint32(trafChild + 12, shifted >>> 0, false);
                } else if (ver === 1 && trafChild + 20 <= trafEnd) {
                  const baseTime = readUint64BE(view, trafChild + 12);
                  if (firstBaseTime === null) firstBaseTime = baseTime;
                  const shifted = Math.max(0, baseTime - firstBaseTime);
                  writeUint64BE(view, trafChild + 12, shifted);
                }
              }
              trafChild += tSize;
            }
          }
          moofChild += cSize;
        }
      }

      pos += boxSize;
    }

    return out;
  }

  /**
   * Encode Float32 mono PCM samples to standard 16-bit 16kHz RIFF/WAVE Uint8Array.
   */
  function computePcmRms(samples) {
    if (!samples || !samples.length) return 0;
    let sumSq = 0;
    const step = Math.max(1, Math.floor(samples.length / 8000));
    let count = 0;
    for (let i = 0; i < samples.length; i += step) {
      const v = samples[i];
      sumSq += v * v;
      count++;
    }
    return count > 0 ? Math.sqrt(sumSq / count) : 0;
  }

  function encodeWav16kMono(samples, sampleRate = 16000) {
    const numSamples = samples.length;
    const dataSize = numSamples * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    function writeStr(off, s) {
      for (let i = 0; i < s.length; i++) {
        view.setUint8(off + i, s.charCodeAt(i));
      }
    }

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // PCM format
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // byte rate
    view.setUint16(32, 2, true); // block align
    view.setUint16(34, 16, true); // bits per sample
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }

    return new Uint8Array(buffer);
  }

  async function decodeAndResampleTo16kMono(arrayBuffer) {
    // decodeAudioData resamples at the context rate and consumes its buffer.
    // Both callers own their input, so no extra copy or live audio device is needed.
    const sampleRate = 16000;
    const decoded = await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(arrayBuffer);
    if (decoded.numberOfChannels === 1) {
      return { pcm: decoded.getChannelData(0), sampleRate, duration: decoded.duration };
    }
    const offline = new OfflineAudioContext(1, decoded.length, sampleRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return { pcm: rendered.getChannelData(0), sampleRate, duration: rendered.duration };
  }

  function buildSlicePlan(totalDuration, settings) {
    const dur = Math.max(0, Number(totalDuration) || 0);
    if (!Number.isFinite(dur) || dur <= 0) return [];

    const firstLen = Math.max(20, Math.min(300, Number(settings.firstSliceSeconds) || 75));
    const regularLen = Math.max(30, Math.min(600, Number(settings.sliceSeconds) || 150));
    const minTailMerge = 18;

    const slices = [];
    let cursor = 0;
    let idx = 0;

    while (cursor < dur) {
      const step = idx === 0 ? firstLen : regularLen;
      let nextEnd = Math.min(dur, cursor + step);
      if (dur - nextEnd > 0 && dur - nextEnd < minTailMerge) {
        nextEnd = dur;
      }
      slices.push({
        index: idx,
        nomStart: cursor,
        nomEnd: nextEnd,
        isLast: nextEnd >= dur - 0.01
      });
      cursor = nextEnd;
      idx++;
    }

    return slices;
  }

  class BiliAudioSlicer {
    constructor(audioStreams, durlFallback, fallbackDuration) {
      this.audioStreams = Array.isArray(audioStreams) ? audioStreams : [];
      this.durlFallback = durlFallback || null;
      this.fallbackDuration = Number(fallbackDuration) || 0;

      this.mode = null; // 'dash_sidx' | 'full_memory'
      this.activeUrl = null;
      this.initBytes = null;
      this.sidxSegments = null;
      this.totalDuration = this.fallbackDuration;
      this.fullPcm16k = null;
      this.initPromise = null;
    }

    async fetchRangeBytes(url, rangeStr) {
      const range = parseRangeStr(rangeStr);
      if (rangeStr && (!range || range.end - range.start + 1 > DIRECT_MAX_BYTES)) {
        throw new Error('音频分段字节范围无效或过大');
      }
      // 1. Primary: direct fetch in page's bilibili origin (fast, no base64 overhead)
      let res;
      try {
        const headers = {};
        if (range) headers.Range = `bytes=${range.start}-${range.end}`;
        res = await fetch(url, {
          method: 'GET',
          headers,
          credentials: 'omit',
          mode: 'cors'
        });
      } catch {
        // Fall through to service worker fetch with DNR Referer rule
      }
      if (res?.ok) return readAudioResponse(res, rangeStr);
      res?.body?.cancel().catch(() => {});

      // 2. Fallback: background service worker fetch
      const resp = await chrome.runtime.sendMessage({
        type: 'FETCH_AUDIO_RANGE',
        url,
        range: rangeStr || ''
      });
      if (!resp || !resp.ok) {
        throw new Error((resp && resp.error) || '拉取音频数据失败');
      }
      const bytes = base64ToUint8Array(resp.base64);
      if (range && (resp.status !== 206 || bytes.byteLength !== range.end - range.start + 1)) {
        throw new Error('后台返回的音频分段范围不符');
      }
      return bytes;
    }

    async fetchRangeWithUrls(urls, rangeStr) {
      let lastErr = null;
      const ordered = this.activeUrl && urls.includes(this.activeUrl)
        ? [this.activeUrl, ...urls.filter((u) => u !== this.activeUrl)]
        : urls;

      for (const u of ordered) {
        try {
          const bytes = await this.fetchRangeBytes(u, rangeStr);
          this.activeUrl = u;
          return bytes;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('所有音频 CDN 地址均拉取失败');
    }

    async initialize() {
      if (this.initPromise) return this.initPromise;
      this.initPromise = this._doInitialize();
      try {
        return await this.initPromise;
      } catch (err) {
        this.initPromise = null;
        throw err;
      }
    }

    async _doInitialize() {
      // Try DASH sidx streams first (sorted lowest bandwidth -> fastest download)
      for (const stream of this.audioStreams) {
        const initRange = parseRangeStr(stream.initialization);
        const idxRange = parseRangeStr(stream.indexRange);
        if (!initRange || !idxRange || !stream.urls || stream.urls.length === 0) {
          continue;
        }

        // Keep init and index on the same representation. Publish the selected
        // URL only after parsing succeeds, including for backup CDN URLs.
        for (const url of stream.urls) {
          try {
            const [initBytes, sidxBytes] = await Promise.all([
              this.fetchRangeBytes(url, stream.initialization),
              this.fetchRangeBytes(url, stream.indexRange)
            ]);
            const parsed = parseSidxBox(sidxBytes, idxRange.end);
            this.mode = 'dash_sidx';
            this.activeUrl = url;
            this.activeStream = stream;
            this.initBytes = initBytes;
            this.sidxSegments = parsed.segments;
            this.totalDuration = Math.max(parsed.totalDuration, this.fallbackDuration || 0);
            return {
              mode: this.mode,
              totalDuration: this.totalDuration,
              segmentCount: parsed.segments.length
            };
          } catch (err) {
            console.warn('[BiliQwen] sidx 初始化尝试失败，切换备用流:', err);
          }
        }
      }

      // Fallback: full audio download in memory (for rare non-sidx streams)
      const fallbackUrls = [];
      for (const s of this.audioStreams) {
        for (const u of s.urls || []) fallbackUrls.push(u);
      }
      if (this.durlFallback) fallbackUrls.push(this.durlFallback);

      if (fallbackUrls.length === 0) {
        throw new Error('未能从当前页面提取到 B 站音频流，请刷新页面后重试。');
      }

      const fullBytes = await this.fetchRangeWithUrls(fallbackUrls, '');
      const decoded = await decodeAndResampleTo16kMono(fullBytes.buffer);
      this.mode = 'full_memory';
      this.fullPcm16k = decoded.pcm;
      this.totalDuration = Math.max(decoded.duration, this.fallbackDuration || 0);
      return {
        mode: this.mode,
        totalDuration: this.totalDuration,
        segmentCount: 1
      };
    }

    async extractSliceWavBase64(sliceSpec, overlapSeconds = 2.5) {
      await this.initialize();

      const overlap = Math.max(0, Math.min(8, Number(overlapSeconds ?? 2.5)));
      const padStart = Math.max(0, sliceSpec.nomStart - (sliceSpec.index === 0 ? 0 : overlap));
      const padEnd = Math.min(
        this.totalDuration,
        sliceSpec.nomEnd + (sliceSpec.isLast ? 0 : overlap)
      );

      if (this.mode === 'full_memory') {
        const startSample = Math.max(0, Math.floor(padStart * 16000));
        const endSample = Math.min(this.fullPcm16k.length, Math.ceil(padEnd * 16000));
        const subPcm = this.fullPcm16k.subarray(startSample, endSample);
        const rms = computePcmRms(subPcm);
        const wavBytes = encodeWav16kMono(subPcm, 16000);
        return {
          wavBase64: uint8ArrayToBase64(wavBytes),
          wavStartSec: startSample / 16000,
          wavDurationSec: subPcm.length / 16000,
          byteSize: wavBytes.byteLength,
          isSilent: rms < 0.0004
        };
      }

      // Find contiguous sidx segments covering [padStart, padEnd]
      const segs = this.sidxSegments;
      let firstIdx = 0;
      while (firstIdx < segs.length - 1 && segs[firstIdx].endTime <= padStart) {
        firstIdx++;
      }
      let lastIdx = firstIdx;
      while (lastIdx < segs.length - 1 && segs[lastIdx].endTime < padEnd) {
        lastIdx++;
      }

      const startByte = segs[firstIdx].startByte;
      const endByte = segs[lastIdx].endByte;
      const actualSegStart = segs[firstIdx].startTime;

      const rawMediaBytes = await this.fetchRangeWithUrls(
        this.activeStream.urls,
        `${startByte}-${endByte}`
      );
      const normalizedMedia = normalizeTfdtToZero(rawMediaBytes);

      const combined = new Uint8Array(this.initBytes.byteLength + normalizedMedia.byteLength);
      combined.set(this.initBytes, 0);
      combined.set(normalizedMedia, this.initBytes.byteLength);

      const decoded = await decodeAndResampleTo16kMono(combined.buffer);

      // Trim cleanly to [padStart, padEnd] relative to actualSegStart
      const relStart = Math.max(0, padStart - actualSegStart);
      const relEnd = Math.min(decoded.duration, padEnd - actualSegStart);
      const startSample = Math.max(0, Math.floor(relStart * 16000));
      const endSample = Math.min(decoded.pcm.length, Math.ceil(relEnd * 16000));
      const trimmedPcm =
        endSample > startSample ? decoded.pcm.subarray(startSample, endSample) : decoded.pcm;
      const rms = computePcmRms(trimmedPcm);

      const wavBytes = encodeWav16kMono(trimmedPcm, 16000);
      return {
        wavBase64: uint8ArrayToBase64(wavBytes),
        wavStartSec: actualSegStart + startSample / 16000,
        wavDurationSec: trimmedPcm.length / 16000,
        byteSize: wavBytes.byteLength,
        isSilent: rms < 0.0004
      };
    }
  }

  globalScope.BiliQwenSlicer = {
    BiliAudioSlicer,
    readAudioResponse,
    buildSlicePlan,
    parseSidxBox,
    encodeWav16kMono
  };
})(typeof window === 'undefined' ? globalThis : window);
