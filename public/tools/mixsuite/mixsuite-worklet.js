/* ==========================================================================
   public/tools/mixsuite/mixsuite-worklet.js —— LIZI 套实时三轨混音台 & 12 插件 DSP 引擎
   --------------------------------------------------------------------------
   信号流：
     - Vocal = swapVocal（若启用 AI 换声源）或 Orig - Inst（MDX-Net 逐块渐进；未分离区块 M/S 近似）
     - Vocal Bus -> VRack (可拖拽排序 12 插件) -> Vocal Fader -> Send A / Send B / Master
     - Inst Bus  -> IRack (支持 Vocal 侧链闪避) -> Inst Fader -> Send A / Send B / Master
     - Send A    -> LIZI Space (8 通道 Hadamard FDN 混响) -> Master
     - Send B    -> LIZI Echo  (BPM 锁相立体声乒乓延迟 + Vocal 闪避) -> Master
     - Master    -> MRack -> 等响度 A/B 对比
   ========================================================================== */
'use strict';

const BLOCK_SHIFT = 10;
const BLOCK_SIZE = 1 << BLOCK_SHIFT;
const TWO_PI = Math.PI * 2;
const LN10_OVER_20 = Math.LN10 / 20;

function dbToLin(db) {
  return Math.exp(db * LN10_OVER_20);
}
function linToDb(lin) {
  return lin > 1e-6 ? 20 * Math.log10(lin) : -120;
}
function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function hermite(arr, pos, maxIdx) {
  const i = pos | 0;
  const f = pos - i;
  const i0 = i > 0 ? i - 1 : 0;
  const i1 = i < maxIdx ? i : maxIdx;
  const i2 = i + 1 < maxIdx ? i + 1 : maxIdx;
  const i3 = i + 2 < maxIdx ? i + 2 : maxIdx;
  const y0 = arr[i0], y1 = arr[i1], y2 = arr[i2], y3 = arr[i3];
  const c0 = y1;
  const c1 = 0.5 * (y2 - y0);
  const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
  const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
  return ((c3 * f + c2) * f + c1) * f + c0;
}

/* --------------------------------------------------------------------------
 * 轻量 512 点 Radix-2 FFT（仅针对当前选中总线定期计算，供 EQ/Smooth 频谱显示）
 * -------------------------------------------------------------------------- */
const FFT_N = 512;
const FFT_HALF = FFT_N >> 1;
const FFT_WIN = new Float32Array(FFT_N);
for (let i = 0; i < FFT_N; i++) {
  FFT_WIN[i] = 0.5 * (1 - Math.cos((TWO_PI * i) / (FFT_N - 1)));
}
const FFT_BITREV = new Uint16Array(FFT_N);
for (let i = 0; i < FFT_N; i++) {
  let x = i, r = 0;
  for (let b = 0; b < 9; b++) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  FFT_BITREV[i] = r;
}

function computeSpectrumBins(ringBuf, writeIdx, sr, outBins) {
  const re = new Float32Array(FFT_N);
  const im = new Float32Array(FFT_N);
  for (let i = 0; i < FFT_N; i++) {
    const idx = (writeIdx + i) & (FFT_N - 1);
    re[FFT_BITREV[i]] = ringBuf[idx] * FFT_WIN[i];
  }
  for (let size = 2; size <= FFT_N; size <<= 1) {
    const half = size >> 1;
    const step = -TWO_PI / size;
    for (let i = 0; i < FFT_N; i += size) {
      for (let j = 0; j < half; j++) {
        const ang = step * j;
        const wr = Math.cos(ang);
        const wi = Math.sin(ang);
        const eIdx = i + j;
        const oIdx = eIdx + half;
        const tr = wr * re[oIdx] - wi * im[oIdx];
        const ti = wr * im[oIdx] + wi * re[oIdx];
        re[oIdx] = re[eIdx] - tr;
        im[oIdx] = im[eIdx] - ti;
        re[eIdx] += tr;
        im[eIdx] += ti;
      }
    }
  }
  const numBins = outBins.length;
  const fMin = 25;
  const fMax = Math.min(20000, sr * 0.48);
  const logRatio = Math.log(fMax / fMin);
  const scale = 2 / (FFT_N * 0.5);
  for (let b = 0; b < numBins; b++) {
    const f0 = fMin * Math.exp((b / numBins) * logRatio);
    const f1 = fMin * Math.exp(((b + 1) / numBins) * logRatio);
    const k0 = clamp(Math.floor((f0 * FFT_N) / sr), 1, FFT_HALF - 1);
    const k1 = clamp(Math.ceil((f1 * FFT_N) / sr), k0, FFT_HALF - 1);
    let maxMag = 0;
    for (let k = k0; k <= k1; k++) {
      const mag = Math.hypot(re[k], im[k]) * scale;
      if (mag > maxMag) maxMag = mag;
    }
    const db = clamp(linToDb(maxMag), -72, 6);
    outBins[b] = (db + 72) / 78;
  }
}

/* --------------------------------------------------------------------------
 * Biquad 系数计算（Audio EQ Cookbook）
 * -------------------------------------------------------------------------- */
function calcBiquadCoeffs(type, freq, gainDb, q, sr) {
  const f0 = clamp(freq, 20, sr * 0.46);
  const Q = clamp(q || 0.707, 0.2, 16);
  const w0 = (TWO_PI * f0) / sr;
  const cosW = Math.cos(w0);
  const sinW = Math.sin(w0);
  const A = Math.pow(10, (gainDb || 0) / 40);
  const alpha = sinW / (2 * Q);

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  if (type === 'hp') {
    b0 = (1 + cosW) * 0.5;
    b1 = -(1 + cosW);
    b2 = (1 + cosW) * 0.5;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  } else if (type === 'lp') {
    b0 = (1 - cosW) * 0.5;
    b1 = 1 - cosW;
    b2 = (1 - cosW) * 0.5;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  } else if (type === 'bpf') {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  } else if (type === 'lowshelf') {
    const sqA = 2 * Math.sqrt(A) * (sinW / 2) * Math.sqrt((A + 1 / A) * (1 / clamp(Q, 0.3, 2) - 1) + 2);
    const ap1 = A + 1, am1 = A - 1;
    b0 = A * (ap1 - am1 * cosW + sqA);
    b1 = 2 * A * (am1 - ap1 * cosW);
    b2 = A * (ap1 - am1 * cosW - sqA);
    a0 = ap1 + am1 * cosW + sqA;
    a1 = -2 * (am1 + ap1 * cosW);
    a2 = ap1 + am1 * cosW - sqA;
  } else if (type === 'highshelf') {
    const sqA = 2 * Math.sqrt(A) * (sinW / 2) * Math.sqrt((A + 1 / A) * (1 / clamp(Q, 0.3, 2) - 1) + 2);
    const ap1 = A + 1, am1 = A - 1;
    b0 = A * (ap1 + am1 * cosW + sqA);
    b1 = -2 * A * (am1 + ap1 * cosW);
    b2 = A * (ap1 + am1 * cosW - sqA);
    a0 = ap1 - am1 * cosW + sqA;
    a1 = 2 * (am1 - ap1 * cosW);
    a2 = ap1 - am1 * cosW - sqA;
  } else {
    b0 = 1 + alpha * A;
    b1 = -2 * cosW;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW;
    a2 = 1 - alpha / A;
  }
  const invA0 = 1 / (a0 || 1);
  return {
    b0: b0 * invA0,
    b1: b1 * invA0,
    b2: b2 * invA0,
    a1: a1 * invA0,
    a2: a2 * invA0,
  };
}

function runBq(c, st, x) {
  const y = c.b0 * x + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
  st.x2 = st.x1; st.x1 = x; st.y2 = st.y1; st.y1 = y;
  return y;
}

/* --------------------------------------------------------------------------
 * 1. LIZI EQ（7 段级联 Biquad，Stereo / Mid / Side）
 * -------------------------------------------------------------------------- */
