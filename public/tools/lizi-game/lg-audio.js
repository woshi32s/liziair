(function (NS) {
  'use strict';

  const { STORAGE_OFFSET_KEY, STORAGE_SFX_KEY, STORAGE_VOL_KEY } = NS.CONST;
  const { P5, SOURCE_LABELS } = NS.palette;

  /* ------------------------------------------------------------------ *
   * Host Module Safe Accessors
   * ------------------------------------------------------------------ */
  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }
  function getAPI() {
    try { return (typeof API !== 'undefined' && API) || window.API || null; }
    catch { return window.API || null; }
  }
  function getAudioEngine() {
    try { return window.LIZI_GAME_AUDIO || null; }
    catch { return null; }
  }

  /* ------------------------------------------------------------------ *
   * Math & Utility Helpers
   * ------------------------------------------------------------------ */
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const rand = (lo, hi) => lo + Math.random() * (hi - lo);

  function lerpAngle(a, b, t) {
    let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
    if (diff < -Math.PI) diff += Math.PI * 2;
    return a + diff * t;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function trackKey(t) {
    if (!t || typeof t !== 'object') return '';
    const id = t.id != null ? t.id : (t.mid != null ? t.mid : t.hash);
    if (id == null || id === '') return '';
    return `${t.source || 'netease'}:${id}`;
  }

  function normalizeArtists(a) {
    if (!a) return '未知歌手';
    if (typeof a === 'string') return a;
    if (Array.isArray(a)) {
      return a.map((x) => (typeof x === 'string' ? x : (x && x.name) || '')).filter(Boolean).join(' / ') || '未知歌手';
    }
    return String(a);
  }

  function trackDurationSec(t) {
    const d = Number(t && t.duration);
    if (!Number.isFinite(d) || d <= 0) return 0;
    return d > 1200 ? d / 1000 : d;
  }

  function coverUrlOf(u, size = 200) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (/^(data:|blob:|\/)/i.test(s)) return s;
    const A = getAPI();
    return (A && typeof A.img === 'function') ? A.img(s, size) : s;
  }

  function findLyricIndex(lines, t) {
    if (!Array.isArray(lines) || !lines.length) return -1;
    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].t <= t + 0.05) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /* ------------------------------------------------------------------ *
   * Persistent User Preferences
   * ------------------------------------------------------------------ */
  function readSavedOffset() {
    try {
      const v = Number(localStorage.getItem(STORAGE_OFFSET_KEY));
      if (Number.isFinite(v)) return clamp(Math.round(v / 10) * 10, -120, 120);
    } catch { /* ignore */ }
    return 0;
  }

  function writeSavedOffset(ms) {
    try { localStorage.setItem(STORAGE_OFFSET_KEY, String(ms)); } catch { /* ignore */ }
  }

  function readSavedBool(key, defVal) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === '0' || raw === 'false') return false;
      if (raw === '1' || raw === 'true') return true;
    } catch { /* ignore */ }
    return defVal;
  }

  function readSavedVol() {
    try {
      const v = Number(localStorage.getItem(STORAGE_VOL_KEY));
      if (Number.isFinite(v)) return clamp(v, 0, 1);
    } catch { /* ignore */ }
    return 0.82;
  }

  /* ------------------------------------------------------------------ *
   * Module & Track State
   * ------------------------------------------------------------------ */
  const chartCache = new Map();

  const state = {
    open: false,
    phase: 'lobby', // 'lobby' | 'analyzing' | 'countdown' | 'playing' | 'paused' | 'result'
    threeReady: false,
    threeError: '',

    sourceTab: 'queue',
    searchPlat: 'netease',
    searchQuery: '',
    searchTracks: [],
    searchLoading: false,
    searchError: '',
    localTracks: [],
    localQuery: '',
    localLoaded: false,

    track: null,
    audioUrl: '',
    clipStartMs: 0,
    lines: [],
    duration: 180,
    resolving: false,
    resolveError: '',
    resolveSeq: 0,

    mode: 'chill', // 'chill' | 'hardcore'
    speed: 1,      // 0.5 | 1 | 2
    sfxEnabled: readSavedBool(STORAGE_SFX_KEY, true),
    sfxVolume: readSavedVol(),
    offsetMs: readSavedOffset(),
    showTouchPad: false,

    rawChart: null,
    chart: null,
    analyzeAbort: null,
    analyzeProgress: 0,
    analyzeMsg: '',
  };

  /* ------------------------------------------------------------------ *
   * Audio Pipeline (Isolated WebAudio + Hybrid PLL Clock + Combat SFX)
   * ------------------------------------------------------------------ */
  const sound = {
    audio: null,
    ctx: null,
    srcNode: null,
    analyser: null,
    gainNode: null,
    freqBuf: null,
    baseSfx: null,
    sfx: null,
    graphBroken: false,
    anchorAudioT: 0,
    anchorPerfT: 0,
    lastRawAudioT: -1,
    smoothedT: 0,
  };

  function createNoopBaseSfx() {
    const noop = () => {};
    return {
      setVolume: noop,
      setEnabled: noop,
      playMove: noop,
      playSlash: noop,
      playArmorBreak: noop,
      playKill: noop,
      playFeverUp: noop,
      playMiss: noop,
      playCountdown: noop,
    };
  }

  /**
   * Combat SFX adapter wrapping chart-analyzer.js createSfx()
   * Guarantees every chart-analyzer method matches and adds crisp P5 beat-'em-up
   * punch / parry / dodge / finisher layering with safe fallbacks.
   */
  function createCombatSfx(baseSfx, audioCtx) {
    const base = baseSfx || createNoopBaseSfx();
    let vol = state.sfxVolume;
    let on = state.sfxEnabled;

    function quickTone(type, f0, f1, dur, gainPeak, delay = 0) {
      if (!on || vol <= 0.001 || !audioCtx) return;
      try {
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        const now = audioCtx.currentTime + delay;
        const osc = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(Math.max(24, f0), now);
        if (f1 && f1 !== f0) {
          osc.frequency.exponentialRampToValueAtTime(Math.max(24, f1), now + dur);
        }
        g.gain.setValueAtTime(0.0001, now);
        g.gain.linearRampToValueAtTime(gainPeak * vol, now + 0.003);
        g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
        osc.connect(g);
        g.connect(audioCtx.destination);
        osc.start(now);
        osc.stop(now + dur + 0.01);
      } catch { /* ignore */ }
    }

    return {
      setVolume(v) {
        vol = clamp(Number(v) || 0, 0, 1);
        if (typeof base.setVolume === 'function') base.setVolume(vol);
      },
      setEnabled(flag) {
        on = !!flag;
        if (typeof base.setEnabled === 'function') base.setEnabled(on);
      },
      playPunch(comboStep, isPerfect) {
        if (typeof base.playPunch === 'function') {
          base.playPunch(comboStep, isPerfect);
          return;
        }
        const step = clamp(Number(comboStep) || 1, 1, 4);
        if (typeof base.playSlash === 'function') {
          base.playSlash(!!isPerfect, NS.game.combo + step * 2);
        }
        // Crisp punch low-mid transient thump
        quickTone('triangle', 175 + step * 18, 52, 0.075, step >= 4 ? 0.34 : 0.24);
        if (step >= 3) {
          quickTone('sawtooth', 320 + step * 40, 110, 0.06, 0.12);
        }
      },
      playParry() {
        if (typeof base.playParry === 'function') {
          base.playParry();
          return;
        }
        if (typeof base.playArmorBreak === 'function') base.playArmorBreak();
        // Sharp metallic P5 parry ring
        quickTone('triangle', 1480, 2220, 0.14, 0.22);
        quickTone('sine', 2960, 2640, 0.18, 0.14, 0.01);
        quickTone('sine', 160, 48, 0.11, 0.32);
      },
      playDodge() {
        if (typeof base.playDodge === 'function') {
          base.playDodge();
          return;
        }
        if (typeof base.playMove === 'function') base.playMove(true);
        quickTone('sine', 640, 1320, 0.09, 0.16);
      },
      playFinisher() {
        if (typeof base.playFinisher === 'function') {
          base.playFinisher();
          return;
        }
        if (typeof base.playFeverUp === 'function') base.playFeverUp();
        if (typeof base.playKill === 'function') base.playKill(true);
        quickTone('sawtooth', 220, 44, 0.24, 0.28);
        quickTone('triangle', 880, 1760, 0.18, 0.18, 0.03);
      },
      playKill(isFever) {
        if (typeof base.playKill === 'function') base.playKill(!!isFever);
      },
      playFeverUp() {
        if (typeof base.playFeverUp === 'function') base.playFeverUp();
      },
      playMiss() {
        if (typeof base.playMiss === 'function') base.playMiss();
      },
      playCountdown(isGo) {
        if (typeof base.playCountdown === 'function') base.playCountdown(!!isGo);
      },
    };
  }

  function ensureAudioReady() {
    if (!sound.audio) {
      const a = document.createElement('audio');
      a.crossOrigin = 'anonymous';
      a.preload = 'auto';
      a.addEventListener('ended', onAudioEnded);
      sound.audio = a;
    }

    if (!sound.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try { sound.ctx = new AC(); } catch { sound.ctx = null; }
      }
    }

    if (sound.ctx && sound.ctx.state === 'suspended') {
      try { sound.ctx.resume(); } catch { /* ignore */ }
    }

    if (sound.ctx && !sound.srcNode && !sound.graphBroken) {
      try {
        sound.srcNode = sound.ctx.createMediaElementSource(sound.audio);
        sound.analyser = sound.ctx.createAnalyser();
        sound.analyser.fftSize = 256;
        sound.analyser.smoothingTimeConstant = 0.72;
        sound.gainNode = sound.ctx.createGain();
        sound.gainNode.gain.value = 0.94;
        sound.srcNode.connect(sound.analyser);
        sound.analyser.connect(sound.gainNode);
        sound.gainNode.connect(sound.ctx.destination);
        sound.freqBuf = new Uint8Array(sound.analyser.frequencyBinCount);
      } catch {
        sound.graphBroken = true;
      }
    }

    if (sound.ctx && !sound.sfx) {
      const eng = getAudioEngine();
      if (eng && typeof eng.createSfx === 'function') {
        try { sound.baseSfx = eng.createSfx(sound.ctx); }
        catch { sound.baseSfx = createNoopBaseSfx(); }
      } else {
        sound.baseSfx = createNoopBaseSfx();
      }
      sound.sfx = createCombatSfx(sound.baseSfx, sound.ctx);
    }

    syncSfxSettings();
    return sound.audio;
  }

  function syncSfxSettings() {
    if (!sound.sfx) return;
    try {
      sound.sfx.setEnabled(!!state.sfxEnabled);
      sound.sfx.setVolume(clamp(state.sfxVolume, 0, 1));
    } catch { /* ignore */ }
  }

  function getSfx() {
    if (!sound.sfx) {
      sound.sfx = createCombatSfx(sound.baseSfx || createNoopBaseSfx(), sound.ctx);
    }
    return sound.sfx;
  }

  function pauseMainPlayer() {
    const P = getPlayer();
    if (!P) return;
    try {
      if (P.audio && !P.audio.paused) P.audio.pause();
    } catch { /* ignore */ }
  }

  function resetClockAnchor(audioTime) {
    const nowS = performance.now() / 1000;
    sound.anchorAudioT = audioTime;
    sound.anchorPerfT = nowS;
    sound.lastRawAudioT = audioTime;
    sound.smoothedT = audioTime;
  }

  function getSyncedSongTime() {
    const a = sound.audio;
    if (!a) return 0;
    const raw = a.currentTime || 0;
    const nowS = performance.now() / 1000;
    if (a.paused) {
      sound.smoothedT = raw;
      return raw + state.offsetMs / 1000;
    }

    const rate = a.playbackRate || 1;
    let pred = sound.anchorAudioT + (nowS - sound.anchorPerfT) * rate;
    if (raw !== sound.lastRawAudioT) {
      sound.lastRawAudioT = raw;
      const diff = raw - pred;
      if (Math.abs(diff) > 0.055) {
        sound.anchorAudioT = raw;
        sound.anchorPerfT = nowS;
        pred = raw;
      } else {
        sound.anchorAudioT += diff * 0.25;
        pred = sound.anchorAudioT + (nowS - sound.anchorPerfT) * rate;
      }
    } else if (Math.abs(raw - pred) > 0.14) {
      sound.anchorAudioT = raw;
      sound.anchorPerfT = nowS;
      pred = raw;
    }

    sound.smoothedT = Math.max(0, pred);
    return sound.smoothedT + state.offsetMs / 1000;
  }

  function readSpectrumBass() {
    if (sound.analyser && sound.freqBuf && state.phase === 'playing') {
      sound.analyser.getByteFrequencyData(sound.freqBuf);
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += sound.freqBuf[i];
      return sum / (8 * 255);
    }
    return 0;
  }

  /* ------------------------------------------------------------------ *
   * Track Resolution (Audio URL / Lyrics / Duration / Online Search / Local)
   * ------------------------------------------------------------------ */
  function probeAudioDuration(url) {
    return new Promise((resolve) => {
      if (!url) { resolve(0); return; }
      const a = document.createElement('audio');
      a.preload = 'metadata';
      a.crossOrigin = 'anonymous';
      let done = false;
      const timer = setTimeout(() => fin(0), 6000);
      function fin(v) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { a.removeAttribute('src'); a.load(); } catch { /* ignore */ }
        resolve(Number.isFinite(v) && v > 0 ? v : 0);
      }
      a.addEventListener('loadedmetadata', () => fin(a.duration));
      a.addEventListener('error', () => fin(0));
      a.src = url;
    });
  }

  async function fetchTrackAudioUrl(track) {
    const A = getAPI();
    const src = (track && track.source) || 'netease';

    if (src === 'local') {
      const L = window.LIZI_LOCAL;
      if (!L || typeof L.urlOf !== 'function') {
        return { url: '', clipStartMs: 0, error: '本地音乐模块不可用' };
      }
      try {
        const u = await L.urlOf(track.id);
        if (u) return { url: u, clipStartMs: 0, error: '' };
        return { url: '', clipStartMs: 0, error: '本地音频文件不存在或权限已失效' };
      } catch {
        return { url: '', clipStartMs: 0, error: '读取本地音频失败' };
      }
    }

    if (!A) return { url: '', clipStartMs: 0, error: 'API 模块未就绪' };

    try {
      if (src === 'qq') {
        const d = await A.qqSongUrl(track.mid || track.id);
        if (d && d.url) return { url: A.qqAudio(d.url), clipStartMs: 0, error: '' };
        return { url: '', clipStartMs: 0, error: (d && (d.error || d.message)) || 'QQ 音乐暂无可用直链' };
      }
      if (src === 'netease') {
        const d = await A.songUrl(track.id);
        const item = (d && Array.isArray(d.data)) ? d.data[0] : null;
        if (item && item.url) return { url: A.neteaseAudio(item.url), clipStartMs: 0, error: '' };
        const msg = (item && (item.code === -110 || item.reason === 'vip'))
          ? '该曲目需要网易云登录或 VIP 权限'
          : '暂无可用播放直链';
        return { url: '', clipStartMs: 0, error: msg };
      }
      const d = await A.srcSongUrl(track);
      if (d && d.url) {
        const finalUrl = (src === 'custom' && d.proxy === false) ? d.url : A.srcAudio(src, d.url);
        return { url: finalUrl, clipStartMs: Number(d.clipStartMs) || 0, error: '' };
      }
      return { url: '', clipStartMs: 0, error: (d && (d.error || d.message || d.reason)) || `${SOURCE_LABELS[src] || src} 暂无可用直链` };
    } catch (e) {
      return { url: '', clipStartMs: 0, error: (e && e.message) ? `直链请求失败：${e.message}` : '直链请求失败' };
    }
  }

  function enrichLyricLines(rawLines) {
    const arr = Array.isArray(rawLines) ? rawLines : [];
    return arr.map((l, i) => {
      const next = arr[i + 1];
      const dur = (Number.isFinite(l.dur) && l.dur > 0)
        ? l.dur
        : (next ? Math.max(0.4, next.t - l.t) : 6);
      return {
        t: Number(l.t) || 0,
        dur,
        text: String(l.text || ''),
        tr: String(l.tr || ''),
      };
    });
  }

  async function fetchTrackLyrics(track) {
    const P = getPlayer();
    const A = getAPI();
    const src = (track && track.source) || 'netease';
    let raw = null;
    try {
      if (src === 'local') {
        const L = window.LIZI_LOCAL;
        if (L && typeof L.lyricOf === 'function') {
          const d = await L.lyricOf(track.id);
          if (d && d.text) raw = d.format === 'yrc' ? { yrc: d.text } : { lyric: d.text };
        }
      } else if (A) {
        if (src === 'qq') raw = await A.qqLyric(track.mid || track.id);
        else if (src === 'netease') raw = await A.lyric(track.id);
        else raw = await A.srcLyric(track);
      }
    } catch {
      raw = null;
    }

    if (!raw || !P || typeof P.parseLyrics !== 'function') return [];
    try {
      const parsed = P.parseLyrics(raw) || { lines: [] };
      return enrichLyricLines(parsed.lines || []);
    } catch {
      return [];
    }
  }

  async function selectTrack(rawTrack) {
    if (!rawTrack) return;
    const seq = ++state.resolveSeq;
    const track = {
      ...rawTrack,
      source: rawTrack.source || 'netease',
      name: rawTrack.name || '未命名歌曲',
      artists: normalizeArtists(rawTrack.artists || rawTrack.artist || rawTrack.singer),
      album: rawTrack.album || '',
      cover: rawTrack.cover || '',
    };

    state.track = track;
    state.audioUrl = '';
    state.clipStartMs = 0;
    state.lines = [];
    state.resolving = true;
    state.resolveError = '';

    const P = getPlayer();
    const curMain = (P && P.state && Array.isArray(P.state.queue) && P.state.index >= 0)
      ? P.state.queue[P.state.index]
      : null;
    const isSameAsMain = !!(curMain && trackKey(curMain) === trackKey(track));

    let initDur = 0;
    if (isSameAsMain && P.audio && Number.isFinite(P.audio.duration) && P.audio.duration > 0) {
      initDur = P.audio.duration;
    } else {
      initDur = trackDurationSec(track);
    }
    state.duration = initDur > 5 ? initDur : 180;

    renderLobbyTrackCard();
    renderTrackListActive();
    updateStartButton();

    const urlTask = (async () => {
      if (isSameAsMain && P.audio && P.audio.src && P.audio.readyState >= 1) {
        return { url: P.audio.src, clipStartMs: Number(P.state.clipStartMs) || 0, error: '' };
      }
      return fetchTrackAudioUrl(track);
    })();

    const lyricTask = (async () => {
      if (isSameAsMain && Array.isArray(P.state.lyric) && P.state.lyric.length) {
        return enrichLyricLines(P.state.lyric);
      }
      return fetchTrackLyrics(track);
    })();

    const colorTask = (async () => {
      const cu = coverUrlOf(track.cover, 200);
      if (cu && P && typeof P.extractColors === 'function') {
        try {
          const cols = await P.extractColors(cu);
          if (Array.isArray(cols) && cols.length) return cols;
        } catch { /* ignore */ }
      }
      return null;
    })();

    const [urlRes, lyricLines, coverCols] = await Promise.all([urlTask, lyricTask, colorTask]);
    if (seq !== state.resolveSeq) return;

    if (NS.palette) {
      if (coverCols && typeof NS.palette.applyTrackColors === 'function') {
        NS.palette.applyTrackColors(coverCols);
      } else if (typeof NS.palette.resetTrackColors === 'function') {
        NS.palette.resetTrackColors();
      }
    }

    state.audioUrl = urlRes.url || '';
    state.clipStartMs = urlRes.clipStartMs || 0;
    state.resolveError = urlRes.error || '';
    state.lines = lyricLines || [];

    let trueDur = 0;
    if (isSameAsMain && P.audio && Number.isFinite(P.audio.duration) && P.audio.duration > 0) {
      trueDur = P.audio.duration;
    } else if (state.audioUrl) {
      trueDur = await probeAudioDuration(state.audioUrl);
      if (seq !== state.resolveSeq) return;
    }
    if (!trueDur) trueDur = trackDurationSec(track);
    state.duration = Math.max(15, trueDur || 180);
    state.resolving = false;

    renderLobbyTrackCard();
    updateStartButton();
  }

  async function runOnlineSearch() {
    const q = String(state.searchQuery || '').trim();
    if (!q) return;
    const A = getAPI();
    if (!A) {
      state.searchError = 'API 模块未就绪';
      renderTrackList();
      return;
    }
    state.searchLoading = true;
    state.searchError = '';
    renderTrackList();

    const plat = state.searchPlat;
    try {
      let res;
      if (plat === 'netease') res = await A.search(q, 24);
      else if (plat === 'qq') res = await A.qqSearch(q, 24);
      else res = await A.srcSearch(plat, q, 24);

      if (plat !== 'netease' && res && res.code && res.code !== 200) {
        state.searchTracks = [];
        state.searchError = res.error || res.message || `${SOURCE_LABELS[plat] || plat}搜索失败`;
      } else {
        const raw = (res && Array.isArray(res.tracks)) ? res.tracks : [];
        state.searchTracks = raw.map((t) => ({
          ...t,
          source: t.source || plat,
          artists: normalizeArtists(t.artists || t.artist || t.singer),
        }));
        if (!state.searchTracks.length) state.searchError = `没有搜到「${q}」`;
      }
    } catch (e) {
      state.searchTracks = [];
      state.searchError = (e && e.message) ? `搜索失败：${e.message}` : '搜索请求失败';
    } finally {
      state.searchLoading = false;
      renderTrackList();
    }
  }

  async function loadLocalTracks() {
    const L = window.LIZI_LOCAL;
    if (!L || typeof L.list !== 'function') {
      state.localTracks = [];
      state.localLoaded = true;
      renderTrackList();
      return;
    }
    try {
      const rows = await L.list();
      state.localTracks = (rows || []).map((t) => ({
        ...t,
        source: 'local',
        artists: normalizeArtists(t.artists),
      }));
    } catch {
      state.localTracks = [];
    }
    state.localLoaded = true;
    renderTrackList();
  }

  /* ------------------------------------------------------------------ *
   * Chart Fallback & Multiplier
   * ------------------------------------------------------------------ */
  function buildFallbackChart(durationSec, bpm = 120) {
    const dur = Math.max(20, Number(durationSec) || 180);
    const beatInterval = 60 / bpm;
    const beats = [];
    let idx = 0;
    for (let t = 0.25; t < dur - 0.1; t += beatInterval) {
      const ratio = t / dur;
      const isFever = (ratio > 0.28 && ratio < 0.48) || (ratio > 0.64 && ratio < 0.86);
      const isDownbeat = (idx % 4) === 0;
      beats.push({
        index: idx,
        time: t,
        energy: isFever ? 0.84 : (ratio < 0.12 ? 0.35 : 0.60),
        kick: isDownbeat ? 0.9 : 0.55,
        isDownbeat,
        isStrong: isDownbeat || (idx % 2 === 0),
        isFever,
      });
      idx++;
    }
    return { analyzed: false, bpm, beatInterval, beatOffset: 0.25, duration: dur, beats };
  }

  function applyChartMultiplier(rawChart, mult) {
    const eng = getAudioEngine();
    if (eng && typeof eng.rescaleChart === 'function') {
      try {
        const res = eng.rescaleChart(rawChart, mult);
        if (res && Array.isArray(res.beats) && res.beats.length) return res;
      } catch { /* fallback */ }
    }
    if (!rawChart || mult === 1) return rawChart;
    const baseBeats = rawChart.beats || [];
    const beats = [];
    if (mult === 0.5) {
      for (let i = 0; i < baseBeats.length; i += 2) {
        beats.push({ ...baseBeats[i], index: beats.length });
      }
      return { ...rawChart, bpm: rawChart.bpm * 0.5, beatInterval: rawChart.beatInterval * 2, beats };
    }
    if (mult === 2) {
      for (let i = 0; i < baseBeats.length; i++) {
        const b = baseBeats[i];
        beats.push({ ...b, index: beats.length });
        const next = baseBeats[i + 1];
        const midT = next ? (b.time + next.time) * 0.5 : (b.time + rawChart.beatInterval * 0.5);
        beats.push({ ...b, index: beats.length, time: midT, isDownbeat: false, isStrong: false, kick: b.kick * 0.65 });
      }
      return { ...rawChart, bpm: rawChart.bpm * 2, beatInterval: rawChart.beatInterval * 0.5, beats };
    }
    return rawChart;
  }

  function renderLobbyTrackCard() { return NS.ui && NS.ui.renderLobbyTrackCard.apply(null, arguments); }
  function renderTrackList() { return NS.ui && NS.ui.renderTrackList.apply(null, arguments); }
  function renderTrackListActive() { return NS.ui && NS.ui.renderTrackListActive.apply(null, arguments); }
  function updateStartButton() { return NS.ui && NS.ui.updateStartButton.apply(null, arguments); }
  function onAudioEnded() { return NS.ui && NS.ui.onAudioEnded.apply(null, arguments); }

  NS.util = {
    getPlayer, getAPI, getAudioEngine, clamp, lerp, rand, lerpAngle, esc,
    trackKey, normalizeArtists, trackDurationSec, coverUrlOf, findLyricIndex,
    readSavedOffset, writeSavedOffset, readSavedBool, readSavedVol,
  };
  NS.state = state;
  NS.sound = sound;
  NS.audio = {
    chartCache, state, sound, getPlayer, getAPI, getAudioEngine,
    clamp, lerp, rand, lerpAngle, esc, trackKey, normalizeArtists, trackDurationSec,
    coverUrlOf, findLyricIndex, readSavedOffset, writeSavedOffset, readSavedBool, readSavedVol,
    ensureAudioReady, syncSfxSettings, getSfx, pauseMainPlayer, resetClockAnchor,
    getSyncedSongTime, readSpectrumBass, probeAudioDuration, fetchTrackAudioUrl,
    enrichLyricLines, fetchTrackLyrics, selectTrack, runOnlineSearch, loadLocalTracks,
    buildFallbackChart, applyChartMultiplier,
  };

})(window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {});
