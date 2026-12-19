/**
 * eq-ui.js —— 音质与均衡器面板（沿用 LIZI 原版浅色极简 UI 语言）
 *
 * 两个入口共用同一个 DOM 根节点：整页（#view-audio 里的 #eq-host-page）
 * 和播放页半页抽屉（#eq-sheet 里的 #eq-host-sheet）。切换入口时把根节点
 * 搬进另一个宿主，滑杆位置、画布状态、选中节点全都不丢。
 */
const EqUI = (() => {
  const CSS_HREF = (document.currentScript && document.currentScript.src)
    ? new URL('./eq.css', document.currentScript.src).href
    : '/audio/eq.css';

  (function injectCss() {
    if (document.querySelector('link[data-eq-css]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = CSS_HREF;
    l.dataset.eqCss = '1';
    document.head.appendChild(l);
  })();

  const $ = (sel, root = document) => root.querySelector(sel);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const fmtHz = (f) => (f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2).replace(/\.?0+$/, '') + 'k' : Math.round(f));
  const fmtDb = (d) => (Math.abs(d) < 0.05 ? '0.0' : (d > 0 ? '+' : '') + d.toFixed(1));

  let root = null, sheet = null, sheetOpen = false;
  let mode = 'simple';
  let activePlatform = 'netease';
  let selected = 3;
  let hovered = -1;
  let drag = null;
  let curveCache = null, curveDirty = true;
  let labelBox = null;
  let dirtyQuality = false;

  /* 简洁的一句话平台提示：不再堆整张支持表 */
  const QUALITY_NOTES = {
    netease: '高档位无权限时自动降级为可播整曲，不再掉试听。',
    qq: '无损 / 高品无权限时自动回落至可播整曲；仅 VIP 专享曲为试听。',
    kugou: 'FLAC / 320 无权限时自动回落至可播整曲。',
    qishui: '按当前账号权限匹配最佳音质。',
    bodian: '高档位不可用时自动降级为可播整曲。',
    kuwo: '高档位不可用时自动降级至可用通道。',
  };

  /* ================================================================== *
   * 构建（只跑一次）
   * ================================================================== */
  function build() {
    const box = document.createElement('section');
    box.className = 'eqx';
    box.innerHTML = `
      <header class="eqx__head">
        <h2 class="eqx__title">音质与音效</h2>
      </header>

      <section class="eqx__sec eqx__sec--quality" aria-labelledby="eq-h-quality">
        <div class="eqx__row">
          <h3 class="eqx__h" id="eq-h-quality">音质</h3>
          <span class="eqx__actual" id="eq-actual">未播放</span>
          <button class="eqx__pillbtn" id="eq-reload" type="button">应用到当前曲</button>
        </div>
        <div class="eqx__plat-tabs" id="eq-plat" role="tablist" aria-label="平台"></div>
        <div class="eqx__chips" id="eq-quality" role="group" aria-label="音质档位"></div>
        <p class="eqx__note" id="eq-qnote"></p>
      </section>

      <section class="eqx__sec eqx__sec--eq" aria-labelledby="eq-h-eq">
        <div class="eqx__row eqx__row--eq">
          <div class="eqx__titlegrp">
            <h3 class="eqx__h" id="eq-h-eq">均衡器</h3>
            <span class="eqx__state" id="eq-on-txt">开</span>
          </div>
          <div class="eqx__ctl">
            <button class="eqx__pillbtn" id="eq-reset" type="button">重置</button>
            <button class="eqx__pillbtn eqx__pillbtn--mode" id="eq-mode" type="button" aria-pressed="false">曲线</button>
            <button class="eqx__sw" id="eq-on" type="button" role="switch" aria-checked="true" aria-label="均衡器开关"><i></i></button>
          </div>
        </div>

        <div class="eq-simple" id="eq-simple">
          <div class="eqx__presets" id="eq-presets" role="group" aria-label="音效预设"></div>
          <div class="eq-mini-wrap">
            <canvas id="eq-mini-canvas" aria-hidden="true"></canvas>
          </div>
          <div class="eqbands-wrap">
            <div class="eqbands__scale" aria-hidden="true">
              <span>+12</span><span>0</span><span>−12</span>
            </div>
            <div class="eqbands" id="eq-bands"></div>
          </div>
          <div class="eq-simple__foot">
            <label class="eqw">
              <span class="eqw__lab">声场宽度</span>
              <input class="eqw__input" id="eq-width" type="range" min="50" max="200" step="2" value="100">
              <span class="eqw__val" id="eq-width-val">1.00</span>
            </label>
            <span class="eqx__preamp" id="eq-preamp">自动防破音 0.0 dB</span>
            <span class="eqx__haas" id="eq-haas" hidden></span>
          </div>
        </div>

        <div class="eq-adv" id="eq-adv" hidden>
          <div class="eq-adv__bar">
            <button class="eqx__pillbtn" id="eq-adv-reset" type="button">全部重置</button>
            <button class="eqx__pillbtn" id="eq-ab" type="button">A/B 对比</button>
            <span class="eq-adv__sp"></span>
            <span class="eq-adv__sel" id="eq-sel">—</span>
          </div>
          <div class="eq-canvas-wrap" id="eq-canvas-wrap">
            <canvas id="eq-canvas" tabindex="0" aria-label="均衡曲线编辑器：拖动节点改频率与增益，滚轮改 Q，双击旁通，右键切类型"></canvas>
          </div>
          <p class="eq-adv__hint">拖动调频段 · 滚轮或 Shift+拖调宽窄(Q) · 双击开关单点 · 右键切滤波类型</p>
        </div>
      </section>`;

    /* 7 段竖向柔和推子 */
    const bands = $('#eq-bands', box);
    bands.innerHTML = EqEngine.BANDS.map((f, i) => `
      <div class="eqband" data-band="${i}">
        <span class="eqband__db" data-db="${i}">0.0</span>
        <div class="eqband__track" data-track="${i}" role="slider" tabindex="0"
             aria-label="${f >= 1000 ? f / 1000 + ' kHz' : f + ' Hz'}"
             aria-valuemin="-12" aria-valuemax="12" aria-valuenow="0">
          <i class="eqband__rail" aria-hidden="true"></i>
          <i class="eqband__zero" aria-hidden="true"></i>
          <i class="eqband__fill" aria-hidden="true"></i>
          <i class="eqband__thumb" aria-hidden="true"></i>
        </div>
        <span class="eqband__hz">${fmtHz(f)}</span>
      </div>`).join('');

    /* 预设胶囊条：一点即切，无需展开二级菜单 */
    const presetsEl = $('#eq-presets', box);
    presetsEl.innerHTML = EqEngine.PRESETS.map((p) =>
      `<button type="button" data-preset="${p.id}" aria-pressed="false">${p.name}</button>`
    ).join('') + '<button type="button" data-preset="custom" aria-pressed="false" hidden>自定义</button>';

    /* 平台胶囊 */
    $('#eq-plat', box).innerHTML = Object.keys(EqEngine.PLATFORM_QUALITIES).map((src) => `
      <button type="button" role="tab" data-plat="${src}" aria-selected="false">${EqEngine.platformLabel(src)}</button>`).join('');

    // 触屏缺少右键、滚轮和 Shift，复用同一组节点操作。
    const touch = document.createElement('div');
    touch.className = 'eq-touch-tools';
    touch.innerHTML = `
      <button type="button" data-action="type">切换类型</button>
      <button type="button" data-action="bypass" aria-pressed="false">旁通</button>
      <button type="button" data-action="less" aria-label="减小 Q 值">Q −</button>
      <button type="button" data-action="more" aria-label="增大 Q 值">Q ＋</button>`;
    touch.addEventListener('click', e => {
      const action = e.target.dataset.action;
      const node = EqEngine.state.advanced.nodes[selected];
      const eqEnhanced = window.__liziCaps ? window.__liziCaps.eqEnhanced() : document.body.dataset.liziUi === 'next';
      if (!node || !action || !eqEnhanced) return;
      if (action === 'type') EqEngine.cycleType(selected);
      else if (action === 'bypass') EqEngine.setNode(selected, { bypass: !node.bypass });
      else {
        const q = clamp(node.q * (action === 'less' ? 1 / 1.15 : 1.15), .1, 24);
        EqEngine.setNode(selected, { q: Math.round(q * 100) / 100 });
      }
      syncAdv();
    });
    $('#eq-canvas-wrap', box).after(touch);
    root = box;
    renderChips();
    wire();
    syncAll();
    resizeCanvas();
    requestAnimationFrame(loop);
    return box;
  }

  /* ================================================================== *
   * 事件接线
   * ================================================================== */
  function wire() {
    $('#eq-on', root).addEventListener('click', () => {
      EqEngine.setEnabled(!EqEngine.state.on);
      syncAll();
    });

    $('#eq-presets', root).addEventListener('click', (e) => {
      const b = e.target.closest('button[data-preset]');
      if (!b) return;
      const v = b.dataset.preset;
      if (v === 'custom') return;
      EqEngine.setPreset(v);
      syncAll();
    });

    $('#eq-reset', root).addEventListener('click', () => {
      if (mode === 'advanced') {
        EqEngine.resetAdvanced();
      } else {
        EqEngine.resetSimple();
      }
      curveDirty = true;
      syncAll();
    });

    $('#eq-mode', root).addEventListener('click', () => {
      mode = mode === 'simple' ? 'advanced' : 'simple';
      EqEngine.setMode(mode);
      syncAll();
      if (mode === 'advanced') {
        resizeCanvas();
        curveDirty = true;
        $('#eq-canvas', root).focus({ preventScroll: true });
      } else {
        resizeMiniCanvas();
        drawMiniCurve();
      }
    });

    /* 7 段竖滑杆：0.1 dB 顺滑连续精度 + 靠近 0 dB 柔和磁吸 */
    root.querySelectorAll('[data-track]').forEach((track) => {
      const i = Number(track.dataset.track);
      const valueAt = (clientY) => {
        const r = track.getBoundingClientRect();
        const ratio = clamp((r.bottom - clientY) / Math.max(1, r.height), 0, 1);
        let db = Math.round((ratio * 24 - 12) * 10) / 10;
        if (Math.abs(db) <= 0.35) db = 0;       // 零位柔和磁吸，回平不费劲
        return clamp(db, -12, 12);
      };
      track.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        track.setPointerCapture(e.pointerId);
        track.classList.add('is-drag');
        EqEngine.setBandGain(i, valueAt(e.clientY));
        syncBands();
        syncPresets();
        syncSimpleMeta();
        drawMiniCurve();
        const move = (ev) => {
          EqEngine.setBandGain(i, valueAt(ev.clientY));
          syncBands();
          syncSimpleMeta();
          drawMiniCurve();
        };
        const up = () => {
          track.classList.remove('is-drag');
          track.removeEventListener('pointermove', move);
          track.removeEventListener('pointerup', up);
          track.removeEventListener('pointercancel', up);
        };
        track.addEventListener('pointermove', move);
        track.addEventListener('pointerup', up);
        track.addEventListener('pointercancel', up);
      });
      track.addEventListener('keydown', (e) => {
        const cur = EqEngine.state.simple.gains[i];
        const step = e.shiftKey ? 2 : 0.5;
        let v = null;
        if (e.key === 'ArrowUp') v = cur + step;
        else if (e.key === 'ArrowDown') v = cur - step;
        else if (e.key === 'Home') v = 0;
        if (v === null) return;
        e.preventDefault();
        EqEngine.setBandGain(i, v);
        syncBands();
        syncPresets();
        syncSimpleMeta();
        drawMiniCurve();
      });
      track.addEventListener('dblclick', () => {
        EqEngine.setBandGain(i, 0);
        syncBands();
        syncPresets();
        syncSimpleMeta();
        drawMiniCurve();
      });
    });

    /* 声场宽度 */
    $('#eq-width', root).addEventListener('input', (e) => {
      EqEngine.setWidth(Number(e.target.value) / 100);
      syncSimpleMeta();
      curveDirty = true;
    });

    /* 平台 tab */
    $('#eq-plat', root).addEventListener('click', (e) => {
      const b = e.target.closest('[data-plat]');
      if (!b || b.dataset.plat === activePlatform) return;
      activePlatform = b.dataset.plat;
      renderChips();
      syncQuality();
    });

    /* 音质档位点击：保存后若恰好是当前正在播的平台，亮起「应用到当前曲」提示 */
    $('#eq-quality', root).addEventListener('click', (e) => {
      const b = e.target.closest('[data-q]');
      if (!b) return;
      const prev = EqEngine.qualityFor(activePlatform);
      EqEngine.setQualityFor(activePlatform, b.dataset.q);
      const tr = currentTrack();
      const curSrc = tr ? (tr.source || 'netease') : null;
      if (curSrc === activePlatform && prev !== b.dataset.q) dirtyQuality = true;
      syncQuality();
    });

    /* 应用到当前曲：使用 reloadCurrent() 保留播放进度无缝换流 */
    $('#eq-reload', root).addEventListener('click', async () => {
      const tr = currentTrack();
      if (!tr) return;
      const b = $('#eq-reload', root);
      b.disabled = true;
      b.textContent = '切换中…';
      try {
        if (typeof Player !== 'undefined') {
          if (typeof Player.reloadCurrent === 'function') await Player.reloadCurrent();
          else await Player.playAt(Player.state.index);
        }
      } catch { /* ignore */ }
      dirtyQuality = false;
      await refreshActual(true);
      b.disabled = false;
      b.textContent = '应用到当前曲';
      b.classList.remove('is-accent');
    });

    /* 高级画布 */
    const cv = $('#eq-canvas', root);
    cv.addEventListener('pointerdown', onCanvasDown);
    cv.addEventListener('pointermove', onCanvasMove);
    cv.addEventListener('pointerup', onCanvasUp);
    cv.addEventListener('pointercancel', onCanvasUp);
    cv.addEventListener('pointerleave', () => { hovered = -1; });
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('dblclick', (e) => {
      const i = hitTest(e.offsetX, e.offsetY);
      if (i < 0) return;
      selected = i;
      EqEngine.setNode(i, { bypass: !EqEngine.state.advanced.nodes[i].bypass });
      curveDirty = true; syncAdv();
    });
    cv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const i = hitTest(e.offsetX, e.offsetY);
      if (i < 0) return;
      selected = i;
      EqEngine.cycleType(i);
      curveDirty = true; syncAdv();
    });
    cv.addEventListener('keydown', (e) => {
      const n = EqEngine.state.advanced.nodes[selected];
      if (!n) return;
      const fast = e.shiftKey;
      const k = e.key;
      let done = true;
      if (k === 'ArrowLeft') EqEngine.setNode(selected, { freq: n.freq / (fast ? 1.12 : 1.01) });
      else if (k === 'ArrowRight') EqEngine.setNode(selected, { freq: n.freq * (fast ? 1.12 : 1.01) });
      else if (k === 'ArrowUp') EqEngine.setNode(selected, { gain: n.gain + (fast ? 1 : 0.1) });
      else if (k === 'ArrowDown') EqEngine.setNode(selected, { gain: n.gain - (fast ? 1 : 0.1) });
      else if (k === 'Enter' || k === ' ') EqEngine.setNode(selected, { bypass: !n.bypass });
      else if (k === 'Delete' || k === 'Backspace') EqEngine.setNode(selected, { gain: 0 });
      else done = false;
      if (!done) return;
      e.preventDefault();
      curveDirty = true; syncAdv();
    });
    $('#eq-adv-reset', root).addEventListener('click', () => {
      EqEngine.resetAdvanced(); curveDirty = true; syncAdv();
    });
    $('#eq-ab', root).addEventListener('click', () => {
      EqEngine.toggleAB(); curveDirty = true; syncAdv();
    });

    if (typeof Player !== 'undefined' && Player.on) {
      Player.on('trackchange', () => { dirtyQuality = false; refreshActual(false); });
      Player.on('source', () => { dirtyQuality = false; refreshActual(false); });
    }
    EqEngine.on('change', () => { curveDirty = true; if (root && mode === 'simple') drawMiniCurve(); });
    EqEngine.on('quality', () => { if (root) syncQuality(); });
    EqEngine.on('actual', () => { if (root) paintActualFromEngine(); });
  }

  const hitTest = (x, y) => {
    let best = -1, bestD = 18 * 18;
    const g = geom();
    EqEngine.state.advanced.nodes.forEach((n, i) => {
      const nx = xOf(n.freq, g), ny = yOf(n.bypass ? 0 : n.gain, g);
      const d = (nx - x) * (nx - x) + (ny - y) * (ny - y);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  };

  function onCanvasDown(e) {
    const i = hitTest(e.offsetX, e.offsetY);
    if (i < 0) return;
    selected = i;
    const n = EqEngine.state.advanced.nodes[i];
    drag = { i, q0: n.q, y0: e.offsetY, shift: e.shiftKey };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus({ preventScroll: true });
    curveDirty = true; syncAdv();
  }

  function onCanvasMove(e) {
    const g = geom();
    if (!drag) {
      const h = hitTest(e.offsetX, e.offsetY);
      if (h !== hovered) hovered = h;
      return;
    }
    const n = EqEngine.state.advanced.nodes[drag.i];
    if (e.shiftKey || drag.shift) {
      const q = clamp(drag.q0 * Math.exp((drag.y0 - e.offsetY) * 0.012), 0.1, 24);
      EqEngine.setNode(drag.i, { q: Math.round(q * 100) / 100 });
    } else {
      const f = clamp(fOf(e.offsetX, g), 20, 20000);
      let db = clamp(dbOf(e.offsetY, g), -24, 24);
      if (Math.abs(db) <= 0.4) db = 0;
      if (n.bypass) EqEngine.setNode(drag.i, { bypass: false });
      EqEngine.setNode(drag.i, { freq: Math.round(f * 10) / 10, gain: Math.round(db * 10) / 10 });
    }
    curveDirty = true; syncAdv(true);
  }

  function onCanvasUp() {
    if (!drag) return;
    drag = null;
    curveDirty = true;
  }

  function onWheel(e) {
    const i = hovered >= 0 ? hovered : selected;
    if (i < 0) return;
    e.preventDefault();
    const n = EqEngine.state.advanced.nodes[i];
    const q = clamp(n.q * Math.exp(-e.deltaY * 0.002), 0.1, 24);
    selected = i;
    EqEngine.setNode(i, { q: Math.round(q * 100) / 100 });
    curveDirty = true; syncAdv();
  }

  /* ================================================================== *
   * 同步 UI ← 引擎
   * ================================================================== */
  function syncAll() {
    const s = EqEngine.snapshot();
    mode = s.mode;
    $('#eq-on', root).setAttribute('aria-checked', String(s.on));
    $('#eq-on-txt', root).textContent = s.on ? '开' : '关';
    root.classList.toggle('is-off', !s.on);
    const modeBtn = $('#eq-mode', root);
    modeBtn.textContent = mode === 'advanced' ? '推子' : '曲线';
    modeBtn.setAttribute('aria-pressed', String(mode === 'advanced'));
    $('#eq-simple', root).hidden = mode !== 'simple';
    $('#eq-adv', root).hidden = mode !== 'advanced';
    syncPresets();
    syncBands();
    syncSimpleMeta();
    syncQuality();
    syncAdv();
    if (mode === 'advanced') {
      resizeCanvas();
      curveDirty = true;
    } else {
      resizeMiniCanvas();
      drawMiniCurve();
    }
  }

  function syncPresets() {
    if (!root) return;
    const cur = EqEngine.state.simple.preset;
    const wrap = $('#eq-presets', root);
    if (!wrap) return;
    wrap.querySelectorAll('button[data-preset]').forEach((b) => {
      const id = b.dataset.preset;
      if (id === 'custom') b.hidden = cur !== 'custom';
      const on = id === cur;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }

  function bandVar(i, gain) {
    const bands = $('#eq-bands', root);
    const el = bands && bands.querySelector(`.eqband[data-band="${i}"]`);
    if (!el) return;
    const clamped = clamp(gain, -12, 12);
    const v = (clamped + 12) / 24;
    /* 从 0 dB 中线（50%）向正 / 负延伸的填充条，修复旧版 --fill-b/--fill-h 未写入的问题 */
    const fillB = Math.min(0.5, v) * 100;
    const fillH = Math.abs(v - 0.5) * 100;
    el.style.setProperty('--v', v.toFixed(4));
    el.style.setProperty('--fill-b', fillB.toFixed(2) + '%');
    el.style.setProperty('--fill-h', fillH.toFixed(2) + '%');
    el.classList.toggle('is-boost', clamped > 0.05);
    el.classList.toggle('is-cut', clamped < -0.05);
    const dbEl = el.querySelector('.eqband__db');
    dbEl.textContent = fmtDb(clamped);
    const tr = el.querySelector('.eqband__track');
    tr.setAttribute('aria-valuenow', String(clamped));
    tr.setAttribute('aria-valuetext', fmtDb(clamped) + ' dB');
  }

  function syncBands() {
    const g = EqEngine.state.simple.gains;
    for (let i = 0; i < 7; i++) bandVar(i, g[i]);
  }

  function syncSimpleMeta() {
    const s = EqEngine.state;
    const wInput = $('#eq-width', root);
    if (wInput) wInput.value = String(Math.round(clamp(s.simple.width, 0.5, 2.0) * 100));
    const wVal = $('#eq-width-val', root);
    if (wVal) wVal.textContent = s.simple.width.toFixed(2);
    const pre = EqEngine.snapshot().preampDb;
    const preEl = $('#eq-preamp', root);
    if (preEl) preEl.textContent = Math.abs(pre) < 0.05 ? '自动防破音 0.0 dB' : `自动防破音 ${pre.toFixed(1)} dB`;
    const haas = $('#eq-haas', root);
    if (haas) {
      haas.hidden = !s.simple.haas;
      haas.textContent = s.simple.haas ? `空间延迟 ${s.simple.haas} ms` : '';
    }
  }

  function renderChips() {
    if (!root) return;
    const tiers = EqEngine.qualityTiers(activePlatform) || [];
    $('#eq-quality', root).innerHTML = tiers.map((q) => `
      <button type="button" data-q="${q.id}" aria-pressed="false">
        <b>${q.label}</b><em>${q.br}</em>${q.vip ? '<u>VIP</u>' : ''}
      </button>`).join('');
  }

  function syncQuality() {
    if (!root) return;
    const q = EqEngine.qualityFor(activePlatform);
    root.querySelectorAll('#eq-quality [data-q]').forEach((b) => {
      const on = b.dataset.q === q;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', String(on));
    });
    const tr = currentTrack();
    const curSrc = tr ? (tr.source || 'netease') : null;
    root.querySelectorAll('#eq-plat [data-plat]').forEach((b) => {
      const on = b.dataset.plat === activePlatform;
      b.classList.toggle('is-on', on);
      b.classList.toggle('is-playing', b.dataset.plat === curSrc);
      b.setAttribute('aria-selected', String(on));
    });
    $('#eq-qnote', root).textContent = QUALITY_NOTES[activePlatform] || '';
    const reloadBtn = $('#eq-reload', root);
    if (reloadBtn) {
      reloadBtn.hidden = !tr || curSrc === 'local' || curSrc === 'spotify';
      reloadBtn.classList.toggle('is-accent', !!dirtyQuality && curSrc === activePlatform);
    }
  }

  function syncAdv(light = false) {
    if (!root) return;
    const s = EqEngine.state;
    const n = s.advanced.nodes[selected];
    if (n) {
      $('.eq-touch-tools [data-action="bypass"]', root).setAttribute('aria-pressed', String(n.bypass));
      $('#eq-sel', root).textContent =
        `${EqEngine.TYPE_LABEL[n.type]} · ${fmtHz(n.freq)}Hz · ${fmtDb(n.bypass ? 0 : n.gain)}dB · Q ${n.q.toFixed(2)}`
        + (n.bypass ? ' · 旁通' : '');
    }
    $('#eq-ab', root).textContent = `A/B（${s.advanced.ab}）`;
    if (!light && mode === 'advanced') curveDirty = true;
  }

  /* ================================================================== *
   * 音质：真实返回（优先直接读播放时的 EqEngine.actual，不重复发请求）
   * ================================================================== */
  function currentTrack() {
    if (typeof Player === 'undefined' || !Player.state || !Player.state.queue) return null;
    return Player.state.queue[Player.state.index] || null;
  }

  function tierLabel(src, id) {
    const tiers = EqEngine.qualityTiers(src) || [];
    const hit = tiers.find((t) => t.id === id);
    return hit ? hit.label : (id || '');
  }

  function paintActualFromEngine() {
    if (!root) return false;
    const tr = currentTrack();
    const box = $('#eq-actual', root);
    if (!box) return false;
    if (!tr) { box.textContent = '未播放'; return true; }
    const src = tr.source || 'netease';
    if (src === 'local') { box.textContent = '本地原文件'; return true; }
    if (src === 'spotify') { box.textContent = 'Spotify · 仅元数据'; return true; }

    const act = EqEngine.actual;
    if (!act || (act.source && act.source !== src)) return false;

    if (!act.url) {
      box.innerHTML = act.fee === 1
        ? '<b class="is-warn">需会员</b>'
        : '<b class="is-warn">暂无可用直链</b>';
      return true;
    }
    if (act.trial) {
      box.innerHTML = '<b class="is-warn">试听片段</b>';
      return true;
    }

    const req = EqEngine.qualityFor(src);
    const got = act.level || req;
    const degraded = act.degraded || (got && req && got !== req && got !== 'web');
    const lbl = tierLabel(src, got) || got;
    const brTxt = act.br ? ` ${Math.round(act.br / 1000)}k` : '';
    const fmtTxt = act.type ? ` ${String(act.type).toUpperCase()}` : '';
    box.innerHTML = degraded
      ? `<b>${lbl}${brTxt}${fmtTxt}</b> · <b class="is-warn">已自动降级</b>`
      : `<b>${lbl}${brTxt}${fmtTxt}</b>`;
    return true;
  }

  let actualSeq = 0;
  async function refreshActual(forceFetch = false) {
    if (!root) return;
    const tr = currentTrack();
    const box = $('#eq-actual', root);
    const seq = ++actualSeq;
    syncQuality();
    if (!tr) { box.textContent = '未播放'; return; }
    const src = tr.source || 'netease';
    if (src === 'local') { box.textContent = '本地原文件'; return; }
    if (src === 'spotify') { box.textContent = 'Spotify · 仅元数据'; return; }

    /* 优先读播放链路已拿到的真实音质信息，避免切一首歌重复查两次接口 */
    if (!forceFetch && paintActualFromEngine()) return;

    if (src !== 'netease') {
      const q = EqEngine.qualityFor(src);
      const lbl = tierLabel(src, q) || q;
      box.innerHTML = `${EqEngine.platformLabel(src)} · <b>${lbl}</b>`;
      return;
    }

    box.textContent = '检测中…';
    let item = null;
    try {
      const d = await API.songUrl(tr.id);
      item = (d && d.data || [])[0] || null;
    } catch { item = null; }
    if (seq !== actualSeq || !root) return;
    if (!item) {
      box.textContent = '暂未获取到音质';
      return;
    }
    EqEngine.setActual({ ...item, source: 'netease' });
    paintActualFromEngine();
  }

  /* ================================================================== *
   * 简单模式顶部迷你实时响应曲线（柔和可视化，让 EQ 调节直观顺滑）
   * ================================================================== */
  function resizeMiniCanvas() {
    if (!root) return;
    const cv = $('#eq-mini-canvas', root);
    if (!cv || $('#eq-simple', root).hidden) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(180, cv.clientWidth || 320);
    const h = Math.max(48, cv.clientHeight || 58);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
  }

  // 播放页采用暗色，设置页与普通版保留浅色画布。
  function darkSheet() {
    const eqEnhanced = window.__liziCaps ? window.__liziCaps.eqEnhanced() : document.body.dataset.liziUi === 'next';
    return eqEnhanced && root?.classList.contains('is-sheet');
  }

  function drawMiniCurve() {
    if (!root) return;
    const cv = $('#eq-mini-canvas', root);
    if (!cv || $('#eq-simple', root).hidden) return;
    if (!cv.width || !cv.height) resizeMiniCanvas();
    const dpr = cv.width / Math.max(1, cv.clientWidth || 1);
    const w = cv.clientWidth || 320;
    const h = cv.clientHeight || 58;
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const padX = 10, padY = 8;
    const plotW = Math.max(2, w - padX * 2);
    const plotH = Math.max(2, h - padY * 2);
    const midY = padY + plotH / 2;

    /* 0dB 极淡基准线 */
    ctx.strokeStyle = (darkSheet() ? '#ffffff21' : 'rgba(28, 30, 38, 0.08)');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padX, Math.round(midY) + 0.5);
    ctx.lineTo(padX + plotW, Math.round(midY) + 0.5);
    ctx.stroke();

    const n = Math.max(32, Math.min(200, Math.round(plotW / 2)));
    const freqs = new Float32Array(n);
    const fMin = 28, fMax = 18000;
    const ratio = fMax / fMin;
    for (let i = 0; i < n; i++) freqs[i] = fMin * Math.pow(ratio, i / (n - 1));
    const db = EqEngine.state.on ? EqEngine.responseDb(freqs) : new Float32Array(n);

    /* 柔和半透明曲线面积填充 */
    ctx.beginPath();
    ctx.moveTo(padX, midY);
    for (let i = 0; i < n; i++) {
      const x = padX + (i / (n - 1)) * plotW;
      const y = padY + ((14 - clamp(db[i], -14, 14)) / 28) * plotH;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(padX + plotW, midY);
    ctx.closePath();
    ctx.fillStyle = EqEngine.state.on ? (darkSheet() ? '#aecfff22' : 'rgba(218, 66, 56, 0.09)') : 'rgba(28, 30, 38, 0.04)';
    ctx.fill();

    /* 曲线主描边 */
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = padX + (i / (n - 1)) * plotW;
      const y = padY + ((14 - clamp(db[i], -14, 14)) / 28) * plotH;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.strokeStyle = EqEngine.state.on ? (darkSheet() ? '#bbd5ff' : '#d94438') : 'rgba(28, 30, 38, 0.25)';
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  /* ================================================================== *
   * 高级画布：浅色纸墨风格（与原版 UI 统一）
   * ================================================================== */
  function geom() {
    const cv = root && $('#eq-canvas', root);
    const dpr = cv ? (cv.width / Math.max(1, cv.clientWidth)) : 1;
    const w = cv ? cv.clientWidth : 1, h = cv ? cv.clientHeight : 1;
    const pad = { l: 14, r: 36, t: 14, b: 24 };
    return {
      w, h, dpr,
      l: pad.l, t: pad.t,
      plotW: Math.max(1, w - pad.l - pad.r),
      plotH: Math.max(1, h - pad.t - pad.b),
      fMin: 20, fMax: 20000, dbMin: -24, dbMax: 24,
    };
  }
  const xOf = (f, g = geom()) => g.l + (Math.log10(clamp(f, g.fMin, g.fMax) / g.fMin) / Math.log10(g.fMax / g.fMin)) * g.plotW;
  const fOf = (x, g = geom()) => g.fMin * Math.pow(g.fMax / g.fMin, clamp((x - g.l) / g.plotW, 0, 1));
  const yOf = (db, g = geom()) => g.t + ((g.dbMax - clamp(db, g.dbMin, g.dbMax)) / (g.dbMax - g.dbMin)) * g.plotH;
  const dbOf = (y, g = geom()) => g.dbMax - ((clamp(y, g.t, g.t + g.plotH) - g.t) / g.plotH) * (g.dbMax - g.dbMin);

  function resizeCanvas() {
    if (!root) return;
    const cv = $('#eq-canvas', root);
    if (!cv || $('#eq-adv', root).hidden) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(240, cv.clientWidth), h = Math.max(140, cv.clientHeight);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    curveDirty = true;
  }

  let gridCanvas = null, gridKey = '';
  function drawGrid(ctx, g) {
    const key = `${g.w}x${g.h}x${g.dpr}-${darkSheet()}`;
    if (gridCanvas && gridKey === key) { ctx.drawImage(gridCanvas, 0, 0, g.w, g.h); return; }
    const off = document.createElement('canvas');
    off.width = Math.round(g.w * g.dpr);
    off.height = Math.round(g.h * g.dpr);
    const c = off.getContext('2d');
    c.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    c.fillStyle = (darkSheet() ? '#24272f' : '#fafafb');
    c.fillRect(0, 0, g.w, g.h);

    const majors = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    c.font = '9.5px "Geist Mono", ui-monospace, monospace';
    c.textBaseline = 'top';
    for (const f of majors) {
      const x = Math.round(xOf(f, g)) + 0.5;
      c.strokeStyle = f === 1000 ? (darkSheet() ? '#ffffff26' : 'rgba(28,30,38,.12)') : (darkSheet() ? '#ffffff0f' : 'rgba(28,30,38,.05)');
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(x, g.t); c.lineTo(x, g.t + g.plotH); c.stroke();
      c.fillStyle = (darkSheet() ? '#ffffff94' : 'rgba(28,30,38,.44)');
      if (f === 20) { c.textAlign = 'left'; c.fillText(fmtHz(f), g.l, g.t + g.plotH + 6); }
      else if (f === 20000) { c.textAlign = 'right'; c.fillText(fmtHz(f), g.l + g.plotW, g.t + g.plotH + 6); }
      else { c.textAlign = 'center'; c.fillText(fmtHz(f), x, g.t + g.plotH + 6); }
    }

    c.textAlign = 'left'; c.textBaseline = 'middle';
    for (const d of [-24, -12, 0, 12, 24]) {
      const y = Math.round(yOf(d, g)) + 0.5;
      c.strokeStyle = d === 0 ? (darkSheet() ? '#ffffff26' : 'rgba(28,30,38,.14)') : (darkSheet() ? '#ffffff0f' : 'rgba(28,30,38,.05)');
      c.beginPath(); c.moveTo(g.l, y); c.lineTo(g.l + g.plotW, y); c.stroke();
      c.fillStyle = (darkSheet() ? '#ffffff94' : 'rgba(28,30,38,.44)');
      c.fillText(d > 0 ? '+' + d : String(d).replace('-', '−'), g.l + g.plotW + 8, y);
    }
    gridCanvas = off; gridKey = key;
    ctx.drawImage(off, 0, 0, g.w, g.h);
  }

  function drawSpectrum(ctx, g) {
    if (typeof Beat === 'undefined' || !Beat.spectrum) return;
    const spec = Beat.spectrum;
    if (!spec || !spec.length) return;
    const sr = EqEngine.sampleRate || 44100;
    const binHz = sr / 2 / spec.length;
    const floor = -78;
    ctx.beginPath();
    ctx.moveTo(g.l, g.t + g.plotH);
    for (let x = 0; x <= g.plotW; x += 2) {
      const f = fOf(g.l + x, g);
      const b0 = Math.max(0, Math.floor(f / binHz)), b1 = Math.max(b0, Math.floor(f * 1.06 / binHz));
      let v = 0;
      for (let b = b0; b <= b1 && b < spec.length; b++) v = Math.max(v, spec[b]);
      const db = v > 0 ? Math.max(floor, 20 * Math.log10(v / 255)) : floor;
      const y = yOf(db, g);
      ctx.lineTo(g.l + x, clamp(y, g.t, g.t + g.plotH));
    }
    ctx.lineTo(g.l + g.plotW, g.t + g.plotH);
    ctx.closePath();
    ctx.fillStyle = (darkSheet() ? '#bbcfff25' : 'rgba(28,30,38,.045)');
    ctx.fill();
  }

  function drawCurve(ctx, g) {
    const n = Math.max(2, Math.round(g.plotW));
    const freqs = new Float32Array(n);
    for (let i = 0; i < n; i++) freqs[i] = fOf(g.l + i, g);
    const db = EqEngine.state.on ? EqEngine.responseDb(freqs) : new Float32Array(n);
    if (!curveCache || curveCache.length !== n) curveCache = new Float32Array(n);
    curveCache.set(db);

    const zeroY = yOf(0, g);
    ctx.beginPath();
    ctx.moveTo(g.l, zeroY);
    for (let i = 0; i < n; i++) ctx.lineTo(g.l + i, yOf(db[i], g));
    ctx.lineTo(g.l + n - 1, zeroY);
    ctx.closePath();
    ctx.fillStyle = EqEngine.state.on ? (darkSheet() ? '#aecfff22' : 'rgba(217, 68, 56, 0.08)') : 'rgba(28, 30, 38, 0.04)';
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = g.l + i, y = yOf(db[i], g);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.strokeStyle = EqEngine.state.on ? (darkSheet() ? '#bbd5ff' : '#d94438') : 'rgba(28,30,38,.28)';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.lineCap = 'butt';
  }

  function drawNodes(ctx, g) {
    const s = EqEngine.state;
    if (s.mode !== 'advanced') { labelBox = null; return; }
    const nodes = s.advanced.nodes;
    nodes.forEach((n, i) => {
      if (i === selected) return;
      const x = xOf(n.freq, g), y = yOf(n.bypass ? 0 : n.gain, g);
      ctx.beginPath();
      ctx.arc(x, y, i === hovered ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = (darkSheet() ? '#22252e' : '#ffffff');
      ctx.fill();
      ctx.strokeStyle = n.bypass ? (darkSheet() ? '#ffffff5f' : 'rgba(28,30,38,.26)') : (darkSheet() ? '#bbd5ff' : '#d94438');
      ctx.lineWidth = 1.6;
      ctx.stroke();
    });
    const n = nodes[selected];
    if (n) {
      const x = xOf(n.freq, g), y = yOf(n.bypass ? 0 : n.gain, g);
      ctx.beginPath();
      ctx.arc(x, y, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = n.bypass ? (darkSheet() ? '#22252e' : '#ffffff') : (darkSheet() ? '#bbd5ff' : '#d94438');
      ctx.fill();
      ctx.strokeStyle = n.bypass ? (darkSheet() ? '#ffffff8a' : 'rgba(28,30,38,.36)') : (darkSheet() ? '#22252e' : '#ffffff');
      ctx.lineWidth = 2;
      ctx.stroke();

      const label = `${fmtHz(n.freq)}  ${fmtDb(n.bypass ? 0 : n.gain)}dB  Q${n.q.toFixed(2)}`;
      ctx.font = '10px "Geist Mono", ui-monospace, monospace';
      const tw = ctx.measureText(label).width;
      let bx = x + 10, by = y - 26;
      if (bx + tw + 12 > g.l + g.plotW) bx = x - tw - 20;
      if (by < g.t + 2) by = y + 12;
      bx = clamp(bx, g.l, g.l + g.plotW - tw - 10);
      by = clamp(by, g.t + 1, g.t + g.plotH - 20);
      ctx.fillStyle = 'rgba(255,255,255,.95)';
      ctx.fillRect(bx - 4, by - 2, tw + 8, 17);
      ctx.strokeStyle = (darkSheet() ? '#ffffff26' : 'rgba(28,30,38,.12)');
      ctx.lineWidth = 1;
      ctx.strokeRect(bx - 3.5, by - 1.5, tw + 7, 16);
      ctx.fillStyle = n.bypass ? 'rgba(28,30,38,.42)' : '#1c1e26';
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(label, bx, by + 1);
      labelBox = { x: bx - 4, y: by - 2, w: tw + 8, h: 17 };
    } else labelBox = null;
  }

  function draw() {
    if (!root) return;
    const cv = $('#eq-canvas', root);
    if (!cv || $('#eq-adv', root).hidden) return;
    if (!cv.width || !cv.height) resizeCanvas();
    const g = geom();
    const ctx = cv.getContext('2d');
    ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
    drawGrid(ctx, g);
    drawSpectrum(ctx, g);
    drawCurve(ctx, g);
    drawNodes(ctx, g);
  }

  function loop() {
    requestAnimationFrame(loop);
    if (!root || !root.isConnected) return;
    if (root.offsetParent === null) return;
    if ($('#eq-adv', root).hidden) return;
    draw();
  }

  /* ================================================================== *
   * 宿主：整页 / 半页抽屉
   * ================================================================== */
  function mount(target) {
    const tr = currentTrack();
    const src = tr ? (tr.source || 'netease') : 'netease';
    activePlatform = EqEngine.qualityTiers(src) ? src : 'netease';
    dirtyQuality = false;
    if (!root) build();
    renderChips();
    if (target && root.parentElement !== target) target.appendChild(root);
    resizeCanvas();
    curveDirty = true;
    syncAll();
    refreshActual(false);
    requestAnimationFrame(() => {
      if (mode === 'advanced') { resizeCanvas(); draw(); }
      else { resizeMiniCanvas(); drawMiniCurve(); }
    });
  }

  function openPage() {
    const host = document.getElementById('eq-host-page');
    if (!host) return;
    closeSheet(true);
    mount(host);
    root.classList.add('is-page');
    root.classList.remove('is-sheet');
  }

  function openSheet() {
    const host = buildSheet();
    const h = document.getElementById('eq-host-sheet');
    if (!h) return;
    sheet.hidden = false;
    const eqEnhanced = window.__liziCaps ? window.__liziCaps.eqEnhanced() : document.body.dataset.liziUi === 'next';
    if (eqEnhanced) h.scrollTop = 0;
    sheet.classList.add('is-open');
    sheetOpen = true;
    document.body.classList.add('is-eqsheet');
    mount(h);
    root.classList.add('is-sheet');
    root.classList.remove('is-page');
    requestAnimationFrame(() => {
      if (mode === 'advanced') {
        resizeCanvas();
        draw();
        const cv = $('#eq-canvas', root);
        if (cv) cv.focus({ preventScroll: true });
      } else {
        resizeMiniCanvas();
        drawMiniCurve();
      }
    });
    host.focus && host.focus({ preventScroll: true });
  }

  function buildSheet() {
    if (sheet) return sheet;
    sheet = document.createElement('div');
    sheet.className = 'eqsheet';
    sheet.id = 'eq-sheet';
    sheet.hidden = true;
    sheet.innerHTML = `
      <div class="eqsheet__scrim" data-eq-close></div>
      <section class="eqsheet__panel" role="dialog" aria-modal="true" aria-label="音质与音效">
        <header class="eqsheet__bar">
          <span class="eqsheet__grip" id="eq-grip" aria-hidden="true"></span>
          <h2 class="eqsheet__t">音质与音效</h2>
          <button class="eqsheet__x" id="eq-sheet-x" type="button" aria-label="关闭音效面板">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/></svg>
          </button>
        </header>
        <div class="eqsheet__host" id="eq-host-sheet"></div>
      </section>`;
    document.body.appendChild(sheet);

    sheet.querySelector('[data-eq-close]').addEventListener('click', () => closeSheet());
    $('#eq-sheet-x').addEventListener('click', () => closeSheet());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && sheetOpen) { e.stopPropagation(); closeSheet(); }
    });
    const panel = sheet.querySelector('.eqsheet__panel');
    const grip = $('#eq-grip');
    let d = null;
    const down = (e) => {
      d = { y0: e.clientY, dy: 0, t0: performance.now() };
      panel.style.transition = 'none';
      grip.setPointerCapture(e.pointerId);
    };
    const move = (e) => {
      if (!d) return;
      d.dy = Math.max(0, e.clientY - d.y0);
      panel.style.transform = `translateY(${d.dy}px)`;
    };
    const up = () => {
      if (!d) return;
      const v = d.dy / Math.max(1, performance.now() - d.t0);
      panel.style.transition = '';
      panel.style.transform = '';
      if (d.dy > 110 || v > 0.9) closeSheet();
      d = null;
    };
    grip.addEventListener('pointerdown', down);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
    return sheet;
  }

  function closeSheet(silent = false) {
    if (!sheet || !sheetOpen) { if (sheet) { sheet.hidden = true; sheet.classList.remove('is-open'); } return; }
    sheetOpen = false;
    sheet.classList.remove('is-open');
    document.body.classList.remove('is-eqsheet');
    const panel = sheet.querySelector('.eqsheet__panel');
    if (panel) { panel.style.transform = ''; panel.style.transition = ''; }
    const hide = () => { if (!sheetOpen && sheet) sheet.hidden = true; };
    if (silent) hide(); else setTimeout(hide, 280);
  }

  document.addEventListener('lizi:stage-edition', () => {
    if (root) requestAnimationFrame(syncAll);
  });
  window.addEventListener('resize', () => {
    resizeCanvas();
    resizeMiniCanvas();
    curveDirty = true;
    if (root && mode === 'simple') drawMiniCurve();
  });

  return {
    build, openPage, openSheet, closeSheet, mount,
    get isSheetOpen() { return sheetOpen; },
    get root() { return root; },
    debug: {
      geom: () => { const g = geom(); return { ...g, mode }; },
      xOf, yOf, fOf, dbOf,
      nodeXY: (i) => {
        const n = EqEngine.state.advanced.nodes[i];
        const g = geom();
        return { x: xOf(n.freq, g), y: yOf(n.bypass ? 0 : n.gain, g), dpr: g.dpr };
      },
      labelBox: () => labelBox,
      curve: () => curveCache && Array.from(curveCache),
      refreshActual,
    },
  };
})();
