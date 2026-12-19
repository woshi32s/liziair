/* ==========================================================================
   public/pitch-worklet.js —— 实时双声道相位锁定移调器（4-Head Hann OLA）
   --------------------------------------------------------------------------
   特点：
     - 4 读头 75% 重叠 Hann 窗（Σw ≡ 2.0，归一化 *0.5 振幅完全平坦、无颤音）
     - L / R 严格共享同一读头相位，保持立体声像与人声居中不发虚
     - 参数平滑插值（拖动半音滑块零爆音）+ 开关平滑交叉淡化防咔哒声
     - 零 GC 分配（热循环不创建临时对象或数组）
   ========================================================================== */
const RING_SIZE = 8192;
const RING_MASK = RING_SIZE - 1;
const GRAIN_LEN = 2048; // ~46.4ms @ 44.1kHz，兼顾人声与乐器瞬态平滑度
const TWO_PI = Math.PI * 2;

class LiziPitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufL = new Float32Array(RING_SIZE);
    this.bufR = new Float32Array(RING_SIZE);
    this.wIdx = 0;
    this.phase = 0;

    this.targetRatio = 1.0;
    this.curRatio = 1.0;
    this.targetWet = 0.0;
    this.curWet = 0.0;

    this.port.onmessage = (e) => {
      const m = e && e.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'set') {
        const semi = Math.max(-12, Math.min(12, Number(m.semitones) || 0));
        this.targetRatio = Math.pow(2, semi / 12);
        this.targetWet = Math.abs(semi) > 0.001 ? 1.0 : 0.0;
      } else if (m.type === 'reset') {
        this.bufL.fill(0);
        this.bufR.fill(0);
        this.phase = 0;
        this.curRatio = this.targetRatio;
      }
    };
  }

  _read(buf, delay) {
    let p = this.wIdx - delay;
    if (p < 0) p += RING_SIZE;
    const i0 = p & RING_MASK;
    const i1 = (i0 + 1) & RING_MASK;
    const frac = p - Math.floor(p);
    return buf[i0] + (buf[i1] - buf[i0]) * frac;
  }

  process(inputs, outputs) {
    const inp = inputs[0];
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    const frames = outL.length;

    if (!inp || inp.length === 0 || !inp[0]) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }
    const inL = inp[0];
    const inR = inp.length > 1 && inp[1] ? inp[1] : inL;

    const bufL = this.bufL;
    const bufR = this.bufR;
    let wIdx = this.wIdx;
    let ph = this.phase;
    let ratio = this.curRatio;
    const tRatio = this.targetRatio;
    let wet = this.curWet;
    const tWet = this.targetWet;

    for (let i = 0; i < frames; i++) {
      const xL = inL[i];
      const xR = inR[i];
      bufL[wIdx] = xL;
      bufR[wIdx] = xR;

      ratio += (tRatio - ratio) * 0.0025;
      wet += (tWet - wet) * 0.003;

      if (wet < 0.0005 && tWet === 0) {
        outL[i] = xL;
        if (outR) outR[i] = xR;
      } else {
        // 4 个均匀错开 0.25 周期的 Hann 窗读头
        const p0 = ph;
        let p1 = ph + 0.25; if (p1 >= 1) p1 -= 1;
        let p2 = ph + 0.50; if (p2 >= 1) p2 -= 1;
        let p3 = ph + 0.75; if (p3 >= 1) p3 -= 1;

        const w0 = 0.5 * (1 - Math.cos(TWO_PI * p0));
        const w1 = 0.5 * (1 - Math.cos(TWO_PI * p1));
        const w2 = 0.5 * (1 - Math.cos(TWO_PI * p2));
        const w3 = 0.5 * (1 - Math.cos(TWO_PI * p3));

        const d0 = 32 + p0 * GRAIN_LEN;
        const d1 = 32 + p1 * GRAIN_LEN;
        const d2 = 32 + p2 * GRAIN_LEN;
        const d3 = 32 + p3 * GRAIN_LEN;

        let pA = wIdx - d0; if (pA < 0) pA += RING_SIZE;
        let pB = wIdx - d1; if (pB < 0) pB += RING_SIZE;
        let pC = wIdx - d2; if (pC < 0) pC += RING_SIZE;
        let pD = wIdx - d3; if (pD < 0) pD += RING_SIZE;

        const iA0 = pA | 0, iA1 = (iA0 + 1) & RING_MASK, fA = pA - iA0;
        const iB0 = pB | 0, iB1 = (iB0 + 1) & RING_MASK, fB = pB - iB0;
        const iC0 = pC | 0, iC1 = (iC0 + 1) & RING_MASK, fC = pC - iC0;
        const iD0 = pD | 0, iD1 = (iD0 + 1) & RING_MASK, fD = pD - iD0;

        const sL = (
          (bufL[iA0] + (bufL[iA1] - bufL[iA0]) * fA) * w0 +
          (bufL[iB0] + (bufL[iB1] - bufL[iB0]) * fB) * w1 +
          (bufL[iC0] + (bufL[iC1] - bufL[iC0]) * fC) * w2 +
          (bufL[iD0] + (bufL[iD1] - bufL[iD0]) * fD) * w3
        ) * 0.5;

        const dry = 1 - wet;
        outL[i] = xL * dry + sL * wet;

        if (outR) {
          const sR = (
            (bufR[iA0] + (bufR[iA1] - bufR[iA0]) * fA) * w0 +
            (bufR[iB0] + (bufR[iB1] - bufR[iB0]) * fB) * w1 +
            (bufR[iC0] + (bufR[iC1] - bufR[iC0]) * fC) * w2 +
            (bufR[iD0] + (bufR[iD1] - bufR[iD0]) * fD) * w3
          ) * 0.5;
          outR[i] = xR * dry + sR * wet;
        }
      }

      ph += (1 - ratio) / GRAIN_LEN;
      if (ph >= 1) ph -= Math.floor(ph);
      else if (ph < 0) ph -= Math.floor(ph);

      wIdx = (wIdx + 1) & RING_MASK;
    }

    this.wIdx = wIdx;
    this.phase = ph;
    this.curRatio = ratio;
    this.curWet = wet;
    return true;
  }
}

registerProcessor('lizi-pitch-processor', LiziPitchProcessor);
