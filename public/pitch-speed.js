/* ==========================================================================
   public/pitch-speed.js —— 主播放形态「变调与变速」实时控制模块
   --------------------------------------------------------------------------
   - 独立模式（默认）：
       · 音速（0.50x ~ 2.00x）：作用于 Player 双 deck playbackRate + preservesPitch=true
       · 音调（-6.0 ~ +6.0 半音）：通过 Beat.setPostNode 接入 4-Head Hann OLA
         立体声移调 AudioWorklet（0 半音时真直通旁通，零延迟零开销）
   - 黑胶联动模式（Nightcore / Slowed 风格）：
       · 原生重采样（preservesPitch=false），变速与变调自然联动
   - 双入口共享同一状态：
       1) 底部悬浮播控胶囊栏按钮（#imm-play-pitch，由 playbar-drawer.js 接管收纳/固定）
       2) 主形态右上角功能菜单（#stage-tools-pop -> 变调与变速）
   ========================================================================== */
(function () {
  'use strict';

  const STORAGE_KEY = 'lizi.pitchSpeed.v1';
  const SPEED_MIN = 0.5;
  const SPEED_MAX = 2.0;
  const PITCH_MIN = -6;
  const PITCH_MAX = 6;

  const SCRIPT_URL = (() => {
    const s = document.currentScript || document.querySelector('script[src*="pitch-speed.js"]');
    if (s && s.src) return s.src;
    try { return new URL('pitch-speed.js', document.baseURI).href; }
    catch { return 'pitch-speed.js'; }
  })();
  const WORKLET_URL = (() => {
    try { return new URL('pitch-worklet.js', SCRIPT_URL).href; }
    catch { return 'pitch-worklet.js'; }
  })();

  const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));
  const round2 = (v) => Math.round(v * 100) / 100;
  const roundHalf = (v) => Math.round(v * 2) / 2;

  const state = {
    mode: 'indep', // 'indep' (独立变调变速) | 'linked' (黑胶联动变速变调)
    speed: 1.0,    // 0.50 .. 2.00
    pitch: 0.0,    // -6.0 .. +6.0 (半音)
  };

  let pitchNode = null;
  let workletCtx = null;
  let workletReadyPromise = null;
  let playerBound = false;
  let popEl = null;
  let popAnchor = null;
  let toolbarBtn = null;

  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }
  function getBeat() {
    try { return (typeof Beat !== 'undefined' && Beat) || window.__LIZI_BEAT || null; }
    catch { return window.__LIZI_BEAT || null; }
  }

  function loadPersisted() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return;
      if (obj.mode === 'indep' || obj.mode === 'linked') state.mode = obj.mode;
      if (Number.isFinite(obj.speed)) state.speed = clamp(round2(obj.speed), SPEED_MIN, SPEED_MAX);
      if (Number.isFinite(obj.pitch)) state.pitch = clamp(roundHalf(obj.pitch), PITCH_MIN, PITCH_MAX);
      if (state.mode === 'linked') {
        state.pitch = clamp(roundHalf(12 * Math.log2(state.speed)), PITCH_MIN, PITCH_MAX);
      }
    } catch { /* ignore */ }
  }

  function savePersisted() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        mode: state.mode,
        speed: state.speed,
        pitch: state.pitch,
      }));
    } catch { /* ignore */ }
  }

  function isActive() {
    return Math.abs(state.speed - 1.0) > 0.005 || Math.abs(state.pitch) > 0.05;
  }

  function fmtSpeed(s) {
    return `${Number(s).toFixed(2).replace(/\.00$/, '.0')}×`;
  }

  function fmtPitch(p) {
    if (Math.abs(p) < 0.05) return '原调 0';
    const sign = p > 0 ? '+' : '';
    const txt = Number.isInteger(p) ? String(p) : p.toFixed(1);
    return `${sign}${txt} 半音`;
  }

  function getSummary() {
    if (!isActive()) return '1.0× 原调';
    const parts = [];
    if (Math.abs(state.speed - 1.0) > 0.005) parts.push(fmtSpeed(state.speed));
    if (state.mode === 'linked') {
      return `联动 ${fmtSpeed(state.speed)}`;
    }
    if (Math.abs(state.pitch) > 0.05) {
      const sign = state.pitch > 0 ? '+' : '';
      const pTxt = Number.isInteger(state.pitch) ? String(state.pitch) : state.pitch.toFixed(1);
      parts.push(`${sign}${pTxt}调`);
    }
    return parts.join(' · ') || '1.0× 原调';
  }

  /* ── 音频应用引擎（双 deck playbackRate + Beat 后级移调 Worklet） ────────── */
  function applyDeckSpeed() {
    const P = getPlayer();
    if (!P) return;
    const decks = [];
    if (P.decks) {
      if (P.decks.active) decks.push(P.decks.active);
      if (P.decks.idle && P.decks.idle !== P.decks.active) decks.push(P.decks.idle);
    } else if (P.audio) {
      decks.push(P.audio);
    }
    const preserve = state.mode !== 'linked';
    for (const el of decks) {
      try {
        if ('preservesPitch' in el) el.preservesPitch = preserve;
        if ('webkitPreservesPitch' in el) el.webkitPreservesPitch = preserve;
        if ('mozPreservesPitch' in el) el.mozPreservesPitch = preserve;
        if (Math.abs((el.playbackRate || 1) - state.speed) > 0.001) {
          el.playbackRate = state.speed;
        }
        el.defaultPlaybackRate = state.speed;
      } catch { /* ignore */ }
    }
  }

  async function ensurePitchWorklet() {
    const B = getBeat();
    const P = getPlayer();
    if (!B) return null;
    if (P && P.audio && !B.context) {
      try { B.attach(P.audio); } catch { /* ignore */ }
    }
    const ctx = B.context;
    if (!ctx || !ctx.audioWorklet) return null;
    if (pitchNode && workletCtx === ctx) return pitchNode;
    if (workletReadyPromise && workletCtx === ctx) return workletReadyPromise;

    workletCtx = ctx;
    workletReadyPromise = (async () => {
      await ctx.audioWorklet.addModule(WORKLET_URL);
      const node = new AudioWorkletNode(ctx, 'lizi-pitch-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      pitchNode = node;
      return node;
    })().catch((err) => {
      workletReadyPromise = null;
      console.warn('[pitch-speed] AudioWorklet init failed:', err);
      return null;
    });
    return workletReadyPromise;
  }

  async function syncPitchAudio() {
    const B = getBeat();
    const needWorklet = state.mode === 'indep' && Math.abs(state.pitch) > 0.05;
    if (!needWorklet) {
      if (pitchNode) {
        try { pitchNode.port.postMessage({ type: 'set', semitones: 0 }); } catch { /* ignore */ }
      }
      if (B && typeof B.setPostNode === 'function') {
        B.setPostNode(null);
      }
      return;
    }
    const node = await ensurePitchWorklet();
    if (!node) return;
    // 异步完成后二次校验，避免用户期间已复位
    if (state.mode !== 'indep' || Math.abs(state.pitch) <= 0.05) {
      if (B && typeof B.setPostNode === 'function') B.setPostNode(null);
      return;
    }
    try { node.port.postMessage({ type: 'set', semitones: state.pitch }); } catch { /* ignore */ }
    if (B && typeof B.setPostNode === 'function') {
      B.setPostNode(node);
    }
  }

  function applyAllAudio() {
    applyDeckSpeed();
    syncPitchAudio();
    syncToolbarState();
    renderPopoverUI();
  }

  function bindPlayerAndBeat() {
    if (!playerBound) {
      const P = getPlayer();
      if (P && typeof P.on === 'function') {
        playerBound = true;
        const reapply = () => {
          applyDeckSpeed();
          if (state.mode === 'indep' && Math.abs(state.pitch) > 0.05) {
            if (pitchNode) { try { pitchNode.port.postMessage({ type: 'reset' }); } catch { /* ignore */ } }
            syncPitchAudio();
          }
        };
        P.on('trackchange', reapply);
        P.on('source', () => applyDeckSpeed());
        P.on('play', reapply);
      }
    }
    const B = getBeat();
    if (B && typeof B.onGraph === 'function') {
      B.onGraph(() => {
        if (state.mode === 'indep' && Math.abs(state.pitch) > 0.05) syncPitchAudio();
      });
    }
  }

  /* ── 参数修改 API ────────────────────────────────────────────────────────── */
  function setMode(m) {
    const next = m === 'linked' ? 'linked' : 'indep';
    if (state.mode === next) return;
    state.mode = next;
    if (next === 'linked') {
      state.pitch = clamp(roundHalf(12 * Math.log2(state.speed)), PITCH_MIN, PITCH_MAX);
    }
    savePersisted();
    applyAllAudio();
  }

  function setSpeed(val) {
    const v = clamp(round2(Number(val) || 1), SPEED_MIN, SPEED_MAX);
    state.speed = v;
    if (state.mode === 'linked') {
      state.pitch = clamp(roundHalf(12 * Math.log2(v)), PITCH_MIN, PITCH_MAX);
    }
    savePersisted();
    applyAllAudio();
  }

  function setPitch(semi) {
    const p = clamp(roundHalf(Number(semi) || 0), PITCH_MIN, PITCH_MAX);
    state.pitch = p;
    if (state.mode === 'linked') {
      state.speed = clamp(round2(Math.pow(2, p / 12)), SPEED_MIN, SPEED_MAX);
    }
    savePersisted();
    applyAllAudio();
  }

  function applyQuickPreset(presetId) {
    if (presetId === 'reset') {
      state.mode = 'indep'; state.speed = 1.0; state.pitch = 0;
    } else if (presetId === 'slowed') {
      state.mode = 'linked'; state.speed = 0.85;
      state.pitch = clamp(roundHalf(12 * Math.log2(0.85)), PITCH_MIN, PITCH_MAX);
    } else if (presetId === 'nightcore') {
      state.mode = 'linked'; state.speed = 1.2;
      state.pitch = clamp(roundHalf(12 * Math.log2(1.2)), PITCH_MIN, PITCH_MAX);
    } else if (presetId === 'up1') {
      state.mode = 'indep'; state.speed = 1.0; state.pitch = 1;
    } else if (presetId === 'down2') {
      state.mode = 'indep'; state.speed = 1.0; state.pitch = -2;
    }
    savePersisted();
    applyAllAudio();
  }

  function reset() {
    applyQuickPreset('reset');
  }

  /* ── 悬浮播放条胶囊按钮（#imm-play-pitch） ──────────────────────────────── */
  function syncToolbarState() {
    if (!toolbarBtn) toolbarBtn = document.getElementById('imm-play-pitch');
    if (!toolbarBtn) return;
    const on = isActive();
    toolbarBtn.classList.toggle('is-active', on);
    toolbarBtn.title = on ? `变调与变速：${getSummary()}` : '变调与变速';
  }

  function injectCapsuleButton() {
    const pop = document.getElementById('imm-pop-play');
    const toolsRow = pop && pop.querySelector('.imm-play__tools');
    if (!toolsRow) return false;
    let btn = document.getElementById('imm-play-pitch');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'imm-play__ic';
      btn.id = 'imm-play-pitch';
      btn.setAttribute('aria-label', '变调与变速');
      btn.setAttribute('data-tool-label', '变调变速');
      btn.title = '变调与变速';
      btn.innerHTML =
        '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M5 17a7 7 0 1 1 14 0"/>' +
        '<path d="M12 17l3.2-5.2"/>' +
        '<circle cx="12" cy="17" r="1.4" fill="currentColor" stroke="none"/>' +
        '<path d="M8.5 7.2v-2M15.5 7.2v-2"/>' +
        '</svg>';
      const moreBtn = document.getElementById('imm-play-more');
      if (moreBtn && moreBtn.parentNode === toolsRow) toolsRow.insertBefore(btn, moreBtn);
      else toolsRow.appendChild(btn);
    }
    toolbarBtn = btn;
    if (!btn.dataset.pspdBound) {
      btn.dataset.pspdBound = '1';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPopover(btn);
      });
    }
    syncToolbarState();
    return true;
  }

  /* ── 快控浮层（.pspd-pop，供胶囊栏 & 右上角菜单共享） ────────────────────── */
  function positionPopover(anchor) {
    if (!popEl || popEl.hidden) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pw = popEl.offsetWidth || 352;
    const ph = popEl.offsetHeight || 390;
    if (anchor && anchor.getBoundingClientRect) {
      const r = anchor.getBoundingClientRect();
      let left = r.left + r.width / 2 - pw / 2;
      left = clamp(left, 12, vw - pw - 12);
      let top = r.top - ph - 12;
      if (top < 12) top = Math.min(vh - ph - 12, r.bottom + 12);
      popEl.style.left = `${Math.round(left)}px`;
      popEl.style.top = `${Math.round(Math.max(12, top))}px`;
    } else {
      popEl.style.left = `${Math.round((vw - pw) / 2)}px`;
      popEl.style.top = `${Math.round(Math.max(16, (vh - ph) / 2))}px`;
    }
  }

  function renderPopoverUI() {
    if (!popEl) return;
    const on = isActive();
    const badge = popEl.querySelector('#pspd-badge');
    if (badge) {
      badge.textContent = getSummary();
      badge.classList.toggle('is-on', on);
    }
    const resetBtn = popEl.querySelector('#pspd-reset');
    if (resetBtn) resetBtn.hidden = !on;

    popEl.querySelectorAll('[data-pspd-mode]').forEach((b) => {
      b.classList.toggle('is-on', b.dataset.pspdMode === state.mode);
    });

    const spdVal = popEl.querySelector('#pspd-spd-val');
    const spdRange = popEl.querySelector('#pspd-spd-range');
    if (spdVal) {
      spdVal.textContent = fmtSpeed(state.speed);
      spdVal.classList.toggle('is-changed', Math.abs(state.speed - 1.0) > 0.005);
    }
    if (spdRange) spdRange.value = String(state.speed);
    popEl.querySelectorAll('[data-pspd-spd]').forEach((b) => {
      b.classList.toggle('is-on', Math.abs(Number(b.dataset.pspdSpd) - state.speed) < 0.02);
    });

    const pitVal = popEl.querySelector('#pspd-pit-val');
    const pitRange = popEl.querySelector('#pspd-pit-range');
    if (pitVal) {
      pitVal.textContent = fmtPitch(state.pitch);
      pitVal.classList.toggle('is-changed', Math.abs(state.pitch) > 0.05);
    }
    if (pitRange) pitRange.value = String(state.pitch);
    popEl.querySelectorAll('[data-pspd-pit]').forEach((b) => {
      b.classList.toggle('is-on', Math.abs(Number(b.dataset.pspdPit) - state.pitch) < 0.05);
    });

    const hint = popEl.querySelector('#pspd-hint');
    if (hint) {
      hint.textContent = state.mode === 'linked'
        ? '黑胶联动：变速同步变调（原生重采样，适合 Slowed / Nightcore），双击滑块可单重置。'
        : '独立模式：调速不变调，升降半音不变速（0 半音时零延迟真直通），双击滑块可单重置。';
    }

    // 快捷预设高亮
    popEl.querySelectorAll('[data-pspd-pre]').forEach((b) => {
      const id = b.dataset.pspdPre;
      let match = false;
      if (id === 'reset') match = !on;
      else if (id === 'slowed') match = state.mode === 'linked' && Math.abs(state.speed - 0.85) < 0.02;
      else if (id === 'nightcore') match = state.mode === 'linked' && Math.abs(state.speed - 1.2) < 0.02;
      else if (id === 'up1') match = state.mode === 'indep' && Math.abs(state.speed - 1) < 0.02 && Math.abs(state.pitch - 1) < 0.05;
      else if (id === 'down2') match = state.mode === 'indep' && Math.abs(state.speed - 1) < 0.02 && Math.abs(state.pitch + 2) < 0.05;
      b.classList.toggle('is-on', match);
    });
  }

  function ensurePopover() {
    if (popEl) return popEl;
    popEl = document.createElement('section');
    popEl.className = 'pspd-pop';
    popEl.id = 'pspd-popover';
    popEl.setAttribute('role', 'dialog');
    popEl.setAttribute('aria-label', '变调与变速');
    popEl.hidden = true;
    popEl.innerHTML = `
      <div class="pspd-pop__head">
        <div class="pspd-pop__head-l">
          <span class="pspd-pop__title">变调与变速</span>
          <span class="pspd-pop__badge" id="pspd-badge">1.0× 原调</span>
        </div>
        <div class="pspd-pop__head-r">
          <button type="button" class="pspd-pop__reset" id="pspd-reset" hidden>重置</button>
          <button type="button" class="pspd-pop__x" id="pspd-close" aria-label="关闭面板">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>

      <div class="pspd-modes" role="tablist">
        <button type="button" class="pspd-mode is-on" data-pspd-mode="indep">独立变调变速</button>
        <button type="button" class="pspd-mode" data-pspd-mode="linked">黑胶联动</button>
      </div>

      <div class="pspd-sec">
        <div class="pspd-sec__top">
          <span class="pspd-sec__lbl">播放音速</span>
          <div class="pspd-sec__ctrl">
            <button type="button" class="pspd-step" id="pspd-spd-dec" title="-0.05×">−</button>
            <span class="pspd-val" id="pspd-spd-val">1.0×</span>
            <button type="button" class="pspd-step" id="pspd-spd-inc" title="+0.05×">+</button>
          </div>
        </div>
        <div class="pspd-slider-wrap">
          <input type="range" class="pspd-range" id="pspd-spd-range" min="${SPEED_MIN}" max="${SPEED_MAX}" step="0.05" value="1" title="双击滑块恢复 1.0×">
        </div>
        <div class="pspd-chips">
          <button type="button" class="pspd-chip" data-pspd-spd="0.75">0.75×</button>
          <button type="button" class="pspd-chip" data-pspd-spd="0.85">0.85×</button>
          <button type="button" class="pspd-chip" data-pspd-spd="1">1.0×</button>
          <button type="button" class="pspd-chip" data-pspd-spd="1.25">1.25×</button>
          <button type="button" class="pspd-chip" data-pspd-spd="1.5">1.5×</button>
        </div>
      </div>

      <div class="pspd-sec">
        <div class="pspd-sec__top">
          <span class="pspd-sec__lbl">歌曲音调</span>
          <div class="pspd-sec__ctrl">
            <button type="button" class="pspd-step" id="pspd-pit-dec" title="降 1 半音">−</button>
            <span class="pspd-val" id="pspd-pit-val">原调 0</span>
            <button type="button" class="pspd-step" id="pspd-pit-inc" title="升 1 半音">+</button>
          </div>
        </div>
        <div class="pspd-slider-wrap">
          <input type="range" class="pspd-range" id="pspd-pit-range" min="${PITCH_MIN}" max="${PITCH_MAX}" step="0.5" value="0" title="双击滑块恢复原调">
        </div>
        <div class="pspd-chips">
          <button type="button" class="pspd-chip" data-pspd-pit="-4">-4</button>
          <button type="button" class="pspd-chip" data-pspd-pit="-2">-2</button>
          <button type="button" class="pspd-chip" data-pspd-pit="0">原调</button>
          <button type="button" class="pspd-chip" data-pspd-pit="2">+2</button>
          <button type="button" class="pspd-chip" data-pspd-pit="4">+4</button>
        </div>
      </div>

      <div class="pspd-presets">
        <button type="button" class="pspd-preset" data-pspd-pre="reset">原速原调</button>
        <button type="button" class="pspd-preset" data-pspd-pre="slowed">Slowed 0.85×</button>
        <button type="button" class="pspd-preset" data-pspd-pre="nightcore">Nightcore 1.2×</button>
        <button type="button" class="pspd-preset" data-pspd-pre="up1">微升 +1</button>
        <button type="button" class="pspd-preset" data-pspd-pre="down2">降一调 -2</button>
      </div>

      <div class="pspd-hint" id="pspd-hint"></div>
    `;
    document.body.appendChild(popEl);

    popEl.querySelector('#pspd-close').addEventListener('click', closePopover);
    popEl.querySelector('#pspd-reset').addEventListener('click', reset);
    popEl.querySelectorAll('[data-pspd-mode]').forEach((b) => {
      b.addEventListener('click', () => setMode(b.dataset.pspdMode));
    });

    const spdRange = popEl.querySelector('#pspd-spd-range');
    spdRange.addEventListener('input', () => setSpeed(spdRange.value));
    spdRange.addEventListener('dblclick', () => setSpeed(1.0));
    popEl.querySelector('#pspd-spd-dec').addEventListener('click', () => setSpeed(state.speed - 0.05));
    popEl.querySelector('#pspd-spd-inc').addEventListener('click', () => setSpeed(state.speed + 0.05));
    popEl.querySelectorAll('[data-pspd-spd]').forEach((b) => {
      b.addEventListener('click', () => setSpeed(b.dataset.pspdSpd));
    });

    const pitRange = popEl.querySelector('#pspd-pit-range');
    pitRange.addEventListener('input', () => setPitch(pitRange.value));
    pitRange.addEventListener('dblclick', () => setPitch(0));
    popEl.querySelector('#pspd-pit-dec').addEventListener('click', () => setPitch(state.pitch - 1));
    popEl.querySelector('#pspd-pit-inc').addEventListener('click', () => setPitch(state.pitch + 1));
    popEl.querySelectorAll('[data-pspd-pit]').forEach((b) => {
      b.addEventListener('click', () => setPitch(b.dataset.pspdPit));
    });

    popEl.querySelectorAll('[data-pspd-pre]').forEach((b) => {
      b.addEventListener('click', () => applyQuickPreset(b.dataset.pspdPre));
    });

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

    return popEl;
  }

  function closePopover() {
    if (!popEl || popEl.hidden) return;
    popEl.hidden = true;
    popAnchor = null;
  }

  function openPopover(anchor) {
    ensurePopover();
    if (!popEl.hidden && popAnchor === anchor) {
      closePopover();
      return;
    }
    bindPlayerAndBeat();
    popAnchor = anchor || null;
    popEl.hidden = false;
    renderPopoverUI();
    positionPopover(popAnchor);
  }

  function boot() {
    loadPersisted();
    injectCapsuleButton();
    bindPlayerAndBeat();
    // 播放器稍晚初始化时再挂一次钩子并同步已保存的倍速/音调
    setTimeout(() => {
      injectCapsuleButton();
      bindPlayerAndBeat();
      if (isActive()) applyAllAudio();
    }, 650);
  }

  window.LIZI_PITCH_SPEED = {
    openPopover,
    closePopover,
    reset,
    setSpeed,
    setPitch,
    setMode,
    isActive,
    getSummary,
    getState: () => ({ ...state }),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
