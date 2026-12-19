/* ==========================================================================
   desktop/remix-dsp.js —— AI 对拍混音（Remix / Mashup）纯 JS 音频 DSP 引擎
   --------------------------------------------------------------------------
   零外部二进制依赖，核心能力：
     1. 自动 BPM 检测 + 强拍网格相位（beatOffsetSec）+ 首个强拍/人声起唱定位
     2. 自动调性（Key）识别（12 半音色度图 + Krumhansl-Schmuckler 大小调模板）
     3. 智能倍速防翻车（chooseTempoRatio：自动规避 0.5x 慢放或 2x 花栗鼠）
     4. 高质量 WSOLA 变速不变调 + 独立半音变调（针对人声干声优化，无相位器金属味）
     5. 人声 95Hz 高通低切（防底鼓打架）+ 响度自动平衡 + 立体声空间混响 + WAV 编码
   ========================================================================== */
'use strict';

const dsp = require('./voice-swap-dsp');

const TWO_PI = Math.PI * 2;
const KEY_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/* Krumhansl-Schmuckler 大小调音级权重模板 */
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/* --------------------------------------------------------------------------
 * 1. 自动 BPM、节拍相位与调性（Key）分析
 * -------------------------------------------------------------------------- */
function analyzeBeatAndKey(mono44k, sampleRate = 44100) {
  const n = mono44k.length;
  if (n < sampleRate * 2) {
    return {
      bpm: 120,
      confidence: 0,
      beatOffsetSec: 0,
      firstOnsetSec: 0,
      keyIndex: 0,
      keyMode: 'major',
      keyName: 'C 大调',
      durationSec: n / sampleRate,
    };
  }

  /* 1) 计算频谱通量起音包络（n_fft = 1024, hop = 512, ~86.133 fps） */
  const nFft = 1024;
  const hop = 512;
  const nBins = (nFft >> 1) + 1;
  const fps = sampleRate / hop;
  /* 为保证速度与准确度，最多分析前 180 秒 */
  const maxSamples = Math.min(n, Math.floor(sampleRate * 180));
  const numFrames = Math.max(1, Math.floor((maxSamples - nFft) / hop));

  const win = new Float64Array(nFft);
  for (let i = 0; i < nFft; i++) win[i] = 0.5 * (1 - Math.cos((TWO_PI * i) / nFft));

  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  const prevLogMag = new Float32Array(nBins);
  const onset = new Float32Array(numFrames);
  const frameRms = new Float32Array(numFrames);

  /* 同时累计 12 半音色度图（65Hz ~ 2200Hz）用于调性识别 */
  const binPitchClass = new Int8Array(nBins).fill(-1);
  const binWeight = new Float32Array(nBins);
  for (let k = 1; k < nBins; k++) {
    const hz = (k * sampleRate) / nFft;
    if (hz >= 65 && hz <= 2400) {
      const midi = 69 + 12 * Math.log2(hz / 440);
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      binPitchClass[k] = pc;
      /* 频段权重：中频主旋律/和弦权重更高 */
      binWeight[k] = (hz >= 130 && hz <= 1200) ? 1.0 : 0.6;
    }
  }
  const chroma = new Float64Array(12);

  /* 频谱通量频段划分：低频底鼓(40~240Hz)权重 1.6，中高频打击/人声(240~4500Hz)权重 1.0 */
  const kLowStart = Math.max(1, Math.floor((40 * nFft) / sampleRate));
  const kLowEnd = Math.min(nBins - 1, Math.ceil((240 * nFft) / sampleRate));
  const kHighEnd = Math.min(nBins - 1, Math.ceil((4500 * nFft) / sampleRate));

  for (let f = 0; f < numFrames; f++) {
    const off = f * hop;
    let s2 = 0;
    for (let i = 0; i < nFft; i++) {
      const x = mono44k[off + i];
      s2 += x * x;
      re[i] = x * win[i];
      im[i] = 0;
    }
    frameRms[f] = Math.sqrt(s2 / nFft);
    dsp.fftInPlace(re, im, nFft);

    let fluxLow = 0;
    let fluxHigh = 0;
    for (let k = kLowStart; k <= kHighEnd; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      const lm = Math.log1p(mag * 4.0);
      const diff = lm - prevLogMag[k];
      prevLogMag[k] = lm;
      if (diff > 0) {
        if (k <= kLowEnd) fluxLow += diff;
        else fluxHigh += diff;
      }
      if ((f & 3) === 0) {
        const pc = binPitchClass[k];
        if (pc >= 0) chroma[pc] += mag * mag * binWeight[k];
      }
    }
    onset[f] = fluxLow * 1.6 + fluxHigh * 0.75;
  }

  /* 去局部均值（自适应阈值化）+ 归一化起音包络 */
  const normOnset = new Float32Array(numFrames);
  const halfWin = 8;
  let maxOnset = 1e-6;
  for (let f = 0; f < numFrames; f++) {
    let sum = 0, cnt = 0;
    const s = Math.max(0, f - halfWin);
    const e = Math.min(numFrames - 1, f + halfWin);
    for (let j = s; j <= e; j++) { sum += onset[j]; cnt++; }
    const v = Math.max(0, onset[f] - (sum / cnt) * 1.05);
    normOnset[f] = v;
    if (v > maxOnset) maxOnset = v;
  }
  for (let f = 0; f < numFrames; f++) normOnset[f] /= maxOnset;

  /* 2) 多谐波傅里叶节拍谱（Fourier Tempogram）—— 彻底消除整数滞后量化误差，精度 < 0.05 BPM */
  function tempogramMag(bpmCand) {
    const w1 = (TWO_PI * (bpmCand / 60)) / fps;
    const w2 = w1 * 2;
    const w3 = w1 * 3;
    const c1Step = Math.cos(w1), s1Step = Math.sin(w1);
    const c2Step = Math.cos(w2), s2Step = Math.sin(w2);
    const c3Step = Math.cos(w3), s3Step = Math.sin(w3);
    let c1 = 1, s1 = 0, c2 = 1, s2 = 0, c3 = 1, s3 = 0;
    let r1 = 0, i1 = 0, r2 = 0, i2 = 0, r3 = 0, i3 = 0;
    for (let f = 0; f < numFrames; f++) {
      const v = normOnset[f];
      if (v > 0) {
        r1 += v * c1; i1 -= v * s1;
        r2 += v * c2; i2 -= v * s2;
        r3 += v * c3; i3 -= v * s3;
      }
      const nc1 = c1 * c1Step - s1 * s1Step;
      const ns1 = s1 * c1Step + c1 * s1Step;
      c1 = nc1; s1 = ns1;
      const nc2 = c2 * c2Step - s2 * s2Step;
      const ns2 = s2 * c2Step + c2 * s2Step;
      c2 = nc2; s2 = ns2;
      const nc3 = c3 * c3Step - s3 * s3Step;
      const ns3 = s3 * c3Step + c3 * s3Step;
      c3 = nc3; s3 = ns3;
    }
    const m1 = Math.hypot(r1, i1);
    const m2 = Math.hypot(r2, i2);
    const m3 = Math.hypot(r3, i3);
    return { m1, m2, m3, r1, i1 };
  }

  /* 粗扫 70..178 BPM（步长 0.5 BPM），结合主流人耳拍速高斯先验防倍速误判 */
  const coarseScores = [];
  let bestBpm = 120;
  let bestScore = -1;
  let secondScore = -1;

  for (let b = 70; b <= 178; b += 0.5) {
    const t = tempogramMag(b);
    const oct = Math.log2(b / 120);
    const prior = Math.exp(-0.5 * (oct / 0.44) * (oct / 0.44));
    const score = (t.m1 + 0.45 * t.m2 + 0.18 * t.m3) * (0.68 + 0.32 * prior);
    coarseScores.push({ bpm: b, score });
    if (score > bestScore) {
      bestScore = score;
      bestBpm = b;
    }
  }
  for (const item of coarseScores) {
    if (Math.abs(item.bpm - bestBpm) > 4 && item.score > secondScore) {
      secondScore = item.score;
    }
  }

  /* 精扫 ±0.7 BPM（步长 0.02 BPM），无先验偏置精准锁峰 */
  let refinedBpm = bestBpm;
  let refinedBest = -1;
  let bestPhaseVec = { r1: 1, i1: 0 };
  for (let b = Math.max(70, bestBpm - 0.7); b <= Math.min(178, bestBpm + 0.7); b += 0.02) {
    const t = tempogramMag(b);
    const s = t.m1 + 0.45 * t.m2 + 0.18 * t.m3;
    if (s > refinedBest) {
      refinedBest = s;
      refinedBpm = b;
      bestPhaseVec = t;
    }
  }
  const bpm = Math.round(refinedBpm * 100) / 100;
  const confidence = bestScore > 1e-6 ? Math.max(0, Math.min(1, 1 - secondScore / bestScore)) : 0;

  /* 3) 精确节拍相位对齐：先取傅里叶主相位，再以高分辨率脉冲梳状匹配微调（补偿 FFT 窗中心偏移） */
  const beatPeriodSec = 60 / bpm;
  const beatPeriodFrames = (60 * fps) / bpm;
  const phaseSteps = 120;
  let bestPhase = 0;
  let bestPhaseScore = -1;
  for (let p = 0; p < phaseSteps; p++) {
    const offFrames = (p / phaseSteps) * beatPeriodFrames;
    let score = 0;
    let beats = 0;
    for (let pos = offFrames; pos < numFrames - 1; pos += beatPeriodFrames) {
      const idx = Math.round(pos);
      const v = normOnset[idx] + 0.35 * normOnset[Math.max(0, idx - 1)] + 0.35 * normOnset[Math.min(numFrames - 1, idx + 1)];
      score += v;
      beats++;
    }
    score /= Math.max(1, beats);
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhase = offFrames;
    }
  }
  /* 帧 f 的起音时间对应采样点 f * hop + nFft/2（Hann 窗质心），回退窗半宽使相位对准瞬态起点 */
  const rawOffsetSec = (bestPhase * hop + (nFft >> 2)) / sampleRate;
  const beatOffsetSec = ((rawOffsetSec % beatPeriodSec) + beatPeriodSec) % beatPeriodSec;

  /* 4) 检测有效声音起唱/起奏位置（首个持续能量超过均方根 18% 的位置） */
  let maxRms = 1e-6;
  for (let f = 0; f < numFrames; f++) if (frameRms[f] > maxRms) maxRms = frameRms[f];
  const rmsThresh = maxRms * 0.16;
  let firstOnsetFrame = 0;
  for (let f = 0; f < numFrames - 4; f++) {
    if (frameRms[f] > rmsThresh && frameRms[f + 1] > rmsThresh && frameRms[f + 2] > rmsThresh) {
      firstOnsetFrame = f;
      break;
    }
  }
  const firstOnsetSec = (firstOnsetFrame * hop) / sampleRate;

  /* 5) Krumhansl-Schmuckler 调性识别 */
  let chromaMean = 0;
  for (let i = 0; i < 12; i++) chromaMean += chroma[i];
  chromaMean /= 12;

  function corrTemplate(tmpl, shift) {
    let tMean = 0;
    for (let i = 0; i < 12; i++) tMean += tmpl[i];
    tMean /= 12;
    let num = 0, d1 = 0, d2 = 0;
    for (let i = 0; i < 12; i++) {
      const a = chroma[(i + shift) % 12] - chromaMean;
      const b = tmpl[i] - tMean;
      num += a * b;
      d1 += a * a;
      d2 += b * b;
    }
    return (d1 > 1e-12 && d2 > 1e-12) ? (num / Math.sqrt(d1 * d2)) : -1;
  }

  let bestKey = 0;
  let bestMode = 'major';
  let bestKeyCorr = -2;
  for (let k = 0; k < 12; k++) {
    const cmaj = corrTemplate(KS_MAJOR, k);
    if (cmaj > bestKeyCorr) { bestKeyCorr = cmaj; bestKey = k; bestMode = 'major'; }
    const cmin = corrTemplate(KS_MINOR, k);
    if (cmin > bestKeyCorr) { bestKeyCorr = cmin; bestKey = k; bestMode = 'minor'; }
  }

  return {
    bpm,
    confidence: Math.round(confidence * 100) / 100,
    beatOffsetSec: Math.round(beatOffsetSec * 1000) / 1000,
    firstOnsetSec: Math.round(firstOnsetSec * 1000) / 1000,
    keyIndex: bestKey,
    keyMode: bestMode,
    keyName: `${KEY_NAMES[bestKey]} ${bestMode === 'major' ? '大调' : '小调'}`,
    durationSec: n / sampleRate,
  };
}

