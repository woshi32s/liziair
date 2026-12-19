/* ==========================================================================
   public/tools/remix/remix.js —— LIZI AI 自动对拍混音工坊（白色 Apple 轻拟态版）
   --------------------------------------------------------------------------
   交互设计：
     1. 配方流：第 1 步「选伴奏歌」＋ 中间悬浮 ⇄ 对调钮 ＋ 第 2 步「选人声歌」
     2. 实体混音台：双封面合体顶卡 + 大号圆形播放键 + iOS 分段切换（伴奏/合体/人声）
     3. 交互式双轨波形屏：
        · 点上半区（翡翠绿伴奏）直接跳转进度；
        · 按住下半区（玫瑰红人声）左右拖动，直接肉眼对齐伴奏节拍竖线并实时生效！
     4. 实体键帽式挪拍键（退1小节 / -1拍 / 自动对齐 / +1拍 / 进1小节）+ 毫秒微调 + 导出 WAV
   ========================================================================== */
window.LIZI_REMIX = (() => {
  'use strict';

  const SAMPLE_RATE = 44100;
  const CHUNK_SAMPLES = 261120;
  const OVERLAP = 32768;
  const STEP = CHUNK_SAMPLES - OVERLAP;

  const PLAY_SVG = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>`;
  const PAUSE_SVG = `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.4"/><rect x="13.5" y="5" width="4" height="14" rx="1.4"/></svg>`;

  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }
  function getAPI() {
    try { return (typeof API !== 'undefined' && API) || window.API || null; }
    catch { return window.API || null; }
  }
  function getDesktopSing() {
    return (window.__desktop && window.__desktop.sing) ? window.__desktop.sing : null;
  }
  function getDesktopRemix() {
    return (window.__desktop && window.__desktop.remix) ? window.__desktop.remix : null;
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

  const stemCache = new Map();

  function makeDeck() {
    return {
      sourceType: '',
      key: '',
      name: '请选择歌曲',
      artist: '',
      cover: '',
      track: null,
      localBuffer: null,
      info: null,
      readyStem: false,
    };
  }

  const state = {
    open: false,
    deckA: makeDeck(), // 伴奏源
    deckB: makeDeck(), // 人声源

    autoTempo: true,
    autoKey: true,
    manualKeyShift: 0,
    highPassOn: true,
    reverbMix: 0.14,

    tempoRatio: 1.0,
    effectiveVocalBpm: 0,
    appliedKeyShift: 0,
    baseAlignOffsetSec: 0,
    nudgeBeats: 0,
    nudgeMs: 0,
    dragDeltaSec: 0,   // 直接拖人声波形时的临时增量

    soloMode: 'mix',
    instGain: 1.0,
    vocalGain: 1.05,

    running: false,
    phaseText: '选好「伴奏歌」与「人声歌」，点左下角按钮一键合体',
    progressPct: 0,
    mixReady: false,
    playing: false,
    playPosSec: 0,
    mixDurationSec: 0,
    lastExportPath: '',
    error: '',
    info: '',

    searchSource: (() => {
      try {
        const s = localStorage.getItem('lizi.searchSource');
        if (['netease', 'qq', 'kugou', 'qishui', 'bodian', 'local'].includes(s)) return s;
      } catch {}
      return 'netease';
    })(),
    searchQuery: '',
    searchTarget: '', // '' | 'A' | 'B'
    searchLoading: false,
    searchError: '',
    searchResults: [],
    searchCollapsed: false,
  };

  let readyInstL = null;
  let readyInstR = null;
  let readyVocL = null;
  let readyVocR = null;
  let instWavePeaks = null;
  let vocWavePeaks = null;

  let playCtx = null;
  let instBuf = null;
  let vocBuf = null;
  let instSrc = null;
  let vocSrc = null;
  let instGainNode = null;
  let vocGainNode = null;
  let playStartCtxTime = 0;
  let playStartOffsetSec = 0;

  let rootEl = null;
  let rafId = 0;
  let jobSeq = 0;
  let activeJobId = '';
  let searchSeq = 0;
  let searchTimer = 0;

  const SEARCH_SOURCES = [
    { id: 'netease', label: '网易云' },
    { id: 'qq', label: 'QQ' },
    { id: 'kugou', label: '酷狗' },
    { id: 'qishui', label: '汽水' },
    { id: 'bodian', label: '波点' },
    { id: 'local', label: '本地' },
  ];

  function coverThumbUrl(rawCover, source, size = 160) {
    if (!rawCover) return '';
    if (source === 'local' || String(rawCover).startsWith('blob:') || String(rawCover).startsWith('data:') || String(rawCover).startsWith('/')) {
      return rawCover;
    }
    const A = getAPI();
    if (A && typeof A.img === 'function') {
      try { return A.img(rawCover, size); } catch {}
    }
    return rawCover;
  }

  function normalizeSearchTrack(t, srcId) {
    if (!t) return null;
    const source = t.source || srcId || 'netease';
    const artists = Array.isArray(t.artists)
      ? t.artists.map((a) => (typeof a === 'string' ? a : (a && a.name) || '')).filter(Boolean).join(' / ')
      : (t.artists || t.artist || '');
    const rawCover = t.cover || t.pic || t.picUrl || (t.al && t.al.picUrl) || (t.album && t.album.picUrl) || '';
    return {
      ...t,
      source,
      name: t.name || t.title || '未命名曲目',
      artists,
      album: (typeof t.album === 'string' ? t.album : (t.album && t.album.name)) || (t.al && t.al.name) || '',
      cover: rawCover,
    };
  }

  async function runSongSearch(rawQ) {
    const q = String(rawQ != null ? rawQ : state.searchQuery).trim();
    state.searchQuery = q;
    clearTimeout(searchTimer);
    if (!q) {
      searchSeq++;
      state.searchLoading = false;
      state.searchError = '';
      state.searchResults = [];
      renderSearch();
      return;
    }
    const seq = ++searchSeq;
    state.searchLoading = true;
    state.searchError = '';
    state.searchCollapsed = false;
    renderSearch();

    const src = state.searchSource || 'netease';
    const A = getAPI();
    try {
      let tracks = [];
      let errMsg = '';
      if (src === 'local') {
        const L = window.LIZI_LOCAL;
        if (!L || typeof L.search !== 'function') {
          errMsg = '当前环境未启用本地音乐库';
        } else {
          const rows = await L.search(q);
          tracks = (Array.isArray(rows) ? rows : []).map((r) => normalizeSearchTrack(r, 'local')).filter(Boolean);
        }
      } else if (!A) {
        errMsg = '音源搜索服务未就绪';
      } else if (src === 'netease') {
        const d = await A.search(q, 24);
        if (d && d.code && d.code !== 200 && !(d.tracks && d.tracks.length)) {
          errMsg = d.error || '网易云搜索失败';
        } else {
          tracks = ((d && d.tracks) || []).map((r) => normalizeSearchTrack(r, 'netease')).filter(Boolean);
        }
      } else if (src === 'qq') {
        const d = await A.qqSearch(q, 24);
        if (d && d.code && d.code !== 200) {
          errMsg = d.error || 'QQ 音乐搜索失败';
        } else {
          tracks = ((d && d.tracks) || []).map((r) => normalizeSearchTrack(r, 'qq')).filter(Boolean);
        }
      } else {
        const d = await A.srcSearch(src, q, 24);
        if (d && d.code && d.code !== 200) {
          errMsg = d.error || '搜索失败';
        } else {
          tracks = ((d && d.tracks) || []).map((r) => normalizeSearchTrack(r, src)).filter(Boolean);
        }
      }
      if (seq !== searchSeq) return;
      state.searchLoading = false;
      state.searchError = errMsg;
      state.searchResults = tracks;
      renderSearch();
    } catch (err) {
      if (seq !== searchSeq) return;
      state.searchLoading = false;
      state.searchError = (err && err.message) ? err.message : '搜索出错，请切换音源重试';
      state.searchResults = [];
      renderSearch();
    }
  }

  /* --------------------------------------------------------------------------
   * 1. 曲目解析与 MDX-Net 分轨缓存
   * -------------------------------------------------------------------------- */
  async function resolveTrackUrl(track) {
    const P = getPlayer();
    const A = getAPI();
    if (P && P.audio && P.state && Array.isArray(P.state.queue)) {
      const cur = P.state.queue[P.state.index];
      if (cur && cur === track && (P.audio.currentSrc || P.audio.src)) {
        return P.audio.currentSrc || P.audio.src;
      }
    }
    const src = (track && track.source) || 'netease';
    if (src === 'local') {
      const L = window.LIZI_LOCAL;
      if (!L || typeof L.urlOf !== 'function') throw new Error('本地音乐模块不可用');
      const u = await L.urlOf(track.id);
      if (!u) throw new Error('本地音频不可读');
      return u;
    }
    if (!A) throw new Error('音源 API 未就绪');
    if (src === 'qq') {
      const d = await A.qqSongUrl(track.mid || track.id);
      if (d && d.url) return A.qqAudio(d.url);
      throw new Error((d && (d.error || d.message)) || 'QQ 音乐暂无播放直链');
    }
    if (src === 'netease') {
      const d = await A.songUrl(track.id);
      const item = (d && Array.isArray(d.data)) ? d.data[0] : null;
      if (item && item.url) return A.neteaseAudio(item.url);
      throw new Error('网易云该曲目暂无播放直链（可能需要 VIP 或登录）');
    }
    const d = await A.srcSongUrl(track);
    if (d && d.url) {
      return (src === 'custom' && d.proxy === false) ? d.url : A.srcAudio(src, d.url);
    }
    throw new Error('该音源暂无可用直链');
  }

  async function decodeTo44100(ab) {
    const decCtx = new OfflineAudioContext(2, 1, SAMPLE_RATE);
    const decoded = await decCtx.decodeAudioData(ab.slice(0));
    if (decoded.sampleRate === SAMPLE_RATE) {
      const L = new Float32Array(decoded.getChannelData(0));
      const R = new Float32Array(decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : decoded.getChannelData(0));
      return { L, R, totalSamples: L.length };
    }
    const targetLen = Math.max(1, Math.round(decoded.duration * SAMPLE_RATE));
    const offline = new OfflineAudioContext(2, targetLen, SAMPLE_RATE);
    const s = offline.createBufferSource();
    s.buffer = decoded;
    s.connect(offline.destination);
    s.start(0);
    const rendered = await offline.startRendering();
    return {
      L: new Float32Array(rendered.getChannelData(0)),
      R: new Float32Array(rendered.getChannelData(1)),
      totalSamples: rendered.length,
    };
  }

  function detectVocalFirstEntry(vocalMono, sr) {
    const hop = 1024;
    const frames = Math.floor(vocalMono.length / hop);
    let maxRms = 1e-6;
    const rmsArr = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      let s2 = 0;
      const off = f * hop;
      for (let i = 0; i < hop; i++) { const v = vocalMono[off + i]; s2 += v * v; }
      const r = Math.sqrt(s2 / hop);
      rmsArr[f] = r;
      if (r > maxRms) maxRms = r;
    }
    const thresh = maxRms * 0.22;
    for (let f = 0; f < frames - 5; f++) {
      if (rmsArr[f] > thresh && rmsArr[f + 1] > thresh && rmsArr[f + 2] > thresh && rmsArr[f + 3] > thresh) {
        return (f * hop) / sr;
      }
    }
    return 0;
  }

  async function ensureDeckStemAndAnalysis(deck, label, jobId, progStart, progSpan) {
    const cached = stemCache.get(deck.key);
    if (cached) {
      deck.info = cached.info;
      deck.readyStem = true;
      state.progressPct = Math.round(progStart + progSpan);
      renderAll();
      return cached;
    }

    const singApi = getDesktopSing();
    const rmxApi = getDesktopRemix();
    if (!singApi || !rmxApi) throw new Error('需要 LIZI 桌面端引擎支持');

    state.phaseText = `正在解码 ${label}（${deck.name}）…`;
    state.progressPct = Math.round(progStart + progSpan * 0.05);
    renderStatus();

    let ab;
    if (deck.sourceType === 'local' && deck.localBuffer) {
      ab = deck.localBuffer;
    } else if (deck.track) {
      const url = await resolveTrackUrl(deck.track);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`读取 ${deck.name} 失败 (HTTP ${res.status})`);
      ab = await res.arrayBuffer();
    } else {
      throw new Error(`请先为 ${label} 选择一首歌曲`);
    }
    if (activeJobId !== jobId) return null;

    const { L, R, totalSamples } = await decodeTo44100(ab);
    const monoFull = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) monoFull[i] = 0.5 * (L[i] + R[i]);

    state.phaseText = `正在测算 ${label} 的节拍速度与调性…`;
    state.progressPct = Math.round(progStart + progSpan * 0.14);
    renderStatus();
    const aRes = await rmxApi.analyze({ mono: monoFull, sampleRate: SAMPLE_RATE });
    if (activeJobId !== jobId) return null;
    const info = aRes.info;
    deck.info = info;
    renderDecks();

    const singSt = await singApi.getStatus();
    if (!singSt.modelReady) {
      state.phaseText = '首次使用：正在下载 AI 分轨模型 (~64 MB)…';
      renderStatus();
      await singApi.ensureModel();
    }
    const numChunks = Math.max(1, Math.ceil(Math.max(0, totalSamples - OVERLAP) / STEP));
    const accL = new Float32Array(totalSamples);
    const accR = new Float32Array(totalSamples);
    const wSum = new Float32Array(totalSamples);

    for (let idx = 0; idx < numChunks; idx++) {
      if (activeJobId !== jobId) return null;
      state.phaseText = `正在分离 ${label}（${idx + 1}/${numChunks}）…`;
      state.progressPct = Math.round(progStart + progSpan * (0.18 + 0.82 * (idx / numChunks)));
      renderStatus();

      const start = idx * STEP;
      const validLen = Math.min(CHUNK_SAMPLES, totalSamples - start);
      const sliceL = new Float32Array(CHUNK_SAMPLES);
      const sliceR = new Float32Array(CHUNK_SAMPLES);
      sliceL.set(L.subarray(start, start + validLen));
      sliceR.set(R.subarray(start, start + validLen));

      const r = await singApi.separateChunk({
        jobId, chunkIndex: idx, sampleRate: SAMPLE_RATE, left: sliceL, right: sliceR,
      });
      if (!r || r.canceled || activeJobId !== jobId) return null;
      const iL = toFloat32(r.instLeft);
      const iR = toFloat32(r.instRight);

      const hasL = idx > 0;
      const hasR = idx < numChunks - 1;
      for (let i = 0; i < validLen; i++) {
        let w = 1.0;
        if (hasL && i < OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * i) / OVERLAP));
        else if (hasR && i >= validLen - OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * (validLen - 1 - i)) / OVERLAP));
        const d = start + i;
        accL[d] += iL[i] * w;
        accR[d] += iR[i] * w;
        wSum[d] += w;
      }
    }

    const instL = new Float32Array(totalSamples);
    const instR = new Float32Array(totalSamples);
    const vocalMono = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) {
      const inv = wSum[i] > 1e-6 ? (1 / wSum[i]) : 1;
      const il = accL[i] * inv;
      const ir = accR[i] * inv;
      instL[i] = il;
      instR[i] = ir;
      vocalMono[i] = 0.5 * ((L[i] - il) + (R[i] - ir));
    }

    const vocalOnsetSec = detectVocalFirstEntry(vocalMono, SAMPLE_RATE);
    const entry = {
      key: deck.key, name: deck.name, totalSamples, instL, instR, vocalMono,
      info: { ...info, vocalOnsetSec },
    };
    stemCache.set(deck.key, entry);
    while (stemCache.size > 4) {
      const firstKey = stemCache.keys().next().value;
      if (firstKey !== state.deckA.key && firstKey !== state.deckB.key) stemCache.delete(firstKey);
      else break;
    }
    deck.info = entry.info;
    deck.readyStem = true;
    return entry;
  }

  /* --------------------------------------------------------------------------
   * 2. 一键自动对拍合成
   * -------------------------------------------------------------------------- */
  function currentTotalOffsetSec() {
    const beatSec = 60 / Math.max(40, (state.deckA.info && state.deckA.info.bpm) || 120);
    return state.baseAlignOffsetSec + state.nudgeBeats * beatSec + (state.nudgeMs / 1000) + state.dragDeltaSec;
  }

  async function buildMashup() {
    const rmxApi = getDesktopRemix();
    const singApi = getDesktopSing();
    if (!rmxApi || !singApi) {
      state.error = 'AI 对拍混音仅支持 LIZI 桌面端';
      renderAll();
      return;
    }
    if (!state.deckA.key || !state.deckB.key) {
      state.error = '请先分别选好「① 伴奏歌」和「② 人声歌」';
      renderAll();
      return;
    }

    stopPlayback();
    cancelRunningJob();
    const jobId = `rmx_${++jobSeq}_${Date.now()}`;
    activeJobId = jobId;
    state.running = true;
    state.error = '';
    state.info = '';
    state.lastExportPath = '';
    state.progressPct = 2;
    renderAll();

    try {
      const stemA = await ensureDeckStemAndAnalysis(state.deckA, '伴奏歌', jobId, 0, 42);
      if (!stemA || activeJobId !== jobId) return;
      const stemB = await ensureDeckStemAndAnalysis(state.deckB, '人声歌', jobId, 42, 42);
      if (!stemB || activeJobId !== jobId) return;

      state.phaseText = '正在计算最优对拍速度、调性与落拍点…';
      state.progressPct = 86;
      renderStatus();

      const alignInfo = await rmxApi.computeAlign({
        instInfo: {
          ...stemA.info,
          firstOnsetSec: stemA.info.vocalOnsetSec > 0.5 ? stemA.info.vocalOnsetSec : stemA.info.firstOnsetSec,
        },
        vocalInfo: {
          ...stemB.info,
          firstOnsetSec: stemB.info.vocalOnsetSec > 0.2 ? stemB.info.vocalOnsetSec : stemB.info.firstOnsetSec,
        },
      });
      if (activeJobId !== jobId) return;

      state.tempoRatio = state.autoTempo ? alignInfo.tempoRatio : 1.0;
      state.effectiveVocalBpm = alignInfo.effectiveVocalBpm;
      state.appliedKeyShift = state.autoKey ? alignInfo.suggestedKeyShift : state.manualKeyShift;
      state.baseAlignOffsetSec = state.autoTempo ? alignInfo.alignOffsetSec : 0;
      state.nudgeBeats = 0;
      state.nudgeMs = 0;
      state.dragDeltaSec = 0;

      state.phaseText = `正在将人声平滑对拍拉伸（${state.tempoRatio.toFixed(3)}×）…`;
      state.progressPct = 91;
      renderStatus();

      const instMonoRef = new Float32Array(stemA.totalSamples);
      for (let i = 0; i < stemA.totalSamples; i++) instMonoRef[i] = 0.5 * (stemA.instL[i] + stemA.instR[i]);

      const proc = await rmxApi.processVocal({
        vocal: stemB.vocalMono,
        instRef: instMonoRef,
        tempoRatio: state.tempoRatio,
        semitones: state.appliedKeyShift,
        highPassHz: state.highPassOn ? 95 : 0,
        reverbMix: state.reverbMix,
        sampleRate: SAMPLE_RATE,
      });
      if (activeJobId !== jobId) return;

      readyInstL = stemA.instL;
      readyInstR = stemA.instR;
      readyVocL = toFloat32(proc.vocalLeft).slice();
      readyVocR = toFloat32(proc.vocalRight).slice();
      state.mixDurationSec = readyInstL.length / SAMPLE_RATE;

      instWavePeaks = buildWavePeaks(readyInstL, 640);
      vocWavePeaks = buildWavePeaks(readyVocL, 640);
      buildPlayBuffers();

      state.mixReady = true;
      state.running = false;
      state.progressPct = 100;
      state.playPosSec = Math.max(0, Math.min(state.mixDurationSec - 2, currentTotalOffsetSec()));
      state.phaseText = `合体完成 · 点绿色波形跳转，或直接左右拖动红色人声卡鼓点`;
      renderAll();
      drawWaveform();
      startPlayback(state.playPosSec);
    } catch (err) {
      if (activeJobId === jobId) {
        state.error = (err && err.message) ? err.message : String(err);
        state.phaseText = '合体中断';
        state.running = false;
        renderAll();
      }
    }
  }

  function cancelRunningJob() {
    if (activeJobId) {
      const old = activeJobId;
      activeJobId = '';
      const singApi = getDesktopSing();
      if (singApi) singApi.cancelJob(old).catch(() => {});
    }
    state.running = false;
  }

  function buildWavePeaks(pcm, buckets) {
    const peaks = new Float32Array(buckets);
    const step = Math.max(1, Math.floor(pcm.length / buckets));
    for (let b = 0; b < buckets; b++) {
      let mx = 0;
      const start = b * step;
      const end = Math.min(pcm.length, start + step);
      for (let i = start; i < end; i += 4) {
        const a = Math.abs(pcm[i]);
        if (a > mx) mx = a;
      }
      peaks[b] = mx;
    }
    return peaks;
  }

  /* --------------------------------------------------------------------------
   * 3. 实时双轨 WebAudio 试听器
   * -------------------------------------------------------------------------- */
  function buildPlayBuffers() {
    if (!playCtx) playCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    if (readyInstL && readyInstR) {
      instBuf = playCtx.createBuffer(2, readyInstL.length, SAMPLE_RATE);
      instBuf.copyToChannel(readyInstL, 0);
      instBuf.copyToChannel(readyInstR, 1);
    }
    if (readyVocL && readyVocR) {
      vocBuf = playCtx.createBuffer(2, readyVocL.length, SAMPLE_RATE);
      vocBuf.copyToChannel(readyVocL, 0);
      vocBuf.copyToChannel(readyVocR, 1);
    }
  }

  function updateLiveGains() {
    if (!playCtx || !instGainNode || !vocGainNode) return;
    const now = playCtx.currentTime;
    const iTarget = state.soloMode === 'vocal' ? 0 : state.instGain;
    const vTarget = state.soloMode === 'inst' ? 0 : state.vocalGain;
    try {
      instGainNode.gain.setTargetAtTime(iTarget, now, 0.015);
      vocGainNode.gain.setTargetAtTime(vTarget, now, 0.015);
    } catch {
      instGainNode.gain.value = iTarget;
      vocGainNode.gain.value = vTarget;
    }
  }

  function stopPlayback() {
    if (state.playing && playCtx) {
      state.playPosSec = Math.max(0, Math.min(state.mixDurationSec, playStartOffsetSec + (playCtx.currentTime - playStartCtxTime)));
    }
    state.playing = false;
    try { if (instSrc) { instSrc.onended = null; instSrc.stop(); instSrc.disconnect(); } } catch {}
    try { if (vocSrc) { vocSrc.onended = null; vocSrc.stop(); vocSrc.disconnect(); } } catch {}
    instSrc = null;
    vocSrc = null;
    renderTransport();
  }

  async function startPlayback(fromSec) {
    if (!state.mixReady || !instBuf || !vocBuf) return;
    const P = getPlayer();
    if (P && P.audio && !P.audio.paused) {
      try { P.audio.pause(); } catch {}
    }
    stopPlayback();
    if (!playCtx) playCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    if (playCtx.state === 'suspended') await playCtx.resume();

    const startSec = Math.max(0, Math.min(state.mixDurationSec - 0.1, Number(fromSec) || 0));
    const offsetSec = currentTotalOffsetSec();

    instGainNode = playCtx.createGain();
    vocGainNode = playCtx.createGain();
    instGainNode.gain.value = state.soloMode === 'vocal' ? 0 : state.instGain;
    vocGainNode.gain.value = state.soloMode === 'inst' ? 0 : state.vocalGain;
    instGainNode.connect(playCtx.destination);
    vocGainNode.connect(playCtx.destination);

    const now = playCtx.currentTime + 0.025;
    playStartCtxTime = now;
    playStartOffsetSec = startSec;

    instSrc = playCtx.createBufferSource();
    instSrc.buffer = instBuf;
    instSrc.connect(instGainNode);
    instSrc.onended = () => {
      if (state.playing && playCtx && (playStartOffsetSec + (playCtx.currentTime - playStartCtxTime)) >= state.mixDurationSec - 0.15) {
        state.playing = false;
        state.playPosSec = 0;
        renderTransport();
      }
    };
    instSrc.start(now, startSec);

    vocSrc = playCtx.createBufferSource();
    vocSrc.buffer = vocBuf;
    vocSrc.connect(vocGainNode);
    const vocTimeAtStart = startSec - offsetSec;
    if (vocTimeAtStart >= 0) {
      if (vocTimeAtStart < vocBuf.duration) vocSrc.start(now, vocTimeAtStart);
    } else {
      vocSrc.start(now + (-vocTimeAtStart), 0);
    }

    state.playing = true;
    state.playPosSec = startSec;
    renderTransport();
  }

  function applyNudgeLive() {
    renderNudgeUI();
    drawWaveform();
    if (state.playing && playCtx) {
      const cur = playStartOffsetSec + (playCtx.currentTime - playStartCtxTime);
      startPlayback(cur);
    }
  }

  /* --------------------------------------------------------------------------
   * 4. 导出无损 WAV
   * -------------------------------------------------------------------------- */
  async function exportRemixWav() {
    const rmxApi = getDesktopRemix();
    if (!rmxApi || !readyInstL || !readyVocL) return;
    state.error = '';
    state.info = '正在合成无损混音 WAV…';
    renderStatus();

    const N = readyInstL.length;
    const outL = new Float32Array(N);
    const outR = new Float32Array(N);
    const iG = state.soloMode === 'vocal' ? 0 : state.instGain;
    const vG = state.soloMode === 'inst' ? 0 : state.vocalGain;
    const vocOffsetSamples = Math.round(currentTotalOffsetSec() * SAMPLE_RATE);
    const vLen = readyVocL.length;

    for (let i = 0; i < N; i++) {
      let l = readyInstL[i] * iG;
      let r = readyInstR[i] * iG;
      const vi = i - vocOffsetSamples;
      if (vi >= 0 && vi < vLen) {
        l += readyVocL[vi] * vG;
        r += readyVocR[vi] * vG;
      }
      if (l > 0.98) l = 0.98 + Math.tanh((l - 0.98) * 2) * 0.02;
      else if (l < -0.98) l = -0.98 + Math.tanh((l + 0.98) * 2) * 0.02;
      if (r > 0.98) r = 0.98 + Math.tanh((r - 0.98) * 2) * 0.02;
      else if (r < -0.98) r = -0.98 + Math.tanh((r + 0.98) * 2) * 0.02;
      outL[i] = l;
      outR[i] = r;
    }

    const defaultName = `Remix-${state.deckA.name}(伴奏)x${state.deckB.name}(人声).wav`;
    try {
      const res = await rmxApi.exportWav({ left: outL, right: outR, sampleRate: SAMPLE_RATE, defaultName });
      if (res && !res.canceled && res.ok) {
        state.lastExportPath = res.filePath;
        state.info = `导出成功：${res.filePath}`;
      } else {
        state.info = '';
      }
    } catch (err) {
      state.error = `导出失败：${err && err.message ? err.message : err}`;
    }
    renderStatus();
  }

  /* --------------------------------------------------------------------------
   * 5. 选歌助手
   * -------------------------------------------------------------------------- */
  function trackKeyOf(tr) {
    if (!tr) return '';
    const id = tr.id != null ? tr.id : (tr.mid != null ? tr.mid : tr.hash);
    return `${tr.source || 'netease'}:${id != null ? id : tr.name}`;
  }

  function assignQueueTrackToDeck(which, tr) {
    if (!tr) return;
    const deck = which === 'A' ? state.deckA : state.deckB;
    const k = trackKeyOf(tr);
    const cached = stemCache.get(k);
    deck.sourceType = 'queue';
    deck.key = k;
    deck.name = tr.name || tr.title || '未命名曲目';
    deck.artist = tr.artists || tr.artist || '';
    deck.cover = coverThumbUrl(tr.cover || tr.pic || tr.picUrl || '', tr.source || 'netease', 240);
    deck.track = tr;
    deck.localBuffer = null;
    deck.info = cached ? cached.info : null;
    deck.readyStem = !!cached;
    renderDecks();
    renderSearch();
  }

  async function pickLocalToDeck(which) {
    const rmxApi = getDesktopRemix();
    if (!rmxApi) return;
    try {
      const res = await rmxApi.pickAudio(which === 'A' ? '选择伴奏来源歌曲' : '选择人声来源歌曲');
      if (!res || res.canceled || !res.buffer) return;
      const deck = which === 'A' ? state.deckA : state.deckB;
      const k = `local:${res.filePath || res.name}:${res.sizeBytes}`;
      const cached = stemCache.get(k);
      deck.sourceType = 'local';
      deck.key = k;
      deck.name = res.name || '本地音频';
      deck.artist = '本地文件';
      deck.cover = '';
      deck.track = null;
      deck.localBuffer = res.buffer;
      deck.info = cached ? cached.info : null;
      deck.readyStem = !!cached;
      renderDecks();
    } catch (err) {
      state.error = `导入音频失败：${err && err.message ? err.message : err}`;
      renderStatus();
    }
  }

  function swapDecks() {
    const tmp = state.deckA;
    state.deckA = state.deckB;
    state.deckB = tmp;
    renderDecks();
  }

  /* --------------------------------------------------------------------------
   * 6. DOM 构建与渲染（Apple 白色轻拟态配方流）
   * -------------------------------------------------------------------------- */
  function thumbHtml(cover, fallbackIcon) {
    if (cover) return `<img src="${esc(cover)}" alt="">`;
    return fallbackIcon;
  }

  function ensureDOM() {
    if (rootEl) return rootEl;
    const el = document.createElement('section');
    el.id = 'lizi-remix';
    el.hidden = true;
    el.innerHTML = `
      <header class="rmx__head">
        <div class="rmx__brand">
          <div>
            <h2 class="rmx__title">
              <span>AI 对拍混音</span>
              <span class="rmx-pill" id="rmx-pill"><i></i><em id="rmx-pill-text">就绪</em></span>
            </h2>
            <div class="rmx__sub">伴奏 × 人声 · 自动对准拍速与调性</div>
          </div>
        </div>
        <div class="rmx__head-actions">
          <button type="button" class="rmx-btn" id="rmx-btn-swap-ab">对调 伴奏 ↔ 人声</button>
          <button type="button" class="rmx-btn" id="rmx-btn-export" disabled>导出 WAV</button>
          <button type="button" class="rmx-btn rmx-btn--icon" id="rmx-btn-close" title="关闭">✕</button>
        </div>
      </header>

      <div class="rmx__body">
        <aside class="rmx__side">
          <!-- 在线/本地搜歌卡：直接搜两首歌，一键填入伴奏或人声 -->
          <div class="rmx-card rmx-search-card" id="rmx-search-card">
            <div class="rmx-search-bar">
              <svg class="rmx-search-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>
              </svg>
              <input type="text" class="rmx-search-input" id="rmx-search-input" placeholder="搜歌名 / 歌手，一键设为伴奏或人声…" autocomplete="off" spellcheck="false">
              <button type="button" class="rmx-search-clear" id="rmx-search-clear" title="清空" hidden>✕</button>
              <button type="button" class="rmx-btn rmx-btn--sm rmx-btn--primary" id="rmx-search-go">搜索</button>
            </div>
            <div class="rmx-search-srcs" id="rmx-search-srcs">
              ${SEARCH_SOURCES.map((s) => `<button type="button" class="rmx-src-pill${s.id === state.searchSource ? ' is-on' : ''}" data-src="${s.id}">${s.label}</button>`).join('')}
            </div>
            <div class="rmx-search-head" id="rmx-search-head" hidden>
              <span class="rmx-hint" id="rmx-search-status"></span>
              <button type="button" class="rmx-search-toggle" id="rmx-search-toggle">收起</button>
            </div>
            <div class="rmx-search-results" id="rmx-search-results" hidden></div>
          </div>

          <!-- 伴奏卡 + 藏在左侧底下的斜出封面 -->
          <div class="rmx-deck-slot rmx-deck-slot--a">
            <div class="rmx-peek-cover" id="rmx-a-peek" title="伴奏歌曲封面">伴</div>
            <div class="rmx-card">
              <div class="rmx-row">
                <span class="rmx-role-tag rmx-role-tag--a">伴奏</span>
                <div style="display:flex;gap:5px;">
                  <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-a-search" title="搜索伴奏歌曲">搜歌</button>
                  <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-a-cur">当前歌</button>
                  <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-a-local">本地</button>
                </div>
              </div>
              <div style="min-width:0;">
                <div class="rmx-deck-name" id="rmx-a-name">请选择歌曲</div>
                <div class="rmx-deck-artist" id="rmx-a-artist">提供背景伴奏与基准拍速</div>
              </div>
              <select class="rmx-select" id="rmx-a-select"></select>
              <div class="rmx-deck-meta" id="rmx-a-meta">
                <span class="rmx-badge">合成时自动测算拍速与调性</span>
              </div>
            </div>
          </div>

          <!-- 人声卡 + 藏在左侧底下的斜出封面 -->
          <div class="rmx-deck-slot rmx-deck-slot--b">
            <div class="rmx-peek-cover" id="rmx-b-peek" title="人声歌曲封面">人</div>
            <div class="rmx-card">
              <div class="rmx-row">
                <span class="rmx-role-tag rmx-role-tag--b">人声</span>
                <div style="display:flex;gap:5px;">
                  <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-b-search" title="搜索人声歌曲">搜歌</button>
                  <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-b-cur">当前歌</button>
                  <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-b-local">本地</button>
                </div>
              </div>
              <div style="min-width:0;">
                <div class="rmx-deck-name" id="rmx-b-name">请选择歌曲</div>
                <div class="rmx-deck-artist" id="rmx-b-artist">提取人声并自动对齐拍速</div>
              </div>
              <select class="rmx-select" id="rmx-b-select"></select>
              <div class="rmx-deck-meta" id="rmx-b-meta">
                <span class="rmx-badge">合成时自动测算拍速与调性</span>
              </div>
            </div>
          </div>

          <!-- 普通按钮开关 + 方形滑块 -->
          <div class="rmx-card">
            <div class="rmx-opt-grid">
              <button type="button" class="rmx-opt-btn is-on" id="rmx-opt-tempo">自动对拍</button>
              <button type="button" class="rmx-opt-btn is-on" id="rmx-opt-key">自动对调</button>
              <button type="button" class="rmx-opt-btn is-on" id="rmx-opt-hpf">低频清理</button>
            </div>
            <div id="rmx-manual-key-wrap" hidden>
              <div class="rmx-row">
                <span class="rmx-hint">手动人声升降调</span>
                <span class="rmx-mono" id="rmx-key-val">0 半音</span>
              </div>
              <input type="range" class="rmx-range rmx-range--b" id="rmx-key-range" min="-6" max="6" step="1" value="0">
            </div>
            <div>
              <div class="rmx-row">
                <span class="rmx-hint">人声空间混响</span>
                <span class="rmx-mono" id="rmx-rev-val">14%</span>
              </div>
              <input type="range" class="rmx-range" id="rmx-rev-range" min="0" max="35" step="1" value="14">
            </div>
          </div>

          <button type="button" class="rmx-btn rmx-btn--primary rmx-btn--lg" id="rmx-btn-build">一键对拍合体 Remix</button>
        </aside>

        <main class="rmx__stage">
          <div class="rmx-hero">
            <div class="rmx-console-top">
              <div style="min-width:0;flex:1 1 240px;">
                <div class="rmx-deck-name" style="font-size:15.5px;" id="rmx-mix-title">选好伴奏与人声即可开始合体</div>
                <div class="rmx-hint" id="rmx-mix-sub">点上方伴奏区跳转进度 · 按住下方人声区左右拖动卡鼓点</div>
              </div>

              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <div class="rmx-seg" id="rmx-solo-chips">
                  <button type="button" class="rmx-chip" data-solo="inst">伴奏</button>
                  <button type="button" class="rmx-chip is-on" data-solo="mix">合体</button>
                  <button type="button" class="rmx-chip" data-solo="vocal">人声</button>
                </div>
                <button type="button" class="rmx-btn rmx-btn--primary" id="rmx-btn-play" disabled>▶ 试听</button>
              </div>
            </div>

            <div class="rmx-wave-wrap" id="rmx-wave-wrap">
              <canvas class="rmx-wave-canvas" id="rmx-wave-canvas"></canvas>
              <div class="rmx-wave-head" id="rmx-wave-head" style="left:0%"></div>
              <div class="rmx-wave-labels">
                <span class="rmx-wave-pill" style="color:#047857;">伴奏 · 点击跳转</span>
                <span class="rmx-wave-pill" style="color:#be123c;">人声 · 按住左右拖动挪拍</span>
              </div>
            </div>

            <div class="rmx-row rmx-mono">
              <span id="rmx-cur-time">0:00</span>
              <span id="rmx-offset-readout" style="color:var(--rmx-ink-3);">人声落拍位置：0.000s</span>
              <span id="rmx-dur-time">0:00</span>
            </div>

            <div class="rmx-nudge-bar">
              <div class="rmx-keys">
                <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-nudge-m4" disabled>退 1 小节</button>
                <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-nudge-m1" disabled>-1 拍</button>
                <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-nudge-reset" disabled>自动对齐</button>
                <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-nudge-p1" disabled>+1 拍</button>
                <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-nudge-p4" disabled>进 1 小节</button>
              </div>
              <div style="display:flex;align-items:center;gap:8px;min-width:200px;flex:1 1 200px;max-width:260px;">
                <span class="rmx-hint" style="white-space:nowrap;">微调</span>
                <input type="range" class="rmx-range" id="rmx-nudge-ms" min="-250" max="250" step="5" value="0" disabled>
                <span class="rmx-mono" id="rmx-nudge-ms-val" style="min-width:46px;text-align:right;">0ms</span>
              </div>
            </div>

            <div class="rmx-faders">
              <div>
                <div class="rmx-row">
                  <span class="rmx-hint" style="color:#047857;font-weight:600;">伴奏音量</span>
                  <span class="rmx-mono" id="rmx-igain-val">100%</span>
                </div>
                <input type="range" class="rmx-range rmx-range--a" id="rmx-igain" min="0" max="130" step="1" value="100">
              </div>
              <div>
                <div class="rmx-row">
                  <span class="rmx-hint" style="color:#be123c;font-weight:600;">人声音量</span>
                  <span class="rmx-mono" id="rmx-vgain-val">105%</span>
                </div>
                <input type="range" class="rmx-range rmx-range--b" id="rmx-vgain" min="0" max="160" step="1" value="105">
              </div>
            </div>
          </div>

          <div class="rmx-meter-bar">
            <div class="rmx-row">
              <span style="font-size:12.5px;font-weight:600;color:var(--rmx-ink);" id="rmx-phase-text">就绪</span>
              <span class="rmx-mono" id="rmx-prog-pct">0%</span>
            </div>
            <div class="rmx-prog-bar"><i id="rmx-prog-fill" style="width:0%"></i></div>

            <div class="rmx-metrics">
              <div class="rmx-metric-chip">
                <span>拍速对齐</span>
                <strong id="rmx-stat-bpm">—</strong>
              </div>
              <div class="rmx-metric-chip">
                <span>平滑拉伸</span>
                <strong id="rmx-stat-ratio">—</strong>
              </div>
              <div class="rmx-metric-chip">
                <span>调性匹配</span>
                <strong id="rmx-stat-key">—</strong>
              </div>
              <div class="rmx-metric-chip">
                <span>手动挪拍</span>
                <strong id="rmx-stat-nudge">自动 0 拍</strong>
              </div>
            </div>

            <div class="rmx-alert rmx-alert--err" id="rmx-err-box" hidden></div>
            <div class="rmx-alert rmx-alert--ok" id="rmx-info-box" hidden>
              <div class="rmx-row">
                <span id="rmx-info-text"></span>
                <button type="button" class="rmx-btn rmx-btn--sm" id="rmx-btn-open-folder" hidden>打开文件夹</button>
              </div>
            </div>
          </div>
        </main>
      </div>
    `;
    document.body.appendChild(el);
    rootEl = el;
    bindEvents(el);
    return el;
  }

  function bindEvents(el) {
    el.querySelector('#rmx-btn-close').addEventListener('click', () => close());
    el.querySelector('#rmx-btn-swap-ab').addEventListener('click', () => swapDecks());
    el.querySelector('#rmx-btn-export').addEventListener('click', () => exportRemixWav());
    el.querySelector('#rmx-btn-open-folder').addEventListener('click', () => {
      const api = getDesktopRemix();
      if (api && state.lastExportPath) api.openFolder(state.lastExportPath);
    });

    const pickCurrent = (which) => {
      const P = getPlayer();
      const q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : [];
      const cur = q[P && P.state ? P.state.index : -1];
      if (!cur) {
        state.error = '当前播放器没有正在播放的歌曲';
        renderStatus();
        return;
      }
      state.error = '';
      assignQueueTrackToDeck(which, cur);
    };
    el.querySelector('#rmx-a-cur').addEventListener('click', () => pickCurrent('A'));
    el.querySelector('#rmx-b-cur').addEventListener('click', () => pickCurrent('B'));
    el.querySelector('#rmx-a-local').addEventListener('click', () => pickLocalToDeck('A'));
    el.querySelector('#rmx-b-local').addEventListener('click', () => pickLocalToDeck('B'));

    /* 搜歌交互：点击 Deck 的「搜歌」聚焦顶部搜索框并标注当前目标槽位 */
    const sInput = el.querySelector('#rmx-search-input');
    const sClear = el.querySelector('#rmx-search-clear');
    const focusSearchFor = (which) => {
      state.searchTarget = which || '';
      state.searchCollapsed = false;
      sInput.placeholder = which === 'A'
        ? '搜索要用作「伴奏」的歌曲…'
        : (which === 'B' ? '搜索要用作「人声」的歌曲…' : '搜歌名 / 歌手，一键设为伴奏或人声…');
      const card = el.querySelector('#rmx-search-card');
      if (card && typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      renderSearch();
      sInput.focus();
      sInput.select();
    };
    el.querySelector('#rmx-a-search').addEventListener('click', () => focusSearchFor('A'));
    el.querySelector('#rmx-b-search').addEventListener('click', () => focusSearchFor('B'));

    sInput.addEventListener('input', () => {
      const q = sInput.value.trim();
      sClear.hidden = !sInput.value;
      clearTimeout(searchTimer);
      if (!q) {
        runSongSearch('');
        return;
      }
      searchTimer = setTimeout(() => runSongSearch(q), 380);
    });
    sInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runSongSearch(sInput.value);
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        if (sInput.value) {
          sInput.value = '';
          sClear.hidden = true;
          runSongSearch('');
        } else {
          sInput.blur();
        }
      }
    });
    el.querySelector('#rmx-search-go').addEventListener('click', () => runSongSearch(sInput.value));
    sClear.addEventListener('click', () => {
      sInput.value = '';
      sClear.hidden = true;
      state.searchTarget = '';
      sInput.placeholder = '搜歌名 / 歌手，一键设为伴奏或人声…';
      runSongSearch('');
      sInput.focus();
    });
    el.querySelector('#rmx-search-srcs').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-src]');
      if (!btn) return;
      state.searchSource = btn.dataset.src || 'netease';
      try { localStorage.setItem('lizi.searchSource', state.searchSource); } catch {}
      el.querySelectorAll('#rmx-search-srcs [data-src]').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.src === state.searchSource);
      });
      if (sInput.value.trim()) runSongSearch(sInput.value);
    });
    el.querySelector('#rmx-search-toggle').addEventListener('click', () => {
      state.searchCollapsed = !state.searchCollapsed;
      renderSearch();
    });
    el.querySelector('#rmx-search-results').addEventListener('click', (e) => {
      const pickBtn = e.target.closest('[data-pick-deck]');
      const row = e.target.closest('[data-sidx]');
      if (!row) return;
      const idx = Number(row.dataset.sidx);
      const tr = state.searchResults[idx];
      if (!tr) return;
      const which = pickBtn ? pickBtn.dataset.pickDeck : (state.searchTarget || (!state.deckA.key ? 'A' : 'B'));
      state.error = '';
      assignQueueTrackToDeck(which, tr);
      state.info = `已将《${tr.name}》填入「${which === 'A' ? '伴奏' : '人声'}」`;
      renderStatus();
    });

    const bindQueueSelect = (selId, which) => {
      el.querySelector(selId).addEventListener('change', (e) => {
        const idx = Number(e.target.value);
        const P = getPlayer();
        const q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : [];
        if (idx >= 0 && q[idx]) {
          state.error = '';
          assignQueueTrackToDeck(which, q[idx]);
        }
      });
    };
    bindQueueSelect('#rmx-a-select', 'A');
    bindQueueSelect('#rmx-b-select', 'B');

    el.querySelector('#rmx-opt-tempo').addEventListener('click', (e) => {
      state.autoTempo = !state.autoTempo;
      e.currentTarget.classList.toggle('is-on', state.autoTempo);
    });
    el.querySelector('#rmx-opt-key').addEventListener('click', (e) => {
      state.autoKey = !state.autoKey;
      e.currentTarget.classList.toggle('is-on', state.autoKey);
      el.querySelector('#rmx-manual-key-wrap').hidden = state.autoKey;
    });
    el.querySelector('#rmx-key-range').addEventListener('input', (e) => {
      state.manualKeyShift = Number(e.target.value) || 0;
      el.querySelector('#rmx-key-val').textContent = `${state.manualKeyShift > 0 ? '+' : ''}${state.manualKeyShift} 半音`;
    });
    el.querySelector('#rmx-opt-hpf').addEventListener('click', (e) => {
      state.highPassOn = !state.highPassOn;
      e.currentTarget.classList.toggle('is-on', state.highPassOn);
    });
    el.querySelector('#rmx-rev-range').addEventListener('input', (e) => {
      state.reverbMix = (Number(e.target.value) || 0) / 100;
      el.querySelector('#rmx-rev-val').textContent = `${Math.round(state.reverbMix * 100)}%`;
    });

    el.querySelector('#rmx-btn-build').addEventListener('click', () => {
      if (state.running) { cancelRunningJob(); renderAll(); }
      else buildMashup();
    });
    el.querySelector('#rmx-btn-play').addEventListener('click', () => {
      if (state.playing) stopPlayback();
      else startPlayback(state.playPosSec);
    });

    el.querySelectorAll('#rmx-solo-chips .rmx-chip').forEach((c) => {
      c.addEventListener('click', () => {
        state.soloMode = c.dataset.solo || 'mix';
        el.querySelectorAll('#rmx-solo-chips .rmx-chip').forEach((b) => {
          b.classList.toggle('is-on', b.dataset.solo === state.soloMode);
        });
        updateLiveGains();
      });
    });

    el.querySelector('#rmx-igain').addEventListener('input', (e) => {
      state.instGain = (Number(e.target.value) || 0) / 100;
      el.querySelector('#rmx-igain-val').textContent = `${Math.round(state.instGain * 100)}%`;
      updateLiveGains();
    });
    el.querySelector('#rmx-vgain').addEventListener('input', (e) => {
      state.vocalGain = (Number(e.target.value) || 0) / 100;
      el.querySelector('#rmx-vgain-val').textContent = `${Math.round(state.vocalGain * 100)}%`;
      updateLiveGains();
    });

    el.querySelector('#rmx-nudge-m4').addEventListener('click', () => { state.nudgeBeats -= 4; applyNudgeLive(); });
    el.querySelector('#rmx-nudge-m1').addEventListener('click', () => { state.nudgeBeats -= 1; applyNudgeLive(); });
    el.querySelector('#rmx-nudge-p1').addEventListener('click', () => { state.nudgeBeats += 1; applyNudgeLive(); });
    el.querySelector('#rmx-nudge-p4').addEventListener('click', () => { state.nudgeBeats += 4; applyNudgeLive(); });
    el.querySelector('#rmx-nudge-reset').addEventListener('click', () => {
      state.nudgeBeats = 0;
      state.nudgeMs = 0;
      state.dragDeltaSec = 0;
      applyNudgeLive();
    });
    el.querySelector('#rmx-nudge-ms').addEventListener('change', (e) => {
      state.nudgeMs = Number(e.target.value) || 0;
      applyNudgeLive();
    });
    el.querySelector('#rmx-nudge-ms').addEventListener('input', (e) => {
      state.nudgeMs = Number(e.target.value) || 0;
      el.querySelector('#rmx-nudge-ms-val').textContent = `${state.nudgeMs > 0 ? '+' : ''}${state.nudgeMs}ms`;
      drawWaveform();
    });

    /* 双轨波形屏交互：
       · 上半轨（伴奏）：点击或按住左右拖动进度条跳转
       · 下半轨（人声）：按住左右拖拽直接滑动人声落拍位置，松手即按新拍位同步试听！ */
    const waveWrap = el.querySelector('#rmx-wave-wrap');
    let dragMode = '';
    let dragStartX = 0;
    let movedPx = 0;
    let wasPlayingBeforeScrub = false;

    const clientXToSec = (clientX) => {
      const rect = waveWrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      return ratio * state.mixDurationSec;
    };

    waveWrap.addEventListener('pointermove', (e) => {
      if (!dragMode) {
        const rect = waveWrap.getBoundingClientRect();
        const isBottom = (e.clientY - rect.top) > rect.height * 0.5;
        waveWrap.style.cursor = (state.mixReady && isBottom) ? 'ew-resize' : 'pointer';
        return;
      }
      if (dragMode === 'seek' && state.mixDurationSec > 0) {
        state.playPosSec = clientXToSec(e.clientX);
        updatePlayheadDOM();
      } else if (dragMode === 'vocal' && state.mixDurationSec > 0) {
        const dx = e.clientX - dragStartX;
        movedPx = Math.max(movedPx, Math.abs(dx));
        const rect = waveWrap.getBoundingClientRect();
        state.dragDeltaSec = (dx / Math.max(1, rect.width)) * state.mixDurationSec;
        renderNudgeUI();
        drawWaveform();
      }
    });

    waveWrap.addEventListener('pointerdown', (e) => {
      if (!state.mixReady || state.mixDurationSec <= 0) return;
      const rect = waveWrap.getBoundingClientRect();
      const isBottom = (e.clientY - rect.top) > rect.height * 0.5;
      dragStartX = e.clientX;
      movedPx = 0;
      try { waveWrap.setPointerCapture(e.pointerId); } catch {}
      if (isBottom) {
        dragMode = 'vocal';
        state.dragDeltaSec = 0;
      } else {
        dragMode = 'seek';
        wasPlayingBeforeScrub = state.playing;
        if (state.playing) stopPlayback();
        state.playPosSec = clientXToSec(e.clientX);
        updatePlayheadDOM();
      }
    });

    const finishDrag = (e) => {
      if (!dragMode) return;
      const mode = dragMode;
      dragMode = '';
      try { waveWrap.releasePointerCapture(e.pointerId); } catch {}
      if (mode === 'seek') {
        const sec = clientXToSec(e.clientX);
        state.playPosSec = sec;
        updatePlayheadDOM();
        if (wasPlayingBeforeScrub) startPlayback(sec);
        return;
      }
      if (movedPx < 4) {
        state.dragDeltaSec = 0;
        const sec = clientXToSec(e.clientX);
        state.playPosSec = sec;
        if (state.playing) startPlayback(sec);
        else updatePlayheadDOM();
        return;
      }
      state.baseAlignOffsetSec = Math.round((state.baseAlignOffsetSec + state.dragDeltaSec) * 1000) / 1000;
      state.dragDeltaSec = 0;
      applyNudgeLive();
    };
    waveWrap.addEventListener('pointerup', finishDrag);
    waveWrap.addEventListener('pointercancel', finishDrag);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.open) {
        if (document.activeElement && document.activeElement.id === 'rmx-search-input') return;
        close();
      }
    });
  }

  function renderSearch() {
    if (!rootEl) return;
    const head = rootEl.querySelector('#rmx-search-head');
    const statusEl = rootEl.querySelector('#rmx-search-status');
    const toggleBtn = rootEl.querySelector('#rmx-search-toggle');
    const listEl = rootEl.querySelector('#rmx-search-results');
    const cardEl = rootEl.querySelector('#rmx-search-card');
    if (cardEl) {
      cardEl.dataset.target = state.searchTarget || '';
    }
    const hasQuery = !!state.searchQuery;
    if (!hasQuery && !state.searchLoading && !state.searchError && !state.searchResults.length) {
      head.hidden = true;
      listEl.hidden = true;
      listEl.innerHTML = '';
      return;
    }
    head.hidden = false;
    toggleBtn.textContent = state.searchCollapsed ? '展开' : '收起';
    const srcMeta = SEARCH_SOURCES.find((s) => s.id === state.searchSource);
    const srcName = srcMeta ? srcMeta.label : state.searchSource;
    if (state.searchLoading) {
      statusEl.textContent = `正在 ${srcName} 搜索「${state.searchQuery}」…`;
    } else if (state.searchError) {
      statusEl.textContent = state.searchError;
    } else if (!state.searchResults.length) {
      statusEl.textContent = `${srcName} 未找到「${state.searchQuery}」`;
    } else {
      const tip = state.searchTarget === 'A' ? ' · 点击行直接设为伴奏'
        : (state.searchTarget === 'B' ? ' · 点击行直接设为人声' : '');
      statusEl.textContent = `${srcName} 找到 ${state.searchResults.length} 首${tip}`;
    }

    if (state.searchCollapsed) {
      listEl.hidden = true;
      return;
    }
    listEl.hidden = false;
    if (state.searchLoading) {
      listEl.innerHTML = '<div class="rmx-search-empty">正在搜索歌曲…</div>';
      return;
    }
    if (state.searchError || !state.searchResults.length) {
      listEl.innerHTML = `<div class="rmx-search-empty">${esc(state.searchError || '换个关键词或切换上方音源试试')}</div>`;
      return;
    }
    listEl.innerHTML = state.searchResults.map((tr, idx) => {
      const k = trackKeyOf(tr);
      const isA = k && k === state.deckA.key;
      const isB = k && k === state.deckB.key;
      const thumb = coverThumbUrl(tr.cover, tr.source, 120);
      const subParts = [tr.artists, tr.album].filter(Boolean);
      const dur = tr.duration ? fmtTime(tr.duration > 10000 ? tr.duration / 1000 : tr.duration) : '';
      if (dur) subParts.push(dur);
      return `
        <div class="rmx-srow" data-sidx="${idx}">
          <span class="rmx-srow__art">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy">` : '♪'}</span>
          <span class="rmx-srow__meta">
            <b>${esc(tr.name)}</b>
            <em>${esc(subParts.join(' · ') || srcName)}</em>
          </span>
          <span class="rmx-srow__acts">
            <button type="button" class="rmx-spick rmx-spick--a${isA ? ' is-picked' : ''}" data-pick-deck="A" title="设为伴奏">${isA ? '✓ 伴奏' : '伴奏'}</button>
            <button type="button" class="rmx-spick rmx-spick--b${isB ? ' is-picked' : ''}" data-pick-deck="B" title="设为人声">${isB ? '✓ 人声' : '人声'}</button>
          </span>
        </div>
      `;
    }).join('');
  }

  function populateQueueSelects() {
    if (!rootEl) return;
    const P = getPlayer();
    const q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : [];
    const buildOptions = (selectedKey) => {
      const head = `<option value="-1">从播放列表换一首歌（共 ${q.length} 首）…</option>`;
      const rows = q.slice(0, 120).map((t, i) => {
        const k = trackKeyOf(t);
        const sel = k === selectedKey ? ' selected' : '';
        const artist = t.artists || t.artist ? ` - ${t.artists || t.artist}` : '';
        return `<option value="${i}"${sel}>${esc((t.name || t.title || '曲目') + artist)}</option>`;
      }).join('');
      return head + rows;
    };
    rootEl.querySelector('#rmx-a-select').innerHTML = buildOptions(state.deckA.key);
    rootEl.querySelector('#rmx-b-select').innerHTML = buildOptions(state.deckB.key);
  }

  function renderDecks() {
    if (!rootEl) return;
    populateQueueSelects();
    const paint = (prefix, deck, badgeCls, fallbackChar, emptyHint) => {
      rootEl.querySelector(`#rmx-${prefix}-peek`).innerHTML = thumbHtml(deck.cover, fallbackChar);
      rootEl.querySelector(`#rmx-${prefix}-name`).textContent = deck.name;
      rootEl.querySelector(`#rmx-${prefix}-artist`).textContent = deck.artist || emptyHint;
      const meta = rootEl.querySelector(`#rmx-${prefix}-meta`);
      if (deck.info) {
        meta.innerHTML = `
          <span class="rmx-badge ${badgeCls}">${deck.info.bpm} BPM</span>
          <span class="rmx-badge">${esc(deck.info.keyName)}</span>
          <span class="rmx-badge">${fmtTime(deck.info.durationSec)}</span>
          ${deck.readyStem ? '<span class="rmx-badge rmx-badge--a">已缓存</span>' : ''}
        `;
      } else {
        meta.innerHTML = `<span class="rmx-badge">${deck.key ? '已选好 · 点下方合体自动分析' : '尚未选歌'}</span>`;
      }
    };
    paint('a', state.deckA, 'rmx-badge--a', '伴', '提供背景伴奏与基准拍速');
    paint('b', state.deckB, 'rmx-badge--b', '人', '提取人声并自动对齐拍速');

    if (state.deckA.key && state.deckB.key) {
      rootEl.querySelector('#rmx-mix-title').textContent = `${state.deckA.name}（伴奏） × ${state.deckB.name}（人声）`;
    }
  }

  function renderNudgeUI() {
    if (!rootEl) return;
    const disabled = !state.mixReady;
    for (const id of ['#rmx-nudge-m4', '#rmx-nudge-m1', '#rmx-nudge-reset', '#rmx-nudge-p1', '#rmx-nudge-p4', '#rmx-nudge-ms']) {
      rootEl.querySelector(id).disabled = disabled;
    }
    rootEl.querySelector('#rmx-nudge-ms').value = String(state.nudgeMs);
    rootEl.querySelector('#rmx-nudge-ms-val').textContent = `${state.nudgeMs > 0 ? '+' : ''}${state.nudgeMs}ms`;
    const tot = currentTotalOffsetSec();
    rootEl.querySelector('#rmx-offset-readout').textContent = `人声落拍位置：${tot >= 0 ? '+' : ''}${tot.toFixed(3)}s`;
    const bSign = state.nudgeBeats > 0 ? '+' : '';
    const mSign = state.nudgeMs > 0 ? '+' : '';
    rootEl.querySelector('#rmx-stat-nudge').textContent = `${bSign}${state.nudgeBeats} 拍 / ${mSign}${state.nudgeMs}ms`;
  }

  function renderTransport() {
    if (!rootEl) return;
    const btn = rootEl.querySelector('#rmx-btn-play');
    btn.disabled = !state.mixReady;
    btn.textContent = state.playing ? '❚❚ 暂停' : '▶ 试听';
    rootEl.querySelector('#rmx-btn-export').disabled = !state.mixReady;
    rootEl.querySelector('#rmx-dur-time').textContent = fmtTime(state.mixDurationSec);
  }

  function renderStatus() {
    if (!rootEl) return;
    const pill = rootEl.querySelector('#rmx-pill');
    const pillText = rootEl.querySelector('#rmx-pill-text');
    pill.classList.remove('is-ok', 'is-busy', 'is-err');
    if (state.error) { pill.classList.add('is-err'); pillText.textContent = '异常'; }
    else if (state.running) { pill.classList.add('is-busy'); pillText.textContent = `合体中 ${state.progressPct}%`; }
    else if (state.mixReady) { pill.classList.add('is-ok'); pillText.textContent = '已对拍'; }
    else { pillText.textContent = '就绪'; }

    rootEl.querySelector('#rmx-btn-build').textContent = state.running
      ? '取消当前合体'
      : (state.mixReady ? '重新对拍合体 Remix' : '一键对拍合体 Remix');

    rootEl.querySelector('#rmx-phase-text').textContent = state.phaseText;
    rootEl.querySelector('#rmx-prog-pct').textContent = `${state.progressPct}%`;
    rootEl.querySelector('#rmx-prog-fill').style.width = `${Math.max(0, Math.min(100, state.progressPct))}%`;

    const aInfo = state.deckA.info;
    const bInfo = state.deckB.info;
    rootEl.querySelector('#rmx-stat-bpm').textContent = (aInfo && bInfo) ? `${bInfo.bpm} → ${aInfo.bpm}` : '—';
    rootEl.querySelector('#rmx-stat-ratio').textContent = state.mixReady ? `${state.tempoRatio.toFixed(3)}×` : '—';
    rootEl.querySelector('#rmx-stat-key').textContent = (aInfo && bInfo)
      ? `${bInfo.keyName}→${aInfo.keyName} (${state.appliedKeyShift >= 0 ? '+' : ''}${state.appliedKeyShift})`
      : '—';

    const errBox = rootEl.querySelector('#rmx-err-box');
    errBox.hidden = !state.error;
    errBox.textContent = state.error;

    const infoBox = rootEl.querySelector('#rmx-info-box');
    infoBox.hidden = !state.info;
    rootEl.querySelector('#rmx-info-text').textContent = state.info;
    rootEl.querySelector('#rmx-btn-open-folder').hidden = !state.lastExportPath;
  }

  function renderAll() {
    if (!rootEl) return;
    renderDecks();
    renderSearch();
    renderNudgeUI();
    renderTransport();
    renderStatus();
  }

  /* --------------------------------------------------------------------------
   * 7. 浅色陶瓷凹槽双轨波形绘制
   * -------------------------------------------------------------------------- */
  function drawWaveform() {
    if (!rootEl) return;
    const canvas = rootEl.querySelector('#rmx-wave-canvas');
    if (!canvas) return;
    const w = canvas.clientWidth | 0;
    const h = canvas.clientHeight | 0;
    if (w <= 0 || h <= 0) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    const midY = h * 0.5;
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.08)';
    ctx.beginPath(); ctx.moveTo(0, midY); ctx.lineTo(w, midY); ctx.stroke();

    if (!state.mixReady || state.mixDurationSec <= 0) return;

    // 节拍网格竖线（小节线更清晰）
    const aInfo = state.deckA.info;
    if (aInfo && aInfo.bpm > 40) {
      const beatSec = 60 / aInfo.bpm;
      let beatIdx = 0;
      for (let t = aInfo.beatOffsetSec || 0; t < state.mixDurationSec; t += beatSec) {
        const x = (t / state.mixDurationSec) * w;
        const isBar = (beatIdx % 4) === 0;
        ctx.strokeStyle = isBar ? 'rgba(15, 23, 42, 0.14)' : 'rgba(15, 23, 42, 0.045)';
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
        beatIdx++;
      }
    }

    // 上半轨：Deck A 伴奏（翡翠绿）
    if (instWavePeaks) {
      ctx.fillStyle = 'rgba(16, 185, 129, 0.78)';
      const n = instWavePeaks.length;
      const bw = w / n;
      for (let i = 0; i < n; i++) {
        const amp = Math.min(1, instWavePeaks[i] * 1.15) * (midY * 0.68);
        ctx.fillRect(i * bw, midY * 0.52 - amp * 0.5, Math.max(1, bw - 0.35), Math.max(1.5, amp));
      }
    }

    // 下半轨：Deck B 对拍人声（Apple 玫瑰红，拖拽/挪拍实时滑动）
    if (vocWavePeaks && readyVocL) {
      const vocDur = readyVocL.length / SAMPLE_RATE;
      const offSec = currentTotalOffsetSec();
      ctx.fillStyle = 'rgba(250, 45, 72, 0.82)';
      const n = vocWavePeaks.length;
      for (let i = 0; i < n; i++) {
        const tSec = offSec + (i / n) * vocDur;
        if (tSec < 0 || tSec > state.mixDurationSec) continue;
        const x = (tSec / state.mixDurationSec) * w;
        const bw = Math.max(1, (vocDur / n / state.mixDurationSec) * w);
        const amp = Math.min(1, vocWavePeaks[i] * 1.25) * (midY * 0.68);
        ctx.fillRect(x, midY + midY * 0.48 - amp * 0.5, bw, Math.max(1.5, amp));
      }
    }
  }

  function updatePlayheadDOM() {
    if (!rootEl) return;
    let cur = state.playPosSec;
    if (state.playing && playCtx) {
      cur = Math.max(0, Math.min(state.mixDurationSec, playStartOffsetSec + (playCtx.currentTime - playStartCtxTime)));
      state.playPosSec = cur;
    }
    const pct = state.mixDurationSec > 0 ? Math.max(0, Math.min(100, (cur / state.mixDurationSec) * 100)) : 0;
    const head = rootEl.querySelector('#rmx-wave-head');
    if (head) head.style.left = `${pct}%`;
    const curEl = rootEl.querySelector('#rmx-cur-time');
    if (curEl) curEl.textContent = fmtTime(cur);
  }

  function rafLoop() {
    if (!state.open) { rafId = 0; return; }
    updatePlayheadDOM();
    rafId = requestAnimationFrame(rafLoop);
  }

  function open() {
    ensureDOM();
    const P = getPlayer();
    const q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : [];
    const curIdx = P && P.state ? P.state.index : -1;
    if (!state.deckA.key && curIdx >= 0 && q[curIdx]) assignQueueTrackToDeck('A', q[curIdx]);
    if (!state.deckB.key && q.length >= 2) {
      const nextIdx = (curIdx + 1) % q.length;
      if (q[nextIdx] && nextIdx !== curIdx) assignQueueTrackToDeck('B', q[nextIdx]);
    }

    state.open = true;
    rootEl.hidden = false;
    document.body.classList.add('is-remix-open');
    renderAll();
    requestAnimationFrame(() => drawWaveform());
    if (!rafId) rafId = requestAnimationFrame(rafLoop);
  }

  function close() {
    if (!rootEl) return;
    stopPlayback();
    state.open = false;
    rootEl.hidden = true;
    document.body.classList.remove('is-remix-open');
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  return { open, close, isOpen: () => state.open };
})();
