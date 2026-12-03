/* ==========================================================================
   wake-volume.js —— 电脑端尾波音量滑杆（Bencho Wake Slider · MIT）
   --------------------------------------------------------------------------
   核心物理（1:1 遵循 Bencho WakeSlider）：
     - 无滑块、一排 3px 细竖条；经过的每一根柱子按拖动速度注入能量：
         push = (1 - Math.exp(-speed / 900)) * (wake / 60)
     - 每帧指数衰减 fall = Math.exp(-dt * 6.5)，实时写入 transform: scaleY(1 + e * 1.6)
     - 所有柱子归零且松手后自动停掉 RAF（零空闲 CPU 占用）
   挂载点（仅电脑端 pointer:fine / Electron 桌面端）：
     1) 设置 → 音效（#wakevol-settings-mount，36 柱完整规格）
     2) 完整播放页 #now-transport 下方（28 柱透明尾波音量条）
     3) 悬浮播放条 #imm-play-mute 悬停浮出的深色尾波音量卡（26 柱）
     4) 后台播放预览框 #bgsnd-box 展开态右下角音量键（复用同一浮卡）
   ========================================================================== */
(function () {
  'use strict';

  const BAR_W = 3;
  const GAP = 4;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const isDesktopPointer = () =>
    typeof window !== 'undefined' &&
    (!!(window.__desktop && window.__desktop.isDesktop) ||
      !!(window.matchMedia && window.matchMedia('(pointer: fine)').matches));
  const isReduced = () =>
    typeof window !== 'undefined' &&
    !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const ICO_VOL = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><use href="#i-volume"/></svg>';
  const ICO_MUTE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><use href="#i-mute"/></svg>';

  const sliders = new Set();
  let lastNonZeroVol = 0.85;
  let internalWrite = false;

  function getPlayer() {
    return (typeof window !== 'undefined' && window.Player) ? window.Player : null;
  }

  function readVolumePct() {
    const P = getPlayer();
    if (!P) return 85;
    if (P.audio && P.audio.muted) return 0;
    const v = typeof P.volume === 'number' ? P.volume : (P.audio ? Number(P.audio.volume) : 0.85);
    return Math.round(clamp(Number.isFinite(v) ? v : 0.85, 0, 1) * 100);
  }

  function writeVolumePct(pct, sourceSlider) {
    const P = getPlayer();
    const clamped = clamp(Math.round(pct), 0, 100);
    const v = clamped / 100;
    if (v > 0.01) lastNonZeroVol = v;
    if (P) {
      if (P.audio && P.audio.muted && v > 0) {
        try {
          const decks = P.decks || [P.audio];
          decks.forEach((a) => { if (a) a.muted = false; });
        } catch { /* ignore */ }
      }
      if (typeof P.setVolume === 'function') {
        internalWrite = true;
        try { P.setVolume(v); } catch { /* ignore */ } finally { internalWrite = false; }
      } else if (P.audio) {
        P.audio.volume = v;
      }
    }
    const vf = document.getElementById('vol-fill');
    if (vf) vf.style.width = clamped + '%';
    syncAll(clamped, sourceSlider, 0);
    syncMuteIcons(clamped === 0);
  }

  function toggleMute(sourceSlider) {
    const P = getPlayer();
    if (!P) return;
    const cur = readVolumePct();
    if (cur > 0) {
      lastNonZeroVol = cur / 100;
      writeVolumePct(0, null);
    } else {
      const restore = Math.round(clamp(lastNonZeroVol || 0.85, 0.15, 1) * 100);
      writeVolumePct(restore, null);
    }
    if (sourceSlider) sourceSlider.impulse(560);
  }

  function syncMuteIcons(muted) {
    const immMute = document.getElementById('imm-play-mute');
    if (immMute) {
      const use = immMute.querySelector('use');
      if (use) use.setAttribute('href', muted ? '#i-mute' : '#i-volume');
      immMute.classList.toggle('is-on', muted);
      immMute.setAttribute('aria-pressed', String(muted));
      immMute.title = muted ? '取消静音' : '静音';
    }
    const bgVol = document.getElementById('bgsnd-volbtn');
    if (bgVol) {
      const use = bgVol.querySelector('use');
      if (use) use.setAttribute('href', muted ? '#i-mute' : '#i-volume');
      bgVol.title = muted ? '音量：已静音' : `音量：${readVolumePct()}%`;
    }
  }

  function syncAll(pct, exceptSlider, wakeSpeed) {
    sliders.forEach((s) => {
      if (s === exceptSlider) return;
      s.setExternal(pct, wakeSpeed || 0);
    });
  }

  /* ══ Bencho WakeSlider 核心组件 ════════════════════════════════════════ */
  function createWakeSlider(host, opts) {
    const n = Math.round(clamp((opts && opts.bars) || 32, 12, 64));
    const wake = clamp((opts && opts.wake) != null ? opts.wake : 65, 0, 100);
    const baseH = (opts && opts.barHeight) || 18;
    const showMute = !opts || opts.showMute !== false;

    const root = document.createElement('div');
    root.className = 'wks';

    let muteBtn = null;
    if (showMute) {
      muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'wks-mute';
      muteBtn.setAttribute('aria-label', '静音 / 恢复音量');
      muteBtn.innerHTML = ICO_VOL;
      root.appendChild(muteBtn);
    }

    const track = document.createElement('div');
    track.className = 'wks-track';
    track.setAttribute('role', 'slider');
    track.tabIndex = 0;
    track.setAttribute('aria-label', '音量');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.style.width = (n * (BAR_W + GAP) - GAP) + 'px';
    track.style.height = Math.round(baseH * 2.4) + 'px';

    const bars = [];
    for (let i = 0; i < n; i++) {
      const b = document.createElement('span');
      b.className = 'wks-bar';
      b.style.height = baseH + 'px';
      track.appendChild(b);
      bars.push(b);
    }
    root.appendChild(track);

    const valEl = document.createElement('span');
    valEl.className = 'wks-value';
    root.appendChild(valEl);

    host.textContent = '';
    host.appendChild(root);

    const st = {
      energy: new Float32Array(n),
      down: false,
      lastX: 0,
      lastT: 0,
      speed: 0,
      raf: 0,
      at: readVolumePct() / 100,
      value: readVolumePct(),
    };

    function paintBars() {
      const lit = Math.round((st.value / 100) * (n - 1));
      for (let i = 0; i < n; i++) {
        const on = st.value > 0 && i <= lit;
        if (on) bars[i].setAttribute('data-on', '');
        else bars[i].removeAttribute('data-on');
      }
      valEl.textContent = String(st.value);
      track.setAttribute('aria-valuenow', String(st.value));
      track.setAttribute('aria-valuetext', `${st.value}%`);
      if (muteBtn) {
        const muted = st.value === 0;
        muteBtn.innerHTML = muted ? ICO_MUTE : ICO_VOL;
        muteBtn.title = muted ? '恢复音量' : '静音';
      }
    }

    function startLoop() {
      if (st.raf || isReduced()) return;
      let prev = performance.now();
      const run = (now) => {
        const dt = Math.min(0.05, (now - prev) / 1000);
        prev = now;
        let live = false;
        const fall = Math.exp(-dt * 6.5);
        for (let i = 0; i < n; i++) {
          st.energy[i] *= fall;
          if (st.energy[i] < 0.002) st.energy[i] = 0;
          else live = true;
          bars[i].style.transform = st.energy[i] > 0
            ? `scaleY(${(1 + st.energy[i] * 1.55).toFixed(3)})`
            : '';
        }
        st.raf = live || st.down ? requestAnimationFrame(run) : 0;
      };
      st.raf = requestAnimationFrame(run);
    }

    function moveTo(f, speed, emit) {
      f = clamp(f, 0, 1);
      const from = st.at;
      st.at = f;
      const a = Math.round(from * (n - 1));
      const b = Math.round(f * (n - 1));
      if (!isReduced() && speed > 0) {
        const push = (1 - Math.exp(-speed / 900)) * (wake / 60);
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (let i = lo; i <= hi; i++) {
          st.energy[i] = Math.max(st.energy[i], push);
        }
        startLoop();
      }
      const nextVal = Math.round(f * 100);
      if (nextVal !== st.value) {
        st.value = nextVal;
        paintBars();
      }
      if (emit) writeVolumePct(nextVal, api);
    }

    function fracFromX(clientX) {
      const r = track.getBoundingClientRect();
      return r.width ? (clientX - r.left) / r.width : st.at;
    }

    track.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      e.stopPropagation();
      try { track.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      st.down = true;
      st.lastX = e.clientX;
      st.lastT = performance.now();
      st.speed = 0;
      moveTo(fracFromX(e.clientX), 420, true);
    });

    track.addEventListener('pointermove', (e) => {
      if (!st.down) return;
      const now = performance.now();
      const dt = Math.max(0.008, (now - st.lastT) / 1000);
      const v = Math.abs(e.clientX - st.lastX) / dt;
      st.speed = st.speed * 0.5 + v * 0.5;
      st.lastX = e.clientX;
      st.lastT = now;
      moveTo(fracFromX(e.clientX), st.speed, true);
    });

    const endDrag = (e) => {
      if (!st.down) return;
      st.down = false;
      try { track.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    track.addEventListener('pointerup', endDrag);
    track.addEventListener('pointercancel', endDrag);

    track.addEventListener('wheel', (e) => {
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? -e.deltaY : e.deltaX;
      if (!delta) return;
      e.preventDefault();
      e.stopPropagation();
      const step = delta > 0 ? 4 : -4;
      moveTo((st.value + step) / 100, 620, true);
    }, { passive: false });

    track.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 10 : 2;
      let next = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = st.value + step;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = st.value - step;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = 100;
      if (next === null) return;
      e.preventDefault();
      moveTo(clamp(next, 0, 100) / 100, 600, true);
    });

    const api = {
      setExternal(pct, wakeSpeed) {
        const clamped = clamp(Math.round(pct), 0, 100);
        if (wakeSpeed > 0 && clamped !== st.value) {
          moveTo(clamped / 100, wakeSpeed, false);
        } else {
          st.at = clamped / 100;
          st.value = clamped;
          paintBars();
        }
      },
      impulse(speed) {
        if (isReduced()) return;
        const idx = clamp(Math.round(st.at * (n - 1)), 0, n - 1);
        const push = (1 - Math.exp(-speed / 900)) * (wake / 60);
        for (let i = Math.max(0, idx - 2); i <= Math.min(n - 1, idx + 2); i++) {
          st.energy[i] = Math.max(st.energy[i], push * (1 - Math.abs(i - idx) * 0.22));
        }
        startLoop();
      },
      isDragging: () => st.down,
    };

    if (muteBtn) {
      muteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMute(api);
      });
    }

    paintBars();
    sliders.add(api);
    return api;
  }

  /* ══ 悬停 / 点击弹出深色尾波音量浮卡（供悬浮播放条 & 后台预览框共用） ═══ */
  let popEl = null;
  let popSlider = null;
  let popAnchor = null;
  let closeTimer = 0;

  function ensurePopover() {
    if (popEl) return;
    popEl = document.createElement('div');
    popEl.className = 'wks-pop';
    popEl.id = 'wks-popover';
    popEl.setAttribute('role', 'dialog');
    popEl.setAttribute('aria-label', '音量调节');
    popEl.hidden = true;
    document.body.appendChild(popEl);
    popSlider = createWakeSlider(popEl, { bars: 26, wake: 68, barHeight: 16, showMute: true });

    popEl.addEventListener('pointerenter', () => {
      clearTimeout(closeTimer);
    });
    popEl.addEventListener('pointerleave', () => {
      if (popSlider && popSlider.isDragging()) return;
      scheduleClose(220);
    });
    document.addEventListener('pointerdown', (e) => {
      if (!popEl || popEl.hidden) return;
      if (popEl.contains(e.target)) return;
      if (popAnchor && popAnchor.contains && popAnchor.contains(e.target)) return;
      hidePopover();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popEl && !popEl.hidden) hidePopover();
    });
  }

  function positionPopover(anchor) {
    if (!popEl || !anchor || !anchor.getBoundingClientRect) return;
    const r = anchor.getBoundingClientRect();
    const pw = popEl.offsetWidth || 268;
    const ph = popEl.offsetHeight || 54;
    const vw = window.innerWidth;
    const left = clamp(r.right - pw, 12, vw - pw - 12);
    let top = r.top - ph - 10;
    if (top < 12) top = r.bottom + 10;
    popEl.style.left = Math.round(left) + 'px';
    popEl.style.top = Math.round(top) + 'px';
  }

  function showPopover(anchor) {
    clearTimeout(closeTimer);
    ensurePopover();
    popAnchor = anchor;
    popEl.hidden = false;
    if (popSlider) popSlider.setExternal(readVolumePct(), 0);
    positionPopover(anchor);
  }

  function hidePopover() {
    clearTimeout(closeTimer);
    if (!popEl || popEl.hidden) return;
    popEl.hidden = true;
    popAnchor = null;
  }

  function scheduleClose(ms) {
    clearTimeout(closeTimer);
    closeTimer = window.setTimeout(() => {
      if (popSlider && popSlider.isDragging()) return;
      hidePopover();
    }, ms);
  }

  /* 在后台播放预览框（bg-sound）展开态右下角注入对称音量键 */
  function attachToBgSound() {
    const box = document.getElementById('bgsnd-box');
    const jump = box && box.querySelector('.bgsnd-jump');
    if (!box || !jump || document.getElementById('bgsnd-volbtn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bgsnd-volbtn';
    btn.id = 'bgsnd-volbtn';
    btn.setAttribute('aria-label', '音量调节');
    btn.title = `音量：${readVolumePct()}%`;
    btn.tabIndex = -1;
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><use href="#i-volume"/></svg>';
    box.insertBefore(btn, box.querySelector('.bgsnd-ops'));

    /* 同步左下角 jump 按钮的 top / opacity / pointerEvents，让右下角按钮随展开态一并淡入 */
    const syncStyle = () => {
      btn.style.top = jump.style.top;
      btn.style.opacity = jump.style.opacity;
      btn.style.pointerEvents = jump.style.pointerEvents;
      btn.tabIndex = jump.tabIndex;
    };
    syncStyle();
    if (typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(syncStyle);
      mo.observe(jump, { attributes: true, attributeFilter: ['style', 'tabindex'] });
    }

    btn.addEventListener('pointerenter', () => showPopover(btn));
    btn.addEventListener('pointerleave', () => scheduleClose(260));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (popEl && !popEl.hidden && popAnchor === btn) hidePopover();
      else showPopover(btn);
    });
  }

  /* 钩住 Player.setVolume，键盘调音量或定时淡出时所有尾波滑杆自动跟着荡波 */
  function hookPlayerVolume() {
    const P = getPlayer();
    if (!P || typeof P.setVolume !== 'function' || P.__wakeHooked) return;
    P.__wakeHooked = true;
    const orig = P.setVolume.bind(P);
    P.setVolume = function patchedSetVolume(v) {
      const res = orig(v);
      if (internalWrite) return res;
      const pct = Math.round(clamp(Number(v) || 0, 0, 1) * 100);
      syncAll(pct, null, 520);
      syncMuteIcons(pct === 0);
      return res;
    };
  }

  function boot() {
    if (!isDesktopPointer()) return;
    hookPlayerVolume();

    /* 1) 设置 → 音效 主音量 36 柱完整版 WakeSlider */
    const setMount = document.getElementById('wakevol-settings-mount');
    const setRow = document.getElementById('set-wakevol-row');
    if (setMount) {
      if (setRow) setRow.hidden = false;
      createWakeSlider(setMount, { bars: 36, wake: 65, barHeight: 18, showMute: true });
    }

    /* 2) 悬浮播放条 #imm-play-mute 悬停弹出深色尾波音量浮卡 */
    const immMute = document.getElementById('imm-play-mute');
    if (immMute) {
      immMute.addEventListener('pointerenter', () => showPopover(immMute));
      immMute.addEventListener('pointerleave', () => scheduleClose(260));
      immMute.addEventListener('wheel', (e) => {
        e.preventDefault();
        const cur = readVolumePct();
        const next = clamp(cur + (e.deltaY < 0 ? 5 : -5), 0, 100);
        writeVolumePct(next, null);
        showPopover(immMute);
        if (popSlider) popSlider.impulse(640);
      }, { passive: false });
    }

    /* 4) 后台播放预览框（bg-sound）展开态右下角音量键 */
    attachToBgSound();
    setTimeout(attachToBgSound, 300);

    syncAll(readVolumePct(), null, 0);
    syncMuteIcons(readVolumePct() === 0);
  }

  window.LIZI_WAKE_VOLUME = {
    create: createWakeSlider,
    showPopover,
    hidePopover,
    setVolumePct: (pct) => writeVolumePct(pct, null),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
