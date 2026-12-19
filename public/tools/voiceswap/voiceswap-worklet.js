/* ==========================================================================
   public/tools/voiceswap/voiceswap-worklet.js —— AI 换声零相位漂移双轨混音器
   --------------------------------------------------------------------------
   与 Player.audio 时钟严格锁定（Hermite 插值 + 0.4% 微调锁相）：
     - readyBlocks[b] === 2（换声就绪区段）：
         out = instGain * inst + vocalGain * swapVocal
     - readyBlocks[b] < 2 或 compareOrig === true：
         out = orig（平滑 24ms 交叉淡入淡出，全程零爆音）
   ========================================================================== */
'use strict';

const BLOCK_SHIFT = 10; // 1024 samples per block
const BLOCK_SIZE = 1 << BLOCK_SHIFT;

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

class LiziVoiceSwapProcessor extends AudioWorkletProcessor {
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
    this.readyBlocks = null; // Uint8Array: 0=orig, 2=swapped ready

    this.pos = 0;
    this.playing = false;
    this.playbackRate = 1.0;
    this.driftComp = 1.0;

    this.compareOrig = false;
    this.targetVocalGain = 1.0;
    this.curVocalGain = 1.0;
    this.targetInstGain = 1.0;
    this.curInstGain = 1.0;
    this.targetMaster = 0.0;
    this.curMaster = 0.0;
    this.swapWeight = 0.0;
    this.declick = 1.0;

    this.statusTick = 0;
    this.lastSwapActive = false;

