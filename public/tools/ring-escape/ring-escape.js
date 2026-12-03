/* ==========================================================================
   LIZI Air · 破环解压（Ring Escape · public/tools/ring-escape/ring-escape.js）
   --------------------------------------------------------------------------
   深度音乐互动版：
     1. 彻底零画面震动（稳定顺滑）+ 鼓点低频微呼吸（仅白球光晕与内圈半径 1~2px 柔和呼吸）
     2. 实时音乐潜声交互：
        - 困在圆环内未破层时 → 主音乐变“潜水电话”小声闷音，球撞壁音效也同步闷化
        - 穿过缺口破层瞬间 → 微妙破水气息过渡 + 主音乐立刻恢复清澈原声
        - 退出浮层时 → Beat.clearMuffle() 彻底直通归还音频链路
     3. 随歌曲进度越到后面越通畅 + 「同步整首」仪式感模式：
        - 根据歌曲剩余时长柔和调节畅通度，在歌曲尾声最后几秒刚好破完最后一环放烟花
        - 支持「同步整首 / 5,000 / 20,000 / ∞ 无限」与切歌自动续开新局
     4. 随歌配色（专辑封面动态提取三色阶平滑渐变）+ 中心暗圈柔和歌词 + 迷你切歌键
   ========================================================================== */