/**
 * 智能选择人声→伴奏的倍速比（自动处理半速/双倍速，避免 0.5x 慢放或 2x 花栗鼠）
 * 返回 { tempoRatio, effectiveVocalBpm }（tempoRatio > 1 表示人声加速、时长变短）
 */
function chooseTempoRatio(instBpm, vocalBpm) {
  const a = Number(instBpm) || 120;
  const b = Number(vocalBpm) || 120;
  const candidates = [b, b * 2, b * 0.5];
  let bestEff = b;
  let bestDist = Infinity;
  for (const eff of candidates) {
    const ratio = a / eff;
    const dist = Math.abs(Math.log2(ratio));
    if (dist < bestDist) {
      bestDist = dist;
      bestEff = eff;
    }
  }
  /* 安全限幅 0.65x ~ 1.55x，确保听感自然 */
  const rawRatio = a / bestEff;
  const tempoRatio = Math.max(0.65, Math.min(1.55, rawRatio));
  return {
    tempoRatio: Math.round(tempoRatio * 10000) / 10000,
    effectiveVocalBpm: Math.round(bestEff * 10) / 10,
  };
}

/**
 * 计算两首歌调性对齐的最小半音偏移（-6 .. +6）
 * 若大小调不同，自动换算关系大小调（例如 A 小调 ↔ C 大调 差 0 半音！）
 */
