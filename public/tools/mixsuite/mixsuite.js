/* ==========================================================================
   public/tools/mixsuite/mixsuite.js —— LIZI 套（LIZI Mix Suite）二次混音台
   --------------------------------------------------------------------------
   完整 12 插件全家桶：
     - 一期 8 件套：LIZI EQ / Comp / Smooth / Color / Space / Echo / Wide / Limit
     - 二期 4 件套：LIZI De-Verb / Tune / Vinyl / Transient
   核心能力：
     1. MDX-Net GPU 分轨 + AI 换声结果直连（人声源一键切换「原唱 / AI 换声」）
     2. 自动 BPM & 调性检测（复用 desktop/remix.js + remix-dsp.js）驱动 Echo 与 Tune
     3. 三轨 AudioWorklet（Vocal / Inst / Master + Send A/B + 等响度 A/B）
     4. 插件链拖拽排序（含跨轨拖拽）+ JSON 机架预设导入/导出 + 离线满速 WAV 导出
   ========================================================================== */
window.LIZI_MIXSUITE = (() => {
  'use strict';

  const SAMPLE_RATE = 44100;
  const CHUNK_SAMPLES = 261120;
  const OVERLAP = 32768;
  const STEP = CHUNK_SAMPLES - OVERLAP;
  const TRIM_EDGE = 2048;

  const KEY_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

  const SCRIPT_URL = (() => {
    const s = document.currentScript || document.querySelector('script[src*="tools/mixsuite/mixsuite.js"]');
    if (s && s.src) return s.src;
    try { return new URL('tools/mixsuite/mixsuite.js', document.baseURI).href; }
    catch { return 'tools/mixsuite/mixsuite.js'; }
  })();
  const WORKLET_URL = (() => {
    try { return new URL('mixsuite-worklet.js', SCRIPT_URL).href; }
    catch { return 'tools/mixsuite/mixsuite-worklet.js'; }
  })();

  function getPlayer() {
    try { return (typeof Player !== 'undefined' && Player) || window.Player || null; }
    catch { return window.Player || null; }
  }
  function getBeat() {
    try { return (typeof Beat !== 'undefined' && Beat) || window.__LIZI_BEAT || null; }
    catch { return window.__LIZI_BEAT || null; }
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
    return `${Math.floor(s / 60)}:${s % 60 < 10 ? '0' : ''}${s % 60}`;
  }
  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }
  function dbToLin(db) {
    return db <= -59.5 ? 0 : Math.pow(10, db / 20);
  }
  function fmtDb(db) {
    return db <= -59.5 ? '-∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  }
  function midiToName(midi) {
    if (!midi || midi < 12) return '—';
    const r = Math.round(midi);
    return `${NOTE_NAMES[((r % 12) + 12) % 12]}${Math.floor(r / 12) - 1}`;
  }
  function toFloat32(v) {
    if (v instanceof Float32Array) return v;
    if (ArrayBuffer.isView(v)) return new Float32Array(v.buffer, v.byteOffset, Math.floor(v.byteLength / 4));
    if (v instanceof ArrayBuffer) return new Float32Array(v);
    return new Float32Array(0);
  }

  let uidSeq = 1;
  function nextId(prefix) {
    return `${prefix}_${uidSeq++}`;
  }

  /* --------------------------------------------------------------------------
   * 12 插件元数据与默认工厂
   * -------------------------------------------------------------------------- */
  const PLUGIN_META = {
    eq: { name: 'LIZI EQ', short: '7 段 M/S 均衡器', tag: 'EQ', tier: 1 },
    comp: { name: 'LIZI Comp', short: '动态压缩 & 侧链', tag: 'COMP', tier: 1 },
    smooth: { name: 'LIZI Smooth', short: '齿音 / 刺耳平滑', tag: 'SMTH', tier: 1 },
    color: { name: 'LIZI Color', short: '4x 模拟饱和染色', tag: 'COLR', tier: 1 },
    space: { name: 'LIZI Space', short: 'FDN 空间混响', tag: 'SPAC', tier: 1 },
    echo: { name: 'LIZI Echo', short: 'BPM 拍型回声', tag: 'ECHO', tier: 1 },
    wide: { name: 'LIZI Wide', short: '声场展宽 & 低频收单', tag: 'WIDE', tier: 1 },
    limit: { name: 'LIZI Limit', short: '真峰值母带限制', tag: 'LIMT', tier: 1 },
    deverb: { name: 'LIZI De-Verb', short: '原曲混响收干黑科技', tag: 'DVRB', tier: 2 },
    tune: { name: 'LIZI Tune', short: '调性吸附 Auto-Tune', tag: 'TUNE', tier: 2 },
    vinyl: { name: 'LIZI Vinyl', short: '黑胶炒豆 & 磁带抖动', tag: 'VNYL', tier: 2 },
    transient: { name: 'LIZI Transient', short: '双包络瞬态塑形', tag: 'TRNS', tier: 2 },
  };
  const PLUGIN_ORDER = ['eq', 'comp', 'smooth', 'color', 'space', 'echo', 'wide', 'limit', 'deverb', 'tune', 'vinyl', 'transient'];

  function defaultEqBands(presetRole) {
    if (presetRole === 'inst') {
      return [
        { enabled: false, type: 'hp', freq: 35, gain: 0, q: 0.71, ms: 'stereo' },
        { enabled: false, type: 'lowshelf', freq: 110, gain: 0, q: 0.71, ms: 'stereo' },
        { enabled: false, type: 'bell', freq: 320, gain: 0, q: 1.1, ms: 'stereo' },
        { enabled: true, type: 'bell', freq: 2000, gain: -2.0, q: 1.2, ms: 'mid' },
        { enabled: false, type: 'bell', freq: 4500, gain: 0, q: 1.0, ms: 'stereo' },
        { enabled: false, type: 'bell', freq: 8000, gain: 0, q: 1.0, ms: 'stereo' },
        { enabled: false, type: 'highshelf', freq: 12000, gain: 0, q: 0.71, ms: 'stereo' },
      ];
    }
    if (presetRole === 'master') {
      return [
        { enabled: true, type: 'hp', freq: 28, gain: 0, q: 0.71, ms: 'stereo' },
        { enabled: false, type: 'lowshelf', freq: 90, gain: 0, q: 0.71, ms: 'stereo' },
        { enabled: false, type: 'bell', freq: 260, gain: 0, q: 1.0, ms: 'stereo' },
        { enabled: false, type: 'bell', freq: 1500, gain: 0, q: 1.0, ms: 'stereo' },
        { enabled: false, type: 'bell', freq: 4000, gain: 0, q: 1.0, ms: 'stereo' },
        { enabled: false, type: 'bell', freq: 9000, gain: 0, q: 1.0, ms: 'stereo' },
        { enabled: false, type: 'highshelf', freq: 12000, gain: 0, q: 0.71, ms: 'stereo' },
      ];
    }
    return [
      { enabled: true, type: 'hp', freq: 90, gain: 0, q: 0.71, ms: 'stereo' },
      { enabled: false, type: 'lowshelf', freq: 150, gain: 0, q: 0.71, ms: 'stereo' },
      { enabled: false, type: 'bell', freq: 300, gain: -1.2, q: 1.2, ms: 'stereo' },
      { enabled: false, type: 'bell', freq: 1400, gain: 0, q: 1.0, ms: 'stereo' },
      { enabled: false, type: 'bell', freq: 3400, gain: 1.8, q: 1.1, ms: 'stereo' },
      { enabled: false, type: 'bell', freq: 7500, gain: 0, q: 1.2, ms: 'stereo' },
      { enabled: false, type: 'highshelf', freq: 10500, gain: 1.2, q: 0.71, ms: 'stereo' },
    ];
  }

  function createPluginSlot(type, overrides, busRole) {
    const baseParams = {
      eq: () => ({ bands: defaultEqBands(busRole) }),
      comp: () => ({
        mode: busRole === 'inst' ? 'clean' : '76',
        threshold: busRole === 'inst' ? -24 : -18,
        ratio: busRole === 'inst' ? 2.5 : 4.0,
        attack: busRole === 'inst' ? 8 : 4,
        release: 130,
        makeup: busRole === 'inst' ? 0 : 1.5,
        mix: 100,
        sidechain: busRole === 'inst' ? 30 : 0,
      }),
      smooth: () => ({ band: 'both', sensitivity: 55, depth: 8, delta: false }),
      color: () => ({ style: 'tube', drive: 22, tone: 10, mix: 45 }),
      space: () => ({ spaceType: 'plate', decay: 1.5, preDelay: 28, lowCut: 140, highCut: 10500, mix: 100 }),
      echo: () => ({ note: '1/8D', pingpong: true, feedback: 34, tone: 4800, duck: 48, mix: 100, bpmOverride: 0 }),
      wide: () => ({ width: busRole === 'inst' ? 115 : 108, monoBass: busRole === 'inst' ? 120 : 20, microShift: busRole === 'vocal' ? 18 : 0 }),
      limit: () => ({ gain: 1.2, ceiling: -0.3, release: 120, autoMatch: true }),
      deverb: () => ({ reduction: 55, sensitivity: 55, focus: 'vocal', mix: 100 }),
      tune: () => ({ keyRoot: -1, scale: 'auto', retuneSpeed: 75, humanize: 25, mix: 100 }),
      vinyl: () => ({ crackle: 38, wow: 26, dropout: 14, wear: 35, mix: 85 }),
      transient: () => ({ attack: busRole === 'inst' ? 28 : 12, sustain: 0, mix: 100 }),
    };
    const p = baseParams[type] ? baseParams[type]() : {};
    if (overrides && overrides.params) {
      if (type === 'eq' && Array.isArray(overrides.params.bands)) {
        for (let i = 0; i < 7; i++) {
          if (overrides.params.bands[i]) Object.assign(p.bands[i], overrides.params.bands[i]);
        }
      } else {
        Object.assign(p, overrides.params);
      }
    }
    return {
      id: nextId(type),
      type,
      enabled: overrides && typeof overrides.enabled === 'boolean' ? overrides.enabled : true,
      params: p,
    };
  }

  function eqBandsWithPatch(role, patchMap) {
    const bands = defaultEqBands(role);
    for (const [idxStr, cfg] of Object.entries(patchMap || {})) {
      const idx = Number(idxStr);
      if (bands[idx]) Object.assign(bands[idx], cfg);
    }
    return { bands };
  }

  /* --------------------------------------------------------------------------
   * 6 套开箱即用「一键场景预设」（全面联动 12 插件 + Send A/B）
   * -------------------------------------------------------------------------- */
  const PRESETS = [
    {
      id: 'studio',
      name: '录音室贴耳',
      desc: '伴奏 Mid 让位 + 76 贴耳压缩 + 抑齿音 + Tube 暖度 + Plate 30ms',
      build: () => ({
        mixer: { vocalDb: 0.5, instDb: 0, masterDb: 0, vocalSendA: 14, instSendA: 4, vocalSendB: 6, instSendB: 0 },
        racks: {
          vocal: [
            createPluginSlot('eq', { params: eqBandsWithPatch('vocal', { 0: { enabled: true, freq: 90 }, 2: { enabled: true, freq: 280, gain: -1.6 }, 4: { enabled: true, freq: 3400, gain: 2.2 }, 6: { enabled: true, freq: 10500, gain: 1.6 } }) }, 'vocal'),
            createPluginSlot('smooth', { params: { band: 'deess', sensitivity: 50, depth: 6, delta: false } }, 'vocal'),
            createPluginSlot('comp', { params: { mode: '76', threshold: -18, ratio: 4, attack: 3.5, release: 110, makeup: 1.8, mix: 85, sidechain: 0 } }, 'vocal'),
            createPluginSlot('color', { params: { style: 'tube', drive: 22, tone: 15, mix: 45 } }, 'vocal'),
          ],
          inst: [
            createPluginSlot('eq', { params: eqBandsWithPatch('inst', { 3: { enabled: true, type: 'bell', freq: 2000, gain: -2.2, q: 1.2, ms: 'mid' } }) }, 'inst'),
            createPluginSlot('comp', { params: { mode: 'clean', threshold: -24, ratio: 2.5, attack: 6, release: 140, makeup: 0, mix: 100, sidechain: 35 } }, 'inst'),
            createPluginSlot('wide', { params: { width: 110, monoBass: 120, microShift: 0 } }, 'inst'),
          ],
          master: [
            createPluginSlot('eq', { params: eqBandsWithPatch('master', { 0: { enabled: true, freq: 28 } }) }, 'master'),
            createPluginSlot('limit', { params: { gain: 1.5, ceiling: -0.3, release: 110, autoMatch: true } }, 'master'),
          ],
        },
        sendA: createPluginSlot('space', { params: { spaceType: 'plate', decay: 1.4, preDelay: 30, lowCut: 160, highCut: 11000, mix: 100 } }, 'send'),
        sendB: createPluginSlot('echo', { params: { note: '1/8D', pingpong: true, feedback: 28, tone: 4200, duck: 60, mix: 100 } }, 'send'),
      }),
    },
    {
      id: 'arena',
      name: '万人演唱会',
      desc: 'Vocal & Inst 共送 Live 混响 + 1/4 甩尾回声 + 宽广现场声场',
      build: () => ({
        mixer: { vocalDb: 0.8, instDb: 0, masterDb: 0, vocalSendA: 34, instSendA: 18, vocalSendB: 16, instSendB: 0 },
        racks: {
          vocal: [
            createPluginSlot('eq', { params: eqBandsWithPatch('vocal', { 0: { enabled: true, freq: 110 }, 4: { enabled: true, freq: 4200, gain: 2.5 }, 6: { enabled: true, freq: 11000, gain: 2.2 } }) }, 'vocal'),
            createPluginSlot('comp', { params: { mode: '76', threshold: -20, ratio: 4.5, attack: 3, release: 120, makeup: 2.0, mix: 90, sidechain: 0 } }, 'vocal'),
            createPluginSlot('wide', { params: { width: 115, monoBass: 20, microShift: 22 } }, 'vocal'),
          ],
          inst: [
            createPluginSlot('eq', { params: eqBandsWithPatch('inst', { 3: { enabled: true, freq: 2200, gain: -1.5, ms: 'mid' }, 6: { enabled: true, type: 'highshelf', freq: 10000, gain: 1.8, ms: 'side' } }) }, 'inst'),
            createPluginSlot('comp', { params: { mode: 'clean', threshold: -24, ratio: 2.0, attack: 10, release: 150, makeup: 0, mix: 100, sidechain: 20 } }, 'inst'),
            createPluginSlot('wide', { params: { width: 128, monoBass: 110, microShift: 0 } }, 'inst'),
          ],
          master: [
            createPluginSlot('color', { params: { style: 'console', drive: 18, tone: 20, mix: 45 } }, 'master'),
            createPluginSlot('limit', { params: { gain: 2.0, ceiling: -0.3, release: 120, autoMatch: true } }, 'master'),
          ],
        },
        sendA: createPluginSlot('space', { params: { spaceType: 'live', decay: 3.2, preDelay: 42, lowCut: 160, highCut: 9500, mix: 100 } }, 'send'),
        sendB: createPluginSlot('echo', { params: { note: '1/4', pingpong: true, feedback: 36, tone: 3800, duck: 55, mix: 100 } }, 'send'),
      }),
    },
    {
      id: 'lofi',
      name: '深夜黑胶',
      desc: 'Master 挂 Tape + LIZI Vinyl 炒豆抖动 + 高频柔切，深夜 Lo-Fi 版',
      build: () => ({
        mixer: { vocalDb: 0, instDb: -0.6, masterDb: 0, vocalSendA: 18, instSendA: 10, vocalSendB: 10, instSendB: 0 },
        racks: {
          vocal: [
            createPluginSlot('eq', { params: eqBandsWithPatch('vocal', { 0: { enabled: true, freq: 120 }, 6: { enabled: true, type: 'highshelf', freq: 7500, gain: -3.2 } }) }, 'vocal'),
            createPluginSlot('comp', { params: { mode: '2a', threshold: -18, ratio: 3.0, attack: 12, release: 180, makeup: 1.0, mix: 90, sidechain: 0 } }, 'vocal'),
          ],
          inst: [
            createPluginSlot('eq', { params: eqBandsWithPatch('inst', { 2: { enabled: true, freq: 220, gain: 1.6 }, 3: { enabled: false }, 6: { enabled: true, type: 'highshelf', freq: 6000, gain: -4.5 } }) }, 'inst'),
          ],
          master: [
            createPluginSlot('color', { params: { style: 'tape', drive: 38, tone: -30, mix: 75 } }, 'master'),
            createPluginSlot('vinyl', { params: { crackle: 42, wow: 28, dropout: 12, wear: 38, mix: 85 } }, 'master'),
            createPluginSlot('limit', { params: { gain: 1.0, ceiling: -0.5, release: 160, autoMatch: true } }, 'master'),
          ],
        },
        sendA: createPluginSlot('space', { params: { spaceType: 'room', decay: 1.1, preDelay: 18, lowCut: 180, highCut: 4500, mix: 100 } }, 'send'),
        sendB: createPluginSlot('echo', { params: { note: '1/8', pingpong: false, feedback: 30, tone: 2200, duck: 50, mix: 100 } }, 'send'),
      }),
    },
    {
      id: 'radio',
      name: '复古电台',
      desc: '人声 400Hz–3.2kHz 带通 + Lo-Fi 过载 + 单声道居中 + 伴奏避让',
      build: () => ({
        mixer: { vocalDb: 0.5, instDb: -1.0, masterDb: 0, vocalSendA: 8, instSendA: 0, vocalSendB: 0, instSendB: 0 },
        racks: {
          vocal: [
            createPluginSlot('eq', { params: eqBandsWithPatch('vocal', { 0: { enabled: true, type: 'hp', freq: 400 }, 2: { enabled: false }, 3: { enabled: true, freq: 1400, gain: 3.5, q: 1.4 }, 4: { enabled: false }, 6: { enabled: true, type: 'lp', freq: 3200, q: 0.8 } }) }, 'vocal'),
            createPluginSlot('color', { params: { style: 'lofi', drive: 48, tone: -10, mix: 75 } }, 'vocal'),
            createPluginSlot('wide', { params: { width: 15, monoBass: 300, microShift: 0 } }, 'vocal'),
            createPluginSlot('comp', { params: { mode: '76', threshold: -22, ratio: 6.0, attack: 2, release: 90, makeup: 2.2, mix: 100, sidechain: 0 } }, 'vocal'),
          ],
          inst: [
            createPluginSlot('eq', { params: eqBandsWithPatch('inst', { 2: { enabled: true, freq: 180, gain: -2.0 }, 3: { enabled: true, freq: 1600, gain: -2.5, ms: 'mid' }, 6: { enabled: true, type: 'highshelf', freq: 7500, gain: -3.5 } }) }, 'inst'),
            createPluginSlot('comp', { params: { mode: 'clean', threshold: -26, ratio: 3.0, attack: 5, release: 130, makeup: 0, mix: 100, sidechain: 45 } }, 'inst'),
          ],
          master: [
            createPluginSlot('limit', { params: { gain: 2.0, ceiling: -0.3, release: 100, autoMatch: true } }, 'master'),
          ],
        },
        sendA: createPluginSlot('space', { params: { spaceType: 'room', decay: 0.65, preDelay: 12, lowCut: 300, highCut: 4200, mix: 100 } }, 'send'),
        sendB: createPluginSlot('echo', { params: { note: '1/16', pingpong: false, feedback: 20, tone: 2800, duck: 60, mix: 100 } }, 'send'),
      }),
    },
    {
      id: 'anime',
      name: '日系清透',
      desc: '10kHz 空气感 + LIZI Smooth 抑齿音 + MicroShift 轻度加宽',
      build: () => ({
        mixer: { vocalDb: 0.6, instDb: 0, masterDb: 0, vocalSendA: 18, instSendA: 5, vocalSendB: 8, instSendB: 0 },
        racks: {
          vocal: [
            createPluginSlot('eq', { params: eqBandsWithPatch('vocal', { 0: { enabled: true, freq: 100 }, 2: { enabled: true, freq: 300, gain: -2.0 }, 4: { enabled: true, freq: 4500, gain: 1.5 }, 6: { enabled: true, type: 'highshelf', freq: 10000, gain: 2.8 } }) }, 'vocal'),
            createPluginSlot('smooth', { params: { band: 'both', sensitivity: 60, depth: 9, delta: false } }, 'vocal'),
            createPluginSlot('comp', { params: { mode: 'clean', threshold: -16, ratio: 3.0, attack: 5, release: 110, makeup: 1.4, mix: 90, sidechain: 0 } }, 'vocal'),
            createPluginSlot('wide', { params: { width: 112, monoBass: 20, microShift: 26 } }, 'vocal'),
          ],
          inst: [
            createPluginSlot('eq', { params: eqBandsWithPatch('inst', { 3: { enabled: true, freq: 2400, gain: -1.8, ms: 'mid' } }) }, 'inst'),
            createPluginSlot('comp', { params: { mode: 'clean', threshold: -24, ratio: 2.2, attack: 6, release: 130, makeup: 0, mix: 100, sidechain: 25 } }, 'inst'),
          ],
          master: [
            createPluginSlot('limit', { params: { gain: 2.0, ceiling: -0.3, release: 100, autoMatch: true } }, 'master'),
          ],
        },
        sendA: createPluginSlot('space', { params: { spaceType: 'plate', decay: 1.6, preDelay: 24, lowCut: 180, highCut: 14000, mix: 100 } }, 'send'),
        sendB: createPluginSlot('echo', { params: { note: '1/8', pingpong: true, feedback: 24, tone: 6500, duck: 55, mix: 100 } }, 'send'),
      }),
    },
    {
      id: 'ktv',
      name: 'KTV 爽唱空间',
      desc: 'Hall 混响 28% + BPM 锁相 1/8 附点回声 + 人声增益 +1.5dB',
      build: () => ({
        mixer: { vocalDb: 1.5, instDb: -0.5, masterDb: 0, vocalSendA: 28, instSendA: 8, vocalSendB: 20, instSendB: 0 },
        racks: {
          vocal: [
            createPluginSlot('eq', { params: eqBandsWithPatch('vocal', { 0: { enabled: true, freq: 95 }, 4: { enabled: true, freq: 2800, gain: 2.0 }, 6: { enabled: true, freq: 8500, gain: 1.5 } }) }, 'vocal'),
            createPluginSlot('comp', { params: { mode: '2a', threshold: -18, ratio: 3.5, attack: 8, release: 150, makeup: 1.5, mix: 95, sidechain: 0 } }, 'vocal'),
          ],
          inst: [
            createPluginSlot('eq', { params: eqBandsWithPatch('inst', { 3: { enabled: true, freq: 2000, gain: -1.6, ms: 'mid' } }) }, 'inst'),
            createPluginSlot('comp', { params: { mode: 'clean', threshold: -24, ratio: 2.2, attack: 6, release: 140, makeup: 0, mix: 100, sidechain: 28 } }, 'inst'),
          ],
          master: [
            createPluginSlot('limit', { params: { gain: 1.8, ceiling: -0.3, release: 120, autoMatch: true } }, 'master'),
          ],
        },
        sendA: createPluginSlot('space', { params: { spaceType: 'hall', decay: 2.4, preDelay: 36, lowCut: 140, highCut: 8500, mix: 100 } }, 'send'),
        sendB: createPluginSlot('echo', { params: { note: '1/8D', pingpong: true, feedback: 34, tone: 4200, duck: 50, mix: 100 } }, 'send'),
      }),
    },
  ];

  /* --------------------------------------------------------------------------
   * 状态与缓存
   * -------------------------------------------------------------------------- */
  const state = {
    open: false,
    active: false,
    compareOrig: false,
    autoMatch: true,
    presetId: 'studio',
    useSwapVocal: false,

    trackKey: '',
    trackSrc: '',
    trackName: '未播放曲目',
    trackArtist: '',
    trackCover: '',
    trackDuration: 0,

    songBpm: 120,
    songKeyIndex: 0,
    songKeyMode: 'major',
    songKeyName: 'C 大调',

    runningSep: false,
    exporting: false,
    phaseText: '点右上「启用混音台」或选一个场景预设立即试听',
    progressPct: 0,
    sepDone: 0,
    totalChunks: 0,
    backend: 'none',
    error: '',
    info: '',
    lastExportPath: '',

    mixer: {
      vocalDb: 0.5, instDb: 0, masterDb: 0,
      vocalPan: 0, instPan: 0, masterMono: false,
      vocalMute: false, instMute: false, vocalSolo: false, instSolo: false,
      vocalSendA: 14, instSendA: 4,
      vocalSendB: 6, instSendB: 0,
    },

    loop: {
      enabled: false,
      startRatio: 0.25,
      endRatio: 0.50,
    },

    racks: { vocal: [], inst: [], master: [] },
    sendA: null,
    sendB: null,

    selectedBus: 'vocal',
    selectedSlotId: '',
    selectedEqBand: 4,
    addMenuBus: '',

    telemetry: {
      peakV: [0, 0], peakI: [0, 0], peakM: [0, 0],
      lufsMix: -60, lufsOrig: -60, matchDb: 0,
      grMap: {}, compInMap: {}, tuneMap: {},
      grHistory: [],
      grHistBySlot: {},
      spectrum: new Array(48).fill(0),
    },
  };

  let rootEl = null;
  let workletNode = null;
  let workletReadyPromise = null;
  let workletBoundCtx = null;
  let mutedAudioEl = null;
  let boundAudioEl = null;
  let syncTimer = 0;
  let rafUi = 0;
  let currentJobId = '';
  let jobSeq = 0;

  const songCache = new Map();
  let activeSong = null;
  let playerEventsBound = false;
  let trackSourceReadyKey = '';
  let pendingReloadKey = '';
  const trackUrlOwner = new Map();

  function isUrlOwnedByOther(url, key) {
    if (!url || !key) return false;
    const owner = trackUrlOwner.get(url);
    return !!(owner && owner !== key);
  }

  let dragSlot = null; // { bus, id }

  /* --------------------------------------------------------------------------
   * Undo / Redo 历史栈 + 每首歌自动存档 + 自定义用户预设（localStorage）
   * -------------------------------------------------------------------------- */
  const SONG_STORE_KEY = 'lizi.mixsuite.songs.v1';
  const USER_PRESET_KEY = 'lizi.mixsuite.userPresets.v1';
  const undoStack = [];
  const redoStack = [];
  let lastUndoTs = 0;
  let saveSongTimer = 0;
  let userPresets = (() => {
    try {
      const arr = JSON.parse(localStorage.getItem(USER_PRESET_KEY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  })();

  function serializeSession() {
    const cleanSlot = (s) => {
      const p = JSON.parse(JSON.stringify(s.params || {}));
      if (s.type === 'eq') delete p.soloBand;
      return { id: s.id, type: s.type, enabled: s.enabled !== false, params: p };
    };
    return {
      presetId: state.presetId || '',
      mixer: { ...state.mixer },
      racks: {
        vocal: (state.racks.vocal || []).map(cleanSlot),
        inst: (state.racks.inst || []).map(cleanSlot),
        master: (state.racks.master || []).map(cleanSlot),
      },
      sendA: state.sendA ? cleanSlot(state.sendA) : null,
      sendB: state.sendB ? cleanSlot(state.sendB) : null,
    };
  }

  function applySessionSnapshot(snap, keepIds) {
    if (!snap || !snap.racks) return;
    const mk = (arr, role) => (Array.isArray(arr) ? arr : [])
      .filter((s) => s && PLUGIN_META[s.type])
      .map((s) => {
        const slot = createPluginSlot(s.type, { enabled: s.enabled !== false, params: s.params }, role);
        if (keepIds && s.id) slot.id = s.id;
        return slot;
      });
    state.mixer = {
      vocalDb: 0, instDb: 0, masterDb: 0,
      vocalPan: 0, instPan: 0, masterMono: false,
      vocalMute: false, instMute: false, vocalSolo: false, instSolo: false,
      vocalSendA: 0, instSendA: 0, vocalSendB: 0, instSendB: 0,
      ...(snap.mixer || {}),
    };
    state.racks = {
      vocal: mk(snap.racks.vocal, 'vocal'),
      inst: mk(snap.racks.inst, 'inst'),
      master: mk(snap.racks.master, 'master'),
    };
    if (snap.sendA) {
      state.sendA = createPluginSlot('space', { enabled: snap.sendA.enabled !== false, params: snap.sendA.params }, 'send');
      if (keepIds && snap.sendA.id) state.sendA.id = snap.sendA.id;
    }
    if (snap.sendB) {
      state.sendB = createPluginSlot('echo', { enabled: snap.sendB.enabled !== false, params: snap.sendB.params }, 'send');
      if (keepIds && snap.sendB.id) state.sendB.id = snap.sendB.id;
    }
    state.presetId = snap.presetId || '';
  }

  function recordUndoPoint(force) {
    const now = Date.now();
    if (!force && now - lastUndoTs < 420) return;
    lastUndoTs = now;
    undoStack.push(JSON.stringify(serializeSession()));
    if (undoStack.length > 40) undoStack.shift();
    redoStack.length = 0;
    updateUndoRedoButtons();
  }

  function updateUndoRedoButtons() {
    if (!rootEl) return;
    const u = rootEl.querySelector('#ms-btn-undo');
    const r = rootEl.querySelector('#ms-btn-redo');
    if (u) u.disabled = undoStack.length === 0;
    if (r) r.disabled = redoStack.length === 0;
  }

  function undoMix() {
    if (!undoStack.length) return;
    redoStack.push(JSON.stringify(serializeSession()));
    const prev = JSON.parse(undoStack.pop());
    applySessionSnapshot(prev, true);
    pushConfigToWorklet();
    scheduleSongAutoSave();
    renderAll();
    updateUndoRedoButtons();
  }

  function redoMix() {
    if (!redoStack.length) return;
    undoStack.push(JSON.stringify(serializeSession()));
    const next = JSON.parse(redoStack.pop());
    applySessionSnapshot(next, true);
    pushConfigToWorklet();
    scheduleSongAutoSave();
    renderAll();
    updateUndoRedoButtons();
  }

  function scheduleSongAutoSave() {
    if (!state.trackKey) return;
    if (saveSongTimer) clearTimeout(saveSongTimer);
    saveSongTimer = setTimeout(() => {
      saveSongTimer = 0;
      if (!state.trackKey) return;
      try {
        const map = JSON.parse(localStorage.getItem(SONG_STORE_KEY) || '{}');
        map[state.trackKey] = { ts: Date.now(), data: serializeSession() };
        const keys = Object.keys(map);
        if (keys.length > 35) {
          keys.sort((a, b) => (map[a].ts || 0) - (map[b].ts || 0));
          for (let i = 0; i < keys.length - 35; i++) delete map[keys[i]];
        }
        localStorage.setItem(SONG_STORE_KEY, JSON.stringify(map));
      } catch { /* ignore storage quota */ }
    }, 350);
  }

  function restoreSongSessionIfAny(trackKey) {
    if (!trackKey) return false;
    try {
      const map = JSON.parse(localStorage.getItem(SONG_STORE_KEY) || '{}');
      const rec = map && map[trackKey];
      if (!rec || !rec.data || !rec.data.racks) return false;
      applySessionSnapshot(rec.data, false);
      undoStack.length = 0;
      redoStack.length = 0;
      pushConfigToWorklet();
      return true;
    } catch { return false; }
  }

  function persistUserPresets() {
    try { localStorage.setItem(USER_PRESET_KEY, JSON.stringify(userPresets)); } catch { /* ignore */ }
  }

  function saveCurrentAsUserPreset() {
    const defName = `我的混音 ${userPresets.length + 1}`;
    const raw = window.prompt('输入自定义预设名称：', defName);
    if (!raw || !raw.trim()) return;
    const name = raw.trim().slice(0, 24);
    const id = `user:${Date.now().toString(36)}`;
    userPresets.push({ id, name, data: serializeSession() });
    persistUserPresets();
    state.presetId = id;
    state.info = `已保存自定义预设「${name}」`;
    refreshPresetSelectOptions();
    renderTopStatus();
  }

  function deleteActiveUserPreset() {
    if (!state.presetId || !state.presetId.startsWith('user:')) return;
    const idx = userPresets.findIndex((p) => p.id === state.presetId);
    if (idx < 0) return;
    const removed = userPresets.splice(idx, 1)[0];
    persistUserPresets();
    state.presetId = '';
    state.info = `已删除预设「${removed.name}」`;
    refreshPresetSelectOptions();
    renderTopStatus();
  }

  function refreshPresetSelectOptions() {
    if (!rootEl) return;
    const sel = rootEl.querySelector('#ms-preset-select');
    if (!sel) return;
    const userOpts = userPresets.length
      ? `<optgroup label="我的预设">${userPresets.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</optgroup>`
      : '';
    sel.innerHTML = `
      <optgroup label="内置场景预设">
        ${PRESETS.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
      </optgroup>
      ${userOpts}
      <option value="">自定义混音</option>
    `;
    sel.value = state.presetId || '';
    const delBtn = rootEl.querySelector('#ms-btn-del-preset');
    if (delBtn) delBtn.style.display = (state.presetId && state.presetId.startsWith('user:')) ? '' : 'none';
  }

  function getAvailableVoiceSwapData() {
    const vs = window.LIZI_VOICE_SWAP;
    if (!vs || typeof vs.getCachedSongData !== 'function') return null;
    return vs.getCachedSongData(state.trackKey);
  }

  function applyPreset(presetId, silent) {
    if (!silent) recordUndoPoint(true);
    if (presetId && String(presetId).startsWith('user:')) {
      const up = userPresets.find((x) => x.id === presetId);
      if (up && up.data) {
        applySessionSnapshot({ ...up.data, presetId: up.id }, false);
        pushConfigToWorklet();
        scheduleSongAutoSave();
        if (!silent) renderAll();
        return;
      }
    }
    const p = PRESETS.find((x) => x.id === presetId) || PRESETS[0];
    const built = p.build();
    state.presetId = p.id;
    state.mixer.vocalDb = built.mixer.vocalDb;
    state.mixer.instDb = built.mixer.instDb;
    state.mixer.masterDb = built.mixer.masterDb;
    state.mixer.vocalPan = 0;
    state.mixer.instPan = 0;
    state.mixer.masterMono = false;
    state.mixer.vocalSendA = built.mixer.vocalSendA;
    state.mixer.instSendA = built.mixer.instSendA;
    state.mixer.vocalSendB = built.mixer.vocalSendB || 0;
    state.mixer.instSendB = built.mixer.instSendB || 0;
    state.mixer.vocalMute = false;
    state.mixer.instMute = false;
    state.mixer.vocalSolo = false;
    state.mixer.instSolo = false;
    state.racks = built.racks;
    state.sendA = built.sendA;
    state.sendB = built.sendB;
    const targetRack = state.racks[state.selectedBus];
    if (state.selectedBus === 'sendA') state.selectedSlotId = state.sendA.id;
    else if (state.selectedBus === 'sendB') state.selectedSlotId = state.sendB.id;
    else if (Array.isArray(targetRack) && targetRack.length) state.selectedSlotId = targetRack[0].id;
    else if (state.racks.vocal.length) { state.selectedBus = 'vocal'; state.selectedSlotId = state.racks.vocal[0].id; }
    pushConfigToWorklet();
    if (!silent) { scheduleSongAutoSave(); renderAll(); }
  }

  function resetAll() {
    recordUndoPoint(true);
    state.mixer = {
      vocalDb: 0, instDb: 0, masterDb: 0,
      vocalPan: 0, instPan: 0, masterMono: false,
      vocalMute: false, instMute: false, vocalSolo: false, instSolo: false,
      vocalSendA: 0, instSendA: 0, vocalSendB: 0, instSendB: 0,
    };
    state.racks = {
      vocal: [createPluginSlot('eq', null, 'vocal'), createPluginSlot('comp', { enabled: false }, 'vocal')],
      inst: [createPluginSlot('eq', { params: { bands: defaultEqBands('master') } }, 'inst')],
      master: [createPluginSlot('limit', { params: { gain: 0, ceiling: -0.3, release: 120, autoMatch: true } }, 'master')],
    };
    state.sendA = createPluginSlot('space', { params: { spaceType: 'plate', decay: 1.4, preDelay: 25, lowCut: 140, highCut: 10000, mix: 100 } }, 'send');
    state.sendB = createPluginSlot('echo', { params: { note: '1/8D', pingpong: true, feedback: 34, tone: 4500, duck: 50, mix: 100 } }, 'send');
    state.presetId = '';
    state.selectedBus = 'vocal';
    state.selectedSlotId = state.racks.vocal[0].id;
    pushConfigToWorklet();
    scheduleSongAutoSave();
    renderAll();
  }

  function findSelectedSlot() {
    if (state.selectedBus === 'sendA') return { bus: 'sendA', slot: state.sendA };
    if (state.selectedBus === 'sendB') return { bus: 'sendB', slot: state.sendB };
    const rack = state.racks[state.selectedBus];
    if (Array.isArray(rack)) {
      const found = rack.find((s) => s.id === state.selectedSlotId);
      if (found) return { bus: state.selectedBus, slot: found };
      if (rack.length) { state.selectedSlotId = rack[0].id; return { bus: state.selectedBus, slot: rack[0] }; }
    }
    if (state.racks.vocal.length) {
      state.selectedBus = 'vocal';
      state.selectedSlotId = state.racks.vocal[0].id;
      return { bus: 'vocal', slot: state.racks.vocal[0] };
    }
    return { bus: 'sendA', slot: state.sendA };
  }

  /* --------------------------------------------------------------------------
   * JSON 机架预设导入 / 导出
   * -------------------------------------------------------------------------- */
  function exportRackJson() {
    const payload = {
      app: 'LIZI-MixSuite',
      version: 1,
      name: (PRESETS.find((p) => p.id === state.presetId) || {}).name || '自定义混音链',
      mixer: { ...state.mixer },
      racks: {
        vocal: state.racks.vocal.map((s) => ({ type: s.type, enabled: s.enabled, params: s.params })),
        inst: state.racks.inst.map((s) => ({ type: s.type, enabled: s.enabled, params: s.params })),
        master: state.racks.master.map((s) => ({ type: s.type, enabled: s.enabled, params: s.params })),
      },
      sendA: state.sendA ? { enabled: state.sendA.enabled, params: state.sendA.params } : null,
      sendB: state.sendB ? { enabled: state.sendB.enabled, params: state.sendB.params } : null,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `LIZI-MixSuite-${state.presetId || 'custom'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    state.info = '已导出当前整套混音机架 JSON 配置';
    renderInspector();
  }

  function importRackJsonObj(data) {
    if (!data || data.app !== 'LIZI-MixSuite' || !data.racks) {
      throw new Error('无效的 LIZI MixSuite 预设文件');
    }
    const buildRack = (arr, role) => (Array.isArray(arr) ? arr : [])
      .filter((s) => s && PLUGIN_META[s.type])
      .map((s) => createPluginSlot(s.type, { enabled: s.enabled !== false, params: s.params }, role));

    if (data.mixer) Object.assign(state.mixer, data.mixer);
    state.racks = {
      vocal: buildRack(data.racks.vocal, 'vocal'),
      inst: buildRack(data.racks.inst, 'inst'),
      master: buildRack(data.racks.master, 'master'),
    };
    if (data.sendA) state.sendA = createPluginSlot('space', { enabled: data.sendA.enabled !== false, params: data.sendA.params }, 'send');
    if (data.sendB) state.sendB = createPluginSlot('echo', { enabled: data.sendB.enabled !== false, params: data.sendB.params }, 'send');
    state.presetId = '';
    state.selectedBus = 'vocal';
    state.selectedSlotId = state.racks.vocal[0] ? state.racks.vocal[0].id : (state.sendA && state.sendA.id);
    state.info = `已导入机架预设：${data.name || '自定义混音链'}`;
    state.error = '';
    pushConfigToWorklet();
    renderAll();
  }

  /* --------------------------------------------------------------------------
   * AudioWorklet 路由与 Player 时钟锁相
   * -------------------------------------------------------------------------- */
  function currentTrackMeta() {
    const P = getPlayer();
    const a = P && P.audio;
    // 优先读 a.src（audio.src 赋值瞬间 a.currentSrc 仍残留上一首歌 URL，读反必然串台）
    const src = (a && (a.src || a.currentSrc)) || '';
    const q = P && P.state && Array.isArray(P.state.queue) ? P.state.queue : null;
    const tr = q && P.state.index >= 0 ? q[P.state.index] : null;
    const name = tr ? (tr.name || tr.title || '当前曲目') : (src ? '当前曲目' : '未播放曲目');
    const artist = tr ? (tr.artists || tr.artist || '') : '';
    const cover = tr ? (tr.cover || tr.pic || tr.picUrl || '') : '';
    const id = tr ? (tr.id != null ? tr.id : (tr.mid != null ? tr.mid : tr.hash)) : '';
    const key = id !== '' && id != null ? `${tr.source || 'netease'}:${id}` : src;
    const duration = (a && Number.isFinite(a.duration) && a.duration > 0) ? a.duration : 0;
    return { audio: a, src, track: tr, key, name, artist, cover, duration };
  }

  async function ensureWorklet() {
    const P = getPlayer();
    const B = getBeat();
    if (!P || !B) throw new Error('播放器尚未就绪');
    if (P.audio) B.attach(P.audio);
    await B.resume();
    const ctx = B.context;
    const busIn = B.busIn;
    if (!ctx || !busIn) throw new Error('Web Audio 尚未初始化');
    if (workletNode && workletBoundCtx === ctx) return workletNode;
    if (workletReadyPromise && workletBoundCtx === ctx) return workletReadyPromise;

    workletBoundCtx = ctx;
    workletReadyPromise = (async () => {
      await ctx.audioWorklet.addModule(WORKLET_URL);
      const node = new AudioWorkletNode(ctx, 'lizi-mixsuite-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.connect(busIn);
      node.port.onmessage = (e) => {
        const d = e && e.data;
        if (!d || d.type !== 'telemetry') return;
        state.telemetry.peakV = d.peakV || [0, 0];
        state.telemetry.peakI = d.peakI || [0, 0];
        state.telemetry.peakM = d.peakM || [0, 0];
        state.telemetry.lufsMix = d.lufsMix ?? -60;
        state.telemetry.lufsOrig = d.lufsOrig ?? -60;
        state.telemetry.matchDb = d.matchDb ?? 0;
        state.telemetry.grMap = d.grMap || {};
        state.telemetry.compInMap = d.compInMap || {};
        state.telemetry.tuneMap = d.tuneMap || {};
        if (Array.isArray(d.spectrum)) state.telemetry.spectrum = d.spectrum;

        if (!state.telemetry.grHistBySlot) state.telemetry.grHistBySlot = {};
        for (const [sid, grVal] of Object.entries(state.telemetry.grMap)) {
          let arr = state.telemetry.grHistBySlot[sid];
          if (!arr) { arr = []; state.telemetry.grHistBySlot[sid] = arr; }
          arr.push(grVal || 0);
          if (arr.length > 96) arr.shift();
        }
        const sel = findSelectedSlot();
        if (sel && sel.slot && ['comp', 'limit', 'smooth', 'deverb', 'transient'].includes(sel.slot.type)) {
          const gr = state.telemetry.grMap[sel.slot.id] || 0;
          state.telemetry.grHistory.push(gr);
          if (state.telemetry.grHistory.length > 96) state.telemetry.grHistory.shift();
        }
      };
      workletNode = node;
      return node;
    })().catch((err) => {
      workletReadyPromise = null;
      throw err;
    });
    return workletReadyPromise;
  }

  function setDeckGain(audioEl, val) {
    const B = getBeat();
    if (!B || !audioEl) return;
    const g = B.deckGain(audioEl);
    const ctx = B.context;
    if (!g || !ctx) return;
    try {
      g.gain.cancelScheduledValues(ctx.currentTime);
      g.gain.setTargetAtTime(val, ctx.currentTime, 0.008);
    } catch {
      g.gain.value = val;
    }
  }

  function restoreDeck() {
    if (mutedAudioEl) {
      setDeckGain(mutedAudioEl, 1);
      mutedAudioEl = null;
    }
  }

  function buildWorkletConfigPayload(forOffline) {
    const P = getPlayer();
    const a = P && P.audio;
    const masterOutputGain = state.active ? (a ? (a.muted ? 0 : clamp(a.volume, 0, 1)) : 1) : 0;
    return {
      type: 'config',
      active: forOffline ? true : state.active,
      compareOrig: forOffline ? false : state.compareOrig,
      autoMatch: state.autoMatch,
      fallbackMs: true,
      useSwapVocal: !forOffline && state.useSwapVocal,
      masterOutputGain: forOffline ? 1.0 : masterOutputGain,
      inspectedBus: (state.selectedBus === 'sendA' || state.selectedBus === 'sendB') ? 'master' : state.selectedBus,
      songBpm: state.songBpm,
      songKeyIndex: state.songKeyIndex,
      songKeyMode: state.songKeyMode,
      mixer: {
        vocalGain: dbToLin(state.mixer.vocalDb),
        instGain: dbToLin(state.mixer.instDb),
        masterGain: dbToLin(state.mixer.masterDb),
        vocalPan: clamp(state.mixer.vocalPan || 0, -1, 1),
        instPan: clamp(state.mixer.instPan || 0, -1, 1),
        masterMono: forOffline ? false : !!state.mixer.masterMono,
        vocalMute: state.mixer.vocalMute,
        instMute: state.mixer.instMute,
        vocalSolo: state.mixer.vocalSolo,
        instSolo: state.mixer.instSolo,
        vocalSendA: state.mixer.vocalSendA / 100,
        instSendA: state.mixer.instSendA / 100,
        vocalSendB: state.mixer.vocalSendB / 100,
        instSendB: state.mixer.instSendB / 100,
      },
      racks: forOffline
        ? {
            vocal: state.racks.vocal.map((s) => (s.type === 'eq' ? { ...s, params: { ...s.params, soloBand: -1 } } : s)),
            inst: state.racks.inst.map((s) => (s.type === 'eq' ? { ...s, params: { ...s.params, soloBand: -1 } } : s)),
            master: state.racks.master.map((s) => (s.type === 'eq' ? { ...s, params: { ...s.params, soloBand: -1 } } : s)),
          }
        : {
            vocal: state.racks.vocal,
            inst: state.racks.inst,
            master: state.racks.master,
          },
      sendA: state.sendA,
      sendB: state.sendB,
    };
  }

  function pushConfigToWorklet() {
    if (!workletNode) return;
    workletNode.port.postMessage(buildWorkletConfigPayload(false));
  }

  function syncAudioRouting() {
    const P = getPlayer();
    const a = P && P.audio;
    if (mutedAudioEl && mutedAudioEl !== a) restoreDeck();
    if (state.active && a && workletNode) {
      if (window.LIZI_SING && typeof window.LIZI_SING.getState === 'function' && window.LIZI_SING.getState().enabled) {
        try { window.LIZI_SING.setEnabled(false); } catch { /* ignore */ }
      }
      if (window.LIZI_VOICE_SWAP && typeof window.LIZI_VOICE_SWAP.isActive === 'function' && window.LIZI_VOICE_SWAP.isActive()) {
        try { window.LIZI_VOICE_SWAP.stop(); } catch { /* ignore */ }
      }
      setDeckGain(a, 0);
      mutedAudioEl = a;
    } else {
      restoreDeck();
    }
    pushConfigToWorklet();
  }

  function pushClockSync(force) {
    if (!workletNode || !activeSong) return;
    const meta = currentTrackMeta();
    if (meta.key && activeSong.key !== meta.key) return;
    const a = meta.audio;
    if (!a) return;
    workletNode.port.postMessage({
      type: 'sync',
      playing: state.active && !a.paused && !a.ended,
      timeSec: Number.isFinite(a.currentTime) ? a.currentTime : 0,
      rate: a.playbackRate || 1,
      force: !!force,
    });
  }

  function onAudioEvt() {
    pushClockSync(false);
    syncAudioRouting();
    renderTrackCard();
  }
  function onAudioSeeked() {
    pushClockSync(true);
  }

  function bindAudio(a) {
    if (!a || boundAudioEl === a) return;
    unbindAudio();
    boundAudioEl = a;
    a.addEventListener('play', onAudioEvt);
    a.addEventListener('pause', onAudioEvt);
    a.addEventListener('seeked', onAudioSeeked);
    a.addEventListener('ratechange', onAudioEvt);
    a.addEventListener('volumechange', syncAudioRouting);
  }
  function unbindAudio() {
    if (!boundAudioEl) return;
    boundAudioEl.removeEventListener('play', onAudioEvt);
    boundAudioEl.removeEventListener('pause', onAudioEvt);
    boundAudioEl.removeEventListener('seeked', onAudioSeeked);
    boundAudioEl.removeEventListener('ratechange', onAudioEvt);
    boundAudioEl.removeEventListener('volumechange', syncAudioRouting);
    boundAudioEl = null;
  }

  function handleTrackChanged(meta) {
    if (!meta || !meta.key || meta.key === state.trackKey) return;
    const wasActive = state.active;
    if (state.trackKey && state.trackSrc) trackUrlOwner.set(state.trackSrc, state.trackKey);
    trackSourceReadyKey = '';
    pendingReloadKey = (wasActive && state.open) ? meta.key : '';

    // 切歌立刻清空旧 Worklet 缓冲并恢复原曲输出，严防旧歌串台
    cancelCurrentJob();
    state.active = false;
    activeSong = null;
    if (workletNode) workletNode.port.postMessage({ type: 'clear' });
    restoreDeck();
    pushConfigToWorklet();

    state.trackKey = meta.key;
    state.trackSrc = '';
    state.trackName = meta.name;
    state.trackArtist = meta.artist;
    state.trackCover = meta.cover;
    state.trackDuration = meta.duration;
    state.useSwapVocal = false;
    state.error = '';
    state.info = '';
    openWindows.length = 0;
    restoreSongSessionIfAny(meta.key);
    renderAll();
  }

  function handleTrackSourceReady(payload) {
    const meta = currentTrackMeta();
    if (meta.audio) bindAudio(meta.audio);
    if (!meta.key || !meta.src) return;
    if (payload && payload.empty) return;
    if (payload && payload.track) {
      const pt = payload.track;
      const pid = pt.id != null ? pt.id : (pt.mid != null ? pt.mid : pt.hash);
      const pKey = pid != null && pid !== '' ? `${pt.source || 'netease'}:${pid}` : '';
      if (pKey && pKey !== meta.key) return;
    }
    if (isUrlOwnedByOther(meta.src, meta.key)) return;
    trackUrlOwner.set(meta.src, meta.key);
    trackSourceReadyKey = meta.key;
    state.trackSrc = meta.src;
    if (meta.duration) state.trackDuration = meta.duration;

    if (pendingReloadKey === meta.key && state.open) {
      pendingReloadKey = '';
      startMixPipeline();
    }
  }

  function bindPlayerEvents() {
    if (playerEventsBound) return;
    const P = getPlayer();
    if (!P || typeof P.on !== 'function') return;
    playerEventsBound = true;
    P.on('trackchange', () => handleTrackChanged(currentTrackMeta()));
    P.on('source', (p) => handleTrackSourceReady(p));
  }

  function startSyncLoop() {
    if (syncTimer) return;
    bindPlayerEvents();
    syncTimer = setInterval(() => {
      const meta = currentTrackMeta();
      if (meta.audio) bindAudio(meta.audio);
      if (meta.key && meta.key !== state.trackKey) {
        handleTrackChanged(meta);
      } else {
        if (meta.src && !isUrlOwnedByOther(meta.src, meta.key) && trackSourceReadyKey !== meta.key) {
          handleTrackSourceReady({ empty: false });
        }
        if (meta.duration && !state.trackDuration) {
          state.trackDuration = meta.duration;
          renderTrackCard();
        }
      }
      if (state.active) pushClockSync(false);
    }, 260);
  }

  /* --------------------------------------------------------------------------
   * 歌曲解码、BPM/调性自动检测、AI 换声分块导入、MDX-Net GPU 分轨
   * -------------------------------------------------------------------------- */
  async function decodeArrayBufferTo44100(ab) {
    let decoded;
    if (typeof OfflineAudioContext === 'function') {
      const decCtx = new OfflineAudioContext(2, 1, SAMPLE_RATE);
      decoded = await decCtx.decodeAudioData(ab.slice(0));
    } else {
      const B = getBeat();
      if (!B || !B.context) throw new Error('AudioContext 不可用');
      decoded = await B.context.decodeAudioData(ab.slice(0));
    }
    if (decoded.sampleRate === SAMPLE_RATE) {
      const L = new Float32Array(decoded.getChannelData(0));
      const R = new Float32Array(decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : decoded.getChannelData(0));
      return { L, R, totalSamples: L.length };
    }
    const targetLen = Math.max(1, Math.round(decoded.duration * SAMPLE_RATE));
    const offline = new OfflineAudioContext(2, targetLen, SAMPLE_RATE);
    const srcNode = offline.createBufferSource();
    srcNode.buffer = decoded;
    srcNode.connect(offline.destination);
    srcNode.start(0);
    const rendered = await offline.startRendering();
    return { L: new Float32Array(rendered.getChannelData(0)), R: new Float32Array(rendered.getChannelData(1)), totalSamples: rendered.length };
  }

  async function ensureTrackStreamReady(meta) {
    const stale = !!(meta && meta.src && isUrlOwnedByOther(meta.src, meta.key));
    if (meta && meta.src && !stale) {
      trackUrlOwner.set(meta.src, meta.key);
      return meta;
    }
    const P = getPlayer();
    if (!P || !meta || !meta.track) throw new Error('请先在播放器中播放一首歌曲');
    state.phaseText = `正在为「${meta.name}」加载播放流…`;
    renderTopStatus();
    if (!meta.src) {
      try { if (typeof P.toggle === 'function') P.toggle(); } catch { /* ignore */ }
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const m = currentTrackMeta();
      if (m.key !== meta.key) throw new Error('曲目已切换');
      if (m.src && !isUrlOwnedByOther(m.src, m.key)) {
        trackUrlOwner.set(m.src, m.key);
        trackSourceReadyKey = m.key;
        state.trackSrc = m.src;
        state.trackDuration = m.duration || state.trackDuration;
        return m;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    if (typeof P.resolveTrackUrl === 'function') {
      const resolved = await P.resolveTrackUrl(meta.track);
      if (resolved && resolved.url) return { ...meta, src: resolved.url };
    }
    throw new Error('当前曲目播放直链加载失败，请先点击一次播放再试');
  }

  async function analyzeSongBpmAndKey(entry) {
    if (entry.analysis) {
      state.songBpm = entry.analysis.bpm;
      state.songKeyIndex = entry.analysis.keyIndex;
      state.songKeyMode = entry.analysis.keyMode;
      state.songKeyName = entry.analysis.keyName;
      pushConfigToWorklet();
      renderTrackCard();
      return;
    }
    const rmxApi = getDesktopRemix();
    if (!rmxApi || typeof rmxApi.analyze !== 'function') return;
    try {
      const N = entry.totalSamples;
      const mono = new Float32Array(N);
      for (let i = 0; i < N; i++) mono[i] = 0.5 * (entry.origL[i] + entry.origR[i]);
      const res = await rmxApi.analyze({ mono, sampleRate: SAMPLE_RATE });
      if (res && res.info) {
        entry.analysis = {
          bpm: Math.round((res.info.bpm || 120) * 10) / 10,
          keyIndex: res.info.keyIndex ?? 0,
          keyMode: res.info.keyMode || 'major',
          keyName: res.info.keyName || 'C 大调',
        };
        if (activeSong === entry) {
          state.songBpm = entry.analysis.bpm;
          state.songKeyIndex = entry.analysis.keyIndex;
          state.songKeyMode = entry.analysis.keyMode;
          state.songKeyName = entry.analysis.keyName;
          pushConfigToWorklet();
          renderTrackCard();
        }
      }
    } catch { /* ignore */ }
  }

  async function ensureSongDecoded(meta) {
    // 若 AI 换声已缓存了同曲目 PCM 与分块，直接零耗时复用！
    const vsData = getAvailableVoiceSwapData();
    if (vsData && vsData.origL && vsData.origR) {
      let entry = songCache.get(vsData.key);
      if (!entry) {
        entry = {
          key: vsData.key,
          src: vsData.src,
          name: vsData.name,
          totalSamples: vsData.totalSamples,
          numChunks: vsData.numChunks,
          origL: vsData.origL,
          origR: vsData.origR,
          instChunks: new Map(vsData.instChunks),
          swapChunks: new Map(vsData.swapChunks),
          analysis: null,
        };
        songCache.set(vsData.key, entry);
      } else {
        for (const [k, v] of vsData.instChunks.entries()) if (!entry.instChunks.has(k)) entry.instChunks.set(k, v);
        entry.swapChunks = new Map(vsData.swapChunks);
      }
      return entry;
    }

    const readyMeta = await ensureTrackStreamReady(meta);
    if (!readyMeta || !readyMeta.src) throw new Error('请先在播放器中播放一首歌曲');
    const cached = songCache.get(readyMeta.key);
    if (cached && cached.src === readyMeta.src) return cached;

    state.phaseText = '正在解码当前歌曲为 44.1kHz PCM…';
    renderTopStatus();
    const res = await fetch(readyMeta.src);
    if (!res.ok) throw new Error(`读取曲目失败 (HTTP ${res.status})`);
    const ab = await res.arrayBuffer();
    const { L, R, totalSamples } = await decodeArrayBufferTo44100(ab);
    const numChunks = Math.max(1, Math.ceil(Math.max(0, totalSamples - OVERLAP) / STEP));
    const entry = {
      key: readyMeta.key,
      src: readyMeta.src,
      name: readyMeta.name,
      totalSamples,
      numChunks,
      origL: L,
      origR: R,
      instChunks: new Map(),
      swapChunks: new Map(),
      analysis: null,
    };
    songCache.set(readyMeta.key, entry);
    while (songCache.size > 2) {
      const firstKey = songCache.keys().next().value;
      if (firstKey !== readyMeta.key) songCache.delete(firstKey);
      else break;
    }
    return entry;
  }

  function loadSongIntoWorklet(entry) {
    if (!workletNode || !entry) return;
    const P = getPlayer();
    const a = P && P.audio;
    const cL = new Float32Array(entry.origL);
    const cR = new Float32Array(entry.origR);
    workletNode.port.postMessage(
      {
        type: 'load',
        sampleRate: SAMPLE_RATE,
        totalSamples: entry.totalSamples,
        origL: cL,
        origR: cR,
        startTime: (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0,
        playing: !!(a && !a.paused && !a.ended),
        rate: (a && a.playbackRate) || 1,
      },
      [cL.buffer, cR.buffer]
    );
    for (const [idx, inst] of entry.instChunks.entries()) {
      sendChunkToWorklet(entry, idx, inst, entry.swapChunks.get(idx));
    }
  }

  function sendChunkToWorklet(entry, idx, inst, sw) {
    if (!workletNode || activeSong !== entry || !inst) return;
    const start = idx * STEP;
    const len = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
    const iL = new Float32Array(inst.instL);
    const iR = new Float32Array(inst.instR);
    const xfer = [iL.buffer, iR.buffer];
    const msg = { type: 'chunk', start, len, overlap: OVERLAP, trimEdge: TRIM_EDGE, instL: iL, instR: iR };
    if (sw && sw.swapL && sw.swapR) {
      const sL = new Float32Array(sw.swapL);
      const sR = new Float32Array(sw.swapR);
      msg.swapL = sL; msg.swapR = sR;
      xfer.push(sL.buffer, sR.buffer);
    }
    workletNode.port.postMessage(msg, xfer);
  }

  function syncVoiceSwapChunksIntoWorklet() {
    if (!workletNode || !activeSong) return;
    const vsData = getAvailableVoiceSwapData();
    if (!vsData || !vsData.swapChunks) return;
    activeSong.swapChunks = new Map(vsData.swapChunks);
    for (const [idx, sw] of vsData.swapChunks.entries()) {
      const start = idx * STEP;
      const len = Math.min(CHUNK_SAMPLES, activeSong.totalSamples - start);
      const sL = new Float32Array(sw.swapL);
      const sR = new Float32Array(sw.swapR);
      workletNode.port.postMessage(
        { type: 'swapChunk', start, len, overlap: OVERLAP, trimEdge: TRIM_EDGE, swapL: sL, swapR: sR },
        [sL.buffer, sR.buffer]
      );
    }
  }

  function pickNextSepChunk(entry) {
    const P = getPlayer();
    const a = P && P.audio;
    const curSec = (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0;
    const curIdx = Math.min(entry.numChunks - 1, Math.max(0, Math.floor((curSec * SAMPLE_RATE) / STEP)));
    for (let i = curIdx; i < entry.numChunks; i++) if (!entry.instChunks.has(i)) return i;
    for (let i = 0; i < curIdx; i++) if (!entry.instChunks.has(i)) return i;
    return -1;
  }

  async function ensureChunkSeparated(jobId, entry, idx) {
    const cached = entry.instChunks.get(idx);
    if (cached) return cached;
    const singApi = getDesktopSing();
    if (!singApi) return null;
    const start = idx * STEP;
    const validLen = Math.min(CHUNK_SAMPLES, entry.totalSamples - start);
    const sliceL = new Float32Array(CHUNK_SAMPLES);
    const sliceR = new Float32Array(CHUNK_SAMPLES);
    sliceL.set(entry.origL.subarray(start, start + validLen));
    sliceR.set(entry.origR.subarray(start, start + validLen));

    const res = await singApi.separateChunk({ jobId, chunkIndex: idx, sampleRate: SAMPLE_RATE, left: sliceL, right: sliceR });
    if (!res || res.canceled) return null;
    if (res.backend) state.backend = res.backend;
    const obj = {
      instL: toFloat32(res.instLeft).subarray(0, validLen).slice(),
      instR: toFloat32(res.instRight).subarray(0, validLen).slice(),
    };
    entry.instChunks.set(idx, obj);
    state.sepDone = entry.instChunks.size;
    return obj;
  }

  function cancelCurrentJob() {
    if (currentJobId) {
      const old = currentJobId;
      currentJobId = '';
      const singApi = getDesktopSing();
      if (singApi) singApi.cancelJob(old).catch(() => {});
    }
    state.runningSep = false;
  }

  async function startMixPipeline() {
    cancelCurrentJob();
    const jobId = `ms_${++jobSeq}_${Date.now()}`;
    currentJobId = jobId;
    state.error = '';
    state.info = '';
    state.lastExportPath = '';
    state.runningSep = true;
    state.progressPct = 0;
    renderTopStatus();

    try {
      const meta = currentTrackMeta();
      const entry = await ensureSongDecoded(meta);
      if (currentJobId !== jobId || currentTrackMeta().key !== entry.key) return;

      await ensureWorklet();
      activeSong = entry;
      state.totalChunks = entry.numChunks;
      state.sepDone = entry.instChunks.size;
      state.progressPct = Math.round((state.sepDone / entry.numChunks) * 100);
      loadSongIntoWorklet(entry);

      // 异步测算 BPM 与调性（不阻塞开声）
      analyzeSongBpmAndKey(entry);

      state.active = true;
      syncAudioRouting();
      pushClockSync(true);

      if (meta.audio && meta.audio.paused) {
        try { await meta.audio.play(); } catch { /* ignore */ }
      }

      const singApi = getDesktopSing();
      if (!singApi) {
        state.runningSep = false;
        state.progressPct = 100;
        state.phaseText = '已启用实时 Mid-Side 分轨混音（桌面端自动调用 GPU 精分轨）';
        renderTopStatus();
        return;
      }

      const st = await singApi.getStatus();
      if (st && st.backend) state.backend = st.backend;
      if (!st.modelReady) {
        state.phaseText = '首次使用：正在下载 MDX-Net 分轨模型 (~64 MB)，当前先以实时分离预览…';
        renderTopStatus();
        await singApi.ensureModel();
      }
      if (currentJobId !== jobId) return;

      while (currentJobId === jobId && activeSong === entry) {
        const idx = pickNextSepChunk(entry);
        if (idx < 0) {
          state.runningSep = false;
          state.progressPct = 100;
          state.phaseText = `全曲 GPU 分轨完成（${entry.numChunks}/${entry.numChunks} 块）· ${state.useSwapVocal ? 'AI 换声二混中' : '实时二混中'}`;
          renderTopStatus();
          break;
        }
        state.phaseText = `MDX-Net GPU 分轨中 (${entry.instChunks.size + 1}/${entry.numChunks}) · 边分轨边混音`;
        renderTopStatus();

        const inst = await ensureChunkSeparated(jobId, entry, idx);
        if (!inst || currentJobId !== jobId) break;
        sendChunkToWorklet(entry, idx, inst, entry.swapChunks.get(idx));

        state.sepDone = entry.instChunks.size;
        state.progressPct = Math.round((state.sepDone / entry.numChunks) * 100);
        renderTopStatus();
      }
    } catch (err) {
      if (currentJobId === jobId) {
        state.runningSep = false;
        state.error = err && err.message ? err.message : String(err);
        state.phaseText = '启动异常';
        renderAll();
      }
    }
  }

  function stopMixer() {
    cancelCurrentJob();
    state.active = false;
    restoreDeck();
    pushConfigToWorklet();
    renderAll();
  }

  /* --------------------------------------------------------------------------
   * 离线满速渲染导出 WAV
   * -------------------------------------------------------------------------- */
  function assembleFullStems(entry) {
    const N = entry.totalSamples;
    const instL = new Float32Array(N);
    const instR = new Float32Array(N);
    const wSum = new Float32Array(N);
    // WAV 离线渲染只拼接伴奏，绝不传递换声缓存。
    let anyInst = false;

    for (let idx = 0; idx < entry.numChunks; idx++) {
      const start = idx * STEP;
      const len = Math.min(CHUNK_SAMPLES, N - start);
      const inst = entry.instChunks.get(idx);
      if (inst) {
        anyInst = true;
        const hasL = entry.instChunks.has(idx - 1);
        const hasR = entry.instChunks.has(idx + 1);
        for (let i = 0; i < len; i++) {
          let w = 1.0;
          if (hasL && i < OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * i) / OVERLAP));
          else if (hasR && i >= len - OVERLAP) w = 0.5 * (1 - Math.cos((Math.PI * (len - 1 - i)) / OVERLAP));
          const d = start + i;
          instL[d] += inst.instL[i] * w; instR[d] += inst.instR[i] * w; wSum[d] += w;
        }
      }
    }

    let missingInst = !anyInst;
    for (let i = 0; i < N; i++) {
      if (wSum[i] > 1e-6) { const inv = 1 / wSum[i]; instL[i] *= inv; instR[i] *= inv; }
      else missingInst = true;
    }
    return { instL, instR, allSeparated: !missingInst };
  }

  function encodeWavStereo16Blob(left, right, sr) {
    const len = left.length;
    const buf = new ArrayBuffer(44 + len * 4);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + len * 4, true);
    writeStr(8, 'WAVE'); writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
    view.setUint32(24, sr, true); view.setUint32(28, sr * 4, true);
    view.setUint16(32, 4, true); view.setUint16(34, 16, true);
    writeStr(36, 'data'); view.setUint32(40, len * 4, true);
    let pos = 44;
    for (let i = 0; i < len; i++) {
      const sl = clamp(left[i], -1, 1), srS = clamp(right[i], -1, 1);
      view.setInt16(pos, sl < 0 ? sl * 0x8000 : sl * 0x7fff, true);
      view.setInt16(pos + 2, srS < 0 ? srS * 0x8000 : srS * 0x7fff, true);
      pos += 4;
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  const AI_PREVIEW_ONLY = 'AI 合成人声仅限本机试听。切回原唱后可导出普通混音。';
  async function exportMixedWav() {
    if (state.exporting) return;
    if (state.useSwapVocal) {
      state.error = AI_PREVIEW_ONLY;
      renderTopStatus();
      return;
    }
    state.error = ''; state.info = ''; state.exporting = true;
    renderTopStatus();

    try {
      const meta = currentTrackMeta();
      const entry = activeSong || await ensureSongDecoded(meta);
      activeSong = entry;

      const singApi = getDesktopSing();
      if (singApi && entry.instChunks.size < entry.numChunks) {
        const expJob = `exp_${++jobSeq}_${Date.now()}`;
        const st = await singApi.getStatus();
        if (!st.modelReady) {
          state.phaseText = '导出前准备：正在下载 MDX-Net 模型…';
          renderTopStatus();
          await singApi.ensureModel();
        }
        for (let idx = 0; idx < entry.numChunks; idx++) {
          if (entry.instChunks.has(idx)) continue;
          state.phaseText = `导出前补齐 GPU 分轨 (${entry.instChunks.size + 1}/${entry.numChunks})…`;
          state.progressPct = Math.round((entry.instChunks.size / entry.numChunks) * 80);
          renderTopStatus();
          await ensureChunkSeparated(expJob, entry, idx);
        }
      }

      state.phaseText = '正在离线满速渲染全套 12 插件 DSP 链…';
      state.progressPct = 90;
      renderTopStatus();

      if (state.useSwapVocal) throw new Error(AI_PREVIEW_ONLY);
      const { instL, instR, allSeparated } = assembleFullStems(entry);
      const offCtx = new OfflineAudioContext(2, entry.totalSamples, SAMPLE_RATE);
      await offCtx.audioWorklet.addModule(WORKLET_URL);
      const node = new AudioWorkletNode(offCtx, 'lizi-mixsuite-processor', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      });
      node.connect(offCtx.destination);

      const readyPromise = new Promise((resolve) => {
        node.port.onmessage = (e) => { if (e && e.data && e.data.type === 'offlineReady') resolve(); };
      });

      node.port.postMessage(buildWorkletConfigPayload(true));
      const oL = new Float32Array(entry.origL);
      const oR = new Float32Array(entry.origR);
      const iL = new Float32Array(instL);
      const iR = new Float32Array(instR);
      const xfer = [oL.buffer, oR.buffer, iL.buffer, iR.buffer];
      const msg = { type: 'loadFullStems', sampleRate: SAMPLE_RATE, totalSamples: entry.totalSamples, origL: oL, origR: oR, instL: iL, instR: iR, allSeparated };
      node.port.postMessage(msg, xfer);
      await readyPromise;

      const rendered = await offCtx.startRendering();
      const outL = new Float32Array(rendered.getChannelData(0));
      const outR = new Float32Array(rendered.getChannelData(1));

      const presetObj = PRESETS.find((x) => x.id === state.presetId);
      if (state.useSwapVocal) throw new Error(AI_PREVIEW_ONLY);
      const tag = presetObj ? presetObj.name : '自定义二混';
      const defaultName = `${entry.name || 'LIZI'}-${tag}.wav`;

      const expApi = window.__desktop?.remix?.exportWav ? window.__desktop.remix : null;
      if (expApi) {
        const res = await expApi.exportWav({ left: outL, right: outR, sampleRate: SAMPLE_RATE, defaultName });
        if (res && !res.canceled && res.ok) {
          state.lastExportPath = res.filePath;
          state.info = `导出成功：${res.filePath}`;
        }
      } else {
        const blob = encodeWavStereo16Blob(outL, outR, SAMPLE_RATE);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = defaultName; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        state.info = `已触发浏览器下载：${defaultName}`;
      }
      state.progressPct = 100;
      state.phaseText = '离线 WAV 渲染完成';
    } catch (err) {
      state.error = `导出失败：${err && err.message ? err.message : err}`;
    } finally {
      state.exporting = false;
      renderAll();
    }
  }

  /* --------------------------------------------------------------------------
   * Canvas 实时可视化（覆盖全部 12 颗插件）
   * -------------------------------------------------------------------------- */
  function biquadCoeffsClient(type, freq, gainDb, q, sr) {
    const f0 = clamp(freq, 20, sr * 0.46), Q = clamp(q || 0.707, 0.2, 16);
    const w0 = (Math.PI * 2 * f0) / sr, cosW = Math.cos(w0), sinW = Math.sin(w0);
    const A = Math.pow(10, (gainDb || 0) / 40), alpha = sinW / (2 * Q);
    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
    if (type === 'hp') { b0 = (1 + cosW) * 0.5; b1 = -(1 + cosW); b2 = b0; a0 = 1 + alpha; a1 = -2 * cosW; a2 = 1 - alpha; }
    else if (type === 'lp') { b0 = (1 - cosW) * 0.5; b1 = 1 - cosW; b2 = b0; a0 = 1 + alpha; a1 = -2 * cosW; a2 = 1 - alpha; }
    else if (type === 'lowshelf') {
      const sqA = 2 * Math.sqrt(A) * (sinW / 2) * Math.sqrt((A + 1 / A) * (1 / clamp(Q, 0.3, 2) - 1) + 2);
      const ap1 = A + 1, am1 = A - 1;
      b0 = A * (ap1 - am1 * cosW + sqA); b1 = 2 * A * (am1 - ap1 * cosW); b2 = A * (ap1 - am1 * cosW - sqA);
      a0 = ap1 + am1 * cosW + sqA; a1 = -2 * (am1 + ap1 * cosW); a2 = ap1 + am1 * cosW - sqA;
    } else if (type === 'highshelf') {
      const sqA = 2 * Math.sqrt(A) * (sinW / 2) * Math.sqrt((A + 1 / A) * (1 / clamp(Q, 0.3, 2) - 1) + 2);
      const ap1 = A + 1, am1 = A - 1;
      b0 = A * (ap1 + am1 * cosW + sqA); b1 = -2 * A * (am1 + ap1 * cosW); b2 = A * (ap1 + am1 * cosW - sqA);
      a0 = ap1 - am1 * cosW + sqA; a1 = 2 * (am1 - ap1 * cosW); a2 = ap1 - am1 * cosW - sqA;
    } else {
      b0 = 1 + alpha * A; b1 = -2 * cosW; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cosW; a2 = 1 - alpha / A;
    }
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }
  function biquadMagDb(c, freq, sr) {
    const w = (Math.PI * 2 * freq) / sr, cos1 = Math.cos(w), sin1 = Math.sin(w), cos2 = Math.cos(2 * w), sin2 = Math.sin(2 * w);
    const nr = c.b0 + c.b1 * cos1 + c.b2 * cos2, ni = -(c.b1 * sin1 + c.b2 * sin2);
    const dr = 1 + c.a1 * cos1 + c.a2 * cos2, di = -(c.a1 * sin1 + c.a2 * sin2);
    return clamp(20 * Math.log10(Math.max(1e-6, Math.sqrt((nr * nr + ni * ni) / Math.max(1e-12, dr * dr + di * di)))), -24, 24);
  }
  function freqToX(freq, w) {
    const lo = Math.log10(20), hi = Math.log10(20000);
    return ((Math.log10(clamp(freq, 20, 20000)) - lo) / (hi - lo)) * w;
  }
  function xToFreq(x, w) {
    const lo = Math.log10(20), hi = Math.log10(20000);
    return Math.round(Math.pow(10, lo + clamp(x / Math.max(1, w), 0, 1) * (hi - lo)));
  }
  function dbToY(db, h) { return h * 0.5 - (clamp(db, -18, 18) / 18) * (h * 0.44); }
  function yToDb(y, h) { return clamp(((h * 0.5 - y) / (h * 0.44)) * 18, -18, 18); }

  function prepCanvas(canvas) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth | 0, h = canvas.clientHeight | 0;
    if (w <= 0 || h <= 0) return null;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  /* --------------------------------------------------------------------------
   * Studio One DAW 界面与可视化引擎
   *   - 上部：Arrange 多轨波形时间轴（Vocal / Inst / Master 真实波形 + 时间尺 + 播放头）
   *   - 下部：Console 竖向混音条（一轨一轨并排：Inserts / Sends / 竖向金属推子 + 双声道电平表）
   *   - 浮动层：独立、可拖动、可多开的各具硬件造型插件窗口（无 AI 霓虹味）
   * -------------------------------------------------------------------------- */
  const vizAnim = {
    vuNeedleBySlot: {},
    vinylAngle: 0,
    tuneCentsBySlot: {},
    lastTs: 0,
  };

  // 独立浮动插件窗口状态（支持同时打开多个插件窗口，各自独立拖动与置顶）
  const openWindows = []; // [{ bus, slotId, x, y, z, eqBand }]
  let winZSeq = 200;
  let eqDragState = null; // { bus, slotId, bandIdx, canvasEl, winEl }
  let addPopoverEl = null;

  // 真实波形峰值缓存（按曲目 + 分轨进度 + 人声源自动更新）
  const waveCache = {
    songKey: '',
    chunkCount: -1,
    useSwap: false,
    swapCount: -1,
    buckets: 520,
    master: null,
    inst: null,
    vocal: null,
  };

  function isAudioPlaying() {
    const P = getPlayer(), a = P && P.audio;
    return !!(a && !a.paused && !a.ended);
  }

  function getBusEnergy(bus) {
    const pv = Math.max(state.telemetry.peakV[0] || 0, state.telemetry.peakV[1] || 0);
    const pi = Math.max(state.telemetry.peakI[0] || 0, state.telemetry.peakI[1] || 0);
    const pm = Math.max(state.telemetry.peakM[0] || 0, state.telemetry.peakM[1] || 0);
    if (bus === 'vocal') return pv;
    if (bus === 'inst') return pi;
    return Math.max(pm, pv * 0.65, pi * 0.65);
  }

  function getSlotByBusAndId(bus, slotId) {
    if (bus === 'sendA') return state.sendA;
    if (bus === 'sendB') return state.sendB;
    const rack = state.racks[bus];
    if (!Array.isArray(rack)) return null;
    return rack.find((s) => s.id === slotId) || null;
  }

  function refreshWaveCacheIfNeeded() {
    if (!activeSong || !activeSong.origL || activeSong.totalSamples <= 0) {
      waveCache.songKey = '';
      waveCache.master = null;
      waveCache.inst = null;
      waveCache.vocal = null;
      return;
    }
    const cCnt = activeSong.instChunks ? activeSong.instChunks.size : 0;
    const sCnt = activeSong.swapChunks ? activeSong.swapChunks.size : 0;
    if (
      waveCache.songKey === activeSong.key &&
      waveCache.chunkCount === cCnt &&
      waveCache.useSwap === state.useSwapVocal &&
      waveCache.swapCount === sCnt &&
      waveCache.master
    ) return;

    const B = waveCache.buckets;
    const N = activeSong.totalSamples;
    const stepSamples = Math.max(1, Math.floor(N / B));
    const stride = Math.max(1, Math.floor(stepSamples / 48));

    // Master (原始立体声母带波形)
    if (waveCache.songKey !== activeSong.key || !waveCache.master) {
      const mArr = new Float32Array(B);
      const oL = activeSong.origL, oR = activeSong.origR;
      for (let b = 0; b < B; b++) {
        const s0 = b * stepSamples;
        const s1 = Math.min(N, s0 + stepSamples);
        let pk = 0;
        for (let i = s0; i < s1; i += stride) {
          const v = Math.max(Math.abs(oL[i]), Math.abs(oR[i]));
          if (v > pk) pk = v;
        }
        mArr[b] = pk;
      }
      waveCache.master = mArr;
    }

    // Inst & Vocal 分轨波形（逐块增量计算，已分离区域显示真实伴奏与人声波形）
    const iArr = new Float32Array(B);
    const vArr = new Float32Array(B);
    const oL = activeSong.origL, oR = activeSong.origR;

    for (const [idx, inst] of activeSong.instChunks.entries()) {
      const cStart = idx * STEP;
      const cLen = inst.instL.length;
      const sw = state.useSwapVocal ? activeSong.swapChunks.get(idx) : null;
      const b0 = Math.max(0, Math.floor(cStart / stepSamples));
      const b1 = Math.min(B - 1, Math.floor((cStart + cLen - 1) / stepSamples));
      for (let b = b0; b <= b1; b++) {
        const s0 = Math.max(cStart, b * stepSamples);
        const s1 = Math.min(cStart + cLen, (b + 1) * stepSamples);
        let pkI = iArr[b], pkV = vArr[b];
        for (let s = s0; s < s1; s += stride) {
          const k = s - cStart;
          const il = inst.instL[k], ir = inst.instR[k];
          const ai = Math.max(Math.abs(il), Math.abs(ir));
          if (ai > pkI) pkI = ai;
          let av;
          if (sw && sw.swapL && k < sw.swapL.length) {
            av = Math.max(Math.abs(sw.swapL[k]), Math.abs(sw.swapR[k]));
          } else {
            av = Math.max(Math.abs(oL[s] - il), Math.abs(oR[s] - ir));
          }
          if (av > pkV) pkV = av;
        }
        iArr[b] = pkI;
        vArr[b] = pkV;
      }
    }

    waveCache.songKey = activeSong.key;
    waveCache.chunkCount = cCnt;
    waveCache.useSwap = state.useSwapVocal;
    waveCache.swapCount = sCnt;
    waveCache.inst = iArr;
    waveCache.vocal = vArr;
  }

  /* --------------------------------------------------------------------------
   * 上部 Arrange 时间尺 & 多轨真实波形绘制
   * -------------------------------------------------------------------------- */
  function drawTimeRuler(canvas, durSec) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    const dur = Math.max(10, durSec || 180);
    const stepSec = dur > 360 ? 30 : (dur > 150 ? 15 : (dur > 60 ? 10 : 5));
    const subDiv = 5;

    ctx.fillStyle = '#202328';
    ctx.fillRect(0, 0, w, h);
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#8b929e';

    for (let t = 0; t <= dur; t += stepSec / subDiv) {
      const x = Math.round((t / dur) * w) + 0.5;
      const isMajor = Math.abs(t % stepSec) < 0.01 || Math.abs((t % stepSec) - stepSec) < 0.01;
      ctx.strokeStyle = isMajor ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      ctx.moveTo(x, isMajor ? 4 : h - 6);
      ctx.lineTo(x, h);
      ctx.stroke();
      if (isMajor && x < w - 28) {
        ctx.fillText(fmtTime(Math.round(t)), x + 4, 13);
      }
    }
  }

  function drawTrackWaveCanvas(canvas, trackKey, durSec) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;

    // 淡灰时间栅格底纹（Studio One Arrange 背景）
    const dur = Math.max(10, durSec || 180);
    const stepSec = dur > 360 ? 30 : (dur > 150 ? 15 : (dur > 60 ? 10 : 5));
    ctx.strokeStyle = 'rgba(255,255,255,0.035)';
    ctx.lineWidth = 1;
    for (let t = stepSec; t < dur; t += stepSec) {
      const x = Math.round((t / dur) * w) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }

    const palette = trackKey === 'vocal'
      ? { clipBg: 'rgba(69, 137, 204, 0.16)', headerBg: '#325a82', border: '#4589cc', wave: '#7cb8f0', title: state.useSwapVocal ? 'AI_Vocal.wav' : 'Vocal.wav' }
      : (trackKey === 'inst'
        ? { clipBg: 'rgba(58, 157, 116, 0.15)', headerBg: '#27634b', border: '#3a9d74', wave: '#69c9a2', title: 'Instrumental.wav' }
        : { clipBg: 'rgba(194, 125, 56, 0.14)', headerBg: '#6e4923', border: '#c27d38', wave: '#dfa060', title: 'Master Mix' });

    const padY = 4;
    const clipH = Math.max(24, h - padY * 2);
    const hdrH = 15;

    // Audio Clip 音频事件块（Studio One 真实事件块外观）
    ctx.fillStyle = palette.clipBg;
    ctx.fillRect(0, padY, w, clipH);
    ctx.fillStyle = palette.headerBg;
    ctx.fillRect(0, padY, w, hdrH);
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, padY + 0.5, w - 1, clipH - 1);

    ctx.fillStyle = '#e8edf2';
    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(palette.title, 7, padY + 11);

    const waveTop = padY + hdrH + 2;
    const waveH = Math.max(10, clipH - hdrH - 4);
    const midY = waveTop + waveH * 0.5;

    // 中心 0dB 基准线
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.beginPath(); ctx.moveTo(0, midY); ctx.lineTo(w, midY); ctx.stroke();

    const peaks = trackKey === 'vocal' ? waveCache.vocal : (trackKey === 'inst' ? waveCache.inst : waveCache.master);
    const hasSep = activeSong && activeSong.instChunks && activeSong.instChunks.size > 0;

    if (peaks && (trackKey === 'master' || hasSep)) {
      // 未分轨完的区域轻微遮暗提示进度
      if (trackKey !== 'master' && activeSong && activeSong.totalSamples > 0) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
        ctx.fillRect(0, waveTop, w, waveH);
        ctx.fillStyle = palette.clipBg;
        for (const idx of activeSong.instChunks.keys()) {
          const x0 = ((idx * STEP) / activeSong.totalSamples) * w;
          const x1 = (Math.min(activeSong.totalSamples, idx * STEP + CHUNK_SAMPLES) / activeSong.totalSamples) * w;
          ctx.fillRect(x0, waveTop, Math.max(1, x1 - x0), waveH);
        }
      }

      const B = peaks.length;
      ctx.fillStyle = palette.wave;
      for (let i = 0; i < B; i++) {
        const amp = clamp(peaks[i], 0, 1);
        if (amp < 0.004) continue;
        const x = (i / B) * w;
        const bw = Math.max(1, w / B);
        const bh = Math.max(1.5, amp * waveH * 0.92);
        ctx.fillRect(x, midY - bh * 0.5, bw, bh);
      }
    } else {
      ctx.fillStyle = 'rgba(180, 190, 204, 0.45)';
      ctx.font = '11px -apple-system, sans-serif';
      const hint = !state.active
        ? '点击顶部「启用混音台」后，自动 GPU 分轨并绘制真实人声 / 伴奏波形'
        : '正在 GPU 分离轨道波形…';
      ctx.fillText(hint, 10, midY + 4);
    }
  }

  /* --------------------------------------------------------------------------
   * 12 颗插件专业哑光硬件可视化（去 AI 霓虹味，保留真实录音室仪表精度）
   * -------------------------------------------------------------------------- */
  function drawMatteSpectrum(ctx, w, h, fillCol, strokeCol) {
    const bins = state.telemetry.spectrum;
    if (!bins || !bins.length) return;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < bins.length; i++) {
      ctx.lineTo((i / (bins.length - 1)) * w, h - clamp(bins[i], 0, 1) * h * 0.82);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = fillCol;
    ctx.fill();
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // 1. Pro EQ³ 专业哑光频谱分析仪 + 7 段曲线
  function drawEqCanvas(canvas, slot, selectedBand) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c';
    ctx.fillRect(0, 0, w, h);

    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, Menlo, monospace';
    ctx.fillStyle = '#6f7784';
    for (const f of [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 16000]) {
      const x = Math.round(freqToX(f, w)) + 0.5;
      ctx.strokeStyle = (f === 100 || f === 1000 || f === 10000) ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.045)';
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      if (f !== 30 && f !== 16000) ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, h - 5);
    }
    for (const d of [-12, -6, 0, 6, 12]) {
      const y = Math.round(dbToY(d, h)) + 0.5;
      ctx.strokeStyle = d === 0 ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.05)';
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      if (d !== 0) ctx.fillText(`${d > 0 ? '+' : ''}${d}`, 5, y - 3);
    }

    drawMatteSpectrum(ctx, w, h, 'rgba(85, 157, 224, 0.14)', 'rgba(85, 157, 224, 0.34)');

    const bands = (slot.params && slot.params.bands) || [];
    const coeffs = bands.map((b) => (b.enabled ? biquadCoeffsClient(b.type, b.freq, b.gain, b.q, SAMPLE_RATE) : null));
    const hasSide = bands.some((b) => b.enabled && b.ms === 'side');
    const zeroY = dbToY(0, h);

    // 选中频段填充阴影
    const selBand = bands[selectedBand];
    const selCoeff = coeffs[selectedBand];
    if (selBand && selCoeff) {
      ctx.beginPath();
      ctx.moveTo(0, zeroY);
      for (let px = 0; px <= w; px += 3) {
        const f = xToFreq(px, w);
        ctx.lineTo(px, dbToY(biquadMagDb(selCoeff, f, SAMPLE_RATE), h));
      }
      ctx.lineTo(w, zeroY);
      ctx.closePath();
      ctx.fillStyle = selBand.ms === 'side' ? 'rgba(209, 102, 118, 0.18)' : (selBand.ms === 'mid' ? 'rgba(72, 179, 133, 0.18)' : 'rgba(85, 157, 224, 0.16)');
      ctx.fill();
    }

    // 主 EQ 合成曲线（Studio One Pro EQ³ 经典暖黄/明蓝实线，无霓虹光晕）
    ctx.beginPath();
    for (let px = 0; px <= w; px += 2) {
      const f = xToFreq(px, w);
      let sumDb = 0;
      for (let i = 0; i < bands.length; i++) if (coeffs[i] && bands[i].ms !== 'side') sumDb += biquadMagDb(coeffs[i], f, SAMPLE_RATE);
      const y = dbToY(sumDb, h);
      if (px === 0) ctx.moveTo(px, y); else ctx.lineTo(px, y);
    }
    ctx.strokeStyle = slot.enabled ? '#e8c45a' : '#6c737f';
    ctx.lineWidth = 2;
    ctx.stroke();

    if (hasSide) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      for (let px = 0; px <= w; px += 2) {
        const f = xToFreq(px, w);
        let sumDb = 0;
        for (let i = 0; i < bands.length; i++) if (coeffs[i] && bands[i].ms !== 'mid') sumDb += biquadMagDb(coeffs[i], f, SAMPLE_RATE);
        const y = dbToY(sumDb, h);
        if (px === 0) ctx.moveTo(px, y); else ctx.lineTo(px, y);
      }
      ctx.strokeStyle = '#d16676';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.restore();
    }

    bands.forEach((b, idx) => {
      const x = freqToX(b.freq, w);
      const y = dbToY((b.type === 'hp' || b.type === 'lp') ? 0 : b.gain, h);
      const isSel = idx === selectedBand;
      const col = !b.enabled ? '#4b525e' : (b.ms === 'side' ? '#d16676' : (b.ms === 'mid' ? '#48b385' : '#559de0'));

      ctx.beginPath();
      ctx.arc(x, y, isSel ? 8 : 6, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.lineWidth = isSel ? 2 : 1.2;
      ctx.strokeStyle = isSel ? '#ffffff' : '#111316';
      ctx.stroke();

      ctx.fillStyle = b.enabled ? '#0e1116' : '#c6cdd6';
      ctx.font = 'bold 9px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(idx + 1), x, y + 0.5);

      if (isSel) {
        const fTxt = b.freq >= 1000 ? `${(b.freq / 1000).toFixed(2)}k` : `${b.freq}Hz`;
        const gTxt = (b.type === 'hp' || b.type === 'lp') ? b.type.toUpperCase() : `${b.gain > 0 ? '+' : ''}${Number(b.gain).toFixed(1)}dB`;
        const tag = `#${idx + 1} ${fTxt}  ${gTxt}  Q:${Number(b.q).toFixed(2)}`;
        ctx.font = '10px ui-monospace, monospace';
        const tw = ctx.measureText(tag).width + 12;
        const bx = clamp(x - tw * 0.5, 6, w - tw - 6);
        const by = y < 34 ? y + 14 : y - 28;
        ctx.fillStyle = 'rgba(20, 22, 26, 0.92)';
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
        ctx.lineWidth = 1;
        ctx.fillRect(bx, by, tw, 18);
        ctx.strokeRect(bx, by, tw, 18);
        ctx.fillStyle = '#e5e9f0';
        ctx.textAlign = 'left';
        ctx.fillText(tag, bx + 6, by + 9.5);
      }
    });
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  // 2A. Comp 复古暖米黄模拟 VU 表盘（真实 1176 / LA-2A 纸面表盘 + 物理钢针）
  function drawCompVuCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    const curGr = state.telemetry.grMap[slot.id] || 0;
    const prev = vizAnim.vuNeedleBySlot[slot.id] ?? 0;
    const smoothGr = prev + (clamp(curGr, -20, 0) - prev) * 0.22;
    vizAnim.vuNeedleBySlot[slot.id] = smoothGr;

    // 真实暖米黄背光表盘底色（经典复古硬件纸质感）
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.15, 8, w * 0.5, h * 0.65, w * 0.72);
    grad.addColorStop(0, '#f0e6cc');
    grad.addColorStop(0.75, '#dfd1ad');
    grad.addColorStop(1, '#baa87c');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // 玻璃内阴影边框
    ctx.strokeStyle = 'rgba(30, 22, 10, 0.35)';
    ctx.lineWidth = 4;
    ctx.strokeRect(0, 0, w, h);

    const cx = w * 0.5;
    const cy = h * 1.18;
    const arcR = Math.min(w * 0.56, h * 0.96);
    const degToRad = (d) => ((d - 90) * Math.PI) / 180;
    const dbToDeg = (db) => -42 + ((clamp(db, -20, 0) + 20) / 20) * 84;

    // 黑字主刻度弧 + 红字深压缩弧
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#25211a';
    ctx.beginPath(); ctx.arc(cx, cy, arcR, degToRad(-42), degToRad(42)); ctx.stroke();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#b52b2b';
    ctx.beginPath(); ctx.arc(cx, cy, arcR - 3, degToRad(-42), degToRad(-2)); ctx.stroke();

    ctx.font = 'bold 9.5px ui-monospace, Menlo, monospace';
    ctx.textAlign = 'center';
    for (const mark of [-20, -14, -10, -7, -5, -3, -1, 0]) {
      const ang = degToRad(dbToDeg(mark));
      const x0 = cx + Math.cos(ang) * (arcR - 5);
      const y0 = cy + Math.sin(ang) * (arcR - 5);
      const x1 = cx + Math.cos(ang) * (arcR + 5);
      const y1 = cy + Math.sin(ang) * (arcR + 5);
      ctx.strokeStyle = mark <= -10 ? '#b52b2b' : '#25211a';
      ctx.lineWidth = 1.3;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
      const lx = cx + Math.cos(ang) * (arcR + 14);
      const ly = cy + Math.sin(ang) * (arcR + 14);
      ctx.fillStyle = mark <= -10 ? '#a82222' : '#25211a';
      ctx.fillText(String(mark), lx, ly + 3);
    }

    ctx.fillStyle = '#383124';
    ctx.font = 'bold 10px -apple-system, sans-serif';
    ctx.fillText('GAIN REDUCTION (dB)', cx, h * 0.62);
    ctx.font = 'bold 11px ui-monospace, monospace';
    ctx.fillText(`${curGr.toFixed(1)} dB`, cx, h * 0.78);

    // 物理黑色钢针（静止靠右 0 dB，压缩向左打表）
    const nAng = degToRad(dbToDeg(smoothGr));
    ctx.strokeStyle = 'rgba(0,0,0,0.22)';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(cx + 2 + Math.cos(nAng) * (arcR * 0.28), cy + 2 + Math.sin(nAng) * (arcR * 0.28));
    ctx.lineTo(cx + 2 + Math.cos(nAng) * (arcR + 5), cy + 2 + Math.sin(nAng) * (arcR + 5));
    ctx.stroke();

    ctx.strokeStyle = '#181613';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(nAng) * (arcR * 0.28), cy + Math.sin(nAng) * (arcR * 0.28));
    ctx.lineTo(cx + Math.cos(nAng) * (arcR + 5), cy + Math.sin(nAng) * (arcR + 5));
    ctx.stroke();

    // 底部黑色金属轴盖
    ctx.beginPath();
    ctx.arc(cx, h + 1, 14, Math.PI, 0);
    ctx.fillStyle = '#1b1d20';
    ctx.fill();
    ctx.textAlign = 'left';
  }

  // 2B. Comp 紧凑 Knee 传输曲线 + 实时 GR 记录条
  function drawCompKneeCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#15171b';
    ctx.fillRect(0, 0, w, h);

    const pad = 6, box = h - pad * 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.strokeRect(pad, pad, box, box);
    ctx.beginPath(); ctx.moveTo(pad, pad + box); ctx.lineTo(pad + box, pad);
    ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]);

    const thr = slot.params.threshold, ratio = slot.params.ratio;
    // 阈值竖线参考
    const thrX = pad + ((clamp(thr, -48, 0) + 48) / 48) * box;
    ctx.strokeStyle = 'rgba(212, 160, 36, 0.25)';
    ctx.beginPath(); ctx.moveTo(thrX, pad); ctx.lineTo(thrX, pad + box); ctx.stroke();

    ctx.beginPath();
    for (let i = 0; i <= 48; i++) {
      const inDb = -48 + i;
      const outDb = inDb > thr ? (thr + (inDb - thr) / ratio) : inDb;
      const x = pad + ((inDb + 48) / 48) * box;
      const y = pad + box - ((clamp(outDb, -48, 0) + 48) / 48) * box;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#d4a024';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // 实时输入电平跳动红点（一眼看到人声有没有踩过阈值甜点！）
    const liveInDb = clamp((state.telemetry.compInMap && state.telemetry.compInMap[slot.id] != null) ? state.telemetry.compInMap[slot.id] : -60, -48, 0);
    if (liveInDb > -47.5) {
      const liveOutDb = liveInDb > thr ? (thr + (liveInDb - thr) / ratio) : liveInDb;
      const lx = pad + ((liveInDb + 48) / 48) * box;
      const ly = pad + box - ((clamp(liveOutDb, -48, 0) + 48) / 48) * box;
      ctx.beginPath();
      ctx.arc(lx, ly, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = liveInDb > thr ? '#e04848' : '#559de0';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    const gx = pad + box + 8, gw = Math.max(30, w - gx - pad);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.strokeRect(gx, pad, gw, box);
    const hist = (state.telemetry.grHistBySlot && state.telemetry.grHistBySlot[slot.id]) || [];
    if (hist.length > 1) {
      ctx.beginPath();
      ctx.moveTo(gx, pad);
      for (let i = 0; i < hist.length; i++) {
        ctx.lineTo(gx + (i / (hist.length - 1)) * gw, pad + clamp(-hist[i] / 18, 0, 1) * box);
      }
      ctx.lineTo(gx + gw, pad);
      ctx.closePath();
      ctx.fillStyle = 'rgba(212, 160, 36, 0.25)';
      ctx.fill();
      ctx.strokeStyle = '#d4a024';
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
  }

  // 3. Smooth 动态齿音/刺耳频谱
  function drawSmoothCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    drawMatteSpectrum(ctx, w, h, 'rgba(180, 195, 214, 0.14)', 'rgba(180, 195, 214, 0.34)');

    const bMode = slot.params.band || 'both';
    const curGr = Math.abs(state.telemetry.grMap[slot.id] || 0);
    const maxCut = clamp((slot.params.depth || 8) / 20, 0.05, 1);
    const liveCut = clamp(curGr / 14, 0, 1);
    const drawBand = (f0, f1, fill, stroke, lbl) => {
      const x0 = freqToX(f0, w), x1 = freqToX(f1, w), xc = (x0 + x1) * 0.5;
      ctx.fillStyle = fill; ctx.fillRect(x0, 0, x1 - x0, h);
      const dipY = 24 + (0.14 * maxCut + liveCut * 0.62) * (h - 44);
      ctx.beginPath();
      ctx.moveTo(x0 - 20, 24);
      ctx.quadraticCurveTo(xc, dipY, x1 + 20, 24);
      ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = '#9ea5b0'; ctx.font = '10px ui-monospace, monospace';
      ctx.fillText(lbl, x0 + 5, h - 7);
    };
    if (bMode === 'harsh' || bMode === 'both') drawBand(2000, 4200, 'rgba(212, 160, 36, 0.12)', '#d4a024', '2k–4.2k');
    if (bMode === 'deess' || bMode === 'both') drawBand(4200, 9500, 'rgba(201, 70, 70, 0.13)', '#c95b5b', '4.2k–9.5k');
    ctx.fillStyle = '#d8dee8'; ctx.font = '10.5px ui-monospace, monospace';
    ctx.fillText(`REDUCTION -${curGr.toFixed(1)} dB${slot.params.delta ? ' · [DELTA]' : ''}`, 10, 16);
  }

  // 4. Color 真空管视窗 + 饱和曲线
  function drawColorCanvas(canvas, slot, bus) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#161514'; ctx.fillRect(0, 0, w, h);

    const style = slot.params.style || 'tube';
    const d = (slot.params.drive || 0) / 100;
    const mix = (slot.params.mix ?? 50) / 100;
    const energy = getBusEnergy(bus);
    const heat = clamp(0.2 + d * 0.55 + energy * 0.25, 0.15, 0.95);

    // 左侧：沉入式圆形电子管灯丝窗口（真实暖钨丝暗红橙光，非霓虹）
    const boxW = Math.min(148, Math.round(w * 0.3));
    const cx = boxW * 0.5, cy = h * 0.5, rad = Math.min(boxW, h) * 0.36;
    const rg = ctx.createRadialGradient(cx, cy, 2, cx, cy, rad);
    rg.addColorStop(0, `rgba(235, 138, 56, ${(0.55 * heat).toFixed(2)})`);
    rg.addColorStop(0.6, `rgba(148, 62, 18, ${(0.25 * heat).toFixed(2)})`);
    rg.addColorStop(1, '#0e0d0c');
    ctx.beginPath(); ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fillStyle = rg; ctx.fill();
    ctx.strokeStyle = '#3a3530'; ctx.lineWidth = 2; ctx.stroke();
    // 钨丝支架
    ctx.strokeStyle = `rgba(245, 182, 118, ${(0.45 + 0.5 * heat).toFixed(2)})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx - 8, cy + 16); ctx.lineTo(cx - 8, cy - 12); ctx.lineTo(cx, cy - 4);
    ctx.lineTo(cx + 8, cy - 12); ctx.lineTo(cx + 8, cy + 16);
    ctx.stroke();

    // 右侧：传输曲线
    const gx = boxW + 10, gw = Math.max(60, w - gx - 12), gy = 12, gh = h - 24;
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.strokeRect(gx, gy, gw, gh);
    ctx.beginPath();
    ctx.moveTo(gx, gy + gh * 0.5); ctx.lineTo(gx + gw, gy + gh * 0.5);
    ctx.moveTo(gx + gw * 0.5, gy); ctx.lineTo(gx + gw * 0.5, gy + gh);
    ctx.stroke();

    ctx.beginPath();
    for (let px = 0; px <= gw; px += 2) {
      const x = (px / gw) * 2 - 1;
      let y;
      if (style === 'tube') { const g = 1 + d * 4.5, bias = 0.12 * d; y = (Math.tanh(x * g + bias) - Math.tanh(bias)) / Math.max(1, g * 0.58); }
      else if (style === 'tape') { y = Math.tanh(x * (1 + d * 3.8)) / Math.max(1, (1 + d * 3.8) * 0.62); }
      else if (style === 'console') { const g = 1 + d * 2.6, xg = x * g; y = (xg / (1 + 0.35 * Math.abs(xg) + 0.15 * xg * xg)) / Math.max(1, g * 0.72); }
      else { const g = 1 + d * 6.5, xg = x * g; y = (Math.tanh(xg) + 0.08 * Math.sin(xg * 1.4)) / Math.max(1, g * 0.45); }
      const fin = clamp(x * (1 - mix) + y * mix, -1, 1);
      const py = gy + gh * 0.5 - fin * (gh * 0.44);
      if (px === 0) ctx.moveTo(gx + px, py); else ctx.lineTo(gx + px, py);
    }
    ctx.strokeStyle = '#d9843b';
    ctx.lineWidth = 2.2;
    ctx.stroke();

    ctx.fillStyle = '#c2b9ad'; ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(`4x OS · ${style.toUpperCase()} · DRIVE ${slot.params.drive}%`, gx + 8, gy + 14);
  }

  // 5. Space OpenAir 声学脉冲衰减
  function drawSpaceCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    const preMs = slot.params.preDelay || 0, decay = slot.params.decay || 1.5;
    const totalMs = Math.max(2400, decay * 1150 + preMs);
    const preX = 14 + (preMs / totalMs) * (w - 28);

    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    for (let i = 1; i <= 5; i++) {
      const gx = (i / 6) * w;
      ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
    }
    ctx.fillStyle = 'rgba(85, 157, 224, 0.08)';
    ctx.fillRect(14, 18, Math.max(0, preX - 14), h - 32);
    ctx.strokeStyle = '#559de0'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(preX, 18); ctx.lineTo(preX, h - 14); ctx.stroke();

    for (let i = 0; i < 24; i++) {
      const px = preX + (i / 24) * (w - preX - 14);
      const tSec = ((px - preX) / Math.max(1, w - 28)) * (totalMs / 1000);
      const env = Math.exp((-3.1 * tSec) / Math.max(0.2, decay));
      const bh = env * (0.65 + 0.35 * Math.sin(i * 2.5 + decay * 3)) * (h - 42);
      ctx.strokeStyle = 'rgba(82, 179, 138, 0.45)';
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(px, h - 14); ctx.lineTo(px, h - 14 - bh); ctx.stroke();
    }

    ctx.beginPath(); ctx.moveTo(preX, h - 14);
    for (let px = preX; px <= w - 14; px += 2) {
      const tSec = ((px - preX) / Math.max(1, w - 28)) * (totalMs / 1000);
      ctx.lineTo(px, (h - 14) - Math.exp((-3 * tSec) / Math.max(0.2, decay)) * (h - 38));
    }
    ctx.lineTo(w - 14, h - 14); ctx.closePath();
    ctx.fillStyle = 'rgba(82, 179, 138, 0.16)'; ctx.fill();
    ctx.strokeStyle = '#52b38a'; ctx.lineWidth = 1.8; ctx.stroke();

    ctx.fillStyle = '#c8d0db'; ctx.font = '10.5px ui-monospace, monospace';
    ctx.fillText(`FDN ${(slot.params.spaceType || 'plate').toUpperCase()} · PRE ${preMs}ms · RT60 ${decay.toFixed(2)}s`, 12, 15);
  }

  // 6. Echo BPM 乒乓抽头
  function drawEchoCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    const bpm = (slot.params.bpmOverride >= 40 ? slot.params.bpmOverride : state.songBpm) || 120;
    const mult = slot.params.note === '1/4' ? 1 : (slot.params.note === '1/8' ? 0.5 : (slot.params.note === '1/8D' ? 0.75 : 0.25));
    const tapMs = Math.round((60 / bpm) * mult * 1000);
    const fb = (slot.params.feedback ?? 34) / 100;
    const pp = slot.params.pingpong !== false;
    const taps = 8, padX = 28, stepX = (w - padX * 2) / taps, midY = h * 0.54;

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath(); ctx.moveTo(12, midY); ctx.lineTo(w - 12, midY); ctx.stroke();
    ctx.fillStyle = '#8b929e'; ctx.font = 'bold 9.5px ui-monospace, monospace';
    ctx.fillText('L', 10, midY - 10); ctx.fillText('R', 10, midY + 18);

    const phase = isAudioPlaying() ? ((performance.now() / Math.max(80, tapMs)) % taps) : -1;
    for (let i = 0; i < taps; i++) {
      const amp = Math.pow(Math.max(0.06, fb), i);
      const bh = Math.max(5, amp * (h * 0.35));
      const x = padX + i * stepX, bw = Math.max(8, stepX * 0.4);
      const isL = !pp || (i % 2 === 0);
      const active = phase >= 0 && Math.abs(phase - i) < 0.7;
      ctx.fillStyle = isL ? (active ? '#70b5f5' : '#4589cc') : (active ? '#a795e0' : '#7b6bb8');
      const y = pp ? (isL ? (midY - bh - 2) : (midY + 2)) : (midY - bh * 0.5);
      ctx.fillRect(x, y, bw, bh);
    }
    ctx.fillStyle = '#c8d0db'; ctx.font = '10.5px ui-monospace, monospace';
    ctx.fillText(`SYNC ${bpm} BPM · ${slot.params.note} (${tapMs}ms) · ${pp ? 'PING-PONG' : 'STEREO'} · DUCK ${slot.params.duck}%`, 12, 16);
  }

  // 7. Wide 矢量示波器 + 相位条
  function drawWideCanvas(canvas, slot, bus) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    const cx = w * 0.34, cy = h * 0.52, r = Math.min(w * 0.25, h * 0.38);
    const widthNorm = clamp((slot.params.width ?? 100) / 100, 0, 2);
    const energy = getBusEnergy(bus);
    const micro = (slot.params.microShift || 0) / 100;

    ctx.strokeStyle = 'rgba(255,255,255,0.09)'; ctx.lineWidth = 1;
    for (const k of [0.35, 0.7, 1.0]) { ctx.beginPath(); ctx.arc(cx, cy, r * k, 0, Math.PI * 2); ctx.stroke(); }
    ctx.beginPath();
    ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy);
    ctx.moveTo(cx, cy - r); ctx.lineTo(cx, cy + r);
    ctx.stroke();

    const rx = r * clamp(widthNorm * 0.48 + micro * 0.15, 0.05, 1.02) * (0.72 + energy * 0.35);
    const ry = r * 0.82 * (0.72 + energy * 0.3);
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(85, 157, 224, 0.18)'; ctx.fill();
    ctx.strokeStyle = '#559de0'; ctx.lineWidth = 1.8; ctx.stroke();

    const rx0 = w * 0.6, rw = w - rx0 - 16;
    ctx.fillStyle = '#d8dee8'; ctx.font = 'bold 11px ui-monospace, monospace';
    ctx.fillText(`WIDTH       ${slot.params.width}%`, rx0, 42);
    ctx.fillStyle = '#9ea5b0'; ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(`MONO BASS   < ${slot.params.monoBass} Hz`, rx0, 64);
    ctx.fillText(`MICROSHIFT  ${slot.params.microShift}%`, rx0, 84);

    const barY = h - 42;
    ctx.fillStyle = '#111316'; ctx.fillRect(rx0, barY, rw, 12);
    ctx.strokeStyle = 'rgba(255,255,255,0.1)'; ctx.strokeRect(rx0, barY, rw, 12);
    const corr = clamp(1 - Math.max(0, widthNorm - 1) * 0.58 - micro * 0.14, 0.15, 1);
    const midX = rx0 + rw * 0.5;
    ctx.fillStyle = corr > 0.45 ? '#3ab56d' : '#d4a024';
    ctx.fillRect(midX, barY + 2, (rw * 0.5) * corr, 8);
    ctx.fillStyle = '#7e8694'; ctx.font = '9px ui-monospace, monospace';
    ctx.fillText('-1', rx0, barY + 23); ctx.fillText('0', midX - 2, barY + 23); ctx.fillText('+1', rx0 + rw - 11, barY + 23);
  }

  // 8. Limit 母带真峰值限制 + LUFS / PEAK 竖柱
  function drawLimitCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    const pad = 12, meterW = 114;
    const gx = pad, gw = Math.max(60, w - meterW - pad * 2), gh = h - pad * 2;

    ctx.fillStyle = '#121417'; ctx.fillRect(gx, pad, gw, gh);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.strokeRect(gx, pad, gw, gh);

    const ceilY = pad + clamp((-slot.params.ceiling) / 12, 0.02, 0.35) * gh;
    ctx.save(); ctx.setLineDash([4, 3]); ctx.strokeStyle = '#c94646'; ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.moveTo(gx, ceilY); ctx.lineTo(gx + gw, ceilY); ctx.stroke(); ctx.restore();

    const hist = (state.telemetry.grHistBySlot && state.telemetry.grHistBySlot[slot.id]) || [];
    if (hist.length > 1) {
      ctx.beginPath(); ctx.moveTo(gx, ceilY);
      for (let i = 0; i < hist.length; i++) {
        ctx.lineTo(gx + (i / (hist.length - 1)) * gw, ceilY + clamp(-hist[i] / 12, 0, 1) * (gh - (ceilY - pad)));
      }
      ctx.lineTo(gx + gw, ceilY); ctx.closePath();
      ctx.fillStyle = 'rgba(201, 70, 70, 0.24)'; ctx.fill();
      ctx.strokeStyle = '#d95757'; ctx.lineWidth = 1.6; ctx.stroke();
    }
    const curGr = state.telemetry.grMap[slot.id] || 0;
    ctx.fillStyle = '#cfd6e0'; ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(`CEILING ${Number(slot.params.ceiling).toFixed(1)} dBTP · GR ${curGr.toFixed(1)} dB`, gx + 8, pad + gh - 7);

    const mx = gx + gw + 12;
    const drawBar = (bx, lbl, norm, txt, col) => {
      const bw = 40, bh = gh - 22, segs = 14, sh = (bh - (segs - 1) * 2) / segs;
      const lit = Math.round(clamp(norm, 0, 1) * segs);
      for (let s = 0; s < segs; s++) {
        const sy = pad + bh - (s + 1) * sh - s * 2;
        const sc = s >= 12 ? '#d94343' : (s >= 9 ? '#d4b128' : col);
        ctx.fillStyle = s < lit ? sc : 'rgba(255,255,255,0.06)';
        ctx.fillRect(bx, sy, bw, sh);
      }
      ctx.fillStyle = '#cfd6e0'; ctx.font = 'bold 9.5px ui-monospace, monospace'; ctx.textAlign = 'center';
      ctx.fillText(txt, bx + bw * 0.5, pad + bh + 12);
      ctx.fillStyle = '#7e8694'; ctx.fillText(lbl, bx + bw * 0.5, pad + bh + 22);
    };
    drawBar(mx, 'LUFS', clamp((state.telemetry.lufsMix + 36) / 30, 0, 1), state.telemetry.lufsMix.toFixed(1), '#3ab56d');
    const pk = clamp(Math.max(state.telemetry.peakM[0] || 0, state.telemetry.peakM[1] || 0), 0, 1);
    drawBar(mx + 50, 'PEAK', pk, `${(pk * 100).toFixed(0)}%`, '#4589cc');
    ctx.textAlign = 'left';
  }

  // 9. De-Verb 收干示波器
  function drawDeVerbCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    const hist = (state.telemetry.grHistBySlot && state.telemetry.grHistBySlot[slot.id]) || [];
    const curGr = state.telemetry.grMap[slot.id] || 0;
    const pad = 14;
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    for (let i = 1; i <= 3; i++) {
      const y = pad + (i / 4) * (h - pad * 2);
      ctx.beginPath(); ctx.moveTo(pad, y); ctx.lineTo(w - pad, y); ctx.stroke();
    }
    if (hist.length > 1) {
      ctx.beginPath(); ctx.moveTo(pad, pad + 8);
      for (let i = 0; i < hist.length; i++) {
        ctx.lineTo(pad + (i / (hist.length - 1)) * (w - pad * 2), pad + 8 + clamp(-hist[i] / 16, 0, 1) * (h - pad * 2 - 18));
      }
      ctx.lineTo(w - pad, pad + 8); ctx.closePath();
      ctx.fillStyle = 'rgba(72, 165, 196, 0.2)'; ctx.fill();
      ctx.strokeStyle = '#48a5c4'; ctx.lineWidth = 1.8; ctx.stroke();
    }
    ctx.fillStyle = '#cfd6e0'; ctx.font = '10.5px ui-monospace, monospace';
    ctx.fillText(`DE-VERB TAIL SUPPRESSION · ${(slot.params.focus || 'vocal').toUpperCase()} · ${curGr.toFixed(1)} dB`, 12, 16);
  }

  // 10. Tune 12 音阶键盘 + 音分表
  function drawTuneCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    const info = state.telemetry.tuneMap[slot.id] || { detectedMidi: 0, targetMidi: 0, centsShift: 0 };
    const prev = vizAnim.tuneCentsBySlot[slot.id] || 0;
    const smoothCents = prev + ((info.centsShift || 0) - prev) * 0.25;
    vizAnim.tuneCentsBySlot[slot.id] = smoothCents;

    const root = slot.params.keyRoot >= 0 ? slot.params.keyRoot : state.songKeyIndex;
    const sc = slot.params.scale === 'auto' ? (state.songKeyMode === 'minor' ? 'minor' : 'major') : slot.params.scale;
    const scaleSet = sc === 'minor' ? [0, 2, 3, 5, 7, 8, 10] : (sc === 'chromatic' ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : [0, 2, 4, 5, 7, 9, 11]);
    const activeNotes = new Set(scaleSet.map((d) => (root + d) % 12));
    const targetPc = info.targetMidi >= 12 ? (((Math.round(info.targetMidi) % 12) + 12) % 12) : -1;

    ctx.fillStyle = '#52b38a'; ctx.font = 'bold 14px ui-monospace, monospace';
    ctx.fillText(`${midiToName(info.detectedMidi)}  →  ${midiToName(info.targetMidi)}`, 14, 24);
    ctx.fillStyle = '#9ea5b0'; ctx.font = '10.5px ui-monospace, monospace'; ctx.textAlign = 'right';
    ctx.fillText(`${KEY_NAMES[root]} ${sc.toUpperCase()} · ${info.centsShift > 0 ? '+' : ''}${info.centsShift}c`, w - 14, 24);
    ctx.textAlign = 'left';

    const barX = 18, barW = w - 36, barY = 38;
    ctx.fillStyle = '#111316'; ctx.fillRect(barX, barY, barW, 18);
    ctx.strokeStyle = 'rgba(255,255,255,0.1)'; ctx.strokeRect(barX, barY, barW, 18);
    ctx.strokeStyle = 'rgba(82, 179, 138, 0.5)'; ctx.beginPath(); ctx.moveTo(w * 0.5, barY); ctx.lineTo(w * 0.5, barY + 18); ctx.stroke();
    const dotX = w * 0.5 + clamp(smoothCents / 50, -1, 1) * (barW * 0.45);
    ctx.fillStyle = Math.abs(info.centsShift) > 15 ? '#559de0' : '#52b38a';
    ctx.fillRect(dotX - 4, barY + 2, 8, 14);

    const kbX = 18, kbW = w - 36, kbY = 72, kbH = h - kbY - 14;
    const kw = kbW / 12, blackSet = new Set([1, 3, 6, 8, 10]);
    for (let i = 0; i < 12; i++) {
      const kx = kbX + i * kw, inSc = activeNotes.has(i), hit = i === targetPc;
      ctx.fillStyle = hit ? '#52b38a' : (inSc ? (blackSet.has(i) ? '#2a453a' : '#243a31') : (blackSet.has(i) ? '#131519' : '#1e2127'));
      ctx.strokeStyle = inSc ? '#3a7a5f' : 'rgba(255,255,255,0.07)';
      ctx.fillRect(kx + 1.5, kbY, kw - 3, kbH);
      ctx.strokeRect(kx + 1.5, kbY, kw - 3, kbH);
      ctx.fillStyle = hit ? '#0e1116' : (inSc ? '#d9ede3' : '#656c78');
      ctx.font = 'bold 9.5px ui-monospace, monospace'; ctx.textAlign = 'center';
      ctx.fillText(KEY_NAMES[i], kx + kw * 0.5, kbY + kbH - 8);
    }
    ctx.textAlign = 'left';
  }

  // 11. Vinyl 33⅓ 实体黑胶盘 + 老化曲线
  function drawVinylCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#181715'; ctx.fillRect(0, 0, w, h);
    const wow = (slot.params.wow || 0) / 100, wear = (slot.params.wear || 0) / 100;
    const cx = Math.min(w * 0.28, 118), cy = h * 0.52, r = Math.min(cx - 14, h * 0.42);
    const wobble = Math.sin(vizAnim.vinylAngle * 3.1) * wow * 2;

    ctx.save();
    ctx.translate(cx + wobble, cy);
    ctx.rotate(vizAnim.vinylAngle);
    ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fillStyle = '#111112'; ctx.fill();
    ctx.strokeStyle = '#3a3730'; ctx.lineWidth = 1.5; ctx.stroke();
    for (let ring = 0.4; ring <= 0.94; ring += 0.12) {
      ctx.beginPath(); ctx.arc(0, 0, r * ring, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.lineWidth = 1; ctx.stroke();
    }
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.arc(0, 0, r, -0.25, 0.25); ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.05)'; ctx.fill();
    ctx.beginPath(); ctx.arc(0, 0, r * 0.32, 0, Math.PI * 2);
    ctx.fillStyle = '#b88d3a'; ctx.fill();
    ctx.beginPath(); ctx.arc(0, 0, 3.5, 0, Math.PI * 2); ctx.fillStyle = '#161618'; ctx.fill();
    ctx.restore();

    const rx = cx + r + 24, rw = Math.max(60, w - rx - 14), ry = 24, rh = h - 46;
    ctx.fillStyle = '#121210'; ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.strokeRect(rx, ry, rw, rh);
    ctx.beginPath();
    for (let px = 0; px <= rw; px += 3) {
      const t = px / rw;
      const hiDrop = Math.pow(Math.max(0, t - (1 - wear * 0.65)), 2) * wear * 1.9;
      const loDrop = Math.pow(Math.max(0, (wear * 0.25) - t), 2) * wear * 3.5;
      const y = ry + 12 + clamp(hiDrop + loDrop, 0, 0.85) * (rh - 18);
      if (px === 0) ctx.moveTo(rx + px, y); else ctx.lineTo(rx + px, y);
    }
    ctx.strokeStyle = '#c89e43'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#cfc7b8'; ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(`33⅓ RPM · CRACKLE ${slot.params.crackle}% · WOW ${slot.params.wow}%`, rx, ry - 7);
    ctx.fillStyle = '#8f897e'; ctx.fillText(`WEAR ${slot.params.wear}% · DROPOUT ${slot.params.dropout}%`, rx, ry + rh + 14);
  }

  // 12. Transient 双包络示波器
  function drawTransientCanvas(canvas, slot) {
    const p = prepCanvas(canvas); if (!p) return;
    const { ctx, w, h } = p;
    ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, w, h);
    const atk = (slot.params.attack || 0) / 100, sus = (slot.params.sustain || 0) / 100;
    const baseY = h - 30;
    ctx.save(); ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(16, baseY); ctx.lineTo(w * 0.16, baseY - 0.55 * (h - 60));
    ctx.quadraticCurveTo(w * 0.45, baseY - 0.28 * (h - 60), w - 16, baseY);
    ctx.strokeStyle = 'rgba(255,255,255,0.22)'; ctx.lineWidth = 1.4; ctx.stroke(); ctx.restore();

    const peakY = baseY - clamp(0.55 + atk * 0.42, 0.12, 0.95) * (h - 60);
    const susY = baseY - clamp(0.28 + sus * 0.28, 0.04, 0.78) * (h - 60);
    ctx.beginPath(); ctx.moveTo(16, baseY); ctx.lineTo(w * 0.16, peakY);
    ctx.quadraticCurveTo(w * 0.45, susY, w - 16, baseY);
    ctx.strokeStyle = '#d4843b'; ctx.lineWidth = 2.2; ctx.stroke();

    const curGr = state.telemetry.grMap[slot.id] || 0;
    const midX = w * 0.5, maxW = w * 0.36;
    ctx.fillStyle = '#101215'; ctx.fillRect(midX - maxW, h - 18, maxW * 2, 7);
    const bw = clamp(curGr / 12, -1, 1) * maxW;
    ctx.fillStyle = bw >= 0 ? '#d4843b' : '#559de0';
    ctx.fillRect(bw >= 0 ? midX : midX + bw, h - 18, Math.abs(bw), 7);
    ctx.fillStyle = '#cfd6e0'; ctx.font = '10.5px ui-monospace, monospace';
    ctx.fillText(`ATK ${slot.params.attack > 0 ? '+' : ''}${slot.params.attack}% · SUS ${slot.params.sustain > 0 ? '+' : ''}${slot.params.sustain}% · ${curGr > 0 ? '+' : ''}${curGr.toFixed(1)} dB`, 12, 16);
  }

  /* --------------------------------------------------------------------------
   * 60fps 实时刷新循环（波形按需脏标记重绘 + GPU 播放头 + Loop 循环 + Peak Hold & Clip 红灯）
   * -------------------------------------------------------------------------- */
  const meterState = {
    vocal:  { holdL: 0, holdR: 0, tsL: 0, tsR: 0, clip: false },
    inst:   { holdL: 0, holdR: 0, tsL: 0, tsR: 0, clip: false },
    sendA:  { holdL: 0, holdR: 0, tsL: 0, tsR: 0, clip: false },
    sendB:  { holdL: 0, holdR: 0, tsL: 0, tsR: 0, clip: false },
    master: { holdL: 0, holdR: 0, tsL: 0, tsR: 0, clip: false },
  };
  let waveDrawSig = '';

  function invalidateWaveDraw() { waveDrawSig = ''; }

  function clearChannelClip(busKey) {
    const ms = meterState[busKey];
    if (!ms) return;
    ms.clip = false;
    ms.holdL = 0; ms.holdR = 0;
    const led = rootEl && rootEl.querySelector(`#s1-clip-${busKey}`);
    if (led) led.classList.remove('is-clipped');
  }

  function drawInspectorLoop() {
    if (!state.open || !rootEl) { rafUi = 0; return; }
    const now = performance.now();
    const dt = vizAnim.lastTs ? Math.min(0.1, (now - vizAnim.lastTs) / 1000) : 0.016;
    vizAnim.lastTs = now;
    if (isAudioPlaying()) vizAnim.vinylAngle = (vizAnim.vinylAngle + dt * 3.49) % (Math.PI * 2);

    // 1. 控制台竖向双声道 L/R 电平表 + Peak Hold + Clip 红色削波灯
    const setStereoMeter = (busKey, peakArr) => {
      const prefix = `s1-vm-${busKey}`;
      const elL = rootEl.querySelector(`#${prefix}-l`);
      const elR = rootEl.querySelector(`#${prefix}-r`);
      const hL = rootEl.querySelector(`#${prefix}-hl`);
      const hR = rootEl.querySelector(`#${prefix}-hr`);
      const clipEl = rootEl.querySelector(`#s1-clip-${busKey}`);
      const rawL = peakArr[0] || 0, rawR = peakArr[1] || 0;
      const pL = clamp(rawL * 100, 0, 100);
      const pR = clamp(rawR * 100, 0, 100);
      if (elL) elL.style.height = `${pL.toFixed(1)}%`;
      if (elR) elR.style.height = `${pR.toFixed(1)}%`;

      const ms = meterState[busKey];
      if (ms) {
        if (pL >= ms.holdL) { ms.holdL = pL; ms.tsL = now; }
        else if (now - ms.tsL > 900) ms.holdL = Math.max(pL, ms.holdL - dt * 55);
        if (pR >= ms.holdR) { ms.holdR = pR; ms.tsR = now; }
        else if (now - ms.tsR > 900) ms.holdR = Math.max(pR, ms.holdR - dt * 55);
        if (rawL >= 0.992 || rawR >= 0.992) ms.clip = true;
        if (hL) {
          hL.style.bottom = `${clamp(ms.holdL, 0, 99).toFixed(1)}%`;
          hL.classList.toggle('is-vis', ms.holdL > 1);
          hL.classList.toggle('is-hot', ms.holdL > 92);
        }
        if (hR) {
          hR.style.bottom = `${clamp(ms.holdR, 0, 99).toFixed(1)}%`;
          hR.classList.toggle('is-vis', ms.holdR > 1);
          hR.classList.toggle('is-hot', ms.holdR > 92);
        }
        if (clipEl) clipEl.classList.toggle('is-clipped', ms.clip);
      }
    };
    setStereoMeter('vocal', state.telemetry.peakV);
    setStereoMeter('inst', state.telemetry.peakI);
    setStereoMeter('master', state.telemetry.peakM);
    const fxALvl = clamp(
      (state.telemetry.peakV[0] || 0) * (state.mixer.vocalSendA / 60) + (state.telemetry.peakI[0] || 0) * (state.mixer.instSendA / 60),
      0, 1
    ) * (state.sendA && state.sendA.enabled ? 1 : 0);
    const fxBLvl = clamp(
      (state.telemetry.peakV[0] || 0) * (state.mixer.vocalSendB / 60) + (state.telemetry.peakI[0] || 0) * (state.mixer.instSendB / 60),
      0, 1
    ) * (state.sendB && state.sendB.enabled ? 1 : 0);
    setStereoMeter('sendA', [fxALvl, fxALvl * 0.94]);
    setStereoMeter('sendB', [fxBLvl, fxBLvl * 0.9]);

    const lufsTxt = rootEl.querySelector('#s1-master-lufs');
    if (lufsTxt) lufsTxt.textContent = `${state.telemetry.lufsMix.toFixed(1)} LUFS`;
    const matchTxt = rootEl.querySelector('#s1-master-match');
    if (matchTxt) matchTxt.textContent = `${state.telemetry.matchDb > 0 ? '+' : ''}${state.telemetry.matchDb.toFixed(1)} dB`;
    const trkLufs = rootEl.querySelector('#s1-trk-master-lufs');
    if (trkLufs) trkLufs.textContent = `${state.telemetry.lufsMix.toFixed(1)} LUFS`;

    // 2. 顶部时间码 + A-B 副歌循环强制折返 + 波形脏标记按需重绘（零多余重画）
    const P = getPlayer(), a = P && P.audio;
    const dur = (a && Number.isFinite(a.duration) && a.duration > 0) ? a.duration : state.trackDuration;
    if (state.loop.enabled && a && !a.paused && dur > 2) {
      const lStart = Math.min(state.loop.startRatio, state.loop.endRatio) * dur;
      const lEnd = Math.max(state.loop.startRatio, state.loop.endRatio) * dur;
      if (lEnd - lStart >= 0.8 && a.currentTime >= lEnd) {
        a.currentTime = lStart;
        pushClockSync(true);
      }
    }
    const cur = (a && Number.isFinite(a.currentTime)) ? a.currentTime : 0;
    const curEl = rootEl.querySelector('#ms-time-cur');
    if (curEl) curEl.textContent = fmtTime(cur);

    refreshWaveCacheIfNeeded();
    const rulerC = rootEl.querySelector('#s1-ruler-canvas');
    const wV = rootEl.querySelector('#s1-wave-vocal');
    const wI = rootEl.querySelector('#s1-wave-inst');
    const wM = rootEl.querySelector('#s1-wave-master');
    const sig = `${waveCache.songKey}|${waveCache.chunkCount}|${waveCache.useSwap}|${waveCache.swapCount}|${state.active}|${Math.round(dur)}|${rulerC ? rulerC.clientWidth : 0}|${wV ? wV.clientHeight : 0}`;
    if (sig !== waveDrawSig) {
      waveDrawSig = sig;
      if (rulerC) drawTimeRuler(rulerC, dur);
      if (wV) drawTrackWaveCanvas(wV, 'vocal', dur);
      if (wI) drawTrackWaveCanvas(wI, 'inst', dur);
      if (wM) drawTrackWaveCanvas(wM, 'master', dur);
    }

    // 播放头纯 GPU transform 移动（零布局重排）
    const ph = rootEl.querySelector('#s1-playhead');
    const rulerTrack = rootEl.querySelector('#s1-ruler-track');
    if (ph && rulerTrack && dur > 0) {
      const pct = clamp(cur / dur, 0, 1);
      ph.style.transform = `translateX(${(214 + pct * rulerTrack.clientWidth).toFixed(1)}px)`;
    }

    // 3. 绘制每一个已打开的独立浮动插件窗口！
    for (const wObj of openWindows) {
      const slot = getSlotByBusAndId(wObj.bus, wObj.slotId);
      const winEl = rootEl.querySelector(`.s1-pwin[data-win-slot="${wObj.slotId}"]`);
      if (!slot || !winEl) continue;

      if (slot.type === 'comp') {
        const vuC = winEl.querySelector('.s1-pwin-canvas--vu');
        const knC = winEl.querySelector('.s1-pwin-canvas--knee');
        if (vuC) drawCompVuCanvas(vuC, slot);
        if (knC) drawCompKneeCanvas(knC, slot);
      } else {
        const c = winEl.querySelector('.s1-pwin-canvas');
        if (c) {
          switch (slot.type) {
            case 'eq': drawEqCanvas(c, slot, wObj.eqBand ?? 4); break;
            case 'smooth': drawSmoothCanvas(c, slot); break;
            case 'color': drawColorCanvas(c, slot, wObj.bus); break;
            case 'space': drawSpaceCanvas(c, slot); break;
            case 'echo': drawEchoCanvas(c, slot); break;
            case 'wide': drawWideCanvas(c, slot, wObj.bus); break;
            case 'limit': drawLimitCanvas(c, slot); break;
            case 'deverb': drawDeVerbCanvas(c, slot); break;
            case 'tune': drawTuneCanvas(c, slot); break;
            case 'vinyl': drawVinylCanvas(c, slot); break;
            case 'transient': drawTransientCanvas(c, slot); break;
          }
        }
      }

      const liveEl = winEl.querySelector('.s1-pwin__live');
      if (liveEl) {
        if (['comp', 'limit', 'smooth', 'deverb', 'transient'].includes(slot.type)) {
          const gr = state.telemetry.grMap[slot.id] || 0;
          liveEl.textContent = `GR ${gr.toFixed(1)} dB`;
        } else {
          liveEl.textContent = `${state.telemetry.lufsMix.toFixed(1)} LUFS`;
        }
      }
    }

    rafUi = requestAnimationFrame(drawInspectorLoop);
  }

  /* --------------------------------------------------------------------------
   * Studio One 物理拟态旋钮引擎（11 刻度机械表盘 · 垂直拖拽 · Shift 精调 · 滚轮 · 双击复位）
   * -------------------------------------------------------------------------- */
  function s1Polar(cx, cy, r, deg) {
    const rad = ((deg - 90) * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }
  function s1DescribeArc(cx, cy, r, startDeg, endDeg) {
    const delta = endDeg - startDeg;
    if (Math.abs(delta) < 0.6) return '';
    const s = s1Polar(cx, cy, r, startDeg);
    const e = s1Polar(cx, cy, r, endDeg);
    const largeArc = Math.abs(delta) > 180 ? 1 : 0;
    const sweep = delta > 0 ? 1 : 0;
    return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} ${sweep} ${e.x.toFixed(2)} ${e.y.toFixed(2)}`;
  }
  const S1_TICK_LINES = (() => {
    let svg = '';
    for (let i = 0; i <= 10; i++) {
      const deg = -135 + i * 27;
      const p0 = s1Polar(32, 32, 27.2, deg);
      const p1 = s1Polar(32, 32, 30.5, deg);
      svg += `<line class="s1-knob__tick" x1="${p0.x.toFixed(1)}" y1="${p0.y.toFixed(1)}" x2="${p1.x.toFixed(1)}" y2="${p1.y.toFixed(1)}"/>`;
    }
    return svg;
  })();

  function s1ValToNorm(val, min, max, isLog) {
    const v = clamp(Number(val), min, max);
    if (isLog && min > 0 && max > min) {
      return clamp((Math.log(v) - Math.log(min)) / (Math.log(max) - Math.log(min)), 0, 1);
    }
    return clamp((v - min) / Math.max(1e-9, max - min), 0, 1);
  }
  function s1NormToVal(norm, min, max, step, isLog) {
    const n = clamp(norm, 0, 1);
    let raw = (isLog && min > 0 && max > min)
      ? Math.exp(Math.log(min) + n * (Math.log(max) - Math.log(min)))
      : (min + n * (max - min));
    if (step > 0) raw = Math.round((raw - min) / step) * step + min;
    const dec = step < 1 ? (step < 0.1 ? 2 : 1) : 0;
    return clamp(Number(raw.toFixed(dec)), min, max);
  }
  function s1FmtVal(val, step, unit, bipolar, zeroLabel) {
    const n = Number(val);
    if (zeroLabel && Math.abs(n) < 1e-6) return zeroLabel;
    if (unit === 'Hz') return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 1 : 2)} kHz` : `${Math.round(n)} Hz`;
    const dec = step < 1 ? (step < 0.1 ? 2 : 1) : 0;
    const sign = (bipolar && n > 0) ? '+' : '';
    return unit ? `${sign}${n.toFixed(dec)} ${unit}` : `${sign}${n.toFixed(dec)}`;
  }
  function s1KnobArcPath(norm, bipolar) {
    const angle = -135 + clamp(norm, 0, 1) * 270;
    return bipolar ? s1DescribeArc(32, 32, 24.5, 0, angle) : s1DescribeArc(32, 32, 24.5, -135, angle);
  }

  function renderKnobHtml(cfg) {
    const {
      key, label, min, max, step = 1, val, defVal,
      unit = '', log = false, bipolar = false, disabled = false, zeroLabel = '',
      vintage = false, accent = '#559de0',
    } = cfg;
    const norm = s1ValToNorm(val, min, max, log);
    const angle = -135 + norm * 270;
    const trackD = s1DescribeArc(32, 32, 24.5, -135, 135);
    const arcD = s1KnobArcPath(norm, bipolar);
    const def = defVal !== undefined ? defVal : val;
    const txt = s1FmtVal(val, step, unit, bipolar, zeroLabel);

    return `
      <div class="s1-knob-unit${disabled ? ' is-disabled' : ''}">
        <span class="s1-knob-unit__lbl">${esc(label)}</span>
        <div class="s1-knob${vintage ? ' s1-knob--vintage' : ''}"
          style="--knob-col:${esc(accent)}"
          data-knob-key="${esc(key)}"
          data-min="${min}" data-max="${max}" data-step="${step}"
          data-val="${val}" data-def="${def}"
          data-unit="${esc(unit)}"
          data-log="${log ? '1' : '0'}"
          data-bipolar="${bipolar ? '1' : '0'}"
          data-zero="${esc(zeroLabel)}"
          title="上下拖拽 · Shift 精调 · 滚轮 · 双击复位 (${esc(s1FmtVal(def, step, unit, bipolar, zeroLabel))})">
          <svg class="s1-knob__svg" viewBox="0 0 64 64" aria-hidden="true">
            ${S1_TICK_LINES}
            <path class="s1-knob__track" d="${trackD}"></path>
            <path class="s1-knob__arc" d="${arcD}"></path>
          </svg>
          <div class="s1-knob__cap" style="transform:rotate(${angle.toFixed(1)}deg)">
            <span class="s1-knob__ptr"></span>
          </div>
        </div>
        <span class="s1-knob-unit__val">${esc(txt)}</span>
      </div>
    `;
  }

  function updateKnobEl(knobEl, newVal) {
    if (!knobEl) return;
    const min = Number(knobEl.dataset.min), max = Number(knobEl.dataset.max);
    const step = Number(knobEl.dataset.step) || 1;
    const isLog = knobEl.dataset.log === '1', bipolar = knobEl.dataset.bipolar === '1';
    const unit = knobEl.dataset.unit || '', zeroLabel = knobEl.dataset.zero || '';
    const val = clamp(Number(newVal), min, max);
    knobEl.dataset.val = String(val);
    const norm = s1ValToNorm(val, min, max, isLog);
    const angle = -135 + norm * 270;
    const arc = knobEl.querySelector('.s1-knob__arc');
    const cap = knobEl.querySelector('.s1-knob__cap');
    if (arc) arc.setAttribute('d', s1KnobArcPath(norm, bipolar));
    if (cap) cap.style.transform = `rotate(${angle.toFixed(1)}deg)`;
    const readout = knobEl.parentElement && knobEl.parentElement.querySelector('.s1-knob-unit__val');
    if (readout) readout.textContent = s1FmtVal(val, step, unit, bipolar, zeroLabel);
  }

  function bindRotaryKnobs(container, onChange) {
    container.querySelectorAll('.s1-knob[data-knob-key]').forEach((knobEl) => {
      const applyVal = (v) => {
        const min = Number(knobEl.dataset.min), max = Number(knobEl.dataset.max);
        const step = Number(knobEl.dataset.step) || 1, isLog = knobEl.dataset.log === '1';
        const snapped = s1NormToVal(s1ValToNorm(v, min, max, isLog), min, max, step, isLog);
        if (Math.abs(snapped - Number(knobEl.dataset.val)) < 1e-6) return;
        updateKnobEl(knobEl, snapped);
        onChange(knobEl.dataset.knobKey, snapped, knobEl);
      };

      let dragging = false, startY = 0, startNorm = 0;
      knobEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) { applyVal(Number(knobEl.dataset.def)); return; }
        dragging = true;
        startY = e.clientY;
        startNorm = s1ValToNorm(Number(knobEl.dataset.val), Number(knobEl.dataset.min), Number(knobEl.dataset.max), knobEl.dataset.log === '1');
        knobEl.classList.add('is-dragging');
        try { knobEl.setPointerCapture(e.pointerId); } catch {}
      });
      knobEl.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dy = startY - e.clientY;
        const nextNorm = clamp(startNorm + dy / (e.shiftKey ? 720 : 155), 0, 1);
        const min = Number(knobEl.dataset.min), max = Number(knobEl.dataset.max);
        const step = Number(knobEl.dataset.step) || 1, isLog = knobEl.dataset.log === '1';
        const nextVal = s1NormToVal(nextNorm, min, max, step, isLog);
        if (Math.abs(nextVal - Number(knobEl.dataset.val)) >= 1e-6) {
          updateKnobEl(knobEl, nextVal);
          onChange(knobEl.dataset.knobKey, nextVal, knobEl);
        }
      });
      const stopDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        knobEl.classList.remove('is-dragging');
        try { knobEl.releasePointerCapture(e.pointerId); } catch {}
      };
      knobEl.addEventListener('pointerup', stopDrag);
      knobEl.addEventListener('pointercancel', stopDrag);
      knobEl.addEventListener('dblclick', (e) => { e.preventDefault(); applyVal(Number(knobEl.dataset.def)); });
      knobEl.addEventListener('wheel', (e) => {
        e.preventDefault();
        const min = Number(knobEl.dataset.min), max = Number(knobEl.dataset.max);
        const step = Number(knobEl.dataset.step) || 1, isLog = knobEl.dataset.log === '1';
        const dir = e.deltaY < 0 ? 1 : -1;
        if (isLog) {
          const curN = s1ValToNorm(Number(knobEl.dataset.val), min, max, true);
          applyVal(s1NormToVal(curN + dir * (e.shiftKey ? 0.008 : 0.025), min, max, step, true));
        } else {
          applyVal(Number(knobEl.dataset.val) + dir * (e.shiftKey ? step : Math.max(step, (max - min) * 0.025)));
        }
      }, { passive: false });
    });
  }

  /* --------------------------------------------------------------------------
   * 控制台竖向推子曲线（Studio One 音乐对数行程：0 dB 位于约 78% 高度）
   * -------------------------------------------------------------------------- */
  function dbToFaderPos(db) {
    // 0 = bottom (-36 dB), 1 = top (+6 dB), 0 dB -> 0.78
    const v = clamp(Number(db), -36, 6);
    if (v >= 0) return 0.78 + (v / 6) * 0.22;
    return 0.78 * Math.pow((v + 36) / 36, 1.45);
  }
  function faderPosToDb(pos) {
    const p = clamp(pos, 0, 1);
    let db;
    if (p >= 0.78) db = ((p - 0.78) / 0.22) * 6;
    else db = -36 + 36 * Math.pow(p / 0.78, 1 / 1.45);
    return clamp(Math.round(db * 2) / 2, -36, 6);
  }

  /* --------------------------------------------------------------------------
   * DOM 主框架构建（顶部走带 + 上部 Arrange 轨道 + 分割条 + 下部 Console 混音条 + 独立插件窗层）
   * -------------------------------------------------------------------------- */
  function ensureDOM() {
    if (rootEl) return rootEl;
    const el = document.createElement('section');
    el.id = 'lizi-mixsuite';
    el.hidden = true;
    el.setAttribute('aria-label', 'LIZI Mix Suite · Studio One 混音工作站');
    el.innerHTML = `
      <header class="s1-topbar">
        <div class="s1-topbar__left">
          <div class="s1-brand">
            <span class="s1-brand__logo">S1</span>
            <span class="s1-brand__name">LIZI Mix Suite</span>
          </div>
          <span class="s1-status-led" id="ms-pill"><i></i><span id="ms-pill-text">待启用</span></span>
        </div>

        <div class="s1-topbar__center">
          <div class="s1-transport-lcd">
            <button type="button" class="s1-tbtn" id="ms-btn-playpause" title="播放 / 暂停 (Space)">播放</button>
            <button type="button" class="s1-tbtn" id="ms-btn-loop" title="区间循环 Loop (L) · 在时间标尺上拖动框选副歌">循环</button>
            <span class="s1-lcd-time"><span id="ms-time-cur">0:00</span> / <span id="ms-time-dur">0:00</span></span>
            <span class="s1-lcd-sep"></span>
            <span class="s1-lcd-meta" id="ms-track-bpmkey">120 BPM · C 大调</span>
            <span class="s1-lcd-sep"></span>
            <span class="s1-lcd-song" id="ms-track-name">未播放曲目</span>
          </div>
        </div>

        <div class="s1-topbar__right">
          <button type="button" class="s1-btn s1-btn--icon" id="ms-btn-undo" title="撤销 (Ctrl+Z)" disabled>↶</button>
          <button type="button" class="s1-btn s1-btn--icon" id="ms-btn-redo" title="重做 (Ctrl+Y)" disabled>↷</button>
          <select class="s1-select" id="ms-preset-select" title="内置与自定义预设"></select>
          <button type="button" class="s1-btn" id="ms-btn-save-preset" title="将当前混音链保存为我的预设">+存</button>
          <button type="button" class="s1-btn" id="ms-btn-del-preset" title="删除当前自定义预设" style="display:none;">删</button>
          <button type="button" class="s1-btn" id="ms-btn-import-json" title="导入机架 JSON">导入</button>
          <button type="button" class="s1-btn" id="ms-btn-export-json" title="导出机架 JSON">导出</button>
          <button type="button" class="s1-btn" id="ms-btn-ab" title="等响度 A/B 对比原曲">A/B 原曲</button>
          <button type="button" class="s1-btn" id="ms-btn-export">导出 WAV</button>
          <button type="button" class="s1-btn s1-btn--primary" id="ms-btn-power">启用混音台</button>
          <button type="button" class="s1-btn s1-btn--icon" id="ms-btn-close" title="关闭混音台 (Esc)">✕</button>
        </div>
      </header>

      <div id="s1-banner-host"></div>
      <input type="file" id="ms-json-file" accept=".json,application/json" hidden>

      <div class="s1-workspace" id="s1-workspace">
        <section class="s1-arrange" id="s1-arrange"></section>

        <div class="s1-splitter" id="s1-splitter" title="上下拖动调整轨道区与混音台高度">
          <div class="s1-splitter__left">
            <span>Mix Console · 混音台</span>
            <span class="s1-splitter__hint">点击任意轨道 Inserts 插件槽弹出独立硬件窗口 · 支持多开拖动 · 双击推子归零</span>
          </div>
          <div class="s1-splitter__actions">
            <button type="button" class="s1-btn" id="s1-btn-close-wins" style="height:20px;font-size:10.5px;display:none;">关闭全部插件窗</button>
            <button type="button" class="s1-btn" id="ms-btn-reset" style="height:20px;font-size:10.5px;">重置全部</button>
          </div>
        </div>

        <section class="s1-console" id="s1-console"></section>
      </div>

      <div class="s1-windows-layer" id="s1-windows-layer"></div>
    `;
    document.body.appendChild(el);
    rootEl = el;
    bindTopEvents();
    return el;
  }

  function closeAddPopover() {
    if (addPopoverEl) { addPopoverEl.remove(); addPopoverEl = null; }
  }

  function bindTopEvents() {
    rootEl.querySelector('#ms-btn-close').addEventListener('click', close);
    rootEl.querySelector('#ms-btn-playpause').addEventListener('click', () => {
      const P = getPlayer(); if (P && typeof P.toggle === 'function') P.toggle();
    });
    rootEl.querySelector('#ms-btn-loop').addEventListener('click', () => {
      state.loop.enabled = !state.loop.enabled;
      renderTopStatus();
      renderArrange();
    });
    rootEl.querySelector('#ms-btn-undo').addEventListener('click', undoMix);
    rootEl.querySelector('#ms-btn-redo').addEventListener('click', redoMix);
    rootEl.querySelector('#ms-btn-save-preset').addEventListener('click', saveCurrentAsUserPreset);
    rootEl.querySelector('#ms-btn-del-preset').addEventListener('click', deleteActiveUserPreset);
    rootEl.querySelector('#ms-btn-power').addEventListener('click', () => {
      if (state.active) stopMixer(); else startMixPipeline();
    });
    rootEl.querySelector('#ms-btn-ab').addEventListener('click', () => {
      if (!state.active) return;
      state.compareOrig = !state.compareOrig;
      pushConfigToWorklet();
      renderTopStatus();
    });
    rootEl.querySelector('#ms-btn-reset').addEventListener('click', () => {
      openWindows.length = 0;
      resetAll();
    });
    rootEl.querySelector('#s1-btn-close-wins').addEventListener('click', () => {
      openWindows.length = 0;
      renderConsole();
      renderPluginWindows();
    });
    rootEl.querySelector('#ms-btn-export').addEventListener('click', exportMixedWav);
    rootEl.querySelector('#ms-btn-export-json').addEventListener('click', exportRackJson);
    rootEl.querySelector('#ms-btn-import-json').addEventListener('click', () => rootEl.querySelector('#ms-json-file').click());
    rootEl.querySelector('#ms-preset-select').addEventListener('change', (e) => {
      if (e.target.value) {
        openWindows.length = 0;
        applyPreset(e.target.value);
      }
    });
    rootEl.querySelector('#ms-json-file').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        openWindows.length = 0;
        importRackJsonObj(JSON.parse(await f.text()));
      } catch (err) {
        state.error = `导入预设失败：${err && err.message ? err.message : err}`;
        renderTopStatus();
      }
    });

    // 中部 Arrange / Console 高度可拖动分割条
    const splitter = rootEl.querySelector('#s1-splitter');
    const arrange = rootEl.querySelector('#s1-arrange');
    const workspace = rootEl.querySelector('#s1-workspace');
    splitter.addEventListener('pointerdown', (e) => {
      if (e.target && e.target.closest('button')) return;
      e.preventDefault();
      const startY = e.clientY;
      const startH = arrange.getBoundingClientRect().height;
      const totalH = workspace.getBoundingClientRect().height;
      const onMove = (ev) => {
        const nextH = clamp(startH + (ev.clientY - startY), 140, Math.max(180, totalH - 250));
        arrange.style.flex = `0 0 ${Math.round(nextH)}px`;
        invalidateWaveDraw();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        invalidateWaveDraw();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    document.addEventListener('pointerdown', (e) => {
      if (addPopoverEl && !addPopoverEl.contains(e.target) && !(e.target && e.target.closest('.s1-ch-add-btn'))) {
        closeAddPopover();
      }
    });
    // Studio One 常用 DAW 快捷键：Space 播停 / L 循环 / Ctrl+Z 撤销 / Ctrl+Y 重做 / Esc 关闭
    document.addEventListener('keydown', (e) => {
      if (!state.open) return;
      const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Escape') { close(); return; }
      if (e.code === 'Space') {
        e.preventDefault();
        const P = getPlayer(); if (P && typeof P.toggle === 'function') P.toggle();
        return;
      }
      if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        state.loop.enabled = !state.loop.enabled;
        renderTopStatus();
        renderArrange();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoMix(); }
        else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redoMix(); }
      }
    });
    window.addEventListener('resize', invalidateWaveDraw);
    window.addEventListener('mousemove', onEqMouseMove);
    window.addEventListener('mouseup', onEqMouseUp);
    refreshPresetSelectOptions();
    updateUndoRedoButtons();
  }

  function renderTopStatus() {
    if (!rootEl) return;
    const pill = rootEl.querySelector('#ms-pill'), pillText = rootEl.querySelector('#ms-pill-text');
    pill.classList.remove('is-ok', 'is-busy', 'is-err');
    if (state.error) { pill.classList.add('is-err'); pillText.textContent = '异常'; }
    else if (state.exporting) { pill.classList.add('is-busy'); pillText.textContent = `导出 ${state.progressPct}%`; }
    else if (state.active && state.runningSep) { pill.classList.add('is-busy'); pillText.textContent = `GPU 分轨 ${state.progressPct}%`; }
    else if (state.active) { pill.classList.add('is-ok'); pillText.textContent = state.compareOrig ? 'A 原曲' : 'B 混音中'; }
    else { pillText.textContent = '待启用'; }

    refreshPresetSelectOptions();
    updateUndoRedoButtons();
    const loopBtn = rootEl.querySelector('#ms-btn-loop');
    if (loopBtn) loopBtn.classList.toggle('is-loop', !!state.loop.enabled);

    const powerBtn = rootEl.querySelector('#ms-btn-power');
    powerBtn.textContent = state.active ? '停用混音台' : '启用混音台';
    powerBtn.className = `s1-btn ${state.active ? 's1-btn--danger' : 's1-btn--primary'}`;

    const abBtn = rootEl.querySelector('#ms-btn-ab');
    abBtn.disabled = !state.active;
    abBtn.classList.toggle('s1-btn--active', state.active && state.compareOrig);
    abBtn.textContent = state.compareOrig ? '正在听原曲' : 'A/B 原曲';

    const exportBtn = rootEl.querySelector('#ms-btn-export');
    exportBtn.disabled = state.exporting || !state.trackKey || state.useSwapVocal;
    exportBtn.title = state.useSwapVocal ? AI_PREVIEW_ONLY : '导出普通混音 WAV';
    exportBtn.textContent = state.useSwapVocal ? 'AI 仅试听' : '导出 WAV';
    if (isUsingAiVoice()) pillText.textContent = 'AI 合成人声';
    window.LIZI_VOICE_SWAP?.refreshAiLabel?.();

    const bannerHost = rootEl.querySelector('#s1-banner-host');
    if (bannerHost) {
      if (state.error) {
        bannerHost.innerHTML = `<div class="s1-banner s1-banner--err"><span>${esc(state.error)}</span></div>`;
      } else if (state.info) {
        bannerHost.innerHTML = `
          <div class="s1-banner s1-banner--ok">
            <span>${esc(state.info)}</span>
            ${state.lastExportPath ? '<button type="button" class="s1-btn" id="ms-btn-open-folder" style="height:22px;">打开所在文件夹</button>' : ''}
          </div>
        `;
        const openBtn = bannerHost.querySelector('#ms-btn-open-folder');
        if (openBtn) {
          openBtn.addEventListener('click', () => {
            const api = (window.__desktop && window.__desktop.voiceSwap) || (window.__desktop && window.__desktop.remix);
            if (api && api.openFolder && state.lastExportPath) api.openFolder(state.lastExportPath);
          });
        }
      } else if (state.runningSep || state.exporting) {
        bannerHost.innerHTML = `<div class="s1-banner s1-banner--info"><span>${esc(state.phaseText)}</span></div>`;
      } else {
        bannerHost.innerHTML = '';
      }
    }
  }

  function renderTrackCard() {
    if (!rootEl) return;
    const nameEl = rootEl.querySelector('#ms-track-name');
    if (nameEl) nameEl.textContent = state.trackName || '未播放曲目';
    const durEl = rootEl.querySelector('#ms-time-dur');
    if (durEl) durEl.textContent = fmtTime(state.trackDuration);
    const metaInfo = rootEl.querySelector('#ms-track-bpmkey');
    if (metaInfo) metaInfo.textContent = `${state.songBpm} BPM · ${state.songKeyName}`;
    const playBtn = rootEl.querySelector('#ms-btn-playpause');
    if (playBtn) {
      const P = getPlayer(), a = P && P.audio;
      const playing = !!(a && !a.paused);
      playBtn.textContent = playing ? '暂停' : '播放';
      playBtn.classList.toggle('is-playing', playing);
    }
  }

  /* --------------------------------------------------------------------------
   * 上部 Arrange 多轨区渲染与时间轴交互
   * -------------------------------------------------------------------------- */
  function renderArrange() {
    if (!rootEl) return;
    invalidateWaveDraw();
    const arrange = rootEl.querySelector('#s1-arrange');
    const vsData = getAvailableVoiceSwapData();
    const l0 = Math.min(state.loop.startRatio, state.loop.endRatio) * 100;
    const l1 = Math.max(state.loop.startRatio, state.loop.endRatio) * 100;
    const loopBarHtml = `<div class="s1-loop-bar ${state.loop.enabled ? 'is-on' : ''}" id="s1-loop-bar" style="left:${l0.toFixed(2)}%;width:${Math.max(0.5, l1 - l0).toFixed(2)}%;"></div>`;
    const loopShadeHtml = state.loop.enabled
      ? `<div class="s1-loop-shade" style="left:${l0.toFixed(2)}%;width:${Math.max(0.5, l1 - l0).toFixed(2)}%;"></div>`
      : '';

    arrange.innerHTML = `
      <div class="s1-ruler-row">
        <div class="s1-ruler-corner">
          <span>TRACKS · 轨道区</span>
          <span>${state.songBpm} BPM</span>
        </div>
        <div class="s1-ruler-track" id="s1-ruler-track" title="单击跳转播放 · 拖拽框选 A-B 副歌循环区">
          <canvas class="s1-ruler-canvas" id="s1-ruler-canvas"></canvas>
          ${loopBarHtml}
        </div>
      </div>

      <div class="s1-tracks-wrap" id="s1-tracks-wrap">
        <div class="s1-playhead" id="s1-playhead"></div>

        <div class="s1-track-row ${state.selectedBus === 'vocal' ? 'is-selected' : ''}" data-trk-bus="vocal">
          <div class="s1-track-head" style="--trk-col:var(--s1-vocal)">
            <div class="s1-track-head__top">
              <span class="s1-track-name"><span class="s1-track-idx">01</span> Vocal 人声</span>
              <div class="s1-ms-btns">
                <button type="button" class="s1-ms-btn ${state.mixer.vocalMute ? 'is-mute' : ''}" data-mute="vocal" title="静音">M</button>
                <button type="button" class="s1-ms-btn ${state.mixer.vocalSolo ? 'is-solo' : ''}" data-solo="vocal" title="独奏">S</button>
              </div>
            </div>
            <div class="s1-track-head__sub">
              <span>${(state.racks.vocal || []).length} 个插件</span>
              ${vsData ? `
                <div class="s1-vsrc-pill">
                  <button type="button" class="${!state.useSwapVocal ? 'is-on' : ''}" data-vsrc="orig">原唱</button>
                  <button type="button" class="${state.useSwapVocal ? 'is-on' : ''}" data-vsrc="swap">AI换声</button>
                </div>
              ` : `<span>${fmtDb(state.mixer.vocalDb)}</span>`}
            </div>
          </div>
          <div class="s1-track-lane" data-scrub-lane="1">
            ${loopShadeHtml}
            <canvas class="s1-wave-canvas" id="s1-wave-vocal"></canvas>
          </div>
        </div>

        <div class="s1-track-row ${state.selectedBus === 'inst' ? 'is-selected' : ''}" data-trk-bus="inst">
          <div class="s1-track-head" style="--trk-col:var(--s1-inst)">
            <div class="s1-track-head__top">
              <span class="s1-track-name"><span class="s1-track-idx">02</span> Inst 伴奏</span>
              <div class="s1-ms-btns">
                <button type="button" class="s1-ms-btn ${state.mixer.instMute ? 'is-mute' : ''}" data-mute="inst" title="静音">M</button>
                <button type="button" class="s1-ms-btn ${state.mixer.instSolo ? 'is-solo' : ''}" data-solo="inst" title="独奏">S</button>
              </div>
            </div>
            <div class="s1-track-head__sub">
              <span>${(state.racks.inst || []).length} 个插件</span>
              <span>${fmtDb(state.mixer.instDb)}</span>
            </div>
          </div>
          <div class="s1-track-lane" data-scrub-lane="1">
            ${loopShadeHtml}
            <canvas class="s1-wave-canvas" id="s1-wave-inst"></canvas>
          </div>
        </div>

        <div class="s1-track-row ${state.selectedBus === 'master' ? 'is-selected' : ''}" data-trk-bus="master">
          <div class="s1-track-head" style="--trk-col:var(--s1-master)">
            <div class="s1-track-head__top">
              <span class="s1-track-name"><span class="s1-track-idx">03</span> Master 母带</span>
              <span style="font-family:var(--s1-mono);font-size:10px;color:#c9a675;" id="s1-trk-master-lufs">${state.telemetry.lufsMix.toFixed(1)} LUFS</span>
            </div>
            <div class="s1-track-head__sub">
              <span>${(state.racks.master || []).length} 个插件</span>
              <span>${fmtDb(state.mixer.masterDb)}</span>
            </div>
          </div>
          <div class="s1-track-lane" data-scrub-lane="1">
            ${loopShadeHtml}
            <canvas class="s1-wave-canvas" id="s1-wave-master"></canvas>
          </div>
        </div>
      </div>
    `;

    // 轨道头点击选中、M/S、原唱/AI切换
    arrange.querySelectorAll('.s1-track-head').forEach((hd) => {
      hd.addEventListener('click', (e) => {
        if (e.target && e.target.closest('button')) return;
        const row = hd.closest('[data-trk-bus]');
        if (row) { state.selectedBus = row.dataset.trkBus; renderArrange(); renderConsole(); }
      });
    });
    arrange.querySelectorAll('[data-mute]').forEach((btn) => btn.addEventListener('click', () => {
      recordUndoPoint(true);
      if (btn.dataset.mute === 'vocal') state.mixer.vocalMute = !state.mixer.vocalMute;
      else state.mixer.instMute = !state.mixer.instMute;
      pushConfigToWorklet(); scheduleSongAutoSave(); renderArrange(); renderConsole();
    }));
    arrange.querySelectorAll('[data-solo]').forEach((btn) => btn.addEventListener('click', () => {
      recordUndoPoint(true);
      if (btn.dataset.solo === 'vocal') state.mixer.vocalSolo = !state.mixer.vocalSolo;
      else state.mixer.instSolo = !state.mixer.instSolo;
      pushConfigToWorklet(); scheduleSongAutoSave(); renderArrange(); renderConsole();
    }));
    arrange.querySelectorAll('[data-vsrc]').forEach((btn) => btn.addEventListener('click', () => {
      if (state.exporting) return;
      if (state.error === AI_PREVIEW_ONLY) state.error = '';
      state.useSwapVocal = btn.dataset.vsrc === 'swap';
      if (state.useSwapVocal) syncVoiceSwapChunksIntoWorklet();
      pushConfigToWorklet(); renderArrange(); renderTopStatus();
    }));

    const seekAt = (clientX, targetEl) => {
      const P = getPlayer(), a = P && P.audio;
      if (!a || !Number.isFinite(a.duration) || a.duration <= 0) return;
      const rect = targetEl.getBoundingClientRect();
      a.currentTime = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1) * a.duration;
      pushClockSync(true);
    };

    // 时间标尺：单击跳转，横向拖拽 >10px 框选 A-B 循环区并自动开启循环！
    const rulerTrack = arrange.querySelector('#s1-ruler-track');
    if (rulerTrack) {
      rulerTrack.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const rect = rulerTrack.getBoundingClientRect();
        const startX = e.clientX;
        const r0 = clamp((startX - rect.left) / Math.max(1, rect.width), 0, 1);
        let draggedLoop = false;
        const loopBar = arrange.querySelector('#s1-loop-bar');
        const onMove = (ev) => {
          if (Math.abs(ev.clientX - startX) > 10) {
            draggedLoop = true;
            const r1 = clamp((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
            state.loop.startRatio = Math.min(r0, r1);
            state.loop.endRatio = Math.max(r0, r1);
            state.loop.enabled = true;
            if (loopBar) {
              loopBar.classList.add('is-on');
              loopBar.style.left = `${(state.loop.startRatio * 100).toFixed(2)}%`;
              loopBar.style.width = `${Math.max(0.5, (state.loop.endRatio - state.loop.startRatio) * 100).toFixed(2)}%`;
            }
          }
        };
        const onUp = (ev) => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          if (draggedLoop) {
            const P = getPlayer(), a = P && P.audio;
            if (a && Number.isFinite(a.duration) && a.duration > 0) {
              a.currentTime = state.loop.startRatio * a.duration;
              pushClockSync(true);
            }
            renderTopStatus();
            renderArrange();
          } else {
            seekAt(ev.clientX, rulerTrack);
          }
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });
    }

    // 任意波形轨点击/拖动定位播放头
    arrange.querySelectorAll('[data-scrub-lane]').forEach((el) => {
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        seekAt(e.clientX, el);
        const onMove = (ev) => seekAt(ev.clientX, el);
        const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });
    });
  }

  /* --------------------------------------------------------------------------
   * 下部 Studio One Console 竖向混音条渲染（一轨一轨并排！）
   * -------------------------------------------------------------------------- */
  function isSlotWinOpen(slotId) {
    return openWindows.some((w) => w.slotId === slotId);
  }

  function openPluginWindow(bus, slotId) {
    const existing = openWindows.find((w) => w.slotId === slotId);
    if (existing) {
      existing.bus = bus;
      existing.z = ++winZSeq;
      state.selectedBus = bus;
      state.selectedSlotId = slotId;
      pushConfigToWorklet();
      renderConsole();
      renderPluginWindows();
      return;
    }
    const slot = getSlotByBusAndId(bus, slotId);
    if (!slot) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const winW = slot.type === 'eq' ? 700 : (slot.type === 'comp' ? 620 : 540);
    const idx = openWindows.length;
    const x = clamp(Math.round((vw - winW) * 0.5) + (idx % 4) * 32 - 30, 18, Math.max(24, vw - winW - 18));
    const y = clamp(24 + (idx % 4) * 28, 12, Math.max(24, vh - 460));
    openWindows.push({ bus, slotId, x, y, z: ++winZSeq, eqBand: 4 });
    state.selectedBus = bus;
    state.selectedSlotId = slotId;
    pushConfigToWorklet();
    renderConsole();
    renderPluginWindows();
  }

  function closePluginWindow(slotId) {
    const idx = openWindows.findIndex((w) => w.slotId === slotId);
    if (idx >= 0) {
      const wObj = openWindows[idx];
      const slot = getSlotByBusAndId(wObj.bus, wObj.slotId);
      if (slot && slot.type === 'eq' && slot.params.soloBand >= 0) {
        slot.params.soloBand = -1;
        pushConfigToWorklet();
      }
      openWindows.splice(idx, 1);
    }
    renderConsole();
    renderPluginWindows();
  }

  function openAddPluginMenu(bus, anchorBtn) {
    closeAddPopover();
    const pop = document.createElement('div');
    pop.className = 's1-add-popover';
    pop.innerHTML = `
      <div class="s1-add-popover__grp">核心混音 8 件套</div>
      ${PLUGIN_ORDER.filter((t) => PLUGIN_META[t].tier === 1).map((t) => `
        <button type="button" class="s1-add-popover__item" data-add-type="${t}">
          <strong>${esc(PLUGIN_META[t].name)}</strong>
          <span>${esc(PLUGIN_META[t].short)}</span>
        </button>
      `).join('')}
      <div class="s1-add-popover__grp">创意精修 4 件套</div>
      ${PLUGIN_ORDER.filter((t) => PLUGIN_META[t].tier === 2).map((t) => `
        <button type="button" class="s1-add-popover__item" data-add-type="${t}">
          <strong>${esc(PLUGIN_META[t].name)}</strong>
          <span>${esc(PLUGIN_META[t].short)}</span>
        </button>
      `).join('')}
    `;
    document.body.appendChild(pop);
    const rect = anchorBtn.getBoundingClientRect();
    const popH = Math.min(360, pop.scrollHeight || 320);
    const left = clamp(rect.left, 8, (window.innerWidth || 1280) - 252);
    const top = (rect.bottom + popH + 8 < (window.innerHeight || 800))
      ? rect.bottom + 4
      : Math.max(52, rect.top - popH - 4);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    pop.querySelectorAll('[data-add-type]').forEach((item) => {
      item.addEventListener('click', () => {
        recordUndoPoint(true);
        const slot = createPluginSlot(item.dataset.addType, null, bus);
        state.racks[bus].push(slot);
        closeAddPopover();
        pushConfigToWorklet();
        scheduleSongAutoSave();
        renderArrange();
        openPluginWindow(bus, slot.id);
      });
    });
    addPopoverEl = pop;
  }

  function renderConsole() {
    if (!rootEl) return;
    const con = rootEl.querySelector('#s1-console');
    const closeWinsBtn = rootEl.querySelector('#s1-btn-close-wins');
    if (closeWinsBtn) {
      closeWinsBtn.style.display = openWindows.length ? '' : 'none';
      closeWinsBtn.textContent = `关闭插件窗 (${openWindows.length})`;
    }

    const renderInsertList = (bus, rack) => rack.map((s) => {
      const meta = PLUGIN_META[s.type] || { name: s.type };
      return `
        <div class="s1-ins-slot ${isSlotWinOpen(s.id) ? 'is-open' : ''} ${!s.enabled ? 'is-bypassed' : ''}"
          draggable="true" data-ins-bus="${bus}" data-ins-id="${esc(s.id)}" title="点击弹出独立插件窗 · 拖拽可排序或跨轨移动">
          <button type="button" class="s1-ins-pwr ${s.enabled ? 'is-on' : ''}" data-tog-bus="${bus}" data-tog-id="${esc(s.id)}" title="开关此插件"></button>
          <span class="s1-ins-name">${esc(meta.name)}</span>
          <button type="button" class="s1-ins-del" data-del-bus="${bus}" data-del-id="${esc(s.id)}" title="移除">×</button>
        </div>
      `;
    }).join('') || '<div class="s1-ins-empty">点右上 + 添加插件</div>';

    const fmtPan = (v) => {
      const p = Math.round(clamp(v || 0, -1, 1) * 100);
      if (Math.abs(p) < 2) return 'C';
      return p < 0 ? `L${Math.abs(p)}` : `R${p}`;
    };

    const renderMeterBlock = (busKey) => `
      <div class="s1-vmeter-wrap">
        <div class="s1-clip-led ${meterState[busKey] && meterState[busKey].clip ? 'is-clipped' : ''}" id="s1-clip-${busKey}" data-clear-clip="${busKey}" title="削波 Clip 指示灯（点击清除）"></div>
        <div class="s1-vmeter">
          <div class="s1-vmeter__col"><div class="s1-vmeter__bar" id="s1-vm-${busKey}-l"></div><div class="s1-vmeter__hold" id="s1-vm-${busKey}-hl"></div></div>
          <div class="s1-vmeter__col"><div class="s1-vmeter__bar" id="s1-vm-${busKey}-r"></div><div class="s1-vmeter__hold" id="s1-vm-${busKey}-hr"></div></div>
        </div>
      </div>
    `;

    const renderAudioChannel = (bus, title, sub, colVar) => {
      const isV = bus === 'vocal', isM = bus === 'master';
      const dbVal = isV ? state.mixer.vocalDb : (isM ? state.mixer.masterDb : state.mixer.instDb);
      const panVal = isV ? (state.mixer.vocalPan || 0) : (state.mixer.instPan || 0);
      const muteOn = isV ? state.mixer.vocalMute : state.mixer.instMute;
      const soloOn = isV ? state.mixer.vocalSolo : state.mixer.instSolo;
      const sendA = isV ? state.mixer.vocalSendA : state.mixer.instSendA;
      const sendB = isV ? state.mixer.vocalSendB : state.mixer.instSendB;
      const faderPct = (1 - dbToFaderPos(dbVal)) * 100;
      const zeroPct = (1 - dbToFaderPos(0)) * 100;
      const panLeft = panVal >= 0 ? 50 : (50 + panVal * 50);
      const panWidth = Math.abs(panVal) * 50;

      return `
        <div class="s1-ch ${isM ? 's1-ch--master' : ''} ${state.selectedBus === bus ? 'is-selected' : ''}" data-ch-bus="${bus}">
          <div class="s1-ch-sec-head">
            <span>Inserts</span>
            <button type="button" class="s1-ch-add-btn" data-add-bus="${bus}" title="添加混音插件">+</button>
          </div>
          <div class="s1-inserts" data-drop-bus="${bus}">
            ${renderInsertList(bus, state.racks[bus] || [])}
          </div>

          <div class="s1-ch-sec-head"><span>${isM ? 'Loudness' : 'Sends'}</span></div>
          <div class="s1-sends">
            ${isM ? `
              <div class="s1-fx-info">
                <span>混音 <b id="s1-master-lufs">${state.telemetry.lufsMix.toFixed(1)} LUFS</b></span>
                <span>补偿 <b id="s1-master-match">${state.telemetry.matchDb > 0 ? '+' : ''}${state.telemetry.matchDb.toFixed(1)} dB</b></span>
              </div>
            ` : `
              <div class="s1-send-bar" data-send-kind="sendA" data-send-bus="${bus}" data-val="${sendA}" title="左右拖拽调节 Space 混响发送量 · 双击归零">
                <div class="s1-send-bar__fill" style="width:${(sendA / 60 * 100).toFixed(1)}%"></div>
                <span class="s1-send-bar__name">FX Space</span>
                <span class="s1-send-bar__val">${sendA}%</span>
              </div>
              <div class="s1-send-bar" data-send-kind="sendB" data-send-bus="${bus}" data-val="${sendB}" title="左右拖拽调节 Echo 回声发送量 · 双击归零">
                <div class="s1-send-bar__fill" style="width:${(sendB / 60 * 100).toFixed(1)}%"></div>
                <span class="s1-send-bar__name">FX Echo</span>
                <span class="s1-send-bar__val">${sendB}%</span>
              </div>
            `}
          </div>

          ${!isM ? `
            <div class="s1-pan-wrap">
              <div class="s1-pan-bar" data-pan-bus="${bus}" data-val="${panVal}" title="左右拖拽声像 Pan · 双击居中 C">
                <span class="s1-pan-bar__mid"></span>
                <span class="s1-pan-bar__fill" style="left:${panLeft.toFixed(1)}%;width:${panWidth.toFixed(1)}%;"></span>
                <span class="s1-pan-bar__lbl">${fmtPan(panVal)}</span>
              </div>
            </div>
          ` : ''}

          <div class="s1-fader-zone">
            <div class="s1-db-scale">
              <span>+6</span><span>0</span><span>-6</span><span>-12</span><span>-24</span><span>-∞</span>
            </div>
            <div class="s1-vfader" data-vfader-bus="${bus}" data-val="${dbVal}" title="上下拖拽推子 · Shift 精调 · 双击回 0.0 dB">
              <div class="s1-vfader__slot"></div>
              <div class="s1-vfader__zero" style="top:${zeroPct.toFixed(1)}%"></div>
              <div class="s1-vfader__cap" style="top:${faderPct.toFixed(1)}%"></div>
            </div>
            ${renderMeterBlock(bus)}
          </div>

          <div class="s1-ch-ctrl">
            <span class="s1-ch-db" id="s1-ch-db-${bus}">${fmtDb(dbVal)}</span>
            ${isM ? `
              <button type="button" class="s1-mono-btn ${state.mixer.masterMono ? 'is-on' : ''}" id="s1-btn-mono" title="单声道相位检查（不影响 WAV 导出）">MONO</button>
            ` : `
              <div class="s1-ms-btns">
                <button type="button" class="s1-ms-btn ${muteOn ? 'is-mute' : ''}" data-mute="${bus}">M</button>
                <button type="button" class="s1-ms-btn ${soloOn ? 'is-solo' : ''}" data-solo="${bus}">S</button>
              </div>
            `}
          </div>
          <div class="s1-ch-foot" style="--ch-col:${colVar}">
            <span>${title}</span>
            <small>${sub}</small>
          </div>
        </div>
      `;
    };

    const renderFxChannel = (busKey, title, slotObj, infoLine1, infoLine2) => {
      const mixVal = (slotObj && slotObj.params && slotObj.params.mix != null) ? slotObj.params.mix : 100;
      const pct = (1 - clamp(mixVal / 100, 0, 1)) * 100;
      return `
        <div class="s1-ch ${state.selectedBus === busKey ? 'is-selected' : ''}" data-ch-bus="${busKey}">
          <div class="s1-ch-sec-head"><span>FX Insert</span></div>
          <div class="s1-inserts">
            <div class="s1-ins-slot ${isSlotWinOpen(slotObj.id) ? 'is-open' : ''} ${!slotObj.enabled ? 'is-bypassed' : ''}"
              data-ins-bus="${busKey}" data-ins-id="${esc(slotObj.id)}" title="点击打开独立效果器窗口">
              <button type="button" class="s1-ins-pwr ${slotObj.enabled ? 'is-on' : ''}" data-fx-pwr="${busKey}" title="开关此发送效果"></button>
              <span class="s1-ins-name">${esc(PLUGIN_META[slotObj.type].name)}</span>
            </div>
          </div>

          <div class="s1-ch-sec-head"><span>Parameters</span></div>
          <div class="s1-sends">
            <div class="s1-fx-info">
              <span>${esc(infoLine1)}</span>
              <span>${esc(infoLine2)}</span>
            </div>
          </div>

          <div class="s1-fader-zone">
            <div class="s1-db-scale">
              <span>100</span><span>75</span><span>50</span><span>25</span><span>0%</span>
            </div>
            <div class="s1-vfader" data-fx-fader="${busKey}" data-val="${mixVal}" title="上下拖拽调节 FX 总返回电平 · 双击回 100%">
              <div class="s1-vfader__slot"></div>
              <div class="s1-vfader__cap" style="top:${pct.toFixed(1)}%"></div>
            </div>
            ${renderMeterBlock(busKey)}
          </div>

          <div class="s1-ch-ctrl">
            <span class="s1-ch-db" id="s1-fx-val-${busKey}">${Math.round(mixVal)}%</span>
            <button type="button" class="s1-ms-btn ${slotObj.enabled ? 'is-mute' : ''}" data-fx-pwr="${busKey}" style="width:auto;padding:0 6px;">${slotObj.enabled ? 'ON' : 'OFF'}</button>
          </div>
          <div class="s1-ch-foot" style="--ch-col:var(--s1-fx)">
            <span>${title}</span>
            <small>FX BUS</small>
          </div>
        </div>
      `;
    };

    const spA = state.sendA || createPluginSlot('space', null, 'send');
    const spB = state.sendB || createPluginSlot('echo', null, 'send');

    con.innerHTML = `
      <div class="s1-console__channels">
        ${renderAudioChannel('vocal', 'Vocal', 'AUDIO 01', 'var(--s1-vocal)')}
        ${renderAudioChannel('inst', 'Inst', 'AUDIO 02', 'var(--s1-inst)')}
        ${renderFxChannel('sendA', 'FX Space', spA, `${(spA.params.spaceType || 'plate').toUpperCase()} · ${Number(spA.params.decay || 1.5).toFixed(1)}s`, `Pre-Delay ${spA.params.preDelay || 0}ms`)}
        ${renderFxChannel('sendB', 'FX Echo', spB, `${spB.params.note || '1/8D'} · ${state.songBpm} BPM`, `Duck ${spB.params.duck ?? 48}%`)}
        <div class="s1-console__spacer"></div>
        ${renderAudioChannel('master', 'Main', 'MASTER', 'var(--s1-master)')}
      </div>
    `;

    bindConsoleEvents(con);
  }

  function bindConsoleEvents(con) {
    // 1. 添加插件 + 弹窗
    con.querySelectorAll('[data-add-bus]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openAddPluginMenu(btn.dataset.addBus, btn);
      });
    });

    // 2. 点击任意插件槽 -> 弹出独立浮动插件窗口！支持拖拽排序与跨轨移动
    con.querySelectorAll('.s1-ins-slot').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target && e.target.closest('button')) return;
        openPluginWindow(row.dataset.insBus, row.dataset.insId);
      });
      if (row.getAttribute('draggable') === 'true') {
        row.addEventListener('dragstart', (e) => {
          dragSlot = { bus: row.dataset.insBus, id: row.dataset.insId };
          row.classList.add('is-dragging');
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
        });
        row.addEventListener('dragend', () => {
          dragSlot = null;
          con.querySelectorAll('.is-dragging, .is-drag-over').forEach((n) => n.classList.remove('is-dragging', 'is-drag-over'));
        });
        row.addEventListener('dragover', (e) => {
          if (!dragSlot) return;
          e.preventDefault();
          row.classList.add('is-drag-over');
        });
        row.addEventListener('dragleave', () => row.classList.remove('is-drag-over'));
        row.addEventListener('drop', (e) => {
          e.preventDefault(); e.stopPropagation();
          row.classList.remove('is-drag-over');
          if (!dragSlot) return;
          const srcRack = state.racks[dragSlot.bus], dstBus = row.dataset.insBus, dstRack = state.racks[dstBus];
          if (!srcRack || !dstRack) return;
          const sIdx = srcRack.findIndex((x) => x.id === dragSlot.id);
          const dIdx = dstRack.findIndex((x) => x.id === row.dataset.insId);
          if (sIdx < 0 || dIdx < 0) return;
          const [item] = srcRack.splice(sIdx, 1);
          dstRack.splice(dIdx, 0, item);
          const win = openWindows.find((w) => w.slotId === item.id);
          if (win) win.bus = dstBus;
          dragSlot = null;
          pushConfigToWorklet(); renderArrange(); renderConsole(); renderPluginWindows();
        });
      }
    });

    con.querySelectorAll('.s1-inserts[data-drop-bus]').forEach((listEl) => {
      listEl.addEventListener('dragover', (e) => { if (dragSlot) e.preventDefault(); });
      listEl.addEventListener('drop', (e) => {
        if (!dragSlot || (e.target && e.target.closest('.s1-ins-slot'))) return;
        e.preventDefault();
        const srcRack = state.racks[dragSlot.bus], dstBus = listEl.dataset.dropBus, dstRack = state.racks[dstBus];
        if (!srcRack || !dstRack) return;
        const sIdx = srcRack.findIndex((x) => x.id === dragSlot.id);
        if (sIdx < 0) return;
        const [item] = srcRack.splice(sIdx, 1);
        dstRack.push(item);
        const win = openWindows.find((w) => w.slotId === item.id);
        if (win) win.bus = dstBus;
        dragSlot = null;
        pushConfigToWorklet(); renderArrange(); renderConsole(); renderPluginWindows();
      });
    });

    con.querySelectorAll('[data-tog-id]').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const slot = (state.racks[btn.dataset.togBus] || []).find((x) => x.id === btn.dataset.togId);
      if (slot) { slot.enabled = !slot.enabled; pushConfigToWorklet(); renderConsole(); renderPluginWindows(); }
    }));
    con.querySelectorAll('[data-del-id]').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const bus = btn.dataset.delBus, rack = state.racks[bus]; if (!Array.isArray(rack)) return;
      const idx = rack.findIndex((x) => x.id === btn.dataset.delId);
      if (idx >= 0) {
        rack.splice(idx, 1);
        closePluginWindow(btn.dataset.delId);
        pushConfigToWorklet(); renderArrange(); renderConsole();
      }
    }));
    con.querySelectorAll('[data-fx-pwr]').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const obj = btn.dataset.fxPwr === 'sendA' ? state.sendA : state.sendB;
      if (obj) { obj.enabled = !obj.enabled; pushConfigToWorklet(); renderConsole(); renderPluginWindows(); }
    }));

    // 3. M / S 按钮
    con.querySelectorAll('[data-mute]').forEach((btn) => btn.addEventListener('click', () => {
      if (btn.dataset.mute === 'vocal') state.mixer.vocalMute = !state.mixer.vocalMute;
      else state.mixer.instMute = !state.mixer.instMute;
      pushConfigToWorklet(); renderArrange(); renderConsole();
    }));
    con.querySelectorAll('[data-solo]').forEach((btn) => btn.addEventListener('click', () => {
      if (btn.dataset.solo === 'vocal') state.mixer.vocalSolo = !state.mixer.vocalSolo;
      else state.mixer.instSolo = !state.mixer.instSolo;
      pushConfigToWorklet(); renderArrange(); renderConsole();
    }));

    // 4. Studio One 水平 Sends 发送推条（左右拖调节，双击归零）
    con.querySelectorAll('.s1-send-bar').forEach((bar) => {
      const applySend = (val) => {
        const v = clamp(Math.round(val), 0, 60);
        bar.dataset.val = String(v);
        const kind = bar.dataset.sendKind, bus = bar.dataset.sendBus;
        if (kind === 'sendA') { if (bus === 'vocal') state.mixer.vocalSendA = v; else state.mixer.instSendA = v; }
        else { if (bus === 'vocal') state.mixer.vocalSendB = v; else state.mixer.instSendB = v; }
        bar.querySelector('.s1-send-bar__fill').style.width = `${(v / 60 * 100).toFixed(1)}%`;
        bar.querySelector('.s1-send-bar__val').textContent = `${v}%`;
        state.presetId = '';
        pushConfigToWorklet();
      };
      bar.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const rect = bar.getBoundingClientRect();
        const updateFromX = (cx) => applySend(((cx - rect.left) / Math.max(1, rect.width)) * 60);
        updateFromX(e.clientX);
        try { bar.setPointerCapture(e.pointerId); } catch {}
        const onMove = (ev) => updateFromX(ev.clientX);
        const onUp = (ev) => {
          bar.removeEventListener('pointermove', onMove);
          bar.removeEventListener('pointerup', onUp);
          try { bar.releasePointerCapture(ev.pointerId); } catch {}
        };
        bar.addEventListener('pointermove', onMove);
        bar.addEventListener('pointerup', onUp);
      });
      bar.addEventListener('dblclick', () => { recordUndoPoint(true); applySend(0); scheduleSongAutoSave(); });
    });

    // 4B. Studio One Pan 水平声像条（左右拖拽，双击居中 C）
    con.querySelectorAll('.s1-pan-bar').forEach((bar) => {
      const bus = bar.dataset.panBus;
      const fill = bar.querySelector('.s1-pan-bar__fill');
      const lbl = bar.querySelector('.s1-pan-bar__lbl');
      const applyPan = (val) => {
        const v = clamp(Math.round(val * 100) / 100, -1, 1);
        const snapped = Math.abs(v) < 0.03 ? 0 : v;
        bar.dataset.val = String(snapped);
        if (bus === 'vocal') state.mixer.vocalPan = snapped; else state.mixer.instPan = snapped;
        if (fill) {
          fill.style.left = `${(snapped >= 0 ? 50 : 50 + snapped * 50).toFixed(1)}%`;
          fill.style.width = `${(Math.abs(snapped) * 50).toFixed(1)}%`;
        }
        if (lbl) {
          const p = Math.round(snapped * 100);
          lbl.textContent = p === 0 ? 'C' : (p < 0 ? `L${Math.abs(p)}` : `R${p}`);
        }
        state.presetId = '';
        pushConfigToWorklet();
      };
      bar.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        recordUndoPoint();
        const rect = bar.getBoundingClientRect();
        const upd = (cx) => applyPan(((cx - rect.left) / Math.max(1, rect.width)) * 2 - 1);
        upd(e.clientX);
        try { bar.setPointerCapture(e.pointerId); } catch {}
        const onMove = (ev) => upd(ev.clientX);
        const onUp = (ev) => {
          bar.removeEventListener('pointermove', onMove);
          bar.removeEventListener('pointerup', onUp);
          try { bar.releasePointerCapture(ev.pointerId); } catch {}
          scheduleSongAutoSave();
        };
        bar.addEventListener('pointermove', onMove);
        bar.addEventListener('pointerup', onUp);
      });
      bar.addEventListener('dblclick', () => { recordUndoPoint(true); applyPan(0); scheduleSongAutoSave(); });
    });

    // 4C. Clip 红灯点击复位 + Master Mono 单声道监听切换
    con.querySelectorAll('[data-clear-clip]').forEach((led) => {
      led.addEventListener('click', () => clearChannelClip(led.dataset.clearClip));
    });
    const monoBtn = con.querySelector('#s1-btn-mono');
    if (monoBtn) {
      monoBtn.addEventListener('click', () => {
        state.mixer.masterMono = !state.mixer.masterMono;
        pushConfigToWorklet();
        renderConsole();
      });
    }

    // 5. Studio One 竖向金属长推子（Audio 通道 -36..+6 dB，双击复位 0.0 dB）
    con.querySelectorAll('.s1-vfader[data-vfader-bus]').forEach((fader) => {
      const bus = fader.dataset.vfaderBus;
      const cap = fader.querySelector('.s1-vfader__cap');
      const setDb = (db) => {
        const v = clamp(Math.round(db * 2) / 2, -36, 6);
        fader.dataset.val = String(v);
        if (bus === 'vocal') state.mixer.vocalDb = v;
        else if (bus === 'inst') state.mixer.instDb = v;
        else state.mixer.masterDb = v;
        if (cap) cap.style.top = `${((1 - dbToFaderPos(v)) * 100).toFixed(1)}%`;
        const lbl = con.querySelector(`#s1-ch-db-${bus}`);
        if (lbl) lbl.textContent = fmtDb(v);
        pushConfigToWorklet();
      };
      fader.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        recordUndoPoint();
        fader.classList.add('is-dragging');
        const rect = fader.getBoundingClientRect();
        const startY = e.clientY;
        const startPos = dbToFaderPos(Number(fader.dataset.val));
        const clickPos = 1 - clamp((e.clientY - rect.top) / Math.max(1, rect.height), 0, 1);
        const capRect = cap.getBoundingClientRect();
        const onCap = e.clientY >= capRect.top - 4 && e.clientY <= capRect.bottom + 4;
        const anchorPos = onCap ? startPos : clickPos;
        if (!onCap) setDb(faderPosToDb(clickPos));
        try { fader.setPointerCapture(e.pointerId); } catch {}
        const onMove = (ev) => {
          const dy = startY - ev.clientY;
          const travel = Math.max(60, rect.height) * (ev.shiftKey ? 3.5 : 1);
          setDb(faderPosToDb(anchorPos + dy / travel));
        };
        const onUp = (ev) => {
          fader.classList.remove('is-dragging');
          fader.removeEventListener('pointermove', onMove);
          fader.removeEventListener('pointerup', onUp);
          try { fader.releasePointerCapture(ev.pointerId); } catch {}
          scheduleSongAutoSave();
        };
        fader.addEventListener('pointermove', onMove);
        fader.addEventListener('pointerup', onUp);
      });
      fader.addEventListener('dblclick', () => { recordUndoPoint(true); setDb(0); scheduleSongAutoSave(); });
    });

    // 6. FX Bus 返回电平竖向推子 (0..100%)
    con.querySelectorAll('.s1-vfader[data-fx-fader]').forEach((fader) => {
      const busKey = fader.dataset.fxFader;
      const slotObj = busKey === 'sendA' ? state.sendA : state.sendB;
      const cap = fader.querySelector('.s1-vfader__cap');
      const setMix = (val) => {
        if (!slotObj) return;
        const v = clamp(Math.round(val), 0, 100);
        fader.dataset.val = String(v);
        slotObj.params.mix = v;
        if (cap) cap.style.top = `${((1 - v / 100) * 100).toFixed(1)}%`;
        const lbl = con.querySelector(`#s1-fx-val-${busKey}`);
        if (lbl) lbl.textContent = `${v}%`;
        pushConfigToWorklet();
      };
      fader.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        fader.classList.add('is-dragging');
        const rect = fader.getBoundingClientRect();
        const update = (cy) => setMix((1 - clamp((cy - rect.top) / Math.max(1, rect.height), 0, 1)) * 100);
        update(e.clientY);
        try { fader.setPointerCapture(e.pointerId); } catch {}
        const onMove = (ev) => update(ev.clientY);
        const onUp = (ev) => {
          fader.classList.remove('is-dragging');
          fader.removeEventListener('pointermove', onMove);
          fader.removeEventListener('pointerup', onUp);
          try { fader.releasePointerCapture(ev.pointerId); } catch {}
        };
        fader.addEventListener('pointermove', onMove);
        fader.addEventListener('pointerup', onUp);
      });
      fader.addEventListener('dblclick', () => setMix(100));
    });
  }

  /* --------------------------------------------------------------------------
   * 独立浮动插件窗口层（每颗插件独立造型、独立拖动、互不耦合！）
   * -------------------------------------------------------------------------- */
  function buildPluginWindowBody(bus, slot, winObj) {
    const p = slot.params;
    if (slot.type === 'eq') {
      const selIdx = winObj.eqBand ?? 4;
      const bands = p.bands, b = bands[selIdx] || bands[0];
      const defB = (defaultEqBands(bus)[selIdx]) || { freq: 1000, gain: 0, q: 1.0 };
      const isCut = b.type === 'hp' || b.type === 'lp';
      return `
        <div class="s1-pwin-screen">
          <canvas class="s1-pwin-canvas s1-pwin-canvas--eq"></canvas>
        </div>
        <div class="s1-eq-strip">
          ${bands.map((item, idx) => `
            <button type="button" class="s1-eq-col ${idx === selIdx ? 'is-selected' : ''} ${item.enabled ? 'is-on' : ''}" data-eq-band="${idx}">
              <span class="s1-eq-col__top"><i class="s1-eq-col__dot"></i>#${idx + 1}</span>
              <span class="s1-eq-col__val" data-eq-f="${idx}">${item.freq >= 1000 ? `${(item.freq / 1000).toFixed(1)}k` : item.freq}</span>
              <span class="s1-eq-col__val">${(item.type === 'hp' || item.type === 'lp') ? item.type.toUpperCase() : `${item.gain > 0 ? '+' : ''}${Number(item.gain).toFixed(1)}dB`}</span>
            </button>
          `).join('')}
        </div>
        <div class="s1-eq-controls">
          <div style="display:flex;flex-direction:column;gap:7px;">
            <div class="s1-hw-group">
              <button type="button" class="s1-hw-switch ${b.enabled ? 'is-on' : ''}" data-eq-enable="1">频段 #${selIdx + 1} ${b.enabled ? 'ON' : 'OFF'}</button>
              <button type="button" class="s1-hw-switch ${p.soloBand === selIdx ? 'is-solo-on' : ''}" data-eq-solo="1" title="单独监听当前频段（扫频找刺耳共振神器）">🎧 Solo</button>
              ${[['hp', 'HP'], ['lowshelf', 'LS'], ['bell', 'Bell'], ['highshelf', 'HS'], ['lp', 'LP']].map(([t, l]) => `<button type="button" class="s1-hw-switch ${b.type === t ? 'is-on' : ''}" data-eq-type="${t}">${l}</button>`).join('')}
            </div>
            <div class="s1-hw-group">
              ${[['stereo', 'Stereo'], ['mid', 'Mid'], ['side', 'Side']].map(([m, l]) => `<button type="button" class="s1-hw-switch ${b.ms === m ? 'is-on' : ''}" data-eq-ms="${m}">${l}</button>`).join('')}
            </div>
          </div>
          <div style="display:flex;gap:12px;align-items:flex-start;">
            ${renderKnobHtml({ key: 'eq-freq', label: 'Freq', min: 20, max: 20000, step: 1, val: b.freq, defVal: defB.freq, unit: 'Hz', log: true, accent: '#559de0' })}
            ${renderKnobHtml({ key: 'eq-gain', label: 'Gain', min: -18, max: 18, step: 0.2, val: b.gain, defVal: 0, unit: 'dB', bipolar: true, disabled: isCut, accent: '#e8c45a' })}
            ${renderKnobHtml({ key: 'eq-q', label: 'Q', min: 0.3, max: 10, step: 0.05, val: b.q, defVal: defB.q || 1.0, unit: '', log: true, accent: '#559de0' })}
          </div>
        </div>
      `;
    }

    // 复古 2U 压缩器硬件造型（四角螺丝 + 左暖黄 VU 表 + 右胶木旋钮）
    if (slot.type === 'comp') {
      return `
        <span class="s1-rack-screw s1-rack-screw--tl"></span>
        <span class="s1-rack-screw s1-rack-screw--tr"></span>
        <span class="s1-rack-screw s1-rack-screw--bl"></span>
        <span class="s1-rack-screw s1-rack-screw--br"></span>
        <div class="s1-comp-rack">
          <div class="s1-comp-left">
            <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas s1-pwin-canvas--vu"></canvas></div>
            <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas s1-pwin-canvas--knee" style="height:68px;"></canvas></div>
            <div class="s1-hw-group" style="justify-content:center;">
              ${[['76', '76 FET'], ['2a', '2A OPTO'], ['clean', 'CLEAN']].map(([m, l]) => `<button type="button" class="s1-hw-switch ${p.mode === m ? 'is-on' : ''}" data-comp-mode="${m}">${l}</button>`).join('')}
            </div>
          </div>
          <div class="s1-knobs-row">
            ${renderKnobHtml({ key: 'threshold', label: 'Threshold', min: -48, max: 0, step: 0.5, val: p.threshold, defVal: -18, unit: 'dB', vintage: true, accent: '#d4a024' })}
            ${renderKnobHtml({ key: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.2, val: p.ratio, defVal: 4.0, unit: ':1', vintage: true, accent: '#d4a024' })}
            ${renderKnobHtml({ key: 'makeup', label: 'Output', min: -6, max: 18, step: 0.2, val: p.makeup, defVal: 0, unit: 'dB', bipolar: true, vintage: true, accent: '#d4a024' })}
            ${renderKnobHtml({ key: 'attack', label: 'Attack', min: 0.2, max: 80, step: 0.2, val: p.attack, defVal: 4, unit: 'ms', log: true, vintage: true, accent: '#d4a024' })}
            ${renderKnobHtml({ key: 'release', label: 'Release', min: 20, max: 800, step: 5, val: p.release, defVal: 130, unit: 'ms', log: true, vintage: true, accent: '#d4a024' })}
            ${renderKnobHtml({ key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 100, unit: '%', vintage: true, accent: '#d4a024' })}
            ${renderKnobHtml({ key: 'sidechain', label: 'Sidechain', min: 0, max: 100, step: 1, val: p.sidechain, defVal: 0, unit: '%', vintage: true, accent: '#559de0' })}
          </div>
        </div>
      `;
    }

    if (slot.type === 'color') {
      return `
        <span class="s1-rack-screw s1-rack-screw--tl"></span>
        <span class="s1-rack-screw s1-rack-screw--tr"></span>
        <span class="s1-rack-screw s1-rack-screw--bl"></span>
        <span class="s1-rack-screw s1-rack-screw--br"></span>
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:152px;"></canvas></div>
        <div class="s1-hw-bar">
          <span class="s1-hw-bar__label">模拟饱和电路</span>
          <div class="s1-hw-group">
            ${[['tube', 'Tube 电子管'], ['tape', 'Tape 磁带'], ['console', 'Console 控台'], ['lofi', 'Lo-Fi']].map(([st, l]) => `<button type="button" class="s1-hw-switch ${p.style === st ? 'is-on' : ''}" data-color-style="${st}">${l}</button>`).join('')}
          </div>
        </div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'drive', label: 'Drive', min: 0, max: 100, step: 1, val: p.drive, defVal: 22, unit: '%', vintage: true, accent: '#d9843b' })}
          ${renderKnobHtml({ key: 'tone', label: 'Tone', min: -100, max: 100, step: 1, val: p.tone, defVal: 0, unit: '%', bipolar: true, vintage: true, accent: '#d9843b' })}
          ${renderKnobHtml({ key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 45, unit: '%', vintage: true, accent: '#d9843b' })}
        </div>
      `;
    }

    if (slot.type === 'smooth') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:158px;"></canvas></div>
        <div class="s1-hw-bar">
          <span class="s1-hw-bar__label">目标频段</span>
          <div class="s1-hw-group">
            ${[['both', '智能双带'], ['deess', '齿音带'], ['harsh', '刺耳带']].map(([b, l]) => `<button type="button" class="s1-hw-switch ${p.band === b ? 'is-on' : ''}" data-smooth-band="${b}">${l}</button>`).join('')}
            <button type="button" class="s1-hw-switch ${p.delta ? 'is-on' : ''}" data-smooth-delta="1">Delta 差值</button>
          </div>
        </div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'sensitivity', label: 'Sensitivity', min: 0, max: 100, step: 1, val: p.sensitivity, defVal: 55, unit: '%', accent: '#c95b5b' })}
          ${renderKnobHtml({ key: 'depth', label: 'Max Depth', min: 0, max: 20, step: 0.5, val: p.depth, defVal: 8, unit: 'dB', accent: '#c95b5b' })}
        </div>
      `;
    }

    if (slot.type === 'space') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:156px;"></canvas></div>
        <div class="s1-hw-bar">
          <span class="s1-hw-bar__label">声学空间（8ch FDN）</span>
          <div class="s1-hw-group">
            ${[['plate', 'Plate'], ['hall', 'Hall'], ['room', 'Room'], ['live', 'Live']].map(([sp, l]) => `<button type="button" class="s1-hw-switch ${p.spaceType === sp ? 'is-on' : ''}" data-space-type="${sp}">${l}</button>`).join('')}
          </div>
        </div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'decay', label: 'Decay', min: 0.3, max: 6.0, step: 0.05, val: p.decay, defVal: 1.5, unit: 's', accent: '#52b38a' })}
          ${renderKnobHtml({ key: 'preDelay', label: 'Pre-Delay', min: 0, max: 120, step: 1, val: p.preDelay, defVal: 28, unit: 'ms', accent: '#52b38a' })}
          ${renderKnobHtml({ key: 'lowCut', label: 'Low Cut', min: 20, max: 600, step: 5, val: p.lowCut, defVal: 140, unit: 'Hz', log: true, accent: '#52b38a' })}
          ${renderKnobHtml({ key: 'highCut', label: 'High Damp', min: 1500, max: 18000, step: 100, val: p.highCut, defVal: 10500, unit: 'Hz', log: true, accent: '#52b38a' })}
          ${renderKnobHtml({ key: 'mix', label: bus === 'sendA' ? 'Return' : 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 100, unit: '%', accent: '#52b38a' })}
        </div>
      `;
    }

    if (slot.type === 'echo') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:152px;"></canvas></div>
        <div class="s1-hw-bar">
          <span class="s1-hw-bar__label">拍型锁相（${state.songBpm} BPM）</span>
          <div class="s1-hw-group">
            ${['1/4', '1/8', '1/8D', '1/16'].map((n) => `<button type="button" class="s1-hw-switch ${p.note === n ? 'is-on' : ''}" data-echo-note="${n}">${n}</button>`).join('')}
            <button type="button" class="s1-hw-switch ${p.pingpong ? 'is-on' : ''}" data-echo-pp="1">Ping-Pong</button>
          </div>
        </div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'feedback', label: 'Feedback', min: 0, max: 88, step: 1, val: p.feedback, defVal: 34, unit: '%', accent: '#7b6bb8' })}
          ${renderKnobHtml({ key: 'tone', label: 'Tape Tone', min: 800, max: 15000, step: 100, val: p.tone, defVal: 4800, unit: 'Hz', log: true, accent: '#7b6bb8' })}
          ${renderKnobHtml({ key: 'duck', label: 'Ducking', min: 0, max: 100, step: 1, val: p.duck, defVal: 48, unit: '%', accent: '#7b6bb8' })}
          ${renderKnobHtml({ key: 'mix', label: bus === 'sendB' ? 'Return' : 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 100, unit: '%', accent: '#7b6bb8' })}
          ${renderKnobHtml({ key: 'bpmOverride', label: 'Manual BPM', min: 0, max: 220, step: 1, val: p.bpmOverride || 0, defVal: 0, unit: 'BPM', zeroLabel: 'AUTO', accent: '#7b6bb8' })}
        </div>
      `;
    }

    if (slot.type === 'wide') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:162px;"></canvas></div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'width', label: 'Width', min: 0, max: 200, step: 1, val: p.width, defVal: 100, unit: '%', accent: '#559de0' })}
          ${renderKnobHtml({ key: 'monoBass', label: 'Mono Bass', min: 20, max: 320, step: 5, val: p.monoBass, defVal: 120, unit: 'Hz', log: true, accent: '#559de0' })}
          ${renderKnobHtml({ key: 'microShift', label: 'MicroShift', min: 0, max: 100, step: 1, val: p.microShift, defVal: 0, unit: '%', accent: '#559de0' })}
        </div>
      `;
    }

    if (slot.type === 'limit') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:166px;"></canvas></div>
        <div class="s1-hw-bar">
          <span class="s1-hw-bar__label">母带真峰值限制器</span>
          <button type="button" class="s1-hw-switch ${state.autoMatch ? 'is-on' : ''}" data-limit-am="1">等响度 A/B 匹配：${state.autoMatch ? '开' : '关'}</button>
        </div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'gain', label: 'Input Gain', min: -6, max: 18, step: 0.2, val: p.gain, defVal: 0, unit: 'dB', bipolar: true, accent: '#d95757' })}
          ${renderKnobHtml({ key: 'ceiling', label: 'Ceiling', min: -3.0, max: -0.1, step: 0.1, val: p.ceiling, defVal: -0.3, unit: 'dBTP', accent: '#d95757' })}
          ${renderKnobHtml({ key: 'release', label: 'Release', min: 20, max: 500, step: 5, val: p.release, defVal: 120, unit: 'ms', log: true, accent: '#d95757' })}
        </div>
      `;
    }

    if (slot.type === 'deverb') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:152px;"></canvas></div>
        <div class="s1-hw-bar">
          <span class="s1-hw-bar__label">收干频段聚焦</span>
          <div class="s1-hw-group">
            ${[['vocal', '人声高频'], ['midhigh', '中高频'], ['full', '全频']].map(([f, l]) => `<button type="button" class="s1-hw-switch ${p.focus === f ? 'is-on' : ''}" data-dv-focus="${f}">${l}</button>`).join('')}
          </div>
        </div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'reduction', label: 'Reduction', min: 0, max: 100, step: 1, val: p.reduction, defVal: 55, unit: '%', accent: '#48a5c4' })}
          ${renderKnobHtml({ key: 'sensitivity', label: 'Sensitivity', min: 0, max: 100, step: 1, val: p.sensitivity, defVal: 55, unit: '%', accent: '#48a5c4' })}
          ${renderKnobHtml({ key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 100, unit: '%', accent: '#48a5c4' })}
        </div>
      `;
    }

    if (slot.type === 'tune') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:166px;"></canvas></div>
        <div class="s1-hw-bar">
          <span class="s1-hw-bar__label">调性与音阶</span>
          <div class="s1-hw-group">
            <select class="s1-select" data-tune-root="1" style="height:24px;">
              <option value="-1" ${p.keyRoot < 0 ? 'selected' : ''}>自动 (${esc(KEY_NAMES[state.songKeyIndex])})</option>
              ${KEY_NAMES.map((kn, i) => `<option value="${i}" ${p.keyRoot === i ? 'selected' : ''}>${kn}</option>`).join('')}
            </select>
            ${[['auto', '自动'], ['major', '大调'], ['minor', '小调'], ['chromatic', '半音']].map(([sc, l]) => `<button type="button" class="s1-hw-switch ${p.scale === sc ? 'is-on' : ''}" data-tune-scale="${sc}">${l}</button>`).join('')}
          </div>
        </div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'retuneSpeed', label: 'Retune', min: 0, max: 100, step: 1, val: p.retuneSpeed, defVal: 75, unit: '%', accent: '#52b38a' })}
          ${renderKnobHtml({ key: 'humanize', label: 'Humanize', min: 0, max: 100, step: 1, val: p.humanize, defVal: 25, unit: '%', accent: '#52b38a' })}
          ${renderKnobHtml({ key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 100, unit: '%', accent: '#52b38a' })}
        </div>
      `;
    }

    if (slot.type === 'vinyl') {
      return `
        <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:158px;"></canvas></div>
        <div class="s1-knobs-row">
          ${renderKnobHtml({ key: 'crackle', label: 'Crackle', min: 0, max: 100, step: 1, val: p.crackle, defVal: 38, unit: '%', vintage: true, accent: '#c89e43' })}
          ${renderKnobHtml({ key: 'wow', label: 'Wow', min: 0, max: 100, step: 1, val: p.wow, defVal: 26, unit: '%', vintage: true, accent: '#c89e43' })}
          ${renderKnobHtml({ key: 'dropout', label: 'Dropouts', min: 0, max: 100, step: 1, val: p.dropout, defVal: 14, unit: '%', vintage: true, accent: '#c89e43' })}
          ${renderKnobHtml({ key: 'wear', label: 'Wear', min: 0, max: 100, step: 1, val: p.wear, defVal: 35, unit: '%', vintage: true, accent: '#c89e43' })}
          ${renderKnobHtml({ key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 85, unit: '%', vintage: true, accent: '#c89e43' })}
        </div>
      `;
    }

    // Transient
    return `
      <div class="s1-pwin-screen"><canvas class="s1-pwin-canvas" style="height:152px;"></canvas></div>
      <div class="s1-knobs-row">
        ${renderKnobHtml({ key: 'attack', label: 'Attack', min: -100, max: 100, step: 1, val: p.attack, defVal: 0, unit: '%', bipolar: true, accent: '#d4843b' })}
        ${renderKnobHtml({ key: 'sustain', label: 'Sustain', min: -100, max: 100, step: 1, val: p.sustain, defVal: 0, unit: '%', bipolar: true, accent: '#d4843b' })}
        ${renderKnobHtml({ key: 'mix', label: 'Mix', min: 0, max: 100, step: 1, val: p.mix, defVal: 100, unit: '%', accent: '#d4843b' })}
      </div>
    `;
  }

  function renderPluginWindows() {
    if (!rootEl) return;
    const layer = rootEl.querySelector('#s1-windows-layer');
    if (!layer) return;

    // 清理已不存在的 slot 窗口
    for (let i = openWindows.length - 1; i >= 0; i--) {
      if (!getSlotByBusAndId(openWindows[i].bus, openWindows[i].slotId)) openWindows.splice(i, 1);
    }

    const busNames = { vocal: 'Vocal', inst: 'Inst', master: 'Main', sendA: 'FX Space', sendB: 'FX Echo' };

    layer.innerHTML = openWindows.map((wObj) => {
      const slot = getSlotByBusAndId(wObj.bus, wObj.slotId);
      const meta = PLUGIN_META[slot.type] || { name: slot.type, short: '' };
      const winW = slot.type === 'eq' ? 700 : (slot.type === 'comp' ? 620 : 540);
      return `
        <div class="s1-pwin s1-pwin--${esc(slot.type)}${!slot.enabled ? ' is-bypassed' : ''}"
          data-win-slot="${esc(slot.id)}"
          style="left:${wObj.x}px;top:${wObj.y}px;width:${winW}px;z-index:${wObj.z};">
          <div class="s1-pwin__bar">
            <div class="s1-pwin__bar-left">
              <button type="button" class="s1-pwin__pwr ${slot.enabled ? 'is-on' : ''}" data-win-pwr="1" title="旁通 / 启用">
                <svg viewBox="0 0 24 24"><path d="M12 2v10M6.2 5.4a8 8 0 1 0 11.6 0"/></svg>
              </button>
              <span class="s1-pwin__title">${esc(meta.name)}</span>
              <span class="s1-pwin__bus-tag">${esc(busNames[wObj.bus] || wObj.bus)}</span>
            </div>
            <div class="s1-pwin__bar-right">
              <div class="s1-pwin__ab-grp" title="本插件独立 A/B 参数快照对比">
                <button type="button" class="s1-pwin__ab ${(!slot._ab || slot._ab.side === 'A') ? 'is-on' : ''}" data-win-ab="A">A</button>
                <button type="button" class="s1-pwin__ab ${(slot._ab && slot._ab.side === 'B') ? 'is-on' : ''}" data-win-ab="B">B</button>
                <button type="button" class="s1-pwin__ab s1-pwin__ab--cp" data-win-ab-cp="1" title="将当前参数复制到另一组快照">A↔B</button>
              </div>
              <span class="s1-pwin__live">--</span>
              <button type="button" class="s1-pwin__close" data-win-close="1" title="关闭插件窗口">✕</button>
            </div>
          </div>
          <div class="s1-pwin__body">
            ${buildPluginWindowBody(wObj.bus, slot, wObj)}
          </div>
        </div>
      `;
    }).join('');

    // 为每个浮动插件窗口绑定拖动、置顶、旋钮与按钮事件
    layer.querySelectorAll('.s1-pwin').forEach((winEl) => {
      const slotId = winEl.dataset.winSlot;
      const wObj = openWindows.find((w) => w.slotId === slotId);
      if (!wObj) return;
      const slot = getSlotByBusAndId(wObj.bus, wObj.slotId);
      if (!slot) return;

      const bringToFront = () => {
        wObj.z = ++winZSeq;
        winEl.style.zIndex = String(wObj.z);
        state.selectedBus = wObj.bus;
        state.selectedSlotId = wObj.slotId;
      };
      winEl.addEventListener('pointerdown', bringToFront);

      // 标题栏拖动窗口
      const bar = winEl.querySelector('.s1-pwin__bar');
      bar.addEventListener('pointerdown', (e) => {
        if (e.target && e.target.closest('button')) return;
        e.preventDefault();
        bringToFront();
        const startX = e.clientX, startY = e.clientY;
        const origX = wObj.x, origY = wObj.y;
        const onMove = (ev) => {
          wObj.x = clamp(origX + (ev.clientX - startX), -220, (window.innerWidth || 1280) - 120);
          wObj.y = clamp(origY + (ev.clientY - startY), 0, (window.innerHeight || 800) - 90);
          winEl.style.left = `${wObj.x}px`;
          winEl.style.top = `${wObj.y}px`;
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });

      winEl.querySelector('[data-win-pwr]').addEventListener('click', () => {
        recordUndoPoint(true);
        slot.enabled = !slot.enabled;
        pushConfigToWorklet();
        scheduleSongAutoSave();
        renderConsole();
        renderPluginWindows();
      });
      winEl.querySelector('[data-win-close]').addEventListener('click', () => closePluginWindow(slotId));

      // 单颗插件独立 A/B 参数对比
      const cloneSlotParams = (obj) => {
        const cp = JSON.parse(JSON.stringify(obj || {}));
        delete cp.soloBand;
        return cp;
      };
      winEl.querySelectorAll('[data-win-ab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = btn.dataset.winAb;
          if (!slot._ab) slot._ab = { side: 'A', alt: cloneSlotParams(slot.params) };
          if (slot._ab.side === target) return;
          recordUndoPoint(true);
          const prevParams = cloneSlotParams(slot.params);
          slot.params = cloneSlotParams(slot._ab.alt);
          slot._ab = { side: target, alt: prevParams };
          pushConfigToWorklet();
          scheduleSongAutoSave();
          renderConsole();
          renderPluginWindows();
        });
      });
      const abCpBtn = winEl.querySelector('[data-win-ab-cp]');
      if (abCpBtn) {
        abCpBtn.addEventListener('click', () => {
          const curSide = (slot._ab && slot._ab.side) || 'A';
          slot._ab = { side: curSide, alt: cloneSlotParams(slot.params) };
          state.info = `${PLUGIN_META[slot.type].name} 已同步当前参数到另一组快照`;
          renderTopStatus();
        });
      }

      // 绑定本窗口全部拟态旋钮
      bindRotaryKnobs(winEl, (key, val) => {
        recordUndoPoint();
        if (slot.type === 'eq') {
          const idx = wObj.eqBand ?? 4;
          const b = slot.params.bands[idx];
          if (!b) return;
          if (key === 'eq-freq') {
            b.freq = Math.round(val);
            const fEl = winEl.querySelector(`[data-eq-f="${idx}"]`);
            if (fEl) fEl.textContent = b.freq >= 1000 ? `${(b.freq / 1000).toFixed(1)}k` : String(b.freq);
          } else if (key === 'eq-gain') b.gain = val;
          else if (key === 'eq-q') b.q = val;
          b.enabled = true;
        } else {
          slot.params[key] = val;
          if ((wObj.bus === 'sendA' || wObj.bus === 'sendB') && key === 'mix') {
            renderConsole();
          }
        }
        state.presetId = '';
        pushConfigToWorklet();
        scheduleSongAutoSave();
      });

      // 各插件专属机械按钮事件
      if (slot.type === 'eq') {
        const bands = slot.params.bands;
        const selIdx = wObj.eqBand ?? 4;
        const b = bands[selIdx] || bands[0];
        winEl.querySelectorAll('[data-eq-band]').forEach((btn) => btn.addEventListener('click', () => {
          wObj.eqBand = Number(btn.dataset.eqBand);
          if (slot.params.soloBand >= 0) { slot.params.soloBand = wObj.eqBand; pushConfigToWorklet(); }
          renderPluginWindows();
        }));
        const enBtn = winEl.querySelector('[data-eq-enable]');
        if (enBtn) enBtn.addEventListener('click', () => { recordUndoPoint(true); b.enabled = !b.enabled; state.presetId = ''; pushConfigToWorklet(); scheduleSongAutoSave(); renderPluginWindows(); });
        const soloBtn = winEl.querySelector('[data-eq-solo]');
        if (soloBtn) soloBtn.addEventListener('click', () => {
          slot.params.soloBand = (slot.params.soloBand === selIdx) ? -1 : selIdx;
          pushConfigToWorklet();
          renderPluginWindows();
        });
        winEl.querySelectorAll('[data-eq-type]').forEach((btn) => btn.addEventListener('click', () => { recordUndoPoint(true); b.type = btn.dataset.eqType; b.enabled = true; state.presetId = ''; pushConfigToWorklet(); scheduleSongAutoSave(); renderPluginWindows(); }));
        winEl.querySelectorAll('[data-eq-ms]').forEach((btn) => btn.addEventListener('click', () => { recordUndoPoint(true); b.ms = btn.dataset.eqMs; b.enabled = true; state.presetId = ''; pushConfigToWorklet(); scheduleSongAutoSave(); renderPluginWindows(); }));

        const canvas = winEl.querySelector('.s1-pwin-canvas--eq');
        const findBand = (mx, my, rect) => {
          let best = -1, bestD = 26;
          bands.forEach((it, idx) => {
            const d = Math.hypot(mx - freqToX(it.freq, rect.width), my - dbToY((it.type === 'hp' || it.type === 'lp') ? 0 : it.gain, rect.height));
            if (d < bestD) { bestD = d; best = idx; }
          });
          return best;
        };
        canvas.addEventListener('mousedown', (e) => {
          const rect = canvas.getBoundingClientRect();
          const best = findBand(e.clientX - rect.left, e.clientY - rect.top, rect);
          if (best >= 0) {
            wObj.eqBand = best;
            bands[best].enabled = true;
            eqDragState = { bus: wObj.bus, slotId: wObj.slotId, bandIdx: best, canvasEl: canvas, winEl };
          }
        });
        canvas.addEventListener('dblclick', (e) => {
          const rect = canvas.getBoundingClientRect();
          const best = findBand(e.clientX - rect.left, e.clientY - rect.top, rect);
          if (best >= 0) {
            const it = bands[best];
            if (it.type === 'hp' || it.type === 'lp') it.enabled = !it.enabled;
            else it.gain = 0;
            wObj.eqBand = best;
            state.presetId = '';
            pushConfigToWorklet();
            renderPluginWindows();
          }
        });
        canvas.addEventListener('wheel', (e) => {
          e.preventDefault();
          const cur = bands[wObj.eqBand ?? 4]; if (!cur) return;
          cur.q = clamp(cur.q + (e.deltaY < 0 ? 0.15 : -0.15), 0.3, 10);
          cur.enabled = true;
          pushConfigToWorklet();
          updateKnobEl(winEl.querySelector('[data-knob-key="eq-q"]'), cur.q);
        }, { passive: false });
      } else if (slot.type === 'comp') {
        winEl.querySelectorAll('[data-comp-mode]').forEach((btn) => btn.addEventListener('click', () => { slot.params.mode = btn.dataset.compMode; state.presetId = ''; pushConfigToWorklet(); renderPluginWindows(); }));
      } else if (slot.type === 'smooth') {
        winEl.querySelectorAll('[data-smooth-band]').forEach((btn) => btn.addEventListener('click', () => { slot.params.band = btn.dataset.smoothBand; state.presetId = ''; pushConfigToWorklet(); renderPluginWindows(); }));
        const dBtn = winEl.querySelector('[data-smooth-delta]');
        if (dBtn) dBtn.addEventListener('click', () => { slot.params.delta = !slot.params.delta; pushConfigToWorklet(); renderPluginWindows(); });
      } else if (slot.type === 'color') {
        winEl.querySelectorAll('[data-color-style]').forEach((btn) => btn.addEventListener('click', () => { slot.params.style = btn.dataset.colorStyle; state.presetId = ''; pushConfigToWorklet(); renderPluginWindows(); }));
      } else if (slot.type === 'space') {
        winEl.querySelectorAll('[data-space-type]').forEach((btn) => btn.addEventListener('click', () => { slot.params.spaceType = btn.dataset.spaceType; state.presetId = ''; pushConfigToWorklet(); renderConsole(); renderPluginWindows(); }));
      } else if (slot.type === 'echo') {
        winEl.querySelectorAll('[data-echo-note]').forEach((btn) => btn.addEventListener('click', () => { slot.params.note = btn.dataset.echoNote; state.presetId = ''; pushConfigToWorklet(); renderConsole(); renderPluginWindows(); }));
        const pp = winEl.querySelector('[data-echo-pp]');
        if (pp) pp.addEventListener('click', () => { slot.params.pingpong = !slot.params.pingpong; state.presetId = ''; pushConfigToWorklet(); renderPluginWindows(); });
      } else if (slot.type === 'limit') {
        const am = winEl.querySelector('[data-limit-am]');
        if (am) am.addEventListener('click', () => { state.autoMatch = !state.autoMatch; pushConfigToWorklet(); renderPluginWindows(); renderTopStatus(); });
      } else if (slot.type === 'deverb') {
        winEl.querySelectorAll('[data-dv-focus]').forEach((btn) => btn.addEventListener('click', () => { slot.params.focus = btn.dataset.dvFocus; state.presetId = ''; pushConfigToWorklet(); renderPluginWindows(); }));
      } else if (slot.type === 'tune') {
        const rt = winEl.querySelector('[data-tune-root]');
        if (rt) rt.addEventListener('change', () => { slot.params.keyRoot = Number(rt.value); state.presetId = ''; pushConfigToWorklet(); });
        winEl.querySelectorAll('[data-tune-scale]').forEach((btn) => btn.addEventListener('click', () => { slot.params.scale = btn.dataset.tuneScale; state.presetId = ''; pushConfigToWorklet(); renderPluginWindows(); }));
      }
    });
  }

  function onEqMouseMove(e) {
    if (!eqDragState || !state.open || !rootEl) return;
    recordUndoPoint();
    const slot = getSlotByBusAndId(eqDragState.bus, eqDragState.slotId);
    if (!slot || slot.type !== 'eq') return;
    const b = slot.params.bands[eqDragState.bandIdx]; if (!b) return;
    const rect = eqDragState.canvasEl.getBoundingClientRect();
    b.freq = xToFreq(e.clientX - rect.left, rect.width);
    if (b.type !== 'hp' && b.type !== 'lp') b.gain = Math.round(yToDb(e.clientY - rect.top, rect.height) * 5) / 5;
    b.enabled = true; state.presetId = ''; pushConfigToWorklet();
    updateKnobEl(eqDragState.winEl.querySelector('[data-knob-key="eq-freq"]'), b.freq);
    updateKnobEl(eqDragState.winEl.querySelector('[data-knob-key="eq-gain"]'), b.gain);
    const fEl = eqDragState.winEl.querySelector(`[data-eq-f="${eqDragState.bandIdx}"]`);
    if (fEl) fEl.textContent = b.freq >= 1000 ? `${(b.freq / 1000).toFixed(1)}k` : String(b.freq);
  }
  function onEqMouseUp() {
    if (eqDragState) { eqDragState = null; scheduleSongAutoSave(); renderPluginWindows(); }
  }

  // 兼容旧函数名（确保内部回调零遗漏）
  function renderSide() { renderArrange(); renderConsole(); renderTrackCard(); }
  function renderInspector() { renderPluginWindows(); }

  function renderAll() {
    if (!rootEl) return;
    renderTopStatus();
    renderArrange();
    renderConsole();
    renderTrackCard();
    renderPluginWindows();
  }

  let initialized = false;
  function initPresetOnce() {
    if (initialized) return;
    initialized = true;
    applyPreset('studio', true);
  }

  function open(opts) {
    initPresetOnce();
    ensureDOM();
    startSyncLoop();

    const meta = currentTrackMeta();
    if (meta.audio) bindAudio(meta.audio);
    if (meta.key && meta.src && !isUrlOwnedByOther(meta.src, meta.key)) {
      trackUrlOwner.set(meta.src, meta.key);
      trackSourceReadyKey = meta.key;
    }
    const prevKey = state.trackKey;
    state.trackKey = meta.key;
    state.trackSrc = meta.src;
    state.trackName = meta.name;
    state.trackArtist = meta.artist;
    state.trackCover = meta.cover;
    state.trackDuration = meta.duration;
    if (meta.key && meta.key !== prevKey) {
      openWindows.length = 0;
      restoreSongSessionIfAny(meta.key);
    }

    if (opts && opts.useVoiceSwap && getAvailableVoiceSwapData()) {
      state.useSwapVocal = true;
    }

    state.open = true;
    rootEl.hidden = false;
    document.body.classList.add('is-mixsuite-open');
    renderAll();
    if (!rafUi) rafUi = requestAnimationFrame(drawInspectorLoop);

    if (opts && opts.useVoiceSwap && getAvailableVoiceSwapData()) {
      startMixPipeline();
    }
  }

  function close() {
    if (!rootEl) return;
    // 关闭面板时自动解除所有 EQ 频段 Solo，避免后台一直只播单一频段
    let clearedSolo = false;
    for (const bus of ['vocal', 'inst', 'master']) {
      for (const s of (state.racks[bus] || [])) {
        if (s.type === 'eq' && s.params && s.params.soloBand >= 0) {
          s.params.soloBand = -1;
          clearedSolo = true;
        }
      }
    }
    if (clearedSolo) pushConfigToWorklet();
    state.open = false;
    state.addMenuBus = '';
    closeAddPopover();
    rootEl.hidden = true;
    document.body.classList.remove('is-mixsuite-open');
    window.LIZI_VOICE_SWAP?.refreshAiLabel?.();
    if (rafUi) { cancelAnimationFrame(rafUi); rafUi = 0; }
  }

  function isUsingAiVoice() {
    return state.active && state.useSwapVocal && !state.compareOrig;
  }

  return {
    open,
    close,
    isUsingAiVoice,
    stop: stopMixer,
    isOpen: () => state.open,
    isActive: () => state.active,
  };
})();
