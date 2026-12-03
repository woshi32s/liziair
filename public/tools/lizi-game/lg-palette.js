(function (NS) {
  'use strict';

  const TILE_LEN = 3.4;
  const LANE_WIDTH = 1.75;
  const THREE_SCRIPT_SRC = 'stages/assets/lib/three.min.js';
  const STORAGE_OFFSET_KEY = 'lizi.game.offsetMs';
  const STORAGE_SFX_KEY = 'lizi.game.sfx';
  const STORAGE_VOL_KEY = 'lizi.game.sfxVol';

  /* ------------------------------------------------------------------ *
   * LIZI PULSE · 折光轨迹 — Sunlit Architectural & Ceramic Palette
   * Inspired by Monument Valley × Alto's Odyssey × Sayonara Wild Hearts
   * ------------------------------------------------------------------ */
  const DEFAULT_PRIMARY = '#E84A27';      // Rich Terracotta-Vermilion
  const DEFAULT_PRIMARY_DARK = '#B83316';
  const DEFAULT_PRIMARY_HEX = 0xE84A27;
  const DEFAULT_PRIMARY_DARK_HEX = 0xB83316;

  const current = {
    primary: DEFAULT_PRIMARY,
    primaryDark: DEFAULT_PRIMARY_DARK,
    primaryHex: DEFAULT_PRIMARY_HEX,
    primaryDarkHex: DEFAULT_PRIMARY_DARK_HEX,
    gold: '#F5C443',
    goldHex: 0xF5C443,
    ink: '#141720',
    inkHex: 0x141720,
    paper: '#F6F3EC',
    paperHex: 0xF6F3EC,
    isSampled: false,
  };

  /* ------------------------------------------------------------------ *
   * Color Space Utilities
   * ------------------------------------------------------------------ */
  function clampVal(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function hexStrToInt(hex) {
    if (typeof hex === 'number' && Number.isFinite(hex)) return hex & 0xFFFFFF;
    const m = String(hex || '').trim().match(/^#?([0-9a-f]{6})$/i);
    return m ? parseInt(m[1], 16) : 0xFFFFFF;
  }

  function rgbToHsl(r, g, b) {
    const rn = clampVal(r, 0, 255) / 255;
    const gn = clampVal(g, 0, 255) / 255;
    const bn = clampVal(b, 0, 255) / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) * 0.5;
    let h = 0;
    let s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
      else if (max === gn) h = ((bn - rn) / d + 2) * 60;
      else h = ((rn - gn) / d + 4) * 60;
    }
    return { h: (h + 360) % 360, s, l };
  }

  function hue2rgb(p, q, t) {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  }

  function hslToRgb(h, s, l) {
    const hn = (((h % 360) + 360) % 360) / 360;
    const sn = clampVal(s, 0, 1);
    const ln = clampVal(l, 0, 1);
    let r;
    let g;
    let b;
    if (sn === 0) {
      r = g = b = ln;
    } else {
      const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
      const p = 2 * ln - q;
      r = hue2rgb(p, q, hn + 1 / 3);
      g = hue2rgb(p, q, hn);
      b = hue2rgb(p, q, hn - 1 / 3);
    }
    return [
      Math.round(clampVal(r * 255, 0, 255)),
      Math.round(clampVal(g * 255, 0, 255)),
      Math.round(clampVal(b * 255, 0, 255)),
    ];
  }

  function rgbToHexStr(r, g, b) {
    const to2 = (n) => clampVal(Math.round(n), 0, 255).toString(16).padStart(2, '0').toUpperCase();
    return `#${to2(r)}${to2(g)}${to2(b)}`;
  }

  function rgbToHexInt(r, g, b) {
    return (clampVal(Math.round(r), 0, 255) << 16)
      | (clampVal(Math.round(g), 0, 255) << 8)
      | clampVal(Math.round(b), 0, 255);
  }

  function relLuminance(r, g, b) {
    const lin = (c) => {
      const v = clampVal(c, 0, 255) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  function contrastRatio(lumA, lumB) {
    const hi = Math.max(lumA, lumB);
    const lo = Math.min(lumA, lumB);
    return (hi + 0.05) / (lo + 0.05);
  }

  const PAPER_LUM = relLuminance(0xF6, 0xF3, 0xEC);

  function parseRgbEntry(entry) {
    if (!entry) return null;
    if (Array.isArray(entry) && entry.length >= 3) {
      const r = Number(entry[0]);
      const g = Number(entry[1]);
      const b = Number(entry[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    } else if (typeof entry === 'object' && entry.r != null && entry.g != null && entry.b != null) {
      const r = Number(entry.r);
      const g = Number(entry.g);
      const b = Number(entry.b);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    } else if (typeof entry === 'string') {
      const m = entry.trim().match(/^#?([0-9a-f]{6})$/i);
      if (m) {
        const n = parseInt(m[1], 16);
        return [(n >> 16) & 0xFF, (n >> 8) & 0xFF, n & 0xFF];
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * Curated Architectural Section Themes
   * ------------------------------------------------------------------ */
  const SECTION_THEMES = {
    intro: {
      name: 'intro',
      label: 'Serene Alabaster Morning',
      skyTop: '#DCE5F0',
      skyBot: '#F6EFE6',
      fog: '#EAE5DD',
      tileA: '#F6F3EC',
      tileB: '#E6E0D5',
      side: '#B8B2A6',
      arch: '#FFFFFF',
      gold: '#F5C443',
      sun: '#FFF8EA',
      sunHalo: '#F5DEC0',
      hemiSky: '#F0F5FC',
      hemiGround: '#D0C8BA',
      dirLight: '#FFF9F0',
      dirIntensity: 1.18,
      hemiIntensity: 0.78,
      fogDensity: 0.0082,
      cloud: '#FFFFFF',
      monumentA: '#EFEAE0',
      monumentB: '#D9D2C5',
      edge: '#262B36',
      edgeOpacity: 0.24,
      isDark: false,
    },
    verse: {
      name: 'verse',
      label: 'Sunlit Sandstone Terrace',
      skyTop: '#7E9AB8',
      skyBot: '#F4D9BA',
      fog: '#EBDAC6',
      tileA: '#F7F1E7',
      tileB: '#E7DCCB',
      side: '#B9A894',
      arch: '#FBF6EE',
      gold: '#F5C443',
      sun: '#FFF0CE',
      sunHalo: '#F6CBA0',
      hemiSky: '#C8DCEF',
      hemiGround: '#C9B59B',
      dirLight: '#FFECD2',
      dirIntensity: 1.26,
      hemiIntensity: 0.74,
      fogDensity: 0.0078,
      cloud: '#FFFBF4',
      monumentA: '#EFE4D4',
      monumentB: '#D3C1A8',
      edge: '#2B2420',
      edgeOpacity: 0.26,
      isDark: false,
    },
    buildup: {
      name: 'buildup',
      label: 'Crisp Editorial Dusk',
      skyTop: '#2D3B56',
      skyBot: '#D99B78',
      fog: '#8A7278',
      tileA: '#ECE8E0',
      tileB: '#D4CFC7',
      side: '#7D7A84',
      arch: '#F5F2EC',
      gold: '#F5C443',
      sun: '#FFD5A0',
      sunHalo: '#DF9B78',
      hemiSky: '#8696B4',
      hemiGround: '#6B5D66',
      dirLight: '#FFD2B3',
      dirIntensity: 1.24,
      hemiIntensity: 0.68,
      fogDensity: 0.0086,
      cloud: '#F2DDD0',
      monumentA: '#DCD6CE',
      monumentB: '#A39BA6',
      edge: '#1D202C',
      edgeOpacity: 0.29,
      isDark: false,
    },
    drop: {
      name: 'drop',
      label: 'High-Contrast Twilight Gold & Obsidian',
      skyTop: '#171C2B',
      skyBot: '#433246',
      fog: '#262436',
      tileA: '#252938',
      tileB: '#1D202D',
      side: '#131620',
      arch: '#F3EFE6',
      gold: '#F6C84C',
      sun: '#F6C84C',
      sunHalo: '#CF8F58',
      hemiSky: '#5C678A',
      hemiGround: '#1D1928',
      dirLight: '#FFE6BE',
      dirIntensity: 1.34,
      hemiIntensity: 0.64,
      fogDensity: 0.0092,
      cloud: '#4A435C',
      monumentA: '#33394D',
      monumentB: '#232738',
      edge: '#F6C84C',
      edgeOpacity: 0.34,
      isDark: true,
    },
    outro: {
      name: 'outro',
      label: 'Peaceful Cloud Ascent',
      skyTop: '#B9CBE0',
      skyBot: '#F8F0E6',
      fog: '#EAE6DF',
      tileA: '#F8F5EF',
      tileB: '#EAE4DA',
      side: '#C2BCB0',
      arch: '#FFFFFF',
      gold: '#F5C443',
      sun: '#FFF9EC',
      sunHalo: '#F5E4C8',
      hemiSky: '#E8F0FA',
      hemiGround: '#D6CEC2',
      dirLight: '#FFFBF2',
      dirIntensity: 1.14,
      hemiIntensity: 0.82,
      fogDensity: 0.0076,
      cloud: '#FFFFFF',
      monumentA: '#F2EEE6',
      monumentB: '#DDD6CA',
      edge: '#282E3A',
      edgeOpacity: 0.22,
      isDark: false,
    },
  };

  function getSectionTheme(section) {
    const key = (section && Object.prototype.hasOwnProperty.call(SECTION_THEMES, section))
      ? section
      : 'verse';
    const base = SECTION_THEMES[key];
    return {
      name: base.name,
      label: base.label,
      skyTop: base.skyTop,
      skyBot: base.skyBot,
      fog: base.fog,
      tileA: base.tileA,
      tileB: base.tileB,
      side: base.side,
      arch: base.arch,
      accent: current.primary,
      accentDark: current.primaryDark,
      gold: base.gold,
      sun: base.sun,
      sunHalo: base.sunHalo,
      hemiSky: base.hemiSky,
      hemiGround: base.hemiGround,
      dirLight: base.dirLight,
      dirIntensity: base.dirIntensity,
      hemiIntensity: base.hemiIntensity,
      fogDensity: base.fogDensity,
      cloud: base.cloud,
      monumentA: base.monumentA,
      monumentB: base.monumentB,
      edge: base.edge,
      edgeOpacity: base.edgeOpacity,
      isDark: base.isDark,
      // Pre-parsed 0xRRGGBB integer equivalents for fast Three.js Color sync
      skyTopHex: hexStrToInt(base.skyTop),
      skyBotHex: hexStrToInt(base.skyBot),
      fogHex: hexStrToInt(base.fog),
      tileAHex: hexStrToInt(base.tileA),
      tileBHex: hexStrToInt(base.tileB),
      sideHex: hexStrToInt(base.side),
      archHex: hexStrToInt(base.arch),
      accentHex: current.primaryHex,
      accentDarkHex: current.primaryDarkHex,
      goldHex: hexStrToInt(base.gold),
      sunHex: hexStrToInt(base.sun),
      sunHaloHex: hexStrToInt(base.sunHalo),
      hemiSkyHex: hexStrToInt(base.hemiSky),
      hemiGroundHex: hexStrToInt(base.hemiGround),
      dirLightHex: hexStrToInt(base.dirLight),
      cloudHex: hexStrToInt(base.cloud),
      monumentAHex: hexStrToInt(base.monumentA),
      monumentBHex: hexStrToInt(base.monumentB),
      edgeHex: hexStrToInt(base.edge),
    };
  }

  /* ------------------------------------------------------------------ *
   * Album-Art Editorial Accent Sync
   * ------------------------------------------------------------------ */
  function getGameRootEl() {
    if (NS.ui && NS.ui.root) return NS.ui.root;
    if (typeof document !== 'undefined' && document.getElementById) {
      return document.getElementById('lizi-game');
    }
    return null;
  }

  function syncPaletteTargets(isSampled) {
    const root = getGameRootEl();
    if (root && root.style) {
      if (isSampled) {
        root.style.setProperty('--lg-primary', current.primary);
        root.style.setProperty('--lg-primary-dark', current.primaryDark);
        root.style.setProperty('--lg-primary-sampled', '1');
      } else {
        root.style.setProperty('--lg-primary', current.primary);
        root.style.setProperty('--lg-primary-dark', current.primaryDark);
        root.style.removeProperty('--lg-primary-sampled');
      }
    }

    if (NS.stage && typeof NS.stage.rebuildThemeColors === 'function') {
      NS.stage.rebuildThemeColors();
    }
    if (NS.rigs && typeof NS.rigs.recolorRunnerForTheme === 'function') {
      NS.rigs.recolorRunnerForTheme(NS.gfx && NS.gfx.runnerRig);
    }
  }

  function resetTrackColors() {
    current.primary = DEFAULT_PRIMARY;
    current.primaryDark = DEFAULT_PRIMARY_DARK;
    current.primaryHex = DEFAULT_PRIMARY_HEX;
    current.primaryDarkHex = DEFAULT_PRIMARY_DARK_HEX;
    current.isSampled = false;
    syncPaletteTargets(false);
    return current;
  }

  function applyTrackColors(rgbList) {
    if (!Array.isArray(rgbList) || rgbList.length === 0) {
      return resetTrackColors();
    }

    let bestCand = null;
    let bestScore = -Infinity;

    for (let i = 0; i < rgbList.length; i++) {
      const rgb = parseRgbEntry(rgbList[i]);
      if (!rgb) continue;

      const hsl = rgbToHsl(rgb[0], rgb[1], rgb[2]);
      // Reject greys, desaturated mud, and extreme black/white clips
      if (hsl.s < 0.20) continue;
      if (hsl.l < 0.10 || hsl.l > 0.90) continue;

      const clampedS = clampVal(hsl.s, 0.62, 0.85);
      const clampedL = clampVal(hsl.l, 0.44, 0.56);
      const previewRgb = hslToRgb(hsl.h, clampedS, clampedL);
      const previewContrast = contrastRatio(
        PAPER_LUM,
        relLuminance(previewRgb[0], previewRgb[1], previewRgb[2])
      );

      // Reject muddy olive-browns & harsh low-contrast lime-greens
      if (hsl.h >= 52 && hsl.h <= 148 && previewContrast < 2.95) {
        continue;
      }
      if (hsl.h >= 42 && hsl.h < 78 && hsl.s < 0.42 && hsl.l < 0.42) {
        continue;
      }

      const midBalance = 1 - Math.min(1, Math.abs(hsl.l - 0.5) * 1.8);
      const muddyPenalty = (hsl.h >= 46 && hsl.h < 88 && hsl.s < 0.52) ? 0.38 : 0;
      const score = hsl.s * 1.4 + midBalance * 0.65 - muddyPenalty;

      if (score > bestScore) {
        bestScore = score;
        bestCand = { h: hsl.h, s: clampedS, l: clampedL };
      }
    }

    if (!bestCand) {
      return resetTrackColors();
    }

    const primRgb = hslToRgb(bestCand.h, bestCand.s, bestCand.l);
    const darkL = clampVal(bestCand.l - 0.12, 0.24, 0.44);
    const darkRgb = hslToRgb(bestCand.h, bestCand.s, darkL);

    current.primary = rgbToHexStr(primRgb[0], primRgb[1], primRgb[2]);
    current.primaryDark = rgbToHexStr(darkRgb[0], darkRgb[1], darkRgb[2]);
    current.primaryHex = rgbToHexInt(primRgb[0], primRgb[1], primRgb[2]);
    current.primaryDarkHex = rgbToHexInt(darkRgb[0], darkRgb[1], darkRgb[2]);
    current.isSampled = true;

    syncPaletteTargets(true);
    return current;
  }

  /* ------------------------------------------------------------------ *
   * Music Platform Constants (Shared with lg-audio.js & lizi-game.js)
   * ------------------------------------------------------------------ */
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

  NS.CONST = {
    TILE_LEN,
    LANE_WIDTH,
    THREE_SCRIPT_SRC,
    STORAGE_OFFSET_KEY,
    STORAGE_SFX_KEY,
    STORAGE_VOL_KEY,
  };

  NS.palette = {
    current,
    SEARCH_PLATS,
    SOURCE_LABELS,
    getSectionTheme,
    applyTrackColors,
    resetTrackColors,
  };

})(typeof window !== 'undefined'
  ? (window.__LIZI_GAME_NS = window.__LIZI_GAME_NS || {})
  : (globalThis.__LIZI_GAME_NS = globalThis.__LIZI_GAME_NS || {}));
