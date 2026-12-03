/* ==========================================================================
   public/tools/sing/sing-worklet.js —— 实时双轨人声跟唱 AudioWorklet 处理器
   --------------------------------------------------------------------------
   核心公式（零相位漂移 / 零梳状滤波）：
     AI 已就绪区段：out = inst + vocalLevel * (orig - inst)
       · vocalLevel = 0.0 → 纯伴奏
       · vocalLevel = 0.25 → 原唱垫音领唱（Apple Music Sing 手感）
       · vocalLevel = 1.0 → 100% 还原原曲
     GPU 尚未算到的区段（如刚跳转进度条的前 ~300ms）：
       · 零延迟带保留 Mid-Side 消人声顶上（保留 <160Hz 低频底鼓/贝斯）
       · GPU 分块一返回，40ms 平滑交叉淡入 AI 高清伴奏，全程零爆音
   ========================================================================== */
'use strict';

const BLOCK_SHIFT = 10; // 1024 samples per readiness block
const BLOCK_SIZE = 1 << BLOCK_SHIFT;
const TWO_PI = Math.PI * 2;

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

class LiziSingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.srcRate = 44100;
    this.totalSamples = 0;
    this.origL = null;
    this.origR = null;
    this.instL = null;
    this.instR = null;
    this.readyBlocks = null; // Uint8Array

    this.pos = 0;            // 当前采样位置（44100Hz 域浮点索引）
    this.playing = false;
    this.playbackRate = 1.0;
    this.driftComp = 1.0;

    this.targetVocal = 0.25;
    this.curVocal = 0.25;
    this.targetMaster = 0.0;
    this.curMaster = 0.0;
    this.aiWeight = 0.0;
    this.declick = 1.0;

    /* 160Hz 一阶低通状态（Mid-Side 兜底时保留底鼓与低音） */
    this.lowMidState = 0.0;
    const fc = 160;
    this.lpfAlpha = 1 - Math.exp((-TWO_PI * fc) / sampleRate);

    /* 每 ~250ms 回报一次是否命中 AI 区段（供 UI 显示实时灯） */
    this.statusTick = 0;
    this.lastAiActive = false;

    this.port.onmessage = (e) => this.onMsg(e.data);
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
      const nBlocks = Math.ceil(this.totalSamples / BLOCK_SIZE) + 1;
      this.readyBlocks = new Uint8Array(nBlocks);
      this.pos = Math.max(0, Math.min(this.totalSamples - 1, (msg.startTime || 0) * this.srcRate));
      this.playing = !!msg.playing;
      this.playbackRate = msg.rate || 1.0;
      this.aiWeight = 0.0;
      this.lowMidState = 0.0;
      this.declick = 0.0;
    } else if (msg.type === 'clear') {
      this.origL = null;
      this.origR = null;
      this.instL = null;
      this.instR = null;
      this.readyBlocks = null;
      this.totalSamples = 0;
      this.playing = false;
      this.aiWeight = 0.0;
    } else if (msg.type === 'chunk') {
      if (!this.instL || !this.readyBlocks) return;
      const start = msg.start | 0;
      const validLen = Math.min(msg.len | 0, this.totalSamples - start);
      if (validLen <= 0) return;
      const inL = msg.instL instanceof Float32Array ? msg.instL : new Float32Array(msg.instL);
      const inR = msg.instR instanceof Float32Array ? msg.instR : new Float32Array(msg.instR);
      const overlap = Math.min(msg.overlap | 0, validLen >> 1);
      const trimEdge = msg.trimEdge | 0; // 避开 STFT 边界少量样本
      const hasLeftNeighbor = start > 0 && this.readyBlocks[(start + (overlap >> 1)) >> BLOCK_SHIFT] === 1;
      const hasRightNeighbor = (start + validLen < this.totalSamples)
        && this.readyBlocks[(start + validLen - (overlap >> 1)) >> BLOCK_SHIFT] === 1;

      const writeBegin = start > 0 ? Math.min(trimEdge, overlap >> 2) : 0;
      const writeEnd = (start + validLen < this.totalSamples)
        ? Math.max(writeBegin, validLen - Math.min(trimEdge, overlap >> 2))
        : validLen;

      const leftFadeEnd = hasLeftNeighbor ? Math.min(writeEnd, overlap) : writeBegin;
      const rightFadeStart = hasRightNeighbor ? Math.max(leftFadeEnd, validLen - overlap) : writeEnd;

      const leftFadeSpan = Math.max(1, leftFadeEnd - writeBegin);
      const rightFadeSpan = Math.max(1, writeEnd - rightFadeStart);

      for (let i = writeBegin; i < writeEnd; i++) {
        const dst = start + i;
        if (hasLeftNeighbor && i < leftFadeEnd) {
          const w = 0.5 * (1 - Math.cos(Math.PI * (i - writeBegin) / leftFadeSpan));
          this.instL[dst] = this.instL[dst] * (1 - w) + inL[i] * w;
          this.instR[dst] = this.instR[dst] * (1 - w) + inR[i] * w;
        } else if (hasRightNeighbor && i >= rightFadeStart) {
          const w = 0.5 * (1 - Math.cos(Math.PI * (i - rightFadeStart) / rightFadeSpan));
          this.instL[dst] = inL[i] * (1 - w) + this.instL[dst] * w;
          this.instR[dst] = inR[i] * (1 - w) + this.instR[dst] * w;
        } else {
          this.instL[dst] = inL[i];
          this.instR[dst] = inR[i];
        }
      }

      const bStart = (start + writeBegin) >> BLOCK_SHIFT;
      const bEnd = (start + writeEnd - 1) >> BLOCK_SHIFT;
      for (let b = bStart; b <= bEnd && b < this.readyBlocks.length; b++) {
        this.readyBlocks[b] = 1;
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
          /* 柔和微调速率 0.4%，无听感音高变化即可在 1 秒内把时钟完全锁死 */
          this.driftComp = err > 0 ? 1.004 : 0.996;
        } else {
          this.driftComp = 1.0;
        }
      }
    } else if (msg.type === 'params') {
      if (typeof msg.vocalLevel === 'number') {
        this.targetVocal = Math.max(0, Math.min(1, msg.vocalLevel));
      }
      if (typeof msg.masterGain === 'number') {
        this.targetMaster = Math.max(0, Math.min(1, msg.masterGain));
      }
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
    const vAlpha = 0.0025;     // ~8ms 平滑人声滑块
    const mAlpha = 0.0025;     // ~8ms 平滑总增益/淡入淡出
    const aiAlpha = 0.0008;    // ~26ms 平滑 Mid-Side ↔ AI 切换
    const dcStep = 1 / 320;    // ~6.7ms 跳转消爆音斜坡
    const lpfA = this.lpfAlpha;

    let pos = this.pos;
    let curV = this.curVocal;
    let curM = this.curMaster;
    let aiW = this.aiWeight;
    let dc = this.declick;
    let lowMid = this.lowMidState;
    const tgtV = this.targetVocal;
    const tgtM = this.targetMaster;
    const origL = this.origL;
    const origR = this.origR;
    const instL = this.instL;
    const instR = this.instR;
    const ready = this.readyBlocks;

    let anyAi = false;

    for (let i = 0; i < frames; i++) {
      if (pos >= maxIdx) {
        outL[i] = 0;
        outR[i] = 0;
        continue;
      }
      const oL = hermite(origL, pos, maxIdx);
      const oR = hermite(origR, pos, maxIdx);

      const blk = (pos | 0) >> BLOCK_SHIFT;
      const isReady = ready && blk < ready.length && ready[blk] === 1;
      if (isReady) anyAi = true;

      curV += (tgtV - curV) * vAlpha;
      curM += (tgtM - curM) * mAlpha;
      aiW += ((isReady ? 1 : 0) - aiW) * aiAlpha;
      if (dc < 1) {
        dc += dcStep;
        if (dc > 1) dc = 1;
      }

      /* 兜底：保留 160Hz 以下单声道低频（底鼓/贝斯），只削减中央人声频段 */
      const mid = 0.5 * (oL + oR);
      lowMid += (mid - lowMid) * lpfA;
      const centerVocal = mid - lowMid;
      const cut = (1 - curV) * 0.86;
      const msL = oL - cut * centerVocal;
      const msR = oR - cut * centerVocal;

      let sL = msL;
      let sR = msR;
      if (aiW > 0.0005 && instL && instR) {
        const iL = hermite(instL, pos, maxIdx);
        const iR = hermite(instR, pos, maxIdx);
        const aiL = iL + curV * (oL - iL);
        const aiR = iR + curV * (oR - iR);
        sL = msL + (aiL - msL) * aiW;
        sR = msR + (aiR - msR) * aiW;
      }

      const g = curM * dc;
      outL[i] = sL * g;
      outR[i] = sR * g;
      pos += step;
    }

    this.pos = pos;
    this.curVocal = curV;
    this.curMaster = curM;
    this.aiWeight = aiW;
    this.declick = dc;
    this.lowMidState = lowMid;

    this.statusTick += frames;
    if (this.statusTick >= sampleRate * 0.25) {
      this.statusTick = 0;
      if (anyAi !== this.lastAiActive) {
        this.lastAiActive = anyAi;
        this.port.postMessage({ type: 'aiActive', active: anyAi });
      }
    }
    return true;
  }
}

registerProcessor('lizi-sing-processor', LiziSingProcessor);
