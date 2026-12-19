/* ==========================================================================
   public/tools/voiceswap/voiceswap.js —— LIZI AI 换声工坊（A+B 双引擎）
   --------------------------------------------------------------------------
   架构：
     1. 复用现有 MDX-Net GPU 分轨（window.__desktop.sing）拿到伴奏 inst 与原唱干声 vocal
        （按歌曲缓存伴奏/干声，切换不同音色或重调半音时 0ms 跳过重复分轨！）
     2. 模式 1（RVC v2 极速音色库）：
        预设「咕咕嘎嘎」「曼波」（按需从 GitHub 自动下载）+ 用户导入本地 .onnx，优先从当前播放头抢跑换声，
        算完一块立刻经 AudioWorklet 零相位漂移混音开唱，关掉工坊浮层后仍可留在 60fps 舞台继续听！
     3. 模式 2（Seed-VC v2 零样本克隆）：
        上传本地音频或麦克风现录 10~20s 干声（支持保存为常用参考音色槽，如「奶蛙」），
        整首生成，完成后仅限本机试听。
   ========================================================================== */
window.LIZI_VOICE_SWAP = (() => {
  'use strict';

  const SAMPLE_RATE = 44100;
  const CHUNK_SAMPLES = 261120;         // 与 vocal-sep.js 严格对齐 (~5.921s)
  const OVERLAP = 32768;                // ~0.743s Hann 重叠交叉淡化
  const STEP = CHUNK_SAMPLES - OVERLAP; // 228352 (~5.178s)
  const TRIM_EDGE = 2048;

  const SCRIPT_URL = (() => {
    const s = document.currentScript || document.querySelector('script[src*="tools/voiceswap/voiceswap.js"]');
    if (s && s.src) return s.src;
    try { return new URL('tools/voiceswap/voiceswap.js', document.baseURI).href; }
    catch { return 'tools/voiceswap/voiceswap.js'; }
  })();
  const WORKLET_URL = (() => {
    try { return new URL('voiceswap-worklet.js', SCRIPT_URL).href; }
    catch { return 'tools/voiceswap/voiceswap-worklet.js'; }
  })();
  const AVATAR_URLS = {
    tomori: (() => { try { return new URL('avatars/tomori.png', SCRIPT_URL).href; } catch { return 'tools/voiceswap/avatars/tomori.png'; } })(),
    manbo: (() => { try { return new URL('avatars/manbo.png', SCRIPT_URL).href; } catch { return 'tools/voiceswap/avatars/manbo.png'; } })(),
  };

  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }
  function getBeat() {
    try { return (typeof Beat !== 'undefined' && Beat) || window.__LIZI_BEAT || null; }
    catch { return window.__LIZI_BEAT || null; }
  }
  function getAPI() {
    try { return (typeof API !== 'undefined' && API) || window.API || null; }
    catch { return window.API || null; }
  }
  function getDesktopSing() {
    return (window.__desktop && window.__desktop.sing) ? window.__desktop.sing : null;
  }
  function getDesktopSwap() {
    return (window.__desktop && window.__desktop.voiceSwap) ? window.__desktop.voiceSwap : null;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? '0' : ''}${r}`;
  }
  function toFloat32(v) {
    if (v instanceof Float32Array) return v;
    if (ArrayBuffer.isView(v)) return new Float32Array(v.buffer, v.byteOffset, Math.floor(v.byteLength / 4));
    if (v instanceof ArrayBuffer) return new Float32Array(v);
    return new Float32Array(0);
  }

  /* ---- 状态 ---- */
  const VIEW_KEY = 'lizi.voiceswap.dev.view';
  const NOTICE_VERSION = '2026.12.15-3';
  const DISCLAIMER_KEY = 'lizi.voiceswap.consent.v2';
  const RELAY_PALETTE = ['#fa2d48', '#2563eb', '#10b981', '#f59e0b', '#8b5cf6', '#06b6d4', '#ec4899'];
  const savedView = (() => {
    try { return localStorage.getItem(VIEW_KEY) === 'studio' ? 'studio' : 'player'; }
    catch { return 'player'; }
  })();

  const state = {
    open: false,
    viewMode: savedView,    // 'player' (极简播放页) | 'studio' (专业台)
    mode: 'rvc',            // 'rvc' | 'relay' | 'feat' | 'seedvc'
    active: false,          // 是否正在接管播放（播放换声版）
    compareOrig: false,
    swapPlayingActive: false,
    autoChainVoice: false,  // 切歌或自然播完下一首时自动继续用当前角色换声
    disclaimerOpen: false,

    // 模型与后端状态
    desktopReady: false,
    rvcBaseReady: false,
    rvcBaseFiles: [],
    seedVcReady: false,
    diarizeReady: false,
    downloading: false,
    downloadingKind: '',
    downloadPct: 0,
    downloadLabel: '',
    backend: 'none',

    // 模式 1 参数
    voices: [],
    selectedVoiceId: 'tomori',
    pitchMode: 'auto',      // 'auto' | 'manual'
    pitchManual: 0,         // -12 .. +12
    rmsMixRate: 0.72,
    reverbMix: 0.12,

    // 分段轮唱（一个音色唱一个 Part：默认每 4 句轮换，支持自定义句数/时长/单段改音色/切分）
    relayTrackKey: '',
    relaySplitMode: 'lyric', // 'lyric' | 'time'
    relayLinesPerPart: 4,    // 1..32
    relaySecPerPart: 15,     // 5..60
    relayLineup: [
      { voiceId: 'tomori', pitch: 'auto' },
      { voiceId: 'manbo', pitch: 'auto' },
    ],
    relayParts: [],          // [{ startSec, endSec, voiceId, pitch, lineCount, previewText, manualVoice }]
    relayShiftSummary: '',
    relayActivePartIdx: -1,

    // 独立模式：双人 Feat（多音色声纹分轨）
    featTrackKey: '',
    featDetecting: false,
    featResult: null,       // { detectedSpeakers, artistCount, separationDist, silhouette, minorRatio, reason }
    featSegments: [],       // [{ index, startSample, endSample, startSec, endSec, speaker: 0|1|-1, clusterLabel, scoreDiff, manualLocked }]
    featForceMode: 'auto',  // 'auto' | 'dual' | 'solo'
    featSensitivity: 50,    // 0 .. 100
    featVoiceA: 'tomori',
    featVoiceB: 'manbo',
    featPitchA: 'auto',     // 'auto' | '-12' | '0' | '12'
    featPitchB: 'auto',     // 'auto' | '-12' | '0' | '12'
    featShiftSummary: '',

    // 模式 2 参数
    refClips: [],
    selectedRefId: '',
    activeRefName: '',
    activeRefDuration: 0,
    activeRefPcm: null,     // Float32Array (44.1kHz mono)
    activeRefKey: '',
    recording: false,
    recordSec: 0,

    seedSteps: 15,          // 10 | 15 | 25

    // 混音参数
    vocalGain: 1.0,
    instGain: 1.0,

    // 当前运行与统计
    running: false,
    phaseText: '就绪',
    progressPct: 0,
    sepDone: 0,
    swapDone: 0,
    totalChunks: 0,
    avgChunkMs: 0,
    detectedF0: 0,
    appliedPitch: 0,
    error: '',
    info: '',

    // 当前曲目信息
    trackKey: '',
    trackSrc: '',
    trackName: '未播放曲目',
    trackArtist: '',
    trackCover: '',
    trackDuration: 0,
  };

  /* ---- 音频缓存与管线对象 ---- */
  let rootEl = null;
  let unsubProgress = null;
  let workletNode = null;
  let workletReadyPromise = null;
  let workletBoundCtx = null;
  let mutedAudioEl = null;
  let boundAudioEl = null;
  let syncTimer = 0;
  let rafTimeline = 0;

  let currentJobId = '';
  let jobSeq = 0;
  let autoChainTimer = 0;
  let trackSourceReadyKey = '';
  let pendingAutoChainKey = '';
  const trackUrlOwner = new Map(); // url -> trackKey（严防切歌瞬间旧 audio URL 被误当新歌解码串台）

  // 播放页同步歌词状态、60fps 阻尼弹簧滚动 & 原地搜歌/队列状态
  let playerEventsBound = false;
  let vspLySig = '';
  let vspActiveLyIdx = -1;
  let vspActiveCharIdx = -1;
  let vspUserScrollAt = 0;
  let vspLyTargetScroll = 0;
  let vspLyCurScroll = 0;
  let vspLyLastTs = 0;
  let vspLyHasTarget = false;
  let vspLastPortraitSig = '';
  let vspLastThumbCover = null;
  let vspLastDockSig = '';

  let vspSearchSource = 'netease'; // 'netease' | 'qq' | 'kugou' | 'local'
  let vspSearchQuery = '';
  let vspSearchResults = [];
  let vspSearchBusy = false;
  let vspSearchErr = '';
  let vspSearchTimer = 0;
  let vspSearchSeq = 0;
  let vspSearchOpen = false;
  let vspQueueOpen = false;

  // 按曲目缓存：解码后的 origL/R + MDX-Net 分轨后的 instChunks（换音色时免重复分轨！）
  const songCache = new Map(); // trackKey -> { key, src, totalSamples, numChunks, origL, origR, instChunks: Map<idx, {instL, instR}>, swapChunks: Map<idx, {swapL, swapR}>, swapTag: string }
  let activeSong = null;

  // 录音状态
  let recStream = null;
  let recAudioCtx = null;
  let recNode = null;
  let recChunks = [];
  let recTimer = 0;

  function currentTrackMeta() {
    const P = getPlayer();
    const a = P && P.audio;
    // 必须优先读 a.src 而非 a.currentSrc！HTML5 规范中 audio.src=newUrl 后
    // audio.currentSrc 在异步加载完成前仍残留上一首歌的 URL，读反了必然导致串台！
    const src = (a && (a.src || a.currentSrc)) || '';
    const q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : null;
    const tr = q && P.state.index >= 0 ? q[P.state.index] : null;
    const name = tr ? (tr.name || tr.title || '当前曲目') : (src ? '当前曲目' : '未播放曲目');
    const artist = tr ? (tr.artists || tr.artist || '') : '';
    const cover = tr ? (tr.cover || tr.pic || tr.picUrl || '') : '';
    const id = tr ? (tr.id != null ? tr.id : (tr.mid != null ? tr.mid : tr.hash)) : '';
    const key = id !== '' && id != null ? `${tr.source || 'netease'}:${id}` : src;
    const duration = (a && Number.isFinite(a.duration) && a.duration > 0) ? a.duration : 0;
    return { audio: a, src, track: tr, key, name, artist, cover, duration };
  }

  function isUrlOwnedByOther(url, key) {
    if (!url || !key) return false;
    const owner = trackUrlOwner.get(url);
    return !!(owner && owner !== key);
  }

  /* --------------------------------------------------------------------------
   * 1. AudioWorklet 路由与时钟锁相
   * -------------------------------------------------------------------------- */
  async function ensureWorklet() {
    const P = getPlayer();
    const B = getBeat();
    if (!P || !B) throw new Error('播放器尚未就绪');
    if (P.audio) B.attach(P.audio);
    await B.resume();
    const ctx = B.context;
    const busIn = B.busIn;
    if (!ctx || !busIn) throw new Error('Web Audio 尚未初始化');
    if (workletNode && workletBoundCtx === ctx) return workletNode;
    if (workletReadyPromise && workletBoundCtx === ctx) return workletReadyPromise;

    workletBoundCtx = ctx;
    workletReadyPromise = (async () => {
      await ctx.audioWorklet.addModule(WORKLET_URL);
      const node = new AudioWorkletNode(ctx, 'lizi-voiceswap-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.connect(busIn);
      node.port.onmessage = (e) => {
        const d = e && e.data;
        if (d && d.type === 'swapActive') {
          state.swapPlayingActive = !!d.active && state.active && !getPlayer()?.audio?.paused;
          renderTopStatus();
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

  function setDeckGain(audioEl, val) {
    const B = getBeat();
    if (!B || !audioEl) return;
    const g = B.deckGain(audioEl);
    const ctx = B.context;
    if (!g || !ctx) return;
    const now = ctx.currentTime;
    try {
      g.gain.cancelScheduledValues(now);
      g.gain.setTargetAtTime(val, now, 0.008);
    } catch {
      g.gain.value = val;
    }
  }

  function restoreDeck() {
    if (mutedAudioEl) {
      setDeckGain(mutedAudioEl, 1);
      mutedAudioEl = null;
    }
  }

  function pushParamsToWorklet() {
    if (!workletNode) return;
    const P = getPlayer();
    const a = P && P.audio;
    const masterGain = state.active ? (a ? (a.muted ? 0 : Math.max(0, Math.min(1, a.volume))) : 1) : 0;
    workletNode.port.postMessage({
      type: 'params',
      compareOrig: state.compareOrig,
      vocalGain: state.vocalGain,
      instGain: state.instGain,
      masterGain,
    });
  }

  function syncAudioRouting() {
    const P = getPlayer();
    const a = P && P.audio;
    if (mutedAudioEl && mutedAudioEl !== a) restoreDeck();
    if (state.active && a && workletNode) {
      // 若 LIZI Sing 或 LIZI 套混音台正在开启，先自动关掉避免双轨叠加
      if (window.LIZI_SING && typeof window.LIZI_SING.getState === 'function' && window.LIZI_SING.getState().enabled) {
        try { window.LIZI_SING.setEnabled(false); } catch { /* ignore */ }
      }
      if (window.LIZI_MIXSUITE && typeof window.LIZI_MIXSUITE.isActive === 'function' && window.LIZI_MIXSUITE.isActive()) {
        try { window.LIZI_MIXSUITE.stop(); } catch { /* ignore */ }
      }
      setDeckGain(a, 0);
      mutedAudioEl = a;
    } else {
      restoreDeck();
    }
    pushParamsToWorklet();
  }

  function pushClockSync(force) {
    if (!workletNode || !activeSong) return;
    if (force || getPlayer()?.audio?.paused) state.swapPlayingActive = false;
    const meta = currentTrackMeta();
    // 严格校验当前曲目身份，杜绝切歌瞬间旧 Worklet 缓冲反串播放上一首歌
    if (meta.key && activeSong.key !== meta.key) return;
    const a = meta.audio;
    if (!a) return;
    workletNode.port.postMessage({
      type: 'sync',
      playing: state.active && !a.paused && !a.ended,
      timeSec: Number.isFinite(a.currentTime) ? a.currentTime : 0,
      rate: a.playbackRate || 1,
      force: !!force,
    });
  }

  function onAudioEvt() {
    pushClockSync(false);
    syncAudioRouting();
    renderTransport();
    if (state.active || state.running) renderTopStatus();
  }
  function onAudioSeeked() {
    pushClockSync(true);
    if (state.active || state.running) renderTopStatus();
  }

  function bindAudio(a) {
    if (!a || boundAudioEl === a) return;
    unbindAudio();
    boundAudioEl = a;
    a.addEventListener('play', onAudioEvt);
    a.addEventListener('pause', onAudioEvt);
    a.addEventListener('seeked', onAudioSeeked);
    a.addEventListener('ratechange', onAudioEvt);
    a.addEventListener('volumechange', syncAudioRouting);
  }
  function unbindAudio() {
    if (!boundAudioEl) return;
    boundAudioEl.removeEventListener('play', onAudioEvt);
    boundAudioEl.removeEventListener('pause', onAudioEvt);
    boundAudioEl.removeEventListener('seeked', onAudioSeeked);
    boundAudioEl.removeEventListener('ratechange', onAudioEvt);
    boundAudioEl.removeEventListener('volumechange', syncAudioRouting);
    boundAudioEl = null;
  }

  function handleTrackChanged(meta) {
    if (!meta || !meta.key || meta.key === state.trackKey) return;
    // 只有在「AI 换声界面打开中」切歌时才允许自动连唱；
    // 若用户已关闭 AI 换声回到主界面听正常歌曲，立即彻底退出换声并清空 Worklet，绝不劫持主界面听歌！
    const wasSwapping = state.active || state.running;
    const shouldAutoChain = state.open && state.autoChainVoice && state.mode === 'rvc' && !state.compareOrig && wasSwapping;

    if (state.trackKey && state.trackSrc) {
      trackUrlOwner.set(state.trackSrc, state.trackKey);
    }
    trackSourceReadyKey = '';
    pendingAutoChainKey = shouldAutoChain ? meta.key : '';

    state.trackKey = meta.key;
    state.trackSrc = '';
    state.trackName = meta.name;
    state.trackArtist = meta.artist;
    showLyrics=false;
    state.trackCover = meta.cover;
    state.trackDuration = meta.duration;

    // 切歌必须清空 Worklet 里的旧歌 PCM，彻底根绝“播着播着切回上一首 AI 歌”的 bug
    stopActiveSwap(false, shouldAutoChain);

    if (state.featTrackKey && state.featTrackKey !== meta.key) {
      state.featTrackKey = '';
      state.featResult = null;
      state.featSegments = [];
    }
    if (state.relayTrackKey && state.relayTrackKey !== meta.key) {
      state.relayTrackKey = '';
      state.relayParts = [];
      state.relayActivePartIdx = -1;
    }
    vspLySig = '';
    vspActiveLyIdx = -1;
    vspActiveCharIdx = -1;
    vspLyHasTarget = false;
    renderTrackHeader();
    renderFeatMode();
    renderRelayMode();
    syncPlayerLyricsNow();
    renderPlayerView();
    if (vspQueueOpen) renderQueuePopover();
  }

  function handleTrackSourceReady(payload) {
    const meta = currentTrackMeta();
    if (meta.audio) bindAudio(meta.audio);
    if (!meta.key || !meta.src) return;
    if (payload && payload.empty) return;
    // 若 source 事件携带了 track，核对是否与当前曲目一致，防过期异步回调串台
    if (payload && payload.track) {
      const pt = payload.track;
      const pid = pt.id != null ? pt.id : (pt.mid != null ? pt.mid : pt.hash);
      const pKey = pid != null && pid !== '' ? `${pt.source || 'netease'}:${pid}` : '';
      if (pKey && pKey !== meta.key) return;
    }
    if (isUrlOwnedByOther(meta.src, meta.key)) return;

    trackUrlOwner.set(meta.src, meta.key);
    trackSourceReadyKey = meta.key;
    state.trackSrc = meta.src;
    if (meta.duration) state.trackDuration = meta.duration;

    // 等新歌真实播放直链就绪后再启动自动连唱（绝不再错拉上一首歌的残留 audio.src！）
    if (
      state.open
      && state.autoChainVoice
      && state.mode === 'rvc'
      && !state.compareOrig
      && pendingAutoChainKey === meta.key
      && !state.running
    ) {
      pendingAutoChainKey = '';
      if (autoChainTimer) clearTimeout(autoChainTimer);
      const targetKey = meta.key;
      autoChainTimer = setTimeout(() => {
        autoChainTimer = 0;
        if (state.open && state.autoChainVoice && state.mode === 'rvc' && state.trackKey === targetKey && !state.running) {
          startMode1Rvc();
        }
      }, 160);
    }
  }

  function startSyncLoop() {
    if (syncTimer) return;
    syncTimer = setInterval(() => {
      const meta = currentTrackMeta();
      if (meta.audio) bindAudio(meta.audio);
      if (meta.key && meta.key !== state.trackKey) {
        handleTrackChanged(meta);
      } else {
        if (meta.src && !isUrlOwnedByOther(meta.src, meta.key) && trackSourceReadyKey !== meta.key) {
          handleTrackSourceReady({ empty: false });
        }
        if (state.open && meta.key === state.trackKey && meta.cover && state.trackCover !== meta.cover) {
          state.trackCover = meta.cover;
          renderTrackHeader();
        }
        if (meta.duration && !state.trackDuration) {
          state.trackDuration = meta.duration;
          renderTrackHeader();
          renderPlayerView();
        }
      }
      if (state.active) pushClockSync(false);
    }, 260);
  }

  /* --------------------------------------------------------------------------
   * 2. 解码音频（支持当前曲目流 / 本地参考干声任意格式）
   * -------------------------------------------------------------------------- */
  async function decodeArrayBufferTo44100(ab) {
    let decoded;
    if (typeof OfflineAudioContext === 'function') {
      const decCtx = new OfflineAudioContext(2, 1, SAMPLE_RATE);
      decoded = await decCtx.decodeAudioData(ab.slice(0));
    } else {
      const B = getBeat();
      if (!B || !B.context) throw new Error('AudioContext 不可用');
      decoded = await B.context.decodeAudioData(ab.slice(0));
    }
    if (decoded.sampleRate === SAMPLE_RATE) {
      const L = new Float32Array(decoded.getChannelData(0));
      const R = new Float32Array(decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : decoded.getChannelData(0));
      return { L, R, totalSamples: L.length };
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
    return { L, R, totalSamples: L.length };
  }

  async function ensureTrackStreamReady(meta) {
    const isStaleSrc = !!(meta && meta.src && isUrlOwnedByOther(meta.src, meta.key));
    if (meta && meta.src && !isStaleSrc) {
      trackUrlOwner.set(meta.src, meta.key);
      return meta;
    }
    const P = getPlayer();
    if (!P || !meta || !meta.track) {
      throw new Error('请先在播放器中播放一首歌曲');
    }
    /* 刚刷新页面或切歌直链尚在拉取中：等待新歌真实直链就绪（严禁读取已归属旧歌的 URL） */
    state.phaseText = `正在为「${meta.name}」加载播放流…`;
    renderTopStatus();
    if (!meta.src) {
      try {
        if (typeof P.toggle === 'function') P.toggle();
      } catch { /* ignore */ }
    }

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const m = currentTrackMeta();
      if (m.key !== meta.key) throw new Error('曲目已切换');
      const fresh = !!(m.src && !isUrlOwnedByOther(m.src, m.key));
      if (fresh) {
        trackUrlOwner.set(m.src, m.key);
        trackSourceReadyKey = m.key;
        state.trackSrc = m.src;
        state.trackDuration = m.duration || state.trackDuration;
        return m;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    /* 兜底直接向 Player 解析一次音频直链 */
    if (typeof P.resolveTrackUrl === 'function') {
      const resolved = await P.resolveTrackUrl(meta.track);
      if (resolved && resolved.url) {
        return { ...meta, src: resolved.url };
      }
    }
    throw new Error('当前曲目播放直链加载失败，请先点击一次播放再试');
  }

  async function ensureSongDecoded(meta) {
    const readyMeta = await ensureTrackStreamReady(meta);
    if (!readyMeta || !readyMeta.src) throw new Error('请先在播放器中播放一首歌曲');
    const cached = songCache.get(readyMeta.key);
    if (cached && cached.src === readyMeta.src) return cached;

    state.phaseText = '正在解码当前歌曲为 44.1kHz PCM…';
    renderTopStatus();
    const res = await fetch(readyMeta.src);
    if (!res.ok) throw new Error(`读取曲目失败 (HTTP ${res.status})`);
    const ab = await res.arrayBuffer();
    const { L, R, totalSamples } = await decodeArrayBufferTo44100(ab);
    const numChunks = Math.max(1, Math.ceil(Math.max(0, totalSamples - OVERLAP) / STEP));
    const entry = {
      key: readyMeta.key,
      src: readyMeta.src,
      name: readyMeta.name,
      totalSamples,
      numChunks,
      origL: L,
      origR: R,
      instChunks: new Map(),
      swapChunks: new Map(),
      swapTag: '',
    };
    songCache.set(readyMeta.key, entry);
    // 最多缓存 2 首防内存过高
    while (songCache.size > 2) {
      const firstKey = songCache.keys().next().value;
      if (firstKey !== readyMeta.key) songCache.delete(firstKey);
      else break;
    }
    return entry;
  }

  function loadSongIntoWorklet(entry, resetSwap) {
    if (!workletNode || !entry) return;
    const P = getPlayer();
    const a = P && P.audio;
    if (resetSwap) {
      const cL = new Float32Array(entry.origL);
      const cR = new Float32Array(entry.origR);
      workletNode.port.postMessage(
        {
          type: 'load',
          sampleRate: SAMPLE_RATE,
          totalSamples: entry.totalSamples,
          origL: cL,
          origR: cR,
          startTime: (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0,
          playing: !!(a && !a.paused && !a.ended),
          rate: (a && a.playbackRate) || 1,
        },
        [cL.buffer, cR.buffer]
      );
    }
    // 回填已有换声分块
    for (const [idx, sw] of entry.swapChunks.entries()) {
      const inst = entry.instChunks.get(idx);
      if (!inst) continue;
      const start = idx * STEP;
      const len = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
      const iL = new Float32Array(inst.instL);
      const iR = new Float32Array(inst.instR);
      const sL = new Float32Array(sw.swapL);
      const sR = new Float32Array(sw.swapR);
      workletNode.port.postMessage(
        { type: 'chunk', start, len, overlap: OVERLAP, trimEdge: TRIM_EDGE, instL: iL, instR: iR, swapL: sL, swapR: sR },
        [iL.buffer, iR.buffer, sL.buffer, sR.buffer]
      );
    }
  }

  function sendChunkToWorklet(entry, idx, inst, sw) {
    if (!workletNode || activeSong !== entry) return;
    const start = idx * STEP;
    const len = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
    const iL = new Float32Array(inst.instL);
    const iR = new Float32Array(inst.instR);
    const sL = new Float32Array(sw.swapL);
    const sR = new Float32Array(sw.swapR);
    workletNode.port.postMessage(
      { type: 'chunk', start, len, overlap: OVERLAP, trimEdge: TRIM_EDGE, instL: iL, instR: iR, swapL: sL, swapR: sR },
      [iL.buffer, iR.buffer, sL.buffer, sR.buffer]
    );
  }

  /* --------------------------------------------------------------------------
   * 3. 通用分块伴奏分离（复用 window.__desktop.sing，结果缓存复用）
   * -------------------------------------------------------------------------- */
  async function ensureChunkSeparated(jobId, entry, idx) {
    const cached = entry.instChunks.get(idx);
    if (cached) return cached;

    const singApi = getDesktopSing();
    if (!singApi) throw new Error('需要桌面端 GPU 分轨引擎支持');
    const start = idx * STEP;
    const validLen = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
    const sliceL = new Float32Array(CHUNK_SAMPLES);
    const sliceR = new Float32Array(CHUNK_SAMPLES);
    sliceL.set(entry.origL.subarray(start, start + validLen));
    sliceR.set(entry.origR.subarray(start, start + validLen));

    const res = await singApi.separateChunk({
      jobId,
      chunkIndex: idx,
      sampleRate: SAMPLE_RATE,
      left: sliceL,
      right: sliceR,
    });
    if (!res || res.canceled) return null;
    const instL = toFloat32(res.instLeft).subarray(0, validLen).slice();
    const instR = toFloat32(res.instRight).subarray(0, validLen).slice();
    const obj = { instL, instR };
    entry.instChunks.set(idx, obj);
    state.sepDone = entry.instChunks.size;
    return obj;
  }

  function extractChunkVocalMono(entry, idx, inst) {
    const start = idx * STEP;
    const validLen = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
    const mono = new Float32Array(validLen);
    const oL = entry.origL;
    const oR = entry.origR;
    const iL = inst.instL;
    const iR = inst.instR;
    for (let i = 0; i < validLen; i++) {
      const vL = oL[start + i] - iL[i];
      const vR = oR[start + i] - iR[i];
      mono[i] = 0.5 * (vL + vR);
    }
    return mono;
  }

  /* 将整首歌已缓存的 MDX-Net 伴奏分块做 Hann 平滑拼接，返回无接缝全曲伴奏与干声 */
  function assembleFullTrackStems(entry) {
    const N = entry.totalSamples;
    const instL = new Float32Array(N);
    const instR = new Float32Array(N);
    const wSum = new Float32Array(N);
    for (let idx = 0; idx < entry.numChunks; idx++) {
      const inst = entry.instChunks.get(idx);
      if (!inst) continue;
      const start = idx * STEP;
      const len = Math.min(CHUNK_SAMPLES, N - start);
      const hasL = entry.instChunks.has(idx - 1);
      const hasR = entry.instChunks.has(idx + 1);
      for (let i = 0; i < len; i++) {
        let w = 1.0;
        if (hasL && i < OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * i) / OVERLAP));
        else if (hasR && i >= len - OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * (len - 1 - i)) / OVERLAP));
        const d = start + i;
        instL[d] += inst.instL[i] * w;
        instR[d] += inst.instR[i] * w;
        wSum[d] += w;
      }
    }
    const vocalL = new Float32Array(N);
    const vocalR = new Float32Array(N);
    const vocalMono = new Float32Array(N);
    const oL = entry.origL;
    const oR = entry.origR;
    for (let i = 0; i < N; i++) {
      const inv = wSum[i] > 1e-6 ? (1 / wSum[i]) : 0;
      const iL = instL[i] * inv;
      const iR = instR[i] * inv;
      instL[i] = iL;
      instR[i] = iR;
      const vL = oL[i] - iL;
      const vR = oR[i] - iR;
      vocalL[i] = vL;
      vocalR[i] = vR;
      vocalMono[i] = 0.5 * (vL + vR);
    }
    return { instL, instR, vocalL, vocalR, vocalMono };
  }

  /* --------------------------------------------------------------------------
   * 4. 模式 1 执行流：RVC v2 边算边听（优先当前播放头）
   * -------------------------------------------------------------------------- */
  function pickNextRvcChunk(entry) {
    const P = getPlayer();
    const a = P && P.audio;
    const curSec = (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0;
    const curIdx = Math.min(entry.numChunks - 1, Math.max(0, Math.floor((curSec * SAMPLE_RATE) / STEP)));
    for (let i = curIdx; i < entry.numChunks; i++) {
      if (!entry.swapChunks.has(i)) return i;
    }
    for (let i = 0; i < curIdx; i++) {
      if (!entry.swapChunks.has(i)) return i;
    }
    return -1;
  }

  let continuous=false, holding=false;
  // 只保留最近使用的备用音色，限制额外立体声 PCM 占用。
  function switchTake(entry, tag) {
    if (entry.swapTag === tag) return;
    const takes = entry.takes ||= new Map();
    const next = takes.get(tag) || new Map();
    takes.delete(tag);
    if (entry.swapTag.startsWith('rvc:') && entry.swapChunks.size) takes.set(entry.swapTag,entry.swapChunks);
    let bytes = 0;
    for (const [key, chunks] of [...takes].reverse()) {
      for (const {swapL,swapR} of chunks.values()) bytes += swapL.byteLength + swapR.byteLength;
      if (bytes > 96 * 1024 * 1024) takes.delete(key);
    }
    entry.swapChunks = next;
    entry.swapTag = tag;
  }

  function releaseOriginal() {
    if (!holding) return;
    holding = false;
    state.compareOrig = false;
    pushParamsToWorklet();
    renderTopStatus();
  }
  // Only the audio worklet knows whether the *current* position has a converted block.
  function playbackFeedback() {
    const audio = getPlayer()?.audio;
    const playing = !!audio && !audio.paused && !audio.ended;
    const ai = playing && state.active && !state.compareOrig && state.swapPlayingActive && state.trackKey === activeSong?.key;
    const preparing = state.running && !ai && !state.compareOrig;
    const paused = !playing && state.active && !state.compareOrig && !state.running;
    const voice = state.voices.find(v=>v.id===state.selectedVoiceId)?.name || 'AI';
    const current = ai ? 'AI 合成人声' : playing ? '正在播放原唱' : '已暂停';
    let hint = state.trackArtist || '本地音乐';
    if (holding) hint = '松开后切回 AI 人声';
    else if (preparing) {
      if (!playing) hint = '后台正在换声，播放时会自动切换';
      else hint = 'AI 正在换声，当前片段准备好后自动切换';
    } else if (ai) hint = '已切换到「'+voice+'」' + (state.running ? '，其余片段正在生成' : '');
    else if (paused) hint = '整首换声已完成，点击播放即可收听';
    return {ai,preparing,paused,current,hint,voice};
  }

  function simplePhase() {
    const text = state.phaseText || '';
    if (state.downloading || text.includes('下载')) return '正在下载换声资源'+(state.downloading && state.downloadPct>0 ? ' · '+Math.round(state.downloadPct)+'%' : '');
    if (/加载播放流|解码/.test(text)) return '正在读取歌曲';
    if (text.includes('寻找')) return '正在挑选人声片段';
    if (text.includes('分析')) return '正在匹配音高';
    return state.swapDone ? '整首换声 · '+state.progressPct+'%' : '正在准备当前片段';
  }

  function paintFeedback() {
    const {ai,preparing,current,hint} = playbackFeedback();
    const engaged = state.mode==='rvc' && (state.active || state.running) && (!state.compareOrig || holding);
    const cap = rootEl.querySelector('#air-track-cap');
    const label = engaged ? current : state.trackKey ? '当前歌曲' : '选择歌曲';
    const detail = !state.trackKey ? '选一首歌，换个音色听听。' : engaged ? hint : state.trackArtist || '本地音乐';
    const artist = rootEl.querySelector('#vq-artist');
    if (cap.textContent!==label) cap.textContent=label;
    if (artist.textContent!==detail) artist.textContent=detail;
    rootEl.classList.toggle('air-pending',engaged && preparing);
    rootEl.classList.toggle('air-live',engaged && ai);
    rootEl.classList.toggle('air-engaged',engaged);
    liquid?.setCover(state.trackCover || '');
  }

  // Keep the palette in sync with the player, even if the previous image resolves late.
  let liquid;
  function avatarUrl(id) {
    return state.voices.find(v=>v.id===id)?.portrait || AVATAR_URLS[id] || '';
  }
  let editingId='', showLyrics=false, skippedJob='', displayedJob='', busyLayer, stageCanvas;
  function updateArtMode() {
    const has=!!state.trackKey && !!getPlayer()?.state?.lyric?.length;
    rootEl.classList.toggle('vq-lines',has && showLyrics);
    const toggle=rootEl.querySelector('#vq-art-mode');
    toggle.hidden=!has;
    toggle.textContent=showLyrics ? '显示头像' : '显示歌词';
  }
  function bindFeatures(el) {
    const $ = id=>el.querySelector('#'+id);
    stageCanvas=el.querySelector('.air-silk');
    busyLayer=$('air-loading');
    $('vq-art-mode').onclick=()=>{showLyrics=!showLyrics;updateArtMode();if(showLyrics)syncPlayerLyricsNow();};
    const dismiss=()=>{skippedJob=currentJobId;syncLoading();};
    $('al-hide').onclick=dismiss;
    busyLayer.oncancel=e=>{e.preventDefault();dismiss();};
    $('al-cancel').onclick=()=>{skippedJob=currentJobId;stopActiveSwap(true);};
    const editor=$('air-editor'),file=$('ae-file'),name=$('ae-name'),bio=$('ae-bio'),error=$('ae-error');
    let portrait='',version=0;
    function drawPhoto() {
      const src=portrait || AVATAR_URLS[editingId];
      $('ae-photo').innerHTML=src ? '<img alt="" src="'+esc(src)+'">' : esc(name.value.slice(0,1)||'音');
      $('ae-clear').disabled=!portrait;
    }
    function select(id) {
      const v=state.voices.find(v=>v.id===id);
      if (!v) return;
      ++version;
      editingId=v.id;
      $('ae-voice').value=v.id;
      name.value=v.name.slice(0,32);bio.value=v.bio || '';portrait=v.portrait || '';
      error.textContent='';$('ae-save').disabled=false;
      drawPhoto();
    }
    function openEditor(id) {
      if (!state.voices.length) return;
      $('ae-voice').innerHTML=state.voices.map(v=>'<option value="'+esc(v.id)+'">'+esc(v.name)+'</option>').join('');
      select(state.voices.some(v=>v.id===id)?id:state.voices[0].id);
      editor.showModal();
      name.focus();
    }
    el.querySelectorAll('[data-edit-voice]').forEach(btn=>btn.onclick=()=>openEditor(state.selectedVoiceId));
    $('ae-voice').onchange=e=>select(e.target.value);
    editor.querySelectorAll('.ae-close').forEach(b=>b.onclick=()=>editor.close());
    $('ae-photo').onclick=$('ae-change').onclick=()=>file.click();
    $('ae-clear').onclick=()=>{++version;portrait='';$('ae-save').disabled=false;drawPhoto();};
    file.onchange=async()=>{
      const f=file.files[0];file.value='';
      if(!f)return;
      const ticket=++version;
      error.textContent='';$('ae-save').disabled=true;
      let bitmap;
      try {
        if(!['image/jpeg','image/png','image/webp'].includes(f.type)||f.size>12*1024*1024) throw Error('请选择 12 MB 以内的 JPG、PNG 或 WebP 图片');
        bitmap=await createImageBitmap(f);
        if(ticket!==version)return;
        const c=document.createElement('canvas'),d=Math.min(bitmap.width,bitmap.height);
        c.width=c.height=384;
        c.getContext('2d').drawImage(bitmap,(bitmap.width-d)/2,(bitmap.height-d)/2,d,d,0,0,384,384);
        portrait=c.toDataURL('image/webp',.88);
        drawPhoto();
      }catch(e){if(ticket===version)error.textContent=e.message||'头像读取失败';}
      finally{bitmap?.close();if(ticket===version)$('ae-save').disabled=false;}
    };
    let saving=false;
    async function save(reset) {
      if (saving) return;
      if(!reset && !name.value.trim()){error.textContent='请填写音色名称';name.focus();return;}
      saving=true;
      try {
        const status=await editProfile({id:editingId,name:name.value.trim(),bio:bio.value.trim(),portrait,reset});
        applyBackendStatus(status);
        vspLastPortraitSig=vspLastDockSig=vspLastThumbCover=null;
        editor.close();
        renderAll();
      } catch(e){error.textContent='保存失败，'+e.message;}
      finally{saving=false;}
    }
    $('air-edit-form').onsubmit=e=>{e.preventDefault();save(false);};
    $('ae-reset').onclick=()=>save(true);
    $('vq-import-model').onclick=async()=>{
      const id=await importLocalVoice();
      if(id && state.open) {
        el.querySelector('#vsp-dock').scrollLeft=el.querySelector('#vsp-dock').scrollWidth;
        openEditor(id);
      }
    };
  }
  async function importLocalVoice(filePaths) {
    const api=getDesktopSwap();
    if (!api) return;
    try {
      if(!await requestConsent('model')||!state.open)return;
      const result = typeof api.importModels === 'function'
        ? await api.importModels(filePaths)
        : await api.importVoice({});
      if(!result?.status || result.canceled)return;
      applyBackendStatus(result.status);
      const id = result.lastVoiceId || result.voice?.id || '';
      const okNames = Array.isArray(result.imported) ? result.imported.map((x) => x.label || x.filename) : [];
      const skipMsgs = Array.isArray(result.skipped) ? result.skipped.map((x) => `${x.file}（${x.reason}）`) : [];
      if (id && state.voices.some(v=>v.id===id) && !state.active && !state.running) {
        state.selectedVoiceId = id;
      }
      if (okNames.length) {
        state.error = '';
        state.info = `已导入：${okNames.join('、')}${skipMsgs.length ? `；跳过 ${skipMsgs.length} 个` : ''}`;
      } else if (skipMsgs.length) {
        state.error = `未能导入：${skipMsgs.join('；')}`;
      } else if (!id) {
        throw Error('未识别到可用的 ONNX 模型');
      } else {
        state.error = '';
      }
      renderAll();
      return id || undefined;
    }catch(e){state.error='导入失败，'+e.message;renderAll();}
  }

  function syncLoading() {
    if(!busyLayer)return;
    const $=id=>rootEl.querySelector('#'+id);
    const f=playbackFeedback();
    const rvc=state.mode==='rvc';
    if(!state.open || state.error || f.ai || !state.running || (state.compareOrig && rvc)) skippedJob=currentJobId;
    const visible=state.open && state.running && currentJobId && skippedJob!==currentJobId && !state.disclaimerOpen && !$('air-editor').open;
    if(!visible) {
      if(busyLayer.open)busyLayer.close();
      const home=rootEl.querySelector(state.viewMode==='player'?'.air-stage':'.vs-hero-slot');
      if(stageCanvas.parentNode!==home)home.prepend(stageCanvas);
      return;
    }
    if(displayedJob!==currentJobId) {
      displayedJob=currentJobId;
      $('al-song').textContent=state.trackName;
      $('al-title').textContent=rvc?'正在准备「'+f.voice+'」':state.featDetecting?'正在分析声部':state.mode==='relay'?'正在准备分段轮唱':state.mode==='feat'?'正在准备双人合唱':'正在生成人声';
      $('al-face').innerHTML=rvc?renderPortraitMediaHtml(state.selectedVoiceId,f.voice):state.trackCover?'<img src="'+esc(state.trackCover)+'" alt="">':'♫';
    }
    $('al-note').textContent=rvc ? (getPlayer()?.audio?.paused?'播放时会自动切换到生成的人声':'正在播放原唱，当前片段准备好后自动切换') : '可以在后台继续处理';
    $('al-stage').textContent=rvc?simplePhase():state.phaseText;
    const pct=state.downloading?state.downloadPct:state.progressPct;
    const meter=busyLayer.querySelector('.al-meter');
    meter.classList.toggle('al-wait',!pct);
    meter.firstElementChild.style.width=pct?Math.min(100,pct)+'%':'38%';
    if(!busyLayer.open){
      busyLayer.querySelector('.al-scene').append(stageCanvas);
      busyLayer.showModal();
    }
  }

  function createLiquid(canvas) {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const neutral = [128,155,167];
    let cover, tone = neutral, target = neutral, last = 0, time = 0, dirty = true;
    let gl, draw;
    function apply(rgb) {
      target = rgb;
      const light = rgb.map(v => Math.round(142 + v * .44));
      rootEl.style.setProperty('--air-light','rgb('+light.join(' ')+')');
      rootEl.style.setProperty('--air-tone','rgb('+rgb.join(' ')+')');
      dirty = true;
    }
    async function setCover(url) {
      if (url === cover) return;
      cover = url;
      apply(neutral);
      if (!url) return;
      try {
        const src = /^(https?:)?\/\//.test(url) ? getAPI()?.img?.(url,400) || url : url;
        const palette = await getPlayer()?.paletteFromCover?.(src);
        if (cover !== url || !palette?.main) return;
        const rgb = palette.main.slice(1).match(/../g).map(v=>parseInt(v,16));
        // Compress the range so both very dark and near-white artwork stay readable.
        const max = Math.max(74,...rgb);
        apply(rgb.map(v=>Math.round(36+v*175/max)));
      } catch { /* keep neutral silver */ }
    }
    // A warped continuous height field with soft reflections. No pixel readback.
    function init() {
      gl = canvas.getContext('webgl',{antialias:false,depth:false,alpha:false,powerPreference:'low-power'});
      if (!gl) throw Error('No WebGL');
      const program = gl.createProgram();
      function add(type,src) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader,src);
        gl.compileShader(shader);
        gl.attachShader(program,shader);
        gl.deleteShader(shader);
      }
      add(gl.VERTEX_SHADER,`
        attribute vec2 vertex;
        varying vec2 uv;
        void main(){uv=.5+.5*vertex;gl_Position=vec4(vertex,0.,1.);}
      `);
      add(gl.FRAGMENT_SHADER,`
        precision highp float;
        varying vec2 uv;
        uniform vec3 tone;
        uniform float t;
        vec2 swirl(vec2 p, vec2 center, float angle, float falloff){
          vec2 d=p-center;
          float a=angle*exp(-falloff*dot(d,d));
          return center + mat2(cos(a),-sin(a),sin(a),cos(a))*d;
        }
        float sheen(float x,float w){return w/(w+x*x);}
        void main() {
          vec2 p=(uv-vec2(.58,.5))*vec2(3.4,1.);
          p.y+=.21*sin(3.1*p.x-.8*t)+.14*cos(1.7*p.x+t);
          p=swirl(p,vec2(-.22+.16*sin(t),.21),1.58+.48*sin(.84*t),3.8);
          p=swirl(p,vec2(.85,.13*cos(t)),-2.1+.6*cos(.71*t),2.3);
          p+=.075*sin(p.yx*4.8+vec2(t,-.67*t));
          float f=4.7*p.y+1.6*p.x+.45*sin(5.*p.x+.76*t)+.18*cos(7.*p.y+t);
          float x=sin(f+.21*sin(2.7*f+.42*t));
          float h=.54+.46*cos(2.9*p.x+1.7*p.y+.65*t);
          float a=.16+.38*smoothstep(-.25,1.,x)+.33*sheen(x+.1,.043);
          float shine=.32*sheen(x+.12,.002)+.21*sheen(x-.41,.013)+.23*sheen(x+.66,.0009);
          vec3 ink=vec3(.052,.058,.068);
          vec3 light=mix(tone,vec3(1.),.72);
          vec3 col=ink+tone*a*(.46+.73*h)+light*(.28+.9*h)*shine;
          col=mix(ink+.06*tone,col,.07+.93*smoothstep(.02,.66,uv.x));
          col*=.91+.09*sin(3.14*uv.y);
          gl_FragColor=vec4(col,1.);
        }
      `);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(program,'vertex');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0);
      const color = gl.getUniformLocation(program,'tone'), clock = gl.getUniformLocation(program,'t');
      draw = () => {
        gl.viewport(0,0,canvas.width,canvas.height);
        gl.uniform3f(color,tone[0]/255,tone[1]/255,tone[2]/255);
        gl.uniform1f(clock,time);
        gl.drawArrays(gl.TRIANGLES,0,3);
      };
    }
    function setup() {
      try {init(); canvas.hidden=false;}
      catch {canvas.hidden=true; draw=null;}
      dirty=true;
    }
    canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();canvas.hidden=true;draw=null;});
    canvas.addEventListener('webglcontextrestored',setup);
    new ResizeObserver(()=>{dirty=true;}).observe(canvas);
    setup();
    return {setCover, frame(now) {
      if (!draw || document.hidden) return;
      const still = reduced.matches || state.disclaimerOpen;
      if (!dirty && (still || now-last < (state.running ? 75 : 39))) return;
      if (dirty) {
        if (!canvas.clientWidth) return;
        const w=Math.min(busyLayer?.open ? 800 : 1080,canvas.clientWidth), h=Math.max(1,Math.round(w*canvas.clientHeight/canvas.clientWidth));
        if (canvas.width!==w || canvas.height!==h) {canvas.width=w;canvas.height=h;}
      }
      const dt = Math.min(100,now-last);
      if (!still) time += dt*(busyLayer?.open ? .00064 : .00031);
      tone = tone.map((v,i)=>v+(target[i]-v)*(still ? 1 : 1-Math.exp(-dt/290)));
      draw();
      dirty=false;
      last=now;
    }};
  }

  function bindAir(el) {
    liquid = createLiquid(el.querySelector('.air-silk'));
    el.addEventListener('error',e=>{
      const img=e.target;
      if (img.tagName!=='IMG' || !img.closest('#vsp-portrait-media,#vs-peek-cover,#vsp-dock-thumb')) return;
      const url=img.getAttribute('src');
      if(!img.dataset.retried && /^(https?:)?\/\//.test(url) && getAPI()?.img) {
        img.dataset.retried='1';img.src=getAPI().img(url,400);
      } else img.replaceWith(document.createTextNode('♫'));
    },true);


    el.querySelector('[data-pvoice="__relay__"]').onclick=selectPlayerRelayShortcut;
    el.querySelector('[data-pvoice="__feat__"]').onclick=selectPlayerFeatShortcut;
    const list = el.querySelector('#vsp-dock');
    list.addEventListener('wheel',e=>{
      if(list.scrollWidth>list.clientWidth && Math.abs(e.deltaY)>Math.abs(e.deltaX)){
        list.scrollLeft+=e.deltaY;
        e.preventDefault();
      }
    },{passive:false});
  }



  function bindQuick(el) {
    bindAir(el);
    bindFeatures(el);
    const $ = id => el.querySelector('#vq-'+id);
    el.querySelector('#vs-open-song').onclick = $('local').onclick = () => $('file').click();
    $('file').onchange = async e => {
      const files = Array.from(e.target.files);
      e.target.value = '';
      if (!files.length) return;
      try {
        const tracks = [];
        for (const file of files) tracks.push(await window.LIZI_LOCAL.addFile(file));
        state.error = '';
        getPlayer().playQueue(tracks,0,true);
      } catch (err) { state.error = '打开音频失败 · ' + err.message; renderPlayerView(); }
    };
    $('search').onclick = () => el.querySelector('#vsp-search-input').focus();
    $('chain').onchange = e => {
      continuous = e.target.checked;
      state.autoChainVoice = continuous && state.mode === 'rvc' && (state.active || state.running);
      if (!continuous) pendingAutoChainKey = '';
    };

    const hold = $('hold');
    const press = () => {
      if (hold.disabled || holding) return;
      holding = true;
      state.compareOrig = true;
      pushParamsToWorklet();
      renderTopStatus();
    };
    hold.onpointerdown = e => {
      if (e.button !== 0) return;
      hold.setPointerCapture(e.pointerId);
      press();
    };
    hold.onkeydown = e => {
      if (e.code === 'Space' || e.code === 'Enter') { e.preventDefault(); e.stopPropagation(); press(); }
    };
    for (const event of ['pointerup','pointercancel','lostpointercapture','keyup','blur']) hold.addEventListener(event,releaseOriginal);
    window.addEventListener('blur',releaseOriginal);
    document.addEventListener('visibilitychange',() => { if(document.hidden) releaseOriginal(); });
  }

  function paintQuick() {
    const $ = id => rootEl.querySelector('#vq-'+id);
    rootEl.classList.toggle('vq-simple', state.mode === 'rvc');
    const engaged = state.mode === 'rvc' && (state.running || state.active) && (!state.compareOrig || holding);
    const ready = engaged && state.active && state.swapDone > 0;
    $('hold').disabled = !holding && !(ready && playbackFeedback().ai);
    $('hold').textContent = holding ? '松开回到 AI' : '按住听原唱';
    $('hold').classList.toggle('down',holding);
    $('chain').checked = continuous;
    $('hold').hidden=!ready;
    $('edit').disabled=!state.voices.length;
    paintFeedback();
    $('title').textContent = state.trackKey ? state.trackName : '想听谁来唱？';
    rootEl.classList.toggle('air-performer',state.active || state.running);
    rootEl.classList.toggle('air-artwork',!!state.trackKey || state.active || state.running);
    $('local').querySelector('span').textContent=state.trackKey ? '更换本地歌曲' : '打开本地音乐';

    $('status').textContent = engaged && state.running ? simplePhase() : ready ? '整首换声完成' : state.trackKey ? '点击音色，为整首歌换声' : '先选择歌曲，再点击音色';
    const pct = state.downloading ? state.downloadPct : state.progressPct;
    $('line').hidden = !engaged || !state.running;
    if (pct > 0) $('line').value = pct;
    else $('line').removeAttribute('value');
    rootEl.classList.toggle('vq-empty',!state.trackKey);
    updateArtMode();
  }

  async function startMode1Rvc() {
    if (!hasAcceptedDisclaimer() || state.disclaimerOpen) return;
    const swapApi = getDesktopSwap();
    const singApi = getDesktopSing();
    if (!swapApi || !singApi) {
      state.error = 'AI 换声仅支持 LIZI 桌面端（需 DirectML GPU / ONNX 运行时）';
      renderAll();
      return;
    }
    const voice = state.voices.find((v) => v.id === state.selectedVoiceId);
    if (!voice || (!voice.ready && !voice.downloadable)) {
      state.error = '请先选择一个可用或可下载的音色模型';
      renderAll();
      return;
    }

    cancelCurrentJob();
    // Never keep playing the old voice under the newly selected name.
    state.active = false;
    state.swapPlayingActive = false;
    syncAudioRouting();
    pushClockSync(true);
    state.compareOrig = false;
    const jobId = `rvc_${++jobSeq}_${Date.now()}`;
    currentJobId = jobId;
    state.error = '';
    state.info = '';
    state.running = true;
    state.autoChainVoice = continuous;
    state.swapDone = 0;
    state.phaseText = "正在准备音色…";
    state.progressPct = 0;
    renderAll();

    try {
      // 1. 确保分轨与 RVC 底座模型已下载
      const singSt = await singApi.getStatus();
      if (!singSt.modelReady) {
        state.phaseText = '首次使用：正在下载 MDX-Net 伴奏分轨模型 (~64 MB)…';
        renderTopStatus();
        await singApi.ensureModel();
      }
      if (!state.rvcBaseReady) {
        state.phaseText = '首次使用：正在下载 RVC 底座（ContentVec + RMVPE）…';
        renderTopStatus();
        const st = await swapApi.ensureRvcBase();
        applyBackendStatus(st);
      }
      if (!voice.ready && voice.downloadable) {
        state.phaseText = `首次使用「${voice.name}」：正在按需下载音色模型 (~110 MB)…`;
        renderTopStatus();
        const stV = await swapApi.ensureVoice(voice.id);
        applyBackendStatus(stV);
      }
      if (currentJobId !== jobId) return;

      // 2. 解码当前歌曲并挂载 Worklet
      const meta = currentTrackMeta();

      const entry = await ensureSongDecoded(meta);
      if (currentJobId !== jobId || currentTrackMeta().key !== entry.key) return;

      const swapTag = `rvc:${voice.id}:${state.pitchMode}:${state.pitchManual}:${state.rmsMixRate.toFixed(2)}:${state.reverbMix.toFixed(2)}`;
      await ensureWorklet();
      if (currentJobId !== jobId || currentTrackMeta().key !== entry.key) return;

      const reuseBuffer = activeSong === entry;
      switchTake(entry,swapTag);
      activeSong = entry;
      state.totalChunks = entry.numChunks;
      state.sepDone = entry.instChunks.size;
      state.swapDone = entry.swapChunks.size;
      if (reuseBuffer) workletNode.port.postMessage({type:'resetSwap'});
      loadSongIntoWorklet(entry, !reuseBuffer);

      state.active = true;
      state.compareOrig = false;
      syncAudioRouting();
      pushClockSync(true);

      // 若播放器暂停，自动开始播放让用户第一时间听到效果
      if (meta.audio && meta.audio.paused) {
        try { await meta.audio.play(); } catch { /* ignore */ }
      }

      // 3. 若选「自动适配八度」，避开前奏/尾奏采样女声，跨全曲主体多点抽样（18%~80%）取主唱主导 F0 锁死八度！
      let lockedShift = state.pitchMode === 'manual' ? Number(state.pitchManual) : null;
      if (lockedShift === null && entry.pitchHz != null) {
        const steps = entry.pitchHz > 40 ? 12 * Math.log2((voice.naturalPitchHz || 285) / entry.pitchHz) : 0;
        state.detectedF0 = Math.round(entry.pitchHz);
        lockedShift = steps >= 6.5 ? 12 : steps <= -6.5 ? -12 : 0;
      }
      if (lockedShift === null) {
        const probeIndices = [];
        const nc = entry.numChunks;
        if (nc >= 6) {
          for (const frac of [0.18, 0.34, 0.50, 0.66, 0.80]) {
            const idx = Math.max(1, Math.min(nc - 2, Math.floor(nc * frac)));
            if (!probeIndices.includes(idx)) probeIndices.push(idx);
          }
        } else if (nc >= 3) {
          for (let i = 1; i < nc; i++) probeIndices.push(i);
        } else if (nc >= 1) {
          probeIndices.push(0);
        }

        if (probeIndices.length > 0) {
          state.phaseText = '正在分析人声音域…';
          renderTopStatus();
          const probeParts = [];
          const maxSlice = Math.floor(3.5 * SAMPLE_RATE);
          for (const pIdx of probeIndices) {
            const instP = await ensureChunkSeparated(jobId, entry, pIdx);
            if (!instP || currentJobId !== jobId) return;
            const vMono = extractChunkVocalMono(entry, pIdx, instP);
            // 跳过纯间奏或极弱残声段，确保只用真实有人声的主体段做音域分析
            let s2 = 0;
            const take = Math.min(vMono.length, maxSlice);
            for (let i = 0; i < take; i += 4) s2 += vMono[i] * vMono[i];
            const rms = Math.sqrt(s2 / Math.max(1, take / 4));
            if (rms >= 0.009) {
              probeParts.push(vMono.subarray(0, take));
            }
          }
          // 兜底：若抽样段恰好全静音，再测当前播放头所在块
          if (probeParts.length === 0) {
            const fbIdx = pickNextRvcChunk(entry);
            if (fbIdx >= 0) {
              const instFb = await ensureChunkSeparated(jobId, entry, fbIdx);
              if (!instFb || currentJobId !== jobId) return;
              probeParts.push(extractChunkVocalMono(entry, fbIdx, instFb));
            }
          }

          let totalProbeLen = 0;
          for (const p of probeParts) totalProbeLen += p.length;
          if (totalProbeLen > SAMPLE_RATE * 0.4) {
            const combinedProbe = new Float32Array(totalProbeLen);
            let off = 0;
            for (const p of probeParts) {
              combinedProbe.set(p, off);
              off += p.length;
            }
            const f0Res = await swapApi.analyzeF0({ jobId, vocal: combinedProbe });
            if (currentJobId !== jobId) return;
            const med = Number(f0Res && f0Res.medianF0) || 0;
            if (med > 40) entry.pitchHz = med;
            state.detectedF0 = Math.round(med);
            const targetHz = voice.naturalPitchHz || 285;
            if (med > 40) {
              const semis = 12 * Math.log2(targetHz / med);
              lockedShift = semis >= 6.5 ? 12 : (semis <= -6.5 ? -12 : 0);
            } else {
              lockedShift = 0;
            }
          } else {
            lockedShift = 0;
          }
          state.appliedPitch = lockedShift;
        } else {
          lockedShift = 0;
        }
      } else {
        state.appliedPitch = lockedShift;
      }

      // 4. 边算边听主循环（永远先算当前播放进度那一块！）
      let countMs = 0;
      let avgMs = 0;
      while (currentJobId === jobId && activeSong === entry) {
        const idx = pickNextRvcChunk(entry);
        if (idx < 0) {

          state.progressPct = 100;
          state.phaseText = `整首换声完成 · ${voice.name}（可随时切换对比原唱 · 仅限本机试听）`;
          state.running = false;
          renderAll();
          break;
        }

        state.phaseText = `正在换声 ${entry.swapChunks.size + 1}/${state.totalChunks} 段 · ${voice.name}…`;
        renderTopStatus();

        const inst = await ensureChunkSeparated(jobId, entry, idx);
        if (!inst || currentJobId !== jobId) break;

        const vocalMono = extractChunkVocalMono(entry, idx, inst);
        const r = await swapApi.convertRvcChunk({
          jobId,
          chunkIndex: idx,
          voiceId: voice.id,
          vocal: vocalMono,
          fixedPitchShift: lockedShift,
          rmsMixRate: state.rmsMixRate,
          reverbMix: state.reverbMix,
        });
        if (!r || r.canceled || currentJobId !== jobId) break;

        const swapL = toFloat32(r.vocalLeft).slice();
        const swapR = toFloat32(r.vocalRight).slice();
        const swObj = { swapL, swapR };
        entry.swapChunks.set(idx, swObj);
        sendChunkToWorklet(entry, idx, inst, swObj);

        if (r.backend) state.backend = r.backend;
        if (r.ms > 0) {
          countMs++;
          avgMs = countMs === 1 ? r.ms : (avgMs * 0.65 + r.ms * 0.35);
          state.avgChunkMs = Math.round(avgMs);
        }
        state.swapDone = entry.swapChunks.size;
        state.progressPct = Math.round((state.swapDone / state.totalChunks) * 100);
        renderTopStatus();
      }
    } catch (err) {
      if (currentJobId === jobId) {
        state.error = (err && err.message) ? err.message : String(err);
        state.phaseText = '换声中断';
        stopActiveSwap(false);
        state.running = false;
        renderAll();
      }
    }
  }

  /* --------------------------------------------------------------------------
   * 5. 模式 2 执行流：Seed-VC v2 零样本克隆（支持 15s 快速试听 / 整首渲染）
   * -------------------------------------------------------------------------- */
  async function startMode2SeedVc() {
    if (!hasAcceptedDisclaimer() || state.disclaimerOpen) return;
    const swapApi = getDesktopSwap();
    const singApi = getDesktopSing();
    if (!swapApi || !singApi) {
      state.error = 'AI 换声仅支持 LIZI 桌面端';
      renderAll();
      return;
    }
    if (!state.activeRefPcm || state.activeRefPcm.length < SAMPLE_RATE * 1.5) {
      state.error = '请先选择一段至少 2 秒的参考干声音频，或用麦克风现录一段';
      renderAll();
      return;
    }

    cancelCurrentJob();
    const jobId = `seedvc_${++jobSeq}_${Date.now()}`;
    currentJobId = jobId;
    state.error = '';
    state.info = '';
    state.running = true;
    state.autoChainVoice = false;
    state.progressPct = 0;
    renderAll();

    try {
      const singSt = await singApi.getStatus();
      if (!singSt.modelReady) {
        state.phaseText = '正在下载 MDX-Net 伴奏分轨模型 (~64 MB)…';
        renderTopStatus();
        await singApi.ensureModel();
      }
      if (!state.seedVcReady) {
        state.phaseText = '首次使用零样本克隆：正在下载 Seed-VC v2 ONNX 底座 (~862 MB)…';
        renderTopStatus();
        const st = await swapApi.ensureSeedVc();
        applyBackendStatus(st);
      }
      if (currentJobId !== jobId) return;

      const meta = currentTrackMeta();
      const entry = await ensureSongDecoded(meta);
      if (currentJobId !== jobId) return;

      await ensureWorklet();
      activeSong = entry;
      entry.swapChunks.clear();
      entry.swapTag = `seedvc:${state.activeRefKey}:full:${state.seedSteps}`;
      state.totalChunks = entry.numChunks;
      loadSongIntoWorklet(entry, true);

      const a = getPlayer()?.audio;
      const startIdx = 0, endIdx = entry.numChunks - 1;
      const targetIndices = [];
      for (let i = startIdx; i <= endIdx; i++) targetIndices.push(i);

      // Step A: 先把目标区段全部用 MDX-Net 分离出伴奏 & 拼出连续干声
      for (let k = 0; k < targetIndices.length; k++) {
        if (currentJobId !== jobId) return;
        const idx = targetIndices[k];
        state.phaseText = `第 1/2 步：正在提取目标段人声 (${k + 1}/${targetIndices.length})…`;
        state.progressPct = Math.round(((k + 0.5) / targetIndices.length) * 30);
        renderTopStatus();
        const inst = await ensureChunkSeparated(jobId, entry, idx);
        if (!inst || currentJobId !== jobId) return;
      }

      // 释放 MDX-Net 显存，把全部 6GB 显存让给 Seed-VC v2！
      try { await singApi.unload(); } catch { /* ignore */ }

      // Step B: 按 3 块（~16s）为一组送 Seed-VC v2 零样本克隆（每组带自然语境上下文，音色最稳）
      const groupSize = 3;
      const totalGroups = Math.ceil(targetIndices.length / groupSize);
      let doneChunks = 0;

      for (let g = 0; g < totalGroups; g++) {
        if (currentJobId !== jobId) return;
        const sub = targetIndices.slice(g * groupSize, (g + 1) * groupSize);
        const segStart = sub[0] * STEP;
        const lastIdx = sub[sub.length - 1];
        const segEnd = Math.min(entry.totalSamples, lastIdx * STEP + CHUNK_SAMPLES);
        const segLen = segEnd - segStart;

        // 从已分轨的 instChunks 拼出该连续段的平滑伴奏与原唱干声
        const segInstL = new Float32Array(segLen);
        const segInstR = new Float32Array(segLen);
        const segWeight = new Float32Array(segLen);
        for (const idx of sub) {
          const inst = entry.instChunks.get(idx);
          const off = idx * STEP - segStart;
          const len = Math.min(CHUNK_SAMPLES, entry.totalSamples - idx * STEP);
          for (let i = 0; i < len; i++) {
            let w = 1;
            if (idx > sub[0] && i < OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * i) / OVERLAP));
            else if (idx < lastIdx && i >= len - OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * (len - 1 - i)) / OVERLAP));
            segInstL[off + i] += inst.instL[i] * w;
            segInstR[off + i] += inst.instR[i] * w;
            segWeight[off + i] += w;
          }
        }
        const segVocalMono = new Float32Array(segLen);
        for (let i = 0; i < segLen; i++) {
          const inv = segWeight[i] > 1e-6 ? (1 / segWeight[i]) : 1;
          const iL = segInstL[i] * inv;
          const iR = segInstR[i] * inv;
          segInstL[i] = iL;
          segInstR[i] = iR;
          segVocalMono[i] = 0.5 * ((entry.origL[segStart + i] - iL) + (entry.origR[segStart + i] - iR));
        }

        state.phaseText = `第 2/2 步：Seed-VC 正在克隆「${state.activeRefName || '参考音色'}」(${g + 1}/${totalGroups})…`;
        renderTopStatus();

        const r = await swapApi.convertSeedVc({
          jobId,
          vocal: segVocalMono,
          refAudio: state.activeRefPcm,
          refKey: state.activeRefKey,
          steps: state.seedSteps,
          rmsMixRate: state.rmsMixRate,
          reverbMix: state.reverbMix,
        });
        if (!r || r.canceled || currentJobId !== jobId) return;

        const outL = toFloat32(r.vocalLeft);
        const outR = toFloat32(r.vocalRight);
        if (r.backend) state.backend = r.backend;
        if (r.ms > 0) state.avgChunkMs = Math.round(r.ms / sub.length);

        // 切回各 chunk 写进 cache 与 worklet
        for (const idx of sub) {
          const off = idx * STEP - segStart;
          const len = Math.min(CHUNK_SAMPLES, entry.totalSamples - idx * STEP);
          const swObj = {
            swapL: outL.subarray(off, off + len).slice(),
            swapR: outR.subarray(off, off + len).slice(),
          };
          entry.swapChunks.set(idx, swObj);
          sendChunkToWorklet(entry, idx, entry.instChunks.get(idx), swObj);
          doneChunks++;
        }

        // 第一组算完就立刻激活同步播放并跳到该段起始！
        if (!state.active) {
          state.active = true;
          state.compareOrig = false;
          syncAudioRouting();
          if (a) {

            pushClockSync(true);
            try { await a.play(); } catch { /* ignore */ }
          }
        }
        state.swapDone = entry.swapChunks.size;
        state.progressPct = 30 + Math.round((doneChunks / targetIndices.length) * 70);
        renderTopStatus();
      }

      if (currentJobId === jobId) {
        state.running = false;
        state.progressPct = 100;
        state.phaseText = '整首人声已生成 · 仅限本机试听';
        renderAll();
      }
    } catch (err) {
      if (currentJobId === jobId) {
        state.error = (err && err.message) ? err.message : String(err);
        state.phaseText = '零样本克隆中断';
        state.running = false;
        renderAll();
      }
    }
  }

  /* --------------------------------------------------------------------------
   * 5b. 独立模式：双人 Feat（CAM++ 声纹 + 频谱音色检测 & 双音色分段换唱）
   * -------------------------------------------------------------------------- */
  function reapplyFeatSensitivity() {
    if (!state.featSegments.length) return;
    const res = state.featResult;
    const sens = Math.max(0, Math.min(100, Number(state.featSensitivity) || 50));
    const sep = res ? (Number(res.separationDist) || 0) : 0;

    let effectiveDual = false;
    if (state.featForceMode === 'solo') {
      effectiveDual = false;
    } else if (state.featForceMode === 'dual') {
      effectiveDual = true;
    } else {
      // 自动判定模式：默认采用后端判定，拖动灵敏度高/低时可动态松紧门槛
      if (sens === 50) {
        effectiveDual = !!(res && res.detectedSpeakers >= 2);
      } else if (sens > 50) {
        const thresh = Math.max(0.08, 0.26 - ((sens - 50) / 50) * 0.16);
        effectiveDual = (res && res.detectedSpeakers >= 2) || (sep >= thresh && state.featSegments.length >= 2);
      } else {
        const thresh = 0.26 + ((50 - sens) / 50) * 0.24;
        effectiveDual = !!(res && res.detectedSpeakers >= 2 && sep >= thresh);
      }
    }

    // 偏置：灵敏度=50 时为 0（原样采用聚类分界）；>50 降低 B 门槛；<50 提高 B 门槛
    const bias = ((50 - sens) / 50) * 0.16;
    for (const seg of state.featSegments) {
      if (seg.manualLocked) continue;
      if (!effectiveDual) {
        seg.speaker = 0;
      } else if (typeof seg.scoreDiff === 'number' && Number.isFinite(seg.scoreDiff) && seg.scoreDiff !== 0) {
        seg.speaker = seg.scoreDiff > bias ? 1 : 0;
      } else {
        seg.speaker = seg.clusterLabel === 1 ? 1 : 0;
      }
    }
    renderFeatMode();
  }

  function resetFeatManualLocks() {
    for (const seg of state.featSegments) seg.manualLocked = false;
    reapplyFeatSensitivity();
  }

  async function detectFeatSpeakersInternal(jobId) {
    const swapApi = getDesktopSwap();
    const singApi = getDesktopSing();
    if (!swapApi || !singApi) throw new Error('双人 Feat 需要 LIZI 桌面端 GPU 引擎支持');

    const singSt = await singApi.getStatus();
    if (!singSt.modelReady) {
      state.phaseText = '首次使用：正在下载 MDX-Net 伴奏分轨模型 (~64 MB)…';
      renderTopStatus();
      await singApi.ensureModel();
    }
    if (!state.diarizeReady) {
      state.phaseText = '首次使用双人 Feat：正在下载 CAM++ 声纹识别模型 (~14 MB)…';
      renderTopStatus();
      const st = await swapApi.ensureDiarize();
      applyBackendStatus(st);
    }
    if (currentJobId !== jobId) return null;

    const meta = currentTrackMeta();
    const entry = await ensureSongDecoded(meta);
    if (currentJobId !== jobId) return null;

    activeSong = entry;
    state.totalChunks = entry.numChunks;
    state.sepDone = entry.instChunks.size;

    // 1. 提取整首人声干声（已缓存的分块 0ms 跳过）
    for (let idx = 0; idx < entry.numChunks; idx++) {
      if (currentJobId !== jobId) return null;
      if (!entry.instChunks.has(idx)) {
        state.phaseText = `第 1/2 步：正在提取全曲人声干声 (${idx + 1}/${entry.numChunks})…`;
        state.progressPct = Math.round(((idx + 0.5) / entry.numChunks) * 65);
        renderTopStatus();
      }
      const inst = await ensureChunkSeparated(jobId, entry, idx);
      if (!inst || currentJobId !== jobId) return null;
    }

    // 2. 拼接全曲平滑干声并送 CAM++ + 频谱音色聚类
    state.phaseText = '第 2/2 步：CAM++ 正在分析全曲人声声纹与音色变化…';
    state.progressPct = 78;
    renderTopStatus();

    const stems = assembleFullTrackStems(entry);
    const diar = await swapApi.diarizeVocal({
      jobId,
      vocal: stems.vocalMono,
      artist: meta.artist || state.trackArtist || '',
    });
    if (!diar || diar.canceled || currentJobId !== jobId) return null;

    if (diar.backend) state.backend = diar.backend;
    state.featTrackKey = entry.key;
    state.featResult = {
      detectedSpeakers: diar.detectedSpeakers || 1,
      artistCount: diar.artistCount || 0,
      separationDist: Number(diar.separationDist) || 0,
      silhouette: Number(diar.silhouette) || 0,
      minorRatio: Number(diar.minorRatio) || 0,
      reason: diar.reason || '',
      ms: diar.ms || 0,
    };
    state.featSegments = (Array.isArray(diar.segments) ? diar.segments : []).map((s, i) => ({
      index: i,
      startSample: s.startSample,
      endSample: s.endSample,
      startSec: s.startSec,
      endSec: s.endSec,
      speaker: s.speaker === 1 ? 1 : 0,
      clusterLabel: s.clusterLabel === 1 ? 1 : 0,
      scoreDiff: Number(s.scoreDiff) || 0,
      manualLocked: false,
    }));
    // 重置为自动判定，让用户第一眼看到真实声纹分析结论
    state.featForceMode = 'auto';
    state.featSensitivity = 50;
    reapplyFeatSensitivity();
    return { entry, stems };
  }

  async function runFeatDetectOnly() {
    if (!hasAcceptedDisclaimer() || state.disclaimerOpen) return;
    const swapApi = getDesktopSwap();
    const singApi = getDesktopSing();
    if (!swapApi || !singApi) {
      state.error = '双人 Feat 仅支持 LIZI 桌面端';
      renderAll();
      return;
    }
    cancelCurrentJob();
    const jobId = `feat_det_${++jobSeq}_${Date.now()}`;
    currentJobId = jobId;
    state.error = '';
    state.info = '';
    state.running = true;
    state.featDetecting = true;
    state.progressPct = 0;
    renderAll();

    try {
      const out = await detectFeatSpeakersInternal(jobId);
      if (out && currentJobId === jobId) {
        state.running = false;
        state.featDetecting = false;
        state.progressPct = 100;
        const nSpk = state.featResult ? state.featResult.detectedSpeakers : 1;
        state.phaseText = `音色检测完成：共识别 ${state.featSegments.length} 个乐句（判定 ${nSpk} 种音色，可点击下方时间轴微调归属）`;
        renderAll();
      }
    } catch (err) {
      if (currentJobId === jobId) {
        state.error = (err && err.message) ? err.message : String(err);
        state.phaseText = '音色检测中断';
        state.running = false;
        state.featDetecting = false;
        renderAll();
      }
    }
  }

  async function probeSpeakerPitchShift(jobId, vocalMono, segments, spkIdx, voice, pitchSetting) {
    if (pitchSetting !== 'auto') return Number(pitchSetting) || 0;
    const swapApi = getDesktopSwap();
    if (!swapApi || !voice) return 0;

    // 拼接该声部最多 12 秒干声用于稳定 F0 中位数估计
    const maxSamples = 12 * SAMPLE_RATE;
    const slices = [];
    let total = 0;
    for (const seg of segments) {
      if (seg.speaker !== spkIdx) continue;
      const len = Math.min(seg.endSample - seg.startSample, maxSamples - total);
      if (len <= 0) break;
      slices.push(vocalMono.subarray(seg.startSample, seg.startSample + len));
      total += len;
      if (total >= maxSamples) break;
    }
    if (total < SAMPLE_RATE * 0.4) return 0;

    const probe = new Float32Array(total);
    let off = 0;
    for (const sl of slices) {
      probe.set(sl, off);
      off += sl.length;
    }
    const f0Res = await swapApi.analyzeF0({ jobId, vocal: probe });
    if (currentJobId !== jobId) return 0;
    const med = Number(f0Res && f0Res.medianF0) || 0;
    const targetHz = voice.naturalPitchHz || 285;
    if (med > 40) {
      const semis = 12 * Math.log2(targetHz / med);
      return semis >= 6.5 ? 12 : (semis <= -6.5 ? -12 : 0);
    }
    return 0;
  }

  function buildFeatRenderSpans(segments, shiftA, shiftB) {
    const spans = [];
    const maxGapSamples = Math.floor(1.2 * SAMPLE_RATE);
    const maxSpanSamples = Math.floor(14.0 * SAMPLE_RATE);

    for (const seg of segments) {
      let targetVoice = '__orig__';
      let pitchShift = 0;
      let roleLabel = '原唱';
      if (seg.speaker === 0) {
        targetVoice = state.featVoiceA || '__orig__';
        pitchShift = shiftA;
        roleLabel = '声部 A';
      } else if (seg.speaker === 1) {
        targetVoice = state.featVoiceB || '__orig__';
        pitchShift = shiftB;
        roleLabel = '声部 B';
      }

      const prev = spans.length ? spans[spans.length - 1] : null;
      if (
        prev
        && prev.voiceId === targetVoice
        && prev.pitchShift === pitchShift
        && (seg.startSample - prev.endSample) <= maxGapSamples
        && (seg.endSample - prev.startSample) <= maxSpanSamples
      ) {
        prev.endSample = Math.max(prev.endSample, seg.endSample);
      } else {
        spans.push({
          startSample: seg.startSample,
          endSample: seg.endSample,
          voiceId: targetVoice,
          pitchShift,
          roleLabel,
        });
      }
    }
    return spans;
  }

  async function startModeFeat() {
    if (!hasAcceptedDisclaimer() || state.disclaimerOpen) return;
    const swapApi = getDesktopSwap();
    const singApi = getDesktopSing();
    if (!swapApi || !singApi) {
      state.error = '双人 Feat 仅支持 LIZI 桌面端';
      renderAll();
      return;
    }
    if (state.featVoiceA === '__orig__' && state.featVoiceB === '__orig__') {
      state.error = '声部 A 与声部 B 不能同时为「保持原唱」，请至少选择一个 AI 音色';
      renderAll();
      return;
    }
    const voiceA = state.featVoiceA === '__orig__' ? null : state.voices.find((v) => v.id === state.featVoiceA);
    const voiceB = state.featVoiceB === '__orig__' ? null : state.voices.find((v) => v.id === state.featVoiceB);
    if ((state.featVoiceA !== '__orig__' && (!voiceA || (!voiceA.ready && !voiceA.downloadable)))
      || (state.featVoiceB !== '__orig__' && (!voiceB || (!voiceB.ready && !voiceB.downloadable)))) {
      state.error = '所选 Feat 音色模型不可用';
      renderAll();
      return;
    }

    cancelCurrentJob();
    const jobId = `feat_${++jobSeq}_${Date.now()}`;
    currentJobId = jobId;
    state.error = '';
    state.info = '';
    state.running = true;
    state.autoChainVoice = false;
    state.progressPct = 0;
    renderAll();

    try {
      const meta = currentTrackMeta();
      let entry = null;
      let stems = null;

      // 1. 如当前歌曲尚未做声纹检测，自动先跑检测
      if (!state.featSegments.length || state.featTrackKey !== meta.key) {
        state.featDetecting = true;
        renderFeatMode();
        const det = await detectFeatSpeakersInternal(jobId);
        state.featDetecting = false;
        renderFeatMode();
        if (!det || currentJobId !== jobId) return;
        entry = det.entry;
        stems = det.stems;
      } else {
        entry = await ensureSongDecoded(meta);
        if (currentJobId !== jobId) return;
        for (let idx = 0; idx < entry.numChunks; idx++) {
          const inst = await ensureChunkSeparated(jobId, entry, idx);
          if (!inst || currentJobId !== jobId) return;
        }
        stems = assembleFullTrackStems(entry);
      }

      if (!state.featSegments.length) {
        throw new Error('未检测到有效人声乐句，无法生成双人 Feat');
      }

      // 2. 确保 RVC 底座与所选双人预设音色已按需下载就绪
      if (!state.rvcBaseReady) {
        state.phaseText = '正在下载 RVC 底座（ContentVec + RMVPE）…';
        renderTopStatus();
        const st = await swapApi.ensureRvcBase();
        applyBackendStatus(st);
      }
      const neededVoices = [voiceA, voiceB].filter((v, i, arr) => v && !v.ready && v.downloadable && arr.findIndex((x) => x && x.id === v.id) === i);
      for (const nv of neededVoices) {
        if (currentJobId !== jobId) return;
        state.phaseText = `首次使用「${nv.name}」：正在按需下载音色模型 (~110 MB)…`;
        renderTopStatus();
        const stV = await swapApi.ensureVoice(nv.id);
        applyBackendStatus(stV);
      }
      if (currentJobId !== jobId) return;

      // 3. 挂载 Worklet 并准备接收双人换声结果
      await ensureWorklet();
      activeSong = entry;
      entry.swapChunks.clear();
      entry.swapTag = `feat:${state.featVoiceA}:${state.featVoiceB}:${Date.now()}`;
      state.totalChunks = entry.numChunks;
      state.sepDone = entry.instChunks.size;
      state.swapDone = 0;
      loadSongIntoWorklet(entry, true);

      // 4. 分别为声部 A / 声部 B 独立测算音域八度偏移（解决男女对唱互转不跑八度！）
      state.phaseText = '正在分别分析声部 A / B 音域并锁定八度…';
      state.progressPct = 10;
      renderTopStatus();

      const hasSpkA = state.featSegments.some((s) => s.speaker === 0);
      const hasSpkB = state.featSegments.some((s) => s.speaker === 1);
      const shiftA = (voiceA && hasSpkA)
        ? await probeSpeakerPitchShift(jobId, stems.vocalMono, state.featSegments, 0, voiceA, state.featPitchA)
        : 0;
      const shiftB = (voiceB && hasSpkB)
        ? await probeSpeakerPitchShift(jobId, stems.vocalMono, state.featSegments, 1, voiceB, state.featPitchB)
        : 0;
      if (currentJobId !== jobId) return;
      const fmtS = (n) => (n > 0 ? `+${n}` : `${n}`);
      state.featShiftSummary = `A:${voiceA ? fmtS(shiftA) : '原'} / B:${voiceB ? fmtS(shiftB) : '原'}`;

      // 5. 合并相邻同音色乐句并逐段渲染至全曲 swapL / swapR
      const spans = buildFeatRenderSpans(state.featSegments, shiftA, shiftB);
      const N = entry.totalSamples;
      const fullSwapL = new Float32Array(N);
      const fullSwapR = new Float32Array(N);
      const padSamples = Math.floor(0.15 * SAMPLE_RATE);

      const pushedChunks = new Set();
      const flushChunksUpTo = (limitSample) => {
        for (let idx = 0; idx < entry.numChunks; idx++) {
          if (pushedChunks.has(idx)) continue;
          const start = idx * STEP;
          const end = Math.min(N, start + CHUNK_SAMPLES);
          if (end > limitSample) break;
          const len = end - start;
          const swObj = {
            swapL: fullSwapL.subarray(start, end).slice(),
            swapR: fullSwapR.subarray(start, end).slice(),
          };
          entry.swapChunks.set(idx, swObj);
          const inst = entry.instChunks.get(idx);
          if (inst) sendChunkToWorklet(entry, idx, inst, swObj);
          pushedChunks.add(idx);
        }
        state.swapDone = entry.swapChunks.size;
      };

      let countMs = 0;
      let avgMs = 0;
      for (let k = 0; k < spans.length; k++) {
        if (currentJobId !== jobId) return;
        const sp = spans[k];
        const sStart = Math.max(0, sp.startSample);
        const sEnd = Math.min(N, sp.endSample);
        const sLen = sEnd - sStart;
        if (sLen <= 0) continue;

        const fadeN = Math.min(Math.floor(0.04 * SAMPLE_RATE), Math.floor(sLen / 4));

        if (sp.voiceId === '__orig__') {
          for (let i = 0; i < sLen; i++) {
            let w = 1.0;
            if (fadeN > 0 && i < fadeN) w = 0.5 * (1 - Math.cos((Math.PI * i) / fadeN));
            else if (fadeN > 0 && i >= sLen - fadeN) w = 0.5 * (1 - Math.cos((Math.PI * (sLen - 1 - i)) / fadeN));
            fullSwapL[sStart + i] += stems.vocalL[sStart + i] * w;
            fullSwapR[sStart + i] += stems.vocalR[sStart + i] * w;
          }
        } else {
          const vObj = state.voices.find((v) => v.id === sp.voiceId);
          state.phaseText = `正在合成 Feat 第 ${k + 1}/${spans.length} 段 · ${sp.roleLabel}（${vObj ? vObj.name : sp.voiceId}）…`;
          renderTopStatus();

          const padStart = Math.max(0, sStart - padSamples);
          const padEnd = Math.min(N, sEnd + padSamples);
          const sliceMono = stems.vocalMono.subarray(padStart, padEnd).slice();
          const r = await swapApi.convertRvcChunk({
            jobId,
            chunkIndex: k,
            voiceId: sp.voiceId,
            vocal: sliceMono,
            fixedPitchShift: sp.pitchShift,
            rmsMixRate: state.rmsMixRate,
            reverbMix: state.reverbMix,
          });
          if (!r || r.canceled || currentJobId !== jobId) return;

          const outL = toFloat32(r.vocalLeft);
          const outR = toFloat32(r.vocalRight);
          const trimOff = sStart - padStart;
          const avail = Math.min(sLen, Math.max(0, outL.length - trimOff));
          for (let i = 0; i < avail; i++) {
            let w = 1.0;
            if (fadeN > 0 && i < fadeN) w = 0.5 * (1 - Math.cos((Math.PI * i) / fadeN));
            else if (fadeN > 0 && i >= avail - fadeN) w = 0.5 * (1 - Math.cos((Math.PI * (avail - 1 - i)) / fadeN));
            fullSwapL[sStart + i] += outL[trimOff + i] * w;
            fullSwapR[sStart + i] += outR[trimOff + i] * w;
          }
          if (r.backend) state.backend = r.backend;
          if (r.ms > 0) {
            countMs++;
            avgMs = countMs === 1 ? r.ms : (avgMs * 0.65 + r.ms * 0.35);
            state.avgChunkMs = Math.round(avgMs);
          }
        }

        // 推进已安全定稿的分块到 Worklet（边算边听）
        const nextStart = (k + 1 < spans.length) ? spans[k + 1].startSample : N;
        flushChunksUpTo(nextStart);

        if (!state.active && pushedChunks.size > 0) {
          state.active = true;
          state.compareOrig = false;
          syncAudioRouting();
          pushClockSync(true);
          if (meta.audio && meta.audio.paused) {
            try { await meta.audio.play(); } catch { /* ignore */ }
          }
        }

        state.progressPct = 12 + Math.round(((k + 1) / spans.length) * 86);
        renderTopStatus();
      }

      // 刷完尾部分块并确保激活播放
      flushChunksUpTo(N);
      if (currentJobId === jobId) {
        if (!state.active) {
          state.active = true;
          state.compareOrig = false;
          syncAudioRouting();
          pushClockSync(true);
          if (meta.audio && meta.audio.paused) {
            try { await meta.audio.play(); } catch { /* ignore */ }
          }
        }
        const nameA = voiceA ? voiceA.name : '原唱';
        const nameB = voiceB ? voiceB.name : '原唱';
        state.running = false;
        state.progressPct = 100;
        state.phaseText = `双人 Feat 合成完成 · ${nameA} × ${nameB}（点击时间轴改配音后可重新生成 · 仅限本机试听）`;
        renderAll();
      }
    } catch (err) {
      if (currentJobId === jobId) {
        state.error = (err && err.message) ? err.message : String(err);
        state.phaseText = '双人 Feat 合成中断';
        state.running = false;
        state.featDetecting = false;
        renderAll();
      }
    }
  }

  /* --------------------------------------------------------------------------
   * 5c. 分段轮唱（一个音色唱一个 Part：每 N 句 / 按秒 / 自定义切分）
   * -------------------------------------------------------------------------- */
  function getRelayVoiceOptions() {
    const opts = [];
    for (const v of state.voices) {
      opts.push({
        id: v.id,
        kind: 'rvc',
        name: v.name,
        ready: !!v.ready,
        downloadable: !!v.downloadable,
        label: `${v.name}${v.ready ? '' : (v.downloadable ? '（按需下载）' : '（未就绪）')}`,
      });
    }
    for (const r of state.refClips) {
      opts.push({
        id: `ref:${r.id}`,
        kind: 'seedvc',
        name: r.name,
        ready: true,
        downloadable: false,
        label: `[克隆] ${r.name}`,
      });
    }
    opts.push({
      id: '__orig__',
      kind: 'orig',
      name: '保持原唱',
      ready: true,
      downloadable: false,
      label: '保持原唱',
    });
    return opts;
  }

  function getRelayVoiceName(voiceId) {
    if (!voiceId || voiceId === '__orig__') return '原唱';
    if (voiceId.startsWith('ref:')) {
      const rid = voiceId.slice(4);
      const rc = state.refClips.find((r) => r.id === rid);
      return rc ? rc.name : '克隆音色';
    }
    const v = state.voices.find((x) => x.id === voiceId);
    return v ? v.name : voiceId;
  }

  function getRelayVoiceColor(voiceId) {
    if (!voiceId || voiceId === '__orig__') return '#8e8e93';
    const idx = state.relayLineup.findIndex((s) => s.voiceId === voiceId);
    if (idx >= 0) return RELAY_PALETTE[idx % RELAY_PALETTE.length];
    let h = 0;
    for (let i = 0; i < voiceId.length; i++) h = (h * 31 + voiceId.charCodeAt(i)) | 0;
    return RELAY_PALETTE[Math.abs(h) % RELAY_PALETTE.length];
  }

  function getEffectiveTrackDuration() {
    const P = getPlayer();
    const a = P && P.audio;
    if (activeSong && activeSong.totalSamples > 0 && activeSong.key === state.trackKey) {
      return activeSong.totalSamples / SAMPLE_RATE;
    }
    if (a && Number.isFinite(a.duration) && a.duration > 0) return a.duration;
    if (state.trackDuration > 0) return state.trackDuration;
    const rawLy = P && P.state && Array.isArray(P.state.lyric) ? P.state.lyric : [];
    const last = rawLy.length ? rawLy[rawLy.length - 1] : null;
    if (last && Number.isFinite(Number(last.t))) return Math.max(15, Number(last.t) + 12);
    return 0;
  }

  function getCleanTimedLyrics() {
    const P = getPlayer();
    const raw = P && P.state && Array.isArray(P.state.lyric) ? P.state.lyric : [];
    const out = [];
    for (const l of raw) {
      if (!l) continue;
      const t = Number(l.t);
      const txt = String(l.text || '').trim();
      if (!Number.isFinite(t) || t < 0 || !txt) continue;
      // 跳过纯元信息行（作词/作曲/编曲等无演唱时间戳行，避免把前奏算成正式歌词句）
      if (out.length < 4 && /^(作词|作曲|编曲|词|曲|演唱|制作人|混音|监制|出品|录音|原唱)\s*[:：]/.test(txt)) continue;
      out.push({ t, text: txt });
    }
    return out;
  }

  function rebuildRelayParts(opts = {}) {
    const preserveManual = !!opts.preserveManual;
    const dur = getEffectiveTrackDuration();
    if (!state.relayLineup.length) {
      state.relayLineup = [{ voiceId: 'tomori', pitch: 'auto' }, { voiceId: 'manbo', pitch: 'auto' }];
    }
    const prevParts = preserveManual ? state.relayParts : [];
    const parts = [];
    const lineup = state.relayLineup;
    const lyrics = getCleanTimedLyrics();
    const useLyrics = state.relaySplitMode === 'lyric' && lyrics.length >= 2;

    if (dur <= 0 && !useLyrics) {
      state.relayParts = [];
      state.relayTrackKey = state.trackKey;
      return;
    }

    const totalDur = Math.max(dur || 0, lyrics.length ? (lyrics[lyrics.length - 1].t + 10) : 0);

    if (useLyrics) {
      const n = Math.max(1, Math.min(32, Math.round(Number(state.relayLinesPerPart) || 4)));
      const numParts = Math.ceil(lyrics.length / n);
      for (let p = 0; p < numParts; p++) {
        const startIdx = p * n;
        const endIdx = Math.min(lyrics.length, startIdx + n);
        const startSec = p === 0 ? 0 : Math.max(parts[p - 1].startSec + 0.5, lyrics[startIdx].t - 0.12);
        const nextStart = endIdx < lyrics.length ? Math.max(startSec + 0.5, lyrics[endIdx].t - 0.12) : totalDur;
        const endSec = p === numParts - 1 ? Math.max(startSec + 1, totalDur) : Math.min(totalDur, nextStart);
        const slot = lineup[p % lineup.length];
        const prev = prevParts[p];
        const keepManual = !!(preserveManual && prev && prev.manualVoice);
        const firstLine = lyrics[startIdx] ? lyrics[startIdx].text : '';
        parts.push({
          startSec,
          endSec,
          voiceId: keepManual ? prev.voiceId : slot.voiceId,
          pitch: keepManual ? prev.pitch : slot.pitch,
          lineCount: endIdx - startIdx,
          previewText: `第 ${startIdx + 1}–${endIdx} 句 · ${firstLine}`,
          manualVoice: keepManual,
        });
      }
    } else {
      const sec = Math.max(5, Math.min(60, Number(state.relaySecPerPart) || 15));
      const numParts = Math.max(1, Math.ceil(totalDur / sec));
      for (let p = 0; p < numParts; p++) {
        const startSec = p * sec;
        const endSec = Math.min(totalDur, (p + 1) * sec);
        if (endSec - startSec < 0.8 && parts.length > 0) {
          parts[parts.length - 1].endSec = totalDur;
          break;
        }
        const slot = lineup[p % lineup.length];
        const prev = prevParts[p];
        const keepManual = !!(preserveManual && prev && prev.manualVoice);
        parts.push({
          startSec,
          endSec,
          voiceId: keepManual ? prev.voiceId : slot.voiceId,
          pitch: keepManual ? prev.pitch : slot.pitch,
          lineCount: 0,
          previewText: `Part ${p + 1}（按 ${sec} 秒切分）`,
          manualVoice: keepManual,
        });
      }
    }

    state.relayParts = parts;
    state.relayTrackKey = state.trackKey;
  }

  function splitRelayAtCurrentTime() {
    const P = getPlayer();
    const a = P && P.audio;
    const curSec = (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0;
    if (!state.relayParts.length || state.relayTrackKey !== state.trackKey) {
      rebuildRelayParts({ preserveManual: false });
    }
    const idx = state.relayParts.findIndex((p) => curSec >= p.startSec + 1.2 && curSec <= p.endSec - 1.2);
    if (idx < 0) {
      state.info = '请先播放到某一段落中间位置（距离边界至少 1.2 秒）再切分新 Part';
      renderTopStatus();
      return;
    }
    const target = state.relayParts[idx];
    const nextSlot = state.relayLineup[(idx + 1) % Math.max(1, state.relayLineup.length)] || { voiceId: 'manbo', pitch: 'auto' };
    const rightVoice = nextSlot.voiceId === target.voiceId && state.relayLineup.length > 1
      ? state.relayLineup[(idx + 2) % state.relayLineup.length]
      : nextSlot;
    const rightPart = {
      startSec: curSec,
      endSec: target.endSec,
      voiceId: rightVoice.voiceId,
      pitch: rightVoice.pitch || 'auto',
      lineCount: 0,
      previewText: `自定义切分 @ ${fmtTime(curSec)}`,
      manualVoice: true,
    };
    target.endSec = curSec;
    target.manualVoice = true;
    state.relayParts.splice(idx + 1, 0, rightPart);
    state.info = `已在 ${fmtTime(curSec)} 切出新 Part，可自由指定各段音色`;
    renderRelayMode();
    renderTopStatus();
  }

  function findRelayPartAtSec(sec) {
    if (!state.relayParts.length) return -1;
    for (let i = 0; i < state.relayParts.length; i++) {
      const p = state.relayParts[i];
      if (sec >= p.startSec && sec < p.endSec) return i;
    }
    if (sec >= state.relayParts[state.relayParts.length - 1].startSec) return state.relayParts.length - 1;
    return 0;
  }

  async function probeRelayVoiceShift(jobId, vocalMono, spansForVoice, voiceObj, pitchSetting) {
    if (!voiceObj) return 0;
    if (pitchSetting !== 'auto') return Number(pitchSetting) || 0;
    const swapApi = getDesktopSwap();
    const collected = [];
    let totalLen = 0;
    const maxSampleLen = 10 * SAMPLE_RATE;
    for (const sp of spansForVoice) {
      const slice = vocalMono.subarray(sp.startSample, sp.endSample);
      if (!slice.length) continue;
      collected.push(slice);
      totalLen += slice.length;
      if (totalLen >= maxSampleLen) break;
    }
    if (totalLen < SAMPLE_RATE) return 0;
    const probeBuf = new Float32Array(Math.min(totalLen, maxSampleLen));
    let pos = 0;
    for (const s of collected) {
      const take = Math.min(s.length, probeBuf.length - pos);
      probeBuf.set(s.subarray(0, take), pos);
      pos += take;
      if (pos >= probeBuf.length) break;
    }
    const r = await swapApi.analyzeF0({ jobId, vocal: probeBuf });
    if (r && r.medianF0 > 40) {
      const targetHz = voiceObj.naturalPitchHz || 285;
      const semis = 12 * Math.log2(targetHz / r.medianF0);
      return semis >= 6.5 ? 12 : (semis <= -6.5 ? -12 : 0);
    }
    return 0;
  }

  async function startModeRelay() {
    if (!hasAcceptedDisclaimer() || state.disclaimerOpen) return;
    const swapApi = getDesktopSwap();
    const singApi = getDesktopSing();
    if (!swapApi || !singApi) {
      state.error = '分段轮唱仅支持 LIZI 桌面端';
      renderAll();
      return;
    }
    if (!state.relayParts.length || state.relayTrackKey !== state.trackKey) {
      rebuildRelayParts({ preserveManual: false });
    }
    if (!state.relayParts.length) {
      state.error = '请先播放一首歌曲，以便生成轮唱分段';
      renderAll();
      return;
    }
    const hasAiPart = state.relayParts.some((p) => p.voiceId && p.voiceId !== '__orig__');
    if (!hasAiPart) {
      state.error = '所有段落均为「保持原唱」，请至少为一个 Part 选择 AI 音色';
      renderAll();
      return;
    }

    // 校验所有被选中的 RVC 音色和克隆参考音频均有效
    const rvcIds = new Set();
    const refIds = new Set();
    for (const p of state.relayParts) {
      if (!p.voiceId || p.voiceId === '__orig__') continue;
      if (p.voiceId.startsWith('ref:')) {
        const rid = p.voiceId.slice(4);
        if (!state.refClips.some((r) => r.id === rid)) {
          state.error = `分段中引用的参考音色不存在，请重新分配音色`;
          renderAll();
          return;
        }
        refIds.add(rid);
      } else {
        const v = state.voices.find((x) => x.id === p.voiceId);
        if (!v || (!v.ready && !v.downloadable)) {
          state.error = `音色「${getRelayVoiceName(p.voiceId)}」不可用`;
          renderAll();
          return;
        }
        rvcIds.add(v.id);
      }
    }

    cancelCurrentJob();
    const jobId = `relay_${++jobSeq}_${Date.now()}`;
    currentJobId = jobId;
    state.error = '';
    state.info = '';
    state.running = true;
    state.autoChainVoice = false;
    state.progressPct = 0;
    renderAll();

    try {
      const meta = currentTrackMeta();
      const entry = await ensureSongDecoded(meta);
      if (currentJobId !== jobId) return;

      // 重新按真实解码时长校准边界，确保尾段覆盖到整首结束
      const realDur = entry.totalSamples / SAMPLE_RATE;
      if (!state.relayParts.length || state.relayTrackKey !== entry.key) {
        state.trackDuration = realDur;
        rebuildRelayParts({ preserveManual: false });
      } else if (state.relayParts.length) {
        state.relayParts[state.relayParts.length - 1].endSec = realDur;
      }

      // 1. 分离伴奏/干声（如已分轨则 0ms 复用缓存）
      const singSt = await singApi.getStatus();
      if (!singSt.modelReady) {
        state.phaseText = '首次使用：正在下载 MDX-Net 伴奏分轨模型 (~64 MB)…';
        renderTopStatus();
        await singApi.ensureModel();
      }
      for (let idx = 0; idx < entry.numChunks; idx++) {
        if (currentJobId !== jobId) return;
        if (!entry.instChunks.has(idx)) {
          state.phaseText = `第 1/2 步：正在分离原曲伴奏 (${idx + 1}/${entry.numChunks})…`;
          state.progressPct = Math.round(((idx + 0.5) / entry.numChunks) * 20);
          renderTopStatus();
        }
        const inst = await ensureChunkSeparated(jobId, entry, idx);
        if (!inst || currentJobId !== jobId) return;
      }
      const stems = assembleFullTrackStems(entry);

      // 2. 按需下载底座与所需音色
      if (rvcIds.size > 0) {
        if (!state.rvcBaseReady) {
          state.phaseText = '正在下载 RVC 底座（ContentVec + RMVPE）…';
          renderTopStatus();
          const st = await swapApi.ensureRvcBase();
          applyBackendStatus(st);
        }
        for (const vid of rvcIds) {
          if (currentJobId !== jobId) return;
          const vObj = state.voices.find((x) => x.id === vid);
          if (vObj && !vObj.ready && vObj.downloadable) {
            state.phaseText = `首次使用「${vObj.name}」：正在按需下载音色模型…`;
            renderTopStatus();
            const stV = await swapApi.ensureVoice(vid);
            applyBackendStatus(stV);
          }
        }
      }
      const refPcmMap = new Map();
      if (refIds.size > 0) {
        if (!state.seedVcReady) {
          state.phaseText = '首次使用克隆音色轮唱：正在下载 Seed-VC v2 底座 (~862 MB)…';
          renderTopStatus();
          const stS = await swapApi.ensureSeedVc();
          applyBackendStatus(stS);
        }
        for (const rid of refIds) {
          if (currentJobId !== jobId) return;
          const res = await swapApi.readRefClip(rid);
          if (!res || !res.ok || !res.buffer) throw new Error('读取已保存的参考音色失败');
          const { L, R } = await decodeArrayBufferTo44100(res.buffer);
          const mono = new Float32Array(Math.min(L.length, SAMPLE_RATE * 25));
          for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (L[i] + R[i]);
          refPcmMap.set(rid, mono);
        }
      }
      if (currentJobId !== jobId) return;

      // 3. 准备渲染分片（长段自动切为 <=14s 子片以保证稳定与低显存）
      const N = entry.totalSamples;
      const maxSpanSamples = Math.floor(14.0 * SAMPLE_RATE);
      const rawSpans = [];
      for (let pi = 0; pi < state.relayParts.length; pi++) {
        const part = state.relayParts[pi];
        const pStart = Math.max(0, Math.min(N, Math.round(part.startSec * SAMPLE_RATE)));
        const pEnd = Math.max(pStart, Math.min(N, Math.round(part.endSec * SAMPLE_RATE)));
        if (pEnd - pStart <= 64) continue;
        let cur = pStart;
        while (cur < pEnd) {
          const nxt = Math.min(pEnd, cur + maxSpanSamples);
          rawSpans.push({
            partIndex: pi,
            startSample: cur,
            endSample: nxt,
            voiceId: part.voiceId || '__orig__',
            pitch: part.pitch || 'auto',
          });
          cur = nxt;
        }
      }

      await ensureWorklet();
      activeSong = entry;
      entry.swapChunks.clear();
      entry.swapTag = `relay:${state.relayParts.length}:${Date.now()}`;
      state.totalChunks = entry.numChunks;
      state.sepDone = entry.instChunks.size;
      state.swapDone = 0;
      loadSongIntoWorklet(entry, true);

      const fullSwapL = new Float32Array(N);
      const fullSwapR = new Float32Array(N);
      const padSamples = Math.floor(0.15 * SAMPLE_RATE);

      const writeSpanBlended = (sStart, sEnd, srcL, srcR, trimOff) => {
        const sLen = sEnd - sStart;
        const avail = Math.min(sLen, Math.max(0, srcL.length - trimOff));
        const fadeN = Math.min(Math.floor(0.04 * SAMPLE_RATE), Math.floor(avail / 4));
        for (let i = 0; i < avail; i++) {
          let w = 1.0;
          if (fadeN > 0 && i < fadeN) w = 0.5 * (1 - Math.cos((Math.PI * i) / fadeN));
          else if (fadeN > 0 && i >= avail - fadeN) w = 0.5 * (1 - Math.cos((Math.PI * (avail - 1 - i)) / fadeN));
          fullSwapL[sStart + i] += srcL[trimOff + i] * w;
          fullSwapR[sStart + i] += srcR[trimOff + i] * w;
        }
      };

      const pushedChunks = new Set();
      const flushChunksUpTo = (limitSample) => {
        for (let idx = 0; idx < entry.numChunks; idx++) {
          if (pushedChunks.has(idx)) continue;
          const start = idx * STEP;
          const end = Math.min(N, start + CHUNK_SAMPLES);
          if (end > limitSample) break;
          const swObj = {
            swapL: fullSwapL.subarray(start, end).slice(),
            swapR: fullSwapR.subarray(start, end).slice(),
          };
          entry.swapChunks.set(idx, swObj);
          const inst = entry.instChunks.get(idx);
          if (inst) sendChunkToWorklet(entry, idx, inst, swObj);
          pushedChunks.add(idx);
        }
        state.swapDone = entry.swapChunks.size;
      };

      // Phase A: 保持原唱的段落直接混入
      const origSpans = rawSpans.filter((s) => s.voiceId === '__orig__');
      for (const sp of origSpans) {
        writeSpanBlended(sp.startSample, sp.endSample, stems.vocalL, stems.vocalR, sp.startSample);
      }

      const rvcSpans = rawSpans.filter((s) => s.voiceId !== '__orig__' && !s.voiceId.startsWith('ref:'));
      const seedSpans = rawSpans.filter((s) => s.voiceId.startsWith('ref:'));
      const totalAiSpans = Math.max(1, rvcSpans.length + seedSpans.length);
      let doneAiSpans = 0;
      let countMs = 0;
      let avgMs = 0;

      // Phase B: RVC 段落（按顺序渲染；若无 Seed-VC 段落可边算边听）
      if (rvcSpans.length > 0) {
        state.phaseText = '正在分析各轮唱音色的最佳八度偏移…';
        state.progressPct = 22;
        renderTopStatus();

        const shiftCache = new Map();
        const shiftSummaryParts = [];
        for (const vid of rvcIds) {
          if (currentJobId !== jobId) return;
          const vObj = state.voices.find((x) => x.id === vid);
          const group = rvcSpans.filter((s) => s.voiceId === vid);
          const manualPitch = group.find((s) => s.pitch !== 'auto');
          const sh = await probeRelayVoiceShift(jobId, stems.vocalMono, group, vObj, manualPitch ? manualPitch.pitch : 'auto');
          shiftCache.set(vid, sh);
          shiftSummaryParts.push(`${vObj ? vObj.name : vid}:${sh > 0 ? `+${sh}` : sh}`);
        }
        state.relayShiftSummary = shiftSummaryParts.join(' / ');

        for (let k = 0; k < rvcSpans.length; k++) {
          if (currentJobId !== jobId) return;
          const sp = rvcSpans[k];
          const vName = getRelayVoiceName(sp.voiceId);
          state.phaseText = `正在合成轮唱 Part ${sp.partIndex + 1} · ${vName} (${doneAiSpans + 1}/${totalAiSpans})…`;
          renderTopStatus();

          const padStart = Math.max(0, sp.startSample - padSamples);
          const padEnd = Math.min(N, sp.endSample + padSamples);
          const sliceMono = stems.vocalMono.subarray(padStart, padEnd).slice();
          const fixedShift = sp.pitch !== 'auto' ? (Number(sp.pitch) || 0) : (shiftCache.get(sp.voiceId) || 0);
          const r = await swapApi.convertRvcChunk({
            jobId,
            chunkIndex: k,
            voiceId: sp.voiceId,
            vocal: sliceMono,
            fixedPitchShift: fixedShift,
            rmsMixRate: state.rmsMixRate,
            reverbMix: state.reverbMix,
          });
          if (!r || r.canceled || currentJobId !== jobId) return;

          writeSpanBlended(sp.startSample, sp.endSample, toFloat32(r.vocalLeft), toFloat32(r.vocalRight), sp.startSample - padStart);
          if (r.backend) state.backend = r.backend;
          if (r.ms > 0) {
            countMs++;
            avgMs = countMs === 1 ? r.ms : (avgMs * 0.65 + r.ms * 0.35);
            state.avgChunkMs = Math.round(avgMs);
          }
          doneAiSpans++;
          state.progressPct = 24 + Math.round((doneAiSpans / totalAiSpans) * 74);

          if (seedSpans.length === 0) {
            const nextStart = (k + 1 < rvcSpans.length) ? rvcSpans[k + 1].startSample : N;
            flushChunksUpTo(nextStart);
            if (!state.active && pushedChunks.size > 0) {
              state.active = true;
              state.compareOrig = false;
              syncAudioRouting();
              pushClockSync(true);
              if (meta.audio && meta.audio.paused) {
                try { await meta.audio.play(); } catch { /* ignore */ }
              }
            }
          }
          renderTopStatus();
        }
      }

      // Phase C: Seed-VC 零样本克隆段落（按 refId 分组，命中参考缓存且只切换一次显存引擎）
      if (seedSpans.length > 0) {
        try { await singApi.unload(); } catch { /* ignore */ }
        const groupedByRef = new Map();
        for (const sp of seedSpans) {
          const rid = sp.voiceId.slice(4);
          if (!groupedByRef.has(rid)) groupedByRef.set(rid, []);
          groupedByRef.get(rid).push(sp);
        }
        for (const [rid, list] of groupedByRef.entries()) {
          const refPcm = refPcmMap.get(rid);
          const vName = getRelayVoiceName(`ref:${rid}`);
          for (const sp of list) {
            if (currentJobId !== jobId) return;
            state.phaseText = `正在零样本克隆 Part ${sp.partIndex + 1} · ${vName} (${doneAiSpans + 1}/${totalAiSpans})…`;
            renderTopStatus();

            const padStart = Math.max(0, sp.startSample - padSamples);
            const padEnd = Math.min(N, sp.endSample + padSamples);
            const sliceMono = stems.vocalMono.subarray(padStart, padEnd).slice();
            const r = await swapApi.convertSeedVc({
              jobId,
              vocal: sliceMono,
              refAudio: refPcm,
              refKey: `relay_ref_${rid}`,
              steps: state.seedSteps,
              rmsMixRate: state.rmsMixRate,
              reverbMix: state.reverbMix,
            });
            if (!r || r.canceled || currentJobId !== jobId) return;

            writeSpanBlended(sp.startSample, sp.endSample, toFloat32(r.vocalLeft), toFloat32(r.vocalRight), sp.startSample - padStart);
            if (r.backend) state.backend = r.backend;
            if (r.ms > 0) {
              countMs++;
              avgMs = countMs === 1 ? r.ms : (avgMs * 0.65 + r.ms * 0.35);
              state.avgChunkMs = Math.round(avgMs);
            }
            doneAiSpans++;
            state.progressPct = 24 + Math.round((doneAiSpans / totalAiSpans) * 74);
            renderTopStatus();
          }
        }
      }

      flushChunksUpTo(N);
      if (currentJobId === jobId) {
        if (!state.active) {
          state.active = true;
          state.compareOrig = false;
          syncAudioRouting();
          pushClockSync(true);
          if (meta.audio && meta.audio.paused) {
            try { await meta.audio.play(); } catch { /* ignore */ }
          }
        }
        state.running = false;
        state.progressPct = 100;
        state.phaseText = `分段轮唱合成完成 · 共 ${state.relayParts.length} 个 Part（仅限本机实时试听）`;
        renderAll();
      }
    } catch (err) {
      if (currentJobId === jobId) {
        state.error = (err && err.message) ? err.message : String(err);
        state.phaseText = '分段轮唱合成中断';
        state.running = false;
        renderAll();
      }
    }
  }

  /* --------------------------------------------------------------------------
   * 6. 取消 / 停用
   * -------------------------------------------------------------------------- */
  function cancelCurrentJob() {
    releaseOriginal();
    if (currentJobId) {
      const old = currentJobId;
      currentJobId = '';
      const singApi = getDesktopSing();
      const swapApi = getDesktopSwap();
      if (singApi) singApi.cancelJob(old).catch(() => {});
      if (swapApi) swapApi.cancelJob(old).catch(() => {});
    }
    state.running = false;
  }

  function stopActiveSwap(keepCache, keepAutoChain) {
    if (autoChainTimer) { clearTimeout(autoChainTimer); autoChainTimer = 0; }
    cancelCurrentJob();
    state.active = false;
    state.swapPlayingActive = false;
    if (!keepAutoChain) state.autoChainVoice = false;
    restoreDeck();
    pushParamsToWorklet();
    if (!keepCache) {
      activeSong = null;
      if (workletNode) workletNode.port.postMessage({ type: 'clear' });
    }
    renderAll();
  }

  /* --------------------------------------------------------------------------
   * 6b. 极简「AI 播放页」交互（点头像即换声 / 切原唱 / 同步滚动歌词）
   * -------------------------------------------------------------------------- */
  function setViewMode(mode) {
    releaseOriginal();
    state.viewMode = mode === 'studio' ? 'studio' : 'player';
    try { localStorage.setItem(VIEW_KEY, state.viewMode); } catch { /* ignore */ }
    renderViewMode();
    if (state.viewMode === 'player') {
      syncPlayerLyricsNow();
      renderPlayerView();
    }
  }

  function selectPlayerOriginal() {
    state.autoChainVoice = false;
    state.error = '';
    if (state.running) {
      stopActiveSwap(true, false);
      return;
    }
    if (state.active) {
      state.compareOrig = true;
      pushParamsToWorklet();
      renderAll();
    } else {
      renderPlayerView();
    }
  }

  function selectPlayerVoice(voiceId) {
    const v = state.voices.find((x) => x.id === voiceId);
    if (!v) return;
    state.mode = 'rvc';
    state.selectedVoiceId = voiceId;
    showLyrics=false;
    state.compareOrig = false;
    state.error = '';
    if (!currentTrackMeta().key) {
      state.error = '先打开本地音乐或搜索一首歌，再点音色换声';
      renderPlayerView();
      return;
    }
    startMode1Rvc();
  }

  function selectPlayerFeatShortcut() {
    state.mode = 'feat';
    const meta = currentTrackMeta();
    if (
      activeSong
      && activeSong.key === meta.key
      && activeSong.swapTag
      && activeSong.swapTag.startsWith('feat:')
      && activeSong.swapChunks.size > 0
      && !state.running
    ) {
      state.active = true;
      state.compareOrig = false;
      syncAudioRouting();
      pushClockSync(true);
      renderAll();
      return;
    }
    setViewMode('studio');
    renderAll();
  }

  function selectPlayerRelayShortcut() {
    state.mode = 'relay';
    const meta = currentTrackMeta();
    if (
      activeSong
      && activeSong.key === meta.key
      && activeSong.swapTag
      && activeSong.swapTag.startsWith('relay:')
      && activeSong.swapChunks.size > 0
      && !state.running
    ) {
      state.active = true;
      state.compareOrig = false;
      syncAudioRouting();
      pushClockSync(true);
      renderAll();
      return;
    }
    if (!state.relayParts.length || state.relayTrackKey !== meta.key) {
      rebuildRelayParts({ preserveManual: false });
    }
    setViewMode('studio');
    renderAll();
  }

  function bindPlayerEvents() {
    if (playerEventsBound) return;
    const P = getPlayer();
    if (!P || typeof P.on !== 'function') return;
    playerEventsBound = true;
    P.on('trackchange', () => {
      handleTrackChanged(currentTrackMeta());
    });
    P.on('source', (payload) => {
      handleTrackSourceReady(payload);
    });
    P.on('lyric', (payload) => {
      if (!state.open || !payload) return;
      // 若在分段轮唱模式下歌词刚异步加载完、且尚未按歌词切分或未手动编辑，则自动按每 N 句重算分段
      if (
        state.mode === 'relay'
        && state.relaySplitMode === 'lyric'
        && Array.isArray(payload.lines)
        && payload.lines.length >= 2
        && !state.relayParts.some((p) => p.manualVoice)
        && (!state.relayParts.length || state.relayParts.every((p) => !p.lineCount))
      ) {
        rebuildRelayParts({ preserveManual: false });
        renderRelayMode();
      }
      if (state.viewMode !== 'player') return;
      renderPlayerLyrics(
        payload.lines || [],
        typeof payload.active === 'number' ? payload.active : -1,
        typeof payload.charIndex === 'number' ? payload.charIndex : -1
      );
    });
    P.on('queuechange', () => {
      if (state.open && vspQueueOpen) renderQueuePopover();
    });
  }

  function syncPlayerLyricsNow() {
    const P = getPlayer();
    if (!P || !P.state) return;
    const lines = Array.isArray(P.state.lyric) ? P.state.lyric : [];
    const active = typeof P.state.lyricIndex === 'number' ? P.state.lyricIndex : -1;
    const charIdx = typeof P.state.charIndex === 'number' ? P.state.charIndex : -1;
    renderPlayerLyrics(lines, active, charIdx);
  }

  function renderPlayerLyrics(lines, active, charIndex = -1) {
    if (!rootEl) return;
    updateArtMode();
    const box = rootEl.querySelector('#vsp-lyrics');
    if (!box) return;

    if (!Array.isArray(lines) || !lines.length) {
      if (vspLySig !== 'empty') {
        vspLySig = 'empty';
        vspActiveLyIdx = -1;
        vspActiveCharIdx = -1;
        vspLyHasTarget = false;
        box.innerHTML = `<div class="vsp-ly-empty">这首歌暂无同步歌词</div>`;
      }
      return;
    }

    const first = lines[0];
    const last = lines[lines.length - 1];
    const sig = `${lines.length}|${first ? first.t : ''}|${first ? first.text : ''}|${last ? last.text : ''}`;
    let rebuilt = false;
    if (vspLySig !== sig) {
      vspLySig = sig;
      vspActiveLyIdx = -1;
      vspActiveCharIdx = -1;
      rebuilt = true;
      box.innerHTML = lines.map((l, i) => {
        let bodyHtml = '';
        if (Array.isArray(l.chars) && l.chars.length) {
          bodyHtml = l.chars.map((ch, ci) => `<span class="vsp-ly__c" data-ci="${ci}">${esc(ch.c || '')}</span>`).join('');
        } else {
          bodyHtml = esc(l.text || '');
        }
        const tr = l.tr ? `<span class="vsp-ly__tr">${esc(l.tr)}</span>` : '';
        return `<p class="vsp-ly" data-i="${i}" data-t="${Number(l.t) || 0}">${bodyHtml}${tr}</p>`;
      }).join('');
      box.scrollTop = 0;
      vspLyCurScroll = 0;
      vspLyTargetScroll = 0;
    }

    if (active !== vspActiveLyIdx || rebuilt) {
      vspActiveLyIdx = active;
      vspActiveCharIdx = -1;
      const rows = box.querySelectorAll('.vsp-ly');
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const isAct = i === active;
        row.classList.toggle('is-active', isAct);
        if (!isAct) {
          row.querySelectorAll('.vsp-ly__c.is-sung').forEach((s) => s.classList.remove('is-sung'));
        }
        if (active >= 0) {
          const d = Math.abs(i - active);
          if (d <= 2) row.dataset.dist = String(d);
          else row.removeAttribute('data-dist');
        } else {
          row.dataset.dist = i <= 2 ? String(i) : '3';
        }
      }

      if (active >= 0 && rows[active]) {
        const curEl = rows[active];
        const targetTop = Math.max(0, curEl.offsetTop - box.clientHeight * 0.38);
        vspLyTargetScroll = targetTop;
        vspLyHasTarget = true;
        if (rebuilt) {
          vspLyCurScroll = targetTop;
          box.scrollTop = targetTop;
        }
      }
    }

    // YRC 逐字顺滑点亮
    if (active >= 0 && charIndex >= 0 && charIndex !== vspActiveCharIdx) {
      vspActiveCharIdx = charIndex;
      const curRow = box.querySelector(`.vsp-ly[data-i="${active}"]`);
      if (curRow) {
        const chars = curRow.querySelectorAll('.vsp-ly__c');
        for (let i = 0; i < chars.length; i++) {
          chars[i].classList.toggle('is-sung', i <= charIndex);
        }
      }
    }
  }

  /* ---- 播放页原地搜歌 & 歌单队列换歌 ---- */
  function closePlayerPopovers() {
    vspSearchOpen = false;
    vspQueueOpen = false;
    if (!rootEl) return;
    const sp = rootEl.querySelector('#vsp-search-pop');
    const qp = rootEl.querySelector('#vsp-queue-pop');
    const qb = rootEl.querySelector('#vsp-btn-queue');
    if (sp) sp.hidden = true;
    if (qp) qp.hidden = true;
    if (qb) qb.classList.remove('is-on');
  }

  async function runPlayerSearch(query) {
    const q = String(query || '').trim();
    vspSearchQuery = q;
    if (!q) {
      vspSearchResults = [];
      vspSearchBusy = false;
      vspSearchErr = '';
      renderSearchPopover();
      return;
    }
    const seq = ++vspSearchSeq;
    vspSearchBusy = true;
    vspSearchErr = '';
    vspSearchOpen = true;
    vspQueueOpen = false;
    renderSearchPopover();

    try {
      let tracks = [];
      if (vspSearchSource === 'local') {
        if (!window.LIZI_LOCAL || typeof window.LIZI_LOCAL.search !== 'function') {
          throw new Error('当前环境不支持本地音乐搜索');
        }
        const rows = await window.LIZI_LOCAL.search(q);
        tracks = (rows || []).map((t) => ({
          id: t.id, source: 'local', name: t.name, artists: t.artists,
          album: t.album, duration: t.duration, cover: t.cover,
        }));
      } else {
        const api = getAPI();
        if (!api) throw new Error('搜索服务未就绪');
        if (vspSearchSource === 'netease') {
          const d = await api.search(q);
          tracks = (d && d.tracks) || [];
        } else if (vspSearchSource === 'qq') {
          const d = await api.qqSearch(q, 20);
          if (d && d.code !== 200) throw new Error(d.error || 'QQ 音乐搜索失败');
          tracks = (d && d.tracks) || [];
        } else {
          const d = await api.srcSearch(vspSearchSource, q, 20);
          if (d && d.code !== 200) throw new Error((d && d.error) || '搜索失败');
          tracks = (d && d.tracks) || [];
        }
      }
      if (seq !== vspSearchSeq) return;
      vspSearchResults = tracks;
      vspSearchBusy = false;
    } catch (err) {
      if (seq !== vspSearchSeq) return;
      vspSearchResults = [];
      vspSearchBusy = false;
      vspSearchErr = (err && err.message) ? err.message : String(err);
    }
    renderSearchPopover();
  }

  function renderSearchPopover() {
    if (!rootEl) return;
    const pop = rootEl.querySelector('#vsp-search-pop');
    const qp = rootEl.querySelector('#vsp-queue-pop');
    const list = rootEl.querySelector('#vsp-search-list');
    if (!pop || !list) return;
    pop.hidden = !vspSearchOpen;
    if (vspSearchOpen && qp) qp.hidden = true;
    const qb = rootEl.querySelector('#vsp-btn-queue');
    if (vspSearchOpen && qb) qb.classList.remove('is-on');

    pop.querySelectorAll('[data-ssrc]').forEach((b) => {
      b.classList.toggle('is-on', b.dataset.ssrc === vspSearchSource);
    });
    if (!vspSearchOpen) return;

    if (!vspSearchQuery) {
      list.innerHTML = `<div class="vsp-pop__empty">输入歌名或歌手，选择歌曲后点击音色换声</div>`;
      return;
    }
    if (vspSearchBusy) {
      list.innerHTML = `<div class="vsp-pop__empty">正在搜索「${esc(vspSearchQuery)}」…</div>`;
      return;
    }
    if (vspSearchErr) {
      list.innerHTML = `<div class="vsp-pop__empty">${esc(vspSearchErr)}</div>`;
      return;
    }
    if (!vspSearchResults.length) {
      list.innerHTML = `<div class="vsp-pop__empty">没有找到「${esc(vspSearchQuery)}」相关歌曲，可切换上方音源试试</div>`;
      return;
    }

    list.innerHTML = vspSearchResults.slice(0, 30).map((t, i) => {
      const cov = t.cover || t.pic || t.picUrl || '';
      const av = cov ? `<img src="${esc(cov)}" alt="">` : '曲';
      const dur = t.duration ? fmtTime(t.duration > 10000 ? t.duration / 1000 : t.duration) : '';
      return `
        <button type="button" class="vsp-song-row" data-sidx="${i}">
          <span class="vsp-song-row__av">${av}</span>
          <span class="vsp-song-row__info">
            <div class="vsp-song-row__name">${esc(t.name || t.title || '未知曲目')}</div>
            <div class="vsp-song-row__art">${esc(t.artists || t.artist || '')}</div>
          </span>
          <span class="vsp-song-row__dur">${esc(dur)}</span>
        </button>
      `;
    }).join('');

    list.querySelectorAll('[data-sidx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.sidx);
        const P = getPlayer();
        if (P && typeof P.playQueue === 'function' && vspSearchResults[idx]) {
          P.playQueue(vspSearchResults, idx, true);
        }
        closePlayerPopovers();
      });
    });
  }

  function renderQueuePopover() {
    if (!rootEl) return;
    const pop = rootEl.querySelector('#vsp-queue-pop');
    const sp = rootEl.querySelector('#vsp-search-pop');
    const list = rootEl.querySelector('#vsp-queue-list');
    const qb = rootEl.querySelector('#vsp-btn-queue');
    const countEl = rootEl.querySelector('#vsp-queue-count');
    if (!pop || !list) return;
    pop.hidden = !vspQueueOpen;
    if (vspQueueOpen && sp) { sp.hidden = true; vspSearchOpen = false; }
    if (qb) qb.classList.toggle('is-on', vspQueueOpen);
    if (!vspQueueOpen) return;

    const P = getPlayer();
    const q = (P && P.state && Array.isArray(P.state.queue)) ? P.state.queue : [];
    const curIdx = (P && P.state && typeof P.state.index === 'number') ? P.state.index : -1;
    if (countEl) countEl.textContent = `当前队列 (${q.length})`;

    if (!q.length) {
      list.innerHTML = `<div class="vsp-pop__empty">播放队列为空，可在右下角直接搜索点歌</div>`;
      return;
    }

    list.innerHTML = q.map((t, i) => {
      const cov = t.cover || t.pic || t.picUrl || '';
      const av = cov ? `<img src="${esc(cov)}" alt="">` : String(i + 1);
      const isCur = i === curIdx;
      return `
        <button type="button" class="vsp-song-row ${isCur ? 'is-cur' : ''}" data-qidx="${i}">
          <span class="vsp-song-row__av">${av}</span>
          <span class="vsp-song-row__info">
            <div class="vsp-song-row__name">${esc(t.name || t.title || '未知曲目')}</div>
            <div class="vsp-song-row__art">${esc(t.artists || t.artist || '')}</div>
          </span>
          <span class="vsp-song-row__dur">${isCur ? '播放中' : ''}</span>
        </button>
      `;
    }).join('');

    list.querySelectorAll('[data-qidx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.qidx);
        const P2 = getPlayer();
        if (P2 && typeof P2.playAt === 'function') P2.playAt(idx);
        closePlayerPopovers();
      });
    });
  }

  /* --------------------------------------------------------------------------
   * 6c. AI 换声使用须知
   * -------------------------------------------------------------------------- */
  // 使用须知与单次操作确认。确认只记录在当前设备，不能代替权利人的许可。
  const prompts = {
    model: ['导入音色模型', '模型将复制到本机音色库。请核对模型许可与声音授权是否允许用于 AI 换声。', '我有权使用这个模型及其音色进行 AI 换声', '继续选模型'],
    audio: ['选择参考音频', '将从录音中提取最多 25 秒的声音用于本机换声。请只选择自己的录音或已获授权的单人录音。', '我有权使用这段录音和其中的声音进行 AI 换声', '继续选音频'],
    mic: ['录制参考声音', '麦克风最多录制 20 秒。请在安静的地方录制自己的声音，避免录入旁人的交谈。', '我只录制自己的声音，并同意用于本机 AI 换声', '继续录音'],
  };
  let noticeRequest = null;
  let sessionAccepted = false;
  const noticeNode = id => rootEl.querySelector('#vs-disc-' + id);

  function readConsent() {
    try {
      const data = JSON.parse(localStorage.getItem(DISCLAIMER_KEY));
      if (data?.version === NOTICE_VERSION && Number.isFinite(data.acceptedAt) && data.acceptedAt > 0) return data;
    } catch { /* 损坏或不可用时重新确认 */ }
    return null;
  }

  function hasAcceptedDisclaimer() {
    return sessionAccepted || !!readConsent();
  }

  function recordConsent(kind) {
    const now = Date.now();
    const data = readConsent() || { version: NOTICE_VERSION, acceptedAt: now };
    if (kind === 'first') sessionAccepted = true;
    else {
      const recent = Array.isArray(data.recent) ? data.recent.slice(-29) : [];
      data.recent = [...recent, { kind, at: now }];
    }
    try { localStorage.setItem(DISCLAIMER_KEY, JSON.stringify(data)); }
    catch { /* 无持久存储时本次会话有效，下次启动重新确认 */ }
  }

  function updateNoticeButton() {
    const req = noticeRequest;
    if (!req) return;
    const first = req.kind === 'first';
    const remaining = Math.max(0, Math.ceil((req.readyAt - performance.now()) / 1000));
    const ok = noticeNode('ok');
    ok.disabled = remaining > 0 || (first && !noticeNode('read').checked)
      || (req.kind !== 'review' && !noticeNode('rights').checked);
    ok.textContent = remaining ? '请阅读须知（' + remaining + ' 秒）' : req.label;
    if (!remaining) clearInterval(req.timer);
  }

  function closeDisclaimerModal(accepted) {
    const req = noticeRequest;
    if (!req) return;
    if (accepted) {
      updateNoticeButton();
      if (noticeNode('ok').disabled) return;
      if (req.kind !== 'review') recordConsent(req.kind);
    }
    noticeRequest = null;
    clearInterval(req.timer);
    state.disclaimerOpen = false;
    noticeNode('mask').close();
    req.resolve(accepted);
  }

  function requestConsent(kind) {
    if (!state.open || noticeRequest) return Promise.resolve(false);
    const first = kind === 'first';
    const review = kind === 'review';
    const prompt = prompts[kind];
    if (prompt && !hasAcceptedDisclaimer()) return Promise.resolve(false);
    const dialog = noticeNode('mask');
    const date = readConsent()?.acceptedAt;
    noticeNode('title').textContent = prompt?.[0] || 'AI 换声使用须知';
    noticeNode('version').textContent = prompt ? '单次确认' : '版本 ' + NOTICE_VERSION;
    noticeNode('lead').textContent = prompt?.[1] || '换声结果由 AI 合成，不代表原唱或音色提供者本人演唱或认可。';
    noticeNode('general').hidden = !!prompt;
    noticeNode('specific').hidden = !prompt;
    noticeNode('specific').textContent = kind === 'mic' ? '录音可先试听，选择保存后会写入本机音色库。'
      : '如涉及他人的声音，请事先告知本人用途和处理方式，并取得其对本次 AI 换声的单独同意。';
    noticeNode('checks').hidden = review;
    noticeNode('read-row').hidden = !first;
    noticeNode('read').checked = false;
    noticeNode('rights').checked = false;
    noticeNode('commit').textContent = prompt?.[2] || '我只使用自己的声音或获准用于 AI 换声的声音，并有权使用相关素材';
    noticeNode('exit').hidden = review;
    noticeNode('exit').textContent = first ? '暂不使用' : '取消';
    noticeNode('receipt').textContent = review && date ? '本机确认时间 ' + new Date(date).toLocaleString('zh-CN') : '';
    const result = new Promise(resolve => {
      noticeRequest = { kind, resolve, readyAt: performance.now() + (first ? 5000 : 0),
        label: prompt?.[3] || (first ? '同意并继续' : '关闭') };
    });
    if (first) noticeRequest.timer = setInterval(updateNoticeButton, 200);
    state.disclaimerOpen = true;
    updateNoticeButton();
    dialog.showModal();
    noticeNode('body').scrollTop = 0;
    noticeNode('title').focus({preventScroll:true});
    return result;
  }

  function dismissNotice() {
    const first = noticeRequest?.kind === 'first';
    closeDisclaimerModal(false);
    if (first) close();
  }

  function bindNotice(el) {
    el.querySelector('#vs-btn-disclaimer').addEventListener('click', () => requestConsent('review'));
    noticeNode('checks').addEventListener('change', updateNoticeButton);
    noticeNode('ok').addEventListener('click', () => closeDisclaimerModal(true));
    noticeNode('exit').addEventListener('click', dismissNotice);
    noticeNode('mask').addEventListener('cancel', e => { e.preventDefault(); dismissNotice(); });
    document.addEventListener('fullscreenchange', refreshAiLabel);
  }

  // 工坊与混音台可退到后台。关闭面板不应隐藏正在使用的合成音源。
  let aiLabel = null;
  function refreshAiLabel() {
    const mixer = window.LIZI_MIXSUITE;
    const feedback = playbackFeedback();
    const mixing = mixer?.isUsingAiVoice?.() && !mixer.isOpen();
    const pending = !state.open && feedback.preparing && state.mode==='rvc';
    const visible = mixing || (!state.open && feedback.ai) || pending;
    if (!visible) { aiLabel?.remove(); return; }
    if (!aiLabel) {
      aiLabel = document.createElement('div');
      aiLabel.id = 'lizi-ai-audio-label';
      aiLabel.setAttribute('role', 'status');
      aiLabel.textContent = 'AI 合成人声';
    }
    const label = pending && !mixing ? feedback.current+' · 准备好后自动切换' : 'AI 合成人声';
    if (aiLabel.textContent!==label) aiLabel.textContent=label;
    const host = document.fullscreenElement || document.body;
    if (aiLabel.parentElement !== host) host.appendChild(aiLabel);
  }

  /* --------------------------------------------------------------------------
   * 7. 模式 2：选择参考音频 & 麦克风现录 (10~20s)
   * -------------------------------------------------------------------------- */
  async function pickLocalRefAudio() {
    const swapApi = getDesktopSwap();
    if (!swapApi) return;
    try {
      if (!await requestConsent('audio') || !state.open) return;
      const res = await swapApi.pickRefAudio();
      if (!res || res.canceled || !res.buffer) return;
      const { L, R } = await decodeArrayBufferTo44100(res.buffer);
      const mono = new Float32Array(Math.min(L.length, SAMPLE_RATE * 25));
      for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (L[i] + R[i]);
      state.activeRefPcm = mono;
      state.activeRefName = res.name || '本地参考音色';
      state.activeRefDuration = Math.round((mono.length / SAMPLE_RATE) * 10) / 10;
      state.activeRefKey = `file_${Date.now()}_${mono.length}`;
      state.selectedRefId = '';
      state.error = '';
      renderMode2();
    } catch (err) {
      state.error = `读取参考音频失败：${err && err.message ? err.message : err}`;
      renderAll();
    }
  }

  async function selectSavedRefClip(refId) {
    const swapApi = getDesktopSwap();
    if (!swapApi) return;
    try {
      const res = await swapApi.readRefClip(refId);
      if (!res || !res.ok || !res.buffer) return;
      const { L, R } = await decodeArrayBufferTo44100(res.buffer);
      const mono = new Float32Array(L.length);
      for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (L[i] + R[i]);
      state.selectedRefId = refId;
      state.activeRefPcm = mono;
      state.activeRefName = res.refClip.name;
      state.activeRefDuration = res.refClip.durationSec || Math.round((mono.length / SAMPLE_RATE) * 10) / 10;
      state.activeRefKey = `saved_${refId}`;
      state.error = '';
      renderMode2();
    } catch (err) {
      state.error = `加载参考音色失败：${err && err.message ? err.message : err}`;
      renderAll();
    }
  }

  async function saveActiveRefAsPreset() {
    const swapApi = getDesktopSwap();
    if (!swapApi || !state.activeRefPcm) return;
    const inp = rootEl && rootEl.querySelector('#vs-ref-name-input');
    const name = (inp && inp.value.trim()) || state.activeRefName || '我的参考音色';
    try {
      const res = await swapApi.saveRefClip({
        name,
        pcm: state.activeRefPcm,
        sampleRate: SAMPLE_RATE,
      });
      if (res && res.ok) {
        applyBackendStatus(res.status);
        state.selectedRefId = res.refClip.id;
        state.activeRefName = res.refClip.name;
        state.activeRefKey = `saved_${res.refClip.id}`;
        state.info = `已保存参考音色「${res.refClip.name}」，下次可一键选用`;
        renderAll();
      }
    } catch (err) {
      state.error = `保存失败：${err && err.message ? err.message : err}`;
      renderAll();
    }
  }

  async function toggleMicRecord() {
    if (state.recording) {
      stopMicRecord();
      return;
    }
    try {
      if (!await requestConsent('mic') || !state.open) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (!state.open) { stream.getTracks().forEach(t => t.stop()); return; }
      const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      recChunks = [];
      proc.onaudioprocess = (ev) => {
        const ch = ev.inputBuffer.getChannelData(0);
        recChunks.push(new Float32Array(ch));
      };
      src.connect(proc);
      proc.connect(ctx.destination);

      recStream = stream;
      recAudioCtx = ctx;
      recNode = proc;
      state.recording = true;
      state.recordSec = 0;
      const t0 = Date.now();
      recTimer = setInterval(() => {
        state.recordSec = Math.round(((Date.now() - t0) / 1000) * 10) / 10;
        if (state.recordSec >= 20) stopMicRecord();
        else renderMode2();
      }, 150);
      renderMode2();
    } catch (err) {
      state.error = `无法开启麦克风：${err && err.message ? err.message : err}`;
      renderAll();
    }
  }

  function stopMicRecord() {
    if (recTimer) { clearInterval(recTimer); recTimer = 0; }
    state.recording = false;
    try { if (recNode) recNode.disconnect(); } catch { /* ignore */ }
    try { if (recStream) recStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    const sr = (recAudioCtx && recAudioCtx.sampleRate) || SAMPLE_RATE;
    try { if (recAudioCtx) recAudioCtx.close(); } catch { /* ignore */ }
    recNode = null; recStream = null; recAudioCtx = null;

    if (recChunks.length > 0) {
      let total = 0;
      for (const c of recChunks) total += c.length;
      const merged = new Float32Array(total);
      let off = 0;
      for (const c of recChunks) { merged.set(c, off); off += c.length; }
      recChunks = [];
      // 线性重采样到 44100（若麦克风采样率不同）
      let pcm44 = merged;
      if (sr !== SAMPLE_RATE) {
        const dstLen = Math.max(1, Math.round((merged.length * SAMPLE_RATE) / sr));
        pcm44 = new Float32Array(dstLen);
        const ratio = sr / SAMPLE_RATE;
        for (let i = 0; i < dstLen; i++) {
          const p = i * ratio;
          const idx = Math.min(merged.length - 1, p | 0);
          const next = Math.min(merged.length - 1, idx + 1);
          const f = p - idx;
          pcm44[i] = merged[idx] * (1 - f) + merged[next] * f;
        }
      }
      state.activeRefPcm = pcm44;
      state.activeRefName = '麦克风录音';
      state.activeRefDuration = Math.round((pcm44.length / SAMPLE_RATE) * 10) / 10;
      state.activeRefKey = `mic_${Date.now()}`;
      state.selectedRefId = '';
    }
    renderMode2();
  }

  function previewActiveRef() {
    if (!state.activeRefPcm) return;
    try {
      const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
      const buf = ctx.createBuffer(1, state.activeRefPcm.length, SAMPLE_RATE);
      buf.copyToChannel(state.activeRefPcm, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => { try { ctx.close(); } catch {} };
      src.start();
    } catch { /* ignore */ }
  }

  /* --------------------------------------------------------------------------
   * 8. 状态同步与 DOM 渲染
   * -------------------------------------------------------------------------- */
  // The two editions share the Electron model registry. Keep display overrides
  // in the dev renderer only, without changing the release model names.
  const profiles = new Map();
  function profileStore(write, action) {
    return new Promise((resolve,reject)=>{
      const request=indexedDB.open('lizi.voiceswap.dev.profiles',1);
      request.onupgradeneeded=()=>request.result.createObjectStore('voices',{keyPath:'id'});
      request.onerror=()=>reject(request.error);
      request.onsuccess=()=>{
        const db=request.result;
        const tx=db.transaction('voices',write?'readwrite':'readonly');
        const result=action(tx.objectStore('voices'));
        tx.oncomplete=()=>{db.close();resolve(result.result)};
        tx.onabort=()=>{db.close();reject(tx.error)};
      };
    });
  }
  let profilesReady;
  function loadProfiles(){
    return profilesReady ||= profileStore(false,s=>s.getAll()).then(rows=>{
      for(const row of rows)profiles.set(row.id,row);
    }).catch(err=>{profilesReady=null;console.warn('读取开发版音色资料失败',err)});
  }
  async function editProfile({id,name,bio,portrait,reset}) {
    await loadProfiles();
    const status=await getDesktopSwap().getStatus();
    if (!status.voices.some(v=>v.id===id)) throw Error('没有找到这个音色');
    const row={id,name,bio,portrait};
    await profileStore(true,s=>reset?s.delete(id):s.put(row));
    if(reset)profiles.delete(id);else profiles.set(id,row);
    return status;
  }
  function displayVoice(v) {
    const custom=profiles.get(v.id);
    const bio=custom?.bio ?? (v.id==='tomori'?'清亮通透':v.id==='manbo'?'元气清甜':'本地音色');
    return {...v,name:custom?.name||v.name,bio,subtitle:custom?.bio||v.subtitle,portrait:custom?.portrait||''};
  }

  function applyBackendStatus(st) {
    if (!st) return;
    state.desktopReady = !!st.available;
    state.rvcBaseReady = !!st.rvcBaseReady;
    if (Array.isArray(st.rvcBaseFiles)) state.rvcBaseFiles = st.rvcBaseFiles;
    state.seedVcReady = !!st.seedVcReady;
    state.diarizeReady = !!st.diarizeReady;
    state.downloading = !!st.downloading;
    state.downloadingKind = st.downloadingKind || '';
    state.downloadPct = Number(st.downloadPct) || 0;
    state.downloadLabel = st.downloadLabel || '';
    if (st.backend && st.backend !== 'none') state.backend = st.backend;
    if (Array.isArray(st.voices)) {
      state.voices = st.voices.map(displayVoice);
      if (!state.voices.some((v) => v.id === state.selectedVoiceId)) {
        const firstReady = state.voices.find((v) => v.ready) || state.voices[0];
        if (firstReady) state.selectedVoiceId = firstReady.id;
      }
      const usableVoices = state.voices.filter((v) => v.ready || v.downloadable);
      if (state.featVoiceA !== '__orig__' && !state.voices.some((v) => v.id === state.featVoiceA)) {
        state.featVoiceA = usableVoices[0] ? usableVoices[0].id : '__orig__';
      }
      if (state.featVoiceB !== '__orig__' && !state.voices.some((v) => v.id === state.featVoiceB)) {
        state.featVoiceB = (usableVoices[1] || usableVoices[0]) ? (usableVoices[1] || usableVoices[0]).id : '__orig__';
      }
    }
    if (Array.isArray(st.refClips)) {
      state.refClips = st.refClips;
    }
  }

  async function refreshStatus() {
    const swapApi = getDesktopSwap();
    if (!swapApi) {
      state.desktopReady = false;
      renderAll();
      return;
    }
    try {
      await loadProfiles();
      const st = await swapApi.getStatus();
      applyBackendStatus(st);
    } catch (err) {
      state.error = err && err.message ? err.message : String(err);
    }
    renderAll();
  }

  function ensureDOM() {
    if (rootEl) return rootEl;
    const el = document.createElement('section');
    el.id = 'lizi-voiceswap';
    el.hidden = true;
    el.innerHTML = `
      <header class="vs__head">
        <div class="vs__brand">
          <div class="vs__title-wrap">
            <h2 class="vs__title">
              <svg class="air-logo" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.8" aria-hidden="true"><path d="M3 14v4m5-9v14m5-19v24m6-18v12m5-16v20m5-13v6"/></svg><span>AI 换声</span>
              <span class="vs__pill" id="vs-pill"><i></i><em id="vs-pill-text">就绪</em></span>
            </h2>
            <div class="vs__sub" id="vs-head-sub">本地 GPU 实时音色替换 · 预设音色与零样本克隆</div>
          </div>
        </div>
        <div class="vs-view-switch" id="vs-view-switch" role="tablist" aria-label="显示模式">
          <span class="vs-view-thumb" aria-hidden="true"></span>
          <button type="button" class="vs-view-btn is-active" data-view="player">轻松换声</button>
          <button type="button" class="vs-view-btn" data-view="studio">专业台</button>
        </div>
        <div class="vs__head-actions">
          <button type="button" id="vq-hold" hidden>按住听原唱</button>
          <button type="button" class="vs-btn vs-btn--accent" id="vs-btn-compare" disabled>对比原唱</button>
          <button type="button" class="vs-btn" id="vs-btn-mixsuite" disabled title="将当前 AI 换声人声与伴奏零耗时送入 LIZI 混音台做母带精修">送入混音台</button>
          <button type="button" class="vs-btn" id="vs-btn-disclaimer" title="查看使用须知及侵权反馈入口">使用须知</button>
          <button type="button" class="vs-btn vs-btn--danger" id="vs-btn-stop" hidden>停止换声</button>
          <button type="button" class="vs-btn vs-btn--icon" id="vs-btn-close" title="关闭（换声可继续在后台播放）">✕</button>
        </div>
      </header>

      <div class="vs__viewport">
      <!-- 极简「AI 播放页」视图（左半角色大图 + 右半景深模糊丝滑歌词 + 底部歌曲信息/换歌/搜歌栏） -->
      <section class="vsp" id="vs-player-view">
        <div class="vsp__main">
          <section class="air-stage">
            <canvas class="air-silk" aria-hidden="true"></canvas>
            <div id="vq-now" role="status" aria-atomic="true">
              <div class="air-kicker"><i></i><span id="air-track-cap">选择歌曲</span></div>
              <h3 id="vq-title">选一首歌开始</h3>
              <div id="vq-artist"></div>
              <div class="vq-import">
                <button type="button" id="vq-local" class="air-primary"><svg viewBox="0 0 24 24"><path d="M2.5 7V5a1 1 0 0 1 1-1H10l2.6 3h8a1 1 0 0 1 1 1v10.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V7Z M2.5 10h19"/></svg><span>打开本地音乐</span></button>
                <input id="vq-file" type="file" accept="audio/*,.flac,.ape,.m4a" multiple hidden>
                <button type="button" id="vq-search"><svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="7.3"/><path d="m16 16 5 5"/></svg>搜索歌曲</button>
              </div>
            </div>
            <button type="button" id="vq-art-mode" hidden>显示歌词</button>
            <div class="vsp-portrait" id="vsp-portrait">
              <div id="vsp-portrait-media"></div>
              <span class="vsp-portrait__badge" id="vsp-portrait-badge"><i></i><em id="vsp-portrait-badge-text">原唱</em></span>
            </div>
            <div class="vsp__lyrics-stage"><div class="vsp-lyrics" id="vsp-lyrics"></div></div>
          </section>

          <section class="air-bank">
            <div class="air-bank-head">
              <div class="air-bank-title"><h3>选择音色</h3><span id="vq-status" role="status"></span></div>
              <div class="air-ensembles">
                <label class="air-chain" title="切歌时沿用当前音色"><input type="checkbox" id="vq-chain" role="switch">下一首沿用</label>
                <button type="button" data-edit-voice id="vq-edit"><svg viewBox="0 0 24 24"><path d="M4 20l4-1L20 7l-4-4L4 15l-1 6zM13 6l4 4"/></svg>编辑音色</button>
                <button type="button" id="vq-import-model"><svg viewBox="0 0 24 24"><path d="M12 4v16M4 12h16"/></svg>导入音色</button>
                <button type="button" data-pvoice="__relay__" title="在专业台按段落分配人声"><svg viewBox="0 0 24 24"><path d="M3 6h7v4H3zM8 14h7v4H8zM14 6h7v4h-7z"/></svg>分段轮唱</button>
                <button type="button" data-pvoice="__feat__" title="为两位歌手分别选择音色"><svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.3"/><path d="M3 20v-1a6 5 0 0 1 12 0v1M16 5a3 3 0 0 1 0 6m1 3q4 1 4 6"/></svg>双人合唱</button>
              </div>
            </div>
            <progress aria-label="换声进度" id="vq-line" max="100" hidden></progress>
            <div class="vsp-dock" id="vsp-dock" role="group" aria-label="选择演唱音色"></div>
          </section>


        </div>

        <footer class="vsp-bottom">
          <div class="vsp-toast" id="vsp-toast" hidden></div>

          <!-- 向上弹出：原地搜歌面板 -->
          <div class="vsp-popover" id="vsp-search-pop" hidden>
            <div class="vsp-pop__head">
              <span class="vsp-pop__title">站内搜歌</span>
              <div class="vsp-pop__srcs" id="vsp-search-srcs">
                <button type="button" class="vsp-pop__src is-on" data-ssrc="netease">网易云</button>
                <button type="button" class="vsp-pop__src" data-ssrc="qq">QQ</button>
                <button type="button" class="vsp-pop__src" data-ssrc="kugou">酷狗</button>
                <button type="button" class="vsp-pop__src" data-ssrc="local">本地</button>
              </div>
            </div>
            <div class="vsp-pop__list" id="vsp-search-list"></div>
          </div>

          <!-- 向上弹出：当前播放队列面板 -->
          <div class="vsp-popover" id="vsp-queue-pop" hidden>
            <div class="vsp-pop__head">
              <span class="vsp-pop__title" id="vsp-queue-count">当前队列</span>
              <button type="button" class="vs-btn" id="vsp-queue-close" style="height:24px;padding:0 8px;font-size:11px;">收起</button>
            </div>
            <div class="vsp-pop__list" id="vsp-queue-list"></div>
          </div>

          <!-- 顶边全宽极简进度条 -->
          <div class="vsp-bar" id="vsp-bar" title="点击或拖动跳转播放进度">
            <canvas class="vsp-bar-canvas" id="vsp-bar-canvas"></canvas>
            <div class="vsp-bar-fill" id="vsp-bar-fill"></div>
          </div>

          <div class="vsp-bottom__inner">
            <div class="vsp-dock-song">
              <div class="vsp-dock-thumb" id="vsp-dock-thumb">曲</div>
              <div class="vsp-dock-meta">
                <div class="vsp-dock-title" id="vsp-title">未播放曲目</div>
                <div class="vsp-dock-sub" id="vsp-sub">选一位角色或搜索歌曲开始听</div>
              </div>
            </div>

            <div class="vsp-dock-center">
              <button type="button" class="vsp-ctrl" id="vsp-btn-prev" title="上一首" aria-label="上一首">
                <svg viewBox="0 0 24 24"><path d="M6 6h2v12H6V6zm3.5 6l8.5 6V6l-8.5 6z"/></svg>
              </button>
              <button type="button" class="vsp-ctrl vsp-ctrl--play" id="vsp-btn-play" title="播放 / 暂停" aria-label="播放或暂停">
                <svg id="vsp-play-icon" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
              </button>
              <button type="button" class="vsp-ctrl" id="vsp-btn-next" title="下一首" aria-label="下一首">
                <svg viewBox="0 0 24 24"><path d="M16 6h2v12h-2V6zM6 18l8.5-6L6 6v12z"/></svg>
              </button>
              <span class="vsp-time-pill"><span id="vsp-time-cur">0:00</span> / <span id="vsp-time-dur">0:00</span></span>
            </div>

            <div class="vsp-dock-tools">
              <div class="vsp-search-box">
                <svg class="vsp-search-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
                <input type="text" class="vsp-search-input" id="vsp-search-input" placeholder="搜索歌曲并换唱…" autocomplete="off">
                <button type="button" class="vsp-search-clear" id="vsp-search-clear" hidden title="清空">×</button>
              </div>
              <button type="button" class="vs-btn" id="vsp-btn-queue" title="切换当前队列歌曲">队列</button>
            </div>
          </div>
        </footer>
      </section>

      <div class="vs__body" id="vs-studio-body">
        <aside class="vs__side">
          <div class="vs-tabs" role="tablist">
            <button type="button" class="vs-tab is-active" data-mode="rvc">
              <span>音色库</span><span class="vs-tab__badge">极速</span>
            </button>
            <button type="button" class="vs-tab" data-mode="relay">
              <span>分段轮唱</span><span class="vs-tab__badge">Part</span>
            </button>
            <button type="button" class="vs-tab" data-mode="feat">
              <span>双人 Feat</span><span class="vs-tab__badge">分轨</span>
            </button>
            <button type="button" class="vs-tab" data-mode="seedvc">
              <span>声音克隆</span><span class="vs-tab__badge">零样本</span>
            </button>
          </div>

          <!-- 模式 1：RVC v2 -->
          <div id="vs-pane-rvc" class="vs-pane" style="display:flex;flex-direction:column;gap:12px;">
            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">选择音色</span><button type="button" class="vs-btn ae-studio" data-edit-voice>编辑音色</button>
                <span class="vs-sec__hint" id="vs-rvc-base-hint">检查底座中…</span>
              </div>
              <div class="vs-voice-grid" id="vs-voice-grid"></div>
              <div class="vs-model-box" id="vs-model-box">
                <div class="vs-model-box__head">
                  <span class="vs-model-box__title">底模与外部导入</span>
                  <div class="vs-model-pills" id="vs-base-pills"></div>
                </div>
                <p class="vs-model-box__hint">把底模或音色文件 (.onnx) 直接拖进窗口即可自动归位；自动下载慢时可从网盘下载后导入。</p>
                <div class="vs-model-box__acts">
                  <button type="button" class="vs-btn vs-btn--sm" id="vs-btn-import-models">导入底模 / 音色</button>
                  <button type="button" class="vs-btn vs-btn--sm" id="vs-btn-pan-quark">夸克网盘</button>
                  <button type="button" class="vs-btn vs-btn--sm" id="vs-btn-pan-baidu">百度网盘</button>
                  <button type="button" class="vs-btn vs-btn--sm" id="vs-btn-open-models-dir">打开目录</button>
                </div>
              </div>
            </div>

            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">音高适配</span>
                <span class="vs-row__val" id="vs-pitch-val">自动</span>
              </div>
              <div class="vs-chips" id="vs-pitch-chips">
                <button type="button" class="vs-chip is-on" data-pitch="auto">自动八度</button>
                <button type="button" class="vs-chip" data-pitch="-12">-12 女转男</button>
                <button type="button" class="vs-chip" data-pitch="0">0 原调</button>
                <button type="button" class="vs-chip" data-pitch="12">+12 男转女</button>
              </div>
              <input type="range" class="vs-range" id="vs-pitch-range" min="-12" max="12" step="1" value="0">
            </div>

            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">听感融合</span>
              </div>
              <div class="vs-row">
                <span class="vs-row__label">响度跟随</span>
                <span class="vs-row__val" id="vs-rms-val">72%</span>
              </div>
              <input type="range" class="vs-range" id="vs-rms-range" min="0" max="100" step="1" value="72">
              <div class="vs-row">
                <span class="vs-row__label">空间混响</span>
                <span class="vs-row__val" id="vs-rev-val">12%</span>
              </div>
              <input type="range" class="vs-range" id="vs-rev-range" min="0" max="35" step="1" value="12">
            </div>

            <button type="button" class="vs-btn vs-btn--primary vs-btn--lg" id="vs-btn-run-rvc">开始整首换声</button>
          </div>

          <!-- 分段轮唱：一个音色唱一个 Part（每 4 句默认，支持自定义句数/秒数/手动指定每段音色） -->
          <div id="vs-pane-relay" class="vs-pane" hidden style="display:flex;flex-direction:column;gap:12px;">
            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">轮唱分段规则</span>
                <span class="vs-sec__hint" id="vs-relay-meta-hint">默认每 4 句轮换</span>
              </div>
              <div class="vs-chips" id="vs-relay-split-chips">
                <button type="button" class="vs-chip is-on" data-rsplit="lyric">按歌词句数</button>
                <button type="button" class="vs-chip" data-rsplit="time">按固定秒数</button>
              </div>
              <div id="vs-relay-lyric-opts" style="margin-top:6px;">
                <div class="vs-chips" id="vs-relay-lines-chips">
                  <button type="button" class="vs-chip" data-rlines="2">2 句</button>
                  <button type="button" class="vs-chip is-on" data-rlines="4">4 句</button>
                  <button type="button" class="vs-chip" data-rlines="6">6 句</button>
                  <button type="button" class="vs-chip" data-rlines="8">8 句</button>
                </div>
                <div class="vs-relay-custom-row">
                  <span class="vs-row__label">自定义每 Part 句数</span>
                  <input type="number" class="vs-relay-num" id="vs-relay-lines-input" min="1" max="32" value="4">
                  <span class="vs-row__label">句</span>
                </div>
              </div>
              <div id="vs-relay-time-opts" hidden style="margin-top:6px;">
                <div class="vs-relay-custom-row">
                  <span class="vs-row__label">每 Part 时长</span>
                  <input type="number" class="vs-relay-num" id="vs-relay-sec-input" min="5" max="60" value="15">
                  <span class="vs-row__label">秒</span>
                </div>
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;">
                <button type="button" class="vs-btn" id="vs-btn-relay-rebuild">重新生成分段</button>
                <button type="button" class="vs-btn" id="vs-btn-relay-split-now" title="在当前播放进度处手动切出一刀">当前进度切分</button>
              </div>
            </div>

            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">轮唱音色排班</span>
                <button type="button" class="vs-btn" id="vs-btn-relay-add-slot" style="height:24px;padding:0 8px;font-size:11px;">+ 添加音色</button>
              </div>
              <div class="vs-relay-lineup" id="vs-relay-lineup"></div>
              <div class="vs-sec__hint" style="margin-top:6px;">支持预设/导入 RVC、已保存克隆音色及原唱混排；可在右侧时间轴单独改任意 Part 音色</div>
            </div>

            <button type="button" class="vs-btn vs-btn--primary vs-btn--lg" id="vs-btn-run-relay">开始生成分段轮唱（边算边听）</button>
          </div>

          <!-- 独立模式：双人 Feat（多音色声纹分轨） -->
          <div id="vs-pane-feat" class="vs-pane" hidden style="display:flex;flex-direction:column;gap:12px;">
            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">人声声纹检测</span>
                <span class="vs-sec__hint" id="vs-feat-base-hint">检查模型中…</span>
              </div>
              <button type="button" class="vs-btn" id="vs-btn-feat-detect" style="width:100%;">检测当前歌曲人声音色</button>
              <div class="vs-feat-verdict" id="vs-feat-verdict">
                <div class="vs-feat-verdict__head">
                  <span id="vs-feat-verdict-title">尚未检测当前歌曲</span>
                  <span class="vs-feat-verdict__meta" id="vs-feat-verdict-meta"></span>
                </div>
                <div class="vs-feat-verdict__reason" id="vs-feat-verdict-reason">
                  以声纹与音色检测为主、歌曲作者信息为辅：既避免把「编曲+歌手」误拆成双人，也能识别单人换腔/效果器带来的双音色。
                </div>
              </div>
              <div class="vs-chips" id="vs-feat-force-chips">
                <button type="button" class="vs-chip is-on" data-force="auto">自动判定</button>
                <button type="button" class="vs-chip" data-force="dual">强制拆双人</button>
                <button type="button" class="vs-chip" data-force="solo">合并单人</button>
                <button type="button" class="vs-chip" id="vs-btn-feat-reset-locks" hidden>重置手动</button>
              </div>
              <div class="vs-row">
                <span class="vs-row__label">音色区分灵敏度</span>
                <span class="vs-row__val" id="vs-feat-sens-val">均衡 50%</span>
              </div>
              <input type="range" class="vs-range" id="vs-feat-sens-range" min="0" max="100" step="1" value="50">
            </div>

            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">双人 Feat 音色分配</span>
                <button type="button" class="vs-btn" id="vs-btn-feat-swap" style="height:24px;padding:0 8px;font-size:11px;">对调 A ↔ B</button>
              </div>
              <div class="vs-feat-slots">
                <div class="vs-feat-slot vs-feat-slot--a">
                  <div class="vs-feat-slot__avatar" id="vs-feat-avatar-a">A</div>
                  <div class="vs-feat-slot__main">
                    <div class="vs-feat-slot__head">
                      <span class="vs-feat-tag"><i style="background:#fa2d48"></i>声部 A</span>
                      <span class="vs-feat-slot__count" id="vs-feat-count-a">0 句</span>
                    </div>
                    <div class="vs-feat-selects">
                      <select class="vs-select" id="vs-feat-voice-a" aria-label="声部 A 目标音色"></select>
                      <select class="vs-select" id="vs-feat-pitch-a" aria-label="声部 A 音高适配">
                        <option value="auto">自动八度</option>
                        <option value="-12">-12 女转男</option>
                        <option value="0">0 原调</option>
                        <option value="12">+12 男转女</option>
                      </select>
                    </div>
                  </div>
                </div>

                <div class="vs-feat-slot vs-feat-slot--b">
                  <div class="vs-feat-slot__avatar" id="vs-feat-avatar-b">B</div>
                  <div class="vs-feat-slot__main">
                    <div class="vs-feat-slot__head">
                      <span class="vs-feat-tag"><i style="background:#2563eb"></i>声部 B</span>
                      <span class="vs-feat-slot__count" id="vs-feat-count-b">0 句</span>
                    </div>
                    <div class="vs-feat-selects">
                      <select class="vs-select" id="vs-feat-voice-b" aria-label="声部 B 目标音色"></select>
                      <select class="vs-select" id="vs-feat-pitch-b" aria-label="声部 B 音高适配">
                        <option value="auto">自动八度</option>
                        <option value="-12">-12 女转男</option>
                        <option value="0">0 原调</option>
                        <option value="12">+12 男转女</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <button type="button" class="vs-btn vs-btn--primary vs-btn--lg" id="vs-btn-run-feat">开始生成双人 Feat</button>
          </div>

          <!-- 模式 2：Seed-VC v2 零样本 -->
          <div id="vs-pane-seedvc" class="vs-pane" hidden style="display:flex;flex-direction:column;gap:12px;">
            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">参考干声（10~20 秒）</span>
                <span class="vs-sec__hint" id="vs-seed-base-hint">按需下载</span>
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                <button type="button" class="vs-btn" id="vs-btn-pick-ref">选择本地音频</button>
                <button type="button" class="vs-btn" id="vs-btn-mic-ref">麦克风现录</button>
              </div>
              <div class="vs-ref-active" id="vs-ref-active" hidden>
                <div class="vs-row">
                  <strong id="vs-ref-active-name">未选择</strong>
                  <span class="vs-ref-item__meta" id="vs-ref-active-dur">0.0s</span>
                </div>
                <div style="display:flex;gap:6px;">
                  <input type="text" class="vs-input" id="vs-ref-name-input" placeholder="起个名字保存（如：奶蛙）">
                  <button type="button" class="vs-btn" id="vs-btn-play-ref">试听</button>
                  <button type="button" class="vs-btn vs-btn--primary" id="vs-btn-save-ref">保存</button>
                </div>
              </div>
              <div class="vs-sec__head" style="margin-top:4px;">
                <span class="vs-sec__hint">已保存参考音色</span>
              </div>
              <div class="vs-ref-list" id="vs-ref-list"></div>
            </div>

            <div class="vs-sec">
              <div class="vs-sec__head">
                <span class="vs-sec__title">整首生成质量</span>
              </div>

              <div class="vs-chips" id="vs-seed-step-chips" style="margin-top:4px;">
                <button type="button" class="vs-chip" data-steps="10">极速 10 步</button>
                <button type="button" class="vs-chip is-on" data-steps="15">平衡 15 步</button>
                <button type="button" class="vs-chip" data-steps="25">精修 25 步</button>
              </div>
            </div>

            <button type="button" class="vs-btn vs-btn--primary vs-btn--lg" id="vs-btn-run-seedvc">开始零样本克隆换唱</button>
          </div>
        </aside>

        <main class="vs__stage">
          <div class="vs-hero-slot">
            <div class="vs-peek-cover" id="vs-peek-cover" title="当前曲目封面">曲</div>
            <div class="vs-hero">
              <div class="vs-track-head">
                <div style="min-width:0;flex:1;">
                  <div class="vs-track-name" id="vs-track-name">未播放曲目</div>
                  <div class="vs-track-artist" id="vs-track-artist">请先在 LIZI 播放任意一首歌曲</div>
                </div>
                <button type="button" class="vs-btn" id="vs-open-song">打开歌曲</button>
                <button type="button" class="vs-btn vs-btn--primary" id="vs-btn-playpause">播放 / 暂停</button>
              </div>

              <div class="vs-timeline">
                <div class="vs-bar-track" id="vs-bar-track" title="点击或拖动跳转播放进度">
                  <canvas class="vs-bar-canvas" id="vs-bar-canvas"></canvas>
                  <div class="vs-bar-head" id="vs-bar-head" style="left:0%"></div>
                </div>
                <div class="vs-feat-strip-wrap" id="vs-feat-strip-wrap" hidden>
                  <div class="vs-feat-strip-head">
                    <div class="vs-legend">
                      <span><i style="background:#fa2d48"></i>声部 A</span>
                      <span><i style="background:#2563eb"></i>声部 B</span>
                      <span><i style="background:#9ca3af"></i>保持原唱</span>
                    </div>
                    <span>单击乐句切换归属 · 右键跳播试听</span>
                  </div>
                  <div class="vs-feat-strip" id="vs-feat-strip">
                    <div class="vs-feat-head" id="vs-feat-head" style="left:0%"></div>
                  </div>
                </div>
                <div class="vs-relay-strip-wrap" id="vs-relay-strip-wrap" hidden>
                  <div class="vs-relay-strip-head">
                    <span id="vs-relay-strip-title">分段轮唱时间轴</span>
                    <span>单击色块轮换音色 · 右键跳播 · 下方可逐段自定义</span>
                  </div>
                  <div class="vs-relay-strip" id="vs-relay-strip">
                    <div class="vs-relay-head" id="vs-relay-head" style="left:0%"></div>
                  </div>
                  <div class="vs-relay-parts" id="vs-relay-parts"></div>
                </div>
                <div class="vs-time-row">
                  <span id="vs-time-cur">0:00</span>
                  <div class="vs-legend">
                    <span><i style="background:rgba(16,185,129,0.4)"></i>伴奏已分轨</span>
                    <span><i style="background:#fa2d48"></i>人声已换声</span>
                  </div>
                  <span id="vs-time-dur">0:00</span>
                </div>
              </div>

              <div class="vs-mixers">
                <div>
                  <div class="vs-row">
                    <span class="vs-row__label" style="color:#be123c;font-weight:600;">换声人声</span>
                    <span class="vs-row__val" id="vs-vgain-val">100%</span>
                  </div>
                  <input type="range" class="vs-range vs-range--vocal" id="vs-vgain-range" min="0" max="150" step="1" value="100">
                </div>
                <div>
                  <div class="vs-row">
                    <span class="vs-row__label" style="color:#047857;font-weight:600;">原曲伴奏</span>
                    <span class="vs-row__val" id="vs-igain-val">100%</span>
                  </div>
                  <input type="range" class="vs-range vs-range--inst" id="vs-igain-range" min="0" max="120" step="1" value="100">
                </div>
              </div>
            </div>
          </div>

          <div class="vs-status-box">
            <div class="vs-row">
              <span class="vs-sec__title" id="vs-phase-text">就绪</span>
              <span class="vs-row__val" id="vs-prog-pct">0%</span>
            </div>
            <div class="vs-prog-bar"><i id="vs-prog-fill" style="width:0%"></i></div>

            <div class="vs-stats-grid">
              <div class="vs-stat">
                <div class="vs-stat__k">加速</div>
                <div class="vs-stat__v" id="vs-stat-backend">—</div>
              </div>
              <div class="vs-stat">
                <div class="vs-stat__k">单段耗时</div>
                <div class="vs-stat__v" id="vs-stat-ms">—</div>
              </div>
              <div class="vs-stat">
                <div class="vs-stat__k">音域 / 变调</div>
                <div class="vs-stat__v" id="vs-stat-pitch">—</div>
              </div>
              <div class="vs-stat">
                <div class="vs-stat__k">进度</div>
                <div class="vs-stat__v" id="vs-stat-chunks">0 / 0</div>
              </div>
            </div>

            <div class="vs-alert vs-alert--err" id="vs-err-box" hidden></div>
            <div class="vs-alert vs-alert--ok" id="vs-info-box" hidden>
              <div class="vs-row">
                <span id="vs-info-text"></span>
              </div>
            </div>
          </div>
        </main>
      </div>
      </div>

      <div class="vs-drop-mask" id="vs-drop-mask" hidden>
        <div class="vs-drop-mask__card">
          <strong>松手导入模型文件 (.onnx)</strong>
          <span>自动识别底模（ContentVec / RMVPE）、预设音色（咕咕嘎嘎 / 曼波）与自定义音色</span>
        </div>
      </div>

      <dialog class="vs-disc-mask" id="vs-disc-mask" aria-labelledby="vs-disc-title" aria-describedby="vs-disc-lead">
        <div class="vs-disc-card">
          <div class="vs-disc-head">
            <h3 class="vs-disc-title" id="vs-disc-title" tabindex="-1">AI 换声使用须知</h3>
            <span class="vs-disc-badge" id="vs-disc-version"></span>
          </div>
          <div class="vs-disc-body" id="vs-disc-body">
            <p class="vs-disc-lead" id="vs-disc-lead"></p>
            <div id="vs-disc-general">
              <p><strong>使用范围</strong>　仅供个人非商业学习和本机试听。请勿冒充他人、诈骗、诽谤、公开传播或商用。请勿移除「AI 合成」标识。含 AI 换声的混音不支持导出。</p>
              <p><strong>声音与素材</strong>　使用他人的声音前，请向本人说明用途和处理方式，并取得其单独同意。请另行确认歌曲、录音和模型的使用许可。</p>
              <p><strong>本地处理</strong>　换声在本机运行。搜索、在线播放和下载模型需要联网。导入的模型及主动保存的参考录音存放在本机，可在专业台删除。</p>
              <p><strong>确认记录</strong>　本机记录须知版本、确认时间及最近 30 次操作确认的类型和时间。记录不含音频或文件名。</p>
              <p><strong>用户责任声明</strong>　LIZI Air 仅提供音频处理技术工具，不鼓励、不支持任何侵权或违法行为。用户应确保所使用的音频、音色模型及相关素材具有合法来源和必要授权，并对其自行导入、使用、录制、传播等行为及由此产生的法律后果依法承担责任。</p>
              <details id="vs-disc-report">
                <summary>侵权反馈与下架申请</summary>
                请说明涉及的音色或素材、所在位置及问题。公开页面和群聊中请勿上传原始录音、证件、授权书或个人联系方式。
                <div><a href="https://github.com/woshi32s/liziair/issues/new" target="_blank" rel="noopener noreferrer">在 GitHub 公开反馈 ↗</a>
                <a href="https://qm.qq.com/q/nITZnfZadc" target="_blank" rel="noopener noreferrer">前往用户群联系管理员 ↗</a></div>
              </details>
            </div>
            <div id="vs-disc-specific"></div>
            <div id="vs-disc-checks">
              <label id="vs-disc-read-row"><input type="checkbox" id="vs-disc-read">我已阅读并理解《AI 换声使用须知》</label>
              <label><input type="checkbox" id="vs-disc-rights"><span id="vs-disc-commit"></span></label>
            </div>
          </div>
          <div class="vs-disc-foot">
            <span id="vs-disc-receipt"></span>
            <button type="button" class="vs-btn" id="vs-disc-exit">暂不使用</button>
            <button type="button" class="vs-btn vs-btn--primary" id="vs-disc-ok" disabled>同意并继续</button>
          </div>
        </div>
      </dialog>
      <dialog id="air-editor" aria-labelledby="air-editor-title">
        <form id="air-edit-form">
          <div class="ae-row"><h2 id="air-editor-title">编辑音色</h2><button type="button" class="ae-close" aria-label="关闭编辑">×</button></div>
          <label>选择音色<select id="ae-voice"></select></label>
          <div class="ae-row ae-image">
            <button id="ae-photo" type="button" aria-label="选择头像"></button>
            <div><button type="button" id="ae-change">更换头像</button><button type="button" id="ae-clear">默认头像</button><p>支持 JPG、PNG 和 WebP，居中裁成正方形</p></div>
            <input id="ae-file" type="file" accept="image/jpeg,image/png,image/webp" hidden>
          </div>
          <label>音色名称<input id="ae-name" required maxlength="32" type="text" placeholder="给音色起个名字"></label>
          <label>简介<input id="ae-bio" maxlength="60" type="text" placeholder="写下你对这个音色的印象"></label>
          <div id="ae-error" role="alert"></div>
          <div class="ae-row ae-actions"><button id="ae-reset" type="button">恢复默认</button><button type="button" class="ae-close">取消</button><button id="ae-save" type="submit">保存</button></div>
        </form>
      </dialog>
      <dialog id="air-loading" aria-labelledby="al-title">
        <div class="al-scene"></div>
        <div class="al-inner">
          <div id="al-song"></div>
          <div class="al-orbit"><i></i><i></i><i></i><div id="al-face"></div></div>
          <h2 id="al-title"></h2>
          <div id="al-note"></div>
          <div class="al-line"><div id="al-stage" role="status"></div><div class="al-meter"><i></i></div></div>
          <div class="al-buttons"><button type="button" id="al-hide">在后台继续</button><button type="button" id="al-cancel">取消换声</button></div>
        </div>
      </dialog>

    `;
    document.body.appendChild(el);
    rootEl = el;
    bindQuick(el);
    bindDOMEvents(el);
    return el;
  }

  function bindDOMEvents(el) {
    el.querySelector('#vs-btn-close').addEventListener('click', () => close());
    el.querySelector('#vs-btn-stop').addEventListener('click', () => stopActiveSwap(true));
    bindNotice(el);

    const btnImpModels = el.querySelector('#vs-btn-import-models');
    if (btnImpModels) btnImpModels.addEventListener('click', () => importLocalVoice());
    const btnPanQuark = el.querySelector('#vs-btn-pan-quark');
    if (btnPanQuark) btnPanQuark.addEventListener('click', () => {
      const api = getDesktopSwap();
      if (api && typeof api.openPan === 'function') api.openPan('pan');
    });
    const btnPanBaidu = el.querySelector('#vs-btn-pan-baidu');
    if (btnPanBaidu) btnPanBaidu.addEventListener('click', () => {
      const api = getDesktopSwap();
      if (api && typeof api.openPan === 'function') api.openPan('pan-bd');
    });
    const btnOpenDir = el.querySelector('#vs-btn-open-models-dir');
    if (btnOpenDir) btnOpenDir.addEventListener('click', () => {
      const api = getDesktopSwap();
      if (api && typeof api.openModelsDir === 'function') api.openModelsDir();
    });

    /* 全局拖放 .onnx 文件导入底模或音色（Electron contextIsolation 安全取路径） */
    const dropMask = el.querySelector('#vs-drop-mask');
    let dragDepth = 0;
    const hasFilePayload = (ev) => {
      const dt = ev && ev.dataTransfer;
      return !!(dt && dt.types && Array.from(dt.types).includes('Files'));
    };
    el.addEventListener('dragenter', (ev) => {
      if (!hasFilePayload(ev)) return;
      ev.preventDefault();
      dragDepth += 1;
      if (dropMask) dropMask.hidden = false;
    });
    el.addEventListener('dragover', (ev) => {
      if (!hasFilePayload(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    });
    el.addEventListener('dragleave', (ev) => {
      if (!hasFilePayload(ev)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 && dropMask) dropMask.hidden = true;
    });
    el.addEventListener('drop', (ev) => {
      dragDepth = 0;
      if (dropMask) dropMask.hidden = true;
      if (!hasFilePayload(ev)) return;
      ev.preventDefault();
      const api = getDesktopSwap();
      const files = Array.from(ev.dataTransfer.files || []);
      const paths = files.map((f) => {
        if (api && typeof api.pathForFile === 'function') return api.pathForFile(f);
        if (window.__desktop?.localFiles?.pathForFile) return window.__desktop.localFiles.pathForFile(f);
        return (f && typeof f.path === 'string') ? f.path : '';
      }).filter(Boolean);
      if (paths.length) importLocalVoice(paths);
      else {
        state.error = '未能读取拖入文件路径，请改点「导入底模 / 音色」按钮选择文件';
        renderAll();
      }
    });
    const msBtn = el.querySelector('#vs-btn-mixsuite');
    if (msBtn) {
      msBtn.addEventListener('click', () => {
        if (window.LIZI_MIXSUITE && typeof window.LIZI_MIXSUITE.open === 'function') {
          close();
          window.LIZI_MIXSUITE.open({ useVoiceSwap: true });
        }
      });
    }
    el.querySelector('#vs-btn-compare').addEventListener('click', () => {
      state.compareOrig = !state.compareOrig;
      pushParamsToWorklet();
      renderTopStatus();
      renderPlayerView();
    });

    // 顶栏视图切换：极简播放页 | 专业台
    el.querySelectorAll('#vs-view-switch .vs-view-btn').forEach((b) => {
      b.addEventListener('click', () => setViewMode(b.dataset.view));
    });

    // 播放页：上一首 / 播放暂停 / 下一首
    el.querySelector('#vsp-btn-prev').addEventListener('click', () => {
      const P = getPlayer();
      if (P && typeof P.prev === 'function') P.prev();
    });
    el.querySelector('#vsp-btn-next').addEventListener('click', () => {
      const P = getPlayer();
      if (P && typeof P.next === 'function') P.next();
    });
    el.querySelector('#vsp-btn-play').addEventListener('click', () => {
      const P = getPlayer();
      if (!P) return;
      if (typeof P.toggle === 'function') { P.toggle(); return; }
      const a = P.audio;
      if (!a) return;
      if (a.paused) a.play().catch(() => {});
      else a.pause();
    });

    // 播放页：进度条点击/拖动跳转
    const vspBar = el.querySelector('#vsp-bar');
    let vspScrubbing = false;
    const vspSeekByX = (clientX) => {
      const P = getPlayer();
      const a = P && P.audio;
      if (!a || !Number.isFinite(a.duration) || a.duration <= 0) return;
      const rect = vspBar.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      if (typeof P.seek === 'function') P.seek(ratio * a.duration);
      else a.currentTime = ratio * a.duration;
      pushClockSync(true);
    };
    vspBar.addEventListener('pointerdown', (e) => {
      vspScrubbing = true;
      try { vspBar.setPointerCapture(e.pointerId); } catch {}
      vspSeekByX(e.clientX);
    });
    vspBar.addEventListener('pointermove', (e) => {
      if (!vspScrubbing) return;
      vspSeekByX(e.clientX);
    });
    const endVspScrub = (e) => {
      if (!vspScrubbing) return;
      vspScrubbing = false;
      try { vspBar.releasePointerCapture(e.pointerId); } catch {}
    };
    vspBar.addEventListener('pointerup', endVspScrub);
    vspBar.addEventListener('pointercancel', endVspScrub);

    // 播放页：歌词手动滚动（解除模糊便于找词）& 点击任意歌词行跳转
    const vspLyEl = el.querySelector('#vsp-lyrics');
    const markLyUser = () => {
      vspUserScrollAt = Date.now();
      vspLyCurScroll = vspLyEl.scrollTop;
      vspLyEl.classList.add('is-browsing');
    };
    vspLyEl.addEventListener('wheel', markLyUser, { passive: true });
    vspLyEl.addEventListener('pointerdown', markLyUser, { passive: true });
    vspLyEl.addEventListener('click', (e) => {
      const row = e.target && e.target.closest('.vsp-ly');
      if (!row) return;
      const t = Number(row.dataset.t);
      if (!Number.isFinite(t)) return;
      vspUserScrollAt = 0;
      vspLyEl.classList.remove('is-browsing');
      vspLyTargetScroll = Math.max(0, row.offsetTop - vspLyEl.clientHeight * 0.38);
      vspLyHasTarget = true;
      const P = getPlayer();
      if (!P) return;
      try { (P.seekSongTime || P.seek).call(P, t); } catch { /* ignore */ }
      pushClockSync(true);
      if (P.audio && P.audio.paused) P.audio.play().catch(() => {});
    });

    // 播放页：底部原地搜歌 & 播放队列切换
    const sInput = el.querySelector('#vsp-search-input');
    const sClear = el.querySelector('#vsp-search-clear');
    sInput.addEventListener('focus', () => {
      vspSearchOpen = true;
      vspQueueOpen = false;
      renderSearchPopover();
    });
    sInput.addEventListener('input', () => {
      const q = sInput.value;
      sClear.hidden = !q;
      if (vspSearchTimer) clearTimeout(vspSearchTimer);
      vspSearchTimer = setTimeout(() => runPlayerSearch(q), 340);
    });
    sInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (vspSearchTimer) clearTimeout(vspSearchTimer);
        runPlayerSearch(sInput.value);
      }
    });
    sClear.addEventListener('click', () => {
      sInput.value = '';
      sClear.hidden = true;
      vspSearchQuery = '';
      vspSearchResults = [];
      vspSearchErr = '';
      renderSearchPopover();
      sInput.focus();
    });
    el.querySelectorAll('#vsp-search-srcs [data-ssrc]').forEach((b) => {
      b.addEventListener('click', () => {
        vspSearchSource = b.dataset.ssrc || 'netease';
        if (sInput.value.trim()) runPlayerSearch(sInput.value);
        else renderSearchPopover();
      });
    });
    el.querySelector('#vsp-btn-queue').addEventListener('click', () => {
      vspQueueOpen = !vspQueueOpen;
      if (vspQueueOpen) vspSearchOpen = false;
      renderQueuePopover();
    });
    el.querySelector('#vsp-queue-close').addEventListener('click', () => closePlayerPopovers());

    // 点击浮层外部自动收起搜歌/队列弹窗
    el.addEventListener('pointerdown', (e) => {
      if (!vspSearchOpen && !vspQueueOpen) return;
      const t = e.target;
      if (t && (t.closest('#vsp-search-pop') || t.closest('#vsp-queue-pop') || t.closest('.vsp-dock-tools'))) return;
      closePlayerPopovers();
    });
    // 模式四 Tab 切换（音色库 | 分段轮唱 | 双人 Feat | 声音克隆）
    el.querySelectorAll('.vs-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = btn.dataset.mode;
        state.mode = (m === 'seedvc' || m === 'feat' || m === 'relay') ? m : 'rvc';
        if (state.mode === 'relay' && (!state.relayParts.length || state.relayTrackKey !== state.trackKey)) {
          rebuildRelayParts({ preserveManual: false });
        }
        renderTabs();
        renderRelayMode();
        renderTopStatus();
      });
    });

    // 分段轮唱交互控件
    el.querySelectorAll('#vs-relay-split-chips [data-rsplit]').forEach((c) => {
      c.addEventListener('click', () => {
        state.relaySplitMode = c.dataset.rsplit === 'time' ? 'time' : 'lyric';
        rebuildRelayParts({ preserveManual: false });
        renderRelayMode();
      });
    });
    el.querySelectorAll('#vs-relay-lines-chips [data-rlines]').forEach((c) => {
      c.addEventListener('click', () => {
        const n = Math.max(1, Math.min(32, Number(c.dataset.rlines) || 4));
        state.relayLinesPerPart = n;
        state.relaySplitMode = 'lyric';
        rebuildRelayParts({ preserveManual: false });
        renderRelayMode();
      });
    });
    el.querySelector('#vs-relay-lines-input').addEventListener('change', (e) => {
      const n = Math.max(1, Math.min(32, Math.round(Number(e.target.value) || 4)));
      e.target.value = String(n);
      state.relayLinesPerPart = n;
      state.relaySplitMode = 'lyric';
      rebuildRelayParts({ preserveManual: false });
      renderRelayMode();
    });
    el.querySelector('#vs-relay-sec-input').addEventListener('change', (e) => {
      const s = Math.max(5, Math.min(60, Math.round(Number(e.target.value) || 15)));
      e.target.value = String(s);
      state.relaySecPerPart = s;
      state.relaySplitMode = 'time';
      rebuildRelayParts({ preserveManual: false });
      renderRelayMode();
    });
    el.querySelector('#vs-btn-relay-rebuild').addEventListener('click', () => {
      rebuildRelayParts({ preserveManual: false });
      renderRelayMode();
    });
    el.querySelector('#vs-btn-relay-split-now').addEventListener('click', () => {
      splitRelayAtCurrentTime();
    });
    el.querySelector('#vs-btn-relay-add-slot').addEventListener('click', () => {
      const opts = getRelayVoiceOptions();
      const nextVoice = opts[state.relayLineup.length % opts.length];
      state.relayLineup.push({ voiceId: nextVoice ? nextVoice.id : '__orig__', pitch: 'auto' });
      rebuildRelayParts({ preserveManual: true });
      renderRelayMode();
    });
    el.querySelector('#vs-btn-run-relay').addEventListener('click', () => {
      if (state.running) { cancelCurrentJob(); renderAll(); }
      else startModeRelay();
    });

    // 模式 1：变调快捷胶囊与滑块
    el.querySelectorAll('#vs-pitch-chips .vs-chip').forEach((c) => {
      c.addEventListener('click', () => {
        const v = c.dataset.pitch;
        if (v === 'auto') {
          state.pitchMode = 'auto';
        } else {
          state.pitchMode = 'manual';
          state.pitchManual = Number(v) || 0;
        }
        renderPitchControls();
      });
    });
    el.querySelector('#vs-pitch-range').addEventListener('input', (e) => {
      state.pitchMode = 'manual';
      state.pitchManual = Number(e.target.value) || 0;
      renderPitchControls();
    });

    // 响度跟随与混响滑块
    el.querySelector('#vs-rms-range').addEventListener('input', (e) => {
      state.rmsMixRate = (Number(e.target.value) || 0) / 100;
      el.querySelector('#vs-rms-val').textContent = `${Math.round(state.rmsMixRate * 100)}%`;
    });
    el.querySelector('#vs-rev-range').addEventListener('input', (e) => {
      state.reverbMix = (Number(e.target.value) || 0) / 100;
      el.querySelector('#vs-rev-val').textContent = `${Math.round(state.reverbMix * 100)}%`;
    });

    // 混音推子（实时生效）
    el.querySelector('#vs-vgain-range').addEventListener('input', (e) => {
      state.vocalGain = (Number(e.target.value) || 0) / 100;
      el.querySelector('#vs-vgain-val').textContent = `${Math.round(state.vocalGain * 100)}%`;
      pushParamsToWorklet();
    });
    el.querySelector('#vs-igain-range').addEventListener('input', (e) => {
      state.instGain = (Number(e.target.value) || 0) / 100;
      el.querySelector('#vs-igain-val').textContent = `${Math.round(state.instGain * 100)}%`;
      pushParamsToWorklet();
    });

    // 运行按钮
    el.querySelector('#vs-btn-run-rvc').addEventListener('click', () => {
      if (state.running) { cancelCurrentJob(); renderAll(); }
      else startMode1Rvc();
    });
    el.querySelector('#vs-btn-run-feat').addEventListener('click', () => {
      if (state.running) { cancelCurrentJob(); renderAll(); }
      else startModeFeat();
    });
    el.querySelector('#vs-btn-run-seedvc').addEventListener('click', () => {
      if (state.running) { cancelCurrentJob(); renderAll(); }
      else startMode2SeedVc();
    });

    // 独立模式：双人 Feat 交互
    el.querySelector('#vs-btn-feat-detect').addEventListener('click', () => {
      if (state.running) { cancelCurrentJob(); state.featDetecting = false; renderAll(); }
      else runFeatDetectOnly();
    });
    el.querySelectorAll('#vs-feat-force-chips [data-force]').forEach((c) => {
      c.addEventListener('click', () => {
        const f = c.dataset.force;
        state.featForceMode = (f === 'dual' || f === 'solo') ? f : 'auto';
        reapplyFeatSensitivity();
      });
    });
    el.querySelector('#vs-btn-feat-reset-locks').addEventListener('click', () => {
      resetFeatManualLocks();
    });
    el.querySelector('#vs-feat-sens-range').addEventListener('input', (e) => {
      state.featSensitivity = Number(e.target.value) || 50;
      reapplyFeatSensitivity();
    });
    el.querySelector('#vs-btn-feat-swap').addEventListener('click', () => {
      const tmpV = state.featVoiceA;
      state.featVoiceA = state.featVoiceB;
      state.featVoiceB = tmpV;
      const tmpP = state.featPitchA;
      state.featPitchA = state.featPitchB;
      state.featPitchB = tmpP;
      renderFeatMode();
    });
    el.querySelector('#vs-feat-voice-a').addEventListener('change', (e) => {
      state.featVoiceA = e.target.value || '__orig__';
      renderFeatMode();
    });
    el.querySelector('#vs-feat-voice-b').addEventListener('change', (e) => {
      state.featVoiceB = e.target.value || '__orig__';
      renderFeatMode();
    });
    el.querySelector('#vs-feat-pitch-a').addEventListener('change', (e) => {
      state.featPitchA = e.target.value || 'auto';
    });
    el.querySelector('#vs-feat-pitch-b').addEventListener('change', (e) => {
      state.featPitchB = e.target.value || 'auto';
    });

    // 模式 2：参考音频交互
    el.querySelector('#vs-btn-pick-ref').addEventListener('click', () => pickLocalRefAudio());
    el.querySelector('#vs-btn-mic-ref').addEventListener('click', () => toggleMicRecord());
    el.querySelector('#vs-btn-play-ref').addEventListener('click', () => previewActiveRef());
    el.querySelector('#vs-btn-save-ref').addEventListener('click', () => saveActiveRefAsPreset());


    el.querySelectorAll('#vs-seed-step-chips .vs-chip').forEach((c) => {
      c.addEventListener('click', () => {
        state.seedSteps = Number(c.dataset.steps) || 15;
        renderMode2();
      });
    });

    // 播放/暂停 & 点击/拖动进度条跳转（走 Player.toggle 支持刷新后首次冷启动拉流）
    el.querySelector('#vs-btn-playpause').addEventListener('click', () => {
      const P = getPlayer();
      if (!P) return;
      if (typeof P.toggle === 'function') {
        P.toggle();
        return;
      }
      const a = P.audio;
      if (!a) return;
      if (a.paused) a.play().catch(() => {});
      else a.pause();
    });
    const barTrack = el.querySelector('#vs-bar-track');
    let scrubbing = false;
    const seekByClientX = (clientX) => {
      const P = getPlayer();
      const a = P && P.audio;
      if (!a || !Number.isFinite(a.duration) || a.duration <= 0) return;
      const rect = barTrack.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      a.currentTime = ratio * a.duration;
      pushClockSync(true);
    };
    barTrack.addEventListener('pointerdown', (e) => {
      scrubbing = true;
      try { barTrack.setPointerCapture(e.pointerId); } catch {}
      seekByClientX(e.clientX);
    });
    barTrack.addEventListener('pointermove', (e) => {
      if (!scrubbing) return;
      seekByClientX(e.clientX);
    });
    const endScrub = (e) => {
      if (!scrubbing) return;
      scrubbing = false;
      try { barTrack.releasePointerCapture(e.pointerId); } catch {}
    };
    barTrack.addEventListener('pointerup', endScrub);
    barTrack.addEventListener('pointercancel', endScrub);

    // 对话框由浏览器处理 Escape，避免同时关闭下层工坊。
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.open) {
        if (state.disclaimerOpen || busyLayer.open || el.querySelector('#air-editor').open) return;
        if (vspSearchOpen || vspQueueOpen) { closePlayerPopovers(); return; }
        close();
      }
    });
  }

  function renderTabs() {
    if (!rootEl) return;
    rootEl.querySelectorAll('.vs-tab').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.mode === state.mode);
    });
    rootEl.querySelector('#vs-pane-rvc').hidden = state.mode !== 'rvc';
    rootEl.querySelector('#vs-pane-relay').hidden = state.mode !== 'relay';
    rootEl.querySelector('#vs-pane-feat').hidden = state.mode !== 'feat';
    rootEl.querySelector('#vs-pane-seedvc').hidden = state.mode !== 'seedvc';
    renderFeatStrip();
    renderRelayStripAndParts();
  }

  function renderRelayMode() {
    if (!rootEl) return;
    const lyrics = getCleanTimedLyrics();
    const metaHint = rootEl.querySelector('#vs-relay-meta-hint');
    if (metaHint) {
      if (state.relaySplitMode === 'lyric') {
        metaHint.textContent = lyrics.length >= 2
          ? `共 ${lyrics.length} 句歌词 · 每 ${state.relayLinesPerPart} 句一轮`
          : `当前无同步歌词 · 自动按 ${state.relaySecPerPart} 秒切分`;
      } else {
        metaHint.textContent = `按固定 ${state.relaySecPerPart} 秒轮换`;
      }
    }

    rootEl.querySelectorAll('#vs-relay-split-chips [data-rsplit]').forEach((c) => {
      c.classList.toggle('is-on', c.dataset.rsplit === state.relaySplitMode);
    });
    const lyOpts = rootEl.querySelector('#vs-relay-lyric-opts');
    const tmOpts = rootEl.querySelector('#vs-relay-time-opts');
    if (lyOpts) lyOpts.hidden = state.relaySplitMode !== 'lyric';
    if (tmOpts) tmOpts.hidden = state.relaySplitMode !== 'time';

    rootEl.querySelectorAll('#vs-relay-lines-chips [data-rlines]').forEach((c) => {
      c.classList.toggle('is-on', Number(c.dataset.rlines) === Number(state.relayLinesPerPart));
    });
    const linesInp = rootEl.querySelector('#vs-relay-lines-input');
    if (linesInp && document.activeElement !== linesInp) linesInp.value = String(state.relayLinesPerPart);
    const secInp = rootEl.querySelector('#vs-relay-sec-input');
    if (secInp && document.activeElement !== secInp) secInp.value = String(state.relaySecPerPart);

    const lineupHost = rootEl.querySelector('#vs-relay-lineup');
    const voiceOpts = getRelayVoiceOptions();
    const optsHtml = voiceOpts.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');
    if (lineupHost) {
      lineupHost.innerHTML = state.relayLineup.map((slot, idx) => {
        const col = RELAY_PALETTE[idx % RELAY_PALETTE.length];
        const isSeed = slot.voiceId && slot.voiceId.startsWith('ref:');
        return `
          <div class="vs-relay-slot" data-rslot="${idx}">
            <span class="vs-relay-dot" style="background:${col}"></span>
            <span class="vs-relay-slot__idx">${idx + 1}</span>
            <select class="vs-select" data-rslot-voice="${idx}" aria-label="轮唱音色 ${idx + 1}">${optsHtml}</select>
            <select class="vs-select vs-select--pitch" data-rslot-pitch="${idx}" aria-label="音高适配" ${isSeed || slot.voiceId === '__orig__' ? 'disabled' : ''}>
              <option value="auto">自动八度</option>
              <option value="-12">-12</option>
              <option value="0">0 原调</option>
              <option value="12">+12</option>
            </select>
            <button type="button" class="vs-relay-slot__act" data-rslot-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>
            <button type="button" class="vs-relay-slot__act" data-rslot-del="${idx}" ${state.relayLineup.length <= 1 ? 'disabled' : ''} title="移除">×</button>
          </div>
        `;
      }).join('');

      state.relayLineup.forEach((slot, idx) => {
        const selV = lineupHost.querySelector(`[data-rslot-voice="${idx}"]`);
        const selP = lineupHost.querySelector(`[data-rslot-pitch="${idx}"]`);
        if (selV) {
          selV.value = slot.voiceId;
          selV.addEventListener('change', () => {
            state.relayLineup[idx].voiceId = selV.value;
            rebuildRelayParts({ preserveManual: true });
            renderRelayMode();
          });
        }
        if (selP) {
          selP.value = slot.pitch || 'auto';
          selP.addEventListener('change', () => {
            state.relayLineup[idx].pitch = selP.value;
            rebuildRelayParts({ preserveManual: true });
            renderRelayMode();
          });
        }
      });
      lineupHost.querySelectorAll('[data-rslot-up]').forEach((b) => {
        b.addEventListener('click', () => {
          const i = Number(b.dataset.rslotUp);
          if (i <= 0 || i >= state.relayLineup.length) return;
          const tmp = state.relayLineup[i - 1];
          state.relayLineup[i - 1] = state.relayLineup[i];
          state.relayLineup[i] = tmp;
          rebuildRelayParts({ preserveManual: true });
          renderRelayMode();
        });
      });
      lineupHost.querySelectorAll('[data-rslot-del]').forEach((b) => {
        b.addEventListener('click', () => {
          const i = Number(b.dataset.rslotDel);
          if (state.relayLineup.length <= 1) return;
          state.relayLineup.splice(i, 1);
          rebuildRelayParts({ preserveManual: true });
          renderRelayMode();
        });
      });
    }

    renderRelayStripAndParts();
  }

  function renderRelayStripAndParts() {
    if (!rootEl) return;
    const wrap = rootEl.querySelector('#vs-relay-strip-wrap');
    const strip = rootEl.querySelector('#vs-relay-strip');
    const partsEl = rootEl.querySelector('#vs-relay-parts');
    const titleEl = rootEl.querySelector('#vs-relay-strip-title');
    if (!wrap || !strip || !partsEl) return;

    const show = state.mode === 'relay';
    wrap.hidden = !show;
    if (!show) return;

    if ((!state.relayParts.length || state.relayTrackKey !== state.trackKey) && getEffectiveTrackDuration() > 0) {
      rebuildRelayParts({ preserveManual: false });
    }

    const dur = Math.max(1, getEffectiveTrackDuration());
    if (titleEl) {
      titleEl.textContent = state.relayParts.length
        ? `分段轮唱时间轴（共 ${state.relayParts.length} 个 Part）`
        : '播放歌曲后自动生成轮唱分段';
    }

    const opts = getRelayVoiceOptions();
    const optsHtml = opts.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');

    const blocksHtml = state.relayParts.map((p, i) => {
      const leftPct = Math.max(0, Math.min(99.5, (p.startSec / dur) * 100));
      const widthPct = Math.max(1.2, Math.min(100 - leftPct, ((p.endSec - p.startSec) / dur) * 100));
      const col = getRelayVoiceColor(p.voiceId);
      const vName = getRelayVoiceName(p.voiceId);
      const actCls = i === state.relayActivePartIdx ? 'is-active-part' : '';
      const tip = `Part ${i + 1} (${fmtTime(p.startSec)}–${fmtTime(p.endSec)}) · ${vName} · 单击轮换音色，右键跳播`;
      return `<button type="button" class="vs-relay-seg ${actCls}" data-rseg="${i}" style="left:${leftPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%;background:${col}" title="${esc(tip)}">P${i + 1} ${esc(vName)}</button>`;
    }).join('');
    strip.innerHTML = `${blocksHtml}<div class="vs-relay-head" id="vs-relay-head" style="left:0%"></div>`;

    const seekPart = (p) => {
      const P = getPlayer();
      const a = P && P.audio;
      if (!a || !p) return;
      a.currentTime = Math.max(0, p.startSec);
      pushClockSync(true);
      if (a.paused) a.play().catch(() => {});
    };

    strip.querySelectorAll('[data-rseg]').forEach((btn) => {
      const idx = Number(btn.dataset.rseg);
      btn.addEventListener('click', () => {
        const part = state.relayParts[idx];
        if (!part || !opts.length) return;
        const curPos = opts.findIndex((o) => o.id === part.voiceId);
        const nextOpt = opts[(curPos + 1) % opts.length];
        part.voiceId = nextOpt.id;
        part.manualVoice = true;
        renderRelayStripAndParts();
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        seekPart(state.relayParts[idx]);
      });
    });

    if (!state.relayParts.length) {
      partsEl.innerHTML = `<div style="padding:12px;text-align:center;color:var(--vs-ink-3);font-size:12px;">请先在 LIZI 播放一首歌曲，系统将自动按每 ${state.relayLinesPerPart} 句歌词切分 Part</div>`;
      return;
    }

    partsEl.innerHTML = state.relayParts.map((p, i) => {
      const col = getRelayVoiceColor(p.voiceId);
      const actCls = i === state.relayActivePartIdx ? 'is-active-part' : '';
      return `
        <div class="vs-relay-part ${actCls}" data-rpart="${i}">
          <span class="vs-relay-part__tag"><span class="vs-relay-dot" style="background:${col}"></span>P${i + 1}</span>
          <div class="vs-relay-part__info">
            <span class="vs-relay-part__lyric">${esc(p.previewText || `Part ${i + 1}`)}</span>
            <span class="vs-relay-part__time">${fmtTime(p.startSec)} – ${fmtTime(p.endSec)}${p.manualVoice ? ' · 已自定义' : ''}</span>
          </div>
          <select class="vs-select" data-rpart-voice="${i}" aria-label="Part ${i + 1} 音色">${optsHtml}</select>
          <div class="vs-relay-part__btns">
            <button type="button" data-rpart-play="${i}" title="跳到此 Part 试听">▶</button>
            ${i > 0 ? `<button type="button" data-rpart-merge="${i}" title="合并到上一段">合并</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    state.relayParts.forEach((p, i) => {
      const sel = partsEl.querySelector(`[data-rpart-voice="${i}"]`);
      if (sel) {
        sel.value = p.voiceId;
        sel.addEventListener('change', () => {
          state.relayParts[i].voiceId = sel.value;
          state.relayParts[i].manualVoice = true;
          renderRelayStripAndParts();
        });
      }
    });
    partsEl.querySelectorAll('[data-rpart-play]').forEach((b) => {
      b.addEventListener('click', () => seekPart(state.relayParts[Number(b.dataset.rpartPlay)]));
    });
    partsEl.querySelectorAll('[data-rpart-merge]').forEach((b) => {
      b.addEventListener('click', () => {
        const i = Number(b.dataset.rpartMerge);
        if (i <= 0 || i >= state.relayParts.length) return;
        const prev = state.relayParts[i - 1];
        const cur = state.relayParts[i];
        prev.endSec = cur.endSec;
        prev.lineCount = (prev.lineCount || 0) + (cur.lineCount || 0);
        prev.manualVoice = true;
        state.relayParts.splice(i, 1);
        renderRelayStripAndParts();
      });
    });
  }

  function renderFeatAvatar(el, voiceId, fallbackChar) {
    if (!el) return;
    if (voiceId === '__orig__') {
      el.innerHTML = '<span>原</span>';
      return;
    }
    const avatarSrc = avatarUrl(voiceId) || '';
    if (avatarSrc) {
      el.innerHTML = `<img src="${esc(avatarSrc)}" alt="">`;
    } else {
      const v = state.voices.find((x) => x.id === voiceId);
      el.innerHTML = `<span>${esc((v && v.name ? v.name : fallbackChar).slice(0, 2))}</span>`;
    }
  }

  function renderFeatStrip() {
    if (!rootEl) return;
    const wrap = rootEl.querySelector('#vs-feat-strip-wrap');
    const strip = rootEl.querySelector('#vs-feat-strip');
    if (!wrap || !strip) return;

    const show = state.mode === 'feat' && state.featSegments.length > 0 && state.featTrackKey === state.trackKey;
    wrap.hidden = !show;
    if (!show) return;

    const dur = (activeSong && activeSong.totalSamples > 0)
      ? (activeSong.totalSamples / SAMPLE_RATE)
      : (state.trackDuration || 1);

    const nameA = state.featVoiceA === '__orig__' ? '保持原唱' : ((state.voices.find((v) => v.id === state.featVoiceA) || {}).name || '音色A');
    const nameB = state.featVoiceB === '__orig__' ? '保持原唱' : ((state.voices.find((v) => v.id === state.featVoiceB) || {}).name || '音色B');

    const blocksHtml = state.featSegments.map((seg, i) => {
      const leftPct = Math.max(0, Math.min(99.5, (seg.startSec / dur) * 100));
      const widthPct = Math.max(0.7, Math.min(100 - leftPct, ((seg.endSec - seg.startSec) / dur) * 100));
      const cls = seg.speaker === 0 ? 'is-spk-0' : (seg.speaker === 1 ? 'is-spk-1' : 'is-spk-keep');
      const roleStr = seg.speaker === 0 ? `声部 A（${nameA}）` : (seg.speaker === 1 ? `声部 B（${nameB}）` : '保持原唱');
      const lockStr = seg.manualLocked ? ' [已手动锁定]' : '';
      const tip = `第 ${i + 1} 句 · ${fmtTime(seg.startSec)}–${fmtTime(seg.endSec)} · ${roleStr}${lockStr} · 单击切换归属，右键跳播`;
      return `<button type="button" class="vs-feat-seg ${cls} ${seg.manualLocked ? 'is-locked' : ''}" data-seg="${i}" style="left:${leftPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%" title="${esc(tip)}"></button>`;
    }).join('');

    strip.innerHTML = `${blocksHtml}<div class="vs-feat-head" id="vs-feat-head" style="left:0%"></div>`;

    const seekToSeg = (seg) => {
      const P = getPlayer();
      const a = P && P.audio;
      if (!a || !seg) return;
      a.currentTime = Math.max(0, seg.startSec);
      pushClockSync(true);
      if (a.paused) a.play().catch(() => {});
    };

    strip.querySelectorAll('[data-seg]').forEach((btn) => {
      const idx = Number(btn.dataset.seg);
      btn.addEventListener('click', (e) => {
        const seg = state.featSegments[idx];
        if (!seg) return;
        if (e.shiftKey) {
          seekToSeg(seg);
          return;
        }
        // 单击循环切换：声部 A (0) -> 声部 B (1) -> 保持原唱 (-1) -> 声部 A (0)
        seg.speaker = seg.speaker === 0 ? 1 : (seg.speaker === 1 ? -1 : 0);
        seg.manualLocked = true;
        renderFeatMode();
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        seekToSeg(state.featSegments[idx]);
      });
    });
  }

  function renderFeatMode() {
    if (!rootEl) return;
    const hint = rootEl.querySelector('#vs-feat-base-hint');
    if (hint) hint.textContent = state.diarizeReady ? 'CAM++ 声纹引擎已就绪' : '首次检测按需下载 (~14 MB)';

    const detBtn = rootEl.querySelector('#vs-btn-feat-detect');
    if (detBtn) {
      detBtn.textContent = (state.running && state.featDetecting)
        ? '取消检测'
        : (state.featResult && state.featTrackKey === state.trackKey ? '重新检测当前歌曲音色' : '检测当前歌曲人声音色');
    }

    const verdictBox = rootEl.querySelector('#vs-feat-verdict');
    const vTitle = rootEl.querySelector('#vs-feat-verdict-title');
    const vMeta = rootEl.querySelector('#vs-feat-verdict-meta');
    const vReason = rootEl.querySelector('#vs-feat-verdict-reason');
    const hasCur = !!(state.featResult && state.featTrackKey === state.trackKey);

    let countA = 0, countB = 0, countKeep = 0, lockedCount = 0;
    if (hasCur) {
      for (const s of state.featSegments) {
        if (s.speaker === 0) countA++;
        else if (s.speaker === 1) countB++;
        else countKeep++;
        if (s.manualLocked) lockedCount++;
      }
    }

    if (verdictBox) verdictBox.classList.toggle('is-dual', hasCur && countB > 0);
    if (hasCur) {
      const res = state.featResult;
      const activeSpk = (countA > 0 ? 1 : 0) + (countB > 0 ? 1 : 0);
      vTitle.textContent = activeSpk >= 2
        ? `当前启用双人分轨（A ${countA} 句 / B ${countB} 句）`
        : `当前为单人主唱（共 ${state.featSegments.length} 句）`;
      vMeta.textContent = `分离度 ${Math.round((res.separationDist || 0) * 100)}%`;
      vReason.textContent = res.reason || '可拖动灵敏度滑块或点击下方时间轴手动调整任意乐句归属。';
    } else {
      vTitle.textContent = '尚未检测当前歌曲';
      vMeta.textContent = '';
      vReason.textContent = '以声纹与音色检测为主、歌曲作者信息为辅：既避免把「编曲+歌手」误拆成双人，也能识别单人换腔/效果器带来的双音色。';
    }

    rootEl.querySelectorAll('#vs-feat-force-chips [data-force]').forEach((c) => {
      c.classList.toggle('is-on', c.dataset.force === state.featForceMode);
    });
    const resetBtn = rootEl.querySelector('#vs-btn-feat-reset-locks');
    if (resetBtn) resetBtn.hidden = lockedCount === 0;

    const sensRange = rootEl.querySelector('#vs-feat-sens-range');
    const sensVal = rootEl.querySelector('#vs-feat-sens-val');
    if (sensRange) sensRange.value = String(state.featSensitivity);
    if (sensVal) {
      const tag = state.featSensitivity < 35 ? '偏保守' : (state.featSensitivity > 65 ? '偏敏感' : '均衡');
      sensVal.textContent = `${tag} ${state.featSensitivity}%`;
    }

    // 渲染声部 A / B 音色下拉选项（保留当前选中值）
    const optsHtml = [
      ...state.voices.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}${v.ready ? '' : (v.downloadable ? '（按需下载）' : '（未就绪）')}</option>`),
      `<option value="__orig__">保持原唱</option>`,
    ].join('');
    const selA = rootEl.querySelector('#vs-feat-voice-a');
    const selB = rootEl.querySelector('#vs-feat-voice-b');
    if (selA) {
      selA.innerHTML = optsHtml;
      selA.value = state.featVoiceA;
    }
    if (selB) {
      selB.innerHTML = optsHtml;
      selB.value = state.featVoiceB;
    }
    const pA = rootEl.querySelector('#vs-feat-pitch-a');
    const pB = rootEl.querySelector('#vs-feat-pitch-b');
    if (pA) pA.value = state.featPitchA;
    if (pB) pB.value = state.featPitchB;

    renderFeatAvatar(rootEl.querySelector('#vs-feat-avatar-a'), state.featVoiceA, 'A');
    renderFeatAvatar(rootEl.querySelector('#vs-feat-avatar-b'), state.featVoiceB, 'B');
    const cA = rootEl.querySelector('#vs-feat-count-a');
    const cB = rootEl.querySelector('#vs-feat-count-b');
    if (cA) cA.textContent = hasCur ? `${countA} 句` : '待检测';
    if (cB) cB.textContent = hasCur ? `${countB} 句${countKeep ? ` · 原唱 ${countKeep}` : ''}` : '待检测';

    renderFeatStrip();
  }

  function renderVoices() {
    if (!rootEl) return;
    const hint = rootEl.querySelector('#vs-rvc-base-hint');
    hint.textContent = state.rvcBaseReady ? '模型已就绪' : '首次运行自动下载底座';

    const basePills = rootEl.querySelector('#vs-base-pills');
    if (basePills) {
      const baseList = Array.isArray(state.rvcBaseFiles) && state.rvcBaseFiles.length
        ? state.rvcBaseFiles
        : [
          { key: 'contentvec', label: 'ContentVec', ready: state.rvcBaseReady },
          { key: 'rmvpe', label: 'RMVPE', ready: state.rvcBaseReady },
        ];
      basePills.innerHTML = baseList.map((b) => {
        const shortName = b.key === 'contentvec' ? 'ContentVec' : (b.key === 'rmvpe' ? 'RMVPE' : b.label);
        return `<span class="vs-model-pill ${b.ready ? 'is-ready' : ''}" title="${esc(b.filename || shortName)}">${esc(shortName)} ${b.ready ? '✓' : '待下载'}</span>`;
      }).join('');
    }

    const grid = rootEl.querySelector('#vs-voice-grid');
    const cards = state.voices.map((v) => {
      const sel = v.id === state.selectedVoiceId;
      const avatarSrc = avatarUrl(v.id) || '';
      const avatarInner = avatarSrc
        ? `<img src="${esc(avatarSrc)}" alt="${esc(v.name)}">`
        : `<span>${esc((v.name || '声').slice(0, 2))}</span>`;
      const delBtn = v.preset ? '' : `<button type="button" class="vs-voice-card__del" data-del="${esc(v.id)}" title="移除">×</button>`;
      return `
        <div class="vs-voice-card ${sel ? 'is-selected' : ''}" data-voice="${esc(v.id)}" role="button" tabindex="0">
          ${delBtn}
          <div class="vs-voice-avatar">
            ${avatarInner}
            <span class="vs-voice-check" aria-hidden="true">✓</span>
          </div>
          <div class="vs-voice-meta">
            <div class="vs-voice-card__top">
              <span class="vs-voice-card__name">${esc(v.name)}</span>
              <span class="vs-voice-ready-dot ${v.ready ? 'is-ready' : ''}" title="${v.ready ? '模型已就绪' : (v.downloadable ? '首次使用自动从 GitHub 下载' : '模型未就绪')}"></span>
            </div>
            <div class="vs-voice-card__sub">${esc(v.ready ? (v.subtitle || '') : (v.downloadable ? '点击使用自动下载 (~110 MB)' : (v.subtitle || '')))}</div>
          </div>
        </div>
      `;
    }).join('');

    grid.innerHTML = `${cards}
      <button type="button" class="vs-voice-card vs-voice-card--add" id="vs-btn-import-voice">
        <span>+ 导入本地 RVC 音色 (.onnx)</span>
      </button>
    `;

    grid.querySelectorAll('[data-voice]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target && e.target.closest('[data-del]')) return;
        state.selectedVoiceId = card.dataset.voice;
        renderVoices();
      });
    });
    grid.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const api = getDesktopSwap();
        if (!api) return;
        const r = await api.removeVoice(btn.dataset.del);
        if (r?.ok) {
          profiles.delete(btn.dataset.del);
          await profileStore(true,s=>s.delete(btn.dataset.del)).catch(console.warn);
        }
        if (r && r.status) applyBackendStatus(r.status);
        renderAll();
      });
    });
    grid.querySelector('#vs-btn-import-voice').onclick=importLocalVoice;
  }

  function renderPitchControls() {
    if (!rootEl) return;
    const valEl = rootEl.querySelector('#vs-pitch-val');
    const rangeEl = rootEl.querySelector('#vs-pitch-range');
    valEl.textContent = state.pitchMode === 'auto'
      ? '自动'
      : `${state.pitchManual > 0 ? '+' : ''}${state.pitchManual} 半音`;
    rangeEl.value = String(state.pitchMode === 'auto' ? 0 : state.pitchManual);
    rootEl.querySelectorAll('#vs-pitch-chips .vs-chip').forEach((c) => {
      const p = c.dataset.pitch;
      const on = (p === 'auto' && state.pitchMode === 'auto')
        || (p !== 'auto' && state.pitchMode === 'manual' && Number(p) === state.pitchManual);
      c.classList.toggle('is-on', on);
    });
  }

  function renderMode2() {
    if (!rootEl) return;
    const hint = rootEl.querySelector('#vs-seed-base-hint');
    hint.textContent = state.seedVcReady ? 'Seed-VC 模型已就绪' : '首次运行自动下载 (~862 MB)';

    const micBtn = rootEl.querySelector('#vs-btn-mic-ref');
    micBtn.textContent = state.recording ? `停止录音 (${state.recordSec.toFixed(1)}s)` : '麦克风现录';
    micBtn.classList.toggle('vs-btn--danger', state.recording);

    const activeBox = rootEl.querySelector('#vs-ref-active');
    if (state.activeRefPcm) {
      activeBox.hidden = false;
      rootEl.querySelector('#vs-ref-active-name').textContent = state.activeRefName || '参考音频';
      rootEl.querySelector('#vs-ref-active-dur').textContent = `${state.activeRefDuration}s`;
    } else {
      activeBox.hidden = true;
    }

    const listEl = rootEl.querySelector('#vs-ref-list');
    if (!state.refClips.length) {
      listEl.innerHTML = `<div class="vs-sec__hint" style="padding:6px 2px;">暂无已保存参考音色。导入一段 10~20 秒干声（例如「奶蛙」）并点保存即可常驻这里。</div>`;
    } else {
      listEl.innerHTML = state.refClips.map((c) => `
        <div class="vs-ref-item ${c.id === state.selectedRefId ? 'is-selected' : ''}" data-ref="${esc(c.id)}">
          <span class="vs-ref-item__name">${esc(c.name)}</span>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="vs-ref-item__meta">${esc(c.durationSec || '')}s</span>
            <button type="button" class="vs-btn" style="height:22px;padding:0 6px;font-size:11px;" data-del-ref="${esc(c.id)}">删</button>
          </div>
        </div>
      `).join('');
      listEl.querySelectorAll('[data-ref]').forEach((item) => {
        item.addEventListener('click', (e) => {
          if (e.target && e.target.closest('[data-del-ref]')) return;
          selectSavedRefClip(item.dataset.ref);
        });
      });
      listEl.querySelectorAll('[data-del-ref]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const api = getDesktopSwap();
          if (!api) return;
          const r = await api.removeRefClip(btn.dataset.delRef);
          if (r && r.status) applyBackendStatus(r.status);
          renderMode2();
        });
      });
    }


    rootEl.querySelectorAll('#vs-seed-step-chips .vs-chip').forEach((c) => {
      c.classList.toggle('is-on', Number(c.dataset.steps) === state.seedSteps);
    });
  }

  function renderViewMode() {
    if (!rootEl) return;
    const isPlayer = state.viewMode === 'player';
    rootEl.classList.toggle('is-view-player', isPlayer);
    rootEl.classList.toggle('is-view-studio', !isPlayer);
    rootEl.querySelectorAll('#vs-view-switch .vs-view-btn').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.view === state.viewMode);
    });
    if (!isPlayer) closePlayerPopovers();
    syncLoading();

    // 播放页顶栏保持极简：把空间留给音乐本身
    const msBtn = rootEl.querySelector('#vs-btn-mixsuite');
    const stopBtn = rootEl.querySelector('#vs-btn-stop');
    const subEl = rootEl.querySelector('#vs-head-sub');
    const hasSwapReady = !!(activeSong && activeSong.swapChunks && activeSong.swapChunks.size > 0);
    if (msBtn) msBtn.hidden = !window.LIZI_MIXSUITE || (isPlayer && !hasSwapReady);
    if (stopBtn) stopBtn.hidden = isPlayer || (!state.active && !state.running);
    if (subEl) {
      subEl.textContent = isPlayer
        ? '本机试听 · 预览版'
        : '本地 GPU 实时音色替换 · 分段轮唱 / 双人 Feat / 零样本克隆（仅本机试听）';
    }
  }

  function renderPortraitMediaHtml(voiceId, fallbackText) {
    const src = avatarUrl(voiceId) || '';
    if (src) return `<img class="vsp-portrait__img" src="${esc(src)}" alt="">`;
    const v = state.voices.find((x) => x.id === voiceId);
    const label = (v && v.name) || fallbackText || 'AI';
    return `<span class="vsp-portrait__fallback">${esc(label.slice(0, 2))}</span>`;
  }

  function renderPlayerView() {
    if (!rootEl) return;
    const mediaEl = rootEl.querySelector('#vsp-portrait-media');
    const badgeEl = rootEl.querySelector('#vsp-portrait-badge');
    const badgeTxt = rootEl.querySelector('#vsp-portrait-badge-text');
    const thumbEl = rootEl.querySelector('#vsp-dock-thumb');
    const titleEl = rootEl.querySelector('#vsp-title');
    const subEl = rootEl.querySelector('#vsp-sub');
    const durEl = rootEl.querySelector('#vsp-time-dur');
    const toastEl = rootEl.querySelector('#vsp-toast');
    const dockEl = rootEl.querySelector('#vsp-dock');
    if (!mediaEl || !dockEl) return;
    paintQuick();

    if (vspLastThumbCover !== state.trackCover) {
      vspLastThumbCover = state.trackCover;
      if (thumbEl) {
        thumbEl.innerHTML = state.trackCover
          ? `<img src="${esc(state.trackCover)}" alt="">`
          : '曲';
      }
    }
    if (titleEl) titleEl.textContent = state.trackName || '未播放曲目';
    if (durEl) durEl.textContent = fmtTime(state.trackDuration);

    const isSwapping = (state.active || state.running) && (!state.compareOrig || holding);
    const isRelayActive = isSwapping && state.mode!=='rvc' && (state.mode === 'relay' || (activeSong && activeSong.swapTag && activeSong.swapTag.startsWith('relay:')));
    const isFeatActive = state.mode!=='rvc' && !isRelayActive && isSwapping && (state.mode === 'feat' || (activeSong && activeSong.swapTag && activeSong.swapTag.startsWith('feat:')));
    const isSeedActive = !isRelayActive && isSwapping && state.mode === 'seedvc';
    const curVoice = state.voices.find((v) => v.id === state.selectedVoiceId);
    const curRelayPart = isRelayActive && state.relayParts.length
      ? state.relayParts[Math.max(0, Math.min(state.relayParts.length - 1, state.relayActivePartIdx >= 0 ? state.relayActivePartIdx : 0))]
      : null;

    // 左半部分：大号角色形象立绘（原唱时展示专辑封面，分段轮唱随当前 Part 实时切角色立绘，双人 Feat 时双拼大图）
    let portraitSig = '';
    if (!isSwapping) {
      portraitSig = `orig:${state.trackCover || ''}`;
    } else if (isRelayActive) {
      const rVid = curRelayPart ? curRelayPart.voiceId : '__orig__';
      portraitSig = `relay:${rVid}:${state.trackCover || ''}`;
    } else if (isFeatActive) {
      portraitSig = `feat:${state.featVoiceA}:${state.featVoiceB}:${state.trackCover || ''}`;
    } else if (isSeedActive) {
      portraitSig = `seed:${state.activeRefName || '克隆'}`;
    } else {
      portraitSig = `voice:${state.selectedVoiceId}`;
    }

    if (vspLastPortraitSig !== portraitSig) {
      vspLastPortraitSig = portraitSig;
      if (!isSwapping) {
        mediaEl.innerHTML = state.trackCover
          ? `<img class="vsp-portrait__img" src="${esc(state.trackCover)}" alt="">`
          : `<span class="vq-disc"><i></i></span>`;
      } else if (isRelayActive) {
        const rVid = curRelayPart ? curRelayPart.voiceId : '__orig__';
        if (!rVid || rVid === '__orig__') {
          mediaEl.innerHTML = state.trackCover
            ? `<img class="vsp-portrait__img" src="${esc(state.trackCover)}" alt="">`
            : `<span class="vsp-portrait__fallback">原</span>`;
        } else if (rVid.startsWith('ref:')) {
          mediaEl.innerHTML = `<span class="vsp-portrait__fallback">${esc(getRelayVoiceName(rVid).slice(0, 2))}</span>`;
        } else {
          mediaEl.innerHTML = renderPortraitMediaHtml(rVid, getRelayVoiceName(rVid));
        }
      } else if (isFeatActive) {
        const paneHtml = (vid, fb) => {
          if (vid === '__orig__') {
            return state.trackCover
              ? `<img src="${esc(state.trackCover)}" alt="">`
              : `<span>原唱</span>`;
          }
          const src = avatarUrl(vid) || '';
          if (src) return `<img src="${esc(src)}" alt="">`;
          const v = state.voices.find((x) => x.id === vid);
          return `<span>${esc(((v && v.name) || fb).slice(0, 2))}</span>`;
        };
        mediaEl.innerHTML = `
          <div class="vsp-portrait__split">
            <div class="vsp-portrait__split-pane">${paneHtml(state.featVoiceA, 'A')}</div>
            <div class="vsp-portrait__split-pane">${paneHtml(state.featVoiceB, 'B')}</div>
          </div>
        `;
      } else if (isSeedActive) {
        mediaEl.innerHTML = `<span class="vsp-portrait__fallback">${esc((state.activeRefName || '克隆').slice(0, 2))}</span>`;
      } else {
        mediaEl.innerHTML = renderPortraitMediaHtml(state.selectedVoiceId, curVoice ? curVoice.name : 'AI');
      }
    }

    // 角色浮标 & 底部歌曲副标题
    const origArtist = state.trackArtist || '本地音乐';
    if (state.mode !== 'rvc' || !isSwapping) {
    if (badgeEl && badgeTxt) {
      badgeEl.classList.remove('is-ai', 'is-busy');
      if (state.downloading) {
        badgeEl.classList.add('is-busy');
        badgeTxt.textContent = `下载音色 ${Math.round(state.downloadPct)}%`;
      } else if (state.running && !state.swapDone) {
        badgeEl.classList.add('is-busy');
        badgeTxt.textContent = `准备中…`;
      } else if (isSwapping) {
        badgeEl.classList.add('is-ai');
        if (isRelayActive) {
          const pNo = (state.relayActivePartIdx >= 0 ? state.relayActivePartIdx : 0) + 1;
          const rName = curRelayPart ? getRelayVoiceName(curRelayPart.voiceId) : '轮唱';
          badgeTxt.textContent = `Part ${pNo} · ${rName}`;
        } else if (isFeatActive) {
          const nA = state.featVoiceA === '__orig__' ? '原唱' : ((state.voices.find((v) => v.id === state.featVoiceA) || {}).name || 'A');
          const nB = state.featVoiceB === '__orig__' ? '原唱' : ((state.voices.find((v) => v.id === state.featVoiceB) || {}).name || 'B');
          badgeTxt.textContent = `${nA} × ${nB} · Feat`;
        } else if (isSeedActive) {
          badgeTxt.textContent = `${state.activeRefName || '克隆'} · AI 翻唱`;
        } else {
          badgeTxt.textContent = `${curVoice ? curVoice.name : 'AI'}${state.running ? ` · 缓冲 ${Math.round(state.progressPct)}%` : ' · 演唱中'}`;
        }
      } else {
        badgeTxt.textContent = '原唱';
      }
    }

    if (holding && badgeTxt) badgeTxt.textContent = '原唱对比中';
    if (subEl) {
      if (holding) subEl.textContent = origArtist + ' · 原唱';
      else if (state.downloading) {
        subEl.innerHTML = `${esc(origArtist)} · 正在下载音色 ${Math.round(state.downloadPct)}%`;
      } else if (!isSwapping) {
        subEl.innerHTML = `${esc(origArtist)} · 原唱`;
      } else if (isRelayActive) {
        const rName = curRelayPart ? getRelayVoiceName(curRelayPart.voiceId) : '多音色';
        subEl.innerHTML = `${esc(origArtist)} · <strong>分段轮唱（当前：${esc(rName)}）</strong>`;
      } else if (isFeatActive) {
        const nA = state.featVoiceA === '__orig__' ? '原唱' : ((state.voices.find((v) => v.id === state.featVoiceA) || {}).name || 'A');
        const nB = state.featVoiceB === '__orig__' ? '原唱' : ((state.voices.find((v) => v.id === state.featVoiceB) || {}).name || 'B');
        subEl.innerHTML = `${esc(origArtist)} · <strong>${esc(nA)} × ${esc(nB)}</strong>`;
      } else if (isSeedActive) {
        subEl.innerHTML = `${esc(origArtist)} · <strong>${esc(state.activeRefName || '克隆音色')}</strong>`;
      } else {
        subEl.innerHTML = `${esc(origArtist)} · <strong>${esc(curVoice ? curVoice.name : 'AI')}</strong> 演唱`;
      }
    }

    } else {
      const {ai,current,preparing,paused,voice}=playbackFeedback();
      badgeEl.classList.toggle('is-ai',ai);
      badgeEl.classList.toggle('is-busy',preparing);
      badgeTxt.textContent=holding ? '原唱对比中' : preparing ? voice+' · 准备中' : ai ? voice+' · 演唱中' : paused ? '已就绪' : current;
      subEl.textContent=origArtist+' · '+(ai ? voice+' · AI 合成人声' : current);
    }
    if (toastEl) {
      if (state.error) {
        toastEl.hidden = false;
        toastEl.textContent = state.error;
      } else {
        toastEl.hidden = true;
      }
    }

    if (!state.trackKey) { titleEl.textContent = '尚未选歌'; subEl.textContent = '支持本地音乐和在线搜索'; thumbEl.textContent = ''; }
    // 选择演唱者
    const origActive = !isSwapping && !holding;
    const activeDockKey = origActive ? '__orig__' : (isRelayActive ? '__relay__' : (isFeatActive ? '__feat__' : (isSeedActive ? '__seed__' : state.selectedVoiceId)));
    const dockSig = `${activeDockKey}|${state.voices.map((v) => `${v.id}:${v.name}:${v.ready ? 1 : 0}`).join(',')}`;
    if (vspLastDockSig !== dockSig) {
      vspLastDockSig = dockSig;
      const voicePills = state.voices.map((v) => {
        const av = avatarUrl(v.id)
          ? `<img src="${esc(avatarUrl(v.id))}" alt="">`
          : esc((v.name || '声').slice(0, 1));
        const active = activeDockKey === v.id;
        return `
          <button type="button" class="vsp-voice-pill ${active ? 'is-active' : ''}" data-pvoice="${esc(v.id)}" data-custom-art="${v.portrait ? 1 : 0}" title="${v.ready ? `切换为 ${esc(v.name)} 演唱` : `点击自动下载并切换为 ${esc(v.name)}`}">
            <span class="vsp-voice-pill__av">${av}</span>
            <span class="air-voice-text"><strong>${esc(v.name)}</strong><small title="${esc(v.bio)}">${!v.ready ? '下载后使用' : esc(v.bio)}</small></span>
            <i class="air-selected" aria-hidden="true"></i>
          </button>
        `;
      }).join('');

      dockEl.innerHTML = `
        <button type="button" class="vsp-voice-pill ${origActive ? 'is-active' : ''}" data-pvoice="__orig__" title="切回原唱">
          <span class="air-eq" aria-hidden="true">${[12,25,19,33,58,36,18,31,46,68,50,24,34,20,12].map(h=>'<i style="height:'+h+'%"></i>').join('')}</span>
          <span class="air-voice-text"><strong>原唱</strong><small>保留原声</small></span>
          <i class="air-selected" aria-hidden="true"></i>
        </button>
        ${voicePills}
      `;

      dockEl.querySelectorAll('[data-pvoice]').forEach((btn) => {
        btn.setAttribute('aria-pressed',String(btn.classList.contains('is-active')));
        btn.addEventListener('click', () => {
          const id = btn.dataset.pvoice;
          if (id === '__orig__') selectPlayerOriginal();
          else if (!state.trackKey) {
            // 未选歌时先引导选歌，不启动模型。
            state.error = '';
            rootEl.querySelector('#vq-status').textContent = '先打开或搜索歌曲，再点音色换声';
            rootEl.querySelector('#vq-local').focus();
          } else selectPlayerVoice(id);
        });
      });
    }
  }

  function renderTrackHeader() {
    if (!rootEl) return;
    rootEl.querySelector('#vs-track-name').textContent = state.trackName || '未播放曲目';
    rootEl.querySelector('#vs-track-artist').textContent = state.trackArtist || '播放任意曲目后即可在此替换人声音色';
    const peek = rootEl.querySelector('#vs-peek-cover');
    if (peek) {
      peek.innerHTML = state.trackCover
        ? `<img src="${esc(state.trackCover)}" alt="">`
        : '曲';
    }
    rootEl.querySelector('#vs-time-dur').textContent = fmtTime(state.trackDuration);
    renderPlayerView();
  }

  function renderTransport() {
    if (!rootEl) return;
    const P = getPlayer();
    const a = P && P.audio;
    const playing = !!(a && !a.paused);
    const btn = rootEl.querySelector('#vs-btn-playpause');
    if (btn) btn.textContent = playing ? '暂停' : '播放';
    const playIcon = rootEl.querySelector('#vsp-play-icon');
    if (playIcon) {
      playIcon.innerHTML = playing
        ? '<path d="M6 5h4v14H6V5zm8 0h4v14h-4V5z"/>'
        : '<path d="M8 5v14l11-7z"/>';
    }
  }

  function renderTopStatus() {
    if (!rootEl) return;
    syncLoading();
    refreshAiLabel();
    const pill = rootEl.querySelector('#vs-pill');
    const pillText = rootEl.querySelector('#vs-pill-text');
    pill.classList.remove('is-ok', 'is-busy', 'is-err');
    if (state.error) {
      pill.classList.add('is-err');
      pillText.textContent = '异常';
    } else if (state.downloading) {
      pill.classList.add('is-busy');
      pillText.textContent = `下载中 ${state.downloadPct}%`;
    } else if (state.running) {
      pill.classList.add('is-busy');
      pillText.textContent = `推理中 ${state.progressPct}%`;
    } else if (state.active) {
      pill.classList.add('is-ok');
      pillText.textContent = state.compareOrig ? '对比原唱中' : 'AI 换声生效中';
    } else {
      pillText.textContent = state.desktopReady ? '就绪' : '需桌面端';
    }

    if (state.active && !state.compareOrig && activeSong?.swapChunks.size) {
      pillText.textContent = state.running ? 'AI 合成 · ' + state.progressPct + '%' : 'AI 合成人声';
    }
    if (!state.error && state.mode==='rvc' && (state.running || state.active)) {
      const f=playbackFeedback();
      pillText.textContent=f.ai ? 'AI 合成人声' : f.preparing ? '换声准备中' : f.paused ? '换声已就绪' : f.current;
    }
    const cmpBtn = rootEl.querySelector('#vs-btn-compare');
    cmpBtn.disabled = !state.active;
    cmpBtn.classList.toggle('is-on', state.active && !state.compareOrig);
    cmpBtn.textContent = state.compareOrig ? '切回 AI 换声' : '对比原唱';

    const hasSwapReady = !!(activeSong && activeSong.swapChunks.size > 0);
    const msBtn = rootEl.querySelector('#vs-btn-mixsuite');
    if (msBtn) {
      msBtn.disabled = !hasSwapReady;
      msBtn.hidden = !window.LIZI_MIXSUITE || (state.viewMode === 'player' && !hasSwapReady);
    }

    rootEl.querySelector('#vs-btn-stop').hidden = state.viewMode === 'player' || (!state.active && !state.running);

    const btnRvc = rootEl.querySelector('#vs-btn-run-rvc');
    const selVoice = state.voices.find((v) => v.id === state.selectedVoiceId);
    btnRvc.textContent = state.running && state.mode === 'rvc'
      ? '取消当前换声'
      : (!state.rvcBaseReady
        ? '下载底座并开始换声'
        : (selVoice && !selVoice.ready && selVoice.downloadable
          ? `下载「${selVoice.name}」并开始换声`
          : '开始整首换声'));

    const btnRelay = rootEl.querySelector('#vs-btn-run-relay');
    if (btnRelay) {
      btnRelay.textContent = state.running && state.mode === 'relay'
        ? '取消分段轮唱合成'
        : (state.relayParts.length
          ? `开始分段轮唱（共 ${state.relayParts.length} 个 Part）`
          : '开始生成分段轮唱（边算边听）');
    }

    const btnFeat = rootEl.querySelector('#vs-btn-run-feat');
    if (btnFeat) {
      btnFeat.textContent = state.running && state.mode === 'feat' && !state.featDetecting
        ? '取消双人 Feat 合成'
        : (state.featSegments.length && state.featTrackKey === state.trackKey
          ? '按当前分轨生成双人 Feat'
          : '自动检测音色并生成双人 Feat');
    }

    const btnSeed = rootEl.querySelector('#vs-btn-run-seedvc');
    btnSeed.textContent = state.running && state.mode === 'seedvc'
      ? '取消当前克隆'
      : (state.seedVcReady ? '开始零样本克隆换唱' : '下载底座并开始零样本克隆');

    const pct = state.downloading ? state.downloadPct : state.progressPct;
    rootEl.querySelector('#vs-phase-text').textContent = state.downloading
      ? `正在下载：${state.downloadLabel}`
      : state.phaseText;
    rootEl.querySelector('#vs-prog-pct').textContent = `${Math.round(pct)}%`;
    rootEl.querySelector('#vs-prog-fill').style.width = `${Math.max(0, Math.min(100, pct))}%`;

    rootEl.querySelector('#vs-stat-backend').textContent = state.backend === 'dml'
      ? 'DirectML GPU'
      : (state.backend === 'cpu' ? 'CPU' : '—');
    rootEl.querySelector('#vs-stat-ms').textContent = state.avgChunkMs ? `${state.avgChunkMs} ms` : '—';
    const shiftStr = state.appliedPitch > 0 ? `+${state.appliedPitch}` : `${state.appliedPitch}`;
    if (state.mode === 'feat') {
      rootEl.querySelector('#vs-stat-pitch').textContent = state.featShiftSummary || 'A/B 独立自动';
    } else if (state.mode === 'relay') {
      rootEl.querySelector('#vs-stat-pitch').textContent = state.relayShiftSummary || '按 Part 自动';
    } else {
      rootEl.querySelector('#vs-stat-pitch').textContent = state.detectedF0
        ? `${state.detectedF0}Hz / ${shiftStr}半音`
        : (state.pitchMode === 'manual' ? `手动 ${state.pitchManual > 0 ? '+' : ''}${state.pitchManual}` : '自动');
    }
    rootEl.querySelector('#vs-stat-chunks').textContent = `${state.swapDone} / ${state.totalChunks}`;

    const errBox = rootEl.querySelector('#vs-err-box');
    if (state.error) {
      errBox.hidden = false;
      errBox.textContent = state.error;
    } else {
      errBox.hidden = true;
    }

    const infoBox = rootEl.querySelector('#vs-info-box');
    if (state.info) {
      infoBox.hidden = false;
      rootEl.querySelector('#vs-info-text').textContent = state.info;
    } else {
      infoBox.hidden = true;
    }
    if (state.viewMode === 'player') {
      renderPlayerView();
    }
  }

  function renderAll() {
    if (!rootEl) return;
    renderViewMode();
    renderTabs();
    renderVoices();
    renderPitchControls();
    renderRelayMode();
    renderFeatMode();
    renderMode2();
    renderTrackHeader();
    renderTransport();
    renderTopStatus();
    renderPlayerView();
  }

  /* --------------------------------------------------------------------------
   * 9. 双轨进度条 Canvas 绘制（60fps 仅在工坊打开时运行）
   * -------------------------------------------------------------------------- */
  function drawTimelineLoop(ts) {
    if (!state.open || !rootEl) {
      rafTimeline = 0;
      vspLyLastTs = 0;
      return;
    }
    const nowTs = ts || performance.now();
    const dt = vspLyLastTs > 0 ? Math.min(0.05, (nowTs - vspLyLastTs) / 1000) : 0.016;
    vspLyLastTs = nowTs;

    // 播放页歌词 60fps 物理阻尼平滑滚动（彻底告别原生 scrollTo 的卡顿感）
    if (state.viewMode === 'player') {
      const lyBox = rootEl.querySelector('#vsp-lyrics');
      if (lyBox) {
        const browsing = Date.now() - vspUserScrollAt <= 3200;
        if (!browsing && lyBox.classList.contains('is-browsing')) {
          lyBox.classList.remove('is-browsing');
          vspLyCurScroll = lyBox.scrollTop;
        }
        if (!browsing && vspLyHasTarget) {
          const diff = vspLyTargetScroll - vspLyCurScroll;
          if (Math.abs(diff) > 0.35) {
            const alpha = 1 - Math.exp(-dt * 7.2);
            vspLyCurScroll += diff * alpha;
            lyBox.scrollTop = vspLyCurScroll;
          } else if (Math.abs(diff) > 0.01) {
            vspLyCurScroll = vspLyTargetScroll;
            lyBox.scrollTop = vspLyTargetScroll;
          }
        }
      }
    }

    const canvas = rootEl.querySelector('#vs-bar-canvas');
    const head = rootEl.querySelector('#vs-bar-head');
    const featHead = rootEl.querySelector('#vs-feat-head');
    const relayHead = rootEl.querySelector('#vs-relay-head');
    const curEl = rootEl.querySelector('#vs-time-cur');
    const vspCurEl = rootEl.querySelector('#vsp-time-cur');
    const vspFill = rootEl.querySelector('#vsp-bar-fill');
    const vspCanvas = rootEl.querySelector('#vsp-bar-canvas');
    const P = getPlayer();
    const a = P && P.audio;
    const dur = (a && Number.isFinite(a.duration) && a.duration > 0) ? a.duration : state.trackDuration;
    const cur = (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0;

    const curText = fmtTime(cur);
    if (curEl) curEl.textContent = curText;
    if (vspCurEl) vspCurEl.textContent = curText;
    if (dur > 0) {
      const pctStr = `${Math.max(0, Math.min(100, (cur / dur) * 100))}%`;
      if (head) head.style.left = pctStr;
      if (featHead) featHead.style.left = pctStr;
      if (relayHead) relayHead.style.left = pctStr;
      if (vspFill) vspFill.style.width = pctStr;
    }
    if (state.relayParts.length) {
      const pIdx = findRelayPartAtSec(cur);
      if (pIdx !== state.relayActivePartIdx) {
        state.relayActivePartIdx = pIdx;
        if (state.mode === 'relay') {
          rootEl.querySelectorAll('[data-rseg]').forEach((el) => el.classList.toggle('is-active-part', Number(el.dataset.rseg) === pIdx));
          rootEl.querySelectorAll('[data-rpart]').forEach((el) => el.classList.toggle('is-active-part', Number(el.dataset.rpart) === pIdx));
        }
        if (state.viewMode === 'player' && activeSong && activeSong.swapTag && activeSong.swapTag.startsWith('relay:')) {
          renderPlayerView();
        }
      }
    }

    liquid?.frame(nowTs);
    // 播放页同步进度底色（柔和显示已换声缓冲段，无技术标签）
    if (state.viewMode === 'player' && vspCanvas) {
      const vw = vspCanvas.clientWidth | 0;
      const vh = vspCanvas.clientHeight | 0;
      if (vw > 0 && vh > 0) {
        if (vspCanvas.width !== vw || vspCanvas.height !== vh) {
          vspCanvas.width = vw;
          vspCanvas.height = vh;
        }
        const vctx = vspCanvas.getContext('2d');
        vctx.clearRect(0, 0, vw, vh);
        if (activeSong && activeSong.totalSamples > 0 && !state.compareOrig && (state.active || state.running)) {
          const total = activeSong.totalSamples;
          vctx.fillStyle = 'rgba(239, 244, 248, 0.26)';
          for (const idx of activeSong.swapChunks.keys()) {
            const x0 = ((idx * STEP) / total) * vw;
            const x1 = (Math.min(total, idx * STEP + CHUNK_SAMPLES) / total) * vw;
            vctx.fillRect(x0, 0, Math.max(1, x1 - x0), vh);
          }
        }
      }
    }

    if (canvas) {
      const w = canvas.clientWidth | 0;
      const h = canvas.clientHeight | 0;
      if (w > 0 && h > 0) {
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, w, h);
        if (activeSong && activeSong.totalSamples > 0) {
          const total = activeSong.totalSamples;
          // 绿色底层：已完成 MDX-Net 分轨
          ctx.fillStyle = 'rgba(16, 185, 129, 0.34)';
          for (const idx of activeSong.instChunks.keys()) {
            const x0 = ((idx * STEP) / total) * w;
            const x1 = (Math.min(total, idx * STEP + CHUNK_SAMPLES) / total) * w;
            ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
          }
          // 玫瑰红顶层：已完成 AI 换声
          ctx.fillStyle = state.mode === 'seedvc' ? '#1d1d1f' : '#fa2d48';
          for (const idx of activeSong.swapChunks.keys()) {
            const x0 = ((idx * STEP) / total) * w;
            const x1 = (Math.min(total, idx * STEP + CHUNK_SAMPLES) / total) * w;
            ctx.fillRect(x0, 5, Math.max(1, x1 - x0), h - 10);
          }
        }
      }
    }
    rafTimeline = requestAnimationFrame(drawTimelineLoop);
  }

  /* --------------------------------------------------------------------------
   * 10. 对外 API（供 TOOLBOX 与外部调用）
   * -------------------------------------------------------------------------- */
  function subscribeProgress() {
    if (unsubProgress) return;
    const api = getDesktopSwap();
    if (!api || typeof api.onProgress !== 'function') return;
    unsubProgress = api.onProgress((p) => {
      if (!p) return;
      if (p.stage === 'downloading') {
        state.downloading = true;
        state.downloadingKind = p.kind || '';
        state.downloadPct = Number(p.pct) || 0;
        state.downloadLabel = p.label || p.file || '';
        renderTopStatus();
      } else if (p.stage === 'ready') {
        state.downloading = false;
        state.downloadPct = 100;
        refreshStatus();
      } else if (p.stage === 'infer' && p.engine === 'seedvc' && p.jobId === currentJobId) {
        state.phaseText = `Seed-VC 流匹配生成中 · 第 ${p.chunk}/${p.totalChunks} 窗 · 步数 ${p.step}/${p.totalSteps}`;
        const chunkFrac = ((p.chunk - 1) + (p.step / Math.max(1, p.totalSteps))) / Math.max(1, p.totalChunks);
        state.progressPct = Math.min(99, 30 + Math.round(chunkFrac * 68));
        renderTopStatus();
      } else if (p.stage === 'error') {
        state.downloading = false;
        state.error = p.error || '下载或推理异常';
        renderTopStatus();
      }
    });
  }

  function open() {
    ensureDOM();
    subscribeProgress();
    bindPlayerEvents();
    startSyncLoop();

    const meta = currentTrackMeta();
    if (meta.audio) bindAudio(meta.audio);
    if (meta.key && meta.src && !isUrlOwnedByOther(meta.src, meta.key)) {
      trackUrlOwner.set(meta.src, meta.key);
      trackSourceReadyKey = meta.key;
    }
    if (state.featTrackKey && meta.key && state.featTrackKey !== meta.key) {
      state.featTrackKey = '';
      state.featResult = null;
      state.featSegments = [];
    }
    if (state.relayTrackKey && meta.key && state.relayTrackKey !== meta.key) {
      state.relayTrackKey = '';
      state.relayParts = [];
      state.relayActivePartIdx = -1;
    }
    state.trackKey = meta.key;
    state.trackSrc = meta.src;
    state.trackName = meta.name;
    state.trackArtist = meta.artist;
    state.trackCover = meta.cover;
    state.trackDuration = meta.duration;

    state.open = true;
    refreshAiLabel();
    rootEl.classList.add('is-no-anim');
    renderViewMode();
    rootEl.hidden = false;
    document.body.classList.add('is-voiceswap-open');
    closePlayerPopovers();
    syncPlayerLyricsNow();
    refreshStatus();
    if (!hasAcceptedDisclaimer()) {
      requestConsent('first');
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (rootEl) rootEl.classList.remove('is-no-anim');
      });
    });
    if (!rafTimeline) rafTimeline = requestAnimationFrame(drawTimelineLoop);
  }

  function close() {
    if (!rootEl) return;
    releaseOriginal();
    if (state.disclaimerOpen) closeDisclaimerModal(false);
    if (state.recording) stopMicRecord();
    closePlayerPopovers();
    state.open = false;
    rootEl.querySelector('#air-editor').close();
    syncLoading();
    refreshAiLabel();
    rootEl.hidden = true;
    document.body.classList.remove('is-voiceswap-open');
    if (rafTimeline) {
      cancelAnimationFrame(rafTimeline);
      rafTimeline = 0;
    }
  }

  function getCachedSongData(trackKey) {
    if (!hasAcceptedDisclaimer()) return null;
    const entry = (trackKey && songCache.get(trackKey))
      || (activeSong && (!trackKey || activeSong.key === trackKey) ? activeSong : null);
    if (!entry || !entry.swapChunks || entry.swapChunks.size === 0) return null;
    return {
      key: entry.key,
      src: entry.src,
      name: entry.name,
      totalSamples: entry.totalSamples,
      numChunks: entry.numChunks,
      origL: entry.origL,
      origR: entry.origR,
      instChunks: entry.instChunks,
      swapChunks: entry.swapChunks,
      swapTag: entry.swapTag || '',
    };
  }

  return {
    open,
    close,
    isOpen: () => state.open,
    isActive: () => state.active,
    stop: () => stopActiveSwap(true),
    getCachedSongData,
    refreshAiLabel,
  };
})();
