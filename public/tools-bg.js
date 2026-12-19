/* ==========================================================================
   tools-bg.js —— 「更多」页面 React Bits 官方同款 5 款交互背景引擎
   --------------------------------------------------------------------------
   1:1 移植自 React Bits 官方源码（https://reactbits.dev/backgrounds/*）：
     1) shape-waves     — ShapeWaves（WebGL2 3D Perlin FBM + 3 形态 SDF + 拉普拉斯水波 + 高斯泛光）
     2) crt-warp        — CRTWarp（WebGL2 4-Pass 磷光余晖 + 桶形畸变 + 扫描线束 + 光栅掩膜 + 磁力旋涡 + 点击换台雪花）
     3) pixel-blast     — PixelBlast（WebGL2 2-Pass FBM 像素云 + 8×8 Bayer 抖动 + 悬停轨迹 + 点击像素涟漪）
     4) faulty-terminal — FaultyTerminal（WebGL2 MRT 双缓冲 + 5×5 点阵字模 + CRT 扫描畸变 + 点击故障撕裂）
     5) shape-grid      — ShapeGrid（Canvas2D 透视倾斜格网 + 弹簧聚光灯 + 悬停拖尾 + 点击涟漪级联）

   轮换策略：
     - 无手动选择器：每 3 小时自动随机切换一款背景 + 一套随机配色，并持久化当前 3 小时窗口
     - 仅在 #view-tools.is-active 时运行 rAF，切离页面立即停帧（0% CPU/GPU）
     - 画布上方叠一层轻蒙版（.tools-bg__scrim），柔和压底且不掩盖细节
   ========================================================================== */