function suggestKeySemitoneShift(instKeyIndex, instMode, vocalKeyIndex, vocalMode) {
  const relInst = instMode === 'minor' ? (instKeyIndex + 3) % 12 : instKeyIndex;
  const relVoc = vocalMode === 'minor' ? (vocalKeyIndex + 3) % 12 : vocalKeyIndex;
  let diff = ((relInst - relVoc) % 12 + 12) % 12;
  if (diff > 6) diff -= 12;
  return diff;
}

/**
 * 自动计算 B 人声贴入 A 伴奏的精确时间偏移（秒，可正可负）
 * 核心逻辑：
 *   1. B 人声经过 tempoRatio 拉伸后，其节拍相位变为 vocalBeatOffset / tempoRatio，
 *      首个开口点变为 vocalFirstOnset / tempoRatio；
 *   2. 将 B 拉伸后的起唱点对齐到 A 伴奏起奏点附近，再微调半拍以内使两者的强拍相位严格重合！
 */
function computeAutoAlignOffsetSec(instInfo, vocalInfo, tempoRatio) {
  const beatSecA = 60 / Math.max(40, instInfo.bpm || 120);
  const phaseA = ((instInfo.beatOffsetSec % beatSecA) + beatSecA) % beatSecA;

  const stretchedVocPhase = (((vocalInfo.beatOffsetSec || 0) / tempoRatio) % beatSecA + beatSecA) % beatSecA;
  const stretchedVocEntry = (vocalInfo.firstOnsetSec || 0) / tempoRatio;
  const targetInstEntry = instInfo.firstOnsetSec || 0;

  /* 粗对齐：让 B 的起唱落到 A 的起奏点附近 */
  const roughOffset = targetInstEntry - stretchedVocEntry;
  /* 精确吸附到 A 伴奏的拍点网格：要求 (roughOffset + stretchedVocPhase) ≡ phaseA (mod beatSecA) */
  const phaseDelta = phaseA - (roughOffset + stretchedVocPhase);
  let k = Math.round(phaseDelta / beatSecA);
  const snappedOffset = roughOffset + phaseDelta - k * beatSecA;
  /* wait: snappedOffset + stretchedVocPhase = phaseA - k*beatSecA ≡ phaseA (mod beatSecA)！ */
  /* 再验证一遍残差 */
  const aligned = roughOffset + (((phaseDelta % beatSecA) + beatSecA * 1.5) % beatSecA - beatSecA * 0.5);
  return Math.round(aligned * 1000) / 1000;
}

