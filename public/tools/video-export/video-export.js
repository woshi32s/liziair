/* ==========================================================================
   LIZI · 视频导出工作台（tools/video-export/video-export.js）
   --------------------------------------------------------------------------
   选歌 → 选时间段/点歌词框选 → 选形态与实时调参 → 画幅/帧率配置 → 一键生成保存。
   对外：window.LIZI_VIDEO_EXPORT = { open, close }
   挂在 #lizi-video-export，根节点隔离事件冒泡，支持 Esc 关闭。
   ========================================================================== */

window.LIZI_VIDEO_EXPORT = (() => {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 常量与配置
   * ------------------------------------------------------------------ */
  const MIN_CLIP_SEC = 1;
  const MAX_CLIP_SEC = 180;

  const PRESETS = [
    { id: 'h1080', name: '横屏 1080p', sub: '1920×1080 · 16:9', w: 1920, h: 1080 },
    { id: 'h720',  name: '横屏 720p',  sub: '1280×720 · 16:9',  w: 1280, h: 720 },
    { id: 'v1080', name: '竖屏 1080×1920', sub: '抖音/小红书 · 9:16', w: 1080, h: 1920 },
    { id: 'v720',  name: '竖屏 720×1280',  sub: '720×1280 · 9:16',  w: 720,  h: 1280 },
    { id: 'sq1080', name: '方形 1080×1080', sub: '1080×1080 · 1:1', w: 1080, h: 1080 },
  ];

  const SEARCH_PLATS = [
    { id: 'netease', name: '网易云' },
    { id: 'qq',      name: 'QQ' },
    { id: 'kugou',   name: '酷狗' },
    { id: 'qishui',  name: '汽水' },
    { id: 'bodian',  name: '波点' },
  ];

  const SOURCE_LABELS = {
    netease: '网易云',
    qq: 'QQ 音乐',
    kugou: '酷狗',
    qishui: '汽水',
    bodian: '波点',
    kuwo: '酷我',
    custom: '自定义',
    spotify: 'Spotify',
    local: '本地',
  };

  const STAGE_LABEL_MAP = {
    downloading: '首次使用，正在自动获取视频编码组件…',
    preparing: '正在准备离线渲染环境…',
    warmup: '正在预热形态画面…',
    recording: '正在逐帧录制形态画面…',
    encoding: '正在合成音视频 MP4…',
    done: '导出完成',
    canceled: '已取消导出',
    error: '导出失败',
  };

  /* ------------------------------------------------------------------ *
   * 外部对象安全取值（Player / API 是顶层 const，不挂 window）
   * ------------------------------------------------------------------ */
  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }
  function getAPI() {
    try { return (typeof API !== 'undefined' && API) || window.API || null; }
    catch { return window.API || null; }
  }
  function getDesktopExport() {
    try { return (window.__desktop && window.__desktop.videoExport) || null; }
    catch { return null; }
  }
  function getAndroidNativeExport() {
    try {
      const n = window.__liziNative;
      if (n && typeof n.startNativeVideoRecord === 'function') {
        if (typeof n.supportsNativeVideoExport !== 'function' || n.supportsNativeVideoExport()) {
          return n;
        }
      }
    } catch { /* ignore */ }
    return null;
  }
  function isMobileViewport() {
    try {
      return !!(window.__liziAndroid || (location.pathname || '').startsWith('/m'));
    } catch {
      return false;
    }
  }
  function getStageCatalog() {
    try { return window.__liziStageCatalog || null; }
    catch { return null; }
  }

  /* ------------------------------------------------------------------ *
   * 工具函数
   * ------------------------------------------------------------------ */
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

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

  /** 将 track.duration 统一折算为秒（平台接口普遍为毫秒，个别可能已是秒） */
  function trackDurationSec(t) {
    const d = Number(t && t.duration);
    if (!Number.isFinite(d) || d <= 0) return 0;
    return d > 1200 ? d / 1000 : d;
  }

  function coverUrlOf(u, size = 160) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (/^(data:|blob:|\/)/i.test(s)) return s;
    const A = getAPI();
    return (A && typeof A.img === 'function') ? A.img(s, size) : s;
  }

  function fmtTimeShort(sec) {
    const s = Number.isFinite(sec) && sec > 0 ? sec : 0;
    const m = Math.floor(s / 60);
    const r = Math.floor(s % 60);
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function fmtTimeTenths(sec) {
    const s = Number.isFinite(sec) && sec > 0 ? sec : 0;
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return `${String(m).padStart(2, '0')}:${r < 10 ? '0' : ''}${r.toFixed(1)}`;
  }

  function fmtTimeFile(sec) {
    const s = Number.isFinite(sec) && sec > 0 ? sec : 0;
    const m = Math.floor(s / 60);
    const r = Math.floor(s % 60);
    return `${String(m).padStart(2, '0')}_${String(r).padStart(2, '0')}`;
  }

  /** 解析 mm:ss.s / mm:ss / 纯秒数 */
  function parseTimeStr(raw) {
    const s = String(raw == null ? '' : raw).trim().replace('：', ':');
    if (!s) return NaN;
    if (s.includes(':')) {
      const parts = s.split(':');
      if (parts.length !== 2) return NaN;
      const m = Number(parts[0]);
      const sec = Number(parts[1]);
      if (!Number.isFinite(m) || !Number.isFinite(sec) || m < 0 || sec < 0) return NaN;
      return m * 60 + sec;
    }
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  }

  function sanitizeFilename(name) {
    return String(name || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 110) || 'lizi-export';
  }

  function fmtStepNum(v, step) {
    const st = Number(step) || 0.01;
    const dec = st < 0.01 ? 3 : st < 0.1 ? 2 : st < 1 ? 1 : 0;
    return Number(v).toFixed(dec);
  }

  function extFromTrack(track, mime) {
    const fn = String((track && track.fileName) || '');
    const m = fn.match(/(\.[a-z0-9]{2,5})$/i);
    if (m) return m[1].toLowerCase();
    const mt = String(mime || (track && track.mime) || '').toLowerCase();
    if (mt.includes('flac')) return '.flac';
    if (mt.includes('wav')) return '.wav';
    if (mt.includes('ogg') || mt.includes('opus')) return '.ogg';
    if (mt.includes('mp4') || mt.includes('m4a') || mt.includes('aac')) return '.m4a';
    return '.mp3';
  }

  function findLyricIndex(lines, t) {
    if (!Array.isArray(lines) || !lines.length) return -1;
    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].t <= t + 0.04) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /* ------------------------------------------------------------------ *
   * 工作台状态
   * ------------------------------------------------------------------ */
  const state = {
    open: false,
    backgrounded: false,
    wasMainPlaying: false,
    pausedMain: false,

    /* 桌面 / 安卓原生能力检测 */
    caps: { desktop: false, androidNative: false, ffmpeg: false, ffmpegPath: '', autoDownload: false, checked: false },

    /* 选歌与来源 */
    sourceTab: 'queue',      // 'queue' | 'search' | 'local'
    searchPlat: 'netease',
    searchQuery: '',
    searchTracks: [],
    searchLoading: false,
    searchError: '',
    localTracks: [],
    localQuery: '',
    localLoaded: false,

    /* 当前已选曲目及其解析结果 */
    track: null,
    audioUrl: '',
    clipStartMs: 0,
    lines: [],               // [{ t, dur, text, tr, chars }]
    lyricFormat: 'none',
    accent: [120, 160, 255],
    duration: 180,
    resolving: false,
    resolveError: '',
    resolveSeq: 0,

    /* 时间段 */
    startSec: 0,
    endSec: 30,
    lyricAnchorIdx: -1,

    /* 形态与动态参数 */
    stages: [],
    stageSearch: '',
    stage: null,             // { id, name, url, user, html, ... }
    stageReady: false,
    stageHasCanvas: true,
    stageSpec: null,         // { title, hint, items }
    stageSettings: {},       // { [key]: value }
    syncSaveSettings: false, // 默认不勾选，避免试导出把日常听歌设置改乱

    /* 画面规格与字幕（手机端默认 9:16 竖屏 1080×1920，桌面默认 16:9 横屏 1920×1080） */
    presetId: isMobileViewport() ? 'v1080' : 'h1080',
    width: isMobileViewport() ? 1080 : 1920,
    height: isMobileViewport() ? 1920 : 1080,
    fps: 30,
    subtitleMode: (() => {
      try {
        const saved = localStorage.getItem('lizi.vexp.subtitleMode');
        if (saved === 'off' || saved === 'bilingual' || saved === 'orig') return saved;
      } catch { /* ignore */ }
      return 'off';
    })(), // 'off' | 'bilingual' | 'orig'（默认关，不额外叠黑底字幕条）
    hideStageLyrics: (() => {
      try { return localStorage.getItem('lizi.vexp.hideStageLyrics') === '1'; }
      catch { return false; }
    })(),

    /* 文件名（用户手改后不再覆盖） */
    filenameCustom: false,
    filename: '',

    /* 预览播放 */
    previewPlaying: false,
    previewTime: 0,

    /* 导出态 */
    exportState: 'idle',     // 'idle' | 'running' | 'done' | 'error'
    exportStage: '',
    exportProgress: 0,
    exportMsg: '',
    exportElapsed: 0,
    exportTotal: 0,
    exportOutputPath: '',
    exportOutputUri: '',
    exportError: '',
    exportNotice: '',
    exportNoticeKind: 'err', // 'err' | 'warn'
    webDownloadUrl: '',
    webDownloadName: '',
  };

  /* DOM 与运行时句柄 */
  let root = null;
  let dom = {};
  let bgPill = null;
  let bgDom = {};
  let stageResizeObs = null;
  let unsubProgress = null;
  let specRefreshTimer = 0;

  /* 独立试听 & WebAudio 频谱节拍引擎（不碰主播放器 AudioContext） */
  const preview = {
    audio: null,
    ctx: null,
    srcNode: null,
    analyser: null,
    nativeRecording: false,
    nativeFinishing: false,
    gainNode: null,
    streamDest: null,
    freqBuf: null,
    rafId: 0,
    lastTickAt: 0,
    lastLiveAt: 0,
    lastBeatAt: 0,
    beatIdx: 0,
    bassAvg: 0.12,
    recorder: null,
    recordingChunks: [],
    recordingCanceled: false,
    recordingStartAt: 0,
  };

  /* ------------------------------------------------------------------ *
   * 音频元数据时长探测
   * ------------------------------------------------------------------ */
  function probeAudioDuration(url) {
    return new Promise((resolve) => {
      if (!url) { resolve(0); return; }
      const a = document.createElement('audio');
      a.preload = 'metadata';
      a.crossOrigin = 'anonymous';
      let done = false;
      const timer = setTimeout(() => fin(0), 6500);
      function fin(v) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { a.removeAttribute('src'); a.load(); } catch { /* 忽略 */ }
        resolve(Number.isFinite(v) && v > 0 ? v : 0);
      }
      a.addEventListener('loadedmetadata', () => fin(a.duration));
      a.addEventListener('error', () => fin(0));
      a.src = url;
    });
  }

  /* ------------------------------------------------------------------ *
   * 曲目解析：音频直链 + 歌词 + 主色 + 真实时长
   * ------------------------------------------------------------------ */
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
        return { url: '', clipStartMs: 0, error: (d && (d.error || d.message)) || 'QQ 音乐暂无可用直链（可能需要登录或会员）' };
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

    if (!raw || !P || typeof P.parseLyrics !== 'function') {
      return { lines: [], format: 'none' };
    }
    try {
      const parsed = P.parseLyrics(raw) || { lines: [], format: 'none' };
      return {
        lines: enrichLyricLines(parsed.lines || []),
        format: parsed.format || 'none',
      };
    } catch {
      return { lines: [], format: 'none' };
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
        chars: Array.isArray(l.chars) ? l.chars.map((c) => ({ c: c.c, t: c.t, d: c.d })) : null,
      };
    });
  }

  async function selectTrack(rawTrack) {
    if (!rawTrack) return;
    stopPreview();
    clearExportNotice();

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
    state.lyricFormat = 'none';
    state.resolving = true;
    state.resolveError = '';
    state.lyricAnchorIdx = -1;
    state.filenameCustom = false;

    const P = getPlayer();
    const curMain = (P && P.state && Array.isArray(P.state.queue) && P.state.index >= 0)
      ? P.state.queue[P.state.index]
      : null;
    const isSameAsMain = !!(curMain && trackKey(curMain) === trackKey(track));

    /* 先用已有元数据时常初始化，再异步精确校准 */
    let initDur = 0;
    if (isSameAsMain && P.audio && Number.isFinite(P.audio.duration) && P.audio.duration > 0) {
      initDur = P.audio.duration;
    } else {
      initDur = trackDurationSec(track);
    }
    state.duration = initDur > 1 ? initDur : 180;
    state.startSec = 0;
    state.endSec = Math.min(30, state.duration);
    state.previewTime = 0;

    renderSongCard();
    renderTrackListsActive();
    renderTimeUI();
    renderLyricList();
    updateFilenameAuto();
    updateExportBar();

    /* 并行解析：直链 / 歌词 / 封面主色 */
    const urlTask = (async () => {
      if (isSameAsMain && P.audio && P.audio.src && P.audio.readyState >= 1) {
        return { url: P.audio.src, clipStartMs: Number(P.state.clipStartMs) || 0, error: '' };
      }
      return fetchTrackAudioUrl(track);
    })();

    const lyricTask = (async () => {
      if (isSameAsMain && Array.isArray(P.state.lyric) && P.state.lyric.length) {
        return {
          lines: enrichLyricLines(P.state.lyric),
          format: P.state.lyricFormat || (P.state.lyric[0].chars ? 'yrc' : 'lrc'),
        };
      }
      return fetchTrackLyrics(track);
    })();

    const colorTask = (async () => {
      const cu = coverUrlOf(track.cover, 200);
      if (cu && P && typeof P.extractColors === 'function') {
        try {
          const cols = await P.extractColors(cu);
          if (Array.isArray(cols) && Array.isArray(cols[0]) && cols[0].length >= 3) {
            return cols[0].slice(0, 3).map((v) => Math.round(clamp(Number(v) || 0, 0, 255)));
          }
        } catch { /* 兜底 */ }
      }
      return [120, 160, 255];
    })();

    const [urlRes, lyricRes, accentRgb] = await Promise.all([urlTask, lyricTask, colorTask]);
    if (seq !== state.resolveSeq) return;

    state.audioUrl = urlRes.url || '';
    state.clipStartMs = urlRes.clipStartMs || 0;
    state.resolveError = urlRes.error || '';
    state.lines = lyricRes.lines || [];
    state.lyricFormat = lyricRes.format || 'none';
    state.accent = accentRgb;
    applyAccentCss();

    /* 探测真实音频总时长（若未从主播放器拿到） */
    let trueDur = 0;
    if (isSameAsMain && P.audio && Number.isFinite(P.audio.duration) && P.audio.duration > 0) {
      trueDur = P.audio.duration;
    } else if (state.audioUrl) {
      trueDur = await probeAudioDuration(state.audioUrl);
      if (seq !== state.resolveSeq) return;
    }
    if (!trueDur) trueDur = trackDurationSec(track);
    if (!trueDur && state.lines.length) {
      const last = state.lines[state.lines.length - 1];
      trueDur = Math.max(30, last.t + (last.dur || 6));
    }
    state.duration = Math.max(MIN_CLIP_SEC + 0.5, trueDur || 180);

    /* 智能初始化选段：有歌词且首句在较前位置时默认从首句开始选 30 秒，方便预览立刻出词 */
    let defStart = 0;
    if (state.clipStartMs > 0) {
      defStart = state.clipStartMs / 1000;
    } else if (state.lines.length) {
      const firstT = state.lines[0].t;
      if (firstT >= 0 && firstT < state.duration - 8) {
        defStart = Math.max(0, Math.floor(firstT * 10) / 10);
      }
    }
    const maxEnd = state.clipStartMs > 0
      ? (state.clipStartMs / 1000 + state.duration)
      : state.duration;
    const defEnd = clamp(defStart + 30, defStart + MIN_CLIP_SEC, Math.min(maxEnd, defStart + MAX_CLIP_SEC));
    state.startSec = clamp(defStart, 0, Math.max(0, maxEnd - MIN_CLIP_SEC));
    state.endSec = clamp(defEnd, state.startSec + MIN_CLIP_SEC, maxEnd);
    state.previewTime = state.startSec;
    state.resolving = false;

    /* 同步给试听音频元素 */
    if (preview.audio && state.audioUrl) {
      preview.audio.src = state.audioUrl;
    }

    renderSongCard();
    renderTimeUI();
    renderLyricList();
    updateFilenameAuto();
    updateExportBar();
    pushPreviewInit();
    syncPreviewSubtitle(state.startSec);
  }

  function songTimelineMax() {
    const base = Math.max(MIN_CLIP_SEC + 0.5, state.duration || 180);
    if (state.clipStartMs > 0) return state.clipStartMs / 1000 + base;
    return base;
  }

  function songTimelineMin() {
    return state.clipStartMs > 0 ? state.clipStartMs / 1000 : 0;
  }

  function applyAccentCss() {
    /* 保持克制瑞士暗磨砂单色外壳，曲目主色仅喂给预览形态内部，不染脏控制台 */
  }

  /* ------------------------------------------------------------------ *
   * 选段边界钳位与同步
   * ------------------------------------------------------------------ */
  function setTimeRange(nextStart, nextEnd, opts) {
    const lo = songTimelineMin();
    const hi = songTimelineMax();
    let s = Number.isFinite(nextStart) ? clamp(nextStart, lo, Math.max(lo, hi - MIN_CLIP_SEC)) : state.startSec;
    let e = Number.isFinite(nextEnd) ? clamp(nextEnd, lo + MIN_CLIP_SEC, hi) : state.endSec;

    const anchor = (opts && opts.anchor) || 'start';
    if (e - s < MIN_CLIP_SEC) {
      if (anchor === 'end') s = clamp(e - MIN_CLIP_SEC, lo, hi - MIN_CLIP_SEC);
      else e = clamp(s + MIN_CLIP_SEC, lo + MIN_CLIP_SEC, hi);
    }
    if (e - s > MAX_CLIP_SEC) {
      if (anchor === 'end') s = clamp(e - MAX_CLIP_SEC, lo, hi - MIN_CLIP_SEC);
      else e = clamp(s + MAX_CLIP_SEC, lo + MIN_CLIP_SEC, hi);
    }

    state.startSec = Math.round(s * 10) / 10;
    state.endSec = Math.round(e * 10) / 10;
    if (!state.previewPlaying) {
      state.previewTime = state.startSec;
      postToPreview('tick', { time: state.startSec, playing: false });
      syncPreviewSubtitle(state.startSec);
    }

    renderTimeUI();
    updateLyricHighlights();
    updateFilenameAuto();
    updateExportBar();
  }

  function applyQuickDuration(sec) {
    const lo = songTimelineMin();
    const hi = songTimelineMax();
    const want = clamp(sec, MIN_CLIP_SEC, MAX_CLIP_SEC);
    let s = state.startSec;
    let e = s + want;
    if (e > hi) {
      e = hi;
      s = Math.max(lo, e - want);
    }
    state.lyricAnchorIdx = -1;
    setTimeRange(s, e, { anchor: 'start' });
  }

  /* ------------------------------------------------------------------ *
   * 形态目录、预览 iframe 通信与动态 __stagePanel
   * ------------------------------------------------------------------ */
  function loadStageCatalog() {
    const cat = getStageCatalog();
    const list = (cat && typeof cat.list === 'function') ? (cat.list() || []) : [];
    state.stages = list.filter((s) => s && (s.url || s.user));
    if (!state.stage) {
      const cur = (cat && typeof cat.current === 'function') ? cat.current() : null;
      const matched = cur && state.stages.find((s) => s.id === cur.id);
      state.stage = matched || state.stages[0] || null;
    }
  }

  function postToPreview(type, payload) {
    const frame = dom.previewFrame;
    if (!frame || !frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ __c100: 1, type, payload }, '*');
    } catch { /* 忽略 */ }
  }

  function stageStorageKey(id) {
    return 'lizi.stageSettings.' + id;
  }

  function readSavedStageSettings(id) {
    if (!id) return {};
    try {
      const raw = localStorage.getItem(stageStorageKey(id));
      const parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch { return {}; }
  }

  function writeSavedStageSettings(id, data) {
    if (!id) return;
    try { localStorage.setItem(stageStorageKey(id), JSON.stringify(data || {})); }
    catch { /* 隐私模式忽略 */ }
  }

  function loadPreviewStage(stage, opts) {
    if (!stage || !dom.previewFrame) return;
    const keepSettings = !!(opts && opts.keepSettings);
    const prevSettings = keepSettings ? Object.assign({}, state.stageSettings) : null;
    stopPreview();
    clearTimeout(specRefreshTimer);
    state.stage = stage;
    state.stageReady = false;
    state.stageHasCanvas = true;
    state.stageSpec = null;
    state.stageSettings = prevSettings || readSavedStageSettings(stage.id);
    state._keepSettingsOnce = keepSettings;
    if (!keepSettings) state.filenameCustom = false;
    updateLayoutStageHint();

    const frame = dom.previewFrame;
    if (stage.user) {
      const S = window.LIZI_STUDIO;
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.removeAttribute('src');
      frame.srcdoc = (S && typeof S.srcdoc === 'function') ? S.srcdoc(stage.html) : String(stage.html || '');
    } else {
      frame.removeAttribute('srcdoc');
      frame.removeAttribute('sandbox');
      frame.src = stage.url;
    }

    if (dom.stageEmpty) {
      dom.stageEmpty.hidden = false;
      dom.stageEmpty.textContent = `正在载入形态「${stage.name}」…`;
    }

    renderStageList();
    renderStageParams();
    updateStageBadge();
    updateFilenameAuto();
    updateExportBar();
  }

  function pushPreviewInit() {
    if (!state.stageReady) return;
    const tr = state.track;
    postToPreview('init', {
      song: tr ? {
        id: tr.id,
        name: tr.name,
        album: tr.album || '',
        artists: tr.artists,
        cover: tr.cover || '',
      } : null,
      accent: state.accent || [120, 160, 255],
      lines: state.hideStageLyrics
        ? []
        : state.lines.map((l) => ({
            t: l.t,
            dur: l.dur,
            text: l.text,
            tr: l.tr,
            chars: l.chars ? l.chars.map((c) => ({ c: c.c, t: c.t })) : null,
          })),
      duration: state.duration || 0,
    });
    postToPreview('tick', {
      time: state.previewPlaying ? state.previewTime : state.startSec,
      playing: !!state.previewPlaying,
    });
  }

  function pushAllStageSettings() {
    if (!state.stageReady) return;
    const settings = state.stageSettings || {};
    Object.keys(settings).forEach((k) => {
      postToPreview('setting', { key: k, value: settings[k] });
    });
  }

  function readPreviewStagePanel() {
    const frame = dom.previewFrame;
    if (!frame || !frame.contentWindow) return null;
    let sp = null;
    try { sp = frame.contentWindow.__stagePanel; }
    catch { return null; }
    if (!sp || !Array.isArray(sp.items) || !sp.items.length) return null;
    try {
      return JSON.parse(JSON.stringify({
        title: sp.title || '',
        hint: sp.hint || '',
        items: sp.items,
      }));
    } catch { return null; }
  }

  function defaultValueForItem(it) {
    if (!it) return undefined;
    if (it.def !== undefined) return it.def;
    if (it.type === 'switch') return false;
    if (it.type === 'range') return Number(it.min) || 0;
    if (it.type === 'color') return '#000000';
    if ((it.type === 'segment' || it.type === 'select') && Array.isArray(it.options) && it.options[0]) {
      return it.options[0].v;
    }
    if (it.type === 'gallery' && Array.isArray(it.items) && it.items[0]) {
      return it.items[0].v;
    }
    return '';
  }

  function hydrateStageSpec(preserveCurrent) {
    const sp = readPreviewStagePanel();
    const id = state.stage ? state.stage.id : '';
    if (!sp) {
      if (!preserveCurrent) {
        state.stageSpec = null;
        state.stageSettings = {};
        renderStageParams();
      }
      return;
    }
    if (preserveCurrent && state.stageSpec
      && JSON.stringify(state.stageSpec.items) === JSON.stringify(sp.items)) {
      return;
    }
    const saved = readSavedStageSettings(id);
    const prev = preserveCurrent ? Object.assign({}, state.stageSettings) : {};
    const merged = {};
    sp.items.forEach((it) => {
      if (!it || !it.key) return;
      if (preserveCurrent && Object.prototype.hasOwnProperty.call(prev, it.key)) {
        merged[it.key] = prev[it.key];
      } else if (Object.prototype.hasOwnProperty.call(saved, it.key)) {
        merged[it.key] = saved[it.key];
      } else {
        merged[it.key] = defaultValueForItem(it);
      }
    });
    state.stageSpec = sp;
    state.stageSettings = merged;
    renderStageParams();
    pushAllStageSettings();
  }

  function detectPreviewCanvas() {
    const frame = dom.previewFrame;
    if (!frame) return true;
    try {
      const doc = frame.contentDocument;
      if (!doc) return true;
      return !!doc.querySelector('canvas');
    } catch {
      return true;
    }
  }

  function onPreviewMessage(e) {
    if (!state.open || !dom.previewFrame) return;
    if (e.source !== dom.previewFrame.contentWindow) return;
    const d = e.data;
    if (!d || d.__c100 !== 1) return;
    if (d.type === 'ready') {
      if (dom.stageEmpty) dom.stageEmpty.hidden = true;
      if (state.stageReady) return;
      state.stageReady = true;
      pushPreviewInit();
      const preserve = !!state._keepSettingsOnce;
      state._keepSettingsOnce = false;
      hydrateStageSpec(preserve);
      state.stageHasCanvas = detectPreviewCanvas();
      updateLayoutStageHint();
      /* 某些形态异步加载壁纸 gallery 列表或延迟建 canvas，延迟补读一次 */
      clearTimeout(specRefreshTimer);
      specRefreshTimer = setTimeout(() => {
        if (state.open && state.stageReady) {
          hydrateStageSpec(true);
          state.stageHasCanvas = detectPreviewCanvas();
          updateLayoutStageHint();
        }
      }, 500);
    }
  }

  /* ------------------------------------------------------------------ *
   * 试听与 WebAudio 节拍分析
   * ------------------------------------------------------------------ */
  function ensurePreviewAudio() {
    if (!preview.audio) {
      const a = document.createElement('audio');
      a.preload = 'auto';
      a.crossOrigin = 'anonymous';
      a.addEventListener('ended', () => {
        if (state.exportState === 'running' && preview.recorder) {
          finishWebRecording();
        } else {
          stopPreview();
        }
      });
      preview.audio = a;
    }
    return preview.audio;
  }

  function ensurePreviewAudioGraph() {
    const a = ensurePreviewAudio();
    if (preview.ctx) {
      if (preview.ctx.state === 'suspended') {
        preview.ctx.resume().catch(() => {});
      }
      return true;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      const ctx = new AC();
      const srcNode = ctx.createMediaElementSource(a);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.78;
      const gainNode = ctx.createGain();
      gainNode.gain.value = 1;
      const streamDest = typeof ctx.createMediaStreamDestination === 'function'
        ? ctx.createMediaStreamDestination()
        : null;

      srcNode.connect(analyser);
      analyser.connect(gainNode);
      gainNode.connect(ctx.destination);
      if (streamDest) gainNode.connect(streamDest);

      preview.ctx = ctx;
      preview.srcNode = srcNode;
      preview.analyser = analyser;
      preview.gainNode = gainNode;
      preview.streamDest = streamDest;
      preview.freqBuf = new Uint8Array(analyser.frequencyBinCount);
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  function pauseMainPlayerIfNeeded() {
    const P = getPlayer();
    if (P && P.audio && !P.audio.paused) {
      try { P.audio.pause(); state.pausedMain = true; } catch { /* 忽略 */ }
    }
  }

  function computeSpectrumFrame() {
    if (!preview.analyser || !preview.freqBuf) {
      return { level: 0.25, bass: 0.25, mid: 0.2, treble: 0.15 };
    }
    preview.analyser.getByteFrequencyData(preview.freqBuf);
    const buf = preview.freqBuf;
    const n = buf.length;
    const avg = (from, to) => {
      let s = 0;
      const lo = Math.max(0, from);
      const hi = Math.min(n, to);
      if (hi <= lo) return 0;
      for (let i = lo; i < hi; i++) s += buf[i];
      return s / ((hi - lo) * 255);
    };
    const bass = avg(0, 8);
    const mid = avg(8, 36);
    const treble = avg(36, 96);
    const level = Math.min(1, bass * 0.5 + mid * 0.35 + treble * 0.15);
    return { level, bass, mid, treble };
  }

  function previewLoop(now) {
    preview.rafId = 0;
    if (!state.previewPlaying || !preview.audio) return;

    const a = preview.audio;
    const songTime = (a.currentTime || 0) + (state.clipStartMs || 0) / 1000;
    state.previewTime = songTime;

    /* 达到终点自动收尾 */
    if (songTime >= state.endSec - 0.03) {
      if (state.exportState === 'running' && preview.nativeRecording) {
        finishAndroidNativeExport();
      } else if (state.exportState === 'running' && preview.recorder) {
        finishWebRecording();
      } else {
        stopPreview();
      }
      return;
    }

    if (now - preview.lastTickAt >= 50) {
      preview.lastTickAt = now;
      postToPreview('tick', { time: songTime, playing: true });
      syncPreviewSubtitle(songTime);
      updatePreviewTransportUI(songTime);
      updateActiveLyricRow(songTime);
    }

    if (now - preview.lastLiveAt >= 100) {
      preview.lastLiveAt = now;
      const sp = computeSpectrumFrame();
      postToPreview('live', {
        bpm: 120,
        level: sp.level,
        bass: sp.bass,
        mid: sp.mid,
        treble: sp.treble,
        playing: true,
      });

      /* 轻量底鼓节拍检测，让试听预览也能跟拍律动 */
      preview.bassAvg = preview.bassAvg * 0.88 + sp.bass * 0.12;
      if (sp.bass > Math.max(0.24, preview.bassAvg * 1.32) && now - preview.lastBeatAt > 240) {
        preview.lastBeatAt = now;
        preview.beatIdx++;
        const shakeOff = state.stageSettings && state.stageSettings.shake === false;
        postToPreview('beat', { index: preview.beatIdx, level: shakeOff ? 0 : sp.bass });
        postToPreview('kick', { level: sp.bass, energy: sp.bass, bpm: 120 });
      }
    }

    /* 安卓原生硬件录制 / 网页录制时同步实时进度 */
    if (state.exportState === 'running' && preview.nativeRecording && !preview.nativeFinishing) {
      const total = Math.max(MIN_CLIP_SEC, state.endSec - state.startSec);
      const elapsed = clamp(songTime - state.startSec, 0, total);
      state.exportElapsed = elapsed;
      state.exportTotal = total;
      state.exportProgress = clamp((elapsed / total) * 0.80, 0, 0.80);
      state.exportMsg = '正在硬件录制 MP4（请保持前台）…';
      renderExportProgress();
    } else if (state.exportState === 'running' && preview.recorder) {
      const total = Math.max(MIN_CLIP_SEC, state.endSec - state.startSec);
      const elapsed = clamp(songTime - state.startSec, 0, total);
      state.exportElapsed = elapsed;
      state.exportTotal = total;
      state.exportProgress = clamp(elapsed / total, 0, 0.99);
      state.exportMsg = '正在实时录制画面与音频…';
      renderExportProgress();
    }

    preview.rafId = requestAnimationFrame(previewLoop);
  }

  async function startPreview(fromTime) {
    if (!state.audioUrl) {
      showExportNotice('当前曲目没有可用的音频直链，无法试听', 'warn');
      return false;
    }
    pauseMainPlayerIfNeeded();
    const a = ensurePreviewAudio();
    ensurePreviewAudioGraph();

    const targetSongTime = clamp(
      Number.isFinite(fromTime) ? fromTime : state.startSec,
      state.startSec,
      Math.max(state.startSec, state.endSec - 0.1)
    );
    const audioOffset = Math.max(0, targetSongTime - (state.clipStartMs || 0) / 1000);

    try {
      const absUrl = new URL(state.audioUrl, location.href).href;
      if (a.src !== absUrl) {
        a.src = state.audioUrl;
        await new Promise((resolve) => {
          let fin = false;
          const timer = setTimeout(() => { if (!fin) { fin = true; resolve(); } }, 5000);
          const done = () => {
            if (fin) return;
            fin = true;
            clearTimeout(timer);
            a.removeEventListener('loadedmetadata', done);
            a.removeEventListener('canplay', done);
            a.removeEventListener('error', done);
            resolve();
          };
          a.addEventListener('loadedmetadata', done);
          a.addEventListener('canplay', done);
          a.addEventListener('error', done);
        });
      }
      try { a.currentTime = audioOffset; } catch { /* 无时长流忽略 */ }
      await a.play();
    } catch (e) {
      showExportNotice(`试听启动失败：${(e && e.message) || '音频解码受限'}`, 'warn');
      return false;
    }

    state.previewPlaying = true;
    state.previewTime = targetSongTime;
    preview.lastTickAt = 0;
    preview.lastLiveAt = 0;
    preview.lastBeatAt = 0;
    preview.beatIdx = 0;
    preview.bassAvg = 0.12;

    postToPreview('tick', { time: targetSongTime, playing: true });
    syncPreviewSubtitle(targetSongTime);
    updatePreviewPlayButtons();
    updatePreviewTransportUI(targetSongTime);

    if (preview.rafId) cancelAnimationFrame(preview.rafId);
    preview.rafId = requestAnimationFrame(previewLoop);
    return true;
  }

  function stopPreview() {
    state.previewPlaying = false;
    if (preview.rafId) {
      cancelAnimationFrame(preview.rafId);
      preview.rafId = 0;
    }
    if (preview.audio) {
      try { preview.audio.pause(); } catch { /* 忽略 */ }
    }
    state.previewTime = state.startSec;
    postToPreview('tick', { time: state.startSec, playing: false });
    syncPreviewSubtitle(state.startSec);
    updatePreviewPlayButtons();
    updatePreviewTransportUI(state.startSec);
    updateActiveLyricRow(-1);
  }

  function togglePreview() {
    if (state.exportState === 'running') return;
    if (state.previewPlaying) stopPreview();
    else startPreview(state.startSec);
  }

  /* ------------------------------------------------------------------ *
   * 预览字幕层同步
   * ------------------------------------------------------------------ */
  function syncPreviewSubtitle(songTime) {
    if (!dom.subBox || !dom.subOrig || !dom.subTr) return;
    if (state.subtitleMode === 'off' || !state.lines.length) {
      dom.subBox.classList.remove('is-on');
      dom.subBox.hidden = true;
      dom.subOrig.textContent = '';
      dom.subOrig.hidden = true;
      dom.subTr.textContent = '';
      dom.subTr.hidden = true;
      return;
    }
    const idx = findLyricIndex(state.lines, songTime);
    const line = idx >= 0 ? state.lines[idx] : null;
    if (!line || (!line.text && !line.tr)) {
      dom.subBox.classList.remove('is-on');
      dom.subBox.hidden = true;
      dom.subOrig.textContent = '';
      dom.subOrig.hidden = true;
      dom.subTr.textContent = '';
      dom.subTr.hidden = true;
      return;
    }
    if (state.subtitleMode === 'orig') {
      dom.subOrig.textContent = line.text || line.tr || '';
      dom.subOrig.hidden = !dom.subOrig.textContent;
      dom.subTr.textContent = '';
      dom.subTr.hidden = true;
    } else {
      dom.subOrig.textContent = line.text || '';
      dom.subOrig.hidden = !line.text;
      dom.subTr.textContent = line.tr || '';
      dom.subTr.hidden = !line.tr;
    }
    dom.subBox.hidden = false;
    dom.subBox.classList.add('is-on');
  }

  /* ------------------------------------------------------------------ *
   * 自适应画幅外框尺寸计算
   * ------------------------------------------------------------------ */
  function fitStageBox() {
    if (!dom.stageWrap || !dom.stageBox) return;
    const rect = dom.stageWrap.getBoundingClientRect();
    const pad = (root && root.classList.contains('is-native-recording')) ? 0 : 28;
    const availW = Math.max(120, rect.width - pad);
    const availH = Math.max(120, rect.height - pad);
    const ratio = (state.width || 1920) / (state.height || 1080);
    let w = availW;
    let h = w / ratio;
    if (h > availH) {
      h = availH;
      w = h * ratio;
    }
    dom.stageBox.style.width = `${Math.floor(w)}px`;
    dom.stageBox.style.height = `${Math.floor(h)}px`;
  }

  /* ------------------------------------------------------------------ *
   * 导出执行：桌面离线 MP4（IPC） & 手机/网页实时录制兜底
   * ------------------------------------------------------------------ */
  function clearExportNotice() {
    state.exportNotice = '';
    if (dom.exportNotice) dom.exportNotice.hidden = true;
  }

  function showExportNotice(msg, kind = 'err') {
    state.exportNotice = String(msg || '');
    state.exportNoticeKind = kind;
    if (!dom.exportNotice) return;
    dom.exportNotice.hidden = !state.exportNotice;
    dom.exportNotice.classList.toggle('is-warn', kind === 'warn');
    if (dom.exportNoticeText) dom.exportNoticeText.textContent = state.exportNotice;
  }

  function currentExportFilename() {
    const raw = (dom.fnInput && dom.fnInput.value) ? dom.fnInput.value : state.filename;
    return sanitizeFilename(raw || buildAutoFilename());
  }

  function buildAutoFilename() {
    const songName = (state.track && state.track.name) || '未命名';
    const stageName = (state.stage && state.stage.name) || '形态';
    return sanitizeFilename(`${songName} - ${stageName} [${fmtTimeFile(state.startSec)}-${fmtTimeFile(state.endSec)}]`);
  }

  function updateFilenameAuto() {
    if (state.filenameCustom) return;
    state.filename = buildAutoFilename();
    if (dom.fnInput) dom.fnInput.value = state.filename;
  }

  function revokeWebDownload() {
    if (state.webDownloadUrl) {
      try { URL.revokeObjectURL(state.webDownloadUrl); } catch { /* 忽略 */ }
      state.webDownloadUrl = '';
      state.webDownloadName = '';
    }
  }

  async function startExport() {
    if (state.exportState === 'running') return;
    clearExportNotice();

    if (!state.track) {
      showExportNotice('请先在左侧选择一首歌曲', 'warn');
      return;
    }
    if (!state.audioUrl) {
      showExportNotice('当前曲目没有可用的音频直链，无法导出', 'err');
      return;
    }
    if (!state.stage) {
      showExportNotice('请先选择一个形态', 'warn');
      return;
    }
    const clipLen = state.endSec - state.startSec;
    if (!(clipLen >= MIN_CLIP_SEC && clipLen <= MAX_CLIP_SEC)) {
      showExportNotice(`片段时长需在 ${MIN_CLIP_SEC}s ~ ${MAX_CLIP_SEC}s 之间`, 'warn');
      return;
    }

    const desktopApi = getDesktopExport();
    if (desktopApi) {
      await startDesktopExport(desktopApi);
      return;
    }
    const androidApi = getAndroidNativeExport();
    if (androidApi) {
      await startAndroidNativeExport(androidApi);
      return;
    }
    await startWebExport();
  }

  async function startDesktopExport(desktopApi) {
    if (state.caps.checked && !state.caps.ffmpeg && !state.caps.autoDownload) {
      showExportNotice('未检测到本机 ffmpeg，无法离线编码 MP4。请确认 ffmpeg 已随客户端就绪或加入系统 PATH。', 'err');
      return;
    }
    if (!state.stage.url) {
      showExportNotice('AI 自定义工坊形态暂不支持桌面离线导出，请切换内置形态。', 'warn');
      return;
    }

    let picked;
    try {
      picked = await desktopApi.pickFolder();
    } catch (e) {
      showExportNotice(`打开文件夹选择器失败：${(e && e.message) || '未知错误'}`, 'err');
      return;
    }
    if (!picked || picked.canceled || !picked.dir) return;

    stopPreview();
    pauseMainPlayerIfNeeded();

    const needAutoDownload = !state.caps.ffmpeg && state.caps.autoDownload;
    state.exportState = 'running';
    state.exportStage = needAutoDownload ? 'downloading' : 'preparing';
    state.exportProgress = 0;
    state.exportMsg = needAutoDownload
      ? '首次使用，正在自动获取视频编码组件…'
      : '正在准备音频与渲染任务…';
    state.exportElapsed = 0;
    state.exportTotal = state.endSec - state.startSec;
    state.exportOutputPath = '';
    state.exportError = '';
    updateExportBar();

    /* 处理本地 blob URL：读取为 Uint8Array 随 job 传给主进程 */
    let audioUrl = '';
    let audioBytes = undefined;
    let audioExt = undefined;
    try {
      if (/^blob:/i.test(state.audioUrl)) {
        const res = await fetch(state.audioUrl);
        if (!res.ok) throw new Error(`读取本地音频失败 (${res.status})`);
        const ab = await res.arrayBuffer();
        audioBytes = new Uint8Array(ab);
        audioExt = extFromTrack(state.track, res.headers.get('content-type'));
      } else {
        audioUrl = new URL(state.audioUrl, location.origin).href;
      }
    } catch (e) {
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice(`读取音频数据失败：${(e && e.message) || '请重试'}`, 'err');
      return;
    }

    const job = {
      outputDir: picked.dir,
      filename: currentExportFilename(),
      width: state.width,
      height: state.height,
      fps: state.fps,
      startSec: state.startSec,
      endSec: state.endSec,
      stageId: state.stage.id,
      stageUrl: state.stage.url,
      stageSettings: Object.assign({}, state.stageSettings),
      subtitleMode: state.subtitleMode,
      hideStageLyrics: !!state.hideStageLyrics,
      song: {
        id: state.track.id,
        name: state.track.name,
        album: state.track.album || '',
        artists: state.track.artists,
        cover: state.track.cover || '',
      },
      accent: (state.accent || [120, 160, 255]).slice(0, 3),
      lines: state.lines.map((l) => ({
        t: l.t,
        dur: l.dur,
        text: l.text,
        tr: l.tr,
        chars: l.chars || null,
      })),
      duration: state.duration,
      clipStartMs: state.clipStartMs || 0,
      audioUrl,
    };
    if (audioBytes) {
      job.audioBytes = audioBytes;
      job.audioExt = audioExt || '.mp3';
    }

    try {
      const res = await desktopApi.start(job);
      if (res && res.ok) {
        if (state.caps.desktop && !state.caps.ffmpeg) {
          state.caps.ffmpeg = true;
          renderHeadBadge();
        }
        state.exportState = 'done';
        state.exportProgress = 1;
        state.exportOutputPath = res.outputPath || picked.dir;
        updateExportBar();
      } else if (res && res.canceled) {
        state.exportState = 'idle';
        updateExportBar();
        showExportNotice('已取消视频导出', 'warn');
      } else {
        state.exportState = 'idle';
        updateExportBar();
        const errMsg = (res && res.error) || '导出失败，请稍后重试';
        if (window.LIZI_LOG) window.LIZI_LOG.add('error', 'video-export', errMsg);
        showExportNotice(errMsg, 'err');
      }
    } catch (e) {
      state.exportState = 'idle';
      updateExportBar();
      const errMsg = `导出异常：${(e && e.message) || '未知错误'}`;
      if (window.LIZI_LOG) window.LIZI_LOG.add('error', 'video-export', errMsg);
      showExportNotice(errMsg, 'err');
    }
  }

  function handleDesktopProgress(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (state.exportState !== 'running') return;

    state.exportStage = ev.stage || state.exportStage;
    if (Number.isFinite(ev.progress)) state.exportProgress = clamp(ev.progress, 0, 1);
    state.exportMsg = ev.message || STAGE_LABEL_MAP[ev.stage] || '正在处理…';
    if (Number.isFinite(ev.elapsed)) state.exportElapsed = ev.elapsed;
    if (Number.isFinite(ev.total)) state.exportTotal = ev.total;

    if (
      state.caps.desktop && !state.caps.ffmpeg
      && (ev.stage === 'preparing' || ev.stage === 'warmup' || ev.stage === 'recording' || ev.stage === 'done')
    ) {
      state.caps.ffmpeg = true;
      renderHeadBadge();
    }

    if (ev.stage === 'done') {
      state.exportState = 'done';
      state.exportProgress = 1;
      if (ev.outputPath) state.exportOutputPath = ev.outputPath;
      updateExportBar();
      return;
    }
    if (ev.stage === 'canceled') {
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice('已取消视频导出', 'warn');
      return;
    }
    if (ev.stage === 'error') {
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice(ev.error || ev.message || '导出失败', 'err');
      return;
    }
    renderExportProgress();
  }

  /* ---- 安卓原生硬件 MP4 录制（PixelCopy + MediaCodec H.264/AAC + MediaStore 相册） ---- */
  function exitNativeRecordingLayout() {
    if (root) root.classList.remove('is-native-recording');
    requestAnimationFrame(() => fitStageBox());
  }

  function handleAndroidNativeEvent(raw) {
    let ev = raw;
    if (typeof raw === 'string') {
      try { ev = JSON.parse(raw); } catch { return; }
    }
    if (!ev || typeof ev !== 'object') return;

    if (ev.stage === 'started') {
      return;
    }
    if (ev.stage === 'encoding') {
      if (state.exportState !== 'running') return;
      state.exportStage = 'encoding';
      if (Number.isFinite(ev.progress)) state.exportProgress = clamp(ev.progress, 0.8, 0.99);
      state.exportMsg = ev.message || '正在合成音视频 MP4…';
      renderExportProgress();
      return;
    }
    if (ev.stage === 'done') {
      preview.nativeRecording = false;
      preview.nativeFinishing = false;
      stopPreview();
      exitNativeRecordingLayout();
      state.exportState = 'done';
      state.exportStage = 'done';
      state.exportProgress = 1;
      state.exportOutputPath = ev.displayPath || (currentExportFilename() + '.mp4');
      state.exportOutputUri = ev.uri || '';
      updateExportBar();
      if (ev.audioIncluded === false) {
        showExportNotice('视频画面已存入相册（当前音源暂不支持直接提取原声轨）', 'warn');
      }
      return;
    }
    if (ev.stage === 'canceled') {
      preview.nativeRecording = false;
      preview.nativeFinishing = false;
      stopPreview();
      exitNativeRecordingLayout();
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice(ev.message || '已取消视频导出', 'warn');
      return;
    }
    if (ev.stage === 'error') {
      preview.nativeRecording = false;
      preview.nativeFinishing = false;
      stopPreview();
      exitNativeRecordingLayout();
      state.exportState = 'idle';
      updateExportBar();
      const errMsg = ev.error || ev.message || '视频导出失败，请重试';
      if (window.LIZI_LOG) window.LIZI_LOG.add('error', 'video-export', errMsg);
      showExportNotice(errMsg, 'err');
    }
  }

  async function startAndroidNativeExport(nativeApi) {
    stopPreview();
    pauseMainPlayerIfNeeded();
    clearExportNotice();

    preview.nativeRecording = true;
    preview.nativeFinishing = false;
    state.exportState = 'running';
    state.exportStage = 'preparing';
    state.exportProgress = 0;
    state.exportElapsed = 0;
    state.exportTotal = Math.max(MIN_CLIP_SEC, state.endSec - state.startSec);
    state.exportOutputPath = '';
    state.exportOutputUri = '';
    state.exportMsg = '正在展开全屏录制画布…';
    updateExportBar();

    /* 展开纯净无遮挡的全屏录制画布，让 PixelCopy 采集最高清晰度、无边框无角标的干净画面 */
    if (root) root.classList.add('is-native-recording');
    window.__liziNativeExportEvent = handleAndroidNativeEvent;

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    fitStageBox();
    await new Promise((r) => setTimeout(r, 180));

    if (!preview.nativeRecording || state.exportState !== 'running') {
      exitNativeRecordingLayout();
      return;
    }

    const ok = await startPreview(state.startSec);
    if (!ok || !preview.nativeRecording) {
      preview.nativeRecording = false;
      preview.nativeFinishing = false;
      exitNativeRecordingLayout();
      state.exportState = 'idle';
      updateExportBar();
      return;
    }

    /* 取实际开始播放时刻的音频偏移，确保音画毫秒级对齐 */
    const clipLen = Math.max(MIN_CLIP_SEC, state.endSec - state.startSec);
    const actualAudioStart = (preview.audio && Number.isFinite(preview.audio.currentTime) && preview.audio.currentTime >= 0)
      ? preview.audio.currentTime
      : Math.max(0, state.startSec - (state.clipStartMs || 0) / 1000);
    const actualAudioEnd = actualAudioStart + clipLen;

    let absAudioUrl = '';
    try {
      if (state.audioUrl && !/^blob:/i.test(state.audioUrl)) {
        absAudioUrl = new URL(state.audioUrl, location.origin).href;
      }
    } catch {
      absAudioUrl = '';
    }

    const box = dom.stageBox ? dom.stageBox.getBoundingClientRect() : null;
    if (!box || box.width < 16 || box.height < 16) {
      preview.nativeRecording = false;
      preview.nativeFinishing = false;
      stopPreview();
      exitNativeRecordingLayout();
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice('预览画布尺寸未就绪，请重试', 'err');
      return;
    }

    const cfg = {
      width: state.width,
      height: state.height,
      fps: state.fps,
      left: box.left,
      top: box.top,
      right: box.right,
      bottom: box.bottom,
      vw: window.innerWidth || document.documentElement.clientWidth || 1,
      vh: window.innerHeight || document.documentElement.clientHeight || 1,
      audioUrl: absAudioUrl,
      audioStartSec: actualAudioStart,
      audioEndSec: actualAudioEnd,
      filename: currentExportFilename(),
    };

    state.exportStage = 'recording';
    state.exportMsg = '正在硬件录制 MP4（请保持前台）…';
    renderExportProgress();

    try {
      const started = nativeApi.startNativeVideoRecord(JSON.stringify(cfg));
      if (started === false) {
        throw new Error('原生录制器拒绝启动');
      }
    } catch (e) {
      preview.nativeRecording = false;
      preview.nativeFinishing = false;
      stopPreview();
      exitNativeRecordingLayout();
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice(`启动手机硬件录制失败：${(e && e.message) || '未知错误'}`, 'err');
    }
  }

  function finishAndroidNativeExport() {
    if (!preview.nativeRecording || preview.nativeFinishing) return;
    preview.nativeFinishing = true;
    stopPreview();
    exitNativeRecordingLayout();
    state.exportStage = 'encoding';
    state.exportProgress = 0.82;
    state.exportMsg = '正在合成音视频并存入相册…';
    renderExportProgress();
    const nativeApi = getAndroidNativeExport();
    if (nativeApi && typeof nativeApi.finishNativeVideoRecord === 'function') {
      try { nativeApi.finishNativeVideoRecord(); } catch { /* 忽略 */ }
    }
  }

  /* ---- 手机 / 非桌面网页端 MediaRecorder 实时录制 ---- */
  function findPreviewCanvas() {
    const frame = dom.previewFrame;
    if (!frame) return null;
    let doc = null;
    try { doc = frame.contentDocument; } catch { doc = null; }
    if (!doc) return null;
    const list = Array.from(doc.querySelectorAll('canvas'));
    let best = null;
    let bestArea = 0;
    for (const c of list) {
      const r = c.getBoundingClientRect();
      const area = (r.width || c.width || 0) * (r.height || c.height || 0);
      if (area > bestArea) {
        bestArea = area;
        best = c;
      }
    }
    return best;
  }

  function pickRecorderMime() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
      return '';
    }
    const candidates = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    for (const m of candidates) {
      try { if (MediaRecorder.isTypeSupported(m)) return m; } catch { /* 忽略 */ }
    }
    return '';
  }

  async function startWebExport() {
    const canvas = findPreviewCanvas();
    if (!canvas) {
      showExportNotice('该形态为 HTML 排版形态，请使用电脑客户端一键离线导出 MP4；或切换为 3D/画布形态在手机直接录制', 'warn');
      return;
    }
    if (typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
      showExportNotice('当前浏览器内核不支持画布实时录制，建议使用电脑客户端一键导出 MP4', 'warn');
      return;
    }

    stopPreview();
    revokeWebDownload();
    ensurePreviewAudioGraph();

    let vStream;
    try {
      vStream = canvas.captureStream(state.fps);
    } catch (e) {
      showExportNotice(`无法捕获形态画布：${(e && e.message) || '跨域或设备受限'}`, 'err');
      return;
    }

    const tracks = [];
    vStream.getVideoTracks().forEach((t) => tracks.push(t));
    if (preview.streamDest && preview.streamDest.stream) {
      preview.streamDest.stream.getAudioTracks().forEach((t) => tracks.push(t));
    }
    const combined = new MediaStream(tracks);

    const mime = pickRecorderMime();
    let rec;
    try {
      rec = mime ? new MediaRecorder(combined, { mimeType: mime }) : new MediaRecorder(combined);
    } catch (e) {
      vStream.getTracks().forEach((t) => t.stop());
      showExportNotice(`启动录制器失败：${(e && e.message) || '格式不受支持'}`, 'err');
      return;
    }

    preview.recorder = rec;
    preview.recordingChunks = [];
    preview.recordingCanceled = false;

    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) preview.recordingChunks.push(ev.data);
    };

    rec.onstop = async () => {
      vStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* 忽略 */ } });
      const wasCanceled = preview.recordingCanceled;
      const chunks = preview.recordingChunks.slice();
      preview.recorder = null;
      preview.recordingChunks = [];

      if (wasCanceled) {
        state.exportState = 'idle';
        updateExportBar();
        showExportNotice('已取消录制', 'warn');
        return;
      }

      const finalMime = rec.mimeType || mime || 'video/webm';
      const ext = finalMime.includes('mp4') ? '.mp4' : '.webm';
      const fileName = currentExportFilename() + ext;
      const blob = new Blob(chunks, { type: finalMime });
      const blobUrl = URL.createObjectURL(blob);
      state.webDownloadUrl = blobUrl;
      state.webDownloadName = fileName;

      /* 1. 预留安卓原生壳 MediaStore 一键存相册桥接 */
      let savedNative = false;
      try {
        if (window.__liziNative && typeof window.__liziNative.saveVideoToGallery === 'function') {
          const nativeRes = await window.__liziNative.saveVideoToGallery(blob, fileName, finalMime);
          if (nativeRes !== false) savedNative = true;
        }
      } catch {
        savedNative = false;
      }

      /* 2. 否则尝试系统分享（手机端可直接存至相册），不支持则触发浏览器下载 */
      let shared = savedNative;
      if (!shared) {
        try {
          if (typeof File === 'function' && navigator.share && navigator.canShare) {
            const file = new File([blob], fileName, { type: finalMime });
            if (navigator.canShare({ files: [file] })) {
              await navigator.share({ files: [file], title: fileName });
              shared = true;
            }
          }
        } catch (err) {
          if (err && err.name === 'AbortError') shared = true; // 用户主动收起系统分享面板
        }
      }

      if (!shared) triggerWebDownload();

      state.exportState = 'done';
      state.exportProgress = 1;
      state.exportOutputPath = fileName;
      updateExportBar();
    };

    state.exportState = 'running';
    state.exportStage = 'recording';
    state.exportProgress = 0;
    state.exportElapsed = 0;
    state.exportTotal = state.endSec - state.startSec;
    state.exportMsg = '正在实时录制画面与音频…';
    updateExportBar();

    const ok = await startPreview(state.startSec);
    if (!ok) {
      preview.recordingCanceled = true;
      preview.recorder = null;
      vStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* 忽略 */ } });
      state.exportState = 'idle';
      updateExportBar();
      return;
    }

    try {
      rec.start(250);
    } catch (e) {
      stopPreview();
      preview.recorder = null;
      vStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* 忽略 */ } });
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice(`录制启动失败：${(e && e.message) || '未知错误'}`, 'err');
    }
  }

  function finishWebRecording() {
    stopPreview();
    if (preview.recorder && preview.recorder.state !== 'inactive') {
      try { preview.recorder.stop(); } catch { /* 忽略 */ }
    }
  }

  function triggerWebDownload() {
    if (!state.webDownloadUrl) return;
    const a = document.createElement('a');
    a.href = state.webDownloadUrl;
    a.download = state.webDownloadName || 'lizi-export.webm';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function cancelExport() {
    if (state.exportState !== 'running') return;
    const desktopApi = getDesktopExport();
    if (desktopApi) {
      state.exportMsg = '正在取消导出…';
      renderExportProgress();
      try { await desktopApi.cancel(); } catch { /* 忽略 */ }
    } else if (preview.nativeRecording) {
      preview.nativeRecording = false;
      preview.nativeFinishing = false;
      stopPreview();
      exitNativeRecordingLayout();
      const nativeApi = getAndroidNativeExport();
      if (nativeApi && typeof nativeApi.cancelNativeVideoRecord === 'function') {
        try { nativeApi.cancelNativeVideoRecord(); } catch { /* 忽略 */ }
      }
      state.exportState = 'idle';
      updateExportBar();
      showExportNotice('已取消视频导出', 'warn');
    } else if (preview.recorder) {
      preview.recordingCanceled = true;
      finishWebRecording();
    }
  }

  /* ------------------------------------------------------------------ *
   * 能力检测
   * ------------------------------------------------------------------ */
  async function checkCapabilities() {
    const desktopApi = getDesktopExport();
    const androidApi = !desktopApi ? getAndroidNativeExport() : null;
    if (!desktopApi || typeof desktopApi.checkCapabilities !== 'function') {
      state.caps = {
        desktop: false,
        androidNative: !!androidApi,
        ffmpeg: false,
        ffmpegPath: '',
        autoDownload: false,
        checked: true,
      };
      renderHeadBadge();
      updateLayoutStageHint();
      updateExportBar();
      return;
    }
    try {
      const c = await desktopApi.checkCapabilities();
      state.caps = {
        desktop: true,
        androidNative: false,
        ffmpeg: !!(c && c.ffmpeg),
        ffmpegPath: (c && c.ffmpegPath) || '',
        autoDownload: !!(c && c.autoDownload),
        checked: true,
      };
    } catch {
      state.caps = { desktop: true, androidNative: false, ffmpeg: false, ffmpegPath: '', autoDownload: false, checked: true };
    }
    renderHeadBadge();
    updateLayoutStageHint();
    updateExportBar();
  }

  /* ------------------------------------------------------------------ *
   * 在线搜索 & 本地列表
   * ------------------------------------------------------------------ */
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
      if (plat === 'netease') {
        res = await A.search(q, 24);
      } else if (plat === 'qq') {
        res = await A.qqSearch(q, 24);
      } else {
        res = await A.srcSearch(plat, q, 24);
      }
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
   * DOM 构建
   * ------------------------------------------------------------------ */
  function buildDom() {
    const el = document.createElement('div');
    el.id = 'lizi-video-export';
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', '视频导出工坊');

    el.innerHTML = `
      <header class="vexp__head">
        <div class="vexp__brand">
          <span class="vexp__logo" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="8.5" width="18" height="11.5" rx="2"/>
              <path d="M3 8.5 19.6 4.8a1.5 1.5 0 0 1 1.8 1.1l.4 1.8L3 8.5z"/>
              <path d="m7.2 7.5 1.8-2.3"/><path d="m12.8 6.3 1.8-2.3"/>
              <path d="m10.5 12.1 4.2 2.2-4.2 2.2z"/>
            </svg>
          </span>
          <div class="vexp__titles">
            <h2 class="vexp__title">视频导出工坊</h2>
            <p class="vexp__sub">选歌 · 歌词框选片段 · 实时调参 · 一键生成 MP4</p>
          </div>
        </div>
        <div class="vexp__head-right">
          <span class="vexp__badge" id="vexp-cap-badge">
            <span class="vexp__badge-dot" aria-hidden="true"></span>
            <span id="vexp-cap-text">检测环境中…</span>
          </span>
          <button type="button" class="vexp__close" id="vexp-close" aria-label="关闭">×</button>
        </div>
      </header>

      <div class="vexp__body">
        <!-- 左栏：4 步控制面板 -->
        <aside class="vexp__sidebar">
          <!-- ① 选择歌曲 -->
          <section class="vexp-card" data-card="song">
            <button type="button" class="vexp-card__head" data-toggle-card="song">
              <span class="vexp-card__head-l">
                <span class="vexp-card__num">01</span>
                <span class="vexp-card__title">选择歌曲</span>
              </span>
              <span class="vexp-card__meta" id="vexp-meta-song">未选曲</span>
              <svg class="vexp-card__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <div class="vexp-card__body">
              <div class="vexp-songcard" id="vexp-songcard"></div>

              <div class="vexp-tabs" role="tablist" aria-label="曲目来源">
                <button type="button" class="vexp-tab is-on" data-srctab="queue" role="tab">当前队列</button>
                <button type="button" class="vexp-tab" data-srctab="search" role="tab">在线搜索</button>
                <button type="button" class="vexp-tab" data-srctab="local" role="tab">本地音乐</button>
              </div>

              <div id="vexp-search-panel" hidden>
                <div class="vexp-platpills" id="vexp-platpills" style="margin-bottom:8px;">
                  ${SEARCH_PLATS.map((p) => `<button type="button" class="vexp-pill${p.id === 'netease' ? ' is-on' : ''}" data-plat="${p.id}">${esc(p.name)}</button>`).join('')}
                </div>
                <div class="vexp-searchbar">
                  <input type="search" class="vexp-input" id="vexp-search-inp" placeholder="输入歌名或歌手搜索…" autocomplete="off" spellcheck="false">
                  <button type="button" class="vexp-btn vexp-btn--accent" id="vexp-search-go">搜索</button>
                </div>
              </div>

              <div id="vexp-local-panel" hidden>
                <div class="vexp-searchbar">
                  <input type="search" class="vexp-input" id="vexp-local-inp" placeholder="筛选本地歌曲…" autocomplete="off" spellcheck="false">
                </div>
              </div>

              <div class="vexp-tracklist" id="vexp-tracklist"></div>
            </div>
          </section>

          <!-- ② 选择时间段 -->
          <section class="vexp-card" data-card="time">
            <button type="button" class="vexp-card__head" data-toggle-card="time">
              <span class="vexp-card__head-l">
                <span class="vexp-card__num">02</span>
                <span class="vexp-card__title">选择时间段</span>
              </span>
              <span class="vexp-card__meta" id="vexp-meta-time">00:00 - 00:30</span>
              <svg class="vexp-card__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <div class="vexp-card__body">
              <div class="vexp-timegrid">
                <div class="vexp-field">
                  <label for="vexp-start-inp">开始时间</label>
                  <input type="text" class="vexp-timeinput" id="vexp-start-inp" value="00:00.0" spellcheck="false">
                </div>
                <div class="vexp-field">
                  <label for="vexp-end-inp">结束时间</label>
                  <input type="text" class="vexp-timeinput" id="vexp-end-inp" value="00:30.0" spellcheck="false">
                </div>
                <span class="vexp-durpill" id="vexp-clip-dur">30.0s</span>
              </div>

              <div class="vexp-dualrange" id="vexp-dualrange">
                <div class="vexp-dualrange__track">
                  <div class="vexp-dualrange__fill" id="vexp-range-fill"></div>
                </div>
                <div class="vexp-dualrange__playhead" id="vexp-range-head"></div>
                <input type="range" id="vexp-range-start" min="0" max="180" step="0.1" value="0" aria-label="开始时间">
                <input type="range" id="vexp-range-end" min="0" max="180" step="0.1" value="30" aria-label="结束时间">
              </div>

              <div class="vexp-quickrow">
                <div class="vexp-quickbtns">
                  <button type="button" class="vexp-pill" data-qdur="15">15秒</button>
                  <button type="button" class="vexp-pill" data-qdur="30">30秒</button>
                  <button type="button" class="vexp-pill" data-qdur="45">45秒</button>
                </div>
                <button type="button" class="vexp-btn vexp-btn--sm vexp-btn--accent" id="vexp-audition-btn">▶ 试听选中片段</button>
              </div>

              <div class="vexp-lrchead">
                <span class="vexp-lrchint">点击歌词设起点，再点后续句设终点；悬停可点「起/终」</span>
              </div>
              <div class="vexp-lyrics" id="vexp-lyrics"></div>
            </div>
          </section>

          <!-- ③ 选择形态 & 实时参数调节 -->
          <section class="vexp-card" data-card="stage">
            <button type="button" class="vexp-card__head" data-toggle-card="stage">
              <span class="vexp-card__head-l">
                <span class="vexp-card__num">03</span>
                <span class="vexp-card__title">选择形态与参数</span>
              </span>
              <span class="vexp-card__meta" id="vexp-meta-stage">—</span>
              <svg class="vexp-card__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <div class="vexp-card__body">
              <input type="search" class="vexp-input" id="vexp-stage-search" placeholder="搜索形态名称或编号…" autocomplete="off" spellcheck="false">
              <div class="vexp-stagelist" id="vexp-stagelist"></div>

              <div class="vexp-params" id="vexp-params">
                <div class="vexp-params__head">
                  <span class="vexp-params__title" id="vexp-params-title">形态实时参数</span>
                  <button type="button" class="vexp-btn vexp-btn--sm" id="vexp-params-reset">恢复默认</button>
                </div>
                <p class="vexp-params__hint" id="vexp-params-hint" hidden></p>
                <div class="vexp-params__list" id="vexp-params-list"></div>
                <div class="vexp-params__foot">
                  <label class="vexp-check">
                    <input type="checkbox" id="vexp-sync-save">
                    <span>同步写入本形态存档</span>
                  </label>
                </div>
              </div>
            </div>
          </section>

          <!-- ④ 画面规格与字幕 -->
          <section class="vexp-card" data-card="spec">
            <button type="button" class="vexp-card__head" data-toggle-card="spec">
              <span class="vexp-card__head-l">
                <span class="vexp-card__num">04</span>
                <span class="vexp-card__title">画面规格与字幕</span>
              </span>
              <span class="vexp-card__meta" id="vexp-meta-spec">1920×1080 · 30fps</span>
              <svg class="vexp-card__chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <div class="vexp-card__body">
              <div class="vexp-presets" id="vexp-presets">
                ${PRESETS.map((p) => `
                  <button type="button" class="vexp-preset${p.id === state.presetId ? ' is-on' : ''}" data-preset="${p.id}">
                    <span class="vexp-preset__t">${esc(p.name)}</span>
                    <span class="vexp-preset__s">${esc(p.sub)}</span>
                  </button>`).join('')}
              </div>

              <div class="vexp-specrow">
                <div class="vexp-field">
                  <label>导出帧率</label>
                  <div class="vexp-seg" id="vexp-fps-seg">
                    <button type="button" class="is-on" data-fps="30">30 fps</button>
                    <button type="button" data-fps="60">60 fps</button>
                  </div>
                </div>
                <div class="vexp-field">
                  <label>底部黑底字幕条</label>
                  <div class="vexp-seg" id="vexp-sub-seg">
                    <button type="button" class="${state.subtitleMode === 'off' ? 'is-on' : ''}" data-sub="off">关</button>
                    <button type="button" class="${state.subtitleMode === 'bilingual' ? 'is-on' : ''}" data-sub="bilingual">双语</button>
                    <button type="button" class="${state.subtitleMode === 'orig' ? 'is-on' : ''}" data-sub="orig">原文</button>
                  </div>
                </div>
              </div>
              <div class="vexp-field" style="margin-top:8px;">
                <label>形态自带歌词</label>
                <div class="vexp-seg" id="vexp-stage-lrc-seg">
                  <button type="button" class="${!state.hideStageLyrics ? 'is-on' : ''}" data-stage-lrc="on">显示</button>
                  <button type="button" class="${state.hideStageLyrics ? 'is-on' : ''}" data-stage-lrc="off">关闭（纯画面）</button>
                </div>
              </div>
            </div>
          </section>
        </aside>

        <!-- 右栏：自适应画幅实时预览 + 试听条 + 导出区 -->
        <main class="vexp__studio">
          <div class="vexp-stagewrap" id="vexp-stagewrap">
            <div class="vexp-stagebox" id="vexp-stagebox">
              <iframe class="vexp-preview__frame" id="vexp-preview-frame" title="形态实时预览" allow="autoplay"></iframe>
              <div class="vexp-stagebadge" id="vexp-stagebadge">1920×1080 · 30fps</div>
              <div class="vexp-sub" id="vexp-sub" hidden aria-hidden="true">
                <p class="vexp-sub__line vexp-sub__line--orig" id="vexp-sub-orig" hidden></p>
                <p class="vexp-sub__line vexp-sub__line--tr" id="vexp-sub-tr" hidden></p>
              </div>
              <div class="vexp-stageempty" id="vexp-stageempty">正在准备形态预览…</div>
            </div>
          </div>

          <div class="vexp-transport">
            <button type="button" class="vexp-playbtn" id="vexp-play-btn">▶ 试听片段</button>
            <div class="vexp-scrub">
              <div class="vexp-scrub__top">
                <span class="vexp-scrub__lyric" id="vexp-scrub-lyric">准备就绪，点左侧试听或框选歌词</span>
                <span class="vexp-scrub__time" id="vexp-scrub-time">00:00.0 / 00:30.0</span>
              </div>
              <div class="vexp-scrub__bar" id="vexp-scrub-bar" title="点击跳转片段进度">
                <div class="vexp-scrub__fill" id="vexp-scrub-fill"></div>
              </div>
            </div>
          </div>

          <div class="vexp-exportbar" id="vexp-exportbar">
            <div class="vexp-notice" id="vexp-notice" hidden>
              <span id="vexp-notice-text"></span>
              <button type="button" class="vexp-linkbtn" id="vexp-notice-close">关闭</button>
            </div>

            <!-- 空闲态 -->
            <div class="vexp-exportbar__idle" id="vexp-bar-idle">
              <div class="vexp-exportbar__meta">
                <div class="vexp-fnrow">
                  <label for="vexp-fn-input">文件名</label>
                  <input type="text" class="vexp-fninput" id="vexp-fn-input" placeholder="输出文件名" spellcheck="false">
                  <span class="vexp-fnext" id="vexp-fn-ext">.mp4</span>
                </div>
                <div class="vexp-summary" id="vexp-summary">1920×1080 · 30fps · 30.0s · MP4</div>
                <div class="vexp-layouthint" id="vexp-layout-hint" hidden>当前形态为排版形态，建议使用电脑端导出高清 MP4</div>
              </div>
              <button type="button" class="vexp-cta" id="vexp-export-btn">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>
                </svg>
                <span>一键生成并保存视频</span>
              </button>
            </div>

            <!-- 导出进度态 -->
            <div class="vexp-progress" id="vexp-bar-progress" hidden>
              <div class="vexp-progress__top">
                <span class="vexp-progress__msg" id="vexp-prog-msg">正在准备导出…</span>
                <span class="vexp-progress__stat" id="vexp-prog-stat">0%</span>
              </div>
              <div class="vexp-progress__bar">
                <div class="vexp-progress__fill" id="vexp-prog-fill"></div>
              </div>
              <div class="vexp-progress__foot">
                <span id="vexp-prog-time">0.0s / 30.0s</span>
                <div class="vexp-progress__acts">
                  <button type="button" class="vexp-btn vexp-btn--sm" id="vexp-bg-btn" hidden>后台渲染</button>
                  <button type="button" class="vexp-btn vexp-btn--sm" id="vexp-cancel-btn">取消导出</button>
                </div>
              </div>
            </div>

            <!-- 导出完成态 -->
            <div class="vexp-done" id="vexp-bar-done" hidden>
              <div class="vexp-done__info">
                <span class="vexp-done__ico" aria-hidden="true">✓</span>
                <div class="vexp-done__text">
                  <span class="vexp-done__title">视频已生成并保存</span>
                  <span class="vexp-done__path" id="vexp-done-path"></span>
                </div>
              </div>
              <div class="vexp-done__acts">
                <button type="button" class="vexp-btn vexp-btn--accent" id="vexp-play-output">直接播放</button>
                <button type="button" class="vexp-btn" id="vexp-open-folder">打开所在文件夹</button>
                <button type="button" class="vexp-btn vexp-btn--accent" id="vexp-web-redl" hidden>重新保存视频</button>
                <button type="button" class="vexp-btn" id="vexp-continue-btn">继续导出</button>
              </div>
            </div>
          </div>
        </main>
      </div>
    `;

    document.body.appendChild(el);
    root = el;

    const q = (id) => el.querySelector('#' + id);
    dom = {
      capBadge: q('vexp-cap-badge'),
      capText: q('vexp-cap-text'),
      closeBtn: q('vexp-close'),

      metaSong: q('vexp-meta-song'),
      metaTime: q('vexp-meta-time'),
      metaStage: q('vexp-meta-stage'),
      metaSpec: q('vexp-meta-spec'),

      songCard: q('vexp-songcard'),
      searchPanel: q('vexp-search-panel'),
      platPills: q('vexp-platpills'),
      searchInp: q('vexp-search-inp'),
      searchGo: q('vexp-search-go'),
      localPanel: q('vexp-local-panel'),
      localInp: q('vexp-local-inp'),
      trackList: q('vexp-tracklist'),

      startInp: q('vexp-start-inp'),
      endInp: q('vexp-end-inp'),
      clipDur: q('vexp-clip-dur'),
      rangeFill: q('vexp-range-fill'),
      rangeHead: q('vexp-range-head'),
      rangeStart: q('vexp-range-start'),
      rangeEnd: q('vexp-range-end'),
      auditionBtn: q('vexp-audition-btn'),
      lyricsBox: q('vexp-lyrics'),

      stageSearch: q('vexp-stage-search'),
      stageList: q('vexp-stagelist'),
      paramsBox: q('vexp-params'),
      paramsTitle: q('vexp-params-title'),
      paramsHint: q('vexp-params-hint'),
      paramsList: q('vexp-params-list'),
      paramsReset: q('vexp-params-reset'),
      syncSave: q('vexp-sync-save'),

      presetsBox: q('vexp-presets'),
      fpsSeg: q('vexp-fps-seg'),
      subSeg: q('vexp-sub-seg'),
      stageLrcSeg: q('vexp-stage-lrc-seg'),

      stageWrap: q('vexp-stagewrap'),
      stageBox: q('vexp-stagebox'),
      previewFrame: q('vexp-preview-frame'),
      stageBadge: q('vexp-stagebadge'),
      subBox: q('vexp-sub'),
      subOrig: q('vexp-sub-orig'),
      subTr: q('vexp-sub-tr'),
      stageEmpty: q('vexp-stageempty'),

      playBtn: q('vexp-play-btn'),
      scrubLyric: q('vexp-scrub-lyric'),
      scrubTime: q('vexp-scrub-time'),
      scrubBar: q('vexp-scrub-bar'),
      scrubFill: q('vexp-scrub-fill'),

      exportNotice: q('vexp-notice'),
      exportNoticeText: q('vexp-notice-text'),
      exportNoticeClose: q('vexp-notice-close'),

      barIdle: q('vexp-bar-idle'),
      fnInput: q('vexp-fn-input'),
      fnExt: q('vexp-fn-ext'),
      summary: q('vexp-summary'),
      layoutHint: q('vexp-layout-hint'),
      exportBtn: q('vexp-export-btn'),

      barProgress: q('vexp-bar-progress'),
      progMsg: q('vexp-prog-msg'),
      progStat: q('vexp-prog-stat'),
      progFill: q('vexp-prog-fill'),
      progTime: q('vexp-prog-time'),
      bgBtn: q('vexp-bg-btn'),
      cancelBtn: q('vexp-cancel-btn'),

      barDone: q('vexp-bar-done'),
      donePath: q('vexp-done-path'),
      playOutputBtn: q('vexp-play-output'),
      openFolderBtn: q('vexp-open-folder'),
      webRedlBtn: q('vexp-web-redl'),
      continueBtn: q('vexp-continue-btn'),
    };

    bindEvents();
  }

  /* ------------------------------------------------------------------ *
   * 事件绑定
   * ------------------------------------------------------------------ */
  function bindEvents() {
    /* 根节点隔离，不触发 app.js 全局点击委托 */
    ['click', 'pointerdown', 'mousedown', 'wheel', 'touchstart'].forEach((evt) => {
      root.addEventListener(evt, (e) => { e.stopPropagation(); });
    });

    /* 关闭按钮 */
    dom.closeBtn.addEventListener('click', () => close());

    /* 折叠卡片 */
    root.addEventListener('click', (e) => {
      const head = e.target.closest('[data-toggle-card]');
      if (!head) return;
      const card = head.closest('.vexp-card');
      if (card) card.classList.toggle('is-collapsed');
    });

    /* ① 曲目来源切换 */
    root.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-srctab]');
      if (!tab) return;
      const next = tab.dataset.srctab;
      if (next === state.sourceTab) return;
      state.sourceTab = next;
      root.querySelectorAll('[data-srctab]').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.srctab === next);
      });
      dom.searchPanel.hidden = next !== 'search';
      dom.localPanel.hidden = next !== 'local';
      if (next === 'local' && !state.localLoaded) {
        loadLocalTracks();
      } else {
        renderTrackList();
      }
    });

    /* ① 在线搜索平台选择 */
    dom.platPills.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-plat]');
      if (!btn) return;
      state.searchPlat = btn.dataset.plat;
      dom.platPills.querySelectorAll('[data-plat]').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.plat === state.searchPlat);
      });
      if (state.searchQuery.trim()) runOnlineSearch();
    });

    dom.searchInp.addEventListener('input', () => {
      state.searchQuery = dom.searchInp.value;
    });
    dom.searchInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runOnlineSearch();
      }
    });
    dom.searchGo.addEventListener('click', () => runOnlineSearch());

    dom.localInp.addEventListener('input', () => {
      state.localQuery = dom.localInp.value;
      renderTrackList();
    });

    /* ① 歌曲列表点击 */
    dom.trackList.addEventListener('click', (e) => {
      const row = e.target.closest('.vexp-trackrow[data-idx]');
      if (!row) return;
      const list = activeSourceTrackList();
      const idx = Number(row.dataset.idx);
      if (list[idx]) selectTrack(list[idx]);
    });

    /* ① 重试解析 */
    dom.songCard.addEventListener('click', (e) => {
      if (e.target.closest('[data-retry-track]') && state.track) {
        selectTrack(state.track);
      }
    });

    /* ② 起止时间文本输入 */
    const commitStartInput = () => {
      const v = parseTimeStr(dom.startInp.value);
      if (Number.isFinite(v)) {
        state.lyricAnchorIdx = -1;
        setTimeRange(v, state.endSec, { anchor: 'start' });
      } else {
        renderTimeUI();
      }
    };
    const commitEndInput = () => {
      const v = parseTimeStr(dom.endInp.value);
      if (Number.isFinite(v)) {
        state.lyricAnchorIdx = -1;
        setTimeRange(state.startSec, v, { anchor: 'end' });
      } else {
        renderTimeUI();
      }
    };
    dom.startInp.addEventListener('change', commitStartInput);
    dom.startInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitStartInput(); } });
    dom.endInp.addEventListener('change', commitEndInput);
    dom.endInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitEndInput(); } });

    /* ② 双向范围滑块 */
    dom.rangeStart.addEventListener('input', () => {
      state.lyricAnchorIdx = -1;
      setTimeRange(parseFloat(dom.rangeStart.value), state.endSec, { anchor: 'start' });
    });
    dom.rangeEnd.addEventListener('input', () => {
      state.lyricAnchorIdx = -1;
      setTimeRange(state.startSec, parseFloat(dom.rangeEnd.value), { anchor: 'end' });
    });

    /* ② 快捷时长胶囊 & 试听按钮 */
    root.addEventListener('click', (e) => {
      const qd = e.target.closest('[data-qdur]');
      if (!qd) return;
      applyQuickDuration(Number(qd.dataset.qdur));
    });
    dom.auditionBtn.addEventListener('click', () => togglePreview());
    dom.playBtn.addEventListener('click', () => togglePreview());

    /* ② 交互式歌词框选列表 */
    dom.lyricsBox.addEventListener('click', (e) => {
      const actBtn = e.target.closest('[data-lrc-act]');
      const row = e.target.closest('.vexp-lrcrow[data-lidx]');
      if (!row) return;
      const idx = Number(row.dataset.lidx);
      const line = state.lines[idx];
      if (!line) return;

      if (actBtn) {
        e.stopPropagation();
        const act = actBtn.dataset.lrcAct;
        state.lyricAnchorIdx = -1;
        if (act === 'start') {
          const keepLen = clamp(state.endSec - state.startSec, MIN_CLIP_SEC, MAX_CLIP_SEC);
          const nextEnd = Math.min(songTimelineMax(), line.t + keepLen);
          setTimeRange(line.t, nextEnd, { anchor: 'start' });
        } else if (act === 'end') {
          const targetEnd = Math.min(songTimelineMax(), line.t + (line.dur || 4));
          const nextStart = targetEnd <= state.startSec + MIN_CLIP_SEC
            ? Math.max(songTimelineMin(), targetEnd - 15)
            : state.startSec;
          setTimeRange(nextStart, targetEnd, { anchor: 'end' });
        }
        return;
      }

      /* 两步点选：第一次点设为起点并记录锚点；再点后面任意句设为终点 */
      if (state.lyricAnchorIdx >= 0 && idx > state.lyricAnchorIdx) {
        const startLine = state.lines[state.lyricAnchorIdx];
        const s = startLine ? startLine.t : state.startSec;
        const targetEnd = Math.min(songTimelineMax(), line.t + (line.dur || 4));
        state.lyricAnchorIdx = -1;
        setTimeRange(s, targetEnd, { anchor: 'start' });
      } else {
        state.lyricAnchorIdx = idx;
        const nextEnd = Math.min(
          songTimelineMax(),
          Math.max(line.t + Math.max(line.dur || 4, 15), line.t + Math.min(30, MAX_CLIP_SEC))
        );
        setTimeRange(line.t, nextEnd, { anchor: 'start' });
      }
    });

    /* ③ 形态搜索与选择 */
    dom.stageSearch.addEventListener('input', () => {
      state.stageSearch = dom.stageSearch.value;
      renderStageList();
    });
    dom.stageList.addEventListener('click', (e) => {
      const btn = e.target.closest('.vexp-stageitem[data-sid]');
      if (!btn) return;
      const st = state.stages.find((s) => s.id === btn.dataset.sid);
      if (st && (!state.stage || st.id !== state.stage.id)) {
        loadPreviewStage(st);
      }
    });

    /* ③ 参数恢复默认 & 同步存档勾选 */
    dom.paramsReset.addEventListener('click', () => {
      if (!state.stageSpec || !Array.isArray(state.stageSpec.items)) return;
      const next = {};
      state.stageSpec.items.forEach((it) => {
        if (it && it.key) next[it.key] = defaultValueForItem(it);
      });
      state.stageSettings = next;
      if (state.syncSaveSettings && state.stage) {
        writeSavedStageSettings(state.stage.id, state.stageSettings);
      }
      renderStageParams();
      pushAllStageSettings();
    });
    dom.syncSave.addEventListener('change', () => {
      state.syncSaveSettings = !!dom.syncSave.checked;
      if (state.syncSaveSettings && state.stage) {
        writeSavedStageSettings(state.stage.id, state.stageSettings);
      }
    });

    /* ④ 画面规格、帧率、字幕 */
    dom.presetsBox.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-preset]');
      if (!btn) return;
      const p = PRESETS.find((x) => x.id === btn.dataset.preset);
      if (!p) return;
      state.presetId = p.id;
      state.width = p.w;
      state.height = p.h;
      dom.presetsBox.querySelectorAll('[data-preset]').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.preset === p.id);
      });
      fitStageBox();
      updateStageBadge();
      updateExportBar();
    });

    dom.fpsSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-fps]');
      if (!btn) return;
      state.fps = Number(btn.dataset.fps) === 60 ? 60 : 30;
      dom.fpsSeg.querySelectorAll('[data-fps]').forEach((b) => {
        b.classList.toggle('is-on', Number(b.dataset.fps) === state.fps);
      });
      updateStageBadge();
      updateExportBar();
    });

    dom.subSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sub]');
      if (!btn) return;
      const mode = btn.dataset.sub;
      if (mode !== 'off' && mode !== 'bilingual' && mode !== 'orig') return;
      state.subtitleMode = mode;
      try { localStorage.setItem('lizi.vexp.subtitleMode', mode); } catch { /* ignore */ }
      dom.subSeg.querySelectorAll('[data-sub]').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.sub === mode);
      });
      syncPreviewSubtitle(state.previewPlaying ? state.previewTime : state.startSec);
    });

    if (dom.stageLrcSeg) {
      dom.stageLrcSeg.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-stage-lrc]');
        if (!btn) return;
        const hide = btn.dataset.stageLrc === 'off';
        if (hide === state.hideStageLyrics) return;
        state.hideStageLyrics = hide;
        try { localStorage.setItem('lizi.vexp.hideStageLyrics', hide ? '1' : '0'); } catch { /* ignore */ }
        dom.stageLrcSeg.querySelectorAll('[data-stage-lrc]').forEach((b) => {
          b.classList.toggle('is-on', (b.dataset.stageLrc === 'off') === hide);
        });
        if (state.stage) {
          /* 重载预览形态但保留当前已调参数，彻底清掉形态内部缓存的歌词 DOM/画布文字 */
          loadPreviewStage(state.stage, { keepSettings: true });
        }
      });
    }

    /* 预览进度条点击跳转 */
    dom.scrubBar.addEventListener('click', (e) => {
      if (state.exportState === 'running') return;
      const r = dom.scrubBar.getBoundingClientRect();
      if (!r.width) return;
      const ratio = clamp((e.clientX - r.left) / r.width, 0, 1);
      const t = state.startSec + ratio * (state.endSec - state.startSec);
      if (state.previewPlaying) {
        startPreview(t);
      } else {
        state.previewTime = t;
        postToPreview('tick', { time: t, playing: false });
        syncPreviewSubtitle(t);
        updatePreviewTransportUI(t);
      }
    });

    /* 文件名编辑 */
    dom.fnInput.addEventListener('input', () => {
      state.filenameCustom = true;
      state.filename = dom.fnInput.value;
    });

    /* 导出动作按钮 */
    dom.exportBtn.addEventListener('click', () => startExport());
    if (dom.bgBtn) dom.bgBtn.addEventListener('click', () => minimizeToBackground());
    dom.cancelBtn.addEventListener('click', () => cancelExport());
    dom.exportNoticeClose.addEventListener('click', () => clearExportNotice());

    dom.playOutputBtn.addEventListener('click', async () => {
      const desktopApi = getDesktopExport();
      if (desktopApi && typeof desktopApi.openFile === 'function' && state.exportOutputPath) {
        try {
          const res = await desktopApi.openFile(state.exportOutputPath);
          if (res && res.ok === false && res.error) {
            showExportNotice(`无法直接播放视频：${res.error}`, 'warn');
          }
        } catch (e) {
          showExportNotice(`无法直接播放视频：${(e && e.message) || '未知错误'}`, 'warn');
        }
        return;
      }
      const androidApi = getAndroidNativeExport();
      if (androidApi && typeof androidApi.openVideoUri === 'function' && state.exportOutputUri) {
        const ok = androidApi.openVideoUri(state.exportOutputUri);
        if (!ok) showExportNotice('未找到可播放 MP4 的系统播放器，请在系统相册中查看', 'warn');
      }
    });
    dom.openFolderBtn.addEventListener('click', () => {
      const desktopApi = getDesktopExport();
      if (desktopApi && typeof desktopApi.openFolder === 'function' && state.exportOutputPath) {
        desktopApi.openFolder(state.exportOutputPath).catch(() => {});
        return;
      }
      const androidApi = getAndroidNativeExport();
      if (androidApi && typeof androidApi.shareVideoUri === 'function' && state.exportOutputUri) {
        androidApi.shareVideoUri(state.exportOutputUri, currentExportFilename());
      }
    });
    dom.webRedlBtn.addEventListener('click', () => triggerWebDownload());
    dom.continueBtn.addEventListener('click', () => {
      state.exportState = 'idle';
      clearExportNotice();
      updateExportBar();
    });

    /* 预览画幅自适应监听 */
    if (typeof ResizeObserver === 'function') {
      stageResizeObs = new ResizeObserver(() => fitStageBox());
      stageResizeObs.observe(dom.stageWrap);
    }
    window.addEventListener('resize', () => { if (state.open) fitStageBox(); });
  }

  function onGlobalKeydown(e) {
    if (!state.open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (state.exportState === 'running') {
        if (state.caps.desktop) {
          minimizeToBackground();
        } else {
          showExportNotice('正在导出视频，请先点「取消导出」再关闭窗口', 'warn');
        }
      } else {
        close();
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * 渲染函数群
   * ------------------------------------------------------------------ */
  function renderHeadBadge() {
    if (!dom.capBadge || !dom.capText) return;
    dom.capBadge.classList.remove('is-ok', 'is-warn', 'is-web', 'is-auto');
    if (state.caps.desktop) {
      if (state.caps.ffmpeg) {
        dom.capBadge.classList.add('is-ok');
        dom.capText.textContent = '导出引擎就绪';
        dom.capBadge.title = state.caps.ffmpegPath ? `ffmpeg: ${state.caps.ffmpegPath}` : '导出引擎已就绪';
      } else if (state.caps.autoDownload) {
        dom.capBadge.classList.add('is-auto');
        dom.capText.textContent = '首次导出自动准备组件';
        dom.capBadge.title = '首次导出时自动从国内镜像获取精简编码组件，无需手动安装';
      } else {
        dom.capBadge.classList.add('is-warn');
        dom.capText.textContent = '未检测到 ffmpeg';
        dom.capBadge.title = '未检测到 ffmpeg，无法在桌面端离线合成 MP4';
      }
    } else if (state.caps.androidNative) {
      dom.capBadge.classList.add('is-ok');
      dom.capText.textContent = '硬件 MP4 就绪';
      dom.capBadge.title = '支持全部视觉形态（含 3D/排版/字幕），硬件编码直存系统相册';
    } else {
      dom.capBadge.classList.add('is-web');
      dom.capText.textContent = '网页/手机实时录制';
      dom.capBadge.title = '浏览器/移动端支持画布形态实时录制';
    }
  }

  function renderSongCard() {
    if (!dom.songCard) return;
    const tr = state.track;
    if (!tr) {
      dom.songCard.innerHTML = `
        <div class="vexp-songcard__art">♪</div>
        <div class="vexp-songcard__info">
          <div class="vexp-songcard__name">尚未选择歌曲</div>
          <div class="vexp-songcard__status">请从下方队列、搜索或本地音乐选择一首歌</div>
        </div>`;
      if (dom.metaSong) dom.metaSong.textContent = '未选曲';
      return;
    }

    const cover = coverUrlOf(tr.cover, 160);
    const plat = SOURCE_LABELS[tr.source || 'netease'] || tr.source || '网易云';
    let statusCls = '';
    let statusHtml = '';
    if (state.resolving) {
      statusHtml = '正在解析直链与歌词…';
    } else if (state.resolveError) {
      statusCls = ' is-err';
      statusHtml = `${esc(state.resolveError)} <button type="button" class="vexp-linkbtn" data-retry-track="1">重试</button>`;
    } else {
      statusCls = ' is-ok';
      const lrcTag = state.lines.length
        ? (state.lyricFormat === 'yrc' ? `逐字歌词 ${state.lines.length} 句` : `LRC 歌词 ${state.lines.length} 句`)
        : '无歌词（纯音乐）';
      statusHtml = `已就绪 · ${fmtTimeShort(state.duration)} · ${lrcTag}`;
    }

    dom.songCard.innerHTML = `
      <div class="vexp-songcard__art">
        ${cover ? `<img src="${esc(cover)}" alt="" loading="lazy">` : '♪'}
      </div>
      <div class="vexp-songcard__info">
        <div class="vexp-songcard__name" title="${esc(tr.name)}">${esc(tr.name)}</div>
        <div class="vexp-songcard__meta">
          <span class="vexp-plattag">${esc(plat)}</span>
          <span>${esc(tr.artists)}</span>
        </div>
        <div class="vexp-songcard__status${statusCls}">${statusHtml}</div>
      </div>`;

    if (dom.metaSong) dom.metaSong.textContent = tr.name;
  }

  function activeSourceTrackList() {
    if (state.sourceTab === 'queue') {
      const P = getPlayer();
      return (P && P.state && Array.isArray(P.state.queue)) ? P.state.queue : [];
    }
    if (state.sourceTab === 'search') {
      return state.searchTracks || [];
    }
    const kw = String(state.localQuery || '').trim().toLowerCase();
    if (!kw) return state.localTracks || [];
    return (state.localTracks || []).filter((t) =>
      `${t.name || ''} ${t.artists || ''} ${t.fileName || ''}`.toLowerCase().includes(kw)
    );
  }

  function renderTrackList() {
    if (!dom.trackList) return;
    if (state.sourceTab === 'search' && state.searchLoading) {
      dom.trackList.innerHTML = `<div class="vexp-empty">正在搜索「${esc(state.searchQuery)}」…</div>`;
      return;
    }
    if (state.sourceTab === 'search' && state.searchError) {
      dom.trackList.innerHTML = `<div class="vexp-empty">${esc(state.searchError)}</div>`;
      return;
    }

    const list = activeSourceTrackList();
    if (!list.length) {
      const msg = state.sourceTab === 'queue'
        ? '当前播放队列为空，可切到「在线搜索」或「本地音乐」选歌'
        : state.sourceTab === 'search'
          ? '输入歌名或歌手后点搜索'
          : '本地音乐库暂无曲目';
      dom.trackList.innerHTML = `<div class="vexp-empty">${esc(msg)}</div>`;
      return;
    }

    const curKey = trackKey(state.track);
    dom.trackList.innerHTML = list.map((t, i) => {
      const k = trackKey(t);
      const on = k && k === curKey;
      const cover = coverUrlOf(t.cover, 80);
      const dur = trackDurationSec(t);
      const artists = normalizeArtists(t.artists || t.artist || t.singer);
      const plat = SOURCE_LABELS[t.source || 'netease'] || '';
      return `
        <button type="button" class="vexp-trackrow${on ? ' is-on' : ''}" data-idx="${i}" data-key="${esc(k)}">
          ${cover
            ? `<img class="vexp-trackrow__img" src="${esc(cover)}" alt="" loading="lazy">`
            : `<span class="vexp-trackrow__ph">♪</span>`}
          <span class="vexp-trackrow__text">
            <span class="vexp-trackrow__name">${esc(t.name || '未命名')}</span>
            <span class="vexp-trackrow__sub">${esc(plat ? `${plat} · ${artists}` : artists)}</span>
          </span>
          <span class="vexp-trackrow__dur">${dur ? fmtTimeShort(dur) : ''}</span>
        </button>`;
    }).join('');
  }

  function renderTrackListsActive() {
    if (!dom.trackList) return;
    const curKey = trackKey(state.track);
    dom.trackList.querySelectorAll('.vexp-trackrow').forEach((row) => {
      row.classList.toggle('is-on', !!curKey && row.dataset.key === curKey);
    });
  }

  function renderTimeUI() {
    const lo = songTimelineMin();
    const hi = songTimelineMax();
    const span = Math.max(1, hi - lo);

    if (dom.startInp && document.activeElement !== dom.startInp) {
      dom.startInp.value = fmtTimeTenths(state.startSec);
    }
    if (dom.endInp && document.activeElement !== dom.endInp) {
      dom.endInp.value = fmtTimeTenths(state.endSec);
    }

    const clipLen = Math.max(0, state.endSec - state.startSec);
    if (dom.clipDur) dom.clipDur.textContent = `${clipLen.toFixed(1)}s`;
    if (dom.metaTime) dom.metaTime.textContent = `${fmtTimeShort(state.startSec)} - ${fmtTimeShort(state.endSec)}`;

    if (dom.rangeStart && dom.rangeEnd) {
      dom.rangeStart.min = String(lo);
      dom.rangeStart.max = String(hi);
      dom.rangeStart.value = String(state.startSec);
      dom.rangeEnd.min = String(lo);
      dom.rangeEnd.max = String(hi);
      dom.rangeEnd.value = String(state.endSec);
    }

    if (dom.rangeFill) {
      const leftPct = clamp(((state.startSec - lo) / span) * 100, 0, 100);
      const rightPct = clamp(((state.endSec - lo) / span) * 100, 0, 100);
      dom.rangeFill.style.left = `${leftPct}%`;
      dom.rangeFill.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;
    }

    updatePreviewTransportUI(state.previewPlaying ? state.previewTime : state.startSec);
  }

  function renderLyricList() {
    if (!dom.lyricsBox) return;
    if (!state.lines.length) {
      dom.lyricsBox.innerHTML = `<div class="vexp-empty">当前曲目暂无歌词，可使用上方时间滑块与输入框精确选段</div>`;
      return;
    }
    dom.lyricsBox.innerHTML = state.lines.map((l, i) => `
      <div class="vexp-lrcrow" data-lidx="${i}" role="button" tabindex="0">
        <span class="vexp-lrcrow__t">${fmtTimeShort(l.t)}</span>
        <span class="vexp-lrcrow__txt">
          <span class="vexp-lrcrow__orig">${esc(l.text || '…')}</span>
          ${l.tr ? `<span class="vexp-lrcrow__tr">${esc(l.tr)}</span>` : ''}
        </span>
        <span class="vexp-lrcrow__acts">
          <button type="button" class="vexp-lrcact" data-lrc-act="start" title="设为起点">起</button>
          <button type="button" class="vexp-lrcact" data-lrc-act="end" title="设为终点">终</button>
        </span>
      </div>`).join('');
    updateLyricHighlights();
  }

  function updateLyricHighlights() {
    if (!dom.lyricsBox || !state.lines.length) return;
    const rows = dom.lyricsBox.querySelectorAll('.vexp-lrcrow');
    rows.forEach((row) => {
      const idx = Number(row.dataset.lidx);
      const l = state.lines[idx];
      if (!l) return;
      const inRange = l.t >= state.startSec - 0.15 && l.t <= state.endSec + 0.05;
      row.classList.toggle('is-in-range', inRange);
      row.classList.toggle('is-anchor', idx === state.lyricAnchorIdx);
    });
  }

  function updateActiveLyricRow(songTime) {
    if (!dom.lyricsBox || !state.lines.length) return;
    const activeIdx = songTime >= 0 ? findLyricIndex(state.lines, songTime) : -1;
    dom.lyricsBox.querySelectorAll('.vexp-lrcrow').forEach((row) => {
      const on = Number(row.dataset.lidx) === activeIdx;
      row.classList.toggle('is-active', on);
    });
  }

  function renderStageList() {
    if (!dom.stageList) return;
    const kw = String(state.stageSearch || '').trim().toLowerCase();
    const list = kw
      ? state.stages.filter((s) => `${s.id} ${s.name} ${s.desc || ''}`.toLowerCase().includes(kw))
      : state.stages;
    const curId = state.stage ? state.stage.id : '';

    if (dom.metaStage) {
      dom.metaStage.textContent = state.stage ? `${state.stage.id} · ${state.stage.name}` : '未选形态';
    }

    if (!list.length) {
      dom.stageList.innerHTML = `<div class="vexp-empty" style="grid-column:1/-1;">没有匹配的形态</div>`;
      return;
    }

    dom.stageList.innerHTML = list.map((s) => `
      <button type="button" class="vexp-stageitem${s.id === curId ? ' is-on' : ''}" data-sid="${esc(s.id)}" title="${esc(s.desc || s.name)}">
        <span class="vexp-stageitem__id">${esc(s.user ? '自建' : s.id)}</span>
        <span class="vexp-stageitem__name">${esc(s.name)}</span>
      </button>`).join('');
  }

  function commitStageSetting(key, value) {
    state.stageSettings[key] = value;
    postToPreview('setting', { key, value });
    if (state.syncSaveSettings && state.stage) {
      writeSavedStageSettings(state.stage.id, state.stageSettings);
    }
  }

  function renderStageParams() {
    if (!dom.paramsList) return;
    dom.paramsList.innerHTML = '';

    const spec = state.stageSpec;
    if (!spec || !Array.isArray(spec.items) || !spec.items.length) {
      dom.paramsTitle.textContent = '形态实时参数';
      dom.paramsHint.hidden = true;
      dom.paramsReset.disabled = true;
      dom.paramsList.innerHTML = `<div class="vexp-empty">${state.stageReady ? '当前形态没有可调参数' : '等待形态载入以读取参数…'}</div>`;
      return;
    }

    dom.paramsTitle.textContent = spec.title ? `${spec.title} · 实时参数` : '形态实时参数';
    if (spec.hint) {
      dom.paramsHint.textContent = spec.hint;
      dom.paramsHint.hidden = false;
    } else {
      dom.paramsHint.hidden = true;
    }
    dom.paramsReset.disabled = false;

    const switchEls = {};

    spec.items.forEach((it) => {
      if (!it || !it.key) return;
      const cur = state.stageSettings[it.key];
      const row = document.createElement('div');
      row.className = 'vexp-prow';

      if (it.type === 'switch') {
        row.classList.add('vexp-prow--inline');
        const lab = document.createElement('span');
        lab.className = 'vexp-prow__lab';
        lab.textContent = it.label || it.key;
        const sw = document.createElement('button');
        sw.type = 'button';
        sw.className = 'vexp-sw';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(!!cur));
        switchEls[it.key] = sw;
        sw.addEventListener('click', () => {
          const next = !state.stageSettings[it.key];
          sw.setAttribute('aria-checked', String(next));
          commitStageSetting(it.key, next);
        });
        row.appendChild(lab);
        row.appendChild(sw);
        dom.paramsList.appendChild(row);
        return;
      }

      const lab = document.createElement('div');
      lab.className = 'vexp-prow__lab';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = it.label || it.key;
      lab.appendChild(nameSpan);

      if (it.type === 'range') {
        const valSpan = document.createElement('span');
        valSpan.className = 'vexp-prow__val';
        valSpan.textContent = fmtStepNum(cur, it.step || 0.01);
        lab.appendChild(valSpan);

        const inp = document.createElement('input');
        inp.type = 'range';
        inp.className = 'vexp-range';
        inp.min = String(it.min != null ? it.min : 0);
        inp.max = String(it.max != null ? it.max : 1);
        inp.step = String(it.step || 0.01);
        inp.value = String(cur != null ? cur : defaultValueForItem(it));
        inp.addEventListener('input', () => {
          const v = parseFloat(inp.value);
          valSpan.textContent = fmtStepNum(v, it.step || 0.01);
          commitStageSetting(it.key, v);
        });
        row.appendChild(lab);
        row.appendChild(inp);

      } else if (it.type === 'segment') {
        const seg = document.createElement('div');
        seg.className = 'vexp-seg';
        (it.options || []).forEach((o) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = o.t != null ? o.t : String(o.v);
          b.classList.toggle('is-on', String(o.v) === String(cur));
          b.addEventListener('click', () => {
            seg.querySelectorAll('button').forEach((x) => x.classList.toggle('is-on', x === b));
            commitStageSetting(it.key, o.v);
          });
          seg.appendChild(b);
        });
        row.appendChild(lab);
        row.appendChild(seg);

      } else if (it.type === 'select') {
        const sel = document.createElement('select');
        sel.className = 'vexp-select';
        const opts = it.options || [];
        opts.forEach((o, oi) => {
          const opt = document.createElement('option');
          opt.value = String(oi);
          opt.textContent = o.t != null ? o.t : String(o.v);
          if (String(o.v) === String(cur)) opt.selected = true;
          sel.appendChild(opt);
        });
        sel.addEventListener('change', () => {
          const picked = opts[Number(sel.value)];
          if (picked) commitStageSetting(it.key, picked.v);
        });
        row.appendChild(lab);
        row.appendChild(sel);

      } else if (it.type === 'color') {
        row.classList.add('vexp-prow--inline');
        const wrap = document.createElement('div');
        wrap.className = 'vexp-colorwrap';
        const inp = document.createElement('input');
        inp.type = 'color';
        inp.className = 'vexp-colorinp';
        inp.value = /^#[0-9a-f]{6}$/i.test(String(cur)) ? String(cur) : (it.def || '#000000');
        const hex = document.createElement('span');
        hex.className = 'vexp-prow__val';
        hex.textContent = inp.value.toUpperCase();
        inp.addEventListener('input', () => {
          hex.textContent = inp.value.toUpperCase();
          commitStageSetting(it.key, inp.value);
        });
        wrap.appendChild(inp);
        wrap.appendChild(hex);
        row.appendChild(lab);
        row.appendChild(wrap);

      } else if (it.type === 'gallery') {
        const gal = document.createElement('div');
        gal.className = 'vexp-gal';
        (it.items || []).forEach((o) => {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'vexp-galcard';
          card.classList.toggle('is-on', String(o.v) === String(cur));
          if (o.thumb) {
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.decoding = 'async';
            img.alt = '';
            img.src = o.thumb;
            card.appendChild(img);
          }
          const cap = document.createElement('span');
          cap.textContent = o.t || String(o.v);
          card.appendChild(cap);
          card.addEventListener('click', () => {
            gal.querySelectorAll('.vexp-galcard').forEach((c) => c.classList.toggle('is-on', c === card));
            commitStageSetting(it.key, o.v);
            if (it.apply && it.apply.key) {
              const ap = it.apply;
              commitStageSetting(ap.key, o.v);
              if (ap.kindKey) commitStageSetting(ap.kindKey, o.kind === 'video' ? 'video' : 'image');
              if (ap.cropKey) commitStageSetting(ap.cropKey, { x: 0, y: 0, w: 1, h: 1 });
              if (ap.extra && typeof ap.extra === 'object') {
                Object.keys(ap.extra).forEach((ek) => commitStageSetting(ek, ap.extra[ek]));
              }
            }
            if (it.onSelect && it.onSelect.key) {
              commitStageSetting(it.onSelect.key, it.onSelect.value);
              if (switchEls[it.onSelect.key]) {
                switchEls[it.onSelect.key].setAttribute('aria-checked', String(!!it.onSelect.value));
              }
            }
          });
          gal.appendChild(card);
        });
        row.appendChild(lab);
        row.appendChild(gal);

      } else {
        return; // media/image 或未知类型在导出工作台跳过，避免破坏布局
      }

      dom.paramsList.appendChild(row);
    });

    if (!dom.paramsList.children.length) {
      dom.paramsList.innerHTML = `<div class="vexp-empty">当前形态没有可在工作台调节的参数</div>`;
    }
  }

  function updateStageBadge() {
    const stText = state.stage ? ` · ${state.stage.user ? '自建' : '#' + state.stage.id} ${state.stage.name}` : '';
    if (dom.stageBadge) {
      dom.stageBadge.textContent = `${state.width}×${state.height} · ${state.fps}fps${stText}`;
    }
    if (dom.metaSpec) {
      dom.metaSpec.textContent = `${state.width}×${state.height} · ${state.fps}fps`;
    }
  }

  function updatePreviewPlayButtons() {
    const playing = !!state.previewPlaying;
    const disabled = !state.audioUrl || state.exportState === 'running';
    if (dom.auditionBtn) {
      dom.auditionBtn.disabled = disabled;
      dom.auditionBtn.textContent = playing ? '■ 停止试听' : '▶ 试听选中片段';
    }
    if (dom.playBtn) {
      dom.playBtn.disabled = disabled;
      dom.playBtn.classList.toggle('is-playing', playing);
      dom.playBtn.textContent = playing ? '■ 停止' : '▶ 试听片段';
    }
  }

  function updatePreviewTransportUI(songTime) {
    const clipLen = Math.max(0.1, state.endSec - state.startSec);
    const pct = clamp(((songTime - state.startSec) / clipLen) * 100, 0, 100);
    if (dom.scrubFill) dom.scrubFill.style.width = `${pct}%`;
    if (dom.scrubTime) dom.scrubTime.textContent = `${fmtTimeTenths(songTime)} / ${fmtTimeTenths(state.endSec)}`;

    if (dom.rangeHead) {
      const lo = songTimelineMin();
      const span = Math.max(1, songTimelineMax() - lo);
      dom.rangeHead.classList.toggle('is-on', !!state.previewPlaying);
      dom.rangeHead.style.left = `${clamp(((songTime - lo) / span) * 100, 0, 100)}%`;
    }

    if (dom.scrubLyric) {
      const idx = findLyricIndex(state.lines, songTime);
      const line = idx >= 0 ? state.lines[idx] : null;
      dom.scrubLyric.textContent = (line && line.text)
        ? line.text
        : (state.track ? `${state.track.name} · ${state.track.artists}` : '未选曲');
    }
  }

  function updateLayoutStageHint() {
    if (!dom.layoutHint) return;
    const show = !state.caps.desktop && !state.caps.androidNative && state.stageReady && !state.stageHasCanvas;
    dom.layoutHint.hidden = !show;
  }

  function ensureBgPill() {
    if (bgPill) return bgPill;
    const el = document.createElement('div');
    el.id = 'lizi-vexp-bg-pill';
    el.className = 'vexp-bgpill';
    el.hidden = true;
    el.setAttribute('role', 'status');
    el.innerHTML = `
      <div class="vexp-bgpill__main" id="vexp-bg-open" title="点击展开视频导出工坊">
        <span class="vexp-bgpill__dot" id="vexp-bg-dot" aria-hidden="true"></span>
        <div class="vexp-bgpill__body">
          <div class="vexp-bgpill__top">
            <span class="vexp-bgpill__title" id="vexp-bg-title">后台渲染中</span>
            <span class="vexp-bgpill__pct" id="vexp-bg-pct">0%</span>
          </div>
          <div class="vexp-bgpill__sub" id="vexp-bg-sub">正在合成音视频 MP4…</div>
          <div class="vexp-bgpill__track" id="vexp-bg-track">
            <div class="vexp-bgpill__fill" id="vexp-bg-fill"></div>
          </div>
        </div>
      </div>
      <div class="vexp-bgpill__acts" id="vexp-bg-acts">
        <button type="button" class="vexp-bgpill__btn" id="vexp-bg-play" hidden>播放</button>
        <button type="button" class="vexp-bgpill__btn" id="vexp-bg-folder" hidden>文件夹</button>
        <button type="button" class="vexp-bgpill__btn is-close" id="vexp-bg-dismiss" title="收起提示" hidden>×</button>
      </div>
    `;
    document.body.appendChild(el);
    bgPill = el;
    const q = (id) => el.querySelector('#' + id);
    bgDom = {
      open: q('vexp-bg-open'),
      dot: q('vexp-bg-dot'),
      title: q('vexp-bg-title'),
      pct: q('vexp-bg-pct'),
      sub: q('vexp-bg-sub'),
      track: q('vexp-bg-track'),
      fill: q('vexp-bg-fill'),
      play: q('vexp-bg-play'),
      folder: q('vexp-bg-folder'),
      dismiss: q('vexp-bg-dismiss'),
    };
    ['click', 'pointerdown', 'mousedown'].forEach((evt) => {
      el.addEventListener(evt, (e) => e.stopPropagation());
    });
    bgDom.open.addEventListener('click', () => open());
    bgDom.play.addEventListener('click', () => {
      const desktopApi = getDesktopExport();
      if (desktopApi && typeof desktopApi.openFile === 'function' && state.exportOutputPath) {
        desktopApi.openFile(state.exportOutputPath).catch(() => {});
      }
    });
    bgDom.folder.addEventListener('click', () => {
      const desktopApi = getDesktopExport();
      if (desktopApi && typeof desktopApi.openFolder === 'function' && state.exportOutputPath) {
        desktopApi.openFolder(state.exportOutputPath).catch(() => {});
      }
    });
    bgDom.dismiss.addEventListener('click', () => {
      state.backgrounded = false;
      if (state.exportState !== 'running') {
        state.exportState = 'idle';
        if (unsubProgress) {
          try { unsubProgress(); } catch { /* 忽略 */ }
          unsubProgress = null;
        }
      }
      renderBgPill();
    });
    return el;
  }

  function renderBgPill() {
    if (!state.backgrounded) {
      if (bgPill) bgPill.hidden = true;
      return;
    }
    ensureBgPill();
    bgPill.classList.remove('is-done', 'is-err');

    if (state.exportState === 'running') {
      const pct = Math.round(clamp(state.exportProgress, 0, 1) * 100);
      bgPill.hidden = false;
      bgDom.title.textContent = '后台渲染中';
      bgDom.pct.textContent = `${pct}%`;
      bgDom.pct.hidden = false;
      bgDom.sub.textContent = state.exportMsg || STAGE_LABEL_MAP[state.exportStage] || '正在导出…';
      bgDom.track.hidden = false;
      bgDom.fill.style.width = `${pct}%`;
      bgDom.play.hidden = true;
      bgDom.folder.hidden = true;
      bgDom.dismiss.hidden = true;
    } else if (state.exportState === 'done') {
      bgPill.hidden = false;
      bgPill.classList.add('is-done');
      bgDom.title.textContent = '视频已生成并保存';
      bgDom.pct.hidden = true;
      bgDom.sub.textContent = state.exportOutputPath || '点击展开查看导出结果';
      bgDom.track.hidden = true;
      bgDom.play.hidden = !state.exportOutputPath;
      bgDom.folder.hidden = !state.exportOutputPath;
      bgDom.dismiss.hidden = false;
    } else if (state.exportNotice && state.exportNoticeKind === 'err') {
      bgPill.hidden = false;
      bgPill.classList.add('is-err');
      bgDom.title.textContent = '视频导出失败';
      bgDom.pct.hidden = true;
      bgDom.sub.textContent = state.exportNotice;
      bgDom.track.hidden = true;
      bgDom.play.hidden = true;
      bgDom.folder.hidden = true;
      bgDom.dismiss.hidden = false;
    } else {
      state.backgrounded = false;
      bgPill.hidden = true;
    }
  }

  function minimizeToBackground() {
    if (!state.open || !state.caps.desktop || state.exportState !== 'running') return;
    stopPreview();
    clearTimeout(specRefreshTimer);
    state.open = false;
    state.backgrounded = true;
    state.stageReady = false;
    if (root) root.hidden = true;
    document.body.classList.remove('is-video-export-open');
    window.removeEventListener('keydown', onGlobalKeydown, true);
    window.removeEventListener('message', onPreviewMessage);
    /* 卸载预览 iframe 释放 GPU/CPU，让后台离屏渲染更快 */
    if (dom.previewFrame) {
      try {
        dom.previewFrame.removeAttribute('srcdoc');
        dom.previewFrame.removeAttribute('sandbox');
        dom.previewFrame.src = 'about:blank';
      } catch { /* 忽略 */ }
    }
    renderBgPill();
  }

  function renderExportProgress() {
    if (!dom.progMsg || !dom.progStat || !dom.progFill || !dom.progTime) return;
    const pct = Math.round(clamp(state.exportProgress, 0, 1) * 100);
    dom.progMsg.textContent = state.exportMsg || STAGE_LABEL_MAP[state.exportStage] || '正在导出…';
    dom.progStat.textContent = `${pct}%`;
    dom.progFill.style.width = `${pct}%`;
    if (dom.bgBtn) {
      dom.bgBtn.hidden = !(state.caps.desktop && state.exportState === 'running');
    }
    if (state.exportStage === 'downloading') {
      dom.progTime.textContent = '首次使用自动准备组件，后续导出无需重复下载';
      if (state.backgrounded) renderBgPill();
      return;
    }
    const tot = state.exportTotal > 0 ? state.exportTotal : Math.max(1, state.endSec - state.startSec);
    const elap = clamp(state.exportElapsed || 0, 0, tot);
    dom.progTime.textContent = `已处理 ${elap.toFixed(1)}s / ${tot.toFixed(1)}s`;
    if (state.backgrounded) renderBgPill();
  }

  function updateExportBar() {
    if (!dom.barIdle || !dom.barProgress || !dom.barDone) return;
    const isRunning = state.exportState === 'running';
    const isDone = state.exportState === 'done';

    dom.barIdle.hidden = isRunning || isDone;
    dom.barProgress.hidden = !isRunning;
    dom.barDone.hidden = !isDone;
    if (dom.bgBtn) {
      dom.bgBtn.hidden = !(state.caps.desktop && isRunning);
    }

    if (dom.fnExt) {
      dom.fnExt.textContent = (state.caps.desktop || state.caps.androidNative) ? '.mp4' : '.mp4/.webm';
    }

    const clipLen = Math.max(0, state.endSec - state.startSec);
    if (dom.summary) {
      const fmt = state.caps.desktop
        ? '离线 MP4'
        : (state.caps.androidNative ? '硬件 MP4 · 存相册' : '实时录制');
      dom.summary.textContent = `${state.width}×${state.height} · ${state.fps}fps · ${clipLen.toFixed(1)}s · ${fmt}`;
    }

    updateLayoutStageHint();

    if (dom.exportBtn) {
      const canGo = !!(state.track && state.audioUrl && state.stage && !state.resolving);
      dom.exportBtn.disabled = !canGo || (state.caps.desktop && state.caps.checked && !state.caps.ffmpeg && !state.caps.autoDownload);
    }

    if (isRunning) {
      renderExportProgress();
    } else if (isDone) {
      if (dom.donePath) dom.donePath.textContent = state.exportOutputPath || '';
      const desktopApi = getDesktopExport();
      const androidApi = !desktopApi ? getAndroidNativeExport() : null;
      if (dom.playOutputBtn) {
        dom.playOutputBtn.hidden = !(
          (desktopApi && typeof desktopApi.openFile === 'function')
          || (androidApi && state.exportOutputUri)
        );
      }
      if (dom.openFolderBtn) {
        if (androidApi && state.exportOutputUri) {
          dom.openFolderBtn.textContent = '分享视频';
          dom.openFolderBtn.hidden = false;
        } else {
          dom.openFolderBtn.textContent = '打开所在文件夹';
          dom.openFolderBtn.hidden = !desktopApi;
        }
      }
      if (dom.webRedlBtn) dom.webRedlBtn.hidden = !!desktopApi || !!androidApi || !state.webDownloadUrl;
    }

    updatePreviewPlayButtons();
    if (state.backgrounded) renderBgPill();
  }

  /* ------------------------------------------------------------------ *
   * 打开 / 关闭工作台
   * ------------------------------------------------------------------ */
  function open() {
    if (!root) buildDom();
    if (state.open) return;

    const resumingBg = !!(state.backgrounded || state.exportState === 'running' || state.exportState === 'done');
    state.open = true;
    state.backgrounded = false;
    if (bgPill) bgPill.hidden = true;

    const P = getPlayer();
    if (!resumingBg) {
      state.wasMainPlaying = !!(P && P.audio && !P.audio.paused);
      state.pausedMain = false;
    }

    root.hidden = false;
    document.body.classList.add('is-video-export-open');
    window.addEventListener('keydown', onGlobalKeydown, true);
    window.addEventListener('message', onPreviewMessage);

    /* 订阅桌面 IPC 导出进度（后台渲染恢复时保留既有订阅） */
    const desktopApi = getDesktopExport();
    if (!unsubProgress && desktopApi && typeof desktopApi.onProgress === 'function') {
      try { unsubProgress = desktopApi.onProgress(handleDesktopProgress); } catch { unsubProgress = null; }
    }

    checkCapabilities();
    loadStageCatalog();
    renderStageList();
    renderTrackList();
    updateStageBadge();
    updateExportBar();

    requestAnimationFrame(() => {
      fitStageBox();
      if (state.stage) loadPreviewStage(state.stage);
    });

    if (resumingBg && state.track) {
      renderSongCard();
      renderTimeUI();
      renderLyricList();
      return;
    }

    /* 自动带入当前主播放器正在听的曲目 */
    const curMain = (P && P.state && Array.isArray(P.state.queue) && P.state.index >= 0)
      ? P.state.queue[P.state.index]
      : null;
    if (curMain && (!state.track || trackKey(curMain) !== trackKey(state.track))) {
      selectTrack(curMain);
    } else if (state.track) {
      renderSongCard();
      renderTimeUI();
      renderLyricList();
    } else {
      renderSongCard();
      renderTimeUI();
      renderLyricList();
    }
  }

  function close() {
    if (!state.open) return;
    if (state.exportState === 'running') {
      if (state.caps.desktop) {
        minimizeToBackground();
        return;
      }
      cancelExport();
    }
    stopPreview();
    clearTimeout(specRefreshTimer);
    revokeWebDownload();

    state.open = false;
    state.backgrounded = false;
    if (bgPill) bgPill.hidden = true;
    state.stageReady = false;
    state.stageHasCanvas = true;
    state.exportState = 'idle';
    updateLayoutStageHint();

    if (root) {
      root.classList.remove('is-native-recording');
      root.hidden = true;
    }
    if (window.__liziNativeExportEvent === handleAndroidNativeEvent) {
      delete window.__liziNativeExportEvent;
    }
    document.body.classList.remove('is-video-export-open');
    window.removeEventListener('keydown', onGlobalKeydown, true);
    window.removeEventListener('message', onPreviewMessage);

    if (unsubProgress) {
      try { unsubProgress(); } catch { /* 忽略 */ }
      unsubProgress = null;
    }

    /* 卸载预览 iframe，避免后台持续占用 WebGL / rAF */
    if (dom.previewFrame) {
      try {
        dom.previewFrame.removeAttribute('srcdoc');
        dom.previewFrame.removeAttribute('sandbox');
        dom.previewFrame.src = 'about:blank';
      } catch { /* 忽略 */ }
    }
  }

  return { open, close, minimizeToBackground, isOpen: () => !!state.open };
})();