(function () {
  'use strict';

  const STORAGE_KEY = 'lizi.tools.bg.auto.v1';
  const SLOT_MS = 3 * 60 * 60 * 1000; // 每 3 小时轮换一次
  const MODES = ['shape-waves', 'crt-warp', 'pixel-blast', 'faulty-terminal', 'shape-grid'];
  const MAX_DPR = (typeof navigator !== 'undefined' && (navigator.hardwareConcurrency || 4) <= 6) ? 1.0 : 1.25;

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const smooth = (t) => t * t * (3 - 2 * t);
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const prefersReduced = () =>
    typeof window !== 'undefined' &&
    !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function hslToHex(h, s, l) {
    const hue = ((h % 360) + 360) % 360;
    const sat = clamp(s, 0, 100) / 100;
    const lig = clamp(l, 0, 100) / 100;
    const c = (1 - Math.abs(2 * lig - 1)) * sat;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = lig - c / 2;
    let r = 0, g = 0, b = 0;
    if (hue < 60) { r = c; g = x; }
    else if (hue < 120) { r = x; g = c; }
    else if (hue < 180) { g = c; b = x; }
    else if (hue < 240) { g = x; b = c; }
    else if (hue < 300) { r = x; b = c; }
    else { r = c; b = x; }
    const toByte = (n) => Math.round((n + m) * 255).toString(16).padStart(2, '0');
    return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
  }

  function hexToRgb(hex) {
    let h = String(hex || '#ffffff').replace('#', '').trim();
    if (h.length === 3 || h.length === 4) {
      h = h.slice(0, 3).split('').map((c) => c + c).join('');
    }
    const num = parseInt(h.slice(0, 6), 16);
    if (Number.isNaN(num)) return [1, 1, 1];
    return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
  }

  function randRange(min, max) {
    return min + Math.random() * (max - min);
  }

  function generateRandomTheme(prevHue) {
    let hue = Math.random() * 360;
    if (typeof prevHue === 'number' && Number.isFinite(prevHue)) {
      for (let i = 0; i < 8; i++) {
        const diff = Math.abs(((hue - prevHue + 540) % 360) - 180);
        if (diff >= 50) break;
        hue = Math.random() * 360;
      }
    }
    const shift = (Math.random() < 0.5 ? 1 : -1) * randRange(26, 54);
    const sat = randRange(66, 92);
    const lig = randRange(58, 70);
    const gridShapes = ['square', 'hexagon', 'diamond', 'tile'];
    const pixelVariants = ['square', 'circle', 'diamond'];
    const terminalGlyphs = ['blocks', 'blocks', 'characters', 'dots'];
    return {
      hue: Math.round(hue),
      primary: hslToHex(hue, sat, lig),
      accent: hslToHex(hue + shift, Math.min(96, sat + 8), Math.min(82, lig + 12)),
      soft: hslToHex(hue, clamp(sat - 22, 34, 68), clamp(lig - 6, 48, 62)),
      line: hslToHex(hue, randRange(20, 34), randRange(19, 25)),
      bg: hslToHex(hue, randRange(22, 36), randRange(5, 7.5)),
      variation: Math.floor(Math.random() * 997),
      gridShape: gridShapes[Math.floor(Math.random() * gridShapes.length)],
      pixelVariant: pixelVariants[Math.floor(Math.random() * pixelVariants.length)],
      terminalGlyphs: terminalGlyphs[Math.floor(Math.random() * terminalGlyphs.length)]
    };
  }

  function currentSlot() {
    return Math.floor(Date.now() / SLOT_MS);
  }

  function loadOrRollConfig(forceReroll) {
    const slot = currentSlot();
    let saved = null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch { /* ignore */ }

    if (
      !forceReroll &&
      saved &&
      saved.slot === slot &&
      MODES.includes(saved.mode) &&
      saved.theme &&
      typeof saved.theme.primary === 'string'
    ) {
      return saved;
    }

    const pool = saved && MODES.includes(saved.mode)
      ? MODES.filter((m) => m !== saved.mode)
      : MODES;
    const mode = pool[Math.floor(Math.random() * pool.length)];
    const theme = generateRandomTheme(saved && saved.theme ? saved.theme.hue : undefined);
    const next = { slot, mode, theme };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  }

  function compileShader(gl, type, source, tag) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    try { console.warn('[tools-bg] shader compile error:', tag, gl.getShaderInfoLog(shader)); } catch { /* ignore */ }
    gl.deleteShader(shader);
    return null;
  }

  function linkProgram(gl, vertSrc, fragSrc, tag, bindPos0) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc, tag + ':vs');
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc, tag + ':fs');
    const program = gl.createProgram();
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    if (bindPos0) gl.bindAttribLocation(program, 0, 'aPosition');
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      try { console.warn('[tools-bg] program link error:', tag, gl.getProgramInfoLog(program)); } catch { /* ignore */ }
      gl.deleteProgram(program);
      return null;
    }
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(program, i);
      if (!info) continue;
      const name = info.name.replace(/\[0\]$/, '');
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program, uniforms };
  }

  const FULLSCREEN_VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  /* ==========================================================================
     1) ShapeWaves —— 官方 ShapeWaves.jsx 1:1 WebGL2 移植版
     ========================================================================== */
  function mountShapeWaves(host, theme, isActive, opts) {
    const interactive = !opts || opts.interactive !== false;
    const NOISE_CELLS = 32;
    const TIME_RATE = 0.1;
    const SIMULATION_STEP = 1 / 60;
    const WAVE_SPEED = 0.42;
    const WAVE_FRICTION = 0.94;
    const WAVE_DECAY = 0.972;
    const SETTLED_THRESHOLD = 0.01;
    const INTRO_BAND = 0.2;
    const INTRO_WARP = 0.3;
    const INTRO_JITTER = 0.16;
    const INTRO_END = 1 + INTRO_WARP + INTRO_JITTER + INTRO_BAND;

    const SCENE_FRAG = `#version 300 es
precision highp float;
precision highp int;

uniform vec4 uResolution;
uniform vec4 uPlacement;
uniform vec4 uGrid;
uniform vec4 uField;
uniform vec4 uMotion;
uniform vec4 uColor;
uniform vec4 uHover;
uniform vec4 uBackground;
uniform sampler2D uCharges;
out vec4 outColor;

const vec2 SEED = vec2(12.9898, 78.233);
const float GLOW_THRESHOLD = 0.6;

vec3 mod289v3(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 mod289v4(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 permute(vec4 x) { return mod289v4(((x * 34.0) + 10.0) * x); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
vec3 fadeCurve(vec3 t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }

float cnoise(vec3 P) {
  vec3 Pi0 = floor(P);
  vec3 Pi1 = Pi0 + vec3(1.0);
  Pi0 = mod289v3(Pi0);
  Pi1 = mod289v3(Pi1);
  vec3 Pf0 = fract(P);
  vec3 Pf1 = Pf0 - vec3(1.0);
  vec4 ix = vec4(Pi0.x, Pi1.x, Pi0.x, Pi1.x);
  vec4 iy = vec4(Pi0.yy, Pi1.yy);
  vec4 iz0 = Pi0.zzzz;
  vec4 iz1 = Pi1.zzzz;

  vec4 ixy = permute(permute(ix) + iy);
  vec4 ixy0 = permute(ixy + iz0);
  vec4 ixy1 = permute(ixy + iz1);

  vec4 gx0 = ixy0 * (1.0 / 7.0);
  vec4 gy0 = fract(floor(gx0) * (1.0 / 7.0)) - 0.5;
  gx0 = fract(gx0);
  vec4 gz0 = vec4(0.5) - abs(gx0) - abs(gy0);
  vec4 sz0 = step(gz0, vec4(0.0));
  gx0 -= sz0 * (step(vec4(0.0), gx0) - 0.5);
  gy0 -= sz0 * (step(vec4(0.0), gy0) - 0.5);

  vec4 gx1 = ixy1 * (1.0 / 7.0);
  vec4 gy1 = fract(floor(gx1) * (1.0 / 7.0)) - 0.5;
  gx1 = fract(gx1);
  vec4 gz1 = vec4(0.5) - abs(gx1) - abs(gy1);
  vec4 sz1 = step(gz1, vec4(0.0));
  gx1 -= sz1 * (step(vec4(0.0), gx1) - 0.5);
  gy1 -= sz1 * (step(vec4(0.0), gy1) - 0.5);

  vec3 g000 = vec3(gx0.x, gy0.x, gz0.x);
  vec3 g100 = vec3(gx0.y, gy0.y, gz0.y);
  vec3 g010 = vec3(gx0.z, gy0.z, gz0.z);
  vec3 g110 = vec3(gx0.w, gy0.w, gz0.w);
  vec3 g001 = vec3(gx1.x, gy1.x, gz1.x);
  vec3 g101 = vec3(gx1.y, gy1.y, gz1.y);
  vec3 g011 = vec3(gx1.z, gy1.z, gz1.z);
  vec3 g111 = vec3(gx1.w, gy1.w, gz1.w);

  vec4 norm0 = taylorInvSqrt(vec4(dot(g000, g000), dot(g010, g010), dot(g100, g100), dot(g110, g110)));
  g000 *= norm0.x; g010 *= norm0.y; g100 *= norm0.z; g110 *= norm0.w;
  vec4 norm1 = taylorInvSqrt(vec4(dot(g001, g001), dot(g011, g011), dot(g101, g101), dot(g111, g111)));
  g001 *= norm1.x; g011 *= norm1.y; g101 *= norm1.z; g111 *= norm1.w;

  float n000 = dot(g000, Pf0);
  float n100 = dot(g100, vec3(Pf1.x, Pf0.yz));
  float n010 = dot(g010, vec3(Pf0.x, Pf1.y, Pf0.z));
  float n110 = dot(g110, vec3(Pf1.xy, Pf0.z));
  float n001 = dot(g001, vec3(Pf0.xy, Pf1.z));
  float n101 = dot(g101, vec3(Pf1.x, Pf0.y, Pf1.z));
  float n011 = dot(g011, vec3(Pf0.x, Pf1.yz));
  float n111 = dot(g111, Pf1);

  vec3 f = fadeCurve(Pf0);
  vec4 nz = mix(vec4(n000, n100, n010, n110), vec4(n001, n101, n011, n111), f.z);
  vec2 ny = mix(nz.xy, nz.zw, f.y);
  return 2.2 * mix(ny.x, ny.y, f.x);
}

float fbm(vec3 p) {
  float total = 0.0;
  float amplitude = 1.0;
  float weight = 0.0;
  float frequency = 1.0;
  for (int i = 0; i < 2; i++) {
    total += amplitude * cnoise(p * frequency);
    weight += amplitude;
    amplitude *= 0.5;
    frequency *= 2.0;
  }
  return total / weight;
}

float sdIsoscelesTriangle(vec2 point, vec2 q) {
  vec2 p = vec2(abs(point.x), point.y);
  vec2 a = p - q * clamp(dot(p, q) / dot(q, q), 0.0, 1.0);
  vec2 b = p - q * vec2(clamp(p.x / q.x, 0.0, 1.0), 1.0);
  float s = -sign(q.y);
  vec2 d = min(vec2(dot(a, a), s * (p.x * q.y - p.y * q.x)), vec2(dot(b, b), s * (p.y - q.y)));
  return -sqrt(d.x) * sign(d.y);
}

float shapeDistance(vec2 p, int shape, float c) {
  if (shape == 0) return max(abs(p.x), abs(p.y)) - c;
  if (shape == 1) return length(p) - c;
  return sdIsoscelesTriangle(vec2(p.x, p.y + c), vec2(c, 2.0 * c));
}

float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 resolution = uResolution.xy;
  vec2 uv = vec2(gl_FragCoord.x / resolution.x, 1.0 - gl_FragCoord.y / resolution.y);
  float cellPx = uGrid.x;
  float dotSize = uGrid.y;
  int mode = int(uGrid.z + 0.5);
  int cols = int(uGrid.w + 0.5);
  vec3 background = uBackground.rgb;
  bool toSurface = uHover.w < 0.5;

  vec2 pixel = uv * resolution;
  vec2 origin = uPlacement.xy;
  int rows = int(uPlacement.z + 0.5);
  vec2 cell = floor((pixel - origin) / cellPx);
  if (cell.y < 0.0 || int(cell.y) >= rows || cell.x < 0.0 || int(cell.x) >= cols) {
    outColor = vec4(background, toSurface ? 1.0 : 0.0);
    return;
  }
  vec2 center = origin + (cell + 0.5) * cellPx;
  vec2 local = (pixel - center) / (cellPx * 0.5);
  vec2 cellUv = center / resolution;

  float level = 1.0;
  float fade = uMotion.w;
  if (fade > 0.0) {
    vec2 q = abs(uv * 2.0 - 1.0);
    float radius = pow(pow(q.x, 2.5) + pow(q.y, 2.5), 1.0 / 2.5) / pow(2.0, 1.0 / 2.5);
    level = 1.0 - smoothstep(max(0.0, 1.0 - fade * 2.2), 1.0, radius);
  }
  float noise = fbm(vec3((center + uMotion.xy) / uField.x + SEED, uField.w));
  float tone = clamp((noise * 0.5 + 0.5 - uField.y) * uField.z + 0.5, 0.0, 1.0);
  int band = int(min(tone, 0.999999) * 3.0);

  float charge = texelFetch(uCharges, ivec2(int(cell.x), int(cell.y)), 0).r;
  int stepped = (band + int(clamp(charge, 0.0, 0.999) * 3.0)) % 3;

  int shape = 2 - stepped;
  float size = dotSize;
  if (mode != 0) {
    shape = mode - 1;
    size = dotSize * mix(0.45, 1.0, float(stepped) / 2.0);
  }
  float introProgress = uPlacement.w;
  float front = 0.0;
  if (introProgress < ${INTRO_END.toFixed(2)}) {
    float radial = length((center - resolution * 0.5) / (resolution * 0.5)) * 0.70710678;
    float warp = cnoise(vec3(cellUv * vec2(3.2, 2.4) + SEED, 4.7)) * ${INTRO_WARP.toFixed(2)};
    float jitter = hash21(cell) * ${INTRO_JITTER.toFixed(2)};
    float spread = radial + warp + jitter + ${INTRO_WARP.toFixed(2)};
    float bandW = ${INTRO_BAND.toFixed(2)} * (0.6 + 0.8 * hash21(cell + vec2(17.0, 9.0)));
    float t = clamp((introProgress - spread) / bandW, 0.0, 1.0);
    if (t <= 0.0) {
      outColor = vec4(background, toSurface ? 1.0 : 0.0);
      return;
    }
    float back = t - 1.0;
    size = max(size * (1.0 + 2.70158 * back * back * back + 1.70158 * back * back), 0.02);
    front = 1.0 - smoothstep(0.0, 1.0, abs(introProgress - spread) / bandW);
  }
  float aa = 2.0 / cellPx;
  float coverage = smoothstep(aa, -aa, shapeDistance(local, shape, size));
  vec3 tint = mix(uColor.rgb, uHover.rgb, max(smoothstep(0.15, 0.85, charge), front * 0.35));
  vec3 rgb = mix(background, tint, coverage * level);
  if (toSurface) {
    outColor = vec4(rgb, 1.0);
    return;
  }
  float luminance = dot(tint * level, vec3(0.2126, 0.7152, 0.0722));
  float glow = max(0.0, (luminance - GLOW_THRESHOLD) / (1.0 - GLOW_THRESHOLD)) * coverage;
  outColor = vec4(rgb, glow);
}`;

    const BLUR_FRAG = `#version 300 es
precision highp float;
uniform vec4 uDirection;
uniform vec2 uSize;
uniform sampler2D uSource;
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float sigma = uDirection.z;
  int radius = int(ceil(3.0 * sigma));
  vec3 sum = vec3(0.0);
  float weight = 0.0;
  for (int i = -16; i <= 16; i++) {
    if (i < -radius || i > radius) continue;
    float offset = float(i);
    float w = exp(-(offset * offset) / (2.0 * sigma * sigma));
    vec4 smp = texture(uSource, uv + offset * uDirection.xy);
    sum += (uDirection.w > 0.5 ? smp.rgb * smp.a : smp.rgb) * w;
    weight += w;
  }
  outColor = vec4(sum / max(weight, 0.0001), 1.0);
}`;

    const COMP_FRAG = `#version 300 es
precision highp float;
uniform float uStrength;
uniform vec2 uSize;
uniform sampler2D uScene;
uniform sampler2D uGlow;
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  vec3 scene = texture(uScene, uv).rgb;
  vec3 glow = texture(uGlow, uv).rgb;
  outColor = vec4(scene + glow * uStrength, 1.0);
}`;

    const root = document.createElement('div');
    root.className = 'shape-waves';
    root.style.backgroundColor = theme.bg;
    const canvas = document.createElement('canvas');
    canvas.className = 'shape-waves__canvas';
    root.appendChild(canvas);
    host.appendChild(root);

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance'
    });
    if (!gl) {
      root.remove();
      return null;
    }

    const sceneProg = linkProgram(gl, FULLSCREEN_VERTEX, SCENE_FRAG, 'ShapeWaves:scene');
    const blurProg = linkProgram(gl, FULLSCREEN_VERTEX, BLUR_FRAG, 'ShapeWaves:blur');
    const compProg = linkProgram(gl, FULLSCREEN_VERTEX, COMP_FRAG, 'ShapeWaves:comp');
    if (!sceneProg || !blurProg || !compProg) {
      root.remove();
      return null;
    }

    const vao = gl.createVertexArray();
    const createTarget = (w, h) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return { texture, framebuffer, w, h };
    };
    const deleteTarget = (t) => {
      if (!t) return;
      gl.deleteTexture(t.texture);
      gl.deleteFramebuffer(t.framebuffer);
    };

    const chargeTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, chargeTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const s = {
      cellSize: 10,
      dotSize: 0.75,
      color: hexToRgb(theme.soft),
      hover: hexToRgb(theme.accent),
      bg: hexToRgb(theme.bg),
      speed: 1,
      scale: 1,
      contrast: 1,
      brightness: 0.42,
      flow: 0,
      direction: 0,
      fade: 0.25,
      splashRadius: 42,
      splashStrength: 0.42,
      glow: 0.35,
      introDuration: 1.6
    };

    let disposed = false;
    let raf = 0;
    let lastTime = 0;
    let time = (theme.variation || 0) * 0.17;
    let drift = [0, 0];
    let dpr = 1;
    let width = 1;
    let height = 1;
    let cols = 1;
    let rows = 1;
    let cellPx = 10;
    let gridOrigin = [0, 0];
    let charges = new Float32Array(1);
    let chargeBytes = new Uint8Array(1);
    let heights = new Float32Array(1);
    let previousHeights = new Float32Array(1);
    let chargesActive = false;
    let simBacklog = 0;
    let introStart = 0;
    let introProgress = (opts?.instant || prefersReduced()) ? INTRO_END : 0;
    let introArmed = !opts?.instant && !prefersReduced();
    let presented = false;
    let sceneTarget = null;
    let glowA = null;
    let glowB = null;
    let bounds = null;
    const pointer = { x: 0, y: 0, at: 0, inside: false };

    const uploadCharges = () => {
      for (let i = 0; i < charges.length; i++) {
        chargeBytes[i] = Math.min(255, Math.max(0, Math.round(charges[i] * 255)));
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.bindTexture(gl.TEXTURE_2D, chargeTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RED, gl.UNSIGNED_BYTE, chargeBytes);
    };

    const configureGrid = () => {
      const nextCols = Math.max(1, Math.round(width / (s.cellSize * dpr)));
      cellPx = width / nextCols;
      const nextRows = Math.max(1, Math.floor(height / cellPx));
      gridOrigin = [0, (height - nextRows * cellPx) / 2];
      if (nextCols === cols && nextRows === rows && charges.length === cols * rows) return;
      cols = nextCols;
      rows = nextRows;
      charges = new Float32Array(cols * rows);
      chargeBytes = new Uint8Array(cols * rows);
      heights = new Float32Array(cols * rows);
      previousHeights = new Float32Array(cols * rows);
      chargesActive = false;
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.bindTexture(gl.TEXTURE_2D, chargeTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, cols, rows, 0, gl.RED, gl.UNSIGNED_BYTE, chargeBytes);
    };

    const resize = () => {
      bounds = null;
      dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const nw = Math.max(1, Math.round(root.clientWidth * dpr));
      const nh = Math.max(1, Math.round(root.clientHeight * dpr));
      if (nw !== width || nh !== height || !sceneTarget) {
        width = nw;
        height = nh;
        canvas.width = width;
        canvas.height = height;
        deleteTarget(sceneTarget);
        deleteTarget(glowA);
        deleteTarget(glowB);
        sceneTarget = createTarget(width, height);
        const hw = Math.max(1, Math.ceil(width / 2));
        const hh = Math.max(1, Math.ceil(height / 2));
        glowA = createTarget(hw, hh);
        glowB = createTarget(hw, hh);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      configureGrid();
    };

    const splash = (x, y, strength) => {
      const sigma = Math.max(0.5, ((s.splashRadius * dpr) / cellPx) * 0.5);
      const reach = Math.ceil(sigma * 2.5);
      const centerCol = (x * dpr - gridOrigin[0]) / cellPx - 0.5;
      const centerRow = (y * dpr - gridOrigin[1]) / cellPx - 0.5;
      const minRow = Math.max(0, Math.floor(centerRow - reach));
      const maxRow = Math.min(rows - 1, Math.ceil(centerRow + reach));
      const minCol = Math.max(0, Math.floor(centerCol - reach));
      const maxCol = Math.min(cols - 1, Math.ceil(centerCol + reach));
      for (let row = minRow; row <= maxRow; row++) {
        const dy = row - centerRow;
        for (let col = minCol; col <= maxCol; col++) {
          const dx = col - centerCol;
          const bump = strength * Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
          const index = row * cols + col;
          heights[index] = Math.min(1.2, heights[index] + bump);
        }
      }
      chargesActive = true;
    };

    const stepRipples = () => {
      const lastCol = cols - 1;
      const lastRow = rows - 1;
      let peak = 0;
      for (let row = 0; row < rows; row++) {
        const up = (row === 0 ? row : row - 1) * cols;
        const down = (row === lastRow ? row : row + 1) * cols;
        const base = row * cols;
        for (let col = 0; col < cols; col++) {
          const index = base + col;
          const left = base + (col === 0 ? col : col - 1);
          const right = base + (col === lastCol ? col : col + 1);
          const h = heights[index];
          const lap = heights[left] + heights[right] + heights[up + col] + heights[down + col] - 4 * h;
          const vel = (h - previousHeights[index]) * WAVE_FRICTION;
          const next = (h + vel + WAVE_SPEED * lap) * WAVE_DECAY;
          previousHeights[index] = next;
          const c = Math.min(1, Math.max(0, next));
          charges[index] = c;
          if (c > peak) peak = c;
        }
      }
      const swap = heights;
      heights = previousHeights;
      previousHeights = swap;
      return peak;
    };

    const updateCharges = (dt) => {
      if (!chargesActive) return false;
      simBacklog = Math.min(simBacklog + dt, SIMULATION_STEP * 4);
      let peak = 1;
      while (simBacklog >= SIMULATION_STEP) {
        simBacklog -= SIMULATION_STEP;
        peak = stepRipples();
      }
      if (peak < SETTLED_THRESHOLD) {
        heights.fill(0);
        previousHeights.fill(0);
        charges.fill(0);
        chargesActive = false;
      }
      uploadCharges();
      return chargesActive;
    };

    const drawPass = (target, w, h) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.framebuffer : null);
      gl.viewport(0, 0, w, h);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const render = (now) => {
      raf = 0;
      if (disposed || !isActive() || document.hidden) {
        lastTime = 0;
        return;
      }
      const dt = lastTime ? Math.min(0.1, (now - lastTime) / 1000) : 0;
      lastTime = now;
      const reduce = prefersReduced();
      if (!reduce) {
        time += dt * TIME_RATE * s.speed;
      }
      updateCharges(dt);
      if (introArmed) {
        introArmed = false;
        introStart = now;
        introProgress = 0;
      }
      if (introProgress < INTRO_END) {
        introProgress = Math.min(INTRO_END, ((now - introStart) / 1000 / s.introDuration) * INTRO_END);
      }

      gl.useProgram(sceneProg.program);
      const su = sceneProg.uniforms;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, chargeTex);
      gl.uniform1i(su.uCharges, 0);
      gl.uniform4f(su.uResolution, width, height, 1 / width, 1 / height);
      gl.uniform4f(su.uPlacement, gridOrigin[0], gridOrigin[1], rows, introProgress);
      gl.uniform4f(su.uGrid, cellPx, s.dotSize, 0, cols);
      gl.uniform4f(su.uField, NOISE_CELLS * cellPx * s.scale, 0.5 - (s.brightness - 0.5) * 0.4, 2.8 * s.contrast, time);
      gl.uniform4f(su.uMotion, drift[0], drift[1], 0, s.fade);
      gl.uniform4f(su.uColor, s.color[0], s.color[1], s.color[2], 1);
      gl.uniform4f(su.uHover, s.hover[0], s.hover[1], s.hover[2], s.glow > 0 ? 1 : 0);
      gl.uniform4f(su.uBackground, s.bg[0], s.bg[1], s.bg[2], 1);
      drawPass(s.glow > 0 ? sceneTarget : null, width, height);

      if (s.glow > 0 && sceneTarget && glowA && glowB) {
        gl.useProgram(blurProg.program);
        const bu = blurProg.uniforms;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, sceneTarget.texture);
        gl.uniform1i(bu.uSource, 0);
        gl.uniform2f(bu.uSize, glowA.w, glowA.h);
        gl.uniform4f(bu.uDirection, 1 / glowA.w, 0, 4, 1);
        drawPass(glowA, glowA.w, glowA.h);

        gl.bindTexture(gl.TEXTURE_2D, glowA.texture);
        gl.uniform4f(bu.uDirection, 0, 1 / glowB.h, 4, 0);
        drawPass(glowB, glowB.w, glowB.h);

        gl.useProgram(compProg.program);
        const cu = compProg.uniforms;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, sceneTarget.texture);
        gl.uniform1i(cu.uScene, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, glowB.texture);
        gl.uniform1i(cu.uGlow, 1);
        gl.uniform2f(cu.uSize, width, height);
        gl.uniform1f(cu.uStrength, 2 * s.glow);
        drawPass(null, width, height);
      }

      if (!presented) {
        presented = true;
        root.setAttribute('data-ready', 'true');
      }
      if (!reduce || chargesActive || introProgress < INTRO_END) {
        raf = requestAnimationFrame(render);
      }
    };

    const wake = () => {
      if (disposed || !isActive() || document.hidden || raf) return;
      raf = requestAnimationFrame(render);
    };

    const onMove = (e) => {
      if (!isActive()) return;
      if (!bounds) bounds = root.getBoundingClientRect();
      const now = performance.now();
      const x = e.clientX - bounds.left;
      const y = e.clientY - bounds.top;
      const inside = x >= 0 && y >= 0 && x <= bounds.width && y <= bounds.height;
      if (inside) {
        const elapsed = pointer.inside ? Math.max(8, now - pointer.at) : 16;
        const travelled = pointer.inside ? Math.hypot(x - pointer.x, y - pointer.y) : 0;
        const speed = (travelled / elapsed) * 1000;
        splash(x, y, Math.min(1, 0.22 + speed * 0.0006) * s.splashStrength);
        wake();
      }
      pointer.x = x;
      pointer.y = y;
      pointer.at = now;
      pointer.inside = inside;
    };

    const onDown = (e) => {
      if (!isActive()) return;
      if (!bounds) bounds = root.getBoundingClientRect();
      const x = e.clientX - bounds.left;
      const y = e.clientY - bounds.top;
      if (x >= 0 && y >= 0 && x <= bounds.width && y <= bounds.height) {
        splash(x, y, s.splashStrength * 1.45);
        wake();
      }
    };

    const invalidateBounds = () => { bounds = null; };
    const ro = new ResizeObserver(() => { resize(); wake(); });
    ro.observe(root);
    if (interactive) {
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerdown', onDown, { passive: true });
    }
    window.addEventListener('scroll', invalidateBounds, { capture: true, passive: true });
    document.addEventListener('visibilitychange', wake);

    resize();
    wake();

    return {
      pulse(nx = 0.5, ny = 0.5, strength = 0.45) {
        if (disposed || !isActive() || prefersReduced()) return;
        if (!bounds) bounds = root.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        splash(bounds.width * clamp(nx, 0.1, 0.9), bounds.height * clamp(ny, 0.1, 0.9), s.splashStrength * 0.65 * clamp(strength, 0.2, 0.8));
        wake();
      },
      setActive(on) {
        if (on) { resize(); wake(); }
        else if (raf) { cancelAnimationFrame(raf); raf = 0; lastTime = 0; }
      },
      destroy() {
        disposed = true;
        if (raf) cancelAnimationFrame(raf);
        ro.disconnect();
        if (interactive) {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerdown', onDown);
        }
        window.removeEventListener('scroll', invalidateBounds, { capture: true });
        document.removeEventListener('visibilitychange', wake);
        deleteTarget(sceneTarget);
        deleteTarget(glowA);
        deleteTarget(glowB);
        gl.deleteTexture(chargeTex);
        gl.deleteVertexArray(vao);
        gl.deleteProgram(sceneProg.program);
        gl.deleteProgram(blurProg.program);
        gl.deleteProgram(compProg.program);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        root.remove();
      }
    };
  }

  /* ==========================================================================
     2) CRTWarp —— 官方 CRTWarp.jsx 1:1 完整移植版
     ========================================================================== */
  function mountCRTWarp(host, theme, isActive, opts) {
    const interactive = !opts || opts.interactive !== false;
    const CELL_ASPECT = 0.56;
    const INTRO_SECONDS = 1.6;
    const FLIP_SECONDS = 0.8;
    const TAU = Math.PI * 2;

    const VERTEX = `#version 300 es
in vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

    const CONTENT = `#version 300 es
precision highp float;
uniform vec2 uGrid;
uniform float uTime;
uniform float uAmplitude;
uniform float uFrequency;
uniform float uLevels;
uniform float uDecay;
uniform float uReveal;
uniform float uRise;
uniform vec4 uSeed;
uniform sampler2D uPrevious;
out vec4 outColor;

float field(vec2 uv, float t) {
  uv = (uv - 0.5) * uFrequency + 0.5;
  float f = 0.0;
  f += 0.7 * sin(0.5 * uv.x + t / 5.0 + uSeed.x);
  f += 3.0 * sin(1.6 * uv.y + t / 5.0 + uSeed.y);
  f += sin(10.0 * (uv.y * sin(t / 2.0 + uSeed.z) + uv.x * cos(t / 5.0)) + t / 2.0);
  float cx = uv.x + 0.5 * sin(t / 2.0 + uSeed.w);
  float cy = uv.y + 0.5 * cos(t / 4.0 + uSeed.x * 0.7);
  f += 0.4 * sin(sqrt(100.0 * cx * cx + 100.0 * cy * cy + 1.0) + t);
  f += 0.9 * sin(sqrt(75.0 * cx * cx + 25.0 * cy * cy + 1.0) + t);
  f -= 1.4 * sin(sqrt(256.0 * cx * cx + 25.0 * cy * cy + 1.0) + t);
  f += 0.3 * sin(0.5 * uv.y + uv.x + sin(t));
  return f;
}

void main() {
  vec2 cell = floor(gl_FragCoord.xy);
  vec2 uv = (cell + 0.5) / uGrid;
  float s = (0.5 + 0.499 * sin(field(uv, uTime) * uAmplitude)) * mix(1.0 / uLevels, 1.0, uReveal);
  float level = floor(s * uLevels) / max(uLevels - 1.0, 1.0);
  float previous = texelFetch(uPrevious, ivec2(cell), 0).r;
  float lifted = min(level, previous + uRise);
  outColor = vec4(max(lifted, previous * uDecay - 0.004), level, 0.0, 1.0);
}`;

    const GLOW = `#version 300 es
precision highp float;
uniform sampler2D uContent;
uniform vec2 uSize;
out vec4 outColor;
void main() {
  float v = texture(uContent, gl_FragCoord.xy / uSize).r;
  outColor = vec4(v * v, 0.0, 0.0, 1.0);
}`;

    const BLUR = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform vec2 uSize;
uniform vec2 uDirection;
uniform float uSigma;
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float stride = max(uSigma * 0.55, 0.5);
  float total = 0.0;
  float sum = 0.0;
  for (int i = -7; i <= 7; i++) {
    float x = float(i) * stride;
    float w = exp(-0.5 * x * x / (uSigma * uSigma));
    sum += texture(uSource, uv + uDirection * x / uSize).r * w;
    total += w;
  }
  outColor = vec4(sum / total, 0.0, 0.0, 1.0);
}`;

    const DISPLAY = `#version 300 es
precision highp float;
uniform sampler2D uContent;
uniform sampler2D uGlow;
uniform vec2 uGrid;
uniform vec2 uResolution;
uniform float uPixel;
uniform float uTime;
uniform vec3 uColor;
uniform vec3 uBackground;
uniform float uOpaque;
uniform float uLight;
uniform float uLines;
uniform float uScanline;
uniform float uCurve;
uniform float uCorners;
uniform int uMaskType;
uniform float uMask;
uniform float uBloom;
uniform float uBrightness;
uniform float uNoise;
uniform float uFlicker;
uniform float uInterference;
uniform float uVignette;
uniform float uShift;
uniform float uWarm;
uniform float uFocus;
uniform float uStatic;
uniform float uRoll;
uniform float uTear;
uniform float uGain;
uniform vec4 uMagnet;
uniform float uPurity;
out vec4 outColor;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

vec2 curve(vec2 uv) {
  if (uCurve <= 0.0) return uv;
  vec2 p = (uv - 0.5) * 2.0;
  float corner = uCurve / sqrt(max(uCurve * uCurve - 2.0, 0.001));
  p = uCurve * p / sqrt(max(uCurve * uCurve - dot(p, p), 0.001));
  p /= corner;
  return p * 0.5 + 0.5;
}

float lineValue(float x, float y) {
  if (x < 0.0 || x > 1.0 || y < 0.0 || y > 1.0) return 0.0;
  float cx = x * uGrid.x - 0.5;
  float c0 = floor(cx);
  int row = int(clamp(floor(y * uGrid.y), 0.0, uGrid.y - 1.0));
  float a = texelFetch(uContent, ivec2(int(clamp(c0, 0.0, uGrid.x - 1.0)), row), 0).r;
  float b = texelFetch(uContent, ivec2(int(clamp(c0 + 1.0, 0.0, uGrid.x - 1.0)), row), 0).r;
  float soft = mix(0.5, 0.14, uFocus);
  return pow(mix(a, b, smoothstep(0.5 - soft, 0.5 + soft, cx - c0)), 1.25);
}

float beam(vec2 uv) {
  float ly = uv.y * uLines - 0.5;
  float r0 = floor(ly);
  float f = ly - r0;
  float a = lineValue(uv.x, (r0 + 0.5) / uLines);
  float b = lineValue(uv.x, (r0 + 1.5) / uLines);
  float nearest = f < 0.5 ? a : b;
  float sa = mix(0.16, 0.34, sqrt(a));
  float sb = mix(0.16, 0.34, sqrt(b));
  float lit = a * exp(-0.5 * f * f / (sa * sa)) + b * exp(-0.5 * (1.0 - f) * (1.0 - f) / (sb * sb));
  return mix(nearest, lit * 1.18, uScanline * mix(0.3, 1.0, uFocus));
}

vec3 maskAt(vec2 px) {
  if (uMaskType == 0 || uMask <= 0.0) return vec3(1.0);
  float size = max(1.0, floor(uPixel + 0.5));
  vec2 q = floor(px / size);
  float low = 1.0 - uMask;
  vec3 m = vec3(low);
  float column = q.x;
  if (uMaskType == 2) column += mod(floor(q.y / 2.0), 2.0) * 1.5;
  int stripe = int(mod(floor(column), 3.0));
  if (stripe == 0) m.r = 1.0;
  else if (stripe == 1) m.g = 1.0;
  else m.b = 1.0;
  if (uMaskType == 2 && mod(q.y, 2.0) > 0.5) m *= mix(1.0, 0.72, uMask);
  if (uMaskType == 3) {
    float slot = mod(q.y + mod(floor(q.x / 3.0), 2.0) * 2.0, 4.0);
    if (slot < 1.0) m *= mix(1.0, 0.45, uMask);
  }
  return m / sqrt((1.0 + 2.0 * low) / 3.0);
}

vec3 phosphor(vec3 cov) {
  float peak = max(max(uColor.r, uColor.g), max(uColor.b, 0.001));
  vec3 weight = 1.0 - uColor / peak;
  return uColor * cov * pow(max(cov, vec3(0.0001)), 0.7 * weight);
}

void main() {
  vec2 frag = gl_FragCoord.xy / uResolution;
  float aspect = uResolution.x / uResolution.y;
  vec2 uv = curve(frag);
  float shape = 1.0;
  if (uCorners > 0.0) {
    float margin = uCorners * 0.035;
    float radius = uCorners * 0.1;
    vec2 p = (uv - 0.5) * vec2(aspect, 1.0);
    vec2 box = (0.5 - margin) * vec2(aspect, 1.0);
    vec2 q = abs(p) - box + radius;
    float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
    float aa = max(fwidth(sd), 0.0005);
    shape = (1.0 - smoothstep(-aa, aa, sd)) * mix(1.0, smoothstep(0.0, 0.06, -sd), 0.35);
    uv = (uv - 0.5) / (1.0 - 2.0 * margin) + 0.5;
  }
  float rolling = step(0.0001, abs(uRoll));
  uv.y += uRoll;
  float wrapped = fract(uv.y);
  uv.y = mix(uv.y, wrapped, rolling);
  float offset = fract(uRoll);
  float reach = smoothstep(0.0, 0.08, min(offset, 1.0 - offset));
  float blank = mix(1.0, smoothstep(0.0, 0.05, wrapped) * smoothstep(1.0, 0.95, wrapped), rolling * reach);

  float line = floor(uv.y * uLines);
  float tick = floor(uTime * 30.0);
  uv.x += uTear * (sin(uv.y * 21.0 + uTime * 37.0) * 0.6 + hash(vec2(line, tick)) - 0.5) * 0.05;
  uv.x += uInterference * 0.003 * (hash(vec2(line * 0.37, floor(uTime * 24.0))) - 0.5);

  vec2 dp = (frag - uMagnet.xy) * vec2(aspect, 1.0);
  float fall = exp(-dot(dp, dp) / max(uMagnet.w * uMagnet.w, 0.0001));
  vec2 swirl = vec2(-dp.y, dp.x) / vec2(aspect, 1.0) * fall * uMagnet.z * 0.5;
  vec3 spread = mix(vec3(0.85), vec3(1.0, 0.6, 0.2), uPurity);

  vec3 level = vec3(
    beam(uv + swirl * spread.r + vec2(uShift, 0.0)),
    beam(uv + swirl * spread.g),
    beam(uv + swirl * spread.b - vec2(uShift, 0.0))
  );

  float turn = uTime * 0.35;
  vec2 axis = vec2(cos(turn), sin(turn));
  float lobe = dot(dp, axis) / max(uMagnet.w, 0.0001);
  float side = dot(dp, vec2(-axis.y, axis.x)) / max(uMagnet.w, 0.0001);
  vec3 purity = vec3(lobe, -0.35 * lobe + 0.6 * side, -lobe);
  level *= 1.0 + uPurity * fall * uMagnet.z * 0.9 * purity;

  float glow = texture(uGlow, uv).r * uBloom;
  float hum = 1.0 - uInterference * 0.24 * smoothstep(0.2, 1.0, 0.5 + 0.5 * sin((frag.y - uTime * 0.09) * 6.2831853));
  float flick = 1.0 + uFlicker * 0.1 * (hash(vec2(floor(uTime * 60.0), 7.3)) - 0.5);
  float grain = hash(gl_FragCoord.xy + fract(uTime) * 173.0) - 0.5;
  vec2 v = frag - 0.5;
  float vignette = mix(1.0, smoothstep(0.0, 1.0, clamp(1.0 - dot(v, v) * 2.0, 0.0, 1.0)), uVignette);
  float gain = uBrightness * hum * flick * vignette * blank * uGain * uWarm;

  float noise = hash(floor(gl_FragCoord.xy / (uPixel * 1.5)) + fract(uTime * 13.7) * 91.0);
  level = mix(level, vec3(noise * noise * 1.15), uStatic);
  level *= gain * (1.0 + grain * uNoise * 2.0);
  level *= maskAt(gl_FragCoord.xy);
  glow *= gain * shape * (1.0 + 0.6 * (1.0 - uFocus));
  level *= shape;

  vec3 color;
  float alpha;
  if (uLight < 0.5) {
    vec3 cov = clamp(level, 0.0, 1.0);
    vec3 light = phosphor(cov) + uColor * glow * 0.5 * (1.0 - cov);
    vec3 excess = max(level - 1.1, 0.0);
    light += (1.0 - light) * (1.0 - exp(-excess * 0.6));
    light = clamp(light, 0.0, 1.0);
    color = uBackground + light * (1.0 - uBackground);
    alpha = max(max(light.r, light.g), light.b);
    if (uOpaque < 0.5) color = light;
  } else {
    vec3 cov = clamp(level * 0.86, 0.0, 0.88);
    cov += clamp(glow * 0.12, 0.0, 0.2) * (1.0 - cov);
    color = mix(uBackground, uColor, cov);
    alpha = max(max(cov.r, cov.g), cov.b);
    if (uOpaque < 0.5) color = uColor * cov;
  }
  outColor = uOpaque > 0.5 ? vec4(color, 1.0) : vec4(color, alpha);
}`;

    const seedFor = (ch) => {
      const a = Math.sin(ch * 12.9898 + 1.7) * 43758.5453;
      const b = Math.sin(ch * 78.233 + 4.1) * 24634.6345;
      const c = Math.sin(ch * 37.719 + 2.9) * 17431.7731;
      const d = Math.sin(ch * 91.113 + 0.3) * 31337.1337;
      const f = (v) => (v - Math.floor(v)) * TAU;
      return ch === 0 ? [0, 0, 0, 0] : [f(a), f(b), f(c), f(d)];
    };

    const introAt = (t) => {
      if (t >= INTRO_SECONDS) return [1, 1, 1];
      return [
        smooth(clamp(t / INTRO_SECONDS, 0, 1)),
        smooth(clamp(t / 0.6, 0, 1)),
        smooth(clamp((t - 0.15) / (INTRO_SECONDS - 0.15), 0, 1))
      ];
    };

    const container = document.createElement('div');
    container.className = 'crt-warp-container';
    const canvas = document.createElement('canvas');
    canvas.className = 'crt-warp-canvas';
    container.appendChild(canvas);
    host.appendChild(container);

    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      powerPreference: 'high-performance'
    });
    if (!gl) { container.remove(); return null; }

    const content = linkProgram(gl, VERTEX, CONTENT, 'CRTWarp:content', true);
    const glowSource = linkProgram(gl, VERTEX, GLOW, 'CRTWarp:glow', true);
    const blur = linkProgram(gl, VERTEX, BLUR, 'CRTWarp:blur', true);
    const display = linkProgram(gl, VERTEX, DISPLAY, 'CRTWarp:display', true);
    if (!content || !glowSource || !blur || !display) {
      container.remove();
      return null;
    }

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const createTarget = (w, h) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return { texture, framebuffer, width: w, height: h };
    };
    const deleteTarget = (t) => {
      if (!t) return;
      gl.deleteTexture(t.texture);
      gl.deleteFramebuffer(t.framebuffer);
    };

    const s = {
      ink: hexToRgb(theme.primary),
      paper: hexToRgb(theme.bg),
      lightMode: false,
      speed: 0.5,
      variation: theme.variation || 0,
      amplitude: 0.3 / 0.28,
      frequency: 2.5 / 2.2,
      levels: 3,
      columns: 80,
      persistence: 0.4,
      curve: 1.1 + 0.42 / 0.25,
      corners: 0,
      scanline: 0.6,
      lines: 200,
      mask: 1,
      maskStrength: 0.3,
      bloom: 1.5,
      bloomRadius: 1,
      rgbShift: 0.003,
      noise: 0.1,
      flicker: 0.15,
      interference: 0.2,
      vignette: 0.3,
      brightness: 1,
      intro: !opts?.instant,
      mouseReact: true,
      mouseStrength: 0.5,
      changeOnClick: true,
      dpr: MAX_DPR
    };

    const state = {
      width: 1, height: 1, pixel: 1,
      grid: [0, 0], cells: [null, null], glows: [null, null],
      flip: 0, time: 0, clock: 0, last: 0, raf: 0,
      introAt: -1, flipAt: -1, flipped: true, channel: 0,
      pointer: [0.5, 0.5], magnet: [0.5, 0.5, 0, 0, 0], magnetGoal: 0,
      lost: false, disposed: false
    };

    const ensureTargets = () => {
      const cols = s.columns;
      const rows = clamp(Math.round((cols * CELL_ASPECT * state.height) / Math.max(state.width, 1)), 4, 300);
      if (cols !== state.grid[0] || rows !== state.grid[1]) {
        state.cells.forEach(deleteTarget);
        state.cells = [createTarget(cols, rows), createTarget(cols, rows)];
        state.grid = [cols, rows];
      }
      const gw = Math.max(1, Math.round(state.width / 4));
      const gh = Math.max(1, Math.round(state.height / 4));
      const glow = state.glows[0];
      if (!glow || glow.width !== gw || glow.height !== gh) {
        state.glows.forEach(deleteTarget);
        state.glows = [createTarget(gw, gh), createTarget(gw, gh)];
      }
    };

    const resize = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, s.dpr);
      const w = Math.max(1, Math.round(container.clientWidth * ratio));
      const h = Math.max(1, Math.round(container.clientHeight * ratio));
      state.pixel = ratio;
      if (w === state.width && h === state.height) return;
      state.width = w;
      state.height = h;
      canvas.width = w;
      canvas.height = h;
    };

    const draw = (target, w, h) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.framebuffer : null);
      gl.viewport(0, 0, w, h);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const bindTex = (unit, texture, loc) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(loc, unit);
    };

    const render = (dt, reduced) => {
      ensureTargets();
      const [cols, rows] = state.grid;
      const seed = seedFor(s.variation + state.channel);
      const introClock = state.introAt < 0 ? 0 : state.clock - state.introAt;
      const [reveal, warm, focus] = s.intro && !reduced ? introAt(introClock) : [1, 1, 1];
      const previous = state.cells[state.flip];
      const next = state.cells[1 - state.flip];
      const [glowA, glowB] = state.glows;
      if (!previous || !next || !glowA || !glowB) return;

      gl.useProgram(content.program);
      gl.uniform2f(content.uniforms.uGrid, cols, rows);
      gl.uniform1f(content.uniforms.uTime, state.time);
      gl.uniform1f(content.uniforms.uAmplitude, s.amplitude);
      gl.uniform1f(content.uniforms.uFrequency, s.frequency);
      gl.uniform1f(content.uniforms.uLevels, s.levels);
      gl.uniform1f(content.uniforms.uDecay, reduced ? 0 : Math.pow(s.persistence, dt * 60));
      gl.uniform1f(content.uniforms.uReveal, reveal);
      gl.uniform1f(content.uniforms.uRise, reveal < 1 ? dt / 0.22 : 1);
      gl.uniform4f(content.uniforms.uSeed, seed[0], seed[1], seed[2], seed[3]);
      bindTex(0, previous.texture, content.uniforms.uPrevious);
      draw(next, cols, rows);
      state.flip = 1 - state.flip;

      gl.useProgram(glowSource.program);
      gl.uniform2f(glowSource.uniforms.uSize, glowA.width, glowA.height);
      bindTex(0, next.texture, glowSource.uniforms.uContent);
      draw(glowA, glowA.width, glowA.height);

      const sigma = Math.max(0.6, (glowA.height / 48) * s.bloomRadius);
      gl.useProgram(blur.program);
      gl.uniform2f(blur.uniforms.uSize, glowA.width, glowA.height);
      gl.uniform1f(blur.uniforms.uSigma, sigma);
      gl.uniform2f(blur.uniforms.uDirection, 1, 0);
      bindTex(0, glowA.texture, blur.uniforms.uSource);
      draw(glowB, glowB.width, glowB.height);
      gl.uniform2f(blur.uniforms.uDirection, 0, 1);
      bindTex(0, glowB.texture, blur.uniforms.uSource);
      draw(glowA, glowA.width, glowA.height);

      let roll = 0, tear = 0, staticNoise = 0, gain = 1;
      if (state.flipAt >= 0) {
        const t = state.clock - state.flipAt;
        if (!state.flipped && t >= 0.22) {
          state.flipped = true;
          state.channel += 1;
        }
        if (t >= FLIP_SECONDS) {
          state.flipAt = -1;
        } else {
          const p = t / FLIP_SECONDS;
          roll = easeInOut(p);
          tear = Math.sin(Math.PI * clamp(t / 0.5, 0, 1)) * 0.6;
          staticNoise = Math.sin(Math.PI * clamp(t / 0.55, 0, 1)) * 0.75;
          gain = 1 - 0.3 * Math.sin(Math.PI * p);
        }
      }

      gl.useProgram(display.program);
      const u = display.uniforms;
      bindTex(0, next.texture, u.uContent);
      bindTex(1, glowA.texture, u.uGlow);
      gl.uniform2f(u.uGrid, cols, rows);
      gl.uniform2f(u.uResolution, state.width, state.height);
      gl.uniform1f(u.uPixel, state.pixel);
      gl.uniform1f(u.uTime, reduced ? 0 : state.clock);
      gl.uniform3f(u.uColor, s.ink[0], s.ink[1], s.ink[2]);
      gl.uniform3f(u.uBackground, s.paper[0], s.paper[1], s.paper[2]);
      gl.uniform1f(u.uOpaque, 1);
      gl.uniform1f(u.uLight, 0);
      gl.uniform1f(u.uLines, s.lines);
      gl.uniform1f(u.uScanline, s.scanline);
      gl.uniform1f(u.uCurve, s.curve);
      gl.uniform1f(u.uCorners, s.corners);
      gl.uniform1i(u.uMaskType, s.mask);
      gl.uniform1f(u.uMask, s.maskStrength);
      gl.uniform1f(u.uBloom, s.bloom);
      gl.uniform1f(u.uBrightness, s.brightness);
      gl.uniform1f(u.uNoise, s.noise);
      gl.uniform1f(u.uFlicker, reduced ? 0 : s.flicker);
      gl.uniform1f(u.uInterference, s.interference);
      gl.uniform1f(u.uVignette, s.vignette);
      gl.uniform1f(u.uShift, s.rgbShift);
      gl.uniform1f(u.uWarm, warm);
      gl.uniform1f(u.uFocus, focus);
      gl.uniform1f(u.uStatic, staticNoise);
      gl.uniform1f(u.uRoll, roll);
      gl.uniform1f(u.uTear, tear);
      gl.uniform1f(u.uGain, gain);
      gl.uniform4f(u.uMagnet, state.magnet[0], 1 - state.magnet[1], state.magnet[4] * s.mouseStrength * 2, 0.24);
      gl.uniform1f(u.uPurity, 1);
      draw(null, state.width, state.height);
    };

    const tick = (now) => {
      state.raf = 0;
      if (state.disposed || !isActive() || document.hidden || state.lost) {
        state.last = 0;
        return;
      }
      const dt = state.last ? Math.min((now - state.last) / 1000, 0.1) : 1 / 60;
      state.last = now;
      const reduced = prefersReduced();
      state.clock += dt;
      if (state.introAt < 0) state.introAt = state.clock;
      if (!reduced) state.time += dt * s.speed;

      const m = state.magnet;
      const omega = TAU / 0.3;
      for (let i = 0; i < 2; i++) {
        const accel = -omega * omega * (m[i] - state.pointer[i]) - 2 * omega * m[2 + i];
        m[2 + i] += accel * dt;
        m[i] += m[2 + i] * dt;
      }
      const goal = s.mouseReact && !reduced ? state.magnetGoal : 0;
      m[4] += (goal - m[4]) * (1 - Math.exp(-dt / 0.18));

      resize();
      render(dt, reduced);
      state.raf = requestAnimationFrame(tick);
    };

    const wake = () => {
      if (state.disposed || !isActive() || document.hidden || state.lost || state.raf) return;
      state.raf = requestAnimationFrame(tick);
    };

    const local = (e) => {
      const rect = container.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / Math.max(rect.width, 1),
        y: (e.clientY - rect.top) / Math.max(rect.height, 1),
        inside: e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom
      };
    };

    const onMove = (e) => {
      if (!isActive()) return;
      const pt = local(e);
      if (pt.inside) {
        if (state.magnetGoal === 0 && state.magnet[4] < 0.02) {
          state.magnet[0] = pt.x; state.magnet[1] = pt.y;
          state.magnet[2] = 0; state.magnet[3] = 0;
        }
        state.pointer = [pt.x, pt.y];
      }
      state.magnetGoal = pt.inside ? 1 : 0;
    };

    const onLeave = () => { state.magnetGoal = 0; };

    const onDown = (e) => {
      if (!isActive() || !s.changeOnClick || e.button !== 0) return;
      if (e.target instanceof Element && e.target.closest('a, button, input, textarea, select, label, [role="button"]')) return;
      const pt = local(e);
      if (!pt.inside || state.flipAt >= 0) return;
      state.flipAt = state.clock;
      state.flipped = false;
    };

    const onLost = (e) => { e.preventDefault(); state.lost = true; };
    const ro = new ResizeObserver(() => { resize(); wake(); });
    ro.observe(container);
    if (interactive) {
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerdown', onDown);
      document.documentElement.addEventListener('pointerleave', onLeave);
    }
    canvas.addEventListener('webglcontextlost', onLost);
    document.addEventListener('visibilitychange', wake);

    let pulseRelaxTimer = 0;
    resize();
    wake();

    return {
      pulse(nx = 0.5, ny = 0.5, strength = 0.45) {
        if (state.disposed || !isActive() || prefersReduced()) return;
        const px = clamp(nx, 0.15, 0.85), py = clamp(ny, 0.15, 0.85);
        state.pointer = [px, py];
        state.magnetGoal = clamp(strength, 0.2, 0.65) * 0.72;
        clearTimeout(pulseRelaxTimer);
        pulseRelaxTimer = setTimeout(() => { state.magnetGoal = 0; }, 680);
        wake();
      },
      setActive(on) {
        if (on) { resize(); wake(); }
        else {
          clearTimeout(pulseRelaxTimer);
          state.magnetGoal = 0;
          if (state.raf) { cancelAnimationFrame(state.raf); state.raf = 0; state.last = 0; }
        }
      },
      destroy() {
        state.disposed = true;
        clearTimeout(pulseRelaxTimer);
        if (state.raf) cancelAnimationFrame(state.raf);
        ro.disconnect();
        if (interactive) {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerdown', onDown);
          document.documentElement.removeEventListener('pointerleave', onLeave);
        }
        canvas.removeEventListener('webglcontextlost', onLost);
        document.removeEventListener('visibilitychange', wake);
        state.cells.forEach(deleteTarget);
        state.glows.forEach(deleteTarget);
        [content, glowSource, blur, display].forEach((p) => gl.deleteProgram(p.program));
        gl.deleteBuffer(buffer);
        gl.deleteVertexArray(vao);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        container.remove();
      }
    };
  }

  /* ==========================================================================
     3) PixelBlast —— 官方 PixelBlast.jsx 1:1 完整移植版
     ========================================================================== */
  function mountPixelBlast(host, theme, isActive, opts) {
    const interactive = !opts || opts.interactive !== false;
    const MAX_CLICKS = 10;
    const INTRO_SECONDS = 1.8;
    const SHAPES = { square: 0, circle: 1, triangle: 2, diamond: 3, cross: 4, ring: 5 };
    const bayer2 = (x, y) => (Math.floor(x) / 2 + Math.floor(y) * Math.floor(y) * 0.75) % 1;
    const bayer8 = (x, y) => (bayer2(x / 4, y / 4) * 0.25 + bayer2(x / 2, y / 2)) * 0.25 + bayer2(x, y);
    const BAYER_TABLE = Array.from({ length: 64 }, (_, i) => bayer8(i % 8, Math.floor(i / 8)).toFixed(6)).join(', ');
    const RANGE_MIN = -6;
    const RANGE_MAX = 10;

    const PACKING = `
const float RANGE_MIN = ${RANGE_MIN.toFixed(1)};
const float RANGE_MAX = ${RANGE_MAX.toFixed(1)};
vec2 pack16(float value) {
  float x = floor(clamp((value - RANGE_MIN) / (RANGE_MAX - RANGE_MIN), 0.0, 1.0) * 65535.0 + 0.5);
  float hi = floor(x / 256.0);
  return vec2(hi, x - hi * 256.0) / 255.0;
}
float unpack16(vec2 c) {
  float x = floor(c.x * 255.0 + 0.5) * 256.0 + floor(c.y * 255.0 + 0.5);
  return RANGE_MIN + x / 65535.0 * (RANGE_MAX - RANGE_MIN);
}
`;

    const CELL_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;

uniform vec2 uResolution;
uniform float uTime;
uniform float uPixelSize;
uniform float uScale;
uniform float uDensity;
uniform int uEnableRipples;
uniform float uRippleSpeed;
uniform float uRippleThickness;
uniform float uRippleIntensity;
uniform vec2 uClickPos[${MAX_CLICKS}];
uniform float uClickAge[${MAX_CLICKS}];
uniform ivec2 uOrigin;
uniform vec2 uDrift;
uniform int uHover;
uniform vec2 uMouse;
uniform float uMouseRadius;
uniform float uMousePresence;
uniform float uIntro;
uniform sampler2D uPrev;
uniform float uDecay;
uniform float uFresh;
out vec4 outCell;
${PACKING}
float hash11(float n) { return fract(sin(n) * 43758.5453); }
float vnoise(vec3 p) {
  vec3 ip = floor(p);
  vec3 fp = fract(p);
  float n000 = hash11(dot(ip + vec3(0.0, 0.0, 0.0), vec3(1.0, 57.0, 113.0)));
  float n100 = hash11(dot(ip + vec3(1.0, 0.0, 0.0), vec3(1.0, 57.0, 113.0)));
  float n010 = hash11(dot(ip + vec3(0.0, 1.0, 0.0), vec3(1.0, 57.0, 113.0)));
  float n110 = hash11(dot(ip + vec3(1.0, 1.0, 0.0), vec3(1.0, 57.0, 113.0)));
  float n001 = hash11(dot(ip + vec3(0.0, 0.0, 1.0), vec3(1.0, 57.0, 113.0)));
  float n101 = hash11(dot(ip + vec3(1.0, 0.0, 1.0), vec3(1.0, 57.0, 113.0)));
  float n011 = hash11(dot(ip + vec3(0.0, 1.0, 1.0), vec3(1.0, 57.0, 113.0)));
  float n111 = hash11(dot(ip + vec3(1.0, 1.0, 1.0), vec3(1.0, 57.0, 113.0)));
  vec3 w = fp * fp * fp * (fp * (fp * 6.0 - 15.0) + 10.0);
  float x00 = mix(n000, n100, w.x);
  float x10 = mix(n010, n110, w.x);
  float x01 = mix(n001, n101, w.x);
  float x11 = mix(n011, n111, w.x);
  float y0 = mix(x00, x10, w.y);
  float y1 = mix(x01, x11, w.y);
  return mix(y0, y1, w.z) * 2.0 - 1.0;
}
float fbm2(vec2 uv, float t) {
  vec3 p = vec3(uv * uScale, t);
  float amp = 1.0;
  float freq = 1.0;
  float sum = 1.0;
  for (int i = 0; i < 5; ++i) {
    sum += amp * vnoise(p * freq);
    freq *= 1.25;
    amp *= 1.0;
  }
  return sum * 0.5 + 0.5;
}
void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  float aspectRatio = uResolution.x / uResolution.y;
  float cellPixelSize = 8.0 * uPixelSize;
  vec2 cellId = vec2(texel + uOrigin);
  vec2 cellCoord = cellId * cellPixelSize;
  vec2 uv = cellCoord / uResolution * vec2(aspectRatio, 1.0);

  float base = fbm2(uv + uDrift, uTime * 0.05);
  base = base * 0.5 - 0.65;
  float feed = base + (uDensity - 0.5) * 0.3;
  if (uEnableRipples == 1) {
    for (int i = 0; i < ${MAX_CLICKS}; ++i) {
      vec2 pos = uClickPos[i];
      if (pos.x < 0.0) continue;
      vec2 cuv = (((pos - uResolution * 0.5 - cellPixelSize * 0.5) / uResolution)) * vec2(aspectRatio, 1.0);
      float t = max(uClickAge[i], 0.0);
      float r = distance(uv, cuv);
      float waveR = uRippleSpeed * t;
      float ring = exp(-pow((r - waveR) / uRippleThickness, 2.0));
      float atten = exp(-1.0 * t) * exp(-10.0 * r);
      feed = max(feed, ring * atten * uRippleIntensity);
    }
  }
  if (uIntro < 1.0) {
    vec2 center = (-cellPixelSize * 0.5 / uResolution) * vec2(aspectRatio, 1.0);
    float reach = length(vec2(aspectRatio, 1.0)) * 0.5 + 0.2;
    float eased = 1.0 - pow(1.0 - uIntro, 2.4);
    float front = eased * reach;
    float r = distance(uv, center);
    float shown = smoothstep(front + 0.04, front - 0.06, r);
    float ring = exp(-pow((r - front) / 0.07, 2.0)) * (1.0 - uIntro);
    feed = mix(-1.0, feed, shown);
    feed = max(feed, ring * 1.4);
  }
  float brush = 0.0;
  if (uHover > 0) {
    vec2 d = (cellCoord + cellPixelSize * 0.5 + uResolution * 0.5 - uMouse) / max(uMouseRadius, 1.0);
    brush = exp(-dot(d, d)) * uMousePresence;
  }
  vec4 prev = texelFetch(uPrev, texel, 0) * (1.0 - uFresh);
  float trail = max(brush, max(prev.a * uDecay - 1.0 / 255.0, 0.0));
  if (uHover == 2) feed += trail * 0.9;
  outCell = vec4(pack16(feed), clamp((feed + 0.5) * 0.5, 0.0, 1.0), trail);
}`;

    const MAIN_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;

uniform vec3 uColor;
uniform vec3 uAccent;
uniform vec2 uResolution;
uniform float uTime;
uniform float uClock;
uniform float uPixelSize;
uniform float uPixelJitter;
uniform float uEdgeFade;
uniform int uShapeType;
uniform sampler2D uCells;
uniform ivec2 uOrigin;
uniform ivec2 uCellCount;
uniform float uSoftness;
uniform float uSmoothing;
uniform float uGlow;
uniform float uTwinkle;
uniform float uLightMode;
uniform float uTransparent;
uniform float uNoise;
uniform int uHover;
uniform mat3 uPlane;
uniform float uTilted;
out vec4 fragColor;
${PACKING}
const float BAYER[64] = float[64](${BAYER_TABLE});
vec2 gDx;
vec2 gDy;
float aaFrom(vec2 grad) { return abs(dot(grad, gDx)) + abs(dot(grad, gDy)); }

float maskSquare(vec2 p, float cov, float soft) {
  if (soft <= 0.0) return cov;
  float side = 0.5 * sqrt(clamp(cov, 0.0, 1.0));
  vec2 c = p - 0.5;
  vec2 q = abs(c) - side;
  float d = max(q.x, q.y);
  vec2 grad = q.x > q.y ? vec2(sign(c.x), 0.0) : vec2(0.0, sign(c.y));
  float aa = max(aaFrom(grad), 1e-4);
  return 1.0 - smoothstep(-aa * 0.5, aa * 0.5, d);
}
float maskCircle(vec2 p, float cov) {
  float r = sqrt(cov) * 0.25;
  vec2 c = p - 0.5;
  float len = length(c);
  float d = len - r;
  float aa = 0.5 * aaFrom(c / max(len, 1e-5));
  return cov * (1.0 - smoothstep(-aa, aa, d * 2.0));
}
float maskTriangle(vec2 p, vec2 id, float cov) {
  bool flip = mod(id.x + id.y, 2.0) > 0.5;
  if (flip) p.x = 1.0 - p.x;
  float r = sqrt(cov);
  float d = p.y - r * (1.0 - p.x);
  float aa = max(aaFrom(vec2(flip ? -r : r, 1.0)), 1e-4);
  return cov * clamp(0.5 - d / aa, 0.0, 1.0);
}
float maskDiamond(vec2 p, float cov) {
  float r = sqrt(cov) * 0.564;
  return step(abs(p.x - 0.49) + abs(p.y - 0.49), r);
}
float maskCross(vec2 p, float cov) {
  float s = sqrt(clamp(cov, 0.0, 1.0));
  vec2 c = p - 0.5;
  vec2 q = abs(c);
  float arm = 0.42 * s;
  float bar = 0.13 * s + 0.02;
  float a1 = max(q.x - arm, q.y - bar);
  float a2 = max(q.x - bar, q.y - arm);
  float d = min(a1, a2);
  bool horizontal = a1 < a2 ? q.x - arm > q.y - bar : q.x - bar > q.y - arm;
  vec2 grad = horizontal ? vec2(sign(c.x), 0.0) : vec2(0.0, sign(c.y));
  float aa = max(aaFrom(grad), 1e-4);
  return 1.0 - smoothstep(-aa * 0.5, aa * 0.5, d);
}
float maskRing(vec2 p, float cov) {
  float s = sqrt(clamp(cov, 0.0, 1.0));
  vec2 c = p - 0.5;
  float len = length(c);
  float d = abs(len - 0.3 * s) - 0.09 * s;
  vec2 grad = sign(len - 0.3 * s) * c / max(len, 1e-5);
  float aa = max(aaFrom(grad), 1e-4);
  return 1.0 - smoothstep(-aa * 0.5, aa * 0.5, d);
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

void main() {
  float pixelSize = uPixelSize;
  vec2 screen = gl_FragCoord.xy;
  vec4 empty = uTransparent < 0.5 ? vec4(vec3(uLightMode > 0.5 ? 1.0 : 0.0), 1.0) : vec4(0.0);
  float lod = 0.0;
  float depthFade = 1.0;
  if (uTilted > 0.5) {
    vec3 plane = uPlane * vec3(screen.x, uResolution.y - screen.y, 1.0);
    screen = vec2(plane.x, uResolution.y * plane.z - plane.y) / max(plane.z, 1e-4);
    float footprint = length(fwidth(screen));
    lod = smoothstep(0.3, 0.85, footprint / pixelSize);
    depthFade = (1.0 - smoothstep(0.45, 1.0, footprint / (8.0 * pixelSize))) * step(0.0, plane.z);
  }
  vec2 fragCoord = screen - uResolution * 0.5;
  gDx = dFdx(fragCoord) / pixelSize;
  gDy = dFdy(fragCoord) / pixelSize;
  if (depthFade <= 0.0) { fragColor = empty; return; }

  float cellPixelSize = 8.0 * pixelSize;
  vec2 cellId = floor(fragCoord / cellPixelSize);
  ivec2 texel = clamp(ivec2(cellId) - uOrigin, ivec2(0), uCellCount - 1);
  vec2 smoothAt = (fragCoord / cellPixelSize - vec2(uOrigin)) / vec2(uCellCount);
  vec4 blended = texture(uCells, smoothAt);
  float smoothFeed = blended.b * 2.0 - 0.5;
  float feed = smoothFeed;
  float trail = uHover == 1 ? blended.a : 0.0;
  if (uSmoothing < 1.0) {
    vec4 cell = texelFetch(uCells, texel, 0);
    feed = mix(unpack16(cell.rg), smoothFeed, uSmoothing);
    if (uHover == 1) trail = mix(cell.a, blended.a, uSmoothing);
  }
  if (feed < -0.12 * uSoftness && smoothFeed < 0.2 && (lod <= 0.0 || smoothFeed <= 0.0)) {
    fragColor = empty;
    return;
  }

  vec2 pixelId = floor(fragCoord / pixelSize);
  vec2 pixelUV = fragCoord / pixelSize - pixelId;
  ivec2 cellBits = ivec2(mod(pixelId, 8.0));
  float bayer = BAYER[cellBits.y * 8 + cellBits.x] - 0.5;
  float margin = feed + bayer - 0.5;
  float bw = uSoftness > 0.0 ? smoothstep(-0.12 * uSoftness, 0.12 * uSoftness, margin) : step(0.0, margin);
  float h = uPixelJitter > 0.0 || uTwinkle > 0.0 ? fract(sin(dot(pixelId, vec2(127.1, 311.7))) * 43758.5453) : 0.5;
  float jitterScale = 1.0 + (h - 0.5) * uPixelJitter;
  float heat = max(trail, clamp((feed - 1.0) * 2.5, 0.0, 1.0) * min(uGlow * 2.0, 1.0));
  float coverage = bw * jitterScale * (1.0 + heat * 0.35);
  float M;
  float area;
  if (uShapeType == 1) { M = maskCircle(pixelUV, coverage); area = 0.196; }
  else if (uShapeType == 2) { M = maskTriangle(pixelUV, pixelId, coverage); area = 0.5; }
  else if (uShapeType == 3) { M = maskDiamond(pixelUV, coverage); area = 0.62; }
  else if (uShapeType == 4) { M = maskCross(pixelUV, coverage); area = 0.41; }
  else if (uShapeType == 5) { M = maskRing(pixelUV, coverage); area = 0.41; }
  else { M = maskSquare(pixelUV, coverage, uSoftness); area = 1.0; }
  if (lod > 0.0) {
    float average = clamp(smoothFeed, 0.0, 1.0) * area * (1.0 + heat * 0.35);
    M = mix(M, average, lod);
  }
  if (uTwinkle > 0.0) {
    float rate = 1.5 + 3.0 * fract(h * 7.31);
    float wave = 0.5 + 0.5 * sin(uClock * rate + h * 37.0);
    M *= 1.0 - uTwinkle * 0.55 * wave * wave;
  }
  float density = clamp(smoothFeed, 0.0, 1.0);
  float glow = 0.0;
  if (uGlow > 0.0) {
    float bloom = smoothstep(0.2, 1.0, density);
    glow = bloom * bloom * uGlow * (uLightMode > 0.5 ? 0.12 : 0.22) * depthFade;
  }
  float fade = depthFade;
  if (uEdgeFade > 0.0) {
    vec2 norm = gl_FragCoord.xy / uResolution;
    vec2 edgeA = clamp(norm / uEdgeFade, 0.0, 1.0);
    vec2 edgeB = clamp((1.0 - norm) / uEdgeFade, 0.0, 1.0);
    vec2 sa = edgeA * edgeA * edgeA * (edgeA * (edgeA * 6.0 - 15.0) + 10.0);
    vec2 sb = edgeB * edgeB * edgeB * (edgeB * (edgeB * 6.0 - 15.0) + 10.0);
    fade *= sa.x * sa.y * sb.x * sb.y;
  }
  M = clamp(M, 0.0, 1.0) * fade;
  glow *= fade;

  float hot = clamp(heat, 0.0, 1.0);
  float tone = smoothstep(0.3, 1.0, density) * 0.85;
  vec3 color = mix(uColor, uAccent, max(tone, hot));
  vec3 lit = uLightMode > 0.5 ? color * (1.0 - 0.35 * hot) : mix(color, vec3(1.0), 0.45 * hot);
  if (uNoise > 0.0) {
    float n = hash(floor(gl_FragCoord.xy) + floor(uTime * 60.0));
    lit = clamp(lit + (n - 0.5) * uNoise, 0.0, 1.0);
  }
  vec3 haze = uLightMode > 0.5 ? mix(color, vec3(1.0), 0.35) : color;
  float alpha = M + glow * (1.0 - M);
  vec3 premul = lit * M + haze * glow * (1.0 - M);
  if (uTransparent < 0.5) {
    vec3 paper = vec3(uLightMode > 0.5 ? 1.0 : 0.0);
    fragColor = vec4(premul + paper * (1.0 - alpha), 1.0);
    return;
  }
  fragColor = vec4(premul, alpha);
}`;

    const container = document.createElement('div');
    container.className = 'pixel-blast-container';
    container.style.backgroundColor = theme.bg;
    const canvas = document.createElement('canvas');
    canvas.className = 'pixel-blast-canvas';
    container.appendChild(canvas);
    host.appendChild(container);

    const gl = canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false
    });
    if (!gl) { container.remove(); return null; }

    const cellShader = linkProgram(gl, FULLSCREEN_VERTEX, CELL_FRAGMENT, 'PixelBlast:cell');
    const mainShader = linkProgram(gl, FULLSCREEN_VERTEX, MAIN_FRAGMENT, 'PixelBlast:main');
    if (!cellShader || !mainShader) { container.remove(); return null; }
    const cu = cellShader.uniforms;
    const mu = mainShader.uniforms;
    const vao = gl.createVertexArray();

    const makeTex = () => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      return texture;
    };
    const targets = [0, 1].map(() => {
      const texture = makeTex();
      const framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return { texture, framebuffer };
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const s = {
      variant: SHAPES[theme.pixelVariant] ?? 0,
      pixelSize: 4,
      color: hexToRgb(theme.primary),
      accent: hexToRgb(theme.accent),
      patternScale: 2,
      patternDensity: opts?.instant ? 1.85 : 1,
      pixelSizeJitter: 0.15,
      enableRipples: true,
      rippleIntensityScale: 1.15,
      rippleThickness: 0.1,
      rippleSpeed: 0.35,
      speed: 0.5,
      transparent: true,
      edgeFade: 0.25,
      noiseAmount: 0,
      softness: 0.6,
      smoothing: 1,
      glow: 0.45,
      twinkle: 0.25,
      drift: 0.2,
      driftAngle: 30,
      hoverEffect: 2,
      hoverRadius: 140
    };

    const view = { width: 1, height: 1, ratio: 1 };
    const cells = { x: 0, y: 0, w: 1, h: 1, key: '' };
    const pointer = { x: 0, y: 0, inside: false };
    const mouse = { x: 0, y: 0, ready: false };
    const clickPos = new Float32Array(MAX_CLICKS * 2).fill(-1);
    const clickAt = new Float32Array(MAX_CLICKS);
    const clickAge = new Float32Array(MAX_CLICKS);
    let clickIndex = 0;
    let current = 0;
    let fresh = true;
    const timeOffset = (theme.variation || 1) * 37;
    let elapsed = 0;
    let clock = 0;
    let presence = 0;
    let driftX = 0;
    let driftY = 0;
    let introClock = (opts?.instant || prefersReduced()) ? 1 : 0;
    let raf = 0;
    let last = 0;
    let disposed = false;

    const layoutCells = () => {
      const ps = s.pixelSize * view.ratio;
      const cps = 8 * ps;
      const w = canvas.width;
      const h = canvas.height;
      const pad = cps;
      const x0 = Math.floor((-w / 2 - pad) / cps);
      const x1 = Math.floor((w / 2 + pad) / cps);
      const y0 = Math.floor((-h / 2 - pad) / cps);
      const y1 = Math.floor((h / 2 + pad) / cps);
      const cw = Math.max(1, Math.min(2048, x1 - x0 + 1));
      const ch = Math.max(1, Math.min(2048, y1 - y0 + 1));
      const key = `${x0}:${y0}:${cw}:${ch}`;
      if (key === cells.key) return;
      cells.key = key;
      cells.x = x0; cells.y = y0; cells.w = cw; cells.h = ch;
      for (const target of targets) {
        gl.bindTexture(gl.TEXTURE_2D, target.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cw, ch, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      fresh = true;
    };

    const stepCells = (decay) => {
      const source = targets[current];
      const target = targets[1 - current];
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, cells.w, cells.h);
      gl.disable(gl.BLEND);
      gl.useProgram(cellShader.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.texture);
      gl.uniform1i(cu.uPrev, 0);
      gl.uniform2f(cu.uResolution, canvas.width, canvas.height);
      gl.uniform1f(cu.uTime, timeOffset + elapsed * s.speed);
      gl.uniform1f(cu.uPixelSize, s.pixelSize * view.ratio);
      gl.uniform1f(cu.uScale, s.patternScale);
      gl.uniform1f(cu.uDensity, s.patternDensity);
      gl.uniform1i(cu.uEnableRipples, s.enableRipples ? 1 : 0);
      gl.uniform1f(cu.uRippleSpeed, s.rippleSpeed);
      gl.uniform1f(cu.uRippleThickness, s.rippleThickness);
      gl.uniform1f(cu.uRippleIntensity, s.rippleIntensityScale);
      gl.uniform2fv(cu.uClickPos, clickPos);
      gl.uniform1fv(cu.uClickAge, clickAge);
      gl.uniform2i(cu.uOrigin, cells.x, cells.y);
      gl.uniform2f(cu.uDrift, driftX, driftY);
      gl.uniform1i(cu.uHover, s.hoverEffect);
      gl.uniform2f(cu.uMouse, mouse.x, mouse.y);
      gl.uniform1f(cu.uMouseRadius, s.hoverRadius * view.ratio);
      gl.uniform1f(cu.uMousePresence, presence);
      gl.uniform1f(cu.uIntro, introClock);
      gl.uniform1f(cu.uDecay, decay);
      gl.uniform1f(cu.uFresh, fresh ? 1 : 0);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      current = 1 - current;
      fresh = false;
    };

    const draw = () => {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(mainShader.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, targets[current].texture);
      gl.uniform1i(mu.uCells, 0);
      gl.uniform3fv(mu.uColor, s.color);
      gl.uniform3fv(mu.uAccent, s.accent);
      gl.uniform2f(mu.uResolution, canvas.width, canvas.height);
      gl.uniform1f(mu.uTime, timeOffset + elapsed * s.speed);
      gl.uniform1f(mu.uClock, clock);
      gl.uniform1f(mu.uPixelSize, s.pixelSize * view.ratio);
      gl.uniform1f(mu.uPixelJitter, s.pixelSizeJitter);
      gl.uniform1f(mu.uEdgeFade, s.edgeFade);
      gl.uniform1i(mu.uShapeType, s.variant);
      gl.uniform2i(mu.uOrigin, cells.x, cells.y);
      gl.uniform2i(mu.uCellCount, cells.w, cells.h);
      gl.uniform1f(mu.uSoftness, s.softness);
      gl.uniform1f(mu.uSmoothing, s.smoothing);
      gl.uniform1f(mu.uGlow, s.glow);
      gl.uniform1f(mu.uTwinkle, prefersReduced() ? 0 : s.twinkle);
      gl.uniform1f(mu.uLightMode, 0);
      gl.uniform1f(mu.uTransparent, 1);
      gl.uniform1f(mu.uNoise, s.noiseAmount);
      gl.uniform1i(mu.uHover, s.hoverEffect);
      gl.uniform1f(mu.uTilted, 0);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    };

    const resize = () => {
      view.width = Math.max(1, container.clientWidth);
      view.height = Math.max(1, container.clientHeight);
      view.ratio = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      canvas.width = Math.max(1, Math.round(view.width * view.ratio));
      canvas.height = Math.max(1, Math.round(view.height * view.ratio));
      if (!mouse.ready) {
        mouse.ready = true;
        mouse.x = canvas.width / 2;
        mouse.y = canvas.height / 2;
      }
      layoutCells();
      stepCells(0);
      draw();
    };

    const frame = (now) => {
      raf = 0;
      if (disposed || !isActive() || document.hidden) { last = 0; return; }
      const reduce = prefersReduced();
      const dt = last ? clamp((now - last) / 1000, 0, 1 / 20) : 0;
      last = now;
      if (!reduce) elapsed += dt;
      clock += dt;
      if (!reduce && s.drift) {
        const angle = (s.driftAngle * Math.PI) / 180;
        driftX += Math.cos(angle) * s.drift * dt * 0.05;
        driftY += Math.sin(angle) * s.drift * dt * 0.05;
      }
      for (let k = 0; k < MAX_CLICKS; k++) clickAge[k] = (clock - clickAt[k]) * 0.5;
      const targetX = pointer.x * view.ratio;
      const targetY = (view.height - pointer.y) * view.ratio;
      const follow = 1 - Math.exp(-dt / 0.08);
      if (pointer.inside) {
        mouse.x += (targetX - mouse.x) * follow;
        mouse.y += (targetY - mouse.y) * follow;
      }
      presence += ((pointer.inside ? 1 : 0) - presence) * (1 - Math.exp(-dt / 0.25));
      layoutCells();
      stepCells(Math.exp(-dt / 0.45));
      draw();
      if (introClock < 1) introClock = Math.min(1, introClock + dt / INTRO_SECONDS);
      raf = requestAnimationFrame(frame);
    };

    const wake = () => {
      if (disposed || !isActive() || document.hidden || raf) return;
      last = 0;
      raf = requestAnimationFrame(frame);
    };

    const locate = (e) => {
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      return { x, y, inside: x >= 0 && y >= 0 && x <= rect.width && y <= rect.height };
    };

    const onMove = (e) => {
      if (!isActive()) return;
      const { x, y, inside } = locate(e);
      const was = pointer.inside;
      pointer.inside = inside;
      if (inside) {
        pointer.x = x; pointer.y = y;
        if (!was) {
          mouse.x = x * view.ratio;
          mouse.y = (view.height - y) * view.ratio;
        }
      }
      if (inside || was) wake();
    };

    const onDown = (e) => {
      if (!isActive() || prefersReduced()) return;
      const { x, y, inside } = locate(e);
      if (!inside) return;
      clickPos[clickIndex * 2] = x * view.ratio;
      clickPos[clickIndex * 2 + 1] = (view.height - y) * view.ratio;
      clickAt[clickIndex] = clock;
      clickIndex = (clickIndex + 1) % MAX_CLICKS;
      wake();
    };

    const onLeave = () => { pointer.inside = false; };
    const ro = new ResizeObserver(() => { resize(); wake(); });
    ro.observe(container);
    if (interactive) {
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerdown', onDown, { passive: true });
      document.documentElement.addEventListener('pointerleave', onLeave);
    }
    document.addEventListener('visibilitychange', wake);

    resize();
    wake();

    return {
      pulse(nx = 0.5, ny = 0.5) {
        if (disposed || !isActive() || prefersReduced() || !view.width || !view.height) return;
        const x = view.width * clamp(nx, 0.15, 0.85);
        const y = view.height * clamp(ny, 0.15, 0.85);
        clickPos[clickIndex * 2] = x * view.ratio;
        clickPos[clickIndex * 2 + 1] = (view.height - y) * view.ratio;
        clickAt[clickIndex] = clock;
        clickIndex = (clickIndex + 1) % MAX_CLICKS;
        wake();
      },
      setActive(on) {
        if (on) { resize(); wake(); }
        else if (raf) { cancelAnimationFrame(raf); raf = 0; last = 0; }
      },
      destroy() {
        disposed = true;
        if (raf) cancelAnimationFrame(raf);
        ro.disconnect();
        if (interactive) {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerdown', onDown);
          document.documentElement.removeEventListener('pointerleave', onLeave);
        }
        document.removeEventListener('visibilitychange', wake);
        for (const t of targets) {
          gl.deleteTexture(t.texture);
          gl.deleteFramebuffer(t.framebuffer);
        }
        gl.deleteVertexArray(vao);
        gl.deleteProgram(cellShader.program);
        gl.deleteProgram(mainShader.program);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        container.remove();
      }
    };
  }

  /* ==========================================================================
     4) FaultyTerminal —— 官方 FaultyTerminal.jsx 1:1 完整移植版
     ========================================================================== */
  function mountFaultyTerminal(host, theme, isActive, opts) {
    const interactive = !opts || opts.interactive !== false;
    const INTRO_SECONDS = 2;
    const MAX_CLICKS = 4;
    const GLYPHS = { blocks: 0, dots: 1, characters: 2 };
    const FONT = [
      ['.###.', '#..##', '#.#.#', '##..#', '.###.'],
      ['..#..', '.##..', '..#..', '..#..', '.###.'],
      ['####.', '....#', '.###.', '#....', '#####'],
      ['####.', '....#', '.###.', '....#', '####.'],
      ['#..#.', '#..#.', '#####', '...#.', '...#.'],
      ['#####', '#....', '####.', '....#', '####.'],
      ['.###.', '#....', '####.', '#...#', '.###.'],
      ['#####', '....#', '...#.', '..#..', '..#..'],
      ['.###.', '#...#', '.###.', '#...#', '.###.'],
      ['.###.', '#...#', '.####', '....#', '.###.'],
      ['.###.', '#...#', '#####', '#...#', '#...#'],
      ['####.', '#...#', '####.', '#...#', '####.'],
      ['.####', '#....', '#....', '#....', '.####'],
      ['####.', '#...#', '#...#', '#...#', '####.'],
      ['#####', '#....', '####.', '#....', '#####'],
      ['#####', '#....', '####.', '#....', '#....'],
      ['.....', '..#..', '.###.', '..#..', '.....'],
      ['.....', '.....', '.###.', '.....', '.....'],
      ['.#...', '..#..', '...#.', '..#..', '.#...'],
      ['....#', '...#.', '..#..', '.#...', '#....'],
      ['.....', '#.#.#', '.###.', '#.#.#', '.....'],
      ['.....', '#####', '.....', '#####', '.....'],
      ['.....', '.....', '.....', '.....', '#####']
    ];
    const FONT_BITS = FONT.map((rows) =>
      rows.reduce((bits, row, r) => {
        let value = bits;
        for (let c = 0; c < 5; c++) if (row[c] === '#') value += Math.pow(2, r * 5 + c);
        return value;
      }, 0)
    );
    const fontArray = `const uint FONT[${FONT_BITS.length}] = uint[${FONT_BITS.length}](${FONT_BITS.map((b) => `${b}u`).join(', ')});`;

    const PATTERN = `
float time;
float noise(vec2 p) {
  return sin(p.x * 10.0) * sin(p.y * (3.0 + sin(time * 0.090909))) + 0.2;
}
mat2 rotate(float angle) {
  float c = cos(angle);
  float s = sin(angle);
  return mat2(c, -s, s, c);
}
float fbm(vec2 p) {
  p *= 1.1;
  float f = 0.0;
  float amp = 0.5 * uNoiseAmp;
  mat2 modify0 = rotate(time * 0.02);
  f += amp * noise(p);
  p = modify0 * p * 2.0;
  amp *= 0.454545;
  mat2 modify1 = rotate(time * 0.02);
  f += amp * noise(p);
  p = modify1 * p * 2.0;
  amp *= 0.454545;
  f += amp * noise(p);
  return f;
}
float pattern(vec2 p) {
  vec2 offset1 = vec2(1.0);
  vec2 offset0 = vec2(0.0);
  mat2 rot01 = rotate(0.1 * time);
  mat2 rot1 = rotate(0.1);
  vec2 q = vec2(fbm(p + offset1), fbm(rot01 * p + offset1));
  vec2 r = vec2(fbm(rot1 * q + offset0), fbm(q + offset0));
  return fbm(p + r);
}
`;

    const CELL_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;

uniform float iTime;
uniform vec2 uGridMul;
uniform float uNoiseAmp;
uniform float uScale;
uniform vec2 uMouse;
uniform float uMouseStrength;
uniform float uUseMouse;
uniform float uPageLoadProgress;
uniform float uUsePageLoadAnimation;
uniform ivec2 uOrigin;
uniform sampler2D uPrev0;
uniform sampler2D uPrev1;
uniform float uDecay;
uniform float uFresh;
uniform float uHover;

layout(location = 0) out vec4 outRings;
layout(location = 1) out vec4 outExtra;
${PATTERN}
void main() {
  time = iTime * 0.333333;
  ivec2 texel = ivec2(gl_FragCoord.xy);
  vec2 grid = uGridMul * 15.0;
  vec2 s = vec2(texel + uOrigin) / grid;
  float intensity = pattern(s * 0.1) * 1.3 - 0.03;
  float lift = 0.0;
  float strike = 0.0;

  if (uUseMouse > 0.5) {
    vec2 mouseWorld = uMouse * uScale;
    float distToMouse = distance(s, mouseWorld);
    float mouseInfluence = exp(-distToMouse * 8.0) * uMouseStrength * 10.0;
    intensity += mouseInfluence;
    float ripple = sin(distToMouse * 20.0 - iTime * 5.0) * 0.1 * mouseInfluence;
    intensity += ripple;
    lift = mouseInfluence;
  }

  if (uUsePageLoadAnimation > 0.5) {
    float cellRandom = fract(sin(dot(s, vec2(12.9898, 78.233))) * 43758.5453);
    float cellDelay = cellRandom * 0.8;
    float cellProgress = clamp((uPageLoadProgress - cellDelay) / 0.2, 0.0, 1.0);
    float fadeAlpha = smoothstep(0.0, 1.0, cellProgress);
    intensity *= fadeAlpha;
    strike = sin(3.14159265 * cellProgress) * step(0.1, intensity);
  }

  vec4 on0 = step(vec4(0.1), intensity - vec4(0.0, 1.0, 2.0, 4.0) * 0.0625);
  vec2 on1 = step(vec2(0.1), intensity - vec2(5.0, 8.0) * 0.0625);
  float level = clamp((intensity - 0.1) / 0.6, 0.0, 1.0);
  float heat = max(clamp(lift / 3.0, 0.0, 1.0) * uHover, strike);

  vec4 prev0 = texelFetch(uPrev0, texel, 0) * (1.0 - uFresh);
  vec4 prev1 = texelFetch(uPrev1, texel, 0) * (1.0 - uFresh);
  vec4 fade0 = max(prev0 * uDecay - 1.0 / 255.0, 0.0);
  vec4 fade1 = max(prev1 * uDecay - 1.0 / 255.0, 0.0);

  outRings = max(on0, fade0);
  outExtra = vec4(max(on1, fade1.xy), max(level, fade1.z), max(heat, fade1.w));
}`;

    const MAIN_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;

uniform float iTime;
uniform vec3 iResolution;
uniform float uScale;
uniform vec2 uGridMul;
uniform float uDigitSize;
uniform float uScanlineIntensity;
uniform float uGlitchAmount;
uniform float uFlickerAmount;
uniform float uChromaticAberration;
uniform float uDither;
uniform float uCurvature;
uniform vec3 uTint;
uniform float uBrightness;
uniform float uLightMode;
uniform sampler2D uRings0;
uniform sampler2D uRings1;
uniform ivec2 uOrigin;
uniform ivec2 uCellCount;
uniform int uGlyphs;
uniform float uGlow;
uniform float uScramble;
uniform float uMouseGlow;
uniform float uVignette;
uniform vec4 uClicks[${MAX_CLICKS}];
uniform int uClickMode;
uniform float uClickSeconds;
uniform float uClock;
out vec4 outColor;

${fontArray}
float time;
float clickTear;
float clickSplit;
float pixelHeat;

float hash21(vec2 p) {
  p = fract(p * 234.56);
  p += dot(p, p + 34.56);
  return fract(p.x * p.y);
}
float hashCell(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
ivec2 cellTexel(vec2 cell) {
  return clamp(ivec2(cell) - uOrigin, ivec2(0), uCellCount - 1);
}
float ringValue(float n, vec4 r0, vec4 r1) {
  if (n < 0.5) return r0.x;
  if (n < 1.5) return r0.y;
  if (n < 2.5) return r0.z;
  if (n < 4.5) return r0.w;
  if (n < 5.5) return r1.x;
  return r1.y;
}
float digit(vec2 p) {
  vec2 grid = uGridMul * 15.0;
  vec2 cell = floor(p * grid);
  ivec2 texel = cellTexel(cell);
  vec4 r0 = texelFetch(uRings0, texel, 0);
  vec4 r1 = texelFetch(uRings1, texel, 0);
  float boost = 1.0 + r1.w * uMouseGlow * 1.3;
  pixelHeat = max(pixelHeat, r1.w);
  p = fract(p * grid);
  p *= uDigitSize;

  float px5 = p.x * 5.0;
  float py5 = (1.0 - p.y) * 5.0;
  float x = fract(px5);
  float y = fract(py5);
  float i = floor(py5) - 2.0;
  float j = floor(px5) - 2.0;
  float inside = step(0.0, p.x) * step(p.x, 1.0) * step(0.0, p.y) * step(p.y, 1.0);

  if (uGlyphs == 2) {
    float rate = 1.2 + r1.w * uScramble * 18.0;
    float phase = hashCell(cell * 1.37 + 4.1);
    float epoch = floor(iTime * rate + phase * 7.0);
    float pick = hashCell(cell + vec2(epoch * 0.731, epoch * 1.913));
    uint glyph = FONT[int(min(pick * float(FONT.length()), float(FONT.length()) - 1.0))];
    int bit = int(i + 2.0) * 5 + int(j + 2.0);
    float lit = float((glyph >> uint(clamp(bit, 0, 24))) & 1u);
    float glow = max(r0.x, r1.z);
    float shade = 0.35 + 0.65 * r1.z;
    return inside * lit * glow * shade * boost * (0.2 + y * 0.8) * (0.75 + x * 0.25);
  }

  float n = i * i + j * j;
  float on = ringValue(n, r0, r1);
  if (uGlyphs == 1) {
    vec2 d = vec2(x, y) - 0.5;
    float radius = 0.36 + 0.06 * on;
    float edge = fwidth(px5) * 0.75;
    float dotMask = 1.0 - smoothstep(radius - edge, radius + edge, length(d));
    return inside * on * dotMask * boost * (0.55 + 0.45 * (1.0 - length(d) / 0.5));
  }
  float brightness = on * (0.2 + y * 0.8) * (0.75 + x * 0.25);
  return inside * brightness * boost;
}
float onOff(float a, float b, float c) {
  return step(c, sin(iTime + a * cos(iTime * b))) * uFlickerAmount;
}
float displace(vec2 look) {
  float y = look.y - mod(iTime * 0.25, 1.0);
  float window = 1.0 / (1.0 + 50.0 * y * y);
  return sin(look.y * 20.0 + iTime) * 0.0125 * onOff(4.0, 2.0, 0.8) * (1.0 + cos(iTime * 60.0)) * window;
}
vec2 getLight(vec2 p) {
  float bar = step(mod(p.y + time * 20.0, 1.0), 0.2) * 0.4 + 1.0;
  bar *= uScanlineIntensity;
  float displacement = displace(p);
  p.x += displacement;
  if (uGlitchAmount != 1.0) p.x += displacement * (uGlitchAmount - 1.0);
  p.x += clickTear;
  float middle = digit(p);
  const float off = 0.002;
  float sum = digit(p + vec2(-off, -off)) + digit(p + vec2(0.0, -off)) + digit(p + vec2(off, -off)) +
              digit(p + vec2(-off, 0.0)) + digit(p + vec2(0.0, 0.0)) + digit(p + vec2(off, 0.0)) +
              digit(p + vec2(-off, off)) + digit(p + vec2(0.0, off)) + digit(p + vec2(off, off));
  return vec2(0.9 * middle, sum * 0.1 * bar);
}
float glowAt(vec2 p) {
  vec2 grid = uGridMul * 15.0;
  vec2 cell = floor(p * grid);
  vec2 cellPx = iResolution.xy / (uScale * grid);
  float sigma = 0.5 * min(cellPx.x, cellPx.y);
  float center = 0.5 * min(1.0, 1.0 / max(uDigitSize, 0.001));
  float total = 0.0;
  for (int oy = -1; oy <= 1; oy++) {
    for (int ox = -1; ox <= 1; ox++) {
      vec2 c = cell + vec2(float(ox), float(oy));
      ivec2 texel = cellTexel(c);
      vec4 r0 = texelFetch(uRings0, texel, 0);
      vec4 r1 = texelFetch(uRings1, texel, 0);
      float emission = uGlyphs == 2
        ? max(r0.x, r1.z) * (0.35 + 0.65 * r1.z) * 0.45
        : (r0.x + 4.0 * (r0.y + r0.z + r0.w + r1.y) + 8.0 * r1.x) / 25.0;
      emission *= 1.0 + r1.w * uMouseGlow * 1.6;
      vec2 d = (p - (c + center) / grid) * iResolution.xy / uScale;
      total += emission * exp(-dot(d, d) / (2.0 * sigma * sigma));
    }
  }
  return total;
}
vec2 barrel(vec2 uv) {
  vec2 c = uv * 2.0 - 1.0;
  float r2 = dot(c, c);
  c *= 1.0 + uCurvature * r2;
  return c * 0.5 + 0.5;
}
void main() {
  time = iTime * 0.333333;
  vec2 uv = gl_FragCoord.xy / iResolution.xy;
  if (uCurvature != 0.0) uv = barrel(uv);

  clickTear = 0.0;
  clickSplit = 0.0;
  if (uClickMode > 0) {
    for (int k = 0; k < ${MAX_CLICKS}; k++) {
      vec4 click = uClicks[k];
      if (click.w <= 0.0) continue;
      float age = uClock - click.z;
      if (age < 0.0 || age > uClickSeconds) continue;
      float life = age / uClickSeconds;
      float envelope = (1.0 - life) * (1.0 - life);
      if (uClickMode == 1) {
        float tick = floor(age * 30.0);
        float bands = 14.0 + 26.0 * hashCell(vec2(click.z, tick * 0.37));
        float row = floor(uv.y * bands);
        float pickRow = hashCell(vec2(row + tick * 7.0, click.z * 17.0));
        float torn = step(0.42, pickRow);
        float reach = exp(-abs(uv.y - click.y) * 2.5);
        float shift = (hashCell(vec2(row * 1.7 + tick, click.z)) - 0.5) * 0.22;
        clickTear += shift * torn * envelope * reach;
        clickSplit = max(clickSplit, envelope * reach * (0.4 + 0.6 * torn));
      } else {
        vec2 aspect = vec2(iResolution.x / iResolution.y, 1.0);
        vec2 delta = (uv - click.xy) * aspect;
        float dist = length(delta);
        float front = age * 1.6;
        float band = exp(-pow((dist - front) / 0.18, 2.0));
        float wave = sin((dist - front) * 40.0) * band;
        uv += delta / aspect * wave * 0.05 * envelope;
        clickSplit = max(clickSplit, envelope * band);
      }
    }
  }

  vec2 p = uv * uScale;
  pixelHeat = 0.0;
  vec2 lightG = getLight(p);
  float heat = pixelHeat;
  vec2 lightR = lightG;
  vec2 lightB = lightG;

  float split = uChromaticAberration + clickSplit * 6.0;
  if (split != 0.0) {
    vec2 ca = vec2(split) / iResolution.xy;
    lightR = getLight(p + ca);
    lightB = getLight(p - ca);
  }
  if (uGlow > 0.0) {
    float bloom = uGlow * 0.2 * glowAt(p);
    lightR.y += bloom; lightG.y += bloom; lightB.y += bloom;
  }

  vec3 core = vec3(lightR.x, lightG.x, lightB.x);
  vec3 halo = vec3(lightR.y, lightG.y, lightB.y);
  vec3 raw = core + halo;
  vec3 luma = vec3(0.2126, 0.7152, 0.0722);
  float peak = max(uTint.r, max(uTint.g, uTint.b));
  float phosphor = clamp(uGlow, 0.0, 1.0);
  vec3 vividTint = clamp(mix(vec3(dot(uTint, luma)), uTint, 1.0 + 0.8 * phosphor), 0.0, 1.0);
  vec3 coreTint = mix(uTint, vec3(peak), phosphor * 0.45 * smoothstep(0.45, 0.9, core));
  vec3 col = core * coreTint + halo * vividTint;
  col += (vec3(1.0) - uTint) * min(raw, vec3(1.0)) * heat * uMouseGlow * 0.6;
  col *= uBrightness;

  if (uVignette > 0.0) {
    float edge = 0.04 + 0.22 * uVignette;
    vec2 fade = smoothstep(vec2(0.0), vec2(edge), uv) * smoothstep(vec2(0.0), vec2(edge), 1.0 - uv);
    float mask = fade.x * fade.y;
    mask = mask * mask * (3.0 - 2.0 * mask);
    float keep = mix(1.0, mask, clamp(uVignette * 1.5, 0.0, 1.0));
    col *= keep;
  }
  if (uDither > 0.0) {
    col += (hash21(gl_FragCoord.xy) - 0.5) * (uDither * 0.003922);
  }
  col = clamp(col, 0.0, 1.0);
  outColor = vec4(col, max(col.r, max(col.g, col.b)));
}`;

    const container = document.createElement('div');
    container.className = 'faulty-terminal-container';
    container.style.backgroundColor = theme.bg;
    const canvas = document.createElement('canvas');
    canvas.className = 'faulty-terminal-canvas';
    container.appendChild(canvas);
    host.appendChild(container);

    const gl = canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false
    });
    if (!gl) { container.remove(); return null; }

    const cellShader = linkProgram(gl, FULLSCREEN_VERTEX, CELL_FRAGMENT, 'FaultyTerminal:cell');
    const mainShader = linkProgram(gl, FULLSCREEN_VERTEX, MAIN_FRAGMENT, 'FaultyTerminal:main');
    if (!cellShader || !mainShader) { container.remove(); return null; }
    const cu = cellShader.uniforms;
    const mu = mainShader.uniforms;
    const vao = gl.createVertexArray();

    const makeTex = () => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      return texture;
    };
    const targets = [0, 1].map(() => {
      const rings = makeTex();
      const extra = makeTex();
      const framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rings, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, extra, 0);
      return { rings, extra, framebuffer };
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const s = {
      scale: 1.5,
      gridX: 2 * 15,
      gridY: 1 * 15,
      digitSize: 1.2,
      timeScale: 0.45,
      scanlineIntensity: 0.45,
      glitchAmount: 1,
      flickerAmount: 1,
      noiseAmp: 1,
      chromaticAberration: 0,
      dither: 0,
      curvature: 0.12,
      tint: hexToRgb(theme.primary),
      mouseReact: true,
      mouseStrength: 0.45,
      pageLoadAnimation: true,
      brightness: 0.9,
      glyphs: GLYPHS[theme.terminalGlyphs] ?? 0,
      glow: 0.55,
      persistence: 0.5,
      scramble: 0.5,
      mouseGlow: 0.65,
      vignette: 0.25,
      clickEffect: 1,
      clickSeconds: 0.7
    };

    const view = { width: 1, height: 1, ratio: 1, columns: 1 };
    const cells = { x: 0, y: 0, w: 1, h: 1, key: '' };
    const pointer = { x: 0.5, y: 0.5, inside: false };
    const mouse = { x: 0.5, y: 0.5 };
    const clicks = new Float32Array(MAX_CLICKS * 4);
    let clickIndex = 0;
    let clock = 0;
    let hover = 0;
    let current = 0;
    let fresh = true;
    let iTime = (theme.variation || 1) * 10 * s.timeScale;
    let introClock = (opts?.instant || prefersReduced()) ? 1 : 0;
    let raf = 0;
    let last = 0;
    let disposed = false;

    const layoutCells = () => {
      const reach = 1 + Math.max(0, s.curvature) * 2;
      const uvMin = 0.5 - 0.5 * reach;
      const uvMax = 0.5 + 0.5 * reach;
      const margin = 0.06 * Math.max(1, Math.abs(s.glitchAmount)) * Math.max(1, Math.abs(s.flickerAmount)) + 0.2;
      const gridX = s.gridX * view.columns;
      const x0 = Math.floor((uvMin * s.scale - margin) * gridX) - 2;
      const x1 = Math.floor((uvMax * s.scale + margin) * gridX) + 2;
      const y0 = Math.floor((uvMin * s.scale - margin) * s.gridY) - 2;
      const y1 = Math.floor((uvMax * s.scale + margin) * s.gridY) + 2;
      const key = `${x0}:${x1}:${y0}:${y1}`;
      if (key === cells.key) return;
      cells.key = key;
      cells.x = x0; cells.y = y0;
      cells.w = Math.max(1, Math.min(4096, x1 - x0 + 1));
      cells.h = Math.max(1, Math.min(4096, y1 - y0 + 1));
      for (const target of targets) {
        for (const texture of [target.rings, target.extra]) {
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cells.w, cells.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }
      }
      fresh = true;
    };

    const stepCells = (decay) => {
      const source = targets[current];
      const target = targets[1 - current];
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.viewport(0, 0, cells.w, cells.h);
      gl.disable(gl.BLEND);
      gl.useProgram(cellShader.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.rings);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, source.extra);
      gl.uniform1i(cu.uPrev0, 0);
      gl.uniform1i(cu.uPrev1, 1);
      gl.uniform1f(cu.iTime, iTime);
      gl.uniform2f(cu.uGridMul, (s.gridX * view.columns) / 15, s.gridY / 15);
      gl.uniform1f(cu.uNoiseAmp, s.noiseAmp);
      gl.uniform1f(cu.uScale, s.scale);
      gl.uniform2f(cu.uMouse, mouse.x, mouse.y);
      gl.uniform1f(cu.uMouseStrength, s.mouseStrength);
      gl.uniform1f(cu.uUseMouse, s.mouseReact ? 1 : 0);
      gl.uniform1f(cu.uPageLoadProgress, introClock);
      gl.uniform1f(cu.uUsePageLoadAnimation, s.pageLoadAnimation ? 1 : 0);
      gl.uniform2i(cu.uOrigin, cells.x, cells.y);
      gl.uniform1f(cu.uDecay, decay);
      gl.uniform1f(cu.uFresh, fresh ? 1 : 0);
      gl.uniform1f(cu.uHover, hover);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      current = 1 - current;
      fresh = false;
    };

    const draw = () => {
      const source = targets[current];
      const reduce = prefersReduced();
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(mainShader.program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.rings);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, source.extra);
      gl.uniform1i(mu.uRings0, 0);
      gl.uniform1i(mu.uRings1, 1);
      gl.uniform1f(mu.iTime, iTime);
      gl.uniform3f(mu.iResolution, canvas.width, canvas.height, canvas.width / canvas.height);
      gl.uniform1f(mu.uScale, s.scale);
      gl.uniform2f(mu.uGridMul, (s.gridX * view.columns) / 15, s.gridY / 15);
      gl.uniform1f(mu.uDigitSize, s.digitSize);
      gl.uniform1f(mu.uScanlineIntensity, s.scanlineIntensity);
      gl.uniform1f(mu.uGlitchAmount, reduce ? 0 : s.glitchAmount);
      gl.uniform1f(mu.uFlickerAmount, reduce ? 0 : s.flickerAmount);
      gl.uniform1f(mu.uChromaticAberration, s.chromaticAberration);
      gl.uniform1f(mu.uDither, s.dither);
      gl.uniform1f(mu.uCurvature, s.curvature);
      gl.uniform3fv(mu.uTint, s.tint);
      gl.uniform1f(mu.uBrightness, s.brightness);
      gl.uniform1f(mu.uLightMode, 0);
      gl.uniform2i(mu.uOrigin, cells.x, cells.y);
      gl.uniform2i(mu.uCellCount, cells.w, cells.h);
      gl.uniform1i(mu.uGlyphs, s.glyphs);
      gl.uniform1f(mu.uGlow, s.glow);
      gl.uniform1f(mu.uScramble, s.scramble);
      gl.uniform1f(mu.uMouseGlow, s.mouseGlow);
      gl.uniform1f(mu.uVignette, s.vignette);
      gl.uniform4fv(mu.uClicks, clicks);
      gl.uniform1i(mu.uClickMode, s.clickEffect);
      gl.uniform1f(mu.uClickSeconds, s.clickSeconds);
      gl.uniform1f(mu.uClock, clock);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    };

    const resize = () => {
      view.width = Math.max(1, container.clientWidth);
      view.height = Math.max(1, container.clientHeight);
      view.ratio = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      view.columns = Math.min(1, view.width / view.height / 1.5);
      canvas.width = Math.max(1, Math.round(view.width * view.ratio));
      canvas.height = Math.max(1, Math.round(view.height * view.ratio));
      layoutCells();
      stepCells(0);
      draw();
    };

    const frame = (now) => {
      raf = 0;
      if (disposed || !isActive() || document.hidden) { last = 0; return; }
      const reduce = prefersReduced();
      const dt = last ? clamp((now - last) / 1000, 0.001, 1 / 20) : 1 / 60;
      last = now;
      clock += dt;
      if (!reduce) iTime += dt * s.timeScale;
      const targetX = pointer.inside ? pointer.x : 0.5;
      const targetY = pointer.inside ? pointer.y : 0.5;
      const follow = 1 - Math.exp(-dt / (pointer.inside ? 0.19988 : 0.6));
      mouse.x += (targetX - mouse.x) * follow;
      mouse.y += (targetY - mouse.y) * follow;
      hover += ((pointer.inside ? 1 : 0) - hover) * (1 - Math.exp(-dt / 0.35));
      for (let k = 0; k < MAX_CLICKS; k++) {
        if (clicks[k * 4 + 3] > 0 && clock - clicks[k * 4 + 2] > s.clickSeconds) clicks[k * 4 + 3] = 0;
      }
      layoutCells();
      stepCells(Math.exp(-dt / (0.08 + s.persistence * 1.4)));
      draw();
      if (introClock < 1) introClock = Math.min(1, introClock + dt / INTRO_SECONDS);
      raf = requestAnimationFrame(frame);
    };

    const wake = () => {
      if (disposed || !isActive() || document.hidden || raf) return;
      last = 0;
      raf = requestAnimationFrame(frame);
    };

    const locate = (e) => {
      const rect = container.getBoundingClientRect();
      const x = (e.clientX - rect.left) / Math.max(rect.width, 1);
      const y = 1 - (e.clientY - rect.top) / Math.max(rect.height, 1);
      return { x, y, inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
    };

    const onMove = (e) => {
      if (!isActive()) return;
      const { x, y, inside } = locate(e);
      const was = pointer.inside;
      pointer.inside = inside;
      if (inside) { pointer.x = x; pointer.y = y; }
      if (inside || was) wake();
    };

    const onDown = (e) => {
      if (!isActive() || prefersReduced()) return;
      const { x, y, inside } = locate(e);
      if (!inside) return;
      const o = clickIndex * 4;
      clicks[o] = x; clicks[o + 1] = y; clicks[o + 2] = clock; clicks[o + 3] = 1;
      clickIndex = (clickIndex + 1) % MAX_CLICKS;
      wake();
    };

    const onLeave = () => { pointer.inside = false; };
    const ro = new ResizeObserver(() => { resize(); wake(); });
    ro.observe(container);
    if (interactive) {
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerdown', onDown, { passive: true });
      document.documentElement.addEventListener('pointerleave', onLeave);
    }
    document.addEventListener('visibilitychange', wake);

    resize();
    wake();

    return {
      pulse(nx = 0.5, ny = 0.5, strength = 0.45) {
        if (disposed || !isActive() || prefersReduced()) return;
        const o = clickIndex * 4;
        clicks[o] = clamp(nx, 0.15, 0.85);
        clicks[o + 1] = 1 - clamp(ny, 0.15, 0.85);
        clicks[o + 2] = clock;
        clicks[o + 3] = clamp(strength, 0.2, 0.7);
        clickIndex = (clickIndex + 1) % MAX_CLICKS;
        wake();
      },
      setActive(on) {
        if (on) { resize(); wake(); }
        else if (raf) { cancelAnimationFrame(raf); raf = 0; last = 0; }
      },
      destroy() {
        disposed = true;
        if (raf) cancelAnimationFrame(raf);
        ro.disconnect();
        if (interactive) {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerdown', onDown);
          document.documentElement.removeEventListener('pointerleave', onLeave);
        }
        document.removeEventListener('visibilitychange', wake);
        for (const t of targets) {
          gl.deleteTexture(t.rings);
          gl.deleteTexture(t.extra);
          gl.deleteFramebuffer(t.framebuffer);
        }
        gl.deleteVertexArray(vao);
        gl.deleteProgram(cellShader.program);
        gl.deleteProgram(mainShader.program);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        container.remove();
      }
    };
  }

  /* ==========================================================================
     5) ShapeGrid —— 官方 ShapeGrid.jsx 1:1 完整移植版
     ========================================================================== */
  function mountShapeGrid(host, theme, isActive, opts) {
    const interactive = !opts || opts.interactive !== false;
    const DIRECTIONS = {
      right: [1, 0], left: [-1, 0], up: [0, -1], down: [0, 1],
      diagonal: [Math.SQRT1_2, -Math.SQRT1_2], none: [0, 0]
    };
    const SQRT3 = Math.sqrt(3);
    const OFFSET = 32768;
    const FAR = 2.5;
    const MAX_PIXELS = 8e6;

    const smoothstep = (e0, e1, v) => {
      const t = clamp((v - e0) / (e1 - e0), 0, 1);
      return t * t * (3 - 2 * t);
    };
    const smootherstep = (t) => t * t * t * (t * (t * 6 - 15) + 10);
    const hash = (i, j) => {
      const s = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
      return s - Math.floor(s);
    };
    const keyOf = (i, j) => (i + OFFSET) * 65536 + (j + OFFSET);

    const fadeMask = (amount) => {
      if (amount <= 0) return 'none';
      const edge = amount * 26;
      const stops = [];
      for (let k = 0; k <= 8; k++) {
        const t = k / 8;
        stops.push(`rgba(0, 0, 0, ${smootherstep(t).toFixed(3)}) ${(t * edge).toFixed(2)}%`);
      }
      const inner = stops.join(', ');
      const outer = [...stops]
        .reverse()
        .map((stop) => stop.replace(/ ([\d.]+)%$/, (_, val) => ` ${(100 - parseFloat(val)).toFixed(2)}%`))
        .join(', ');
      const axis = (dir) => `linear-gradient(${dir}, ${inner}, ${outer})`;
      return `${axis('to right')}, ${axis('to bottom')}`;
    };

    const multiply = (a, b) =>
      [0, 1, 2, 3, 4, 5, 6, 7, 8].map((k) => {
        const r = k - (k % 3);
        const c = k % 3;
        return a[r] * b[c] + a[r + 1] * b[c + 3] + a[r + 2] * b[c + 6];
      });
    const invert = (m) => {
      const [a, b, c, d, e, f, g, h, i] = m;
      const A = e * i - f * h;
      const B = f * g - d * i;
      const C = d * h - e * g;
      const det = a * A + b * B + c * C;
      return [A, c * h - b * i, b * f - c * e, B, a * i - c * g, c * d - a * f, C, b * g - a * h, a * e - b * d].map(
        (v) => v / det
      );
    };
    const project = (m, x, y) => {
      const w = m[6] * x + m[7] * y + m[8];
      return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
    };
    const flatView = (width, height) => ({
      x0: 0, y0: 0, width, height, inverse: null, transform: 'none', mist: null, far: FAR,
      reach: Math.hypot(width, height) / 2
    });
    const viewFor = (tiltX, tiltY, width, height, cellSize) => {
      if (!tiltX && !tiltY) return flatView(width, height);
      const ax = (tiltX * Math.PI) / 180;
      const ay = (tiltY * Math.PI) / 180;
      const depth = Math.max(width, height) * 1.25;
      const cx = width / 2;
      const cy = height / 2;
      const tilt = [
        Math.cos(ay), 0, 0,
        Math.sin(ax) * Math.sin(ay), Math.cos(ax), 0,
        (Math.sin(ay) * Math.cos(ax)) / depth, -Math.sin(ax) / depth, 1
      ];
      const forward = multiply(multiply([1, 0, cx, 0, 1, cy, 0, 0, 1], tilt), [1, 0, -cx, 0, 1, -cy, 0, 0, 1]);
      const inverse = invert(forward);
      const facing = Math.cos(ax) * Math.cos(ay);
      const far = clamp(Math.sqrt((facing * cellSize) / 5), 1.15, FAR);
      const near = Math.min(Math.sqrt((facing * cellSize) / 14), far - 0.35);
      const nearness = (x, y) => inverse[6] * x + inverse[7] * y + inverse[8] - 1 / far;
      const corners = [[0, 0], [width, 0], [width, height], [0, height]];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      const include = (x, y) => {
        const [px, py] = project(inverse, x, y);
        x0 = Math.min(x0, px); y0 = Math.min(y0, py);
        x1 = Math.max(x1, px); y1 = Math.max(y1, py);
      };
      corners.forEach((a, k) => {
        const b = corners[(k + 1) % 4];
        const na = nearness(a[0], a[1]);
        const nb = nearness(b[0], b[1]);
        if (na >= 0) include(a[0], a[1]);
        if ((na >= 0) !== (nb >= 0)) {
          const t = na / (na - nb);
          include(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
        }
      });
      if (!(x1 > x0 && y1 > y0)) return flatView(width, height);
      x0 = Math.floor(x0 / 16) * 16; y0 = Math.floor(y0 / 16) * 16;
      x1 = Math.ceil(x1 / 16) * 16; y1 = Math.ceil(y1 / 16) * 16;
      const m = multiply(forward, [1, 0, x0, 0, 1, y0, 0, 0, 1]);
      const transform = `matrix3d(${[m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, m[8]].join(', ')})`;
      const gx = forward[6], gy = forward[7], slope = Math.hypot(gx, gy);
      const mist = slope > 1e-9 ? [
        cx + (gx / slope) * ((near - 1) / slope), cy + (gy / slope) * ((near - 1) / slope),
        cx + (gx / slope) * ((far - 1) / slope), cy + (gy / slope) * ((far - 1) / slope)
      ] : null;
      const reach = Math.max(
        Math.hypot(x0 - cx, y0 - cy), Math.hypot(x1 - cx, y0 - cy),
        Math.hypot(x1 - cx, y1 - cy), Math.hypot(x0 - cx, y1 - cy)
      );
      return { x0, y0, width: x1 - x0, height: y1 - y0, inverse, transform, mist, far, reach };
    };

    const layoutFor = (shape, size) => {
      if (shape === 'hexagon') {
        const radius = size / SQRT3;
        return { stepX: radius * 1.5, stepY: size, radius };
      }
      if (shape === 'triangle') {
        const side = (size * 2) / SQRT3;
        return { stepX: side / 2, stepY: size, side };
      }
      return { stepX: size, stepY: size };
    };
    const centerOf = (shape, layout, i, j) => {
      const { stepX, stepY } = layout;
      if (shape === 'hexagon') return [i * stepX, j * stepY + (Math.abs(i) % 2 === 1 ? stepY / 2 : 0)];
      if (shape === 'triangle') {
        const up = (((i + j) % 2) + 2) % 2 === 0;
        return [i * stepX, j * stepY + (up ? stepY * (2 / 3) : stepY / 3)];
      }
      if (shape === 'cross' || shape === 'dot') return [i * stepX, j * stepY];
      return [(i + 0.5) * stepX, (j + 0.5) * stepY];
    };
    const traceCell = (ctx, shape, layout, size, i, j, x, y, inset) => {
      if (shape === 'hexagon') {
        const r = layout.radius - inset;
        for (let k = 0; k < 6; k++) {
          const angle = (Math.PI / 3) * k;
          const px = x + r * Math.cos(angle);
          const py = y + r * Math.sin(angle);
          if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.closePath();
      } else if (shape === 'triangle') {
        const up = (((i + j) % 2) + 2) % 2 === 0;
        const half = layout.side / 2 - inset * 1.7;
        const h = size - inset * 2.6;
        const top = up ? y - h * (2 / 3) : y + h * (2 / 3);
        const base = up ? y + h / 3 : y - h / 3;
        ctx.moveTo(x, top); ctx.lineTo(x + half, base); ctx.lineTo(x - half, base);
        ctx.closePath();
      } else if (shape === 'diamond') {
        const r = size / 2 - inset;
        ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y);
        ctx.closePath();
      } else if (shape === 'circle') {
        ctx.moveTo(x + size / 2 - inset, y);
        ctx.arc(x, y, Math.max(0.5, size / 2 - inset), 0, Math.PI * 2);
      } else if (shape === 'tile') {
        const half = size / 2 - Math.max(inset, size * 0.06);
        const r = Math.min(half, size * 0.22);
        ctx.roundRect(x - half, y - half, half * 2, half * 2, r);
      } else if (shape === 'cross') {
        const arm = size * 0.16 + inset;
        ctx.moveTo(x - arm, y); ctx.lineTo(x + arm, y);
        ctx.moveTo(x, y - arm); ctx.lineTo(x, y + arm);
      } else if (shape === 'dot') {
        const r = size * 0.05 + inset;
        ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, Math.PI * 2);
      } else {
        const half = size / 2 - inset;
        ctx.rect(x - half, y - half, half * 2, half * 2);
      }
    };

    const s = {
      shape: theme.gridShape || 'square',
      cellSize: 40,
      lineWidth: 1,
      direction: 'diagonal',
      speed: 0.5,
      lineColor: theme.line,
      hoverColor: theme.primary,
      hoverFillColor: theme.accent,
      fillOpacity: 0.22,
      tiltX: 0,
      tiltY: 0,
      radius: 1.8,
      trail: 0.65,
      glow: 0.45,
      twinkle: 0.25,
      fade: 0.85,
      clickCascade: true,
      intro: !opts?.instant
    };

    const container = document.createElement('div');
    container.className = 'shape-grid';
    container.style.backgroundColor = theme.bg;
    const mask = fadeMask(s.fade);
    if (mask !== 'none') {
      container.style.maskImage = mask;
      container.style.webkitMaskImage = mask;
      container.style.maskComposite = 'intersect';
      container.style.webkitMaskComposite = 'source-in';
    }
    const canvas = document.createElement('canvas');
    canvas.className = 'shape-grid-canvas';
    container.appendChild(canvas);
    host.appendChild(container);

    const ctx = canvas.getContext('2d');
    if (!ctx) { container.remove(); return null; }

    const state = {
      alive: true, raf: 0, last: 0, time: 0,
      width: 1, height: 1, ratio: 1, view: flatView(1, 1),
      offsetX: 0, offsetY: 0, started: false, startedAt: 0,
      inside: false, pointerX: 0, pointerY: 0,
      spotX: 0, spotY: 0, spotVX: 0, spotVY: 0, spotPower: 0,
      lit: new Map(), cascades: []
    };

    const resize = () => {
      const w = Math.max(1, container.clientWidth);
      const h = Math.max(1, container.clientHeight);
      const view = viewFor(s.tiltX, s.tiltY, w, h, s.cellSize);
      let ratio = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const pixels = view.width * view.height * ratio * ratio;
      if (pixels > MAX_PIXELS) ratio *= Math.sqrt(MAX_PIXELS / pixels);
      state.width = w; state.height = h; state.ratio = ratio; state.view = view;
      const pw = Math.max(1, Math.round(view.width * ratio));
      const ph = Math.max(1, Math.round(view.height * ratio));
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw; canvas.height = ph;
      }
      canvas.style.width = `${view.width}px`;
      canvas.style.height = `${view.height}px`;
      canvas.style.transform = view.transform;
    };

    const toPlane = (x, y) => {
      const { inverse, far } = state.view;
      if (!inverse) return [x, y];
      if (inverse[6] * x + inverse[7] * y + inverse[8] < 1 / far) return null;
      return project(inverse, x, y);
    };

    const range = (layout, margin) => {
      const { stepX, stepY } = layout;
      const { view } = state;
      return [
        Math.floor((state.offsetX + view.x0 - margin) / stepX) - 1,
        Math.ceil((state.offsetX + view.x0 + view.width + margin) / stepX) + 1,
        Math.floor((state.offsetY + view.y0 - margin) / stepY) - 1,
        Math.ceil((state.offsetY + view.y0 + view.height + margin) / stepY) + 1
      ];
    };

    const nearestCell = (layout, wx, wy) => {
      const ci = Math.round(wx / layout.stepX);
      const cj = Math.round(wy / layout.stepY);
      let best = Infinity, cell = [ci, cj];
      for (let i = ci - 2; i <= ci + 2; i++) {
        for (let j = cj - 2; j <= cj + 2; j++) {
          const [x, y] = centerOf(s.shape, layout, i, j);
          const d = (x - wx) * (x - wx) + (y - wy) * (y - wy);
          if (d < best) { best = d; cell = [i, j]; }
        }
      }
      return cell;
    };

    const illuminate = (layout, dt) => {
      const decay = Math.exp(-dt / s.trail);
      for (const [key, val] of state.lit) {
        const next = val * decay;
        if (next < 0.004) state.lit.delete(key);
        else state.lit.set(key, next);
      }
      if (state.spotPower < 0.01) return;
      const wx = state.spotX + state.offsetX;
      const wy = state.spotY + state.offsetY;
      const reach = Math.max(s.radius, 0.5) * s.cellSize;
      const [hi, hj] = nearestCell(layout, wx, wy);
      const spanI = Math.ceil(reach / layout.stepX) + 2;
      const spanJ = Math.ceil(reach / layout.stepY) + 2;
      for (let i = hi - spanI; i <= hi + spanI; i++) {
        for (let j = hj - spanJ; j <= hj + spanJ; j++) {
          const [x, y] = centerOf(s.shape, layout, i, j);
          const dist = Math.hypot(x - wx, y - wy);
          let value = s.radius > 0 ? smoothstep(reach, reach * 0.15, dist) : 0;
          if (i === hi && j === hj) value = Math.max(value, 1);
          value *= state.spotPower;
          if (value <= 0.004) continue;
          const key = keyOf(i, j);
          if (value > (state.lit.get(key) ?? 0)) state.lit.set(key, value);
        }
      }
    };

    const cascadeAt = (x, y) => {
      let value = 0;
      for (const c of state.cascades) {
        const ring = Math.round(Math.hypot(x - c.x, y - c.y) / s.cellSize);
        const local = state.time - c.time - ring * 0.055;
        if (local < 0) continue;
        const pulse = Math.exp(-Math.pow(local / 0.085, 2)) * c.power * Math.max(0, 1 - ring / c.reach);
        if (pulse > value) value = pulse;
      }
      return value;
    };

    const draw = () => {
      const reduce = prefersReduced();
      const { view, ratio } = state;
      const layout = layoutFor(s.shape, s.cellSize);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(ratio, 0, 0, ratio, -view.x0 * ratio, -view.y0 * ratio);

      const left = view.x0, top = view.y0, right = view.x0 + view.width, bottom = view.y0 + view.height;
      const size = s.cellSize;
      const [i0, i1, j0, j1] = range(layout, size);
      const elapsed = state.time - state.startedAt;
      const introRadius = s.intro && !reduce ? elapsed * view.reach * 1.8 : Infinity;
      const originX = state.width / 2, originY = state.height / 2;
      const centerX = originX + state.offsetX, centerY = originY + state.offsetY;

      ctx.lineWidth = s.lineWidth;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.strokeStyle = s.lineColor;
      ctx.beginPath();
      if (s.shape === 'square') {
        for (let i = i0; i <= i1; i++) {
          const x = i * layout.stepX - state.offsetX;
          ctx.moveTo(x, top - size); ctx.lineTo(x, bottom + size);
        }
        for (let j = j0; j <= j1; j++) {
          const y = j * layout.stepY - state.offsetY;
          ctx.moveTo(left - size, y); ctx.lineTo(right + size, y);
        }
      } else {
        for (let i = i0; i <= i1; i++) {
          for (let j = j0; j <= j1; j++) {
            const [cx, cy] = centerOf(s.shape, layout, i, j);
            traceCell(ctx, s.shape, layout, size, i, j, cx - state.offsetX, cy - state.offsetY, 0);
          }
        }
      }
      ctx.stroke();

      if (introRadius !== Infinity) {
        const g = ctx.createRadialGradient(originX, originY, 0, originX, originY, Math.max(1, introRadius));
        g.addColorStop(0, 'rgba(0,0,0,1)');
        g.addColorStop(0.82, 'rgba(0,0,0,1)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.globalCompositeOperation = 'destination-in';
        ctx.fillStyle = g;
        ctx.fillRect(left, top, view.width, view.height);
        ctx.globalCompositeOperation = 'source-over';
      }

      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const [cx, cy] = centerOf(s.shape, layout, i, j);
          const key = keyOf(i, j);
          let value = state.lit.get(key) ?? 0;
          if (state.cascades.length) value = Math.max(value, cascadeAt(cx, cy));
          if (s.twinkle > 0 && !reduce) {
            const seed = hash(i, j);
            const wave = Math.sin(state.time * (0.35 + seed * 0.5) + seed * 40);
            value = Math.max(value, s.twinkle * 0.7 * Math.pow(Math.max(0, wave), 18));
          }
          if (introRadius !== Infinity) {
            const front = introRadius - Math.hypot(cx - centerX, cy - centerY);
            if (front < 0) continue;
            value = Math.max(value, Math.exp(-Math.pow(front / (size * 1.4), 2)) * 0.85);
          }
          if (value <= 0.01) continue;
          const x = cx - state.offsetX;
          const y = cy - state.offsetY;
          ctx.beginPath();
          traceCell(ctx, s.shape, layout, size, i, j, x, y, s.lineWidth * 0.5);
          if (s.fillOpacity > 0) {
            ctx.globalAlpha = Math.min(1, value) * s.fillOpacity;
            ctx.fillStyle = s.hoverFillColor;
            ctx.fill();
          }
          ctx.globalAlpha = Math.min(1, value) * 0.85;
          if (s.glow > 0) {
            ctx.shadowColor = s.hoverColor;
            ctx.shadowBlur = s.glow * 16 * value;
          }
          ctx.strokeStyle = s.hoverColor;
          ctx.lineWidth = s.lineWidth;
          ctx.stroke();
          ctx.shadowBlur = 0;
        }
      }
      ctx.globalAlpha = 1;
    };

    const frame = (now) => {
      state.raf = 0;
      if (!state.alive || !isActive() || document.hidden) { state.last = 0; return; }
      const reduce = prefersReduced();
      const dt = state.last ? Math.min(0.05, (now - state.last) / 1000) : 1 / 60;
      state.last = now;
      if (!state.started) { state.started = true; state.startedAt = state.time; }
      state.time += dt;
      if (!reduce) {
        const [dx, dy] = DIRECTIONS[s.direction];
        state.offsetX -= dx * s.speed * 60 * dt;
        state.offsetY -= dy * s.speed * 60 * dt;
      }
      const want = state.inside ? 1 : 0;
      state.spotPower += (want - state.spotPower) * (1 - Math.exp(-(want ? 10 : 5) * dt));
      const stiffness = 220;
      const damping = 2 * Math.sqrt(stiffness) * 0.85;
      state.spotVX += (stiffness * (state.pointerX - state.spotX) - damping * state.spotVX) * dt;
      state.spotVY += (stiffness * (state.pointerY - state.spotY) - damping * state.spotVY) * dt;
      state.spotX += state.spotVX * dt;
      state.spotY += state.spotVY * dt;
      illuminate(layoutFor(s.shape, s.cellSize), dt);
      state.cascades = state.cascades.filter((c) => state.time - c.time < c.reach * 0.055 + 0.4);
      draw();
      state.raf = requestAnimationFrame(frame);
    };

    const wake = () => {
      if (!state.alive || !isActive() || document.hidden || state.raf) return;
      state.raf = requestAnimationFrame(frame);
    };

    const pointFrom = (e) => {
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (x < 0 || y < 0 || x > rect.width || y > rect.height) return null;
      return toPlane(x, y);
    };

    const onMove = (e) => {
      if (!isActive()) return;
      const pt = pointFrom(e);
      if (pt && !state.inside && state.spotPower < 0.02) {
        state.spotX = pt[0]; state.spotY = pt[1];
        state.spotVX = 0; state.spotVY = 0;
      }
      state.inside = pt !== null;
      if (pt) { state.pointerX = pt[0]; state.pointerY = pt[1]; wake(); }
    };

    const onDown = (e) => {
      if (!isActive() || !s.clickCascade) return;
      const pt = pointFrom(e);
      if (!pt) return;
      state.cascades.push({
        x: pt[0] + state.offsetX,
        y: pt[1] + state.offsetY,
        time: state.time,
        power: 1,
        reach: Math.hypot(state.view.width, state.view.height) / s.cellSize
      });
      if (state.cascades.length > 6) state.cascades.shift();
      wake();
    };

    const onLeave = () => { state.inside = false; };
    const ro = new ResizeObserver(() => { resize(); draw(); wake(); });
    ro.observe(container);
    if (interactive) {
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerdown', onDown, { passive: true });
      document.documentElement.addEventListener('pointerleave', onLeave);
      window.addEventListener('blur', onLeave);
    }
    document.addEventListener('visibilitychange', wake);

    resize();
    wake();

    return {
      pulse(nx = 0.5, ny = 0.5, strength = 0.45) {
        if (!state.alive || !isActive() || prefersReduced() || !state.view.width || !state.view.height) return;
        const gx = (clamp(nx, 0.15, 0.85) - 0.5) * state.view.width * 0.7;
        const gy = (clamp(ny, 0.15, 0.85) - 0.5) * state.view.height * 0.7;
        state.cascades.push({
          x: gx + state.offsetX,
          y: gy + state.offsetY,
          time: state.time,
          power: clamp(strength, 0.2, 0.65) * 0.75,
          reach: Math.min(8, Math.hypot(state.view.width, state.view.height) / s.cellSize * 0.45)
        });
        if (state.cascades.length > 4) state.cascades.shift();
        wake();
      },
      setActive(on) {
        if (on) { resize(); wake(); }
        else if (state.raf) { cancelAnimationFrame(state.raf); state.raf = 0; state.last = 0; }
      },
      destroy() {
        state.alive = false;
        if (state.raf) cancelAnimationFrame(state.raf);
        ro.disconnect();
        if (interactive) {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerdown', onDown);
          document.documentElement.removeEventListener('pointerleave', onLeave);
          window.removeEventListener('blur', onLeave);
        }
        document.removeEventListener('visibilitychange', wake);
        container.remove();
      }
    };
  }

  const MOUNTERS = {
    'shape-waves': mountShapeWaves,
    'crt-warp': mountCRTWarp,
    'pixel-blast': mountPixelBlast,
    'faulty-terminal': mountFaultyTerminal,
    'shape-grid': mountShapeGrid
  };

  /* 供主播放页等外部容器按需复用 5 款 React Bits 背景引擎，不影响「更多」页自身生命周期。 */
  function mountCustom(host, mode, theme, isActiveFn, opts) {
    if (!host) return null;
    const picked = MODES.includes(mode) ? mode : 'shape-grid';
    const baseTheme = generateRandomTheme();
    const mergedTheme = Object.assign({}, baseTheme, theme || {});
    const mountOpts = Object.assign({ interactive: false }, opts || {});
    const stage = document.createElement('div');
    stage.className = 'tools-bg__stage now-tools-bg-stage';
    stage.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden;';
    host.style.background = mergedTheme.bg || '#0d1018';
    host.appendChild(stage);
    const activeCheck = typeof isActiveFn === 'function' ? isActiveFn : () => true;
    const mounter = MOUNTERS[picked] || mountShapeGrid;
    let engine = null;
    try {
      engine = mounter(stage, mergedTheme, activeCheck, mountOpts);
      if (!engine && picked !== 'shape-grid') {
        engine = mountShapeGrid(stage, mergedTheme, activeCheck, mountOpts);
      }
    } catch {
      try { engine = mountShapeGrid(stage, mergedTheme, activeCheck, mountOpts); } catch { engine = null; }
    }
    if (!engine) {
      stage.remove();
      return null;
    }
    return {
      mode: picked,
      interactive: mountOpts.interactive !== false,
      pulse(nx, ny, strength) {
        try { engine.pulse && engine.pulse(nx, ny, strength); } catch { /* ignore */ }
      },
      setActive(on) {
        try { engine.setActive && engine.setActive(!!on); } catch { /* ignore */ }
      },
      destroy() {
        try { engine.destroy && engine.destroy(); } catch { /* ignore */ }
        stage.remove();
      },
    };
  }
  window.ToolsBg = Object.assign(window.ToolsBg || {}, { MODES: MODES.slice(), mountCustom });

  /* ==========================================================================
     总控初始化：自动挂载当前 3 小时窗口随机背景 + 轻蒙版，无任何手动选择 UI
     ========================================================================== */
  function init() {
    const view = document.getElementById('view-tools');
    if (!view || view.dataset.toolsBgReady === '1') return;
    view.dataset.toolsBgReady = '1';

    // 创建背景容器 + 引擎挂载层 + 轻蒙版层
    const bgLayer = document.createElement('div');
    bgLayer.className = 'tools-bg';
    bgLayer.id = 'tools-bg';
    bgLayer.setAttribute('aria-hidden', 'true');

    const stage = document.createElement('div');
    stage.className = 'tools-bg__stage';

    const scrim = document.createElement('div');
    scrim.className = 'tools-bg__scrim';

    bgLayer.appendChild(stage);
    bgLayer.appendChild(scrim);
    view.insertBefore(bgLayer, view.firstChild);
    view.classList.add('has-tools-bg');

    const isViewActive = () => view.classList.contains('is-active');
    let activeConfig = null;
    let engine = null;

    function mountForConfig(cfg) {
      if (engine) {
        try { engine.destroy(); } catch { /* ignore */ }
        engine = null;
      }
      stage.innerHTML = '';
      activeConfig = cfg;
      view.style.setProperty('--tools-bg-base', cfg.theme.bg);
      bgLayer.dataset.mode = cfg.mode;

      const mounter = MOUNTERS[cfg.mode] || mountShapeGrid;
      engine = mounter(stage, cfg.theme, isViewActive);
      // 万一 WebGL2 不可用，降级到官方 ShapeGrid（Canvas2D）
      if (!engine && cfg.mode !== 'shape-grid') {
        engine = mountShapeGrid(stage, cfg.theme, isViewActive);
      }
    }

    function ensureCurrentSlot(forceReroll) {
      const cfg = loadOrRollConfig(forceReroll);
      if (
        forceReroll ||
        !activeConfig ||
        activeConfig.slot !== cfg.slot ||
        activeConfig.mode !== cfg.mode ||
        !engine
      ) {
        mountForConfig(cfg);
      }
      return activeConfig;
    }

    // 隐藏式悬浮滚动条：平时隐身，滚动或贴右边缘浮现，支持直接拖拽和点击跳转
    const sbar = document.createElement('div');
    sbar.className = 'tools-sbar';
    sbar.id = 'tools-sbar';
    sbar.hidden = true;
    sbar.setAttribute('aria-hidden', 'true');
    const sbarThumb = document.createElement('div');
    sbarThumb.className = 'tools-sbar__thumb';
    sbar.appendChild(sbarThumb);
    document.body.appendChild(sbar);

    let sbarRaf = 0;
    let sbarHideTimer = 0;
    let sbarDragging = false;
    let sbarHovering = false;
    let sbarThumbH = 44;
    let sbarGrabOffset = 0;

    function clearSbarHide() {
      if (sbarHideTimer) { clearTimeout(sbarHideTimer); sbarHideTimer = 0; }
    }
    function scheduleSbarHide() {
      clearSbarHide();
      if (sbarDragging || sbarHovering) return;
      sbarHideTimer = setTimeout(() => {
        sbarHideTimer = 0;
        if (!sbarDragging && !sbarHovering) sbar.classList.remove('is-visible');
      }, 1000);
    }
    function paintSbar() {
      sbarRaf = 0;
      if (!isViewActive()) {
        sbar.hidden = true;
        sbar.classList.remove('is-ready', 'is-visible', 'is-dragging');
        return;
      }
      const maxScroll = Math.max(0, view.scrollHeight - view.clientHeight);
      if (maxScroll <= 4) {
        sbar.hidden = true;
        sbar.classList.remove('is-ready', 'is-visible');
        return;
      }
      if (sbar.hidden) sbar.hidden = false;
      sbar.classList.add('is-ready');
      const vr = view.getBoundingClientRect();
      const topPad = Math.max(8, (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-h')) || 64) + 6);
      const topY = Math.max(vr.top + 8, topPad);
      const botY = Math.max(topY + 48, vr.bottom - 8);
      sbar.style.top = `${Math.round(topY)}px`;
      sbar.style.bottom = `${Math.max(8, Math.round(window.innerHeight - botY))}px`;
      const trackH = Math.max(1, botY - topY);
      const ratio = view.clientHeight / Math.max(1, view.scrollHeight);
      sbarThumbH = Math.round(clamp(trackH * ratio, 36, Math.max(36, trackH * 0.65)));
      sbarThumb.style.height = `${sbarThumbH}px`;
      const travel = Math.max(0, trackH - sbarThumbH);
      const pct = clamp(view.scrollTop / maxScroll, 0, 1);
      sbarThumb.style.transform = `translate3d(0, ${(pct * travel).toFixed(1)}px, 0)`;
    }
    function scheduleSbar() {
      if (!sbarRaf) sbarRaf = requestAnimationFrame(paintSbar);
    }
    function revealSbar() {
      if (!isViewActive()) return;
      scheduleSbar();
      sbar.classList.add('is-visible');
      scheduleSbarHide();
    }

    view.addEventListener('scroll', revealSbar, { passive: true });
    window.addEventListener('resize', scheduleSbar, { passive: true });
    window.addEventListener('pointermove', (e) => {
      if (!isViewActive() || sbar.hidden) return;
      if (e.clientX >= window.innerWidth - 24) revealSbar();
    }, { passive: true });

    sbar.addEventListener('pointerenter', () => {
      sbarHovering = true;
      clearSbarHide();
      if (!sbar.hidden) sbar.classList.add('is-visible');
    });
    sbar.addEventListener('pointerleave', () => {
      sbarHovering = false;
      scheduleSbarHide();
    });

    const applySbarClientY = (clientY) => {
      const r = sbar.getBoundingClientRect();
      if (!r.height) return;
      const travel = Math.max(1, r.height - sbarThumbH);
      const topPx = clamp(clientY - r.top - sbarGrabOffset, 0, travel);
      const pct = topPx / travel;
      const maxScroll = Math.max(0, view.scrollHeight - view.clientHeight);
      view.scrollTop = pct * maxScroll;
      scheduleSbar();
    };
    sbar.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      sbarDragging = true;
      clearSbarHide();
      sbar.classList.add('is-visible', 'is-dragging');
      try { sbar.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      const tr = sbarThumb.getBoundingClientRect();
      if (e.target === sbarThumb || (e.clientY >= tr.top && e.clientY <= tr.bottom)) {
        sbarGrabOffset = e.clientY - tr.top;
      } else {
        sbarGrabOffset = sbarThumbH * 0.5;
        applySbarClientY(e.clientY);
      }
    });
    sbar.addEventListener('pointermove', (e) => {
      if (!sbarDragging) return;
      e.preventDefault();
      applySbarClientY(e.clientY);
    });
    const endSbarDrag = (e) => {
      if (!sbarDragging) return;
      sbarDragging = false;
      sbar.classList.remove('is-dragging');
      try { if (e && e.pointerId != null) sbar.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      scheduleSbarHide();
    };
    sbar.addEventListener('pointerup', endSbarDrag);
    sbar.addEventListener('pointercancel', endSbarDrag);

    const sbarRo = new ResizeObserver(scheduleSbar);
    sbarRo.observe(view);
    const toolpageEl = view.querySelector('.toolpage');
    if (toolpageEl) sbarRo.observe(toolpageEl);

    // F4 隐藏式背景控制面板（平时完全隐藏，在「更多」页按 F4 呼出，可试遍全部 5 款背景与配色）
    const MODE_META = [
      { id: 'shape-waves', label: 'Shape Waves' },
      { id: 'crt-warp', label: 'CRT Warp' },
      { id: 'pixel-blast', label: 'Pixel Blast' },
      { id: 'faulty-terminal', label: 'Faulty Terminal' },
      { id: 'shape-grid', label: 'Shape Grid' }
    ];
    const VARIANT_META = {
      'pixel-blast': { key: 'pixelVariant', label: '像素形态', items: [['square', '方块'], ['circle', '圆点'], ['diamond', '菱形']] },
      'faulty-terminal': { key: 'terminalGlyphs', label: '终端字模', items: [['blocks', '像素块'], ['characters', '字符'], ['dots', '圆点']] },
      'shape-grid': { key: 'gridShape', label: '格网形态', items: [['square', '方格'], ['hexagon', '六边形'], ['diamond', '菱形'], ['tile', '圆角砖']] }
    };

    const panel = document.createElement('div');
    panel.className = 'tools-bgpanel';
    panel.id = 'tools-bg-panel';
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '背景控制面板');
    document.body.appendChild(panel);

    let panelOpen = false;
    let soloMode = false;

    function persistConfig(cfg) {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg)); } catch { /* ignore */ }
    }

    function applyManualChange(nextMode, nextTheme) {
      const base = activeConfig || loadOrRollConfig(false);
      const cfg = {
        slot: currentSlot(),
        mode: nextMode || base.mode,
        theme: nextTheme || base.theme
      };
      persistConfig(cfg);
      mountForConfig(cfg);
      if (engine && isViewActive()) engine.setActive(true);
      renderPanel();
    }

    function setSolo(on) {
      soloMode = !!on;
      view.classList.toggle('is-bg-solo', soloMode);
      renderPanel();
    }

    function renderPanel() {
      if (!panelOpen) return;
      const cfg = activeConfig || loadOrRollConfig(false);
      const vMeta = VARIANT_META[cfg.mode];
      const variantHtml = vMeta
        ? `<div class="tools-bgpanel__sec">
             <div class="tools-bgpanel__lbl"><span>${vMeta.label}</span></div>
             <div class="tools-bgpanel__row">
               ${vMeta.items.map(([val, txt]) => `
                 <button type="button" class="tools-bgpanel__btn${cfg.theme[vMeta.key] === val ? ' is-on' : ''}" data-bg-var="${val}">${txt}</button>
               `).join('')}
             </div>
           </div>`
        : '';

      panel.innerHTML = `
        <div class="tools-bgpanel__head">
          <span class="tools-bgpanel__title">背景预览控制 <span class="tools-bgpanel__kbd">F4</span></span>
          <button type="button" class="tools-bgpanel__close" data-bg-act="close" aria-label="关闭">×</button>
        </div>
        <div class="tools-bgpanel__sec">
          <div class="tools-bgpanel__lbl">
            <span>选择背景效果</span>
            <span class="tools-bgpanel__swatches" title="当前配色色板">
              <span class="tools-bgpanel__dot" style="background:${cfg.theme.primary}"></span>
              <span class="tools-bgpanel__dot" style="background:${cfg.theme.accent}"></span>
              <span class="tools-bgpanel__dot" style="background:${cfg.theme.bg}"></span>
            </span>
          </div>
          <div class="tools-bgpanel__modes">
            ${MODE_META.map((m) => `
              <button type="button" class="tools-bgpanel__btn${cfg.mode === m.id ? ' is-on' : ''}" data-bg-mode="${m.id}">${m.label}</button>
            `).join('')}
          </div>
        </div>
        ${variantHtml}
        <div class="tools-bgpanel__sec">
          <div class="tools-bgpanel__row">
            <button type="button" class="tools-bgpanel__btn" data-bg-act="color">换配色</button>
            <button type="button" class="tools-bgpanel__btn" data-bg-act="reroll">随机背景</button>
            <button type="button" class="tools-bgpanel__btn${soloMode ? ' is-on' : ''}" data-bg-act="solo">${soloMode ? '显示卡片' : '纯览背景'}</button>
          </div>
        </div>
        <div class="tools-bgpanel__foot">
          <span class="tools-bgpanel__hint">每 3 小时自动随机切换 · Esc 关闭</span>
        </div>`;
    }

    function setPanelOpen(open) {
      const next = !!open && isViewActive();
      if (panelOpen === next) return;
      panelOpen = next;
      panel.hidden = !panelOpen;
      if (panelOpen) {
        ensureCurrentSlot(false);
        renderPanel();
      } else if (soloMode) {
        setSolo(false);
      }
    }

    panel.addEventListener('click', (e) => {
      const modeBtn = e.target.closest('[data-bg-mode]');
      if (modeBtn) {
        applyManualChange(modeBtn.getAttribute('data-bg-mode'), null);
        return;
      }
      const varBtn = e.target.closest('[data-bg-var]');
      if (varBtn) {
        const cfg = activeConfig || loadOrRollConfig(false);
        const vMeta = VARIANT_META[cfg.mode];
        if (vMeta) {
          const nextTheme = Object.assign({}, cfg.theme, { [vMeta.key]: varBtn.getAttribute('data-bg-var') });
          applyManualChange(cfg.mode, nextTheme);
        }
        return;
      }
      const actBtn = e.target.closest('[data-bg-act]');
      if (!actBtn) return;
      const act = actBtn.getAttribute('data-bg-act');
      if (act === 'close') {
        setPanelOpen(false);
      } else if (act === 'color') {
        const cfg = activeConfig || loadOrRollConfig(false);
        const nextTheme = generateRandomTheme(cfg.theme ? cfg.theme.hue : undefined);
        // 保留当前子形态，只换色板与随机种子
        if (cfg.theme) {
          nextTheme.gridShape = cfg.theme.gridShape;
          nextTheme.pixelVariant = cfg.theme.pixelVariant;
          nextTheme.terminalGlyphs = cfg.theme.terminalGlyphs;
        }
        applyManualChange(cfg.mode, nextTheme);
      } else if (act === 'reroll') {
        const cfg = ensureCurrentSlot(true);
        if (engine && isViewActive()) engine.setActive(true);
        renderPanel();
        return cfg;
      } else if (act === 'solo') {
        setSolo(!soloMode);
      }
    });

    // F4 快捷键：仅在「更多」页生效（绝不拦截 Alt+F4 关闭窗口）
    window.addEventListener('keydown', (e) => {
      if (!isViewActive()) return;
      if (e.key === 'F4' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setPanelOpen(!panelOpen);
      } else if (e.key === 'Escape' && panelOpen) {
        e.preventDefault();
        setPanelOpen(false);
      }
    });

    // 监听 #view-tools 激活状态：进入页面检查 3 小时窗口并唤醒，同步顶栏暗底适配，离开页面立刻停帧
    const syncActive = () => {
      const on = isViewActive();
      document.body.classList.toggle('is-tools-bg-active', on);
      if (on) {
        ensureCurrentSlot(false);
        if (engine) engine.setActive(true);
        scheduleSbar();
      } else {
        if (panelOpen) setPanelOpen(false);
        else if (soloMode) setSolo(false);
        if (engine) engine.setActive(false);
        clearSbarHide();
        sbar.hidden = true;
        sbar.classList.remove('is-ready', 'is-visible', 'is-dragging');
      }
    };
    const mo = new MutationObserver(syncActive);
    mo.observe(view, { attributes: true, attributeFilter: ['class'] });

    // 如果当前已经在 #view-tools，立即挂载并同步顶栏态
    syncActive();

    // 仅暴露轻调试句柄（平时页面无常驻选择 UI，按 F4 可呼出预览控制面板）
    window.ToolsBg = Object.assign(window.ToolsBg || {}, {
      MODES: MODES.slice(),
      mountCustom,
      getState: () => activeConfig || loadOrRollConfig(false),
      togglePanel: () => setPanelOpen(!panelOpen),
      reroll: () => {
        const cfg = ensureCurrentSlot(true);
        if (engine && isViewActive()) engine.setActive(true);
        renderPanel();
        return cfg;
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