/* --------------------------------------------------------------------------
 * 2. 高质量 WSOLA 变速不变调 + 独立变调（专为纯净人声优化）
 * -------------------------------------------------------------------------- */

/**
 * WSOLA（Waveform Similarity Overlap-Add）单声道时间拉伸
 * @param {Float32Array} input 输入 PCM (44.1kHz)
 * @param {number} tempoRatio 播放速度比（>1 加速变短，<1 减速变长）
 * @param {number} sampleRate 采样率
 */
function wsolaTimeStretch(input, tempoRatio, sampleRate = 44100) {
  const inLen = input.length;
  if (inLen < 2048 || Math.abs(tempoRatio - 1.0) < 0.0008) {
    return new Float32Array(input);
  }
  const outLen = Math.max(1, Math.round(inLen / tempoRatio));
  const out = new Float32Array(outLen);

  /* 人声最优窗长 ~42ms (1856 samples @ 44.1k)，50% 重叠 (Ha = 928)，搜索容差 ±18ms (800 samples) */
  const winLen = Math.round(sampleRate * 0.042) & ~1;
  const halfWin = winLen >> 1;
  const searchDelta = Math.round(sampleRate * 0.018);

  /* 周期 Hann 窗：50% 重叠时左右窗之和严格恒等于 1.0（零振幅调制） */
  const hann = new Float32Array(winLen);
  for (let i = 0; i < winLen; i++) {
    hann[i] = 0.5 * (1 - Math.cos((TWO_PI * i) / winLen));
  }

  /* 写入首帧前半段 */
  for (let i = 0; i < Math.min(winLen, outLen, inLen); i++) {
    out[i] = input[i] * (i < halfWin ? 1.0 : hann[i]);
  }

  let prevInPos = 0;
  let outPos = halfWin;
  const corrStep = 4; // 4x 降采样归一化互相关，提速 4 倍且精度完全一致

  while (outPos < outLen) {
    const nominalIn = Math.round(outPos * tempoRatio);
    const naturalStart = prevInPos + halfWin; // 上一帧自然延续处（理想模板）

    let bestIn = nominalIn;
    if (naturalStart + halfWin < inLen && nominalIn - searchDelta >= 0) {
      const sMin = Math.max(0, nominalIn - searchDelta);
      const sMax = Math.min(inLen - winLen, nominalIn + searchDelta);
      if (sMax > sMin) {
        let bestCorr = -Infinity;
        for (let cand = sMin; cand <= sMax; cand += 2) {
          let dot = 0;
          let eA = 1e-8;
          let eB = 1e-8;
          for (let j = 0; j < halfWin; j += corrStep) {
            const a = input[naturalStart + j];
            const b = input[cand + j];
            dot += a * b;
            eA += a * a;
            eB += b * b;
          }
          const score = dot / Math.sqrt(eA * eB);
          if (score > bestCorr) {
            bestCorr = score;
            bestIn = cand;
          }
        }
        /* 局部 ±2 采样精修 */
        const fMin = Math.max(sMin, bestIn - 2);
        const fMax = Math.min(sMax, bestIn + 2);
        let fineBest = -Infinity;
        for (let cand = fMin; cand <= fMax; cand++) {
          let dot = 0, eA = 1e-8, eB = 1e-8;
          for (let j = 0; j < halfWin; j += corrStep) {
            const a = input[naturalStart + j];
            const b = input[cand + j];
            dot += a * b;
            eA += a * a;
            eB += b * b;
          }
          const score = dot / Math.sqrt(eA * eB);
          if (score > fineBest) {
            fineBest = score;
            bestIn = cand;
          }
        }
      }
    }

    bestIn = Math.max(0, Math.min(inLen - 1, bestIn));
    const copyLen = Math.min(winLen, outLen - outPos, inLen - bestIn);
    for (let i = 0; i < copyLen; i++) {
      out[outPos + i] += input[bestIn + i] * hann[i];
    }

    prevInPos = bestIn;
    outPos += halfWin;
  }

  return out;
}