class LiziEqDsp {
  constructor(sr) {
    this.sr = sr;
    this.bands = [];
    this.states = [];
    this.soloBand = -1;
    this.soloMs = 'stereo';
    this.soloC = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
    this.soloSt = { x1L: 0, x2L: 0, y1L: 0, y2L: 0, x1R: 0, x2R: 0, y1R: 0, y2R: 0 };
    this._out = new Float32Array(2);
    for (let i = 0; i < 7; i++) {
      this.bands.push({ enabled: false, type: 'bell', freq: 1000, gain: 0, q: 1.0, ms: 'stereo', b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
      this.states.push({ x1L: 0, x2L: 0, y1L: 0, y2L: 0, x1R: 0, x2R: 0, y1R: 0, y2R: 0 });
    }
  }
  update(params) {
    const srcBands = Array.isArray(params && params.bands) ? params.bands : [];
    for (let i = 0; i < 7; i++) {
      const sb = srcBands[i];
      const b = this.bands[i];
      if (!sb) { b.enabled = false; continue; }
      b.enabled = !!sb.enabled;
      b.type = sb.type || 'bell';
      b.freq = Number(sb.freq) || 1000;
      b.gain = Number(sb.gain) || 0;
      b.q = Number(sb.q) || 1.0;
      b.ms = sb.ms || 'stereo';
      if (b.enabled) {
        const c = calcBiquadCoeffs(b.type, b.freq, b.gain, b.q, this.sr);
        b.b0 = c.b0; b.b1 = c.b1; b.b2 = c.b2; b.a1 = c.a1; b.a2 = c.a2;
      }
    }
    const sbIdx = (params && typeof params.soloBand === 'number' && params.soloBand >= 0 && params.soloBand < 7) ? (params.soloBand | 0) : -1;
    this.soloBand = sbIdx;
    if (sbIdx >= 0) {
      const b = this.bands[sbIdx];
      this.soloMs = b.ms || 'stereo';
      const soloType = (b.type === 'hp' || b.type === 'lp') ? b.type : 'bpf';
      const soloQ = soloType === 'bpf' ? clamp(b.q * 1.4, 0.8, 12) : b.q;
      const sc = calcBiquadCoeffs(soloType, b.freq, 0, soloQ, this.sr);
      this.soloC.b0 = sc.b0; this.soloC.b1 = sc.b1; this.soloC.b2 = sc.b2; this.soloC.a1 = sc.a1; this.soloC.a2 = sc.a2;
    }
  }
  reset() {
    for (const st of this.states) {
      st.x1L = st.x2L = st.y1L = st.y2L = 0;
      st.x1R = st.x2R = st.y1R = st.y2R = 0;
    }
    const ss = this.soloSt;
    ss.x1L = ss.x2L = ss.y1L = ss.y2L = 0;
    ss.x1R = ss.x2R = ss.y1R = ss.y2R = 0;
  }
  processSample(l, r) {
    const out = this._out;
    if (this.soloBand >= 0) {
      const c = this.soloC, st = this.soloSt;
      let inL = l, inR = r;
      if (this.soloMs === 'mid') { const m = 0.5 * (l + r); inL = m; inR = m; }
      else if (this.soloMs === 'side') { const s = 0.5 * (l - r); inL = s; inR = -s; }
      const yL = c.b0 * inL + c.b1 * st.x1L + c.b2 * st.x2L - c.a1 * st.y1L - c.a2 * st.y2L;
      st.x2L = st.x1L; st.x1L = inL; st.y2L = st.y1L; st.y1L = yL;
      const yR = c.b0 * inR + c.b1 * st.x1R + c.b2 * st.x2R - c.a1 * st.y1R - c.a2 * st.y2R;
      st.x2R = st.x1R; st.x1R = inR; st.y2R = st.y1R; st.y1R = yR;
      out[0] = yL * 1.45; out[1] = yR * 1.45;
      return out;
    }
    let curL = l, curR = r;
    for (let i = 0; i < 7; i++) {
      const b = this.bands[i];
      if (!b.enabled) continue;
      const st = this.states[i];
      if (b.ms === 'stereo') {
        const yL = b.b0 * curL + b.b1 * st.x1L + b.b2 * st.x2L - b.a1 * st.y1L - b.a2 * st.y2L;
        st.x2L = st.x1L; st.x1L = curL; st.y2L = st.y1L; st.y1L = yL;
        const yR = b.b0 * curR + b.b1 * st.x1R + b.b2 * st.x2R - b.a1 * st.y1R - b.a2 * st.y2R;
        st.x2R = st.x1R; st.x1R = curR; st.y2R = st.y1R; st.y1R = yR;
        curL = yL; curR = yR;
      } else {
        const mid = 0.5 * (curL + curR);
        const side = 0.5 * (curL - curR);
        if (b.ms === 'mid') {
          const yM = b.b0 * mid + b.b1 * st.x1L + b.b2 * st.x2L - b.a1 * st.y1L - b.a2 * st.y2L;
          st.x2L = st.x1L; st.x1L = mid; st.y2L = st.y1L; st.y1L = yM;
          curL = yM + side; curR = yM - side;
        } else {
          const yS = b.b0 * side + b.b1 * st.x1R + b.b2 * st.x2R - b.a1 * st.y1R - b.a2 * st.y2R;
          st.x2R = st.x1R; st.x1R = side; st.y2R = st.y1R; st.y1R = yS;
          curL = mid + yS; curR = mid - yS;
        }
      }
    }
    out[0] = curL; out[1] = curR;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * 2. LIZI Comp（76 / 2A / Clean + 侧链闪避）
 * -------------------------------------------------------------------------- */
class LiziCompDsp {
  constructor(sr) {
    this.sr = sr;
    this.env = 0;
    this.rmsSq = 0;
    this.grDb = 0;
    this.inDb = -60;
    this.mode = '76';
    this.threshold = -18;
    this.ratio = 4;
    this.attackMs = 5;
    this.releaseMs = 120;
    this.makeupDb = 0;
    this.mix = 1.0;
    this.sidechain = 0.0;
    this._out = new Float32Array(2);
    this._recalcCoeff();
  }
  update(params) {
    if (!params) return;
    this.mode = params.mode || '76';
    this.threshold = clamp(Number(params.threshold ?? -18), -50, 0);
    this.ratio = clamp(Number(params.ratio ?? 4), 1, 20);
    this.attackMs = clamp(Number(params.attack ?? 5), 0.1, 100);
    this.releaseMs = clamp(Number(params.release ?? 120), 15, 1000);
    this.makeupDb = clamp(Number(params.makeup ?? 0), -12, 24);
    this.mix = clamp(Number(params.mix ?? 100) / 100, 0, 1);
    this.sidechain = clamp(Number(params.sidechain ?? 0) / 100, 0, 1);
    this._recalcCoeff();
  }
  _recalcCoeff() {
    let atkMs = this.attackMs, relMs = this.releaseMs;
    if (this.mode === '76') { atkMs = Math.max(0.15, atkMs * 0.45); relMs = Math.max(25, relMs * 0.7); }
    else if (this.mode === '2a') { atkMs = Math.max(8, atkMs * 1.8); relMs = Math.max(80, relMs * 1.6); }
    this.atkC = Math.exp(-1 / ((atkMs * 0.001) * this.sr));
    this.relC = Math.exp(-1 / ((relMs * 0.001) * this.sr));
    this.rmsC = Math.exp(-1 / (0.012 * this.sr));
    this.makeupLin = dbToLin(this.makeupDb);
  }
  reset() { this.env = 0; this.rmsSq = 0; this.grDb = 0; this.inDb = -60; }
  processSample(l, r, scMono) {
    const selfPeak = Math.max(Math.abs(l), Math.abs(r));
    this.rmsSq = this.rmsC * this.rmsSq + (1 - this.rmsC) * (0.5 * (l * l + r * r));
    const selfRms = Math.sqrt(this.rmsSq);
    const selfDet = this.mode === '2a' ? (0.3 * selfPeak + 0.7 * selfRms) : (this.mode === '76' ? (0.85 * selfPeak + 0.15 * selfRms) : (0.55 * selfPeak + 0.45 * selfRms));
    const det = selfDet * (1 - this.sidechain) + Math.abs(scMono || 0) * this.sidechain;
    const c = det > this.env ? this.atkC : this.relC;
    this.env = c * this.env + (1 - c) * det;

    const envDb = linToDb(this.env);
    this.inDb = envDb;
    const knee = this.mode === '2a' ? 8.0 : (this.mode === '76' ? 2.5 : 4.0);
    const halfK = knee * 0.5;
    const over = envDb - this.threshold;
    let gr = 0;
    if (over > -halfK) {
      const slope = 1 - 1 / this.ratio;
      if (over < halfK) {
        const t = over + halfK;
        gr = -slope * (t * t) / (2 * knee);
      } else {
        gr = -slope * over;
      }
    }
    this.grDb = gr;
    const g = dbToLin(gr) * this.makeupLin;
    let wL = l * g, wR = r * g;
    if (this.mode === '76' && gr < -0.5) {
      wL = wL * 0.96 + Math.tanh(wL * 1.35) * 0.04;
      wR = wR * 0.96 + Math.tanh(wR * 1.35) * 0.04;
    } else if (this.mode === '2a') {
      wL = Math.tanh(wL * 0.92) / 0.92;
      wR = Math.tanh(wR * 0.92) / 0.92;
    }
    const wet = this.mix, dry = 1 - wet;
    const out = this._out;
    out[0] = l * dry + wL * wet;
    out[1] = r * dry + wR * wet;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * 3. LIZI Smooth（分频段动态齿音/刺耳平滑：Pro-DS / Soothe2）
 * -------------------------------------------------------------------------- */
class LiziSmoothDsp {
  constructor(sr) {
    this.sr = sr;
    this.bandMode = 'both';
    this.sensitivity = 55;
    this.depthDb = 8.0;
    this.delta = false;

    // Harsh band ~2.9kHz (Q=1.35), Sibilance band ~6.5kHz (Q=1.25)
    this.harshC = calcBiquadCoeffs('bpf', 2900, 0, 1.35, sr);
    this.deessC = calcBiquadCoeffs('bpf', 6600, 0, 1.2, sr);
    this.hStL = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.hStR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.dStL = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.dStR = { x1: 0, x2: 0, y1: 0, y2: 0 };

    this.envH = 0;
    this.envD = 0;
    this.envRef = 1e-4;
    this.atkC = Math.exp(-1 / (0.0015 * sr));
    this.relC = Math.exp(-1 / (0.045 * sr));
    this.refC = Math.exp(-1 / (0.025 * sr));
    this.grDb = 0;
  }
  update(params) {
    if (!params) return;
    this.bandMode = params.band || 'both';
    this.sensitivity = clamp(Number(params.sensitivity ?? 55), 0, 100);
    this.depthDb = clamp(Number(params.depth ?? 8), 0, 20);
    this.delta = !!params.delta;
  }
  reset() {
    this.envH = 0; this.envD = 0; this.envRef = 1e-4; this.grDb = 0;
    for (const s of [this.hStL, this.hStR, this.dStL, this.dStR]) s.x1 = s.x2 = s.y1 = s.y2 = 0;
  }
  processSample(l, r) {
    const full = Math.max(Math.abs(l), Math.abs(r));
    this.envRef = this.refC * this.envRef + (1 - this.refC) * full;

    const hL = runBq(this.harshC, this.hStL, l);
    const hR = runBq(this.harshC, this.hStR, r);
    const dL = runBq(this.deessC, this.dStL, l);
    const dR = runBq(this.deessC, this.dStR, r);

    const pH = Math.max(Math.abs(hL), Math.abs(hR));
    const pD = Math.max(Math.abs(dL), Math.abs(dR));
    this.envH = (pH > this.envH ? this.atkC : this.relC) * this.envH + (1 - (pH > this.envH ? this.atkC : this.relC)) * pH;
    this.envD = (pD > this.envD ? this.atkC : this.relC) * this.envD + (1 - (pD > this.envD ? this.atkC : this.relC)) * pD;

    const thrLin = dbToLin(-44 + (100 - this.sensitivity) * 0.34);
    const maxCut = 1 - dbToLin(-this.depthDb);

    let cutH = 0, cutD = 0;
    if (this.bandMode === 'harsh' || this.bandMode === 'both') {
      const ratioH = this.envH / Math.max(thrLin, this.envRef * 0.25);
      if (ratioH > 1) cutH = clamp((ratioH - 1) * 0.7, 0, maxCut);
    }
    if (this.bandMode === 'deess' || this.bandMode === 'both') {
      const ratioD = this.envD / Math.max(thrLin * 0.7, this.envRef * 0.16);
      if (ratioD > 1) cutD = clamp((ratioD - 1) * 0.85, 0, maxCut);
    }

    const remL = hL * cutH + dL * cutD;
    const remR = hR * cutH + dR * cutD;
    this.grDb = linToDb(1 - Math.max(cutH, cutD));

    if (this.delta) return [remL, remR];
    return [l - remL, r - remR];
  }
}

/* --------------------------------------------------------------------------
 * 4. LIZI Color（4x 过采样非线性饱和）
 * -------------------------------------------------------------------------- */
class LiziColorDsp {
  constructor(sr) {
    this.sr = sr;
    this.style = 'tube';
    this.drive = 0.25;
    this.tone = 0.0;
    this.mix = 0.5;
    this.prevL = 0; this.prevR = 0;
    this.aa = calcBiquadCoeffs('lp', sr * 0.44, 0, 0.707, sr * 4);
    this.aa1L = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.aa1R = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.aa2L = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.aa2R = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.toneC = calcBiquadCoeffs('highshelf', 2800, 0, 0.7, sr);
    this.toneStL = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.toneStR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.lofiHp = calcBiquadCoeffs('hp', 380, 0, 0.707, sr);
    this.lofiLp = calcBiquadCoeffs('lp', 3400, 0, 0.707, sr);
    this.lfHpL = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.lfHpR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.lfLpL = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.lfLpR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this._out = new Float32Array(2);
  }
  update(params) {
    if (!params) return;
    this.style = params.style || 'tube';
    this.drive = clamp(Number(params.drive ?? 25) / 100, 0, 1);
    this.tone = clamp(Number(params.tone ?? 0) / 100, -1, 1);
    this.mix = clamp(Number(params.mix ?? 50) / 100, 0, 1);
    this.toneC = calcBiquadCoeffs('highshelf', 2800, this.tone * 6.5, 0.65, this.sr);
  }
  reset() {
    this.prevL = 0; this.prevR = 0;
    for (const s of [this.aa1L, this.aa1R, this.aa2L, this.aa2R, this.toneStL, this.toneStR, this.lfHpL, this.lfHpR, this.lfLpL, this.lfLpR]) {
      s.x1 = s.x2 = s.y1 = s.y2 = 0;
    }
  }
  _shape(x) {
    const d = this.drive;
    if (this.style === 'tube') {
      const g = 1 + d * 4.5, bias = 0.12 * d;
      return (Math.tanh(x * g + bias) - Math.tanh(bias)) / Math.max(1, g * 0.58);
    }
    if (this.style === 'tape') {
      const g = 1 + d * 3.8;
      return (Math.tanh(x * g) / Math.max(1, g * 0.62)) * (1 - 0.08 * d);
    }
    if (this.style === 'console') {
      const g = 1 + d * 2.6, xg = x * g;
      return (xg / (1 + 0.35 * Math.abs(xg) + 0.15 * xg * xg)) / Math.max(1, g * 0.72);
    }
    const g = 1 + d * 6.5, xg = x * g;
    return clamp(Math.tanh(xg) + 0.08 * Math.sin(xg * 1.4), -1.1, 1.1) / Math.max(1, g * 0.45);
  }
  processSample(l, r) {
    const pL = this.prevL, pR = this.prevR;
    this.prevL = l; this.prevR = r;
    let outL = 0, outR = 0;
    for (let k = 1; k <= 4; k++) {
      const frac = k * 0.25;
      const sL = this._shape(pL + (l - pL) * frac);
      const sR = this._shape(pR + (r - pR) * frac);
      outL = runBq(this.aa, this.aa2L, runBq(this.aa, this.aa1L, sL));
      outR = runBq(this.aa, this.aa2R, runBq(this.aa, this.aa1R, sR));
    }
    if (this.style === 'lofi') {
      outL = runBq(this.lofiLp, this.lfLpL, runBq(this.lofiHp, this.lfHpL, outL));
      outR = runBq(this.lofiLp, this.lfLpR, runBq(this.lofiHp, this.lfHpR, outR));
    }
    if (Math.abs(this.tone) > 0.01) {
      outL = runBq(this.toneC, this.toneStL, outL);
      outR = runBq(this.toneC, this.toneStR, outR);
    }
    const wet = this.mix, dry = 1 - wet;
    const out = this._out;
    out[0] = l * dry + outL * wet;
    out[1] = r * dry + outR * wet;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * 5. LIZI Space（8 通道 Hadamard FDN 混响）
 * -------------------------------------------------------------------------- */
const FDN_BASE_MS = [29.7, 37.1, 41.1, 43.7, 53.1, 59.3, 67.7, 73.3];

class LiziSpaceDsp {
  constructor(sr) {
    this.sr = sr;
    this.spaceType = 'plate';
    this.decay = 1.6;
    this.preDelayMs = 28;
    this.lowCutHz = 120;
    this.highCutHz = 10000;
    this.mix = 0.2;

    const maxPre = Math.ceil(sr * 0.16) + 8;
    this.preBufL = new Float32Array(maxPre);
    this.preBufR = new Float32Array(maxPre);
    this.preMaskLen = maxPre;
    this.preIdx = 0;
    this.preDelaySamp = Math.round(sr * 0.028);

    const maxDelay = Math.ceil(sr * 0.22);
    this.lines = [];
    this.lineIdx = new Int32Array(8);
    this.lineLen = new Int32Array(8);
    this.dampState = new Float32Array(8);
    this.fbGain = new Float32Array(8);
    for (let i = 0; i < 8; i++) this.lines.push(new Float32Array(maxDelay));
    this.maxDelay = maxDelay;

    this.hpC = calcBiquadCoeffs('hp', 120, 0, 0.707, sr);
    this.hpL = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.hpR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.dampAlpha = 0.35;
    this.tmpIn = new Float32Array(8);
    this.tmpOut = new Float32Array(8);
    this.tmpInject = new Float32Array(8);
    this._out = new Float32Array(2);
    this._recalc();
  }
  update(params) {
    if (!params) return;
    this.spaceType = params.spaceType || 'plate';
    this.decay = clamp(Number(params.decay ?? 1.6), 0.25, 8.0);
    this.preDelayMs = clamp(Number(params.preDelay ?? 28), 0, 140);
    this.lowCutHz = clamp(Number(params.lowCut ?? 120), 20, 800);
    this.highCutHz = clamp(Number(params.highCut ?? 10000), 1200, 19000);
    this.mix = clamp(Number(params.mix ?? 20) / 100, 0, 1);
    this._recalc();
  }
  _recalc() {
    this.preDelaySamp = clamp(Math.round((this.preDelayMs * 0.001) * this.sr), 0, this.preMaskLen - 2);
    this.hpC = calcBiquadCoeffs('hp', this.lowCutHz, 0, 0.707, this.sr);
    this.dampAlpha = clamp(1 - Math.exp((-TWO_PI * this.highCutHz) / this.sr), 0.03, 0.96);
    const scale = this.spaceType === 'room' ? 0.62 : (this.spaceType === 'plate' ? 0.85 : (this.spaceType === 'live' ? 1.38 : 1.12));
    for (let i = 0; i < 8; i++) {
      const len = clamp(Math.round((FDN_BASE_MS[i] * scale * 0.001) * this.sr), 64, this.maxDelay - 4);
      this.lineLen[i] = len;
      if (this.lineIdx[i] >= len) this.lineIdx[i] = 0;
      this.fbGain[i] = Math.pow(10, (-3 * (len / this.sr)) / Math.max(0.2, this.decay));
    }
  }
  reset() {
    this.preBufL.fill(0); this.preBufR.fill(0); this.dampState.fill(0);
    for (let i = 0; i < 8; i++) this.lines[i].fill(0);
    this.hpL.x1 = this.hpL.x2 = this.hpL.y1 = this.hpL.y2 = 0;
    this.hpR.x1 = this.hpR.x2 = this.hpR.y1 = this.hpR.y2 = 0;
  }
  processSample(l, r, _scMono, forceFullWet) {
    const hL = runBq(this.hpC, this.hpL, l);
    const hR = runBq(this.hpC, this.hpR, r);
    const pLen = this.preMaskLen;
    this.preBufL[this.preIdx] = hL; this.preBufR[this.preIdx] = hR;
    let rIdx = this.preIdx - this.preDelaySamp;
    if (rIdx < 0) rIdx += pLen;
    const inL = this.preBufL[rIdx], inR = this.preBufR[rIdx];
    this.preIdx = (this.preIdx + 1) % pLen;

    const x = this.tmpIn;
    for (let i = 0; i < 8; i++) {
      const raw = this.lines[i][this.lineIdx[i]];
      const d = this.dampState[i] + this.dampAlpha * (raw - this.dampState[i]);
      this.dampState[i] = d;
      x[i] = d * this.fbGain[i];
    }
    const a0 = x[0] + x[1], a1 = x[0] - x[1], a2 = x[2] + x[3], a3 = x[2] - x[3];
    const a4 = x[4] + x[5], a5 = x[4] - x[5], a6 = x[6] + x[7], a7 = x[6] - x[7];
    const b0 = a0 + a2, b1 = a1 + a3, b2 = a0 - a2, b3 = a1 - a3;
    const b4 = a4 + a6, b5 = a5 + a7, b6 = a4 - a6, b7 = a5 - a7;
    const k = 0.35355339;
    const y = this.tmpOut;
    y[0] = (b0 + b4) * k; y[1] = (b1 + b5) * k; y[2] = (b2 + b6) * k; y[3] = (b3 + b7) * k;
    y[4] = (b0 - b4) * k; y[5] = (b1 - b5) * k; y[6] = (b2 - b6) * k; y[7] = (b3 - b7) * k;

    const mid = 0.5 * (inL + inR), side = 0.5 * (inL - inR);
    const inj = this.tmpInject;
    inj[0] = inL * 0.36;
    inj[1] = inR * 0.36;
    inj[2] = (mid + side * 0.6) * 0.34;
    inj[3] = (mid - side * 0.6) * 0.34;
    inj[4] = -inL * 0.34;
    inj[5] = -inR * 0.34;
    inj[6] = mid * 0.35;
    inj[7] = -side * 0.35;
    for (let i = 0; i < 8; i++) {
      const len = this.lineLen[i], idx = this.lineIdx[i];
      this.lines[i][idx] = y[i] + inj[i];
      this.lineIdx[i] = idx + 1 >= len ? 0 : idx + 1;
    }
    const wetL = (x[0] + x[2] - x[4] + x[6]) * 0.42;
    const wetR = (x[1] - x[3] + x[5] + x[7]) * 0.42;
    const w = this.mix;
    const out = this._out;
    if (forceFullWet) { out[0] = wetL * w; out[1] = wetR * w; return out; }
    const dry = 1 - w;
    out[0] = l * dry + wetL * w;
    out[1] = r * dry + wetR * w;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * 6. LIZI Echo（双声道插值延迟 + 磁带滤波 + BPM 拍型锁相 + 闪避 Duck）
 * -------------------------------------------------------------------------- */
class LiziEchoDsp {
  constructor(sr) {
    this.sr = sr;
    this.maxLen = Math.ceil(sr * 2.6);
    this.bufL = new Float32Array(this.maxLen);
    this.bufR = new Float32Array(this.maxLen);
    this.wIdx = 0;

    this.bpm = 120;
    this.note = '1/8D';
    this.pingpong = true;
    this.feedback = 0.36;
    this.toneHz = 4800;
    this.duck = 0.45;
    this.mix = 0.25;
    this.targetDelaySamp = sr * 0.375;
    this.curDelaySamp = sr * 0.375;

    this.lpC = calcBiquadCoeffs('lp', 4800, 0, 0.707, sr);
    this.hpC = calcBiquadCoeffs('hp', 160, 0, 0.707, sr);
    this.lpL = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.lpR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.hpL = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.hpR = { x1: 0, x2: 0, y1: 0, y2: 0 };

    this.duckEnv = 0;
    this.duckAtk = Math.exp(-1 / (0.004 * sr));
    this.duckRel = Math.exp(-1 / (0.22 * sr));
    this._recalc();
  }
  update(params, songBpm) {
    if (typeof songBpm === 'number' && songBpm >= 40 && songBpm <= 240) {
      this.bpm = songBpm;
    }
    if (params) {
      if (typeof params.bpmOverride === 'number' && params.bpmOverride >= 40 && params.bpmOverride <= 240) {
        this.bpm = params.bpmOverride;
      }
      this.note = params.note || '1/8D';
      this.pingpong = params.pingpong !== false;
      this.feedback = clamp(Number(params.feedback ?? 36) / 100, 0, 0.9);
      this.toneHz = clamp(Number(params.tone ?? 4800), 800, 16000);
      this.duck = clamp(Number(params.duck ?? 45) / 100, 0, 1);
      this.mix = clamp(Number(params.mix ?? 25) / 100, 0, 1);
    }
    this._recalc();
  }
  _recalc() {
    const beatSec = 60 / clamp(this.bpm, 40, 240);
    const mult = this.note === '1/4' ? 1.0 : (this.note === '1/8' ? 0.5 : (this.note === '1/8D' ? 0.75 : 0.25));
    this.targetDelaySamp = clamp(beatSec * mult * this.sr, 64, this.maxLen - 8);
    this.lpC = calcBiquadCoeffs('lp', this.toneHz, 0, 0.707, this.sr);
  }
  reset() {
    this.bufL.fill(0); this.bufR.fill(0); this.duckEnv = 0;
    for (const s of [this.lpL, this.lpR, this.hpL, this.hpR]) s.x1 = s.x2 = s.y1 = s.y2 = 0;
  }
  _readInterp(buf, delaySamp) {
    let pos = this.wIdx - delaySamp;
    while (pos < 0) pos += this.maxLen;
    const i0 = pos | 0;
    const i1 = (i0 + 1) % this.maxLen;
    const f = pos - i0;
    return buf[i0] + (buf[i1] - buf[i0]) * f;
  }
  processSample(l, r, scMono, forceFullWet) {
    this.curDelaySamp += (this.targetDelaySamp - this.curDelaySamp) * 0.002;

    const wetRawL = this._readInterp(this.bufL, this.curDelaySamp);
    const wetRawR = this._readInterp(this.bufR, this.curDelaySamp);

    const filtL = Math.tanh(runBq(this.hpC, this.hpL, runBq(this.lpC, this.lpL, wetRawL)));
    const filtR = Math.tanh(runBq(this.hpC, this.hpR, runBq(this.lpC, this.lpR, wetRawR)));

    if (this.pingpong) {
      const monoIn = 0.5 * (l + r);
      this.bufL[this.wIdx] = monoIn + filtR * this.feedback;
      this.bufR[this.wIdx] = filtL * this.feedback;
    } else {
      this.bufL[this.wIdx] = l + filtL * this.feedback;
      this.bufR[this.wIdx] = r + filtR * this.feedback;
    }
    this.wIdx = (this.wIdx + 1) % this.maxLen;

    const trig = Math.max(Math.abs(scMono || 0), Math.max(Math.abs(l), Math.abs(r)) * (forceFullWet ? 1 : 0.75));
    const dc = trig > this.duckEnv ? this.duckAtk : this.duckRel;
    this.duckEnv = dc * this.duckEnv + (1 - dc) * trig;
    const duckGain = 1 - this.duck * clamp(this.duckEnv * 4.2, 0, 0.88);

    const outWetL = filtL * duckGain;
    const outWetR = filtR * duckGain;
    const w = this.mix;
    if (forceFullWet) return [outWetL * w, outWetR * w];
    const dry = 1 - w;
    return [l * dry + outWetL * w, r * dry + outWetR * w];
  }
}

/* --------------------------------------------------------------------------
 * 7. LIZI Wide（M/S 展宽 + 低频收单声道分频 + MicroShift 微合唱）
 * -------------------------------------------------------------------------- */
class LiziWideDsp {
  constructor(sr) {
    this.sr = sr;
    this.width = 1.2;
    this.monoBassHz = 120;
    this.microShift = 0.2;
    this.sideHpC = calcBiquadCoeffs('hp', 120, 0, 0.707, sr);
    this.sideHpSt = { x1: 0, x2: 0, y1: 0, y2: 0 };

    const msMax = Math.ceil(sr * 0.04);
    this.msBufL = new Float32Array(msMax);
    this.msBufR = new Float32Array(msMax);
    this.msLen = msMax;
    this.msW = 0;
    this.phaseL = 0;
    this.phaseR = 1.8;
    this.incL = (TWO_PI * 0.43) / sr;
    this.incR = (TWO_PI * 0.59) / sr;
  }
  update(params) {
    if (!params) return;
    this.width = clamp(Number(params.width ?? 120) / 100, 0, 2.2);
    this.monoBassHz = clamp(Number(params.monoBass ?? 120), 20, 350);
    this.microShift = clamp(Number(params.microShift ?? 20) / 100, 0, 1);
    this.sideHpC = calcBiquadCoeffs('hp', this.monoBassHz, 0, 0.707, this.sr);
  }
  reset() {
    this.sideHpSt.x1 = this.sideHpSt.x2 = this.sideHpSt.y1 = this.sideHpSt.y2 = 0;
    this.msBufL.fill(0); this.msBufR.fill(0);
  }
  _readMs(buf, samp) {
    let p = this.msW - samp;
    while (p < 0) p += this.msLen;
    const i0 = p | 0, i1 = (i0 + 1) % this.msLen;
    return buf[i0] + (buf[i1] - buf[i0]) * (p - i0);
  }
  processSample(l, r) {
    const mid = 0.5 * (l + r);
    const sideRaw = 0.5 * (l - r);
    const sideClean = this.monoBassHz > 22 ? runBq(this.sideHpC, this.sideHpSt, sideRaw) : sideRaw;
    const sideScaled = sideClean * this.width;
    let outL = mid + sideScaled;
    let outR = mid - sideScaled;

    if (this.microShift > 0.005) {
      this.msBufL[this.msW] = outL;
      this.msBufR[this.msW] = outR;
      this.phaseL += this.incL; if (this.phaseL > TWO_PI) this.phaseL -= TWO_PI;
      this.phaseR += this.incR; if (this.phaseR > TWO_PI) this.phaseR -= TWO_PI;
      const dL = (0.007 + 0.0012 * Math.sin(this.phaseL)) * this.sr;
      const dR = (0.011 + 0.0014 * Math.sin(this.phaseR)) * this.sr;
      const cL = this._readMs(this.msBufL, dL);
      const cR = this._readMs(this.msBufR, dR);
      this.msW = (this.msW + 1) % this.msLen;
      const m = this.microShift * 0.45;
      outL = outL * (1 - m * 0.35) + cL * m;
      outR = outR * (1 - m * 0.35) + cR * m;
    }
    return [outL, outR];
  }
}

/* --------------------------------------------------------------------------
 * 8. LIZI Limit（4x 真峰值前瞻限制器）
 * -------------------------------------------------------------------------- */
class LiziLimitDsp {
  constructor(sr) {
    this.sr = sr;
    this.gainLin = 1.0;
    this.ceilingLin = dbToLin(-0.3);
    this.releaseMs = 120;
    this.lookahead = Math.max(32, Math.round(sr * 0.003));
    this.bufSize = this.lookahead + 8;
    this.bufL = new Float32Array(this.bufSize);
    this.bufR = new Float32Array(this.bufSize);
    this.wIdx = 0;
    this.curGain = 1.0;
    this.prevL1 = 0; this.prevL2 = 0; this.prevL3 = 0;
    this.prevR1 = 0; this.prevR2 = 0; this.prevR3 = 0;
    this.relCoeff = Math.exp(-1 / ((this.releaseMs * 0.001) * sr));
    this.atkCoeff = 1 / this.lookahead;
    this.grDb = 0;
  }
  update(params) {
    if (!params) return;
    this.gainLin = dbToLin(clamp(Number(params.gain ?? 0), -12, 24));
    this.ceilingLin = dbToLin(clamp(Number(params.ceiling ?? -0.3), -6, -0.05));
    this.releaseMs = clamp(Number(params.release ?? 120), 10, 600);
    this.relCoeff = Math.exp(-1 / ((this.releaseMs * 0.001) * this.sr));
  }
  reset() { this.bufL.fill(0); this.bufR.fill(0); this.curGain = 1.0; this.grDb = 0; }
  _truePeak4x(s0, s1, s2, s3) {
    let pk = Math.max(Math.abs(s1), Math.abs(s2));
    const c0 = s1, c1 = 0.5 * (s2 - s0), c2 = s0 - 2.5 * s1 + 2.0 * s2 - 0.5 * s3, c3 = 0.5 * (s3 - s0) + 1.5 * (s1 - s2);
    for (let k = 1; k <= 3; k++) {
      const f = k * 0.25;
      const v = Math.abs(((c3 * f + c2) * f + c1) * f + c0);
      if (v > pk) pk = v;
    }
    return pk;
  }
  processSample(l, r) {
    const inL = l * this.gainLin, inR = r * this.gainLin;
    const tpL = this._truePeak4x(this.prevL3, this.prevL2, this.prevL1, inL);
    const tpR = this._truePeak4x(this.prevR3, this.prevR2, this.prevR1, inR);
    this.prevL3 = this.prevL2; this.prevL2 = this.prevL1; this.prevL1 = inL;
    this.prevR3 = this.prevR2; this.prevR2 = this.prevR1; this.prevR1 = inR;

    const peak = Math.max(tpL, tpR);
    const desired = peak > this.ceilingLin ? (this.ceilingLin / peak) : 1.0;
    if (desired < this.curGain) this.curGain += (desired - this.curGain) * Math.min(1, this.atkCoeff * 6);
    else this.curGain = this.relCoeff * this.curGain + (1 - this.relCoeff) * desired;
    if (this.curGain > 1.0) this.curGain = 1.0;

    const rIdx = (this.wIdx - this.lookahead + this.bufSize) % this.bufSize;
    const dL = this.bufL[rIdx], dR = this.bufR[rIdx];
    this.bufL[this.wIdx] = inL; this.bufR[this.wIdx] = inR;
    this.wIdx = (this.wIdx + 1) % this.bufSize;

    let outL = dL * this.curGain, outR = dR * this.curGain;
    const ceil = this.ceilingLin;
    if (outL > ceil) outL = ceil; else if (outL < -ceil) outL = -ceil;
    if (outR > ceil) outR = ceil; else if (outR < -ceil) outR = -ceil;
    this.grDb = linToDb(this.curGain);
    return [outL, outR];
  }
}

/* --------------------------------------------------------------------------
 * 9. LIZI De-Verb（二期：包络衰减对比去原曲混响）
 * -------------------------------------------------------------------------- */
class LiziDeVerbDsp {
  constructor(sr) {
    this.sr = sr;
    this.reduction = 0.55;
    this.sensitivity = 0.55;
    this.focus = 'vocal';
    this.mix = 1.0;

    this.fastEnv = 0;
    this.tailEnv = 0;
    this.gainSmooth = 1.0;
    this.grDb = 0;
    this._out = new Float32Array(2);

    this.fastAtk = Math.exp(-1 / (0.002 * sr));
    this.fastRel = Math.exp(-1 / (0.028 * sr));
    this.tailAtk = Math.exp(-1 / (0.045 * sr));
    this.tailRel = Math.exp(-1 / (0.28 * sr));

    this.lpC = calcBiquadCoeffs('lp', 280, 0, 0.707, sr);
    this.lpL = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.lpR = { x1: 0, x2: 0, y1: 0, y2: 0 };
  }
  update(params) {
    if (!params) return;
    this.reduction = clamp(Number(params.reduction ?? 55) / 100, 0, 1);
    this.sensitivity = clamp(Number(params.sensitivity ?? 55) / 100, 0, 1);
    this.focus = params.focus || 'vocal';
    this.mix = clamp(Number(params.mix ?? 100) / 100, 0, 1);
  }
  reset() {
    this.fastEnv = 0; this.tailEnv = 0; this.gainSmooth = 1.0; this.grDb = 0;
    this.lpL.x1 = this.lpL.x2 = this.lpL.y1 = this.lpL.y2 = 0;
    this.lpR.x1 = this.lpR.x2 = this.lpR.y1 = this.lpR.y2 = 0;
  }
  processSample(l, r) {
    const pk = Math.max(Math.abs(l), Math.abs(r));
    this.fastEnv = (pk > this.fastEnv ? this.fastAtk : this.fastRel) * this.fastEnv + (1 - (pk > this.fastEnv ? this.fastAtk : this.fastRel)) * pk;
    this.tailEnv = (pk > this.tailEnv ? this.tailAtk : this.tailRel) * this.tailEnv + (1 - (pk > this.tailEnv ? this.tailAtk : this.tailRel)) * pk;

    const thresh = 0.55 + this.sensitivity * 0.55;
    let targetG = 1.0;
    if (this.tailEnv > 1e-4 && this.fastEnv < this.tailEnv * thresh) {
      const tailDom = clamp((this.tailEnv * thresh - this.fastEnv) / Math.max(1e-4, this.tailEnv * thresh), 0, 1);
      targetG = 1.0 - tailDom * this.reduction * 0.88;
    }
    this.gainSmooth += (targetG - this.gainSmooth) * 0.008;
    this.grDb = linToDb(this.gainSmooth);

    let wL, wR;
    if (this.focus === 'full') {
      wL = l * this.gainSmooth;
      wR = r * this.gainSmooth;
    } else {
      const lowL = runBq(this.lpC, this.lpL, l);
      const lowR = runBq(this.lpC, this.lpR, r);
      const hiL = l - lowL;
      const hiR = r - lowR;
      wL = lowL + hiL * this.gainSmooth;
      wR = lowR + hiR * this.gainSmooth;
    }
    const wet = this.mix, dry = 1 - wet;
    const out = this._out;
    out[0] = l * dry + wL * wet;
    out[1] = r * dry + wR * wet;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * 10. LIZI Tune（二期：实时音高检测 + 调式音阶吸附变调）
 * -------------------------------------------------------------------------- */
const SCALE_INTERVALS = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

class LiziTuneDsp {
  constructor(sr) {
    this.sr = sr;
    this.keyRoot = -1; // -1 = auto from song
    this.songKeyIndex = 0;
    this.songKeyMode = 'major';
    this.scale = 'auto';
    this.retuneSpeed = 0.75;
    this.humanize = 0.25;
    this.mix = 1.0;

    // Pitch analysis ring (1024)
    this.anaSize = 1024;
    this.anaBuf = new Float32Array(this.anaSize);
    this.anaW = 0;
    this.anaTick = 0;
    this.minLag = Math.max(24, Math.floor(sr / 760));
    this.maxLag = Math.min(500, Math.floor(sr / 82));
    this._out = new Float32Array(2);

    // Dual-head granular pitch shifter buffer
    this.psSize = 4096;
    this.psBufL = new Float32Array(this.psSize);
    this.psBufR = new Float32Array(this.psSize);
    this.psW = 0;
    this.grainPhase = 0;
    this.grainLen = 1024;

    this.curRatio = 1.0;
    this.targetRatio = 1.0;
    this.detectedMidi = 0;
    this.targetMidi = 0;
    this.centsShift = 0;
  }
  update(params, songKeyIndex, songKeyMode) {
    if (typeof songKeyIndex === 'number') this.songKeyIndex = ((songKeyIndex % 12) + 12) % 12;
    if (typeof songKeyMode === 'string') this.songKeyMode = songKeyMode;
    if (!params) return;
    this.keyRoot = params.keyRoot != null ? Number(params.keyRoot) : -1;
    this.scale = params.scale || 'auto';
    this.retuneSpeed = clamp(Number(params.retuneSpeed ?? 75) / 100, 0, 1);
    this.humanize = clamp(Number(params.humanize ?? 25) / 100, 0, 1);
    this.mix = clamp(Number(params.mix ?? 100) / 100, 0, 1);
  }
  reset() {
    this.anaBuf.fill(0); this.psBufL.fill(0); this.psBufR.fill(0);
    this.curRatio = 1.0; this.targetRatio = 1.0; this.detectedMidi = 0; this.targetMidi = 0; this.centsShift = 0;
  }
  _detectPitch() {
    // Fast normalized autocorrelation on recent 768 samples
    let energy = 0;
    const base = this.anaW;
    for (let i = 0; i < 512; i++) {
      const v = this.anaBuf[(base - 512 + i + this.anaSize) & 1023];
      energy += v * v;
    }
    if (energy < 0.002) {
      this.targetRatio = 1.0;
      this.centsShift = 0;
      return;
    }
    let bestLag = 0;
    let bestCorr = 0;
    let firstPeakLag = 0;
    let firstPeakCorr = 0;
    for (let lag = this.minLag; lag <= this.maxLag; lag += 2) {
      let num = 0, e1 = 0, e2 = 0;
      for (let i = 0; i < 384; i += 2) {
        const a = this.anaBuf[(base - 1 - i + this.anaSize) & 1023];
        const b = this.anaBuf[(base - 1 - i - lag + this.anaSize) & 1023];
        num += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const norm = num / Math.max(1e-9, Math.sqrt(e1 * e2));
      if (norm > bestCorr) { bestCorr = norm; bestLag = lag; }
      // 优先锁定基频第一峰，避免纯音/谐波误落到低八度倍周期
      if (norm > 0.84) {
        if (norm > firstPeakCorr) {
          firstPeakCorr = norm;
          firstPeakLag = lag;
        }
      } else if (firstPeakLag > 0) {
        bestLag = firstPeakLag;
        bestCorr = firstPeakCorr;
        break;
      }
    }
    // Refine around bestLag +-1
    if (bestLag > this.minLag && bestCorr > 0.72) {
      let refinedLag = bestLag;
      let refinedCorr = bestCorr;
      for (let lag = bestLag - 1; lag <= bestLag + 1; lag++) {
        let num = 0, e1 = 0, e2 = 0;
        for (let i = 0; i < 384; i++) {
          const a = this.anaBuf[(base - 1 - i + this.anaSize) & 1023];
          const b = this.anaBuf[(base - 1 - i - lag + this.anaSize) & 1023];
          num += a * b; e1 += a * a; e2 += b * b;
        }
        const norm = num / Math.max(1e-9, Math.sqrt(e1 * e2));
        if (norm > refinedCorr) { refinedCorr = norm; refinedLag = lag; }
      }
      if (refinedCorr > 0.76) {
        const f0 = this.sr / refinedLag;
        const midi = 69 + 12 * Math.log2(f0 / 440);
        this.detectedMidi = midi;
        const root = this.keyRoot >= 0 ? this.keyRoot : this.songKeyIndex;
        const scName = this.scale === 'auto' ? (this.songKeyMode === 'minor' ? 'minor' : 'major') : this.scale;
        const intervals = SCALE_INTERVALS[scName] || SCALE_INTERVALS.major;
        let nearest = Math.round(midi), bestDist = 99;
        const baseOct = Math.floor(midi / 12) * 12;
        for (let oct = -1; oct <= 1; oct++) {
          for (const iv of intervals) {
            const cand = baseOct + oct * 12 + ((root + iv) % 12);
            const d = Math.abs(cand - midi);
            if (d < bestDist) { bestDist = d; nearest = cand; }
          }
        }
        this.targetMidi = nearest;
        let diffSemis = nearest - midi;
        const deadZone = this.humanize * 0.28;
        if (Math.abs(diffSemis) < deadZone) diffSemis = 0;
        else if (diffSemis > 0) diffSemis -= deadZone * 0.6;
        else diffSemis += deadZone * 0.6;
        diffSemis = clamp(diffSemis, -5, 5);
        this.centsShift = Math.round(diffSemis * 100);
        this.targetRatio = Math.pow(2, diffSemis / 12);
        return;
      }
    }
    this.targetRatio = 1.0;
    this.centsShift = 0;
  }
  _readPs(buf, delaySamp) {
    let p = this.psW - delaySamp;
    while (p < 0) p += this.psSize;
    const i0 = p & 4095;
    const i1 = (i0 + 1) & 4095;
    return buf[i0] + (buf[i1] - buf[i0]) * (p - i0);
  }
  processSample(l, r) {
    const mono = 0.5 * (l + r);
    this.anaBuf[this.anaW] = mono;
    this.anaW = (this.anaW + 1) & 1023;
    if (++this.anaTick >= 512) {
      this.anaTick = 0;
      this._detectPitch();
    }

    const slew = 0.0008 + this.retuneSpeed * this.retuneSpeed * 0.018;
    this.curRatio += (this.targetRatio - this.curRatio) * slew;

    this.psBufL[this.psW] = l;
    this.psBufR[this.psW] = r;

    const G = this.grainLen;
    const halfG = G * 0.5;
    const p1 = this.grainPhase;
    const p2 = (p1 + 0.5) % 1.0;
    // Delay spans [32 .. G+32]
    const d1 = 32 + p1 * G;
    const d2 = 32 + p2 * G;
    const w1 = 0.5 * (1 - Math.cos(TWO_PI * p1));
    const w2 = 1 - w1;

    const outL = this._readPs(this.psBufL, d1) * w1 + this._readPs(this.psBufL, d2) * w2;
    const outR = this._readPs(this.psBufR, d1) * w1 + this._readPs(this.psBufR, d2) * w2;

    this.grainPhase += (1 - this.curRatio) / G;
    while (this.grainPhase >= 1) this.grainPhase -= 1;
    while (this.grainPhase < 0) this.grainPhase += 1;
    this.psW = (this.psW + 1) & 4095;

    const wet = this.mix, dry = 1 - wet;
    const out = this._out;
    out[0] = l * dry + outL * wet;
    out[1] = r * dry + outR * wet;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * 11. LIZI Vinyl（二期：黑胶炒豆底噪 + Wow/Flutter 抖动 + Dropouts + 旧化滤波）
 * -------------------------------------------------------------------------- */
class LiziVinylDsp {
  constructor(sr) {
    this.sr = sr;
    this.crackle = 0.35;
    this.wow = 0.25;
    this.dropout = 0.15;
    this.wear = 0.35;
    this.mix = 0.8;
    this._out = new Float32Array(2);

    this.maxD = Math.ceil(sr * 0.05);
    this.bufL = new Float32Array(this.maxD);
    this.bufR = new Float32Array(this.maxD);
    this.wIdx = 0;

    this.wowPh = 0;
    this.fltPh = 0;
    this.rng = 123456789;
    this.pink = 0;
    this.crackleDecay = 0;
    this.dropGain = 1.0;
    this.dropTimer = 0;

    this.hpC = calcBiquadCoeffs('hp', 100, 0, 0.707, sr);
    this.lpC = calcBiquadCoeffs('lp', 9500, 0, 0.707, sr);
    this.hpL = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.hpR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.lpL = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.lpR = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this._recalc();
  }
  update(params) {
    if (!params) return;
    this.crackle = clamp(Number(params.crackle ?? 35) / 100, 0, 1);
    this.wow = clamp(Number(params.wow ?? 25) / 100, 0, 1);
    this.dropout = clamp(Number(params.dropout ?? 15) / 100, 0, 1);
    this.wear = clamp(Number(params.wear ?? 35) / 100, 0, 1);
    this.mix = clamp(Number(params.mix ?? 80) / 100, 0, 1);
    this._recalc();
  }
  _recalc() {
    this.hpC = calcBiquadCoeffs('hp', 30 + this.wear * 170, 0, 0.707, this.sr);
    this.lpC = calcBiquadCoeffs('lp', 18000 - this.wear * 13500, 0, 0.707, this.sr);
  }
  reset() {
    this.bufL.fill(0); this.bufR.fill(0); this.dropGain = 1.0; this.crackleDecay = 0;
    for (const s of [this.hpL, this.hpR, this.lpL, this.lpR]) s.x1 = s.x2 = s.y1 = s.y2 = 0;
  }
  _rand() {
    this.rng = (this.rng * 1664525 + 1013904223) >>> 0;
    return this.rng / 4294967296;
  }
  _readInterp(buf, delaySamp) {
    let p = this.wIdx - delaySamp;
    while (p < 0) p += this.maxD;
    const i0 = p | 0, i1 = (i0 + 1) % this.maxD;
    return buf[i0] + (buf[i1] - buf[i0]) * (p - i0);
  }
  processSample(l, r) {
    this.bufL[this.wIdx] = l; this.bufR[this.wIdx] = r;
    this.wowPh += (TWO_PI * 0.55) / this.sr; if (this.wowPh > TWO_PI) this.wowPh -= TWO_PI;
    this.fltPh += (TWO_PI * 6.2) / this.sr; if (this.fltPh > TWO_PI) this.fltPh -= TWO_PI;

    const modMs = 4.0 + this.wow * (3.2 * Math.sin(this.wowPh) + 0.65 * Math.sin(this.fltPh));
    let wL = this._readInterp(this.bufL, clamp(modMs * 0.001 * this.sr, 4, this.maxD - 4));
    let wR = this._readInterp(this.bufR, clamp(modMs * 0.001 * this.sr, 4, this.maxD - 4));
    this.wIdx = (this.wIdx + 1) % this.maxD;

    // Bandwidth wear
    if (this.wear > 0.02) {
      wL = runBq(this.lpC, this.lpL, runBq(this.hpC, this.hpL, wL));
      wR = runBq(this.lpC, this.lpR, runBq(this.hpC, this.hpR, wR));
    }

    // Tape Dropouts
    if (this.dropout > 0.02) {
      if (this.dropTimer <= 0 && this._rand() < this.dropout * 0.00018) {
        this.dropTimer = Math.round(this.sr * (0.04 + this._rand() * 0.08));
      }
      const targetD = this.dropTimer > 0 ? (1 - this.dropout * 0.65) : 1.0;
      if (this.dropTimer > 0) this.dropTimer--;
      this.dropGain += (targetD - this.dropGain) * 0.008;
      wL *= this.dropGain; wR *= this.dropGain;
    }

    // Vinyl surface noise + dust crackle
    if (this.crackle > 0.01) {
      const wn = this._rand() * 2 - 1;
      this.pink = 0.96 * this.pink + 0.04 * wn;
      if (this._rand() < 0.0008 + this.crackle * 0.0035) {
        this.crackleDecay = (this._rand() * 2 - 1) * (0.04 + this.crackle * 0.14);
      }
      this.crackleDecay *= 0.88;
      const noise = this.pink * this.crackle * 0.022 + this.crackleDecay;
      wL += noise; wR += noise * 0.92;
    }

    const wet = this.mix, dry = 1 - wet;
    const out = this._out;
    out[0] = l * dry + wL * wet;
    out[1] = r * dry + wR * wet;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * 12. LIZI Transient（二期：快慢双包络瞬态塑形）
 * -------------------------------------------------------------------------- */
class LiziTransientDsp {
  constructor(sr) {
    this.sr = sr;
    this.attack = 0.0;  // -1..+1
    this.sustain = 0.0; // -1..+1
    this.mix = 1.0;

    this.fastEnv = 0;
    this.slowEnv = 0;
    this.fastAtk = Math.exp(-1 / (0.0008 * sr));
    this.fastRel = Math.exp(-1 / (0.020 * sr));
    this.slowAtk = Math.exp(-1 / (0.024 * sr));
    this.slowRel = Math.exp(-1 / (0.190 * sr));
    this.gainSmooth = 1.0;
    this.grDb = 0;
    this._out = new Float32Array(2);
  }
  update(params) {
    if (!params) return;
    this.attack = clamp(Number(params.attack ?? 0) / 100, -1, 1);
    this.sustain = clamp(Number(params.sustain ?? 0) / 100, -1, 1);
    this.mix = clamp(Number(params.mix ?? 100) / 100, 0, 1);
  }
  reset() { this.fastEnv = 0; this.slowEnv = 0; this.gainSmooth = 1.0; this.grDb = 0; }
  processSample(l, r) {
    const pk = Math.max(Math.abs(l), Math.abs(r));
    const fc = pk > this.fastEnv ? this.fastAtk : this.fastRel;
    const sc = pk > this.slowEnv ? this.slowAtk : this.slowRel;
    this.fastEnv = fc * this.fastEnv + (1 - fc) * pk;
    this.slowEnv = sc * this.slowEnv + (1 - sc) * pk;

    const denom = Math.max(1e-4, this.slowEnv + this.fastEnv);
    const atkDiff = clamp((this.fastEnv - this.slowEnv) / denom, 0, 1);
    const susDiff = clamp((this.slowEnv - this.fastEnv) / denom, 0, 1);

    const targetG = clamp(1.0 + atkDiff * this.attack * 2.2 + susDiff * this.sustain * 1.6, 0.15, 3.2);
    this.gainSmooth += (targetG - this.gainSmooth) * 0.025;
    this.grDb = linToDb(this.gainSmooth);

    const wL = Math.tanh(l * this.gainSmooth * 0.95) / 0.95;
    const wR = Math.tanh(r * this.gainSmooth * 0.95) / 0.95;
    const wet = this.mix, dry = 1 - wet;
    const out = this._out;
    out[0] = l * dry + wL * wet;
    out[1] = r * dry + wR * wet;
    return out;
  }
}

/* --------------------------------------------------------------------------
 * K-Weighted LUFS 响度追踪器
 * -------------------------------------------------------------------------- */
class LoudnessTracker {
  constructor(sr) {
    this.hs = calcBiquadCoeffs('highshelf', 1681, 4.0, 0.707, sr);
    this.hp = calcBiquadCoeffs('hp', 38.1, 0, 0.5, sr);
    this.s1L = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.s1R = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.s2L = { x1: 0, x2: 0, y1: 0, y2: 0 }; this.s2R = { x1: 0, x2: 0, y1: 0, y2: 0 };
    this.meanSqFast = 1e-8;
    this.meanSqSlow = 1e-8;
    this.alphaFast = 1 - Math.exp(-1 / (0.4 * sr));
    this.alphaSlow = 1 - Math.exp(-1 / (1.8 * sr));
  }
  push(l, r) {
    const kL = runBq(this.hp, this.s2L, runBq(this.hs, this.s1L, l));
    const kR = runBq(this.hp, this.s2R, runBq(this.hs, this.s1R, r));
    const p = 0.5 * (kL * kL + kR * kR);
    this.meanSqFast += (p - this.meanSqFast) * this.alphaFast;
    this.meanSqSlow += (p - this.meanSqSlow) * this.alphaSlow;
  }
  lufs() { return -0.691 + 10 * Math.log10(Math.max(1e-10, this.meanSqFast)); }
  rmsSlow() { return Math.sqrt(Math.max(1e-10, this.meanSqSlow)); }
  reset() {
    this.meanSqFast = 1e-8; this.meanSqSlow = 1e-8;
    for (const s of [this.s1L, this.s1R, this.s2L, this.s2R]) s.x1 = s.x2 = s.y1 = s.y2 = 0;
  }
}

/* --------------------------------------------------------------------------
 * AudioWorkletProcessor 主处理器
 * -------------------------------------------------------------------------- */
class LiziMixSuiteProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.srcRate = 44100;
    this.totalSamples = 0;
    this.origL = null;
    this.origR = null;
    this.instL = null;
    this.instR = null;
    this.swapL = null;
    this.swapR = null;
    this.readyBlocks = null;
    this.swapBlocks = null;

    this.pos = 0;
    this.playing = false;
    this.offlineMode = false;
    this.playbackRate = 1.0;
    this.driftComp = 1.0;
    this.declick = 1.0;
    this.sepWeight = 0.0;
    this.abWeight = 0.0;

    this.active = false;
    this.compareOrig = false;
    this.autoMatch = true;
    this.fallbackMs = true;
    this.useSwapVocal = false;
    this.masterOutputGain = 1.0;

    this.songBpm = 120;
    this.songKeyIndex = 0;
    this.songKeyMode = 'major';

    this.vocalGain = 1.0;
    this.instGain = 1.0;
    this.masterGain = 1.0;
    this.vocalPan = 0.0;
    this.instPan = 0.0;
    this.masterMono = false;
    this.vocalMute = false;
    this.instMute = false;
    this.vocalSolo = false;
    this.instSolo = false;
    this.vocalSendA = 0.14;
    this.instSendA = 0.04;
    this.vocalSendB = 0.0;
    this.instSendB = 0.0;

    this.inspectedBus = 'vocal';
    this.fftRing = new Float32Array(FFT_N);
    this.fftWrite = 0;
    this.fftBins = new Float32Array(48);

    this.racks = { vocal: [], inst: [], master: [] };
    this.sendA = { id: 'send-space', type: 'space', enabled: true, dsp: new LiziSpaceDsp(sampleRate) };
    this.sendB = { id: 'send-echo', type: 'echo', enabled: true, dsp: new LiziEchoDsp(sampleRate) };
    this.dspPool = new Map();

    this.lufsOrig = new LoudnessTracker(sampleRate);
    this.lufsMix = new LoudnessTracker(sampleRate);
    this.matchGainSmooth = 1.0;
    this.peakV = [0, 0];
    this.peakI = [0, 0];
    this.peakM = [0, 0];
    this.telemetryTick = 0;
    this._rackOut = new Float32Array(2);

    this.port.onmessage = (e) => this.onMsg(e.data);
  }

  _getOrCreateDsp(slot) {
    let entry = this.dspPool.get(slot.id);
    if (!entry || entry.type !== slot.type) {
      let dsp;
      switch (slot.type) {
        case 'eq': dsp = new LiziEqDsp(sampleRate); break;
        case 'comp': dsp = new LiziCompDsp(sampleRate); break;
        case 'smooth': dsp = new LiziSmoothDsp(sampleRate); break;
        case 'color': dsp = new LiziColorDsp(sampleRate); break;
        case 'space': dsp = new LiziSpaceDsp(sampleRate); break;
        case 'echo': dsp = new LiziEchoDsp(sampleRate); break;
        case 'wide': dsp = new LiziWideDsp(sampleRate); break;
        case 'deverb': dsp = new LiziDeVerbDsp(sampleRate); break;
        case 'tune': dsp = new LiziTuneDsp(sampleRate); break;
        case 'vinyl': dsp = new LiziVinylDsp(sampleRate); break;
        case 'transient': dsp = new LiziTransientDsp(sampleRate); break;
        default: dsp = new LiziLimitDsp(sampleRate); break;
      }
      entry = { type: slot.type, dsp };
      this.dspPool.set(slot.id, entry);
    }
    if (slot.type === 'echo') entry.dsp.update(slot.params, this.songBpm);
    else if (slot.type === 'tune') entry.dsp.update(slot.params, this.songKeyIndex, this.songKeyMode);
    else entry.dsp.update(slot.params);
    return entry.dsp;
  }

  _syncRack(busKey, slots) {
    const arr = [];
    if (Array.isArray(slots)) {
      for (const s of slots) {
        if (!s || !s.id || !s.type) continue;
        arr.push({
          id: s.id,
          type: s.type,
          enabled: s.enabled !== false,
          dsp: this._getOrCreateDsp(s),
        });
      }
    }
    this.racks[busKey] = arr;
  }

  _writeCrossfadedChunk(dstL, dstR, inL, inR, flagArr, start, validLen, overlap, trimEdge) {
    const hasLeft = start > 0 && flagArr[(start + (overlap >> 1)) >> BLOCK_SHIFT] === 2;
    const hasRight = (start + validLen < this.totalSamples) && flagArr[(start + validLen - (overlap >> 1)) >> BLOCK_SHIFT] === 2;
    const writeBegin = start > 0 ? Math.min(trimEdge, overlap >> 2) : 0;
    const writeEnd = (start + validLen < this.totalSamples) ? Math.max(writeBegin, validLen - Math.min(trimEdge, overlap >> 2)) : validLen;
    const leftFadeEnd = hasLeft ? Math.min(writeEnd, overlap) : writeBegin;
    const rightFadeStart = hasRight ? Math.max(leftFadeEnd, validLen - overlap) : writeEnd;
    const leftSpan = Math.max(1, leftFadeEnd - writeBegin);
    const rightSpan = Math.max(1, writeEnd - rightFadeStart);

    for (let i = writeBegin; i < writeEnd; i++) {
      const dst = start + i;
      if (hasLeft && i < leftFadeEnd) {
        const w = 0.5 * (1 - Math.cos((Math.PI * (i - writeBegin)) / leftSpan));
        dstL[dst] = dstL[dst] * (1 - w) + inL[i] * w;
        dstR[dst] = dstR[dst] * (1 - w) + inR[i] * w;
      } else if (hasRight && i >= rightFadeStart) {
        const w = 0.5 * (1 - Math.cos((Math.PI * (i - rightFadeStart)) / rightSpan));
        dstL[dst] = inL[i] * (1 - w) + dstL[dst] * w;
        dstR[dst] = inR[i] * (1 - w) + dstR[dst] * w;
      } else {
        dstL[dst] = inL[i];
        dstR[dst] = inR[i];
      }
    }
    const bStart = (start + writeBegin) >> BLOCK_SHIFT;
    const bEnd = (start + writeEnd - 1) >> BLOCK_SHIFT;
    for (let b = bStart; b <= bEnd && b < flagArr.length; b++) flagArr[b] = 2;
  }

  onMsg(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'load') {
      this.srcRate = msg.sampleRate || 44100;
      this.totalSamples = msg.totalSamples || 0;
      this.origL = msg.origL instanceof Float32Array ? msg.origL : new Float32Array(msg.origL);
      this.origR = msg.origR instanceof Float32Array ? msg.origR : new Float32Array(msg.origR);
      this.instL = new Float32Array(this.totalSamples);
      this.instR = new Float32Array(this.totalSamples);
      this.swapL = new Float32Array(this.totalSamples);
      this.swapR = new Float32Array(this.totalSamples);
      const nBlocks = Math.ceil(this.totalSamples / BLOCK_SIZE) + 1;
      this.readyBlocks = new Uint8Array(nBlocks);
      this.swapBlocks = new Uint8Array(nBlocks);
      this.pos = clamp((msg.startTime || 0) * this.srcRate, 0, Math.max(0, this.totalSamples - 1));
      this.playing = !!msg.playing;
      this.offlineMode = !!msg.offlineMode;
      this.playbackRate = msg.rate || 1.0;
      this.sepWeight = 0.0;
      this.declick = 0.0;
      this.lufsOrig.reset(); this.lufsMix.reset();
      this.matchGainSmooth = 1.0;
      this.sendA.dsp.reset();
      this.sendB.dsp.reset();
      for (const e of this.dspPool.values()) e.dsp.reset();
      if (this.offlineMode) this.port.postMessage({ type: 'offlineReady' });
    } else if (msg.type === 'loadFullStems') {
      this.srcRate = msg.sampleRate || 44100;
      this.totalSamples = msg.totalSamples || 0;
      this.origL = msg.origL instanceof Float32Array ? msg.origL : new Float32Array(msg.origL);
      this.origR = msg.origR instanceof Float32Array ? msg.origR : new Float32Array(msg.origR);
      this.instL = msg.instL instanceof Float32Array ? msg.instL : new Float32Array(msg.instL);
      this.instR = msg.instR instanceof Float32Array ? msg.instR : new Float32Array(msg.instR);
      const nBlocks = Math.ceil(this.totalSamples / BLOCK_SIZE) + 1;
      this.readyBlocks = new Uint8Array(nBlocks);
      if (msg.allSeparated) this.readyBlocks.fill(2);
      this.swapBlocks = new Uint8Array(nBlocks);
      if (msg.swapL && msg.swapR) {
        this.swapL = msg.swapL instanceof Float32Array ? msg.swapL : new Float32Array(msg.swapL);
        this.swapR = msg.swapR instanceof Float32Array ? msg.swapR : new Float32Array(msg.swapR);
        this.swapBlocks.fill(2);
      } else {
        this.swapL = null; this.swapR = null;
      }
      this.pos = 0; this.playing = true; this.offlineMode = true;
      this.playbackRate = 1.0; this.driftComp = 1.0;
      this.sepWeight = msg.allSeparated ? 1.0 : 0.0;
      this.declick = 1.0; this.abWeight = 0.0;
      this.lufsOrig.reset(); this.lufsMix.reset();
      this.sendA.dsp.reset(); this.sendB.dsp.reset();
      for (const e of this.dspPool.values()) e.dsp.reset();
      this.port.postMessage({ type: 'offlineReady' });
    } else if (msg.type === 'chunk') {
      if (!this.instL || !this.readyBlocks) return;
      const start = msg.start | 0;
      const validLen = Math.min(msg.len | 0, this.totalSamples - start);
      if (validLen <= 0) return;
      const overlap = Math.min(msg.overlap | 0, validLen >> 1);
      const trimEdge = msg.trimEdge | 0;
      const inInstL = msg.instL instanceof Float32Array ? msg.instL : new Float32Array(msg.instL);
      const inInstR = msg.instR instanceof Float32Array ? msg.instR : new Float32Array(msg.instR);
      this._writeCrossfadedChunk(this.instL, this.instR, inInstL, inInstR, this.readyBlocks, start, validLen, overlap, trimEdge);
      if (msg.swapL && msg.swapR && this.swapL && this.swapR) {
        const inSwapL = msg.swapL instanceof Float32Array ? msg.swapL : new Float32Array(msg.swapL);
        const inSwapR = msg.swapR instanceof Float32Array ? msg.swapR : new Float32Array(msg.swapR);
        this._writeCrossfadedChunk(this.swapL, this.swapR, inSwapL, inSwapR, this.swapBlocks, start, validLen, overlap, trimEdge);
      }
    } else if (msg.type === 'swapChunk') {
      if (!this.swapL || !this.swapR || !this.swapBlocks) return;
      const start = msg.start | 0;
      const validLen = Math.min(msg.len | 0, this.totalSamples - start);
      if (validLen <= 0) return;
      const overlap = Math.min(msg.overlap | 0, validLen >> 1);
      const trimEdge = msg.trimEdge | 0;
      const inSwapL = msg.swapL instanceof Float32Array ? msg.swapL : new Float32Array(msg.swapL);
      const inSwapR = msg.swapR instanceof Float32Array ? msg.swapR : new Float32Array(msg.swapR);
      this._writeCrossfadedChunk(this.swapL, this.swapR, inSwapL, inSwapR, this.swapBlocks, start, validLen, overlap, trimEdge);
    } else if (msg.type === 'clear') {
      this.origL = this.origR = this.instL = this.instR = this.swapL = this.swapR = null;
      this.readyBlocks = this.swapBlocks = null;
      this.totalSamples = 0; this.playing = false;
    } else if (msg.type === 'sync') {
      this.playing = !!msg.playing;
      if (typeof msg.rate === 'number' && msg.rate > 0.25 && msg.rate <= 4) this.playbackRate = msg.rate;
      if (this.totalSamples > 0 && typeof msg.timeSec === 'number' && Number.isFinite(msg.timeSec)) {
        const target = clamp(msg.timeSec * this.srcRate, 0, this.totalSamples - 1);
        const err = target - this.pos;
        const absErr = Math.abs(err);
        if (msg.force || !this.playing || absErr > this.srcRate * 0.055) {
          this.pos = target; this.driftComp = 1.0;
          if (absErr > this.srcRate * 0.02) this.declick = 0.0;
        } else if (absErr > this.srcRate * 0.006) {
          this.driftComp = err > 0 ? 1.004 : 0.996;
        } else {
          this.driftComp = 1.0;
        }
      }
    } else if (msg.type === 'config') {
      if (typeof msg.active === 'boolean') this.active = msg.active;
      if (typeof msg.compareOrig === 'boolean') this.compareOrig = msg.compareOrig;
      if (typeof msg.autoMatch === 'boolean') this.autoMatch = msg.autoMatch;
      if (typeof msg.fallbackMs === 'boolean') this.fallbackMs = msg.fallbackMs;
      if (typeof msg.useSwapVocal === 'boolean') this.useSwapVocal = msg.useSwapVocal;
      if (typeof msg.masterOutputGain === 'number') this.masterOutputGain = clamp(msg.masterOutputGain, 0, 1);
      if (typeof msg.inspectedBus === 'string') this.inspectedBus = msg.inspectedBus;
      if (typeof msg.songBpm === 'number' && msg.songBpm >= 40 && msg.songBpm <= 240) this.songBpm = msg.songBpm;
      if (typeof msg.songKeyIndex === 'number') this.songKeyIndex = msg.songKeyIndex;
      if (typeof msg.songKeyMode === 'string') this.songKeyMode = msg.songKeyMode;

      if (msg.mixer) {
        const mx = msg.mixer;
        if (typeof mx.vocalGain === 'number') this.vocalGain = clamp(mx.vocalGain, 0, 2.5);
        if (typeof mx.instGain === 'number') this.instGain = clamp(mx.instGain, 0, 2.5);
        if (typeof mx.masterGain === 'number') this.masterGain = clamp(mx.masterGain, 0, 2.5);
        if (typeof mx.vocalPan === 'number') this.vocalPan = clamp(mx.vocalPan, -1, 1);
        if (typeof mx.instPan === 'number') this.instPan = clamp(mx.instPan, -1, 1);
        if (typeof mx.masterMono === 'boolean') this.masterMono = mx.masterMono;
        if (typeof mx.vocalMute === 'boolean') this.vocalMute = mx.vocalMute;
        if (typeof mx.instMute === 'boolean') this.instMute = mx.instMute;
        if (typeof mx.vocalSolo === 'boolean') this.vocalSolo = mx.vocalSolo;
        if (typeof mx.instSolo === 'boolean') this.instSolo = mx.instSolo;
        if (typeof mx.vocalSendA === 'number') this.vocalSendA = clamp(mx.vocalSendA, 0, 1);
        if (typeof mx.instSendA === 'number') this.instSendA = clamp(mx.instSendA, 0, 1);
        if (typeof mx.vocalSendB === 'number') this.vocalSendB = clamp(mx.vocalSendB, 0, 1);
        if (typeof mx.instSendB === 'number') this.instSendB = clamp(mx.instSendB, 0, 1);
      }
      if (msg.racks) {
        if (msg.racks.vocal) this._syncRack('vocal', msg.racks.vocal);
        if (msg.racks.inst) this._syncRack('inst', msg.racks.inst);
        if (msg.racks.master) this._syncRack('master', msg.racks.master);
      }
      if (msg.sendA) {
        this.sendA.enabled = msg.sendA.enabled !== false;
        this.sendA.dsp.update(msg.sendA.params);
      }
      if (msg.sendB) {
        this.sendB.enabled = msg.sendB.enabled !== false;
        this.sendB.dsp.update(msg.sendB.params, this.songBpm);
      }
    }
  }

  _runRack(rack, l, r, scMono) {
    let curL = l, curR = r;
    for (let i = 0; i < rack.length; i++) {
      const slot = rack[i];
      if (!slot.enabled) continue;
      const out = slot.dsp.processSample(curL, curR, scMono);
      curL = out[0]; curR = out[1];
    }
    const ro = this._rackOut;
    ro[0] = curL; ro[1] = curR;
    return ro;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length < 2) return true;
    const outL = out[0], outR = out[1];
    const frames = outL.length;

    if (!this.origL || !this.origR || !this.playing || this.totalSamples <= 1 || (!this.active && !this.offlineMode)) {
      outL.fill(0); outR.fill(0);
      return true;
    }

    const maxIdx = this.totalSamples - 1;
    const step = this.offlineMode ? 1.0 : ((this.srcRate / sampleRate) * this.playbackRate * this.driftComp);
    const dcStep = 1 / 320;
    const swAlpha = 0.0025;
    const abAlpha = 0.006;

    const anySolo = this.vocalSolo || this.instSolo;
    const vGain = (!this.vocalMute && (!anySolo || this.vocalSolo)) ? this.vocalGain : 0;
    const iGain = (!this.instMute && (!anySolo || this.instSolo)) ? this.instGain : 0;
    const vPanL = this.vocalPan > 0 ? Math.cos(this.vocalPan * Math.PI * 0.5) : 1.0;
    const vPanR = this.vocalPan < 0 ? Math.cos(-this.vocalPan * Math.PI * 0.5) : 1.0;
    const iPanL = this.instPan > 0 ? Math.cos(this.instPan * Math.PI * 0.5) : 1.0;
    const iPanR = this.instPan < 0 ? Math.cos(-this.instPan * Math.PI * 0.5) : 1.0;
    const mGain = this.masterGain;
    const mMono = this.masterMono && !this.offlineMode;
    const outMaster = this.offlineMode ? 1.0 : this.masterOutputGain;

    let pos = this.pos, dc = this.declick, sepW = this.sepWeight, abW = this.abWeight;
    const origL = this.origL, origR = this.origR, instL = this.instL, instR = this.instR;
    const swapL = this.swapL, swapR = this.swapR;
    const ready = this.readyBlocks, swReady = this.swapBlocks;
    const vRack = this.racks.vocal, iRack = this.racks.inst, mRack = this.racks.master;
    const cmpOrig = this.compareOrig && !this.offlineMode;

    for (let i = 0; i < frames; i++) {
      if (pos >= maxIdx) { outL[i] = 0; outR[i] = 0; continue; }

      const oL = this.offlineMode ? origL[pos | 0] : hermite(origL, pos, maxIdx);
      const oR = this.offlineMode ? origR[pos | 0] : hermite(origR, pos, maxIdx);
      const blk = (pos | 0) >> BLOCK_SHIFT;
      const isSep = ready && blk < ready.length && ready[blk] === 2;
      sepW += ((isSep ? 1 : 0) - sepW) * (this.offlineMode ? 0.05 : swAlpha);

      let iL, iR, vL, vR;
      if (sepW > 0.0005 && instL && instR) {
        const aiL = this.offlineMode ? instL[pos | 0] : hermite(instL, pos, maxIdx);
        const aiR = this.offlineMode ? instR[pos | 0] : hermite(instR, pos, maxIdx);
        let avL = oL - aiL, avR = oR - aiR;
        if (this.useSwapVocal && swapL && swapR && swReady && blk < swReady.length && swReady[blk] === 2) {
          avL = this.offlineMode ? swapL[pos | 0] : hermite(swapL, pos, maxIdx);
          avR = this.offlineMode ? swapR[pos | 0] : hermite(swapR, pos, maxIdx);
        }
        if (sepW >= 0.9995) {
          iL = aiL; iR = aiR; vL = avL; vR = avR;
        } else {
          const mid = 0.5 * (oL + oR), side = 0.5 * (oL - oR);
          const msInstL = side * 0.92 + mid * 0.35, msInstR = -side * 0.92 + mid * 0.35;
          iL = msInstL + (aiL - msInstL) * sepW;
          iR = msInstR + (aiR - msInstR) * sepW;
          vL = (oL - msInstL) + (avL - (oL - msInstL)) * sepW;
          vR = (oR - msInstR) + (avR - (oR - msInstR)) * sepW;
        }
      } else if (this.fallbackMs) {
        const mid = 0.5 * (oL + oR), side = 0.5 * (oL - oR);
        iL = side * 0.92 + mid * 0.35; iR = -side * 0.92 + mid * 0.35;
        vL = oL - iL; vR = oR - iR;
      } else {
        iL = oL * 0.5; iR = oR * 0.5; vL = oL * 0.5; vR = oR * 0.5;
      }

      const vProc = this._runRack(vRack, vL, vR, 0);
      const vpL = vProc[0] * vGain * vPanL, vpR = vProc[1] * vGain * vPanR;
      const scMono = 0.5 * (vpL + vpR);

      const iProc = this._runRack(iRack, iL, iR, scMono);
      const ipL = iProc[0] * iGain * iPanL, ipR = iProc[1] * iGain * iPanR;

      let saL = 0, saR = 0;
      if (this.sendA.enabled) {
        const sa = this.sendA.dsp.processSample(vpL * this.vocalSendA + ipL * this.instSendA, vpR * this.vocalSendA + ipR * this.instSendA, scMono, true);
        saL = sa[0]; saR = sa[1];
      }
      let sbL = 0, sbR = 0;
      if (this.sendB.enabled) {
        const sb = this.sendB.dsp.processSample(vpL * this.vocalSendB + ipL * this.instSendB, vpR * this.vocalSendB + ipR * this.instSendB, scMono, true);
        sbL = sb[0]; sbR = sb[1];
      }

      const sumL = (vpL + ipL + saL + sbL) * mGain;
      const sumR = (vpR + ipR + saR + sbR) * mGain;
      const mProc = this._runRack(mRack, sumL, sumR, scMono);
      const mixL = mProc[0], mixR = mProc[1];

      this.lufsOrig.push(oL, oR);
      this.lufsMix.push(mixL, mixR);
      const targetMatch = this.autoMatch ? clamp(this.lufsMix.rmsSlow() / Math.max(1e-5, this.lufsOrig.rmsSlow()), 0.35, 2.8) : 1.0;
      this.matchGainSmooth += (targetMatch - this.matchGainSmooth) * 0.002;
      abW += ((cmpOrig ? 1 : 0) - abW) * abAlpha;

      let finL = mixL + (oL * this.matchGainSmooth - mixL) * abW;
      let finR = mixR + (oR * this.matchGainSmooth - mixR) * abW;
      if (mMono) {
        const mm = 0.5 * (finL + finR);
        finL = mm; finR = mm;
      }

      if (dc < 1) { dc += dcStep; if (dc > 1) dc = 1; }
      outL[i] = finL * outMaster * dc;
      outR[i] = finR * outMaster * dc;

      if (!this.offlineMode) {
        const avL = Math.abs(vpL), avR = Math.abs(vpR);
        const aiL = Math.abs(ipL), aiR = Math.abs(ipR);
        const amL = Math.abs(finL), amR = Math.abs(finR);
        if (avL > this.peakV[0]) this.peakV[0] = avL; if (avR > this.peakV[1]) this.peakV[1] = avR;
        if (aiL > this.peakI[0]) this.peakI[0] = aiL; if (aiR > this.peakI[1]) this.peakI[1] = aiR;
        if (amL > this.peakM[0]) this.peakM[0] = amL; if (amR > this.peakM[1]) this.peakM[1] = amR;

        const specSample = this.inspectedBus === 'vocal' ? 0.5 * (vpL + vpR)
          : (this.inspectedBus === 'inst' ? 0.5 * (ipL + ipR) : 0.5 * (mixL + mixR));
        this.fftRing[this.fftWrite] = specSample;
        this.fftWrite = (this.fftWrite + 1) & (FFT_N - 1);
      }
      pos += step;
    }

    this.pos = pos; this.declick = dc; this.sepWeight = sepW; this.abWeight = abW;

    if (!this.offlineMode) {
      this.telemetryTick += frames;
      if (this.telemetryTick >= 1600) {
        this.telemetryTick = 0;
        computeSpectrumBins(this.fftRing, this.fftWrite, sampleRate, this.fftBins);
        const grMap = {};
        const compInMap = {};
        const tuneMap = {};
        for (const [id, entry] of this.dspPool.entries()) {
          if (entry.type === 'comp' || entry.type === 'limit' || entry.type === 'smooth' || entry.type === 'deverb' || entry.type === 'transient') {
            grMap[id] = Math.round((entry.dsp.grDb || 0) * 10) / 10;
            if (entry.type === 'comp') compInMap[id] = Math.round((entry.dsp.inDb ?? -60) * 10) / 10;
          } else if (entry.type === 'tune') {
            tuneMap[id] = {
              detectedMidi: Math.round((entry.dsp.detectedMidi || 0) * 10) / 10,
              targetMidi: entry.dsp.targetMidi || 0,
              centsShift: entry.dsp.centsShift || 0,
            };
          }
        }
        this.port.postMessage({
          type: 'telemetry',
          peakV: [this.peakV[0], this.peakV[1]],
          peakI: [this.peakI[0], this.peakI[1]],
          peakM: [this.peakM[0], this.peakM[1]],
          lufsMix: Math.round(this.lufsMix.lufs() * 10) / 10,
          lufsOrig: Math.round(this.lufsOrig.lufs() * 10) / 10,
          matchDb: Math.round(linToDb(this.matchGainSmooth) * 10) / 10,
          grMap,
          compInMap,
          tuneMap,
          spectrum: Array.from(this.fftBins),
        });
        this.peakV[0] *= 0.65; this.peakV[1] *= 0.65;
        this.peakI[0] *= 0.65; this.peakI[1] *= 0.65;
        this.peakM[0] *= 0.65; this.peakM[1] *= 0.65;
      }
    }
    return true;
  }
}

registerProcessor('lizi-mixsuite-processor', LiziMixSuiteProcessor);