window.LIZI_RING_ESCAPE = (() => {
  'use strict';

  const TWO_PI = Math.PI * 2;
  const DEG_TO_RAD = Math.PI / 180;
  const LAVA_PALETTE = [
    [240, 106, 36],  // 熔岩橙
    [232, 168, 56],  // 琥珀金
    [217, 32, 32],   // 炽烈绯红
  ];
  const STRATUM_SPEED_POOL = [0.68, -0.56, 0.92, -0.78, 0.62, -0.88, 0.80, -0.64, 0.98, -0.58];

  function getBeat() {
    try { return (typeof Beat !== 'undefined' && Beat) || window.__LIZI_BEAT || null; }
    catch { return window.__LIZI_BEAT || null; }
  }

  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }

  function getAPI() {
    try { return (typeof API !== 'undefined' && API) || window.API || null; }
    catch { return window.API || null; }
  }

  function normalizeAngle(a) {
    let res = a % TWO_PI;
    if (res < 0) res += TWO_PI;
    return res;
  }

  function shortestAngleDiff(a, b) {
    let d = (a - b) % TWO_PI;
    if (d > Math.PI) d -= TWO_PI;
    if (d < -Math.PI) d += TWO_PI;
    return d;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function formatRingColor(rgb, ringIndex, depthRatio) {
    const grooveMod = 1.04 - depthRatio * 0.24 + Math.sin(ringIndex * 0.45) * 0.04;
    const r = Math.min(255, Math.max(0, Math.round(rgb[0] * grooveMod)));
    const g = Math.min(255, Math.max(0, Math.round(rgb[1] * grooveMod)));
    const b = Math.min(255, Math.max(0, Math.round(rgb[2] * grooveMod)));
    return `rgb(${r},${g},${b})`;
  }

  /** 将提取到的封面三色提亮并拉出层次，保证在暗底上既忠实封面气氛又清晰高级 */
  function polishCoverPalette(rawColors) {
    if (!Array.isArray(rawColors) || !rawColors.length) return LAVA_PALETTE.map((c) => c.slice());
    const lift = (rgb, minLum, satBoost) => {
      if (!Array.isArray(rgb) || rgb.length < 3) return [240, 106, 36];
      let r = clamp(Number(rgb[0]) || 0, 0, 255);
      let g = clamp(Number(rgb[1]) || 0, 0, 255);
      let b = clamp(Number(rgb[2]) || 0, 0, 255);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < minLum) {
        const gain = minLum / Math.max(18, lum);
        r = Math.min(255, r * gain + 14);
        g = Math.min(255, g * gain + 14);
        b = Math.min(255, b * gain + 14);
      }
      const avg = (r + g + b) / 3;
      r = clamp(avg + (r - avg) * satBoost, 24, 250);
      g = clamp(avg + (g - avg) * satBoost, 24, 250);
      b = clamp(avg + (b - avg) * satBoost, 24, 250);
      return [Math.round(r), Math.round(g), Math.round(b)];
    };
    const c0 = lift(rawColors[0], 118, 1.24);
    const c1 = lift(rawColors[1] || rawColors[0], 142, 1.18);
    const c2 = lift(rawColors[2] || rawColors[0], 96, 1.30);
    /* 如果三色过于接近，略微拉开明暗色相层次，保持同心岩层纹理感 */
    const diff01 = Math.abs(c0[0] - c1[0]) + Math.abs(c0[1] - c1[1]) + Math.abs(c0[2] - c1[2]);
    if (diff01 < 48) {
      c1[0] = clamp(Math.round(c0[0] * 1.18 + 18), 30, 252);
      c1[1] = clamp(Math.round(c0[1] * 1.14 + 14), 30, 252);
      c1[2] = clamp(Math.round(c0[2] * 1.12 + 12), 30, 252);
    }
    const diff02 = Math.abs(c0[0] - c2[0]) + Math.abs(c0[1] - c2[1]) + Math.abs(c0[2] - c2[2]);
    if (diff02 < 48) {
      c2[0] = clamp(Math.round(c0[0] * 0.78), 24, 245);
      c2[1] = clamp(Math.round(c0[1] * 0.68), 20, 240);
      c2[2] = clamp(Math.round(c0[2] * 0.86 + 16), 24, 248);
    }
    return [c0, c1, c2];
  }

  /* ------------------------------------------------------------------ *
   * 过程式音效引擎：
   *  - 圈内撞壁时同步走 380Hz 低通闷音（与潜水主音乐浑然一体）
   *  - 破层瞬间叠加极轻破水气息过渡（playBreakSplash）
   *  - 连击升调马林巴清脆透亮，可单独一键静音
   * ------------------------------------------------------------------ */
  class SoundEngine {
    constructor() {
      this.ctx = null;
      this.muted = false;
      this.lastStreakTime = 0;
      this.lastSplashTime = 0;
      this.noiseBuffer = null;
      this.pentatonic = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24];
    }

    unlock() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        this._createNoiseBuffer();
      }
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    }

    _createNoiseBuffer() {
      if (!this.ctx) return;
      const length = Math.floor(this.ctx.sampleRate * 0.16);
      const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (length * 0.28));
      }
      this.noiseBuffer = buffer;
    }

    toggleMute() {
      this.muted = !this.muted;
      return this.muted;
    }

    playBounce(speedRatio = 0.6, muffled = false) {
      if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
      const now = this.ctx.currentTime;
      const clamped = Math.max(0.25, Math.min(1, speedRatio));

      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = muffled ? 'sine' : 'triangle';
      const baseFreq = muffled ? (115 + clamped * 68) : (145 + clamped * 115);
      osc.frequency.setValueAtTime(baseFreq * (muffled ? 1.25 : 1.5), now);
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.55, now + 0.08);

      const peak = (muffled ? 0.075 : 0.11) * clamped;
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(peak, now + (muffled ? 0.01 : 0.005));
      gain.gain.exponentialRampToValueAtTime(0.001, now + (muffled ? 0.10 : 0.085));

      if (muffled) {
        const lp = this.ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(360, now);
        lp.Q.value = 1.5;
        osc.connect(lp);
        lp.connect(gain);
      } else {
        osc.connect(gain);
      }
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.11);

      /* 仅非闷音态叠高频脆火花，圈内保持沉闷包裹感 */
      if (!muffled && this.noiseBuffer) {
        const noise = this.ctx.createBufferSource();
        noise.buffer = this.noiseBuffer;
        const filter = this.ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(2200 + clamped * 1600, now);
        filter.Q.value = 1.8;

        const nGain = this.ctx.createGain();
        nGain.gain.setValueAtTime(0.036 * clamped, now);
        nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.055);

        noise.connect(filter);
        filter.connect(nGain);
        nGain.connect(this.ctx.destination);
        noise.start(now);
        noise.stop(now + 0.06);
      }
    }

    /* 破水而出微气息：从圈内闷音冲破到原声的那一刻，给一缕极轻的扫频空气感 */
    playBreakSplash() {
      if (this.muted || !this.ctx || this.ctx.state !== 'running' || !this.noiseBuffer) return;
      const nowMs = performance.now();
      if (nowMs - this.lastSplashTime < 420) return;
      this.lastSplashTime = nowMs;

      const now = this.ctx.currentTime;
      const noise = this.ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;

      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(520, now);
      bp.frequency.exponentialRampToValueAtTime(3200, now + 0.11);
      bp.Q.value = 1.2;

      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(0.034, now + 0.025);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.13);

      noise.connect(bp);
      bp.connect(g);
      g.connect(this.ctx.destination);
      noise.start(now);
      noise.stop(now + 0.14);
    }

    playStreak(streak) {
      if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
      const nowMs = performance.now();
      if (nowMs - this.lastStreakTime < 38) return;
      this.lastStreakTime = nowMs;

      const now = this.ctx.currentTime;
      const step = Math.min(streak - 1, 90);
      const noteIdx = step % this.pentatonic.length;
      const climb = Math.min(36, this.pentatonic[noteIdx] * 0.85 + Math.log2(streak + 1) * 3.1);
      const freq = 310 * Math.pow(2, climb / 12);

      const osc = this.ctx.createOscillator();
      const osc2 = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const gain2 = this.ctx.createGain();

      osc.type = 'sine';
      osc2.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now);
      osc2.frequency.setValueAtTime(freq * 2, now);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.072, now + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

      gain2.gain.setValueAtTime(0.02, now);
      gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.075);

      osc.connect(gain);
      osc2.connect(gain2);
      gain2.connect(gain);
      gain.connect(this.ctx.destination);

      osc.start(now);
      osc2.start(now);
      osc.stop(now + 0.17);
      osc2.stop(now + 0.17);
    }

    playVictory() {
      if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
      const now = this.ctx.currentTime;
      const notes = [261.63, 329.63, 392.00, 493.88, 587.33, 783.99, 1046.50];
      notes.forEach((freq, idx) => {
        const t = now + idx * 0.055;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = idx % 2 === 0 ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, t);

        gain.gain.setValueAtTime(0.001, t);
        gain.gain.linearRampToValueAtTime(0.105, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 1.15);

        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(t);
        osc.stop(t + 1.2);
      });
    }
  }

  /* ------------------------------------------------------------------ *
   * 实例状态
   * ------------------------------------------------------------------ */
  let root = null;
  let el = {};
  let ctx = null;
  let opened = false;
  let rafId = 0;
  let lastFrameTime = 0;
  let victoryTimer = 0;
  let audioPollTimer = 0;
  let coverToken = 0;
  let lastCoverKey = '';
  let lastTrackKey = '';
  const sound = new SoundEngine();

  const state = {
    mode: 'auto',
    /* totalRings: -1 = 同步整首歌, 0 = ∞ 无限模式, >0 = 固定环数 */
    totalRings: -1,
    activeTargetRings: 12000, // 同步整首模式按当前歌长计算出的目标环数
    ballSpeedScale: 1.0,
    layerSpinScale: 1.05,
    gapDegrees: 92,
    musicLink: true,
    coverTheme: true,         // 随歌配色（专辑封面动态取色）
    showLyrics: true,         // 中心暗圈嵌入实时歌词
    audioMuffled: null,
    breakGrace: 0,
    songFlow: 0,
    paceBias: 0,              // 同步整首模式动态节奏微调 (-0.35..+0.85)
    beatPulse: 0,             // 鼓点微呼吸 (0..1)，零画面震动

    paletteCur: LAVA_PALETTE.map((c) => c.slice()),
    paletteTarget: LAVA_PALETTE.map((c) => c.slice()),

    curLyric: '',
    lyricFade: 0,
    lastLyricKey: '',

    strata: [],
    rings: [],
    lowerCycleIdx: 0,
    activeRingIndex: 0,
    cameraBaseIndex: 0,
    timeSinceLastBreak: 0,

    playerTorqueVel: 0,
    keys: { left: false, right: false },
    isDragging: false,
    isSliderDragging: false,
    sliderDeg: 0,
    lastPointerX: 0,

    width: 1280,
    height: 720,
    cx: 640,
    cy: 360,
    baseRadius: 110,
    ringSpacing: 2.85,
    ballRadius: 6.5,

    ball: { x: 0, y: -35, vx: 120, vy: -30, trail: [] },

    streak: 0,
    maxStreak: 0,
    bounces: 0,
    streakScale: 1,
    startTime: 0,
    elapsedTime: 0,
    escaped: false,

    lightnings: [],
    shockwaves: [],
    sparks: [],
    fireworks: [],
    hintTimer: 0,
  };

  /* ------------------------------------------------------------------ *
   * 封面取色主题同步（切歌平滑过渡）
   * ------------------------------------------------------------------ */
  function currentTrackInfo() {
    const P = getPlayer();
    const st = P && P.state;
    const track = (st && Array.isArray(st.queue) && st.index >= 0) ? st.queue[st.index] : null;
    const audio = P && P.audio;
    const dur = (audio && Number.isFinite(audio.duration) && audio.duration > 10) ? audio.duration : 0;
    const cur = (audio && Number.isFinite(audio.currentTime)) ? Math.max(0, audio.currentTime) : 0;
    const playing = !!(audio && !audio.paused);
    const hasQueue = !!(st && Array.isArray(st.queue) && st.queue.length > 0);
    return { P, track, audio, dur, cur, playing, hasQueue };
  }

  function refreshCoverPalette(force) {
    if (!state.coverTheme) {
      state.paletteTarget = LAVA_PALETTE.map((c) => c.slice());
      lastCoverKey = '';
      return;
    }
    const { P, track } = currentTrackInfo();
    const rawCover = track && (track.cover || track.pic || (track.al && track.al.picUrl));
    if (!rawCover || !P || typeof P.extractColors !== 'function') {
      state.paletteTarget = LAVA_PALETTE.map((c) => c.slice());
      lastCoverKey = '';
      return;
    }
    const key = String(rawCover);
    if (!force && key === lastCoverKey) return;
    lastCoverKey = key;

    const api = getAPI();
    const imgUrl = (api && typeof api.img === 'function') ? api.img(rawCover, 400) : rawCover;
    const tok = ++coverToken;
    Promise.resolve(P.extractColors(imgUrl))
      .then((colors) => {
        if (tok !== coverToken || !state.coverTheme) return;
        state.paletteTarget = polishCoverPalette(colors);
      })
      .catch(() => {
        if (tok !== coverToken) return;
        state.paletteTarget = LAVA_PALETTE.map((c) => c.slice());
      });
  }

  function updatePaletteSmooth(dt) {
    const k = Math.min(1, dt * 3.0);
    for (let i = 0; i < 3; i++) {
      const cur = state.paletteCur[i];
      const tgt = state.paletteTarget[i];
      cur[0] += (tgt[0] - cur[0]) * k;
      cur[1] += (tgt[1] - cur[1]) * k;
      cur[2] += (tgt[2] - cur[2]) * k;
    }
    if (root) {
      const p0 = state.paletteCur[0];
      root.style.setProperty('--re-accent', `rgb(${Math.round(p0[0])},${Math.round(p0[1])},${Math.round(p0[2])})`);
      root.style.setProperty('--re-accent-glow', `rgba(${Math.round(p0[0])},${Math.round(p0[1])},${Math.round(p0[2])},0.78)`);
    }
  }

  /* ------------------------------------------------------------------ *
   * 实时歌词读取（自动同步当前演唱句，无歌词时静默展示歌名）
   * ------------------------------------------------------------------ */
  function syncCurrentLyric(dt) {
    if (!state.showLyrics) {
      state.curLyric = '';
      state.lyricFade = 0;
      return;
    }
    const { P, track, audio, playing } = currentTrackInfo();
    let nextText = '';
    let key = '';

    if (P && P.state && Array.isArray(P.state.lyric) && P.state.lyric.length && audio) {
      const info = typeof P.lyricAt === 'function' ? P.lyricAt(audio.currentTime || 0) : { index: P.state.lyricIndex };
      const idx = info && Number.isInteger(info.index) ? info.index : -1;
      if (idx >= 0 && P.state.lyric[idx]) {
        nextText = String(P.state.lyric[idx].text || '').trim();
        key = `l:${idx}:${nextText}`;
      }
    }
    if (!nextText && track && playing) {
      nextText = String(track.name || '').trim();
      key = `t:${nextText}`;
    }

    if (key !== state.lastLyricKey) {
      state.lastLyricKey = key;
      state.curLyric = nextText;
      state.lyricFade = 0.08;
    } else if (state.curLyric) {
      state.lyricFade = Math.min(1, state.lyricFade + dt * 3.8);
    }
  }

  /* ------------------------------------------------------------------ *
   * 实时音乐交互（破层原声 + 破水气息 / 圈内潜水闷音）
   * ------------------------------------------------------------------ */
  function syncMusicMuffle(wantMuffled, force) {
    if (!opened) return;
    const B = getBeat();
    const targetMuffled = state.musicLink ? !!wantMuffled : false;
    const wasMuffled = state.audioMuffled;
    if (!force && wasMuffled === targetMuffled) return;
    state.audioMuffled = targetMuffled;

    if (wasMuffled === true && targetMuffled === false && state.musicLink && !force) {
      sound.playBreakSplash();
    }

    if (B && typeof B.setMuffle === 'function') {
      if (targetMuffled) B.setMuffle(1, { tc: 0.17 });
      else B.setMuffle(0, { tc: 0.042 });
    }
    paintAudioPill();
  }

  function computeSongFlow() {
    const { dur, cur } = currentTrackInfo();
    if (dur > 10) return clamp(cur / dur, 0, 1);
    const total = effectiveTotalRings();
    if (total > 0) return clamp(state.activeRingIndex / total, 0, 1);
    const elapsed = (performance.now() - state.startTime) / 1000;
    return clamp(elapsed / 180, 0, 1);
  }

  function effectiveTotalRings() {
    if (state.totalRings === 0) return 0; // ∞ 无限
    if (state.totalRings === -1) return state.activeTargetRings;
    return state.totalRings;
  }

  function computeSongRingBudget() {
    const { dur, cur } = currentTrackInfo();
    if (dur > 15) {
      const remainSec = Math.max(25, dur - cur);
      return clamp(Math.round(remainSec * 52), 1800, 32000);
    }
    return 14000;
  }

  function paintAudioPill() {
    if (!el.audioPill || !el.audioLabel || !el.audioPlay) return;
    const { playing, hasQueue, dur, cur } = currentTrackInfo();
    const pct = Math.round(state.songFlow * 100);

    el.audioPill.classList.remove('is-clear', 'is-muffled', 'is-off');
    if (!state.musicLink) {
      el.audioPill.classList.add('is-off');
      el.audioLabel.textContent = '音乐联动已关';
    } else if (!playing) {
      el.audioPill.classList.add('is-off');
      el.audioLabel.textContent = hasQueue ? '点击播放音乐' : '播放音乐即联动';
    } else if (state.audioMuffled) {
      el.audioPill.classList.add('is-muffled');
      el.audioLabel.textContent = `圈内潜声 · 畅通 ${pct}%`;
    } else {
      el.audioPill.classList.add('is-clear');
      el.audioLabel.textContent = `破层原声 · 畅通 ${pct}%`;
    }

    el.audioPlay.hidden = !hasQueue;
    if (el.btnPrev) el.btnPrev.hidden = !hasQueue;
    if (el.btnNext) el.btnNext.hidden = !hasQueue;
    el.audioPlay.innerHTML = playing
      ? '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3" y="2.5" width="3.6" height="11" rx="1"/><rect x="9.4" y="2.5" width="3.6" height="11" rx="1"/></svg>'
      : '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><polygon points="4 2.5 13.5 8 4 13.5"/></svg>';

    if (el.songProgFill) {
      const p = dur > 10 ? clamp((cur / dur) * 100, 0, 100) : 0;
      el.songProgFill.style.width = `${p.toFixed(2)}%`;
    }
  }

  /* 检查是否切换了歌曲（切歌时自动刷新封面色，同步整首模式下自动开启新一轮） */
  function pollTrackChange() {
    if (!opened) return;
    const { track, dur } = currentTrackInfo();
    const tk = track ? `${track.source || ''}:${track.id || track.name || ''}` : '';
    if (tk !== lastTrackKey) {
      const hadPrev = !!lastTrackKey;
      lastTrackKey = tk;
      refreshCoverPalette(true);
      state.lastLyricKey = '';
      if (hadPrev && tk && state.totalRings === -1) {
        /* 同步整首模式：切到下一首歌后自动开启贴合新歌时长的新一轮 */
        resetGame();
      }
    } else if (state.totalRings === -1 && dur > 15 && state.activeRingIndex === 0 && !state.escaped) {
      /* 歌刚加载完拿到真实时长时，若还没开破就悄悄校准环数 */
      const ideal = computeSongRingBudget();
      if (Math.abs(ideal - state.activeTargetRings) > 2500) {
        state.activeTargetRings = ideal;
        generateLayeredMaze(state.activeTargetRings);
      }
    }
    paintAudioPill();
  }

  /* ------------------------------------------------------------------ *
   * 迷宫生成（波浪式岩层，存 colorSlot 0/1/2 实时跟随动态色板）
   * ------------------------------------------------------------------ */
  function appendStrata(targetRingCount) {
    let cursor = state.rings.length;
    let stratumId = state.strata.length;
    let cycleIdx = state.lowerCycleIdx;

    while (cursor < targetRingCount) {
      const isMiniCanyon = stratumId >= 3 && (stratumId % 5 === 3 || stratumId % 5 === 4);
      const bandSize = isMiniCanyon
        ? Math.round(95 + Math.random() * 55)
        : Math.round(68 + Math.random() * 64);

      let colorSlot;
      if (stratumId === 0) colorSlot = 0;
      else if (stratumId === 1) colorSlot = 1;
      else if (stratumId === 2) colorSlot = 2;
      else {
        colorSlot = (cycleIdx + 1) % 3;
        cycleIdx++;
      }

      let baseVel;
      if (stratumId === 0) {
        baseVel = 0.66;
      } else if (isMiniCanyon) {
        const dir = (Math.floor(stratumId / 5) % 2 === 0) ? 1 : -1;
        baseVel = dir * (0.48 + (stratumId % 2) * 0.08);
      } else {
        baseVel = STRATUM_SPEED_POOL[stratumId % STRATUM_SPEED_POOL.length];
      }

      const startIdx = cursor;
      const endIdx = Math.min(targetRingCount - 1, cursor + bandSize - 1);

      let initAngle = Math.random() * TWO_PI;
      let localGapAngle = Math.random() * TWO_PI;
      if (isMiniCanyon && stratumId % 5 === 4 && state.strata.length > 0 && state.rings.length > 0) {
        const prevStratum = state.strata[state.strata.length - 1];
        const prevRing = state.rings[state.rings.length - 1];
        initAngle = prevStratum.angle;
        localGapAngle = prevRing.gapCenter;
      }

      state.strata.push({
        id: stratumId,
        startIdx,
        endIdx,
        colorSlot,
        baseVel,
        currentVel: baseVel,
        angle: initAngle,
      });

      for (let i = startIdx; i <= endIdx; i++) {
        if (isMiniCanyon) {
          localGapAngle += 0.0022 + Math.sin(i * 0.03) * 0.003;
        } else {
          localGapAngle += Math.sin(i * 0.045) * 0.036 + Math.cos(i * 0.02) * 0.024;
        }
        const edgeJitter = (Math.random() * 2 - 1) * (3.6 * DEG_TO_RAD);
        const widthJitter = (Math.random() * 2 - 1) * (6.0 * DEG_TO_RAD);
        state.rings.push({
          stratumId,
          gapCenter: normalizeAngle(localGapAngle + edgeJitter),
          widthJitter,
        });
      }

      cursor = endIdx + 1;
      stratumId++;
    }

    state.lowerCycleIdx = cycleIdx;
    if (state.strata.length > 0 && state.rings.length > 0 && state.activeRingIndex === 0) {
      state.strata[0].angle = normalizeAngle(Math.PI * 0.42 - state.rings[0].gapCenter);
    }
  }

  function generateLayeredMaze(count) {
    state.strata = [];
    state.rings = [];
    state.lowerCycleIdx = 0;
    const initialCount = count > 0 ? count : 3000;
    appendStrata(initialCount);
  }

  function getRingGapHalfWidth(ring) {
    const f = state.songFlow;
    const smoothFlow = f * f * (3 - 2 * f);
    /* 随歌曲推进放宽缺口 + 同步整首模式的动态节奏微调 */
    const flowMul = clamp(0.78 + 0.74 * smoothFlow + state.paceBias * 0.42, 0.62, 1.88);
    const halfRad = (state.gapDegrees * 0.5 * flowMul) * DEG_TO_RAD + ring.widthJitter * 0.5;
    return clamp(halfRad, 0.36, 1.98);
  }

  function resizeCanvas() {
    if (!el.canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    state.width = window.innerWidth;
    state.height = window.innerHeight;
    el.canvas.width = Math.floor(state.width * dpr);
    el.canvas.height = Math.floor(state.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    state.cx = state.width / 2;
    state.cy = state.height / 2;
    const minDim = Math.min(state.width, state.height);
    state.baseRadius = Math.max(82, minDim * 0.225);
    const maxDist = Math.hypot(state.width * 0.5, state.height * 0.5);
    state.ringSpacing = Math.max(2.35, Math.min(3.15, (maxDist - state.baseRadius) / 148));
    state.ballRadius = Math.max(5.5, minDim * 0.013);
  }

  function showHint(text) {
    if (!el.hint || !el.hintText) return;
    el.hintText.textContent = text;
    el.hint.style.opacity = '1';
    el.hint.style.transform = 'translate(-50%, 0)';
    clearTimeout(state.hintTimer);
    state.hintTimer = setTimeout(() => {
      if (!el.hint) return;
      el.hint.style.opacity = '0';
      el.hint.style.transform = 'translate(-50%, 10px)';
    }, 4600);
  }

  function updateUIButtons() {
    if (!el.btnAuto) return;
    el.btnAuto.classList.toggle('is-active', state.mode === 'auto');
    el.btnPlay.classList.toggle('is-active', state.mode === 'play');
    el.nudgeWrap.classList.toggle('is-on', state.mode === 'play');
    if (el.hint) el.hint.classList.toggle('is-play-mode', state.mode === 'play');
    el.presets.forEach((btn) => {
      const val = parseInt(btn.dataset.rings, 10);
      btn.classList.toggle('is-active', val === state.totalRings);
    });
  }

  function applyManualAngleDelta(deltaRad) {
    if (!deltaRad || state.mode !== 'play' || state.escaped) return;
    const ringCount = state.rings.length;
    const activeStratumId = (state.activeRingIndex < ringCount)
      ? state.rings[state.activeRingIndex].stratumId
      : -1;
    for (let s = 0; s < state.strata.length; s++) {
      const stratum = state.strata[s];
      if (stratum.endIdx < state.activeRingIndex - 2) continue;
      const weight = s === activeStratumId ? 1.0 : 0.85;
      stratum.angle = normalizeAngle(stratum.angle + deltaRad * weight);
    }
  }

  function resetManualSlider() {
    state.sliderDeg = 0;
    state.isSliderDragging = false;
    if (el.rotSlider) el.rotSlider.value = '0';
    if (el.rotVal) el.rotVal.textContent = '0°';
  }

  function resetGame() {
    clearTimeout(victoryTimer);
    victoryTimer = 0;
    state.activeRingIndex = 0;
    state.cameraBaseIndex = 0;
    state.timeSinceLastBreak = 0;
    state.breakGrace = 0;
    state.paceBias = 0;
    state.playerTorqueVel = 0;

    if (state.totalRings === -1) {
      state.activeTargetRings = computeSongRingBudget();
      generateLayeredMaze(state.activeTargetRings);
    } else {
      generateLayeredMaze(state.totalRings);
    }

    state.songFlow = computeSongFlow();
    state.ball.x = (Math.random() - 0.5) * 26;
    state.ball.y = -state.baseRadius * 0.38;
    state.ball.vx = (Math.random() > 0.5 ? 1 : -1) * (120 + Math.random() * 45);
    state.ball.vy = -30;
    state.ball.trail = [];

    state.streak = 0;
    state.maxStreak = 0;
    state.bounces = 0;
    state.streakScale = 1;
    state.startTime = performance.now();
    state.elapsedTime = 0;
    state.escaped = false;

    state.lightnings = [];
    state.shockwaves = [];
    state.sparks = [];
    state.fireworks = [];

    if (el.victory) el.victory.hidden = true;
    resetManualSlider();
    updateUIButtons();
    refreshCoverPalette(false);
    syncMusicMuffle(true, true);

    if (state.mode === 'auto') {
      showHint(state.totalRings === -1
        ? '同步整首：越到歌曲后段越畅通，将在尾声破开最后一环！'
        : '圈内弹跳时呈潜水闷声，下坠破层瞬间恢复清澈原声！');
    } else {
      showHint('拖动底部滑杆 / 画面，或用滚轮、← → 精准旋开缺口，空格助推！');
    }
  }

  /* ------------------------------------------------------------------ *
   * 打击特效（零震动 · 颜色跟随当前主题色板）
   * ------------------------------------------------------------------ */
  function spawnImpactVFX(px, py, nx, ny, impactSpeed) {
    const intensity = Math.min(1, impactSpeed / 560);
    const boltCount = 2 + Math.floor(Math.random() * 3);
    const outAngle = Math.atan2(-ny, -nx);
    const targetSpan = state.ringSpacing * (26 + Math.random() * 19);

    for (let b = 0; b < boltCount; b++) {
      const baseDir = outAngle + (Math.random() - 0.5) * 1.35;
      const segments = [];
      let curX = px;
      let curY = py;
      const steps = 6 + Math.floor(Math.random() * 4);
      const stepLen = targetSpan / steps;

      for (let s = 0; s < steps; s++) {
        const jitter = (Math.random() - 0.5) * 0.88;
        const nextX = curX + Math.cos(baseDir + jitter) * stepLen;
        const nextY = curY + Math.sin(baseDir + jitter) * stepLen;
        segments.push({ x1: curX, y1: curY, x2: nextX, y2: nextY, width: Math.max(0.8, 2.2 - s * 0.2) });

        if (s >= 1 && s <= 4 && Math.random() < 0.55) {
          const branchDir = baseDir + (Math.random() > 0.5 ? 0.68 : -0.68);
          const bx = nextX + Math.cos(branchDir) * stepLen * 1.25;
          const by = nextY + Math.sin(branchDir) * stepLen * 1.25;
          segments.push({ x1: nextX, y1: nextY, x2: bx, y2: by, width: 1.05 });
        }
        curX = nextX;
        curY = nextY;
      }
      state.lightnings.push({ segments, life: 0.34, maxLife: 0.34 });
    }

    state.shockwaves.push({
      x: px,
      y: py,
      radius: state.ballRadius * 1.1,
      maxRadius: state.baseRadius * (0.34 + intensity * 0.24),
      life: 0.24,
      maxLife: 0.24,
    });

    const p0 = state.paletteCur[0];
    const p1 = state.paletteCur[1];
    const sparkCount = 9 + Math.floor(Math.random() * 7 + state.beatPulse * 5);
    for (let i = 0; i < sparkCount; i++) {
      const angle = Math.atan2(ny, nx) + (Math.random() - 0.5) * 2.1;
      const spd = 110 + Math.random() * 260;
      const col = Math.random() > 0.4 ? p1 : p0;
      state.sparks.push({
        x: px,
        y: py,
        vx: Math.cos(angle) * spd,
        vy: Math.sin(angle) * spd,
        size: 1.4 + Math.random() * 2.0,
        color: `rgb(${Math.round(col[0])},${Math.round(col[1])},${Math.round(col[2])})`,
        life: 0.22 + Math.random() * 0.2,
        maxLife: 0.42,
      });
    }
  }

  function spawnVictoryFireworks() {
    const p = state.paletteCur;
    const colors = [
      `rgb(${Math.round(p[0][0])},${Math.round(p[0][1])},${Math.round(p[0][2])})`,
      `rgb(${Math.round(p[1][0])},${Math.round(p[1][1])},${Math.round(p[1][2])})`,
      `rgb(${Math.round(p[2][0])},${Math.round(p[2][1])},${Math.round(p[2][2])})`,
      '#fff4d6',
      '#ffffff',
    ];
    for (let i = 0; i < 240; i++) {
      const angle = Math.random() * TWO_PI;
      const speed = 85 + Math.random() * 480;
      state.fireworks.push({
        x: 0,
        y: 0,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        size: 2.2 + Math.random() * 4.5,
        color: colors[Math.floor(Math.random() * colors.length)],
        life: 1.6 + Math.random() * 1.5,
        maxLife: 3.1,
      });
    }
  }

  function triggerEscapeVictory() {
    if (state.escaped) return;
    state.escaped = true;
    state.elapsedTime = (performance.now() - state.startTime) / 1000;
    sound.playVictory();
    spawnVictoryFireworks();
    syncMusicMuffle(false);

    if (el.statTime) el.statTime.textContent = `${state.elapsedTime.toFixed(1)}s`;
    if (el.statMaxStreak) el.statMaxStreak.textContent = `x${state.maxStreak.toLocaleString()}`;
    if (el.statBounces) el.statBounces.textContent = state.bounces.toLocaleString();

    victoryTimer = setTimeout(() => {
      if (state.escaped && opened && el.victory) el.victory.hidden = false;
    }, 620);
  }

  /* ------------------------------------------------------------------ *
   * 核心物理 + 同步整首歌节奏控速 + 鼓点微呼吸
   * ------------------------------------------------------------------ */
  function updatePhysics(dt) {
    updatePaletteSmooth(dt);
    syncCurrentLyric(dt);

    /* 读取低频鼓点能量，驱动极轻柔和呼吸（绝不晃动画面） */
    const B = getBeat();
    const rawBass = (B && B.state && B.state.playing)
      ? Math.max(Number(B.state.bass) || 0, (Number(B.state.level) || 0) * 0.85)
      : 0;
    const targetPulse = clamp((rawBass - 0.16) * 1.35, 0, 1);
    const pulseRate = targetPulse > state.beatPulse ? 18 : 6.5;
    state.beatPulse += (targetPulse - state.beatPulse) * Math.min(1, dt * pulseRate);

    if (state.mode === 'play') {
      const accel = 28.0;
      if (state.keys.left) state.playerTorqueVel -= accel * dt;
      if (state.keys.right) state.playerTorqueVel += accel * dt;
      const damping = (state.isDragging || state.isSliderDragging) ? 0.72 : 0.84;
      state.playerTorqueVel *= Math.pow(damping, dt * 60);
      state.playerTorqueVel = clamp(state.playerTorqueVel, -11.5, 11.5);
    } else {
      state.playerTorqueVel *= 0.85;
    }

    state.timeSinceLastBreak += dt;
    if (state.breakGrace > 0) state.breakGrace = Math.max(0, state.breakGrace - dt);

    const targetFlow = computeSongFlow();
    state.songFlow += (targetFlow - state.songFlow) * Math.min(1, dt * 2.5);
    const smoothFlow = state.songFlow * state.songFlow * (3 - 2 * state.songFlow);

    /* 同步整首模式：根据歌曲剩余秒数与剩余环数，动态微调畅通度，在歌尾最后几秒刚好破完收官 */
    const isEndless = state.totalRings === 0;
    const effTotal = effectiveTotalRings();
    let finaleLock = false;
    let finaleBoost = 1.0;

    if (state.totalRings === -1 && !state.escaped) {
      const { dur, cur, playing } = currentTrackInfo();
      if (dur > 15 && playing) {
        const remTime = Math.max(0.5, dur - cur);
        const remRings = Math.max(0, effTotal - state.activeRingIndex);
        const targetEnd = Math.max(2.0, remTime - 2.4);
        const neededRate = remRings / targetEnd; // 理想每秒破环数
        const desiredBias = clamp((neededRate - 54) / 72, -0.35, 0.90);
        state.paceBias += (desiredBias - state.paceBias) * Math.min(1, dt * 1.8);
        if (remTime <= 8.5 && remRings > 0) {
          finaleLock = true;
          finaleBoost = clamp(neededRate / 110, 1.0, 1.75);
        }
      } else {
        state.paceBias += (0 - state.paceBias) * Math.min(1, dt * 2);
      }
    } else {
      state.paceBias += (0 - state.paceBias) * Math.min(1, dt * 2);
    }

    const lateFlow = clamp(Math.max(0, (state.songFlow - 0.22) / 0.78) + state.paceBias * 0.45, 0, 1);

    if (isEndless && state.rings.length - state.activeRingIndex < 800) {
      appendStrata(state.rings.length + 1800);
    }

    const ringCount = state.rings.length;
    const activeStratumId = (!state.escaped && state.activeRingIndex < ringCount)
      ? state.rings[state.activeRingIndex].stratumId
      : -1;
    const activeStratum = activeStratumId >= 0 ? state.strata[activeStratumId] : null;
    const activeRingRef = activeStratumId >= 0 ? state.rings[state.activeRingIndex] : null;
    const leadGapAngle = (activeStratum && activeRingRef)
      ? normalizeAngle(activeRingRef.gapCenter + activeStratum.angle)
      : 0;
    const stuckThreshold = finaleLock
      ? 0.25
      : clamp(3.2 - 2.55 * smoothFlow - state.paceBias * 0.9, 0.55, 3.8);

    for (let s = 0; s < state.strata.length; s++) {
      const stratum = state.strata[s];
      if (stratum.endIdx < state.activeRingIndex - 2) continue;
      let targetVel = stratum.baseVel * state.layerSpinScale;

      if (state.mode === 'play') {
        /* 手动拖拽滑杆或画面时抑制自转抢手，让圆环 1:1 紧跟手指/鼠标精准对齐 */
        const holdingManual = state.isDragging || state.isSliderDragging;
        const autoBaseScale = holdingManual ? 0.06 : 0.28;
        const influence = s === activeStratumId ? 1.0 : 0.85;
        targetVel = stratum.baseVel * state.layerSpinScale * autoBaseScale + state.playerTorqueVel * influence;
      } else if (s === activeStratumId && (finaleLock || state.timeSinceLastBreak > stuckThreshold)) {
        const curRing = state.rings[state.activeRingIndex];
        const gapWorldAngle = normalizeAngle(curRing.gapCenter + stratum.angle);
        const ballAngle = normalizeAngle(Math.atan2(state.ball.y, state.ball.x));
        const diff = shortestAngleDiff(ballAngle, gapWorldAngle);
        const steerGain = finaleLock ? 4.2 : (1.7 + 1.2 * smoothFlow);
        targetVel = clamp(diff * steerGain, -3.4, 3.4);
      } else if (
        activeStratum &&
        (finaleLock || lateFlow > 0) &&
        s > activeStratumId &&
        s <= activeStratumId + (finaleLock ? 8 : 4) &&
        stratum.startIdx < ringCount
      ) {
        const ahead = s - activeStratumId;
        const nextRing = state.rings[stratum.startIdx];
        const nextGapWorld = normalizeAngle(nextRing.gapCenter + stratum.angle);
        const alignErr = shortestAngleDiff(leadGapAngle, nextGapWorld);
        const alignWeight = finaleLock
          ? 0.96
          : Math.min(0.95, lateFlow * lateFlow * (1.05 - (ahead - 1) * 0.18));
        const alignVel = clamp(alignErr * (finaleLock ? 3.8 : 2.5), -3.2, 3.2) + activeStratum.currentVel * 0.85;
        targetVel = targetVel * (1 - alignWeight) + alignVel * alignWeight;
      }

      const velLerp = state.mode === 'play' ? 18.0 : 6.5;
      stratum.currentVel += (targetVel - stratum.currentVel) * Math.min(1, dt * velLerp);
      stratum.angle = normalizeAngle(stratum.angle + stratum.currentVel * dt);
    }

    const gapToActive = state.activeRingIndex - state.cameraBaseIndex;
    const lerpRate = gapToActive > 6 ? 18 : 9.5;
    state.cameraBaseIndex += gapToActive * Math.min(1, dt * lerpRate);
    if (state.activeRingIndex - state.cameraBaseIndex > 28) {
      state.cameraBaseIndex = state.activeRingIndex - 28;
    }
    state.streakScale += (1 - state.streakScale) * Math.min(1, dt * 11);

    if (state.escaped) {
      updateEffects(dt);
      syncMusicMuffle(false);
      return;
    }

    const SUB_STEPS = 6;
    const physDt = dt * state.ballSpeedScale * finaleBoost;
    const subDt = physDt / SUB_STEPS;
    const gravity = Math.max(400, state.baseRadius * 3.8);
    const maxBounceSpeed = Math.max(480, state.baseRadius * 4.3);
    const maxCascadeSpeed = Math.max(330, state.baseRadius * 2.95) * finaleBoost;
    const minBounceSpeed = Math.max(225, state.baseRadius * 2.15);
    const ball = state.ball;

    for (let step = 0; step < SUB_STEPS; step++) {
      ball.vy += gravity * subDt;
      ball.x += ball.vx * subDt;
      ball.y += ball.vy * subDt;

      const curCap = state.streak > 0 ? maxCascadeSpeed : maxBounceSpeed;
      const spd = Math.hypot(ball.vx, ball.vy);
      if (spd > curCap) {
        const s = curCap / spd;
        ball.vx *= s;
        ball.vy *= s;
      }

      while (state.activeRingIndex < state.rings.length) {
        const activeRadius = state.baseRadius + (state.activeRingIndex - state.cameraBaseIndex) * state.ringSpacing;
        const dist = Math.hypot(ball.x, ball.y);
        if (dist + state.ballRadius < activeRadius) break;

        const ring = state.rings[state.activeRingIndex];
        const stratum = state.strata[ring.stratumId];
        const ballAngle = normalizeAngle(Math.atan2(ball.y, ball.x));
        const ringGapAngle = normalizeAngle(ring.gapCenter + stratum.angle);
        const angleDiff = Math.abs(shortestAngleDiff(ballAngle, ringGapAngle));
        const gapHalfWidth = getRingGapHalfWidth(ring);

        if (angleDiff <= gapHalfWidth) {
          state.activeRingIndex++;
          state.timeSinceLastBreak = 0;
          state.breakGrace = 0.42 + 0.34 * smoothFlow;
          state.streak++;
          if (state.streak > state.maxStreak) state.maxStreak = state.streak;
          state.streakScale = Math.min(1.42, 1.15 + Math.min(0.27, state.streak * 0.0018));

          ball.vx *= 0.985;
          ball.vy *= 0.985;
          const bSpd = Math.hypot(ball.vx, ball.vy);
          if (bSpd > maxCascadeSpeed) {
            const k = maxCascadeSpeed / bSpd;
            ball.vx *= k;
            ball.vy *= k;
          }

          sound.playStreak(state.streak);

          if (!isEndless && state.activeRingIndex >= effTotal) {
            triggerEscapeVictory();
            break;
          }
        } else {
          state.streak = 0;
          state.bounces++;
          if (state.breakGrace > 0.09) state.breakGrace = 0.09;

          const safeDist = Math.max(0.001, dist);
          const nx = -ball.x / safeDist;
          const ny = -ball.y / safeDist;
          const clampedR = Math.max(2, activeRadius - state.ballRadius - 0.5);
          ball.x = -nx * clampedR;
          ball.y = -ny * clampedR;

          const dot = ball.vx * nx + ball.vy * ny;
          if (dot < 0) {
            const restitution = 0.92;
            ball.vx -= (1 + restitution) * dot * nx;
            ball.vy -= (1 + restitution) * dot * ny;

            const tx = -ny;
            const ty = nx;
            const wallTangentialVel = stratum.currentVel * state.baseRadius;
            const spinKick = wallTangentialVel * 0.24 + (Math.random() - 0.5) * 26;
            ball.vx += tx * spinKick;
            ball.vy += ty * spinKick - 14;

            const newSpd = Math.hypot(ball.vx, ball.vy);
            if (newSpd < minBounceSpeed) {
              const boost = minBounceSpeed / Math.max(1, newSpd);
              ball.vx *= boost;
              ball.vy *= boost;
            } else if (newSpd > maxBounceSpeed) {
              const cap = maxBounceSpeed / newSpd;
              ball.vx *= cap;
              ball.vy *= cap;
            }

            const impactSpeed = Math.abs(dot);
            spawnImpactVFX(ball.x, ball.y, nx, ny, impactSpeed);
            /* 圈内撞击同步播放低通闷音，破层刚碰撞瞬间用清脆音 */
            sound.playBounce(impactSpeed / 420, state.musicLink && state.audioMuffled !== false);
          }
          break;
        }
      }
    }

    ball.trail.push({ x: ball.x, y: ball.y });
    if (ball.trail.length > 16) ball.trail.shift();

    updateEffects(dt);
    syncMusicMuffle(state.breakGrace <= 0);
  }

  function updateEffects(dt) {
    for (let i = state.lightnings.length - 1; i >= 0; i--) {
      state.lightnings[i].life -= dt;
      if (state.lightnings[i].life <= 0) state.lightnings.splice(i, 1);
    }
    for (let i = state.shockwaves.length - 1; i >= 0; i--) {
      const sw = state.shockwaves[i];
      sw.life -= dt;
      const p = 1 - sw.life / sw.maxLife;
      sw.radius = state.ballRadius + (sw.maxRadius - state.ballRadius) * (1 - Math.pow(1 - p, 3));
      if (sw.life <= 0) state.shockwaves.splice(i, 1);
    }
    for (let i = state.sparks.length - 1; i >= 0; i--) {
      const sp = state.sparks[i];
      sp.life -= dt;
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.vx *= 0.93;
      sp.vy *= 0.93;
      if (sp.life <= 0) state.sparks.splice(i, 1);
    }
    for (let i = state.fireworks.length - 1; i >= 0; i--) {
      const fw = state.fireworks[i];
      fw.life -= dt;
      fw.vy += 145 * dt;
      fw.x += fw.vx * dt;
      fw.y += fw.vy * dt;
      fw.vx *= 0.975;
      fw.vy *= 0.975;
      if (fw.life <= 0) state.fireworks.splice(i, 1);
    }
  }

  /* 歌词按最大宽度自动折行（最多 2 行，居中干净不溢出圆心） */
  function wrapLyricLines(text, maxWidth) {
    const clean = String(text || '').trim();
    if (!clean) return [];
    if (ctx.measureText(clean).width <= maxWidth) return [clean];
    const chars = Array.from(clean);
    let line1 = '';
    let idx = 0;
    while (idx < chars.length) {
      const next = line1 + chars[idx];
      if (ctx.measureText(next).width > maxWidth && line1.length > 0) break;
      line1 = next;
      idx++;
    }
    let line2 = chars.slice(idx).join('').trim();
    if (line2 && ctx.measureText(line2).width > maxWidth) {
      const c2 = Array.from(line2);
      let cut = '';
      for (let i = 0; i < c2.length; i++) {
        if (ctx.measureText(cut + c2[i] + '…').width > maxWidth) break;
        cut += c2[i];
      }
      line2 = cut + '…';
    }
    return line2 ? [line1, line2] : [line1];
  }

  /* ------------------------------------------------------------------ *
   * 60fps 渲染引擎（零震动 · 随歌配色 · 中心歌词 · 鼓点微呼吸）
   * ------------------------------------------------------------------ */
  function render() {
    if (!ctx) return;
    const w = state.width;
    const h = state.height;
    const p0 = state.paletteCur[0];
    const p2 = state.paletteCur[2];
    const r0 = Math.round(p0[0]), g0 = Math.round(p0[1]), b0 = Math.round(p0[2]);
    const r2 = Math.round(p2[0]), g2 = Math.round(p2[1]), b2 = Math.round(p2[2]);

    /* 深曜石底色融入 7% 专辑主色暗角，切换封面时气氛浑然一体 */
    const bgGrad = ctx.createRadialGradient(state.cx, state.cy, 0, state.cx, state.cy, Math.max(w, h) * 0.74);
    bgGrad.addColorStop(0, `rgb(${Math.round(5 + r0 * 0.035)},${Math.round(4 + g0 * 0.03)},${Math.round(5 + b0 * 0.035)})`);
    bgGrad.addColorStop(0.65, `rgb(${Math.round(8 + r2 * 0.05)},${Math.round(6 + g2 * 0.04)},${Math.round(8 + b2 * 0.05)})`);
    bgGrad.addColorStop(1, `rgb(${Math.round(10 + r0 * 0.065)},${Math.round(7 + g0 * 0.05)},${Math.round(10 + b0 * 0.065)})`);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(state.cx, state.cy);

    /* 鼓点极轻微向心呼吸（仅 0~2.2px 半径起伏，绝对零晃动） */
    const breathOffset = state.beatPulse * 2.2;

    if (!state.escaped) {
      const maxCornerDist = Math.hypot(w * 0.5, h * 0.5) + 12;
      const visibleCount = Math.ceil((maxCornerDist - state.baseRadius) / state.ringSpacing) + 4;
      const startIdx = state.activeRingIndex;
      const endIdx = Math.min(state.rings.length - 1, Math.floor(state.cameraBaseIndex) + visibleCount);

      ctx.lineWidth = Math.max(1.3, Math.min(1.65, state.ringSpacing * 0.54));
      ctx.lineCap = 'butt';

      for (let i = startIdx; i <= endIdx; i++) {
        const localIdx = i - state.cameraBaseIndex;
        const innerWeight = localIdx < 16 ? Math.max(0, 1 - localIdx / 16) : 0;
        const r = state.baseRadius + localIdx * state.ringSpacing + innerWeight * breathOffset;
        if (r < 6 || r > maxCornerDist) continue;

        const ring = state.rings[i];
        const stratum = state.strata[ring.stratumId];
        const gapCenter = ring.gapCenter + stratum.angle;
        const gapHalf = getRingGapHalfWidth(ring);
        const startAngle = gapCenter + gapHalf;
        const endAngle = gapCenter + TWO_PI - gapHalf;

        const depthRatio = Math.min(1, (r - state.baseRadius) / Math.max(1, maxCornerDist - state.baseRadius));
        const rgb = state.paletteCur[stratum.colorSlot] || p0;
        ctx.strokeStyle = formatRingColor(rgb, i, depthRatio);

        ctx.beginPath();
        ctx.arc(0, 0, r, startAngle, endAngle);
        ctx.stroke();
      }
    }

    /* 中心暗圈 HUD：层数 + 柔和实时歌词 + STREAK */
    const isEndless = state.totalRings === 0;
    const effTotal = effectiveTotalRings();
    const hudNumber = isEndless ? state.activeRingIndex : Math.max(0, effTotal - state.activeRingIndex);
    if (!state.escaped) {
      const hasLyric = !!(state.showLyrics && state.curLyric);
      const numY = hasLyric ? -state.baseRadius * 0.24 : -4;
      const fontSize = Math.round(state.baseRadius * (hudNumber >= 10000 ? 0.34 : 0.42));
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      if (isEndless) {
        const capSize = Math.max(11, Math.round(state.baseRadius * 0.11));
        ctx.font = `700 ${capSize}px "Geist", -apple-system, sans-serif`;
        ctx.fillStyle = 'rgba(255, 232, 218, 0.30)';
        ctx.fillText('∞ 已破层数', 0, numY - fontSize * 0.72);
      }

      ctx.font = `900 ${fontSize}px "Geist", -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(255, 240, 230, 0.30)';
      ctx.fillText(hudNumber.toLocaleString(), 0, numY);

      if (hasLyric) {
        const lySize = Math.max(12, Math.min(18, Math.round(state.baseRadius * 0.125)));
        ctx.font = `600 ${lySize}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        const maxLyricW = state.baseRadius * 1.48;
        const lines = wrapLyricLines(state.curLyric, maxLyricW);
        const clearAlpha = state.audioMuffled === false ? 0.86 : 0.46;
        const alpha = clearAlpha * state.lyricFade;
        ctx.save();
        ctx.fillStyle = `rgba(255, 245, 238, ${alpha.toFixed(3)})`;
        if (state.audioMuffled === false) {
          ctx.shadowColor = `rgba(${r0}, ${g0}, ${b0}, 0.45)`;
          ctx.shadowBlur = 10;
        }
        const lineH = lySize * 1.38;
        const baseY = state.baseRadius * 0.20;
        lines.forEach((ln, idx) => {
          ctx.fillText(ln, 0, baseY + idx * lineH);
        });
        ctx.restore();
      }

      if (state.streak >= 5) {
        ctx.save();
        const sy = hasLyric ? state.baseRadius * 0.62 : fontSize * 0.68;
        ctx.translate(0, sy);
        ctx.scale(state.streakScale, state.streakScale);
        const streakFontSize = Math.round(state.baseRadius * 0.155);
        ctx.font = `800 ${streakFontSize}px "Geist", -apple-system, sans-serif`;
        ctx.fillStyle = `rgb(${r0},${g0},${b0})`;
        ctx.shadowColor = `rgba(${r0},${g0},${b0},0.85)`;
        ctx.shadowBlur = 14;
        ctx.fillText(`STREAK x${state.streak.toLocaleString()}`, 0, 0);
        ctx.restore();
      }
    }

    for (let i = 0; i < state.shockwaves.length; i++) {
      const sw = state.shockwaves[i];
      const alpha = Math.max(0, sw.life / sw.maxLife);
      ctx.strokeStyle = `rgba(${r0}, ${g0}, ${b0}, ${(alpha * 0.66).toFixed(3)})`;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, sw.radius, 0, TWO_PI);
      ctx.stroke();
    }

    for (let i = 0; i < state.lightnings.length; i++) {
      const bolt = state.lightnings[i];
      const alpha = Math.max(0, bolt.life / bolt.maxLife);

      ctx.save();
      ctx.strokeStyle = `rgba(${r2}, ${g2}, ${b2}, ${(alpha * 0.92).toFixed(3)})`;
      ctx.shadowColor = `rgba(${r0}, ${g0}, ${b0}, 0.92)`;
      ctx.shadowBlur = 11;
      ctx.lineCap = 'round';
      for (let s = 0; s < bolt.segments.length; s++) {
        const seg = bolt.segments[s];
        ctx.lineWidth = seg.width * 2.1;
        ctx.beginPath();
        ctx.moveTo(seg.x1, seg.y1);
        ctx.lineTo(seg.x2, seg.y2);
        ctx.stroke();
      }
      ctx.shadowBlur = 0;
      ctx.strokeStyle = `rgba(255, 252, 245, ${alpha.toFixed(3)})`;
      for (let s = 0; s < bolt.segments.length; s++) {
        const seg = bolt.segments[s];
        ctx.lineWidth = seg.width * 0.8;
        ctx.beginPath();
        ctx.moveTo(seg.x1, seg.y1);
        ctx.lineTo(seg.x2, seg.y2);
        ctx.stroke();
      }
      ctx.restore();
    }

    for (let i = 0; i < state.sparks.length; i++) {
      const sp = state.sparks[i];
      const alpha = Math.max(0, sp.life / sp.maxLife);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = sp.color;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, sp.size, 0, TWO_PI);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (!state.escaped) {
      const trail = state.ball.trail;
      for (let i = 1; i < trail.length; i++) {
        const ratio = i / trail.length;
        const p0t = trail[i - 1];
        const p1t = trail[i];
        ctx.strokeStyle = `rgba(255, 250, 245, ${(ratio * 0.68).toFixed(3)})`;
        ctx.lineWidth = state.ballRadius * 1.6 * ratio;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(p0t.x, p0t.y);
        ctx.lineTo(p1t.x, p1t.y);
        ctx.stroke();
      }

      /* 鼓点轻推白球柔和光晕 */
      ctx.save();
      ctx.shadowColor = state.audioMuffled === false
        ? `rgba(255, 244, 232, 0.98)`
        : `rgba(${Math.min(255, r0 + 80)}, ${Math.min(255, g0 + 80)}, ${Math.min(255, b0 + 80)}, 0.86)`;
      ctx.shadowBlur = 14 + state.beatPulse * 10;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(state.ball.x, state.ball.y, state.ballRadius + state.beatPulse * 0.7, 0, TWO_PI);
      ctx.fill();
      ctx.restore();
    }

    if (state.fireworks.length > 0) {
      for (let i = 0; i < state.fireworks.length; i++) {
        const fw = state.fireworks[i];
        const alpha = Math.max(0, fw.life / fw.maxLife);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = fw.color;
        ctx.beginPath();
        ctx.arc(fw.x, fw.y, fw.size, 0, TWO_PI);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    ctx.restore();
  }

  function nudgeBall() {
    if (!opened || state.escaped || state.mode !== 'play') return;
    sound.unlock();
    const angle = Math.atan2(state.ball.y, state.ball.x);
    state.ball.vx += Math.cos(angle) * 180;
    state.ball.vy += Math.sin(angle) * 180 + 120;
    sound.playBounce(0.45, state.musicLink && state.audioMuffled !== false);
  }

  function loop(now) {
    if (!opened) { rafId = 0; return; }
    const dt = Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000));
    lastFrameTime = now;
    if (!document.hidden) {
      updatePhysics(dt);
      render();
    }
    rafId = requestAnimationFrame(loop);
  }

  /* ------------------------------------------------------------------ *
   * 懒建 DOM 与事件绑定
   * ------------------------------------------------------------------ */
  function build() {
    if (root) return;
    root = document.createElement('div');
    root.id = 'lizi-ring-escape';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', '破环解压 · 同心圆环逃脱');

    root.innerHTML = `
      <canvas class="re-canvas" data-el="canvas"></canvas>

      <div class="re-top-left">
        <div class="re-pill re-bar">
          <button class="re-btn" type="button" data-act="close" title="返回（Esc）">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
            返回
          </button>
          <span class="re-sep" aria-hidden="true"></span>
          <button class="re-btn is-active" type="button" data-el="btn-auto">自动解压</button>
          <button class="re-btn" type="button" data-el="btn-play">手动操控</button>
          <span class="re-sep" aria-hidden="true"></span>
          <button class="re-btn" type="button" data-el="btn-restart" title="重新开始">重开</button>
          <button class="re-btn re-btn--icon" type="button" data-el="btn-sound" title="开关弹球音效">
            <span data-el="sound-ico">🔊</span>
          </button>
        </div>
      </div>

      <div class="re-top-right">
        <div class="re-pill re-audio-group">
          <button class="re-track-btn" type="button" data-el="btn-prev" title="上一首" aria-label="上一首" hidden>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="19 20 9 12 19 4 19 20"/><rect x="4.5" y="4.5" width="2.4" height="15" rx="1"/></svg>
          </button>
          <button class="re-audio-pill is-muffled" type="button" data-el="audio-pill" title="点击播放/暂停当前歌曲">
            <span class="re-audio-dot" aria-hidden="true"></span>
            <span data-el="audio-label">圈内潜声</span>
            <span class="re-audio-play" data-el="audio-play" hidden></span>
          </button>
          <button class="re-track-btn" type="button" data-el="btn-next" title="下一首" aria-label="下一首" hidden>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="5 4 15 12 5 20 5 4"/><rect x="17.1" y="4.5" width="2.4" height="15" rx="1"/></svg>
          </button>
        </div>
        <button class="re-pill re-btn re-gear" type="button" data-el="btn-settings" title="参数设置">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 .92-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51.92H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
          </svg>
        </button>
      </div>

      <div class="re-pill re-popover" data-el="popover" hidden>
        <div class="re-pop-head">
          <span>物理与音乐互动</span>
          <button class="re-pop-close" type="button" data-el="btn-close-pop" aria-label="关闭设置">✕</button>
        </div>

        <div class="re-field">
          <div class="re-field__row">
            <span>小球速度</span>
            <span class="re-field__val" data-el="val-speed">1.00x</span>
          </div>
          <input class="re-slider" data-el="sl-speed" type="range" min="0.5" max="1.6" step="0.05" value="1.0">
        </div>

        <div class="re-field">
          <div class="re-field__row">
            <span>分层转速</span>
            <span class="re-field__val" data-el="val-spin">1.05x</span>
          </div>
          <input class="re-slider" data-el="sl-spin" type="range" min="0.3" max="2.0" step="0.05" value="1.05">
        </div>

        <div class="re-field">
          <div class="re-field__row">
            <span>缺口宽度</span>
            <span class="re-field__val" data-el="val-gap">92°</span>
          </div>
          <input class="re-slider" data-el="sl-gap" type="range" min="65" max="130" step="1" value="92">
        </div>

        <div class="re-field">
          <div class="re-field__row"><span>局数与续航</span></div>
          <div class="re-presets">
            <button class="re-preset is-active" type="button" data-rings="-1">同步整首</button>
            <button class="re-preset" type="button" data-rings="0">∞ 无限</button>
            <button class="re-preset" type="button" data-rings="5000">5,000</button>
            <button class="re-preset" type="button" data-rings="20000">20,000</button>
          </div>
        </div>

        <label class="re-toggle-row">
          <span>
            音乐潜水闷音联动
            <small>圈内变小声闷音，破层瞬间恢复原声</small>
          </span>
          <input type="checkbox" data-el="chk-music" checked>
        </label>

        <label class="re-toggle-row">
          <span>
            随歌配色（专辑封面）
            <small>关闭则恢复经典熔岩配色</small>
          </span>
          <input type="checkbox" data-el="chk-cover" checked>
        </label>

        <label class="re-toggle-row">
          <span>
            中心暗圈歌词
            <small>圆心柔和浮现当前演唱歌词</small>
          </span>
          <input type="checkbox" data-el="chk-lyric" checked>
        </label>
      </div>

      <div class="re-nudge-wrap" data-el="nudge-wrap">
        <div class="re-pill re-manual-dock">
          <div class="re-rot-ctl">
            <span class="re-rot-lbl">旋转</span>
            <input class="re-rot-slider" data-el="rot-slider" type="range" min="-360" max="360" step="0.5" value="0" aria-label="拖动旋转圆环">
            <span class="re-rot-val" data-el="rot-val">0°</span>
          </div>
          <span class="re-sep" aria-hidden="true"></span>
          <button class="re-btn re-nudge" type="button" data-el="btn-nudge">⚡ 助推</button>
        </div>
      </div>

      <div class="re-hint" data-el="hint">
        <span class="re-pill re-hint__pill" data-el="hint-text"></span>
      </div>

      <div class="re-song-prog" aria-hidden="true">
        <div class="re-song-prog__fill" data-el="song-prog"></div>
      </div>

      <div class="re-victory" data-el="victory" hidden>
        <div class="re-victory__eyebrow">All Layers Breached</div>
        <h2 class="re-victory__title">ESCAPED!</h2>
        <div class="re-stats">
          <div class="re-stat"><div class="re-stat__k">用时</div><div class="re-stat__v" data-el="stat-time">0.0s</div></div>
          <div class="re-stat"><div class="re-stat__k">最高连击</div><div class="re-stat__v is-amber" data-el="stat-streak">x0</div></div>
          <div class="re-stat"><div class="re-stat__k">碰撞次数</div><div class="re-stat__v is-rose" data-el="stat-bounces">0</div></div>
        </div>
        <button class="re-again" type="button" data-el="btn-again">再来一局</button>
      </div>
    `;

    document.body.appendChild(root);
    const q = (s) => root.querySelector(`[data-el="${s}"]`);
    el = {
      canvas: q('canvas'),
      btnAuto: q('btn-auto'),
      btnPlay: q('btn-play'),
      btnRestart: q('btn-restart'),
      btnSound: q('btn-sound'),
      soundIco: q('sound-ico'),
      btnPrev: q('btn-prev'),
      btnNext: q('btn-next'),
      audioPill: q('audio-pill'),
      audioLabel: q('audio-label'),
      audioPlay: q('audio-play'),
      btnSettings: q('btn-settings'),
      popover: q('popover'),
      btnClosePop: q('btn-close-pop'),
      slSpeed: q('sl-speed'),
      valSpeed: q('val-speed'),
      slSpin: q('sl-spin'),
      valSpin: q('val-spin'),
      slGap: q('sl-gap'),
      valGap: q('val-gap'),
      chkMusic: q('chk-music'),
      chkCover: q('chk-cover'),
      chkLyric: q('chk-lyric'),
      presets: Array.from(root.querySelectorAll('.re-preset')),
      nudgeWrap: q('nudge-wrap'),
      rotSlider: q('rot-slider'),
      rotVal: q('rot-val'),
      btnNudge: q('btn-nudge'),
      hint: q('hint'),
      hintText: q('hint-text'),
      songProgFill: q('song-prog'),
      victory: q('victory'),
      statTime: q('stat-time'),
      statMaxStreak: q('stat-streak'),
      statBounces: q('stat-bounces'),
      btnAgain: q('btn-again'),
    };
    ctx = el.canvas.getContext('2d', { alpha: false });

    root.addEventListener('click', (e) => {
      e.stopPropagation();
      const closeBtn = e.target.closest('[data-act="close"]');
      if (closeBtn) { close(); }
    });

    el.canvas.addEventListener('pointerdown', (e) => {
      sound.unlock();
      if (el.popover && !el.popover.hidden) el.popover.hidden = true;
      if (state.mode !== 'play') return;
      state.isDragging = true;
      state.lastPointerX = e.clientX;
      try { el.canvas.setPointerCapture(e.pointerId); } catch {}
    });
    el.canvas.addEventListener('pointermove', (e) => {
      if (!state.isDragging || state.mode !== 'play') return;
      const dx = e.clientX - state.lastPointerX;
      state.lastPointerX = e.clientX;
      const rad = dx * 0.0145;
      applyManualAngleDelta(rad);
      state.playerTorqueVel = clamp(dx * 0.42, -10.5, 10.5);
    });
    const endDrag = () => { state.isDragging = false; };
    el.canvas.addEventListener('pointerup', endDrag);
    el.canvas.addEventListener('pointercancel', endDrag);
    el.canvas.addEventListener('wheel', (e) => {
      if (state.mode !== 'play' || !opened) return;
      e.preventDefault();
      sound.unlock();
      const delta = (e.deltaY || e.deltaX || 0) * 0.0042;
      applyManualAngleDelta(delta);
    }, { passive: false });

    if (el.rotSlider) {
      const startSlider = () => {
        sound.unlock();
        state.isSliderDragging = true;
        state.playerTorqueVel = 0;
      };
      const endSlider = () => {
        state.isSliderDragging = false;
      };
      el.rotSlider.addEventListener('pointerdown', startSlider);
      el.rotSlider.addEventListener('pointerup', endSlider);
      el.rotSlider.addEventListener('pointercancel', endSlider);
      el.rotSlider.addEventListener('change', endSlider);
      el.rotSlider.addEventListener('input', (e) => {
        if (state.mode !== 'play') return;
        const nextDeg = parseFloat(e.target.value) || 0;
        const deltaDeg = nextDeg - state.sliderDeg;
        state.sliderDeg = nextDeg;
        applyManualAngleDelta(deltaDeg * DEG_TO_RAD);
        if (el.rotVal) {
          const rounded = Math.round(nextDeg);
          el.rotVal.textContent = (rounded > 0 ? '+' : '') + rounded + '°';
        }
      });
    }

    el.btnAuto.addEventListener('click', () => {
      sound.unlock();
      if (state.mode === 'auto') return;
      state.mode = 'auto';
      resetGame();
    });
    el.btnPlay.addEventListener('click', () => {
      sound.unlock();
      if (state.mode === 'play') return;
      state.mode = 'play';
      resetGame();
    });
    el.btnRestart.addEventListener('click', () => { sound.unlock(); resetGame(); });
    el.btnAgain.addEventListener('click', () => { sound.unlock(); resetGame(); });
    el.btnNudge.addEventListener('click', nudgeBall);

    el.btnSound.addEventListener('click', () => {
      sound.unlock();
      const muted = sound.toggleMute();
      el.soundIco.textContent = muted ? '🔇' : '🔊';
    });

    el.btnPrev.addEventListener('click', () => {
      const P = getPlayer();
      if (P && typeof P.prev === 'function') {
        P.prev();
        setTimeout(pollTrackChange, 80);
      }
    });
    el.btnNext.addEventListener('click', () => {
      const P = getPlayer();
      if (P && typeof P.next === 'function') {
        P.next();
        setTimeout(pollTrackChange, 80);
      }
    });

    el.audioPill.addEventListener('click', () => {
      const P = getPlayer();
      if (P && typeof P.toggle === 'function' && P.state && Array.isArray(P.state.queue) && P.state.queue.length > 0) {
        P.toggle();
        setTimeout(paintAudioPill, 60);
      } else {
        state.musicLink = !state.musicLink;
        if (el.chkMusic) el.chkMusic.checked = state.musicLink;
        syncMusicMuffle(state.breakGrace <= 0 && !state.escaped, true);
      }
    });

    el.btnSettings.addEventListener('click', (e) => {
      e.stopPropagation();
      sound.unlock();
      el.popover.hidden = !el.popover.hidden;
    });
    el.btnClosePop.addEventListener('click', () => { el.popover.hidden = true; });

    el.slSpeed.addEventListener('input', (e) => {
      state.ballSpeedScale = parseFloat(e.target.value);
      el.valSpeed.textContent = `${state.ballSpeedScale.toFixed(2)}x`;
    });
    el.slSpin.addEventListener('input', (e) => {
      state.layerSpinScale = parseFloat(e.target.value);
      el.valSpin.textContent = `${state.layerSpinScale.toFixed(2)}x`;
    });
    el.slGap.addEventListener('input', (e) => {
      state.gapDegrees = parseInt(e.target.value, 10);
      el.valGap.textContent = `${state.gapDegrees}°`;
    });
    el.chkMusic.addEventListener('change', (e) => {
      state.musicLink = !!e.target.checked;
      syncMusicMuffle(state.breakGrace <= 0 && !state.escaped, true);
    });
    el.chkCover.addEventListener('change', (e) => {
      state.coverTheme = !!e.target.checked;
      refreshCoverPalette(true);
    });
    el.chkLyric.addEventListener('change', (e) => {
      state.showLyrics = !!e.target.checked;
      if (!state.showLyrics) state.curLyric = '';
    });
    el.presets.forEach((btn) => {
      btn.addEventListener('click', () => {
        sound.unlock();
        state.totalRings = parseInt(btn.dataset.rings, 10);
        resetGame();
      });
    });

    window.addEventListener('resize', () => { if (opened) resizeCanvas(); });
    window.addEventListener('keydown', (e) => {
      if (!opened) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (el.popover && !el.popover.hidden) { el.popover.hidden = true; return; }
        close();
        return;
      }
      sound.unlock();
      if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') state.keys.left = true;
      if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') state.keys.right = true;
      if (e.code === 'Space' && state.mode === 'play') {
        e.preventDefault();
        nudgeBall();
      }
    }, true);
    window.addEventListener('keyup', (e) => {
      if (!opened) return;
      if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') state.keys.left = false;
      if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') state.keys.right = false;
    });
  }

  function open() {
    build();
    if (opened) return;
    opened = true;
    state.keys.left = false;
    state.keys.right = false;
    state.isDragging = false;
    state.audioMuffled = null;
    state.lastLyricKey = '';
    if (el.popover) el.popover.hidden = true;

    root.hidden = false;
    document.body.classList.add('is-ring-escape-open');
    requestAnimationFrame(() => { if (opened && root) root.classList.add('is-in'); });

    const B = getBeat();
    const P = getPlayer();
    if (B && P && P.audio && typeof B.attach === 'function' && !B.available) {
      try { B.attach(P.audio); } catch {}
    }

    const { track } = currentTrackInfo();
    lastTrackKey = track ? `${track.source || ''}:${track.id || track.name || ''}` : '';

    resizeCanvas();
    resetGame();
    refreshCoverPalette(true);
    paintAudioPill();
    clearInterval(audioPollTimer);
    audioPollTimer = setInterval(pollTrackChange, 400);

    lastFrameTime = performance.now();
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(loop);
  }

  function close() {
    if (!opened) return;
    opened = false;
    clearTimeout(victoryTimer);
    victoryTimer = 0;
    clearTimeout(state.hintTimer);
    clearInterval(audioPollTimer);
    audioPollTimer = 0;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }

    const B = getBeat();
    if (B && typeof B.clearMuffle === 'function') B.clearMuffle();
    state.audioMuffled = null;

    document.body.classList.remove('is-ring-escape-open');
    if (root) {
      root.classList.remove('is-in');
      root.hidden = true;
    }
  }

  return {
    open,
    close,
    isOpen: () => opened,
  };
})();