    this.port.onmessage = (e) => this.onMsg(e.data);
  }

  onMsg(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'load' || msg.type === 'clear' || msg.type === 'resetSwap' ||
        (msg.type === 'sync' && (msg.force || !msg.playing))) {
      this.lastSwapActive = false;
      this.statusTick = 10000;
    }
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
      this.pos = Math.max(0, Math.min(this.totalSamples - 1, (msg.startTime || 0) * this.srcRate));
      this.playing = !!msg.playing;
      this.playbackRate = msg.rate || 1.0;
      this.swapWeight = 0.0;
      this.declick = 0.0;
    } else if (msg.type === 'resetSwap') {
      if (this.readyBlocks) this.readyBlocks.fill(0);
      if (this.swapL) this.swapL.fill(0);
      if (this.swapR) this.swapR.fill(0);
      this.swapWeight = 0.0;
    } else if (msg.type === 'clear') {
      this.origL = null; this.origR = null;
      this.instL = null; this.instR = null;
      this.swapL = null; this.swapR = null;
      this.readyBlocks = null;
      this.totalSamples = 0;
      this.playing = false;
      this.swapWeight = 0.0;
    } else if (msg.type === 'chunk') {
      if (!this.instL || !this.swapL || !this.readyBlocks) return;
      const start = msg.start | 0;
      const validLen = Math.min(msg.len | 0, this.totalSamples - start);
      if (validLen <= 0) return;

      const inInstL = msg.instL instanceof Float32Array ? msg.instL : new Float32Array(msg.instL);
      const inInstR = msg.instR instanceof Float32Array ? msg.instR : new Float32Array(msg.instR);
      const inSwapL = msg.swapL instanceof Float32Array ? msg.swapL : new Float32Array(msg.swapL);
      const inSwapR = msg.swapR instanceof Float32Array ? msg.swapR : new Float32Array(msg.swapR);

      const overlap = Math.min(msg.overlap | 0, validLen >> 1);
      const trimEdge = msg.trimEdge | 0;
      const hasLeft = start > 0 && this.readyBlocks[(start + (overlap >> 1)) >> BLOCK_SHIFT] === 2;
      const hasRight = (start + validLen < this.totalSamples)
        && this.readyBlocks[(start + validLen - (overlap >> 1)) >> BLOCK_SHIFT] === 2;

      const writeBegin = start > 0 ? Math.min(trimEdge, overlap >> 2) : 0;
      const writeEnd = (start + validLen < this.totalSamples)
        ? Math.max(writeBegin, validLen - Math.min(trimEdge, overlap >> 2))
        : validLen;

      const leftFadeEnd = hasLeft ? Math.min(writeEnd, overlap) : writeBegin;
      const rightFadeStart = hasRight ? Math.max(leftFadeEnd, validLen - overlap) : writeEnd;
      const leftSpan = Math.max(1, leftFadeEnd - writeBegin);
      const rightSpan = Math.max(1, writeEnd - rightFadeStart);

      for (let i = writeBegin; i < writeEnd; i++) {
        const dst = start + i;
        if (hasLeft && i < leftFadeEnd) {
          const w = 0.5 * (1 - Math.cos((Math.PI * (i - writeBegin)) / leftSpan));
          this.instL[dst] = this.instL[dst] * (1 - w) + inInstL[i] * w;
          this.instR[dst] = this.instR[dst] * (1 - w) + inInstR[i] * w;
          this.swapL[dst] = this.swapL[dst] * (1 - w) + inSwapL[i] * w;
          this.swapR[dst] = this.swapR[dst] * (1 - w) + inSwapR[i] * w;
        } else if (hasRight && i >= rightFadeStart) {
          const w = 0.5 * (1 - Math.cos((Math.PI * (i - rightFadeStart)) / rightSpan));
          this.instL[dst] = inInstL[i] * (1 - w) + this.instL[dst] * w;
          this.instR[dst] = inInstR[i] * (1 - w) + this.instR[dst] * w;
          this.swapL[dst] = inSwapL[i] * (1 - w) + this.swapL[dst] * w;
          this.swapR[dst] = inSwapR[i] * (1 - w) + this.swapR[dst] * w;
        } else {
          this.instL[dst] = inInstL[i];
          this.instR[dst] = inInstR[i];
          this.swapL[dst] = inSwapL[i];
          this.swapR[dst] = inSwapR[i];
        }
      }

      const bStart = (start + writeBegin) >> BLOCK_SHIFT;
      const bEnd = (start + writeEnd - 1) >> BLOCK_SHIFT;
      for (let b = bStart; b <= bEnd && b < this.readyBlocks.length; b++) {
        this.readyBlocks[b] = 2;
      }
    } else if (msg.type === 'sync') {
      this.playing = !!msg.playing;
      if (typeof msg.rate === 'number' && msg.rate > 0.25 && msg.rate <= 4) {
        this.playbackRate = msg.rate;
      }
      if (this.totalSamples > 0 && typeof msg.timeSec === 'number' && Number.isFinite(msg.timeSec)) {
        const target = Math.max(0, Math.min(this.totalSamples - 1, msg.timeSec * this.srcRate));
        const err = target - this.pos;
        const absErr = Math.abs(err);
        if (msg.force || !this.playing || absErr > this.srcRate * 0.055) {
          this.pos = target;
          this.driftComp = 1.0;
          if (absErr > this.srcRate * 0.02) this.declick = 0.0;
        } else if (absErr > this.srcRate * 0.006) {
          this.driftComp = err > 0 ? 1.004 : 0.996;
        } else {
          this.driftComp = 1.0;
        }
      }
    } else if (msg.type === 'params') {
      if (typeof msg.compareOrig === 'boolean') this.compareOrig = msg.compareOrig;
      if (typeof msg.vocalGain === 'number') this.targetVocalGain = Math.max(0, Math.min(1.8, msg.vocalGain));
      if (typeof msg.instGain === 'number') this.targetInstGain = Math.max(0, Math.min(1.5, msg.instGain));
      if (typeof msg.masterGain === 'number') this.targetMaster = Math.max(0, Math.min(1, msg.masterGain));
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length < 2) return true;
    const outL = out[0];
    const outR = out[1];
    const frames = outL.length;

    if (!this.origL || !this.origR || !this.playing || this.totalSamples <= 1) {
      outL.fill(0);
      outR.fill(0);
      this.curMaster += (this.targetMaster - this.curMaster) * 0.1;
      return true;
    }

    const maxIdx = this.totalSamples - 1;
    const step = (this.srcRate / sampleRate) * this.playbackRate * this.driftComp;
    const alpha = 0.0025;
    const swAlpha = 0.0012;
    const dcStep = 1 / 320;

    let pos = this.pos;
    let curV = this.curVocalGain;
    let curI = this.curInstGain;
    let curM = this.curMaster;
    let swW = this.swapWeight;
    let dc = this.declick;
    const tgtV = this.targetVocalGain;
    const tgtI = this.targetInstGain;
    const tgtM = this.targetMaster;
    const cmp = this.compareOrig;
    const origL = this.origL;
    const origR = this.origR;
    const instL = this.instL;
    const instR = this.instR;
    const swapL = this.swapL;
    const swapR = this.swapR;
    const ready = this.readyBlocks;

    let anySwap = false;
    for (let i = 0; i < frames; i++) {
      if (pos >= maxIdx) {
        outL[i] = 0;
        outR[i] = 0;
        continue;
      }
      const oL = hermite(origL, pos, maxIdx);
      const oR = hermite(origR, pos, maxIdx);
      const blk = (pos | 0) >> BLOCK_SHIFT;
      const isReady = !cmp && ready && blk < ready.length && ready[blk] === 2;
      if (isReady) anySwap = true;

      curV += (tgtV - curV) * alpha;
      curI += (tgtI - curI) * alpha;
      curM += (tgtM - curM) * alpha;
      swW += ((isReady ? 1 : 0) - swW) * swAlpha;
      if (dc < 1) {
        dc += dcStep;
        if (dc > 1) dc = 1;
      }

      let sL = oL;
      let sR = oR;
      if (swW > 0.0005 && instL && swapL) {
        const iL = hermite(instL, pos, maxIdx);
        const iR = hermite(instR, pos, maxIdx);
        const vL = hermite(swapL, pos, maxIdx);
        const vR = hermite(swapR, pos, maxIdx);
        let mL = iL * curI + vL * curV;
        let mR = iR * curI + vR * curV;
        // 柔和软限幅防混音削波
        if (mL > 0.98) mL = 0.98 + Math.tanh((mL - 0.98) * 2) * 0.02;
        else if (mL < -0.98) mL = -0.98 + Math.tanh((mL + 0.98) * 2) * 0.02;
        if (mR > 0.98) mR = 0.98 + Math.tanh((mR - 0.98) * 2) * 0.02;
        else if (mR < -0.98) mR = -0.98 + Math.tanh((mR + 0.98) * 2) * 0.02;
        sL = oL + (mL - oL) * swW;
        sR = oR + (mR - oR) * swW;
      }

      const g = curM * dc;
      outL[i] = sL * g;
      outR[i] = sR * g;
      pos += step;
    }

    this.pos = pos;
    this.curVocalGain = curV;
    this.curInstGain = curI;
    this.curMaster = curM;
    this.swapWeight = swW;
    this.declick = dc;

    this.statusTick += frames;
    if (this.statusTick >= 10000) {
      this.statusTick = 0;
      if (anySwap !== this.lastSwapActive) {
        this.lastSwapActive = anySwap;
        this.port.postMessage({ type: 'swapActive', active: anySwap });
      }
    }
    return true;
  }
}

registerProcessor('lizi-voiceswap-processor', LiziVoiceSwapProcessor);
