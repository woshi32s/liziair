/* ==========================================================================
   sleep-timer.js —— 定时播放（定时停止 / 定时开播）
   --------------------------------------------------------------------------
   时间选择器采用 Bencho Time Scrubber 交互模型（MIT）：
     - 滚轮淡出数字（1.5em 窗口 + 上下透明渐隐 + 滚动动态微糊）
     - 柱面透视标尺（中心高实、向两侧二次衰减并渐隐 + 居中 #e5484d 红针）
     - 单弹簧惯性甩动 + 自动落格吸附（静止时零 RAF 开销）
     - 支持指针拖拽甩动、滚轮/触控板滑动、键盘左右微调、快捷预设跳转
   支持两处入口共享同一份定时状态：
     1) 设置 → 播放与画面 → 定时播放（#stimer-settings-mount）
     2) 悬浮播放条时钟按钮（#imm-play-timer）弹出的深色快控卡片
   ========================================================================== */
(function () {
  'use strict';

  const STORAGE_KEY = 'lizi.sleepTimer.v1';
  const DAY = 1440;
  const STOP_MIN = 5;
  const STOP_MAX = 180;
  const STEP = 5;
  const FADE_SEC = 5;
  const MOMENTUM = 52;

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const wrapDay = (m) => ((m % DAY) + DAY) % DAY;
  const prefersReduced = () =>
    typeof window !== 'undefined' &&
    !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function pad2(n) {
    return String(Math.max(0, Math.floor(n))).padStart(2, '0');
  }

  function fmtClockFromDate(d) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtRemain(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
  }

  function nextTimestampForMinuteOfDay(minuteOfDay) {
    const now = new Date();
    const target = new Date(now.getTime());
    const m = wrapDay(Math.round(minuteOfDay));
    target.setHours(Math.floor(m / 60), m % 60, 0, 0);
    const isTomorrow = target.getTime() <= now.getTime() + 15000;
    if (isTomorrow) target.setDate(target.getDate() + 1);
    return { ts: target.getTime(), isTomorrow, clock: `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}` };
  }

  /* ── 共享状态（跨设置页 & 浮层实时同步） ────────────────────────────────── */
  const state = {
    mode: 'stop',           // 'stop' | 'start'
    stopMin: 30,            // 5..180
    startMin: 450,          // 0..1435（默认 07:30）
    finishTrack: false,     // 仅 stop 模式：到期等待当前曲目播完
    fadeOut: true,          // 仅 stop 模式：最后 5 秒柔和淡出
    active: null,           // { mode, endAt, minutes, finishTrack, fadeOut, waitingTrackEnd }
  };

  let tickTimer = 0;
  let fadeSavedVol = null;
  let fadeInRaf = 0;
  const views = new Set();

  function loadPersisted() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return;
      if (obj.mode === 'stop' || obj.mode === 'start') state.mode = obj.mode;
      if (Number.isFinite(obj.stopMin)) state.stopMin = clamp(Math.round(obj.stopMin / STEP) * STEP, STOP_MIN, STOP_MAX);
      if (Number.isFinite(obj.startMin)) state.startMin = wrapDay(Math.round(obj.startMin / STEP) * STEP);
      if (typeof obj.finishTrack === 'boolean') state.finishTrack = obj.finishTrack;
      if (typeof obj.fadeOut === 'boolean') state.fadeOut = obj.fadeOut;
      if (obj.active && Number.isFinite(obj.active.endAt) && obj.active.endAt > Date.now() + 2000) {
        state.active = {
          mode: obj.active.mode === 'start' ? 'start' : 'stop',
          endAt: obj.active.endAt,
          minutes: Number(obj.active.minutes) || (obj.active.mode === 'start' ? state.startMin : state.stopMin),
          finishTrack: !!obj.active.finishTrack,
          fadeOut: obj.active.fadeOut !== false,
          waitingTrackEnd: false,
        };
      }
    } catch { /* ignore */ }
  }

  function savePersisted() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        mode: state.mode,
        stopMin: state.stopMin,
        startMin: state.startMin,
        finishTrack: state.finishTrack,
        fadeOut: state.fadeOut,
        active: state.active,
      }));
    } catch { /* ignore */ }
  }

  function getPlayer() {
    return (typeof window !== 'undefined' && window.Player) ? window.Player : null;
  }

  function restoreFadeVolumeIfNeeded() {
    const P = getPlayer();
    if (fadeSavedVol !== null && P && typeof P.setVolume === 'function') {
      try { P.setVolume(fadeSavedVol); } catch { /* ignore */ }
    }
    fadeSavedVol = null;
  }

  function stopFadeIn() {
    if (fadeInRaf) {
      cancelAnimationFrame(fadeInRaf);
      fadeInRaf = 0;
    }
  }

  function executeStopNow() {
    const P = getPlayer();
    const restoreVol = fadeSavedVol;
    fadeSavedVol = null;
    clearActiveTimer(false);
    if (P && P.audio && !P.audio.paused) {
      try { P.toggle(); } catch { /* ignore */ }
    }
    if (restoreVol !== null && P && typeof P.setVolume === 'function') {
      setTimeout(() => {
        try { P.setVolume(restoreVol); } catch { /* ignore */ }
      }, 160);
    }
    broadcastChange();
  }

  function executeStartNow() {
    const P = getPlayer();
    clearActiveTimer(false);
    if (P && P.audio && P.audio.paused) {
      const q = P.state && Array.isArray(P.state.queue) ? P.state.queue : [];
      if (q.length > 0) {
        const targetVol = typeof P.volume === 'number' ? P.volume : 0.85;
        const canFade = typeof P.setVolume === 'function' && targetVol > 0.1;
        if (canFade) {
          try { P.setVolume(Math.max(0.05, targetVol * 0.15)); } catch { /* ignore */ }
        }
        try { P.toggle(); } catch { /* ignore */ }
        if (canFade) {
          stopFadeIn();
          const t0 = performance.now();
          const dur = 2400;
          const stepFade = (now) => {
            const k = clamp((now - t0) / dur, 0, 1);
            const eased = 1 - Math.pow(1 - k, 2);
            try { P.setVolume(targetVol * (0.15 + 0.85 * eased)); } catch { /* ignore */ }
            if (k < 1 && P.audio && !P.audio.paused) {
              fadeInRaf = requestAnimationFrame(stepFade);
            } else {
              fadeInRaf = 0;
            }
          };
          fadeInRaf = requestAnimationFrame(stepFade);
        }
      }
    }
    broadcastChange();
  }

  function onTimerTick() {
    const act = state.active;
    if (!act) {
      stopTicker();
      return;
    }
    if (act.waitingTrackEnd) {
      const P = getPlayer();
      if (!P || !P.audio || P.audio.paused) {
        clearActiveTimer(true);
      } else {
        updateAllViewsLive();
      }
      return;
    }
    const left = act.endAt - Date.now();
    if (act.mode === 'stop') {
      if (left <= 0) {
        const P = getPlayer();
        if (act.finishTrack && P && P.audio && !P.audio.paused) {
          act.waitingTrackEnd = true;
          restoreFadeVolumeIfNeeded();
          savePersisted();
          broadcastChange();
          return;
        }
        executeStopNow();
        return;
      }
      /* 柔和淡出：仅在非“播完当前曲”时，于最后 5 秒渐低音量 */
      if (act.fadeOut && !act.finishTrack && left <= FADE_SEC * 1000) {
        const P = getPlayer();
        if (P && P.audio && !P.audio.paused && typeof P.setVolume === 'function') {
          if (fadeSavedVol === null) {
            fadeSavedVol = typeof P.volume === 'number' ? P.volume : 0.85;
          }
          const ratio = clamp(left / (FADE_SEC * 1000), 0, 1);
          try { P.setVolume(fadeSavedVol * ratio * ratio); } catch { /* ignore */ }
        }
      }
    } else if (act.mode === 'start') {
      if (left <= 0) {
        executeStartNow();
        return;
      }
    }
    updateAllViewsLive();
  }

  function ensureTicker() {
    if (tickTimer) return;
    tickTimer = window.setInterval(onTimerTick, 250);
  }

  function stopTicker() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = 0;
    }
  }

  function clearActiveTimer(notify = true) {
    state.active = null;
    stopTicker();
    restoreFadeVolumeIfNeeded();
    savePersisted();
    if (notify) broadcastChange();
  }

  function startTimer(mode, minutes) {
    stopFadeIn();
    restoreFadeVolumeIfNeeded();
    if (mode === 'stop') {
      const m = clamp(Math.round(minutes / STEP) * STEP, STOP_MIN, STOP_MAX);
      state.mode = 'stop';
      state.stopMin = m;
      state.active = {
        mode: 'stop',
        minutes: m,
        endAt: Date.now() + m * 60 * 1000,
        finishTrack: !!state.finishTrack,
        fadeOut: !!state.fadeOut,
        waitingTrackEnd: false,
      };
    } else {
      const m = wrapDay(Math.round(minutes / STEP) * STEP);
      state.mode = 'start';
      state.startMin = m;
      const next = nextTimestampForMinuteOfDay(m);
      state.active = {
        mode: 'start',
        minutes: m,
        endAt: next.ts,
        finishTrack: false,
        fadeOut: false,
        waitingTrackEnd: false,
      };
    }
    savePersisted();
    ensureTicker();
    broadcastChange();
  }

  function getSummaryText() {
    const act = state.active;
    if (!act) return '未开启';
    if (act.mode === 'stop') {
      if (act.waitingTrackEnd) return '播完当前曲后停止';
      return `剩余 ${fmtRemain(act.endAt - Date.now())} 后停止`;
    }
    const d = new Date(act.endAt);
    const now = new Date();
    const sameDay = d.getDate() === now.getDate() && d.getMonth() === now.getMonth();
    return `${sameDay ? '今天' : '明天'} ${fmtClockFromDate(d)} 开播`;
  }

  function syncToolbarButton() {
    const btn = document.getElementById('imm-play-timer');
    if (!btn) return;
    const on = !!state.active;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? `定时播放 · ${getSummaryText()}` : '定时播放';
  }

  function syncSettingsSummary() {
    const sumEl = document.querySelector('#set-sec-timer > .setcard__hd .setcard__sum');
    if (sumEl) sumEl.textContent = getSummaryText();
  }

  function updateAllViewsLive() {
    syncToolbarButton();
    syncSettingsSummary();
    views.forEach((v) => v.syncLive());
  }

  function broadcastChange() {
    updateAllViewsLive();
    views.forEach((v) => v.syncState());
    try {
      document.dispatchEvent(new CustomEvent('lizi:timer-change', { detail: { active: state.active, summary: getSummaryText() } }));
    } catch { /* ignore */ }
  }

  /* 监听切歌：用于「播完当前曲再停」 */
  function bindPlayerHook() {
    const P = getPlayer();
    if (!P || typeof P.on !== 'function') return false;
    P.on('trackchange', () => {
      if (state.active && state.active.mode === 'stop' && state.active.waitingTrackEnd) {
        /* 切到下一首的瞬间立刻暂停，避免下一首发出声音 */
        setTimeout(() => {
          if (state.active && state.active.waitingTrackEnd) executeStopNow();
        }, 20);
      }
    });
    return true;
  }

  /* ══ Bencho Time Scrubber 原生 JS 封装 ═══════════════════════════════════ */
  function createScrubber(host, opts) {
    const onChange = opts.onChange || (() => {});
    const el = document.createElement('div');
    el.className = 'tms';
    el.innerHTML = `
      <div class="tms-read" aria-hidden="true">
        <span class="tms-time"></span>
        <span class="tms-mer"></span>
      </div>
      <div class="tms-sub"></div>
      <div class="tms-ruler" role="slider" tabindex="0" aria-label="选择时间">
        <div class="tms-track"></div>
        <span class="tms-mark" aria-hidden="true"></span>
      </div>
    `;
    host.appendChild(el);

    const timeEl = el.querySelector('.tms-time');
    const merEl = el.querySelector('.tms-mer');
    const subEl = el.querySelector('.tms-sub');
    const rulerEl = el.querySelector('.tms-ruler');
    const trackEl = el.querySelector('.tms-track');

    let mode = opts.mode || 'stop'; // 'stop' | 'start'
    let pxPerMin = mode === 'stop' ? 2.6 : 2.1;
    const p = { x: opts.value || 30, v: 0, to: opts.value || 30 };
    let raf = 0;
    let drag = null;
    let wheelIdle = 0;
    let lastStepIdx = Math.floor(p.x / STEP);
    let digitCols = [];
    let lastChars = '';

    function buildDigitMarkup(str) {
      timeEl.innerHTML = '';
      digitCols = [];
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (ch >= '0' && ch <= '9') {
          const col = document.createElement('span');
          col.className = 'tms-col';
          const strip = document.createElement('span');
          strip.className = 'tms-strip';
          for (let d = 0; d <= 9; d++) {
            const sp = document.createElement('span');
            sp.textContent = String(d);
            strip.appendChild(sp);
          }
          strip.style.transform = `translateY(${-Number(ch) * 1.5}em)`;
          col.appendChild(strip);
          timeEl.appendChild(col);
          digitCols.push({ type: 'digit', strip, prev: ch, flip: null });
        } else {
          const sp = document.createElement('span');
          sp.className = 'tms-colon';
          sp.textContent = ch;
          timeEl.appendChild(sp);
          digitCols.push({ type: 'sep', el: sp, prev: ch });
        }
      }
      lastChars = str;
    }

    function updateDigits(str) {
      if (str.length !== lastChars.length) {
        buildDigitMarkup(str);
        return;
      }
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        const slot = digitCols[i];
        if (!slot) continue;
        if (slot.type === 'digit') {
          if (slot.prev !== ch) {
            slot.prev = ch;
            slot.flip = !slot.flip;
            slot.strip.setAttribute('data-flip', slot.flip ? 'a' : 'b');
            slot.strip.style.transform = `translateY(${-Number(ch) * 1.5}em)`;
          }
        } else if (slot.prev !== ch) {
          slot.prev = ch;
          slot.el.textContent = ch;
        }
      }
      lastChars = str;
    }

    function formatDisplay(val) {
      if (mode === 'stop') {
        const m = clamp(Math.round(val), STOP_MIN, STOP_MAX);
        const h = Math.floor(m / 60);
        const mm = m % 60;
        const endDate = new Date(Date.now() + m * 60 * 1000);
        return {
          digits: `${pad2(h)}:${pad2(mm)}`,
          mer: `${m} 分钟`,
          sub: `预计 ${fmtClockFromDate(endDate)} 自动停止`,
          ariaVal: m,
          ariaMin: STOP_MIN,
          ariaMax: STOP_MAX,
          ariaText: `${m} 分钟后停止`,
        };
      }
      const m = wrapDay(Math.round(val));
      const next = nextTimestampForMinuteOfDay(m);
      return {
        digits: next.clock,
        mer: next.isTomorrow ? '明天' : '今天',
        sub: `将于${next.isTomorrow ? '明天' : '今天'} ${next.clock} 自动开播`,
        ariaVal: m,
        ariaMin: 0,
        ariaMax: DAY - 1,
        ariaText: `${next.isTomorrow ? '明天' : '今天'} ${next.clock}`,
      };
    }

    function renderRuler(pos) {
      const rectW = rulerEl.clientWidth || 300;
      const half = Math.max(80, (rectW - 24) / 2);
      const span = half / pxPerMin + 10;
      const minTick = mode === 'stop' ? Math.max(0, Math.ceil((pos - span) / 5) * 5) : Math.ceil((pos - span) / 5) * 5;
      const maxTick = mode === 'stop' ? Math.min(STOP_MAX, pos + span) : pos + span;

      const frag = document.createDocumentFragment();
      for (let m = minTick; m <= maxTick; m += 5) {
        if (mode === 'stop' && m < STOP_MIN) continue;
        const x = (m - pos) * pxPerMin;
        const f = clamp(1 - Math.pow(Math.abs(x) / half, 2), 0, 1);
        if (f <= 0.005) continue;

        const w = mode === 'stop' ? m : wrapDay(m);
        const kind = (mode === 'stop')
          ? (w % 60 === 0 ? 'hour' : (w % 15 === 0 ? 'quarter' : 'five'))
          : (w % 60 === 0 ? 'hour' : (w % 15 === 0 ? 'quarter' : 'five'));

        const tick = document.createElement('span');
        tick.className = 'tms-tick';
        tick.setAttribute('data-kind', kind);
        tick.style.transform = `translateX(${x.toFixed(2)}px) scaleY(${(0.55 + 0.45 * f).toFixed(3)})`;
        tick.style.opacity = (0.18 + 0.82 * f).toFixed(3);
        frag.appendChild(tick);

        const showLabel = mode === 'stop'
          ? (w % 30 === 0 && w >= 30) || w === 15
          : (w % 60 === 0);
        if (showLabel) {
          const lb = document.createElement('span');
          lb.className = 'tms-hour';
          lb.style.transform = `translateX(${x.toFixed(2)}px) translateX(-50%)`;
          lb.style.opacity = (0.15 + 0.85 * f).toFixed(3);
          if (mode === 'stop') {
            lb.textContent = w % 60 === 0 ? `${w / 60}h` : `${w}m`;
          } else {
            lb.textContent = pad2(Math.floor(w / 60));
          }
          frag.appendChild(lb);
        }
      }
      trackEl.textContent = '';
      trackEl.appendChild(frag);
    }

    function render() {
      const disp = formatDisplay(p.x);
      updateDigits(disp.digits);
      merEl.textContent = disp.mer;
      subEl.textContent = disp.sub;
      rulerEl.setAttribute('aria-valuenow', String(disp.ariaVal));
      rulerEl.setAttribute('aria-valuemin', String(disp.ariaMin));
      rulerEl.setAttribute('aria-valuemax', String(disp.ariaMax));
      rulerEl.setAttribute('aria-valuetext', disp.ariaText);
      renderRuler(p.x);
    }

    function setPos(x) {
      p.x = x;
      const k = Math.floor(x / STEP);
      if (k !== lastStepIdx) {
        lastStepIdx = k;
        if (navigator.vibrate) {
          try { navigator.vibrate(4); } catch { /* ignore */ }
        }
      }
      render();
      const snapped = mode === 'stop'
        ? clamp(Math.round(p.x / STEP) * STEP, STOP_MIN, STOP_MAX)
        : wrapDay(Math.round(p.x / STEP) * STEP);
      onChange(snapped);
    }

    function runSpring() {
      if (raf) return;
      let prev = 0;
      const tick = (t) => {
        const dt = prev ? clamp((t - prev) / 16.67, 0, 2.5) : 1;
        prev = t;
        p.v += ((p.to - p.x) * 0.022 - p.v * 0.26) * dt;
        const nx = p.x + p.v * dt;
        if (Math.abs(p.to - nx) < 0.015 && Math.abs(p.v) < 0.015) {
          p.v = 0;
          setPos(p.to);
          raf = 0;
          return;
        }
        setPos(nx);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }

    function goTo(target, v = p.v) {
      const clampedTarget = mode === 'stop' ? clamp(target, STOP_MIN, STOP_MAX) : target;
      p.to = clampedTarget;
      p.v = v;
      if (prefersReduced()) {
        p.v = 0;
        setPos(clampedTarget);
        return;
      }
      runSpring();
    }

    /* 24 小时表盘走最短圆弧跳转 */
    function goToNearest(target) {
      if (mode === 'stop') {
        goTo(clamp(target, STOP_MIN, STOP_MAX), 0);
        return;
      }
      const curMod = wrapDay(p.x);
      let diff = wrapDay(target) - curMod;
      if (diff > DAY / 2) diff -= DAY;
      if (diff < -DAY / 2) diff += DAY;
      goTo(p.x + diff, 0);
    }

    rulerEl.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      try { rulerEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      const rect = rulerEl.getBoundingClientRect();
      const k = (rect.width / (rulerEl.offsetWidth || rect.width || 1)) || 1;
      drag = { x: e.clientX, t: performance.now(), v: 0, k };
      p.v = 0;
    });

    rulerEl.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const now = performance.now();
      let dm = -(e.clientX - drag.x) / drag.k / pxPerMin;
      /* 定时停止模式超出两端时提供柔和橡皮筋阻力 */
      if (mode === 'stop' && ((p.x < STOP_MIN && dm < 0) || (p.x > STOP_MAX && dm > 0))) {
        dm *= 0.25;
      }
      const dt = Math.max(1, now - drag.t) / 16.67;
      drag.v = drag.v * 0.5 + (dm / dt) * 0.5;
      drag.x = e.clientX;
      drag.t = now;
      setPos(p.x + dm);
    });

    const endDrag = (e) => {
      if (!drag) return;
      const g = drag;
      drag = null;
      try { rulerEl.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      const v = performance.now() - g.t > 80 ? 0 : clamp(g.v, -14, 14);
      const carry = 6 + (MOMENTUM / 100) * 30;
      let land = Math.round((p.x + v * carry) / STEP) * STEP;
      if (mode === 'stop') land = clamp(land, STOP_MIN, STOP_MAX);
      goTo(land, v * 0.6);
    };
    rulerEl.addEventListener('pointerup', endDrag);
    rulerEl.addEventListener('pointercancel', endDrag);

    /* 滚轮 / 触控板在标尺上直接微调 */
    rulerEl.addEventListener('wheel', (e) => {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!delta) return;
      e.preventDefault();
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      const next = p.x + delta / (pxPerMin * 2.2);
      setPos(mode === 'stop' ? clamp(next, STOP_MIN - 10, STOP_MAX + 10) : next);
      clearTimeout(wheelIdle);
      wheelIdle = window.setTimeout(() => {
        let land = Math.round(p.x / STEP) * STEP;
        if (mode === 'stop') land = clamp(land, STOP_MIN, STOP_MAX);
        goTo(land, 0);
      }, 120);
    }, { passive: false });

    rulerEl.addEventListener('keydown', (e) => {
      const mult = e.shiftKey ? 3 : 1;
      const d = e.key === 'ArrowRight' ? STEP * mult : (e.key === 'ArrowLeft' ? -STEP * mult : 0);
      if (!d) return;
      e.preventDefault();
      let land = Math.round(p.to / STEP) * STEP + d;
      if (mode === 'stop') land = clamp(land, STOP_MIN, STOP_MAX);
      goTo(land, 0);
    });

    render();

    return {
      setMode(nextMode, nextVal) {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        mode = nextMode;
        pxPerMin = mode === 'stop' ? 2.6 : 2.1;
        p.x = nextVal;
        p.to = nextVal;
        p.v = 0;
        lastStepIdx = Math.floor(nextVal / STEP);
        render();
      },
      goToNearest,
      getValue() {
        return mode === 'stop'
          ? clamp(Math.round(p.to / STEP) * STEP, STOP_MIN, STOP_MAX)
          : wrapDay(Math.round(p.to / STEP) * STEP);
      },
      refreshSub() {
        const disp = formatDisplay(p.x);
        merEl.textContent = disp.mer;
        subEl.textContent = disp.sub;
      },
      rerender() {
        render();
      },
    };
  }

  /* ══ 渲染一套完整的定时播放控件（浅色用于设置页 / 深色用于浮层） ═════════ */
  function mountTimerUI(container, opts) {
    const isDark = !!(opts && opts.dark);
    const root = document.createElement('div');
    root.className = 'stimer' + (isDark ? ' stimer--dark' : '');
    root.innerHTML = `
      <div class="stimer__top">
        <div class="stimer__modes" role="tablist" aria-label="定时模式">
          <button type="button" class="stimer__mode" data-mode="stop" role="tab">定时停止</button>
          <button type="button" class="stimer__mode" data-mode="start" role="tab">定时开播</button>
        </div>
        <div class="stimer__live" hidden>
          <span class="stimer__live-dot" aria-hidden="true"></span>
          <span class="stimer__live-text"></span>
        </div>
      </div>
      <div class="stimer__stage">
        <div class="stimer__scrubber"></div>
        <div class="stimer__presets"></div>
        <div class="stimer__actions">
          <button type="button" class="stimer__btn stimer__btn--primary" data-act="apply">开启定时</button>
          <button type="button" class="stimer__btn stimer__btn--cancel" data-act="cancel" hidden>取消</button>
        </div>
      </div>
      <div class="stimer__opts"></div>
    `;
    container.textContent = '';
    container.appendChild(root);

    const modeBtns = Array.prototype.slice.call(root.querySelectorAll('.stimer__mode'));
    const liveEl = root.querySelector('.stimer__live');
    const liveTxt = root.querySelector('.stimer__live-text');
    const scrubHost = root.querySelector('.stimer__scrubber');
    const presetsEl = root.querySelector('.stimer__presets');
    const applyBtn = root.querySelector('[data-act="apply"]');
    const cancelBtn = root.querySelector('[data-act="cancel"]');
    const optsEl = root.querySelector('.stimer__opts');

    /* 开关区：设置页复用原生 .setpage__switch，浮层用紧凑勾选行 */
    let swFinish = null;
    let swFade = null;
    if (!isDark) {
      optsEl.innerHTML = `
        <div class="setpage__row setpage__row--switch">
          <span class="setpage__label-group">
            <span class="setpage__label">播完当前曲再停</span>
            <span class="setpage__hint">倒计时结束时如歌曲正在播放，等待整首唱完后再暂停</span>
          </span>
          <button class="setpage__switch" type="button" data-opt="finishTrack" role="switch" aria-checked="false" aria-label="播完当前曲再停">
            <span class="setpage__switch-knob" aria-hidden="true"></span>
          </button>
        </div>
        <div class="setpage__row setpage__row--switch">
          <span class="setpage__label-group">
            <span class="setpage__label">最后 5 秒柔和淡出</span>
            <span class="setpage__hint">到期前平滑压低音量再暂停，并自动恢复原音量</span>
          </span>
          <button class="setpage__switch" type="button" data-opt="fadeOut" role="switch" aria-checked="true" aria-label="最后 5 秒柔和淡出">
            <span class="setpage__switch-knob" aria-hidden="true"></span>
          </button>
        </div>
      `;
      swFinish = optsEl.querySelector('[data-opt="finishTrack"]');
      swFade = optsEl.querySelector('[data-opt="fadeOut"]');
      swFinish.addEventListener('click', () => {
        state.finishTrack = !state.finishTrack;
        if (state.active && state.active.mode === 'stop') state.active.finishTrack = state.finishTrack;
        savePersisted();
        broadcastChange();
      });
      swFade.addEventListener('click', () => {
        state.fadeOut = !state.fadeOut;
        if (state.active && state.active.mode === 'stop') state.active.fadeOut = state.fadeOut;
        savePersisted();
        broadcastChange();
      });
    } else {
      optsEl.innerHTML = `
        <label class="stimer__check">
          <span>播完当前曲再停</span>
          <input type="checkbox" data-opt="finishTrack">
        </label>
        <label class="stimer__check">
          <span>最后 5 秒柔和淡出</span>
          <input type="checkbox" data-opt="fadeOut">
        </label>
      `;
      swFinish = optsEl.querySelector('[data-opt="finishTrack"]');
      swFade = optsEl.querySelector('[data-opt="fadeOut"]');
      swFinish.addEventListener('change', () => {
        state.finishTrack = !!swFinish.checked;
        if (state.active && state.active.mode === 'stop') state.active.finishTrack = state.finishTrack;
        savePersisted();
        broadcastChange();
      });
      swFade.addEventListener('change', () => {
        state.fadeOut = !!swFade.checked;
        if (state.active && state.active.mode === 'stop') state.active.fadeOut = state.fadeOut;
        savePersisted();
        broadcastChange();
      });
    }

    let localMode = state.mode;
    let selectedVal = localMode === 'stop' ? state.stopMin : state.startMin;

    const scrubber = createScrubber(scrubHost, {
      mode: localMode,
      value: selectedVal,
      onChange(val) {
        selectedVal = val;
        if (localMode === 'stop') state.stopMin = val;
        else state.startMin = val;
        paintPresets();
      },
    });

    function getPresets(m) {
      if (m === 'stop') {
        return [
          { label: '15分', value: 15 },
          { label: '30分', value: 30 },
          { label: '45分', value: 45 },
          { label: '60分', value: 60 },
          { label: '90分', value: 90 },
        ];
      }
      const now = new Date();
      const plus30 = wrapDay(Math.ceil((now.getHours() * 60 + now.getMinutes() + 30) / STEP) * STEP);
      return [
        { label: '+30分', value: plus30 },
        { label: '07:30', value: 450 },
        { label: '08:00', value: 480 },
        { label: '22:00', value: 1320 },
        { label: '23:00', value: 1380 },
      ];
    }

    function paintPresets() {
      const list = getPresets(localMode);
      presetsEl.textContent = '';
      list.forEach((item) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'stimer__chip' + (item.value === selectedVal ? ' is-on' : '');
        b.textContent = item.label;
        b.addEventListener('click', () => {
          selectedVal = item.value;
          if (localMode === 'stop') state.stopMin = item.value;
          else state.startMin = item.value;
          scrubber.goToNearest(item.value);
          paintPresets();
        });
        presetsEl.appendChild(b);
      });
    }

    function switchMode(nextMode) {
      localMode = nextMode === 'start' ? 'start' : 'stop';
      state.mode = localMode;
      selectedVal = localMode === 'stop' ? state.stopMin : state.startMin;
      scrubber.setMode(localMode, selectedVal);
      syncState();
    }

    modeBtns.forEach((b) => {
      b.addEventListener('click', () => switchMode(b.getAttribute('data-mode')));
    });

    applyBtn.addEventListener('click', () => {
      const v = scrubber.getValue();
      startTimer(localMode, v);
      if (isDark && opts && typeof opts.onApplied === 'function') opts.onApplied();
    });

    cancelBtn.addEventListener('click', () => {
      clearActiveTimer(true);
    });

    function syncLive() {
      const act = state.active;
      liveEl.hidden = !act;
      if (act) liveTxt.textContent = getSummaryText();
      scrubber.refreshSub();
    }

    function syncState() {
      modeBtns.forEach((b) => {
        const on = b.getAttribute('data-mode') === localMode;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-selected', String(on));
      });
      optsEl.hidden = localMode !== 'stop';
      if (!isDark) {
        if (swFinish) swFinish.setAttribute('aria-checked', String(state.finishTrack));
        if (swFade) swFade.setAttribute('aria-checked', String(state.fadeOut));
      } else {
        if (swFinish) swFinish.checked = !!state.finishTrack;
        if (swFade) swFade.checked = !!state.fadeOut;
      }
      const sameActive = !!(state.active && state.active.mode === localMode);
      applyBtn.textContent = sameActive
        ? (localMode === 'stop' ? '更新定时停止' : '更新定时开播')
        : (localMode === 'stop' ? '开启定时停止' : '开启定时开播');
      cancelBtn.hidden = !state.active;
      paintPresets();
      syncLive();
    }

    const viewObj = {
      syncLive,
      syncState,
      rerender() { scrubber.rerender(); },
    };
    views.add(viewObj);
    syncState();
    return viewObj;
  }

  /* ══ 悬浮播放条快捷弹层（#imm-play-timer） ═══════════════════════════════ */
  let popEl = null;
  let popView = null;
  let popAnchor = null;

  function positionPopover(anchor) {
    if (!popEl || popEl.hidden) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pw = popEl.offsetWidth || 348;
    const ph = popEl.offsetHeight || 360;
    if (anchor && anchor.getBoundingClientRect) {
      const r = anchor.getBoundingClientRect();
      let left = r.left + r.width / 2 - pw / 2;
      left = clamp(left, 12, vw - pw - 12);
      let top = r.top - ph - 12;
      if (top < 12) top = Math.min(vh - ph - 12, r.bottom + 12);
      popEl.style.left = Math.round(left) + 'px';
      popEl.style.top = Math.round(Math.max(12, top)) + 'px';
    } else {
      popEl.style.left = Math.round((vw - pw) / 2) + 'px';
      popEl.style.top = Math.round(Math.max(16, (vh - ph) / 2)) + 'px';
    }
  }

  function closePopover() {
    if (!popEl || popEl.hidden) return;
    popEl.hidden = true;
    popAnchor = null;
  }

  function openPopover(anchor) {
    if (!popEl) {
      popEl = document.createElement('section');
      popEl.className = 'stimer-pop';
      popEl.id = 'stimer-popover';
      popEl.setAttribute('role', 'dialog');
      popEl.setAttribute('aria-label', '定时播放');
      popEl.hidden = true;
      popEl.innerHTML = `
        <div class="stimer-pop__head">
          <span class="stimer-pop__title">定时播放</span>
          <button type="button" class="stimer-pop__x" aria-label="关闭定时面板">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
          </button>
        </div>
        <div class="stimer-pop__body"></div>
      `;
      document.body.appendChild(popEl);
      popEl.querySelector('.stimer-pop__x').addEventListener('click', closePopover);
      popView = mountTimerUI(popEl.querySelector('.stimer-pop__body'), { dark: true });

      document.addEventListener('pointerdown', (e) => {
        if (!popEl || popEl.hidden) return;
        if (popEl.contains(e.target)) return;
        if (popAnchor && popAnchor.contains && popAnchor.contains(e.target)) return;
        closePopover();
      }, true);
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && popEl && !popEl.hidden) closePopover();
      });
      window.addEventListener('resize', () => {
        if (popEl && !popEl.hidden) positionPopover(popAnchor);
      });
    }
    if (!popEl.hidden && popAnchor === anchor) {
      closePopover();
      return;
    }
    popAnchor = anchor || null;
    popEl.hidden = false;
    positionPopover(popAnchor);
    if (popView) {
      popView.syncState();
      requestAnimationFrame(() => popView.rerender());
    }
  }

  function boot() {
    loadPersisted();
    if (state.active) ensureTicker();
    if (!bindPlayerHook()) {
      setTimeout(bindPlayerHook, 600);
    }

    /* 1) 设置页「定时播放」板块 */
    const settingsMount = document.getElementById('stimer-settings-mount');
    if (settingsMount) {
      const sv = mountTimerUI(settingsMount, { dark: false });
      /* 设置板块从 hidden 切到可见时重算一次标尺宽度 */
      const sec = document.getElementById('set-sec-timer');
      if (sec && typeof MutationObserver !== 'undefined') {
        const mo = new MutationObserver(() => {
          if (!sec.hidden) requestAnimationFrame(() => sv.rerender());
        });
        mo.observe(sec, { attributes: true, attributeFilter: ['hidden', 'class'] });
      }
      window.addEventListener('resize', () => {
        if (sec && !sec.hidden) sv.rerender();
      });
    }

    /* 2) 悬浮播放条快捷时钟键 */
    const toolbarBtn = document.getElementById('imm-play-timer');
    if (toolbarBtn) {
      toolbarBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPopover(toolbarBtn);
      });
    }

    syncToolbarButton();
    syncSettingsSummary();
  }

  window.LIZI_SLEEP_TIMER = {
    getSummary: getSummaryText,
    getState: () => ({ ...state, active: state.active ? { ...state.active } : null }),
    openPopover,
    closePopover,
    start: startTimer,
    cancel: () => clearActiveTimer(true),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