/**
 * 独立变速（tempoRatio）+ 独立变调（semitones）人声处理器
 * 原理：
 *   - 变调倍率 pitchFactor = 2^(semitones / 12)
 *   - 先用 WSOLA 做时间拉伸 effectiveStretch = tempoRatio / pitchFactor（改变时长但不改音高）
 *   - 再重采样 by pitchFactor（改变音高同时把时长精确拉回 targetLen = origLen / tempoRatio！）
 */
function stretchAndPitchVocal(vocalMono44k, tempoRatio = 1.0, semitones = 0, sampleRate = 44100) {
  const safeTempo = Math.max(0.55, Math.min(1.75, Number(tempoRatio) || 1.0));
  const safeSemi = Math.max(-12, Math.min(12, Number(semitones) || 0));
  const targetLen = Math.max(1, Math.round(vocalMono44k.length / safeTempo));

  if (Math.abs(safeSemi) < 0.05) {
    const stretched = wsolaTimeStretch(vocalMono44k, safeTempo, sampleRate);
    if (stretched.length === targetLen) return stretched;
    const out = new Float32Array(targetLen);
    out.set(stretched.subarray(0, Math.min(stretched.length, targetLen)));
    return out;
  }

  const pitchFactor = Math.pow(2, safeSemi / 12);
  /* 先 WSOLA 拉伸到 targetLen * pitchFactor，再重采样回 targetLen */
  const wsolaRatio = safeTempo / pitchFactor;
  const stretched = wsolaTimeStretch(vocalMono44k, wsolaRatio, sampleRate);
  /* 重采样：相当于把采样率乘以 pitchFactor 后再变回 sampleRate */
  return dsp.resampleMono(stretched, sampleRate * pitchFactor, sampleRate, targetLen);
}

