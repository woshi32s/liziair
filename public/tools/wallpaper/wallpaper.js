/* ==========================================================================
   LIZI Air · Live Desktop Wallpaper 控制器 & 实时舞台镜像桥（wallpaper.js）
   --------------------------------------------------------------------------
   职责：
     1) 管理桌面动态壁纸偏好（localStorage['lizi.wallpaper.v1']）与主进程状态同步
     2) 实时舞台镜像桥：即使主窗口隐藏在系统托盘，仍以 66ms 节拍持续推送
        tick / init / beat / kick / live / setting 到桌面底层壁纸窗口；
        关闭壁纸后立即销毁定时器，后台零 CPU 占用
     3) 提供居中黑曜石控制面板（#lizi-wallpaper），挂载 window.LIZI_WALLPAPER
   ========================================================================== */

window.LIZI_WALLPAPER = (() => {
  'use strict';

  const PREF_KEY = 'lizi.wallpaper.v1';
  const DEFAULT_ACCENT = [150, 165, 255];
  const LIVE_THROTTLE_MS = 100;
  const TICK_INTERVAL_MS = 66;
  const ACCENT_CACHE_MAX = 60;

  /* ------------------------------------------------------------------ *
   * 偏好持久化
   * ------------------------------------------------------------------ */
  const pref = {
    followStage: true,
    lockedStageId: '',
    pauseWhenStopped: false,
  };

  function loadPref() {
    try {
      const raw = localStorage.getItem(PREF_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return;
      if (typeof saved.followStage === 'boolean') pref.followStage = saved.followStage;
      if (typeof saved.lockedStageId === 'string') pref.lockedStageId = saved.lockedStageId;
      if (typeof saved.pauseWhenStopped === 'boolean') pref.pauseWhenStopped = saved.pauseWhenStopped;
    } catch { /* ignore */ }
  }

  function savePref() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({
        followStage: pref.followStage,
        lockedStageId: pref.lockedStageId,
        pauseWhenStopped: pref.pauseWhenStopped,
      }));
    } catch { /* ignore */ }
  }

  loadPref();

  /* ------------------------------------------------------------------ *
   * 宿主全局安全读取（player.js / beat.js / api.js 使用顶层 const 词法绑定）
   * ------------------------------------------------------------------ */
  function getApi() {
    return (window.__desktop && window.__desktop.wallpaper) ? window.__desktop.wallpaper : null;
  }

  function getPlayer() {
    try { if (typeof Player !== 'undefined' && Player) return Player; } catch { /* ignore */ }
    return window.Player || null;
  }

  function getBeat() {
    try { if (typeof Beat !== 'undefined' && Beat) return Beat; } catch { /* ignore */ }
    return window.Beat || null;
  }

  function getAPI() {
    try { if (typeof API !== 'undefined' && API) return API; } catch { /* ignore */ }
    return window.API || null;
  }

  function getStageBridge() {
    return window.__liziStageBridge || null;
  }

  /* ------------------------------------------------------------------ *
   * 运行状态
   * ------------------------------------------------------------------ */
  const wpState = {
    supported: !!getApi(),
    open: false,
    paused: false,
    displayId: 'primary',
    autoStart: false,
    error: '',
  };

  let displays = [];
  let currentHostStage = null;
  const stageCache = new Map();

  let activeStageId = '';
  let activeStageName = '';
  let activeStageShakeOff = false;
  let lastLoadedSig = '';
  let lastInitSig = '';
  let tickTimer = 0;
  let lastLiveAt = 0;
  let autoPausedByAudio = false;
  let ipcBusy = false;

  const accentCache = new Map();
  let currentAccent = DEFAULT_ACCENT.slice();
  let accentReqSeq = 0;

  /* UI DOM 状态 */
  let root = null;
  let uiOpen = false;
  let dom = {};
  let unsubState = null;
  let bridgeBound = false;

  function canUseDesktopWallpaper() {
    return !!getApi() && wpState.supported !== false;
  }

  /* ------------------------------------------------------------------ *
   * 形态解析与设置读取
   * ------------------------------------------------------------------ */
  function isVisualStage(s) {
    return !!(s && s.id && s.id !== 'classic' && (s.url || s.user));
  }

  function rememberStage(s) {
    if (s && s.id) stageCache.set(String(s.id), s);
  }

  function findStageById(id) {
    if (!id) return null;
    const key = String(id);
    const bridge = getStageBridge();
    if (bridge && typeof bridge.findById === 'function') {
      try {
        const hit = bridge.findById(key);
        if (hit) {
          rememberStage(hit);
          return hit;
        }
      } catch { /* ignore */ }
    }
    if (Array.isArray(window.__LIZI_STAGES__)) {
      const hit = window.__LIZI_STAGES__.find((x) => x && String(x.id) === key);
      if (hit) {
        rememberStage(hit);
        return hit;
      }
    }
    return stageCache.get(key) || null;
  }

  function readStageHistoryIds() {
    const keys = ['lizi.stage.history.v1', 'lizi.stageHistory'];
    for (let i = 0; i < keys.length; i++) {
      try {
        const raw = localStorage.getItem(keys[i]);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length) return parsed;
      } catch { /* ignore */ }
    }
    return [];
  }

  function firstVisualStage() {
    const bridge = getStageBridge();
    if (bridge && typeof bridge.firstVisual === 'function') {
      try {
        const s = bridge.firstVisual();
        if (isVisualStage(s)) {
          rememberStage(s);
          return s;
        }
      } catch { /* ignore */ }
    }
    if (typeof window.__liziListVisualStages === 'function') {
      try {
        const list = window.__liziListVisualStages();
        if (Array.isArray(list) && list.length && isVisualStage(list[0])) {
          rememberStage(list[0]);
          return list[0];
        }
      } catch { /* ignore */ }
    }
    if (bridge && typeof bridge.listVisual === 'function') {
      try {
        const list = bridge.listVisual();
        if (Array.isArray(list) && list.length && isVisualStage(list[0])) {
          rememberStage(list[0]);
          return list[0];
        }
      } catch { /* ignore */ }
    }
    return { id: '504', name: '默认形态', url: 'stages/504.html', user: false };
  }

  function resolveCurrentVisualHostStage() {
    if (!currentHostStage) {
      const bridge = getStageBridge();
      if (bridge && typeof bridge.getCurrent === 'function') {
        try {
          const cur = bridge.getCurrent();
          if (cur) {
            currentHostStage = cur;
            rememberStage(cur);
          }
        } catch { /* ignore */ }
      }
    }
    if (isVisualStage(currentHostStage)) return currentHostStage;

    const hist = readStageHistoryIds();
    for (let i = 0; i < hist.length; i++) {
      const id = hist[i];
      if (!id || id === 'classic') continue;
      const hit = findStageById(id);
      if (isVisualStage(hit)) return hit;
    }

    return firstVisualStage();
  }

  function resolveWallpaperStage() {
    if (!pref.followStage && pref.lockedStageId) {
      const locked = findStageById(pref.lockedStageId);
      if (isVisualStage(locked)) return locked;
    }
    return resolveCurrentVisualHostStage();
  }

  function readStageSettings(stageId) {
    if (!stageId) return {};
    try {
      const raw = localStorage.getItem('lizi.stageSettings.' + stageId);
      if (!raw) return {};
      const obj = JSON.parse(raw);
      return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch {
      return {};
    }
  }

  function refreshShakeOff(stageId) {
    const st = readStageSettings(stageId);
    activeStageShakeOff = st.shake === false;
    return activeStageShakeOff;
  }

  function buildStageDesc(s) {
    if (!s) return null;
    const isUser = !!s.user;
    let srcdoc = '';
    if (isUser) {
      const studio = window.LIZI_STUDIO;
      srcdoc = (studio && typeof studio.srcdoc === 'function')
        ? studio.srcdoc(s.html)
        : String(s.html || '');
    }
    return {
      id: String(s.id || ''),
      name: String(s.name || s.id || ''),
      url: isUser ? '' : String(s.url || ''),
      user: isUser,
      srcdoc,
      settings: readStageSettings(s.id),
    };
  }

  /* ------------------------------------------------------------------ *
   * 封面取色（带按封面 URL 缓存）
   * ------------------------------------------------------------------ */
  function coverUrlForTrack(tr) {
    if (!tr || !tr.cover) return '';
    const c = String(tr.cover);
    if (c.indexOf('data:') === 0 || c.indexOf('blob:') === 0) return c;
    const A = getAPI();
    if (A && typeof A.img === 'function') {
      try { return A.img(c, 400); } catch { /* ignore */ }
    }
    return c;
  }

  function applyModalAccent() {
    /* 保持克制瑞士暗磨砂单色面板，曲目主色仅传给壁纸形态画布 */
  }

  function cacheAccent(url, rgb) {
    if (!url || !Array.isArray(rgb) || rgb.length < 3) return;
    if (accentCache.size >= ACCENT_CACHE_MAX) {
      const firstKey = accentCache.keys().next().value;
      if (firstKey !== undefined) accentCache.delete(firstKey);
    }
    accentCache.set(url, [rgb[0], rgb[1], rgb[2]]);
  }

  function syncTrackAccent(tr) {
    const url = coverUrlForTrack(tr);
    if (!url) {
      currentAccent = DEFAULT_ACCENT.slice();
      applyModalAccent(currentAccent);
      return;
    }
    const cached = accentCache.get(url);
    if (cached) {
      currentAccent = cached.slice();
      applyModalAccent(currentAccent);
      return;
    }
    const P = getPlayer();
    if (!P || typeof P.extractColors !== 'function') return;
    const seq = ++accentReqSeq;
    Promise.resolve(P.extractColors(url)).then((colors) => {
      if (!Array.isArray(colors) || !colors.length || !Array.isArray(colors[0])) return;
      const rgb = colors[0];
      cacheAccent(url, rgb);
      if (seq !== accentReqSeq) return;
      currentAccent = [rgb[0], rgb[1], rgb[2]];
      applyModalAccent(currentAccent);
      if (wpState.open) pushInit(false);
    }).catch(() => { /* ignore */ });
  }

  /* ------------------------------------------------------------------ *
   * 歌词时间轴 & 实时舞台镜像桥
   * ------------------------------------------------------------------ */
  function readLyricMode() {
    try {
      const v = localStorage.getItem('lizi.stage.lyricMode') || localStorage.getItem('lizi.lyricMode');
      return (v === 'both' || v === 'trans') ? v : 'orig';
    } catch {
      return 'orig';
    }
  }

  function buildLyricSchedule(P) {
    const ls = (P && P.state && Array.isArray(P.state.lyric)) ? P.state.lyric : [];
    const mode = readLyricMode();
    return ls.map((l, i) => {
      let text = l.text;
      let chars = l.chars;
      if (l.tr) {
        if (mode === 'trans') { text = l.tr; chars = null; }
        else if (mode === 'both') { text = l.text + ' ｜ ' + l.tr; chars = null; }
      }
      return {
        t: l.t,
        dur: l.dur || (ls[i + 1] ? Math.max(0.4, ls[i + 1].t - l.t) : 6),
        text,
        chars: chars ? chars.map((c) => ({ c: c.c, t: c.t })) : null,
      };
    });
  }

  function currentTrack(P) {
    const st = P && P.state;
    if (!st || !Array.isArray(st.queue) || st.index < 0) return null;
    return st.queue[st.index] || null;
  }

  function sendStageMsg(type, payload) {
    const api = getApi();
    if (!api || typeof api.sendStageMsg !== 'function') return;
    try { api.sendStageMsg({ type, payload }); } catch { /* ignore */ }
  }

  function pushInit(force) {
    if (!wpState.open) return;
    const P = getPlayer();
    const tr = currentTrack(P);
    const ls = (P && P.state && Array.isArray(P.state.lyric)) ? P.state.lyric : [];
    const mode = readLyricMode();
    const sig = [
      activeStageId,
      tr ? tr.id : 0,
      ls.length,
      ls.length ? ls[0].t : 0,
      ls.length ? ls[ls.length - 1].t : 0,
      ls.length && ls[0].chars ? ls[0].chars.length : 0,
      mode,
      currentAccent.join(','),
    ].join('|');
    if (!force && sig === lastInitSig) return;
    lastInitSig = sig;
    sendStageMsg('init', {
      song: tr ? {
        id: tr.id,
        name: tr.name,
        album: tr.album || '',
        artists: tr.artists,
        cover: tr.cover,
      } : null,
      accent: currentAccent.slice(),
      lines: buildLyricSchedule(P),
      duration: (P && P.audio && Number.isFinite(P.audio.duration)) ? P.audio.duration : 0,
    });
  }

  function pushTick() {
    if (!wpState.open) return;
    const P = getPlayer();
    if (!P || !P.audio) return;
    const clipStartSec = (Number(P.state && P.state.clipStartMs) || 0) / 1000;
    const delaySec = (Number(window.__lyricDelayMs) || 0) / 1000;
    const playing = !P.audio.paused && !wpState.paused;
    sendStageMsg('tick', {
      time: (P.audio.currentTime || 0) + clipStartSec - delaySec,
      playing,
    });
  }

  function stopTicker() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = 0;
    }
  }

  function syncTicker() {
    if (wpState.open && !wpState.paused) {
      if (!tickTimer) {
        pushTick();
        tickTimer = setInterval(pushTick, TICK_INTERVAL_MS);
      }
    } else {
      stopTicker();
    }
  }

  function loadStageToWallpaper(stageObj, force) {
    const api = getApi();
    if (!api || !wpState.open) return;
    const target = isVisualStage(stageObj) ? stageObj : resolveWallpaperStage();
    const desc = buildStageDesc(target);
    if (!desc || !desc.id) return;

    const sig = `${desc.id}|${desc.user ? 'u' : 'b'}|${desc.url}|${desc.user ? desc.srcdoc.length : 0}`;
    if (!force && sig === lastLoadedSig && activeStageId === desc.id) return;

    lastLoadedSig = sig;
    activeStageId = desc.id;
    activeStageName = desc.name || desc.id;
    refreshShakeOff(activeStageId);
    lastInitSig = '';

    try {
      if (typeof api.sendStageLoad === 'function') api.sendStageLoad(desc);
    } catch { /* ignore */ }

    const P = getPlayer();
    syncTrackAccent(currentTrack(P));
    pushInit(true);
    pushTick();
    syncTicker();
    if (uiOpen) renderUI();
  }

  function syncPauseWhenStopped() {
    const api = getApi();
    const P = getPlayer();
    if (!api || !wpState.open || !P || !P.audio) return;

    const audioPaused = !!P.audio.paused;
    if (pref.pauseWhenStopped) {
      if (audioPaused && !wpState.paused) {
        autoPausedByAudio = true;
        pushTick();
        if (typeof api.setPaused === 'function') {
          Promise.resolve(api.setPaused(true)).then(applyStateFromMain).catch(() => {});
        }
      } else if (!audioPaused && wpState.paused && autoPausedByAudio) {
        autoPausedByAudio = false;
        if (typeof api.setPaused === 'function') {
          Promise.resolve(api.setPaused(false)).then(applyStateFromMain).catch(() => {});
        }
      }
    } else if (autoPausedByAudio) {
      autoPausedByAudio = false;
      if (wpState.paused && typeof api.setPaused === 'function') {
        Promise.resolve(api.setPaused(false)).then(applyStateFromMain).catch(() => {});
      }
    }
  }

  function applyStateFromMain(st) {
    if (!st || typeof st !== 'object') return;
    const wasOpen = wpState.open;
    const wasPaused = wpState.paused;

    if (typeof st.supported === 'boolean') wpState.supported = st.supported;
    if (typeof st.open === 'boolean') wpState.open = st.open;
    if (typeof st.paused === 'boolean') wpState.paused = st.paused;
    if (st.displayId != null && st.displayId !== '') wpState.displayId = String(st.displayId);
    if (typeof st.autoStart === 'boolean') wpState.autoStart = st.autoStart;
    wpState.error = typeof st.error === 'string' ? st.error : '';

    if (wpState.open) {
      if (!wasOpen || !activeStageId) {
        loadStageToWallpaper(resolveWallpaperStage(), true);
      } else if (wasPaused !== wpState.paused) {
        if (wpState.paused) pushTick();
        syncTicker();
      }
      syncPauseWhenStopped();
    } else {
      stopTicker();
      activeStageId = '';
      activeStageName = '';
      lastLoadedSig = '';
      lastInitSig = '';
      autoPausedByAudio = false;
    }

    if (uiOpen) renderUI();
  }

  function bindMirrorBridge() {
    if (bridgeBound) return;
    bridgeBound = true;

    const P = getPlayer();
    if (P && typeof P.on === 'function') {
      P.on('trackchange', () => {
        lastInitSig = '';
        syncTrackAccent(currentTrack(P));
        if (!wpState.open) return;
        pushInit(true);
        pushTick();
        setTimeout(() => {
          if (!wpState.open) return;
          pushInit(false);
          pushTick();
        }, 160);
      });
      P.on('lyric', () => {
        if (!wpState.open) return;
        pushInit(false);
      });
      P.on('playstate', () => {
        if (!wpState.open) return;
        pushTick();
        syncPauseWhenStopped();
      });
    }

    const B = getBeat();
    if (B && typeof B.on === 'function') {
      B.on('beat', (b) => {
        if (!wpState.open || wpState.paused || !b) return;
        sendStageMsg('beat', {
          index: b.index,
          level: activeStageShakeOff ? 0 : b.level,
        });
      });
      B.on('frame', (st) => {
        if (!wpState.open || wpState.paused || !st) return;
        const now = performance.now();
        if (now - lastLiveAt < LIVE_THROTTLE_MS) return;
        lastLiveAt = now;
        const muted = activeStageShakeOff;
        sendStageMsg('live', {
          bpm: st.bpm,
          level: muted ? 0 : st.level,
          bass: muted ? 0 : st.bass,
          mid: muted ? 0 : st.mid,
          treble: muted ? 0 : st.treble,
          playing: st.playing,
        });
      });
    }

    if (window.LIZI_KICK && typeof window.LIZI_KICK.on === 'function') {
      window.LIZI_KICK.on((k) => {
        if (!wpState.open || wpState.paused || !k) return;
        sendStageMsg('kick', {
          level: activeStageShakeOff ? 0 : k.level,
          energy: activeStageShakeOff ? 0 : k.energy,
          bpm: k.bpm,
        });
      });
    }

    const api = getApi();
    if (api && typeof api.onState === 'function') {
      try {
        unsubState = api.onState((st) => applyStateFromMain(st));
      } catch { /* ignore */ }
    }
  }

  function refreshFromDesktop() {
    const api = getApi();
    if (!api) {
      wpState.supported = false;
      if (uiOpen) renderUI();
      return Promise.resolve();
    }
    const jobs = [];
    if (typeof api.getState === 'function') {
      jobs.push(
        Promise.resolve(api.getState())
          .then((st) => applyStateFromMain(st))
          .catch(() => {})
      );
    }
    if (typeof api.getDisplays === 'function') {
      jobs.push(
        Promise.resolve(api.getDisplays())
          .then((list) => {
            if (Array.isArray(list)) displays = list;
            if (uiOpen) renderUI();
          })
          .catch(() => {})
      );
    }
    return Promise.all(jobs);
  }

  /* ------------------------------------------------------------------ *
   * 公开桥接钩子（由 app.js 调用）
   * ------------------------------------------------------------------ */
  function notifyStageChange(stageObj) {
    if (stageObj && stageObj.id) {
      currentHostStage = stageObj;
      rememberStage(stageObj);
    }
    if (wpState.open && pref.followStage && isVisualStage(stageObj)) {
      loadStageToWallpaper(stageObj, false);
    }
    if (uiOpen) renderUI();
  }

  function forwardSetting(key, value, sourceStageId) {
    if (!wpState.open || !activeStageId) return;
    const editId = sourceStageId || (currentHostStage && currentHostStage.id) || '';
    if (editId && String(editId) !== String(activeStageId)) return;
    if (key === 'shake') activeStageShakeOff = (value === false);
    sendStageMsg('setting', { key, value });
  }

  /* ------------------------------------------------------------------ *
   * 控制面板 DOM & 交互
   * ------------------------------------------------------------------ */
  const ICON_MONITOR = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="2.5" y="4" width="19" height="13" rx="2.2"/>
    <path d="M8.5 20.5h7"/><path d="M12 17v3.5"/>
    <path d="M6.2 11.8c1.5-2.6 3.1-2.6 4.6 0s3.1 2.6 4.6 0c.7-1.2 1.5-1.8 2.4-1.8"/>
  </svg>`;

  const ICON_CLOSE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`;

  const ICON_HIDE = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M4 12h16"/><path d="m14 6 6 6-6 6"/>
  </svg>`;

  const ICON_INFO = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r="0.6" fill="currentColor"/>
  </svg>`;

  const ICON_SHIELD = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 3 4.5 6.2v5.4c0 4.6 3.1 8.5 7.5 9.7 4.4-1.2 7.5-5.1 7.5-9.7V6.2z"/>
    <path d="m9 12.2 2.1 2.1 4.2-4.4"/>
  </svg>`;

  function escHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function ensureModal() {
    if (root) return root;

    root = document.createElement('div');
    root.id = 'lizi-wallpaper';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-labelledby', 'wp-title');

    root.innerHTML = `
      <div class="wp__card">
        <header class="wp__head">
          <div class="wp__brand">
            <span class="wp__logo">${ICON_MONITOR}</span>
            <div class="wp__title-group">
              <h2 class="wp__title" id="wp-title">电脑动态壁纸</h2>
              <span class="wp__status is-off" data-wp="status">
                <span class="wp__status-dot" aria-hidden="true"></span>
                <span data-wp="statusText">未开启</span>
              </span>
            </div>
          </div>
          <button class="wp__close" type="button" data-wp="close" aria-label="关闭">${ICON_CLOSE}</button>
        </header>

        <div class="wp__body">
          <div class="wp__banner wp__banner--info" data-wp="notice" hidden>
            ${ICON_INFO}
            <span>动态桌面壁纸需在 LIZI Windows 桌面端中使用。</span>
          </div>
          <div class="wp__banner wp__banner--err" data-wp="err" hidden>
            ${ICON_INFO}
            <span data-wp="errText"></span>
          </div>

          <section class="wp__hero" data-wp="hero">
            <div class="wp__hero-top">
              <div class="wp__hero-text">
                <div class="wp__hero-title">设为电脑动态壁纸</div>
                <div class="wp__hero-sub" data-wp="heroSub">将当前播放形态实时渲染至桌面底层</div>
              </div>
              <button class="wp__switch wp__switch--lg" type="button" role="switch"
                aria-checked="false" aria-label="设为电脑动态壁纸" data-wp="swOpen"></button>
            </div>
            <div class="wp__hero-actions" data-wp="heroActions" hidden>
              <button class="wp__btn wp__btn--accent" type="button" data-wp="hideMain">
                ${ICON_HIDE}
                <span>收起主窗口欣赏壁纸</span>
              </button>
            </div>
          </section>

          <section class="wp__section">
            <div class="wp__sec-head">
              <span class="wp__sec-label">壁纸形态</span>
            </div>
            <div class="wp__seg" role="radiogroup" aria-label="壁纸形态同步模式">
              <button class="wp__seg-btn is-on" type="button" role="radio" aria-checked="true" data-wp="modeFollow">跟随当前形态（推荐）</button>
              <button class="wp__seg-btn" type="button" role="radio" aria-checked="false" data-wp="modeLock">锁定当前形态</button>
            </div>
            <div class="wp__stage-row">
              <div class="wp__stage-meta">
                <span class="wp__stage-name" data-wp="stageName">正在获取形态…</span>
                <span class="wp__stage-hint" data-wp="stageHint">切换 LIZI 舞台形态时桌面壁纸自动同步</span>
              </div>
              <button class="wp__btn wp__btn--sm" type="button" data-wp="syncCurrent" hidden>同步为当前形态</button>
            </div>
          </section>

          <section class="wp__section">
            <div class="wp__sec-head">
              <span class="wp__sec-label">显示屏幕</span>
            </div>
            <div class="wp__displays" role="radiogroup" aria-label="选择显示器" data-wp="displays"></div>
          </section>

          <section class="wp__section">
            <div class="wp__sec-head">
              <span class="wp__sec-label">选项</span>
            </div>
            <div class="wp__opts">
              <div class="wp__opt">
                <div class="wp__opt-text">
                  <span class="wp__opt-title">暂停壁纸动画</span>
                  <span class="wp__opt-desc">临时冻结壁纸渲染以节省显卡占用</span>
                </div>
                <button class="wp__switch" type="button" role="switch"
                  aria-checked="false" aria-label="暂停壁纸动画" data-wp="swPaused"></button>
              </div>
              <div class="wp__opt">
                <div class="wp__opt-text">
                  <span class="wp__opt-title">暂停音乐时暂停壁纸</span>
                  <span class="wp__opt-desc">音乐暂停后自动暂停动态壁纸，恢复播放时自动继续</span>
                </div>
                <button class="wp__switch" type="button" role="switch"
                  aria-checked="false" aria-label="暂停音乐时暂停壁纸" data-wp="swPauseStop"></button>
              </div>
              <div class="wp__opt">
                <div class="wp__opt-text">
                  <span class="wp__opt-title">下次启动自动开启壁纸</span>
                  <span class="wp__opt-desc">启动 LIZI 桌面端时自动在桌面底层运行</span>
                </div>
                <button class="wp__switch" type="button" role="switch"
                  aria-checked="false" aria-label="下次启动自动开启壁纸" data-wp="swAutoStart"></button>
              </div>
            </div>
          </section>
        </div>

        <footer class="wp__foot">
          ${ICON_SHIELD}
          <span>退出应用自动恢复原壁纸 · 不改动系统原有静态壁纸设置</span>
        </footer>
      </div>
    `;

    const q = (k) => root.querySelector(`[data-wp="${k}"]`);
    dom = {
      status: q('status'),
      statusText: q('statusText'),
      close: q('close'),
      notice: q('notice'),
      err: q('err'),
      errText: q('errText'),
      hero: q('hero'),
      heroSub: q('heroSub'),
      swOpen: q('swOpen'),
      heroActions: q('heroActions'),
      hideMain: q('hideMain'),
      modeFollow: q('modeFollow'),
      modeLock: q('modeLock'),
      stageName: q('stageName'),
      stageHint: q('stageHint'),
      syncCurrent: q('syncCurrent'),
      displays: q('displays'),
      swPaused: q('swPaused'),
      swPauseStop: q('swPauseStop'),
      swAutoStart: q('swAutoStart'),
    };

    /* 阻断事件冒泡到宿主快捷键 / 背景交互 */
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      e.stopPropagation();
    });

    root.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target === root) close();
    });

    dom.close.addEventListener('click', () => close());

    dom.swOpen.addEventListener('click', async () => {
      const api = getApi();
      if (!api || !canUseDesktopWallpaper() || ipcBusy) return;
      const next = !wpState.open;
      ipcBusy = true;
      renderUI();
      try {
        const target = resolveWallpaperStage();
        const opts = next ? { displayId: wpState.displayId, stage: buildStageDesc(target) } : undefined;
        const st = await api.setOpen(next, opts);
        if (st && typeof st === 'object') {
          applyStateFromMain(st);
        } else {
          applyStateFromMain({ ...wpState, open: next });
        }
      } catch (err) {
        wpState.error = (err && err.message) ? String(err.message) : '切换壁纸状态失败';
      } finally {
        ipcBusy = false;
        renderUI();
      }
    });

    dom.hideMain.addEventListener('click', () => {
      const api = getApi();
      if (!api || typeof api.hideMainWindow !== 'function') return;
      close();
      try { api.hideMainWindow(); } catch { /* ignore */ }
    });

    dom.modeFollow.addEventListener('click', () => {
      if (pref.followStage) return;
      pref.followStage = true;
      savePref();
      if (wpState.open) loadStageToWallpaper(resolveWallpaperStage(), false);
      renderUI();
    });

    dom.modeLock.addEventListener('click', () => {
      const target = (wpState.open && activeStageId)
        ? (findStageById(activeStageId) || resolveCurrentVisualHostStage())
        : resolveCurrentVisualHostStage();
      pref.followStage = false;
      if (target && target.id) pref.lockedStageId = String(target.id);
      savePref();
      if (wpState.open) loadStageToWallpaper(resolveWallpaperStage(), false);
      renderUI();
    });

    dom.syncCurrent.addEventListener('click', () => {
      const cur = resolveCurrentVisualHostStage();
      if (!cur || !cur.id) return;
      pref.lockedStageId = String(cur.id);
      savePref();
      if (wpState.open) loadStageToWallpaper(cur, false);
      renderUI();
    });

    dom.displays.addEventListener('click', async (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-disp-id]') : null;
      if (!btn || btn.disabled || ipcBusy) return;
      const api = getApi();
      if (!api || typeof api.setDisplay !== 'function' || !canUseDesktopWallpaper()) return;
      const id = btn.getAttribute('data-disp-id');
      if (!id) return;
      ipcBusy = true;
      renderUI();
      try {
        const st = await api.setDisplay(id);
        if (st && typeof st === 'object') applyStateFromMain(st);
        else { wpState.displayId = id; }
      } catch (err) {
        wpState.error = (err && err.message) ? String(err.message) : '切换显示器失败';
      } finally {
        ipcBusy = false;
        renderUI();
      }
    });

    dom.swPaused.addEventListener('click', async () => {
      const api = getApi();
      if (!api || typeof api.setPaused !== 'function' || !wpState.open || ipcBusy) return;
      const next = !wpState.paused;
      autoPausedByAudio = false;
      ipcBusy = true;
      renderUI();
      try {
        const st = await api.setPaused(next);
        if (st && typeof st === 'object') applyStateFromMain(st);
        else applyStateFromMain({ ...wpState, paused: next });
      } catch (err) {
        wpState.error = (err && err.message) ? String(err.message) : '切换暂停状态失败';
      } finally {
        ipcBusy = false;
        renderUI();
      }
    });

    dom.swPauseStop.addEventListener('click', () => {
      if (!canUseDesktopWallpaper()) return;
      pref.pauseWhenStopped = !pref.pauseWhenStopped;
      savePref();
      syncPauseWhenStopped();
      renderUI();
    });

    dom.swAutoStart.addEventListener('click', async () => {
      const api = getApi();
      if (!api || typeof api.setAutoStart !== 'function' || !canUseDesktopWallpaper() || ipcBusy) return;
      const next = !wpState.autoStart;
      ipcBusy = true;
      renderUI();
      try {
        const st = await api.setAutoStart(next);
        if (st && typeof st === 'object') applyStateFromMain(st);
        else wpState.autoStart = next;
      } catch (err) {
        wpState.error = (err && err.message) ? String(err.message) : '保存开机/启动选项失败';
      } finally {
        ipcBusy = false;
        renderUI();
      }
    });

    document.body.appendChild(root);
    applyModalAccent(currentAccent);
    return root;
  }

  function renderDisplays(enabled) {
    if (!dom.displays) return;
    const list = Array.isArray(displays) && displays.length
      ? displays
      : [{ id: 'primary', label: '主显示器', width: screen.width || 1920, height: screen.height || 1080, primary: true }];

    const items = list.map((d, idx) => {
      const isPrimary = !!d.primary;
      const name = isPrimary
        ? '主显示器'
        : (d.label ? String(d.label) : `显示器 ${idx + 1}`);
      const res = (d.width && d.height) ? `${d.width}×${d.height}` : '';
      return { id: String(d.id), name, res, primary: isPrimary };
    });

    if (list.length > 1) {
      items.push({
        id: 'all',
        name: '跨全部显示器',
        res: `全部 ${list.length} 屏`,
        primary: false,
      });
    }

    const curId = String(wpState.displayId || 'primary');
    dom.displays.innerHTML = items.map((it) => {
      const selected = curId === it.id || (curId === 'primary' && it.primary);
      return `<button class="wp__disp-pill${selected ? ' is-on' : ''}" type="button" role="radio"
        aria-checked="${selected ? 'true' : 'false'}"
        data-disp-id="${escHtml(it.id)}"
        ${(!enabled || ipcBusy) ? 'disabled' : ''}>
        <span class="wp__disp-name">${escHtml(it.name)}</span>
        ${it.res ? `<span class="wp__disp-res">${escHtml(it.res)}</span>` : ''}
      </button>`;
    }).join('');
  }

  function renderUI() {
    if (!root) return;
    const hasApi = !!getApi();
    const canUse = canUseDesktopWallpaper();
    const resolved = resolveWallpaperStage();
    const currentVisual = resolveCurrentVisualHostStage();
    const stageDisplayName = (wpState.open && activeStageName)
      ? activeStageName
      : (resolved && (resolved.name || resolved.id)) || '默认形态';

    /* 状态角标 */
    dom.status.classList.remove('is-running', 'is-paused', 'is-off');
    if (wpState.open && wpState.paused) {
      dom.status.classList.add('is-paused');
      dom.statusText.textContent = '已暂停';
    } else if (wpState.open) {
      dom.status.classList.add('is-running');
      dom.statusText.textContent = '运行中';
    } else {
      dom.status.classList.add('is-off');
      dom.statusText.textContent = '未开启';
    }

    /* 提示与错误横幅 */
    dom.notice.hidden = canUse;
    if (!hasApi) {
      dom.notice.querySelector('span').textContent = '动态桌面壁纸需在 LIZI Windows 桌面端中使用。';
    } else if (wpState.supported === false) {
      dom.notice.querySelector('span').textContent = '当前系统环境暂不支持动态桌面壁纸。';
    }
    if (wpState.error) {
      dom.err.hidden = false;
      dom.errText.textContent = wpState.error;
    } else {
      dom.err.hidden = true;
      dom.errText.textContent = '';
    }

    /* Hero 卡片 */
    dom.hero.classList.toggle('is-active', wpState.open);
    dom.swOpen.setAttribute('aria-checked', String(!!wpState.open));
    dom.swOpen.disabled = !canUse || ipcBusy;
    if (wpState.open && wpState.paused) {
      dom.heroSub.textContent = `壁纸动画已暂停：${stageDisplayName}`;
    } else if (wpState.open) {
      dom.heroSub.textContent = `正在桌面图标下方运行：${stageDisplayName}`;
    } else {
      dom.heroSub.textContent = `开启后将在桌面底层实时呈现：${stageDisplayName}`;
    }
    dom.heroActions.hidden = !(wpState.open && canUse);

    /* 形态跟随模式 */
    dom.modeFollow.classList.toggle('is-on', pref.followStage);
    dom.modeFollow.setAttribute('aria-checked', String(pref.followStage));
    dom.modeLock.classList.toggle('is-on', !pref.followStage);
    dom.modeLock.setAttribute('aria-checked', String(!pref.followStage));
    dom.modeFollow.disabled = !canUse;
    dom.modeLock.disabled = !canUse;

    if (pref.followStage) {
      dom.stageName.textContent = `当前镜像形态：${stageDisplayName}`;
      dom.stageHint.textContent = '在 LIZI 中切换播放形态时，桌面壁纸将自动同步切换';
      dom.syncCurrent.hidden = true;
    } else {
      const lockedStage = (pref.lockedStageId && findStageById(pref.lockedStageId)) || resolved;
      const lockedName = (lockedStage && (lockedStage.name || lockedStage.id)) || stageDisplayName;
      dom.stageName.textContent = `已锁定形态：${lockedName}`;
      dom.stageHint.textContent = '切换播放器形态时，桌面壁纸将保持当前锁定画面';
      const differs = !!(currentVisual && lockedStage && String(currentVisual.id) !== String(lockedStage.id));
      dom.syncCurrent.hidden = !canUse || !differs;
    }

    /* 显示器选择 */
    renderDisplays(canUse);

    /* 选项开关 */
    dom.swPaused.setAttribute('aria-checked', String(!!wpState.paused));
    dom.swPaused.disabled = !canUse || !wpState.open || ipcBusy;

    dom.swPauseStop.setAttribute('aria-checked', String(!!pref.pauseWhenStopped));
    dom.swPauseStop.disabled = !canUse;

    dom.swAutoStart.setAttribute('aria-checked', String(!!wpState.autoStart));
    dom.swAutoStart.disabled = !canUse || ipcBusy;
  }

  function onGlobalKey(e) {
    if (!uiOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  function open() {
    ensureModal();
    bindMirrorBridge();
    const P = getPlayer();
    syncTrackAccent(currentTrack(P));
    uiOpen = true;
    root.hidden = false;
    if (document.body) document.body.classList.add('is-wallpaper-open');
    window.addEventListener('keydown', onGlobalKey, true);
    renderUI();
    refreshFromDesktop();
  }

  function close() {
    if (!uiOpen) return;
    uiOpen = false;
    if (root) root.hidden = true;
    if (document.body) document.body.classList.remove('is-wallpaper-open');
    window.removeEventListener('keydown', onGlobalKey, true);
  }

  function toggle() {
    if (uiOpen) close();
    else open();
  }

  function isOpen() {
    return uiOpen;
  }

  /* ------------------------------------------------------------------ *
   * 启动自举：监听主进程状态与音频事件，支持开机/托盘静默恢复壁纸
   * ------------------------------------------------------------------ */
  function boot() {
    bindMirrorBridge();
    const P = getPlayer();
    syncTrackAccent(currentTrack(P));
    refreshFromDesktop();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  return {
    open,
    close,
    toggle,
    isOpen,
    notifyStageChange,
    forwardSetting,
  };
})();
