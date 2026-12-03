/* ==========================================================================
   public/tools/sing/sing.js —— LIZI Sing · AI 实时人声跟唱（Apple Music Sing）
   --------------------------------------------------------------------------
   架构：
     1. 首次打开立即生效：0ms 带保留 Mid-Side 消人声顶上（不丢底鼓/低音）
     2. 后台 GPU 抢跑：通过 window.__desktop.sing (DirectML + MDX-Net Inst_HQ_3)
        优先从当前播放进度起算 5.92s 分块（RX 5600 XT 约 250~550ms/块），
        算完立刻经 AudioWorklet 40ms 平滑淡入，后续超前整首算完并缓存
     3. 双轨零相位漂移混音：out = inst + vocalLevel * (orig - inst)
        直接注入 Beat.busIn → EqEngine → analyser → destination，
        歌词、进度条、EQ、60fps 粒子舞台与节拍检测 100% 保持同步！
   ========================================================================== */
window.LIZI_SING = (() => {
  'use strict';

  const STORE_KEY = 'lizi.sing.v1';
  const SAMPLE_RATE = 44100;
  const CHUNK_SAMPLES = 261120;         // 1024 * 255 (~5.921s)
  const OVERLAP = 32768;                // ~0.743s Hann 重叠交叉淡化
  const STEP = CHUNK_SAMPLES - OVERLAP; // 228352 (~5.178s)
  const TRIM_EDGE = 2048;               // 避开 STFT 边界极小边缘
  const MAX_CACHE_SONGS = 4;
  const LOOKAHEAD_FULL_SPEED_SEC = 18;  // 距播放头 18s 内全速抢跑，超出后礼让 60fps 舞台
  const COURTESY_YIELD_MS = 140;
  const PREFETCH_YIELD_MS = 220;        // 后台空闲预解下一首时礼让主界面与 60fps 舞台

  const MIC_SVG = `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="9" y="2.8" width="6" height="11.2" rx="3"/>
    <path d="M5.5 11.2a6.5 6.5 0 0 0 13 0"/>
    <path d="M12 17.7v3.5M8.8 21.2h6.4"/>
  </svg>`;

  const SCRIPT_URL = (() => {
    const s = document.currentScript || document.querySelector('script[src*="tools/sing/sing.js"]');
    if (s && s.src) return s.src;
    try { return new URL('tools/sing/sing.js', document.baseURI).href; }
    catch { return 'tools/sing/sing.js'; }
  })();
  const WORKLET_URL = (() => {
    try { return new URL('sing-worklet.js', SCRIPT_URL).href; }
    catch { return 'tools/sing/sing-worklet.js'; }
  })();

  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }
  function getBeat() {
    try { return (typeof Beat !== 'undefined' && Beat) || window.__LIZI_BEAT || null; }
    catch { return window.__LIZI_BEAT || null; }
  }
  function getDesktopSing() {
    return (window.__desktop && window.__desktop.sing) ? window.__desktop.sing : null;
  }
  function isMobileEnv() {
    try {
      if (window.__liziAndroid) return true;
      if (/^\/m(?:\/|$)/.test(location.pathname || '')) return true;
      if (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches && window.innerWidth <= 960) return true;
    } catch { /* ignore */ }
    return false;
  }
  /** 手机端与无桌面 GPU 桥接环境强制走「零解码实时轻量管线」：
      0 额外网络下载、0MB PCM 解码缓存、0 OfflineAudioContext 重采样、关掉时 0% CPU。 */
  function isLiveLiteMode() {
    return !getDesktopSing() || isMobileEnv();
  }
  function logSing(level, msg, detail) {
    try {
      if (window.LIZI_LOG && typeof window.LIZI_LOG.add === 'function') {
        window.LIZI_LOG.add(level, 'sing', msg, detail);
      }
    } catch { /* ignore */ }
  }

  /* ---- 持久化用户偏好（默认关闭，记住上次原唱滑块比例） ---- */
  function loadPref() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return { vocalLevel: 0.25 };
      const j = JSON.parse(raw);
      const v = Number(j && j.vocalLevel);
      return { vocalLevel: Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.25 };
    } catch {
      return { vocalLevel: 0.25 };
    }
  }
  function savePref() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ vocalLevel: state.vocalLevel }));
    } catch { /* ignore */ }
  }

  const pref = loadPref();
  const state = {
    enabled: false,
    sheetOpen: false,
    vocalLevel: pref.vocalLevel,        // 0 = 纯伴奏, 0.25 = 原唱垫音, 1 = 原唱
    aiActive: false,                    // 当前播放头是否正命中 AI 分轨区段
    decoding: false,
    separating: false,
    progressPct: 0,                     // 当前歌曲已分轨比例 0..100
    doneCount: 0,
    totalChunks: 0,
    backend: 'none',                    // 'dml' | 'cpu' | 'fallback' | 'none'
    avgChunkMs: 0,
    modelReady: false,
    downloading: false,
    downloadPct: 0,
    statusText: '关闭',
    error: '',
    trackName: '未播放',
    trackSrc: '',
    prefetchName: '',
    prefetchPct: 0,
    prefetchRunning: false,
  };

  /* ---- 音频图与工作状态 ---- */
  let workletNode = null;
  let workletReadyPromise = null;
  let workletBoundCtx = null;
  let liveGraph = null;                 // 手机/轻量零内存实时 Mid-Side 管线（C++ 原生节点）
  let liveBoundCtx = null;
  let liveConnectedSrc = null;
  let mutedAudioEl = null;
  let audioListenersEl = null;
  let syncTimer = 0;

  let activeJobId = '';
  let activeJobSeq = 0;
  let activeSong = null;                // 当前加载的缓存项 { key, src, totalSamples, numChunks, origL, origR, chunks: Map }
  let workletHasSong = false;
  let schedulerRunning = false;
  let prefetchJobId = '';
  let prefetchSeq = 0;
  let prefetchTimer = 0;
  const stemCache = new Map();          // key -> { key, src, totalSamples, numChunks, origL, origR, chunks: Map }

  /* ---- DOM 引用 ---- */
  let inlineBtn = null;
  let inlineBar = null;
  let inlineTag = null;
  let inlineTagText = null;
  let inlineRange = null;
  let inlineVal = null;
  let inlineAiProg = null;
  let inlineChips = [];

  let sheetEl = null;
  let sheetSw = null;
  let sheetSub = null;
  let sheetTrackName = null;
  let sheetBadge = null;
  let sheetBarFill = null;
  let sheetRange = null;
  let sheetVal = null;
  let sheetFootText = null;
  let sheetDlBtn = null;
  let sheetChips = [];

  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function trackCacheKey(tr, fallbackSrc) {
    if (tr && typeof tr === 'object') {
      const id = tr.id != null ? tr.id : (tr.mid != null ? tr.mid : tr.hash);
      if (id != null && id !== '') return `${tr.source || 'netease'}:${id}`;
    }
    return fallbackSrc || '';
  }

  function currentTrackMeta() {
    const P = getPlayer();
    const a = P && P.audio;
    const B = getBeat();
    const src = (a && (a.currentSrc || a.src)) || (B && B.audioSrc) || '';
    const q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : null;
    const tr = q && P.state.index >= 0 ? q[P.state.index] : null;
    const name = tr ? (tr.name || tr.title || '当前曲目') : (src ? '当前曲目' : '未播放');
    const artist = tr ? (tr.artists || tr.artist || '') : '';
    const cacheKey = trackCacheKey(tr, src);
    return { audio: a, src, track: tr, cacheKey, name, artist };
  }

  /* --------------------------------------------------------------------------
   * 1. AudioWorklet 接入 Beat.busIn（零侵入 EQ / Analyser / 60fps 舞台）
   * -------------------------------------------------------------------------- */
  async function ensureWorklet() {
    const P = getPlayer();
    const B = getBeat();
    if (!P || !B) throw new Error('播放器引擎尚未就绪');
    if (P.audio) B.attach(P.audio);
    await B.resume();
    const ctx = B.context;
    const busIn = B.busIn;
    if (!ctx || !busIn) throw new Error('Web Audio 图未初始化');
    if (workletNode && workletBoundCtx === ctx) return workletNode;
    if (workletReadyPromise && workletBoundCtx === ctx) return workletReadyPromise;

    workletBoundCtx = ctx;
    workletReadyPromise = (async () => {
      await ctx.audioWorklet.addModule(WORKLET_URL);
      const node = new AudioWorkletNode(ctx, 'lizi-sing-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.connect(busIn);
      node.port.onmessage = (e) => {
        const d = e && e.data;
        if (d && d.type === 'aiActive') {
          state.aiActive = !!d.active;
          updateUI();
        }
      };
      workletNode = node;
      return node;
    })().catch((err) => {
      workletReadyPromise = null;
      throw err;
    });
    return workletReadyPromise;
  }

  function setDeckGainSmooth(audioEl, targetVal) {
    const B = getBeat();
    if (!B || !audioEl) return;
    const gNode = B.deckGain(audioEl);
    const ctx = B.context;
    if (!gNode || !ctx) return;
    const now = ctx.currentTime;
    try {
      gNode.gain.cancelScheduledValues(now);
      gNode.gain.setTargetAtTime(targetVal, now, 0.008);
    } catch {
      gNode.gain.value = targetVal;
    }
  }

  function restoreMutedDeck() {
    if (mutedAudioEl) {
      setDeckGainSmooth(mutedAudioEl, 1);
      mutedAudioEl = null;
    }
  }

  /* --------------------------------------------------------------------------
   * 1b. 手机 / 零内存实时轻量管线（原生 WebAudio Mid-Side + 220Hz 低频保留）
   *     - 0 额外下载、0MB PCM 缓存、0ms 即开即用、关闭即断开 0% 后台占用
   *     - L_out = Bass(<220Hz) + Vocal(>220Hz)*g + Side
   *     - R_out = Bass(<220Hz) + Vocal(>220Hz)*g - Side
   * -------------------------------------------------------------------------- */
  function ensureLiveGraph() {
    const B = getBeat();
    const ctx = B && B.context;
    const busIn = B && B.busIn;
    if (!ctx || !busIn) return null;
    if (liveGraph && liveBoundCtx === ctx) return liveGraph;

    const splitter = ctx.createChannelSplitter(2);
    const midL = ctx.createGain(); midL.gain.value = 0.5;
    const midR = ctx.createGain(); midR.gain.value = 0.5;
    const midBus = ctx.createGain();

    const bassLP = ctx.createBiquadFilter();
    bassLP.type = 'lowpass';
    bassLP.frequency.value = 220;
    bassLP.Q.value = 0.707;

    const vocalHP = ctx.createBiquadFilter();
    vocalHP.type = 'highpass';
    vocalHP.frequency.value = 220;
    vocalHP.Q.value = 0.707;

    const vocalGain = ctx.createGain();
    vocalGain.gain.value = 0.06 + 0.94 * state.vocalLevel;

    const sideL = ctx.createGain(); sideL.gain.value = 0.5;
    const sideR = ctx.createGain(); sideR.gain.value = -0.5;
    const sideBus = ctx.createGain();
    const sideInv = ctx.createGain(); sideInv.gain.value = -1;

    const merger = ctx.createChannelMerger(2);
    const outGain = ctx.createGain();
    outGain.gain.value = 0;

    splitter.connect(midL, 0);
    splitter.connect(midR, 1);
    midL.connect(midBus);
    midR.connect(midBus);

    midBus.connect(bassLP);
    bassLP.connect(merger, 0, 0);
    bassLP.connect(merger, 0, 1);

    midBus.connect(vocalHP);
    vocalHP.connect(vocalGain);
    vocalGain.connect(merger, 0, 0);
    vocalGain.connect(merger, 0, 1);

    splitter.connect(sideL, 0);
    splitter.connect(sideR, 1);
    sideL.connect(sideBus);
    sideR.connect(sideBus);
    sideBus.connect(merger, 0, 0);
    sideBus.connect(sideInv);
    sideInv.connect(merger, 0, 1);

    merger.connect(outGain);
    outGain.connect(busIn);

    liveBoundCtx = ctx;
    liveGraph = { ctx, splitter, vocalGain, outGain };
    return liveGraph;
  }

  function disconnectLiveSrc() {
    if (liveConnectedSrc && liveGraph) {
      try { liveConnectedSrc.disconnect(liveGraph.splitter); } catch { /* ignore */ }
    }
    liveConnectedSrc = null;
  }

  function syncAudioRouting() {
    const P = getPlayer();
    const B = getBeat();
    const a = P && P.audio;
    if (mutedAudioEl && mutedAudioEl !== a) {
      restoreMutedDeck();
    }

    /* 手机 / 零内存轻量实时模式：不走 PCM 解码与 AudioWorklet */
    if (isLiveLiteMode()) {
      if (workletNode) {
        workletNode.port.postMessage({ type: 'params', vocalLevel: state.vocalLevel, masterGain: 0 });
      }
      if (state.enabled && a && B && typeof B.deckSource === 'function') {
        try { B.attach(a); } catch { /* ignore */ }
        const src = B.deckSource(a);
        const g = ensureLiveGraph();
        if (src && g) {
          if (liveConnectedSrc !== src) {
            disconnectLiveSrc();
            try { src.connect(g.splitter); liveConnectedSrc = src; } catch { /* ignore */ }
          }
          const now = g.ctx.currentTime;
          const vg = 0.06 + 0.94 * state.vocalLevel;
          try {
            g.vocalGain.gain.cancelScheduledValues(now);
            g.vocalGain.gain.setTargetAtTime(vg, now, 0.015);
            g.outGain.gain.cancelScheduledValues(now);
            g.outGain.gain.setTargetAtTime(1, now, 0.012);
          } catch {
            g.vocalGain.gain.value = vg;
            g.outGain.gain.value = 1;
          }
          setDeckGainSmooth(a, 0);
          mutedAudioEl = a;
          return;
        }
      }
      disconnectLiveSrc();
      if (liveGraph) {
        const now = liveGraph.ctx.currentTime;
        try {
          liveGraph.outGain.gain.cancelScheduledValues(now);
          liveGraph.outGain.gain.setTargetAtTime(0, now, 0.012);
        } catch {
          liveGraph.outGain.gain.value = 0;
        }
      }
      restoreMutedDeck();
      return;
    }

    /* 桌面 GPU AI 分轨模式 */
    disconnectLiveSrc();
    if (liveGraph) {
      try { liveGraph.outGain.gain.value = 0; } catch { /* ignore */ }
    }
    const shouldTakeOver = !!(state.enabled && workletNode && workletHasSong && a);
    if (shouldTakeOver) {
      setDeckGainSmooth(a, 0);
      mutedAudioEl = a;
      const vol = a.muted ? 0 : (Number.isFinite(a.volume) ? a.volume : 1);
      workletNode.port.postMessage({
        type: 'params',
        vocalLevel: state.vocalLevel,
        masterGain: vol,
      });
    } else {
      restoreMutedDeck();
      if (workletNode) {
        workletNode.port.postMessage({
          type: 'params',
          vocalLevel: state.vocalLevel,
          masterGain: 0,
        });
      }
    }
  }

  function pushClockSync(force) {
    if (!workletNode || !workletHasSong) return;
    const P = getPlayer();
    const a = P && P.audio;
    if (!a) return;
    workletNode.port.postMessage({
      type: 'sync',
      timeSec: Number.isFinite(a.currentTime) ? a.currentTime : 0,
      playing: !a.paused && !a.ended,
      rate: a.playbackRate || 1,
      force: !!force,
    });
    if (state.enabled) {
      const vol = a.muted ? 0 : (Number.isFinite(a.volume) ? a.volume : 1);
      workletNode.port.postMessage({
        type: 'params',
        vocalLevel: state.vocalLevel,
        masterGain: vol,
      });
    }
  }

  function bindAudioEvents(a) {
    if (audioListenersEl === a) return;
    if (audioListenersEl) {
      audioListenersEl.removeEventListener('play', onAudioEvent);
      audioListenersEl.removeEventListener('pause', onAudioEvent);
      audioListenersEl.removeEventListener('seeked', onAudioSeeked);
      audioListenersEl.removeEventListener('ratechange', onAudioEvent);
      audioListenersEl.removeEventListener('volumechange', onAudioVolume);
      audioListenersEl.removeEventListener('ended', onAudioEvent);
    }
    audioListenersEl = a || null;
    if (a) {
      a.addEventListener('play', onAudioEvent);
      a.addEventListener('pause', onAudioEvent);
      a.addEventListener('seeked', onAudioSeeked);
      a.addEventListener('ratechange', onAudioEvent);
      a.addEventListener('volumechange', onAudioVolume);
      a.addEventListener('ended', onAudioEvent);
    }
  }

  function onAudioEvent() {
    pushClockSync(false);
    syncAudioRouting();
  }
  function onAudioSeeked() {
    pushClockSync(true);
    if (state.enabled && activeSong && !schedulerRunning) {
      runChunkScheduler(activeJobId, activeSong);
    }
  }
  function onAudioVolume() {
    syncAudioRouting();
  }

  function startSyncLoop() {
    if (syncTimer) return;
    syncTimer = setInterval(() => {
      if (!state.enabled) return;
      const P = getPlayer();
      if (P && P.audio) {
        bindAudioEvents(P.audio);
        const curSrc = P.audio.currentSrc || P.audio.src || '';
        if (curSrc && curSrc !== state.trackSrc && !state.decoding) {
          prepareCurrentTrack();
          return;
        }
      }
      pushClockSync(false);
    }, 240);
  }

  function stopSyncLoop() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = 0;
    }
  }

  /* --------------------------------------------------------------------------
   * 2. 解码至 44100 Hz 立体声（直接用 44.1kHz OfflineAudioContext 一次原生解码，
   *    避免在 48kHz / 96kHz / 192kHz 高端声卡上先升频解码再二次重采样拖慢数倍）
   * -------------------------------------------------------------------------- */
  async function decodeTo44100(src) {
    let res;
    try {
      res = await fetch(src);
    } catch {
      throw new Error('无法读取音频流（跨域或链接已失效）');
    }
    if (!res.ok) throw new Error(`读取音频失败 (HTTP ${res.status})`);
    const ab = await res.arrayBuffer();

    let decoded;
    if (typeof OfflineAudioContext === 'function') {
      const decCtx = new OfflineAudioContext(2, 1, SAMPLE_RATE);
      decoded = await decCtx.decodeAudioData(ab);
    } else {
      const B = getBeat();
      const ctx = B && B.context;
      if (!ctx) throw new Error('AudioContext 不可用');
      decoded = await ctx.decodeAudioData(ab);
    }

    if (decoded.sampleRate === SAMPLE_RATE) {
      const L = new Float32Array(decoded.getChannelData(0));
      const R = new Float32Array(decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : decoded.getChannelData(0));
      return { origL: L, origR: R, totalSamples: L.length };
    }

    const targetLen = Math.max(1, Math.round(decoded.duration * SAMPLE_RATE));
    const offline = new OfflineAudioContext(2, targetLen, SAMPLE_RATE);
    const srcNode = offline.createBufferSource();
    srcNode.buffer = decoded;
    srcNode.connect(offline.destination);
    srcNode.start(0);
    const rendered = await offline.startRendering();
    const L = new Float32Array(rendered.getChannelData(0));
    const R = new Float32Array(rendered.getChannelData(1));
    return { origL: L, origR: R, totalSamples: L.length };
  }

  function findCachedSong(cacheKey, src) {
    if (cacheKey && stemCache.has(cacheKey)) return stemCache.get(cacheKey);
    if (src && stemCache.has(src)) return stemCache.get(src);
    if (src) {
      for (const entry of stemCache.values()) {
        if (entry && entry.src === src) return entry;
      }
    }
    return null;
  }

  function rememberCache(cacheKey, entry) {
    const k = cacheKey || entry.src;
    if (!k) return;
    if (stemCache.has(k)) stemCache.delete(k);
    stemCache.set(k, entry);
    while (stemCache.size > MAX_CACHE_SONGS) {
      let oldest = null;
      for (const key of stemCache.keys()) {
        if (!activeSong || stemCache.get(key) !== activeSong) {
          oldest = key;
          break;
        }
      }
      if (!oldest) oldest = stemCache.keys().next().value;
      stemCache.delete(oldest);
    }
  }

  function feedSongToWorklet(entry) {
    if (!workletNode || !entry) return;
    const P = getPlayer();
    const a = P && P.audio;
    /* 复制一份给 Worklet，主线程保留一份供 GPU 分块提取与缓存复用 */
    const copyL = new Float32Array(entry.origL);
    const copyR = new Float32Array(entry.origR);
    workletNode.port.postMessage(
      {
        type: 'load',
        sampleRate: SAMPLE_RATE,
        totalSamples: entry.totalSamples,
        origL: copyL,
        origR: copyR,
        startTime: (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0,
        playing: !!(a && !a.paused && !a.ended),
        rate: (a && a.playbackRate) || 1,
      },
      [copyL.buffer, copyR.buffer]
    );
    /* 若该歌已有缓存分块，立即批量回填（0ms 满血恢复） */
    for (const [idx, ch] of entry.chunks.entries()) {
      const start = idx * STEP;
      const len = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
      const cL = new Float32Array(ch.instL);
      const cR = new Float32Array(ch.instR);
      workletNode.port.postMessage(
        { type: 'chunk', start, len, overlap: OVERLAP, trimEdge: TRIM_EDGE, instL: cL, instR: cR },
        [cL.buffer, cR.buffer]
      );
    }
    workletHasSong = true;
    syncAudioRouting();
    pushClockSync(true);
  }

  /* --------------------------------------------------------------------------
   * 3. 后台 GPU 优先级抢跑调度器（永远先算当前播放进度那一块！）
   * -------------------------------------------------------------------------- */
  function pickNextChunkIndex(entry) {
    const P = getPlayer();
    const a = P && P.audio;
    const curSec = (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0;
    const curSample = Math.max(0, Math.floor(curSec * SAMPLE_RATE));
    const curIdx = Math.min(entry.numChunks - 1, Math.max(0, Math.floor(curSample / STEP)));

    /* 先找当前块及之后未算的块 */
    for (let i = curIdx; i < entry.numChunks; i++) {
      if (!entry.chunks.has(i)) {
        const chunkStartSec = (i * STEP) / SAMPLE_RATE;
        return { index: i, aheadSec: chunkStartSec - curSec };
      }
    }
    /* 再回头补齐播放头之前的块，确保回拉进度条也是 0 延迟 */
    for (let i = 0; i < curIdx; i++) {
      if (!entry.chunks.has(i)) {
        return { index: i, aheadSec: 999 };
      }
    }
    return null;
  }

  async function runChunkScheduler(jobId, entry) {
    const api = getDesktopSing();
    if (!api) {
      state.backend = 'fallback';
      state.separating = false;
      updateUI();
      return;
    }
    if (schedulerRunning) return;
    schedulerRunning = true;
    state.separating = true;
    updateUI();

    try {
      while (state.enabled && jobId === activeJobId && activeSong === entry) {
        const next = pickNextChunkIndex(entry);
        if (!next) {
          state.progressPct = 100;
          state.doneCount = entry.numChunks;
          state.separating = false;
          updateUI();
          scheduleNextTrackPrefetch();
          break;
        }
        const idx = next.index;
        const start = idx * STEP;
        const validLen = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
        const sliceL = new Float32Array(CHUNK_SAMPLES);
        const sliceR = new Float32Array(CHUNK_SAMPLES);
        sliceL.set(entry.origL.subarray(start, start + validLen));
        sliceR.set(entry.origR.subarray(start, start + validLen));

        const res = await api.separateChunk({
          jobId,
          chunkIndex: idx,
          sampleRate: SAMPLE_RATE,
          left: sliceL,
          right: sliceR,
        });
        if (!res || res.canceled || jobId !== activeJobId || activeSong !== entry) {
          break;
        }
        const instL = res.instLeft instanceof Float32Array
          ? res.instLeft
          : new Float32Array(res.instLeft.buffer, res.instLeft.byteOffset, Math.floor(res.instLeft.byteLength / 4));
        const instR = res.instRight instanceof Float32Array
          ? res.instRight
          : new Float32Array(res.instRight.buffer, res.instRight.byteOffset, Math.floor(res.instRight.byteLength / 4));

        entry.chunks.set(idx, {
          instL: instL.subarray(0, validLen).slice(),
          instR: instR.subarray(0, validLen).slice(),
        });
        state.doneCount = entry.chunks.size;
        state.totalChunks = entry.numChunks;
        state.progressPct = Math.round((entry.chunks.size / Math.max(1, entry.numChunks)) * 100);
        if (res.backend) state.backend = res.backend;
        if (res.ms > 0) {
          state.avgChunkMs = state.avgChunkMs ? Math.round(state.avgChunkMs * 0.65 + res.ms * 0.35) : res.ms;
        }

        if (workletNode && workletHasSong && activeSong === entry) {
          const sendL = new Float32Array(instL.subarray(0, validLen));
          const sendR = new Float32Array(instR.subarray(0, validLen));
          workletNode.port.postMessage(
            {
              type: 'chunk',
              start,
              len: validLen,
              overlap: OVERLAP,
              trimEdge: TRIM_EDGE,
              instL: sendL,
              instR: sendR,
            },
            [sendL.buffer, sendR.buffer]
          );
        }
        updateUI();

        /* 礼让 GPU：已经超前 18 秒以上时，每块之间歇 140ms，保证 60fps 粒子舞台不掉帧 */
        if (next.aheadSec >= LOOKAHEAD_FULL_SPEED_SEC) {
          await sleep(COURTESY_YIELD_MS);
        }
      }
    } catch (err) {
      if (jobId === activeJobId) {
        state.error = (err && err.message) ? err.message : 'GPU 分轨异常，已保持实时相位降人声';
        state.backend = 'fallback';
        logSing('error', 'GPU 分轨降级为实时降人声', state.error);
      }
    } finally {
      schedulerRunning = false;
      state.separating = false;
      updateUI();
    }
  }

  async function cancelPrefetchJob() {
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = 0;
    }
    prefetchSeq++;
    const prev = prefetchJobId;
    prefetchJobId = '';
    state.prefetchRunning = false;
    state.prefetchName = '';
    state.prefetchPct = 0;
    const api = getDesktopSing();
    if (prev && api && typeof api.cancelJob === 'function') {
      try { await api.cancelJob(prev); } catch { /* ignore */ }
    }
  }

  function scheduleNextTrackPrefetch() {
    if (!state.enabled || isLiveLiteMode()) return;
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      prefetchTimer = 0;
      runNextTrackPrefetch();
    }, 800);
  }

  /** 当前曲目分轨 100% 完成后，利用空闲算力在后台静默预解码并预分轨队列下一首，
      切歌时直接命中 stemCache 瞬开；任何切歌或关闭动作都会立即取消让路。 */
  async function runNextTrackPrefetch() {
    if (!state.enabled || isLiveLiteMode() || schedulerRunning) return;
    if (!activeSong || activeSong.chunks.size < activeSong.numChunks) return;
    const api = getDesktopSing();
    const P = getPlayer();
    if (!api || !P || typeof P.peekNext !== 'function' || typeof P.resolveTrackUrl !== 'function') return;
    const q = P.state && Array.isArray(P.state.queue) ? P.state.queue : null;
    if (!q || !q.length) return;

    const nextIdx = P.peekNext(true);
    if (nextIdx == null || !q[nextIdx]) return;
    const nextTrack = q[nextIdx];
    const nextKey = trackCacheKey(nextTrack, '');
    if (!nextKey || (activeSong && activeSong.key === nextKey)) return;

    const existing = findCachedSong(nextKey, '');
    if (existing && existing.chunks.size >= existing.numChunks) {
      state.prefetchRunning = false;
      state.prefetchName = nextTrack.name || nextTrack.title || '下一首';
      state.prefetchPct = 100;
      updateUI();
      return;
    }

    const mySeq = ++prefetchSeq;
    const myPfJobId = `sing_pf_${mySeq}_${Date.now()}`;
    prefetchJobId = myPfJobId;
    state.prefetchRunning = true;
    state.prefetchName = nextTrack.name || nextTrack.title || '下一首';
    state.prefetchPct = existing ? Math.round((existing.chunks.size / Math.max(1, existing.numChunks)) * 100) : 0;
    updateUI();

    try {
      let entry = existing;
      if (!entry) {
        const resolved = await P.resolveTrackUrl(nextTrack);
        if (!state.enabled || mySeq !== prefetchSeq || prefetchJobId !== myPfJobId) return;
        if (!resolved || !resolved.url || resolved.demo || resolved.empty) {
          state.prefetchRunning = false;
          state.prefetchName = '';
          state.prefetchPct = 0;
          updateUI();
          return;
        }
        const decoded = await decodeTo44100(resolved.url);
        if (!state.enabled || mySeq !== prefetchSeq || prefetchJobId !== myPfJobId) return;
        const numChunks = Math.max(1, Math.ceil(Math.max(0, decoded.totalSamples - OVERLAP) / STEP));
        entry = {
          key: nextKey,
          src: resolved.url,
          totalSamples: decoded.totalSamples,
          numChunks,
          origL: decoded.origL,
          origR: decoded.origR,
          chunks: new Map(),
        };
        rememberCache(nextKey, entry);
      }

      for (let idx = 0; idx < entry.numChunks; idx++) {
        if (!state.enabled || mySeq !== prefetchSeq || prefetchJobId !== myPfJobId || schedulerRunning) break;
        if (entry.chunks.has(idx)) continue;

        const start = idx * STEP;
        const validLen = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
        const sliceL = new Float32Array(CHUNK_SAMPLES);
        const sliceR = new Float32Array(CHUNK_SAMPLES);
        sliceL.set(entry.origL.subarray(start, start + validLen));
        sliceR.set(entry.origR.subarray(start, start + validLen));

        const res = await api.separateChunk({
          jobId: myPfJobId,
          chunkIndex: idx,
          sampleRate: SAMPLE_RATE,
          left: sliceL,
          right: sliceR,
        });
        if (!res || res.canceled || mySeq !== prefetchSeq || prefetchJobId !== myPfJobId) break;

        const instL = res.instLeft instanceof Float32Array
          ? res.instLeft
          : new Float32Array(res.instLeft.buffer, res.instLeft.byteOffset, Math.floor(res.instLeft.byteLength / 4));
        const instR = res.instRight instanceof Float32Array
          ? res.instRight
          : new Float32Array(res.instRight.buffer, res.instRight.byteOffset, Math.floor(res.instRight.byteLength / 4));

        entry.chunks.set(idx, {
          instL: instL.subarray(0, validLen).slice(),
          instR: instR.subarray(0, validLen).slice(),
        });
        state.prefetchPct = Math.round((entry.chunks.size / Math.max(1, entry.numChunks)) * 100);
        updateUI();
        await sleep(PREFETCH_YIELD_MS);
      }
    } catch {
      /* 后台预解失败静默忽略，切歌时照常按需解码 */
    } finally {
      if (mySeq === prefetchSeq) {
        state.prefetchRunning = false;
        if (prefetchJobId === myPfJobId) prefetchJobId = '';
        updateUI();
      }
    }
  }

  async function cancelActiveJob() {
    await cancelPrefetchJob();
    const prev = activeJobId;
    activeJobId = '';
    const api = getDesktopSing();
    if (prev && api && typeof api.cancelJob === 'function') {
      try { await api.cancelJob(prev); } catch { /* ignore */ }
    }
  }

  async function prepareCurrentTrack() {
    if (!state.enabled) return;
    await cancelActiveJob();
    const meta = currentTrackMeta();
    state.trackName = meta.artist ? `${meta.name} · ${meta.artist}` : meta.name;
    state.trackSrc = meta.src;
    state.error = '';

    if (!meta.src || !meta.audio) {
      workletHasSong = false;
      activeSong = null;
      state.aiActive = false;
      state.progressPct = 0;
      state.doneCount = 0;
      state.totalChunks = 0;
      syncAudioRouting();
      updateUI();
      return;
    }

    /* 手机 / 零内存轻量模式：直接复用 WebAudio 实时流，严禁整首拉取和 PCM 解码 */
    if (isLiveLiteMode()) {
      const B = getBeat();
      try {
        if (B) {
          B.attach(meta.audio);
          await B.resume();
        }
      } catch { /* ignore */ }
      state.decoding = false;
      state.separating = false;
      state.aiActive = false;
      state.backend = 'lite';
      state.progressPct = 0;
      state.doneCount = 0;
      state.totalChunks = 0;
      syncAudioRouting();
      updateUI();
      return;
    }

    bindAudioEvents(meta.audio);
    const myJobId = `sing_${++activeJobSeq}_${Date.now()}`;
    activeJobId = myJobId;

    try {
      await ensureWorklet();
      if (!state.enabled || activeJobId !== myJobId) return;

      let entry = findCachedSong(meta.cacheKey, meta.src);
      if (entry) {
        entry.src = meta.src;
        if (meta.cacheKey) entry.key = meta.cacheKey;
        rememberCache(meta.cacheKey || meta.src, entry);
      }
      if (!entry) {
        state.decoding = true;
        state.aiActive = false;
        state.progressPct = 0;
        workletHasSong = false;
        syncAudioRouting(); // 解码期间让原 <audio> 正常出声，零断音
        updateUI();

        const decoded = await decodeTo44100(meta.src);
        if (!state.enabled || activeJobId !== myJobId) {
          state.decoding = false;
          updateUI();
          return;
        }
        const numChunks = Math.max(1, Math.ceil(Math.max(0, decoded.totalSamples - OVERLAP) / STEP));
        entry = {
          key: meta.cacheKey || meta.src,
          src: meta.src,
          totalSamples: decoded.totalSamples,
          numChunks,
          origL: decoded.origL,
          origR: decoded.origR,
          chunks: new Map(),
        };
        rememberCache(entry.key, entry);
        state.decoding = false;
      }

      activeSong = entry;
      state.doneCount = entry.chunks.size;
      state.totalChunks = entry.numChunks;
      state.progressPct = Math.round((entry.chunks.size / Math.max(1, entry.numChunks)) * 100);
      feedSongToWorklet(entry);
      updateUI();

      /* 启动后台 GPU 分块推理（若尚有未分块）；若已 100% 命中预解缓存，立即转空闲预解下一首 */
      if (entry.chunks.size < entry.numChunks) {
        runChunkScheduler(myJobId, entry);
      } else {
        state.separating = false;
        updateUI();
        scheduleNextTrackPrefetch();
      }
    } catch (err) {
      state.decoding = false;
      state.error = (err && err.message) ? err.message : '音频加载失败';
      logSing('error', `人声跟唱准备失败: ${state.trackName}`, state.error);
      workletHasSong = false;
      syncAudioRouting();
      updateUI();
    }
  }

  /* --------------------------------------------------------------------------
   * 4. 对外控制 API
   * -------------------------------------------------------------------------- */
  async function refreshBackendStatus() {
    const api = getDesktopSing();
    if (!api) {
      state.backend = 'fallback';
      state.modelReady = false;
      updateUI();
      return;
    }
    try {
      const st = await api.getStatus();
      if (st) {
        state.modelReady = !!st.modelReady;
        state.downloading = !!st.downloading;
        state.downloadPct = st.downloadPct || 0;
        if (st.backend && st.backend !== 'none') state.backend = st.backend;
        if (st.avgChunkMs) state.avgChunkMs = st.avgChunkMs;
      }
    } catch { /* ignore */ }
    updateUI();
  }

  async function setEnabled(on) {
    const next = !!on;
    if (next === state.enabled) {
      updateUI();
      return;
    }
    state.enabled = next;
    state.error = '';

    if (next) {
      /* 如果滑块之前拉在 100%，打开跟唱时贴心落到 25% 原唱垫音 */
      if (state.vocalLevel >= 0.98) {
        state.vocalLevel = 0.25;
        savePref();
      }
      if (!isLiveLiteMode()) startSyncLoop();
      updateUI();
      await refreshBackendStatus();
      const api = getDesktopSing();
      if (!isLiveLiteMode() && api && state.modelReady && typeof api.warmup === 'function') {
        api.warmup().then((st) => {
          if (st && st.backend && st.backend !== 'none') state.backend = st.backend;
          updateUI();
        }).catch(() => { /* ignore */ });
      }
      prepareCurrentTrack();
    } else {
      stopSyncLoop();
      await cancelActiveJob();
      state.decoding = false;
      state.separating = false;
      state.aiActive = false;
      syncAudioRouting();
      updateUI();
    }
  }

  function setVocalLevel(v) {
    state.vocalLevel = clamp01(v);
    savePref();
    if (!state.enabled && state.vocalLevel < 0.99) {
      setEnabled(true);
      return;
    }
    syncAudioRouting();
    updateUI();
  }

  function open() {
    ensureSheet();
    refreshBackendStatus();
    state.sheetOpen = true;
    if (sheetEl) {
      sheetEl.hidden = false;
      requestAnimationFrame(() => {
        if (state.sheetOpen && sheetEl) sheetEl.classList.add('is-open');
      });
    }
    updateUI();
  }

  function close() {
    state.sheetOpen = false;
    if (sheetEl) {
      sheetEl.classList.remove('is-open');
      setTimeout(() => {
        if (!state.sheetOpen && sheetEl) sheetEl.hidden = true;
      }, 220);
    }
  }

  function toggle() {
    if (state.sheetOpen) close();
    else open();
  }

  /* --------------------------------------------------------------------------
   * 5. UI 渲染：A) 沉浸胶囊「播控」内嵌行   B) 悬浮跟唱卡
   * -------------------------------------------------------------------------- */
  function computeStatusSummary() {
    const mobile = isMobileEnv();
    const lite = isLiveLiteMode();
    if (!state.enabled) {
      return {
        shortTag: '跟唱',
        badge: '未开启',
        cls: '',
        foot: mobile
          ? '手机轻量实时模式（0MB 额外内存 · 保留鼓点与伴奏，随时可关）'
          : (state.modelReady
            ? '已就绪 · DirectML GPU 实时分轨（MDX-Net）'
            : (getDesktopSing() ? '开启后将自动下载 63MB AI 模型并启用 GPU 分轨' : '零缓存实时降人声（桌面客户端支持 GPU 高清分轨）')),
      };
    }
    if (state.error) {
      return {
        shortTag: '降人声',
        badge: '实时降人声',
        cls: 'is-busy',
        foot: state.error,
      };
    }
    if (lite) {
      return {
        shortTag: mobile ? '轻量跟唱' : '实时降人声',
        badge: mobile ? '实时轻量模式' : '实时降人声',
        cls: 'is-ai',
        foot: mobile
          ? '零缓存实时流处理（≈0MB 内存 · 低功耗），保留 220Hz 以下鼓点低频'
          : '零缓存实时降人声运行中；在桌面客户端中可启用 GPU 高清 AI 分轨',
      };
    }
    if (state.downloading) {
      return {
        shortTag: `下载 ${state.downloadPct}%`,
        badge: `下载模型 ${state.downloadPct}%`,
        cls: 'is-busy',
        foot: '首次使用正在自动下载 AI 分轨模型（约 63MB），期间已启用实时降人声',
      };
    }
    if (state.decoding) {
      return {
        shortTag: '解码中',
        badge: '正在解码音频…',
        cls: 'is-busy',
        foot: '正在读取当前歌曲并启动后台 GPU 抢跑分轨…',
      };
    }
    if (!getDesktopSing()) {
      return {
        shortTag: '实时降人声',
        badge: '相位降人声',
        cls: 'is-busy',
        foot: '完全退出托盘并重启 LIZI 后即可启用 RX 5600 XT DirectML GPU 高清 AI 分轨',
      };
    }
    const gpuName = state.backend === 'dml' ? 'DirectML GPU' : (state.backend === 'cpu' ? 'CPU' : 'GPU');
    const msPart = state.avgChunkMs ? ` · ${state.avgChunkMs}ms/块` : '';
    if (state.progressPct >= 100 && state.totalChunks > 0) {
      const pfNote = state.prefetchRunning && state.prefetchName
        ? ` · 空闲预解下一首「${state.prefetchName}」${state.prefetchPct}%`
        : (state.prefetchPct >= 100 && state.prefetchName
          ? ` · 下一首「${state.prefetchName}」已预解就绪`
          : '，任意拖动进度条零延迟');
      return {
        shortTag: 'AI 伴奏',
        badge: `${gpuName} · 100%`,
        cls: 'is-ai',
        foot: `整首 AI 伴奏已就绪（${gpuName}${msPart}）${pfNote}`,
      };
    }
    if (state.aiActive) {
      return {
        shortTag: `AI ${state.progressPct}%`,
        badge: `${gpuName} · ${state.progressPct}%`,
        cls: 'is-ai',
        foot: `${gpuName} 后台超前分轨中（${state.doneCount}/${state.totalChunks} 块${msPart}）`,
      };
    }
    return {
      shortTag: `分轨 ${state.progressPct}%`,
      badge: `GPU 抢跑中 ${state.progressPct}%`,
      cls: 'is-busy',
      foot: `正在优先分离当前播放进度（${gpuName}${msPart}），就绪后自动平滑切入 AI 伴奏`,
    };
  }

  function updateUI() {
    const pct = Math.round(state.vocalLevel * 100);
    const sum = computeStatusSummary();

    if (inlineBtn) {
      inlineBtn.classList.toggle('is-on', state.enabled);
      inlineBtn.setAttribute('aria-pressed', String(state.enabled));
      inlineBtn.title = state.enabled ? `人声跟唱：开（人声 ${pct}%）` : '人声跟唱（AI 伴奏 / 原唱滑块）';
    }
    if (inlineBar) {
      inlineBar.hidden = !state.enabled;
    }
    if (inlineTag) {
      inlineTag.classList.toggle('is-ai', sum.cls === 'is-ai');
      inlineTag.classList.toggle('is-busy', sum.cls === 'is-busy');
    }
    if (inlineTagText) inlineTagText.textContent = sum.shortTag;
    if (inlineRange) {
      inlineRange.value = String(pct);
      inlineRange.style.setProperty('--sing-pct', `${pct}%`);
    }
    if (inlineVal) inlineVal.textContent = `${pct}%`;
    if (inlineAiProg) inlineAiProg.style.width = `${state.progressPct}%`;
    inlineChips.forEach((b) => {
      const target = Number(b.dataset.singPreset);
      b.classList.toggle('is-on', Math.abs(pct - target) <= 2);
    });

    if (sheetEl) {
      if (sheetSw) {
        sheetSw.classList.toggle('is-on', state.enabled);
        sheetSw.setAttribute('aria-checked', String(state.enabled));
      }
      if (sheetSub) {
        sheetSub.textContent = state.backend === 'dml'
          ? 'DirectML GPU · MDX-Net Inst HQ'
          : 'Apple Music Sing 模式 · 原唱滑块';
      }
      const meta = currentTrackMeta();
      if (sheetTrackName) {
        sheetTrackName.textContent = meta.artist ? `${meta.name} · ${meta.artist}` : meta.name;
      }
      if (sheetBadge) {
        sheetBadge.textContent = sum.badge;
        sheetBadge.classList.toggle('is-ai', sum.cls === 'is-ai');
        sheetBadge.classList.toggle('is-busy', sum.cls === 'is-busy');
      }
      if (sheetBarFill) sheetBarFill.style.width = `${state.enabled ? state.progressPct : 0}%`;
      if (sheetRange) {
        sheetRange.value = String(pct);
        sheetRange.style.setProperty('--sing-pct', `${pct}%`);
      }
      if (sheetVal) sheetVal.textContent = `${pct}%`;
      if (sheetFootText) sheetFootText.textContent = sum.foot;
      if (sheetDlBtn) {
        sheetDlBtn.hidden = !(getDesktopSing() && !state.modelReady && !state.downloading);
      }
      sheetChips.forEach((b) => {
        const target = Number(b.dataset.singPreset);
        b.classList.toggle('is-on', state.enabled && Math.abs(pct - target) <= 2);
      });
    }
  }

  function bindScrubGuard(rangeEl) {
    if (!rangeEl) return;
    rangeEl.addEventListener('pointerdown', () => {
      window.__LIZI_SING_SCRUBBING = true;
    });
    const endScrub = () => {
      if (window.__LIZI_SING_SCRUBBING) window.__LIZI_SING_SCRUBBING = false;
    };
    window.addEventListener('pointerup', endScrub, { passive: true });
    window.addEventListener('pointercancel', endScrub, { passive: true });
  }

  function mountInlineControls() {
    const popPlay = document.getElementById('imm-pop-play');
    const toolsRow = popPlay && popPlay.querySelector('.imm-play__tools');
    const progRow = popPlay && popPlay.querySelector('.imm-play__prog');
    if (!popPlay || !toolsRow || !progRow) return;
    if (document.getElementById('imm-play-sing')) return;

    inlineBtn = document.createElement('button');
    inlineBtn.className = 'imm-play__ic';
    inlineBtn.id = 'imm-play-sing';
    inlineBtn.type = 'button';
    inlineBtn.setAttribute('aria-pressed', 'false');
    inlineBtn.setAttribute('aria-label', '人声跟唱');
    inlineBtn.title = '人声跟唱（AI 伴奏 / 原唱滑块）';
    inlineBtn.innerHTML = MIC_SVG;

    const muteBtn = document.getElementById('imm-play-mute');
    if (muteBtn && muteBtn.parentNode === toolsRow) toolsRow.insertBefore(inlineBtn, muteBtn);
    else toolsRow.appendChild(inlineBtn);

    inlineBtn.addEventListener('click', () => {
      setEnabled(!state.enabled);
    });

    inlineBar = document.createElement('div');
    inlineBar.className = 'imm-play__singbar';
    inlineBar.id = 'imm-play-singbar';
    inlineBar.hidden = true;
    inlineBar.innerHTML = `
      <span class="imm-sing__tag" id="imm-sing-tag" title="点击打开完整人声跟唱面板" style="cursor:pointer">
        <i class="imm-sing__dot" aria-hidden="true"></i>
        <span id="imm-sing-tag-text">跟唱</span>
      </span>
      <div class="imm-sing__slider-wrap">
        <span class="imm-sing__ai-prog" aria-hidden="true"><i id="imm-sing-ai-prog"></i></span>
        <input class="imm-sing__range" id="imm-sing-range" type="range" min="0" max="100" step="1" value="25" aria-label="人声音量">
      </div>
      <span class="imm-sing__val" id="imm-sing-val">25%</span>
      <div class="imm-sing__presets">
        <button type="button" class="imm-sing__chip" data-sing-preset="0">伴奏</button>
        <button type="button" class="imm-sing__chip" data-sing-preset="25">垫音</button>
        <button type="button" class="imm-sing__chip" data-sing-preset="100">原唱</button>
      </div>`;

    popPlay.insertBefore(inlineBar, progRow);
    inlineTag = inlineBar.querySelector('#imm-sing-tag');
    inlineTagText = inlineBar.querySelector('#imm-sing-tag-text');
    inlineRange = inlineBar.querySelector('#imm-sing-range');
    inlineVal = inlineBar.querySelector('#imm-sing-val');
    inlineAiProg = inlineBar.querySelector('#imm-sing-ai-prog');
    inlineChips = Array.from(inlineBar.querySelectorAll('[data-sing-preset]'));

    if (inlineTag) inlineTag.addEventListener('click', () => open());
    if (inlineRange) {
      bindScrubGuard(inlineRange);
      inlineRange.addEventListener('input', () => {
        setVocalLevel(Number(inlineRange.value) / 100);
      });
    }
    inlineChips.forEach((b) => {
      b.addEventListener('click', () => {
        setVocalLevel(Number(b.dataset.singPreset) / 100);
      });
    });
  }

  function ensureSheet() {
    if (sheetEl) return sheetEl;
    sheetEl = document.createElement('section');
    sheetEl.className = 'sing-sheet';
    sheetEl.id = 'lizi-sing-sheet';
    sheetEl.setAttribute('role', 'dialog');
    sheetEl.setAttribute('aria-modal', 'false');
    sheetEl.setAttribute('aria-label', 'AI 人声跟唱');
    sheetEl.hidden = true;
    sheetEl.innerHTML = `
      <header class="sing-sheet__head">
        <div class="sing-sheet__title-wrap">
          <span class="sing-sheet__ico">${MIC_SVG}</span>
          <div>
            <div class="sing-sheet__title">人声跟唱</div>
            <div class="sing-sheet__sub" id="sing-sheet-sub">Apple Music Sing 模式 · 原唱滑块</div>
          </div>
        </div>
        <div class="sing-sheet__head-acts">
          <button type="button" class="sing-sheet__sw" id="sing-sheet-sw" role="switch" aria-checked="false" aria-label="开启人声跟唱"></button>
          <button type="button" class="sing-sheet__close" id="sing-sheet-close" aria-label="关闭">×</button>
        </div>
      </header>
      <div class="sing-sheet__track">
        <div class="sing-sheet__trow">
          <span class="sing-sheet__tname" id="sing-sheet-tname">未播放</span>
          <span class="sing-sheet__badge" id="sing-sheet-badge">未开启</span>
        </div>
        <div class="sing-sheet__bar" aria-hidden="true"><i id="sing-sheet-bar"></i></div>
      </div>
      <div class="sing-sheet__fader">
        <div class="sing-sheet__fhead">
          <span class="sing-sheet__flbl">原唱人声音量</span>
          <span class="sing-sheet__fval" id="sing-sheet-val">25%</span>
        </div>
        <div class="imm-sing__slider-wrap">
          <span class="imm-sing__ai-prog" aria-hidden="true"><i></i></span>
          <input class="imm-sing__range" id="sing-sheet-range" type="range" min="0" max="100" step="1" value="25" aria-label="原唱人声音量">
        </div>
        <div class="sing-sheet__presets">
          <button type="button" class="imm-sing__chip" data-sing-preset="0">纯伴奏 0%</button>
          <button type="button" class="imm-sing__chip" data-sing-preset="20">轻垫音 20%</button>
          <button type="button" class="imm-sing__chip" data-sing-preset="40">跟唱 40%</button>
          <button type="button" class="imm-sing__chip" data-sing-preset="100">原唱 100%</button>
        </div>
      </div>
      <footer class="sing-sheet__foot">
        <span id="sing-sheet-foot">已就绪</span>
        <button type="button" class="sing-sheet__dlbtn" id="sing-sheet-dl" hidden>下载 AI 模型</button>
      </footer>`;

    document.body.appendChild(sheetEl);
    sheetSw = sheetEl.querySelector('#sing-sheet-sw');
    sheetSub = sheetEl.querySelector('#sing-sheet-sub');
    sheetTrackName = sheetEl.querySelector('#sing-sheet-tname');
    sheetBadge = sheetEl.querySelector('#sing-sheet-badge');
    sheetBarFill = sheetEl.querySelector('#sing-sheet-bar');
    sheetRange = sheetEl.querySelector('#sing-sheet-range');
    sheetVal = sheetEl.querySelector('#sing-sheet-val');
    sheetFootText = sheetEl.querySelector('#sing-sheet-foot');
    sheetDlBtn = sheetEl.querySelector('#sing-sheet-dl');
    sheetChips = Array.from(sheetEl.querySelectorAll('[data-sing-preset]'));

    sheetSw.addEventListener('click', () => setEnabled(!state.enabled));
    sheetEl.querySelector('#sing-sheet-close').addEventListener('click', close);
    sheetRange.addEventListener('input', () => {
      setVocalLevel(Number(sheetRange.value) / 100);
    });
    sheetChips.forEach((b) => {
      b.addEventListener('click', () => {
        const v = Number(b.dataset.singPreset) / 100;
        if (!state.enabled) {
          state.vocalLevel = v;
          savePref();
          setEnabled(true);
        } else {
          setVocalLevel(v);
        }
      });
    });
    if (sheetDlBtn) {
      sheetDlBtn.addEventListener('click', async () => {
        const api = getDesktopSing();
        if (!api) return;
        try {
          state.downloading = true;
          updateUI();
          await api.ensureModel();
          await refreshBackendStatus();
        } catch (err) {
          state.error = (err && err.message) ? err.message : '模型下载失败';
          state.downloading = false;
          updateUI();
        }
      });
    }
    return sheetEl;
  }

  /* --------------------------------------------------------------------------
   * 6. 生命周期绑定（监听切歌、主进程模型下载进度）
   * -------------------------------------------------------------------------- */
  function init() {
    mountInlineControls();

    const P = getPlayer();
    if (P && typeof P.on === 'function') {
      P.on('trackchange', () => {
        if (state.enabled) {
          /* 等 audio.src 更新到新歌后再启动解码 */
          setTimeout(() => {
            if (state.enabled) prepareCurrentTrack();
          }, 80);
        } else {
          updateUI();
        }
      });
      P.on('playstate', () => {
        if (state.enabled) {
          pushClockSync(false);
          syncAudioRouting();
        }
      });
    }

    const api = getDesktopSing();
    if (api && typeof api.onProgress === 'function') {
      api.onProgress((p) => {
        if (!p) return;
        if (p.stage === 'downloading') {
          state.downloading = true;
          state.downloadPct = Math.round(p.pct || 0);
        } else if (p.stage === 'ready') {
          state.downloading = false;
          state.modelReady = true;
          if (p.backend) state.backend = p.backend;
        } else if (p.stage === 'error') {
          state.downloading = false;
          state.error = p.error || '模型准备失败';
          logSing('error', 'AI 分轨模型准备失败', state.error);
        }
        updateUI();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.sheetOpen) close();
    });

    refreshBackendStatus();
    updateUI();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  return {
    open,
    close,
    toggle,
    setEnabled,
    setVocalLevel,
    getState: () => ({ ...state }),
  };
})();