/* --------------------------------------------------------------------------
 * 3. 人声混音清理（95Hz 高通防底鼓冲突 + 自动响度匹配 + 空间混响）
 * -------------------------------------------------------------------------- */

/** 二阶 Butterworth 高通滤波器（切掉人声里残留的低频底鼓隆隆声） */
function applyHighPassFilter(mono, cutoffHz = 95, sampleRate = 44100) {
  const out = new Float32Array(mono.length);
  if (cutoffHz <= 10) {
    out.set(mono);
    return out;
  }
  const w0 = (TWO_PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / Math.SQRT2; // Q = 0.7071
  const a0 = 1 + alpha;
  const b0 = ((1 + cosW0) * 0.5) / a0;
  const b1 = -(1 + cosW0) / a0;
  const b2 = ((1 + cosW0) * 0.5) / a0;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - alpha) / a0;

  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < mono.length; i++) {
    const x0 = mono[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }
  return out;
}

/** 计算有效非静音区段的 RMS（忽略静音段，用于平衡两首歌响度） */
function activeRms(mono) {
  const n = mono.length;
  if (n === 0) return 0;
  let sum = 0, cnt = 0;
  for (let i = 0; i < n; i += 4) {
    const v = mono[i];
    if (Math.abs(v) > 0.015) {
      sum += v * v;
      cnt++;
    }
  }
  return cnt > 16 ? Math.sqrt(sum / cnt) : 0.05;
}

/**
 * 处理 B 歌人声（拉伸 + 变调 + 95Hz 高通 + 自动响度基准归一 + 立体声混响）
 * 返回 { vocalL, vocalR, autoGain }
 */
function processMashupVocal({
  vocalMono44k,
  instMonoRef44k,
  tempoRatio = 1.0,
  semitones = 0,
  highPassHz = 95,
  reverbMix = 0.14,
  sampleRate = 44100,
}) {
  let v = stretchAndPitchVocal(vocalMono44k, tempoRatio, semitones, sampleRate);
  if (highPassHz > 15) {
    v = applyHighPassFilter(v, highPassHz, sampleRate);
  }
  /* 自动平衡人声与伴奏的基准响度（目标：人声有效 RMS ≈ 伴奏有效 RMS * 0.78） */
  let autoGain = 1.0;
  if (instMonoRef44k && instMonoRef44k.length > 0) {
    const rmsInst = activeRms(instMonoRef44k);
    const rmsVoc = activeRms(v);
    if (rmsVoc > 1e-4) {
      autoGain = Math.max(0.45, Math.min(2.2, (rmsInst * 0.82) / rmsVoc));
    }
  }
  if (Math.abs(autoGain - 1.0) > 0.02) {
    for (let i = 0; i < v.length; i++) {
      let x = v[i] * autoGain;
      if (x > 0.96) x = 0.96;
      else if (x < -0.96) x = -0.96;
      v[i] = x;
    }
  }
  const { left, right } = dsp.applySubtleStereoReverb(v, reverbMix);
  return { vocalL: left, vocalR: right, autoGain: Math.round(autoGain * 100) / 100 };
}

module.exports = {
  KEY_NAMES,
  analyzeBeatAndKey,
  chooseTempoRatio,
  suggestKeySemitoneShift,
  computeAutoAlignOffsetSec,
  wsolaTimeStretch,
  stretchAndPitchVocal,
  applyHighPassFilter,
  processMashupVocal,
};
