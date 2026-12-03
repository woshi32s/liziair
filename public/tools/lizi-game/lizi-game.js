(function (NS) {
  'use strict';

  const { STORAGE_SFX_KEY, STORAGE_VOL_KEY } = NS.CONST;
  const { SEARCH_PLATS, SOURCE_LABELS } = NS.palette;
  const {
    getPlayer,
    getAudioEngine,
    clamp,
    esc,
    trackKey,
    normalizeArtists,
    coverUrlOf,
    findLyricIndex,
    writeSavedOffset,
  } = NS.util;

  const state = NS.state;
  const sound = NS.sound;
  const chartCache = NS.audio.chartCache;

  const audio = () => NS.audio;
  const shader = () => NS.shader;
  const stage = () => NS.stage;
  const combat = () => NS.combat;
  const fx = () => NS.fx;
  const getGame = () => NS.game || (NS.game = {});
  const getGfx = () => (NS.shader && NS.shader.gfx) || NS.gfx || {};

  function ensureAudioReady() { return audio().ensureAudioReady.apply(null, arguments); }
  function syncSfxSettings() { return audio().syncSfxSettings.apply(null, arguments); }
  function getSfx() { return audio().getSfx.apply(null, arguments); }
  function pauseMainPlayer() { return audio().pauseMainPlayer.apply(null, arguments); }
  function resetClockAnchor() { return audio().resetClockAnchor.apply(null, arguments); }
  function getSyncedSongTime() { return audio().getSyncedSongTime.apply(null, arguments); }
  function buildFallbackChart() { return audio().buildFallbackChart.apply(null, arguments); }
  function applyChartMultiplier() { return audio().applyChartMultiplier.apply(null, arguments); }
  function selectTrack(track) { return audio().selectTrack(track); }
  function runOnlineSearch() { return audio().runOnlineSearch(); }
  function loadLocalTracks() { return audio().loadLocalTracks(); }

  function ensureThreeLoaded() { return shader().ensureThreeLoaded(); }
  function initThreeScene() { return stage().initThreeScene(); }
  function buildCourseFromChart(chart) {
    const s = stage();
    if (s && typeof s.buildCourseFromChart === 'function') {
      return s.buildCourseFromChart(chart);
    }
    return undefined;
  }

  function resetGameWorld() {
    const c = combat();
    return c && typeof c.resetGameWorld === 'function' ? c.resetGameWorld() : undefined;
  }
  function onCourseBuilt() {
    const c = combat();
    return c && typeof c.onCourseBuilt === 'function' ? c.onCourseBuilt() : undefined;
  }
  function handleLaneMove(dir) {
    const c = combat();
    if (c && typeof c.handleLaneMove === 'function') return c.handleLaneMove(dir);
    return undefined;
  }
  function handleActionPress() {
    const c = combat();
    if (c && typeof c.handleActionPress === 'function') return c.handleActionPress();
    return undefined;
  }
  function onSongBeat(beat, idx) {
    const c = combat();
    return c && typeof c.onSongBeat === 'function' ? c.onSongBeat(beat, idx) : undefined;
  }
  function stepGameplay(dt) {
    const c = combat();
    return c && typeof c.stepGameplay === 'function' ? c.stepGameplay(dt) : undefined;
  }
  function stepOptionalFX(dt) {
    const c = combat();
    if (c && typeof c.stepFX === 'function') c.stepFX(dt);
  }
  function computeAccuracy() {
    const c = combat();
    return (c && typeof c.computeAccuracy === 'function') ? c.computeAccuracy() : 100;
  }
  function computeGrade(isFinal) {
    const c = combat();
    return (c && typeof c.computeGrade === 'function') ? c.computeGrade(isFinal) : 'A';
  }

  function resizeCanvases() {
    const f = fx();
    return f && typeof f.resizeCanvases === 'function' ? f.resizeCanvases.apply(null, arguments) : undefined;
  }
  function render3DScene(dt, nowSec) {
    const f = fx();
    return f && typeof f.render3DScene === 'function' ? f.render3DScene(dt, nowSec) : undefined;
  }
  function render2DOverlay(nowSec) {
    const f = fx();
    return f && typeof f.render2DOverlay === 'function' ? f.render2DOverlay(nowSec) : undefined;
  }

  NS.ui = NS.ui || {};
  NS.audio.state.ui = NS.ui;

  let rafId = 0;
  let lastFramePerf = 0;
  let pointerGesture = null;

  /* ------------------------------------------------------------------ *
   * Main 60fps Loop (Safe RAF Scheduling + Try/Catch Guard)
   * ------------------------------------------------------------------ */
  function mainLoop(perfNow) {
    if (!state.open) {
      rafId = 0;
      return;
    }
    rafId = requestAnimationFrame(mainLoop);

    const dt = lastFramePerf ? clamp((perfNow - lastFramePerf) / 1000, 0.001, 0.05) : 0.016;
    lastFramePerf = perfNow;
    const nowSec = perfNow / 1000;
    const game = getGame();

    try {
      // 1. Crisp 3-Beat Countdown (protected against negative elapsed & frame hiccups)
      if (state.phase === 'countdown' && game.countdownActive) {
        const elapsed = Math.max(0, (perfNow - (game.countdownStartPerf || perfNow)) / 1000);
        const beatLen = Math.max(0.25, game.countdownBeatLen || 0.48);
        const step = Math.floor(elapsed / beatLen);
        const clampedStep = Math.min(3, step);

        game.virtualBeatTime = elapsed;
        game.beatPhase = (elapsed / beatLen) % 1;

        if (clampedStep !== game.countdownStep) {
          game.countdownStep = clampedStep;
          game.beatPulse = 1;
          game.beatParity = clampedStep & 1;
          const labels = ['3', '2', '1', 'GO'];
          showCountdownText(labels[clampedStep] || 'GO', clampedStep === 3);
          getSfx().playCountdown(clampedStep === 3);
        }
        if (step >= 3 && elapsed >= beatLen * 3.55) {
          beginLivePlayback();
        }
      }

      // 2. Live Audio-Synced Runner Tick
      if (state.phase === 'playing') {
        game.songTime = getSyncedSongTime();
        const beats = state.chart && state.chart.beats;
        if (beats && beats.length) {
          while (game.tickedBeatIdx + 1 < beats.length && beats[game.tickedBeatIdx + 1].time <= game.songTime) {
            game.tickedBeatIdx++;
            game.lastBeatIdx = game.tickedBeatIdx;
            onSongBeat(beats[game.tickedBeatIdx], game.tickedBeatIdx);
          }
        }

        stepGameplay(dt);
        syncLiveLyric(game.songTime);

        if (perfNow - (game.lastHudSync || 0) > 100) {
          game.lastHudSync = perfNow;
          syncHudProgress();
        }
      } else if (state.phase === 'lobby' || state.phase === 'analyzing') {
        game.beatPhase = (nowSec * 1.8) % 1;
        game.beatParity = Math.floor(nowSec * 1.8) & 1;
      }

      stepOptionalFX(dt);
      render3DScene(dt, nowSec);
      render2DOverlay(nowSec);
    } catch (err) {
      if (window.console && typeof console.warn === 'function') {
        console.warn('[LIZI_PULSE] loop error:', err);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Run Lifecycle: Analyze -> Build Course -> Countdown -> Live -> Result
   * ------------------------------------------------------------------ */
  async function startRun() {
    if (!state.track || !state.audioUrl || state.resolving) return;
    pauseMainPlayer();
    ensureAudioReady();

    if (!getGfx().inited) {
      try {
        await ensureThreeLoaded();
        const ok = initThreeScene();
        state.threeReady = !!ok;
        if (!ok) {
          showErrorBanner('无法初始化 3D 渲染引擎，请确认设备支持 WebGL。');
          return;
        }
        resizeCanvases();
      } catch (err) {
        showErrorBanner((err && err.message) || '无法初始化 3D 渲染引擎');
        return;
      }
    }

    if (state.analyzeAbort) {
      try { state.analyzeAbort.abort(); } catch { /* ignore */ }
      state.analyzeAbort = null;
    }

    let rawChart = chartCache.get(state.audioUrl) || null;
    if (!rawChart) {
      setPhase('analyzing');
      state.analyzeProgress = 0.06;
      state.analyzeMsg = '正在解析鼓点与节拍网格…';
      renderPrepCard();

      const ac = new AbortController();
      state.analyzeAbort = ac;

      const eng = getAudioEngine();
      if (eng && typeof eng.analyzeAudioUrl === 'function') {
        try {
          rawChart = await eng.analyzeAudioUrl(state.audioUrl, {
            fallbackBpm: 120,
            durationHint: state.duration,
            signal: ac.signal,
            onProgress: (p, msg) => {
              if (state.phase !== 'analyzing') return;
              const ratio = typeof p === 'number'
                ? p
                : (p && typeof p.progress === 'number' ? p.progress : 0.5);
              state.analyzeProgress = clamp(ratio, 0.06, 0.99);
              state.analyzeMsg = (typeof msg === 'string' && msg)
                || (ratio < 0.45
                  ? '正在解码音频波形…'
                  : ratio < 0.8
                    ? '正在提取鼓点与 BPM 节拍…'
                    : '正在构筑 3D 折光建筑长桥…');
              renderPrepCard();
            },
          });
        } catch {
          if (ac.signal.aborted) return;
          rawChart = null;
        }
      }

      if (ac.signal.aborted || state.phase !== 'analyzing') return;
      state.analyzeAbort = null;

      if (!rawChart || !Array.isArray(rawChart.beats) || rawChart.beats.length < 4) {
        rawChart = buildFallbackChart(state.duration, 120);
      }
      chartCache.set(state.audioUrl, rawChart);
    }

    state.rawChart = rawChart;
    state.chart = applyChartMultiplier(rawChart, state.speed);

    // Preload isolated <audio> element cleanly
    const a = ensureAudioReady();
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
            a.removeEventListener('canplay', done);
            a.removeEventListener('loadedmetadata', done);
            a.removeEventListener('error', done);
            resolve();
          };
          a.addEventListener('canplay', done);
          a.addEventListener('loadedmetadata', done);
          a.addEventListener('error', done);
        });
      }
      a.pause();
      try { a.currentTime = 0; } catch { /* ignore */ }
    } catch { /* ignore */ }

    if (!state.open) return;

    // Build 3D unfolding course BEFORE countdown so the sunlit bridge is visible immediately
    resetGameWorld();
    buildCourseFromChart(state.chart);
    onCourseBuilt();
    prepareHudForTrack();

    const game = getGame();
    const bi = clamp((state.chart && state.chart.beatInterval) || 0.5, 0.36, 0.66);
    game.countdownBeatLen = bi;
    game.countdownStartPerf = performance.now();
    game.countdownStep = -1;
    game.countdownActive = true;
    setPhase('countdown');

    if (!rafId && state.open) {
      lastFramePerf = 0;
      rafId = requestAnimationFrame(mainLoop);
    }
  }

  function cancelAnalysis() {
    if (state.analyzeAbort) {
      try { state.analyzeAbort.abort(); } catch { /* ignore */ }
      state.analyzeAbort = null;
    }
    setPhase('lobby');
  }

  async function beginLivePlayback() {
    const game = getGame();
    game.countdownActive = false;
    pauseMainPlayer();
    const a = ensureAudioReady();
    try { a.currentTime = 0; } catch { /* ignore */ }
    resetClockAnchor(0);
    setPhase('playing');
    try {
      await a.play();
      resetClockAnchor(a.currentTime || 0);
    } catch { /* ignore autoplay restriction */ }
  }

  function pauseRun() {
    if (state.phase !== 'playing') return;
    pointerGesture = null;
    if (sound.audio) {
      try { sound.audio.pause(); } catch { /* ignore */ }
    }
    setPhase('paused');
  }

  async function resumeRun() {
    if (state.phase !== 'paused') return;
    pauseMainPlayer();
    const a = ensureAudioReady();
    setPhase('playing');
    try {
      await a.play();
      resetClockAnchor(a.currentTime || 0);
    } catch { /* ignore */ }
  }

  function stopAudioPlayback() {
    const game = getGame();
    game.countdownActive = false;
    pointerGesture = null;
    if (sound.audio) {
      try { sound.audio.pause(); } catch { /* ignore */ }
    }
  }

  function onAudioEnded() {
    if (state.phase === 'playing') {
      finishRun(false);
    }
  }

  function finishRun(isFail) {
    stopAudioPlayback();
    const game = getGame();
    game.failed = !!isFail;
    setPhase('result');
    renderResultCard();
  }

  function setPhase(next) {
    state.phase = next;
    if (!dom.lobby) return;
    dom.lobby.hidden = next !== 'lobby';
    dom.prep.hidden = next !== 'analyzing';
    dom.countdown.hidden = next !== 'countdown';
    dom.pause.hidden = next !== 'paused';
    dom.result.hidden = next !== 'result';

    const showHud = next === 'playing' || next === 'countdown' || next === 'paused';
    const touchOn = showHud && state.showTouchPad;
    dom.hud.hidden = !showHud;
    dom.touchPad.hidden = !touchOn;
    dom.hudKeys.hidden = !(showHud && !state.showTouchPad);
    if (root) root.classList.toggle('has-touch-pad', touchOn);
    dom.lyricBanner.classList.toggle('is-on', next === 'playing' && !!dom.lyricMain.textContent);
  }

  function showErrorBanner(msg) {
    if (!dom.errBanner) return;
    dom.errMsg.textContent = msg || 'WebGL / Three.js 引擎初始化失败，请确认设备支持 WebGL。';
    dom.errBanner.hidden = false;
  }

  /* ------------------------------------------------------------------ *
   * DOM Construction & Contract Properties (Getters NEVER flattened!)
   * ------------------------------------------------------------------ */
  let root = null;
  let dom = {};

  Object.defineProperty(NS, 'dom', {
    configurable: true,
    get() { return dom; },
  });

  Object.defineProperties(NS.ui, {
    root: { configurable: true, enumerable: true, get() { return root; } },
    dom:  { configurable: true, enumerable: true, get() { return dom; } },
  });

  function buildDom() {
    const el = document.createElement('div');
    el.id = 'lizi-game';
    el.hidden = true;
    el.innerHTML = `
      <canvas class="lg-gl-canvas" id="lg-gl-canvas"></canvas>
      <canvas class="lg-fx-canvas" id="lg-fx-canvas"></canvas>

      <!-- WebGL / Three.js Error Notice -->
      <div class="lg-error-banner" id="lg-error-banner" hidden>
        <div class="lg-error-banner__tag">ENGINE NOTICE</div>
        <h3>3D 渲染引擎暂不可用</h3>
        <p id="lg-error-msg">无法加载 Three.js 或初始化 WebGL 上下文。</p>
        <button type="button" class="lg-btn-sec" id="lg-error-close">返回播放器</button>
      </div>

      <!-- In-Game Minimal Sunlit Architectural HUD -->
      <header class="lg-hud" id="lg-hud" hidden>
        <div class="lg-hud__left">
          <div class="lg-track-chip">
            <div class="lg-track-chip__art"><img id="lg-hud-cover" alt=""></div>
            <div class="lg-track-chip__info">
              <div class="lg-track-chip__row">
                <span class="lg-track-chip__name" id="lg-hud-name">-</span>
                <span class="lg-track-chip__bpm" id="lg-hud-bpm">120 BPM</span>
              </div>
              <div class="lg-track-chip__prog"><div class="lg-track-chip__prog-fill" id="lg-hud-prog"></div></div>
            </div>
          </div>
          <div class="lg-life-bar" id="lg-life-bar"></div>
        </div>

        <div class="lg-hud__center">
          <div class="lg-combo-box" id="lg-combo-box">
            <div class="lg-mult-badge" id="lg-mult-val">×1</div>
            <div class="lg-combo-readout">
              <span class="lg-combo-num" id="lg-combo-num">0</span>
              <span class="lg-combo-label" id="lg-combo-label">COMBO</span>
            </div>
          </div>
          <div class="lg-flow-wrap">
            <div class="lg-fever-bar" id="lg-fever-bar"><div class="lg-fever-bar__fill" id="lg-fever-fill"></div></div>
            <div class="lg-fever-tag" id="lg-fever-tag">PRISM FLOW</div>
          </div>
        </div>

        <div class="lg-hud__right">
          <div class="lg-score-chip">
            <div class="lg-score-col">
              <span class="lg-score-val" id="lg-score-val">0</span>
              <span class="lg-score-acc" id="lg-score-acc">100.0%</span>
            </div>
            <div class="lg-grade-pill" id="lg-hud-grade" data-grade="A">A</div>
          </div>
          <button type="button" class="lg-icon-btn" id="lg-btn-touch" title="切换底部触控栏">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="12" rx="3"/><path d="M7 12h4M9 10v4M15.5 11h.01M17.5 13h.01"/></svg>
          </button>
          <button type="button" class="lg-icon-btn" id="lg-btn-pause" title="暂停 (P / Esc)">
            <svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="3.8" height="14" rx="1.2"/><rect x="13.7" y="5" width="3.8" height="14" rx="1.2"/></svg>
          </button>
          <button type="button" class="lg-icon-btn" id="lg-btn-hud-exit" title="返回选歌大厅">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>
      </header>

      <!-- Live Lyric Ribbon Above Bottom Beat Pulse Bar -->
      <div class="lg-lyric-banner" id="lg-lyric-banner" aria-live="polite">
        <div class="lg-lyric-banner__main" id="lg-lyric-main"></div>
        <div class="lg-lyric-banner__tr" id="lg-lyric-tr"></div>
      </div>

      <!-- Minimal In-Game Keycap Guide -->
      <div class="lg-hud-keys" id="lg-hud-keys" hidden>
        <span class="lg-hud-key"><b>A / D · ← / →</b> 换道</span>
        <span class="lg-hud-key"><b>Space / W / 左键</b> 踩拍转向与跳跃</span>
        <span class="lg-hud-key"><b>P</b> 暂停</span>
      </div>

      <!-- Optional Toggleable Bottom Touch Bar -->
      <div class="lg-touch-pad" id="lg-touch-pad" hidden>
        <button type="button" class="lg-touch-btn" data-act="left">
          <span class="lg-touch-btn__ico">←</span>
          <span class="lg-touch-btn__txt">左移</span>
        </button>
        <button type="button" class="lg-touch-btn lg-touch-btn--act" data-act="action">
          <span class="lg-touch-btn__ico">◆</span>
          <span class="lg-touch-btn__txt">转向 · 跳跃</span>
        </button>
        <button type="button" class="lg-touch-btn" data-act="right">
          <span class="lg-touch-btn__ico">→</span>
          <span class="lg-touch-btn__txt">右移</span>
        </button>
      </div>

      <!-- ① LIZI PULSE · 折光轨迹 Architectural Lobby -->
      <section class="lg-modal-layer lg-lobby" id="lg-lobby">
        <div class="lg-lobby__topbar">
          <div class="lg-brand">
            <div class="lg-brand__emblem" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
                <path d="M12 2.5L21.5 12L12 21.5L2.5 12Z"/>
                <path d="M12 7.5L16.5 12L12 16.5L7.5 12Z" fill="currentColor" stroke="none"/>
              </svg>
            </div>
            <div class="lg-brand__text">
              <h2 class="lg-brand__title">LIZI PULSE <span class="lg-brand__cn">折光轨迹</span></h2>
              <span class="lg-brand__sub">ARCHITECTURAL RHYTHM RUNNER</span>
            </div>
          </div>
          <button type="button" class="lg-icon-btn lg-icon-btn--close" id="lg-btn-close" title="关闭游戏 (Esc)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </button>
        </div>

        <div class="lg-lobby__scroll">
          <div class="lg-lobby__card">
            <!-- Left Column: Track Picker -->
            <div class="lg-col">
              <div class="lg-section-label"><span>选择曲目</span><span>TRACK SELECTION</span></div>
              <div class="lg-now-track" id="lg-now-track"></div>

              <div class="lg-tabs" role="tablist">
                <button type="button" class="lg-tab is-on" data-tab="queue" role="tab">当前队列</button>
                <button type="button" class="lg-tab" data-tab="search" role="tab">在线搜歌</button>
                <button type="button" class="lg-tab" data-tab="local" role="tab">本地音乐</button>
              </div>

              <div class="lg-search-box" id="lg-search-box" hidden>
                <div class="lg-plat-row" id="lg-plat-row">
                  ${SEARCH_PLATS.map((p) => `<button type="button" class="lg-pill-sm${p.id === 'netease' ? ' is-on' : ''}" data-plat="${p.id}">${esc(p.name)}</button>`).join('')}
                </div>
                <div class="lg-input-row">
                  <input type="search" class="lg-input" id="lg-search-inp" placeholder="搜索歌名或歌手…" autocomplete="off" spellcheck="false">
                  <button type="button" class="lg-btn-mini" id="lg-search-btn">搜索</button>
                </div>
              </div>

              <div class="lg-search-box" id="lg-local-box" hidden>
                <div class="lg-input-row">
                  <input type="search" class="lg-input" id="lg-local-inp" placeholder="筛选本地歌曲…" autocomplete="off" spellcheck="false">
                </div>
              </div>

              <div class="lg-tracklist" id="lg-tracklist"></div>
            </div>

            <!-- Right Column: Mode / Speed / Calibration / Launch -->
            <div class="lg-col">
              <div class="lg-section-label"><span>游玩模式</span><span>RULE SET</span></div>
              <div class="lg-mode-grid" id="lg-mode-grid">
                <button type="button" class="lg-mode-card is-on" data-mode="chill">
                  <span class="lg-mode-card__top">
                    <span class="lg-mode-card__name">畅玩不断歌</span>
                    <span class="lg-mode-card__tag">推荐</span>
                  </span>
                  <span class="lg-mode-card__desc">碰壁仅断连击并触发短暂护盾，沉浸式听完全曲</span>
                </button>
                <button type="button" class="lg-mode-card" data-mode="hardcore">
                  <span class="lg-mode-card__top">
                    <span class="lg-mode-card__name">完美大师</span>
                    <span class="lg-mode-card__tag lg-mode-card__tag--hard">3 护盾</span>
                  </span>
                  <span class="lg-mode-card__desc">3 枚折光护盾，精准换道与 90° 踩拍，归零即结算</span>
                </button>
              </div>

              <div class="lg-section-label"><span>节拍密度</span><span>TEMPO SCALE</span></div>
              <div class="lg-speed-row" id="lg-speed-row">
                <button type="button" class="lg-speed-btn" data-speed="0.5">0.5× <small>舒缓</small></button>
                <button type="button" class="lg-speed-btn is-on" data-speed="1">1× <small>标准</small></button>
                <button type="button" class="lg-speed-btn" data-speed="2">2× <small>疾风</small></button>
              </div>

              <div class="lg-section-label"><span>音效与延迟校准</span><span>CALIBRATION</span></div>
              <div class="lg-tune-box">
                <div class="lg-tune-row">
                  <span class="lg-tune-label">节拍音效</span>
                  <button type="button" class="lg-switch" id="lg-sfx-switch" role="switch" aria-checked="true" aria-label="节拍音效开关"></button>
                </div>
                <div class="lg-tune-row">
                  <span class="lg-tune-label">音效音量</span>
                  <div class="lg-range-wrap" style="flex:1;max-width:210px;">
                    <input type="range" class="lg-range" id="lg-sfx-vol" min="0" max="100" step="2" value="82">
                    <span class="lg-tune-val" id="lg-sfx-vol-val">82%</span>
                  </div>
                </div>
                <div class="lg-tune-row">
                  <span class="lg-tune-label" title="蓝牙耳机或音响可微调判定偏移">音频偏移</span>
                  <div class="lg-range-wrap" style="flex:1;max-width:236px;">
                    <button type="button" class="lg-step-btn" id="lg-off-dec" aria-label="减少10ms">−</button>
                    <input type="range" class="lg-range" id="lg-offset" min="-120" max="120" step="10" value="0">
                    <button type="button" class="lg-step-btn" id="lg-off-inc" aria-label="增加10ms">+</button>
                    <span class="lg-tune-val" id="lg-offset-val">0ms</span>
                  </div>
                </div>
              </div>

              <button type="button" class="lg-cta" id="lg-btn-start" disabled>
                <span class="lg-cta__tri">▶</span>
                <span>开始折光之旅</span>
              </button>

              <div class="lg-keys-hint">
                <span><span class="lg-kbd">A / D</span> · <span class="lg-kbd">← / →</span> 换道</span>
                <span><span class="lg-kbd">Space / W / 左键</span> 踩拍转向与跳跃</span>
                <span><span class="lg-kbd">轻滑 / 轻点</span> 触控</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Analyzing Progress -->
      <section class="lg-modal-layer lg-modal-layer--dim" id="lg-prep" hidden>
        <div class="lg-prep-card">
          <div class="lg-prep-cover"><img id="lg-prep-cover" alt=""></div>
          <div class="lg-prep-eyebrow">BUILDING TRAJECTORY</div>
          <div class="lg-prep-title" id="lg-prep-title">正在生成折光长桥…</div>
          <div class="lg-prep-msg" id="lg-prep-msg">正在解析鼓点与节拍网格…</div>
          <div class="lg-prep-bar"><div class="lg-prep-bar__fill" id="lg-prep-fill"></div></div>
          <button type="button" class="lg-prep-cancel" id="lg-prep-cancel">取消</button>
        </div>
      </section>

      <!-- 3 · 2 · 1 · GO Crisp Floating Countdown -->
      <section class="lg-modal-layer lg-countdown" id="lg-countdown" hidden>
        <div class="lg-countdown__num" id="lg-countdown-num">3</div>
        <div class="lg-countdown__sub" id="lg-countdown-sub">FOLLOW THE PULSE</div>
      </section>

      <!-- Pause Overlay -->
      <section class="lg-modal-layer lg-modal-layer--dim" id="lg-pause" hidden>
        <div class="lg-pause-card">
          <div class="lg-pause-eyebrow">PAUSED</div>
          <h3>旅途暂歇</h3>
          <p id="lg-pause-sub">随时回到折光轨道</p>
          <div class="lg-btn-row">
            <button type="button" class="lg-cta" id="lg-pause-resume"><span>继续前行</span></button>
            <button type="button" class="lg-btn-sec" id="lg-pause-restart">重新开始</button>
            <button type="button" class="lg-btn-sec" id="lg-pause-lobby">返回选歌</button>
            <button type="button" class="lg-btn-sec" id="lg-pause-exit">退出游戏</button>
          </div>
        </div>
      </section>

      <!-- ③ Gallery-Grade Architectural Settlement Card -->
      <section class="lg-modal-layer lg-modal-layer--dim" id="lg-result" hidden>
        <div class="lg-res-card">
          <div class="lg-res-head">
            <div class="lg-res-track">
              <div class="lg-res-cover"><img id="lg-res-cover" alt=""></div>
              <div class="lg-res-meta">
                <div class="lg-res-eyebrow" id="lg-res-eyebrow">TRAJECTORY COMPLETE</div>
                <div class="lg-res-title" id="lg-res-title">-</div>
                <div class="lg-res-sub" id="lg-res-sub">-</div>
              </div>
            </div>
            <div class="lg-res-grade" id="lg-res-grade" data-grade="S">S</div>
          </div>

          <div class="lg-res-score-banner">
            <span class="lg-res-score-label">TOTAL SCORE</span>
            <span class="lg-res-score-num" id="lg-res-score">0</span>
          </div>

          <div class="lg-res-stats">
            <div class="lg-stat-cell">
              <div class="lg-stat-cell__v" id="lg-stat-combo">0</div>
              <div class="lg-stat-cell__k">最高连击</div>
            </div>
            <div class="lg-stat-cell">
              <div class="lg-stat-cell__v" id="lg-stat-perf">0%</div>
              <div class="lg-stat-cell__k">精准率</div>
            </div>
            <div class="lg-stat-cell">
              <div class="lg-stat-cell__v" id="lg-stat-crystals">0</div>
              <div class="lg-stat-cell__k">折光晶体</div>
            </div>
            <div class="lg-stat-cell">
              <div class="lg-stat-cell__v" id="lg-stat-maneuvers">0</div>
              <div class="lg-stat-cell__k">转向 · 跳跃</div>
            </div>
          </div>

          <div class="lg-res-breakdown" id="lg-res-breakdown"></div>

          <div class="lg-res-actions">
            <button type="button" class="lg-cta" id="lg-res-retry"><span>再来一局</span></button>
            <button type="button" class="lg-btn-sec" id="lg-res-change">换一首歌</button>
            <button type="button" class="lg-btn-sec" id="lg-res-exit">退出</button>
          </div>
        </div>
      </section>
    `;

    document.body.appendChild(el);
    root = el;

    const q = (sel) => root.querySelector(sel);
    dom = {
      glCanvas: q('#lg-gl-canvas'),
      fxCanvas: q('#lg-fx-canvas'),
      errBanner: q('#lg-error-banner'),
      errMsg: q('#lg-error-msg'),
      errClose: q('#lg-error-close'),

      hud: q('#lg-hud'),
      hudCover: q('#lg-hud-cover'),
      hudName: q('#lg-hud-name'),
      hudBpm: q('#lg-hud-bpm'),
      hudProg: q('#lg-hud-prog'),
      lifeBar: q('#lg-life-bar'),
      comboBox: q('#lg-combo-box'),
      multVal: q('#lg-mult-val'),
      comboNum: q('#lg-combo-num'),
      comboLabel: q('#lg-combo-label'),
      feverBar: q('#lg-fever-bar'),
      feverFill: q('#lg-fever-fill'),
      feverTag: q('#lg-fever-tag'),
      scoreVal: q('#lg-score-val'),
      scoreAcc: q('#lg-score-acc'),
      hudGrade: q('#lg-hud-grade'),
      btnTouch: q('#lg-btn-touch'),
      btnPause: q('#lg-btn-pause'),
      btnHudExit: q('#lg-btn-hud-exit'),
      lyricBanner: q('#lg-lyric-banner'),
      lyricMain: q('#lg-lyric-main'),
      lyricTr: q('#lg-lyric-tr'),
      hudKeys: q('#lg-hud-keys'),
      touchPad: q('#lg-touch-pad'),

      lobby: q('#lg-lobby'),
      btnClose: q('#lg-btn-close'),
      nowTrack: q('#lg-now-track'),
      searchBox: q('#lg-search-box'),
      localBox: q('#lg-local-box'),
      platRow: q('#lg-plat-row'),
      searchInp: q('#lg-search-inp'),
      searchBtn: q('#lg-search-btn'),
      localInp: q('#lg-local-inp'),
      tracklist: q('#lg-tracklist'),
      modeGrid: q('#lg-mode-grid'),
      speedRow: q('#lg-speed-row'),
      sfxSwitch: q('#lg-sfx-switch'),
      sfxVol: q('#lg-sfx-vol'),
      sfxVolVal: q('#lg-sfx-vol-val'),
      offsetInp: q('#lg-offset'),
      offsetVal: q('#lg-offset-val'),
      offDec: q('#lg-off-dec'),
      offInc: q('#lg-off-inc'),
      btnStart: q('#lg-btn-start'),

      prep: q('#lg-prep'),
      prepCover: q('#lg-prep-cover'),
      prepTitle: q('#lg-prep-title'),
      prepMsg: q('#lg-prep-msg'),
      prepFill: q('#lg-prep-fill'),
      prepCancel: q('#lg-prep-cancel'),

      countdown: q('#lg-countdown'),
      countdownNum: q('#lg-countdown-num'),
      countdownSub: q('#lg-countdown-sub'),

      pause: q('#lg-pause'),
      pauseSub: q('#lg-pause-sub'),
      pauseResume: q('#lg-pause-resume'),
      pauseRestart: q('#lg-pause-restart'),
      pauseLobby: q('#lg-pause-lobby'),
      pauseExit: q('#lg-pause-exit'),

      result: q('#lg-result'),
      resCover: q('#lg-res-cover'),
      resEyebrow: q('#lg-res-eyebrow'),
      resTitle: q('#lg-res-title'),
      resSub: q('#lg-res-sub'),
      resGrade: q('#lg-res-grade'),
      resScore: q('#lg-res-score'),
      statCombo: q('#lg-stat-combo'),
      statPerf: q('#lg-stat-perf'),
      statCrystals: q('#lg-stat-crystals'),
      statManeuvers: q('#lg-stat-maneuvers'),
      resBreakdown: q('#lg-res-breakdown'),
      resRetry: q('#lg-res-retry'),
      resChange: q('#lg-res-change'),
      resExit: q('#lg-res-exit'),
    };

    if (NS.fx) {
      NS.fx.fxCtx = dom.fxCanvas.getContext('2d');
    }
    bindEvents();
    syncControlsDom();
  }

  function bindEvents() {
    // Isolate all events inside #lizi-game so main player is never affected
    ['click', 'mousedown', 'pointerdown', 'touchstart', 'wheel', 'keydown', 'keyup'].forEach((ev) => {
      root.addEventListener(ev, (e) => e.stopPropagation());
    });

    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    dom.errClose.addEventListener('click', close);
    dom.btnClose.addEventListener('click', close);
    dom.btnHudExit.addEventListener('click', () => {
      stopAudioPlayback();
      setPhase('lobby');
    });
    dom.btnPause.addEventListener('click', () => {
      if (state.phase === 'playing') pauseRun();
      else if (state.phase === 'paused') resumeRun();
    });
    dom.btnTouch.addEventListener('click', () => {
      state.showTouchPad = !state.showTouchPad;
      dom.btnTouch.classList.toggle('is-active', state.showTouchPad);
      const showHud = state.phase === 'playing' || state.phase === 'countdown' || state.phase === 'paused';
      const touchOn = showHud && state.showTouchPad;
      dom.touchPad.hidden = !touchOn;
      dom.hudKeys.hidden = !(showHud && !state.showTouchPad);
      if (root) root.classList.toggle('has-touch-pad', touchOn);
    });

    // Unified Pointer Controls on 3D Canvas:
    // - Quick drag/swipe left/right (>26px mouse / >24px touch) => instant handleLaneMove(-1|+1)
    // - Left-click / quick tap without drag => handleActionPress() (90° beat turn & jump!)
    dom.glCanvas.addEventListener('pointerdown', (e) => {
      if (state.phase !== 'playing') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      pointerGesture = {
        id: e.pointerId,
        type: e.pointerType || 'mouse',
        startX: e.clientX,
        startY: e.clientY,
        startT: performance.now(),
        swiped: false,
      };
      try { dom.glCanvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    dom.glCanvas.addEventListener('pointermove', (e) => {
      if (!pointerGesture || pointerGesture.id !== e.pointerId || pointerGesture.swiped) return;
      if (state.phase !== 'playing') {
        pointerGesture = null;
        return;
      }
      const dx = e.clientX - pointerGesture.startX;
      const dy = e.clientY - pointerGesture.startY;
      const threshold = pointerGesture.type === 'touch' ? 24 : 26;
      if (Math.abs(dx) >= threshold && Math.abs(dx) > Math.abs(dy) * 0.75) {
        pointerGesture.swiped = true;
        handleLaneMove(dx < 0 ? -1 : 1);
      }
    });

    dom.glCanvas.addEventListener('pointerup', (e) => {
      if (!pointerGesture || pointerGesture.id !== e.pointerId) return;
      const g = pointerGesture;
      pointerGesture = null;
      try {
        if (dom.glCanvas.hasPointerCapture && dom.glCanvas.hasPointerCapture(e.pointerId)) {
          dom.glCanvas.releasePointerCapture(e.pointerId);
        }
      } catch { /* ignore */ }
      if (!g.swiped && state.phase === 'playing') {
        const elapsed = performance.now() - g.startT;
        const maxTapMs = g.type === 'touch' ? 420 : 600;
        if (elapsed <= maxTapMs) {
          handleActionPress();
        }
      }
    });

    dom.glCanvas.addEventListener('pointercancel', (e) => {
      if (pointerGesture && pointerGesture.id === e.pointerId) {
        pointerGesture = null;
      }
    });

    // Zero-Lag Bottom Touch Bar (fires immediately on pointerdown)
    dom.touchPad.addEventListener('pointerdown', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      if (state.phase !== 'playing') return;
      const act = btn.dataset.act;
      if (act === 'left') handleLaneMove(-1);
      else if (act === 'right') handleLaneMove(1);
      else if (act === 'action') handleActionPress();
    });

    // Source Tabs
    root.querySelectorAll('.lg-tab[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        if (!tab || tab === state.sourceTab) return;
        state.sourceTab = tab;
        root.querySelectorAll('.lg-tab[data-tab]').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === tab));
        dom.searchBox.hidden = tab !== 'search';
        dom.localBox.hidden = tab !== 'local';
        if (tab === 'local' && !state.localLoaded) loadLocalTracks();
        renderTrackList();
      });
    });

    dom.platRow.addEventListener('click', (e) => {
      const b = e.target.closest('[data-plat]');
      if (!b) return;
      state.searchPlat = b.dataset.plat;
      dom.platRow.querySelectorAll('[data-plat]').forEach((x) => x.classList.toggle('is-on', x === b));
      if (state.searchQuery.trim()) runOnlineSearch();
    });

    dom.searchBtn.addEventListener('click', () => {
      state.searchQuery = dom.searchInp.value;
      runOnlineSearch();
    });

    dom.searchInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        state.searchQuery = dom.searchInp.value;
        runOnlineSearch();
      }
    });

    dom.localInp.addEventListener('input', () => {
      state.localQuery = dom.localInp.value;
      renderTrackList();
    });

    dom.tracklist.addEventListener('click', (e) => {
      const row = e.target.closest('[data-idx]');
      if (!row) return;
      const list = getVisibleTrackList();
      const t = list[Number(row.dataset.idx)];
      if (t) selectTrack(t);
    });

    dom.modeGrid.addEventListener('click', (e) => {
      const c = e.target.closest('[data-mode]');
      if (!c) return;
      state.mode = c.dataset.mode === 'hardcore' ? 'hardcore' : 'chill';
      dom.modeGrid.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('is-on', x.dataset.mode === state.mode));
    });

    dom.speedRow.addEventListener('click', (e) => {
      const b = e.target.closest('[data-speed]');
      if (!b) return;
      const v = Number(b.dataset.speed);
      state.speed = (v === 0.5 || v === 2) ? v : 1;
      dom.speedRow.querySelectorAll('[data-speed]').forEach((x) => x.classList.toggle('is-on', Number(x.dataset.speed) === state.speed));
    });

    dom.sfxSwitch.addEventListener('click', () => {
      state.sfxEnabled = !state.sfxEnabled;
      try { localStorage.setItem(STORAGE_SFX_KEY, state.sfxEnabled ? '1' : '0'); } catch { /* ignore */ }
      syncControlsDom();
      syncSfxSettings();
    });

    dom.sfxVol.addEventListener('input', () => {
      state.sfxVolume = clamp(Number(dom.sfxVol.value) / 100, 0, 1);
      try { localStorage.setItem(STORAGE_VOL_KEY, String(state.sfxVolume)); } catch { /* ignore */ }
      dom.sfxVolVal.textContent = `${Math.round(state.sfxVolume * 100)}%`;
      syncSfxSettings();
    });

    const setOffset = (ms) => {
      state.offsetMs = clamp(Math.round(ms / 10) * 10, -120, 120);
      writeSavedOffset(state.offsetMs);
      dom.offsetInp.value = String(state.offsetMs);
      dom.offsetVal.textContent = `${state.offsetMs > 0 ? '+' : ''}${state.offsetMs}ms`;
    };
    dom.offsetInp.addEventListener('input', () => setOffset(Number(dom.offsetInp.value)));
    dom.offDec.addEventListener('click', () => setOffset(state.offsetMs - 10));
    dom.offInc.addEventListener('click', () => setOffset(state.offsetMs + 10));

    dom.btnStart.addEventListener('click', startRun);
    dom.prepCancel.addEventListener('click', cancelAnalysis);
    dom.pauseResume.addEventListener('click', resumeRun);
    dom.pauseRestart.addEventListener('click', startRun);
    dom.pauseLobby.addEventListener('click', () => {
      stopAudioPlayback();
      setPhase('lobby');
    });
    dom.pauseExit.addEventListener('click', close);

    dom.resRetry.addEventListener('click', startRun);
    dom.resChange.addEventListener('click', () => setPhase('lobby'));
    dom.resExit.addEventListener('click', close);
  }

  /* ------------------------------------------------------------------ *
   * Ultra-Clean Zero-Lag Keyboard Controls
   * ------------------------------------------------------------------ */
  function onGlobalKeydown(e) {
    if (!state.open) return;

    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA';

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (state.phase === 'playing') pauseRun();
      else if (state.phase === 'paused') resumeRun();
      else if (state.phase === 'analyzing') cancelAnalysis();
      else if (state.phase === 'countdown') {
        stopAudioPlayback();
        setPhase('lobby');
      }
      else if (state.phase === 'result') setPhase('lobby');
      else close();
      return;
    }

    if (isTyping) return;

    if (state.phase === 'playing') {
      if (e.code === 'KeyP') {
        e.preventDefault();
        e.stopPropagation();
        pauseRun();
        return;
      }

      if (e.repeat) {
        if (
          e.code === 'KeyA' || e.code === 'ArrowLeft'
          || e.code === 'KeyD' || e.code === 'ArrowRight'
          || e.code === 'Space' || e.code === 'KeyW' || e.code === 'ArrowUp'
          || e.code === 'KeyJ' || e.code === 'Enter'
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      if (e.code === 'KeyA' || e.code === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        handleLaneMove(-1);
        return;
      }
      if (e.code === 'KeyD' || e.code === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        handleLaneMove(1);
        return;
      }
      if (
        e.code === 'Space'
        || e.code === 'KeyW'
        || e.code === 'ArrowUp'
        || e.code === 'KeyJ'
        || e.code === 'Enter'
      ) {
        e.preventDefault();
        e.stopPropagation();
        handleActionPress();
      }
    } else if (state.phase === 'countdown') {
      if (
        e.code === 'Space' || e.code === 'ArrowLeft' || e.code === 'ArrowRight'
        || e.code === 'ArrowUp' || e.code === 'ArrowDown'
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    } else if (state.phase === 'paused' && e.code === 'KeyP') {
      e.preventDefault();
      e.stopPropagation();
      resumeRun();
    }
  }

  function onWindowBlur() {
    pointerGesture = null;
  }

  /* ------------------------------------------------------------------ *
   * UI Render Helpers (Lobby / Prep / HUD / Lyrics / Settlement)
   * ------------------------------------------------------------------ */
  function syncControlsDom() {
    if (!dom.sfxSwitch) return;
    dom.sfxSwitch.setAttribute('aria-checked', String(!!state.sfxEnabled));
    dom.sfxVol.value = String(Math.round(state.sfxVolume * 100));
    dom.sfxVolVal.textContent = `${Math.round(state.sfxVolume * 100)}%`;
    dom.offsetInp.value = String(state.offsetMs);
    dom.offsetVal.textContent = `${state.offsetMs > 0 ? '+' : ''}${state.offsetMs}ms`;
    dom.btnTouch.classList.toggle('is-active', state.showTouchPad);
  }

  function getVisibleTrackList() {
    if (state.sourceTab === 'search') return state.searchTracks;
    if (state.sourceTab === 'local') {
      const kw = state.localQuery.trim().toLowerCase();
      if (!kw) return state.localTracks;
      return state.localTracks.filter((t) => `${t.name || ''} ${t.artists || ''}`.toLowerCase().includes(kw));
    }
    const P = getPlayer();
    return (P && P.state && Array.isArray(P.state.queue)) ? P.state.queue : [];
  }

  function renderLobbyTrackCard() {
    if (!dom.nowTrack) return;
    const t = state.track;
    if (!t) {
      dom.nowTrack.innerHTML = `
        <div class="lg-now-track__cover">◆</div>
        <div class="lg-now-track__meta">
          <div class="lg-now-track__name">请选择一首歌曲</div>
          <div class="lg-now-track__artist">支持当前队列、五平台在线搜歌与本地音乐</div>
          <div class="lg-now-track__status is-loading">等待选曲</div>
        </div>
      `;
      return;
    }

    const cover = coverUrlOf(t.cover, 160);
    let statusCls = '';
    let statusTxt = '音轨与歌词已就绪 · 可立即启程';
    if (state.resolving) {
      statusCls = ' is-loading';
      statusTxt = '正在解析音轨直链与歌词…';
    } else if (state.resolveError || !state.audioUrl) {
      statusCls = ' is-err';
      statusTxt = state.resolveError || '该曲目暂无可用播放直链';
    }

    dom.nowTrack.innerHTML = `
      <div class="lg-now-track__cover">${cover ? `<img src="${esc(cover)}" alt="">` : '◆'}</div>
      <div class="lg-now-track__meta">
        <div class="lg-now-track__name">${esc(t.name)}</div>
        <div class="lg-now-track__artist">${esc(t.artists)}</div>
        <div class="lg-now-track__status${statusCls}">${esc(statusTxt)}</div>
      </div>
    `;
  }

  function renderTrackList() {
    if (!dom.tracklist) return;
    if (state.sourceTab === 'search' && state.searchLoading) {
      dom.tracklist.innerHTML = `<div class="lg-empty">正在搜索曲目…</div>`;
      return;
    }
    if (state.sourceTab === 'search' && state.searchError) {
      dom.tracklist.innerHTML = `<div class="lg-empty">${esc(state.searchError)}</div>`;
      return;
    }

    const list = getVisibleTrackList();
    if (!list.length) {
      const hint = state.sourceTab === 'search'
        ? '输入歌名或歌手，一键搜索全平台热歌'
        : (state.sourceTab === 'local' ? '暂无本地音乐，可在音乐库导入' : '当前播放队列为空，试试在线搜歌');
      dom.tracklist.innerHTML = `<div class="lg-empty">${esc(hint)}</div>`;
      return;
    }

    const curKey = trackKey(state.track);
    dom.tracklist.innerHTML = list.map((t, i) => {
      const k = trackKey(t);
      const active = curKey && k === curKey;
      const cover = coverUrlOf(t.cover, 80);
      const srcLabel = SOURCE_LABELS[t.source || 'netease'] || (t.source || '');
      return `
        <button type="button" class="lg-trackrow${active ? ' is-on' : ''}" data-idx="${i}" data-key="${esc(k)}">
          <span class="lg-trackrow__img">${cover ? `<img src="${esc(cover)}" loading="lazy" alt="">` : ''}</span>
          <span class="lg-trackrow__txt">
            <div class="lg-trackrow__n">${esc(t.name || '未命名')}</div>
            <div class="lg-trackrow__a">${esc(normalizeArtists(t.artists || t.artist || t.singer))}</div>
          </span>
          <span class="lg-trackrow__src">${esc(srcLabel)}</span>
        </button>
      `;
    }).join('');
  }

  function renderTrackListActive() {
    if (!dom.tracklist) return;
    const curKey = trackKey(state.track);
    dom.tracklist.querySelectorAll('.lg-trackrow').forEach((row) => {
      row.classList.toggle('is-on', !!curKey && row.dataset.key === curKey);
    });
  }

  function updateStartButton() {
    if (!dom.btnStart) return;
    const ready = !!(state.track && state.audioUrl && !state.resolving && !state.threeError);
    dom.btnStart.disabled = !ready;
  }

  function renderPrepCard() {
    if (!dom.prepTitle) return;
    const t = state.track;
    const cover = t ? coverUrlOf(t.cover, 160) : '';
    if (cover) dom.prepCover.src = cover;
    dom.prepTitle.textContent = t ? `${t.name} · ${t.artists}` : '正在生成折光长桥…';
    const pct = Math.round(clamp(state.analyzeProgress, 0.05, 1) * 100);
    dom.prepMsg.textContent = `${state.analyzeMsg || '正在解析鼓点与节拍网格…'} (${pct}%)`;
    dom.prepFill.style.width = `${pct}%`;
  }

  function showCountdownText(text, isGo) {
    if (!dom.countdownNum) return;
    dom.countdownNum.className = `lg-countdown__num${isGo ? ' is-go' : ''}`;
    dom.countdownNum.textContent = text;
    void dom.countdownNum.offsetWidth;
    const bpm = Math.round((state.chart && state.chart.bpm) || 120);
    dom.countdownSub.textContent = isGo ? 'STEP INTO THE LIGHT' : `${bpm} BPM · LISTEN TO THE BEAT`;
  }

  function prepareHudForTrack() {
    const t = state.track;
    const cover = t ? coverUrlOf(t.cover, 120) : '';
    if (cover) dom.hudCover.src = cover;
    dom.hudName.textContent = (t && t.name) || 'LIZI PULSE';
    const bpm = Math.round((state.chart && state.chart.bpm) || 120);
    dom.hudBpm.textContent = `${bpm} BPM${state.speed !== 1 ? ` · ${state.speed}×` : ''}`;
    dom.hudProg.style.width = '0%';
    dom.lyricMain.textContent = '';
    dom.lyricTr.textContent = '';
    dom.lyricBanner.classList.remove('is-on');
    const s = stage();
    if (s && typeof s.setWallLyric === 'function') {
      s.setWallLyric('', '');
    }
    syncHud(true);
  }

  function bumpComboDom() {
    if (!dom.comboNum) return;
    dom.comboNum.classList.remove('is-bump');
    void dom.comboNum.offsetWidth;
    dom.comboNum.classList.add('is-bump');
    setTimeout(() => dom.comboNum && dom.comboNum.classList.remove('is-bump'), 95);
  }

  function syncHud(forceLife) {
    if (!dom.scoreVal) return;
    const game = getGame();

    const score = Number(game.score) || 0;
    const combo = Number(game.combo) || 0;
    const mult = Number(game.mult) || 1;
    const isFever = !!game.isFever;

    dom.scoreVal.textContent = score.toLocaleString('en-US');
    dom.scoreAcc.textContent = `${computeAccuracy().toFixed(1)}%`;

    const grade = computeGrade(false);
    dom.hudGrade.textContent = grade;
    dom.hudGrade.dataset.grade = grade;

    dom.comboNum.textContent = String(combo);
    dom.multVal.textContent = `×${mult}`;
    dom.comboLabel.textContent = isFever ? 'PRISM FEVER' : (mult >= 4 ? 'PEAK FLOW' : 'COMBO');
    dom.comboBox.classList.toggle('is-max', mult >= 4);
    dom.comboBox.classList.toggle('is-fever', isFever);

    const rawMeter = game.feverMeter != null
      ? game.feverMeter
      : (game.flowMeter != null ? game.flowMeter : (game.showtimeMeter != null ? game.showtimeMeter : (isFever ? 1 : clamp(combo / 24, 0, 1))));
    const pct = Math.round(clamp(Number(rawMeter) || 0, 0, 1) * 100);
    dom.feverFill.style.width = `${isFever ? 100 : pct}%`;
    dom.feverBar.classList.toggle('is-hot', isFever);
    dom.feverTag.classList.toggle('is-on', isFever || mult >= 4);
    dom.feverTag.textContent = isFever ? 'PRISM FEVER ×1.5' : `FLOW MULTIPLIER ×${mult}`;

    if (forceLife || state.mode === 'chill' || state.mode === 'hardcore') {
      if (state.mode === 'hardcore') {
        const maxShields = Number(game.maxShields ?? game.maxHp ?? 3) || 3;
        const curShields = clamp(
          Number(game.shields ?? game.hp ?? maxShields) || 0,
          0,
          maxShields
        );
        const icons = [];
        for (let i = 0; i < maxShields; i++) {
          const lost = i >= curShields;
          icons.push(
            `<svg class="lg-shield${lost ? ' is-lost' : ''}" viewBox="0 0 24 24" aria-hidden="true">`
            + `<path d="M12 2.5L20 6.5V12.5C20 17.1 16.6 20.6 12 22C7.4 20.6 4 17.1 4 12.5V6.5L12 2.5Z" fill="currentColor"/>`
            + `</svg>`
          );
        }
        dom.lifeBar.innerHTML = `<span class="lg-life-bar__lbl">护盾</span><span class="lg-shield-row">${icons.join('')}</span>`;
      } else {
        const invulnBeats = Number(game.invulnBeats ?? (game.player && game.player.invulnBeats) ?? 0) || 0;
        const invulnTimer = Number(game.invulnTimer ?? (game.player && game.player.invulnTimer) ?? 0) || 0;
        const shielded = invulnBeats > 0 || invulnTimer > 0.05;
        dom.lifeBar.innerHTML = `<span class="lg-chill-pill${shielded ? ' is-shield' : ''}"><span class="lg-chill-pill__dot"></span>${shielded ? '折光护盾中' : '畅玩不断歌'}</span>`;
      }
    }
  }

  function syncHudProgress() {
    if (!dom.hudProg) return;
    const game = getGame();
    const dur = Math.max(
      1,
      (sound.audio && Number.isFinite(sound.audio.duration) && sound.audio.duration > 0)
        ? sound.audio.duration
        : state.duration
    );
    const pct = clamp(((game.songTime || 0) / dur) * 100, 0, 100);
    dom.hudProg.style.width = `${pct.toFixed(2)}%`;
  }

  function syncLiveLyric(audioTime) {
    if (!state.lines.length) return;
    const game = getGame();
    // Qishui chorus clip alignment: add clipStartMs offset!
    const songTime = audioTime + (state.clipStartMs || 0) / 1000;
    const idx = findLyricIndex(state.lines, songTime);
    if (idx === game.lastLyricIdx) return;
    game.lastLyricIdx = idx;

    const line = idx >= 0 ? state.lines[idx] : null;
    const s = stage();
    if (!line || (!line.text && !line.tr)) {
      dom.lyricBanner.classList.remove('is-on');
      if (s && typeof s.setWallLyric === 'function') s.setWallLyric('', '');
      return;
    }

    const mainTxt = line.text || line.tr || '';
    const trTxt = (line.text && line.tr) ? line.tr : '';
    dom.lyricMain.textContent = mainTxt;
    dom.lyricTr.textContent = trTxt;
    dom.lyricBanner.classList.add('is-on');
    if (s && typeof s.setWallLyric === 'function') s.setWallLyric(mainTxt, trTxt);
  }

  function renderResultCard() {
    const t = state.track;
    const game = getGame();
    const cover = t ? coverUrlOf(t.cover, 160) : '';
    if (cover) dom.resCover.src = cover;

    dom.resEyebrow.textContent = game.failed ? 'SHIELD DEPLETED' : 'TRAJECTORY COMPLETE';
    dom.resEyebrow.classList.toggle('is-fail', !!game.failed);
    dom.resTitle.textContent = (t && t.name) || 'LIZI PULSE';

    const modeLabel = state.mode === 'hardcore' ? '完美大师' : '畅玩不断歌';
    const bpm = Math.round((state.chart && state.chart.bpm) || 120);
    const speedSuffix = state.speed !== 1 ? ` · ${state.speed}×` : '';
    dom.resSub.textContent = `${(t && t.artists) || ''} · ${modeLabel} · ${bpm} BPM${speedSuffix}`;

    const grade = computeGrade(true);
    dom.resGrade.textContent = grade;
    dom.resGrade.dataset.grade = grade;

    const score = Number(game.score) || 0;
    const maxCombo = Number(game.maxCombo) || 0;
    const crystals = Number(game.crystalsCollected ?? game.crystals ?? game.gems ?? 0) || 0;
    const totalCrystals = Number(game.totalCrystals ?? 0) || 0;

    const turnsHit = Number(game.turnsHit ?? game.turnsNailed ?? game.turnHits ?? game.turns ?? 0) || 0;
    const jumpsHit = Number(game.jumpsHit ?? game.jumpsNailed ?? game.jumpHits ?? game.jumps ?? 0) || 0;
    const hasManeuverCounts = (
      game.turnsHit != null || game.turnsNailed != null || game.turnHits != null || game.turns != null
      || game.jumpsHit != null || game.jumpsNailed != null || game.jumpHits != null || game.jumps != null
    );
    const perfectCount = Number(game.perfectCount) || 0;
    const greatCount = Number(game.greatCount) || 0;
    const missCount = Number(game.missCount) || 0;
    const maneuvers = hasManeuverCounts ? (turnsHit + jumpsHit) : (perfectCount + greatCount);

    dom.resScore.textContent = score.toLocaleString('en-US');
    dom.statCombo.textContent = String(maxCombo);
    dom.statPerf.textContent = `${Math.round(computeAccuracy())}%`;
    dom.statCrystals.textContent = totalCrystals > 0 ? `${crystals}/${totalCrystals}` : String(crystals);
    dom.statManeuvers.textContent = String(maneuvers);

    dom.resBreakdown.innerHTML = `
      <span class="lg-bd-item lg-bd-item--gold">PERFECT <b>${perfectCount}</b></span>
      <span class="lg-bd-item">GREAT <b>${greatCount}</b></span>
      <span class="lg-bd-item">TURNS <b>${turnsHit}</b></span>
      <span class="lg-bd-item">JUMPS <b>${jumpsHit}</b></span>
      <span class="lg-bd-item lg-bd-item--miss">MISS <b>${missCount}</b></span>
    `;
  }

  /* ------------------------------------------------------------------ *
   * Public Entry Points: window.LIZI_GAME = { open, close }
   * ------------------------------------------------------------------ */
  function open() {
    NS.audio.state.ui = NS.ui;
    if (!root) buildDom();
    if (state.open) return;

    state.open = true;
    state.threeError = '';
    pointerGesture = null;
    if (dom.errBanner) dom.errBanner.hidden = true;
    state.showTouchPad = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

    pauseMainPlayer();
    root.hidden = false;
    document.body.classList.add('is-lizi-game-open');
    window.addEventListener('keydown', onGlobalKeydown, true);
    window.addEventListener('resize', resizeCanvases);
    window.addEventListener('blur', onWindowBlur);

    resizeCanvases();
    syncControlsDom();
    setPhase('lobby');
    renderTrackList();

    // Lazy-load local Three.js ONLY when open() is called
    ensureThreeLoaded()
      .then(() => {
        if (!state.open) return;
        state.threeReady = !!initThreeScene();
        if (state.threeReady) {
          resizeCanvases();
          const s = stage();
          if (s && typeof s.rebuildThemeColors === 'function') s.rebuildThemeColors();
          else if (s && typeof s.rebuildFloorTexture === 'function') s.rebuildFloorTexture();
          if (NS.rigs && typeof NS.rigs.recolorRunnerForTheme === 'function') {
            NS.rigs.recolorRunnerForTheme(getGfx().runnerRig);
          }
        }
        updateStartButton();
      })
      .catch((err) => {
        if (!state.open) return;
        state.threeError = (err && err.message) || 'Three.js 加载失败';
        showErrorBanner(state.threeError);
        updateStartButton();
      });

    // Auto-select current track from host Player
    const P = getPlayer();
    const curMain = (P && P.state && Array.isArray(P.state.queue) && P.state.index >= 0)
      ? P.state.queue[P.state.index]
      : null;
    if (curMain && (!state.track || trackKey(curMain) !== trackKey(state.track))) {
      selectTrack(curMain);
    } else if (!state.track && P && P.state && Array.isArray(P.state.queue) && P.state.queue.length) {
      selectTrack(P.state.queue[0]);
    } else {
      renderLobbyTrackCard();
      updateStartButton();
    }

    lastFramePerf = 0;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(mainLoop);
  }

  function close() {
    if (!state.open) return;
    if (state.analyzeAbort) {
      try { state.analyzeAbort.abort(); } catch { /* ignore */ }
      state.analyzeAbort = null;
    }
    stopAudioPlayback();
    state.open = false;

    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }

    if (root) root.hidden = true;
    document.body.classList.remove('is-lizi-game-open');
    window.removeEventListener('keydown', onGlobalKeydown, true);
    window.removeEventListener('resize', resizeCanvases);
    window.removeEventListener('blur', onWindowBlur);
  }

  Object.assign(NS.ui, {
    showErrorBanner,
    bumpComboDom,
    syncHud,
    finishRun,
    setPhase,
    renderLobbyTrackCard,
    renderTrackList,
    renderTrackListActive,
    updateStartButton,
    onAudioEnded,
    open,
    close,
  });

  window.LIZI_GAME = { open, close };

})(window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {});
